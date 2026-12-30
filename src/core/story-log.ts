import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  CharacterNodeState,
  ChatSlotSummary,
  MemoryPluginConfig,
  RegexScript,
  StoryChronicleSnapshot,
  StoryDirectorState,
  StoryTurn,
} from './types.js';
import { applyRegexScripts, stripPromptOptionBlocks } from './regex-engine.js';
import { renameWithRetry } from './storage.js';
import {
  buildFallbackSummary,
  extractMemorySummary,
  resolveMemoryPluginConfig,
  splitTurnsByRecentFloors,
  stripMemorySummaryTags,
} from './memory-engine.js';

interface ReplySwipes {
  parent: string | null;
  choices: StoryTurn[];
  pending?: string;
}

function safeKey(key: string): string {
  return key.replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5]/g, '_');
}

export function resolveStoryKey(cardId: string, slotId?: string): string {
  const base = cardId || 'default';
  if (!slotId || slotId === 'default') return base;
  return `${base}__slot_${slotId}`;
}

export function estimateContextTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk += 1;
    } else {
      other += 1;
    }
  }
  return Math.ceil(cjk * 1.1 + other / 3.8);
}

export interface ResumeBudgetOptions {
  /** Max estimated context tokens for resumed history (default: 150_000). */
  maxContextTokens?: number;
  /** Hard UTF-8 byte safety ceiling for resumed history (default: 480_000). */
  maxContextBytes?: number;
  /** Optional explicit turn cap; 0 or omitted means unlimited (bounded only by context budget). */
  maxTurns?: number;
  /** Optional memory plugin config; when enabled, only recentFullFloors are sent in full prose and earlier turns are condensed to memorySummary. */
  memoryPlugin?: Partial<MemoryPluginConfig>;
  /** Optional rolling pure-text chronicle (【事件及时间线】 + 【成长线】) prepended before recent floors when compressing older turns. */
  storyChronicle?: string;
  /**
   * Starting SillyTavern message depth for the most recent historical message (default: 0).
   * Pass `1` when a new current-turn user input follows the history so the previous AI floor
   * receives `depth = 1` and `minDepth: 1` promptOnly cleanup regexes match as in SillyTavern.
   */
  depthOffset?: number;
}

/**
 * Counts how many SillyTavern chat messages (user + assistant) are represented by `turns`,
 * used to compute the accurate depth of Turn #0 (opening greeting) before `turns`.
 */
export function countHistoryMessages(turns: readonly StoryTurn[]): number {
  let count = 0;
  for (const t of turns) {
    if (t.userMessage) count += 1;
    if (!(t as { userOnly?: boolean }).userOnly) count += 1;
  }
  return count;
}

function sanitizeAiTurnForPrompt(
  narrative: string,
  regexScripts: RegexScript[],
  aiDepth: number,
  macroCtx: {
    char: string;
    user: string;
    persona: string;
    scenario: string;
    vars: Record<string, string>;
  },
): string {
  const withoutMemory = stripMemorySummaryTags(narrative);
  const afterRegex =
    regexScripts.length > 0
      ? applyRegexScripts(withoutMemory, regexScripts, {
          placement: 2,
          target: 'prompt',
          depth: aiDepth,
          macroCtx,
        })
      : withoutMemory;
  return stripPromptOptionBlocks(afterRegex);
}

export class StoryLogStore {
  private readonly storiesDir: string;

  constructor(dataDir: string) {
    this.storiesDir = path.join(dataDir, 'stories');
    if (!fs.existsSync(this.storiesDir)) {
      fs.mkdirSync(this.storiesDir, { recursive: true });
    }
  }

  private filePath(storyKey: string): string {
    return path.join(this.storiesDir, `${safeKey(storyKey)}.jsonl`);
  }

  /**
   * Lists all playthrough chat slots for a given card (backward-compatible with legacy `<cardId>.jsonl` as `'default'`).
   */
  listSlots(
    cardId: string,
    activeSlotId = 'default',
    slotLabels?: Record<string, string>,
  ): ChatSlotSummary[] {
    const safeCard = safeKey(cardId || 'default');
    const prefix = `${safeCard}__slot_`;
    const files = fs.existsSync(this.storiesDir) ? fs.readdirSync(this.storiesDir) : [];

    const slotIds = new Set<string>(['default']);
    if (activeSlotId) {
      const activePath = this.filePath(resolveStoryKey(cardId, activeSlotId));
      if (fs.existsSync(activePath)) slotIds.add(activeSlotId);
    }

    for (const f of files) {
      if (!f.endsWith('.jsonl')) continue;
      const stem = f.slice(0, -6);
      if (stem === safeCard) {
        slotIds.add('default');
      } else if (stem.startsWith(prefix)) {
        slotIds.add(stem.slice(prefix.length));
      }
    }

    const items: ChatSlotSummary[] = [];
    let extraIndex = 2;
    const orderedIds = Array.from(slotIds).sort((a, b) => {
      if (a === 'default') return -1;
      if (b === 'default') return 1;
      return a.localeCompare(b);
    });

    for (const slotId of orderedIds) {
      const storyKey = resolveStoryKey(cardId, slotId);
      const p = this.filePath(storyKey);
      const turns = this.readTurns(storyKey);
      const stat = fs.existsSync(p) ? fs.statSync(p) : null;
      const updatedAt = turns[turns.length - 1]?.createdAt ?? stat?.mtime.toISOString() ?? '';
      const defaultName = slotId === 'default' ? '存档 1' : `存档 ${extraIndex++}`;
      const customName = slotLabels?.[storyKey]?.trim();
      const baseName = customName || defaultName;
      const label = `${baseName} · ${turns.length}轮`;
      items.push({
        slotId,
        storyKey,
        label,
        turnCount: turns.length,
        updatedAt,
      });
    }

    return items;
  }

