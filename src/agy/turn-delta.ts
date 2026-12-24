import type { CharacterCard, Lorebook, Preset, SessionRuntime, TavernConfig } from '../core/types.js';
import { TavernStorage } from '../core/storage.js';
import { StoryLogStore } from '../core/story-log.js';
import { scanLorebooks, LORE_SCAN_RECENT_TURNS } from '../core/lorebook-engine.js';
import { formatCompactState } from '../core/prompt-assembler.js';
import { evaluateMacros, type MacroContext } from '../core/macro-engine.js';
import { renderEjsTemplate } from '../core/ejs-engine.js';
import { mergeChatAnalysisLorebooks } from '../core/analyzer-engine.js';
import { buildMemoryPromptInstruction } from '../core/memory-engine.js';
import { resolvePeriodicAnalyzerConfig } from '../core/types.js';
import {
  computeStaticPromptDigest,
  constantEntryToken,
  recalledEntryToken,
} from '../core/writer-lease.js';
import { formatDirectorLedgerDeltaText } from '../core/story-director.js';
import { loadActiveTableDbLorebook } from './table-db-runner.js';

const DEFAULT_SESSION_ID = 'default';

export interface TurnDelta {
  /** The turn id the reused writer must present to `story_commit_turn`. */
  turnId: string;
  /** The user input of this turn. */
  userInput?: string;
  /** Pre-generation plot guidance staged for this turn. */
  plotPlanText?: string;
  /** World-book entries the planner promoted for this turn. */
  promotedLoreText?: string;
  /** World-book entries newly triggered by this turn. */
  triggeredLoreText?: string;
  /** Constant entries of the dynamic memory books (TableDB / analyzer archive) that are new or changed. */
  updatedLoreText?: string;
  /** Chronicle rows the planner recalled (`<recall>AMxxxx</recall>`), delivered on this turn only. */
  recalledLoreText?: string;
  /** Compact live state snapshot. */
  stateText?: string;
  /** The delta rendered as one prompt block. */
  text: string;
  /** Entry keys included in `triggeredLoreText` / `recalledLoreText`, so the caller can remember them. */
  seenLorebookKeys: string[];
  /** Digest of the static prompt blocks (Author's Note + memory contract) this delta carried. */
  staticPromptDigest: string;
  /** True when the Author's Note / memory contract were re-sent because they changed. */
  staticPromptsDelivered: boolean;
  /** True when script-injected prompts were delivered and should not be sent again this turn. */
  scriptPromptsDelivered: boolean;
  /** Latest delivered character-matrix digests to persist on the writer lease. */
  matrixDigests?: Record<string, string>;
}

export interface BuildTurnDeltaParams {
  storage: TavernStorage;
  /** Story key (card#slot) of the active playthrough. */
  storyKey: string;
  /** Entry keys the leased writer has already seen in its cached context. */
  seenLorebookKeys?: string[];
  /** Optional window conversationId that owns the lease (defaults to 'default'). */
  sessionConversationId?: string;
  /** Optional explicit turnId override (used by per-window DispatchTicket). */
  turnId?: string;
  /** Optional explicit userInput override. */
  userInput?: string;
  /** Optional explicit cardId override (for window-bound cards). */
  cardId?: string;
  /** Optional explicit presetId override. */
  presetId?: string | null;
}

/**
 * Builds the per-turn delta for a REUSED story-writer subagent.
 *
 * A fresh writer receives the whole world through its SessionStart bundle. A reused writer keeps
 * that world in its own conversation, so it only needs what changed since its last turn: the user
 * input, the plot guidance, the world-book entries that just triggered, the promoted lore, the
 * chronicle rows the planner recalled, and the current live state.
 */
