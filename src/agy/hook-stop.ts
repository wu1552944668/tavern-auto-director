import { isDirectMain } from './is-direct-main.js';
import { extractWaveOptions, readLatestAssistantReplyFromTranscript } from './transcript-reader.js';
import { TavernStorage } from '../core/storage.js';
import { StoryLogStore, resolveStoryKey } from '../core/story-log.js';
import { applyMvuUpdates, computeMvuBlockSignature } from '../core/mvu-engine.js';
import { extractMemorySummary } from '../core/memory-engine.js';
import {
  cloneCharacterMatrix,
  expireStaleCharacterVariables,
  extractAndStripCharacterStateUpdates,
  mergeCharacterMatrix,
} from '../core/character-matrix.js';
import { ensureDirectorState } from '../core/story-director.js';
import { buildChronicleSnapshotFromDirector } from '../core/chronicle-spine.js';
import { closeDanglingCotTags, validateNarrativeHasProse } from '../core/regex-engine.js';
import {
  applyRewriteText,
  compileRewritePlan,
  createDeterministicRewriteRng,
} from '../core/rewrite-engine.js';
import { computeServedFloorsHash } from '../core/writer-lease.js';
import { evaluatePostCommitBackgroundWork } from './analyzer-runner.js';
import { resolveDirectorSubagentTypes } from '../core/types.js';
import { dispatchImTurnOutput } from './im-dispatcher.js';

export interface StopHookInput {
  conversationId?: string;
  rootConversationId?: string;
  transcriptPath?: string;
  executionNum?: number;
  terminationReason?: string;
  error?: string;
  fullyIdle?: boolean;
  continuationActive?: boolean;
}

