import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import {
  extractTavernHelperScripts,
  mergeTavernHelperScripts,
} from './card-parser.js';
import {
  createDefaultConfig,
  createDefaultState,
  type CharacterCard,
  type DispatchTicket,
  type ImBridgeRuntimeState,
  type ImBridgeSecrets,
  type Lorebook,
  type MangaIngestSecrets,
  type PendingForkContext,
  type PeriodicAnalyzerSecrets,
  type Preset,
  type RegexScript,
  type SessionRuntime,
  type SessionSnapshot,
  type StoryDirectorState,
  type StoryTableDatabaseState,
  type TavernConfig,
  type TavernHelperScript,
  type WindowBinding,
} from './types.js';
import type { StoryAnalyzerState } from './analyzer-engine.js';

export interface DataDirHints {
  transcriptPath?: string;
  artifactDirectoryPath?: string;
}

function inferAgyPluginDataDir(hints?: DataDirHints): string | null {
  const candidates = [hints?.artifactDirectoryPath, hints?.transcriptPath].filter(
    (p): p is string => typeof p === 'string' && p.trim().length > 0,
  );
  for (const raw of candidates) {
    const m = /[\\/]\.gemini[\\/](antigravity(?:-(?:ide|cli))?)(?:[\\/]|$)/i.exec(raw);
    if (m?.[1]) {
      return path.join(os.homedir(), '.gemini', m[1], 'plugin_data', 'tavern-in-agy');
    }
  }
  return null;
}

export function resolveDataDir(override?: string, hints?: DataDirHints): string {
  if (override) return path.resolve(override);
  if (process.env.TAVERN_DATA_DIR) return path.resolve(process.env.TAVERN_DATA_DIR);
  if (process.env.PLUGIN_DATA) return path.resolve(process.env.PLUGIN_DATA);

  // Workspace plugins do not always receive PLUGIN_DATA in hook subprocesses even though
  // mcp_config.json expands ${PLUGIN_DATA} to ~/.gemini/<product>/plugin_data/tavern-in-agy.
  // Align hooks with the exact same plugin_data directory so MCP server and hooks never split-brain.
  const hinted = inferAgyPluginDataDir(hints);
  if (hinted) return hinted;

  const agyPluginData = path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'tavern-in-agy');
  if (fs.existsSync(agyPluginData) || fs.existsSync(path.join(os.homedir(), '.gemini', 'antigravity'))) {
    return agyPluginData;
  }

  return path.join(os.homedir(), '.gemini', 'config', 'plugins', 'tavern-in-agy', 'data');
}

function ensureDir(dir: string): void {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function sleepSync(ms: number): void {
  if (ms <= 0) return;
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // fallback spin for environments without SharedArrayBuffer
    }
  }
}

/**
 * Windows-safe atomic rename with brief retry backoff on transient EPERM/EACCES/EBUSY
 * caused by concurrent MCP/hook processes or antivirus/indexer locks, plus guaranteed `.tmp` cleanup.
 */
export function renameWithRetry(tmpPath: string, filePath: string, maxAttempts = 6): void {
  let lastErr: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      fs.renameSync(tmpPath, filePath);
      return;
    } catch (err) {
      lastErr = err;
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY') {
        sleepSync(12 * (attempt + 1));
        continue;
      }
      break;
    }
  }
  try {
    if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
  } catch {
    // ignore cleanup failure
  }
  throw lastErr;
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  ensureDir(path.dirname(filePath));
  const nonce = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 7)}`;
  const tmpPath = `${filePath}.${nonce}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  renameWithRetry(tmpPath, filePath);
}

function readJsonSafe<T>(filePath: string): T | null {
  if (!fs.existsSync(filePath)) return null;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (attempt < 3 && (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY' || err instanceof SyntaxError)) {
        sleepSync(10 * (attempt + 1));
        continue;
      }
      return null;
    }
  }
  return null;
}

function safeId(id: string): string {
  return id.replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5]/g, '_');
}