export function buildTurnDelta(params: BuildTurnDeltaParams): TurnDelta | null {
  const { storage, storyKey } = params;
  const config = storage.getConfig();
  const targetSessionId = params.sessionConversationId || DEFAULT_SESSION_ID;
  const shared = storage.getSession(targetSessionId);
  const globalShared = targetSessionId === DEFAULT_SESSION_ID ? shared : storage.getSession(DEFAULT_SESSION_ID);
  const turnId = params.turnId || shared.lastIssuedCommitId || globalShared.lastIssuedCommitId;
  if (!turnId) return null;

  const userInput = params.userInput ?? shared.lastUserInputForCommit ?? globalShared.lastUserInputForCommit;
  const effectiveCardId = params.cardId ?? config.activeCardId;
  const effectivePresetId = params.presetId !== undefined ? params.presetId : config.activePresetId;
  const card = effectiveCardId ? storage.getCard(effectiveCardId) : null;
  const preset = effectivePresetId ? storage.getPreset(effectivePresetId) : null;
  const lease = shared.writerLease;

  const parts: string[] = [];
  parts.push(`[Current Story Turn · Delta]\nturnId: ${turnId}`);
  if (userInput) parts.push(`[User Input]\n${userInput}`);

  let allStoryTurns: import('../core/types.js').StoryTurn[] = [];
  try {
    allStoryTurns = new StoryLogStore(storage.rootDir).readTurns(storyKey);
  } catch {
    // Story log unreadable
  }
  const cardGreetings = card ? [card.firstMessage, ...(card.alternateGreetings ?? [])] : [];
  const greetingIdx = Math.max(
    0,
    Math.min(Math.max(0, cardGreetings.length - 1), config.activeGreetingIndices?.[storyKey] ?? 0),
  );
  const openingGreeting = cardGreetings[greetingIdx] ?? card?.firstMessage ?? '';

  const plan = shared.pendingPlotPlan ?? globalShared.pendingPlotPlan;
  const activePlan = plan && (!plan.storyKey || plan.storyKey === storyKey) ? plan : undefined;
  const dirState = storage.getStoryDirectorState(storyKey);
  const activeStage = dirState?.phasedPlan?.stages?.find((s) => s.status === 'active');
  const ledgerDelta = formatDirectorLedgerDeltaText(
    dirState,
    {
      audience: 'writer',
      activeScanTexts: [
        userInput,
        activePlan?.planText,
        dirState?.directive,
        activeStage?.title,
        activeStage?.objective,
        ...(allStoryTurns.length < 2 ? [openingGreeting] : []),
        ...allStoryTurns.slice(-2).flatMap((t) => [t.userMessage, t.narrative, t.focusRole]),
      ],
      historyScanTexts: [
        openingGreeting,
        ...allStoryTurns.flatMap((t) => [t.userMessage, t.narrative, t.memorySummary, t.focusRole]),
      ],
      primaryCardName: card?.name,
      currentFloor: allStoryTurns.length,
    },
    lease?.deliveredMatrixDigests,
  );
  if (ledgerDelta.text) parts.push(ledgerDelta.text);
  if (activePlan?.planText?.trim()) {
    parts.push(`[Director Plot Guidance]\n${activePlan.planText.trim()}`);
  }

  // Script-injected prompts staged for this turn (the same blocks a fresh writer gets at SessionStart).
  const scriptPromptsText = renderScriptPrompts(shared.pendingDirectorScriptPrompts, config, card, shared, preset);
  if (scriptPromptsText) parts.push(`[Script Injected Prompts]\n${scriptPromptsText}`);

  const { books, tableDbLorebook, chatAnalysisLorebook } = collectLorebooks(
    storage,
    config,
    card,
    preset,
    storyKey,
    activePlan?.recalledCodes,
  );
  // Same scan buffer as the fresh writer's SessionStart bundle: the latest story turns (user input +
  // narrative) plus this turn's user input, so an entry triggered by the story's own prose reaches
  // a reused writer too. `alreadySeen` still filters everything the writer already holds.
  const scanMessages: string[] = [];
  for (const t of allStoryTurns.slice(-LORE_SCAN_RECENT_TURNS)) {
    if (t.userMessage) scanMessages.push(t.userMessage);
    if (t.narrative) scanMessages.push(t.narrative);
  }
  if (userInput) scanMessages.push(userInput);

  const alreadySeen = new Set(params.seenLorebookKeys ?? []);
  const promoted = activePlan?.promotedLore?.length
    ? buildPromotedLoreText(config, card, books, activePlan.promotedLore, scanMessages, shared, alreadySeen)
    : { text: '', keys: [] as string[] };
  if (promoted.text) parts.push(`[Promoted Lore]\n${promoted.text}`);

  const scan = scanLorebooks(books, {
    recentMessages: scanMessages,
    currentTurn: (shared.turnCount ?? 0) + 1,
    cooldownTurns: 0,
    injectedLorebookTurns: {},
  });
  const fresh = scan.triggered.filter((item) => !alreadySeen.has(item.entryKey));
  const ctx = buildMacroContext(config, card, shared, preset);
  let triggeredLoreText: string | undefined;
  if (fresh.length > 0) {
    triggeredLoreText = fresh
      .map((item) => `[Lore: ${item.entry.comment}]\n${renderLoreText(item.entry.content, ctx, card, books, config)}`)
      .join('\n\n');
    parts.push(`[Triggered World Info]\n${triggeredLoreText}`);
  }

  // Dynamic memory layers (the TableDB worldbook and the analyzer's chat archive) change after the
  // writer has spawned: a fresh bundle carries their constant entries, so a reused writer must
  // receive the ones that are new or whose text changed since its last pull.
  const updatedLoreItems: Array<{ token: string; entry: Lorebook['entries'][number] }> = [];
  for (const book of [tableDbLorebook, chatAnalysisLorebook]) {
    if (!book) continue;
    for (const entry of book.entries) {
      if (!entry.enabled || !entry.constant || !entry.content.trim()) continue;
      // Rows promoted by this turn's `<recall>` are delivered by the [Recalled Chronicle] section.
      if (entry.recallCodes?.length) continue;
      const token = constantEntryToken(book.id, entry);
      if (alreadySeen.has(token)) continue;
      updatedLoreItems.push({ token, entry });
    }
  }
  let updatedLoreText: string | undefined;
  if (updatedLoreItems.length > 0) {
    updatedLoreText = updatedLoreItems
      .map(({ entry }) => `[Lore: ${entry.comment}]\n${renderLoreText(entry.content, ctx, card, books, config)}`)
      .join('\n\n');
    parts.push(`[Updated World Info]\n${updatedLoreText}`);
  }

  // Recalled chronicle rows: the planner named `<recall>AMxxxx</recall>` codes, which the TableDB
  // lorebook promotes to constant entries — a fresh writer's bundle carries them as constants, but
  // a reused writer only gets this delta. Deliver the recalled rows here, once: their tokens join
  // seenLorebookKeys so a recall never re-sends a row the writer already holds.
  const recalledItems: Array<{ token: string; entry: Lorebook['entries'][number]; codes: string[] }> = [];
  if (activePlan?.recalledCodes?.length && tableDbLorebook) {
    const wanted = new Set(
      activePlan.recalledCodes.map((c) => String(c || '').trim().toUpperCase()).filter(Boolean),
    );
    for (const entry of tableDbLorebook.entries) {
      if (!entry.enabled || !entry.content.trim() || !entry.recallCodes?.length) continue;
      const codes = entry.recallCodes.filter((c) => wanted.has(c.toUpperCase()));
      if (codes.length === 0) continue;
      const token = recalledEntryToken(codes, entry.content);
      if (alreadySeen.has(token)) continue;
      recalledItems.push({ token, entry, codes });
    }
  }
  let recalledLoreText: string | undefined;
  if (recalledItems.length > 0) {
    recalledLoreText = recalledItems
      .map(({ entry, codes }) => `[Chronicle ${codes.join(', ')}]\n${renderLoreText(entry.content, ctx, card, books, config)}`)
      .join('\n\n');
    parts.push(`[Recalled Chronicle]\n${recalledLoreText}`);
  }
  const seenLorebookKeys = [
    ...alreadySeen,
    ...promoted.keys,
    ...fresh.map((item) => item.entryKey),
    ...updatedLoreItems.map((item) => item.token),
    ...recalledItems.map((item) => item.token),
  ];

  // Static prompt blocks ride along with the writer's first bundle; only a change since then is
  // re-sent (the lease remembers the digest it already holds).
  const staticPromptDigest = computeStaticPromptDigest(config);
  let staticPromptsDelivered = false;
  if (!lease || lease.staticPromptDigest !== staticPromptDigest) {
    const staticBlocks: string[] = [];
    if (config.authorsNoteEnabled && config.authorsNote?.trim()) {
      staticBlocks.push(
        `[Author's Note]\n${renderText(config.authorsNote.trim(), config, card, shared, preset, books)}`,
      );
    }
    const memContract = buildMemoryPromptInstruction(config.memoryPlugin);
    if (memContract) staticBlocks.push(memContract);
    if (staticBlocks.length > 0) {
      parts.push(staticBlocks.join('\n\n'));
      staticPromptsDelivered = true;
    }
  }

  const stateText = formatCompactState(shared.state, card?.name ?? '');
  if (stateText.trim()) parts.push(`[Live State]\n${stateText.trim()}`);

  return {
    turnId,
    userInput,
    plotPlanText: activePlan?.planText,
    promotedLoreText: promoted.text || undefined,
    triggeredLoreText,
    updatedLoreText,
    recalledLoreText,
    stateText: stateText.trim() || undefined,
    text: parts.join('\n\n'),
    seenLorebookKeys,
    staticPromptDigest,
    staticPromptsDelivered,
    scriptPromptsDelivered: Boolean(scriptPromptsText),
    matrixDigests: ledgerDelta.nextDigests,
  };
}

