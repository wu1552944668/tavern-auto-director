import crypto from 'node:crypto';
import {
  buildDiscordMvuEmbed,
  buildDiscordThinkingEmbed,
  extractAllThinkingFromTurn,
  resolveDiscordDisplayStyle,
  type DiscordEmbed,
} from '../core/discord-formatter.js';
import {
  extractThinkingBlocks,
  extractTurnOptions,
  formatImTurnOutput,
  stripCustomXmlTags,
  stripHtmlWidgetsFromText,
} from '../core/im-formatter.js';
import { readableMvuData } from '../core/mvu-data.js';
import { buildMvuStatusSections, formatMvuSectionsAsMarkdown } from '../core/mvu-status-formatter.js';
import {
  applyMvuUpdates,
  extractInitVarFromLorebooks,
  extractInitVarFromText,
  mergeInitVarDefaults,
} from '../core/mvu-engine.js';
import type { TavernStorage } from '../core/storage.js';
import {
  StoryLogStore,
  exportSlotAsMarkdown,
  exportSlotAsSillyTavernJsonl,
  resolveStoryKey,
} from '../core/story-log.js';
import { parseCharacterCardJson, parseCharacterCardPng } from '../core/card-parser.js';
import { exportNovelAsEpub } from '../core/epub-exporter.js';
import { ensureDirectorState, reconcileDirectorStateOnRollback } from '../core/story-director.js';
import { cloneCharacterMatrix } from '../core/character-matrix.js';
import { createAutoRunState } from '../core/auto-director.js';
import { countStoryOrdinals } from '../core/analyzer-engine.js';
import { rollbackTableDatabaseStateToOrdinal } from '../core/table-db-engine.js';
import { syncTableDbAfterRollback } from './table-db-runner.js';
import { syncAnalyzerOnHistoryMutation } from './analyzer-runner.js';
import {
  createDefaultState,
  resolveImBridgeConfig,
  type CharacterCard,
  type CharacterNodeState,
  type ImBridgeConfig,
  type ImQueuedInboundMessage,
  type Lorebook,
  type SessionRuntime,
  type StoryTurn,
  type TavernConfig,
} from '../core/types.js';
import {
  addDiscordReaction,
  answerTelegramCallbackQuery,
  downloadTelegramFile,
  editTelegramMessageWithKeyboard,
  registerTelegramBotCommands,
  respondDiscordInteraction,
  sendDiscordOutboundPayloads,
  sendImTextChunks,
  sendTelegramDocument,
  sendTelegramInlineKeyboard,
  sendTelegramTextChunksWithFinalKeyboard,
  triggerDiscordTyping,
  type DiscordComponentInteraction,
  type TelegramCallbackQuery,
  type TelegramInlineButton,
} from './im-channels.js';
import {
  buildTelegramTurnFooterKeyboard,
  dispatchImTurnOutput,
  enqueueInboundImMessage,
} from './im-dispatcher.js';

function shortIdHash(raw: string): string {
  return crypto.createHash('sha1').update(raw).digest('hex').slice(0, 10);
}

interface ImResolvedContext {
  config: TavernConfig;
  boundConvId?: string;
  isWindowBound: boolean;
  session: SessionRuntime;
  sharedSession: SessionRuntime;
  cardId: string | null;
  slotId: string;
  storyKey: string;
  activeCard: CharacterCard | null;
}

function resolveImActiveContext(storage: TavernStorage, explicitConfig?: TavernConfig): ImResolvedContext {
  const config = explicitConfig ?? storage.getConfig();
  const sharedSession = storage.getSession('default');
  const boundConvId = sharedSession.activeRpConversationId?.trim() || undefined;
  const ctx = storage.resolveActiveContext(boundConvId, config);
  const session =
    ctx.isWindowBound && boundConvId && boundConvId !== 'default'
      ? storage.getSession(boundConvId)
      : sharedSession;
  const cardId = ctx.cardId ?? config.activeCardId ?? null;
  const slotId = ctx.slotId || (cardId ? config.activeChatSlots?.[cardId] : undefined) || 'default';
  const storyKey = resolveStoryKey(cardId || 'default', slotId);
  const activeCard = cardId ? storage.getCard(cardId) : null;
  return {
    config,
    boundConvId,
    isWindowBound: Boolean(ctx.isWindowBound && boundConvId),
    session,
    sharedSession,
    cardId,
    slotId,
    storyKey,
    activeCard,
  };
}

function computeInitialStatDataForCardSlot(
  storage: TavernStorage,
  config: TavernConfig,
  card: CharacterCard | null,
  storyKey: string,
): Record<string, unknown> {
  if (!card) return {};
  const greetingIdx = config.activeGreetingIndices?.[storyKey] ?? 0;
  const activeLorebooks = storage.resolveEffectiveLorebooks
    ? storage.resolveEffectiveLorebooks(card, config)
    : (config.activeLorebookIds ?? [])
        .map((id) => storage.getLorebook(id))
        .filter((b): b is Lorebook => b !== null);
  const books = [
    ...(card.embeddedLorebook && !activeLorebooks.some((b) => b.id === card.embeddedLorebook?.id)
      ? [card.embeddedLorebook]
      : []),
    ...activeLorebooks,
  ];
  const fromBooks = extractInitVarFromLorebooks(books, config.userName || 'User', card.name);
  const greetings = [card.firstMessage, ...(card.alternateGreetings ?? [])];
  const selectedGreeting = greetings[Math.max(0, Math.min(greetings.length - 1, greetingIdx))] ?? '';
  const fromGreeting = selectedGreeting
    ? extractInitVarFromText(selectedGreeting, config.userName || 'User', card.name)
    : null;
  const base =
    fromBooks && fromGreeting
      ? mergeInitVarDefaults(fromBooks, fromGreeting)
      : (fromBooks ?? fromGreeting ?? {});
  return selectedGreeting && /<update(?:variable)?>/i.test(selectedGreeting)
    ? applyMvuUpdates(base, selectedGreeting, { userName: config.userName || 'User', charName: card.name }).statData
    : base;
}

function syncSessionAfterStoryChange(
  storage: TavernStorage,
  storyLog: StoryLogStore,
  config: TavernConfig,
  storyKey: string,
  explicitCardId?: string | null,
): void {
  const shared = storage.getSession('default');
  const boundConvId = shared.activeRpConversationId?.trim();
  const cardId = explicitCardId !== undefined ? explicitCardId : config.activeCardId;
  const card = cardId ? storage.getCard(cardId) : null;
  const turns = storyLog.readTurns(storyKey);
  const lastTurn = turns[turns.length - 1];
  const lastTurnWithStat = [...turns]
    .reverse()
    .find((t) => t.statData && (t.statDataReplaced || Object.keys(t.statData).length > 0));

  const nextStatData = lastTurnWithStat?.statData
    ? { ...lastTurnWithStat.statData }
    : computeInitialStatDataForCardSlot(storage, config, card, storyKey);
  const nextState = lastTurn?.statsSnapshot
    ? {
        ...createDefaultState(),
        location: lastTurn.statsSnapshot.location ?? '',
        timeOfDay: lastTurn.statsSnapshot.timeOfDay ?? '',
        mood: lastTurn.statsSnapshot.mood ?? '',
        outfit: lastTurn.statsSnapshot.outfit ?? '',
        affection: lastTurn.statsSnapshot.affection ?? 0,
      }
    : createDefaultState();

  const applyToSession = (sess: SessionRuntime) => {
    sess.statData = { ...nextStatData };
    sess.state = { ...nextState };
    sess.latestOptions = lastTurn?.options ?? [];
    sess.turnCount = turns.length;
    sess.directorTurnState = 'idle';
    sess.writerLease = undefined;
    sess.plannerLease = undefined;
    storage.saveSession(sess);
  };

  applyToSession(shared);
  if (boundConvId && boundConvId !== 'default') {
    applyToSession(storage.getSession(boundConvId));
  }
}

/**
 * Updates BOTH global config AND any bound `/rp` window's `WindowBinding` so switching card or slot
 * from Telegram always takes effect immediately in `独立窗口` mode too!
 */
function applyImCardAndSlotSelection(
  storage: TavernStorage,
  storyLog: StoryLogStore,
  params: { cardId: string | null; slotId?: string },
): ImResolvedContext {
  const prevCfg = storage.getConfig();
  const nextCardId = params.cardId;
  const nextSlotId =
    params.slotId ||
    (nextCardId ? prevCfg.activeChatSlots?.[nextCardId] : undefined) ||
    'default';

  const nextCfg = storage.saveConfig({
    activeCardId: nextCardId,
    ...(nextCardId
      ? {
          activeChatSlots: {
            ...(prevCfg.activeChatSlots ?? {}),
            [nextCardId]: nextSlotId,
          },
        }
      : {}),
  });

  const shared = storage.getSession('default');
  const boundConvId = shared.activeRpConversationId?.trim();
  if (boundConvId && boundConvId !== 'default' && storage.getWindowBinding(boundConvId)) {
    if (nextCardId) {
      storage.setWindowBinding(boundConvId, { cardId: nextCardId, slotId: nextSlotId });
    }
  }

  const nextStoryKey = resolveStoryKey(nextCardId || 'default', nextSlotId);
  syncSessionAfterStoryChange(storage, storyLog, nextCfg, nextStoryKey, nextCardId);
  return resolveImActiveContext(storage, nextCfg);
}

async function sendCommandReply(
  storage: TavernStorage,
  msg: Pick<ImQueuedInboundMessage, 'provider' | 'chatId' | 'receiveIdType'>,
  payload: { text: string; discordEmbed?: DiscordEmbed; telegramKeyboard?: TelegramInlineButton[][] },
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const imCfg = resolveImBridgeConfig(storage.getConfig().imBridge);
  const secrets = storage.getImSecrets();
  if (msg.provider === 'discord' && payload.discordEmbed && resolveDiscordDisplayStyle(imCfg.discord) !== 'plain') {
    await sendDiscordOutboundPayloads(
      {
        config: imCfg,
        secrets,
        channelId: msg.chatId,
        payloads: [{ embeds: [payload.discordEmbed] }],
      },
      fetchImpl,
    ).catch(() => {});
    return;
  }
  if (msg.provider === 'telegram' && payload.telegramKeyboard && payload.telegramKeyboard.length > 0) {
    await sendTelegramTextChunksWithFinalKeyboard(
      {
        config: imCfg,
        secrets,
        chatId: msg.chatId,
        chunks: [payload.text],
        inlineKeyboard: payload.telegramKeyboard,
      },
      fetchImpl,
    ).catch(() => {});
    return;
  }
  await sendImTextChunks(
    {
      config: imCfg,
      secrets,
      target: { provider: msg.provider, chatId: msg.chatId, receiveIdType: msg.receiveIdType },
      chunks: [payload.text],
    },
    fetchImpl,
  ).catch(() => {});
}

function summarizeFloorOneLiner(turn: StoryTurn): string {
  const brief =
    turn.neutralBrief?.trim() ||
    turn.memorySummary?.replace(/\s+/g, ' ').trim() ||
    stripCustomXmlTags(stripHtmlWidgetsFromText(extractThinkingBlocks(turn.narrative).stripped))
      .replace(/\s+/g, ' ')
      .trim();
  const clipped = brief.length > 42 ? `${brief.slice(0, 41)}…` : brief || '无摘要';
  const cleanChars = stripCustomXmlTags(stripHtmlWidgetsFromText(extractThinkingBlocks(turn.narrative).stripped)).length;
  return `#${turn.index} · ${clipped} (${cleanChars}字)`;
}

function cleanGreetingText(rawGreeting: string): string {
  const stripped = stripCustomXmlTags(stripHtmlWidgetsFromText(extractThinkingBlocks(rawGreeting).stripped)).trim();
  return stripped || rawGreeting.trim() || '（当前角色卡无开场白文本）';
}

function buildTelegramMainMenuKeyboard(): TelegramInlineButton[][] {
  return [
    [
      { text: '📖 最新一楼', callback_data: 'tg:latest' },
      { text: '📋 楼层目录/跳楼', callback_data: 'tg:toc:0' },
      { text: '📜 前情提要', callback_data: 'tg:recent' },
    ],
    [
      { text: '🎭 切换角色卡', callback_data: 'tg:cards:0' },
      { text: '💾 存档管理', callback_data: 'tg:slots' },
      { text: '🪟 切换RP窗口', callback_data: 'tg:wins' },
    ],
    [
      { text: '📊 MVU状态', callback_data: 'tg:mvu:0' },
      { text: '🧭 人物状态卡', callback_data: 'tg:mat:0' },
      { text: '📚 导出EPUB', callback_data: 'tg:epub' },
    ],
    [
      { text: '⏩ 小跨幕', callback_data: 'tg:skip:small' },
      { text: '⏭️ 大跨幕', callback_data: 'tg:skip:large' },
      { text: '▶️ 自动跑3轮', callback_data: 'tg:auto:3' },
    ],
    [
      { text: '⏹️ 紧急暂停', callback_data: 'tg:stop' },
      { text: '↻ 撤回上一楼', callback_data: 'tg:reroll:0' },
    ],
  ];
}