  createSlot(cardId: string): { slotId: string; storyKey: string } {
    const slotId = `${Date.now()}`;
    const storyKey = resolveStoryKey(cardId, slotId);
    const p = this.filePath(storyKey);
    if (!fs.existsSync(p)) {
      fs.writeFileSync(p, '', 'utf8');
    }
    return { slotId, storyKey };
  }

  /**
   * Imports a list of turns into a brand-new chat slot (never overwrites existing slots).
   */
  importSlot(cardId: string, turns: StoryTurn[]): { slotId: string; storyKey: string; turns: StoryTurn[] } {
    const { slotId, storyKey } = this.createSlot(cardId);
    const now = Date.now();
    const normalized: StoryTurn[] = turns.map((t, idx) => ({
      ...t,
      turnId: t.turnId || `turn-${now}-${idx + 1}`,
      index: idx + 1,
      createdAt: t.createdAt || new Date(now + idx).toISOString(),
    }));
    this.rewrite(storyKey, normalized);
    return { slotId, storyKey, turns: normalized };
  }

  deleteSlot(storyKey: string): void {
    const p = this.filePath(storyKey);
    try {
      fs.unlinkSync(p + '.swipes');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    try {
      fs.unlinkSync(p);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  readTurns(storyKey: string): StoryTurn[] {
    const p = this.filePath(storyKey);
    if (!fs.existsSync(p)) return [];
    const lines = fs.readFileSync(p, 'utf8').split(/\r?\n/).filter(Boolean);
    const turns: StoryTurn[] = [];
    for (const line of lines) {
      try {
        turns.push(JSON.parse(line) as StoryTurn);
      } catch {
        // Skip corrupted line defensively
      }
    }
    return turns;
  }

  // Only the selected reply belongs in history, prompt assembly and MCP payloads.
  private readSwipes(storyKey: string): ReplySwipes | undefined {
    const file = this.filePath(storyKey) + '.swipes';
    if (!fs.existsSync(file)) return undefined;
    try {
      const bank = JSON.parse(fs.readFileSync(file, 'utf8')) as ReplySwipes;
      if (Array.isArray(bank?.choices)) return bank;
    } catch {
      // An unreadable sidecar must never prevent opening the story.
    }
    return undefined;
  }

  private saveSwipes(storyKey: string, swipes: ReplySwipes): void {
    const file = this.filePath(storyKey) + '.swipes';
    const nonce = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 7)}`;
    const tmp = `${file}.${nonce}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(swipes), 'utf8');
    renameWithRetry(tmp, file);
  }

  pendingSwipe(storyKey: string, turns: StoryTurn[]): string | undefined {
    const saved = this.readSwipes(storyKey);
    if (
      saved?.pending &&
      saved.parent === (turns.at(-1)?.turnId ?? null) &&
      saved.choices.at(-1)?.index === turns.length + 1
    ) {
      return saved.pending;
    }
    return undefined;
  }

  private recordSwipe(storyKey: string, previous: StoryTurn[], turn: StoryTurn): void {
    const bank = this.readSwipes(storyKey);
    if (!bank?.pending) return;
    const original = bank.choices.at(-1);
    if (
      !(turn as { userOnly?: boolean }).userOnly &&
      bank.parent === (previous.at(-1)?.turnId ?? null) &&
      original?.index === turn.index &&
      original.userMessage?.trim() === turn.userMessage?.trim()
    ) {
      bank.choices.push(turn);
    }
    delete bank.pending;
    this.saveSwipes(storyKey, bank);
  }