/**
 * Records that the leased writer received this turn's delta. Shared by the `story_get_state` pull
 * and by the wake-up injection, so both leave the lease and the commit gate in the same state.
 */
export function markTurnDeltaDelivered(
  storage: TavernStorage,
  delta: TurnDelta,
  sessionConversationId = DEFAULT_SESSION_ID,
): void {
  const shared = storage.getSession(sessionConversationId);
  // Remember what the leased writer has seen, and which turn it received, so the commit gate can
  // verify the writer loaded this turn's delta before it writes.
  shared.lastDeltaPullTurnId = delta.turnId;
  if (shared.writerLease) {
    shared.writerLease.seenLorebookKeys = delta.seenLorebookKeys;
    if (delta.staticPromptsDelivered) shared.writerLease.staticPromptDigest = delta.staticPromptDigest;
    if (delta.matrixDigests) shared.writerLease.deliveredMatrixDigests = delta.matrixDigests;
    shared.writerLease.lastUsedAt = Date.now();
  }
  // Script prompts belong to this turn only: drop them once handed over so a second delivery does not repeat them.
  if (delta.scriptPromptsDelivered) shared.pendingDirectorScriptPrompts = undefined;
  storage.saveSession(shared);
  // Also clear consumed pendingPlotPlan on global default session if stored there
  if (delta.plotPlanText && sessionConversationId !== DEFAULT_SESSION_ID) {
    const globalShared = storage.getSession(DEFAULT_SESSION_ID);
    if (globalShared.pendingPlotPlan) {
      globalShared.pendingPlotPlan = undefined;
      storage.saveSession(globalShared);
    }
  }
}