export interface StopHookOutput {
  decision?: 'continue';
  reason?: string;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function handleStopHook(
  payload: StopHookInput,
  storage = new TavernStorage(),
): Promise<StopHookOutput> {
  const config = storage.getConfig();
  const commitMode = config.writerCommitMode ?? 'plain_text_stop_hook';
  if (!config.enabled || commitMode !== 'plain_text_stop_hook') {
    return {};
  }

  const convId = payload.conversationId?.trim();
  if (!convId || convId === 'default') {
    return {};
  }

  const writerSession = storage.getSession(convId);
  // Only intercept Director-spawned plain-text RP writer subagents; leave Auto-Director, Novel-Sim,
  // Chapter-Rewrite, World-Forge, Director-Advisor, main chats, and coding sessions untouched.
  if (!writerSession.isWriterSubagent || writerSession.writerUsesMcpTool) {
    return {};
  }

  const boundTicketId = writerSession.stopHookTicketId;
  if (
    payload.continuationActive ||
    (boundTicketId && writerSession.stopHookCommittedTurnId === boundTicketId) ||
    (!boundTicketId && Boolean(writerSession.stopHookCommittedTurnId))
  ) {
    if (writerSession.stopHookCommittedTurnId) {
      writerSession.stopHookCommittedTurnId = undefined;
      storage.saveSession(writerSession);
    }
    return {};
  }

  if (payload.terminationReason === 'USER_CANCELED' || payload.terminationReason === 'ERROR') {
    return {};
  }

  const targetConvId = writerSession.parentConversationId || 'default';
  const activeCtx = storage.resolveActiveContext(targetConvId, config);
  const parentSession =
    activeCtx.isWindowBound && targetConvId !== 'default'
      ? storage.getSession(targetConvId)
      : storage.getSession('default');

  // Respect explicit side-pane cancellation ("⏹ 取消回复")
  if (parentSession.turnCancelledAt) {
    parentSession.turnCancelledAt = undefined;
    parentSession.activeTask = undefined;
    storage.saveSession(parentSession);
    return {};
  }

  const reply = readLatestAssistantReplyFromTranscript(payload.transcriptPath);
  if (!reply || !reply.content) {
    return {};
  }

  // If the subagent emitted only a 1-line neutral receipt (story_commit_turn / world-forge / director-advisor / rewrite), never commit it as a story floor
  const trimmedReply = reply.content.trim();
  if (
    trimmedReply.length < 180 &&
    (/^(?:✦\s*第\s*#\d+\s*楼|🧪|🎬|✏️|🛡️)/.test(trimmedReply) ||
      /(?:工坊(?:增量)?提案|导演参谋回复|两步人物驱动规划).*(?:已送达侧边栏|回执主|回报主)/.test(trimmedReply))
  ) {
    return {};
  }

  // Reject CoT-only / unclosed-<think_nya> replies in Stop-Hook mode and prompt the writer once to finish prose
  const proseCheck = validateNarrativeHasProse(reply.content);
  if (!proseCheck.ok) {
    const retryKey = `cot_retry:${boundTicketId ?? payload.executionNum ?? 'once'}`;
    if (writerSession.stopHookCommittedTurnId !== retryKey) {
      writerSession.stopHookCommittedTurnId = retryKey;
      storage.saveSession(writerSession);
      return {
        decision: 'continue',
        reason: `${proseCheck.reason}，尚未写入侧边栏。请立即闭合思维链并直接输出本轮完整的故事正文（不要重复刚才的思考内容）。`,
      };
    }
    // Already retried once and still no prose: abort cleanly without polluting the story log
    writerSession.stopHookCommittedTurnId = boundTicketId ?? 'aborted_cot_only';
    storage.saveSession(writerSession);
    return {};
  }

  const cardId = writerSession.writerCardId || activeCtx.cardId;
  if (!cardId) {
    return {};
  }
  const slotId = writerSession.writerSlotId || activeCtx.slotId || 'default';
  const storyKey = resolveStoryKey(cardId, slotId);

  const healedNarrative = closeDanglingCotTags(reply.content);
  const mvuSig = computeMvuBlockSignature(healedNarrative);
  let nextStatData = { ...(parentSession.statData ?? {}) };
  let cleanedText = healedNarrative;
  if (mvuSig && mvuSig !== parentSession.lastCommittedMvuSignature) {
    const mvuRes = applyMvuUpdates(nextStatData, healedNarrative);
    nextStatData = mvuRes.statData;
    cleanedText = mvuRes.cleanedText || healedNarrative;
    parentSession.lastCommittedMvuSignature = mvuSig;
  }

  const extractedMem = extractMemorySummary(cleanedText);
  const afterMem =
    extractedMem.matchedTag === 'memory_summary' ? extractedMem.strippedText : cleanedText;
  const { strippedText: rawPersistedNarrative, updates: charUpdates } =
    extractAndStripCharacterStateUpdates(afterMem);
  // Post-strip invariant: never allow metadata stripping to accidentally destroy validated story prose
  let persistedNarrative = validateNarrativeHasProse(rawPersistedNarrative).ok
    ? rawPersistedNarrative
    : afterMem;
  if (config.rewriteEngine?.enabled && config.rewriteEngine.applyOnCommit !== false) {
    const rewriteDoc = storage.getRewriteDocument();
    if (rewriteDoc) {
      const plan = compileRewritePlan(rewriteDoc, { presetName: config.rewriteEngine.activePreset });
      if (plan.processors.length > 0) {
        const seed = (Date.now() ^ (persistedNarrative.length * 2654435761)) >>> 0;
        persistedNarrative = applyRewriteText(persistedNarrative, plan, {
          rng: createDeterministicRewriteRng(seed),
        }).text;
      }
    }
  }
  const parsedOptions = extractWaveOptions([persistedNarrative]);

  const storyLog = new StoryLogStore(storage.rootDir);
  const nextFloorIndex = storyLog.countTurns(storyKey) + 1;
  let latestDirectorState = storage.getStoryDirectorState(storyKey);
  const expiredStopCheck =
    charUpdates.length === 0 && latestDirectorState?.characterMatrix?.length
      ? expireStaleCharacterVariables(latestDirectorState.characterMatrix, nextFloorIndex)
      : null;
  if (charUpdates.length > 0 || expiredStopCheck?.expiredAny) {
    const dirBase = ensureDirectorState(latestDirectorState, nextFloorIndex);
    if (dirBase.initialCharacterMatrix === undefined) {
      dirBase.initialCharacterMatrix = cloneCharacterMatrix(dirBase.characterMatrix ?? []) ?? [];
    }
    if (charUpdates.length > 0) {
      dirBase.characterMatrix = mergeCharacterMatrix(
        dirBase.characterMatrix,
        charUpdates,
        nextFloorIndex,
      );
    } else if (expiredStopCheck?.expiredAny) {
      dirBase.characterMatrix = expiredStopCheck.matrix;
    }
    dirBase.updatedAt = new Date().toISOString();
    latestDirectorState = storage.saveStoryDirectorState(storyKey, dirBase);
  }
  const chronSnapForTurn = buildChronicleSnapshotFromDirector(latestDirectorState);
  const committedTurn = storyLog.appendTurn(storyKey, {
    userMessage: writerSession.writerUserMessage || parentSession.lastUserInputForCommit || undefined,
    narrative: persistedNarrative,
    thought: reply.thinking,
    memorySummary: extractedMem.summary || undefined,
    statData: nextStatData,
    ...(latestDirectorState?.characterMatrix
      ? { characterMatrixSnapshot: cloneCharacterMatrix(latestDirectorState.characterMatrix) }
      : {}),
    ...(chronSnapForTurn ? { chronicleSnapshot: chronSnapForTurn } : {}),
    ...(latestDirectorState?.directive?.trim()
      ? { directorDirective: latestDirectorState.directive.trim() }
      : {}),
    statsSnapshot: {
      location: parentSession.state.location,
      timeOfDay: parentSession.state.timeOfDay,
      mood: parentSession.state.mood,
      outfit: parentSession.state.outfit,
      affection: parentSession.state.affection,
    },
    options: parsedOptions.length > 0 ? parsedOptions : undefined,
  });

  const allTurnsAfterCommit = storyLog.readTurns(storyKey);
  parentSession.turnCount = allTurnsAfterCommit.length;
  if (parentSession.writerLease) {
    parentSession.writerLease.turnsServed = (parentSession.writerLease.turnsServed ?? 0) + 1;
    parentSession.writerLease.servedFloor = committedTurn.index;
    parentSession.writerLease.servedFloorsHash = computeServedFloorsHash(
      allTurnsAfterCommit,
      committedTurn.index,
    );
    parentSession.writerLease.lastUsedAt = Date.now();
    parentSession.writerLease.pendingReuseTurnId = undefined;
    parentSession.writerLease.pendingReuseFloorCount = undefined;
  }
  parentSession.statData = nextStatData;
  parentSession.lastUserInputForCommit = undefined;
  parentSession.latestOptions = parsedOptions;
  parentSession.directorTurnState = 'committed';
  parentSession.directorCommittedAt = Date.now();
  parentSession.activeTask = {
    kind: parentSession.activeTask?.kind ?? 'writer',
    phase: 'done',
    label: '✓ 已落盘',
    startedAt: parentSession.activeTask?.startedAt ?? Date.now(),
    updatedAt: Date.now(),
    toolCalls: parentSession.activeTask?.toolCalls,
    committedChars: persistedNarrative.trim().length,
    committedFloor: committedTurn.index,
  };
  storage.saveSession(parentSession);

  writerSession.stopHookCommittedTurnId = boundTicketId ?? committedTurn.turnId;
  storage.saveSession(writerSession);

  const activeCard = storage.getCard(cardId);
  const analyzerEval = evaluatePostCommitBackgroundWork(storage, {
    card: activeCard,
    storyKey,
    turns: allTurnsAfterCommit,
  });
  const backgroundPending =
    analyzerEval.queuedCount > 0 && analyzerEval.tableDbCount + analyzerEval.rubyCount > 0
      ? { tableDb: analyzerEval.tableDbCount, ruby: analyzerEval.rubyCount }
      : undefined;
  const globalSharedForIm = targetConvId === 'default' ? parentSession : storage.getSession('default');
  const turnSource = parentSession.lastTurnSource ?? globalSharedForIm.lastTurnSource ?? 'ui';
  const turnImTarget = parentSession.lastTurnImTarget ?? globalSharedForIm.lastTurnImTarget;
  // Clear one-shot IM turn origin after capturing
  if (parentSession.lastTurnSource || parentSession.lastTurnImTarget) {
    parentSession.lastTurnSource = undefined;
    parentSession.lastTurnImTarget = undefined;
    storage.saveSession(parentSession);
  }
  if (targetConvId !== 'default' && (globalSharedForIm.lastTurnSource || globalSharedForIm.lastTurnImTarget)) {
    globalSharedForIm.lastTurnSource = undefined;
    globalSharedForIm.lastTurnImTarget = undefined;
    storage.saveSession(globalSharedForIm);
  }
  // Fire outbound IM push (await best-effort with short timeout so hook process exits cleanly after delivery)
  await dispatchImTurnOutput(storage, {
    turn: committedTurn,
    charName: activeCard?.name,
    userName: config.userName,
    avatarDataUrl: activeCard?.avatarDataUrl,
    turnSource,
    turnImTarget,
    ...(backgroundPending ? { backgroundPending } : {}),
  }).catch(() => undefined);

  const { analyzerType } = resolveDirectorSubagentTypes(config.directorSubagentType);
  const pendingTag =
    analyzerEval.queuedCount > 0 && analyzerEval.subagentModel
      ? ` [PENDING_ANALYSIS:${analyzerEval.queuedCount} model=${analyzerEval.subagentModel} type=${analyzerType}]`
      : '';

  const floorReceipt = `✦ 第 #${committedTurn.index} 楼已落笔至侧边栏${pendingTag}`;
  return {
    decision: 'continue',
    reason:
      `本轮正文已由本地 Stop 钩子自动落盘至侧边栏（第 #${committedTurn.index} 楼）。` +
      `请严禁调用任何工具，严禁重复任何正文内容，现在只回复下面这一行内容并立刻结束：\n${floorReceipt}`,
  };
}

async function main(): Promise<void> {
  const raw = (await readStdin()).trim();
  const payload: StopHookInput = raw ? (JSON.parse(raw) as StopHookInput) : {};
  const result = await handleStopHook(payload);
  process.stdout.write(JSON.stringify(result));
}

if (isDirectMain(import.meta.url)) {
  main().catch(() => {
    process.stdout.write(JSON.stringify({}));
  });
}