  swipeReply(
    storyKey: string,
    expectedId: string | null,
    direction: 'left' | 'right' | 'restore',
    restoreId?: string,
  ): { changed: boolean; prompt?: string; index?: number; count?: number } {
    const turns = this.readTurns(storyKey);
    const latest = turns.at(-1);
    if ((latest?.turnId ?? null) !== expectedId) {
      throw new Error('最新一楼已变化，请刷新后再试');
    }
    const saved = this.readSwipes(storyKey);
    if (direction === 'restore') {
      const old = saved?.choices.at(-1);
      if (
        !saved ||
        !old ||
        !restoreId ||
        saved.pending !== restoreId ||
        old.turnId !== restoreId ||
        saved.parent !== expectedId ||
        old.index !== turns.length + 1
      ) {
        throw new Error('待恢复的回复已变化');
      }
      this.rewrite(storyKey, [...turns, old]);
      delete saved.pending;
      this.saveSwipes(storyKey, saved);
      return { changed: true };
    }
    if (saved?.pending && saved.parent === expectedId) {
      throw new Error('请先恢复未完成的重 Roll');
    }
    if (!latest || (latest as { userOnly?: boolean }).userOnly) {
      return { changed: false };
    }
    const parent = turns.at(-2)?.turnId ?? null;
    const found =
      saved?.parent === parent
        ? saved.choices.findIndex((t) => t.turnId === latest.turnId && t.userMessage === latest.userMessage)
        : -1;
    const choices = saved && found >= 0 ? saved.choices : [latest];
    const index = Math.max(0, found);
    // Preserve edits and late MVU writes when switching away from this reply.
    choices[index] = latest;
    const next = direction === 'left' ? (index + choices.length - 1) % choices.length : index + 1;
    if (next === index) return { changed: false };
    const generate = next === choices.length;
    if (generate && !latest.userMessage?.trim()) {
      throw new Error('缺少原指令，无法重 Roll');
    }
    this.saveSwipes(storyKey, { parent, choices, pending: generate ? latest.turnId : undefined });
    turns.pop();
    if (!generate) turns.push(choices[next]);
    this.rewrite(storyKey, turns);
    return generate
      ? { changed: true, prompt: latest.userMessage }
      : { changed: true, index: next, count: choices.length };
  }

  appendTurn(
    storyKey: string,
    input: Omit<StoryTurn, 'turnId' | 'index' | 'createdAt'>,
  ): StoryTurn {
    const existing = this.readTurns(storyKey);
    const turn: StoryTurn = {
      ...input,
      turnId: `turn-${randomUUID()}`,
      index: existing.length + 1,
      createdAt: new Date().toISOString(),
    };
    const p = this.filePath(storyKey);
    let prefix = '';
    if (fs.existsSync(p)) {
      const stat = fs.statSync(p);
      if (stat.size > 0) {
        const fd = fs.openSync(p, 'r');
        try {
          const buf = Buffer.alloc(1);
          fs.readSync(fd, buf, 0, 1, stat.size - 1);
          if (buf[0] !== 0x0a) prefix = '\n';
        } finally {
          fs.closeSync(fd);
        }
      }
    }
    fs.appendFileSync(p, prefix + JSON.stringify(turn) + '\n', 'utf8');
    try {
      this.recordSwipe(storyKey, existing, turn);
    } catch {
      // The turn itself has already committed. Never invite a duplicate submission.
    }
    return turn;
  }

  editTurn(storyKey: string, turnId: string, narrative: string): StoryTurn[] {
    const turns = this.readTurns(storyKey);
    const target = turns.find((t) => t.turnId === turnId);
    if (target) {
      const extracted = extractMemorySummary(narrative);
      // Only strip our own <memory_summary> tag so editing prose never overwrites a manually edited summary later
      target.narrative = extracted.matchedTag === 'memory_summary' ? extracted.strippedText : narrative;
      if (extracted.summary) {
        target.memorySummary = extracted.summary;
      }
      this.rewrite(storyKey, turns);
    }
    return turns;
  }

  /**
   * Replaces a chapter/floor narrative in-place while backing up the prior narrative
   * into `previousNarrative` so the user can 1-click undo if dissatisfied.
   */
  rewriteTurnWithBackup(
    storyKey: string,
    turnId: string,
    newNarrative: string,
    rewriteNote?: string,
    updatedMatrixSnapshot?: ReadonlyArray<CharacterNodeState>,
    updatedChronicleSnapshot?: StoryChronicleSnapshot,
  ): StoryTurn | null {
    const turns = this.readTurns(storyKey);
    const target = turns.find((t) => t.turnId === turnId);
    if (!target) return null;
    target.previousNarrative = target.narrative;
    if (updatedMatrixSnapshot !== undefined) {
      target.previousCharacterMatrixSnapshot = target.characterMatrixSnapshot
        ? target.characterMatrixSnapshot.map((c) => ({ ...c }))
        : [];
      target.characterMatrixSnapshot = updatedMatrixSnapshot.map((c) => ({ ...c }));
    }
    if (updatedChronicleSnapshot !== undefined) {
      target.previousChronicleSnapshot = target.chronicleSnapshot
        ? {
            ...target.chronicleSnapshot,
            ...(target.chronicleSnapshot.pinnedKeyFacts
              ? { pinnedKeyFacts: [...target.chronicleSnapshot.pinnedKeyFacts] }
              : {}),
          }
        : {};
      target.chronicleSnapshot = {
        ...updatedChronicleSnapshot,
        ...(updatedChronicleSnapshot.pinnedKeyFacts
          ? { pinnedKeyFacts: [...updatedChronicleSnapshot.pinnedKeyFacts] }
          : {}),
      };
    }
    if (rewriteNote?.trim()) {
      target.lastRewriteNote = rewriteNote.trim();
    }
    const extracted = extractMemorySummary(newNarrative);
    target.narrative = extracted.matchedTag === 'memory_summary' ? extracted.strippedText : newNarrative;
    if (extracted.summary) {
      target.memorySummary = extracted.summary;
    }
    this.rewrite(storyKey, turns);
    return target;
  }

