import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TavernStorage, resolveDataDir } from '../core/storage.js';
import {
  assembleSessionStart,
  splitIntoInjectChunks,
} from '../core/prompt-assembler.js';
import { StoryLogStore, resolveStoryKey } from '../core/story-log.js';
import { buildForgeReferenceDigest } from '../core/forge-engine.js';
import type { DispatchTicket, Lorebook } from '../core/types.js';

export interface SessionStartInput {
  conversationId?: string;
  workspacePaths?: string[];
  transcriptPath?: string;
  artifactDirectoryPath?: string;
}

export interface HookOutput {
  injectSteps?: Array<{ systemMessage: { systemMessage: string } }>;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Assembles and injects the complete L1/L2/L3 story-writer context from a claimed
 * one-time `DispatchTicket` (invoked on story-writer's first PreInvocation).
 * Zero reads/writes to shared `sessions/default.json` when the parent window is bound.
 */
export function buildWriterTicketInjection(
  ticket: DispatchTicket,
  writerConvId: string,
  storage: TavernStorage,
): HookOutput {
  const config = storage.getConfig();
  if (!config.enabled) {
    return {};
  }

  const targetConvId = ticket.conversationId || 'default';

  // Isolated World-Forge Console subagent ticket (zero main-window NSFW leak)
  if (ticket.ticketKind === 'world_forge' && ticket.forgeTask) {
    const task = ticket.forgeTask;
    const parentSession = storage.getSession(targetConvId);
    const writerSession = storage.getSession(writerConvId);
    writerSession.isWriterSubagent = true;
    writerSession.parentConversationId = targetConvId;
    storage.saveSession(writerSession);

    const sections: string[] = [];
    // Reuse active preset's creative/framing prompts when available so NSFW card/lorebook authoring works smoothly
    const presetId = ticket.presetId !== undefined ? ticket.presetId : config.activePresetId;
    const preset = presetId ? storage.getPreset(presetId) : null;
    if (preset && preset.prompts.length > 0) {
      const framing = preset.prompts
        .filter((p) => p.enabled && p.content.trim().length > 0 && p.content.length <= 2000)
        .slice(0, 6)
        .map((p) => p.content.trim())
        .join('\n\n');
      if (framing) {
        sections.push(`<!-- Active Preset Framing -->\n${framing}`);
      }
    }

    const modeDesc =
      task.mode === 'collaborate'
        ? '协作起草模式（严格按用户指示逐步累加，不私自胡乱扩写，回复末尾给出 2~3 个具体补充引导方向）'
        : task.mode === 'self_check'
          ? '一键自查去八股模式（扫描目标资产中的 AI 八股、模糊词、机械微表情、设定自相矛盾与高频噪音触发词，并直接给出修订版 stagedPatch）'
          : '精准局部修改模式（在原资产基础上精准增/改/删指定条目或字段，修改开场白时保留原文骨架做局部增删改，绝不无故推倒重写）';

    sections.push(
      `[Forge Console Task · 隔离写卡工坊任务]`,
      `- 工作模式：${modeDesc}`,
      `- 目标类型：${task.targetType} | 目标ID：${task.targetId} | 名称：${task.targetName}`,
      `- 归属会话 conversationId：${targetConvId}`,
    );

    // Inject full target asset content privately
    if (task.targetType === 'card' || task.targetType === 'embedded_lorebook') {
      const targetCard = storage.getCard(task.targetId);
      if (targetCard) {
        sections.push(
          `\n## 当前目标角色卡原文（仅隔离写手可见）\n` +
            `- Name: ${targetCard.name}\n` +
            `- Description (${targetCard.description.length}字):\n${targetCard.description.slice(0, 12000)}\n` +
            `- Personality:\n${targetCard.personality.slice(0, 4000)}\n` +
            `- Scenario:\n${targetCard.scenario.slice(0, 4000)}\n` +
            `- FirstMessage (#0, ${targetCard.firstMessage.length}字):\n${targetCard.firstMessage.slice(0, 6000)}\n` +
            `- AlternateGreetings (${(targetCard.alternateGreetings ?? []).length}条):\n` +
            (targetCard.alternateGreetings ?? [])
              .map((g, i) => `  [#${i + 1}] (${g.length}字): ${g.slice(0, 2000)}`)
              .join('\n'),
        );
        if (targetCard.embeddedLorebook?.entries?.length) {
          sections.push(
            `\n### 角色卡内嵌世界书（共 ${targetCard.embeddedLorebook.entries.length} 条）\n` +
              targetCard.embeddedLorebook.entries
                .map(
                  (e) =>
                    `- [uid=${e.uid}] ${e.comment || '(无备注)'} (${e.constant ? '常驻' : `绿灯 keys=${JSON.stringify(e.keys)}`}, enabled=${e.enabled !== false}, pos=${e.position}, order=${e.order}, ${e.content.length}字):\n  ${e.content.slice(0, 2000)}`,
                )
                .join('\n'),
          );
        }
      }
    } else if (task.targetType === 'lorebook') {
      const lb = storage.getLorebook(task.targetId);
      if (lb) {
        sections.push(
          `\n## 当前目标世界书原文：${lb.name}（共 ${lb.entries.length} 条，仅隔离写手可见）\n` +
            lb.entries
              .map(
                (e) =>
                  `- [uid=${e.uid}] ${e.comment || '(无备注)'} (${e.constant ? '常驻' : `绿灯 keys=${JSON.stringify(e.keys)}`}, enabled=${e.enabled !== false}, pos=${e.position}, order=${e.order}, ${e.content.length}字):\n  ${e.content.slice(0, 2000)}`,
              )
              .join('\n'),
        );
      }
    }

    // Inject mounted reference files privately
    if (task.referencePaths && task.referencePaths.length > 0) {
      const refDigests = task.referencePaths
        .slice(0, 4)
        .map((p) => buildForgeReferenceDigest(p, 10000))
        .filter(Boolean);
      if (refDigests.length > 0) {
        sections.push(`\n## 用户挂载的本地参考资料（仅供学习结构、拆条与风格，严禁抄袭无关原著剧情）\n${refDigests.join('\n\n')}`);
      }
    }

    // Include recent Forge Console conversation history for multi-turn collaboration
    const recentForgeChat = (parentSession.forgeChat ?? []).slice(-6);
    if (recentForgeChat.length > 0) {
      sections.push(
        `\n## 近期侧边栏工坊对话记录\n` +
          recentForgeChat
            .map((m) => `${m.role === 'user' ? '用户' : '工坊助手'}: ${m.content.slice(0, 1200)}`)
            .join('\n'),
      );
    }

    sections.push(
      `\n## 本次用户需求\n${task.instruction}`,
      `\n## 交付指令（主窗口零正文隔离）\n` +
        `1. 请调用 \`call_mcp_tool(ServerName="tavern-in-agy_tavern-in-agy", ToolName="forge_commit_reply", Arguments={ conversationId: "${targetConvId}", reply: "...", stagedPatch: { targetType: "${task.targetType}", targetId: "${task.targetId}", targetName: "${task.targetName}", summary: "...", lorebookOps?: [...], cardPatch?: {...} } })\` 将完整答复与可选增量补丁直接送达侧边栏工坊。\n` +
        `2. 如果只是讨论/五问梳理/方案建议，可省略 \`stagedPatch\`；如果产出了具体新增或修改条目/字段，务必填入 \`stagedPatch\` 供用户在侧边栏一键预览并批准落盘。\n` +
        `3. 完成后向主窗口仅回复 1 行纯中性技术回执（例如：\`🧪 工坊回复与提案已送达侧边栏\`），严禁在主窗口输出任何敏感设定或正文。`,
    );

    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: sections.join('\n\n'),
          },
        },
      ],
    };
  }

  const card = storage.getCard(ticket.cardId);
  if (!card) {
    return {};
  }

  const presetId = ticket.presetId !== undefined ? ticket.presetId : config.activePresetId;
  const preset = presetId ? storage.getPreset(presetId) : null;
  const lorebooks: Lorebook[] = storage.resolveEffectiveLorebooks(card, config);

  const writerSession = storage.getSession(writerConvId);
  const parentSession = storage.getSession(targetConvId);

  if (writerConvId !== targetConvId) {
    writerSession.state = { ...writerSession.state, ...parentSession.state };
    writerSession.statData = { ...(parentSession.statData ?? {}) };
  }

  // Clear stagedSidePaneInput on the parent window now that the ticket has been claimed;
  // also attach pendingAutoTurnMeta if this ticket belongs to an Auto-Director run.
  let parentDirty = false;
  if (parentSession.stagedSidePaneInput || parentSession.stagedSidePaneInputAt) {
    parentSession.stagedSidePaneInput = undefined;
    parentSession.stagedSidePaneInputAt = undefined;
    parentDirty = true;
  }
  if (ticket.autoTurnMeta) {
    parentSession.pendingAutoTurnMeta = ticket.autoTurnMeta;
    parentDirty = true;
  } else if (parentSession.pendingAutoTurnMeta) {
    parentSession.pendingAutoTurnMeta = undefined;
    parentDirty = true;
  }
  if (parentDirty) {
    storage.saveSession(parentSession);
  }

  writerSession.isWriterSubagent = true;
  writerSession.parentConversationId = targetConvId;

  let resumedStoryBlock = '';
  const recentTurnTexts: string[] = [];
  const storyLog = new StoryLogStore(storage.rootDir);
  const activeRegexScripts = [
    ...(preset?.regexScripts ?? []),
    ...(card.regexScripts ?? []),
  ];
  const isAdvisor = ticket.ticketKind === 'director_advisor';
  const activeSlot = ticket.slotId || config.activeChatSlots?.[card.id] || 'default';
  const storyKey = resolveStoryKey(card.id, activeSlot);
  const allGreetings = [card.firstMessage, ...(card.alternateGreetings ?? [])];
  const rawGreetingIdx = config.activeGreetingIndices?.[storyKey] ?? 0;
  const clampedGreetingIdx = Math.max(0, Math.min(Math.max(0, allGreetings.length - 1), rawGreetingIdx));
  const selectedGreetingRaw = allGreetings[clampedGreetingIdx] ?? '';

  let latestSceneAnchor = '';
  const pendingForkNow = !isAdvisor ? storage.peekPendingFork() : null;
  const pendingFork =
    pendingForkNow && pendingForkNow.cardId === card.id ? storage.consumePendingFork() : null;
  if (pendingFork) {
    writerSession.state = { ...writerSession.state, ...pendingFork.state };
    if (pendingFork.statData) {
      writerSession.statData = { ...pendingFork.statData };
    }
    for (const t of pendingFork.turns.slice(-6)) {
      if (t.userMessage) recentTurnTexts.push(t.userMessage);
      if (t.narrative) recentTurnTexts.push(t.narrative);
    }
    const lastForkTurn = pendingFork.turns[pendingFork.turns.length - 1];
    latestSceneAnchor = lastForkTurn?.narrative || selectedGreetingRaw;
    resumedStoryBlock = storyLog.formatForForkResume(
      pendingFork.turns,
      card.name,
      config.userName || 'User',
      { maxContextTokens: 150_000, memoryPlugin: config.memoryPlugin },
      activeRegexScripts,
    );
  } else {
    const existingTurns = storyLog.readTurns(storyKey);
    if (existingTurns.length > 0) {
      for (const t of existingTurns.slice(-6)) {
        if (t.userMessage) recentTurnTexts.push(t.userMessage);
        if (t.narrative) recentTurnTexts.push(t.narrative);
      }
      const lastExistingTurn = existingTurns[existingTurns.length - 1];
      latestSceneAnchor = lastExistingTurn?.narrative || selectedGreetingRaw;
      resumedStoryBlock = storyLog.formatForForkResume(
        existingTurns,
        card.name,
        config.userName || 'User',
        { maxContextTokens: 150_000, memoryPlugin: config.memoryPlugin },
        activeRegexScripts,
      );
    } else {
      latestSceneAnchor = selectedGreetingRaw;
    }
  }
  if (selectedGreetingRaw) {
    recentTurnTexts.unshift(selectedGreetingRaw);
  }
  if (ticket.input) {
    recentTurnTexts.push(ticket.input);
  }

  const advisorMeta = isAdvisor
    ? {
        latestSceneAnchor,
        recentDirectorHistory: (parentSession.directorChat ?? [])
          .slice(-10)
          .map((m) => `[${m.role === 'user' ? '玩家' : '导演参谋'}] ${m.content}`)
          .join('\n\n'),
        customEventPoolText: (parentSession.customEventPool ?? [])
          .map((e, i) => `${i + 1}. [${e.used ? '已触发' : '待触发'}/${e.polarity ?? 'neutral'}] ${e.title}：${e.detail}`)
          .join('\n'),
        toneTags: parentSession.directorToneTags ?? [],
      }
    : undefined;

  const bundle = assembleSessionStart({
    config,
    card,
    preset,
    lorebooks,
    session: writerSession,
    resumedStoryBlock,
    recentTurnTexts,
    currentUserInput: ticket.input || undefined,
    slotId: ticket.slotId,
    commitConversationId: targetConvId !== 'default' ? targetConvId : undefined,
    autoTurnMeta: ticket.autoTurnMeta,
    advisorMeta,
  });

  writerSession.variables = bundle.variables;
  writerSession.statData = bundle.statData;
  writerSession.sessionStartCardId = card.id;
  writerSession.sessionStartPresetId = preset?.id ?? '';
  if (config.enablePostHistoryInjection) {
    writerSession.lastPostHistoryTurn = writerSession.turnCount + 1;
  }
  for (const key of bundle.triggeredLorebookKeys) {
    writerSession.injectedLorebookTurns[key] = writerSession.turnCount + 1;
  }
  storage.saveSession(writerSession);

  // Sync newly initialized MVU statData (e.g. from external active lorebook [initvar]) back to the
  // parent window's session so story_commit_turn on turn #1 never wipes statData back to {}.
  if (
    writerConvId !== targetConvId &&
    Object.keys(bundle.statData ?? {}).length > 0
  ) {
    const latestParent = storage.getSession(targetConvId);
    if (Object.keys(latestParent.statData ?? {}).length === 0) {
      latestParent.statData = { ...bundle.statData };
      storage.saveSession(latestParent);
    }
  }

  const chunks = splitIntoInjectChunks(bundle.systemMessage, 20480);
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