function buildFloorReaderKeyboard(
  floorIndex: number,
  totalFloors: number,
  turn?: StoryTurn,
  totalGreetings = 1,
): TelegramInlineButton[][] {
  if (floorIndex === 0) {
    const rows: TelegramInlineButton[][] = [];
    if (totalGreetings > 1) {
      rows.push([{ text: `🎭 切换开场白（共 ${totalGreetings} 个）`, callback_data: 'tg:greets' }]);
    }
    const nav: TelegramInlineButton[] = [{ text: '🎛️ 总控台', callback_data: 'tg:menu' }];
    if (totalFloors >= 1) {
      nav.push(
        { text: '📋 目录', callback_data: 'tg:toc:0' },
        { text: '➡️ 第 #1 楼', callback_data: 'tg:fl:1' },
        { text: `⏭ 最新 #${totalFloors}`, callback_data: `tg:fl:${totalFloors}` },
      );
    }
    rows.push(nav);
    return rows;
  }

  // If viewing the latest floor, include action options + prev-floor navigation!
  const rows: TelegramInlineButton[][] = [];
  if (floorIndex === totalFloors && turn) {
    const opts = extractTurnOptions(turn).slice(0, 4);
    opts.forEach((opt, idx) => {
      const cleanText = opt.text.replace(/\s+/g, ' ').trim();
      const preview = cleanText.length > 24 ? `${cleanText.slice(0, 23)}…` : cleanText;
      rows.push([{ text: `${idx + 1}. ${preview}`, callback_data: `tg:opt:${turn.index}:${idx}` }]);
    });
  }

  const navRow: TelegramInlineButton[] = [
    { text: '⏮ #0', callback_data: 'tg:fl:0' },
    { text: `⬅️ #${Math.max(0, floorIndex - 1)}`, callback_data: `tg:fl:${Math.max(0, floorIndex - 1)}` },
    { text: `📋 ${floorIndex}/${totalFloors}`, callback_data: `tg:toc:${Math.floor((floorIndex - 1) / 10)}` },
  ];
  if (floorIndex < totalFloors) {
    navRow.push(
      { text: `➡️ #${floorIndex + 1}`, callback_data: `tg:fl:${floorIndex + 1}` },
      { text: `⏭ #${totalFloors}`, callback_data: `tg:fl:${totalFloors}` },
    );
  }
  rows.push(navRow);

  if (floorIndex < totalFloors) {
    rows.push([
      { text: `🌿 从 #${floorIndex} 楼开新分支档`, callback_data: `tg:br_ask:${floorIndex}` },
      { text: `⏪ 原地退回 #${floorIndex} 楼`, callback_data: `tg:rb_ask:${floorIndex}` },
    ]);
    rows.push([
      { text: '📊 当楼MVU', callback_data: `tg:mvu:${floorIndex}` },
      { text: '🧭 当楼人物卡', callback_data: `tg:mat:${floorIndex}` },
    ]);
  } else {
    rows.push([
      { text: '⏩ 小跨幕', callback_data: 'tg:skip:small' },
      { text: '⏭️ 大跨幕', callback_data: 'tg:skip:large' },
    ]);
    rows.push([
      { text: '📊 MVU', callback_data: `tg:mvu:${floorIndex}` },
      { text: '🧭 人物卡', callback_data: `tg:mat:${floorIndex}` },
      { text: '💭 思考', callback_data: `tg:thk:${floorIndex}` },
      { text: '↻ 重Roll', callback_data: `tg:reroll:${floorIndex}` },
    ]);
  }
  return rows;
}

function buildTocMessageAndKeyboard(
  card: CharacterCard | null,
  turns: StoryTurn[],
  page = 0,
): { text: string; keyboard: TelegramInlineButton[][] } {
  const pageSize = 10;
  const totalFloors = turns.length;
  const totalPages = Math.max(1, Math.ceil(totalFloors / pageSize));
  const clampedPage = Math.max(0, Math.min(totalPages - 1, page));
  const startIdx = clampedPage * pageSize;
  const slice = turns.slice(startIdx, startIdx + pageSize);

  const lines: string[] = [
    `📋 **${card?.name ?? '当前角色'} · 楼层目录**（共 ${totalFloors} 楼 · 第 ${clampedPage + 1}/${totalPages} 页）`,
    `• #0 · 开场白${card?.alternateGreetings?.length ? `（共 ${1 + card.alternateGreetings.length} 版可选）` : ''}`,
  ];
  for (const t of slice) {
    lines.push(`• ${summarizeFloorOneLiner(t)}`);
  }
  if (totalFloors === 0) {
    lines.push('（当前存档尚无已落笔楼层，点击 #0 查看开场白，或直接发消息开始第 #1 楼）');
  } else {
    lines.push('\n💡 点击下方楼层号即可跳转阅读，并支持在任意历史楼层一键开新分支档或定点回退。');
  }

  const kb: TelegramInlineButton[][] = [];
  const floorBtns: TelegramInlineButton[] = [{ text: '#0 开场', callback_data: 'tg:fl:0' }];
  for (const t of slice) {
    floorBtns.push({ text: `#${t.index}`, callback_data: `tg:fl:${t.index}` });
  }
  for (let i = 0; i < floorBtns.length; i += 5) {
    kb.push(floorBtns.slice(i, i + 5));
  }

  const pagerRow: TelegramInlineButton[] = [];
  if (clampedPage > 0) {
    pagerRow.push({ text: '⬅️ 上一页', callback_data: `tg:toc:${clampedPage - 1}` });
  }
  pagerRow.push({ text: '🎛️ 总控台', callback_data: 'tg:menu' });
  if (totalFloors > 0) {
    pagerRow.push({ text: `⏭ 最新 #${totalFloors}`, callback_data: `tg:fl:${totalFloors}` });
  }
  if (clampedPage < totalPages - 1) {
    pagerRow.push({ text: '➡️ 下一页', callback_data: `tg:toc:${clampedPage + 1}` });
  }
  kb.push(pagerRow);

  return { text: lines.join('\n'), keyboard: kb };
}

async function sendTelegramFloorView(
  storage: TavernStorage,
  storyLog: StoryLogStore,
  chatId: string,
  floorIndex: number,
  fetchImpl: typeof fetch = fetch,
  prefixHeader?: string,
): Promise<void> {
  const ctx = resolveImActiveContext(storage);
  const imCfg = resolveImBridgeConfig(ctx.config.imBridge);
  const secrets = storage.getImSecrets();
  const turns = storyLog.readTurns(ctx.storyKey);
  const greetings = ctx.activeCard
    ? [ctx.activeCard.firstMessage, ...(ctx.activeCard.alternateGreetings ?? [])]
    : [''];
  const greetIdx = Math.max(
    0,
    Math.min(greetings.length - 1, ctx.config.activeGreetingIndices?.[ctx.storyKey] ?? 0),
  );

  if (floorIndex <= 0 || turns.length === 0) {
    const rawGreeting = greetings[greetIdx] ?? ctx.activeCard?.firstMessage ?? '';
    const text = [
      ...(prefixHeader ? [prefixHeader, '────────────'] : []),
      `📖 **${ctx.activeCard?.name ?? '角色'} · 第 #0 楼（开场白 ${greetIdx + 1}/${greetings.length}）**`,
      '',
      cleanGreetingText(rawGreeting),
    ].join('\n');
    const formattedChunks = text.length > 3600 ? [text.slice(0, 3600), text.slice(3600, 7200)] : [text];
    await sendTelegramTextChunksWithFinalKeyboard(
      {
        config: imCfg,
        secrets,
        chatId,
        chunks: formattedChunks,
        inlineKeyboard: buildFloorReaderKeyboard(0, turns.length, undefined, greetings.length),
      },
      fetchImpl,
    );
    return;
  }

  const clamped = Math.max(1, Math.min(turns.length, floorIndex));
  const turn = turns[clamped - 1];
  const formatted = formatImTurnOutput({
    turn,
    charName: ctx.activeCard?.name,
    userName: ctx.config.userName,
    format: imCfg.outputFormat,
  });
  const chunks = [...formatted.chunks];
  if (prefixHeader && chunks.length > 0) {
    if (prefixHeader.length + chunks[0].length < 3700) {
      chunks[0] = `${prefixHeader}\n────────────\n${chunks[0]}`;
    } else {
      chunks.unshift(prefixHeader);
    }
  }
  await sendTelegramTextChunksWithFinalKeyboard(
    {
      config: imCfg,
      secrets,
      chatId,
      chunks,
      inlineKeyboard: buildFloorReaderKeyboard(clamped, turns.length, turn, greetings.length),
    },
    fetchImpl,
  );
}

/**
 * Sends a Catch-Up Recap (recent 4 floors' 1-line summaries) + the latest floor (or #0 greeting),
 * so switching cards/slots mid-playthrough immediately gives full story context!
 */
async function sendTelegramCatchUpAndLatest(
  storage: TavernStorage,
  storyLog: StoryLogStore,
  chatId: string,
  bannerLine: string,
  recentCount = 4,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const ctx = resolveImActiveContext(storage);
  const turns = storyLog.readTurns(ctx.storyKey);
  if (turns.length === 0) {
    await sendTelegramFloorView(storage, storyLog, chatId, 0, fetchImpl, bannerLine);
    return;
  }
  const start = Math.max(0, turns.length - Math.max(2, recentCount));
  const recapSlice = turns.slice(start, Math.max(start, turns.length - 1));
  const recapLines: string[] = [bannerLine];
  if (recapSlice.length > 0) {
    recapLines.push('', `📜 **前情脉络速览（#${recapSlice[0].index} ~ #${recapSlice[recapSlice.length - 1].index} 楼）**：`);
    for (const t of recapSlice) {
      const userBit = t.userMessage?.trim()
        ? ` [你: ${t.userMessage.trim().replace(/\s+/g, ' ').slice(0, 18)}${t.userMessage.trim().length > 18 ? '…' : ''}]`
        : '';
      recapLines.push(`• ${summarizeFloorOneLiner(t)}${userBit}`);
    }
  }
  await sendTelegramFloorView(storage, storyLog, chatId, turns.length, fetchImpl, recapLines.join('\n'));
}

function formatCharacterMatrixForIm(
  matrix: ReadonlyArray<CharacterNodeState> | undefined,
  cardName?: string,
  floorLabel?: string,
): string {
  if (!matrix || matrix.length === 0) {
    return `🧭 **${cardName ?? '当前周目'} · 角色分层状态卡**\n当前尚未生成状态卡（从第 #1 楼落笔起每层将默认自动建卡与同步）。`;
  }
  const blocks: string[] = [
    `🧭 **${cardName ?? '当前周目'} · 角色分层状态卡${floorLabel ? `（${floorLabel}）` : ''}（共 ${matrix.length} 人）**`,
  ];
  for (const c of matrix) {
    const modeBadge =
      c.presenceMode === 'pinned' ? ' 📌常驻' : c.presenceMode === 'dormant' ? ' 💤休眠' : '';
    const lockBadge = c.locked ? ' 🔒' : '';
    const lines = [
      `\n【**${c.name}**】${c.roleTag ? `（${c.roleTag}）` : ''}${modeBadge}${lockBadge}`,
      `• 🏔️ 长线：${c.longTermPursuit}`,
      `• 🎯 短期：${c.shortTermGoal}`,
      `• 🌧️ 疙瘩：${c.immediateWorryAndGrudge}`,
      `• ☕ 日常：${c.dailyNeedsAndCircle}`,
      `• 🔒 盲区：${c.knowledgeAndBlindSpots}`,
      ...(c.relationalStance ? [`• 🤝 张力：${c.relationalStance}`] : []),
      ...(c.arcTension ? [`• 🎭 弧光：${c.arcTension}`] : []),
      ...(c.unexpectedVariable ? [`• 🎲 变数：${c.unexpectedVariable}`] : []),
    ];
    blocks.push(lines.join('\n'));
  }
  return blocks.join('\n').slice(0, 3800);
}

/**
 * Non-destructively branches a playthrough from Floor `targetFloor` (`0..N`) into a brand-new slot,
 * cloning MVU `statData`, `StoryDirectorState` (`characterMatrix` & `phasedPlan`), and `TableDB` up to `targetFloor`.
 */
export function branchPlaythroughAtFloor(
  storage: TavernStorage,
  targetFloor: number,
):
  | { ok: true; newSlotId: string; newStoryKey: string; slotLabel: string; floorCount: number }
  | { ok: false; reason: string } {
  const storyLog = new StoryLogStore(storage.rootDir);
  const ctx = resolveImActiveContext(storage);
  if (!ctx.cardId || !ctx.activeCard) {
    return { ok: false, reason: '当前未激活角色卡，无法创建分支存档。' };
  }
  const allTurns = storyLog.readTurns(ctx.storyKey);
  const clampedFloor = Math.max(0, Math.min(allTurns.length, Math.floor(targetFloor)));
  const slicedTurns = allTurns.slice(0, clampedFloor);

  const imported =
    slicedTurns.length > 0
      ? storyLog.importSlot(ctx.cardId, slicedTurns)
      : (() => {
          const created = storyLog.createSlot(ctx.cardId!);
          return { ...created, turns: [] as StoryTurn[] };
        })();

  const stamp = new Date().toTimeString().slice(0, 5);
  const slotLabel = `分支自#${clampedFloor}楼 (${stamp})`;
  const greetIdx = ctx.config.activeGreetingIndices?.[ctx.storyKey] ?? 0;

  storage.saveConfig({
    slotLabels: {
      ...(ctx.config.slotLabels ?? {}),
      [imported.storyKey]: slotLabel,
    },
    activeGreetingIndices: {
      ...(ctx.config.activeGreetingIndices ?? {}),
      [imported.storyKey]: greetIdx,
    },
  });

  // Clone & reconcile StoryDirectorState (`characterMatrix`, `phasedPlan`, director cursors)
  const oldDir = storage.getStoryDirectorState(ctx.storyKey);
  if (oldDir) {
    const reconciledDir = reconcileDirectorStateOnRollback(oldDir, allTurns.length, imported.turns);
    if (reconciledDir) {
      storage.saveStoryDirectorState(imported.storyKey, reconciledDir);
    }
  }

  // Clone & rollback TableDB state to `clampedFloor`
  const oldTdb = storage.getStoryTableDatabase(ctx.storyKey);
  if (oldTdb) {
    const clonedTdb = JSON.parse(JSON.stringify(oldTdb));
    const greetings = [ctx.activeCard.firstMessage, ...(ctx.activeCard.alternateGreetings ?? [])];
    const opening = greetings[Math.max(0, Math.min(greetings.length - 1, greetIdx))] ?? '';
    const maxOrd = countStoryOrdinals(imported.turns, opening);
    rollbackTableDatabaseStateToOrdinal(clonedTdb, maxOrd);
    storage.saveStoryTableDatabase(imported.storyKey, clonedTdb);
  }

  applyImCardAndSlotSelection(storage, storyLog, {
    cardId: ctx.cardId,
    slotId: imported.slotId,
  });

  return {
    ok: true,
    newSlotId: imported.slotId,
    newStoryKey: imported.storyKey,
    slotLabel,
    floorCount: imported.turns.length,
  };
}

export function rollbackToFloorNumber(
  storage: TavernStorage,
  keepFloorCount: number,
): { ok: true; keptFloors: number; droppedFloors: number } | { ok: false; reason: string } {
  const storyLog = new StoryLogStore(storage.rootDir);
  const ctx = resolveImActiveContext(storage);
  const turns = storyLog.readTurns(ctx.storyKey);
  if (turns.length === 0) {
    return { ok: false, reason: '当前存档暂无可退回的楼层。' };
  }
  const safeKeep = Math.max(0, Math.min(turns.length, Math.floor(keepFloorCount)));
  if (safeKeep === turns.length) {
    return { ok: false, reason: `当前已经是第 #${turns.length} 楼，无需退回。` };
  }
  const prevCount = turns.length;
  const remaining = storyLog.truncateToCount(ctx.storyKey, safeKeep);
  const reconciledDir = reconcileDirectorStateOnRollback(
    storage.getStoryDirectorState(ctx.storyKey),
    prevCount,
    remaining,
  );
  if (reconciledDir) {
    storage.saveStoryDirectorState(ctx.storyKey, reconciledDir);
  }
  syncTableDbAfterRollback(storage, ctx.storyKey, remaining, ctx.activeCard);
  syncAnalyzerOnHistoryMutation(storage, ctx.activeCard, ctx.storyKey, remaining);
  syncSessionAfterStoryChange(storage, storyLog, ctx.config, ctx.storyKey, ctx.cardId);
  return {
    ok: true,
    keptFloors: remaining.length,
    droppedFloors: prevCount - remaining.length,
  };
}