  /**
   * Restores `previousNarrative` (and backed-up `previousCharacterMatrixSnapshot` / `previousChronicleSnapshot`) on a turn after an annotated rewrite.
   */
  undoTurnRewrite(storyKey: string, turnId: string): StoryTurn | null {
    const turns = this.readTurns(storyKey);
    const target = turns.find((t) => t.turnId === turnId);
    if (!target || !target.previousNarrative) return null;
    target.narrative = target.previousNarrative;
    delete target.previousNarrative;
    delete target.lastRewriteNote;
    if (target.previousCharacterMatrixSnapshot !== undefined) {
      target.characterMatrixSnapshot =
        target.previousCharacterMatrixSnapshot.length > 0
          ? target.previousCharacterMatrixSnapshot
          : undefined;
      delete target.previousCharacterMatrixSnapshot;
    }
    if (target.previousChronicleSnapshot !== undefined) {
      const hasPrevChron = Object.keys(target.previousChronicleSnapshot).length > 0;
      target.chronicleSnapshot = hasPrevChron ? target.previousChronicleSnapshot : undefined;
      delete target.previousChronicleSnapshot;
    }
    this.rewrite(storyKey, turns);
    return target;
  }

  editTurnUserMessage(storyKey: string, turnId: string, userMessage: string): StoryTurn[] {
    const turns = this.readTurns(storyKey);
    const target = turns.find((t) => t.turnId === turnId);
    if (target) {
      const cleaned = userMessage.trim();
      if (cleaned) {
        target.userMessage = cleaned;
      } else {
        delete target.userMessage;
      }
      this.rewrite(storyKey, turns);
    }
    return turns;
  }

  editTurnSummary(storyKey: string, turnId: string, memorySummary: string): StoryTurn[] {
    const turns = this.readTurns(storyKey);
    const target = turns.find((t) => t.turnId === turnId);
    if (target) {
      const cleaned = memorySummary.trim();
      if (cleaned) {
        target.memorySummary = cleaned;
      } else {
        delete target.memorySummary;
      }
      this.rewrite(storyKey, turns);
    }
    return turns;
  }

  editTurnDirectorDirective(storyKey: string, turnId: string, directorDirective: string): StoryTurn[] {
    const turns = this.readTurns(storyKey);
    const target = turns.find((t) => t.turnId === turnId);
    if (target) {
      const cleaned = directorDirective.trim();
      if (cleaned) {
        target.directorDirective = cleaned;
      } else {
        delete target.directorDirective;
      }
      this.rewrite(storyKey, turns);
    }
    return turns;
  }

  /**
   * Stamps the latest committed floor's `characterMatrixSnapshot` when the matrix is manually
   * edited or settled mid-playthrough at that floor, ensuring subsequent rollbacks to this floor
   * preserve the exact state as of this floor.
   */
  updateLatestTurnCharacterMatrix(
    storyKey: string,
    snapshot: StoryTurn['characterMatrixSnapshot'],
  ): void {
    const turns = this.readTurns(storyKey);
    if (turns.length === 0) return;
    const latest = turns[turns.length - 1];
    latest.characterMatrixSnapshot = snapshot ? snapshot.map((c) => ({ ...c })) : undefined;
    this.rewrite(storyKey, turns);
  }

  updateLatestTurnChronicleSnapshot(
    storyKey: string,
    snapshot: StoryChronicleSnapshot | undefined,
  ): void {
    const turns = this.readTurns(storyKey);
    if (turns.length === 0) return;
    const latest = turns[turns.length - 1];
    latest.chronicleSnapshot = snapshot
      ? {
          ...snapshot,
          ...(snapshot.pinnedKeyFacts ? { pinnedKeyFacts: [...snapshot.pinnedKeyFacts] } : {}),
        }
      : undefined;
    this.rewrite(storyKey, turns);
  }