function hydrateLegacyCardHelperScripts(card: CharacterCard): CharacterCard {
  const ext = card.customExtensions;
  if (!ext || typeof ext !== 'object') return card;
  const legacyKeys = ['TavernHelper', 'TavernHelper_scripts', 'tavern_helper_scripts'] as const;
  const legacyRaw = legacyKeys
    .map((key) => ext[key])
    .filter((entry) => entry !== undefined);
  if (legacyRaw.length === 0) return card;

  const extraOrigins = new Set<string>(card.resourceOrigins ?? []);
  const extracted = legacyRaw.flatMap((entry) => extractTavernHelperScripts(entry, extraOrigins));
  const cleanedEntries = Object.entries(ext).filter(
    ([key]) =>
      key !== 'TavernHelper' &&
      key !== 'TavernHelper_scripts' &&
      key !== 'tavern_helper_scripts',
  );
  const nextCustomExtensions =
    cleanedEntries.length > 0 ? Object.fromEntries(cleanedEntries) : undefined;
  const mergedScripts =
    extracted.length > 0
      ? mergeTavernHelperScripts(card.tavernHelperScripts, extracted)
      : card.tavernHelperScripts;
  const nextOrigins = extraOrigins.size > 0 ? Array.from(extraOrigins) : card.resourceOrigins;
  return {
    ...card,
    tavernHelperScripts: mergedScripts && mergedScripts.length > 0 ? mergedScripts : card.tavernHelperScripts,
    customExtensions: nextCustomExtensions,
    ...(nextOrigins ? { resourceOrigins: nextOrigins } : {}),
  };
}

export class TavernStorage {
  readonly rootDir: string;
  private readonly jsonCache = new Map<string, { mtimeMs: number; size: number; data: unknown }>();

  constructor(dataDir?: string) {
    this.rootDir = resolveDataDir(dataDir);
    ensureDir(this.rootDir);
  }

  private subPath(...parts: string[]): string {
    return path.join(this.rootDir, ...parts);
  }