export function rollbackLatestTurn(
  storage: TavernStorage,
  expectedTurnId?: string,
): { ok: true; rolledBackIndex: number; previousUserMessage?: string } | { ok: false; reason: string } {
  const storyLog = new StoryLogStore(storage.rootDir);
  const ctx = resolveImActiveContext(storage);
  const turns = storyLog.readTurns(ctx.storyKey);
  if (turns.length === 0) {
    return { ok: false, reason: '当前存档暂无可撤回的楼层。' };
  }
  const latest = turns[turns.length - 1];
  if (expectedTurnId && latest.turnId !== expectedTurnId) {
    return {
      ok: false,
      reason: `仅支持快捷撤回最新一楼（当前最新为第 #${latest.index} 楼），如需回溯更早楼层请使用 /toc 跳楼回退或开分支。`,
    };
  }
  const prevCount = turns.length;
  const remaining = storyLog.rollbackToTurn(ctx.storyKey, latest.turnId, false);
  const reconciledDir = reconcileDirectorStateOnRollback(
    storage.getStoryDirectorState(ctx.storyKey),
    prevCount,
    remaining,
  );
  if (reconciledDir) {
    storage.saveStoryDirectorState(ctx.storyKey, reconciledDir);
  }
  syncTableDbAfterRollback(storage, ctx.storyKey, remaining, ctx.activeCard);
  syncAnalyzerOnHistoryMutation(storage, ctx.activeCard, ctx.storyKey, remaining);
  syncSessionAfterStoryChange(storage, storyLog, ctx.config, ctx.storyKey, ctx.cardId);
  return {
    ok: true,
    rolledBackIndex: latest.index,
    previousUserMessage: latest.userMessage,
  };
}

function stopImGenerationAndAutoRun(storage: TavernStorage): { stoppedAuto: boolean; cancelledTickets: number } {
  const ctx = resolveImActiveContext(storage);
  const now = Date.now();
  let stoppedAuto = false;

  const stopOnSession = (sess: SessionRuntime) => {
    sess.turnCancelledAt = now;
    sess.pendingAutoTurnMeta = undefined;
    sess.stagedSidePaneInput = undefined;
    sess.stagedSidePaneInputAt = undefined;
    sess.directorTurnState = 'idle';
    if (sess.autoRun && sess.autoRun.status === 'running') {
      sess.autoRun.status = 'paused';
      sess.autoRun.brakeReason = 'user_stopped';
      sess.autoRun.updatedAt = new Date(now).toISOString();
      stoppedAuto = true;
    }
    storage.saveSession(sess);
  };

  stopOnSession(ctx.sharedSession);
  if (ctx.boundConvId && ctx.boundConvId !== 'default') {
    stopOnSession(storage.getSession(ctx.boundConvId));
  }
  const cancelledTickets = storage.cancelDispatchTickets(ctx.boundConvId);
  storage.updateImRuntime((cur) => ({ ...cur, pendingQueue: [] }));
  return { stoppedAuto, cancelledTickets };
}

function startImAutoRun(
  storage: TavernStorage,
  turnsToRun: number,
  directionText: string,
  chatId: string,
  provider: 'telegram' | 'discord' | 'feishu' | 'matrix',
): { ok: true; plannedTurns: number } | { ok: false; reason: string } {
  const storyLog = new StoryLogStore(storage.rootDir);
  const ctx = resolveImActiveContext(storage);
  if (!ctx.activeCard || !ctx.cardId) {
    return { ok: false, reason: '请先选择一张角色卡（发送 /cards）。' };
  }
  if (!ctx.boundConvId) {
    return { ok: false, reason: '尚未绑定电脑端 /rp 窗口，请先在 Antigravity 窗口发送一次 /rp。' };
  }
  const clampedTurns = Math.max(1, Math.min(10, Math.round(turnsToRun || 3)));
  const existingTurns = storyLog.readTurns(ctx.storyKey);
  const snapId = `snap_im_auto_${Date.now()}`;
  storage.saveSnapshot({
    id: snapId,
    title: `手机自动推进前快照 (#${existingTurns.length}楼)`,
    cardId: ctx.cardId,
    presetId: ctx.config.activePresetId ?? null,
    state: { ...ctx.session.state },
    variables: { ...ctx.session.variables },
    recentMessages: [...ctx.session.recentMessages],
    createdAt: new Date().toISOString(),
  });

  const dirState = storage.getStoryDirectorState(ctx.storyKey);
  const matrixRoles = (dirState?.characterMatrix ?? [])
    .filter((c) => c.presenceMode !== 'dormant')
    .map((c) => c.name.trim())
    .filter(Boolean);
  const defaults = ctx.config.autoDirectorDefaults;
  const run = createAutoRunState({
    direction: directionText.trim() || '顺着当前现场处境与各角色自身短期目的自然推进剧情碰撞',
    activeRoles: matrixRoles.length > 0 ? matrixRoles : undefined,
    defaultCharName: ctx.activeCard.name,
    turnMode: 'fixed',
    requestedTurns: clampedTurns,
    maxTurns: clampedTurns,
    pacingMode: defaults?.pacingMode ?? 'focus',
    randomIntensity: defaults?.randomIntensity ?? 'low',
    writerModel: ctx.config.autoDirectorModel ?? 'inherit',
    stopOnGoal: defaults?.stopOnGoal ?? true,
    stopOnCriticalDice: defaults?.stopOnCriticalDice ?? true,
    startFloorIndex: existingTurns.length,
    preRunSnapshotId: snapId,
  });

  ctx.session.autoRun = run;
  ctx.session.turnCancelledAt = undefined;
  ctx.session.pendingAutoTurnMeta = undefined;
  storage.saveSession(ctx.session);
  if (ctx.boundConvId !== 'default') {
    ctx.sharedSession.autoRun = run;
    ctx.sharedSession.turnCancelledAt = undefined;
    storage.saveSession(ctx.sharedSession);
  }

  enqueueInboundImMessage(storage, {
    id: `im-auto-${Date.now()}`,
    provider,
    chatId,
    messageId: `auto-${Date.now()}`,
    text: '[Auto-Director] 执行已就绪的自动推进',
    receivedAt: Date.now(),
  });

  return { ok: true, plannedTurns: clampedTurns };
}

function buildCardsKeyboard(
  cards: CharacterCard[],
  activeCardId: string | null,
  page = 0,
): { text: string; keyboard: TelegramInlineButton[][] } {
  const pageSize = 10;
  const totalPages = Math.max(1, Math.ceil(cards.length / pageSize));
  const clampedPage = Math.max(0, Math.min(totalPages - 1, page));
  const start = clampedPage * pageSize;
  const slice = cards.slice(start, start + pageSize);

  const rows: TelegramInlineButton[][] = slice.map((c, idx) => {
    const num = start + idx + 1;
    const activeMark = c.id === activeCardId ? ' ●当前' : '';
    return [
      {
        text: `🎭 ${num}. ${c.name.slice(0, 24)}${activeMark}`,
        callback_data: `tg:cu:${shortIdHash(c.id)}`,
      },
    ];
  });

  const nav: TelegramInlineButton[] = [];
  if (clampedPage > 0) nav.push({ text: '⬅️ 上页', callback_data: `tg:cards:${clampedPage - 1}` });
  nav.push({ text: '🎛️ 总控台', callback_data: 'tg:menu' });
  nav.push({ text: '🗑️ 删卡模式', callback_data: 'tg:delmode' });
  if (clampedPage < totalPages - 1) nav.push({ text: '➡️ 下页', callback_data: `tg:cards:${clampedPage + 1}` });
  rows.push(nav);

  return {
    text: `🎭 **选择要切换的角色卡**（共 ${cards.length} 张 · 第 ${clampedPage + 1}/${totalPages} 页）\n点击按钮立即切换并自动推送该卡前情提要与最新楼层：`,
    keyboard: rows,
  };
}

/**
 * Normalizes slash commands, supporting concatenated numeric forms like `/card5`, `/floor8`, `/f8`, `/slot2`, `/rollback8`, `/auto3`.
 */
function parseSlashCommandAndArg(trimmed: string): { cmd: string; argStr: string } {
  const [rawCmd, ...restParts] = trimmed.split(/\s+/);
  const baseCmd = rawCmd.toLowerCase().replace(/@[^\s]+$/, '');
  const rest = restParts.join(' ').trim();

  const concatMatch = /^\/(card|slot|floor|f|jump|rollback|rb|branch|greeting|greet|auto|window|win)(\d+)$/i.exec(
    baseCmd,
  );
  if (concatMatch && !rest) {
    const verb = concatMatch[1].toLowerCase();
    const num = concatMatch[2];
    const normalizedCmd =
      verb === 'f' || verb === 'jump'
        ? '/floor'
        : verb === 'rb'
          ? '/rollback'
          : verb === 'greet'
            ? '/greeting'
            : verb === 'win'
              ? '/window'
              : `/${verb}`;
    return { cmd: normalizedCmd, argStr: num };
  }
  return { cmd: baseCmd, argStr: rest };
}

/**
 * Handles lightweight mobile management commands (zero LLM tokens, instant reply).
 * Returns `true` when the message was consumed as a command and should NOT trigger a story turn.
 */