  /**
   * Counts non-empty JSONL turn lines by scanning raw UTF-8 bytes directly without JSON.parse.
   */
  countTurns(storyKey: string): number {
    const p = this.filePath(storyKey);
    if (!fs.existsSync(p)) return 0;
    try {
      const buf = fs.readFileSync(p);
      let count = 0;
      let hasNonWhitespace = false;
      for (let i = 0; i < buf.length; i++) {
        const b = buf[i];
        if (b === 0x0a) {
          if (hasNonWhitespace) count += 1;
          hasNonWhitespace = false;
        } else if (b !== 0x0d && b !== 0x20 && b !== 0x09) {
          hasNonWhitespace = true;
        }
      }
      if (hasNonWhitespace) count += 1;
      return count;
    } catch {
      return 0;
    }
  }

  /**
   * Rolls back the JSONL story log:
   * - inclusive=true: keeps turns up to and including `turnId` (drops everything after)
   * - inclusive=false: deletes `turnId` and everything after (for re-rolling that turn)
   */
  rollbackToTurn(storyKey: string, turnId: string, inclusive: boolean): StoryTurn[] {
    const turns = this.readTurns(storyKey);
    const idx = turns.findIndex((t) => t.turnId === turnId);
    if (idx === -1) return turns;
    const kept = inclusive ? turns.slice(0, idx + 1) : turns.slice(0, idx);
    const reindexed = kept.map((t, i) => ({ ...t, index: i + 1 }));
    this.rewrite(storyKey, reindexed);
    if (kept.length < turns.length) {
      fs.rmSync(this.filePath(storyKey) + '.swipes', { force: true });
    }
    return reindexed;
  }

  truncateToCount(storyKey: string, keepCount: number): StoryTurn[] {
    const turns = this.readTurns(storyKey);
    const safeKeep = Math.max(0, Math.min(turns.length, Math.floor(keepCount)));
    const reindexed = turns.slice(0, safeKeep).map((t, i) => ({ ...t, index: i + 1 }));
    this.rewrite(storyKey, reindexed);
    if (reindexed.length < turns.length) {
      fs.rmSync(this.filePath(storyKey) + '.swipes', { force: true });
    }
    return reindexed;
  }

