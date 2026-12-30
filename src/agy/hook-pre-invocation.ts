import { isDirectMain } from './is-direct-main.js';
import { TavernStorage, resolveDataDir } from '../core/storage.js';
import {
  assemblePreInvocation,
  assembleSessionStart,
  hashText,
  splitIntoInjectChunks,
} from '../core/prompt-assembler.js';
import { applyMvuUpdates, computeMvuBlockSignature } from '../core/mvu-engine.js';
import { StoryLogStore, countHistoryMessages, resolveStoryKey } from '../core/story-log.js';
import { resolveRegexScripts } from '../core/regex-engine.js';
import {
  buildStoryInput,
  choiceNumber,
  cleanAssistantHistory,
  recentStoryMessages,
  withSelectedAction,
} from '../core/story-input.js';
import {
  extractWaveOptions,
  hasConversationTranscriptLayout,
  measureConversationContextTokens,
  readLastUserInputStamp,
  readRecentTranscriptMessages,
  readSubagentInitialMessage,
  resolveConversationTranscriptPath,
} from './transcript-reader.js';
import {
  resolveDirectorSubagentTypes,
  resolveDirectorWriterModel,
  resolvePeriodicAnalyzerConfig,
  resolvePlotPlannerConfig,
  resolveTableDatabaseConfig,
  type Lorebook,
} from '../core/types.js';
import { buildWriterTicketInjection, type HookOutput } from './hook-session-start.js';
import {
  ANALYZER_PROMPT_MARKER,
  PLOT_PROMPT_MARKER,
  getFreshAnalyzerQueueInfo,
  popAndBuildNextSubagentJob,
} from './analyzer-runner.js';
import {
  enqueuePlotPlanSubagentJob,
  isPlotPlannerEffectivelyEnabled,
} from './table-db-runner.js';
import {
  clearAllLeases,
  computeLeaseContentKey,
  computeLeaseSignature,
  computeServedFloorsHash,
  evaluateLease,
  formatLeaseRetire,
  formatLeaseWakeUp,
  isLeaseOwnedByWindow,
  resolveLeasePolicy,
} from '../core/writer-lease.js';
import { ensureDirectorState, isDirectorDue } from '../core/story-director.js';
import { buildTurnDelta, markTurnDeltaDelivered } from './turn-delta.js';