export async function tryHandleImSlashCommand(
  storage: TavernStorage,
  msg: ImQueuedInboundMessage,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  // Handle Telegram direct file upload (.png / .json character card auto-import)
  if (msg.provider === 'telegram' && msg.attachment) {
    const cfg = storage.getConfig();
    const imCfg = resolveImBridgeConfig(cfg.imBridge);
    const secrets = storage.getImSecrets();
    const fileName = msg.attachment.fileName || 'card';
    const lower = fileName.toLowerCase();
    if (!lower.endsWith('.png') && !lower.endsWith('.json')) {
      await sendCommandReply(
        storage,
        msg,
        { text: `⚠️ 暂仅支持直接发送 .png 或 .json 格式的角色卡文件（当前收到：${fileName}）。` },
        fetchImpl,
      );
      return true;
    }
    const dl = await downloadTelegramFile(imCfg, secrets, msg.attachment.fileId, fetchImpl);
    if (!dl.ok) {
      await sendCommandReply(storage, msg, { text: `❌ 下载文件失败：${dl.reason}` }, fetchImpl);
      return true;
    }
    try {
      const card = lower.endsWith('.png')
        ? parseCharacterCardPng(dl.buffer, fileName.replace(/\.png$/i, ''))
        : parseCharacterCardJson(JSON.parse(dl.buffer.toString('utf8')), {
            fallbackName: fileName.replace(/\.json$/i, ''),
          });
      storage.saveCard(card);
      const greetingCount = 1 + (card.alternateGreetings?.length ?? 0);
      const loreCount = card.embeddedLorebook?.entries?.length ?? 0;
      const summary = [
        `✅ 角色卡导入成功：**${card.name}**`,
        `• 文件：${fileName}`,
        `• 开场白：${greetingCount} 个 · 内嵌世界书：${loreCount} 条`,
        `可直接点击下方按钮切换，或发送 /cards 查看全部角色卡。`,
      ].join('\n');
      const useCb =
        Buffer.byteLength(`tg:card_use:${card.id}`, 'utf8') <= 60
          ? `tg:card_use:${card.id}`
          : `tg:cu:${shortIdHash(card.id)}`;
      const delCb =
        Buffer.byteLength(`tg:delcard_ask:${card.id}`, 'utf8') <= 60
          ? `tg:delcard_ask:${card.id}`
          : `tg:da:${shortIdHash(card.id)}`;
      await sendTelegramInlineKeyboard(
        imCfg,
        secrets,
        msg.chatId,
        summary,
        [
          [
            { text: `🎭 立即切换到「${card.name.slice(0, 16)}」`, callback_data: useCb },
            { text: '🗑️ 撤销删除', callback_data: delCb },
          ],
        ],
        fetchImpl,
      );
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      await sendCommandReply(storage, msg, { text: `❌ 角色卡解析失败（${fileName}）：${reason}` }, fetchImpl);
    }
    return true;
  }

  const trimmed = msg.text.trim();
  if (!trimmed.startsWith('/')) return false;

  const { cmd, argStr } = parseSlashCommandAndArg(trimmed);
  const ctx = resolveImActiveContext(storage);
  const cfg = ctx.config;
  const imCfg = resolveImBridgeConfig(cfg.imBridge);
  const storyLog = new StoryLogStore(storage.rootDir);
  const storyKey = ctx.storyKey;
  const activeCard = ctx.activeCard;
  const embedColor = imCfg.discord.embedColor;

  if (cmd === '/menu' || cmd === '/start') {
    const turnCount = storyLog.countTurns(storyKey);
    const slotLabel = cfg.slotLabels?.[storyKey] || (ctx.slotId === 'default' ? '存档 1' : ctx.slotId);
    if (msg.provider === 'telegram' && fetchImpl === fetch) {
      void registerTelegramBotCommands(imCfg, storage.getImSecrets(), fetchImpl).catch(() => undefined);
    }
    const text = [
      '🎛️ **TavernInAGY 手机端总控台**',
      `• 当前角色：**${activeCard?.name ?? '未选择'}**`,
      `• 当前存档：**${slotLabel}**（共 **#${turnCount}** 楼）`,
      `• 绑定窗口：${ctx.boundConvId ? `已就绪${ctx.isWindowBound ? '（独立窗口同步）' : ''}` : '⚠️ 未绑定（请在电脑端发一次 /rp）'}`,
      '',
      '👇 直接点击下方按钮阅读前文、跳楼、从中间楼层开分支或切卡；直接打字发送即为下一轮剧情回复：',
    ].join('\n');
    await sendCommandReply(
      storage,
      msg,
      { text, telegramKeyboard: buildTelegramMainMenuKeyboard() },
      fetchImpl,
    );
    return true;
  }

  if (cmd === '/help') {
    const lines = [
      '`/menu` — 🎛️ 打开全按钮手机总控台（推荐！）',
      '`/skip [目标落点]` / `/skipbig [目标落点]` — ⏩ 小跨幕（快进琐碎过渡） / ⏭️ 大跨幕（蒙太奇跨过日常至下一关键节点）',
      '`/recent [N]` 或 `/catchup` — 📜 查看最近前情脉络 + 最新一楼',
      '`/toc` 或 `/floors` — 📋 楼层目录（点击楼层号自由跳楼）',
      '`/floor <楼号>`（或 `/f8`、`/floor 10-12`） — 📖 跳转到指定楼层阅读（#0 为开场白）',
      '`/branch <楼号>` — 🌿 从第 N 楼无损克隆新分支档续写（保留原档）',
      '`/rollback [楼号]` 或 `/undo` — ⏪ 撤回最新一楼，或定点退回第 N 楼',
      '`/cards` / `/card <序号>`（兼容 `/card5`） — 🎭 按钮切换角色卡并自动补课前情',
      '`/slots` / `/slot <序号|new>` — 💾 按钮切换或新建多周目存档',
      '`/greetings` / `/greeting <序号>` — 🎬 在 #0 楼切换多开场白',
      '`/windows` / `/window <序号>` — 🪟 查看或切换绑定的电脑端 /rp 窗口',
      '`/mvu` / `/matrix` — 📊 查看当前 MVU 变量 / 🧭 角色分层内心状态卡',
      '`/auto [轮数] [方向]` / `/stop` — ▶️ 手机启动自动推进 / ⏹️ 紧急暂停',
      '`/export [epub|md|jsonl]` — 📚 手机一键导出 EPUB 电子书',
      '📎 直接发送 `.png` / `.json` 文件即可自动导入角色卡',
    ];
    await sendCommandReply(
      storage,
      msg,
      {
        text: `✦ TavernInAGY 手机端快捷指令\n${lines.join('\n')}`,
        discordEmbed: {
          title: '✦ TavernInAGY 快捷指令手册',
          description: lines.join('\n'),
          color: embedColor,
          footer: { text: '以上指令直接读本地存档，不消耗模型额度' },
        },
        telegramKeyboard: buildTelegramMainMenuKeyboard(),
      },
      fetchImpl,
    );
    return true;
  }

  if (cmd === '/skip' || cmd === '/skipsmall' || cmd === '/skip_small' || cmd === '/skipbig' || cmd === '/skiplarge' || cmd === '/skip_large') {
    const isLarge = cmd === '/skipbig' || cmd === '/skiplarge' || cmd === '/skip_large';
    const label = isLarge ? '⏭️ 大跨幕' : '⏩ 小跨幕';
    const rewritten = argStr ? `${label}：${argStr}` : label;
    msg.text = rewritten;
    await sendCommandReply(
      storage,
      msg,
      {
        text: `${label}${argStr ? `（目标：${argStr}）` : ''}已派发，正在跨幕推进并停在下一拍互动开端…`,
      },
      fetchImpl,
    );
    return false;
  }

  if (cmd === '/status' || cmd === '/ping') {
    const turnCount = storyLog.countTurns(storyKey);
    const busyText = ctx.session.directorTurnState === 'dispatched' ? '正在生成中…' : '空闲可接收指令';
    const dcStyle = resolveDiscordDisplayStyle(imCfg.discord);
    const slotLabel = cfg.slotLabels?.[storyKey] || ctx.slotId;
    const text = [
      '✦ TavernInAGY 通道在线',
      `角色：${activeCard?.name ?? '未选择'} · 存档：${slotLabel} · 当前楼层：#${turnCount}`,
      `RP 绑定窗口：${ctx.boundConvId ? '已就绪' : '未绑定（请在 AGY 发送 /rp）'}`,
      `运行状态：${busyText}`,
      `输出模式：${imCfg.outputFormat.mode}（思考块=${imCfg.outputFormat.includeThinking ? '开' : '关'}，样式=${dcStyle}）`,
    ].join('\n');
    await sendCommandReply(
      storage,
      msg,
      {
        text,
        discordEmbed: {
          title: '✦ TavernInAGY 实时状态',
          color: embedColor,
          fields: [
            { name: '🎭 当前角色', value: activeCard?.name ?? '未选择', inline: true },
            { name: '📖 当前楼层', value: `#${turnCount}（${slotLabel}）`, inline: true },
            { name: '⚡ 状态', value: busyText, inline: true },
            {
              name: '🔗 RP 窗口',
              value: ctx.boundConvId ? '已绑定就绪' : '未绑定（请发送 /rp）',
              inline: true,
            },
            {
              name: '🎨 输出格式',
              value: `${imCfg.outputFormat.mode} · 思考=${imCfg.outputFormat.includeThinking ? '开' : '关'} · 样式=${dcStyle}`,
              inline: false,
            },
          ],
          footer: { text: '发送 /menu 打开全按钮控制台' },
        },
        telegramKeyboard: [
          [
            { text: '📜 前情+最新楼', callback_data: 'tg:recent' },
            { text: '📋 楼层目录', callback_data: 'tg:toc:0' },
            { text: '🎛️ 总控台', callback_data: 'tg:menu' },
          ],
        ],
      },
      fetchImpl,
    );
    return true;
  }

  if (cmd === '/mvu' || cmd === '/state') {
    const cleanStat = readableMvuData(ctx.session.statData ?? {});
    const embed = buildDiscordMvuEmbed({
      charName: activeCard?.name,
      userName: cfg.userName,
      sessionState: ctx.session.state,
      statData: cleanStat,
      embedColor,
    });
    const mvuSections = buildMvuStatusSections(cleanStat, {
      userName: cfg.userName,
      charName: activeCard?.name,
      useCodeTicks: false,
    });
    const mvuPlain =
      mvuSections.length > 0
        ? formatMvuSectionsAsMarkdown(mvuSections, { heading: `📊 ${activeCard?.name ?? '角色'} · 实时状态` }).slice(0, 3600)
        : [
            `📊 ${activeCard?.name ?? '角色'} · 实时状态`,
            `- **时辰**：${ctx.session.state.timeOfDay || '未记录'}`,
            `- **地点**：${ctx.session.state.location || '未记录'}`,
            `- **情绪**：${ctx.session.state.mood || '未记录'}`,
            `- **好感**：${ctx.session.state.affection}`,
            `- **衣着**：${ctx.session.state.outfit || '未记录'}`,
          ].join('\n');
    await sendCommandReply(storage, msg, { text: mvuPlain, discordEmbed: embed }, fetchImpl);
    return true;
  }

  if (cmd === '/matrix' || cmd === '/chars') {
    const dirState = storage.getStoryDirectorState(storyKey);
    const matrixText = formatCharacterMatrixForIm(dirState?.characterMatrix, activeCard?.name);
    await sendCommandReply(storage, msg, { text: matrixText }, fetchImpl);
    return true;
  }

  if (cmd === '/recent' || cmd === '/catchup' || cmd === '/history') {
    const count = Math.max(2, Math.min(10, parseInt(argStr, 10) || 4));
    if (msg.provider === 'telegram') {
      await sendTelegramCatchUpAndLatest(
        storage,
        storyLog,
        msg.chatId,
        `🎭 **${activeCard?.name ?? '当前周目'}**`,
        count,
        fetchImpl,
      );
      return true;
    }
    const turns = storyLog.readTurns(storyKey);
    if (turns.length === 0) {
      await sendCommandReply(storage, msg, { text: '当前存档尚无已落笔楼层。' }, fetchImpl);
      return true;
    }
    const lines = turns.slice(-count).map(summarizeFloorOneLiner);
    await sendCommandReply(storage, msg, { text: `📜 最近楼层脉络：\n${lines.join('\n')}` }, fetchImpl);
    return true;
  }

  if (cmd === '/toc' || cmd === '/floors') {
    const turns = storyLog.readTurns(storyKey);
    const pageNum = Math.max(0, (parseInt(argStr, 10) || 1) - 1);
    const toc = buildTocMessageAndKeyboard(activeCard, turns, pageNum);
    await sendCommandReply(
      storage,
      msg,
      { text: toc.text, telegramKeyboard: toc.keyboard },
      fetchImpl,
    );
    return true;
  }

  if (cmd === '/floor' || cmd === '/f' || cmd === '/jump' || cmd === '/read') {
    const turns = storyLog.readTurns(storyKey);
    if (!argStr) {
      const toc = buildTocMessageAndKeyboard(activeCard, turns, Math.max(0, Math.ceil(turns.length / 10) - 1));
      await sendCommandReply(storage, msg, { text: toc.text, telegramKeyboard: toc.keyboard }, fetchImpl);
      return true;
    }
    const rangeMatch = /^(\d+)\s*[-~～]\s*(\d+)$/.exec(argStr);
    if (rangeMatch && msg.provider === 'telegram') {
      const a = Math.max(0, parseInt(rangeMatch[1], 10));
      const b = Math.min(turns.length, parseInt(rangeMatch[2], 10));
      const from = Math.min(a, b);
      const to = Math.min(from + 4, Math.max(a, b)); // cap at 5 floors per burst
      for (let f = from; f <= to; f++) {
        await sendTelegramFloorView(storage, storyLog, msg.chatId, f, fetchImpl);
      }
      return true;
    }
    const targetFloor = parseInt(argStr, 10);
    if (!Number.isFinite(targetFloor) || targetFloor < 0 || targetFloor > turns.length) {
      await sendCommandReply(
        storage,
        msg,
        { text: `⚠️ 楼层号超出范围（当前有效范围：#0 ~ #${turns.length}）。` },
        fetchImpl,
      );
      return true;
    }
    if (msg.provider === 'telegram') {
      await sendTelegramFloorView(storage, storyLog, msg.chatId, targetFloor, fetchImpl);
      return true;
    }
    if (targetFloor === 0) {
      const opening = cleanGreetingText(activeCard?.firstMessage ?? '');
      await sendCommandReply(storage, msg, { text: `📖 #0 开场白：\n\n${opening}` }, fetchImpl);
      return true;
    }
    const turn = turns[targetFloor - 1];
    const formatted = formatImTurnOutput({
      turn,
      charName: activeCard?.name,
      userName: cfg.userName,
      format: imCfg.outputFormat,
    });
    await sendCommandReply(storage, msg, { text: formatted.chunks.join('\n\n') }, fetchImpl);
    return true;
  }

  if (cmd === '/branch') {
    const turns = storyLog.readTurns(storyKey);
    const targetFloor = argStr ? parseInt(argStr, 10) : turns.length;
    if (!Number.isFinite(targetFloor) || targetFloor < 0 || targetFloor > turns.length) {
      await sendCommandReply(
        storage,
        msg,
        { text: `⚠️ 请指定有效的分支楼层号（#0 ~ #${turns.length}），例如：/branch ${Math.max(1, turns.length - 1)}` },
        fetchImpl,
      );
      return true;
    }
    const br = branchPlaythroughAtFloor(storage, targetFloor);
    if (!br.ok) {
      await sendCommandReply(storage, msg, { text: `⚠️ ${br.reason}` }, fetchImpl);
      return true;
    }
    await sendCommandReply(
      storage,
      msg,
      {
        text: `🌿 **已从第 #${targetFloor} 楼创建并切换至新分支存档：「${br.slotLabel}」**\n• 原存档完好保留；\n• 新存档已完整继承截至第 #${targetFloor} 楼的 MVU 变量、角色分层状态卡与记忆表格。\n\n直接发送消息即可从第 #${targetFloor} 楼往后开启新走向！`,
        telegramKeyboard: [
          [
            { text: `📖 查看当前 #${targetFloor} 楼现场`, callback_data: `tg:fl:${targetFloor}` },
            { text: '💾 存档管理', callback_data: 'tg:slots' },
          ],
        ],
      },
      fetchImpl,
    );
    return true;
  }

  if (cmd === '/last') {
    const turns = storyLog.readTurns(storyKey);
    const latest = turns[turns.length - 1];
    if (!latest) {
      if (msg.provider === 'telegram') {
        await sendTelegramFloorView(storage, storyLog, msg.chatId, 0, fetchImpl);
        return true;
      }
      await sendCommandReply(storage, msg, { text: '当前存档还没有已落笔的楼层。' }, fetchImpl);
      return true;
    }
    await dispatchImTurnOutput(
      storage,
      {
        turn: latest,
        charName: activeCard?.name,
        userName: cfg.userName,
        avatarDataUrl: activeCard?.avatarDataUrl,
        turnSource: 'im',
        turnImTarget: { provider: msg.provider, chatId: msg.chatId, receiveIdType: msg.receiveIdType },
        forceSend: true,
      },
      fetchImpl,
    );
    return true;
  }

  if (cmd === '/rollback' || cmd === '/undo') {
    if (argStr && /^\d+$/.test(argStr)) {
      const targetFloor = parseInt(argStr, 10);
      const total = storyLog.countTurns(storyKey);
      if (targetFloor < 0 || targetFloor >= total) {
        await sendCommandReply(
          storage,
          msg,
          { text: `⚠️ 定点退回目标楼层需在 0 ~ ${Math.max(0, total - 1)} 之间（当前共 #${total} 楼）。` },
          fetchImpl,
        );
        return true;
      }
      if (msg.provider === 'telegram') {
        await sendTelegramInlineKeyboard(
          imCfg,
          storage.getImSecrets(),
          msg.chatId,
          `⚠️ **确认要原地退回第 #${targetFloor} 楼吗？**\n这将永久删除第 #${targetFloor + 1} ~ #${total} 楼（共 ${total - targetFloor} 楼），并同步回拨 MVU 变量、角色状态卡与记忆表格。\n💡 *若想保留原记录，建议点「🌿 改为无损开新分支档」！*`,
          [
            [
              { text: `🌿 改为开新分支档（推荐）`, callback_data: `tg:br_yes:${targetFloor}` },
              { text: `⏪ 确认退回 #${targetFloor} 楼`, callback_data: `tg:rb_yes:${targetFloor}` },
            ],
            [{ text: '✖️ 取消', callback_data: 'tg:delcard_no' }],
          ],
          fetchImpl,
        );
        return true;
      }
      const rbRes = rollbackToFloorNumber(storage, targetFloor);
      await sendCommandReply(
        storage,
        msg,
        {
          text: rbRes.ok
            ? `✅ 已退回第 #${rbRes.keptFloors} 楼（已移除后续 ${rbRes.droppedFloors} 楼），MVU 与人物状态卡已同步回退。`
            : `⚠️ ${rbRes.reason}`,
        },
        fetchImpl,
      );
      return true;
    }

    const res = rollbackLatestTurn(storage);
    if (!res.ok) {
      await sendCommandReply(storage, msg, { text: `⚠️ ${res.reason}` }, fetchImpl);
      return true;
    }
    const prevHint = res.previousUserMessage ? `\n原指令参考：\n> ${res.previousUserMessage}` : '';
    const text = `✅ 已撤回第 #${res.rolledBackIndex} 楼并同步恢复 MVU、人物状态卡与记忆表格。你可以直接发送新指令重新演绎。${prevHint}`;
    await sendCommandReply(
      storage,
      msg,
      {
        text,
        discordEmbed: {
          title: `↻ 已撤回第 #${res.rolledBackIndex} 楼`,
          description: `MVU 与角色状态已回滚至上一楼快照，直接发送新消息即可重新演绎。${prevHint}`,
          color: 0xe07a5f,
        },
      },
      fetchImpl,
    );
    return true;
  }

  if (cmd === '/cards' || cmd === '/card') {
    const cards = storage.listCards();
    if (cards.length === 0) {
      await sendCommandReply(storage, msg, { text: '当前尚未导入任何角色卡。' }, fetchImpl);
      return true;
    }
    if ((cmd === '/card' && argStr) || (cmd === '/cards' && argStr && !/^\d+$/.test(argStr))) {
      const idx = parseInt(argStr, 10);
      const target =
        Number.isFinite(idx) && idx >= 1 && idx <= cards.length
          ? cards[idx - 1]
          : cards.find((c) => c.name.toLowerCase().includes(argStr.toLowerCase()));
      if (!target) {
        await sendCommandReply(storage, msg, { text: `⚠️ 未找到匹配的角色卡「${argStr}」，发送 /cards 查看列表。` }, fetchImpl);
        return true;
      }
      const nextCtx = applyImCardAndSlotSelection(storage, storyLog, { cardId: target.id });
      const count = storyLog.countTurns(nextCtx.storyKey);
      if (msg.provider === 'telegram') {
        await sendTelegramCatchUpAndLatest(
          storage,
          storyLog,
          msg.chatId,
          `✅ **已切换角色卡为：${target.name}**（存档共 ${count} 楼${nextCtx.isWindowBound ? ' · 已同步独立窗口' : ''}）`,
          4,
          fetchImpl,
        );
        return true;
      }
      await sendCommandReply(
        storage,
        msg,
        {
          text: `✅ 已切换角色卡为：**${target.name}**（当前存档共 ${count} 楼）`,
          discordEmbed: {
            title: `🎭 已切换角色：${target.name}`,
            description: `当前周目共 **${count}** 楼，MVU 状态已自动同步。直接发消息即可继续演绎。`,
            color: embedColor,
          },
        },
        fetchImpl,
      );
      return true;
    }

    if (msg.provider === 'telegram') {
      const page = argStr ? Math.max(0, parseInt(argStr, 10) - 1) : 0;
      const view = buildCardsKeyboard(cards, ctx.cardId, page);
      await sendTelegramInlineKeyboard(imCfg, storage.getImSecrets(), msg.chatId, view.text, view.keyboard, fetchImpl);
      return true;
    }

    const listLines = cards.map((c, i) => {
      const activeMark = c.id === ctx.cardId ? ' ● 当前' : '';
      return `${i + 1}. **${c.name}**${activeMark}`;
    });
    await sendCommandReply(
      storage,
      msg,
      {
        text: `🎭 角色卡列表（发送 /card <序号> 切换）：\n${listLines.join('\n')}`,
        discordEmbed: {
          title: '🎭 已导入角色卡列表',
          description: `${listLines.join('\n')}\n\n发送 \`/card <序号>\` 切换激活角色。`,
          color: embedColor,
        },
      },
      fetchImpl,
    );
    return true;
  }

  if (cmd === '/greetings' || cmd === '/greeting') {
    if (!activeCard) {
      await sendCommandReply(storage, msg, { text: '请先选择一张角色卡。' }, fetchImpl);
      return true;
    }
    const greetings = [activeCard.firstMessage, ...(activeCard.alternateGreetings ?? [])];
    const currentIdx = Math.max(0, Math.min(greetings.length - 1, cfg.activeGreetingIndices?.[storyKey] ?? 0));
    if (argStr) {
      const nextIdx = parseInt(argStr, 10) - 1;
      if (!Number.isFinite(nextIdx) || nextIdx < 0 || nextIdx >= greetings.length) {
        await sendCommandReply(
          storage,
          msg,
          { text: `⚠️ 开场白序号需在 1 ~ ${greetings.length} 之间。` },
          fetchImpl,
        );
        return true;
      }
      const nextCfg = storage.saveConfig({
        activeGreetingIndices: { ...(cfg.activeGreetingIndices ?? {}), [storyKey]: nextIdx },
      });
      if (storyLog.countTurns(storyKey) === 0) {
        syncSessionAfterStoryChange(storage, storyLog, nextCfg, storyKey, ctx.cardId);
      }
      if (msg.provider === 'telegram') {
        await sendTelegramFloorView(
          storage,
          storyLog,
          msg.chatId,
          0,
          fetchImpl,
          `✅ 已切换至开场白 #${nextIdx + 1}/${greetings.length}`,
        );
        return true;
      }
      await sendCommandReply(storage, msg, { text: `✅ 已切换至开场白 #${nextIdx + 1}/${greetings.length}` }, fetchImpl);
      return true;
    }
    const kb: TelegramInlineButton[][] = [];
    const btns = greetings.map((_, i) => ({
      text: `🎬 开场白 #${i + 1}${i === currentIdx ? ' ●当前' : ''}`,
      callback_data: `tg:gu:${i}`,
    }));
    for (let i = 0; i < btns.length; i += 3) kb.push(btns.slice(i, i + 3));
    kb.push([{ text: '📖 查看当前 #0 开场白', callback_data: 'tg:fl:0' }]);
    await sendCommandReply(
      storage,
      msg,
      {
        text: `🎬 **${activeCard.name} · 开场白列表**（共 ${greetings.length} 个，当前 #${currentIdx + 1}）：`,
        telegramKeyboard: kb,
      },
      fetchImpl,
    );
    return true;
  }

  if (cmd === '/windows' || cmd === '/window') {
    const bindings = storage.listWindowBindings();
    const shared = storage.getSession('default');
    const currentConv = shared.activeRpConversationId?.trim() || '';
    if (bindings.length === 0) {
      await sendCommandReply(
        storage,
        msg,
        {
          text: currentConv
            ? `🪟 当前已绑定窗口：\`${currentConv.slice(0, 8)}…\`（无额外多开独立窗口）。`
            : '⚠️ 当前没有检测到已发送 `/rp` 的绑定窗口，请先在电脑端 Antigravity 对话中发送 `/rp`。',
        },
        fetchImpl,
      );
      return true;
    }
    if (argStr) {
      const idx = parseInt(argStr, 10) - 1;
      const picked = bindings[idx];
      if (!picked) {
        await sendCommandReply(storage, msg, { text: `⚠️ 窗口序号需在 1 ~ ${bindings.length} 之间。` }, fetchImpl);
        return true;
      }
      shared.activeRpConversationId = picked.conversationId;
      shared.lastRpActivatedConversationId = picked.conversationId;
      shared.lastRpActivatedAt = Date.now();
      storage.saveSession(shared);
      const pickedCard = picked.cardId ? storage.getCard(picked.cardId) : null;
      if (msg.provider === 'telegram') {
        await sendTelegramCatchUpAndLatest(
          storage,
          storyLog,
          msg.chatId,
          `🪟 **已切换绑定窗口至：${pickedCard?.name ?? '未选卡'}**（\`${picked.conversationId.slice(0, 8)}…\`）`,
          4,
          fetchImpl,
        );
        return true;
      }
      await sendCommandReply(
        storage,
        msg,
        { text: `✅ 已切换绑定窗口至：${pickedCard?.name ?? picked.conversationId}` },
        fetchImpl,
      );
      return true;
    }
    const lines = bindings.map((b, i) => {
      const c = b.cardId ? storage.getCard(b.cardId) : null;
      const sk = resolveStoryKey(b.cardId || 'default', b.slotId || 'default');
      const cnt = storyLog.countTurns(sk);
      const mark = b.conversationId === currentConv ? ' ●当前绑定' : '';
      return `${i + 1}. **${c?.name ?? '未选卡'}**（#${cnt}楼 · 窗口 \`${b.conversationId.slice(0, 8)}…\`）${mark}`;
    });
    const kb: TelegramInlineButton[][] = bindings.slice(0, 15).map((b, i) => {
      const c = b.cardId ? storage.getCard(b.cardId) : null;
      const mark = b.conversationId === currentConv ? ' ●当前' : '';
      return [
        {
          text: `🪟 ${i + 1}. ${(c?.name ?? '窗口').slice(0, 18)} (${b.conversationId.slice(0, 6)})${mark}`,
          callback_data: `tg:wu:${shortIdHash(b.conversationId)}`,
        },
      ];
    });
    kb.push([{ text: '🎛️ 总控台', callback_data: 'tg:menu' }]);
    await sendCommandReply(
      storage,
      msg,
      {
        text: `🪟 **已开启的 Antigravity RP 独立窗口**（点击切换手机控制的窗口）：\n${lines.join('\n')}`,
        telegramKeyboard: kb,
      },
      fetchImpl,
    );
    return true;
  }

  if (cmd === '/auto') {
    const parts = argStr.split(/\s+/).filter(Boolean);
    let turnsNum = 3;
    let dirNote = '';
    if (parts.length > 0 && /^\d+$/.test(parts[0])) {
      turnsNum = parseInt(parts[0], 10);
      dirNote = parts.slice(1).join(' ');
    } else {
      dirNote = argStr;
    }
    const autoRes = startImAutoRun(storage, turnsNum, dirNote, msg.chatId, msg.provider);
    if (!autoRes.ok) {
      await sendCommandReply(storage, msg, { text: `⚠️ ${autoRes.reason}` }, fetchImpl);
      return true;
    }
    await sendCommandReply(
      storage,
      msg,
      {
        text: `▶️ **已启动自动推进（计划连跑 ${autoRes.plannedTurns} 轮）**${dirNote ? `\n方向：${dirNote}` : ''}\n每完成一轮会自动实时推送到本聊天；如需中途急停可随时点击下方按钮或发送 \`/stop\`。`,
        telegramKeyboard: [[{ text: '⏹️ 紧急停止自动推进', callback_data: 'tg:stop' }]],
      },
      fetchImpl,
    );
    return true;
  }

  if (cmd === '/stop' || cmd === '/cancel') {
    const stopped = stopImGenerationAndAutoRun(storage);
    await sendCommandReply(
      storage,
      msg,
      {
        text: `⏹️ **已发送紧急停止信号**${stopped.stoppedAuto ? '（自动推进已暂停）' : ''}，清空排队消息与在途派发票据（${stopped.cancelledTickets} 张）。`,
      },
      fetchImpl,
    );
    return true;
  }

  if (cmd === '/export' || cmd === '/epub') {
    const turns = storyLog.readTurns(storyKey);
    if (turns.length === 0) {
      await sendCommandReply(storage, msg, { text: '当前存档还没有可导出的剧情楼层。' }, fetchImpl);
      return true;
    }
    if (msg.provider !== 'telegram') {
      await sendCommandReply(storage, msg, { text: '⚠️ 手机端文件导出目前仅支持 Telegram 通道。' }, fetchImpl);
      return true;
    }
    const fmtRaw = (cmd === '/epub' ? 'epub' : argStr.toLowerCase() || 'epub').trim();
    const fmt = fmtRaw === 'md' || fmtRaw === 'markdown' ? 'md' : fmtRaw === 'jsonl' ? 'jsonl' : 'epub';
    const cardName = activeCard?.name || 'Story';
    const safeTitle = cardName.replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 48) || 'story';
    const dateStamp = new Date().toISOString().slice(0, 10);
    const secrets = storage.getImSecrets();

    let filename = '';
    let buffer: Buffer;
    let mimeType = 'application/octet-stream';
    let caption = '';

    if (fmt === 'md') {
      const md = exportSlotAsMarkdown(turns, { cardName, userName: cfg.userName || 'User' });
      filename = `${safeTitle}_${dateStamp}.md`;
      buffer = Buffer.from(md, 'utf8');
      mimeType = 'text/markdown; charset=utf-8';
      caption = `📝 ${cardName} · 共 ${turns.length} 楼（Markdown 导出）`;
    } else if (fmt === 'jsonl') {
      const jsonl = exportSlotAsSillyTavernJsonl(turns, { charName: cardName, userName: cfg.userName || 'User' });
      filename = `${safeTitle}_${dateStamp}.jsonl`;
      buffer = Buffer.from(jsonl, 'utf8');
      mimeType = 'application/x-ndjson; charset=utf-8';
      caption = `💾 ${cardName} · 共 ${turns.length} 楼（SillyTavern JSONL 导出）`;
    } else {
      const greetings = activeCard ? [activeCard.firstMessage, ...(activeCard.alternateGreetings ?? [])] : [];
      const greetIdx = cfg.activeGreetingIndices?.[storyKey] ?? 0;
      const opening = greetings[greetIdx] || activeCard?.firstMessage || undefined;
      const epub = exportNovelAsEpub({
        bookTitle: cardName,
        author: cfg.userName || 'TavernInAGY',
        opening,
        includeOpeningAsPrologue: Boolean(opening),
        turns,
      });
      filename = `${safeTitle}_${dateStamp}.epub`;
      buffer = epub.buffer;
      mimeType = 'application/epub+zip';
      caption = `📚 ${cardName} · 共 ${epub.chapters.length} 章 / ${epub.totalChars} 字（EPUB 电子书，含完整目录）`;
    }

    const sendRes = await sendTelegramDocument(
      imCfg,
      secrets,
      msg.chatId,
      { filename, buffer, mimeType, caption },
      fetchImpl,
    );
    if (!sendRes.ok) {
      await sendCommandReply(storage, msg, { text: `❌ 导出发送失败：${sendRes.detail}` }, fetchImpl);
    }
    return true;
  }

  if (cmd === '/delcard' || cmd === '/deletecard') {
    const cards = storage.listCards();
    if (cards.length === 0) {
      await sendCommandReply(storage, msg, { text: '当前角色卡库为空，没有可删除的角色卡。' }, fetchImpl);
      return true;
    }
    const secrets = storage.getImSecrets();
    if (argStr) {
      const idx = parseInt(argStr, 10);
      const target =
        Number.isFinite(idx) && idx >= 1 && idx <= cards.length
          ? cards[idx - 1]
          : cards.find((c) => c.name.toLowerCase().includes(argStr.toLowerCase()));
      if (!target) {
        await sendCommandReply(storage, msg, { text: `⚠️ 未找到匹配的角色卡「${argStr}」，发送 /delcard 查看选项。` }, fetchImpl);
        return true;
      }
      if (msg.provider === 'telegram') {
        const yesCb =
          Buffer.byteLength(`tg:delcard_yes:${target.id}`, 'utf8') <= 60
            ? `tg:delcard_yes:${target.id}`
            : `tg:dy:${shortIdHash(target.id)}`;
        await sendTelegramInlineKeyboard(
          imCfg,
          secrets,
          msg.chatId,
          `⚠️ 确认要永久删除角色卡「${target.name}」吗？\n（已保存的剧情周目记录不会被删除，但角色卡本体将从卡库移除）`,
          [
            [
              { text: `🗑️ 确认删除「${target.name.slice(0, 14)}」`, callback_data: yesCb },
              { text: '✖️ 取消', callback_data: 'tg:delcard_no' },
            ],
          ],
          fetchImpl,
        );
        return true;
      }
    }
    if (msg.provider === 'telegram') {
      const rows: TelegramInlineButton[][] = cards.slice(0, 30).map((c, i) => {
        const activeMark = c.id === ctx.cardId ? ' ●当前' : '';
        const askCb =
          Buffer.byteLength(`tg:delcard_ask:${c.id}`, 'utf8') <= 60
            ? `tg:delcard_ask:${c.id}`
            : `tg:da:${shortIdHash(c.id)}`;
        return [{ text: `🗑️ ${i + 1}. ${c.name.slice(0, 24)}${activeMark}`, callback_data: askCb }];
      });
      rows.push([{ text: '✖️ 取消', callback_data: 'tg:delcard_no' }]);
      await sendTelegramInlineKeyboard(
        imCfg,
        secrets,
        msg.chatId,
        `🗑️ 请点选要删除的角色卡（共 ${cards.length} 张，点击后会进入二次确认）：`,
        rows,
        fetchImpl,
      );
      return true;
    }
    const listLines = cards.map((c, i) => `${i + 1}. ${c.name}${c.id === ctx.cardId ? ' ●当前' : ''}`);
    await sendCommandReply(storage, msg, { text: `角色卡列表：\n${listLines.join('\n')}` }, fetchImpl);
    return true;
  }

  if (cmd === '/slots' || cmd === '/slot') {
    if (!ctx.cardId) {
      await sendCommandReply(storage, msg, { text: '请先选择一张角色卡（发送 /cards 查看）。' }, fetchImpl);
      return true;
    }
    const currentSlot = ctx.slotId || 'default';
    const slots = storyLog.listSlots(ctx.cardId, currentSlot, cfg.slotLabels);

    if (cmd === '/slot' && argStr) {
      if (argStr.toLowerCase() === 'new') {
        const created = storyLog.createSlot(ctx.cardId);
        applyImCardAndSlotSelection(storage, storyLog, { cardId: ctx.cardId, slotId: created.slotId });
        if (msg.provider === 'telegram') {
          await sendTelegramFloorView(
            storage,
            storyLog,
            msg.chatId,
            0,
            fetchImpl,
            `✅ **已为 ${activeCard?.name ?? '当前角色'} 开启全新空白周目存档**（旧存档完好保留）`,
          );
          return true;
        }
        await sendCommandReply(
          storage,
          msg,
          { text: `✅ 已为 **${activeCard?.name ?? '当前角色'}** 开启全新周目存档（旧周目完好保留）。` },
          fetchImpl,
        );
        return true;
      }
      const idx = parseInt(argStr, 10);
      const targetSlot =
        Number.isFinite(idx) && idx >= 1 && idx <= slots.length
          ? slots[idx - 1]
          : slots.find((s) => s.slotId === argStr);
      if (!targetSlot) {
        await sendCommandReply(storage, msg, { text: `⚠️ 未找到存档「${argStr}」，发送 /slots 查看列表。` }, fetchImpl);
        return true;
      }
      applyImCardAndSlotSelection(storage, storyLog, { cardId: ctx.cardId, slotId: targetSlot.slotId });
      if (msg.provider === 'telegram') {
        await sendTelegramCatchUpAndLatest(
          storage,
          storyLog,
          msg.chatId,
          `✅ **已切换存档至：${targetSlot.label}**`,
          4,
          fetchImpl,
        );
        return true;
      }
      await sendCommandReply(
        storage,
        msg,
        { text: `✅ 已切换至 **${targetSlot.label}**，MVU 状态已同步。` },
        fetchImpl,
      );
      return true;
    }

    if (msg.provider === 'telegram') {
      const kb: TelegramInlineButton[][] = slots.slice(0, 20).map((s, i) => [
        {
          text: `💾 ${i + 1}. ${s.label}${s.slotId === currentSlot ? ' ●当前' : ''}`,
          callback_data: `tg:su:${shortIdHash(s.slotId)}`,
        },
      ]);
      kb.push([
        { text: '➕ 新建空白周目', callback_data: 'tg:slot_new' },
        { text: '🎛️ 总控台', callback_data: 'tg:menu' },
      ]);
      await sendTelegramInlineKeyboard(
        imCfg,
        storage.getImSecrets(),
        msg.chatId,
        `🗂️ **${activeCard?.name ?? '当前角色'} · 存档管理**（点击切换存档并自动查看前情）：`,
        kb,
        fetchImpl,
      );
      return true;
    }

    const lines = slots.map((s, i) => `${i + 1}. ${s.label}${s.slotId === currentSlot ? ' ● 当前' : ''}`);
    await sendCommandReply(
      storage,
      msg,
      {
        text: `🗂️ ${activeCard?.name ?? '当前角色'} 存档列表：\n${lines.join('\n')}\n发送 /slot <序号> 切换，或 /slot new 新开周目。`,
        discordEmbed: {
          title: `🗂️ ${activeCard?.name ?? '当前角色'} · 多周目存档`,
          description: `${lines.join('\n')}\n\n发送 \`/slot <序号>\` 切换，或 \`/slot new\` 开启新周目。`,
          color: embedColor,
        },
      },
      fetchImpl,
    );
    return true;
  }

  if (cmd === '/format') {
    if (!argStr) {
      const f = imCfg.outputFormat;
      const style = resolveDiscordDisplayStyle(imCfg.discord);
      await sendCommandReply(
        storage,
        msg,
        {
          text: [
            `🎨 当前输出配置：mode=${f.mode} | 思考块=${f.includeThinking ? 'on' : 'off'} | 状态=${f.includeStats ? (f.statsDetail ?? 'mvu') : 'off'} | 摘要=${f.includeSummary ? 'on' : 'off'} | 样式=${style}`,
            '示例：/format clean stats=mvu style=embed 或 /format clean stats=basic style=prose',
          ].join('\n'),
        },
        fetchImpl,
      );
      return true;
    }
    const tokens = argStr.toLowerCase().split(/\s+/);
    const nextFormat = { ...imCfg.outputFormat };
    const nextDiscord = { ...imCfg.discord };
    for (const tok of tokens) {
      if (tok === 'clean' || tok === 'raw' || tok === 'summary') nextFormat.mode = tok;
      else if (tok === 'think=on') nextFormat.includeThinking = true;
      else if (tok === 'think=off') nextFormat.includeThinking = false;
      else if (tok === 'stats=on' || tok === 'stats=mvu') {
        nextFormat.includeStats = true;
        nextFormat.statsDetail = 'mvu';
      } else if (tok === 'stats=basic') {
        nextFormat.includeStats = true;
        nextFormat.statsDetail = 'basic';
      } else if (tok === 'stats=off') nextFormat.includeStats = false;
      else if (tok === 'summary=on') nextFormat.includeSummary = true;
      else if (tok === 'summary=off') nextFormat.includeSummary = false;
      else if (tok === 'style=prose') {
        nextDiscord.displayStyle = 'prose';
        nextDiscord.useEmbeds = false;
      } else if (tok === 'style=embed' || tok === 'embed=on') {
        nextDiscord.displayStyle = 'embed';
        nextDiscord.useEmbeds = true;
      } else if (tok === 'style=plain' || tok === 'embed=off') {
        nextDiscord.displayStyle = 'plain';
        nextDiscord.useEmbeds = false;
      }
    }
    const updated: ImBridgeConfig = resolveImBridgeConfig({
      ...imCfg,
      outputFormat: nextFormat,
      discord: nextDiscord,
    });
    storage.saveConfig({ imBridge: updated });
    await sendCommandReply(
      storage,
      msg,
      {
        text: `✅ 已更新输出格式：mode=${updated.outputFormat.mode} | 思考块=${updated.outputFormat.includeThinking ? 'on' : 'off'} | 状态=${updated.outputFormat.includeStats ? (updated.outputFormat.statsDetail ?? 'mvu') : 'off'} | 样式=${resolveDiscordDisplayStyle(updated.discord)}`,
      },
      fetchImpl,
    );
    return true;
  }

  return false;
}