  formatForForkResume(
    turns: StoryTurn[],
    charName: string,
    userName: string,
    budgetOrMaxTurns: number | ResumeBudgetOptions = {},
    regexScripts: RegexScript[] = [],
  ): string {
    if (turns.length === 0) return '';
    const opts: ResumeBudgetOptions =
      typeof budgetOrMaxTurns === 'number'
        ? { maxTurns: budgetOrMaxTurns }
        : budgetOrMaxTurns;
    const maxContextTokens = opts.maxContextTokens ?? 150_000;
    const maxContextBytes = opts.maxContextBytes ?? 480_000;
    const candidateTurns =
      opts.maxTurns && opts.maxTurns > 0 ? turns.slice(-opts.maxTurns) : turns;

    const memCfg = resolveMemoryPluginConfig(opts.memoryPlugin);
    const resumeMacroCtx = {
      char: charName,
      user: userName,
      persona: '',
      scenario: '',
      vars: {} as Record<string, string>,
    };

    // Memory plugin mode: older floors are compressed to per-turn summaries, latest N floors stay in full prose.
    if (memCfg.enabled) {
      const split = splitTurnsByRecentFloors(candidateTurns, memCfg.recentFullFloors);

      // 1. Build full-prose blocks for the latest N floors first (highest priority in token budget)
      const fullBlocks: string[] = [];
      let usedTokens = 0;
      let usedBytes = 0;
      let msgDepth = Math.max(0, Math.floor(opts.depthOffset ?? 0));

      for (let i = split.fullEntries.length - 1; i >= 0; i--) {
        const { turn: t, includeUserFull } = split.fullEntries[i];
        const aiDepth = msgDepth++;
        const userDepth = t.userMessage && includeUserFull ? msgDepth++ : aiDepth + 1;
        const parts: string[] = [];
        if (t.userMessage && includeUserFull) {
          const userText =
            regexScripts.length > 0
              ? applyRegexScripts(t.userMessage, regexScripts, {
                  placement: 1,
                  target: 'prompt',
                  depth: userDepth,
                  macroCtx: resumeMacroCtx,
                })
              : t.userMessage;
          parts.push(`\n### Turn ${t.index} (${userName})\n${userText}`);
        }
        const aiText = sanitizeAiTurnForPrompt(t.narrative, regexScripts, aiDepth, resumeMacroCtx);
        parts.push(`\n### Turn ${t.index} (${charName})\n${aiText}`);

        const block = parts.join('\n');
        const blockTokens = estimateContextTokens(block);
        const blockBytes = Buffer.byteLength(block, 'utf8');

        if (
          fullBlocks.length > 0 &&
          (usedTokens + blockTokens > maxContextTokens || usedBytes + blockBytes > maxContextBytes)
        ) {
          break;
        }
        fullBlocks.push(block);
        usedTokens += blockTokens;
        usedBytes += blockBytes;
      }
      fullBlocks.reverse();

      // 2. Build compact summary lines for all earlier turns (newest-first budget check, emitted chronologically)
      // Also preserve boundary turn's userMessage when recentFullFloors is odd (includeUserFull === false)
      const boundaryEntry = split.fullEntries[0];
      const boundaryUserLine =
        boundaryEntry && !boundaryEntry.includeUserFull && boundaryEntry.turn.userMessage?.trim()
          ? `- [Turn #${boundaryEntry.turn.index} · ${userName}] ${boundaryEntry.turn.userMessage.trim()}`
          : '';

      const summaryLines: string[] = [];
      if (boundaryUserLine) {
        const bTokens = estimateContextTokens(boundaryUserLine);
        const bBytes = Buffer.byteLength(boundaryUserLine, 'utf8');
        if (usedTokens + bTokens <= maxContextTokens && usedBytes + bBytes <= maxContextBytes) {
          summaryLines.push(boundaryUserLine);
          usedTokens += bTokens;
          usedBytes += bBytes;
        }
      }
      for (let i = split.summarizedTurns.length - 1; i >= 0; i--) {
        const t = split.summarizedTurns[i];
        const text =
          (t.memorySummary && t.memorySummary.trim()) ||
          extractMemorySummary(t.narrative).summary ||
          buildFallbackSummary(t, Math.max(160, memCfg.summaryLengthHint));
        const line = `- [Turn #${t.index}] ${text}`;
        const lineTokens = estimateContextTokens(line);
        const lineBytes = Buffer.byteLength(line, 'utf8');
        if (usedTokens + lineTokens > maxContextTokens || usedBytes + lineBytes > maxContextBytes) {
          break;
        }
        summaryLines.push(line);
        usedTokens += lineTokens;
        usedBytes += lineBytes;
      }
      summaryLines.reverse();

      const sections: string[] = [];
      if (opts.storyChronicle?.trim()) {
        sections.push(
          [
            '[Story Macro-Chronicle & Growth Spine · 前文事件时间线与成长线总账]',
            opts.storyChronicle.trim(),
          ].join('\n'),
        );
      }
      if (summaryLines.length > 0) {
        const condensedCount = split.summarizedTurns.length;
        const header =
          condensedCount > 0
            ? `[Earlier Story Memory · Turns #${split.summarizedTurns[0]?.index ?? 1}–#${split.summarizedTurns[condensedCount - 1]?.index ?? condensedCount} (${condensedCount} Turns Condensed)]`
            : '[Earlier Story Memory · Boundary User Input]';
        sections.push([header, ...summaryLines].join('\n'));
      }
      if (fullBlocks.length > 0) {
        sections.push(
          [
            `[Recent Story History · Latest ${split.fullFloorCount} Floors in Full Prose]`,
            'Continue seamlessly from the exact story state below:',
            ...fullBlocks,
          ].join('\n'),
        );
      }
      return sections.join('\n\n');
    }

    // Standard full-history mode (memory plugin disabled): walk backward from the latest turn within 150k budget.
    const selectedBlocks: string[] = [];
    let usedTokens = 0;
    let usedBytes = 0;
    let msgDepth = Math.max(0, Math.floor(opts.depthOffset ?? 0));

    for (let i = candidateTurns.length - 1; i >= 0; i--) {
      const t = candidateTurns[i];
      const aiDepth = msgDepth++;
      const userDepth = t.userMessage ? msgDepth++ : aiDepth + 1;
      const parts: string[] = [];
      if (t.userMessage) {
        const userText =
          regexScripts.length > 0
            ? applyRegexScripts(t.userMessage, regexScripts, {
                placement: 1,
                target: 'prompt',
                depth: userDepth,
                macroCtx: resumeMacroCtx,
              })
            : t.userMessage;
        parts.push(`\n### Turn ${t.index} (${userName})\n${userText}`);
      }
      const aiText = sanitizeAiTurnForPrompt(t.narrative, regexScripts, aiDepth, resumeMacroCtx);
      parts.push(`\n### Turn ${t.index} (${charName})\n${aiText}`);

      const block = parts.join('\n');
      const blockTokens = estimateContextTokens(block);
      const blockBytes = Buffer.byteLength(block, 'utf8');

      if (
        selectedBlocks.length > 0 &&
        (usedTokens + blockTokens > maxContextTokens || usedBytes + blockBytes > maxContextBytes)
      ) {
        break;
      }
      selectedBlocks.push(block);
      usedTokens += blockTokens;
      usedBytes += blockBytes;
    }

    if (selectedBlocks.length === 0) return '';
    selectedBlocks.reverse();
    const header = [
      `[Resumed Story Branch · Last ${selectedBlocks.length} Turns]`,
      'Continue seamlessly from the exact edited/rolled-back story state below:',
    ];
    return [...header, ...selectedBlocks].join('\n');
  }

