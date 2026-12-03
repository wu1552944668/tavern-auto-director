import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TavernStorage, resolveDataDir } from '../core/storage.js';
import {
  assembleSessionStart,
  formatCompactState,
  splitIntoInjectChunks,
} from '../core/prompt-assembler.js';
import { scanLorebooks } from '../core/lorebook-engine.js';
import { evaluateMacros } from '../core/macro-engine.js';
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

  if (isAdvisor) {
    const userName = config.userName || 'User';
    const macroCtx = {
      char: card.name,
      user: userName,
      persona: config.userPersona || '',
      scenario: card.scenario || '',
      vars: { ...parentSession.variables },
      statData: { ...(parentSession.statData ?? {}) },
    };
    const renderMacro = (txt: string) => evaluateMacros(txt, macroCtx);
    const renderedGreeting = selectedGreetingRaw ? renderMacro(selectedGreetingRaw) : '';
    const renderedLatestScene = latestSceneAnchor ? renderMacro(latestSceneAnchor) : '';

    // Scan BOTH embedded card lorebook AND active external lorebooks so the advisor NEVER guesses world lore blindly!
    const allBooks: Lorebook[] = card.embeddedLorebook ? [card.embeddedLorebook, ...lorebooks] : lorebooks;
    const loreScan = scanLorebooks(allBooks, {
      recentMessages: recentTurnTexts.slice(-8),
      currentTurn: parentSession.turnCount + 1,
      cooldownTurns: 0,
      injectedLorebookTurns: {},
    });
    const constantInChat = allBooks.flatMap((b) =>
      b.entries.filter((e) => e.enabled && e.constant && e.position === 'in_chat'),
    );
    const loreEntries = [
      ...loreScan.constantBefore.map((x) => x.entry),
      ...loreScan.constantAfter.map((x) => x.entry),
      ...constantInChat,
      ...loreScan.triggered.map((x) => x.entry),
    ];
    const seenLore = new Set<string>();
    const renderedLoreParts: string[] = [];
    let loreBudgetChars = 0;
    for (const entry of loreEntries) {
      const dedupKey = `${entry.uid}:${entry.comment}:${entry.content.slice(0, 40)}`;
      if (seenLore.has(dedupKey)) continue;
      seenLore.add(dedupKey);
      const body = renderMacro(entry.content).trim();
      if (!body) continue;
      if (loreBudgetChars + body.length > 36000) break;
      loreBudgetChars += body.length;
      renderedLoreParts.push(`### [${entry.constant ? '常驻设定' : '触发词条'}] ${entry.comment || entry.keys.join('/')}\n${body}`);
    }

    const convArg = targetConvId !== 'default' ? `"conversationId": ${JSON.stringify(targetConvId)}, ` : '';
    const recentDirectorHistory = (parentSession.directorChat ?? [])
      .slice(-10)
      .map((m) => `[${m.role === 'user' ? '玩家' : '导演参谋'}] ${m.content}`)
      .join('\n\n');
    const poolText = (parentSession.customEventPool ?? [])
      .map((e, i) => `${i + 1}. [${e.used ? '已触发' : '待触发'}/${e.polarity ?? 'neutral'}] ${e.title}：${e.detail}`)
      .join('\n');
    const compactLiveState = formatCompactState(parentSession.state, card.name);

    const advisorBlocks = [
      `[Interactive Director Console · 全上下文真实场记导演模式]`,
      `你是当前互动小说的「真正导演与剧情参谋」。你已完整掌握角色卡、玩家人设、内嵌与外部世界书词条全文、MVU 状态、第 #0 楼开场白以及上一幕最新定格现场。你正在右侧独立导演控制台与玩家对话，绝不直接写正文楼层！`,
      config.userPersona?.trim()
        ? `# 玩家角色设定 (${userName})\n${renderMacro(config.userPersona)}`
        : `# 玩家名称：${userName}`,
      `# 角色卡设定 (${card.name})\n${renderMacro(card.description || '')}\n${card.personality ? `性格：${renderMacro(card.personality)}\n` : ''}${card.scenario ? `背景场景：${renderMacro(card.scenario)}` : ''}`,
      renderedLoreParts.length > 0
        ? `# 世界书真实设定词条（严禁违背或凭刻板印象脑补相反设定！）\n${renderedLoreParts.join('\n\n')}`
        : '',
      compactLiveState || '',
      Object.keys(parentSession.statData ?? {}).length > 0
        ? `# 当前 MVU 状态变量\n\`\`\`json\n${JSON.stringify(parentSession.statData, null, 2).slice(0, 6000)}\n\`\`\``
        : '',
      renderedGreeting
        ? `# 第 #0 楼开场白原文（若尚未产生后续楼层，这就是当前正在发生的第一现场！）\n${renderedGreeting}`
        : '',
      resumedStoryBlock ? `# 历史剧情脉络与楼层记录\n${resumedStoryBlock.slice(-22000)}` : '',
      renderedLatestScene
        ? `# 🎯【前一幕最新定格现场（一切下一步推演必须 100% 从此刻此地接续！）】\n${renderedLatestScene.slice(-4500)}`
        : '',
      (parentSession.directorToneTags ?? []).length > 0
        ? `# 当前选定故事基调标签\n${parentSession.directorToneTags!.join('、')}`
        : '',
      poolText ? `# 当前专属随机事件池\n${poolText}` : '',
      recentDirectorHistory ? `# 导演控制台历史对话\n${recentDirectorHistory}` : '',
      `# 玩家本轮提问 / 讨论内容\n${ticket.input}`,
      [
        '[Director Advisor Methodology & Delivery Contract]',
        '1. **严禁脱离前一幕现状瞎编场景**！分析下一幕剧情走向时，必须严格按以下「五步现场推演法」组织你的 `reply`：',
        '   - **① 📍 当前定格现状**：先讲明白前一幕末尾（或第 #0 楼末尾）正停在什么时间、什么地点、{{user}} 与在场人物刚发生了什么、当前即时气氛与处境是什么（证明你真正读懂了现场与世界书，绝不瞬移跳戏！）。',
        '   - **② 👁️ 主要人物状态、视角边界与自主行动**：逐一分析当前在场（及紧邻关联）角色此刻知道什么/不知道什么（严防全知）、内心真实想法是什么，以及**基于她们自身性格，下一秒她们会主动做出什么反应或行动**（不被动等 {{user}} 推一步动一步）。',
        '   - **③ 💡 有趣的下一步点子（2~3 个差异化分支）**：必须从当前这一秒的现场自然生长出来！给出 2~3 个有意思、有反差或有戏剧张力的发展点子（如：顺势破冰/误会发酵/触发世界观特殊细节或新人物介入），讲清每个点子的看点与后续连锁反应。',
        '   - **④ 🎤 询问玩家意图**：在回复末尾热情、具体地询问玩家对哪个方向感兴趣、希望 {{user}} 采取什么态度，或想微调哪个细节。',
        '2. **多方案一键采纳**：若你提出了多个分支点子（如方案 A / B / C），请在调用 `director_commit_reply` 时把它们全部填入 `suggestedBranches: [{"label": "方案A：简短标题", "direction": "可直接执行的完整本幕方向描述", "guidelines": ["可选注意事项"], "redlines": ["可选红线"]}]`，方便玩家在侧边栏直接点击任一按钮一键采纳！',
        '3. 严禁调用 `story_commit_turn`！必须通过 `call_mcp_tool(ServerName="tavern-in-agy_tavern-in-agy", ToolName="director_commit_reply", Arguments={' + convArg + '"reply": "...", "suggestedBranches": [...], "suggestedEventPool": [...]})` 提交回复。',
        '4. 提交成功后，向左侧守门员仅回复一行极简确认：`🎬 导演参谋回复已送达侧边栏`（严禁在主对话复述回复内容）。',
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