export function handleSessionStart(
  payload: SessionStartInput,
  storage = new TavernStorage(),
): HookOutput {
  const config = storage.getConfig();

  if (!config.enabled) {
    return {};
  }

  const convId = payload.conversationId || 'default';
  const session = storage.getSession(convId);
  const activeCtx = storage.resolveActiveContext(convId, config);

  if (config.directorMode) {
    // In Director Mode, story-writer subagents claim their exact one-time DispatchTicket
    // in PreInvocation #1 (via `[turn:<ticket>]`), completely avoiding shared queue races.
    // SessionStart only handles auto-binding a freshly forked branch window.
    const pendingForkPeek = storage.peekPendingFork();
    if (pendingForkPeek && activeCtx.cardId && pendingForkPeek.cardId === activeCtx.cardId && !session.rpModeActive) {
      session.rpModeActive = true;
      storage.saveSession(session);
    }
    return {};
  }

  if (!activeCtx.cardId) {
    return {};
  }

  const card = storage.getCard(activeCtx.cardId);
  if (!card) {
    return {};
  }

  const preset = activeCtx.presetId ? storage.getPreset(activeCtx.presetId) : null;
  const lorebooks: Lorebook[] = storage.resolveEffectiveLorebooks(card, config);
  const shared = convId === 'default' ? session : storage.getSession('default');

  if (convId !== 'default' && !activeCtx.isWindowBound) {
    session.state = { ...session.state, ...shared.state };
    session.statData = { ...(shared.statData ?? {}) };
  }

  const pendingForkPeek = storage.peekPendingFork();
  const hasMatchingPendingFork = Boolean(pendingForkPeek && pendingForkPeek.cardId === card.id);

  // Non-director isolation: only inject into conversations bound via `/rp`, stateless per-turn mode,
  // or a freshly forked story branch; normal coding windows stay 100% untouched.
  if (hasMatchingPendingFork && !session.rpModeActive) {
    session.rpModeActive = true;
  }
  if (!session.rpModeActive && !config.statelessPerTurn) {
    return {};
  }

  // Always auto-resume existing story turns for the active card (or pending fork if staged)
  let resumedStoryBlock = '';
  const recentTurnTexts: string[] = [];
  const storyLog = new StoryLogStore(storage.rootDir);
  const activeRegexScripts = [
    ...(preset?.regexScripts ?? []),
    ...(card.regexScripts ?? []),
  ];
  const pendingForkNow = storage.peekPendingFork();
  const pendingFork =
    pendingForkNow && pendingForkNow.cardId === card.id ? storage.consumePendingFork() : null;
  if (pendingFork) {
    session.state = { ...session.state, ...pendingFork.state };
    if (pendingFork.statData) {
      session.statData = { ...pendingFork.statData };
    }
    for (const t of pendingFork.turns.slice(-6)) {
      if (t.userMessage) recentTurnTexts.push(t.userMessage);
      if (t.narrative) recentTurnTexts.push(t.narrative);
    }
    resumedStoryBlock = storyLog.formatForForkResume(
      pendingFork.turns,
      card.name,
      config.userName || 'User',
      { maxContextTokens: 150_000, memoryPlugin: config.memoryPlugin },
      activeRegexScripts,
    );
  } else {
    const activeSlot = activeCtx.slotId || config.activeChatSlots?.[card.id] || 'default';
    const existingTurns = storyLog.readTurns(resolveStoryKey(card.id, activeSlot));
    if (existingTurns.length > 0) {
      for (const t of existingTurns.slice(-6)) {
        if (t.userMessage) recentTurnTexts.push(t.userMessage);
        if (t.narrative) recentTurnTexts.push(t.narrative);
      }
      resumedStoryBlock = storyLog.formatForForkResume(
        existingTurns,
        card.name,
        config.userName || 'User',
        { maxContextTokens: 150_000, memoryPlugin: config.memoryPlugin },
        activeRegexScripts,
      );
    }
  }

  const bundle = assembleSessionStart({
    config,
    card,
    preset,
    lorebooks,
    session,
    resumedStoryBlock,
    recentTurnTexts,
    slotId: activeCtx.slotId,
    commitConversationId: convId !== 'default' ? convId : undefined,
  });

  session.variables = bundle.variables;
  session.statData = bundle.statData;
  session.sessionStartCardId = card.id;
  session.sessionStartPresetId = preset?.id ?? '';
  if (config.enablePostHistoryInjection) {
    session.lastPostHistoryTurn = session.turnCount + 1;
  }
  for (const key of bundle.triggeredLorebookKeys) {
    session.injectedLorebookTurns[key] = session.turnCount + 1;
  }
  storage.saveSession(session);

  const chunks = splitIntoInjectChunks(bundle.systemMessage, 20480);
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
  const payload: SessionStartInput = raw ? JSON.parse(raw) : {};
  const storage = new TavernStorage(
    resolveDataDir(undefined, {
      transcriptPath: payload.transcriptPath,
      artifactDirectoryPath: payload.artifactDirectoryPath,
    }),
  );
  const result = handleSessionStart(payload, storage);
  process.stdout.write(JSON.stringify(result));
}

const isDirectMain =
  typeof process.argv[1] === 'string' &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectMain) {
  main().catch(() => {
    // Never crash the agent loop on hook error; fail open cleanly
    process.stdout.write(JSON.stringify({}));
  });
}