function collectLorebooks(
  storage: TavernStorage,
  config: TavernConfig,
  card: CharacterCard | null,
  preset: Preset | null,
  storyKey: string,
  recalledCodes?: string[],
): { books: Lorebook[]; tableDbLorebook: Lorebook | null; chatAnalysisLorebook: Lorebook | null } {
  const activeLorebooks = (config.activeLorebookIds ?? [])
    .map((id) => storage.getLorebook(id))
    .filter((b): b is Lorebook => b !== null);
  const analyzerEnabled = resolvePeriodicAnalyzerConfig(config.periodicAnalyzer).enabled;
  const chatAnalysisLorebook = analyzerEnabled
    ? storage.getChatAnalysisLorebook(storyKey)
    : null;
  const merged = chatAnalysisLorebook
    ? mergeChatAnalysisLorebooks(card?.embeddedLorebook, activeLorebooks, chatAnalysisLorebook)
    : { embeddedLorebook: card?.embeddedLorebook, lorebooks: activeLorebooks };
  const tableDbLorebook = loadActiveTableDbLorebook(storage, storyKey, { recalledCodes });
  // The card's embedded world book belongs to the scan too: a fresh writer's bundle scans it, so a
  // reused writer must still receive the entries it triggers on later turns.
  const all: Array<Lorebook | undefined | null> = [merged.embeddedLorebook, tableDbLorebook, ...merged.lorebooks];
  return { books: all.filter((b): b is Lorebook => Boolean(b)), tableDbLorebook, chatAnalysisLorebook };
}