  private rewrite(storyKey: string, turns: StoryTurn[]): void {
    const p = this.filePath(storyKey);
    const nonce = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 7)}`;
    const tmp = `${p}.${nonce}.tmp`;
    const body = turns.map((t) => JSON.stringify(t)).join('\n') + (turns.length ? '\n' : '');
    fs.writeFileSync(tmp, body, 'utf8');
    renameWithRetry(tmp, p);
  }
}

export interface StorySlotBundle {
  format: 'tavern-in-agy-slot';
  version: 1;
  exportedAt: string;
  cardId: string;
  cardName: string;
  slotId: string;
  slotLabel?: string;
  greetingIndex?: number;
  directorState?: StoryDirectorState;
  turns: StoryTurn[];
}

export interface ParsedSlotImport {
  turns: StoryTurn[];
  greetingIndex?: number;
  slotLabel?: string;
  directorState?: StoryDirectorState;
  detectedFormat: 'bundle' | 'tavern_jsonl' | 'st_jsonl';
}

export function exportSlotAsBundle(
  turns: StoryTurn[],
  meta: {
    cardId: string;
    cardName: string;
    slotId: string;
    slotLabel?: string;
    greetingIndex?: number;
    directorState?: StoryDirectorState;
  },
): string {
  const bundle: StorySlotBundle = {
    format: 'tavern-in-agy-slot',
    version: 1,
    exportedAt: new Date().toISOString(),
    cardId: meta.cardId,
    cardName: meta.cardName,
    slotId: meta.slotId,
    ...(meta.slotLabel ? { slotLabel: meta.slotLabel } : {}),
    ...(typeof meta.greetingIndex === 'number' ? { greetingIndex: meta.greetingIndex } : {}),
    ...(meta.directorState ? { directorState: meta.directorState } : {}),
    turns,
  };
  return JSON.stringify(bundle, null, 2);
}

export function exportSlotAsSillyTavernJsonl(
  turns: StoryTurn[],
  meta: {
    charName: string;
    userName: string;
    openingGreeting?: string;
  },
): string {
  const lines: string[] = [];
  const createDate = turns[0]?.createdAt ?? new Date().toISOString();
  lines.push(
    JSON.stringify({
      user_name: meta.userName || 'User',
      character_name: meta.charName || 'Character',
      create_date: createDate,
      chat_metadata: { source: 'tavern-in-agy' },
    }),
  );

  if (meta.openingGreeting?.trim()) {
    lines.push(
      JSON.stringify({
        name: meta.charName || 'Character',
        is_user: false,
        is_system: false,
        send_date: createDate,
        mes: meta.openingGreeting,
      }),
    );
  }

  for (const t of turns) {
    const ts = t.createdAt || new Date().toISOString();
    if (t.userMessage?.trim()) {
      lines.push(
        JSON.stringify({
          name: meta.userName || 'User',
          is_user: true,
          is_system: false,
          send_date: ts,
          mes: t.userMessage,
        }),
      );
    }
    lines.push(
      JSON.stringify({
        name: meta.charName || 'Character',
        is_user: false,
        is_system: false,
        send_date: ts,
        mes: t.narrative,
      }),
    );
  }

  return lines.join('\n') + '\n';
}

export function exportSlotAsMarkdown(
  turns: StoryTurn[],
  meta: {
    cardName: string;
    userName: string;
    slotLabel?: string;
    openingGreeting?: string;
  },
): string {
  const stripMetaTags = (raw: string): string =>
    raw
      .replace(/<(think_nya|report_nya|thinking|thought|think|cot)(~?)\b[^>]*>[\s\S]*?<\/\1\2>/gi, '')
      .replace(/<(update(?:variable)?)>((?:(?!<update(?:variable)?>)[\s\S])*?)<\/\1>/gi, '')
      .replace(/<(options|summary|memory_summary|wave_summary|comment)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
      .replace(/<StatusPlaceHolderImpl\s*\/>/gi, '')
      .replace(/<\/?(?:content|game|story|narrative|prose)\b[^>]*>/gi, '')
      .replace(/\n{3,}/g, '\n\n')
      .trim();

  const out: string[] = [
    `# ${meta.cardName}${meta.slotLabel ? ` — ${meta.slotLabel}` : ''}`,
    '',
  ];
  if (meta.openingGreeting?.trim()) {
    out.push('## 开场白', '', stripMetaTags(meta.openingGreeting), '');
  }
  for (const t of turns) {
    out.push(`## 第 #${t.index} 楼`, '');
    if (t.userMessage?.trim()) {
      out.push(`> **${meta.userName || 'User'}**：${t.userMessage.trim()}`, '');
    }
    out.push(stripMetaTags(t.narrative), '');
  }
  return out.join('\n').trim() + '\n';
}