export interface PreInvocationInput {
  conversationId?: string;
  rootConversationId?: string;
  lastUserInput?: string;
  transcriptPath?: string;
  artifactDirectoryPath?: string;
  invocationNum?: number;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

const SIDE_PANE_PLACEHOLDER_RE = /^第\s*#\d+\s*楼\s*·\s*开始演绎$/;
const DISPATCH_TICKET_RE = /\[turn:([a-f0-9]{6,16})\]/i;
const FALLBACK_WRITER_TRIGGER_RE = /^开始[，,\s].*story_commit_turn/;

function isSidePanePlaceholder(text: string): boolean {
  return SIDE_PANE_PLACEHOLDER_RE.test(text.trim());
}

function extractDispatchTicketId(text: string): string | null {
  const m = DISPATCH_TICKET_RE.exec(text);
  return m?.[1] ?? null;
}

export function handlePreInvocation(
  payload: PreInvocationInput,
  storage = new TavernStorage(),
): HookOutput {
  const config = storage.getConfig();
  const convId = payload.conversationId || 'default';
  const lastUserInput = (payload.lastUserInput ?? '').trim();

  // Director Mode · Writer Subagent Claim Path (MUST run before `if (!lastUserInput) return {}`!):
  // In Antigravity, `invoke_subagent(..., Prompt=...)` arrives as step 0 `SYSTEM_MESSAGE`
  // (`[Message] ... sender=<parentConvId> ... content=开始 [turn:<ticket>]...`), NOT `USER_INPUT`,
  // so `payload.lastUserInput` is empty on a subagent's first PreInvocation.
  if (config.enabled && config.directorMode) {
    const earlySession = storage.getSession(convId);
    const injectChunks = (text: string): HookOutput => {
      const chunks = splitIntoInjectChunks(text, 20480);
      if (chunks.length === 0) return {};
      return { injectSteps: chunks.map((chunk) => ({ systemMessage: { systemMessage: chunk } })) };
    };
    if (earlySession.isWriterSubagent) {
      // Check if this is a leased planner woken up for a new scheduled director run
      const globalShared = storage.getSession('default');
      if (
        globalShared.plannerLease?.conversationId === convId &&
        isLeaseOwnedByWindow(globalShared.plannerLease, payload.rootConversationId) &&
        getFreshAnalyzerQueueInfo(storage).count > 0
      ) {
        const rescued = popAndBuildNextSubagentJob(storage, { conversationId: convId });
        return rescued ? injectChunks(rescued.systemMessage) : {};
      }
      // Check if this is a leased writer woken up for a new RP turn via send_message
      const parentConvId = earlySession.parentConversationId || 'default';
      const parentSess = storage.getSession(parentConvId);
      const boundTurnId = earlySession.writerTurnBinding?.turnId;
      if (
        earlySession.writerTurnBinding?.requiresDelta === true &&
        parentSess.writerLease?.conversationId === convId &&
        isLeaseOwnedByWindow(parentSess.writerLease, payload.rootConversationId) &&
        parentSess.directorTurnState === 'dispatched' &&
        boundTurnId &&
        parentSess.lastDeltaPullTurnId !== boundTurnId
      ) {
        const leaseCardId = earlySession.writerCardId || config.activeCardId;
        const leaseSlotId = earlySession.writerSlotId || (leaseCardId ? config.activeChatSlots?.[leaseCardId] : undefined) || 'default';
        const leaseStoryKey = leaseCardId ? resolveStoryKey(leaseCardId, leaseSlotId) : parentSess.writerLease.storyKey;
        const delta = buildTurnDelta({
          storage,
          storyKey: leaseStoryKey,
          seenLorebookKeys: parentSess.writerLease.seenLorebookKeys ?? [],
          sessionConversationId: parentConvId,
          turnId: boundTurnId,
          userInput: earlySession.writerUserMessage ?? parentSess.lastUserInputForCommit,
          cardId: leaseCardId ?? undefined,
        });
        if (delta) {
          markTurnDeltaDelivered(storage, delta, parentConvId);
          return injectChunks(delta.text);
        }
      }
      return {};
    }
    // CRITICAL GUARD: Main `/rp` Gatekeeper windows have `rpModeActive === true` and MUST NEVER
    // claim a dispatch ticket or receive full card/lorebook injection! Only spawned subagent sessions claim tickets.
    if (!earlySession.rpModeActive) {
      const subagentInit = !lastUserInput ? readSubagentInitialMessage(payload.transcriptPath) : null;
      const candidatePrompt = lastUserInput || subagentInit?.content || '';
      // Freshly spawned Scheduled Story Director (plot_plan) or Periodic Analyzer subagent
      if (
        candidatePrompt &&
        (candidatePrompt.includes(PLOT_PROMPT_MARKER) || candidatePrompt.includes(ANALYZER_PROMPT_MARKER))
      ) {
        const analyzerJob = popAndBuildNextSubagentJob(storage, { conversationId: convId });
        if (analyzerJob) {
          earlySession.isAnalyzerSubagent = true;
          earlySession.isWriterSubagent = true;
          storage.saveSession(earlySession);
          if (analyzerJob.job.kind === 'plot_plan' && config.plannerLeaseMaxTurns !== 1) {
            const leaseSession = storage.getSession('default');
            const cardForLease = config.activeCardId ? storage.getCard(config.activeCardId) : null;
            if (cardForLease) {
              const leasePreset = config.activePresetId ? storage.getPreset(config.activePresetId) : null;
              const leaseLorebooks = storage.resolveEffectiveLorebooks(cardForLease, config);
              const leaseStoryKey = resolveStoryKey(cardForLease.id, config.activeChatSlots?.[cardForLease.id]);
              leaseSession.plannerLease = {
                role: 'planner',
                conversationId: convId,
                rootConversationId:
                  payload.rootConversationId ||
                  subagentInit?.senderConversationId ||
                  leaseSession.activeRpConversationId,
                turnsServed: 0,
                contextTokens: 0,
                storyKey: leaseStoryKey,
                contextSignature: computeLeaseSignature({
                  storyKey: leaseStoryKey,
                  cardId: cardForLease.id,
                  personaKey: `${config.userName}|${config.userPersona}`,
                  presetId: leasePreset?.id ?? '',
                  contextEpoch: leaseSession.storyContextEpoch ?? 0,
                  extra: resolvePlotPlannerConfig(config.plotPlanner).subagentModel ?? 'inherit',
                  contentKey: computeLeaseContentKey({ card: cardForLease, preset: leasePreset, lorebooks: leaseLorebooks }),
                }),
                servedFloorsHash: computeServedFloorsHash([], 0),
                servedFloor: 0,
                spawnedAt: Date.now(),
                lastUsedAt: Date.now(),
              };
              storage.saveSession(leaseSession);
            }
          }
          return injectChunks(analyzerJob.systemMessage);
        }
        return {};
      }
      const explicitTicketId = candidatePrompt ? extractDispatchTicketId(candidatePrompt) : null;
      const senderConvId = subagentInit?.senderConversationId;
      const isFallbackWriterTrigger =
        !explicitTicketId &&
        Boolean(candidatePrompt) &&
        FALLBACK_WRITER_TRIGGER_RE.test(candidatePrompt);

      if (explicitTicketId || isFallbackWriterTrigger) {
        const ticket =
          (explicitTicketId ? storage.claimDispatchTicket(explicitTicketId) : null) ||
          (senderConvId ? storage.claimDispatchByConversation(senderConvId) : null) ||
          (!explicitTicketId ? storage.claimSoleDispatchTicket() : null);
        if (ticket) {
          return buildWriterTicketInjection(ticket, convId, storage, payload.transcriptPath);
        }
        return {
          injectSteps: [
            {
              systemMessage: {
                systemMessage:
                  '[TavernInAGY · Dispatch Ticket Missing] No matching unclaimed dispatch ticket was found for this story-writer turn (expired, already claimed, or ambiguous concurrent dispatches without `[turn:<ticket>]`). Do NOT fabricate story prose or call `story_commit_turn`; report this error back to the director immediately.',
              },
            },
          ],
        };
      }
    }
  }

  if (!lastUserInput) {
    return {};
  }

  // `/rp` / `/rp off` per-conversation binding: activates RP ONLY for this conversation window
  // (even before a card is selected), leaving all other normal AGY chats 100% untouched.
  const rpCmdMatch = /^\/rp(?:\s+(.*))?$/i.exec(lastUserInput);
  if (rpCmdMatch) {
    const arg = (rpCmdMatch[1] ?? '').trim().toLowerCase();
    const session = storage.getSession(convId);
    if (arg === 'off' || arg === 'stop' || arg === 'exit' || arg === 'close') {
      session.rpModeActive = false;
      clearAllLeases(session);
      storage.saveSession(session);
      if (convId !== 'default') {
        storage.removeWindowBinding(convId);
        const sharedOnUnbind = storage.getSession('default');
        if (sharedOnUnbind.activeRpConversationId === convId) {
          sharedOnUnbind.activeRpConversationId = undefined;
          storage.saveSession(sharedOnUnbind);
        }
      }
    } else {
      session.rpModeActive = true;
      session.stagedSidePaneInput = undefined;
      session.stagedSidePaneInputAt = undefined;
      storage.saveSession(session);
      if (convId !== 'default' && !storage.getWindowBinding(convId) && config.activeCardId) {
        storage.setWindowBinding(convId, {
          cardId: config.activeCardId,
          slotId: config.activeChatSlots?.[config.activeCardId] || 'default',
        });
      }
      // Record most recently /rp-activated window for auto-binding story_open_panel and IM Sidecar,
      // and clear any orphaned side-pane staged input left behind from an unbound window
      const sharedOnBind = convId === 'default' ? session : storage.getSession('default');
      if (convId !== 'default') {
        sharedOnBind.lastRpActivatedConversationId = convId;
        sharedOnBind.lastRpActivatedAt = Date.now();
        sharedOnBind.activeRpConversationId = convId;
        if (sharedOnBind.plannerLease && !isLeaseOwnedByWindow(sharedOnBind.plannerLease, convId)) {
          sharedOnBind.plannerLease = undefined;
        }
      }
      if (sharedOnBind.stagedSidePaneInput || sharedOnBind.stagedSidePaneInputAt) {
        sharedOnBind.stagedSidePaneInput = undefined;
        sharedOnBind.stagedSidePaneInputAt = undefined;
      }
      storage.saveSession(sharedOnBind);
      if (!config.enabled) {
        storage.saveConfig({ enabled: true });
      }
    }
    return {};
  }

  // Per-window `/forge` World-Forge Mode lifecycle (strictly isolated from `/rp` story-writer dispatch)
  const forgeCmdMatch = /^\/forge(?:\s+(off|stop|exit|close))?(?:\s|$)/i.exec(lastUserInput);
  if (forgeCmdMatch) {
    const isForgeOff = Boolean(forgeCmdMatch[1]);
    const session = storage.getSession(convId);
    session.forgeModeActive = !isForgeOff;
    if (!isForgeOff) {
      session.rpModeActive = false;
    }
    storage.saveSession(session);
    return {};
  }

  // Skip other slash commands (e.g. /compact, /plan) so invoking a skill or command never triggers RP injection,
  // except scene-skip commands (/skip, /skipbig) which are story turns.
  if (
    /^\/[a-z0-9_-]+(?:\s|$)/i.test(lastUserInput) &&
    !/^\/skip(?:_?(?:small|large|big))?(?:\s|$)/i.test(lastUserInput)
  ) {
    return {};
  }

  if (!config.enabled) {
    return {};
  }

  const session = storage.getSession(convId);

  // Direct routing for Isolated World-Forge Console triggered quietly from side-pane「🧪 工坊」Tab
  // Allowed in BOTH `/rp` and `/forge` windows (and even before a card is bound) with zero prose leak!
  const forgeTriggerMatch = /^\[Gatekeeper\]\s*派发已就绪的工坊任务(?:\s*\[turn:([a-zA-Z0-9_-]+)\])?/i.exec(
    lastUserInput.trim(),
  );
  if (forgeTriggerMatch) {
    const sharedForForge = convId === 'default' ? session : storage.getSession('default');
    const ticketId =
      forgeTriggerMatch[1] ||
      session.pendingForgeTicket ||
      sharedForForge.pendingForgeTicket;
    if (session.pendingForgeTicket === ticketId) {
      session.pendingForgeTicket = undefined;
      storage.saveSession(session);
    }
    if (sharedForForge.pendingForgeTicket === ticketId) {
      sharedForForge.pendingForgeTicket = undefined;
      storage.saveSession(sharedForForge);
    }
    if (!ticketId) {
      return {};
    }
    const modelTier = config.autoDirectorModel ?? 'inherit';
    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: `[Gatekeeper · World-Forge Router] Delegate this isolated side-pane World-Forge task via invoke_subagent(TypeName="world-forge", Model="${modelTier}", Role="World Forge Architect", Prompt="开始 [turn:${ticketId}]，请按侧边栏工坊任务要求完成分析或增量补丁，并通过 forge_commit_reply 送达侧边栏。"), wait for completion, call manage_subagents(Action="kill"), and reply with ONLY: 🧪 工坊回复已送达侧边栏.`,
          },
        },
      ],
    };
  }

  // Direct routing for Interactive Director Advisor triggered quietly from side-pane Director Console
  // Placed BEFORE `lastUserInputHash` / `invocationNum` dedup (just like World-Forge & Chapter-Rewrite)
  // because `pendingDirectorAdvisorTicket` is a one-shot token cleared immediately on consumption;
  // consecutive Director Console queries share the exact same literal trigger text `[Gatekeeper] 派发已就绪的导演参谋`.
  const advisorTriggerMatch = /^\[Gatekeeper\]\s*(?:派发已就绪的导演参谋|派发导演参谋(?:\s*\[turn:([a-zA-Z0-9_-]+)\])?)/i.exec(
    lastUserInput.trim(),
  );
  if (advisorTriggerMatch) {
    const sharedForAdvisor = convId === 'default' ? session : storage.getSession('default');
    const ticketId =
      advisorTriggerMatch[1] ||
      session.pendingDirectorAdvisorTicket ||
      sharedForAdvisor.pendingDirectorAdvisorTicket;
    const followUpTicketId =
      session.pendingDirectorAdvisorFollowUpTicket ||
      sharedForAdvisor.pendingDirectorAdvisorFollowUpTicket;
    if (session.pendingDirectorAdvisorTicket === ticketId || session.pendingDirectorAdvisorFollowUpTicket) {
      session.pendingDirectorAdvisorTicket = undefined;
      session.pendingDirectorAdvisorFollowUpTicket = undefined;
      storage.saveSession(session);
    }
    if (
      sharedForAdvisor !== session &&
      (sharedForAdvisor.pendingDirectorAdvisorTicket === ticketId || sharedForAdvisor.pendingDirectorAdvisorFollowUpTicket)
    ) {
      sharedForAdvisor.pendingDirectorAdvisorTicket = undefined;
      sharedForAdvisor.pendingDirectorAdvisorFollowUpTicket = undefined;
      storage.saveSession(sharedForAdvisor);
    }
    if (!ticketId) {
      return {};
    }
    const modelTier = config.autoDirectorModel ?? 'inherit';
    if (followUpTicketId) {
      return {
        injectSteps: [
          {
            systemMessage: {
              systemMessage: [
                `[Gatekeeper · Two-Step Serial Director Router] Execute this two-call character-first planning pipeline strictly IN SERIAL (NEVER in parallel):`,
                `1. Call 1 (Character State Settlement ONLY): invoke_subagent(TypeName="director-advisor", Model="${modelTier}", Role="Character State Analyst", Prompt="开始 [turn:${ticketId}]，请专心考据并锚定当前节点全员独立生活状态卡（本步物理禁止构思后续剧情大纲或分支），通过 director_commit_reply 提交 suggestedCharacterMatrix。"). Wait for Call 1 to complete, then immediately call manage_subagents(Action="kill") on Call 1's subagent.`,
                `2. Call 2 (Motivation Collision & Phased Blueprint): ONLY AFTER Call 1 has finished and been killed, call invoke_subagent(TypeName="director-advisor", Model="${modelTier}", Role="Phased Plot Director", Prompt="开始 [turn:${followUpTicketId}]，请严格基于刚刚落盘的底层全员生活状态卡作为不可篡改的前提，碰撞推导多路线可能性与近细远粗阶段蓝图，通过 director_commit_reply 提交。"). Wait for Call 2 to complete, call manage_subagents(Action="kill"), and reply with ONLY: 🎬 两步人物驱动规划已送达侧边栏.`,
              ].join('\n'),
            },
          },
        ],
      };
    }
    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: `[Gatekeeper · Director Advisor Router] Delegate this read-only Director Console query via invoke_subagent(TypeName="director-advisor", Model="${modelTier}", Role="Director Advisor", Prompt="开始 [turn:${ticketId}]，请基于完整上下文回复玩家，并通过 director_commit_reply 提交至侧边栏导演控制台。"), wait for completion, call manage_subagents(Action="kill"), and reply with ONLY: 🎬 导演参谋回复已送达侧边栏.`,
          },
        },
      ],
    };
  }

  // Direct routing for In-Place Annotated Chapter Rewrite triggered from side-pane floor card
  const rewriteTriggerMatch = /^\[Gatekeeper\]\s*派发已就绪的章节批注重写(?:\s*\[turn:([a-zA-Z0-9_-]+)\])?/i.exec(
    lastUserInput.trim(),
  );
  if (rewriteTriggerMatch) {
    const sharedForRewrite = convId === 'default' ? session : storage.getSession('default');
    const ticketId =
      rewriteTriggerMatch[1] ||
      session.pendingChapterRewriteTicket ||
      sharedForRewrite.pendingChapterRewriteTicket;
    if (session.pendingChapterRewriteTicket === ticketId) {
      session.pendingChapterRewriteTicket = undefined;
      storage.saveSession(session);
    }
    if (sharedForRewrite.pendingChapterRewriteTicket === ticketId) {
      sharedForRewrite.pendingChapterRewriteTicket = undefined;
      storage.saveSession(sharedForRewrite);
    }
    if (!ticketId) {
      return {};
    }
    const writerType = 'story-writer';
    const modelTier = config.autoDirectorModel ?? 'inherit';
    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: `[Gatekeeper · Chapter Rewrite Router] Delegate this isolated chapter annotated rewrite via invoke_subagent(TypeName="${writerType}", Model="${modelTier}", Role="Chapter Rewriter", Prompt="开始 [turn:${ticketId}]，请严格按照批注保留指定内容并重写问题段落，调用 story_commit_turn(rewriteTurnId=...) 原地覆盖保存。"), wait for completion, call manage_subagents(Action="kill"), and reply with ONLY a 1-line neutral floor rewrite confirmation.`,
          },
        },
      ],
    };
  }

  // Strict isolation: windows bound to `/forge` NEVER trigger RP injection or story-writer dispatch
  if (session.forgeModeActive) {
    return {};
  }

  const activeCtx = storage.resolveActiveContext(convId, config);
  if (!activeCtx.cardId) {
    return {};
  }

  const card = storage.getCard(activeCtx.cardId);
  if (!card) {
    return {};
  }

  const shared = convId === 'default' ? session : storage.getSession('default');

  // Sync latest live state & MVU statData written by MCP server when not isolated by a window binding
  if (convId !== 'default' && !activeCtx.isWindowBound) {
    session.state = { ...session.state, ...shared.state };
    session.statData = { ...(shared.statData ?? {}) };
    if (shared.lastCommittedMvuSignature) {
      session.lastCommittedMvuSignature = shared.lastCommittedMvuSignature;
    }
  }

  // Per-conversation isolation: only conversations explicitly bound via `/rp` (or having an active
  // windowBinding not disabled via `/rp off`, or a freshly forked branch / stateless turn) run RP hooks.
  // Normal AGY coding/Q&A windows remain 100% untouched even while the global switch is enabled.
  if (session.rpModeActive === undefined && activeCtx.isWindowBound) {
    session.rpModeActive = true;
    storage.saveSession(session);
  }
  const pendingForkPeek = storage.peekPendingFork();
  if (!session.rpModeActive && pendingForkPeek && pendingForkPeek.cardId === card.id) {
    session.rpModeActive = true;
    storage.saveSession(session);
  }
  if (!session.rpModeActive && (config.directorMode || !config.statelessPerTurn)) {
    // Discard orphaned side-pane staged input if triggered from an unbound window so it can never hijack a later turn
    if (isSidePanePlaceholder(lastUserInput) && (shared.stagedSidePaneInput || shared.stagedSidePaneInputAt)) {
      shared.stagedSidePaneInput = undefined;
      shared.stagedSidePaneInputAt = undefined;
      storage.saveSession(shared);
    }
    return {};
  }

  // Deduplicate multiple model invocations ONLY within the SAME user turn (explicit invocationNum > 1),
  // so sending the same short message (e.g. "继续") across consecutive turns never drops pendingDirectorInput.
  const inputHash = hashText(lastUserInput);
  const currentUserStepStamp = readLastUserInputStamp(payload.transcriptPath);
  const newUserStep = Boolean(
    currentUserStepStamp &&
      session.lastDispatchedUserStep &&
      currentUserStepStamp !== session.lastDispatchedUserStep,
  );
  if (
    !newUserStep &&
    session.lastUserInputHash === inputHash &&
    typeof payload.invocationNum === 'number' &&
    payload.invocationNum > 1
  ) {
    return {};
  }

  // Director Mode: main window acts as a lightweight dispatcher (story-director) and spawns a fresh
  // story-writer subagent per turn. Never inject RP prose/lore into the main window; enqueue the user input
  // into a per-window FIFO queue with a 5-min TTL so concurrent RP windows never clobber each other.
  if (config.directorMode) {
    const isFromSidePanePlaceholder = isSidePanePlaceholder(lastUserInput);
    const now = Date.now();
    const sessionHasFreshStaged =
      isFromSidePanePlaceholder &&
      Boolean(session.stagedSidePaneInput) &&
      now - (session.stagedSidePaneInputAt ?? 0) <= 300_000;
    const sharedHasFreshStaged =
      !sessionHasFreshStaged &&
      isFromSidePanePlaceholder &&
      Boolean(shared.stagedSidePaneInput) &&
      now - (shared.stagedSidePaneInputAt ?? 0) <= 300_000;
    const hasFreshStagedInput = sessionHasFreshStaged || sharedHasFreshStaged;
    const stagedSource = sessionHasFreshStaged ? session : shared;

    // 1. Exact same-turn deduplication via transcript USER_INPUT step stamp:
    // suppresses ALL follow-up PreInvocation calls within the same user turn
    // (after invoke_subagent, on subagent wakeup, and after manage_subagents kill)
    // without ever touching staged/pending writer input.
    if (currentUserStepStamp && session.lastDispatchedUserStep === currentUserStepStamp) {
      if (session.directorTurnState === 'committed') {
        session.directorTurnState = 'idle';
        storage.saveSession(session);
      }
      if (shared.directorTurnState === 'committed') {
        shared.directorTurnState = 'idle';
        storage.saveSession(shared);
      }
      return {};
    }

    // 2. Exact same-stage deduplication: if this exact side-pane staged input was already dispatched
    // (e.g. Call 2 after invoke_subagent returns, BEFORE writer SessionStart consumes it), return {} immediately!
    if (
      hasFreshStagedInput &&
      stagedSource.stagedSidePaneInputAt !== undefined &&
      session.lastDispatchedStagedAt === stagedSource.stagedSidePaneInputAt
    ) {
      return {};
    }

    // 3. Fallback same-turn deduplication when transcriptPath is absent:
    // Use this window's own directorTurnState when isolated (convId !== 'default') so another
    // concurrent window's state never leaks into this window.
    const sameInputAsLast = session.lastUserInputHash === inputHash;
    const effectiveTurnState =
      convId !== 'default' ? session.directorTurnState : (session.directorTurnState ?? shared.directorTurnState);
    const effectiveCommittedAt =
      convId !== 'default' ? session.directorCommittedAt : (session.directorCommittedAt ?? shared.directorCommittedAt);
    const hasPendingForThisConv = storage.hasPendingDispatchForConversation(convId);
    if (!newUserStep && sameInputAsLast && !hasFreshStagedInput) {
      if (effectiveTurnState === 'dispatched') {
        if (!hasPendingForThisConv) {
          // Writer already claimed pending dispatch and exited without committing -> reset to idle
          session.directorTurnState = 'idle';
          storage.saveSession(session);
        }
        return {};
      }
      if (effectiveTurnState === 'committed') {
        session.directorTurnState = 'idle';
        storage.saveSession(session);
        return {};
      }
      if (effectiveCommittedAt && now - effectiveCommittedAt <= 30_000) {
        return {};
      }
    }

    // OOC panel-open request inside an active RP window -> open reader directly without dispatching a writer
    if (
      /^(?:帮我|请)?(?:打开|呼出|显示|重开|开启).*(?:侧边栏|面板|阅读器)|^open\s+(?:the\s+)?(?:side[- ]?pane|panel|reader)\b/i.test(
        lastUserInput,
      )
    ) {
      session.lastUserInputHash = inputHash;
      session.lastDispatchedUserStep = currentUserStepStamp ?? undefined;
      storage.saveSession(session);
      const openArgs = convId !== 'default' ? `{"conversationId": ${JSON.stringify(convId)}}` : '{}';
      return {
        injectSteps: [
          {
            systemMessage: {
              systemMessage:
                `[Story Director · OOC] The user is asking to open the side-pane story reader. Call call_mcp_tool(ServerName="tavern-in-agy_tavern-in-agy", ToolName="story_open_panel", Arguments=${openArgs}) directly. Do NOT dispatch a writer subagent.`,
            },
          },
        ],
      };
    }

    // Direct channel: if side-pane staged the real input, NEVER delete or overwrite it here—
    // SessionStart is the sole consumer of stagedSidePaneInput/pendingDirectorQueue, and
    // story_commit_turn is the sole consumer of lastUserInputForCommit.
    let dispatchedInput = '';
    let dispatchedAt = now;
    if (hasFreshStagedInput) {
      dispatchedInput = stagedSource.stagedSidePaneInput!;
      dispatchedAt = stagedSource.stagedSidePaneInputAt ?? now;
    } else if (isFromSidePanePlaceholder) {
      // P0-3 guard: an orphaned/expired side-pane placeholder must NEVER be treated as literal story input
      return {};
    } else {
      // User typed a real message directly in the main chatbox: never let stale stagedSidePaneInput hijack it
      if (session.stagedSidePaneInput || session.stagedSidePaneInputAt) {
        session.stagedSidePaneInput = undefined;
        session.stagedSidePaneInputAt = undefined;
      }
      if (shared.stagedSidePaneInput || shared.stagedSidePaneInputAt) {
        shared.stagedSidePaneInput = undefined;
        shared.stagedSidePaneInputAt = undefined;
        if (convId !== 'default') {
          storage.saveSession(shared);
        }
      }
      dispatchedInput = lastUserInput;
      dispatchedAt = now;
    }

    // Allow explicit Auto-Director control commands (from chat or side-pane) to bypass single-turn ticket staging
    // so the main Director can invoke story_prepare_auto_run / story_stage_auto_turn / story_stop_auto_run directly.
    const isAutoDirectorControl =
      !hasFreshStagedInput &&
      /^(\[Auto-Director(?:\s+Watchdog)?\]|\/auto\b|(?:帮我|请|先|继续)?(?:开始)?(?:自动推进|自动导演|自动跑)|停止自动|回滚本段)/i.test(
        lastUserInput.trim(),
      );
    if (isAutoDirectorControl) {
      session.lastUserInputHash = inputHash;
      session.lastDispatchedUserStep = currentUserStepStamp ?? undefined;
      storage.saveSession(session);
      const writerType = config.directorSubagentType === 'self' ? 'self' : 'story-writer';
      const hasPreparedRun = session.autoRun?.status === 'running';
      const modelTier = session.autoRun?.writerModel ?? config.autoDirectorModel ?? 'inherit';
      return {
        injectSteps: [
          {
            systemMessage: {
              systemMessage: [
                `[Story Director · Auto-Run Router] The user issued an Auto-Director control command for conversationId="${convId}".`,
                hasPreparedRun
                  ? `1. The Auto-Director blueprint is ALREADY staged on the backend (runId="${session.autoRun!.runId}", ${session.autoRun!.completedTurns}/${session.autoRun!.plannedTurns} turns). Skip \`story_prepare_auto_run\` and immediately loop \`story_stage_auto_turn(conversationId="${convId}")\` -> \`invoke_subagent(TypeName="${writerType}", Model="${modelTier}", Role="Story Turn Writer", Prompt=ticketPrompt)\` -> arm a 120s watchdog via \`schedule(DurationSeconds=120, TimerCondition=<subagentId>, Prompt="[Auto-Director Watchdog] 检查本轮推进状态")\` -> wait -> \`manage_subagents(Action="kill")\` until \`status === "braked"\`.`
                  : `1. Do NOT write story prose in the main window. Follow the Auto-Director protocol: call \`story_prepare_auto_run\` (if starting a new run), then loop \`story_stage_auto_turn\` -> \`invoke_subagent(TypeName="${writerType}", Model="${modelTier}", Role="Story Turn Writer", Prompt=ticketPrompt)\` -> arm a 120s watchdog via \`schedule(DurationSeconds=120, TimerCondition=<subagentId>, Prompt="[Auto-Director Watchdog] 检查本轮推进状态")\` -> wait -> \`manage_subagents(Action="kill")\` until a brake signal or maxTurns is reached.`,
                '2. WATCHDOG RECOVERY (zero prose): If the 120s watchdog fires before the subagent replies, call `manage_subagents(Action="list")` and `story_check_auto_progress(conversationId="' + convId + '")` (metadata only). Follow `recommendedAction`: `advance_next` (kill stuck writer & stage next turn), `wait_once_more` (brief neutral note + re-arm one 120s timer), `retry_turn` (kill stuck writer & re-stage with `isRetry=true`), or `abort_stalled` (kill writer & call `story_stop_auto_run`).',
                '3. STRICT ISOLATION: Never repeat, summarize, or quote any story prose, direction details, or sensitive content in the main chat. Only output the concise neutral report returned by the MCP tools.',
              ].join('\n'),
            },
          },
        ],
      };
    }

    // Issue a one-time per-turn dispatch ticket (`dispatches/<ticket>.json`) — zero shared `default.json` mutation!
    const activeSlotForTurn = activeCtx.slotId || 'default';
    const leaseStoryKey = resolveStoryKey(card.id, activeSlotForTurn);
    const storyTurnsForLease = (() => {
      try {
        return new StoryLogStore(storage.rootDir).readTurns(leaseStoryKey);
      } catch {
        return [];
      }
    })();
    const ticket = storage.createDispatchTicket({
      conversationId: convId,
      cardId: card.id,
      slotId: activeSlotForTurn,
      presetId: activeCtx.presetId ?? null,
      input: dispatchedInput,
      dispatchedAt,
    });

    // Persist per-window commit & dedup metadata strictly on this window's own session
    session.lastUserInputForCommit = dispatchedInput;
    session.lastIssuedCommitId = ticket.ticket;
    session.turnCount = storyTurnsForLease.length;
    session.directorTurnState = 'dispatched';
    session.directorCommittedAt = undefined;
    session.turnCancelledAt = undefined;
    session.activeTask = {
      kind: 'writer',
      phase: 'dispatched',
      label: '⏳ 派发写手中…',
      startedAt: dispatchedAt,
      updatedAt: dispatchedAt,
    };
    session.lastUserInputHash = inputHash;
    session.lastDispatchedUserStep = currentUserStepStamp ?? undefined;
    session.lastDispatchedStagedAt = hasFreshStagedInput ? stagedSource.stagedSidePaneInputAt : undefined;

    const { writerType, analyzerType, plannerType } = resolveDirectorSubagentTypes(config.directorSubagentType);
    const writerModel = writerType === 'self' ? undefined : resolveDirectorWriterModel(config.writerModel);
    const writerModelArg = writerModel ? `, Model="${writerModel}"` : '';
    const useStopHook = (config.writerCommitMode ?? 'plain_text_stop_hook') === 'plain_text_stop_hook';
    const writerPrompt = useStopHook
      ? `开始 [turn:${ticket.ticket}]，请直接以纯文本输出本轮完整剧情正文与所有预设标签，严禁调用任何工具（包括 story_commit_turn），输出完成后本地 Stop 钩子会自动落盘至侧边栏。`
      : `开始 [turn:${ticket.ticket}]，本轮所有输出内容均通过调用 story_commit_turn 完整包裹并提交至侧边栏。`;

    // ---- Writer lease evaluation (cross-turn subagent reuse) ----
    const leasePreset = activeCtx.presetId ? storage.getPreset(activeCtx.presetId) : null;
    const leaseLorebooks = storage.resolveEffectiveLorebooks(card, config);
    const leaseContentKey = computeLeaseContentKey({ card, preset: leasePreset, lorebooks: leaseLorebooks });
    const existingLease = session.writerLease;
    const writerOwnedByThisWindow = isLeaseOwnedByWindow(existingLease, convId);
    const measuredContextTokens = existingLease
      ? measureConversationContextTokens(existingLease.conversationId)
      : 0;
    const transcriptLayoutKnown = hasConversationTranscriptLayout();
    const isConversationAlive = (lease: { turnsServed: number; conversationId: string }): boolean =>
      lease.turnsServed === 0 ||
      !transcriptLayoutKnown ||
      Boolean(resolveConversationTranscriptPath(lease.conversationId));
    const leasePolicy = resolveLeasePolicy(config, 'writer');
    const leaseVerdict = evaluateLease({
      lease: existingLease,
      policy: leasePolicy,
      storyKey: leaseStoryKey,
      contextSignature: computeLeaseSignature({
        storyKey: leaseStoryKey,
        cardId: card.id,
        personaKey: `${config.userName}|${config.userPersona}`,
        presetId: leasePreset?.id ?? '',
        contextEpoch: session.storyContextEpoch ?? 0,
        extra: config.writerModel ?? '',
        contentKey: leaseContentKey,
      }),
      servedFloorsHash: computeServedFloorsHash(storyTurnsForLease, existingLease?.servedFloor ?? 0),
      measuredContextTokens,
      rootConversationId: convId,
      currentFloorCount: storyTurnsForLease.length,
      conversationAlive: existingLease ? isConversationAlive(existingLease) : true,
    });
    const reuseWriter = config.writerLeaseMaxTurns !== 1 && leaseVerdict.usable && Boolean(existingLease);
    const retiredWriterLease = !reuseWriter && existingLease && writerOwnedByThisWindow ? existingLease : undefined;
    if (reuseWriter && existingLease) {
      const writerSession = storage.getSession(existingLease.conversationId);
      writerSession.writerTurnBinding = {
        turnId: ticket.ticket,
        rootConversationId: existingLease.rootConversationId ?? convId,
        requiresDelta: true,
      };
      writerSession.stopHookTicketId = ticket.ticket;
      writerSession.stopHookCommittedTurnId = undefined;
      writerSession.writerUserMessage = dispatchedInput;
      storage.saveSession(writerSession);
      session.writerLease = {
        ...existingLease,
        contextTokens: Math.max(existingLease.contextTokens ?? 0, measuredContextTokens),
        lastUsedAt: Date.now(),
        pendingReuseTurnId: ticket.ticket,
        pendingReuseFloorCount: storyTurnsForLease.length,
      };
    } else if (existingLease) {
      session.writerLease = undefined;
    }
    storage.saveSession(session);

    // ---- Scheduled Story Director evaluation ----
    const analyzerCfg = resolvePeriodicAnalyzerConfig(config.periodicAnalyzer);
    const analyzerEnabled = analyzerCfg.enabled;
    const tableDbEnabled = resolveTableDatabaseConfig(config.tableDatabase).enabled;
    const plotPlannerActive = isPlotPlannerEffectivelyEnabled(config);
    const directorFloors = storyTurnsForLease.length;
    const directorState = ensureDirectorState(storage.getStoryDirectorState(leaseStoryKey), directorFloors);
    const directorDue = plotPlannerActive && isDirectorDue(directorState, directorFloors);

    const plannerSubagentActive = plotPlannerActive && analyzerCfg.executor !== 'external_api';
    const existingPlannerLease = shared.plannerLease;
    const plannerOwnedByThisWindow = isLeaseOwnedByWindow(existingPlannerLease, convId);
    const plannerMeasured = existingPlannerLease
      ? measureConversationContextTokens(existingPlannerLease.conversationId)
      : 0;
    const plannerVerdict = evaluateLease({
      lease: existingPlannerLease,
      policy: resolveLeasePolicy(config, 'planner'),
      storyKey: leaseStoryKey,
      contextSignature: computeLeaseSignature({
        storyKey: leaseStoryKey,
        cardId: card.id,
        personaKey: `${config.userName}|${config.userPersona}`,
        presetId: leasePreset?.id ?? '',
        contextEpoch: shared.storyContextEpoch ?? 0,
        extra: resolvePlotPlannerConfig(config.plotPlanner).subagentModel ?? 'inherit',
        contentKey: leaseContentKey,
      }),
      servedFloorsHash: computeServedFloorsHash([], 0),
      measuredContextTokens: plannerMeasured,
      rootConversationId: convId,
      conversationAlive: existingPlannerLease ? isConversationAlive(existingPlannerLease) : true,
    });
    const reusePlanner =
      config.plannerLeaseMaxTurns !== 1 &&
      plannerSubagentActive &&
      plannerVerdict.usable &&
      Boolean(existingPlannerLease);
    const retiredPlannerLease =
      !reusePlanner && existingPlannerLease && plannerOwnedByThisWindow ? existingPlannerLease : undefined;
    let plannerRetireNote = '';
    if (!reusePlanner && existingPlannerLease) {
      shared.plannerLease = undefined;
      storage.saveSession(shared);
      if (retiredPlannerLease && (!plannerSubagentActive || !dispatchedInput || !directorDue)) {
        plannerRetireNote = ` First retire the spent story-plot-planner subagent: ${formatLeaseRetire('planner', retiredPlannerLease.conversationId)}.`;
      }
    }

    const disableReuse = config.writerLeaseMaxTurns === 1;
    const writerStep = reuseWriter && existingLease
      ? `Reuse the running story-writer subagent for this turn: send_message(Recipient="${existingLease.conversationId}", Message=${JSON.stringify(formatLeaseWakeUp('writer', ticket.ticket))}), wait for its reply, and reply with only the 1-line floor index. Do NOT kill it — the plugin retires it automatically when its lease expires.`
      : retiredWriterLease
        ? `The previous story-writer subagent is spent: first ${formatLeaseRetire('writer', retiredWriterLease.conversationId)}, then delegate this story turn to \`${writerType}\` via invoke_subagent(TypeName="${writerType}", Role="Story Turn Writer"${writerModelArg}, Prompt=${JSON.stringify(writerPrompt)}), wait for completion${disableReuse ? ', clean up the subagent,' : ''}, and reply with only the 1-line floor index.`
        : disableReuse
          ? `Delegate this story turn to \`${writerType}\` via invoke_subagent(TypeName="${writerType}", Role="Story Turn Writer"${writerModelArg}, Prompt=${JSON.stringify(writerPrompt)}), wait for completion, clean up the subagent, and reply with only the 1-line floor index.`
          : `Delegate this story turn to \`${writerType}\` via invoke_subagent(TypeName="${writerType}", Role="Story Turn Writer"${writerModelArg}, Prompt=${JSON.stringify(writerPrompt)}), wait for completion, and reply with only the 1-line floor index. Keep this writer alive for the following turns; the plugin retires it automatically.`;

    const routerHeader = reuseWriter
      ? '[Story Director · Turn Router · Reuse]'
      : retiredWriterLease
        ? '[Story Director · Turn Router · Replace]'
        : '[Story Director · Turn Router]';

    const postCommitAnalysisNote =
      (analyzerEnabled || tableDbEnabled) && analyzerCfg.executor === 'subagent'
        ? ` If the writer reply includes [PENDING_ANALYSIS:<count> model=<tier>...] (optional type=<agent>), dispatch \`${analyzerType}\` (or the specified type) via invoke_subagent(TypeName="${analyzerType}", Role="Story Background Analyzer", Model="<tier>", Prompt="${ANALYZER_PROMPT_MARKER} 执行当前待处理的后台档案分析任务，并通过 story_update_state 提交结果。"), wait for completion, kill it, repeat while [REMAINING:N] > 0 and the reply does not carry [BUDGET_EXHAUSTED], then strip the tag and reply with only the 1-line floor index.`
        : '';

    if (directorDue && dispatchedInput) {
      const plotModel = resolvePlotPlannerConfig(config.plotPlanner).subagentModel ?? 'inherit';
      if (analyzerCfg.executor === 'external_api') {
        return {
          injectSteps: [
            {
              systemMessage: {
                systemMessage:
                  `[Story Director · Two-Stage Plot + Turn Router] Step 1: Run pre-generation plot planning via call_mcp_tool(ServerName="tavern-in-agy_tavern-in-agy", ToolName="story_get_state", Arguments={"runPlotPlan": true}). Step 2: ${writerStep}${plannerRetireNote}${postCommitAnalysisNote}`,
              },
            },
          ],
        };
      }
      enqueuePlotPlanSubagentJob(storage, {
        storyKey: leaseStoryKey,
        cardId: card.id,
        userInput: dispatchedInput,
        inputHash: hashText(dispatchedInput),
        runFloor: directorFloors,
      });
      if (reusePlanner && existingPlannerLease) {
        const latestShared = storage.getSession('default');
        if (latestShared.plannerLease?.conversationId === existingPlannerLease.conversationId) {
          latestShared.plannerLease = {
            ...latestShared.plannerLease,
            contextTokens: Math.max(latestShared.plannerLease.contextTokens ?? 0, plannerMeasured),
            lastUsedAt: Date.now(),
            pendingReuseTurnId: ticket.ticket,
          };
          storage.saveSession(latestShared);
        }
      }
      const plannerStep = reusePlanner && existingPlannerLease
        ? `Reuse the running story-plot-planner subagent: send_message(Recipient="${existingPlannerLease.conversationId}", Message=${JSON.stringify(formatLeaseWakeUp('planner', ticket.ticket))}), wait for its reply, and do NOT kill it — the plugin retires it automatically.`
        : retiredPlannerLease
          ? `The previous story-plot-planner subagent is spent: first ${formatLeaseRetire('planner', retiredPlannerLease.conversationId)}, then dispatch \`${plannerType}\` via invoke_subagent(TypeName="${plannerType}", Role="Story Plot Planner", Model="${plotModel}", Prompt="${PLOT_PROMPT_MARKER} 执行前置剧情规划并通过 story_update_state 提交结果。"), and wait for completion.`
          : `Dispatch \`${plannerType}\` via invoke_subagent(TypeName="${plannerType}", Role="Story Plot Planner", Model="${plotModel}", Prompt="${PLOT_PROMPT_MARKER} 执行前置剧情规划并通过 story_update_state 提交结果。"), wait for completion, and keep it alive for the following turns; the plugin retires it automatically.`;
      return {
        injectSteps: [
          {
            systemMessage: {
              systemMessage:
                `[Story Director · Two-Stage Plot + Turn Router] Step 1: ${plannerStep} Step 2: ${writerStep}${postCommitAnalysisNote}`,
            },
          },
        ],
      };
    }

    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: `${routerHeader} ${writerStep}${plannerRetireNote}${postCommitAnalysisNote}`,
          },
        },
      ],
    };
  }

  // Non-director same-turn deduplication via transcript USER_INPUT step stamp
  // prevents a 2nd PreInvocation injection right after story_commit_turn returns within the same user turn.
  const nonDirectorUserStep = currentUserStepStamp;
  if (nonDirectorUserStep && session.lastDispatchedUserStep === nonDirectorUserStep) {
    return {};
  }

  const preset = activeCtx.presetId ? storage.getPreset(activeCtx.presetId) : null;
  const lorebooks: Lorebook[] = storage.resolveEffectiveLorebooks(card, config);

  // Defensively merge transcript texts with local recentMessages cache
  const transcript = readRecentTranscriptMessages(payload.transcriptPath, 30);
  const transcriptTexts = transcript.map((m) => m.text);
  const latestOptions = extractWaveOptions(transcriptTexts);
  if (latestOptions.length > 0) {
    session.latestOptions = latestOptions;
  }

  // Fallback ONLY: apply `<update>` blocks that `story_commit_turn` has not already applied,
  // scoped by `cardId#slotId` so non-idempotent ops (`_.add` / `_.insert`) never double-apply
  // and stale signatures from another card/slot never lock out a fresh playthrough.
  const activeSlotForScope = activeCtx.slotId || config.activeChatSlots?.[card.id] || 'default';
  const streamScope = `${card.id}#${activeSlotForScope}`;
  const scopeSwitched = session.sessionStartCardId !== card.id;
  const committedSig = session.lastCommittedMvuSignature ?? '';
  const sigSep = committedSig.indexOf('|');
  const committedScope = sigSep > 0 ? committedSig.slice(0, sigSep) : '';
  const committedHash = sigSep > 0 ? committedSig.slice(sigSep + 1) : '';
  const lastText = transcriptTexts[transcriptTexts.length - 1];
  const lastMvuSig = lastText ? computeMvuBlockSignature(lastText) : '';
  const lastMvuKey = lastMvuSig ? `${streamScope}|${lastMvuSig}` : '';
  const tailFromOtherScope =
    Boolean(committedScope) &&
    committedScope !== streamScope &&
    Boolean(committedHash) &&
    lastMvuSig === committedHash;
  let clearedStaleCommittedSig = false;
  if (!scopeSwitched && !tailFromOtherScope && lastText && lastMvuKey) {
    if (committedScope && committedScope !== streamScope) {
      session.lastCommittedMvuSignature = undefined;
      clearedStaleCommittedSig = true;
    }
    const alreadyApplied =
      lastMvuKey === session.lastCommittedMvuSignature ||
      lastMvuKey === session.lastFallbackMvuSignature;
    if (!alreadyApplied) {
      const mvuRes = applyMvuUpdates(session.statData, lastText);
      if (mvuRes.appliedCount > 0) {
        session.statData = mvuRes.statData;
        session.lastFallbackMvuSignature = lastMvuKey;
      }
    }
  }

  const currentPresetId = preset?.id ?? '';
  const needsStart = session.sessionStartCardId !== card.id || session.sessionStartPresetId !== currentPresetId;
  const nonDirStoryKey = resolveStoryKey(card.id, activeSlotForScope);
  const storyLog = new StoryLogStore(storage.rootDir);
  const pendingForkNow = needsStart ? storage.peekPendingFork() : null;
  const pendingFork =
    pendingForkNow && pendingForkNow.cardId === card.id ? storage.consumePendingFork() : null;
  const selection = choiceNumber(lastUserInput);
  const loadedTurns =
    pendingFork?.turns ?? (needsStart || selection ? storyLog.readTurns(nonDirStoryKey) : undefined);
  const context = loadedTurns && buildStoryInput(loadedTurns, lastUserInput, config, card, nonDirStoryKey);
  let promptInput = context?.userInput ?? lastUserInput;
  if (promptInput === lastUserInput && selection && !pendingFork && !loadedTurns?.length) {
    const previous = [...transcript].reverse().find((m) => m.assistant);
    if (previous) promptInput = withSelectedAction(lastUserInput, undefined, previous.text);
  }
  if ((scopeSwitched || pendingFork) && context) {
    session.recentMessages = recentStoryMessages(context.history, 10);
  }
  const nextRecent = [...session.recentMessages, promptInput].slice(-20);
  const scanMessages =
    transcript.length > 0 && !pendingFork
      ? [
          ...transcript
            .slice(-10)
            .map((m) => (m.assistant ? cleanAssistantHistory(m.text) : m.text))
            .filter(Boolean),
          promptInput,
        ]
      : nextRecent;

  let sessionStartPrefix = '';
  if (needsStart && context) {
    const activeRegexScripts = resolveRegexScripts(storage.getGlobalRegexScripts(), preset, card);
    if (pendingFork) {
      session.state = { ...session.state, ...pendingFork.state };
      if (pendingFork.statData) {
        session.statData = { ...pendingFork.statData };
      }
    }
    const greetingDepth = countHistoryMessages(context.history) + 1;
    const resumedStoryBlock =
      context.history.length > 0
        ? storyLog.formatForForkResume(
            context.history,
            card.name,
            config.userName || 'User',
            { maxContextTokens: 150_000, memoryPlugin: config.memoryPlugin, depthOffset: 1 },
            activeRegexScripts,
          )
        : '';

    const startBundle = assembleSessionStart({
      config,
      card,
      preset,
      lorebooks,
      session,
      resumedStoryBlock,
      recentTurnTexts: scanMessages,
      slotId: activeCtx.slotId,
      commitConversationId: convId !== 'default' ? convId : undefined,
      regexScripts: activeRegexScripts,
      greetingDepth,
    });
    session.variables = startBundle.variables;
    session.statData = startBundle.statData;
    session.sessionStartCardId = card.id;
    session.sessionStartPresetId = currentPresetId;
    if (config.enablePostHistoryInjection) {
      session.lastPostHistoryTurn = session.turnCount + 1;
    }
    for (const key of startBundle.triggeredLorebookKeys) {
      session.injectedLorebookTurns[key] = session.turnCount + 1;
    }
    sessionStartPrefix = startBundle.systemMessage;
  }

  const bundle = assemblePreInvocation({
    config,
    card,
    preset,
    lorebooks,
    session,
    recentMessages: scanMessages,
  });

  session.turnCount += 1;
  session.lastUserInputHash = inputHash;
  session.lastDispatchedUserStep = nonDirectorUserStep ?? undefined;
  session.recentMessages = nextRecent;
  session.variables = bundle.variables;
  for (const key of bundle.triggeredLorebookKeys) {
    session.injectedLorebookTurns[key] = session.turnCount;
  }
  if (bundle.injectedPostHistory) {
    session.lastPostHistoryTurn = session.turnCount;
  }
  if (bundle.injectedState) {
    session.lastStateInjectedHash = bundle.stateHash;
  }

  storage.saveSession(session);
  const sharedForCommit = storage.getSession('default');
  sharedForCommit.lastUserInputForCommit = lastUserInput;
  if (clearedStaleCommittedSig && sharedForCommit.lastCommittedMvuSignature === committedSig) {
    sharedForCommit.lastCommittedMvuSignature = undefined;
  }
  storage.saveSession(sharedForCommit);

  const choiceNote = promptInput === lastUserInput ? '' : promptInput.slice(lastUserInput.length).trim();
  const combinedMessage = [sessionStartPrefix, bundle.systemMessage, choiceNote]
    .filter((s) => s && s.trim().length > 0)
    .join('\n\n---\n\n');

  const chunks = splitIntoInjectChunks(combinedMessage, 20480);
  if (chunks.length === 0) {
    return {};
  }

  return {
    injectSteps: chunks.map((chunk) => ({
      systemMessage: {
        systemMessage: chunk,
      },
    })),
  };
}

async function main(): Promise<void> {
  const raw = (await readStdin()).trim();
  const payload: PreInvocationInput = raw ? JSON.parse(raw) : {};
  const storage = new TavernStorage(
    resolveDataDir(undefined, {
      transcriptPath: payload.transcriptPath,
      artifactDirectoryPath: payload.artifactDirectoryPath,
    }),
  );
  const result = handlePreInvocation(payload, storage);
  process.stdout.write(JSON.stringify(result));
}

if (isDirectMain(import.meta.url)) {
  main().catch(() => {
    process.stdout.write(JSON.stringify({}));
  });
}
