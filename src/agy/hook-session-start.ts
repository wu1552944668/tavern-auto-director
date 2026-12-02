import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TavernStorage, resolveDataDir } from '../core/storage.js';
import { assembleSessionStart, splitIntoInjectChunks } from '../core/prompt-assembler.js';
import { StoryLogStore, resolveStoryKey } from '../core/story-log.js';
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
  const pendingForkNow = storage.peekPendingFork();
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
    resumedStoryBlock = storyLog.formatForForkResume(
      pendingFork.turns,
      card.name,
      config.userName || 'User',
      { maxContextTokens: 150_000, memoryPlugin: config.memoryPlugin },
      activeRegexScripts,
    );
  } else {
    const activeSlot = ticket.slotId || config.activeChatSlots?.[card.id] || 'default';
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
  if (ticket.input) {
    recentTurnTexts.push(ticket.input);
  }

  if (ticket.ticketKind === 'director_advisor') {
    const convArg = targetConvId !== 'default' ? `"conversationId": ${JSON.stringify(targetConvId)}, ` : '';
    const recentDirectorHistory = (parentSession.directorChat ?? [])
      .slice(-10)
      .map((m) => `[${m.role === 'user' ? '玩家' : '导演参谋'}] ${m.content}`)
      .join('\n\n');
    const poolText = (parentSession.customEventPool ?? [])
      .map((e, i) => `${i + 1}. [${e.used ? '已触发' : '待触发'}/${e.polarity ?? 'neutral'}] ${e.title}：${e.detail}`)
      .join('\n');
    const advisorBlocks = [
      `[Interactive Director Console · 全上下文只读参谋模式]`,
      `你是当前互动小说的「真正导演与剧情参谋」（拥有完整角色卡、世界书、MVU 状态与近期楼层上下文）。你正在右侧独立导演控制台与玩家对话，绝不直接推进或写入正文楼层！`,
      `# 角色卡基础设定 (${card.name})\n${card.description || ''}\n性格：${card.personality || ''}\n场景：${card.scenario || ''}`,
      lorebooks.length > 0
        ? `# 已激活世界书概览\n${lorebooks.map((b) => `- ${b.name}（${b.entries.filter((e) => e.enabled).length} 条启用词条）`).join('\n')}`
        : '',
      Object.keys(parentSession.statData ?? {}).length > 0
        ? `# 当前 MVU 状态变量\n\`\`\`json\n${JSON.stringify(parentSession.statData, null, 2).slice(0, 6000)}\n\`\`\``
        : '',
      resumedStoryBlock ? `# 近期剧情楼层（只读参考）\n${resumedStoryBlock.slice(-18000)}` : '',
      (parentSession.directorToneTags ?? []).length > 0
        ? `# 当前故事基调标签\n${parentSession.directorToneTags!.join('、')}`
        : '',
      poolText ? `# 当前专属随机事件池\n${poolText}` : '',
      recentDirectorHistory ? `# 导演控制台历史对话\n${recentDirectorHistory}` : '',
      `# 玩家本轮提问 / 讨论内容\n${ticket.input}`,
      [
        '[Director Advisor Delivery Contract]',
        '1. 严禁调用 `story_commit_turn`！你只负责与玩家分析剧情、人物动机、伏笔、MVU 排查、共创幕纲或生成贴合当前世界观的「专属随机事件池」。',
        '2. 将你的完整回复通过 `call_mcp_tool(ServerName="tavern-in-agy_tavern-in-agy", ToolName="director_commit_reply", Arguments={' + convArg + '"reply": "...", "suggestedDirection": "可选：若讨论出可执行方向", "suggestedGuidelines": ["可选"], "suggestedRedlines": ["可选"], "suggestedEventPool": [{"title": "...", "detail": "...", "polarity": "twist|boon|neutral"}]})` 提交至侧边栏。',
        '3. 提交成功后，向左侧守门员仅回复一行极简确认：`🎬 导演参谋回复已送达侧边栏`（严禁在主对话复述回复内容）。',
      ].join('\n'),
    ].filter(Boolean);

    const chunks = splitIntoInjectChunks(advisorBlocks.join('\n\n---\n\n'), 20480);
    return {
      injectSteps: chunks.map((chunk) => ({
        systemMessage: { systemMessage: chunk },
      })),
    };
  }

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