/**
 * Handles Discord Message Component (button) interactions received via Gateway `INTERACTION_CREATE`.
 */
export async function handleDiscordComponentInteraction(
  storage: TavernStorage,
  interaction: DiscordComponentInteraction,
  opts: {
    onEnqueued?: () => void;
    fetchImpl?: typeof fetch;
  } = {},
): Promise<void> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const ctx = resolveImActiveContext(storage);
  const cfg = ctx.config;
  const imCfg = resolveImBridgeConfig(cfg.imBridge);
  const secrets = storage.getImSecrets();
  const storyLog = new StoryLogStore(storage.rootDir);
  const storyKey = ctx.storyKey;
  const activeCard = ctx.activeCard;
  const parts = interaction.customId.split(':');
  if (parts[0] !== 'tavern' || parts.length < 3) {
    await respondDiscordInteraction(
      imCfg,
      interaction.id,
      interaction.token,
      { content: '未知按钮操作。', ephemeral: true },
      fetchImpl,
    );
    return;
  }

  const action = parts[1];
  const turnId = parts[2];
  const turns = storyLog.readTurns(storyKey);
  const turn = turns.find((t) => t.turnId === turnId);

  if (action === 'mvu') {
    const rawStat = turn?.statData ?? ctx.session.statData ?? {};
    const stateForDisplay = turn?.statsSnapshot
      ? {
          ...ctx.session.state,
          location: turn.statsSnapshot.location ?? ctx.session.state.location,
          timeOfDay: turn.statsSnapshot.timeOfDay ?? ctx.session.state.timeOfDay,
          mood: turn.statsSnapshot.mood ?? ctx.session.state.mood,
          outfit: turn.statsSnapshot.outfit ?? ctx.session.state.outfit,
          affection: turn.statsSnapshot.affection ?? ctx.session.state.affection,
        }
      : ctx.session.state;
    const embed = buildDiscordMvuEmbed({
      charName: activeCard?.name,
      userName: cfg.userName,
      turnIndex: turn?.index,
      sessionState: stateForDisplay,
      statData: readableMvuData(rawStat),
      embedColor: imCfg.discord.embedColor,
    });
    await respondDiscordInteraction(
      imCfg,
      interaction.id,
      interaction.token,
      { embeds: [embed], ephemeral: true },
      fetchImpl,
    );
    return;
  }

  if (action === 'think') {
    if (!turn) {
      await respondDiscordInteraction(
        imCfg,
        interaction.id,
        interaction.token,
        { content: '未找到对应楼层记录（可能已切档或已撤回）。', ephemeral: true },
        fetchImpl,
      );
      return;
    }
    const thinkingBlocks = extractAllThinkingFromTurn(turn);
    const embed = buildDiscordThinkingEmbed({
      charName: activeCard?.name,
      turnIndex: turn.index,
      thinkingBlocks,
      embedColor: imCfg.discord.embedColor,
    });
    await respondDiscordInteraction(
      imCfg,
      interaction.id,
      interaction.token,
      { embeds: [embed], ephemeral: true },
      fetchImpl,
    );
    return;
  }

  if (action === 'rollback') {
    const res = rollbackLatestTurn(storage, turnId);
    await respondDiscordInteraction(
      imCfg,
      interaction.id,
      interaction.token,
      {
        content: res.ok
          ? `✅ 已撤回第 #${res.rolledBackIndex} 楼并恢复 MVU 状态。${res.previousUserMessage ? `\n原指令参考：> ${res.previousUserMessage}` : ''}`
          : `⚠️ ${res.reason}`,
        ephemeral: true,
      },
      fetchImpl,
    );
    return;
  }

  if (action === 'opt') {
    const optIdx = parseInt(parts[3] ?? '', 10);
    const resolvedOpts = turn ? extractTurnOptions(turn) : [];
    const opt = Number.isFinite(optIdx) ? resolvedOpts[optIdx] : undefined;
    if (!turn || !opt) {
      await respondDiscordInteraction(
        imCfg,
        interaction.id,
        interaction.token,
        { content: '该选项已过期或不存在。', ephemeral: true },
        fetchImpl,
      );
      return;
    }
    await respondDiscordInteraction(
      imCfg,
      interaction.id,
      interaction.token,
      { content: `✅ 已选择行动：**${opt.text}**\n正在触发下一轮演绎…`, ephemeral: true },
      fetchImpl,
    );
    const queued = enqueueInboundImMessage(storage, {
      id: `dc-btn-${interaction.id}`,
      provider: 'discord',
      chatId: interaction.channelId,
      senderId: interaction.userId,
      senderName: interaction.userName,
      messageId: interaction.id,
      text: opt.text,
      receivedAt: Date.now(),
    });
    if (queued.accepted) {
      if (imCfg.discord.enableTypingFeedback !== false) {
        void triggerDiscordTyping(imCfg, secrets, interaction.channelId, fetchImpl);
      }
      opts.onEnqueued?.();
    }
    return;
  }

  await respondDiscordInteraction(
    imCfg,
    interaction.id,
    interaction.token,
    { content: '暂不支持的按钮动作。', ephemeral: true },
    fetchImpl,
  );
}