/** Renders text with the same EJS + macro pipeline the SessionStart bundle uses. */
function renderText(
  raw: string,
  config: TavernConfig,
  card: CharacterCard | null,
  session: SessionRuntime,
  preset: Preset | null,
  books: Lorebook[],
): string {
  const ctx = buildMacroContext(config, card, session, preset);
  const userName = config.userName || 'User';
  try {
    const ejs = renderEjsTemplate(raw, {
      statData: ctx.statData ?? {},
      vars: ctx.vars,
      card: card ?? undefined,
      lorebooks: books,
      userName,
    });
    return evaluateMacros(ejs, ctx);
  } catch {
    return raw;
  }
}

/** Joins the helper-script prompt blocks staged for this turn, mirroring the bundle's filter. */
function renderScriptPrompts(
  prompts: SessionRuntime['pendingDirectorScriptPrompts'],
  config: TavernConfig,
  card: CharacterCard | null,
  session: SessionRuntime,
  preset: Preset | null,
): string {
  const blocks: string[] = [];
  for (const prompt of prompts ?? []) {
    if (!prompt || prompt.position === 'none') continue;
    const text = typeof prompt.content === 'string' ? prompt.content.trim() : '';
    if (!text) continue;
    blocks.push(renderText(text, config, card, session, preset, []));
  }
  return blocks.join('\n\n');
}

function buildMacroContext(
  config: TavernConfig,
  card: CharacterCard | null,
  session: SessionRuntime,
  preset: Preset | null,
): MacroContext {
  const userName = config.userName || 'User';
  return {
    char: card?.name ?? '',
    user: userName,
    persona: config.userPersona,
    scenario: card?.scenario ?? '',
    vars: { ...session.variables },
    statData: { ...(session.statData ?? {}) },
    lastUserMessage: session.lastUserInputForCommit ?? '',
    lastCharMessage: '',
    lastMessage: session.lastUserInputForCommit ?? '',
    lastMessageId: (session.turnCount ?? 0) + 1,
    original: card?.postHistoryInstructions ?? '',
  };
}

function renderLoreText(
  content: string,
  ctx: MacroContext,
  card: CharacterCard | null,
  books: Lorebook[],
  config: TavernConfig,
): string {
  const userName = config.userName || 'User';
  try {
    const ejs = renderEjsTemplate(content, {
      statData: ctx.statData ?? {},
      vars: ctx.vars,
      card: card ?? undefined,
      lorebooks: books,
      userName,
    });
    return evaluateMacros(ejs, ctx);
  } catch {
    return content;
  }
}

/**
 * Renders the world-book entries the planner promoted for this turn, skipping the ones the writer's
 * own keyword scan would already activate (so nothing is injected twice).
 */
function buildPromotedLoreText(
  config: TavernConfig,
  card: CharacterCard | null,
  books: Lorebook[],
  promoted: ReadonlyArray<{ bookId: string; uid: string; comment: string }>,
  scanMessages: string[],
  session: SessionRuntime,
  seenKeys: Set<string>,
): { text: string; keys: string[] } {
  const scan = scanLorebooks(books, {
    recentMessages: scanMessages,
    currentTurn: 1,
    cooldownTurns: 0,
    injectedLorebookTurns: {},
  });
  const alreadyActive = new Set(
    [...scan.constantBefore, ...scan.constantAfter, ...scan.triggered].map(
      (item) => `${item.bookId}:${item.entry.uid}`,
    ),
  );
  const ctx = buildMacroContext(config, card, session, null);
  const chunks: string[] = [];
  const included = new Set<string>();
  for (const item of promoted) {
    const key = `${item.bookId}:${item.uid}`;
    if (alreadyActive.has(key) || included.has(key)) continue;
    // The leased writer already holds this entry in its cached context.
    if (seenKeys.has(key)) continue;
    const book = books.find((b) => b.id === item.bookId);
    const entry = book?.entries.find((e) => e.uid === item.uid);
    if (!entry || !entry.enabled || !entry.content.trim()) continue;
    included.add(key);
    chunks.push(`[Lore: ${entry.comment}]\n${renderLoreText(entry.content, ctx, card, books, config)}`);
  }
  return { text: chunks.join('\n\n'), keys: [...included] };
}