/**
 * Parses an imported save file supporting:
 * 1) TavernInAGY full bundle JSON (`format: 'tavern-in-agy-slot'`)
 * 2) TavernInAGY native JSONL (`StoryTurn` lines)
 * 3) SillyTavern chat `.jsonl` (`{ user_name, character_name }` header + `{ is_user, mes }` lines)
 */
export function parseImportedSlot(rawText: string): ParsedSlotImport {
  const trimmed = (rawText || '').trim();
  if (!trimmed) {
    throw new Error('导入文件为空');
  }

  // 1. Try single JSON object (TavernInAGY bundle or array of StoryTurn)
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown> | unknown[];
      if (!Array.isArray(parsed) && parsed && typeof parsed === 'object') {
        if (parsed.format === 'tavern-in-agy-slot' && Array.isArray(parsed.turns)) {
          const turns = (parsed.turns as unknown[])
            .filter((x): x is StoryTurn => Boolean(x && typeof x === 'object' && typeof (x as StoryTurn).narrative === 'string'));
          if (turns.length === 0) {
            throw new Error('备份包中未找到有效剧情楼层');
          }
          const maybeDirectorState =
            parsed.directorState && typeof parsed.directorState === 'object'
              ? (parsed.directorState as StoryDirectorState)
              : undefined;
          return {
            turns,
            greetingIndex: typeof parsed.greetingIndex === 'number' ? parsed.greetingIndex : undefined,
            slotLabel: typeof parsed.slotLabel === 'string' ? parsed.slotLabel : undefined,
            ...(maybeDirectorState ? { directorState: maybeDirectorState } : {}),
            detectedFormat: 'bundle',
          };
        }
      } else if (Array.isArray(parsed)) {
        const turns = parsed.filter(
          (x): x is StoryTurn => Boolean(x && typeof x === 'object' && typeof (x as StoryTurn).narrative === 'string'),
        );
        if (turns.length > 0) {
          return { turns, detectedFormat: 'bundle' };
        }
      }
    } catch (err) {
      // Fall through to JSONL parsing if it's multi-line JSONL
      if (!trimmed.includes('\n')) {
        throw new Error(`无法解析存档 JSON: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  // 2. Parse line-delimited JSONL
  const lines = trimmed.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const objects: Array<Record<string, unknown>> = [];
  for (const line of lines) {
    try {
      const obj = JSON.parse(line);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        objects.push(obj as Record<string, unknown>);
      }
    } catch {
      // Skip malformed line
    }
  }

  if (objects.length === 0) {
    throw new Error('未识别到有效的 JSON 或 JSONL 存档内容');
  }

  // Detect TavernInAGY native JSONL (`narrative` string field)
  const nativeTurns = objects.filter((o) => typeof o.narrative === 'string') as unknown as StoryTurn[];
  if (nativeTurns.length > 0) {
    return { turns: nativeTurns, detectedFormat: 'tavern_jsonl' };
  }

  // Detect SillyTavern `.jsonl` (`mes` string field + `is_user` boolean)
  const stMessages = objects.filter(
    (o) => typeof o.mes === 'string' && o.is_system !== true && (typeof o.is_user === 'boolean' || typeof o.name === 'string'),
  );
  if (stMessages.length > 0) {
    const turns: StoryTurn[] = [];
    let pendingUser: string | undefined;
    let idx = 0;

    // Skip leading assistant greeting (floor #0) if first message is assistant and followed by a user message
    let startIdx = 0;
    if (stMessages.length >= 2 && stMessages[0].is_user === false && stMessages[1].is_user === true) {
      startIdx = 1;
    }

    for (let i = startIdx; i < stMessages.length; i++) {
      const msg = stMessages[i];
      const mes = String(msg.mes ?? '').trim();
      if (!mes) continue;
      const ts = typeof msg.send_date === 'string' && !Number.isNaN(Date.parse(msg.send_date))
        ? new Date(msg.send_date).toISOString()
        : new Date().toISOString();
      if (msg.is_user === true) {
        pendingUser = pendingUser ? `${pendingUser}\n${mes}` : mes;
      } else {
        idx += 1;
        turns.push({
          turnId: `turn-import-${Date.now()}-${idx}`,
          index: idx,
          ...(pendingUser ? { userMessage: pendingUser } : {}),
          narrative: mes,
          createdAt: ts,
        });
        pendingUser = undefined;
      }
    }

    if (turns.length === 0) {
      throw new Error('SillyTavern 聊天记录中没有可导入的 AI 回复楼层');
    }
    return { turns, detectedFormat: 'st_jsonl' };
  }

  throw new Error('不支持的存档格式（仅支持 TavernInAGY 备份 .json / 原生 .jsonl / SillyTavern .jsonl）');
}