export async function markDiscordInboundAccepted(
  storage: TavernStorage,
  msg: ImQueuedInboundMessage,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  if (msg.provider !== 'discord') return;
  const imCfg = resolveImBridgeConfig(storage.getConfig().imBridge);
  if (imCfg.discord.enableTypingFeedback === false) return;
  const secrets = storage.getImSecrets();
  await Promise.all([
    addDiscordReaction(imCfg, secrets, msg.chatId, msg.messageId, '⏳', fetchImpl),
    triggerDiscordTyping(imCfg, secrets, msg.chatId, fetchImpl),
  ]);
}

function findCardByIdOrShortHash(cards: CharacterCard[], idOrHash: string): CharacterCard | undefined {
  return cards.find((c) => c.id === idOrHash || shortIdHash(c.id) === idOrHash);
}

/**
 * Handles Telegram InlineKeyboard button callbacks (full mobile console, floor reader, branching, rollback, options, cards, slots, windows).
 */
export async function handleTelegramCallbackQuery(
  storage: TavernStorage,
  cb: TelegramCallbackQuery,
  fetchImpl: typeof fetch = fetch,
  opts: { onEnqueued?: () => void } = {},
): Promise<void> {
  const ctx = resolveImActiveContext(storage);
  const cfg = ctx.config;
  const imCfg = resolveImBridgeConfig(cfg.imBridge);
  const secrets = storage.getImSecrets();
  const storyLog = new StoryLogStore(storage.rootDir);

  if (cb.data === 'tg:delcard_no') {
    await answerTelegramCallbackQuery(imCfg, secrets, cb.id, '已取消', fetchImpl);
    if (cb.messageId) {
      await editTelegramMessageWithKeyboard(imCfg, secrets, cb.chatId, cb.messageId, '✖️ 已取消操作。', [], fetchImpl);
    }
    return;
  }

  if (cb.data === 'tg:menu') {
    await answerTelegramCallbackQuery(imCfg, secrets, cb.id, '已打开总控台', fetchImpl);
    const turnCount = storyLog.countTurns(ctx.storyKey);
    const slotLabel = cfg.slotLabels?.[ctx.storyKey] || (ctx.slotId === 'default' ? '存档 1' : ctx.slotId);
    const text = [
      '🎛️ **TavernInAGY 手机端总控台**',
      `• 当前角色：**${ctx.activeCard?.name ?? '未选择'}**`,
      `• 当前存档：**${slotLabel}**（共 **#${turnCount}** 楼）`,
      `• 绑定窗口：${ctx.boundConvId ? '已就绪' : '⚠️ 未绑定（请在电脑端发 /rp）'}`,
    ].join('\n');
    await sendTelegramInlineKeyboard(imCfg, secrets, cb.chatId, text, buildTelegramMainMenuKeyboard(), fetchImpl);
    return;
  }

  if (cb.data === 'tg:latest') {
    await answerTelegramCallbackQuery(imCfg, secrets, cb.id, '加载最新楼层…', fetchImpl);
    const count = storyLog.countTurns(ctx.storyKey);
    await sendTelegramFloorView(storage, storyLog, cb.chatId, count, fetchImpl);
    return;
  }

  if (cb.data === 'tg:recent') {
    await answerTelegramCallbackQuery(imCfg, secrets, cb.id, '加载前情脉络…', fetchImpl);
    await sendTelegramCatchUpAndLatest(
      storage,
      storyLog,
      cb.chatId,
      `🎭 **${ctx.activeCard?.name ?? '当前周目'}**`,
      4,
      fetchImpl,
    );
    return;
  }

  if (cb.data.startsWith('tg:toc:')) {
    const page = parseInt(cb.data.slice('tg:toc:'.length), 10) || 0;
    await answerTelegramCallbackQuery(imCfg, secrets, cb.id, undefined, fetchImpl);
    const turns = storyLog.readTurns(ctx.storyKey);
    const toc = buildTocMessageAndKeyboard(ctx.activeCard, turns, page);
    if (cb.messageId) {
      const edited = await editTelegramMessageWithKeyboard(
        imCfg,
        secrets,
        cb.chatId,
        cb.messageId,
        toc.text,
        toc.keyboard,
        fetchImpl,
      );
      if (edited) return;
    }
    await sendTelegramInlineKeyboard(imCfg, secrets, cb.chatId, toc.text, toc.keyboard, fetchImpl);
    return;
  }

  if (cb.data.startsWith('tg:fl:')) {
    const fl = parseInt(cb.data.slice('tg:fl:'.length), 10) || 0;
    await answerTelegramCallbackQuery(imCfg, secrets, cb.id, `跳转第 #${fl} 楼`, fetchImpl);
    await sendTelegramFloorView(storage, storyLog, cb.chatId, fl, fetchImpl);
    return;
  }

  if (cb.data.startsWith('tg:mvu:')) {
    const fl = parseInt(cb.data.slice('tg:mvu:'.length), 10) || 0;
    await answerTelegramCallbackQuery(imCfg, secrets, cb.id, '加载 MVU 状态…', fetchImpl);
    const turns = storyLog.readTurns(ctx.storyKey);
    const turn = fl >= 1 && fl <= turns.length ? turns[fl - 1] : turns[turns.length - 1];
    const cleanStat = readableMvuData(turn?.statData ?? ctx.session.statData ?? {});
    const mvuSections = buildMvuStatusSections(cleanStat, {
      userName: cfg.userName,
      charName: ctx.activeCard?.name,
      useCodeTicks: false,
    });
    const heading = `📊 ${ctx.activeCard?.name ?? '角色'} · ${turn ? `第 #${turn.index} 楼` : '实时'}状态`;
    const mvuPlain =
      mvuSections.length > 0
        ? formatMvuSectionsAsMarkdown(mvuSections, { heading }).slice(0, 3600)
        : [
            heading,
            `- 时辰：${turn?.statsSnapshot?.timeOfDay ?? ctx.session.state.timeOfDay ?? '未记录'}`,
            `- 地点：${turn?.statsSnapshot?.location ?? ctx.session.state.location ?? '未记录'}`,
            `- 情绪：${turn?.statsSnapshot?.mood ?? ctx.session.state.mood ?? '未记录'}`,
            `- 好感：${turn?.statsSnapshot?.affection ?? ctx.session.state.affection}`,
          ].join('\n');
    await sendImTextChunks(
      { config: imCfg, secrets, target: { provider: 'telegram', chatId: cb.chatId }, chunks: [mvuPlain] },
      fetchImpl,
    );
    return;
  }

  if (cb.data.startsWith('tg:mat:')) {
    const fl = parseInt(cb.data.slice('tg:mat:'.length), 10) || 0;
    await answerTelegramCallbackQuery(imCfg, secrets, cb.id, '加载人物状态卡…', fetchImpl);
    const turns = storyLog.readTurns(ctx.storyKey);
    const turn = fl >= 1 && fl <= turns.length ? turns[fl - 1] : undefined;
    const dirState = storage.getStoryDirectorState(ctx.storyKey);
    const matrix = turn?.characterMatrixSnapshot ?? dirState?.characterMatrix;
    const text = formatCharacterMatrixForIm(
      matrix,
      ctx.activeCard?.name,
      turn ? `截至 #${turn.index} 楼` : undefined,
    );
    await sendImTextChunks(
      { config: imCfg, secrets, target: { provider: 'telegram', chatId: cb.chatId }, chunks: [text] },
      fetchImpl,
    );
    return;
  }

  if (cb.data.startsWith('tg:thk:')) {
    const fl = parseInt(cb.data.slice('tg:thk:'.length), 10) || 0;
    await answerTelegramCallbackQuery(imCfg, secrets, cb.id, '加载思考过程…', fetchImpl);
    const turns = storyLog.readTurns(ctx.storyKey);
    const turn = fl >= 1 && fl <= turns.length ? turns[fl - 1] : turns[turns.length - 1];
    if (!turn) return;
    const blocks = extractAllThinkingFromTurn(turn);
    const body =
      blocks.length > 0
        ? `💭 **第 #${turn.index} 楼 · 思考与推演过程**\n\n${blocks.join('\n\n───\n\n').slice(0, 3500)}`
        : `💭 第 #${turn.index} 楼未记录思考块。`;
    await sendImTextChunks(
      { config: imCfg, secrets, target: { provider: 'telegram', chatId: cb.chatId }, chunks: [body] },
      fetchImpl,
    );
    return;
  }

  if (cb.data.startsWith('tg:opt:')) {
    const [, , flRaw, optRaw] = cb.data.split(':');
    const fl = parseInt(flRaw ?? '', 10);
    const optIdx = parseInt(optRaw ?? '', 10);
    const turns = storyLog.readTurns(ctx.storyKey);
    const turn = Number.isFinite(fl) && fl >= 1 && fl <= turns.length ? turns[fl - 1] : turns[turns.length - 1];
    const resolvedOpts = turn ? extractTurnOptions(turn) : [];
    const picked = Number.isFinite(optIdx) ? resolvedOpts[optIdx] : undefined;
    if (!turn || !picked) {
      await answerTelegramCallbackQuery(imCfg, secrets, cb.id, '该选项已过期', fetchImpl);
      return;
    }
    if (turn.index !== turns.length) {
      await answerTelegramCallbackQuery(
        imCfg,
        secrets,
        cb.id,
        `这是历史第 #${turn.index} 楼选项，请先点「从此楼开新分支档」后再选`,
        fetchImpl,
      );
      return;
    }
    await answerTelegramCallbackQuery(imCfg, secrets, cb.id, '已选择行动，正在推进…', fetchImpl);
    await sendImTextChunks(
      {
        config: imCfg,
        secrets,
        target: { provider: 'telegram', chatId: cb.chatId },
        chunks: [`🎯 已选择行动：**${picked.text}**\n⏳ 正在派发下一轮演绎…`],
      },
      fetchImpl,
    );
    const queued = enqueueInboundImMessage(storage, {
      id: `tg-opt-${cb.id}`,
      provider: 'telegram',
      chatId: cb.chatId,
      senderId: cb.senderId,
      senderName: cb.senderName,
      messageId: cb.messageId || cb.id,
      text: picked.text,
      receivedAt: Date.now(),
    });
    if (queued.accepted) opts.onEnqueued?.();
    return;
  }

  if (cb.data === 'tg:skip:small' || cb.data === 'tg:skip:large') {
    const isLarge = cb.data === 'tg:skip:large';
    const label = isLarge ? '⏭️ 大跨幕' : '⏩ 小跨幕';
    await answerTelegramCallbackQuery(imCfg, secrets, cb.id, `已触发 ${label}…`, fetchImpl);
    await sendImTextChunks(
      {
        config: imCfg,
        secrets,
        target: { provider: 'telegram', chatId: cb.chatId },
        chunks: [
          isLarge
            ? '⏭️ 已触发 **大跨幕推进**（蒙太奇跨过平稳日常，停在下一关键节点第一拍互动处）…'
            : '⏩ 已触发 **小跨幕推进**（收束眼前琐碎过渡，直接切入下一拍互动现场）…',
        ],
      },
      fetchImpl,
    );
    const queued = enqueueInboundImMessage(storage, {
      id: `tg-skip-${cb.id}`,
      provider: 'telegram',
      chatId: cb.chatId,
      senderId: cb.senderId,
      senderName: cb.senderName,
      messageId: cb.messageId || cb.id,
      text: label,
      receivedAt: Date.now(),
    });
    if (queued.accepted) opts.onEnqueued?.();
    return;
  }

  if (cb.data.startsWith('tg:reroll:')) {
    const fl = parseInt(cb.data.slice('tg:reroll:'.length), 10) || 0;
    const turns = storyLog.readTurns(ctx.storyKey);
    const expectedTurn = fl >= 1 && fl === turns.length ? turns[fl - 1] : undefined;
    const res = rollbackLatestTurn(storage, expectedTurn?.turnId);
    await answerTelegramCallbackQuery(
      imCfg,
      secrets,
      cb.id,
      res.ok ? `已撤回第 #${res.rolledBackIndex} 楼` : res.reason,
      fetchImpl,
    );
    const prevHint = res.ok && res.previousUserMessage ? `\n原指令参考：\n> ${res.previousUserMessage}` : '';
    await sendImTextChunks(
      {
        config: imCfg,
        secrets,
        target: { provider: 'telegram', chatId: cb.chatId },
        chunks: [
          res.ok
            ? `↻ 已撤回第 #${res.rolledBackIndex} 楼并同步回退 MVU、人物状态卡与记忆表格。直接发送新回复即可重演！${prevHint}`
            : `⚠️ ${res.reason}`,
        ],
      },
      fetchImpl,
    );
    return;
  }

  if (cb.data.startsWith('tg:br_ask:')) {
    const fl = parseInt(cb.data.slice('tg:br_ask:'.length), 10) || 0;
    await answerTelegramCallbackQuery(imCfg, secrets, cb.id, undefined, fetchImpl);
    await sendTelegramInlineKeyboard(
      imCfg,
      secrets,
      cb.chatId,
      `🌿 **确认从第 #${fl} 楼克隆创建新分支存档吗？**\n• 原存档所有楼层完好保留；\n• 新分支档将完整继承截至第 #${fl} 楼的剧情、MVU 变量、人物状态卡与记忆表格，并自动切换过去供你接着回复。`,
      [
        [
          { text: `🌿 确认从 #${fl} 楼开新分支`, callback_data: `tg:br_yes:${fl}` },
          { text: '✖️ 取消', callback_data: 'tg:delcard_no' },
        ],
      ],
      fetchImpl,
    );
    return;
  }

  if (cb.data.startsWith('tg:br_yes:')) {
    const fl = parseInt(cb.data.slice('tg:br_yes:'.length), 10) || 0;
    const br = branchPlaythroughAtFloor(storage, fl);
    await answerTelegramCallbackQuery(
      imCfg,
      secrets,
      cb.id,
      br.ok ? `已创建分支 ${br.slotLabel}` : br.reason,
      fetchImpl,
    );
    const text = br.ok
      ? `✅ **已创建并切换至新分支档：「${br.slotLabel}」**（继承 #1 ~ #${br.floorCount} 楼完整状态，原存档已保留）\n现在直接在本聊天发消息，即从第 #${br.floorCount} 楼往后开启新走向！`
      : `⚠️ ${br.reason}`;
    if (cb.messageId) {
      await editTelegramMessageWithKeyboard(imCfg, secrets, cb.chatId, cb.messageId, text, [], fetchImpl);
    } else {
      await sendImTextChunks(
        { config: imCfg, secrets, target: { provider: 'telegram', chatId: cb.chatId }, chunks: [text] },
        fetchImpl,
      );
    }
    return;
  }

  if (cb.data.startsWith('tg:rb_ask:')) {
    const fl = parseInt(cb.data.slice('tg:rb_ask:'.length), 10) || 0;
    const total = storyLog.countTurns(ctx.storyKey);
    await answerTelegramCallbackQuery(imCfg, secrets, cb.id, '请确认回退方式', fetchImpl);
    await sendTelegramInlineKeyboard(
      imCfg,
      secrets,
      cb.chatId,
      `⚠️ **确认要原地退回第 #${fl} 楼吗？**\n这将删除当前存档的第 #${fl + 1} ~ #${total} 楼，并回退所有状态。\n💡 *推荐选择「🌿 改为开新分支档」以保留原存档！*`,
      [
        [
          { text: `🌿 改为开新分支档（推荐）`, callback_data: `tg:br_yes:${fl}` },
          { text: `⏪ 确认原地退回 #${fl}`, callback_data: `tg:rb_yes:${fl}` },
        ],
        [{ text: '✖️ 取消', callback_data: 'tg:delcard_no' }],
      ],
      fetchImpl,
    );
    return;
  }

  if (cb.data.startsWith('tg:rb_yes:')) {
    const fl = parseInt(cb.data.slice('tg:rb_yes:'.length), 10) || 0;
    const rb = rollbackToFloorNumber(storage, fl);
    await answerTelegramCallbackQuery(
      imCfg,
      secrets,
      cb.id,
      rb.ok ? `已退回第 #${rb.keptFloors} 楼` : rb.reason,
      fetchImpl,
    );
    const text = rb.ok
      ? `✅ **已原地退回第 #${rb.keptFloors} 楼**（移除后续 ${rb.droppedFloors} 楼，MVU、人物状态卡与记忆表格均已同步回拨）。现在可直接发消息继续演绎！`
      : `⚠️ ${rb.reason}`;
    if (cb.messageId) {
      await editTelegramMessageWithKeyboard(imCfg, secrets, cb.chatId, cb.messageId, text, [], fetchImpl);
    } else {
      await sendImTextChunks(
        { config: imCfg, secrets, target: { provider: 'telegram', chatId: cb.chatId }, chunks: [text] },
        fetchImpl,
      );
    }
    return;
  }

  if (cb.data.startsWith('tg:cards:')) {
    const page = parseInt(cb.data.slice('tg:cards:'.length), 10) || 0;
    await answerTelegramCallbackQuery(imCfg, secrets, cb.id, undefined, fetchImpl);
    const cards = storage.listCards();
    const view = buildCardsKeyboard(cards, ctx.cardId, page);
    if (cb.messageId) {
      const ok = await editTelegramMessageWithKeyboard(
        imCfg,
        secrets,
        cb.chatId,
        cb.messageId,
        view.text,
        view.keyboard,
        fetchImpl,
      );
      if (ok) return;
    }
    await sendTelegramInlineKeyboard(imCfg, secrets, cb.chatId, view.text, view.keyboard, fetchImpl);
    return;
  }

  if (cb.data === 'tg:delmode') {
    await answerTelegramCallbackQuery(imCfg, secrets, cb.id, '进入删卡选择', fetchImpl);
    await tryHandleImSlashCommand(
      storage,
      {
        id: `cb-del-${cb.id}`,
        provider: 'telegram',
        chatId: cb.chatId,
        messageId: cb.messageId || cb.id,
        text: '/delcard',
        receivedAt: Date.now(),
      },
      fetchImpl,
    );
    return;
  }

  if (cb.data.startsWith('tg:card_use:') || cb.data.startsWith('tg:cu:')) {
    const key = cb.data.startsWith('tg:card_use:')
      ? cb.data.slice('tg:card_use:'.length)
      : cb.data.slice('tg:cu:'.length);
    const target = findCardByIdOrShortHash(storage.listCards(), key);
    if (!target) {
      await answerTelegramCallbackQuery(imCfg, secrets, cb.id, '该角色卡已不存在', fetchImpl);
      return;
    }
    const nextCtx = applyImCardAndSlotSelection(storage, storyLog, { cardId: target.id });
    const count = storyLog.countTurns(nextCtx.storyKey);
    await answerTelegramCallbackQuery(imCfg, secrets, cb.id, `已切换到 ${target.name}`, fetchImpl);
    if (cb.messageId) {
      await editTelegramMessageWithKeyboard(
        imCfg,
        secrets,
        cb.chatId,
        cb.messageId,
        `✅ 已切换当前角色卡为：**${target.name}**（当前周目共 ${count} 楼）`,
        [],
        fetchImpl,
      );
    }
    // Also send Catch-Up Recap + Latest Floor when switching onto a playthrough via interactive card menu (`tg:cu:`)
    if (cb.data.startsWith('tg:cu:')) {
      await sendTelegramCatchUpAndLatest(
        storage,
        storyLog,
        cb.chatId,
        `🎭 **${target.name}**（共 ${count} 楼）`,
        4,
        fetchImpl,
      );
    }
    return;
  }

  if (cb.data === 'tg:slots') {
    await answerTelegramCallbackQuery(imCfg, secrets, cb.id, undefined, fetchImpl);
    await tryHandleImSlashCommand(
      storage,
      {
        id: `cb-slots-${cb.id}`,
        provider: 'telegram',
        chatId: cb.chatId,
        messageId: cb.messageId || cb.id,
        text: '/slots',
        receivedAt: Date.now(),
      },
      fetchImpl,
    );
    return;
  }

  if (cb.data === 'tg:slot_new') {
    await answerTelegramCallbackQuery(imCfg, secrets, cb.id, '已创建新存档', fetchImpl);
    await tryHandleImSlashCommand(
      storage,
      {
        id: `cb-snew-${cb.id}`,
        provider: 'telegram',
        chatId: cb.chatId,
        messageId: cb.messageId || cb.id,
        text: '/slot new',
        receivedAt: Date.now(),
      },
      fetchImpl,
    );
    return;
  }

  if (cb.data.startsWith('tg:su:')) {
    if (!ctx.cardId) {
      await answerTelegramCallbackQuery(imCfg, secrets, cb.id, '未选择角色卡', fetchImpl);
      return;
    }
    const hash = cb.data.slice('tg:su:'.length);
    const slots = storyLog.listSlots(ctx.cardId, ctx.slotId, cfg.slotLabels);
    const picked = slots.find((s) => shortIdHash(s.slotId) === hash || s.slotId === hash);
    if (!picked) {
      await answerTelegramCallbackQuery(imCfg, secrets, cb.id, '未找到该存档', fetchImpl);
      return;
    }
    applyImCardAndSlotSelection(storage, storyLog, { cardId: ctx.cardId, slotId: picked.slotId });
    await answerTelegramCallbackQuery(imCfg, secrets, cb.id, `已切换至 ${picked.label}`, fetchImpl);
    await sendTelegramCatchUpAndLatest(
      storage,
      storyLog,
      cb.chatId,
      `✅ **已切换存档至：${picked.label}**`,
      4,
      fetchImpl,
    );
    return;
  }

  if (cb.data === 'tg:greets') {
    await answerTelegramCallbackQuery(imCfg, secrets, cb.id, undefined, fetchImpl);
    await tryHandleImSlashCommand(
      storage,
      {
        id: `cb-greets-${cb.id}`,
        provider: 'telegram',
        chatId: cb.chatId,
        messageId: cb.messageId || cb.id,
        text: '/greetings',
        receivedAt: Date.now(),
      },
      fetchImpl,
    );
    return;
  }

  if (cb.data.startsWith('tg:gu:')) {
    const idx = parseInt(cb.data.slice('tg:gu:'.length), 10) || 0;
    await answerTelegramCallbackQuery(imCfg, secrets, cb.id, `已切换开场白 #${idx + 1}`, fetchImpl);
    await tryHandleImSlashCommand(
      storage,
      {
        id: `cb-gu-${cb.id}`,
        provider: 'telegram',
        chatId: cb.chatId,
        messageId: cb.messageId || cb.id,
        text: `/greeting ${idx + 1}`,
        receivedAt: Date.now(),
      },
      fetchImpl,
    );
    return;
  }

  if (cb.data === 'tg:wins') {
    await answerTelegramCallbackQuery(imCfg, secrets, cb.id, undefined, fetchImpl);
    await tryHandleImSlashCommand(
      storage,
      {
        id: `cb-wins-${cb.id}`,
        provider: 'telegram',
        chatId: cb.chatId,
        messageId: cb.messageId || cb.id,
        text: '/windows',
        receivedAt: Date.now(),
      },
      fetchImpl,
    );
    return;
  }

  if (cb.data.startsWith('tg:wu:')) {
    const hash = cb.data.slice('tg:wu:'.length);
    const bindings = storage.listWindowBindings();
    const idx = bindings.findIndex((b) => shortIdHash(b.conversationId) === hash);
    if (idx < 0) {
      await answerTelegramCallbackQuery(imCfg, secrets, cb.id, '该窗口已关闭或解绑', fetchImpl);
      return;
    }
    await answerTelegramCallbackQuery(imCfg, secrets, cb.id, '已切换绑定窗口', fetchImpl);
    await tryHandleImSlashCommand(
      storage,
      {
        id: `cb-wu-${cb.id}`,
        provider: 'telegram',
        chatId: cb.chatId,
        messageId: cb.messageId || cb.id,
        text: `/window ${idx + 1}`,
        receivedAt: Date.now(),
      },
      fetchImpl,
    );
    return;
  }

  if (cb.data === 'tg:epub') {
    await answerTelegramCallbackQuery(imCfg, secrets, cb.id, '正在打包 EPUB…', fetchImpl);
    await tryHandleImSlashCommand(
      storage,
      {
        id: `cb-epub-${cb.id}`,
        provider: 'telegram',
        chatId: cb.chatId,
        messageId: cb.messageId || cb.id,
        text: '/export epub',
        receivedAt: Date.now(),
      },
      fetchImpl,
    );
    return;
  }

  if (cb.data.startsWith('tg:auto:')) {
    const n = parseInt(cb.data.slice('tg:auto:'.length), 10) || 3;
    const autoRes = startImAutoRun(storage, n, '', cb.chatId, 'telegram');
    await answerTelegramCallbackQuery(
      imCfg,
      secrets,
      cb.id,
      autoRes.ok ? `已启动自动推进 ${autoRes.plannedTurns} 轮` : autoRes.reason,
      fetchImpl,
    );
    if (autoRes.ok) {
      opts.onEnqueued?.();
      await sendTelegramInlineKeyboard(
        imCfg,
        secrets,
        cb.chatId,
        `▶️ **已启动自动推进（连跑 ${autoRes.plannedTurns} 轮）**，每完成一轮会自动实时回传；可随时点下方按钮急停：`,
        [[{ text: '⏹️ 紧急停止自动推进', callback_data: 'tg:stop' }]],
        fetchImpl,
      );
    } else {
      await sendImTextChunks(
        { config: imCfg, secrets, target: { provider: 'telegram', chatId: cb.chatId }, chunks: [`⚠️ ${autoRes.reason}`] },
        fetchImpl,
      );
    }
    return;
  }

  if (cb.data === 'tg:stop') {
    const stopped = stopImGenerationAndAutoRun(storage);
    await answerTelegramCallbackQuery(imCfg, secrets, cb.id, '已发送停止信号', fetchImpl);
    await sendImTextChunks(
      {
        config: imCfg,
        secrets,
        target: { provider: 'telegram', chatId: cb.chatId },
        chunks: [`⏹️ 已紧急暂停当前生成${stopped.stoppedAuto ? '与自动推进' : ''}。`],
      },
      fetchImpl,
    );
    return;
  }

  if (cb.data.startsWith('tg:delcard_ask:') || cb.data.startsWith('tg:da:')) {
    const key = cb.data.startsWith('tg:delcard_ask:')
      ? cb.data.slice('tg:delcard_ask:'.length)
      : cb.data.slice('tg:da:'.length);
    const target = findCardByIdOrShortHash(storage.listCards(), key);
    if (!target) {
      await answerTelegramCallbackQuery(imCfg, secrets, cb.id, '该角色卡已不存在', fetchImpl);
      return;
    }
    await answerTelegramCallbackQuery(imCfg, secrets, cb.id, '请确认是否删除', fetchImpl);
    const text = `⚠️ 二次确认：确定要永久删除角色卡「${target.name}」吗？\n（将级联删除该卡的全部存档与聊天记录，不可恢复）`;
    const yesCb =
      Buffer.byteLength(`tg:delcard_yes:${target.id}`, 'utf8') <= 60
        ? `tg:delcard_yes:${target.id}`
        : `tg:dy:${shortIdHash(target.id)}`;
    const kb: TelegramInlineButton[][] = [
      [
        { text: `🗑️ 确认永久删除「${target.name.slice(0, 14)}」`, callback_data: yesCb },
        { text: '✖️ 取消', callback_data: 'tg:delcard_no' },
      ],
    ];
    if (cb.messageId) {
      await editTelegramMessageWithKeyboard(imCfg, secrets, cb.chatId, cb.messageId, text, kb, fetchImpl);
    } else {
      await sendTelegramInlineKeyboard(imCfg, secrets, cb.chatId, text, kb, fetchImpl);
    }
    return;
  }

  if (cb.data.startsWith('tg:delcard_yes:') || cb.data.startsWith('tg:dy:')) {
    const key = cb.data.startsWith('tg:delcard_yes:')
      ? cb.data.slice('tg:delcard_yes:'.length)
      : cb.data.slice('tg:dy:'.length);
    const target = findCardByIdOrShortHash(storage.listCards(), key);
    if (!target) {
      await answerTelegramCallbackQuery(imCfg, secrets, cb.id, '该角色卡已不存在', fetchImpl);
      if (cb.messageId) {
        await editTelegramMessageWithKeyboard(imCfg, secrets, cb.chatId, cb.messageId, '该角色卡已被删除。', [], fetchImpl);
      }
      return;
    }
    storage.deleteCard(target.id);
    const remaining = storage.listCards();
    let switchedNote = '';
    if (ctx.cardId === target.id) {
      const fallback = remaining[0] ?? null;
      applyImCardAndSlotSelection(storage, storyLog, { cardId: fallback?.id ?? null });
      switchedNote = fallback
        ? `\n当前已自动切换至：**${fallback.name}**`
        : '\n当前角色卡库已为空。';
    }
    await answerTelegramCallbackQuery(imCfg, secrets, cb.id, `已删除 ${target.name}`, fetchImpl);
    if (cb.messageId) {
      await editTelegramMessageWithKeyboard(
        imCfg,
        secrets,
        cb.chatId,
        cb.messageId,
        `✅ 已删除角色卡「${target.name}」（卡库剩余 ${remaining.length} 张）${switchedNote}`,
        [],
        fetchImpl,
      );
    }
    return;
  }

  await answerTelegramCallbackQuery(imCfg, secrets, cb.id, '未知按钮操作', fetchImpl);
}