  /**
   * Stat-validated in-memory JSON cache: avoids re-reading & re-parsing large card/preset
   * JSON files on every UI poll while automatically invalidating whenever mtimeMs or size changes.
   */
  private readJsonCached<T>(filePath: string): T | null {
    try {
      const st = fs.statSync(filePath);
      const hit = this.jsonCache.get(filePath);
      if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
        return hit.data as T;
      }
      const parsed = readJsonSafe<T>(filePath);
      if (parsed !== null) {
        this.jsonCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, data: parsed });
      } else {
        this.jsonCache.delete(filePath);
      }
      return parsed;
    } catch {
      this.jsonCache.delete(filePath);
      return null;
    }
  }

  private invalidateCache(filePath: string): void {
    this.jsonCache.delete(filePath);
  }

  // --- Config ---
  getConfig(): TavernConfig {
    const saved = readJsonSafe<Partial<TavernConfig>>(this.subPath('config.json'));
    const merged: TavernConfig = { ...createDefaultConfig(), ...(saved ?? {}) };
    merged.directorSubagentType = merged.directorSubagentType === 'self' ? 'self' : 'story-writer';
    return merged;
  }

  saveConfig(patch: Partial<TavernConfig>): TavernConfig {
    const merged: TavernConfig = { ...this.getConfig(), ...patch };
    merged.directorSubagentType = merged.directorSubagentType === 'self' ? 'self' : 'story-writer';
    writeJsonAtomic(this.subPath('config.json'), merged);
    return merged;
  }

  // --- Character Cards ---
  listCards(): CharacterCard[] {
    return this.listCollection<CharacterCard>('cards').map(hydrateLegacyCardHelperScripts);
  }

  getCard(id: string): CharacterCard | null {
    const card = this.readJsonCached<CharacterCard>(this.subPath('cards', `${safeId(id)}.json`));
    return card ? hydrateLegacyCardHelperScripts(card) : null;
  }

  saveCard(card: CharacterCard): CharacterCard {
    const p = this.subPath('cards', `${safeId(card.id)}.json`);
    writeJsonAtomic(p, card);
    this.invalidateCache(p);
    return card;
  }

  deleteCard(id: string): boolean {
    const p = this.subPath('cards', `${safeId(id)}.json`);
    if (!fs.existsSync(p)) return false;
    fs.unlinkSync(p);
    this.invalidateCache(p);
    const cfg = this.getConfig();
    const nextPatch: Partial<TavernConfig> = {};
    if (cfg.activeCardId === id) {
      nextPatch.activeCardId = null;
    }
    if (cfg.windowBindings) {
      let changed = false;
      const cleanedBindings: Record<string, WindowBinding> = {};
      for (const [convId, binding] of Object.entries(cfg.windowBindings)) {
        if (binding.cardId === id) {
          changed = true;
        } else {
          cleanedBindings[convId] = binding;
        }
      }
      if (changed) {
        nextPatch.windowBindings = cleanedBindings;
      }
    }
    if (Object.keys(nextPatch).length > 0) {
      this.saveConfig(nextPatch);
    }
    // Also clean per-session windowBindings referencing the deleted card
    const sessionsDir = this.subPath('sessions');
    if (fs.existsSync(sessionsDir)) {
      for (const file of fs.readdirSync(sessionsDir)) {
        if (!file.endsWith('.json')) continue;
        const sess = readJsonSafe<SessionRuntime>(path.join(sessionsDir, file));
        if (sess?.windowBinding?.cardId === id) {
          sess.windowBinding = undefined;
          this.saveSession(sess);
        }
      }
    }
    const favorites = this.readCardFavoriteIds();
    if (favorites.includes(id)) {
      try {
        this.writeCardFavoriteIds(favorites.filter((entry) => entry !== id));
      } catch {
        // non-fatal
      }
    }
    return true;
  }

  private readCardFavoriteIds(): string[] {
    const stored = this.readJsonCached<unknown>(this.subPath('card-favorites.json'));
    return Array.isArray(stored)
      ? [...new Set(stored.filter((item): item is string => typeof item === 'string'))]
      : [];
  }

  private writeCardFavoriteIds(ids: string[]): void {
    const p = this.subPath('card-favorites.json');
    try {
      writeJsonAtomic(p, ids);
    } finally {
      this.invalidateCache(p);
    }
  }

  listCardFavoriteIds(): string[] {
    return this.readCardFavoriteIds().filter((id) => this.getCard(id)?.id === id);
  }

  setCardFavorite(id: string, favorite: boolean): string[] {
    if (this.getCard(id)?.id !== id) throw new Error('该角色卡已不存在');
    const ids = this.listCardFavoriteIds();
    if (ids.includes(id) === favorite) return ids;
    const next = favorite ? [...ids, id] : ids.filter((entry) => entry !== id);
    this.writeCardFavoriteIds(next);
    return next;
  }

  getGlobalHelperScripts(): TavernHelperScript[] {
    const raw = this.readJsonCached<unknown>(this.subPath('global-helpers.json'));
    return Array.isArray(raw) ? (raw as TavernHelperScript[]) : [];
  }

  saveGlobalHelperScripts(scripts: TavernHelperScript[]): TavernHelperScript[] {
    const p = this.subPath('global-helpers.json');
    try {
      writeJsonAtomic(p, scripts);
    } finally {
      this.invalidateCache(p);
    }
    return scripts;
  }

  getGlobalRegexScripts(): RegexScript[] {
    const raw = this.readJsonCached<unknown>(this.subPath('global-regexes.json'));
    return Array.isArray(raw) ? (raw as RegexScript[]) : [];
  }

  saveGlobalRegexScripts(scripts: RegexScript[]): RegexScript[] {
    const p = this.subPath('global-regexes.json');
    try {
      writeJsonAtomic(p, scripts);
    } finally {
      this.invalidateCache(p);
    }
    return scripts;
  }

  getAnalyzerSecrets(): PeriodicAnalyzerSecrets {
    const saved = readJsonSafe<PeriodicAnalyzerSecrets>(this.subPath('analyzer-secrets.json'));
    return saved && typeof saved === 'object' ? saved : {};
  }

  saveAnalyzerSecrets(patch: Partial<PeriodicAnalyzerSecrets>): PeriodicAnalyzerSecrets {
    const current = this.getAnalyzerSecrets();
    const merged: PeriodicAnalyzerSecrets = { ...current };
    if ('externalApiKey' in patch) {
      const v = (patch.externalApiKey ?? '').trim();
      if (v) merged.externalApiKey = v;
      else delete merged.externalApiKey;
    }
    const target = this.subPath('analyzer-secrets.json');
    writeJsonAtomic(target, merged);
    try {
      fs.chmodSync(target, 0o600);
    } catch {
      // ignore on Windows
    }
    return merged;
  }

  getChatAnalysisLorebook(storyKey: string): Lorebook | null {
    return this.readJsonCached<Lorebook>(this.subPath('chat-lorebooks', `${safeId(storyKey)}.json`));
  }

  saveChatAnalysisLorebook(storyKey: string, lorebook: Lorebook): Lorebook {
    const p = this.subPath('chat-lorebooks', `${safeId(storyKey)}.json`);
    try {
      writeJsonAtomic(p, lorebook);
    } finally {
      this.invalidateCache(p);
    }
    return lorebook;
  }

  deleteChatAnalysisLorebook(storyKey: string): void {
    const p = this.subPath('chat-lorebooks', `${safeId(storyKey)}.json`);
    if (!fs.existsSync(p)) return;
    try {
      fs.unlinkSync(p);
    } finally {
      this.invalidateCache(p);
    }
  }

  getStoryAnalyzerState(storyKey: string): StoryAnalyzerState | null {
    return this.readJsonCached<StoryAnalyzerState>(
      this.subPath('analyzer-state', `${safeId(storyKey)}.json`),
    );
  }

  saveStoryAnalyzerState(storyKey: string, state: StoryAnalyzerState): StoryAnalyzerState {
    const p = this.subPath('analyzer-state', `${safeId(storyKey)}.json`);
    try {
      writeJsonAtomic(p, state);
    } finally {
      this.invalidateCache(p);
    }
    return state;
  }

  deleteStoryAnalyzerState(storyKey: string): void {
    const p = this.subPath('analyzer-state', `${safeId(storyKey)}.json`);
    if (!fs.existsSync(p)) return;
    try {
      fs.unlinkSync(p);
    } finally {
      this.invalidateCache(p);
    }
  }

  getStoryTableDatabase(storyKey: string): StoryTableDatabaseState | null {
    return this.readJsonCached<StoryTableDatabaseState>(
      this.subPath('table-db', `${safeId(storyKey)}.json`),
    );
  }

  saveStoryTableDatabase(
    storyKey: string,
    state: StoryTableDatabaseState,
  ): StoryTableDatabaseState {
    const p = this.subPath('table-db', `${safeId(storyKey)}.json`);
    try {
      writeJsonAtomic(p, state);
    } finally {
      this.invalidateCache(p);
    }
    return state;
  }

  deleteStoryTableDatabase(storyKey: string): void {
    const p = this.subPath('table-db', `${safeId(storyKey)}.json`);
    if (!fs.existsSync(p)) return;
    try {
      fs.unlinkSync(p);
    } finally {
      this.invalidateCache(p);
    }
  }

  getStoryDirectorState(storyKey: string): StoryDirectorState | null {
    return this.readJsonCached<StoryDirectorState>(
      this.subPath('director', `${safeId(storyKey)}.json`),
    );
  }

  saveStoryDirectorState(storyKey: string, state: StoryDirectorState): StoryDirectorState {
    const p = this.subPath('director', `${safeId(storyKey)}.json`);
    try {
      writeJsonAtomic(p, state);
    } finally {
      this.invalidateCache(p);
    }
    return state;
  }

  deleteStoryDirectorState(storyKey: string): void {
    const p = this.subPath('director', `${safeId(storyKey)}.json`);
    if (!fs.existsSync(p)) return;
    try {
      fs.unlinkSync(p);
    } finally {
      this.invalidateCache(p);
    }
  }

  // --- Presets ---
  listPresets(): Preset[] {
    return this.listCollection<Preset>('presets');
  }

  getPreset(id: string): Preset | null {
    return this.readJsonCached<Preset>(this.subPath('presets', `${safeId(id)}.json`));
  }

  savePreset(preset: Preset): Preset {
    const p = this.subPath('presets', `${safeId(preset.id)}.json`);
    writeJsonAtomic(p, preset);
    this.invalidateCache(p);
    return preset;
  }

  deletePreset(id: string): boolean {
    const p = this.subPath('presets', `${safeId(id)}.json`);
    if (!fs.existsSync(p)) return false;
    fs.unlinkSync(p);
    this.invalidateCache(p);
    const cfg = this.getConfig();
    if (cfg.activePresetId === id) {
      this.saveConfig({ activePresetId: null });
    }
    return true;
  }

  // --- Lorebooks ---
  listLorebooks(): Lorebook[] {
    return this.listCollection<Lorebook>('lorebooks');
  }

  getLorebook(id: string): Lorebook | null {
    return this.readJsonCached<Lorebook>(this.subPath('lorebooks', `${safeId(id)}.json`));
  }

  saveLorebook(book: Lorebook): Lorebook {
    const p = this.subPath('lorebooks', `${safeId(book.id)}.json`);
    writeJsonAtomic(p, book);
    this.invalidateCache(p);
    return book;
  }

  deleteLorebook(id: string): boolean {
    const p = this.subPath('lorebooks', `${safeId(id)}.json`);
    if (!fs.existsSync(p)) return false;
    fs.unlinkSync(p);
    this.invalidateCache(p);
    const cfg = this.getConfig();
    if (cfg.activeLorebookIds.includes(id)) {
      this.saveConfig({
        activeLorebookIds: cfg.activeLorebookIds.filter((x) => x !== id),
      });
    }
    // Also clean up any card-level boundLorebookIds referencing the deleted book
    for (const card of this.listCards()) {
      if (card.boundLorebookIds?.includes(id)) {
        this.saveCard({
          ...card,
          boundLorebookIds: card.boundLorebookIds.filter((x) => x !== id),
        });
      }
    }
    return true;
  }

  /**
   * Resolves external lorebooks effective for a given card:
   * - If `card.lockLorebooks` is true, global `config.activeLorebookIds` is ignored and ONLY
   *   `card.boundLorebookIds` are loaded (in addition to the card's own `embeddedLorebook`).
   * - Otherwise, global `config.activeLorebookIds` is used as before.
   */
  resolveEffectiveLorebooks(card: CharacterCard | null, config?: TavernConfig): Lorebook[] {
    const cfg = config ?? this.getConfig();
    const ids = card?.lockLorebooks
      ? (card.boundLorebookIds ?? [])
      : (cfg.activeLorebookIds ?? []);
    return ids
      .map((bookId) => this.getLorebook(bookId))
      .filter((b): b is Lorebook => b !== null);
  }

  // --- Per-Window Independent Bindings (stored per-session to eliminate config.json write contention) ---
  getWindowBinding(conversationId?: string | null): WindowBinding | null {
    const convId = (conversationId ?? '').trim();
    if (!convId || convId === 'default') return null;
    const sessionPath = this.subPath('sessions', `${safeId(convId)}.json`);
    const sess = readJsonSafe<SessionRuntime>(sessionPath);
    if (sess?.windowBinding) {
      return sess.windowBinding;
    }
    const cfg = this.getConfig();
    return cfg.windowBindings?.[convId] ?? null;
  }

  listWindowBindings(): WindowBinding[] {
    const byConv = new Map<string, WindowBinding>();
    const cfg = this.getConfig();
    for (const [convId, binding] of Object.entries(cfg.windowBindings ?? {})) {
      if (convId && convId !== 'default' && binding) {
        byConv.set(convId, binding);
      }
    }
    const sessionsDir = this.subPath('sessions');
    if (fs.existsSync(sessionsDir)) {
      for (const file of fs.readdirSync(sessionsDir)) {
        if (!file.endsWith('.json')) continue;
        const sess = readJsonSafe<SessionRuntime>(path.join(sessionsDir, file));
        if (sess?.conversationId && sess.conversationId !== 'default' && sess.windowBinding) {
          byConv.set(sess.conversationId, sess.windowBinding);
        }
      }
    }
    return Array.from(byConv.values());
  }

  setWindowBinding(
    conversationId: string,
    patch: Partial<Omit<WindowBinding, 'conversationId' | 'updatedAt'>>,
  ): WindowBinding {
    const convId = conversationId.trim();
    const cfg = this.getConfig();
    const existing = this.getWindowBinding(convId);
    const nextCardId =
      patch.cardId !== undefined
        ? patch.cardId
        : (existing?.cardId ?? cfg.activeCardId ?? null);
    const defaultSlotForCard = nextCardId ? (cfg.activeChatSlots?.[nextCardId] || 'default') : 'default';
    const nextSlotId =
      patch.slotId !== undefined
        ? patch.slotId
        : (existing && existing.cardId === nextCardId ? existing.slotId : defaultSlotForCard);
    const nextPresetId =
      patch.presetId !== undefined
        ? patch.presetId
        : existing?.presetId;

    const binding: WindowBinding = {
      conversationId: convId,
      cardId: nextCardId,
      slotId: nextSlotId || 'default',
      ...(nextPresetId !== undefined ? { presetId: nextPresetId } : {}),
      updatedAt: new Date().toISOString(),
    };

    const session = this.getSession(convId);
    session.windowBinding = binding;
    this.saveSession(session);
    return binding;
  }

  removeWindowBinding(conversationId: string): boolean {
    const convId = conversationId.trim();
    if (!convId) return false;
    let removed = false;
    const sessionPath = this.subPath('sessions', `${safeId(convId)}.json`);
    const sess = readJsonSafe<SessionRuntime>(sessionPath);
    if (sess?.windowBinding) {
      sess.windowBinding = undefined;
      this.saveSession(sess);
      removed = true;
    }
    const cfg = this.getConfig();
    if (cfg.windowBindings && convId in cfg.windowBindings) {
      const nextBindings = { ...cfg.windowBindings };
      delete nextBindings[convId];
      this.saveConfig({ windowBindings: nextBindings });
      removed = true;
    }
    return removed;
  }

  /**
   * Resolves the effective `(cardId, slotId, presetId)` for a given conversation window.
   * When `conversationId` has an active window binding, its card/slot/preset are isolated
   * from global `config.activeCardId` / `config.activeChatSlots`.
   */
  resolveActiveContext(conversationId?: string | null, config?: TavernConfig): {
    cardId: string | null;
    slotId: string;
    presetId: string | null;
    isWindowBound: boolean;
    binding: WindowBinding | null;
  } {
    const cfg = config ?? this.getConfig();
    const convId = (conversationId ?? '').trim();
    const binding = convId && convId !== 'default' ? this.getWindowBinding(convId) : null;
    if (binding) {
      const cardId = binding.cardId ?? cfg.activeCardId ?? null;
      const slotId = binding.slotId || (cardId ? cfg.activeChatSlots?.[cardId] || 'default' : 'default');
      const presetId = binding.presetId !== undefined ? binding.presetId : cfg.activePresetId;
      return { cardId, slotId, presetId, isWindowBound: true, binding };
    }
    const cardId = cfg.activeCardId ?? null;
    const slotId = cardId ? cfg.activeChatSlots?.[cardId] || 'default' : 'default';
    return {
      cardId,
      slotId,
      presetId: cfg.activePresetId ?? null,
      isWindowBound: false,
      binding: null,
    };
  }

  // --- One-Time Per-Turn Dispatch Tickets (`dispatches/<ticket>.json`) ---
  private pruneExpiredDispatches(maxAgeMs = 900_000): DispatchTicket[] {
    const dir = this.subPath('dispatches');
    if (!fs.existsSync(dir)) return [];
    const now = Date.now();
    const fresh: DispatchTicket[] = [];
    for (const file of fs.readdirSync(dir)) {
      if (!file.endsWith('.json')) continue;
      const fullPath = path.join(dir, file);
      const item = readJsonSafe<DispatchTicket>(fullPath);
      if (!item || !item.ticket || !item.input || now - item.dispatchedAt > maxAgeMs) {
        try {
          fs.unlinkSync(fullPath);
        } catch {
          // ignore concurrent unlink
        }
        continue;
      }
      fresh.push(item);
    }
    fresh.sort((a, b) => a.dispatchedAt - b.dispatchedAt);
    return fresh;
  }

  createDispatchTicket(
    payload: Omit<DispatchTicket, 'ticket'>,
    opts?: { preserveExistingForConversation?: boolean },
  ): DispatchTicket {
    // Prune stale/duplicate tickets for the same conversation so a re-dispatched turn never leaves orphans
    const existing = this.pruneExpiredDispatches();
    if (!opts?.preserveExistingForConversation) {
      for (const item of existing) {
        if (item.conversationId === payload.conversationId) {
          try {
            fs.unlinkSync(this.subPath('dispatches', `${safeId(item.ticket)}.json`));
          } catch {
            // ignore
          }
        }
      }
    }
    const ticket = crypto.randomBytes(4).toString('hex');
    const record: DispatchTicket = { ticket, ...payload };
    writeJsonAtomic(this.subPath('dispatches', `${safeId(ticket)}.json`), record);
    return record;
  }

  claimDispatchTicket(ticketId: string, maxAgeMs = 900_000): DispatchTicket | null {
    const clean = ticketId.trim();
    if (!clean) return null;
    const p = this.subPath('dispatches', `${safeId(clean)}.json`);
    const item = readJsonSafe<DispatchTicket>(p);
    if (!item) return null;
    try {
      fs.unlinkSync(p);
    } catch {
      // If another process already unlinked it, refuse double-claim
      return null;
    }
    if (!item.input || Date.now() - item.dispatchedAt > maxAgeMs) {
      return null;
    }
    return item;
  }

  /**
   * Safe fallback when the Director model omits `[turn:<ticket>]` from the writer prompt:
   * claims a ticket ONLY when there is unambiguously a single fresh pending dispatch.
   * When 2+ windows have pending dispatches concurrently, returns null to avoid cross-window misrouting.
   */
  claimSoleDispatchTicket(maxAgeMs = 900_000): DispatchTicket | null {
    const fresh = this.pruneExpiredDispatches(maxAgeMs);
    if (fresh.length !== 1) return null;
    return this.claimDispatchTicket(fresh[0].ticket, maxAgeMs);
  }

  /**
   * Claims the fresh dispatch ticket belonging to a specific parent `conversationId`
   * (e.g. verified from AGY's host-injected `sender=<parentConvId>` in subagent transcript step 0).
   */
  claimDispatchByConversation(parentConversationId: string, maxAgeMs = 900_000): DispatchTicket | null {
    const clean = parentConversationId.trim();
    if (!clean) return null;
    const fresh = this.pruneExpiredDispatches(maxAgeMs);
    const match = fresh.find((item) => item.conversationId === clean);
    if (!match) return null;
    return this.claimDispatchTicket(match.ticket, maxAgeMs);
  }

  hasPendingDispatchForConversation(conversationId: string, maxAgeMs = 900_000): boolean {
    const fresh = this.pruneExpiredDispatches(maxAgeMs);
    return fresh.some((item) => item.conversationId === conversationId);
  }

  cancelDispatchTickets(conversationId?: string): number {
    const dir = this.subPath('dispatches');
    if (!fs.existsSync(dir)) return 0;
    const clean = conversationId?.trim();
    let removed = 0;
    for (const file of fs.readdirSync(dir)) {
      if (!file.endsWith('.json')) continue;
      const fullPath = path.join(dir, file);
      const item = readJsonSafe<DispatchTicket>(fullPath);
      if (!item || !clean || clean === 'default' || item.conversationId === clean) {
        try {
          fs.unlinkSync(fullPath);
          removed += 1;
        } catch {
          // ignore concurrent unlink
        }
      }
    }
    return removed;
  }

  // --- External IM Secrets (isolated from config.json & UI bootstrap payloads) ---
  getImSecrets(): ImBridgeSecrets {
    const saved = readJsonSafe<ImBridgeSecrets>(this.subPath('im-secrets.json'));
    return saved && typeof saved === 'object' ? saved : {};
  }

  saveImSecrets(patch: Partial<ImBridgeSecrets>): ImBridgeSecrets {
    const current = this.getImSecrets();
    const merged: ImBridgeSecrets = { ...current };
    if ('telegramBotToken' in patch) {
      const v = (patch.telegramBotToken ?? '').trim();
      if (v) merged.telegramBotToken = v;
      else delete merged.telegramBotToken;
    }
    if ('feishuAppSecret' in patch) {
      const v = (patch.feishuAppSecret ?? '').trim();
      if (v) merged.feishuAppSecret = v;
      else delete merged.feishuAppSecret;
    }
    if ('discordBotToken' in patch) {
      const v = (patch.discordBotToken ?? '').trim();
      if (v) merged.discordBotToken = v;
      else delete merged.discordBotToken;
    }
    if ('matrixAccessToken' in patch) {
      const v = (patch.matrixAccessToken ?? '').trim();
      if (v) merged.matrixAccessToken = v;
      else delete merged.matrixAccessToken;
    }
    const target = this.subPath('im-secrets.json');
    writeJsonAtomic(target, merged);
    try {
      fs.chmodSync(target, 0o600);
    } catch {
      // chmod is best-effort on Windows
    }
    return merged;
  }

  // --- External IM Runtime State (heartbeats, dedupe, queue, delivery receipts) ---
  getImRuntime(): ImBridgeRuntimeState {
    const saved = readJsonSafe<ImBridgeRuntimeState>(this.subPath('im-runtime.json'));
    return saved && typeof saved === 'object' ? saved : {};
  }

  updateImRuntime(
    updater: (current: ImBridgeRuntimeState) => ImBridgeRuntimeState,
  ): ImBridgeRuntimeState {
    const next = updater(this.getImRuntime());
    writeJsonAtomic(this.subPath('im-runtime.json'), next);
    return next;
  }

  // --- Manga Ingestion Secrets (isolated from config.json & UI bootstrap payloads) ---
  getMangaSecrets(): MangaIngestSecrets {
    const saved = readJsonSafe<MangaIngestSecrets>(this.subPath('manga-secrets.json'));
    return saved && typeof saved === 'object' ? saved : {};
  }

  saveMangaSecrets(patch: Partial<MangaIngestSecrets>): MangaIngestSecrets {
    const current = this.getMangaSecrets();
    const merged: MangaIngestSecrets = { ...current };
    if ('apiKey' in patch) {
      const v = (patch.apiKey ?? '').trim();
      if (v) merged.apiKey = v;
      else delete merged.apiKey;
    }
    const target = this.subPath('manga-secrets.json');
    writeJsonAtomic(target, merged);
    try {
      fs.chmodSync(target, 0o600);
    } catch {
      // chmod is best-effort on Windows
    }
    return merged;
  }

  // --- Session Runtime ---
  getSession(conversationId: string): SessionRuntime {
    const p = this.subPath('sessions', `${safeId(conversationId)}.json`);
    const existing = readJsonSafe<SessionRuntime>(p);
    if (existing) {
      return {
        ...existing,
        statData: existing.statData ?? {},
        state: { ...createDefaultState(), ...(existing.state ?? {}) },
      };
    }
    return {
      conversationId,
      turnCount: 0,
      lastUserInputHash: '',
      injectedLorebookTurns: {},
      lastStateInjectedHash: '',
      lastPostHistoryTurn: 0,
      recentMessages: [],
      variables: {},
      statData: {},
      state: createDefaultState(),
      latestOptions: [],
    };
  }

  saveSession(session: SessionRuntime): SessionRuntime {
    writeJsonAtomic(
      this.subPath('sessions', `${safeId(session.conversationId)}.json`),
      session,
    );
    return session;
  }

  // --- Snapshots ---
  listSnapshots(): SessionSnapshot[] {
    return this.listCollection<SessionSnapshot>('snapshots');
  }

  saveSnapshot(snapshot: SessionSnapshot): SessionSnapshot {
    writeJsonAtomic(this.subPath('snapshots', `${safeId(snapshot.id)}.json`), snapshot);
    return snapshot;
  }

  // --- Pending Branch Fork (consumed once on next SessionStart) ---
  setPendingFork(fork: PendingForkContext): void {
    writeJsonAtomic(this.subPath('pending-fork.json'), fork);
  }

  peekPendingFork(): PendingForkContext | null {
    return readJsonSafe<PendingForkContext>(this.subPath('pending-fork.json'));
  }

  consumePendingFork(): PendingForkContext | null {
    const p = this.subPath('pending-fork.json');
    const data = readJsonSafe<PendingForkContext>(p);
    if (data && fs.existsSync(p)) {
      try {
        fs.unlinkSync(p);
      } catch {
        // ignore
      }
    }
    return data;
  }

  private listCollection<T>(folder: string): T[] {
    const dir = this.subPath(folder);
    if (!fs.existsSync(dir)) return [];
    const results: T[] = [];
    for (const file of fs.readdirSync(dir)) {
      if (!file.endsWith('.json')) continue;
      const item = this.readJsonCached<T>(path.join(dir, file));
      if (item) results.push(item);
    }
    return results;
  }
}
