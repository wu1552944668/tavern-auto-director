import { CARD_AVATAR_RESPONSE_BUDGET, CARD_LIBRARY_PAGE_SIZE, mergeReplacedCharacterCard } from '../core/card-library.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { isDirectMain } from './is-direct-main.js';
import { TavernStorage, type CardSummaryRecord } from '../core/storage.js';
import {
  addCardMediaOrigins,
  exportCharacterCardV2Json,
  extractOriginsFromText,
  packCharacterCardPng,
  parseCharacterCardJson,
  parseCharacterCardPng,
} from '../core/card-parser.js';
import { changeUserPersona, personaRevision, readUserPersonas } from '../core/user-personas.js';
import {
  convertTavernRegexList,
  fromTavernPreset,
  parseHelperScriptImportJson,
  toTavernPreset,
  toTavernRegex,
} from '../core/tavern-helper-compat.js';
import { parsePresetJson } from '../core/preset-parser.js';
import { parseLorebookJson, scanLorebooks } from '../core/lorebook-engine.js';
import { choiceNumber, parseSceneSkipKind } from '../core/story-input.js';
import {
  StoryLogStore,
  exportSlotAsBundle,
  exportSlotAsMarkdown,
  exportSlotAsSillyTavernJsonl,
  parseImportedSlot,
  resolveStoryKey,
} from '../core/story-log.js';
import {
  applyMvuUpdates,
  computeMvuBlockSignature,
  extractInitVarFromLorebooks,
  extractInitVarFromText,
  mergeInitVarDefaults,
} from '../core/mvu-engine.js';
import { extractMemorySummary, resolveMemoryPluginConfig } from '../core/memory-engine.js';
import {
  BUILTIN_SENSITIVE_WORDS,
  filterSensitiveWordsToBopomofo,
  resolveSensitiveWordFilterConfig,
} from '../core/bopomofo-filter.js';
import {
  buildPromptPaddingBlock,
  resolvePromptPaddingConfig,
} from '../core/prompt-padding.js';
import { closeDanglingCotTags, validateNarrativeHasProse } from '../core/regex-engine.js';
import {
  applyRewriteText,
  compileRewritePlan,
  createBuiltinAntiClicheRewriteDoc,
  createDeterministicRewriteRng,
  normalizeRewriteDocument,
  summarizeRewriteDocument,
} from '../core/rewrite-engine.js';
import {
  buildChronicleSnapshotFromDirector,
  mergeKeyFacts,
  normalizeKeyFacts,
  sanitizeChronicleSpineText,
  validateChronicleFormat,
} from '../core/chronicle-spine.js';
import { rollAutoTurnEvent, rollDice } from '../core/dice-engine.js';
import { CanonShelfStore, formatWorkStyleProfileBlock } from '../core/canon-shelf.js';
import { exportNovelAsEpub, exportNovelAsReaderHtml } from '../core/epub-exporter.js';
import {
  ForgeStore,
  applyCardFieldPatch,
  applyLorebookPatchOps,
  lintForgeStagedPatch,
  listForgeReferenceFiles,
  loadReferenceEntries,
  simulateLorebookTrigger,
  type ForgeReadableEntry,
} from '../core/forge-engine.js';
import {
  fetchMangaVisionModels,
  getMangaIngestJobStatus,
  scanCanonSeriesCharacters,
  scanMangaFolderChapters,
  startMangaIngestJob,
  stopMangaIngestJob,
  testMangaVisionEndpoint,
} from './manga-ingest-runner.js';
import {
  applyCustomEventPoolToDice,
  buildAutoTurnMeta,
  createAutoRunState,
  describeBrakeReason,
  formatNeutralAutoRunReport,
  selectFocusRoleForTurn,
} from '../core/auto-director.js';
import {
  cloneCharacterMatrix,
  expireStaleCharacterVariables,
  extractAndStripCharacterStateUpdates,
  mergeCharacterMatrix,
  normalizePhasedStages,
} from '../core/character-matrix.js';
import {
  createDefaultState,
  resolveDirectorSubagentTypes,
  resolveDirectorWriterModel,
  resolveImBridgeConfig,
  resolveMangaIngestConfig,
  resolvePeriodicAnalyzerConfig,
  resolvePlotPlannerConfig,
  resolveTableDatabaseConfig,
  type AutoBrakeReason,
  type BackgroundTaskStatus,
  type CharacterCard,
  type CharacterNodeState,
  type ImBridgeConfig,
  type Lorebook,
  type Preset,
  type RegexScript,
  type StoryPhasedPlan,
  type TavernConfig,
  type TavernHelperScript,
} from '../core/types.js';
import {
  ImRelayManager,
  buildSanitizedImBridgeStatus,
  dispatchImTurnOutput,
  popNextReadyInboundMessage,
  sendImTestMessage,
} from './im-dispatcher.js';
import { emitImProcessStage, syncImProgressFromTranscript } from './im-progress.js';
import { createEmptyChatAnalysisLorebook } from '../core/analyzer-engine.js';
import {
  buildAnalyzerStatusSnapshot,
  clearPendingAnalyzerQueue,
  commitSubagentAnalysisResult,
  evaluatePostCommitBackgroundWork,
  fetchAnalyzerExternalModels,
  getBackgroundDispatchBudget,
  popAndBuildNextSubagentJob,
  rollbackAnalyzerOutput,
  runManualAnalyzerTasks,
  syncAnalyzerOnHistoryMutation,
} from './analyzer-runner.js';
import {
  applyCustomTemplateToTableDb,
  exportActiveTableDbTemplateJson,
  getTableDatabaseStatusSnapshot,
  mutateStoryTableDbRow,
  runExternalApiPlotPlan,
  runManualTableDbUpdate,
  syncTableDbAfterRollback,
} from './table-db-runner.js';
import { buildTurnDelta, markTurnDeltaDelivered } from './turn-delta.js';
import {
  appendDirectorReceipt,
  ensureDirectorState,
  reconcileDirectorStateOnRollback,
} from '../core/story-director.js';
import { splitIntoInjectChunks } from '../core/prompt-assembler.js';
import { clearAllLeases, computeServedFloorsHash } from '../core/writer-lease.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const APP_URI = 'ui://story-studio/app.html';
const DEFAULT_SESSION_ID = 'default';

const storage = new TavernStorage();
const storyLog = new StoryLogStore(storage.rootDir);
const forgeStore = new ForgeStore(storage.rootDir);
const canonShelf = new CanonShelfStore(storage.rootDir);
const imRelayManager = new ImRelayManager(storage);

let cachedAppHtml: { filePath: string; mtimeMs: number; size: number; html: string } | null = null;

function loadAppHtml(): string {
  const envPath = process.env.TAVERN_APP_HTML;
  const candidates = [
    envPath ? path.resolve(envPath) : null,
    path.resolve(__dirname, '../ui/index.html'),
    path.resolve(__dirname, '../../dist/ui/index.html'),
  ].filter((p): p is string => Boolean(p));

  for (const p of candidates) {
    try {
      const st = fs.statSync(p);
      if (!st.isFile()) continue;
      if (
        cachedAppHtml &&
        cachedAppHtml.filePath === p &&
        cachedAppHtml.mtimeMs === st.mtimeMs &&
        cachedAppHtml.size === st.size
      ) {
        return cachedAppHtml.html;
      }
      const html = fs.readFileSync(p, 'utf8');
      cachedAppHtml = { filePath: p, mtimeMs: st.mtimeMs, size: st.size, html };
      return html;
    } catch {
      continue;
    }
  }
  return '<!doctype html><html><body><h2>TavernInAGY UI not built yet</h2><p>Run <code>npm run build:ui</code>.</p></body></html>';
}

function addValidatedResourceOrigin(rawOrigin: string, origins: Set<string>): void {
  if (!rawOrigin || rawOrigin.includes('..')) return;
  try {
    const u = new URL(rawOrigin);
    if ((u.protocol === 'https:' || u.protocol === 'http:') && u.hostname.includes('.') && !/^\.|\.$/.test(u.hostname)) {
      origins.add(u.origin);
    }
  } catch {
    // skip invalid origin
  }
}

export function collectDynamicResourceDomains(
  customStore?: {
    listCardSummaries?: () => CardSummaryRecord[];
    listCards: () => CharacterCard[];
    listPresets?: () => Preset[];
    listLorebooks?: () => Lorebook[];
    getGlobalRegexScripts?: () => RegexScript[];
    getGlobalHelperScripts?: () => TavernHelperScript[];
  },
): string[] {
  const store = customStore ?? storage;
  // Mainstream, trusted image hosts & public frontend/font CDNs commonly used by ST cards
  const origins = new Set<string>([
    // Global image hosts
    'https://files.catbox.moe',
    'https://litter.catbox.moe',
    'https://catbox.moe',
    'https://i.ibb.co',
    'https://ibb.co',
    'https://i.postimg.cc',
    'https://postimg.cc',
    'https://i.imgur.com',
    'https://imgur.com',
    'https://iili.io',
    'https://cdn.discordapp.com',
    'https://media.discordapp.net',
    'https://telegra.ph',
    'https://i.redd.it',
    'https://preview.redd.it',
    'https://i.pximg.net',
    'https://i.pixiv.re',
    'https://i.pixiv.cat',
    'https://pomf2.lain.la',
    'https://res.cloudinary.com',
    'https://utfs.io',
    'https://files.edgestore.dev',
    // CN / community image hosts
    'https://s2.loli.net',
    'https://s1.ax1x.com',
    'https://s21.ax1x.com',
    'https://z1.ax1x.com',
    'https://s3.bmp.ovh',
    'https://pic.imgdb.cn',
    'https://s1.imagehub.cc',
    'https://img.picui.cn',
    'https://img.picgo.net',
    'https://image.dooo.ng',
    'https://img2.imgtp.com',
    'https://p.sda1.dev',
    'https://i.miji.bid',
    'https://tc.z.wiki',
    'https://pleak.win',
    'https://i0.hdslb.com',
    'https://i1.hdslb.com',
    'https://i2.hdslb.com',
    'https://wx1.sinaimg.cn',
    'https://wx2.sinaimg.cn',
    'https://wx3.sinaimg.cn',
    'https://wx4.sinaimg.cn',
    // Git & public frontend / font CDNs
    'https://raw.githubusercontent.com',
    'https://avatars.githubusercontent.com',
    'https://user-images.githubusercontent.com',
    'https://objects.githubusercontent.com',
    'https://gitgud.io',
    'https://gitee.com',
    'https://cdnjs.cloudflare.com',
    'https://cdn.jsdelivr.net',
    'https://testingcf.jsdelivr.net',
    'https://fastly.jsdelivr.net',
    'https://gcore.jsdelivr.net',
    'https://unpkg.com',
    'https://esm.sh',
    'https://cdn.bootcdn.net',
    'https://cdn.staticfile.org',
    'https://lib.baomitu.com',
    'https://fonts.googleapis.com',
    'https://fonts.gstatic.com',
    'https://fonts.loli.net',
    'https://gstatic.loli.net',
    'https://*.r2.dev',
    'https://*.r2.cloudflarestorage.com',
    'https://*.workers.dev',
    'https://tupian.li',
    'https://esm.run',
    'https://cdn.skypack.dev',
    'https://ga.jspm.io',
    'https://cdn.tailwindcss.com',
    'https://cdn.staticfile.net',
    'https://s4.zstatic.net',
    'https://at.alicdn.com',
    'https://fontsapi.zeoseven.com',
    'https://*.imgckr.com',
    'https://*.xieka.icu',
    'https://*.jurieo.com',
    'blob:',
  ]);
  const useCardSummaries = typeof store.listCardSummaries === 'function';
  const cardSummaries = useCardSummaries ? store.listCardSummaries!() : null;
  const cards = useCardSummaries ? [] : store.listCards();
  const presets = store.listPresets?.() ?? [];
  for (const r of store.getGlobalRegexScripts?.() ?? []) {
    if (r.replaceString) extractOriginsFromText(r.replaceString, origins);
  }
  for (const helper of store.getGlobalHelperScripts?.() ?? []) {
    if (helper.content) extractOriginsFromText(helper.content, origins);
  }
  for (const book of store.listLorebooks?.() ?? []) {
    for (const entry of book.entries ?? []) {
      if (entry.content) extractOriginsFromText(entry.content, origins);
    }
  }
  if (cardSummaries) {
    for (const summary of cardSummaries) {
      for (const o of summary.allResourceOrigins) {
        addValidatedResourceOrigin(o, origins);
      }
    }
  } else {
    for (const card of cards) {
      if (Array.isArray(card.resourceOrigins)) {
        if (card.customExtensions) {
          addCardMediaOrigins(undefined, card.customExtensions, origins);
        }
        for (const o of card.resourceOrigins) {
          addValidatedResourceOrigin(o, origins);
        }
      } else {
        addCardMediaOrigins(card.embeddedLorebook, card.customExtensions, origins);
        for (const r of card.regexScripts ?? []) {
          if (r.replaceString) extractOriginsFromText(r.replaceString, origins);
        }
      }
      for (const helper of card.tavernHelperScripts ?? []) {
        if (helper.content) extractOriginsFromText(helper.content, origins);
      }
    }
  }
  for (const preset of presets) {
    for (const r of preset.regexScripts ?? []) {
      if (r.replaceString) extractOriginsFromText(r.replaceString, origins);
    }
    for (const helper of preset.tavernHelperScripts ?? []) {
      if (helper.content) extractOriginsFromText(helper.content, origins);
    }
  }
  return Array.from(origins);
}

function isHtmlBeautifyRegex(replaceString: string): boolean {
  return /<!doctype|<html|<style|<div|<script/i.test(replaceString);
}

function resolveCardBaseInitVar(
  card: CharacterCard,
  userName: string,
  greetingIndex = 0,
  extraLorebooks: Lorebook[] = [],
): { base: Record<string, unknown>; selectedGreeting: string } {
  const books = [...(card.embeddedLorebook ? [card.embeddedLorebook] : []), ...extraLorebooks];
  const fromBooks = extractInitVarFromLorebooks(books, userName, card.name);
  const allGreetings = [card.firstMessage, ...(card.alternateGreetings ?? [])];
  const clamped = Math.max(0, Math.min(Math.max(0, allGreetings.length - 1), greetingIndex));
  const selectedGreeting = allGreetings[clamped] ?? '';
  const fromGreeting = selectedGreeting ? extractInitVarFromText(selectedGreeting, userName, card.name) : null;
  const base =
    fromBooks && fromGreeting
      ? mergeInitVarDefaults(fromBooks, fromGreeting)
      : (fromBooks ?? fromGreeting ?? {});
  return { base, selectedGreeting };
}

function initCardMvuIfEmpty(
  card: CharacterCard,
  userName: string,
  greetingIndex = 0,
  extraLorebooks: Lorebook[] = [],
): Record<string, unknown> {
  const { base, selectedGreeting } = resolveCardBaseInitVar(card, userName, greetingIndex, extraLorebooks);
  return applyMvuUpdates(base, selectedGreeting, { userName, charName: card.name }).statData;
}

function getActiveStoryKey(config: TavernConfig, conversationId?: string | null): string {
  const ctx = storage.resolveActiveContext(conversationId, config);
  const cardId = ctx.cardId || 'default';
  const slotId = ctx.slotId || 'default';
  return resolveStoryKey(cardId, slotId);
}

function syncSessionToStoryKey(
  config: TavernConfig,
  storyKey: string,
  conversationId?: string | null,
): void {
  const ctx = storage.resolveActiveContext(conversationId, config);
  const targetSessionId = ctx.isWindowBound && conversationId ? conversationId : DEFAULT_SESSION_ID;
  const session = storage.getSession(targetSessionId);
  const turns = storyLog.readTurns(storyKey);
  const lastTurn = turns[turns.length - 1];
  const lastTurnWithStat = [...turns].reverse().find((t) => t.statData && Object.keys(t.statData).length > 0);
  const activeCardId = ctx.cardId;

  if (lastTurnWithStat?.statData) {
    session.statData = lastTurnWithStat.statData;
    if (activeCardId) {
      const card = storage.getCard(activeCardId);
      if (card) {
        const greetingIdx = config.activeGreetingIndices?.[storyKey] ?? 0;
        const activeLorebooks = storage.resolveEffectiveLorebooks(card, config);
        const { base } = resolveCardBaseInitVar(card, config.userName || 'User', greetingIdx, activeLorebooks);
        if (Object.keys(base).some((k) => !(k in (session.statData ?? {})))) {
          session.statData = mergeInitVarDefaults(base, session.statData ?? {});
        }
      }
    }
  } else if (activeCardId) {
    const card = storage.getCard(activeCardId);
    const greetingIdx = config.activeGreetingIndices?.[storyKey] ?? 0;
    const activeLorebooks = storage.resolveEffectiveLorebooks(card, config);
    session.statData = card
      ? initCardMvuIfEmpty(card, config.userName || 'User', greetingIdx, activeLorebooks)
      : {};
  } else {
    session.statData = {};
  }

  if (lastTurn?.statsSnapshot) {
    session.state = {
      ...createDefaultState(),
      location: lastTurn.statsSnapshot.location ?? '',
      timeOfDay: lastTurn.statsSnapshot.timeOfDay ?? '',
      mood: lastTurn.statsSnapshot.mood ?? '',
      outfit: lastTurn.statsSnapshot.outfit ?? '',
      affection: lastTurn.statsSnapshot.affection ?? 0,
    };
  } else {
    session.state = createDefaultState();
  }
  session.latestOptions = lastTurn?.options ?? [];
  storage.saveSession(session);
}

function rollbackStoryDirectorForTurns(
  storyKey: string,
  previousFloorCount: number,
  remainingTurns: ReadonlyArray<import('../core/types.js').StoryTurn>,
  card?: CharacterCard | null,
): void {
  const existingDir = storage.getStoryDirectorState(storyKey);
  const reconciled = reconcileDirectorStateOnRollback(existingDir, previousFloorCount, remainingTurns);
  if (reconciled) {
    storage.saveStoryDirectorState(storyKey, reconciled);
  }
  const resolvedCard = card ?? null;
  syncTableDbAfterRollback(storage, storyKey, remainingTurns, resolvedCard);
  syncAnalyzerOnHistoryMutation(storage, resolvedCard, storyKey, [...remainingTurns]);
}

function resolvePanelConversationId(explicitConvId?: string): string | undefined {
  const trimmed = (explicitConvId ?? '').trim();
  if (trimmed && trimmed !== DEFAULT_SESSION_ID) {
    return trimmed;
  }
  const shared = storage.getSession(DEFAULT_SESSION_ID);
  const recentId = shared.lastRpActivatedConversationId?.trim();
  const recentAt = shared.lastRpActivatedAt ?? 0;
  if (recentId && recentId !== DEFAULT_SESSION_ID && Date.now() - recentAt <= 12 * 60 * 60 * 1000) {
    if (storage.getWindowBinding(recentId)) {
      return recentId;
    }
  }
  return undefined;
}

function resolveLiveActiveTask(session: { activeTask?: BackgroundTaskStatus }): BackgroundTaskStatus | null {
  const t = session.activeTask;
  if (!t) return null;
  const now = Date.now();
  if (t.phase === 'done' && now - t.updatedAt > 12_000) return null;
  if (t.phase !== 'done' && now - t.startedAt > 12 * 60_000) return null;
  let transcriptBytes = t.transcriptBytes;
  if (t.transcriptPath) {
    try {
      transcriptBytes = fs.statSync(t.transcriptPath).size;
    } catch {
      // ignore unreadable or rotated transcript
    }
  }
  return { ...t, transcriptBytes };
}

function touchActiveTaskTool(toolLabel: string, conversationId?: string): void {
  try {
    const config = storage.getConfig();
    const targetConvId = resolvePanelConversationId(conversationId) || DEFAULT_SESSION_ID;
    const activeCtx = storage.resolveActiveContext(targetConvId, config);
    const session =
      activeCtx.isWindowBound && targetConvId !== DEFAULT_SESSION_ID
        ? storage.getSession(targetConvId)
        : storage.getSession(DEFAULT_SESSION_ID);
    if (!session.activeTask || session.activeTask.phase === 'done') return;
    session.activeTask = {
      ...session.activeTask,
      phase: 'tool',
      lastTool: toolLabel,
      toolCalls: (session.activeTask.toolCalls ?? 0) + 1,
      updatedAt: Date.now(),
    };
    storage.saveSession(session);
  } catch {
    // non-fatal
  }
}

function buildBootstrapPayload(opts?: {
  omitAvatars?: boolean;
  slimForPanelOpen?: boolean;
  conversationId?: string;
}) {
  const config = storage.getConfig();
  const effectiveConvId = resolvePanelConversationId(opts?.conversationId);
  const activeCtx = storage.resolveActiveContext(effectiveConvId, config);
  const cardSummaries = storage.listCardSummaries();
  const presets = storage.listPresets();
  const lorebooks = storage.listLorebooks();
  const snapshots = opts?.slimForPanelOpen ? [] : storage.listSnapshots();
  const sessionId = activeCtx.isWindowBound && effectiveConvId ? effectiveConvId : DEFAULT_SESSION_ID;
  const session = storage.getSession(sessionId);
  const cardId = activeCtx.cardId || 'default';
  const activeChatSlot = activeCtx.slotId || 'default';
  const storyKey = resolveStoryKey(cardId, activeChatSlot);
  const storyTurns = opts?.slimForPanelOpen ? [] : storyLog.readTurns(storyKey);
  const chatSlots = activeCtx.cardId
    ? storyLog.listSlots(activeCtx.cardId, activeChatSlot, config.slotLabels)
    : [];

  const effectiveConfig: TavernConfig = activeCtx.isWindowBound
    ? {
        ...config,
        activeCardId: activeCtx.cardId,
        activePresetId: activeCtx.presetId,
        activeChatSlots: {
          ...(config.activeChatSlots ?? {}),
          ...(activeCtx.cardId ? { [activeCtx.cardId]: activeChatSlot } : {}),
        },
      }
    : config;

  let activeCardObj = activeCtx.cardId ? storage.getCard(activeCtx.cardId) ?? undefined : undefined;
  if (!activeCardObj && activeCtx.cardId && cardSummaries.some((s) => s.id === activeCtx.cardId)) {
    activeCardObj = storage.listCards().find((c) => c.id === activeCtx.cardId);
  }
  const activePresetObj = activeCtx.presetId ? presets.find((p) => p.id === activeCtx.presetId) : undefined;
  const activeDisplayRegexScripts = opts?.omitAvatars
    ? undefined
    : [
        ...storage.getGlobalRegexScripts(),
        ...(activePresetObj?.regexScripts ?? []),
        ...(activeCardObj?.regexScripts ?? []),
      ].filter((r) => !r.disabled && (r.markdownOnly || !r.promptOnly));

  const directorStateForBootstrap = activeCtx.cardId
    ? storage.getStoryDirectorState(storyKey)
    : null;
  const resolvedActiveCard = activeCardObj;
  return {
    config: effectiveConfig,
    boundConversationId: effectiveConvId ?? null,
    activeStoryKey: storyKey,
    activeWindowBinding: activeCtx.binding,
    windowBindings: storage.listWindowBindings(),
    cards: cardSummaries.map((summary) => {
      if (!resolvedActiveCard || summary.id !== resolvedActiveCard.id) {
        return {
          id: summary.id,
          name: summary.name,
          description: '',
          personality: '',
          scenario: summary.scenarioPreview,
          firstMessage: '',
          allGreetings: undefined,
          activeGreetingIndex: 0,
          tags: summary.tags,
          charData: undefined,
          avatarDataUrl: undefined,
          avatarSize: summary.avatarSize,
          hasEmbeddedLorebook: summary.hasEmbeddedLorebook,
          embeddedLorebookName: summary.embeddedLorebookName,
          embeddedLorebookCount: summary.embeddedLorebookCount,
          lockLorebooks: summary.lockLorebooks,
          boundLorebookIds: summary.boundLorebookIds,
          embeddedLorebookEntries: undefined,
          hasFrontendHtml: summary.hasFrontendHtml,
          hasHelperScripts: summary.hasHelperScripts,
          regexScripts: undefined,
          helperScripts: undefined,
          importedAt: summary.importedAt,
        };
      }
      const c = resolvedActiveCard;
      const avatarSize = c.avatarDataUrl?.length ?? 0;
      const avatarDataUrl =
        !opts?.omitAvatars && avatarSize > 0 && avatarSize <= CARD_AVATAR_RESPONSE_BUDGET
          ? c.avatarDataUrl
          : undefined;
      const allGreetings = [c.firstMessage, ...(c.alternateGreetings ?? [])];
      const rawGreetingIdx = config.activeGreetingIndices?.[storyKey] ?? 0;
      const activeGreetingIndex = Math.max(0, Math.min(allGreetings.length - 1, rawGreetingIdx));
      return {
        id: c.id,
        name: c.name,
        description: '',
        personality: '',
        scenario: c.scenario.slice(0, 120),
        firstMessage: c.firstMessage,
        allGreetings,
        activeGreetingIndex,
        tags: c.tags,
        charData: {
          name: c.name,
          description: c.description,
          personality: c.personality,
          scenario: c.scenario,
          first_mes: c.firstMessage,
          tags: c.tags,
        },
        avatarDataUrl,
        avatarSize,
        hasEmbeddedLorebook: Boolean(c.embeddedLorebook),
        embeddedLorebookName: c.embeddedLorebook?.name,
        embeddedLorebookCount: c.embeddedLorebook?.entries.length ?? 0,
        lockLorebooks: Boolean(c.lockLorebooks),
        boundLorebookIds: c.boundLorebookIds ?? [],
        embeddedLorebookEntries: (c.embeddedLorebook?.entries ?? []).map((e) => ({
          uid: e.uid,
          comment: e.comment,
          keys: e.keys,
          constant: e.constant,
          enabled: e.enabled,
          order: e.order,
        })),
        hasFrontendHtml: Boolean(
          c.regexScripts?.some((r) => !r.disabled && isHtmlBeautifyRegex(r.replaceString)),
        ),
        hasHelperScripts: Boolean(c.tavernHelperScripts?.some((s) => s.enabled)),
        regexScripts: (c.regexScripts ?? []).map((r, idx) => ({
          index: idx,
          scriptName: r.scriptName,
          disabled: r.disabled,
          placement: r.placement,
          markdownOnly: Boolean(r.markdownOnly),
          promptOnly: Boolean(r.promptOnly),
          minDepth: r.minDepth ?? null,
          maxDepth: r.maxDepth ?? null,
        })),
        helperScripts: (c.tavernHelperScripts ?? []).map((s, idx) => ({
          index: idx,
          name: s.name,
          enabled: s.enabled,
          charLength: s.content.length,
        })),
        importedAt: c.importedAt,
      };
    }),
    presets: presets.map((p) => ({
      id: p.id,
      name: p.name,
      regexCount: p.regexScripts.length,
      samplingMeta: p.samplingMeta,
      prompts: p.prompts.map((item) => {
        // Estimate realistic post-macro length for prompts containing huge {{random::...}} tables
        const hasRandom = item.content.includes('{{random::');
        const effectiveChars = hasRandom
          ? Math.max(100, Math.round(item.content.length / 80))
          : item.content.length;
        return {
          identifier: item.identifier,
          name: item.name,
          role: item.role,
          enabled: item.enabled,
          marker: item.marker,
          isSectionHeader: item.isSectionHeader,
          charLength: effectiveChars,
        };
      }),
      regexScripts: p.regexScripts.map((r, idx) => ({
        index: idx,
        scriptName: r.scriptName,
        disabled: r.disabled,
        placement: r.placement,
        markdownOnly: Boolean(r.markdownOnly),
        promptOnly: Boolean(r.promptOnly),
        minDepth: r.minDepth ?? null,
        maxDepth: r.maxDepth ?? null,
      })),
      helperScripts: (p.tavernHelperScripts ?? []).map((s, idx) => ({
        index: idx,
        name: s.name,
        enabled: s.enabled,
        charLength: s.content.length,
      })),
      importedAt: p.importedAt,
    })),
    activeDisplayRegexScripts,
    lorebooks: lorebooks.map((b) => ({
      id: b.id,
      name: b.name,
      entryCount: b.entries.length,
      constantCount: b.entries.filter((e) => e.constant && e.enabled).length,
      scanDepth: b.scanDepth,
      tokenBudget: b.tokenBudget,
      importedAt: b.importedAt,
    })),
    snapshots,
    sessionState: session.state,
    statData: session.statData ?? {},
    latestOptions: session.latestOptions,
    autoRun: session.autoRun ?? null,
    directorChat: (session.directorChat ?? []).slice(-40),
    directorToneTags: session.directorToneTags ?? [],
    customEventPool: session.customEventPool ?? [],
    forgeChat: (session.forgeChat ?? []).slice(-40),
    pendingForgePatch: session.pendingForgePatch ?? null,
    forgeSelectedRefs: session.forgeSelectedRefs ?? [],
    globalHelperScripts: storage.getGlobalHelperScripts().map((s, idx) => ({
      id: s.id || `global-helper-${idx}`,
      index: idx,
      name: s.name || `全局助手 ${idx + 1}`,
      enabled: Boolean(s.enabled),
      contentHash: crypto.createHash('sha1').update(s.content || '').digest('hex').slice(0, 10),
    })),
    analyzerStatus: buildAnalyzerStatusSnapshot(storage),
    ...(opts?.slimForPanelOpen
      ? {}
      : { tableDbStatus: getTableDatabaseStatusSnapshot(storage, { skipDiskIfDisabled: true }) }),
    activeTask: resolveLiveActiveTask(session),
    canonSeries: opts?.slimForPanelOpen
      ? []
      : canonShelf.listSeries().map((cs) => ({
          seriesId: cs.seriesId,
          title: cs.title,
          styleProfile: cs.styleProfile ?? null,
          notesCount: cs.notes.length,
          volumes: cs.volumes.map((v) => ({
            volumeId: v.volumeId,
            volumeIndex: v.volumeIndex,
            title: v.title,
            totalChars: v.totalChars,
            chapterCount: v.chapterCount,
            volumeSummary: v.volumeSummary ?? '',
            chapters: v.chapters.map((c) => ({
              index: c.index,
              title: c.title,
              charCount: c.charCount,
              detectedCharacters: c.detectedCharacters,
              hasSummary: Boolean(c.summary),
            })),
          })),
        })),
    activeCardDetail:
      !opts?.slimForPanelOpen && activeCardObj
        ? {
            id: activeCardObj.id,
            name: activeCardObj.name,
            description: activeCardObj.description ?? '',
            personality: activeCardObj.personality ?? '',
            scenario: activeCardObj.scenario ?? '',
            firstMessage: activeCardObj.firstMessage ?? '',
            alternateGreetings: activeCardObj.alternateGreetings ?? [],
            systemPrompt: activeCardObj.systemPrompt ?? '',
            postHistoryInstructions: activeCardObj.postHistoryInstructions ?? '',
          }
        : null,
    storyTurns: storyTurns
      .slice(-200)
      .map(
        ({
          statData: _omitStat,
          characterMatrixSnapshot: _omitMatrix,
          previousCharacterMatrixSnapshot: _omitPrevMatrix,
          chronicleSnapshot: _omitChron,
          previousChronicleSnapshot: _omitPrevChron,
          ...slimTurn
        }) => slimTurn,
      ),
    pendingSwipe: opts?.slimForPanelOpen ? undefined : storyLog.pendingSwipe(storyKey, storyTurns),
    chatSlots,
    activeChatSlot,
    characterMatrix: directorStateForBootstrap?.characterMatrix ?? [],
    matrixGreetingStale: Boolean(
      storyTurns.length === 0 &&
        directorStateForBootstrap?.characterMatrix?.length &&
        directorStateForBootstrap.matrixGreetingIndex !== undefined &&
        directorStateForBootstrap.matrixGreetingIndex !==
          (config.activeGreetingIndices?.[storyKey] ?? 0),
    ),
    phasedPlan: directorStateForBootstrap?.phasedPlan ?? null,
    activeDirectorDirective: directorStateForBootstrap?.directive ?? null,
    chronicleSpine: directorStateForBootstrap
      ? buildChronicleSnapshotFromDirector(directorStateForBootstrap) ?? null
      : null,
    rewriteSummary: opts?.slimForPanelOpen
      ? undefined
      : summarizeRewriteDocument(storage.getRewriteDocument(), effectiveConfig.rewriteEngine?.activePreset),
    imBridgeStatus: buildSanitizedImBridgeStatus(storage),
    dataDir: storage.rootDir,
  };
}

export const server = new McpServer({
  name: 'tavern-in-agy',
  version: '0.8.3',
});

// UI Resource (SEP-1865 MCP App) with dynamic image-host CSP resourceDomains
server.resource(
  'tavern-app',
  APP_URI,
  {
    description: 'TavernInAGY interactive Roleplay console',
    mimeType: 'text/html;profile=mcp-app',
    _meta: {
      ui: {
        prefersBorder: false,
        csp: {
          resourceDomains: collectDynamicResourceDomains(),
          connectDomains: collectDynamicResourceDomains().filter((d) => d.startsWith('https://')),
        },
      },
    },
  } as Record<string, unknown>,
  async () => ({
    contents: [
      {
        uri: APP_URI,
        mimeType: 'text/html;profile=mcp-app',
        text: loadAppHtml(),
        _meta: {
          ui: {
            prefersBorder: false,
            csp: {
              resourceDomains: collectDynamicResourceDomains(),
            },
          },
        },
      },
    ],
  }),
);

// Side-pane & Global Entrypoint Tool
server.registerTool(
  'story_open_panel',
  {
    title: 'TavernInAGY',
    description: 'Open the TavernInAGY Roleplay console in the side pane.',
    inputSchema: {
      conversationId: z.string().optional(),
    },
    _meta: {
      ui: { resourceUri: APP_URI },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'TavernInAGY' },
          { type: 'global', title: 'TavernInAGY' },
        ],
      },
    },
  },
  async (args) => {
    const shared = storage.getSession(DEFAULT_SESSION_ID);
    const recentRpConvId =
      shared.lastRpActivatedConversationId &&
      Date.now() - (shared.lastRpActivatedAt ?? 0) <= 60_000
        ? shared.lastRpActivatedConversationId
        : undefined;
    const convId =
      (args?.conversationId && args.conversationId.trim()) ||
      recentRpConvId ||
      undefined;
    const cfg = storage.getConfig();
    if (convId && convId !== DEFAULT_SESSION_ID) {
      const winSession = storage.getSession(convId);
      // STRICT ISOLATION: merely opening or auto-restoring the side pane in another workspace/chat
      // MUST NEVER silently bind that conversation or turn on `rpModeActive`.
      // Only conversations explicitly activated via `/rp` (winSession.rpModeActive === true) get bound.
      if (winSession.rpModeActive === true) {
        if (!storage.getWindowBinding(convId) && cfg.activeCardId) {
          storage.setWindowBinding(convId, {
            cardId: cfg.activeCardId,
            slotId: cfg.activeChatSlots?.[cfg.activeCardId] || 'default',
          });
        }
        const nextCfg = storage.getConfig();
        const ctx = storage.resolveActiveContext(convId, nextCfg);
        if (ctx.cardId) {
          if (Object.keys(winSession.statData ?? {}).length === 0 && !winSession.state.location) {
            syncSessionToStoryKey(nextCfg, resolveStoryKey(ctx.cardId, ctx.slotId), convId);
          }
        }
      }
    }
    const payload = buildBootstrapPayload({
      omitAvatars: true,
      slimForPanelOpen: true,
      conversationId: convId,
    });
    const activeCard = payload.cards.find((c) => c.id === payload.config.activeCardId);
    const activePreset = payload.presets.find((p) => p.id === payload.config.activePresetId);
    return {
      content: [
        {
          type: 'text',
          text: `TavernInAGY panel opened. Active card: ${activeCard?.name ?? 'None'}, Active preset: ${activePreset?.name ?? 'None'}, Lorebooks: ${payload.config.activeLorebookIds.length}.`,
        },
      ],
      structuredContent: payload,
    };
  },
);

// --- Model-Visible RP Engine Tools ---

server.registerTool(
  'story_commit_turn',
  {
    title: 'Commit RP Turn & Refresh MVU Panel',
    description:
      'Primary single-delivery channel for TavernInAGY RP turns. Pass the complete turn output (including all preset/card CoT, option tags, MVU <update> blocks, <StatusPlaceHolderImpl/>, and story prose) in `narrative` so the side-pane renderer applies preset & card display regexes faithfully, persists the JSONL floor, and applies MVU updates. Do not duplicate story prose in the main chat reply—reply with only a 1-line status index after calling this tool.',
    inputSchema: {
      conversationId: z.string().nullish(),
      userMessage: z.string().nullish(),
      narrative: z.string(),
      thought: z.string().nullish(),
      location: z.string().nullish(),
      timeOfDay: z.string().nullish(),
      mood: z.string().nullish(),
      outfit: z.string().nullish(),
      affection: z.union([z.number(), z.string()]).nullish(),
      affectionDelta: z.union([z.number(), z.string()]).nullish(),
      inventory: z.array(z.union([z.string(), z.number()])).nullish(),
      activeGoals: z.array(z.union([z.string(), z.number()])).nullish(),
      summary: z.string().nullish(),
      plotAdvance: z.string().nullish(),
      customFields: z.record(z.unknown()).nullish(),
      options: z
        .array(
          z.union([
            z.string(),
            z.object({
              label: z.string().nullish(),
              category: z.string().nullish(),
              text: z.string().nullish(),
            }),
          ]),
        )
        .nullish(),
      focusRole: z.string().nullish(),
      neutralBrief: z.string().nullish(),
      brakeSignal: z
        .enum(['none', 'goal_reached', 'major_choice', 'critical_dice', 'redline', 'stage_checkpoint'])
        .nullish(),
      characterUpdates: z
        .array(
          z.object({
            name: z.string().min(1),
            roleTag: z.string().optional(),
            aliases: z.array(z.string()).optional(),
            physicalState: z.string().optional(),
            longTermPursuit: z.string().optional(),
            shortTermGoal: z.string().optional(),
            immediateWorryAndGrudge: z.string().optional(),
            dailyNeedsAndCircle: z.string().optional(),
            knowledgeAndBlindSpots: z.string().optional(),
            relationalStance: z.string().optional(),
            arcTension: z.string().optional(),
            unexpectedVariable: z.string().optional(),
          }),
        )
        .nullish(),
      rewriteTurnId: z.string().nullish(),
      rewriteNote: z.string().nullish(),
    },
    _meta: {
      ui: { resourceUri: APP_URI },
    },
  },
  async (args) => {
    const config = storage.getConfig();
    const targetConvId =
      (args.conversationId && args.conversationId.trim()) ||
      DEFAULT_SESSION_ID;
    const activeCtx = storage.resolveActiveContext(targetConvId, config);
    const session =
      activeCtx.isWindowBound && targetConvId !== DEFAULT_SESSION_ID
        ? storage.getSession(targetConvId)
        : storage.getSession(DEFAULT_SESSION_ID);

    // If the user explicitly cancelled the in-flight turn or stopped Auto-Director from the side pane,
    // reject this late write cleanly so cancelled prose never pollutes the story log or MVU state.
    if (session.turnCancelledAt) {
      session.turnCancelledAt = undefined;
      session.pendingAutoTurnMeta = undefined;
      storage.saveSession(session);
      return {
        content: [
          {
            type: 'text',
            text: '🚫 本轮已由用户在侧边栏取消，未写入剧情与状态；请立即结束当前回复，不要继续推进。',
          },
        ],
        structuredContent: { ok: false, cancelled: true },
      };
    }

    // Reject CoT-only or truncated unclosed-<think_nya> commits so broken floors never pollute the story log!
    const proseCheck = validateNarrativeHasProse(args.narrative);
    if (!proseCheck.ok) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text:
              `❌ 拒绝写入本楼：${proseCheck.reason}。未写入存档、未推进轮次。\n` +
              `请立即精简思维链（控制在 300 字以内并务必闭合 </think_nya>），然后把完整的故事正文（含状态栏/选项等预设要求）重新调用 story_commit_turn 提交！`,
          },
        ],
        structuredContent: {
          ok: false,
          rejected: 'COT_ONLY_NO_PROSE',
          proseChars: proseCheck.proseChars,
          unclosedCot: proseCheck.unclosedCot,
        },
      };
    }

    const st = session.state;

    const toNum = (v: number | string | null | undefined): number | undefined => {
      if (v === null || v === undefined || v === '') return undefined;
      const n = typeof v === 'number' ? v : Number(v);
      return Number.isFinite(n) ? n : undefined;
    };

    if (args.location != null) st.location = args.location;
    if (args.timeOfDay != null) st.timeOfDay = args.timeOfDay;
    if (args.mood != null) st.mood = args.mood;
    if (args.outfit != null) st.outfit = args.outfit;
    const affectionNum = toNum(args.affection);
    if (affectionNum !== undefined) st.affection = affectionNum;
    const deltaNum = toNum(args.affectionDelta);
    if (deltaNum !== undefined) st.affection += deltaNum;
    if (args.inventory != null) st.inventory = args.inventory.map(String);
    if (args.activeGoals != null) st.activeGoals = args.activeGoals.map(String);
    if (args.summary != null) st.summary = args.summary;
    if (args.customFields != null) {
      const normalizedCustom: Record<string, string> = {};
      for (const [k, v] of Object.entries(args.customFields)) {
        if (v !== null && v !== undefined) {
          normalizedCustom[k] = typeof v === 'string' ? v : JSON.stringify(v);
        }
      }
      st.customFields = { ...st.customFields, ...normalizedCustom };
    }
    st.updatedAt = new Date().toISOString();

    // Close any dangling CoT tags before MVU/memory extraction so mentions inside CoT never bridge across prose
    const healedNarrativeInput = closeDanglingCotTags(args.narrative);
    // Apply generic MVU JSONPatch / _.set / _.add / _.insert / _.remove updates if present in narrative
    const activeCardForMvu = activeCtx.cardId ? storage.getCard(activeCtx.cardId) : null;
    const mvuRes = applyMvuUpdates(session.statData ?? {}, healedNarrativeInput, {
      userName: config.userName || 'User',
      charName: activeCardForMvu?.name,
    });
    session.statData = mvuRes.statData;
    session.lastCommittedMvuSignature = `${activeCardForMvu?.id ?? 'none'}#${
      activeCtx.slotId || config.activeChatSlots?.[activeCtx.cardId ?? ''] || 'default'
    }|${computeMvuBlockSignature(healedNarrativeInput)}`;

    const normalizedOptions = (args.options ?? [])
      .map((o, idx) => {
        if (typeof o === 'string') {
          return { label: `选项 ${idx + 1}`, category: '行动', text: o };
        }
        const text = (o.text ?? o.label ?? '').trim();
        const label = (o.label ?? o.category ?? `选项 ${idx + 1}`).trim();
        return { label, category: (o.category ?? label).trim(), text };
      })
      .filter((o) => o.text.length > 0);
    const rawStagedUserInput = session.lastUserInputForCommit?.trim();
    const preserveCompactTrigger =
      Boolean(rawStagedUserInput) &&
      (Boolean(choiceNumber(rawStagedUserInput!)) || Boolean(parseSceneSkipKind(rawStagedUserInput!)));
    const resolvedUserMessage =
      (preserveCompactTrigger ? rawStagedUserInput : undefined) ||
      (args.userMessage && args.userMessage.trim()) ||
      rawStagedUserInput ||
      undefined;
    session.lastUserInputForCommit = undefined;
    session.latestOptions = normalizedOptions;
    session.directorTurnState = 'committed';
    session.directorCommittedAt = Date.now();
    session.activeTask = {
      kind: session.activeTask?.kind ?? 'writer',
      phase: 'done',
      label: '✓ 已落盘',
      startedAt: session.activeTask?.startedAt ?? Date.now(),
      updatedAt: Date.now(),
      toolCalls: session.activeTask?.toolCalls,
      committedChars: (args.narrative || '').trim().length,
    };
    storage.saveSession(session);

    const pendingAutoMeta = session.pendingAutoTurnMeta;
    session.pendingAutoTurnMeta = undefined;

    const storyKey = getActiveStoryKey(config, targetConvId);
    const cleanedNarrative = mvuRes.cleanedText || healedNarrativeInput;
    const extractedMem = extractMemorySummary(cleanedNarrative);
    const afterMemNarrative =
      extractedMem.matchedTag === 'memory_summary' ? extractedMem.strippedText : cleanedNarrative;
    const { strippedText: rawPersistedNarrative, updates: tagCharUpdates } =
      extractAndStripCharacterStateUpdates(afterMemNarrative);
    // Post-strip invariant: never allow metadata stripping to accidentally destroy validated story prose
    let persistedNarrative = validateNarrativeHasProse(rawPersistedNarrative).ok
      ? rawPersistedNarrative
      : afterMemNarrative;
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
    const resolvedMemorySummary =
      extractedMem.summary ||
      (args.summary && args.summary.trim()) ||
      undefined;

    const resolvedFocusRole =
      (args.focusRole && args.focusRole.trim()) || pendingAutoMeta?.focusRole || undefined;
    const resolvedNeutralBrief =
      (args.neutralBrief && args.neutralBrief.trim()) || undefined;
    const rawBrake: AutoBrakeReason = args.brakeSignal ?? 'none';

    let computedBrake: AutoBrakeReason = rawBrake;
    if (
      pendingAutoMeta?.diceEvent?.triggersBrake &&
      (computedBrake === 'none' || !computedBrake)
    ) {
      computedBrake = 'critical_dice';
    }

    if (args.rewriteTurnId && args.rewriteTurnId.trim()) {
      const targetRwId = args.rewriteTurnId.trim();
      const turnsBeforeRw = storyLog.readTurns(storyKey);
      const targetTurnBefore = turnsBeforeRw.find((t) => t.turnId === targetRwId);
      const combinedRwUpdates = [...tagCharUpdates, ...(args.characterUpdates ?? [])];
      const existingDirForRw = storage.getStoryDirectorState(storyKey);
      const baseMatrixForRw =
        targetTurnBefore?.characterMatrixSnapshot ?? existingDirForRw?.characterMatrix;
      const nextRwMatrixSnapshot: CharacterNodeState[] | undefined =
        combinedRwUpdates.length > 0
          ? mergeCharacterMatrix(baseMatrixForRw, combinedRwUpdates, targetTurnBefore?.index)
          : undefined;

      const nextRwChronSnapshot = buildChronicleSnapshotFromDirector(existingDirForRw);

      const rewritten = storyLog.rewriteTurnWithBackup(
        storyKey,
        targetRwId,
        persistedNarrative,
        args.rewriteNote ?? undefined,
        nextRwMatrixSnapshot,
        nextRwChronSnapshot,
      );
      if (!rewritten) {
        return {
          content: [{ type: 'text', text: `未找到待重写的楼层 ${args.rewriteTurnId}` }],
          isError: true,
        };
      }
      let latestRwDirState = existingDirForRw;
      if (
        nextRwMatrixSnapshot &&
        (rewritten.index === turnsBeforeRw.length || !existingDirForRw?.characterMatrix?.length)
      ) {
        const dirBase = ensureDirectorState(existingDirForRw, turnsBeforeRw.length);
        if (dirBase.initialCharacterMatrix === undefined) {
          dirBase.initialCharacterMatrix =
            cloneCharacterMatrix(existingDirForRw?.characterMatrix ?? []) ?? [];
        }
        dirBase.characterMatrix = cloneCharacterMatrix(nextRwMatrixSnapshot);
        dirBase.updatedAt = new Date().toISOString();
        latestRwDirState = storage.saveStoryDirectorState(storyKey, dirBase);
      }
      return {
        content: [
          {
            type: 'text',
            text: `✦ 第 #${rewritten.index} 章/楼已按批注原地重写并保存旧版备份（字数：${persistedNarrative.length}）。`,
          },
        ],
        structuredContent: {
          delta: true,
          conversationId: targetConvId !== DEFAULT_SESSION_ID ? targetConvId : undefined,
          cardId: activeCtx.cardId ?? undefined,
          storyKey,
          committedTurn: (() => {
            const {
              statData: _omit,
              characterMatrixSnapshot: _omitM,
              previousCharacterMatrixSnapshot: _omitPM,
              chronicleSnapshot: _omitCS,
              previousChronicleSnapshot: _omitPCS,
              ...slim
            } = rewritten;
            return slim;
          })(),
          sessionState: session.state,
          statData: session.statData ?? {},
          latestOptions: session.latestOptions,
          autoRun: session.autoRun ?? null,
          ...(latestRwDirState?.characterMatrix ? { characterMatrix: latestRwDirState.characterMatrix } : {}),
        },
      };
    }

    const activeDirForTurn = storage.getStoryDirectorState(storyKey);
    const chronSnapForTurn = buildChronicleSnapshotFromDirector(activeDirForTurn);
    const resolvedFloorDirective =
      pendingAutoMeta?.beatInstruction?.trim() ||
      session.pendingPlotPlan?.planText?.trim() ||
      activeDirForTurn?.directive?.trim() ||
      undefined;

    const turn = storyLog.appendTurn(storyKey, {
      userMessage: resolvedUserMessage,
      narrative: persistedNarrative,
      thought: args.thought ?? undefined,
      memorySummary: resolvedMemorySummary,
      ...(resolvedFloorDirective ? { directorDirective: resolvedFloorDirective } : {}),
      ...(chronSnapForTurn ? { chronicleSnapshot: chronSnapForTurn } : {}),
      statsSnapshot: {
        location: st.location,
        timeOfDay: st.timeOfDay,
        mood: st.mood,
        outfit: st.outfit,
        affection: st.affection,
      },
      statData: session.statData,
      options: normalizedOptions.length > 0 ? normalizedOptions : undefined,
      isAutoTurn: pendingAutoMeta ? true : undefined,
      autoRunId: pendingAutoMeta?.runId,
      focusRole: resolvedFocusRole,
      isNarratorTurn: pendingAutoMeta?.isNarratorTurn,
      diceEvent: pendingAutoMeta?.diceEvent,
      neutralBrief: resolvedNeutralBrief,
      brakeReason: computedBrake !== 'none' ? computedBrake : undefined,
      stageIndex: pendingAutoMeta?.stageIndex,
      stageTitle: pendingAutoMeta?.stageTitle,
    });

    // Update Auto-Director run progression & evaluate brake condition
    let autoRunBrakeLine = '';
    const isPhasedStageRun = Boolean(session.autoRun?.stageId || session.autoRun?.stageIndex);
    if (pendingAutoMeta && session.autoRun && session.autoRun.runId === pendingAutoMeta.runId) {
      const run = session.autoRun;
      run.completedTurns += 1;
      run.lastCommittedAt = Date.now();
      run.retryCountForCurrentTurn = 0;
      run.updatedAt = new Date().toISOString();

      let effectiveBrake: AutoBrakeReason = computedBrake;
      if (effectiveBrake === 'goal_reached' && !run.stopOnGoal) {
        effectiveBrake = 'none';
      }
      if (effectiveBrake === 'critical_dice' && !run.stopOnCriticalDice) {
        effectiveBrake = 'none';
      }
      if (effectiveBrake === 'none' && run.completedTurns >= run.maxTurns) {
        effectiveBrake = isPhasedStageRun ? 'stage_checkpoint' : 'max_turns';
      }
      if (
        effectiveBrake === 'none' &&
        run.turnMode === 'fixed' &&
        run.completedTurns >= run.plannedTurns
      ) {
        effectiveBrake = isPhasedStageRun ? 'stage_checkpoint' : 'max_turns';
      }

      const proseCharCount = persistedNarrative
        .replace(/<[^>]+>/g, '')
        .replace(/\s+/g, '')
        .length;

      run.turnSummaries.push({
        turnIndex: pendingAutoMeta.turnIndex,
        floorNumber: turn.index,
        focusRole: resolvedFocusRole || pendingAutoMeta.focusRole,
        isNarratorTurn: pendingAutoMeta.isNarratorTurn,
        charCount: proseCharCount,
        diceRoll: pendingAutoMeta.diceEvent?.roll,
        diceTier: pendingAutoMeta.diceEvent?.tier,
        diceLabel: pendingAutoMeta.diceEvent?.label,
        neutralBrief: resolvedNeutralBrief,
        brakeReason: effectiveBrake !== 'none' ? effectiveBrake : undefined,
      });

      if (effectiveBrake !== 'none') {
        run.status = 'paused';
        run.brakeReason = effectiveBrake;
        autoRunBrakeLine = ` [AUTO-RUN BRAKE: ${effectiveBrake} (${describeBrakeReason(effectiveBrake)})]`;
      } else {
        autoRunBrakeLine = ` [AUTO-RUN CONTINUE: ${run.completedTurns}/${run.plannedTurns}, cap ${run.maxTurns}]`;
      }
      storage.saveSession(session);
    }

    // Update turn counter, writer lease bookkeeping, and optional story director receipt
    const allTurnsAfterCommit = storyLog.readTurns(storyKey);
    session.turnCount = allTurnsAfterCommit.length;
    if (session.writerLease && !pendingAutoMeta) {
      session.writerLease.turnsServed = (session.writerLease.turnsServed ?? 0) + 1;
      session.writerLease.servedFloor = turn.index;
      session.writerLease.servedFloorsHash = computeServedFloorsHash(allTurnsAfterCommit, turn.index);
      session.writerLease.lastUsedAt = Date.now();
      session.writerLease.pendingReuseTurnId = undefined;
      session.writerLease.pendingReuseFloorCount = undefined;
    }
    storage.saveSession(session);

    const plotAdvanceNote = typeof args.plotAdvance === 'string' ? args.plotAdvance.trim() : '';
    if (plotAdvanceNote) {
      const existingDirector = storage.getStoryDirectorState(storyKey);
      if (existingDirector || resolvePlotPlannerConfig(config.plotPlanner).enabled) {
        storage.saveStoryDirectorState(
          storyKey,
          appendDirectorReceipt(ensureDirectorState(existingDirector, turn.index), {
            floor: turn.index,
            note: plotAdvanceNote,
          }),
        );
      }
    }

    let pendingAnalysisTag = '';
    if (!pendingAutoMeta) {
      const activeCardForBg = activeCtx.cardId ? storage.getCard(activeCtx.cardId) : null;
      const analyzerEval = evaluatePostCommitBackgroundWork(storage, {
        card: activeCardForBg,
        storyKey,
        turns: allTurnsAfterCommit,
      });
      const backgroundPending =
        analyzerEval.queuedCount > 0 && analyzerEval.tableDbCount + analyzerEval.rubyCount > 0
          ? { tableDb: analyzerEval.tableDbCount, ruby: analyzerEval.rubyCount }
          : undefined;
      const globalSharedForIm = targetConvId === DEFAULT_SESSION_ID ? session : storage.getSession(DEFAULT_SESSION_ID);
      const turnSource = session.lastTurnSource ?? globalSharedForIm.lastTurnSource ?? 'ui';
      const turnImTarget = session.lastTurnImTarget ?? globalSharedForIm.lastTurnImTarget;
      if (session.lastTurnSource || session.lastTurnImTarget) {
        session.lastTurnSource = undefined;
        session.lastTurnImTarget = undefined;
        storage.saveSession(session);
      }
      if (targetConvId !== DEFAULT_SESSION_ID && (globalSharedForIm.lastTurnSource || globalSharedForIm.lastTurnImTarget)) {
        globalSharedForIm.lastTurnSource = undefined;
        globalSharedForIm.lastTurnImTarget = undefined;
        storage.saveSession(globalSharedForIm);
      }
      void dispatchImTurnOutput(storage, {
        turn,
        charName: activeCardForBg?.name,
        userName: config.userName,
        avatarDataUrl: activeCardForBg?.avatarDataUrl,
        turnSource,
        turnImTarget,
        ...(backgroundPending ? { backgroundPending } : {}),
      }).catch(() => undefined);

      const { analyzerType } = resolveDirectorSubagentTypes(config.directorSubagentType);
      if (analyzerEval.queuedCount > 0 && analyzerEval.subagentModel) {
        pendingAnalysisTag = ` [PENDING_ANALYSIS:${analyzerEval.queuedCount} model=${analyzerEval.subagentModel} type=${analyzerType}]`;
      }
    }

    // Settle 6-layer Character Node Matrix updates & Phased Stage progress on StoryDirectorState
    const combinedCharUpdates = [...tagCharUpdates, ...(args.characterUpdates ?? [])];
    if (
      pendingAutoMeta?.diceEvent &&
      pendingAutoMeta.diceEvent.tier !== 'normal' &&
      resolvedFocusRole &&
      resolvedFocusRole !== '旁白/环境' &&
      !combinedCharUpdates.some((u) => u.name.trim() === resolvedFocusRole && u.unexpectedVariable)
    ) {
      combinedCharUpdates.push({
        name: resolvedFocusRole,
        unexpectedVariable: `[#${turn.index} 🎲${pendingAutoMeta.diceEvent.roll}] ${pendingAutoMeta.diceEvent.label}`,
      });
    }

    let latestDirectorState = storage.getStoryDirectorState(storyKey);
    const expiredCheck =
      combinedCharUpdates.length === 0 && latestDirectorState?.characterMatrix?.length
        ? expireStaleCharacterVariables(latestDirectorState.characterMatrix, turn.index)
        : null;
    if (combinedCharUpdates.length > 0 || expiredCheck?.expiredAny || (isPhasedStageRun && session.autoRun)) {
      const dirBase = ensureDirectorState(latestDirectorState, allTurnsAfterCommit.length);
      if (dirBase.initialCharacterMatrix === undefined) {
        dirBase.initialCharacterMatrix = cloneCharacterMatrix(dirBase.characterMatrix ?? []) ?? [];
      }
      if (combinedCharUpdates.length > 0) {
        dirBase.characterMatrix = mergeCharacterMatrix(dirBase.characterMatrix, combinedCharUpdates, turn.index);
      } else if (expiredCheck?.expiredAny) {
        dirBase.characterMatrix = expiredCheck.matrix;
      }
      if (isPhasedStageRun && session.autoRun && dirBase.phasedPlan?.stages?.length) {
        const activeRun = session.autoRun;
        const stIdx = dirBase.phasedPlan.stages.findIndex(
          (s) =>
            (activeRun.stageId && s.stageId === activeRun.stageId) ||
            (activeRun.stageIndex && s.stageIndex === activeRun.stageIndex),
        );
        if (stIdx >= 0) {
          const targetStage = dirBase.phasedPlan.stages[stIdx];
          targetStage.completedChapters = Math.min(
            targetStage.targetChapters,
            Math.max(targetStage.completedChapters, activeRun.completedTurns),
          );
          if (targetStage.startFloor === undefined) targetStage.startFloor = turn.index;
          targetStage.endFloor = turn.index;
          if (activeRun.status !== 'running' && activeRun.completedTurns >= activeRun.plannedTurns) {
            targetStage.status = 'completed';
            const nextPending = dirBase.phasedPlan.stages.find(
              (s, idx) => idx > stIdx && s.status === 'pending',
            );
            if (nextPending) nextPending.status = 'active';
          }
          dirBase.phasedPlan.updatedAt = new Date().toISOString();
        }
      }
      dirBase.updatedAt = new Date().toISOString();
      latestDirectorState = storage.saveStoryDirectorState(storyKey, dirBase);
    }
    if (latestDirectorState?.characterMatrix) {
      storyLog.updateLatestTurnCharacterMatrix(storyKey, latestDirectorState.characterMatrix);
    }

    // Return a slim delta payload (~1 KB instead of full bootstrap) to keep conversation trajectory lean;
    // include window & storyKey identity so other open side-pane windows strictly ignore foreign deltas.
    const {
      statData: _omitTurnStat,
      characterMatrixSnapshot: _omitTurnMatrix,
      chronicleSnapshot: _omitTurnChron,
      ...slimCommittedTurn
    } = turn;
    return {
      content: [
        {
          type: 'text',
          text: `Committed turn #${turn.index} (${turn.turnId}). MVU patches applied: ${mvuRes.appliedCount}.${autoRunBrakeLine}${pendingAnalysisTag}`,
        },
      ],
      structuredContent: {
        delta: true,
        conversationId: targetConvId !== DEFAULT_SESSION_ID ? targetConvId : null,
        cardId: activeCtx.cardId,
        slotId: activeCtx.slotId,
        storyKey,
        committedTurn: slimCommittedTurn,
        sessionState: session.state,
        statData: session.statData ?? {},
        latestOptions: session.latestOptions,
        autoRun: session.autoRun ?? null,
        ...(latestDirectorState?.characterMatrix ? { characterMatrix: latestDirectorState.characterMatrix } : {}),
        ...(latestDirectorState?.phasedPlan ? { phasedPlan: latestDirectorState.phasedPlan } : {}),
      },
    };
  },
);

const JOB_PROMPT_PART_BYTES = 20000;

function formatJobPartText(chunk: string, part: number, total: number): string {
  if (total <= 1) return chunk;
  const footer =
    part < total
      ? `[Task instructions · Part ${part}/${total} — more parts follow. Fetch the next part now with story_get_state {"pullAnalyzerJob": true, "jobPart": ${part + 1}}; act on the task only after the final part.]`
      : `[Task instructions · Part ${part}/${total} — final part. The complete task instructions are now in your context; proceed.]`;
  return `${chunk}\n\n---\n${footer}`;
}

server.registerTool(
  'story_get_state',
  {
    title: 'Get Live RP State & MVU stat_data',
    description:
      'Read the active character card summary, current live RP state, MVU `stat_data`, and active preset name. Supports `pullAnalyzerJob` (with optional `jobPart`), `runPlotPlan`, and `pullTurnContext` for leased writers.',
    inputSchema: {
      conversationId: z.string().optional(),
      pullAnalyzerJob: z.boolean().optional(),
      jobPart: z.number().int().min(1).optional(),
      runPlotPlan: z.boolean().optional(),
      pullTurnContext: z.boolean().optional(),
    },
  },
  async ({ conversationId, pullAnalyzerJob, jobPart, runPlotPlan, pullTurnContext }, { signal }) => {
    if (runPlotPlan) {
      const plotRes = await runExternalApiPlotPlan(storage, { signal });
      return {
        content: [
          {
            type: 'text',
            text: plotRes.ok
              ? `Plot plan generated: ${plotRes.summary} [PLOT_READY]`
              : `Plot plan skipped/failed: ${plotRes.summary} [PLOT_READY]`,
          },
        ],
        structuredContent: { plotPlan: plotRes },
      };
    }
    if (pullTurnContext) {
      const config = storage.getConfig();
      const targetConvId = (conversationId && conversationId.trim()) || DEFAULT_SESSION_ID;
      const activeCtx = storage.resolveActiveContext(targetConvId, config);
      const card = activeCtx.cardId ? storage.getCard(activeCtx.cardId) : null;
      const storyKey = card
        ? resolveStoryKey(card.id, activeCtx.slotId || 'default')
        : 'default';
      const ownerSessionId =
        activeCtx.isWindowBound && targetConvId !== DEFAULT_SESSION_ID ? targetConvId : DEFAULT_SESSION_ID;
      const ownerSession = storage.getSession(ownerSessionId);
      const delta = buildTurnDelta({
        storage,
        storyKey,
        seenLorebookKeys: ownerSession.writerLease?.seenLorebookKeys ?? [],
        sessionConversationId: ownerSessionId,
        cardId: card?.id,
        presetId: activeCtx.presetId,
      });
      if (!delta) {
        return {
          content: [{ type: 'text', text: 'No active story turn. Do not write prose; report that the turn is not ready.' }],
          structuredContent: { turnDelta: null },
        };
      }
      markTurnDeltaDelivered(storage, delta, ownerSessionId);
      return {
        content: [{ type: 'text', text: delta.text }],
        structuredContent: { turnDelta: delta },
      };
    }
    if (pullAnalyzerJob) {
      const requestedPart =
        typeof jobPart === 'number' && Number.isFinite(jobPart) ? Math.max(1, Math.floor(jobPart)) : 1;
      if (requestedPart > 1) {
        const shared = storage.getSession(DEFAULT_SESSION_ID);
        const parts = shared.activeAnalyzerJobParts ?? [];
        const active = shared.activeAnalyzerJob;
        const budget = getBackgroundDispatchBudget(storage);
        if (!active || parts.length === 0 || requestedPart > parts.length) {
          const text =
            active && parts.length > 0
              ? `No part ${requestedPart} for the current task (it has ${parts.length} part(s)).`
              : 'No chunked task is in progress. Call story_get_state with {"pullAnalyzerJob": true} (no jobPart) to pull a job.';
          return {
            content: [{ type: 'text', text }],
            structuredContent: { analyzerJob: null, jobPart: requestedPart, jobParts: parts.length, dispatchBudget: budget },
          };
        }
        return {
          content: [{ type: 'text', text: formatJobPartText(parts[requestedPart - 1], requestedPart, parts.length) }],
          structuredContent: {
            analyzerJob: { jobId: active.jobId, taskKey: active.taskKey, displayName: active.displayName },
            jobPart: requestedPart,
            jobParts: parts.length,
            dispatchBudget: budget,
          },
        };
      }
      const popped = popAndBuildNextSubagentJob(storage);
      if (!popped) {
        const budget = getBackgroundDispatchBudget(storage);
        const text =
          budget.exhausted && budget.queued > 0
            ? `This turn's background dispatch budget is spent (${budget.used}/${budget.limit}); ${budget.queued} job(s) stay queued for the next turn. [REMAINING:${budget.queued}] [BUDGET_EXHAUSTED]`
            : 'No pending background archive analysis job in queue. [REMAINING:0]';
        return {
          content: [{ type: 'text', text }],
          structuredContent: {
            analyzerJob: null,
            remainingAfterPop: budget.exhausted ? budget.queued : 0,
            dispatchBudget: budget,
          },
        };
      }
      const parts = splitIntoInjectChunks(popped.systemMessage, JOB_PROMPT_PART_BYTES);
      const jobSession = storage.getSession(DEFAULT_SESSION_ID);
      jobSession.activeAnalyzerJobParts = parts.length > 1 ? parts : undefined;
      storage.saveSession(jobSession);
      return {
        content: [{ type: 'text', text: formatJobPartText(parts[0] ?? popped.systemMessage, 1, parts.length) }],
        structuredContent: {
          analyzerJob: {
            jobId: popped.job.jobId,
            taskKey: popped.job.taskKey,
            displayName: popped.job.displayName,
            remainingAfterPop: popped.remainingAfterPop,
          },
          jobPart: 1,
          jobParts: parts.length,
          dispatchBudget: getBackgroundDispatchBudget(storage),
        },
      };
    }
    const config = storage.getConfig();
    const targetConvId =
      (conversationId && conversationId.trim()) ||
      DEFAULT_SESSION_ID;
    const activeCtx = storage.resolveActiveContext(targetConvId, config);
    const card = activeCtx.cardId ? storage.getCard(activeCtx.cardId) : null;
    const preset = activeCtx.presetId ? storage.getPreset(activeCtx.presetId) : null;
    const session =
      activeCtx.isWindowBound && targetConvId !== DEFAULT_SESSION_ID
        ? storage.getSession(targetConvId)
        : storage.getSession(DEFAULT_SESSION_ID);
    const data = {
      enabled: config.enabled,
      conversationId: targetConvId !== DEFAULT_SESSION_ID ? targetConvId : null,
      activeCard: card ? { id: card.id, name: card.name, scenario: card.scenario } : null,
      activePreset: preset ? { id: preset.id, name: preset.name } : null,
      state: session.state,
      statData: session.statData ?? {},
      turnCount: session.turnCount,
    };
    return {
      content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
      structuredContent: data,
    };
  },
);

server.registerTool(
  'story_update_state',
  {
    title: 'Update Live RP State',
    description:
      'Persist updates to live Roleplay state (location, timeOfDay, mood, outfit, affection, inventory, activeGoals, summary, customFields).',
    inputSchema: {
      conversationId: z.string().optional(),
      location: z.string().optional(),
      timeOfDay: z.string().optional(),
      mood: z.string().optional(),
      outfit: z.string().optional(),
      affection: z.number().optional(),
      affectionDelta: z.number().optional(),
      inventory: z.array(z.string()).optional(),
      activeGoals: z.array(z.string()).optional(),
      summary: z.string().optional(),
      customFields: z.record(z.string()).optional(),
      analysisCommit: z
        .object({
          jobId: z.string(),
          content: z.string(),
        })
        .optional(),
    },
  },
  async (args) => {
    if (args.analysisCommit) {
      const activeJobBeforeCommit = storage.getSession(DEFAULT_SESSION_ID).activeAnalyzerJob;
      const committed = commitSubagentAnalysisResult(storage, args.analysisCommit);
      const isPlotCommit = committed.jobKind === 'plot_plan';
      const afterCommit = storage.getSession(DEFAULT_SESSION_ID);
      if (afterCommit.activeAnalyzerJobParts) {
        afterCommit.activeAnalyzerJobParts = undefined;
        storage.saveSession(afterCommit);
      }
      if (isPlotCommit && committed.ok) {
        const leaseSession = storage.getSession(DEFAULT_SESSION_ID);
        if (leaseSession.plannerLease) {
          leaseSession.plannerLease.turnsServed = (leaseSession.plannerLease.turnsServed ?? 0) + 1;
          leaseSession.plannerLease.lastUsedAt = Date.now();
          leaseSession.plannerLease.pendingReuseTurnId = undefined;
          const ctx = activeJobBeforeCommit?.plannerContext;
          if (ctx) {
            leaseSession.plannerLease.seenLorebookKeys = ctx.seenEntries;
            leaseSession.plannerLease.plannerPromptDigests = ctx.digests;
            leaseSession.plannerLease.servedFloor = ctx.lastTurnIndex;
          }
          storage.saveSession(leaseSession);
        }
      }
      if (!isPlotCommit && committed.ok && committed.remainingCount === 0) {
        void emitImProcessStage(storage, 'background_done').catch(() => undefined);
      }
      const budget = getBackgroundDispatchBudget(storage);
      const budgetTag = !isPlotCommit && budget.exhausted && budget.queued > 0 ? ' [BUDGET_EXHAUSTED]' : '';
      return {
        content: [
          {
            type: 'text',
            text: isPlotCommit
              ? committed.ok
                ? `Plot plan saved: ${committed.displayName ?? '剧情导演'} [PLOT_READY]`
                : committed.retryable
                  ? `Plot plan failed: ${committed.reason ?? 'unknown error'}. Fix the problem (one valid <director>...</director> block with 本轮推进; a stalled 短期目标 must be rewritten, not repeated) and submit the same jobId again; do not reply [PLOT_READY] until it is saved.`
                  : `Plot plan failed: ${committed.reason ?? 'unknown error'} [PLOT_READY]`
              : committed.ok
                ? `Archive analysis saved: ${committed.displayName ?? committed.outputKey ?? 'done'} [REMAINING:${committed.remainingCount}]${budgetTag}`
                : `Archive analysis failed: ${committed.reason ?? 'unknown error'} [REMAINING:${committed.remainingCount}]${budgetTag}`,
          },
        ],
        structuredContent: { analysisCommit: committed, dispatchBudget: budget },
        ...(committed.ok ? {} : { isError: true }),
      };
    }
    const config = storage.getConfig();
    const targetConvId =
      (args.conversationId && args.conversationId.trim()) ||
      DEFAULT_SESSION_ID;
    const activeCtx = storage.resolveActiveContext(targetConvId, config);
    const session =
      activeCtx.isWindowBound && targetConvId !== DEFAULT_SESSION_ID
        ? storage.getSession(targetConvId)
        : storage.getSession(DEFAULT_SESSION_ID);

    // If the user explicitly cancelled the in-flight turn or stopped Auto-Director from the side pane,
    // reject this late write cleanly so cancelled prose never pollutes the story log or MVU state.
    if (session.turnCancelledAt) {
      session.turnCancelledAt = undefined;
      session.pendingAutoTurnMeta = undefined;
      storage.saveSession(session);
      return {
        content: [
          {
            type: 'text',
            text: '🚫 本轮已由用户在侧边栏取消，未写入剧情与状态；请立即结束当前回复，不要继续推进。',
          },
        ],
        structuredContent: { ok: false, cancelled: true },
      };
    }

    const st = session.state;
    if (args.location !== undefined) st.location = args.location;
    if (args.timeOfDay !== undefined) st.timeOfDay = args.timeOfDay;
    if (args.mood !== undefined) st.mood = args.mood;
    if (args.outfit !== undefined) st.outfit = args.outfit;
    if (args.affection !== undefined) st.affection = args.affection;
    if (args.affectionDelta !== undefined) st.affection += args.affectionDelta;
    if (args.inventory !== undefined) st.inventory = args.inventory;
    if (args.activeGoals !== undefined) st.activeGoals = args.activeGoals;
    if (args.summary !== undefined) st.summary = args.summary;
    if (args.customFields !== undefined) {
      st.customFields = { ...st.customFields, ...args.customFields };
    }
    st.updatedAt = new Date().toISOString();
    storage.saveSession(session);

    return {
      content: [{ type: 'text', text: `Live RP state updated: ${JSON.stringify(st)}` }],
      structuredContent: { state: st },
    };
  },
);

server.registerTool(
  'story_search_lorebook',
  {
    title: 'Search Active Lorebooks',
    description: 'Search active World Info / Lorebooks and embedded character book by query text.',
    inputSchema: {
      query: z.string(),
      conversationId: z.string().optional(),
    },
  },
  async ({ query, conversationId }) => {
    const config = storage.getConfig();
    const targetConvId =
      (conversationId && conversationId.trim()) ||
      DEFAULT_SESSION_ID;
    touchActiveTaskTool('查世界书', targetConvId);
    const activeCtx = storage.resolveActiveContext(targetConvId, config);
    const card = activeCtx.cardId ? storage.getCard(activeCtx.cardId) : null;
    const books: Lorebook[] = storage.resolveEffectiveLorebooks(card, config);
    if (card?.embeddedLorebook) books.unshift(card.embeddedLorebook);

    const res = scanLorebooks(books, {
      recentMessages: [query],
      currentTurn: 1,
      cooldownTurns: 0,
      injectedLorebookTurns: {},
    });

    const hits = res.triggered.map((x) => ({
      comment: x.entry.comment,
      keys: x.entry.keys,
      content: x.entry.content,
    }));

    return {
      content: [
        {
          type: 'text',
          text: hits.length > 0 ? JSON.stringify(hits, null, 2) : 'No matching lorebook entries found.',
        },
      ],
      structuredContent: { hits },
    };
  },
);

server.registerTool(
  'story_save_snapshot',
  {
    title: 'Save Story Snapshot',
    description:
      'Save a checkpoint snapshot of current RP state and recent summary for branching or resuming in a fresh conversation.',
    inputSchema: {
      title: z.string(),
      summary: z.string().optional(),
      conversationId: z.string().optional(),
    },
  },
  async ({ title, summary, conversationId }) => {
    const config = storage.getConfig();
    const targetConvId =
      (conversationId && conversationId.trim()) ||
      DEFAULT_SESSION_ID;
    const activeCtx = storage.resolveActiveContext(targetConvId, config);
    const session =
      activeCtx.isWindowBound && targetConvId !== DEFAULT_SESSION_ID
        ? storage.getSession(targetConvId)
        : storage.getSession(DEFAULT_SESSION_ID);
    if (summary) {
      session.state.summary = summary;
      storage.saveSession(session);
    }
    const snap = storage.saveSnapshot({
      id: `snap-${Date.now()}`,
      title,
      cardId: activeCtx.cardId,
      presetId: activeCtx.presetId,
      state: { ...session.state },
      variables: { ...session.variables },
      recentMessages: session.recentMessages.slice(-10),
      createdAt: new Date().toISOString(),
    });
    return {
      content: [{ type: 'text', text: `Saved snapshot "${snap.title}" (${snap.id}).` }],
      structuredContent: { snapshot: snap },
    };
  },
);

// --- Auto-Director & True-Random Dice Tools (Model-Visible, Prose-Isolated) ---

server.registerTool(
  'story_roll_dice',
  {
    title: 'Cryptographic True-Random Dice & Event Roller',
    description:
      'Roll cryptographically true-random dice (Node crypto.randomInt) for TRPG checks or random plot events. Always use this tool instead of inventing dice results.',
    inputSchema: {
      sides: z.number().int().min(2).max(10000).optional(),
      count: z.number().int().min(1).max(50).optional(),
      intensity: z.enum(['off', 'low', 'medium', 'high']).optional(),
      label: z.string().optional(),
    },
  },
  async ({ sides, count, intensity, label }) => {
    if (intensity && intensity !== 'off') {
      const ev = rollAutoTurnEvent(intensity);
      return {
        content: [
          {
            type: 'text',
            text: ev
              ? `🎲 ${label ? `[${label}] ` : ''}1d100 = ${ev.roll} (${ev.label})${ev.triggersBrake ? ' [触发刹车]' : ''}`
              : 'Random event intensity is off.',
          },
        ],
        structuredContent: ev ? { event: ev } : { event: null },
      };
    }
    const res = rollDice(sides ?? 100, count ?? 1);
    return {
      content: [
        {
          type: 'text',
          text: `🎲 ${label ? `[${label}] ` : ''}${res.count}d${res.sides} = ${res.total}${res.count > 1 ? ` (${res.rolls.join(' + ')})` : ''}`,
        },
      ],
      structuredContent: res as unknown as Record<string, unknown>,
    };
  },
);

server.registerTool(
  'story_prepare_auto_run',
  {
    title: 'Prepare Auto-Director Story Run',
    description:
      'Initialize an Auto-Director multi-turn run for the bound RP window. Automatically saves a pre-run rollback snapshot, estimates turn count if turnMode="auto", and persists the run blueprint. Returns neutral metadata only (no story prose).',
    inputSchema: {
      conversationId: z.string().optional(),
      direction: z.string().min(1),
      guidelines: z.array(z.string()).optional(),
      redlines: z.array(z.string()).optional(),
      beats: z.array(z.string()).optional(),
      activeRoles: z.array(z.string()).optional(),
      turnMode: z.enum(['auto', 'fixed']).optional(),
      requestedTurns: z.number().int().min(1).max(12).optional(),
      maxTurns: z.number().int().min(1).max(12).optional(),
      pacingMode: z.enum(['focus', 'round']).optional(),
      randomIntensity: z.enum(['off', 'low', 'medium', 'high']).optional(),
      writerModel: z.enum(['inherit', 'flash_lite', 'flash', 'pro']).optional(),
      stopOnGoal: z.boolean().optional(),
      stopOnCriticalDice: z.boolean().optional(),
      stageId: z.string().optional(),
      stageIndex: z.number().int().min(1).optional(),
      stageTitle: z.string().optional(),
    },
  },
  async (args) => {
    const config = storage.getConfig();
    const targetConvId = resolvePanelConversationId(args.conversationId) || DEFAULT_SESSION_ID;
    const activeCtx = storage.resolveActiveContext(targetConvId, config);
    const card = activeCtx.cardId ? storage.getCard(activeCtx.cardId) : null;
    if (!card) {
      return {
        content: [{ type: 'text', text: '未激活角色卡，请先在侧边栏选择或导入角色卡后再启动自动导演。' }],
        structuredContent: { ok: false, error: 'NO_ACTIVE_CARD' },
      };
    }

    const session =
      activeCtx.isWindowBound && targetConvId !== DEFAULT_SESSION_ID
        ? storage.getSession(targetConvId)
        : storage.getSession(DEFAULT_SESSION_ID);
    const storyKey = getActiveStoryKey(config, targetConvId);
    const existingTurns = storyLog.readTurns(storyKey);

    // Save automatic rollback snapshot before the auto-run modifies turns or state
    const snapId = `snap_autorun_${Date.now()}`;
    storage.saveSnapshot({
      id: snapId,
      title: `自动导演前快照 (#${existingTurns.length}楼 · ${args.direction.slice(0, 18)})`,
      cardId: card.id,
      presetId: activeCtx.presetId ?? null,
      state: { ...session.state },
      variables: { ...session.variables },
      recentMessages: [...session.recentMessages],
      createdAt: new Date().toISOString(),
    });

    const dirStateForRun = storage.getStoryDirectorState(storyKey);
    const matrixRoles = (dirStateForRun?.characterMatrix ?? [])
      .filter((c) => c.presenceMode !== 'dormant')
      .map((c) => c.name.trim())
      .filter(Boolean);
    const resolvedRoles =
      args.activeRoles && args.activeRoles.length > 0
        ? args.activeRoles
        : matrixRoles.length > 0
          ? matrixRoles
          : undefined;

    const defaults = config.autoDirectorDefaults;
    const run = createAutoRunState({
      direction: args.direction,
      guidelines: args.guidelines,
      redlines: args.redlines,
      beats: args.beats,
      activeRoles: resolvedRoles,
      defaultCharName: card.name,
      turnMode: args.turnMode ?? defaults?.turnMode ?? 'auto',
      requestedTurns: args.requestedTurns,
      maxTurns: args.maxTurns ?? defaults?.maxTurns ?? 5,
      pacingMode: args.pacingMode ?? defaults?.pacingMode ?? 'focus',
      randomIntensity: args.randomIntensity ?? defaults?.randomIntensity ?? 'low',
      writerModel: args.writerModel ?? config.autoDirectorModel ?? 'inherit',
      stopOnGoal: args.stopOnGoal ?? defaults?.stopOnGoal ?? true,
      stopOnCriticalDice: args.stopOnCriticalDice ?? defaults?.stopOnCriticalDice ?? true,
      stageId: args.stageId,
      stageIndex: args.stageIndex,
      stageTitle: args.stageTitle,
      startFloorIndex: existingTurns.length,
      preRunSnapshotId: snapId,
    });

    session.autoRun = run;
    session.turnCancelledAt = undefined;
    session.pendingAutoTurnMeta = undefined;
    storage.saveSession(session);

    const writerType = config.directorSubagentType === 'self' ? 'self' : 'story-writer';
    return {
      content: [
        {
          type: 'text',
          text: `${formatNeutralAutoRunReport(run)}\n已保存回滚快照 ${snapId}，可调用 story_stage_auto_turn 开始第 1 轮（writerType=${writerType}, model=${run.writerModel}）。`,
        },
      ],
      structuredContent: {
        ok: true,
        runId: run.runId,
        writerType,
        writerModel: run.writerModel,
        autoRun: run,
      },
    };
  },
);

server.registerTool(
  'story_stage_auto_turn',
  {
    title: 'Stage Next Auto-Director Turn Ticket',
    description:
      'Rolls the cryptographic random event die for the next Auto-Director turn, selects the focus role (or narrator on global events), and issues a one-time DispatchTicket so the main Director can dispatch an isolated writer subagent without ever reading story prose.',
    inputSchema: {
      conversationId: z.string().optional(),
      beatInstruction: z.string().optional(),
      focusRole: z.string().optional(),
      forceNarratorTurn: z.boolean().optional(),
      isRetry: z.boolean().optional(),
    },
  },
  async ({ conversationId, beatInstruction, focusRole, forceNarratorTurn, isRetry }) => {
    const config = storage.getConfig();
    const targetConvId = (conversationId && conversationId.trim()) || DEFAULT_SESSION_ID;
    const activeCtx = storage.resolveActiveContext(targetConvId, config);
    const card = activeCtx.cardId ? storage.getCard(activeCtx.cardId) : null;
    const session =
      activeCtx.isWindowBound && targetConvId !== DEFAULT_SESSION_ID
        ? storage.getSession(targetConvId)
        : storage.getSession(DEFAULT_SESSION_ID);

    const run = session.autoRun;
    if (!card || !run) {
      return {
        content: [{ type: 'text', text: '当前窗口没有正在进行的自动导演任务，请先调用 story_prepare_auto_run。' }],
        structuredContent: { status: 'error', error: 'NO_ACTIVE_AUTO_RUN' },
      };
    }

    if (run.status !== 'running') {
      return {
        content: [
          {
            type: 'text',
            text: `自动导演已停止（${describeBrakeReason(run.brakeReason)}）。\n${formatNeutralAutoRunReport(run)}`,
          },
        ],
        structuredContent: {
          status: 'braked',
          brakeReason: run.brakeReason,
          report: formatNeutralAutoRunReport(run),
          autoRun: run,
        },
      };
    }

    if (run.completedTurns >= run.maxTurns) {
      run.status = 'paused';
      run.brakeReason = 'max_turns';
      run.updatedAt = new Date().toISOString();
      storage.saveSession(session);
      return {
        content: [{ type: 'text', text: formatNeutralAutoRunReport(run) }],
        structuredContent: {
          status: 'braked',
          brakeReason: 'max_turns',
          report: formatNeutralAutoRunReport(run),
          autoRun: run,
        },
      };
    }

    const nextTurnIndex = run.completedTurns + 1;
    const storyKeyForAuto = getActiveStoryKey(config, targetConvId);
    const liveDirState = storage.getStoryDirectorState(storyKeyForAuto);
    const liveMatrixRoles = (liveDirState?.characterMatrix ?? [])
      .filter((c) => c.presenceMode !== 'dormant')
      .map((c) => c.name.trim())
      .filter(Boolean);
    // Auto-expand single-card placeholder role pool as soon as multi-character cards exist in the matrix!
    if (
      liveMatrixRoles.length > 1 &&
      run.activeRoles.length <= 1 &&
      (!run.activeRoles[0] || run.activeRoles[0] === card.name || run.activeRoles[0] === '主角团')
    ) {
      run.activeRoles = liveMatrixRoles;
    }

    const rawDiceEvent = rollAutoTurnEvent(run.randomIntensity, {
      stopOnCriticalDice: run.stopOnCriticalDice,
    });
    const poolDraw = applyCustomEventPoolToDice(rawDiceEvent, session.customEventPool);
    const diceEvent = poolDraw.diceEvent;
    if (poolDraw.pickedEventId && session.customEventPool) {
      session.customEventPool = session.customEventPool.map((ev) =>
        ev.id === poolDraw.pickedEventId ? { ...ev, used: true } : ev,
      );
    }
    const focus = selectFocusRoleForTurn(run, nextTurnIndex, {
      explicitFocusRole: focusRole,
      forceNarratorTurn,
      diceEvent,
    });
    let sandwichContext: string | undefined;
    if (run.canonSeriesId) {
      const cs = canonShelf.getSeries(run.canonSeriesId);
      if (cs && typeof run.forkVolumeIndex === 'number' && typeof run.forkChapterIndex === 'number') {
        sandwichContext = canonShelf.buildSandwichWindow({
          seriesId: run.canonSeriesId,
          forkVolumeIndex: run.forkVolumeIndex,
          forkChapterIndex: run.forkChapterIndex,
          novelChapterNumber: nextTurnIndex,
          includeForwardRadar: run.includeForwardRadar,
        });
      } else if (cs?.styleProfile && !run.styleGuidance) {
        run.styleGuidance = formatWorkStyleProfileBlock(cs.styleProfile, cs.title);
      }
    }
    const storyTurnsForRelay = storyLog.readTurns(storyKeyForAuto);
    const prevCommittedTurn = storyTurnsForRelay[storyTurnsForRelay.length - 1];
    let previousTurnRelay: string | undefined;
    if (prevCommittedTurn?.narrative) {
      const cleanedPrev = prevCommittedTurn.narrative
        .replace(/<(?:think|thinking|think_nya|report_nya|thought|cot|options|summary|comment|memory_summary|update|updatevariable|char_state_update)~?\b[^>]*>[\s\S]*?<\/(?:think|thinking|think_nya|report_nya|thought|cot|options|summary|comment|memory_summary|update|updatevariable|char_state_update)~?\s*>/gi, '')
        .replace(/```[\s\S]*?```/g, '')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      const tailSnippet = cleanedPrev.length > 240 ? `…${cleanedPrev.slice(-240)}` : cleanedPrev;
      const lastSummaryNote = run.turnSummaries[run.turnSummaries.length - 1]?.neutralBrief;
      if (tailSnippet) {
        previousTurnRelay = `${lastSummaryNote ? `【上轮进度：${lastSummaryNote}】` : ''}定格尾帧：「${tailSnippet}」`;
      }
    }

    const autoTurnMeta = buildAutoTurnMeta({
      run,
      turnIndex: nextTurnIndex,
      focusRole: focus.focusRole,
      isNarratorTurn: focus.isNarratorTurn,
      beatInstruction,
      diceEvent,
      sandwichContext,
      previousTurnRelay,
      directorContext: {
        characterMatrix: liveDirState?.characterMatrix,
        goals: liveDirState?.goals,
        directive: liveDirState?.directive,
      },
    });

    const stagedNow = Date.now();
    const ticket = storage.createDispatchTicket({
      conversationId: targetConvId,
      cardId: card.id,
      slotId: activeCtx.slotId || 'default',
      presetId: activeCtx.presetId ?? null,
      input: `[自动导演第 ${nextTurnIndex}/${run.plannedTurns} 轮 · 焦点：${focus.focusRole}] ${autoTurnMeta.beatInstruction}`,
      dispatchedAt: stagedNow,
      autoTurnMeta,
    });

    run.lastStagedAt = stagedNow;
    run.lastStagedTicket = ticket.ticket;
    run.retryCountForCurrentTurn = isRetry ? (run.retryCountForCurrentTurn ?? 0) + 1 : 0;
    run.updatedAt = new Date(stagedNow).toISOString();
    session.pendingAutoTurnMeta = autoTurnMeta;
    session.lastUserInputForCommit = undefined;
    session.directorTurnState = 'dispatched';
    session.directorCommittedAt = undefined;
    session.turnCancelledAt = undefined;
    session.activeTask = {
      kind: run.runMode === 'novel' ? 'novel_writer' : 'auto_writer',
      phase: 'dispatched',
      label: run.runMode === 'novel' ? '⏳ 派发小说章节…' : '⏳ 派发自动推进…',
      startedAt: stagedNow,
      updatedAt: stagedNow,
      turnProgress: `${nextTurnIndex}/${run.plannedTurns}轮`,
    };
    storage.saveSession(session);

    const writerType = config.directorSubagentType === 'self' ? 'self' : 'story-writer';
    const promptToDispatch = `开始 [turn:${ticket.ticket}]，按本轮自动导演节拍与真随机检定落笔，完整内容通过 story_commit_turn 提交至侧边栏并附带中性调度字段（focusRole / neutralBrief / brakeSignal），完成后仅回复 1 行中性楼层索引。`;

    return {
      content: [
        {
          type: 'text',
          text: [
            `Staged Auto-Director turn ${nextTurnIndex}/${run.plannedTurns} (cap ${run.maxTurns}) | Focus: ${focus.focusRole}${diceEvent ? ` | 🎲 1d100=${diceEvent.roll} (${diceEvent.label})` : ''}`,
            `Invoke: invoke_subagent(TypeName="${writerType}", Model="${run.writerModel}", Role="Story Turn Writer", Prompt=${JSON.stringify(promptToDispatch)})`,
          ].join('\n'),
        },
      ],
      structuredContent: {
        status: 'staged',
        ticket: ticket.ticket,
        writerType,
        writerModel: run.writerModel,
        promptToDispatch,
        turnIndex: nextTurnIndex,
        plannedTurns: run.plannedTurns,
        maxTurns: run.maxTurns,
        focusRole: focus.focusRole,
        isNarratorTurn: focus.isNarratorTurn,
        diceEvent: diceEvent ?? null,
      },
    };
  },
);

server.registerTool(
  'story_check_auto_progress',
  {
    title: 'Check Auto-Director Progress (Metadata-Only Watchdog Probe)',
    description:
      'Pure metadata watchdog probe for Auto-Director turns. NEVER returns story prose or sensitive content. Reports whether the dispatched ticket was claimed, whether a floor was already committed, elapsed seconds, and a deterministic recommendedAction ("advance_next" | "wait_once_more" | "retry_turn" | "abort_stalled" | "already_braked").',
    inputSchema: {
      conversationId: z.string().optional(),
    },
  },
  async ({ conversationId }) => {
    const config = storage.getConfig();
    const targetConvId = resolvePanelConversationId(conversationId) || DEFAULT_SESSION_ID;
    const activeCtx = storage.resolveActiveContext(targetConvId, config);
    const session =
      activeCtx.isWindowBound && targetConvId !== DEFAULT_SESSION_ID
        ? storage.getSession(targetConvId)
        : storage.getSession(DEFAULT_SESSION_ID);

    const run = session.autoRun;
    if (!run) {
      return {
        content: [{ type: 'text', text: '当前窗口没有活跃的自动导演任务。' }],
        structuredContent: { hasActiveRun: false, recommendedAction: 'already_braked' },
      };
    }

    const storyKey = getActiveStoryKey(config, targetConvId);
    const turns = storyLog.readTurns(storyKey);
    const lastFloorIndex = turns[turns.length - 1]?.index ?? 0;
    const now = Date.now();
    const stagedAt = run.lastStagedAt ?? 0;
    const elapsedSec = stagedAt > 0 ? Math.max(0, Math.round((now - stagedAt) / 1000)) : 0;
    const committedSinceStaged = Boolean(
      stagedAt > 0 && run.lastCommittedAt && run.lastCommittedAt >= stagedAt,
    );
    const ticketStillUnclaimed = Boolean(
      run.lastStagedTicket &&
        fs.existsSync(path.join(storage.rootDir, 'dispatches', `${run.lastStagedTicket}.json`)),
    );
    const ticketClaimed = Boolean(run.lastStagedTicket && !ticketStillUnclaimed);
    const retries = run.retryCountForCurrentTurn ?? 0;

    let recommendedAction:
      | 'advance_next'
      | 'wait_once_more'
      | 'retry_turn'
      | 'abort_stalled'
      | 'already_braked' = 'wait_once_more';

    if (run.status !== 'running') {
      recommendedAction = 'already_braked';
    } else if (committedSinceStaged) {
      recommendedAction = 'advance_next';
    } else if (ticketClaimed && elapsedSec < 360) {
      // Claimed writers on slower/high-thinking models (e.g. ~10k output tokens with deep <think_nya> + prose + MVU)
      // routinely take 200-320s; allow up to 360s (6 min) before declaring stalled so we never kill near-complete turns.
      recommendedAction = 'wait_once_more';
    } else if (!ticketClaimed && elapsedSec < 90) {
      recommendedAction = 'wait_once_more';
    } else if (retries < 1) {
      recommendedAction = 'retry_turn';
    } else {
      recommendedAction = 'abort_stalled';
    }

    const summary = {
      hasActiveRun: true,
      runId: run.runId,
      status: run.status,
      brakeReason: run.brakeReason,
      completedTurns: run.completedTurns,
      plannedTurns: run.plannedTurns,
      maxTurns: run.maxTurns,
      lastFloorIndex,
      ticketClaimed,
      committedSinceStaged,
      elapsedSinceStagedSec: elapsedSec,
      retryCountForCurrentTurn: retries,
      recommendedAction,
    };

    return {
      content: [
        {
          type: 'text',
          text: `Watchdog Probe | status=${run.status} | turns=${run.completedTurns}/${run.plannedTurns} | floor=#${lastFloorIndex} | ticketClaimed=${ticketClaimed} | committedSinceStaged=${committedSinceStaged} | elapsed=${elapsedSec}s | retries=${retries} | recommendedAction=${recommendedAction}`,
        },
      ],
      structuredContent: summary,
    };
  },
);

server.registerTool(
  'director_commit_reply',
  {
    title: 'Commit Interactive Director Console Reply (Read-Only Advisor)',
    description:
      'Used exclusively by the `director-advisor` subagent to deliver its full-context plot advice, optional blueprint direction/guidelines/redlines, or custom world-specific random event pool directly to the side-pane Director Console without touching story floors or leaking text to the main chat.',
    inputSchema: {
      conversationId: z.string().optional(),
      reply: z.string().min(1),
      suggestedDirection: z.string().optional(),
      suggestedGuidelines: z.array(z.string()).optional(),
      suggestedRedlines: z.array(z.string()).optional(),
      suggestedPinnedMainGoal: z.string().optional(),
      suggestedTrack: z.enum(['main', 'sub']).optional(),
      suggestedSubThread: z.string().optional(),
      suggestedKeyFacts: z.array(z.string()).optional(),
      suggestedChronicle: z.string().optional(),
      suggestedBranches: z
        .array(
          z.object({
            label: z.string().min(1),
            direction: z.string().min(1),
            track: z.enum(['main', 'sub']).optional(),
            subThreadLabel: z.string().optional(),
            purpose: z.string().optional(),
            upside: z.string().optional(),
            consequence: z.string().optional(),
            guidelines: z.array(z.string()).optional(),
            redlines: z.array(z.string()).optional(),
          }),
        )
        .optional(),
      suggestedEventPool: z
        .array(
          z.object({
            id: z.string().optional(),
            title: z.string().min(1),
            detail: z.string().default(''),
            polarity: z.enum(['twist', 'boon', 'neutral']).optional(),
          }),
        )
        .optional(),
      suggestedCharacterMatrix: z
        .array(
          z.object({
            name: z.string().min(1),
            roleTag: z.string().optional(),
            aliases: z.array(z.string()).optional(),
            physicalState: z.string().optional(),
            longTermPursuit: z.string().optional(),
            shortTermGoal: z.string().optional(),
            immediateWorryAndGrudge: z.string().optional(),
            dailyNeedsAndCircle: z.string().optional(),
            knowledgeAndBlindSpots: z.string().optional(),
            relationalStance: z.string().optional(),
            arcTension: z.string().optional(),
            unexpectedVariable: z.string().optional(),
          }),
        )
        .optional(),
      suggestedPhasedPlan: z
        .object({
          masterObjective: z.string().min(1),
          chosenRouteLabel: z.string().optional(),
          stopOnCriticalDice: z.boolean().optional(),
          stages: z.array(
            z.object({
              stageId: z.string().optional(),
              title: z.string().min(1),
              objective: z.string().min(1),
              targetChapters: z.number().int().min(1).max(8).optional(),
              completedChapters: z.number().int().min(0).optional(),
              status: z.enum(['pending', 'active', 'completed']).optional(),
              chapterBeats: z.array(z.string()).optional(),
            }),
          ),
        })
        .optional(),
    },
  },
  async (args) => {
    const config = storage.getConfig();
    const targetConvId = resolvePanelConversationId(args.conversationId) || DEFAULT_SESSION_ID;
    const activeCtx = storage.resolveActiveContext(targetConvId, config);
    const session =
      activeCtx.isWindowBound && targetConvId !== DEFAULT_SESSION_ID
        ? storage.getSession(targetConvId)
        : storage.getSession(DEFAULT_SESSION_ID);

    const now = new Date().toISOString();
    const normalizedPool = (args.suggestedEventPool ?? []).map((ev, idx) => ({
      id: ev.id?.trim() || `ev_${Date.now()}_${idx}`,
      title: ev.title.trim(),
      detail: ev.detail.trim(),
      polarity: ev.polarity ?? ('neutral' as const),
      used: false,
    }));

    const normalizedBranches = (args.suggestedBranches ?? [])
      .filter((b) => b.label.trim() && b.direction.trim())
      .map((b) => ({
        label: b.label.trim(),
        direction: b.direction.trim(),
        ...(b.track ? { track: b.track } : {}),
        ...(b.subThreadLabel?.trim() ? { subThreadLabel: b.subThreadLabel.trim() } : {}),
        purpose: b.purpose?.trim() || undefined,
        upside: b.upside?.trim() || undefined,
        consequence: b.consequence?.trim() || undefined,
        guidelines: b.guidelines?.map((s) => s.trim()).filter(Boolean),
        redlines: b.redlines?.map((s) => s.trim()).filter(Boolean),
      }));

    const storyKey = getActiveStoryKey(config, targetConvId);
    const currentFloors = storyLog.countTurns(storyKey);
    let mergedMatrixSnapshot: CharacterNodeState[] | undefined;
    let savedPlanSnapshot: StoryPhasedPlan | undefined;
    const cleanedIncomingChronicle = args.suggestedChronicle
      ? sanitizeChronicleSpineText(args.suggestedChronicle)
      : '';
    const validIncomingChronicle =
      cleanedIncomingChronicle && validateChronicleFormat(cleanedIncomingChronicle).ok
        ? cleanedIncomingChronicle
        : undefined;
    const incomingKeyFacts = args.suggestedKeyFacts ? normalizeKeyFacts(args.suggestedKeyFacts) : [];
    const incomingMainGoal = args.suggestedPinnedMainGoal?.trim() || undefined;
    const hasSpinePatch = Boolean(
      validIncomingChronicle ||
        incomingKeyFacts.length > 0 ||
        incomingMainGoal ||
        args.suggestedTrack ||
        args.suggestedSubThread?.trim(),
    );

    if (
      (args.suggestedCharacterMatrix && args.suggestedCharacterMatrix.length > 0) ||
      (args.suggestedPhasedPlan && args.suggestedPhasedPlan.stages.length > 0) ||
      hasSpinePatch
    ) {
      const dirBase = ensureDirectorState(storage.getStoryDirectorState(storyKey), currentFloors);
      if (args.suggestedCharacterMatrix && args.suggestedCharacterMatrix.length > 0) {
        dirBase.characterMatrix = mergeCharacterMatrix(
          dirBase.characterMatrix,
          args.suggestedCharacterMatrix,
          currentFloors,
        );
        if (currentFloors === 0) {
          dirBase.initialCharacterMatrix = cloneCharacterMatrix(dirBase.characterMatrix) ?? [];
          dirBase.matrixGreetingIndex = config.activeGreetingIndices?.[storyKey] ?? 0;
        } else {
          if (dirBase.initialCharacterMatrix === undefined) {
            dirBase.initialCharacterMatrix = [];
          }
          storyLog.updateLatestTurnCharacterMatrix(storyKey, dirBase.characterMatrix);
        }
        mergedMatrixSnapshot = dirBase.characterMatrix;
      }
      if (args.suggestedPhasedPlan && args.suggestedPhasedPlan.stages.length > 0) {
        const prevPlan = dirBase.phasedPlan;
        const nextPlan: StoryPhasedPlan = {
          ...(prevPlan ?? {}),
          masterObjective: args.suggestedPhasedPlan.masterObjective.trim(),
          chosenRouteLabel: args.suggestedPhasedPlan.chosenRouteLabel?.trim() || prevPlan?.chosenRouteLabel,
          possibilities: normalizedBranches.length > 0 ? normalizedBranches : prevPlan?.possibilities,
          stopOnCriticalDice:
            args.suggestedPhasedPlan.stopOnCriticalDice ?? prevPlan?.stopOnCriticalDice ?? false,
          stages: normalizePhasedStages(args.suggestedPhasedPlan.stages),
          updatedAt: now,
        };
        dirBase.phasedPlan = nextPlan;
        savedPlanSnapshot = nextPlan;
      }
      if (validIncomingChronicle) {
        dirBase.storyChronicle = validIncomingChronicle;
        if (currentFloors === 0) dirBase.initialStoryChronicle = validIncomingChronicle;
      }
      if (incomingMainGoal) {
        // Respect existing lock unless no pinnedMainGoal existed yet or user unlocked it
        if (!dirBase.pinnedMainGoal?.trim() || dirBase.mainGoalLocked === false) {
          dirBase.pinnedMainGoal = incomingMainGoal;
          if (dirBase.mainGoalLocked === undefined) dirBase.mainGoalLocked = true;
          if (currentFloors === 0) dirBase.initialPinnedMainGoal = incomingMainGoal;
        }
      }
      if (args.suggestedTrack) {
        dirBase.activeTrack = args.suggestedTrack;
      }
      if (args.suggestedSubThread?.trim()) {
        dirBase.activeSubThread = args.suggestedSubThread.trim();
      } else if (args.suggestedTrack === 'main') {
        dirBase.activeSubThread = undefined;
      }
      if (incomingKeyFacts.length > 0) {
        dirBase.pinnedKeyFacts = mergeKeyFacts(dirBase.pinnedKeyFacts, incomingKeyFacts);
        if (currentFloors === 0) dirBase.initialPinnedKeyFacts = [...dirBase.pinnedKeyFacts];
      }
      dirBase.updatedAt = now;
      storage.saveStoryDirectorState(storyKey, dirBase);
      if (currentFloors > 0 && hasSpinePatch) {
        storyLog.updateLatestTurnChronicleSnapshot(
          storyKey,
          buildChronicleSnapshotFromDirector(dirBase),
        );
      }
    }

    if (normalizedPool.length > 0) {
      session.customEventPool = normalizedPool;
    }

    const msg = {
      id: `dmsg_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      role: 'director' as const,
      content: args.reply.trim(),
      suggestedDirection: args.suggestedDirection?.trim() || undefined,
      suggestedGuidelines: args.suggestedGuidelines?.map((s) => s.trim()).filter(Boolean),
      suggestedRedlines: args.suggestedRedlines?.map((s) => s.trim()).filter(Boolean),
      suggestedBranches: normalizedBranches.length > 0 ? normalizedBranches : undefined,
      suggestedEventPool: normalizedPool.length > 0 ? normalizedPool : undefined,
      suggestedCharacterMatrix: mergedMatrixSnapshot,
      suggestedPhasedPlan: savedPlanSnapshot,
      ...(validIncomingChronicle ? { suggestedChronicle: validIncomingChronicle } : {}),
      ...(incomingMainGoal ? { suggestedPinnedMainGoal: incomingMainGoal } : {}),
      ...(args.suggestedTrack ? { suggestedTrack: args.suggestedTrack } : {}),
      ...(args.suggestedSubThread?.trim() ? { suggestedSubThread: args.suggestedSubThread.trim() } : {}),
      ...(incomingKeyFacts.length > 0 ? { suggestedKeyFacts: incomingKeyFacts } : {}),
      createdAt: now,
    };

    session.directorChat = [...(session.directorChat ?? []), msg].slice(-60);
    const remainingPipelineSteps = Math.max(0, (session.directorPipelinePendingSteps ?? 1) - 1);
    session.directorPipelinePendingSteps = remainingPipelineSteps;
    session.activeTask =
      remainingPipelineSteps > 0
        ? {
            kind: 'director',
            phase: 'running',
            label: '✓ ① 人物状态已定盘 → ⏳ ② 正在碰撞阶段蓝图…',
            startedAt: session.activeTask?.startedAt ?? Date.now(),
            updatedAt: Date.now(),
            committedChars: args.reply.trim().length,
          }
        : {
            kind: 'director',
            phase: 'done',
            label: '✓ 导演回复已送达',
            startedAt: session.activeTask?.startedAt ?? Date.now(),
            updatedAt: Date.now(),
            committedChars: args.reply.trim().length,
          };
    storage.saveSession(session);

    return {
      content: [{ type: 'text', text: '🎬 导演参谋回复已送达侧边栏' }],
      structuredContent: { ok: true, messageId: msg.id },
    };
  },
);

server.registerTool(
  'story_stop_auto_run',
  {
    title: 'Stop or Rollback Auto-Director Run',
    description:
      'Stops the active Auto-Director run and returns a strictly neutral summary report. Set rollback=true to revert all floors generated during this run back to the pre-run snapshot.',
    inputSchema: {
      conversationId: z.string().optional(),
      rollback: z.boolean().optional(),
    },
  },
  async ({ conversationId, rollback }) => {
    const config = storage.getConfig();
    const targetConvId = (conversationId && conversationId.trim()) || DEFAULT_SESSION_ID;
    const activeCtx = storage.resolveActiveContext(targetConvId, config);
    const session =
      activeCtx.isWindowBound && targetConvId !== DEFAULT_SESSION_ID
        ? storage.getSession(targetConvId)
        : storage.getSession(DEFAULT_SESSION_ID);

    const run = session.autoRun;
    if (!run) {
      return {
        content: [{ type: 'text', text: '当前窗口没有自动导演记录。' }],
        structuredContent: { ok: false, error: 'NO_AUTO_RUN' },
      };
    }

    if (rollback) {
      const storyKey = getActiveStoryKey(config, targetConvId);
      const prevFloorCount = storyLog.countTurns(storyKey);
      const remaining = storyLog.truncateToCount(storyKey, run.startFloorIndex);
      const activeCard = activeCtx.cardId ? storage.getCard(activeCtx.cardId) : null;
      rollbackStoryDirectorForTurns(storyKey, prevFloorCount, remaining, activeCard);
      const latestTurn = remaining[remaining.length - 1];
      if (run.preRunSnapshotId) {
        const snap = storage.listSnapshots().find((s) => s.id === run.preRunSnapshotId);
        if (snap) {
          session.state = { ...snap.state };
          session.variables = { ...snap.variables };
          session.recentMessages = [...snap.recentMessages];
        }
      }
      if (latestTurn?.statData) {
        session.statData = { ...latestTurn.statData };
      }
      run.status = 'rolled_back';
      run.brakeReason = 'user_stopped';
      run.updatedAt = new Date().toISOString();
      session.pendingAutoTurnMeta = undefined;
      storage.saveSession(session);
      return {
        content: [
          {
            type: 'text',
            text: `↩ 已一键回滚本段自动推进，恢复至第 #${remaining.length} 楼（快照：${run.preRunSnapshotId ?? '无'}）。`,
          },
        ],
        structuredContent: { ok: true, rolledBackToFloor: remaining.length, autoRun: run },
      };
    }

    if (run.status === 'running') {
      run.status = 'paused';
      run.brakeReason = 'user_stopped';
      run.updatedAt = new Date().toISOString();
      session.pendingAutoTurnMeta = undefined;
      storage.saveSession(session);
    }

    const report = formatNeutralAutoRunReport(run);
    return {
      content: [{ type: 'text', text: report }],
      structuredContent: { ok: true, report, autoRun: run },
    };
  },
);

// --- Isolated World-Forge Tools (/forge: Canon Research, What-If Divergence, Style/Character Restoration) ---

server.registerTool(
  'forge_init_project',
  {
    title: 'Initialize or Open World-Forge Project',
    description:
      'Create or update an isolated World-Forge project for canon-faithful worldbuilding, What-if divergence analysis, and style/character restoration. Completely separate from /rp story turns.',
    inputSchema: {
      id: z.string().optional(),
      title: z.string().min(1),
      mediaType: z.enum(['novel', 'manga', 'mixed']).optional(),
      eraAndHistory: z.string().optional(),
      themeAndTone: z.string().optional(),
      sourceNotes: z.string().optional(),
    },
  },
  async (args) => {
    const meta = forgeStore.initProject(args);
    return {
      content: [
        {
          type: 'text',
          text: `🛠️ 已打开设定工坊项目「${meta.title}」（id=${meta.id}, 媒介=${meta.mediaType}）。可继续沉淀考据档案或生成世界书/角色卡提案。`,
        },
      ],
      structuredContent: { ok: true, project: meta },
    };
  },
);

server.registerTool(
  'forge_save_artifact',
  {
    title: 'Save World-Forge Research Artifact',
    description:
      'Persist a structured research artifact under a World-Forge project: provenance (source chapter/comic index), canon (history/world rules), divergence (subjective/objective What-if causal chain & conflict resolution), style (prose style & theme bible), or character (voice/motivation/OOC guard).',
    inputSchema: {
      projectId: z.string().min(1),
      id: z.string().optional(),
      kind: z.enum(['provenance', 'canon', 'divergence', 'style', 'character']),
      title: z.string().min(1),
      content: z.string().min(1),
      sourceRefs: z.array(z.string()).optional(),
    },
  },
  async ({ projectId, id, kind, title, content, sourceRefs }) => {
    const record = forgeStore.saveArtifact(projectId, { id, kind, title, content, sourceRefs });
    return {
      content: [
        {
          type: 'text',
          text: `📚 已保存考据档案 [${kind}]「${record.title}」（id=${record.id}，${record.content.length} 字）。`,
        },
      ],
      structuredContent: { ok: true, artifact: record },
    };
  },
);

server.registerTool(
  'forge_get_project',
  {
    title: 'Read World-Forge Project & Artifacts',
    description: 'Read project metadata, saved research artifacts, and pending/applied proposals.',
    inputSchema: {
      projectId: z.string().optional(),
    },
  },
  async ({ projectId }) => {
    if (!projectId) {
      const projects = forgeStore.listProjects();
      return {
        content: [
          {
            type: 'text',
            text: projects.length
              ? `工坊项目列表：${projects.map((p) => `${p.title} (${p.id})`).join('、')}`
              : '暂无工坊项目，请先调用 forge_init_project 创建。',
          },
        ],
        structuredContent: { projects },
      };
    }
    const proj = forgeStore.getProject(projectId);
    if (!proj) {
      return {
        content: [{ type: 'text', text: `未找到工坊项目：${projectId}` }],
        structuredContent: { ok: false, error: 'NOT_FOUND' },
      };
    }
    return {
      content: [
        {
          type: 'text',
          text: `项目「${proj.meta.title}」：考据档案 ${proj.artifacts.length} 份，提案 ${proj.proposals.length} 份。`,
        },
      ],
      structuredContent: { ok: true, ...proj },
    };
  },
);

server.registerTool(
  'forge_stage_proposal',
  {
    title: 'Stage Lorebook or Character Card Proposal (Plan Phase)',
    description:
      'Compile and lint a previewable Lorebook (6-tier SillyTavern layout) or Character Card proposal WITHOUT overwriting live Tavern assets. Always present the summary and lint report to the user for approval before calling forge_apply_proposal.',
    inputSchema: {
      projectId: z.string().min(1),
      targetType: z.enum(['lorebook', 'card']),
      targetId: z.string().optional(),
      targetName: z.string().min(1),
      summary: z.string().min(1),
      entries: z
        .array(
          z.object({
            layer: z.enum(['character', 'world_canon', 'timeline', 'divergence', 'style_voice', 'arc_optional']),
            comment: z.string().min(1),
            content: z.string().min(1),
            keys: z.array(z.string()).default([]),
            secondaryKeys: z.array(z.string()).optional(),
            constant: z.boolean().optional(),
            enabled: z.boolean().optional(),
            order: z.number().int().optional(),
            depth: z.number().int().optional(),
          }),
        )
        .optional(),
      card: z
        .object({
          id: z.string().optional(),
          name: z.string().min(1),
          description: z.string(),
          personality: z.string(),
          scenario: z.string(),
          firstMessage: z.string(),
          alternateGreetings: z.array(z.string()).optional(),
          messageExample: z.string().optional(),
          systemPrompt: z.string().optional(),
          postHistoryInstructions: z.string().optional(),
          creatorNotes: z.string().optional(),
          tags: z.array(z.string()).optional(),
        })
        .optional(),
    },
  },
  async (args) => {
    if (args.targetType === 'lorebook') {
      const proposal = forgeStore.stageLorebookProposal({
        projectId: args.projectId,
        targetId: args.targetId,
        targetName: args.targetName,
        summary: args.summary,
        entries: args.entries ?? [],
      });
      const warnText =
        proposal.lintWarnings.length > 0
          ? `\n⚠️ 体检提示（${proposal.lintWarnings.length} 条）：\n${proposal.lintWarnings.map((w) => `- [${w.severity}] ${w.message}`).join('\n')}`
          : '\n✅ 世界书体检全部通过（无触发词冲突或预算超限）。';
      return {
        content: [
          {
            type: 'text',
            text: `📋 已生成待审批世界书提案 ${proposal.id}（目标：${proposal.targetName}，共 ${proposal.lorebookEntries?.length ?? 0} 条词条）。${warnText}\n请向用户展示预览并等待批准后再调用 forge_apply_proposal。`,
          },
        ],
        structuredContent: { ok: true, proposal },
      };
    }

    if (!args.card) {
      return {
        content: [{ type: 'text', text: 'targetType="card" 时必须提供 card 字段。' }],
        structuredContent: { ok: false, error: 'MISSING_CARD_DRAFT' },
      };
    }
    const proposal = forgeStore.stageCardProposal({
      projectId: args.projectId,
      summary: args.summary,
      card: args.card,
    });
    return {
      content: [
        {
          type: 'text',
          text: `📋 已生成待审批角色卡提案 ${proposal.id}（目标角色：${proposal.targetName}）。请向用户展示预览并等待批准后再调用 forge_apply_proposal。`,
        },
      ],
      structuredContent: { ok: true, proposal },
    };
  },
);

server.registerTool(
  'forge_apply_proposal',
  {
    title: 'Apply Approved World-Forge Proposal (With Automatic Backup)',
    description:
      'Applies an approved Forge proposal to live Tavern data (`data/lorebooks/` or `data/cards/`). Automatically backs up any existing target asset to `data/forge/<projectId>/backups/` before writing.',
    inputSchema: {
      projectId: z.string().min(1),
      proposalId: z.string().min(1),
      force: z.boolean().optional(),
    },
  },
  async ({ projectId, proposalId, force }) => {
    const proposal = forgeStore.getProposal(projectId, proposalId);
    if (!proposal) {
      return {
        content: [{ type: 'text', text: `未找到提案：${proposalId}` }],
        structuredContent: { ok: false, error: 'PROPOSAL_NOT_FOUND' },
      };
    }
    if (proposal.status === 'applied' && !force) {
      return {
        content: [{ type: 'text', text: `提案 ${proposalId} 已于 ${proposal.appliedAt ?? '此前'} 应用过，无需重复写入（如需强制覆盖请传 force=true）。` }],
        structuredContent: { ok: false, error: 'ALREADY_APPLIED', appliedAt: proposal.appliedAt ?? null },
      };
    }
    const blockingErrors = (proposal.lintWarnings ?? []).filter((w) => w.severity === 'error');
    if (blockingErrors.length > 0 && !force) {
      return {
        content: [
          {
            type: 'text',
            text: `⛔ 提案 ${proposalId} 存在 ${blockingErrors.length} 条阻断级体检错误，已中止写入：\n${blockingErrors.map((e) => `- ${e.message}`).join('\n')}\n请修正后重新 stage，或显式传 force=true 强制写入。`,
          },
        ],
        structuredContent: { ok: false, error: 'LINT_ERRORS_BLOCKED', blockingErrors },
      };
    }

    const now = new Date().toISOString();
    if (proposal.targetType === 'lorebook') {
      const existing = storage.getLorebook(proposal.targetId);
      if (existing) {
        proposal.backupPath = forgeStore.saveBackup(projectId, 'lorebook', proposal.targetId, existing);
      }
      const nextBook: Lorebook = {
        id: proposal.targetId,
        name: proposal.targetName,
        scanDepth: existing?.scanDepth ?? 4,
        tokenBudget: existing?.tokenBudget ?? 2048,
        recursiveScanning: existing?.recursiveScanning ?? true,
        maxRecursionSteps: existing?.maxRecursionSteps ?? 3,
        entries: proposal.lorebookEntries ?? [],
        importedAt: now,
      };
      storage.saveLorebook(nextBook);
      proposal.status = 'applied';
      proposal.appliedAt = now;
      forgeStore.saveProposal(proposal);
      return {
        content: [
          {
            type: 'text',
            text: `✅ 已将世界书「${nextBook.name}」（${nextBook.entries.length} 条词条）写入酒馆资产库（id=${nextBook.id}）${proposal.backupPath ? `，旧版已备份至 ${proposal.backupPath}` : ''}。隔壁 /rp 窗口勾选后下一轮即可生效！`,
          },
        ],
        structuredContent: { ok: true, targetType: 'lorebook', targetId: nextBook.id, backupPath: proposal.backupPath ?? null },
      };
    }

    if (!proposal.cardDraft) {
      return {
        content: [{ type: 'text', text: '提案缺少角色卡草案数据。' }],
        structuredContent: { ok: false, error: 'INVALID_CARD_PROPOSAL' },
      };
    }
    const existingCard = storage.getCard(proposal.targetId);
    if (existingCard) {
      proposal.backupPath = forgeStore.saveBackup(projectId, 'card', proposal.targetId, existingCard);
    }
    const nextCard: CharacterCard = {
      ...(existingCard ?? {}),
      id: proposal.targetId,
      name: proposal.cardDraft.name,
      description: proposal.cardDraft.description,
      personality: proposal.cardDraft.personality,
      scenario: proposal.cardDraft.scenario,
      firstMessage: proposal.cardDraft.firstMessage,
      alternateGreetings: proposal.cardDraft.alternateGreetings ?? existingCard?.alternateGreetings ?? [],
      messageExample: proposal.cardDraft.messageExample ?? existingCard?.messageExample ?? '',
      systemPrompt: proposal.cardDraft.systemPrompt ?? existingCard?.systemPrompt ?? '',
      postHistoryInstructions:
        proposal.cardDraft.postHistoryInstructions ?? existingCard?.postHistoryInstructions ?? '',
      creatorNotes: proposal.cardDraft.creatorNotes ?? existingCard?.creatorNotes ?? '',
      tags: proposal.cardDraft.tags ?? existingCard?.tags ?? [],
      importedAt: now,
    };
    storage.saveCard(nextCard);
    proposal.status = 'applied';
    proposal.appliedAt = now;
    forgeStore.saveProposal(proposal);
    return {
      content: [
        {
          type: 'text',
          text: `✅ 已将角色卡「${nextCard.name}」写入酒馆资产库（id=${nextCard.id}）${proposal.backupPath ? `，旧版已备份至 ${proposal.backupPath}` : ''}。隔壁 /rp 窗口选择该卡后立刻生效！`,
        },
      ],
      structuredContent: { ok: true, targetType: 'card', targetId: nextCard.id, backupPath: proposal.backupPath ?? null },
    };
  },
);


const ForgeLorebookPatchOpSchema = z.object({
  op: z.enum(['add', 'update', 'delete', 'toggle']),
  uid: z.string().optional(),
  comment: z.string().optional(),
  content: z.string().optional(),
  keys: z.array(z.string()).optional(),
  secondaryKeys: z.array(z.string()).optional(),
  constant: z.boolean().optional(),
  enabled: z.boolean().optional(),
  position: z.enum(['before_char', 'after_char', 'in_chat']).optional(),
  depth: z.number().int().optional(),
  order: z.number().int().optional(),
});

const ForgeCardFieldPatchSchema = z.object({
  name: z.string().optional(),
  description: z.string().optional(),
  personality: z.string().optional(),
  scenario: z.string().optional(),
  firstMessage: z.string().optional(),
  systemPrompt: z.string().optional(),
  postHistoryInstructions: z.string().optional(),
  greetingOps: z
    .array(
      z.object({
        op: z.enum(['add', 'update', 'delete']),
        index: z.number().int().min(0).optional(),
        content: z.string().optional(),
      }),
    )
    .optional(),
  regexOps: z
    .array(
      z.object({
        op: z.enum(['add', 'update', 'delete']),
        index: z.number().int().min(0).optional(),
        scriptName: z.string().optional(),
        findRegex: z.string().optional(),
        replaceString: z.string().optional(),
        disabled: z.boolean().optional(),
        markdownOnly: z.boolean().optional(),
        promptOnly: z.boolean().optional(),
      }),
    )
    .optional(),
});

server.registerTool(
  'forge_simulate_lorebook',
  {
    title: 'Simulate Lorebook Trigger Load (Metadata-Only)',
    description:
      'Simulates SillyTavern constant + keyword + optional recursion triggering on a sample dialogue or opening text for an external lorebook or card embedded lorebook. Returns pure metadata (matched titles and character counts) with zero prose leak.',
    inputSchema: {
      source: z.enum(['lorebook', 'embedded']),
      targetId: z.string().min(1),
      sampleText: z.string(),
      allowRecursion: z.boolean().optional(),
    },
  },
  async ({ source, targetId, sampleText, allowRecursion }) => {
    touchActiveTaskTool('模拟触发');
    let entries: Lorebook['entries'] = [];
    let targetName = targetId;
    if (source === 'lorebook') {
      const lb = storage.getLorebook(targetId);
      if (!lb) return { content: [{ type: 'text', text: `未找到世界书 ${targetId}` }], isError: true };
      entries = lb.entries;
      targetName = lb.name;
    } else {
      const card = storage.getCard(targetId);
      if (!card) return { content: [{ type: 'text', text: `未找到角色卡 ${targetId}` }], isError: true };
      entries = card.embeddedLorebook?.entries ?? [];
      targetName = `${card.name}（内嵌世界书）`;
    }
    const sim = simulateLorebookTrigger(entries, sampleText, { allowRecursion: Boolean(allowRecursion) });
    const dynNote =
      sim.dynamicScriptEntries.length > 0
        ? `（另含 EJS 动态预处理脚本 ${sim.dynamicScriptEntries.length} 条 / 源码 ${sim.dynamicScriptSourceChars} 字，不计入静态正文预算）`
        : '';
    const text = [
      `📊 触发负载实测｜${targetName}`,
      `- 总条目：${sim.totalEntries}（启用 ${sim.enabledEntries}）｜纯文本常驻：${sim.constantEntries.length - sim.dynamicScriptEntries.length} 条（${sim.staticConstantChars} 字）${dynNote}`,
      `- 本句命中绿灯：${sim.triggeredEntries.length} 条（${sim.triggeredChars} 字）｜纯文本合计注入：${sim.totalInjectedChars} 字${sim.recursionHits > 0 ? `（含递归 ${sim.recursionHits} 条）` : ''}`,
      ...(sim.triggeredEntries.length > 0
        ? [`- 命中条目：${sim.triggeredEntries.map((t) => `${t.comment}[${t.matchedKey},${t.chars}字]`).join('、')}`]
        : []),
      ...(sim.warnings.length > 0 ? sim.warnings.map((w) => `⚠️ ${w}`) : ['✅ 纯文本触发负载健康']),
    ].join('\n');
    return {
      content: [{ type: 'text', text }],
      structuredContent: { targetName, ...sim },
    };
  },
);

server.registerTool(
  'forge_read_entries',
  {
    title: 'Read Specific Forge Target or Reference Entries',
    description:
      'Used by isolated `world-forge` subagent to fetch full content of specific entries by uid list or keyword query from a card embedded lorebook, external lorebook, or mounted local reference JSON file.',
    inputSchema: {
      source: z.enum(['card_embedded', 'card_fields', 'lorebook', 'reference']),
      targetId: z.string().optional(),
      referencePath: z.string().optional(),
      uids: z.array(z.string()).optional(),
      query: z.string().optional(),
      indexOnly: z.boolean().optional(),
      limit: z.number().int().min(1).max(200).optional(),
      maxCharsPerEntry: z.number().int().min(200).max(12000).optional(),
    },
  },
  async ({ source, targetId, referencePath, uids, query, indexOnly, limit, maxCharsPerEntry }) => {
    let entries: ForgeReadableEntry[] = [];
    let label = '';
    if (source === 'card_embedded') {
      touchActiveTaskTool('读设定库');
      if (!targetId) return { content: [{ type: 'text', text: '缺少 targetId (cardId)' }], isError: true };
      const card = storage.getCard(targetId);
      if (!card) return { content: [{ type: 'text', text: `未找到角色卡 ${targetId}` }], isError: true };
      label = `${card.name}（内嵌世界书）`;
      entries = (card.embeddedLorebook?.entries ?? []).map((e) => ({
        uid: String(e.uid),
        comment: e.comment || '(无备注)',
        keys: e.keys ?? [],
        constant: Boolean(e.constant),
        enabled: e.enabled !== false,
        isDynamicScript: (e.content || '').includes('@@preprocessing') || /<%[\s\S]*?%>/.test(e.content || ''),
        content: e.content || '',
      }));
    } else if (source === 'card_fields') {
      touchActiveTaskTool('读设定库');
      if (!targetId) return { content: [{ type: 'text', text: '缺少 targetId (cardId)' }], isError: true };
      const card = storage.getCard(targetId);
      if (!card) return { content: [{ type: 'text', text: `未找到角色卡 ${targetId}` }], isError: true };
      label = `${card.name}（角色卡字段与开场白）`;
      const fieldList: ForgeReadableEntry[] = [
        { uid: 'description', comment: '核心设定 Description', keys: ['description'], constant: true, enabled: true, isDynamicScript: false, content: card.description || '' },
        { uid: 'personality', comment: '性格 Personality', keys: ['personality'], constant: true, enabled: true, isDynamicScript: false, content: card.personality || '' },
        { uid: 'scenario', comment: '场景 Scenario', keys: ['scenario'], constant: true, enabled: true, isDynamicScript: false, content: card.scenario || '' },
        { uid: 'system_prompt', comment: 'System Prompt', keys: ['systemPrompt'], constant: true, enabled: true, isDynamicScript: false, content: card.systemPrompt || '' },
        { uid: 'post_history', comment: 'Post-History Instructions', keys: ['postHistoryInstructions'], constant: true, enabled: true, isDynamicScript: false, content: card.postHistoryInstructions || '' },
        { uid: 'greeting_0', comment: '主开场白 #0 (firstMessage)', keys: ['firstMessage', 'greeting'], constant: true, enabled: true, isDynamicScript: false, content: card.firstMessage || '' },
        ...(card.alternateGreetings ?? []).map((g, idx) => ({
          uid: `greeting_${idx + 1}`,
          comment: `备用开场白 #${idx + 1}`,
          keys: ['alternateGreetings', 'greeting'],
          constant: false,
          enabled: true,
          isDynamicScript: false,
          content: g || '',
        })),
      ];
      entries = fieldList.filter((e) => e.content.length > 0);
    } else if (source === 'lorebook') {
      if (!targetId) return { content: [{ type: 'text', text: '缺少 targetId (lorebookId)' }], isError: true };
      const lb = storage.getLorebook(targetId);
      if (!lb) return { content: [{ type: 'text', text: `未找到世界书 ${targetId}` }], isError: true };
      label = lb.name;
      entries = lb.entries.map((e) => ({
        uid: String(e.uid),
        comment: e.comment || '(无备注)',
        keys: e.keys ?? [],
        constant: Boolean(e.constant),
        enabled: e.enabled !== false,
        isDynamicScript: (e.content || '').includes('@@preprocessing') || /<%[\s\S]*?%>/.test(e.content || ''),
        content: e.content || '',
      }));
    } else {
      const refRoots = [
        { dir: path.join(storage.rootDir, 'forge', 'references'), source: 'forge/references' },
        { dir: path.join(process.cwd(), 'antigravity-card'), source: 'antigravity-card' },
        { dir: path.join(process.cwd(), '写卡助手'), source: '写卡助手' },
      ];
      const availableRefs = listForgeReferenceFiles(refRoots);
      const rawRef = (referencePath ?? '').trim();
      if (!rawRef) {
        const listText =
          availableRefs.length === 0
            ? '当前本地参考目录中未找到任何 JSON 参考文件。'
            : `📚 可用本地参考文件（共 ${availableRefs.length} 份，可传文件名或完整 referencePath）：\n` +
              availableRefs.map((r) => `- ${r.name} (${r.source}, ${Math.round(r.size / 1024)}KB) | referencePath="${r.path}"`).join('\n');
        return {
          content: [{ type: 'text', text: listText }],
          structuredContent: { availableRefs },
        };
      }

      // Support exact full path, bare filename, or partial case-insensitive filename match within allowed roots
      let resolved = path.resolve(rawRef);
      const allowedRoots = refRoots.map((r) => path.resolve(r.dir));
      const isInAllowed = (candidate: string) =>
        allowedRoots.some(
          (root) =>
            candidate.toLowerCase().startsWith(root.toLowerCase() + path.sep) ||
            candidate.toLowerCase() === root.toLowerCase(),
        );

      if (!isInAllowed(resolved) || !fs.existsSync(resolved)) {
        const qLower = path.basename(rawRef).toLowerCase();
        const exact = availableRefs.find((r) => r.name.toLowerCase() === qLower);
        const partial =
          exact ||
          availableRefs.find((r) => r.name.toLowerCase().includes(qLower)) ||
          availableRefs.find((r) => r.path.toLowerCase().includes(rawRef.toLowerCase()));
        if (partial) {
          resolved = partial.path;
        }
      }

      if (!isInAllowed(resolved)) {
        return {
          content: [
            {
              type: 'text',
              text:
                `未在允许的本地参考目录中找到「${rawRef}」。可用文件：\n` +
                availableRefs.map((r) => `- ${r.name}`).join('\n'),
            },
          ],
          isError: true,
        };
      }
      label = path.basename(resolved);
      entries = loadReferenceEntries(resolved);
    }

    const uidSet = new Set((uids ?? []).map((u) => u.trim()).filter(Boolean));
    const q = (query ?? '').trim().toLowerCase();
    let matched = entries;
    if (uidSet.size > 0) {
      matched = entries.filter((e) => uidSet.has(e.uid));
    } else if (q) {
      matched = entries.filter(
        (e) =>
          e.uid.toLowerCase() === q ||
          e.comment.toLowerCase().includes(q) ||
          e.keys.some((k) => k.toLowerCase().includes(q)) ||
          e.content.toLowerCase().includes(q),
      );
    }

    if (indexOnly) {
      const cap = limit ?? 200;
      const idxEntries = matched.slice(0, cap).map((e) => ({
        uid: e.uid,
        comment: e.comment,
        keys: e.keys,
        constant: e.constant,
        enabled: e.enabled,
        isDynamicScript: e.isDynamicScript,
        fullLength: e.content.length,
      }));
      const text = [
        `📑 目录索引｜${label}（共 ${entries.length} 条，命中 ${matched.length} 条，展示前 ${idxEntries.length} 条）`,
        ...idxEntries.map(
          (e) =>
            `- [uid=${e.uid}] ${e.comment} | ${e.constant ? '常驻' : `绿灯 keys=${JSON.stringify(e.keys.slice(0, 4))}`} | ${e.enabled ? '开' : '关'}${e.isDynamicScript ? ' · EJS脚本' : ''} | ${e.fullLength}字`,
        ),
      ].join('\n');
      return {
        content: [{ type: 'text', text }],
        structuredContent: { label, totalEntries: entries.length, matchedCount: matched.length, indexOnly: true, entries: idxEntries },
      };
    }

    const cap = limit ?? 8;
    const charCap = maxCharsPerEntry ?? 4000;
    const sliced = matched.slice(0, cap).map((e) => ({
      ...e,
      content: e.content.slice(0, charCap),
      truncated: e.content.length > charCap,
      fullLength: e.content.length,
    }));

    if (sliced.length === 0) {
      return {
        content: [{ type: 'text', text: `在「${label}」中未找到匹配条目（总计 ${entries.length} 条）。` }],
        structuredContent: { label, totalEntries: entries.length, matchedCount: 0, entries: [] },
      };
    }

    const text = [
      `📖 精读结果｜${label}（命中 ${matched.length} 条，展示前 ${sliced.length} 条）`,
      ...sliced.map(
        (e) =>
          `\n--- [uid=${e.uid}] ${e.comment} (${e.constant ? '常驻' : `绿灯 keys=${JSON.stringify(e.keys)}`}${e.isDynamicScript ? ' · EJS脚本' : ''}, ${e.fullLength}字) ---\n${e.content}${e.truncated ? '\n...(已按 maxCharsPerEntry 截断)...' : ''}`,
      ),
    ].join('\n');

    return {
      content: [{ type: 'text', text }],
      structuredContent: { label, totalEntries: entries.length, matchedCount: matched.length, entries: sliced },
    };
  },
);

server.registerTool(
  'forge_commit_reply',
  {
    title: 'Commit Isolated World-Forge Console Reply & Staged Patch',
    description:
      'Used exclusively by the isolated `world-forge` subagent to deliver its full reply and optional incremental lorebook/card patch directly to the side-pane Forge Console without leaking NSFW or raw drafts into the main chat.',
    inputSchema: {
      conversationId: z.string().optional(),
      reply: z.string().min(1),
      stagedPatch: z
        .object({
          targetType: z.enum(['card', 'lorebook', 'embedded_lorebook']),
          targetId: z.string().min(1),
          targetName: z.string().min(1),
          summary: z.string().min(1),
          lorebookOps: z.array(ForgeLorebookPatchOpSchema).optional(),
          cardPatch: ForgeCardFieldPatchSchema.optional(),
        })
        .optional(),
    },
  },
  async ({ conversationId, reply, stagedPatch }) => {
    const config = storage.getConfig();
    const targetConvId = resolvePanelConversationId(conversationId) || DEFAULT_SESSION_ID;
    const activeCtx = storage.resolveActiveContext(targetConvId, config);
    const session =
      activeCtx.isWindowBound && targetConvId !== DEFAULT_SESSION_ID
        ? storage.getSession(targetConvId)
        : storage.getSession(DEFAULT_SESSION_ID);

    const now = new Date().toISOString();
    const lintWarnings = stagedPatch ? lintForgeStagedPatch(stagedPatch) : [];
    const fullPatch = stagedPatch
      ? {
          id: `fpatch_${crypto.randomBytes(4).toString('hex')}`,
          ...stagedPatch,
          ...(lintWarnings.length > 0 ? { lintWarnings } : {}),
          createdAt: now,
        }
      : undefined;

    session.forgeChat = [
      ...(session.forgeChat ?? []),
      {
        id: `fmsg_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        role: 'forge' as const,
        content: reply.trim(),
        ...(fullPatch ? { stagedPatch: fullPatch } : {}),
        createdAt: now,
      },
    ].slice(-60);
    if (fullPatch) {
      session.pendingForgePatch = fullPatch;
    }
    session.activeTask = {
      kind: 'forge',
      phase: 'done',
      label: fullPatch ? '✓ 工坊提案待审批' : '✓ 工坊回复已送达',
      startedAt: session.activeTask?.startedAt ?? Date.now(),
      updatedAt: Date.now(),
      toolCalls: session.activeTask?.toolCalls,
      committedChars: reply.trim().length,
    };
    storage.saveSession(session);

    const opCount =
      (fullPatch?.lorebookOps?.length ?? 0) +
      (fullPatch?.cardPatch ? Object.keys(fullPatch.cardPatch).length : 0);
    return {
      content: [
        {
          type: 'text',
          text: fullPatch
            ? `🧪 工坊回复与增量提案已送达侧边栏（含 ${opCount} 项修改待审批）`
            : '🧪 工坊回复已送达侧边栏',
        },
      ],
      structuredContent: { ok: true, hasPatch: Boolean(fullPatch), opCount },
    };
  },
);


server.registerTool(
  'canon_read',
  {
    title: 'Read or Search Multi-Volume Canon Shelf',
    description:
      'Shared multi-volume original-work reader for both World-Forge (`world-forge`) and Novel Simulation (`director-advisor` / `story-writer`). Supports listing series, inspecting full multi-volume chapter TOC with character appearance tags, reading a specific chapter, or searching keywords/quotes across all volumes.',
    inputSchema: {
      mode: z.enum(['list_series', 'toc', 'chapter', 'search']),
      seriesId: z.string().optional(),
      volumeIndex: z.number().int().min(0).optional(),
      chapterIndex: z.number().int().min(0).optional(),
      query: z.string().optional(),
      offset: z.number().int().min(0).optional(),
      maxChars: z.number().int().min(500).max(16000).optional(),
    },
  },
  async ({ mode, seriesId, volumeIndex, chapterIndex, query, offset, maxChars }) => {
    touchActiveTaskTool(mode === 'search' ? '搜原著' : '读原著');
    const all = canonShelf.listSeries();
    if (mode === 'list_series' || !seriesId) {
      const text =
        all.length === 0
          ? '📚 当前原著书架为空（可在侧边栏「🧪 工坊」上传原著 TXT/MD 多卷底本）。'
          : `📚 原著多本书架（共 ${all.length} 部）：\n` +
            all
              .map(
                (cs) =>
                  `- 《${cs.title}》 | seriesId="${cs.seriesId}" | ${cs.volumes.length} 卷 / ${cs.volumes.reduce((n, v) => n + v.chapterCount, 0)} 章${cs.styleProfile ? ' | 已配文风卡' : ''}`,
              )
              .join('\n');
      return { content: [{ type: 'text', text }], structuredContent: { series: all } };
    }

    const cs = canonShelf.getSeries(seriesId);
    if (!cs) {
      return { content: [{ type: 'text', text: `未找到书架 ${seriesId}` }], isError: true };
    }

    if (mode === 'toc') {
      const lines: string[] = [`📑 《${cs.title}》多卷目录树（seriesId="${cs.seriesId}"）`];
      if (cs.styleProfile) {
        lines.push(formatWorkStyleProfileBlock(cs.styleProfile, cs.title));
      }
      for (const v of cs.volumes) {
        lines.push(`\n### 第 ${v.volumeIndex} 卷（volumeIndex=${v.volumeIndex}）：${v.title}（共 ${v.chapterCount} 章，${v.totalChars} 字）`);
        if (v.volumeSummary) lines.push(`> 卷提要：${v.volumeSummary}`);
        for (const c of v.chapters) {
          const charsTag = c.detectedCharacters.length > 0 ? ` [人物: ${c.detectedCharacters.slice(0, 6).join('/')}]` : '';
          const sumTag = c.summary ? ` — ${c.summary.slice(0, 80)}` : '';
          lines.push(`  - [chapterIndex=${c.index}] ${c.title} (${c.charCount}字)${charsTag}${sumTag}`);
        }
      }
      if (cs.notes.length > 0) {
        lines.push(`\n### 已沉淀考据笔记（${cs.notes.length} 条）`);
        for (const n of cs.notes) {
          lines.push(`- 【${n.topic}】：${n.content.slice(0, 300)}`);
        }
      }
      return { content: [{ type: 'text', text: lines.join('\n') }], structuredContent: { series: cs } };
    }

    if (mode === 'chapter') {
      const vIdx = volumeIndex ?? 0;
      const cIdx = chapterIndex ?? 0;
      const rd = canonShelf.readChapterText(seriesId, vIdx, cIdx);
      if (!rd) {
        return { content: [{ type: 'text', text: `未找到 volumeIndex=${vIdx}, chapterIndex=${cIdx}` }], isError: true };
      }
      const start = offset ?? 0;
      const cap = maxChars ?? 10000;
      const slice = rd.text.slice(start, start + cap);
      const more = start + cap < rd.text.length ? `\n...(剩余 ${rd.text.length - (start + cap)} 字，可传 offset=${start + cap} 继续读取)...` : '';
      const header = `📖 《${cs.title}》 · ${rd.volume.title} · ${rd.chapter.title}（全章 ${rd.text.length} 字，offset=${start}）`;
      return {
        content: [{ type: 'text', text: `${header}\n\n${slice}${more}` }],
        structuredContent: {
          volumeIndex: vIdx,
          chapterIndex: cIdx,
          chapterTitle: rd.chapter.title,
          totalLength: rd.text.length,
          offset: start,
          text: slice,
        },
      };
    }

    // mode === 'search'
    const hits = canonShelf.searchAcrossSeries(seriesId, query ?? '', 8);
    const text =
      hits.length === 0
        ? `在《${cs.title}》全书架中未搜到「${query ?? ''}」。`
        : `🔍 《${cs.title}》跨卷搜索「${query}」（命中前 ${hits.length} 处）：\n` +
          hits
            .map(
              (h, i) =>
                `\n[${i + 1}] ${h.volumeTitle} (volumeIndex=${h.volumeIndex}) · ${h.chapterTitle} (chapterIndex=${h.chapterIndex}):\n${h.snippet}`,
            )
            .join('\n');
    return { content: [{ type: 'text', text }], structuredContent: { hits } };
  },
);

server.registerTool(
  'canon_save_summary',
  {
    title: 'Save Distilled Summary, Research Note, or Style Profile to Canon Shelf',
    description:
      'Allows `world-forge`, `director-advisor`, or `story-writer` to persist chapter/volume summaries, cross-volume research notes, or a 5-dimension Work Style & Essence Profile back into the Canon Shelf so future turns reuse it without re-reading raw chapters.',
    inputSchema: {
      seriesId: z.string().min(1),
      volumeIndex: z.number().int().min(0).optional(),
      chapterIndex: z.number().int().min(0).optional(),
      summary: z.string().optional(),
      note: z
        .object({
          topic: z.string().min(1),
          content: z.string().min(1),
          sourceRefs: z.array(z.string()).optional(),
        })
        .optional(),
      styleProfile: z
        .object({
          essenceAndAppeal: z.string().optional(),
          povAndRhythm: z.string().optional(),
          motifsAndBlacklist: z.string().optional(),
          dialogueAndChemistry: z.string().optional(),
          canonicalExcerpts: z.string().optional(),
        })
        .optional(),
    },
  },
  async (args) => {
    const updated = canonShelf.saveSummaryOrStyle(args);
    if (!updated) {
      return { content: [{ type: 'text', text: `未找到原著书架 ${args.seriesId}` }], isError: true };
    }
    return {
      content: [{ type: 'text', text: `✅ 已将归纳内容沉淀至原著书架《${updated.title}》` }],
      structuredContent: { ok: true, seriesId: updated.seriesId },
    };
  },
);

// --- App-Only Tools (hidden from model, called by Side-Pane MCP App) ---

const APP_ONLY_META = { ui: { visibility: ['app'] as const } };

type AppActionExtra = { signal?: AbortSignal };
type AppActionResult = {
  content: Array<{ type: 'text'; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

interface RegisteredAppAction {
  schema: z.ZodObject<z.ZodRawShape>;
  handler: (args: Record<string, unknown>, extra: AppActionExtra) => Promise<AppActionResult> | AppActionResult;
}

const appActions = new Map<string, RegisteredAppAction>();

function registerAppAction<TShape extends z.ZodRawShape>(
  name: string,
  config: {
    title?: string;
    description?: string;
    inputSchema: TShape;
    _meta?: typeof APP_ONLY_META;
  },
  handler: (
    args: z.infer<z.ZodObject<TShape>>,
    extra: AppActionExtra,
  ) => Promise<AppActionResult> | AppActionResult,
) {
  appActions.set(name, {
    schema: z.object(config.inputSchema),
    handler: handler as RegisteredAppAction['handler'],
  });
}

server.registerTool(
  'story_app_call',
  {
    title: 'TavernInAGY App Action',
    description: 'Unified side-pane action dispatcher for TavernInAGY MCP App.',
    inputSchema: {
      action: z.string(),
      params: z.record(z.string(), z.unknown()).optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ action, params }, extra) => {
    const entry = appActions.get(action);
    if (!entry) {
      throw new Error(`Unknown app action: ${action}`);
    }
    const parsed = entry.schema.parse(params ?? {});
    return entry.handler(parsed, extra);
  },
);

registerAppAction(
  'story_app_bootstrap',
  {
    title: 'Bootstrap App Data',
    description: 'Fetch all cards, presets, lorebooks, config, MVU stat_data, story turns, and session state for the side-pane UI.',
    inputSchema: {
      conversationId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ conversationId }) => ({
    content: [{ type: 'text', text: 'ok' }],
    structuredContent: buildBootstrapPayload({ conversationId }),
  }),
);

registerAppAction(
  'story_app_poll_sync',
  {
    title: 'Lightweight Floor & Auto-Run Sync Probe',
    description:
      'Ultra-lightweight probe returning only the latest floor id/count and Auto-Director status so the side-pane can detect subagent commits in real time without fetching full bootstrap payloads.',
    inputSchema: {
      conversationId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ conversationId }) => {
    const config = storage.getConfig();
    const targetConvId = resolvePanelConversationId(conversationId) || DEFAULT_SESSION_ID;
    const activeCtx = storage.resolveActiveContext(targetConvId, config);
    const session =
      activeCtx.isWindowBound && targetConvId !== DEFAULT_SESSION_ID
        ? storage.getSession(targetConvId)
        : storage.getSession(DEFAULT_SESSION_ID);
    const storyKey = getActiveStoryKey(config, targetConvId);
    const turns = storyLog.readTurns(storyKey);
    const latest = turns[turns.length - 1];
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: {
        storyKey,
        turnCount: turns.length,
        lastTurnId: latest?.turnId ?? null,
        totalNarrativeChars: turns.reduce((s, t) => s + (t.narrative?.length ?? 0), 0),
        lastTurnIndex: latest?.index ?? 0,
        autoRunId: session.autoRun?.runId ?? null,
        autoRunStatus: session.autoRun?.status ?? null,
        autoRunCompleted: session.autoRun?.completedTurns ?? 0,
        autoRunUpdatedAt: session.autoRun?.updatedAt ?? null,
        directorChatCount: (session.directorChat ?? []).length,
        forgeChatCount: (session.forgeChat ?? []).length,
        pendingForgePatchId: session.pendingForgePatch?.id ?? null,
        activeTask: resolveLiveActiveTask(session),
      },
    };
  },
);

function serializeWorldbookEntryForSandbox(e: Lorebook['entries'][number]) {
  return {
    uid: e.uid,
    name: e.comment,
    comment: e.comment,
    enabled: e.enabled,
    disable: !e.enabled,
    content: e.content,
    keys: e.keys,
    secondary_keys: e.secondaryKeys,
    constant: e.constant,
    selective: e.selective,
    selective_logic: e.selectiveLogic,
    order: e.order,
    position: e.position,
    depth: e.depth,
    role: e.role,
    case_sensitive: e.caseSensitive,
    match_whole_words: e.matchWholeWords,
    exclude_recursion: e.excludeRecursion,
    prevent_recursion: e.preventRecursion,
    delay_until_recursion: e.delayUntilRecursion,
    strategy: {
      type: e.constant ? ('constant' as const) : ('selective' as const),
      keys: e.keys,
      keys_secondary: {
        logic:
          e.selectiveLogic === 3
            ? 'and_all'
            : e.selectiveLogic === 2
              ? 'not_any'
              : e.selectiveLogic === 1
                ? 'not_all'
                : 'and_any',
        keys: e.secondaryKeys,
      },
      scan_depth: e.scanDepth ?? ('same_as_global' as const),
    },
  };
}

function normalizeSandboxEntryToLorebookEntry(
  raw: Record<string, unknown>,
  fallbackIndex: number,
): Lorebook['entries'][number] {
  const strat =
    raw.strategy && typeof raw.strategy === 'object'
      ? (raw.strategy as Record<string, unknown>)
      : null;
  const stratSec =
    strat?.keys_secondary && typeof strat.keys_secondary === 'object'
      ? (strat.keys_secondary as Record<string, unknown>)
      : null;
  const keys = Array.isArray(raw.keys)
    ? raw.keys.map(String)
    : Array.isArray(strat?.keys)
      ? (strat.keys as unknown[]).map(String)
      : [];
  const secondaryKeys = Array.isArray(raw.secondary_keys)
    ? raw.secondary_keys.map(String)
    : Array.isArray(raw.secondaryKeys)
      ? raw.secondaryKeys.map(String)
      : Array.isArray(stratSec?.keys)
        ? (stratSec.keys as unknown[]).map(String)
        : [];
  const constant =
    typeof raw.constant === 'boolean'
      ? raw.constant
      : strat?.type === 'constant';
  const enabled =
    typeof raw.enabled === 'boolean'
      ? raw.enabled
      : typeof raw.disable === 'boolean'
        ? !raw.disable
        : true;
  const rawLogic = raw.selective_logic ?? raw.selectiveLogic;
  let selectiveLogic: 0 | 1 | 2 | 3 = 0;
  if (rawLogic === 1 || rawLogic === 2 || rawLogic === 3) {
    selectiveLogic = rawLogic;
  } else if (stratSec?.logic === 'and_all') {
    selectiveLogic = 3;
  } else if (stratSec?.logic === 'not_any') {
    selectiveLogic = 2;
  } else if (stratSec?.logic === 'not_all') {
    selectiveLogic = 1;
  }
  const posRaw = String(raw.position ?? 'after_char');
  const position: 'before_char' | 'after_char' | 'in_chat' =
    posRaw === 'before_char' || posRaw === 'in_chat' ? posRaw : 'after_char';
  const roleRaw = raw.role;
  const role: 'system' | 'user' | 'assistant' | undefined =
    roleRaw === 'system' || roleRaw === 'user' || roleRaw === 'assistant' ? roleRaw : undefined;
  return {
    uid:
      raw.uid !== undefined && raw.uid !== null && String(raw.uid) !== ''
        ? String(raw.uid)
        : `wb-${Date.now()}-${fallbackIndex}`,
    keys,
    secondaryKeys,
    selective: typeof raw.selective === 'boolean' ? raw.selective : !constant,
    selectiveLogic,
    constant,
    content: typeof raw.content === 'string' ? raw.content : '',
    comment:
      typeof raw.comment === 'string'
        ? raw.comment
        : typeof raw.name === 'string'
          ? raw.name
          : '',
    enabled,
    order: typeof raw.order === 'number' && !Number.isNaN(raw.order) ? raw.order : 100,
    position,
    depth: typeof raw.depth === 'number' ? raw.depth : undefined,
    role,
    caseSensitive:
      typeof raw.case_sensitive === 'boolean'
        ? raw.case_sensitive
        : typeof raw.caseSensitive === 'boolean'
          ? raw.caseSensitive
          : undefined,
    matchWholeWords:
      typeof raw.match_whole_words === 'boolean'
        ? raw.match_whole_words
        : typeof raw.matchWholeWords === 'boolean'
          ? raw.matchWholeWords
          : undefined,
    excludeRecursion:
      typeof raw.exclude_recursion === 'boolean'
        ? raw.exclude_recursion
        : typeof raw.excludeRecursion === 'boolean'
          ? raw.excludeRecursion
          : undefined,
    preventRecursion:
      typeof raw.prevent_recursion === 'boolean'
        ? raw.prevent_recursion
        : typeof raw.preventRecursion === 'boolean'
          ? raw.preventRecursion
          : undefined,
    delayUntilRecursion:
      typeof raw.delay_until_recursion === 'boolean'
        ? raw.delay_until_recursion
        : typeof raw.delayUntilRecursion === 'boolean'
          ? raw.delayUntilRecursion
          : undefined,
    scanDepth:
      typeof strat?.scan_depth === 'number'
        ? strat.scan_depth
        : typeof raw.scanDepth === 'number'
          ? raw.scanDepth
          : undefined,
  };
}

registerAppAction(
  'story_app_get_card_frontend',
  {
    title: 'Get Active Card Frontend Assets',
    description: 'Fetch the active card HTML status-bar regexes, tavern_helper scripts, worldbook snapshots, and custom extensions for the side-pane TavernHelper shim.',
    inputSchema: {
      cardId: z.string().optional(),
      conversationId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ cardId, conversationId }) => {
    const config = storage.getConfig();
    const activeCtx = storage.resolveActiveContext(conversationId, config);
    const id = cardId ?? activeCtx.cardId;
    const card = id ? storage.getCard(id) : null;
    if (!card) {
      return {
        content: [{ type: 'text', text: 'no active card' }],
        structuredContent: {
          htmlTemplates: [],
          helperScripts: [],
          customExtensions: {},
          worldbookNames: [],
          charWorldbookName: null,
        },
      };
    }
    const htmlTemplates = (card.regexScripts ?? [])
      .filter((r) => !r.disabled && isHtmlBeautifyRegex(r.replaceString))
      .map((r) => ({
        name: r.scriptName,
        findRegex: r.findRegex,
        html: r.replaceString
          .replace(/^\s*```(?:html)?\s*/i, '')
          .replace(/\s*```\s*$/i, ''),
      }));

    const activePreset = activeCtx.presetId ? storage.getPreset(activeCtx.presetId) : null;
    const helperScripts = [
      ...storage.getGlobalHelperScripts().filter((s) => s.enabled),
      ...(activePreset?.tavernHelperScripts ?? []).filter((s) => s.enabled),
      ...(card.tavernHelperScripts ?? []).filter((s) => s.enabled),
    ];

    // Send only lightweight worldbook names at bootstrap; full entries are fetched on-demand via
    // `story_app_get_worldbook` so huge worldbooks are never truncated or bloat startup payloads.
    const worldbookNames: string[] = [];
    if (card.embeddedLorebook?.name) {
      worldbookNames.push(card.embeddedLorebook.name);
    }
    for (const lb of storage.resolveEffectiveLorebooks(card, config)) {
      if (lb.name && !worldbookNames.includes(lb.name)) {
        worldbookNames.push(lb.name);
      }
    }

    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: {
        cardId: card.id,
        cardName: card.name,
        htmlTemplates,
        helperScripts,
        customExtensions: card.customExtensions ?? {},
        worldbookNames,
        charWorldbookName: card.embeddedLorebook?.name ?? null,
        charData: {
          name: card.name,
          description: card.description,
          personality: card.personality,
          scenario: card.scenario,
          first_mes: card.firstMessage,
          tags: card.tags,
        },
      },
    };
  },
);

registerAppAction(
  'story_app_get_worldbook',
  {
    title: 'Get Single Worldbook Entries On Demand',
    description: 'Fetch full untruncated entries for a single worldbook (embedded or external) when requested by sandbox getWorldbook().',
    inputSchema: {
      bookName: z.string(),
      conversationId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ bookName, conversationId }) => {
    const config = storage.getConfig();
    const activeCtx = storage.resolveActiveContext(conversationId, config);
    const target = bookName.trim();
    const card = activeCtx.cardId ? storage.getCard(activeCtx.cardId) : null;
    if (
      target &&
      card?.embeddedLorebook &&
      (card.embeddedLorebook.name === target || card.embeddedLorebook.id === target)
    ) {
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: {
          found: true,
          bookName: card.embeddedLorebook.name,
          entries: card.embeddedLorebook.entries.map(serializeWorldbookEntryForSandbox),
        },
      };
    }
    const matched = storage
      .listLorebooks()
      .find((b) => b.name === target || b.id === target);
    if (matched) {
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: {
          found: true,
          bookName: matched.name,
          entries: matched.entries.map(serializeWorldbookEntryForSandbox),
        },
      };
    }
    return {
      content: [{ type: 'text', text: 'not found' }],
      structuredContent: {
        found: false,
        bookName: target,
        entries: [],
      },
    };
  },
);

registerAppAction(
  'story_app_replace_worldbook_entries',
  {
    title: 'Replace Worldbook Entries from Sandbox Script',
    description: 'Persist worldbook entry updates triggered by JS-Slash-Runner worldbook APIs (replaceWorldbook / updateWorldbookWith / createWorldbookEntries / deleteWorldbookEntries).',
    inputSchema: {
      bookName: z.string(),
      entries: z.array(z.record(z.string(), z.unknown())),
      allowEmpty: z.boolean().optional(),
      cardId: z.string().optional(),
      receiptOnly: z.boolean().optional(),
      conversationId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ bookName, entries, allowEmpty, cardId, receiptOnly, conversationId }) => {
    const config = storage.getConfig();
    const activeCtx = storage.resolveActiveContext(conversationId, config);
    if (cardId !== undefined && (activeCtx.cardId ?? '') !== cardId) {
      return {
        isError: true,
        content: [{ type: 'text', text: '角色已切换，已取消过期的世界书写入' }],
      };
    }
    const card = activeCtx.cardId ? storage.getCard(activeCtx.cardId) : null;
    const isEmbeddedMatch = Boolean(
      bookName &&
        card?.embeddedLorebook &&
        (card.embeddedLorebook.name === bookName || card.embeddedLorebook.id === bookName),
    );
    const allBooks = isEmbeddedMatch ? [] : storage.listLorebooks();
    const matched = isEmbeddedMatch ? undefined : allBooks.find((b) => b.name === bookName || b.id === bookName);
    const previous = isEmbeddedMatch ? (card?.embeddedLorebook?.entries ?? []) : (matched?.entries ?? []);
    const byUid = new Map(previous.map((e) => [e.uid, e]));
    const normalizedEntries = JSON.parse(
      JSON.stringify(
        entries.map((e, idx) => {
          const normalized = normalizeSandboxEntryToLorebookEntry(e, idx);
          const prior = byUid.get(normalized.uid);
          return { ...prior, ...normalized };
        }),
      ),
    ) as Lorebook['entries'];

    if (isEmbeddedMatch && card?.embeddedLorebook) {
      if (normalizedEntries.length === 0 && card.embeddedLorebook.entries.length > 0 && allowEmpty !== true) {
        return {
          isError: true,
          content: [{ type: 'text', text: `refused to wipe non-empty embedded worldbook ${card.embeddedLorebook.name} without allowEmpty=true` }],
        };
      }
      const changed = !isDeepStrictEqual(card.embeddedLorebook.entries, normalizedEntries);
      if (changed) {
        card.embeddedLorebook.entries = normalizedEntries;
        storage.saveCard(card);
      }
      const constantCount = normalizedEntries.filter((e) => e.constant && e.enabled).length;
      return {
        content: [{ type: 'text', text: `${changed ? 'updated' : 'unchanged'} embedded worldbook ${card.embeddedLorebook.name}` }],
        structuredContent: receiptOnly
          ? {
              saved: true,
              changed,
              bookName: card.embeddedLorebook.name,
              embeddedCardId: card.id,
              entryCount: normalizedEntries.length,
              constantCount,
              embeddedEntries: changed
                ? normalizedEntries.map((e) => ({
                    uid: e.uid,
                    comment: e.comment,
                    keys: e.keys,
                    constant: e.constant,
                    enabled: e.enabled,
                    order: e.order,
                  }))
                : undefined,
            }
          : buildBootstrapPayload({ conversationId }),
      };
    }
    if (matched) {
      if (normalizedEntries.length === 0 && matched.entries.length > 0 && allowEmpty !== true) {
        return {
          isError: true,
          content: [{ type: 'text', text: `refused to wipe non-empty worldbook ${matched.name} without allowEmpty=true` }],
        };
      }
      const changed = !isDeepStrictEqual(matched.entries, normalizedEntries);
      if (changed) {
        matched.entries = normalizedEntries;
        storage.saveLorebook(matched);
      }
      const constantCount = normalizedEntries.filter((e) => e.constant && e.enabled).length;
      return {
        content: [{ type: 'text', text: `${changed ? 'updated' : 'unchanged'} worldbook ${matched.name}` }],
        structuredContent: receiptOnly
          ? {
              saved: true,
              changed,
              bookName: matched.name,
              bookId: matched.id,
              entryCount: normalizedEntries.length,
              constantCount,
            }
          : buildBootstrapPayload({ conversationId }),
      };
    }
    return {
      content: [{ type: 'text', text: `worldbook not found: ${bookName}` }],
      structuredContent: buildBootstrapPayload({ conversationId }),
    };
  },
);

function listAvailableWorldbookNames(conversationId?: string): string[] {
  const cfg = storage.getConfig();
  const ctx = storage.resolveActiveContext(conversationId, cfg);
  const card = ctx.cardId ? storage.getCard(ctx.cardId) : null;
  const names: string[] = [];
  if (card?.embeddedLorebook?.name) names.push(card.embeddedLorebook.name);
  for (const book of storage.listLorebooks()) {
    if (book.name && !names.includes(book.name)) names.push(book.name);
  }
  return names;
}

registerAppAction(
  'story_app_create_worldbook',
  {
    title: 'Create External Worldbook from Helper Script',
    description: 'Create a new standalone lorebook from TavernHelper createWorldbook / createLorebook.',
    inputSchema: {
      name: z.string(),
      entries: z.array(z.record(z.string(), z.unknown())).optional(),
      conversationId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ name, entries, conversationId }) => {
    const trimmed = name.trim();
    if (!trimmed) {
      return {
        content: [{ type: 'text', text: 'worldbook name cannot be empty' }],
        structuredContent: { ok: false, created: false, error: '世界书名称不能为空', worldbookNames: listAvailableWorldbookNames(conversationId) },
      };
    }
    const existing = storage.listLorebooks().find((b) => b.name === trimmed || b.id === trimmed);
    const cfg = storage.getConfig();
    const ctx = storage.resolveActiveContext(conversationId, cfg);
    const card = ctx.cardId ? storage.getCard(ctx.cardId) : null;
    if (existing || (card?.embeddedLorebook && card.embeddedLorebook.name === trimmed)) {
      return {
        content: [{ type: 'text', text: `worldbook already exists: ${trimmed}` }],
        structuredContent: { ok: true, created: false, name: trimmed, worldbookNames: listAvailableWorldbookNames(conversationId) },
      };
    }
    const book = parseLorebookJson({ name: trimmed, entries: [] }, trimmed);
    if (Array.isArray(entries) && entries.length > 0) {
      book.entries = entries.map((e, idx) => normalizeSandboxEntryToLorebookEntry(e, idx));
    }
    storage.saveLorebook(book);
    return {
      content: [{ type: 'text', text: `created worldbook ${book.name}` }],
      structuredContent: {
        ok: true,
        created: true,
        bookId: book.id,
        name: book.name,
        worldbookNames: listAvailableWorldbookNames(conversationId),
      },
    };
  },
);

registerAppAction(
  'story_app_delete_worldbook',
  {
    title: 'Delete External Worldbook from Helper Script',
    description: 'Delete a standalone lorebook from TavernHelper deleteWorldbook / deleteLorebook.',
    inputSchema: {
      name: z.string(),
      conversationId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ name, conversationId }) => {
    const trimmed = name.trim();
    if (!trimmed) {
      return {
        content: [{ type: 'text', text: 'worldbook name cannot be empty' }],
        structuredContent: { ok: false, deleted: false, name: '', worldbookNames: listAvailableWorldbookNames(conversationId) },
      };
    }
    const matched = storage.listLorebooks().find((b) => b.name === trimmed || b.id === trimmed);
    if (!matched) {
      return {
        content: [{ type: 'text', text: `worldbook not found: ${trimmed}` }],
        structuredContent: { ok: true, deleted: false, name: trimmed, worldbookNames: listAvailableWorldbookNames(conversationId) },
      };
    }
    const deleted = storage.deleteLorebook(matched.id);
    return {
      content: [{ type: 'text', text: deleted ? `deleted worldbook ${matched.name}` : `worldbook not deleted: ${trimmed}` }],
      structuredContent: {
        ok: true,
        deleted,
        bookId: matched.id,
        name: matched.name,
        worldbookNames: listAvailableWorldbookNames(conversationId),
      },
    };
  },
);

registerAppAction(
  'story_app_rebind_char_worldbooks',
  {
    title: 'Rebind Character Worldbooks from Helper Script',
    description: 'Update active external lorebooks bound to the current character (TavernHelper rebindCharWorldbooks).',
    inputSchema: {
      primary: z.string().nullable().optional(),
      additional: z.array(z.string()).optional(),
      conversationId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ primary, additional, conversationId }) => {
    const cfg = storage.getConfig();
    const ctx = storage.resolveActiveContext(conversationId, cfg);
    const card = ctx.cardId ? storage.getCard(ctx.cardId) : null;
    const allBooks = storage.listLorebooks();
    const resolveExternalId = (name: string | null | undefined): string | null => {
      if (!name || !name.trim()) return null;
      const t = name.trim();
      const found = allBooks.find((b) => b.name === t || b.id === t);
      return found ? found.id : null;
    };

    const nextActiveIds: string[] = [];
    const pushUnique = (id: string | null) => {
      if (id && !nextActiveIds.includes(id)) nextActiveIds.push(id);
    };

    const primaryExtId = resolveExternalId(primary);
    pushUnique(primaryExtId);
    for (const addName of additional ?? []) {
      pushUnique(resolveExternalId(addName));
    }

    if (!isDeepStrictEqual(cfg.activeLorebookIds, nextActiveIds)) {
      storage.saveConfig({ activeLorebookIds: nextActiveIds });
    }

    const resolvedPrimary =
      primary === null
        ? null
        : primary && card?.embeddedLorebook?.name === primary.trim()
          ? card.embeddedLorebook.name
          : primaryExtId
            ? (allBooks.find((b) => b.id === primaryExtId)?.name ?? null)
            : (card?.embeddedLorebook?.name ?? null);
    const resolvedAdditional = nextActiveIds
      .map((id) => allBooks.find((b) => b.id === id)?.name)
      .filter((n): n is string => Boolean(n && n !== resolvedPrimary));

    return {
      content: [{ type: 'text', text: 'rebound character worldbooks' }],
      structuredContent: {
        ok: true,
        primary: resolvedPrimary,
        additional: resolvedAdditional,
        activeLorebookIds: nextActiveIds,
        worldbookNames: listAvailableWorldbookNames(conversationId),
      },
    };
  },
);

function findPresetByNameOrInUse(name: string): Preset | null {
  if (typeof name !== 'string') return null;
  const trimmed = name.trim();
  if (!trimmed) return null;
  const cfg = storage.getConfig();
  if (trimmed === 'in_use') {
    return cfg.activePresetId ? storage.getPreset(cfg.activePresetId) : null;
  }
  const presets = storage.listPresets();
  return presets.find((p) => p.name === trimmed) ?? presets.find((p) => p.id === trimmed) ?? null;
}

registerAppAction(
  'story_app_get_preset_full',
  {
    title: 'Get Full Preset in TavernHelper Format',
    description: 'Fetch full preset prompts, settings, and regexes in TavernHelper Preset format.',
    inputSchema: {
      name: z.string(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ name }) => {
    const trimmed = name.trim();
    const preset = findPresetByNameOrInUse(trimmed);
    if (!preset) {
      return {
        content: [{ type: 'text', text: 'not found' }],
        structuredContent: { found: false, name: trimmed, preset: null },
      };
    }
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: {
        found: true,
        presetId: preset.id,
        name: preset.name,
        preset: toTavernPreset(preset, { includeHelperScriptContents: true }),
      },
    };
  },
);

registerAppAction(
  'story_app_replace_preset',
  {
    title: 'Replace Preset from TavernHelper Script',
    description: 'Persist updates to a preset made by TavernHelper preset APIs.',
    inputSchema: {
      name: z.string(),
      preset: z.record(z.string(), z.unknown()).optional(),
      jsonText: z.string().optional(),
      uploadId: z.string().optional(),
      createIfMissing: z.boolean().optional(),
      receiptOnly: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ name, preset: rawPresetInput, jsonText, uploadId, createIfMissing, receiptOnly }) => {
    const rawPayload = uploadId
      ? JSON.parse(consumeUploadPayload(uploadId).replace(/^\uFEFF/, ''))
      : jsonText !== undefined
        ? JSON.parse(jsonText.replace(/^\uFEFF/, ''))
        : rawPresetInput;
    if (!rawPayload || typeof rawPayload !== 'object' || Array.isArray(rawPayload)) {
      throw new Error('Missing or invalid preset payload (expected JSON object)');
    }
    const rawPreset = rawPayload as Record<string, unknown>;
    const trimmed = name.trim();
    if (!trimmed) throw new Error('Preset name cannot be empty');
    const existing = findPresetByNameOrInUse(trimmed);
    if (!existing) {
      if (trimmed === 'in_use') throw new Error('No active preset is currently in use');
      if (!createIfMissing) throw new Error(`Preset not found: ${trimmed}`);
    }
    const cfg = storage.getConfig();
    const active = cfg.activePresetId ? storage.getPreset(cfg.activePresetId) : null;
    const allPresets = storage.listPresets();
    const collected: TavernHelperScript[] = [];
    if (existing?.tavernHelperScripts?.length) collected.push(...existing.tavernHelperScripts);
    for (const p of allPresets) {
      if (p.id === existing?.id || (active && p.id === active.id)) continue;
      if (p.tavernHelperScripts?.length) collected.push(...p.tavernHelperScripts);
    }
    if (active && active.id !== existing?.id && active.tavernHelperScripts?.length) {
      collected.push(...active.tavernHelperScripts);
    }
    const next = fromTavernPreset(rawPreset, existing ?? undefined, {
      id: existing?.id,
      name: existing?.name ?? trimmed,
      fallbackHelperScripts: collected.length > 0 ? collected : undefined,
    });
    const norm = (p: Preset) => JSON.parse(JSON.stringify(p)) as Record<string, unknown>;
    const changed = !existing || !isDeepStrictEqual(norm(existing), norm(next));
    if (changed) {
      storage.savePreset(next);
    }
    const presetNames = storage.listPresets().map((p) => p.name);
    if (receiptOnly) {
      return {
        content: [{ type: 'text', text: changed ? 'preset saved' : 'preset unchanged' }],
        structuredContent: { ok: true, changed, presetId: next.id, name: next.name, preset: toTavernPreset(next), presetNames },
      };
    }
    return {
      content: [{ type: 'text', text: changed ? 'preset saved' : 'preset unchanged' }],
      structuredContent: { ...buildBootstrapPayload(), presetNames },
    };
  },
);

registerAppAction(
  'story_app_load_preset_by_name',
  {
    title: 'Load Preset by Name',
    description: 'Switch the active preset by preset name (TavernHelper loadPreset).',
    inputSchema: {
      name: z.string(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ name }) => {
    const trimmed = name.trim();
    const presetNames = storage.listPresets().map((p) => p.name);
    const preset = findPresetByNameOrInUse(trimmed);
    if (!preset) {
      return {
        content: [{ type: 'text', text: 'not found' }],
        structuredContent: { ok: false, found: false, name: trimmed, presetNames },
      };
    }
    storage.saveConfig({ activePresetId: preset.id });
    return {
      content: [{ type: 'text', text: `loaded preset ${preset.name}` }],
      structuredContent: { ...buildBootstrapPayload(), presetNames },
    };
  },
);

registerAppAction(
  'story_app_delete_preset_by_name',
  {
    title: 'Delete Preset by Name',
    description: 'Delete a preset by name (TavernHelper deletePreset).',
    inputSchema: {
      name: z.string(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ name }) => {
    const currentNames = () => storage.listPresets().map((p) => p.name);
    const trimmed = name.trim();
    if (!trimmed || trimmed === 'in_use') {
      return {
        content: [{ type: 'text', text: 'cannot delete in_use' }],
        structuredContent: { ok: false, deleted: false, presetNames: currentNames() },
      };
    }
    const preset = findPresetByNameOrInUse(trimmed);
    if (!preset) {
      return {
        content: [{ type: 'text', text: 'not found' }],
        structuredContent: { ok: false, deleted: false, presetNames: currentNames() },
      };
    }
    const deleted = storage.deletePreset(preset.id);
    const cfg = storage.getConfig();
    if (deleted && cfg.activePresetId === preset.id) {
      storage.saveConfig({ activePresetId: null });
    }
    return {
      content: [{ type: 'text', text: deleted ? 'deleted' : 'not deleted' }],
      structuredContent: { ok: deleted, deleted, presetId: preset.id, presetNames: currentNames() },
    };
  },
);

registerAppAction(
  'story_app_rename_preset',
  {
    title: 'Rename Preset',
    description: 'Rename a preset by name (TavernHelper renamePreset).',
    inputSchema: {
      name: z.string().optional(),
      oldName: z.string().optional(),
      newName: z.string(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ name, oldName, newName }) => {
    const currentNames = () => storage.listPresets().map((p) => p.name);
    const trimmed = (oldName ?? name ?? '').trim();
    const trimmedNew = newName.trim();
    if (!trimmed || trimmed === 'in_use' || !trimmedNew || trimmedNew === 'in_use') {
      return {
        content: [{ type: 'text', text: 'invalid preset rename' }],
        structuredContent: { ok: false, presetNames: currentNames() },
      };
    }
    const preset = findPresetByNameOrInUse(trimmed);
    if (!preset) {
      return {
        content: [{ type: 'text', text: 'not found' }],
        structuredContent: { ok: false, presetNames: currentNames() },
      };
    }
    const conflict = storage.listPresets().find((p) => p.id !== preset.id && p.name === trimmedNew);
    if (conflict) {
      return {
        content: [{ type: 'text', text: `preset already exists: ${trimmedNew}` }],
        structuredContent: { ok: false, presetNames: currentNames() },
      };
    }
    storage.savePreset({ ...preset, name: trimmedNew });
    return {
      content: [{ type: 'text', text: 'renamed' }],
      structuredContent: { ok: true, presetId: preset.id, name: trimmedNew, presetNames: currentNames() },
    };
  },
);

registerAppAction(
  'story_app_get_regexes',
  {
    title: 'Get Tavern Regexes by Scope',
    description: 'Fetch global, preset, or character regex scripts in TavernHelper TavernRegex format.',
    inputSchema: {
      scope: z.enum(['global', 'preset', 'character']),
      targetName: z.string().optional(),
      conversationId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ scope, targetName, conversationId }) => {
    if (scope === 'global') {
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: { found: true, scope, regexes: storage.getGlobalRegexScripts().map((r, i) => toTavernRegex(r, i)) },
      };
    }
    if (scope === 'preset') {
      const preset = findPresetByNameOrInUse(targetName ?? 'in_use');
      if (!preset) {
        return { content: [{ type: 'text', text: 'not found' }], structuredContent: { found: false, scope, regexes: [] } };
      }
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: { found: true, scope, name: preset.name, regexes: (preset.regexScripts ?? []).map((r, i) => toTavernRegex(r, i)) },
      };
    }
    const cfg = storage.getConfig();
    const ctx = storage.resolveActiveContext(conversationId, cfg);
    const card =
      !targetName || targetName === 'current'
        ? (ctx.cardId ? storage.getCard(ctx.cardId) : null)
        : storage.listCards().find((c) => c.name === targetName || c.avatar === targetName || `${c.name}.png` === targetName) ?? null;
    if (!card) {
      return { content: [{ type: 'text', text: 'not found' }], structuredContent: { found: false, scope, regexes: [] } };
    }
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: { found: true, scope, name: card.name, regexes: (card.regexScripts ?? []).map((r, i) => toTavernRegex(r, i)) },
    };
  },
);

registerAppAction(
  'story_app_replace_regexes',
  {
    title: 'Replace Tavern Regexes from Helper Script',
    description: 'Persist updates to global, preset, or character regex scripts from TavernHelper replaceTavernRegexes.',
    inputSchema: {
      scope: z.enum(['global', 'preset', 'character']),
      targetName: z.string().optional(),
      regexes: z.array(z.record(z.string(), z.unknown())).optional(),
      jsonText: z.string().optional(),
      uploadId: z.string().optional(),
      receiptOnly: z.boolean().optional(),
      conversationId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ scope, targetName, regexes, jsonText, uploadId, receiptOnly, conversationId }) => {
    const rawList = uploadId
      ? JSON.parse(consumeUploadPayload(uploadId).replace(/^\uFEFF/, ''))
      : jsonText !== undefined
        ? JSON.parse(jsonText.replace(/^\uFEFF/, ''))
        : regexes;
    if (!Array.isArray(rawList)) {
      throw new Error('Missing or invalid regexes payload (expected JSON array)');
    }
    const norm = <T,>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
    const convertWithFallback = (existing: RegexScript[]) => convertTavernRegexList(rawList, existing);

    let changed = false;
    let normalizedOut: ReturnType<typeof toTavernRegex>[] = [];
    if (scope === 'global') {
      const existing = storage.getGlobalRegexScripts();
      const next = convertWithFallback(existing);
      changed = !isDeepStrictEqual(norm(existing), norm(next));
      if (changed) {
        storage.saveGlobalRegexScripts(next);
      }
      normalizedOut = next.map((r, i) => toTavernRegex(r, i));
    } else if (scope === 'preset') {
      const preset = findPresetByNameOrInUse(targetName ?? 'in_use');
      if (!preset) throw new Error(`Preset not found: ${targetName ?? 'in_use'}`);
      const existing = preset.regexScripts ?? [];
      const next = convertWithFallback(existing);
      changed = !isDeepStrictEqual(norm(existing), norm(next));
      if (changed) {
        storage.savePreset({ ...preset, regexScripts: next });
      }
      normalizedOut = next.map((r, i) => toTavernRegex(r, i));
    } else {
      const cfg = storage.getConfig();
      const ctx = storage.resolveActiveContext(conversationId, cfg);
      const card =
        !targetName || targetName === 'current'
          ? (ctx.cardId ? storage.getCard(ctx.cardId) : null)
          : storage.listCards().find((c) => c.name === targetName || c.avatar === targetName || `${c.name}.png` === targetName) ?? null;
      if (!card) throw new Error(`Character not found: ${targetName ?? 'current'}`);
      const existing = card.regexScripts ?? [];
      const next = convertWithFallback(existing);
      changed = !isDeepStrictEqual(norm(existing), norm(next));
      if (changed) {
        storage.saveCard({ ...card, regexScripts: next });
      }
      normalizedOut = next.map((r, i) => toTavernRegex(r, i));
    }

    if (receiptOnly) {
      return {
        content: [{ type: 'text', text: changed ? 'regexes saved' : 'regexes unchanged' }],
        structuredContent: { ok: true, changed, scope, count: normalizedOut.length, regexes: normalizedOut },
      };
    }
    return {
      content: [{ type: 'text', text: changed ? 'regexes saved' : 'regexes unchanged' }],
      structuredContent: buildBootstrapPayload({ conversationId }),
    };
  },
);

const pendingUploads = new Map<string, { chunks: Array<string | undefined>; total: number; createdAt: number }>();

function cleanupExpiredUploads(): void {
  const cutoff = Date.now() - 5 * 60_000;
  for (const [id, rec] of pendingUploads.entries()) {
    if (rec.createdAt < cutoff) pendingUploads.delete(id);
  }
}

function consumeUploadPayload(uploadId: string): string {
  const rec = pendingUploads.get(uploadId);
  if (!rec) {
    throw new Error(`Upload session not found or expired: ${uploadId}`);
  }
  for (let i = 0; i < rec.total; i += 1) {
    if (typeof rec.chunks[i] !== 'string') {
      throw new Error(`Upload incomplete: missing chunk ${i + 1}/${rec.total}`);
    }
  }
  pendingUploads.delete(uploadId);
  return rec.chunks.join('');
}

registerAppAction(
  'story_app_upload_chunk',
  {
    title: 'Upload Asset Chunk',
    description: 'Upload a single chunk of a large card, preset, or lorebook payload.',
    inputSchema: {
      uploadId: z.string(),
      chunkIndex: z.number().int().min(0),
      totalChunks: z.number().int().min(1).max(200),
      data: z.string(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ uploadId, chunkIndex, totalChunks, data }) => {
    cleanupExpiredUploads();
    let rec = pendingUploads.get(uploadId);
    if (!rec || rec.total !== totalChunks) {
      rec = { chunks: new Array(totalChunks), total: totalChunks, createdAt: Date.now() };
      pendingUploads.set(uploadId, rec);
    }
    if (chunkIndex >= totalChunks) {
      throw new Error(`Invalid chunk index ${chunkIndex} for total ${totalChunks}`);
    }
    rec.chunks[chunkIndex] = data;
    rec.createdAt = Date.now();
    const received = rec.chunks.filter((c) => typeof c === 'string').length;
    return {
      content: [{ type: 'text', text: `chunk ${chunkIndex + 1}/${totalChunks}` }],
      structuredContent: { uploadId, received, totalChunks },
    };
  },
);

registerAppAction(
  'story_app_import_card',
  {
    title: 'Import Character Card',
    description: 'Import or in-place replace a Character Card PNG or JSON character card (supports direct JSON, base64, or chunked uploadId).',
    inputSchema: {
      filename: z.string(),
      contentBase64: z.string().optional(),
      jsonText: z.string().optional(),
      uploadId: z.string().optional(),
      avatarDataUrl: z.string().optional(),
      isPng: z.boolean().optional(),
      setActive: z.boolean().optional(),
      replaceCardId: z.string().optional(),
      conversationId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ filename, contentBase64, jsonText, uploadId, avatarDataUrl, isPng, setActive, replaceCardId, conversationId }) => {
    const trimmedReplaceId = replaceCardId?.trim();
    const existingCard = trimmedReplaceId ? storage.getCard(trimmedReplaceId) : null;
    if (trimmedReplaceId && !existingCard) {
      throw new Error(`Character card not found: ${trimmedReplaceId}`);
    }

    const fallbackName = filename.replace(/\.(png|json)$/i, '');
    let card: CharacterCard;
    if (uploadId || jsonText !== undefined) {
      const resolvedJson = uploadId ? consumeUploadPayload(uploadId) : jsonText!;
      card = parseCharacterCardJson(JSON.parse(resolvedJson), {
        fallbackName,
        avatarDataUrl,
      });
    } else if (contentBase64) {
      const buf = Buffer.from(contentBase64, 'base64');
      card = isPng
        ? parseCharacterCardPng(buf, fallbackName)
        : parseCharacterCardJson(JSON.parse(buf.toString('utf8')), { fallbackName, avatarDataUrl });
    } else {
      throw new Error('Missing card payload (expected jsonText, uploadId, or contentBase64)');
    }

    if (existingCard) {
      card = mergeReplacedCharacterCard(existingCard, card);
    }

    storage.saveCard(card);
    if (existingCard) {
      const cfg = storage.getConfig();
      const convId = (conversationId ?? '').trim();
      const activeCtx = storage.resolveActiveContext(convId || undefined, cfg);
      if (cfg.activeCardId === card.id) {
        const shared = storage.getSession(DEFAULT_SESSION_ID);
        clearAllLeases(shared);
        storage.saveSession(shared);
        syncSessionToStoryKey(cfg, getActiveStoryKey(cfg));
      }
      if (convId && convId !== DEFAULT_SESSION_ID && activeCtx.cardId === card.id) {
        const winSession = storage.getSession(convId);
        clearAllLeases(winSession);
        storage.saveSession(winSession);
        syncSessionToStoryKey(cfg, resolveStoryKey(card.id, activeCtx.slotId), convId);
      }
    } else if (setActive !== false) {
      const convId = (conversationId ?? '').trim();
      if (convId && convId !== DEFAULT_SESSION_ID) {
        const binding = storage.setWindowBinding(convId, { cardId: card.id });
        const cfg = storage.getConfig();
        if (!cfg.activeCardId) {
          storage.saveConfig({ activeCardId: card.id });
        }
        syncSessionToStoryKey(storage.getConfig(), resolveStoryKey(card.id, binding.slotId), convId);
      } else {
        const cfg = storage.saveConfig({ activeCardId: card.id });
        syncSessionToStoryKey(cfg, getActiveStoryKey(cfg));
      }
    }
    return {
      content: [{ type: 'text', text: existingCard ? `Updated card ${card.name}` : `Imported card ${card.name}` }],
      structuredContent: buildBootstrapPayload({ conversationId }),
    };
  },
);

registerAppAction(
  'story_app_import_preset',
  {
    title: 'Import Community Preset',
    description: 'Import a Character Card Chat Completion Preset JSON.',
    inputSchema: {
      filename: z.string(),
      jsonText: z.string().optional(),
      uploadId: z.string().optional(),
      setActive: z.boolean().optional(),
      conversationId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ filename, jsonText, uploadId, setActive, conversationId }) => {
    const resolvedJson = uploadId ? consumeUploadPayload(uploadId) : jsonText;
    if (!resolvedJson) throw new Error('Missing preset payload');
    const raw = JSON.parse(resolvedJson);
    const name = filename.replace(/\.json$/i, '');
    const preset = parsePresetJson(raw, { name });
    storage.savePreset(preset);
    if (setActive !== false) {
      const convId = (conversationId ?? '').trim();
      if (convId && convId !== DEFAULT_SESSION_ID) {
        storage.setWindowBinding(convId, { presetId: preset.id });
        if (!storage.getConfig().activePresetId) {
          storage.saveConfig({ activePresetId: preset.id });
        }
      } else {
        storage.saveConfig({ activePresetId: preset.id });
      }
    }
    return {
      content: [{ type: 'text', text: `Imported preset ${preset.name}` }],
      structuredContent: buildBootstrapPayload({ conversationId }),
    };
  },
);

registerAppAction(
  'story_app_import_lorebook',
  {
    title: 'Import World Info Lorebook',
    description: 'Import a Character Card World Info JSON.',
    inputSchema: {
      filename: z.string(),
      jsonText: z.string().optional(),
      uploadId: z.string().optional(),
      activate: z.boolean().optional(),
      conversationId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ filename, jsonText, uploadId, activate, conversationId }) => {
    const resolvedJson = uploadId ? consumeUploadPayload(uploadId) : jsonText;
    if (!resolvedJson) throw new Error('Missing lorebook payload');
    const raw = JSON.parse(resolvedJson);
    const name = filename.replace(/\.json$/i, '');
    const book = parseLorebookJson(raw, name);
    storage.saveLorebook(book);
    if (activate !== false) {
      const cfg = storage.getConfig();
      if (!cfg.activeLorebookIds.includes(book.id)) {
        storage.saveConfig({ activeLorebookIds: [...cfg.activeLorebookIds, book.id] });
      }
    }
    return {
      content: [{ type: 'text', text: `Imported lorebook ${book.name}` }],
      structuredContent: buildBootstrapPayload({ conversationId }),
    };
  },
);

registerAppAction(
  'story_app_toggle_preset_prompt',
  {
    title: 'Toggle Preset Prompt Item',
    description: 'Enable or disable a single prompt item inside a preset.',
    inputSchema: {
      presetId: z.string(),
      identifier: z.string(),
      enabled: z.boolean(),
      conversationId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ presetId, identifier, enabled, conversationId }) => {
    const preset = storage.getPreset(presetId);
    if (!preset) throw new Error(`Preset not found: ${presetId}`);
    const target = preset.prompts.find((p) => p.identifier === identifier);
    if (target) {
      target.enabled = enabled;
      storage.savePreset(preset);
    }
    return {
      content: [{ type: 'text', text: 'updated' }],
      structuredContent: buildBootstrapPayload({ conversationId }),
    };
  },
);

registerAppAction(
  'story_app_get_preset_prompt',
  {
    title: 'Get Preset Prompt Full Content',
    description: 'Fetch the full content and metadata of a single prompt item inside a preset for inline editing.',
    inputSchema: {
      presetId: z.string(),
      identifier: z.string(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ presetId, identifier }) => {
    const preset = storage.getPreset(presetId);
    if (!preset) throw new Error(`Preset not found: ${presetId}`);
    const item = preset.prompts.find((p) => p.identifier === identifier);
    if (!item) throw new Error(`Prompt item not found: ${identifier}`);
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: { presetId, item },
    };
  },
);

registerAppAction(
  'story_app_edit_preset_prompt',
  {
    title: 'Edit Preset Prompt Content',
    description: 'Update the content or role of a single prompt item inside a preset.',
    inputSchema: {
      presetId: z.string(),
      identifier: z.string(),
      name: z.string().optional(),
      content: z.string(),
      role: z.enum(['system', 'user', 'assistant']).optional(),
      conversationId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ presetId, identifier, name, content, role, conversationId }) => {
    const preset = storage.getPreset(presetId);
    if (!preset) throw new Error(`Preset not found: ${presetId}`);
    const target = preset.prompts.find((p) => p.identifier === identifier);
    if (target) {
      if (name !== undefined && name.trim().length > 0) {
        target.name = name.trim();
      }
      target.content = content;
      target.isSectionHeader = !target.marker && content.trim().length === 0;
      if (role) target.role = role;
      storage.savePreset(preset);
    }
    return {
      content: [{ type: 'text', text: 'prompt updated' }],
      structuredContent: buildBootstrapPayload({ conversationId }),
    };
  },
);

registerAppAction(
  'story_app_toggle_preset_regex',
  {
    title: 'Toggle Preset Regex Script',
    description: 'Enable or disable a regex script inside a preset.',
    inputSchema: {
      presetId: z.string(),
      index: z.number(),
      disabled: z.boolean(),
      conversationId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ presetId, index, disabled, conversationId }) => {
    const preset = storage.getPreset(presetId);
    if (!preset) throw new Error(`Preset not found: ${presetId}`);
    const target = preset.regexScripts[index];
    if (target) {
      target.disabled = disabled;
      storage.savePreset(preset);
    }
    return {
      content: [{ type: 'text', text: 'regex toggled' }],
      structuredContent: buildBootstrapPayload({ conversationId }),
    };
  },
);

registerAppAction(
  'story_app_toggle_preset_helper_script',
  {
    title: 'Toggle Preset Helper Script',
    description: 'Enable or disable a helper script inside a preset.',
    inputSchema: {
      presetId: z.string(),
      index: z.number(),
      enabled: z.boolean(),
      conversationId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ presetId, index, enabled, conversationId }) => {
    const preset = storage.getPreset(presetId);
    if (!preset) throw new Error(`Preset not found: ${presetId}`);
    const target = preset.tavernHelperScripts?.[index];
    if (target) {
      target.enabled = enabled;
      storage.savePreset(preset);
    }
    return {
      content: [{ type: 'text', text: 'preset helper script toggled' }],
      structuredContent: buildBootstrapPayload({ conversationId }),
    };
  },
);

registerAppAction(
  'story_app_toggle_card_regex',
  {
    title: 'Toggle Character Card Regex Script',
    description: 'Enable or disable a regex script inside a character card.',
    inputSchema: {
      cardId: z.string(),
      index: z.number(),
      disabled: z.boolean(),
      conversationId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ cardId, index, disabled, conversationId }) => {
    const card = storage.getCard(cardId);
    if (!card) throw new Error(`Card not found: ${cardId}`);
    const target = card.regexScripts?.[index];
    if (target) {
      target.disabled = disabled;
      storage.saveCard(card);
    }
    return {
      content: [{ type: 'text', text: 'card regex toggled' }],
      structuredContent: buildBootstrapPayload({ conversationId }),
    };
  },
);

registerAppAction(
  'story_app_toggle_card_helper_script',
  {
    title: 'Toggle Character Card Helper Script',
    description: 'Enable or disable a helper script inside a character card.',
    inputSchema: {
      cardId: z.string(),
      index: z.number(),
      enabled: z.boolean(),
      conversationId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ cardId, index, enabled, conversationId }) => {
    const card = storage.getCard(cardId);
    if (!card) throw new Error(`Card not found: ${cardId}`);
    const target = card.tavernHelperScripts?.[index];
    if (target) {
      target.enabled = enabled;
      storage.saveCard(card);
    }
    return {
      content: [{ type: 'text', text: 'card helper script toggled' }],
      structuredContent: buildBootstrapPayload({ conversationId }),
    };
  },
);

registerAppAction(
  'story_app_update_config',
  {
    title: 'Update Tavern Config',
    description: 'Update active card, preset, lorebooks, user persona, or injection settings.',
    inputSchema: {
      conversationId: z.string().optional(),
      enabled: z.boolean().optional(),
      userName: z.string().optional(),
      userPersona: z.string().optional(),
      activeCardId: z.string().nullable().optional(),
      activePresetId: z.string().nullable().optional(),
      activeLorebookIds: z.array(z.string()).optional(),
      cooldownTurns: z.number().optional(),
      postHistoryRefreshInterval: z.number().optional(),
      enablePostHistoryInjection: z.boolean().optional(),
      statelessPerTurn: z.boolean().optional(),
      directorMode: z.boolean().optional(),
      directorSubagentType: z.enum(['story-writer', 'self']).optional(),
      writerModel: z.enum(['flash', 'flash_lite', 'pro', 'inherit']).optional(),
      writerLeaseMaxTurns: z.number().int().min(0).max(200).optional(),
      writerLeaseMaxContextTokens: z.number().int().min(0).max(1_000_000).optional(),
      plannerLeaseMaxTurns: z.number().int().min(0).max(200).optional(),
      plannerLeaseMaxContextTokens: z.number().int().min(0).max(1_000_000).optional(),
      autoDirectorModel: z.enum(['inherit', 'flash_lite', 'flash', 'pro']).optional(),
      autoDirectorDefaults: z
        .object({
          turnMode: z.enum(['auto', 'fixed']).optional(),
          maxTurns: z.number().int().min(1).max(12).optional(),
          pacingMode: z.enum(['focus', 'round']).optional(),
          randomIntensity: z.enum(['off', 'low', 'medium', 'high']).optional(),
          stopOnGoal: z.boolean().optional(),
          stopOnCriticalDice: z.boolean().optional(),
        })
        .optional(),
      uiScale: z.number().min(80).max(130).optional(),
      proseFontSize: z.number().min(12).max(22).optional(),
      proseLineHeight: z.number().min(1.4).max(2.2).optional(),
      maxReadingWidth: z.number().min(0).max(1400).optional(),
      scrollToReplyStart: z.boolean().optional(),
      enableRegexBeautify: z.boolean().optional(),
      unknownTagMode: z.enum(['fold', 'keep', 'hide']).optional(),
      authorsNote: z.string().optional(),
      authorsNoteEnabled: z.boolean().optional(),
      visibleFloorLimit: z.number().int().min(2).max(200).optional(),
      memoryPlugin: z
        .object({
          enabled: z.boolean().optional(),
          usePresetSummary: z.boolean().optional(),
          recentFullFloors: z.number().int().min(1).max(200).optional(),
          summaryLengthHint: z.number().int().min(50).max(800).optional(),
          customPrompt: z.string().optional(),
          summaryDisplayMode: z.enum(['fold', 'hide']).optional(),
        })
        .optional(),
      writerCommitMode: z.enum(['plain_text_stop_hook', 'mcp_tool']).optional(),
      sensitiveWordFilter: z
        .object({
          enabled: z.boolean().optional(),
          useBuiltInWords: z.boolean().optional(),
          customWordsText: z.string().max(200_000).optional(),
          excludeWordsText: z.string().max(100_000).optional(),
          injectHint: z.boolean().optional(),
        })
        .optional(),
      promptPadding: z
        .object({
          enabled: z.boolean().optional(),
          mode: z.enum(['random', 'fixed']).optional(),
          fixedEntryId: z.string().max(120).optional(),
          useBuiltInPool: z.boolean().optional(),
          customCorpusText: z.string().max(500_000).optional(),
          customIgnoreInstruction: z.string().max(2_000).optional(),
        })
        .optional(),
      rewriteEngine: z
        .object({
          enabled: z.boolean().optional(),
          applyOnCommit: z.boolean().optional(),
          activePreset: z.string().max(200).optional(),
        })
        .optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (rawPatch) => {
    const { conversationId, ...patch } = rawPatch;
    const convId = resolvePanelConversationId(conversationId) ?? '';
    const isPerWindow = Boolean(convId && convId !== DEFAULT_SESSION_ID);
    const prev = storage.getConfig();
    const prevCtx = storage.resolveActiveContext(convId || undefined, prev);

    // When operating from a bound window, switching activeCardId or activePresetId updates ONLY
    // this window's independent binding so other open RP windows are 100% unaffected.
    const mergedPatch: Partial<TavernConfig> = { ...patch } as Partial<TavernConfig>;
    if (isPerWindow) {
      if (patch.activeCardId !== undefined) {
        delete mergedPatch.activeCardId;
      }
      if (patch.activePresetId !== undefined) {
        delete mergedPatch.activePresetId;
      }
    }
    if (patch.memoryPlugin) {
      mergedPatch.memoryPlugin = resolveMemoryPluginConfig({
        ...prev.memoryPlugin,
        ...patch.memoryPlugin,
      });
    }
    if (patch.sensitiveWordFilter) {
      mergedPatch.sensitiveWordFilter = resolveSensitiveWordFilterConfig({
        ...prev.sensitiveWordFilter,
        ...patch.sensitiveWordFilter,
      });
    }
    if (patch.promptPadding) {
      mergedPatch.promptPadding = resolvePromptPaddingConfig({
        ...prev.promptPadding,
        ...patch.promptPadding,
      });
    }
    if (patch.writerModel !== undefined) {
      mergedPatch.writerModel = resolveDirectorWriterModel(patch.writerModel);
    }
    if (patch.directorMode === false) {
      const sharedForLease = storage.getSession(DEFAULT_SESSION_ID);
      clearAllLeases(sharedForLease);
      storage.saveSession(sharedForLease);
      if (isPerWindow && convId) {
        const winForLease = storage.getSession(convId);
        clearAllLeases(winForLease);
        storage.saveSession(winForLease);
      }
    }
    if (patch.autoDirectorDefaults) {
      mergedPatch.autoDirectorDefaults = {
        turnMode: 'auto',
        maxTurns: 5,
        pacingMode: 'focus',
        randomIntensity: 'low',
        stopOnGoal: true,
        stopOnCriticalDice: true,
        ...(prev.autoDirectorDefaults ?? {}),
        ...patch.autoDirectorDefaults,
      };
    }
    if (Object.keys(mergedPatch).length > 0) {
      storage.saveConfig(mergedPatch);
    }

    if (isPerWindow && (patch.activeCardId !== undefined || patch.activePresetId !== undefined)) {
      const binding = storage.setWindowBinding(convId, {
        ...(patch.activeCardId !== undefined ? { cardId: patch.activeCardId } : {}),
        ...(patch.activePresetId !== undefined ? { presetId: patch.activePresetId } : {}),
      });
      if (patch.activeCardId !== undefined && patch.activeCardId !== prevCtx.cardId) {
        if (binding.cardId) {
          syncSessionToStoryKey(storage.getConfig(), resolveStoryKey(binding.cardId, binding.slotId), convId);
        } else {
          const winSession = storage.getSession(convId);
          winSession.statData = {};
          winSession.state = createDefaultState();
          winSession.latestOptions = [];
          storage.saveSession(winSession);
        }
      }
    } else if (!isPerWindow && patch.activeCardId !== undefined && patch.activeCardId !== prev.activeCardId) {
      const next = storage.getConfig();
      if (patch.activeCardId) {
        syncSessionToStoryKey(next, getActiveStoryKey(next));
      } else {
        const session = storage.getSession(DEFAULT_SESSION_ID);
        session.statData = {};
        session.state = createDefaultState();
        session.latestOptions = [];
        storage.saveSession(session);
      }
    }

    return {
      content: [{ type: 'text', text: 'config updated' }],
      structuredContent: buildBootstrapPayload({ conversationId: isPerWindow ? convId : undefined }),
    };
  },
);

registerAppAction(
  'story_app_select_greeting',
  {
    title: 'Select Opening Greeting (Alternate Greetings)',
    description: 'Switch the active opening greeting index (0 = first_mes, 1..N = alternate_greetings) for the current card/slot.',
    inputSchema: {
      index: z.number().int().min(0),
      conversationId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ index, conversationId }) => {
    const config = storage.getConfig();
    const ctx = storage.resolveActiveContext(conversationId, config);
    if (!ctx.cardId) {
      return {
        content: [{ type: 'text', text: 'no active card' }],
        structuredContent: buildBootstrapPayload({ conversationId }),
      };
    }
    const card = storage.getCard(ctx.cardId);
    const total = card ? 1 + (card.alternateGreetings?.length ?? 0) : 1;
    const clamped = Math.max(0, Math.min(total - 1, index));
    const storyKey = resolveStoryKey(ctx.cardId, ctx.slotId);
    const nextConfig = storage.saveConfig({
      activeGreetingIndices: {
        ...(config.activeGreetingIndices ?? {}),
        [storyKey]: clamped,
      },
    });
    // When no turns have been committed yet, re-initialize MVU stat_data with this opening's embedded <update> patch
    if (storyLog.readTurns(storyKey).length === 0) {
      syncSessionToStoryKey(nextConfig, storyKey, conversationId);
    }
    return {
      content: [{ type: 'text', text: `selected greeting ${clamped + 1}/${total}` }],
      structuredContent: buildBootstrapPayload({ conversationId }),
    };
  },
);

registerAppAction(
  'story_app_edit_greeting',
  {
    title: 'Edit Active Opening Greeting Content',
    description: 'Edit the text of the currently selected opening greeting (firstMessage or alternateGreeting) on the active card.',
    inputSchema: {
      index: z.number().int().min(0),
      content: z.string(),
      conversationId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ index, content, conversationId }) => {
    const config = storage.getConfig();
    const ctx = storage.resolveActiveContext(conversationId, config);
    if (!ctx.cardId) {
      throw new Error('No active character card');
    }
    const card = storage.getCard(ctx.cardId);
    if (!card) {
      throw new Error(`Card not found: ${ctx.cardId}`);
    }
    if (index === 0) {
      card.firstMessage = content;
    } else {
      const alts = [...(card.alternateGreetings ?? [])];
      if (index - 1 >= 0 && index - 1 < alts.length) {
        alts[index - 1] = content;
        card.alternateGreetings = alts;
      }
    }
    storage.saveCard(card);
    return {
      content: [{ type: 'text', text: `edited greeting #${index}` }],
      structuredContent: buildBootstrapPayload({ conversationId }),
    };
  },
);

registerAppAction(
  'story_app_edit_turn_directive',
  {
    title: 'Edit Floor Director Directive',
    description:
      'Update the collapsible per-floor director directive record on a turn, and optionally set it as the active director directive for upcoming turns.',
    inputSchema: {
      turnId: z.string(),
      directive: z.string(),
      applyToNextTurn: z.boolean().optional(),
      conversationId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ turnId, directive, applyToNextTurn, conversationId }) => {
    const config = storage.getConfig();
    const storyKey = getActiveStoryKey(config, conversationId);
    const turns = storyLog.editTurnDirectorDirective(storyKey, turnId, directive);
    const trimmed = directive.trim();
    if (applyToNextTurn) {
      const dirBase = ensureDirectorState(storage.getStoryDirectorState(storyKey), turns.length);
      dirBase.directive = trimmed || undefined;
      dirBase.directiveFloor = turns.length;
      if (trimmed) {
        // Postpone scheduled planner by at least 1 floor so it does not immediately overwrite the user's manual directive
        dirBase.nextDirectorFloor = Math.max(dirBase.nextDirectorFloor ?? 0, turns.length + 1);
      }
      dirBase.updatedAt = new Date().toISOString();
      storage.saveStoryDirectorState(storyKey, dirBase);

      const targetSessId =
        conversationId && conversationId !== DEFAULT_SESSION_ID ? conversationId : DEFAULT_SESSION_ID;
      const sess = storage.getSession(targetSessId);
      const shared = targetSessId === DEFAULT_SESSION_ID ? sess : storage.getSession(DEFAULT_SESSION_ID);
      if (trimmed) {
        const manualPlan = {
          inputHash: 'manual-override',
          planText: trimmed,
          recalledCodes: [],
          createdAt: Date.now(),
          storyKey,
        };
        sess.pendingPlotPlan = manualPlan;
        shared.pendingPlotPlan = manualPlan;
      } else {
        sess.pendingPlotPlan = undefined;
        shared.pendingPlotPlan = undefined;
      }
      storage.saveSession(sess);
      if (shared !== sess) storage.saveSession(shared);
    }
    return {
      content: [{ type: 'text', text: 'updated floor director directive' }],
      structuredContent: buildBootstrapPayload({ conversationId }),
    };
  },
);

registerAppAction(
  'story_app_new_chat_slot',
  {
    title: 'Start New Playthrough Chat Slot',
    description:
      'Create a brand-new playthrough chat log for the active card without deleting previous playthroughs, and reset MVU stat_data from [initvar].',
    inputSchema: {
      conversationId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ conversationId }) => {
    const config = storage.getConfig();
    const ctx = storage.resolveActiveContext(conversationId, config);
    if (!ctx.cardId) {
      return {
        content: [{ type: 'text', text: 'no active card' }],
        structuredContent: buildBootstrapPayload({ conversationId }),
      };
    }
    const { slotId, storyKey } = storyLog.createSlot(ctx.cardId);
    const convId = (conversationId ?? '').trim();
    if (convId && convId !== DEFAULT_SESSION_ID) {
      storage.setWindowBinding(convId, { cardId: ctx.cardId, slotId });
      syncSessionToStoryKey(storage.getConfig(), storyKey, convId);
    } else {
      const next = storage.saveConfig({
        activeChatSlots: {
          ...(config.activeChatSlots ?? {}),
          [ctx.cardId]: slotId,
        },
      });
      syncSessionToStoryKey(next, storyKey);
    }
    return {
      content: [{ type: 'text', text: `created new playthrough slot ${slotId}` }],
      structuredContent: buildBootstrapPayload({ conversationId }),
    };
  },
);

registerAppAction(
  'story_app_switch_chat_slot',
  {
    title: 'Switch Playthrough Chat Slot',
    description: 'Switch the active character card to an existing saved playthrough chat slot.',
    inputSchema: {
      slotId: z.string(),
      conversationId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ slotId, conversationId }) => {
    const config = storage.getConfig();
    const ctx = storage.resolveActiveContext(conversationId, config);
    if (!ctx.cardId) {
      return {
        content: [{ type: 'text', text: 'no active card' }],
        structuredContent: buildBootstrapPayload({ conversationId }),
      };
    }
    const nextSlot = slotId || 'default';
    const convId = (conversationId ?? '').trim();
    if (convId && convId !== DEFAULT_SESSION_ID) {
      storage.setWindowBinding(convId, { cardId: ctx.cardId, slotId: nextSlot });
      syncSessionToStoryKey(storage.getConfig(), resolveStoryKey(ctx.cardId, nextSlot), convId);
    } else {
      const next = storage.saveConfig({
        activeChatSlots: {
          ...(config.activeChatSlots ?? {}),
          [ctx.cardId]: nextSlot,
        },
      });
      syncSessionToStoryKey(next, getActiveStoryKey(next));
    }
    return {
      content: [{ type: 'text', text: `switched to slot ${nextSlot}` }],
      structuredContent: buildBootstrapPayload({ conversationId }),
    };
  },
);

registerAppAction(
  'story_app_delete_chat_slot',
  {
    title: 'Delete Playthrough Chat Slot',
    description: 'Permanently delete a specific playthrough chat slot for the active card.',
    inputSchema: {
      slotId: z.string(),
      conversationId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ slotId, conversationId }) => {
    const config = storage.getConfig();
    const ctx = storage.resolveActiveContext(conversationId, config);
    if (!ctx.cardId) {
      return {
        content: [{ type: 'text', text: 'no active card' }],
        structuredContent: buildBootstrapPayload({ conversationId }),
      };
    }
    const storyKey = resolveStoryKey(ctx.cardId, slotId);
    storyLog.deleteSlot(storyKey);
    storage.deleteStoryDirectorState(storyKey);
    storage.deleteStoryTableDatabase(storyKey);
    storage.deleteStoryAnalyzerState(storyKey);
    storage.deleteChatAnalysisLorebook(storyKey);
    const convId = (conversationId ?? '').trim();
    if (convId && convId !== DEFAULT_SESSION_ID) {
      if (ctx.slotId === slotId) {
        storage.setWindowBinding(convId, { cardId: ctx.cardId, slotId: 'default' });
      }
      const nextCfg = storage.getConfig();
      syncSessionToStoryKey(nextCfg, getActiveStoryKey(nextCfg, convId), convId);
    } else {
      const currentSlot = config.activeChatSlots?.[ctx.cardId] || 'default';
      let next = config;
      if (currentSlot === slotId) {
        next = storage.saveConfig({
          activeChatSlots: {
            ...(config.activeChatSlots ?? {}),
            [ctx.cardId]: 'default',
          },
        });
      }
      syncSessionToStoryKey(next, getActiveStoryKey(next));
    }
    return {
      content: [{ type: 'text', text: `deleted slot ${slotId}` }],
      structuredContent: buildBootstrapPayload({ conversationId }),
    };
  },
);

registerAppAction(
  'story_app_rename_slot',
  {
    title: 'Rename Playthrough Chat Slot',
    description: 'Set or clear a custom display name for a playthrough chat slot.',
    inputSchema: {
      slotId: z.string(),
      label: z.string(),
      conversationId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ slotId, label, conversationId }) => {
    const config = storage.getConfig();
    const ctx = storage.resolveActiveContext(conversationId, config);
    if (!ctx.cardId) {
      return {
        content: [{ type: 'text', text: 'no active card' }],
        structuredContent: buildBootstrapPayload({ conversationId }),
      };
    }
    const storyKey = resolveStoryKey(ctx.cardId, slotId);
    const nextLabels = { ...(config.slotLabels ?? {}) };
    const trimmed = label.trim();
    if (trimmed) {
      nextLabels[storyKey] = trimmed.slice(0, 40);
    } else {
      delete nextLabels[storyKey];
    }
    storage.saveConfig({ slotLabels: nextLabels });
    return {
      content: [{ type: 'text', text: `renamed slot ${slotId}` }],
      structuredContent: buildBootstrapPayload({ conversationId }),
    };
  },
);

registerAppAction(
  'story_app_export_slot',
  {
    title: 'Export Playthrough Chat Slot',
    description: 'Export a playthrough chat slot as TavernInAGY bundle JSON, SillyTavern JSONL, or clean Markdown.',
    inputSchema: {
      slotId: z.string().optional(),
      format: z.enum(['bundle', 'st_jsonl', 'markdown']).default('bundle'),
      conversationId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ slotId, format, conversationId }) => {
    const config = storage.getConfig();
    const ctx = storage.resolveActiveContext(conversationId, config);
    if (!ctx.cardId) {
      return {
        content: [{ type: 'text', text: 'no active card' }],
        structuredContent: { error: '当前未选择角色卡' },
      };
    }
    const card = storage.getCard(ctx.cardId);
    const targetSlot = slotId || ctx.slotId || 'default';
    const storyKey = resolveStoryKey(ctx.cardId, targetSlot);
    const turns = storyLog.readTurns(storyKey);
    const cardName = card?.name || ctx.cardId;
    const slotLabel = config.slotLabels?.[storyKey];
    const greetingIndex = config.activeGreetingIndices?.[storyKey] ?? 0;
    const greetings = card ? [card.firstMessage, ...(card.alternateGreetings ?? [])] : [];
    const openingGreeting = greetings[greetingIndex] ?? card?.firstMessage ?? '';
    const safeName = cardName.replace(/[\\/:*?"<>|]/g, '_');
    const stamp = new Date().toISOString().slice(0, 10);

    let content = '';
    let filename = '';
    let mimeType = 'text/plain;charset=utf-8';
    if (format === 'bundle') {
      content = exportSlotAsBundle(turns, {
        cardId: ctx.cardId,
        cardName,
        slotId: targetSlot,
        slotLabel,
        greetingIndex,
        directorState: storage.getStoryDirectorState(storyKey) ?? undefined,
      });
      filename = `${safeName}_${targetSlot}_${stamp}.tavern.json`;
      mimeType = 'application/json;charset=utf-8';
    } else if (format === 'st_jsonl') {
      content = exportSlotAsSillyTavernJsonl(turns, {
        charName: cardName,
        userName: config.userName || 'User',
        openingGreeting,
      });
      filename = `${safeName}_${targetSlot}_${stamp}.jsonl`;
      mimeType = 'application/x-ndjson;charset=utf-8';
    } else {
      content = exportSlotAsMarkdown(turns, {
        cardName,
        userName: config.userName || 'User',
        slotLabel,
        openingGreeting,
      });
      filename = `${safeName}_${targetSlot}_${stamp}.md`;
      mimeType = 'text/markdown;charset=utf-8';
    }

    const savedPaths: string[] = [];
    try {
      const primaryOutDir = path.join(storage.rootDir, 'exports');
      fs.mkdirSync(primaryOutDir, { recursive: true });
      const primaryPath = path.join(primaryOutDir, filename);
      fs.writeFileSync(primaryPath, content, 'utf8');
      savedPaths.push(primaryPath);
    } catch {
      // ignore
    }
    const workspaceHint = 'D:/文档/antigravity-anka';
    if (fs.existsSync(workspaceHint)) {
      try {
        const wsExportDir = path.join(workspaceHint, '小说导出');
        fs.mkdirSync(wsExportDir, { recursive: true });
        const wsPath = path.join(wsExportDir, filename);
        fs.writeFileSync(wsPath, content, 'utf8');
        savedPaths.unshift(wsPath);
      } catch {
        // ignore
      }
    }

    return {
      content: [{ type: 'text', text: `exported ${turns.length} turns as ${format}` }],
      structuredContent: {
        filename,
        mimeType,
        content,
        turnCount: turns.length,
        format,
        savedPath: savedPaths[0] ?? '',
        savedPaths,
      },
    };
  },
);

registerAppAction(
  'story_app_import_slot',
  {
    title: 'Import Playthrough Chat Slot',
    description: 'Import a TavernInAGY JSON bundle, native JSONL, or SillyTavern JSONL save into a brand-new chat slot.',
    inputSchema: {
      fileName: z.string(),
      content: z.string(),
      slotLabel: z.string().optional(),
      conversationId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ fileName, content, slotLabel, conversationId }) => {
    const config = storage.getConfig();
    const ctx = storage.resolveActiveContext(conversationId, config);
    if (!ctx.cardId) {
      return {
        content: [{ type: 'text', text: 'no active card' }],
        structuredContent: { error: '请先选择要导入存档的角色卡', ...buildBootstrapPayload({ conversationId }) },
      };
    }

    const parsed = parseImportedSlot(content);
    const { slotId, storyKey, turns } = storyLog.importSlot(ctx.cardId, parsed.turns);
    if (parsed.directorState) {
      storage.saveStoryDirectorState(storyKey, {
        ...parsed.directorState,
        updatedAt: new Date().toISOString(),
      });
    } else {
      const latestTurnWithMatrix = [...turns]
        .reverse()
        .find((t) => Array.isArray(t.characterMatrixSnapshot) && t.characterMatrixSnapshot.length > 0);
      if (latestTurnWithMatrix?.characterMatrixSnapshot) {
        const restoredDir = ensureDirectorState(null, turns.length);
        restoredDir.characterMatrix = cloneCharacterMatrix(latestTurnWithMatrix.characterMatrixSnapshot);
        storage.saveStoryDirectorState(storyKey, restoredDir);
      }
    }
    const nextConfigPatch: Partial<TavernConfig> = {
      activeChatSlots: {
        ...(config.activeChatSlots ?? {}),
        [ctx.cardId]: slotId,
      },
    };
    const resolvedLabel =
      (slotLabel && slotLabel.trim()) ||
      parsed.slotLabel ||
      fileName.replace(/\.(tavern\.json|json|jsonl)$/i, '').slice(0, 32);
    if (resolvedLabel) {
      nextConfigPatch.slotLabels = {
        ...(config.slotLabels ?? {}),
        [storyKey]: resolvedLabel,
      };
    }
    if (typeof parsed.greetingIndex === 'number') {
      nextConfigPatch.activeGreetingIndices = {
        ...(config.activeGreetingIndices ?? {}),
        [storyKey]: parsed.greetingIndex,
      };
    }

    const next = storage.saveConfig(nextConfigPatch);
    if (ctx.isWindowBound && conversationId) {
      storage.setWindowBinding(conversationId, { cardId: ctx.cardId, slotId });
    }
    syncSessionToStoryKey(next, storyKey, conversationId);

    return {
      content: [{ type: 'text', text: `imported ${turns.length} turns (${parsed.detectedFormat}) into slot ${slotId}` }],
      structuredContent: {
        ...buildBootstrapPayload({ conversationId }),
        importedSlotId: slotId,
        importedTurnCount: turns.length,
        detectedFormat: parsed.detectedFormat,
      },
    };
  },
);

registerAppAction(
  'story_app_set_card_lorebook_lock',
  {
    title: 'Lock Card Lorebooks',
    description: 'Lock a character card so its lorebooks are isolated from global activeLorebookIds.',
    inputSchema: {
      cardId: z.string(),
      lockLorebooks: z.boolean(),
      boundLorebookIds: z.array(z.string()).optional(),
      conversationId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ cardId, lockLorebooks, boundLorebookIds, conversationId }) => {
    const card = storage.getCard(cardId);
    if (!card) {
      return {
        content: [{ type: 'text', text: 'card not found' }],
        structuredContent: buildBootstrapPayload({ conversationId }),
      };
    }
    const updated: CharacterCard = {
      ...card,
      lockLorebooks,
      boundLorebookIds: boundLorebookIds !== undefined ? boundLorebookIds : (card.boundLorebookIds ?? []),
    };
    storage.saveCard(updated);
    const config = storage.getConfig();
    const ctx = storage.resolveActiveContext(conversationId, config);
    if (ctx.cardId === cardId) {
      syncSessionToStoryKey(config, getActiveStoryKey(config, conversationId), conversationId);
    }
    return {
      content: [{ type: 'text', text: `card ${cardId} lockLorebooks=${lockLorebooks}` }],
      structuredContent: buildBootstrapPayload({ conversationId }),
    };
  },
);

registerAppAction(
  'story_app_set_window_binding',
  {
    title: 'Bind Window to Independent Card & Slot',
    description: 'Bind or unbind a specific conversation window to an independent character card and chat slot.',
    inputSchema: {
      conversationId: z.string(),
      unbind: z.boolean().optional(),
      cardId: z.string().nullable().optional(),
      slotId: z.string().optional(),
      presetId: z.string().nullable().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ conversationId, unbind, cardId, slotId, presetId }) => {
    if (unbind) {
      storage.removeWindowBinding(conversationId);
    } else {
      const binding = storage.setWindowBinding(conversationId, {
        ...(cardId !== undefined ? { cardId } : {}),
        ...(slotId !== undefined ? { slotId } : {}),
        ...(presetId !== undefined ? { presetId } : {}),
      });
      const cfg = storage.getConfig();
      if (binding.cardId) {
        syncSessionToStoryKey(cfg, resolveStoryKey(binding.cardId, binding.slotId), conversationId);
      }
    }
    return {
      content: [{ type: 'text', text: unbind ? 'window unbound' : 'window bound' }],
      structuredContent: buildBootstrapPayload({ conversationId }),
    };
  },
);

registerAppAction(
  'story_app_set_stat_data',
  {
    title: 'Update MVU stat_data from Side-Pane Shim',
    description: 'Persist stat_data changes triggered by a card frontend or TavernHelper shim.',
    inputSchema: {
      statData: z.record(z.unknown()),
      receiptOnly: z.boolean().optional(),
      conversationId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ statData, receiptOnly, conversationId }) => {
    const config = storage.getConfig();
    const ctx = storage.resolveActiveContext(conversationId, config);
    const targetSessionId =
      ctx.isWindowBound && conversationId && conversationId !== DEFAULT_SESSION_ID
        ? conversationId
        : DEFAULT_SESSION_ID;
    const session = storage.getSession(targetSessionId);
    if (!isDeepStrictEqual(session.statData ?? {}, statData)) {
      session.statData = statData;
      storage.saveSession(session);
    }
    return {
      content: [{ type: 'text', text: 'stat_data saved' }],
      structuredContent: receiptOnly ? { statData } : buildBootstrapPayload({ conversationId }),
    };
  },
);

registerAppAction(
  'story_app_edit_turn',
  {
    title: 'Edit Story Turn Narrative',
    description: 'Edit a committed turn narrative and/or its user message in the local JSONL story log.',
    inputSchema: {
      turnId: z.string(),
      narrative: z.string().optional(),
      userMessage: z.string().optional(),
      conversationId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ turnId, narrative, userMessage, conversationId }) => {
    const config = storage.getConfig();
    const storyKey = getActiveStoryKey(config, conversationId);
    if (narrative === undefined && userMessage === undefined) {
      throw new Error('narrative 与 userMessage 至少需要提供一个');
    }
    if (narrative !== undefined) {
      storyLog.editTurn(storyKey, turnId, narrative);
    }
    if (userMessage !== undefined) {
      storyLog.editTurnUserMessage(storyKey, turnId, userMessage);
    }
    return {
      content: [{ type: 'text', text: 'turn edited' }],
      structuredContent: buildBootstrapPayload({ conversationId }),
    };
  },
);

registerAppAction(
  'story_app_append_turn',
  {
    title: 'Append Assistant Floor',
    description: 'Append an assistant floor from script-supplied text without a model round-trip (TavernHelper.createChatMessages).',
    inputSchema: {
      narrative: z.string(),
      userMessage: z.string().optional(),
      conversationId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ narrative, userMessage, conversationId }) => {
    const config = storage.getConfig();
    const targetConvId = resolvePanelConversationId(conversationId) || DEFAULT_SESSION_ID;
    const storyKey = getActiveStoryKey(config, targetConvId);
    const activeCtx = storage.resolveActiveContext(targetConvId, config);
    const session =
      activeCtx.isWindowBound && targetConvId !== DEFAULT_SESSION_ID
        ? storage.getSession(targetConvId)
        : storage.getSession(DEFAULT_SESSION_ID);
    const turn = storyLog.appendTurn(storyKey, {
      narrative,
      ...(userMessage?.trim() ? { userMessage: userMessage.trim() } : {}),
      statData: session.statData,
    });
    return {
      content: [{ type: 'text', text: `appended turn #${turn.index}` }],
      structuredContent: buildBootstrapPayload({ conversationId: targetConvId }),
    };
  },
);

registerAppAction(
  'story_app_edit_turn_summary',
  {
    title: 'Edit Story Turn Memory Summary',
    description: 'Edit or backfill the concise memorySummary for a specific turn in the JSONL story log.',
    inputSchema: {
      turnId: z.string(),
      memorySummary: z.string(),
      conversationId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ turnId, memorySummary, conversationId }) => {
    const config = storage.getConfig();
    storyLog.editTurnSummary(getActiveStoryKey(config, conversationId), turnId, memorySummary);
    return {
      content: [{ type: 'text', text: 'turn memory summary updated' }],
      structuredContent: buildBootstrapPayload({ conversationId }),
    };
  },
);

function isSessionBusyForHistoryMutation(conversationId?: string): boolean {
  const config = storage.getConfig();
  const targetConvId = resolvePanelConversationId(conversationId) || DEFAULT_SESSION_ID;
  const activeCtx = storage.resolveActiveContext(targetConvId, config);
  const targetSessionId =
    activeCtx.isWindowBound && targetConvId !== DEFAULT_SESSION_ID ? targetConvId : DEFAULT_SESSION_ID;
  const session = storage.getSession(targetSessionId);
  const now = Date.now();
  const hasFreshStaged =
    Boolean(session.stagedSidePaneInput) &&
    (!session.stagedSidePaneInputAt || now - session.stagedSidePaneInputAt < 300_000);
  const hasFreshPending =
    Boolean(session.pendingDirectorInput) &&
    (!session.pendingDirectorInputAt || now - session.pendingDirectorInputAt < 300_000);
  const isTurnRunning =
    Boolean(session.directorTurnState && session.directorTurnState !== 'idle') &&
    (!session.pendingDirectorInputAt || now - session.pendingDirectorInputAt < 300_000);
  return Boolean(hasFreshStaged || hasFreshPending || isTurnRunning || session.autoRun?.status === 'running');
}

function resetSessionTurnHandoffAfterMutation(conversationId?: string): void {
  const config = storage.getConfig();
  const targetConvId = resolvePanelConversationId(conversationId) || DEFAULT_SESSION_ID;
  const activeCtx = storage.resolveActiveContext(targetConvId, config);
  const targetSessionId =
    activeCtx.isWindowBound && targetConvId !== DEFAULT_SESSION_ID ? targetConvId : DEFAULT_SESSION_ID;
  const session = storage.getSession(targetSessionId);
  clearAllLeases(session);
  session.directorTurnState = 'idle';
  session.stagedSidePaneInput = undefined;
  session.stagedSidePaneInputAt = undefined;
  session.pendingDirectorInput = undefined;
  session.pendingDirectorInputAt = undefined;
  session.pendingDirectorScriptPrompts = undefined;
  storage.saveSession(session);
}

registerAppAction(
  'story_app_swipe_reply',
  {
    title: 'Select or regenerate the latest reply',
    inputSchema: {
      cardId: z.string(),
      chatSlot: z.string(),
      turnId: z.string().nullable(),
      direction: z.enum(['left', 'right', 'restore']),
      restoreId: z.string().optional(),
      conversationId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ cardId, chatSlot, turnId, direction, restoreId, conversationId }) => {
    const config = storage.getConfig();
    const activeCtx = storage.resolveActiveContext(conversationId, config);
    const activeSlot = activeCtx.slotId || 'default';
    if (
      !cardId ||
      activeCtx.cardId !== cardId ||
      activeSlot !== chatSlot ||
      isSessionBusyForHistoryMutation(conversationId)
    ) {
      throw new Error('当前存档已切换或正在生成，请稍后刷新');
    }
    const activeCard = storage.getCard(cardId);
    const storyKey = getActiveStoryKey(config, conversationId);
    const before = storyLog.readTurns(storyKey);
    const swipe = storyLog.swipeReply(storyKey, turnId, direction, restoreId);
    if (swipe.changed) {
      const remaining = storyLog.readTurns(storyKey);
      rollbackStoryDirectorForTurns(storyKey, before.length, remaining, activeCard);
      syncSessionToStoryKey(config, storyKey, conversationId);
      resetSessionTurnHandoffAfterMutation(conversationId);
    }
    return {
      content: [],
      structuredContent: { ...buildBootstrapPayload({ conversationId }), swipe },
    };
  },
);

registerAppAction(
  'story_app_rollback_turn',
  {
    title: 'Rollback or Delete Story Turn (with MVU stat_data restore)',
    description:
      'Roll back JSONL story log to a specific turn and automatically restore MVU stat_data to that exact floor.',
    inputSchema: {
      turnId: z.string(),
      inclusive: z.boolean(),
      expected: z
        .object({
          cardId: z.string(),
          chatSlot: z.string(),
          lastTurnId: z.string(),
          userMessage: z.string(),
        })
        .optional(),
      conversationId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ turnId, inclusive, expected, conversationId }) => {
    const config = storage.getConfig();
    const activeCtx = storage.resolveActiveContext(conversationId, config);
    const activeCard = activeCtx.cardId ? storage.getCard(activeCtx.cardId) : null;
    const storyKey = getActiveStoryKey(config, conversationId);
    const beforeRollback = storyLog.readTurns(storyKey);
    if (expected) {
      const target = beforeRollback.find((t) => t.turnId === turnId);
      const activeSlot = activeCtx.slotId || 'default';
      if (
        activeCtx.cardId !== expected.cardId ||
        activeSlot !== expected.chatSlot ||
        !target ||
        (target.userMessage ?? '') !== expected.userMessage ||
        beforeRollback.at(-1)?.turnId !== expected.lastTurnId ||
        isSessionBusyForHistoryMutation(conversationId)
      ) {
        throw new Error('存档已变化或正在生成，请刷新后再修改发言。');
      }
    }
    const remaining = storyLog.rollbackToTurn(storyKey, turnId, inclusive);
    rollbackStoryDirectorForTurns(storyKey, beforeRollback.length, remaining, activeCard);

    // Restore MVU stat_data (including alternate greeting index), live state, and latestOptions atomically
    syncSessionToStoryKey(config, storyKey, conversationId);
    resetSessionTurnHandoffAfterMutation(conversationId);

    return {
      content: [{ type: 'text', text: 'story and stat_data rolled back' }],
      structuredContent: buildBootstrapPayload({ conversationId }),
    };
  },
);

registerAppAction(
  'story_app_prepare_fork',
  {
    title: 'Prepare Branched Session Fork',
    description: 'Stage the current edited/rolled-back JSONL story log and MVU stat_data so the next new conversation resumes seamlessly.',
    inputSchema: {
      conversationId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ conversationId }) => {
    const config = storage.getConfig();
    const ctx = storage.resolveActiveContext(conversationId, config);
    const cardId = ctx.cardId || 'default';
    const targetSessionId =
      ctx.isWindowBound && conversationId && conversationId !== DEFAULT_SESSION_ID
        ? conversationId
        : DEFAULT_SESSION_ID;
    const session = storage.getSession(targetSessionId);
    const turns = storyLog.readTurns(getActiveStoryKey(config, conversationId));
    storage.setPendingFork({
      cardId,
      turns,
      state: { ...session.state },
      statData: session.statData ?? {},
      createdAt: new Date().toISOString(),
    });
    return {
      content: [{ type: 'text', text: 'pending fork staged' }],
      structuredContent: {
        ...buildBootstrapPayload({ conversationId }),
        forkReady: true,
        turnCount: turns.length,
      },
    };
  },
);

registerAppAction(
  'story_app_toggle_card_lore_entry',
  {
    title: 'Toggle Embedded Card Lorebook Entry',
    description: 'Enable or disable a single entry inside a character card embedded lorebook.',
    inputSchema: {
      cardId: z.string(),
      uid: z.string(),
      enabled: z.boolean(),
      conversationId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ cardId, uid, enabled, conversationId }) => {
    const card = storage.getCard(cardId);
    if (!card || !card.embeddedLorebook) throw new Error(`Embedded lorebook not found for card: ${cardId}`);
    const entry = card.embeddedLorebook.entries.find((e) => e.uid === uid);
    if (entry) {
      entry.enabled = enabled;
      storage.saveCard(card);
    }
    return {
      content: [{ type: 'text', text: 'embedded lore entry toggled' }],
      structuredContent: buildBootstrapPayload({ conversationId }),
    };
  },
);

registerAppAction(
  'story_app_get_lorebook_detail',
  {
    title: 'Get Full Lorebook Entries for Editor',
    description: 'Fetch full editable entries (including content, keys, position, depth, order) for an embedded or external lorebook.',
    inputSchema: {
      source: z.enum(['embedded', 'external']),
      cardId: z.string().optional(),
      lorebookId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ source, cardId, lorebookId }) => {
    if (source === 'embedded') {
      const card = cardId ? storage.getCard(cardId) : null;
      if (!card) throw new Error(`Card not found: ${cardId ?? ''}`);
      const book = card.embeddedLorebook;
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: {
          source: 'embedded',
          cardId: card.id,
          name: book?.name || `${card.name} 内嵌世界书`,
          entries: book?.entries ?? [],
        },
      };
    }
    const book = lorebookId ? storage.getLorebook(lorebookId) : null;
    if (!book) throw new Error(`Lorebook not found: ${lorebookId ?? ''}`);
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: {
        source: 'external',
        lorebookId: book.id,
        name: book.name,
        entries: book.entries ?? [],
      },
    };
  },
);

registerAppAction(
  'story_app_save_lorebook_entry',
  {
    title: 'Save or Delete Lorebook Entry',
    description: 'Create, update, or delete a single entry in an embedded character card lorebook or an external lorebook and persist to disk immediately.',
    inputSchema: {
      source: z.enum(['embedded', 'external']),
      cardId: z.string().optional(),
      lorebookId: z.string().optional(),
      action: z.enum(['upsert', 'delete']),
      uid: z.string().optional(),
      entry: z
        .object({
          comment: z.string(),
          content: z.string(),
          keys: z.array(z.string()).default([]),
          secondaryKeys: z.array(z.string()).optional(),
          constant: z.boolean().default(false),
          enabled: z.boolean().default(true),
          position: z.enum(['before_char', 'after_char', 'in_chat']).default('after_char'),
          depth: z.number().int().min(0).max(999).default(4),
          order: z.number().int().min(0).max(9999).default(100),
        })
        .optional(),
      conversationId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ source, cardId, lorebookId, action, uid, entry, conversationId }) => {
    const applyMutation = (entries: Lorebook['entries']): Lorebook['entries'] => {
      if (action === 'delete') {
        if (!uid) return entries;
        return entries.filter((e) => e.uid !== uid);
      }
      if (!entry) throw new Error('Missing entry payload for upsert');
      const cleanedKeys = entry.keys.map((k) => k.trim()).filter(Boolean);
      const cleanedSecondary = (entry.secondaryKeys ?? []).map((k) => k.trim()).filter(Boolean);
      const targetUid = uid?.trim() || `entry_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`;
      const existingIdx = entries.findIndex((e) => e.uid === targetUid);
      const existing = existingIdx >= 0 ? entries[existingIdx] : undefined;
      const nextItem: Lorebook['entries'][number] = {
        ...(existing ?? {
          selectiveLogic: 0 as const,
          role: 'system' as const,
          caseSensitive: false,
          matchWholeWords: false,
          excludeRecursion: false,
          preventRecursion: false,
          delayUntilRecursion: false,
        }),
        uid: targetUid,
        comment: entry.comment.trim() || `词条 #${targetUid}`,
        content: entry.content,
        keys: cleanedKeys,
        secondaryKeys: cleanedSecondary,
        constant: entry.constant,
        selective: !entry.constant,
        enabled: entry.enabled,
        position: entry.position,
        depth: entry.depth,
        order: entry.order,
      };
      if (existingIdx >= 0) {
        const copy = [...entries];
        copy[existingIdx] = nextItem;
        return copy;
      }
      return [...entries, nextItem];
    };

    let updatedEntries: Lorebook['entries'] = [];
    if (source === 'embedded') {
      const card = cardId ? storage.getCard(cardId) : null;
      if (!card) throw new Error(`Card not found: ${cardId ?? ''}`);
      if (!card.embeddedLorebook) {
        card.embeddedLorebook = {
          id: `${card.id}_embedded`,
          name: `${card.name} 内嵌世界书`,
          scanDepth: 4,
          tokenBudget: 2048,
          recursiveScanning: true,
          maxRecursionSteps: 3,
          entries: [],
          importedAt: new Date().toISOString(),
        };
      }
      card.embeddedLorebook.entries = applyMutation(card.embeddedLorebook.entries);
      updatedEntries = card.embeddedLorebook.entries;
      storage.saveCard(card);
    } else {
      const book = lorebookId ? storage.getLorebook(lorebookId) : null;
      if (!book) throw new Error(`Lorebook not found: ${lorebookId ?? ''}`);
      book.entries = applyMutation(book.entries ?? []);
      updatedEntries = book.entries;
      storage.saveLorebook(book);
    }

    return {
      content: [{ type: 'text', text: `${action} lorebook entry ok` }],
      structuredContent: {
        ...buildBootstrapPayload({ conversationId }),
        updatedEntries,
      },
    };
  },
);

registerAppAction(
  'story_app_stage_director_input',
  {
    title: 'Stage Real User Input for Director Mode',
    description:
      'Stages the real user turn text locally so the side-pane reader can send only a minimal floor-trigger signal to the main director chat.',
    inputSchema: {
      text: z.string(),
      conversationId: z.string().optional(),
      source: z.enum(['im', 'ui', 'chat']).optional(),
      imTarget: z
        .object({
          provider: z.enum(['telegram', 'feishu', 'discord', 'matrix']),
          chatId: z.string(),
          receiveIdType: z.enum(['chat_id', 'open_id']).optional(),
          replyToMessageId: z.string().optional(),
        })
        .optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ text, conversationId, source, imTarget }) => {
    const trimmed = text.trim();
    const now = Date.now();
    const targetConvId =
      conversationId && conversationId.trim() && conversationId.trim() !== DEFAULT_SESSION_ID
        ? conversationId.trim()
        : DEFAULT_SESSION_ID;
    const session = storage.getSession(targetConvId);
    // Stage ONLY into stagedSidePaneInput (never pendingDirectorInput directly) so unbound / failed sends
    // can never hijack unrelated sessions or subagents; PreInvocation promotes it only after verifying rpModeActive.
    session.stagedSidePaneInput = trimmed || undefined;
    session.stagedSidePaneInputAt = trimmed ? now : undefined;
    session.lastTurnSource = source ?? 'ui';
    session.lastTurnImTarget = imTarget;
    storage.saveSession(session);
    if (source === 'im' && imTarget && trimmed) {
      const cfg = storage.getConfig();
      const activeCtx = storage.resolveActiveContext(targetConvId, cfg);
      const nextFloor = activeCtx.cardId
        ? storyLog.countTurns(resolveStoryKey(activeCtx.cardId, activeCtx.slotId || 'default')) + 1
        : undefined;
      void emitImProcessStage(storage, 'started', {
        target: imTarget,
        ...(nextFloor ? { floor: nextFloor } : {}),
      }).catch(() => undefined);
    }
    return {
      content: [{ type: 'text', text: 'staged' }],
      structuredContent: { ok: true },
    };
  },
);

registerAppAction(
  'story_app_update_im_bridge',
  {
    title: 'Update External IM Bridge Config & Secrets',
    description:
      'Persist external IM two-way bridge settings (Telegram/Feishu/Discord/Matrix) in config.json and isolate tokens/secrets in im-secrets.json.',
    inputSchema: {
      imBridge: z
        .object({
          enabled: z.boolean().optional(),
          provider: z.enum(['telegram', 'feishu', 'discord', 'matrix']).optional(),
          inboundMode: z.enum(['auto', 'sidecar', 'relay', 'outbound_only']).optional(),
          inboundEnabled: z.boolean().optional(),
          outboundEnabled: z.boolean().optional(),
          onlyReplyToImTurns: z.boolean().optional(),
          processOutput: z.boolean().optional(),
          outputFormat: z
            .object({
              mode: z.enum(['clean', 'raw', 'summary']).optional(),
              includeThinking: z.boolean().optional(),
              includeHeader: z.boolean().optional(),
              includeStats: z.boolean().optional(),
              statsDetail: z.enum(['mvu', 'basic']).optional(),
              includeOptions: z.boolean().optional(),
              includeSummary: z.boolean().optional(),
              stripHtmlWidgets: z.boolean().optional(),
              stripCustomTags: z.boolean().optional(),
              maxChunkChars: z.number().int().min(500).max(4096).optional(),
            })
            .optional(),
          telegram: z
            .object({
              apiBaseUrl: z.string().optional(),
              defaultChatId: z.string().optional(),
              allowedChatIds: z.array(z.string()).optional(),
              pollTimeoutSec: z.number().int().min(5).max(50).optional(),
            })
            .optional(),
          feishu: z
            .object({
              domain: z.enum(['feishu', 'lark']).optional(),
              appId: z.string().optional(),
              defaultChatId: z.string().optional(),
              defaultReceiveIdType: z.enum(['chat_id', 'open_id']).optional(),
              allowedChatIds: z.array(z.string()).optional(),
            })
            .optional(),
          discord: z
            .object({
              apiBaseUrl: z.string().optional(),
              gatewayUrl: z.string().optional(),
              defaultChannelId: z.string().optional(),
              allowedChannelIds: z.array(z.string()).optional(),
              allowedUserIds: z.array(z.string()).optional(),
              displayStyle: z.enum(['prose', 'embed', 'plain']).optional(),
              useEmbeds: z.boolean().optional(),
              quoteDialogue: z.boolean().optional(),
              spoilerThinking: z.boolean().optional(),
              attachAvatar: z.boolean().optional(),
              enableButtons: z.boolean().optional(),
              enableTypingFeedback: z.boolean().optional(),
              embedColor: z.number().int().min(0).max(0xffffff).optional(),
            })
            .optional(),
          matrix: z
            .object({
              homeserverUrl: z.string().optional(),
              botUserId: z.string().optional(),
              defaultRoomId: z.string().optional(),
              allowedRoomIds: z.array(z.string()).optional(),
              allowedSenderIds: z.array(z.string()).optional(),
              syncTimeoutMs: z.number().int().min(5000).max(50000).optional(),
            })
            .optional(),
        })
        .optional(),
      telegramBotToken: z.string().optional(),
      clearTelegramBotToken: z.boolean().optional(),
      feishuAppSecret: z.string().optional(),
      clearFeishuAppSecret: z.boolean().optional(),
      discordBotToken: z.string().optional(),
      clearDiscordBotToken: z.boolean().optional(),
      matrixAccessToken: z.string().optional(),
      clearMatrixAccessToken: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({
    imBridge,
    telegramBotToken,
    clearTelegramBotToken,
    feishuAppSecret,
    clearFeishuAppSecret,
    discordBotToken,
    clearDiscordBotToken,
    matrixAccessToken,
    clearMatrixAccessToken,
  }) => {
    if (imBridge) {
      const current = resolveImBridgeConfig(storage.getConfig().imBridge);
      const merged: ImBridgeConfig = resolveImBridgeConfig({
        ...current,
        ...imBridge,
        outputFormat: { ...current.outputFormat, ...(imBridge.outputFormat ?? {}) },
        telegram: { ...current.telegram, ...(imBridge.telegram ?? {}) },
        feishu: { ...current.feishu, ...(imBridge.feishu ?? {}) },
        discord: { ...current.discord, ...(imBridge.discord ?? {}) },
        matrix: { ...current.matrix, ...(imBridge.matrix ?? {}) },
      });
      storage.saveConfig({ imBridge: merged });
    }
    if (clearTelegramBotToken) {
      storage.saveImSecrets({ telegramBotToken: '' });
    } else if (telegramBotToken !== undefined && telegramBotToken.trim().length > 0) {
      storage.saveImSecrets({ telegramBotToken: telegramBotToken.trim() });
    }
    if (clearFeishuAppSecret) {
      storage.saveImSecrets({ feishuAppSecret: '' });
    } else if (feishuAppSecret !== undefined && feishuAppSecret.trim().length > 0) {
      storage.saveImSecrets({ feishuAppSecret: feishuAppSecret.trim() });
    }
    if (clearDiscordBotToken) {
      storage.saveImSecrets({ discordBotToken: '' });
    } else if (discordBotToken !== undefined && discordBotToken.trim().length > 0) {
      storage.saveImSecrets({ discordBotToken: discordBotToken.trim() });
    }
    if (clearMatrixAccessToken) {
      storage.saveImSecrets({ matrixAccessToken: '' });
    } else if (matrixAccessToken !== undefined && matrixAccessToken.trim().length > 0) {
      storage.saveImSecrets({ matrixAccessToken: matrixAccessToken.trim() });
    }
    imRelayManager.syncNow();
    return {
      content: [{ type: 'text', text: 'im bridge updated' }],
      structuredContent: buildBootstrapPayload(),
    };
  },
);

registerAppAction(
  'story_app_im_test_send',
  {
    title: 'Send External IM Connectivity Test',
    description: 'Send a test message to the configured Telegram/Feishu/Discord/Matrix target and return the delivery result.',
    inputSchema: {},
    _meta: APP_ONLY_META,
  },
  async () => {
    const result = await sendImTestMessage(storage);
    return {
      content: [{ type: 'text', text: result.detail }],
      structuredContent: {
        ok: result.ok,
        detail: result.detail,
        chunksSent: result.chunksSent,
        imBridgeStatus: buildSanitizedImBridgeStatus(storage),
      },
      ...(result.ok ? {} : { isError: true }),
    };
  },
);

registerAppAction(
  'story_app_im_poll_inbox',
  {
    title: 'Poll External IM Inbound Relay Queue',
    description:
      'Refreshes sidebar relay heartbeat; pops the next queued inbound only when the sidebar is ready.',
    inputSchema: { takeMessage: z.boolean().default(false) },
    _meta: APP_ONLY_META,
  },
  async ({ takeMessage }) => {
    storage.updateImRuntime((cur) => ({
      ...cur,
      relayHeartbeatAt: Date.now(),
    }));
    imRelayManager.syncNow();
    await syncImProgressFromTranscript(storage).catch(() => undefined);
    const status = buildSanitizedImBridgeStatus(storage);
    const shouldPopForRelay = takeMessage && status.effectiveOwner === 'relay';
    const message = shouldPopForRelay ? popNextReadyInboundMessage(storage) : null;
    return {
      content: [{ type: 'text', text: message ? 'message' : 'empty' }],
      structuredContent: {
        message,
        imBridgeStatus: buildSanitizedImBridgeStatus(storage),
      },
    };
  },
);

registerAppAction(
  'story_app_prepare_auto_run',
  {
    title: 'Prepare Auto-Director Run Quietly From Side Pane',
    description:
      'Stages the Auto-Director blueprint (direction, guidelines, redlines, roles, turn/random/model settings) directly on the backend with a pre-run snapshot so zero sensitive direction text ever appears in the main chat.',
    inputSchema: {
      conversationId: z.string().optional(),
      direction: z.string().min(1),
      runMode: z.enum(['rp', 'novel']).optional(),
      beats: z.array(z.string()).optional(),
      guidelines: z.array(z.string()).optional(),
      redlines: z.array(z.string()).optional(),
      toneTags: z.array(z.string()).optional(),
      activeRoles: z.array(z.string()).optional(),
      turnMode: z.enum(['auto', 'fixed']).optional(),
      requestedTurns: z.number().int().min(1).max(15).optional(),
      maxTurns: z.number().int().min(1).max(15).optional(),
      pacingMode: z.enum(['focus', 'round']).optional(),
      randomIntensity: z.enum(['off', 'low', 'medium', 'high']).optional(),
      writerModel: z.enum(['inherit', 'flash_lite', 'flash', 'pro']).optional(),
      stopOnGoal: z.boolean().optional(),
      stopOnCriticalDice: z.boolean().optional(),
      canonSeriesId: z.string().optional(),
      forkVolumeIndex: z.number().int().min(0).optional(),
      forkChapterIndex: z.number().int().min(0).optional(),
      includeForwardRadar: z.boolean().optional(),
      targetMinChars: z.number().int().min(500).max(15000).optional(),
      targetMaxChars: z.number().int().min(800).max(20000).optional(),
      styleGuidance: z.string().optional(),
      stageId: z.string().optional(),
      stageIndex: z.number().int().min(1).optional(),
      stageTitle: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args) => {
    const config = storage.getConfig();
    const targetConvId = resolvePanelConversationId(args.conversationId) || DEFAULT_SESSION_ID;
    const activeCtx = storage.resolveActiveContext(targetConvId, config);
    const card = activeCtx.cardId ? storage.getCard(activeCtx.cardId) : null;
    if (!card) {
      return {
        content: [{ type: 'text', text: 'no_active_card' }],
        structuredContent: buildBootstrapPayload({ conversationId: args.conversationId }),
      };
    }

    const session =
      activeCtx.isWindowBound && targetConvId !== DEFAULT_SESSION_ID
        ? storage.getSession(targetConvId)
        : storage.getSession(DEFAULT_SESSION_ID);
    const storyKey = getActiveStoryKey(config, targetConvId);
    const existingTurns = storyLog.readTurns(storyKey);

    const snapId = `snap_autorun_${Date.now()}`;
    storage.saveSnapshot({
      id: snapId,
      title: `自动导演前快照 (#${existingTurns.length}楼)`,
      cardId: card.id,
      presetId: activeCtx.presetId ?? null,
      state: { ...session.state },
      variables: { ...session.variables },
      recentMessages: [...session.recentMessages],
      createdAt: new Date().toISOString(),
    });

    const dirStateForRun = storage.getStoryDirectorState(storyKey);
    const matrixRoles = (dirStateForRun?.characterMatrix ?? [])
      .filter((c) => c.presenceMode !== 'dormant')
      .map((c) => c.name.trim())
      .filter(Boolean);
    const resolvedRoles =
      args.activeRoles && args.activeRoles.length > 0
        ? args.activeRoles
        : matrixRoles.length > 0
          ? matrixRoles
          : undefined;

    const defaults = config.autoDirectorDefaults;
    const run = createAutoRunState({
      runMode: args.runMode ?? 'rp',
      beats: args.beats,
      direction: args.direction,
      guidelines: args.guidelines,
      redlines: args.redlines,
      toneTags: args.toneTags ?? session.directorToneTags ?? [],
      activeRoles: resolvedRoles,
      defaultCharName: card.name,
      turnMode: args.turnMode ?? defaults?.turnMode ?? 'auto',
      requestedTurns: args.requestedTurns,
      maxTurns: args.maxTurns ?? (args.runMode === 'novel' ? 8 : defaults?.maxTurns ?? 5),
      pacingMode: args.pacingMode ?? defaults?.pacingMode ?? 'focus',
      randomIntensity: args.randomIntensity ?? defaults?.randomIntensity ?? 'low',
      writerModel: args.writerModel ?? config.autoDirectorModel ?? 'inherit',
      stopOnGoal: args.stopOnGoal ?? (args.runMode === 'novel' ? false : defaults?.stopOnGoal ?? true),
      stopOnCriticalDice: args.stopOnCriticalDice ?? defaults?.stopOnCriticalDice ?? true,
      canonSeriesId: args.canonSeriesId,
      forkVolumeIndex: args.forkVolumeIndex,
      forkChapterIndex: args.forkChapterIndex,
      includeForwardRadar: args.includeForwardRadar,
      targetMinChars: args.targetMinChars,
      targetMaxChars: args.targetMaxChars,
      styleGuidance: args.styleGuidance,
      stageId: args.stageId,
      stageIndex: args.stageIndex,
      stageTitle: args.stageTitle,
      startFloorIndex: existingTurns.length,
      preRunSnapshotId: snapId,
    });

    session.autoRun = run;
    session.turnCancelledAt = undefined;
    session.pendingAutoTurnMeta = undefined;
    storage.saveSession(session);

    return {
      content: [{ type: 'text', text: 'prepared' }],
      structuredContent: buildBootstrapPayload({ conversationId: args.conversationId }),
    };
  },
);

registerAppAction(
  'story_app_stage_director_chat',
  {
    title: 'Stage Interactive Director Console Query (Single or Two-Call Serial Pipeline)',
    description:
      'Saves the user query privately into the side-pane Director Console history and issues one (or two serial) read-only `director_advisor` DispatchTickets so the main Gatekeeper only sees a minimal trigger token.',
    inputSchema: {
      conversationId: z.string().optional(),
      message: z.string().min(1),
      followUpMessage: z.string().optional(),
      displaySummary: z.string().optional(),
      taskLabel: z.string().optional(),
      followUpTaskLabel: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({
    conversationId,
    message,
    followUpMessage,
    displaySummary,
    taskLabel,
    followUpTaskLabel,
  }) => {
    const config = storage.getConfig();
    const targetConvId = (conversationId && conversationId.trim()) || DEFAULT_SESSION_ID;
    const activeCtx = storage.resolveActiveContext(targetConvId, config);
    const card = activeCtx.cardId ? storage.getCard(activeCtx.cardId) : null;
    if (!card) {
      return {
        content: [{ type: 'text', text: 'no_active_card' }],
        structuredContent: { ok: false, error: 'NO_ACTIVE_CARD' },
      };
    }

    const session =
      activeCtx.isWindowBound && targetConvId !== DEFAULT_SESSION_ID
        ? storage.getSession(targetConvId)
        : storage.getSession(DEFAULT_SESSION_ID);

    const hasFollowUp = Boolean(followUpMessage && followUpMessage.trim());
    const userMsg = {
      id: `dmsg_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      role: 'user' as const,
      content: (displaySummary && displaySummary.trim()) || message.trim(),
      createdAt: new Date().toISOString(),
    };
    session.directorChat = [...(session.directorChat ?? []), userMsg].slice(-60);
    storage.saveSession(session);

    const nowTs = Date.now();
    const ticket = storage.createDispatchTicket({
      ticketKind: 'director_advisor',
      conversationId: targetConvId,
      cardId: card.id,
      slotId: activeCtx.slotId || 'default',
      presetId: activeCtx.presetId ?? null,
      input: message.trim(),
      dispatchedAt: nowTs,
      taskLabel: taskLabel?.trim() || (hasFollowUp ? '① 正在锚定全员生活状态…' : undefined),
    });

    let followUpTicketId: string | undefined;
    if (hasFollowUp) {
      const followUpTicket = storage.createDispatchTicket(
        {
          ticketKind: 'director_advisor',
          conversationId: targetConvId,
          cardId: card.id,
          slotId: activeCtx.slotId || 'default',
          presetId: activeCtx.presetId ?? null,
          input: followUpMessage!.trim(),
          dispatchedAt: nowTs + 1,
          taskLabel: followUpTaskLabel?.trim() || '② 正在碰撞多路线与阶段蓝图…',
        },
        { preserveExistingForConversation: true },
      );
      followUpTicketId = followUpTicket.ticket;
    }

    session.pendingDirectorAdvisorTicket = ticket.ticket;
    session.pendingDirectorAdvisorFollowUpTicket = followUpTicketId;
    session.directorPipelinePendingSteps = hasFollowUp ? 2 : 1;
    session.activeTask = {
      kind: 'director',
      phase: 'dispatched',
      label: hasFollowUp ? '⏳ ① 派发人物状态定盘…' : '⏳ 派发导演参谋…',
      startedAt: nowTs,
      updatedAt: nowTs,
    };
    storage.saveSession(session);

    return {
      content: [{ type: 'text', text: 'staged' }],
      structuredContent: {
        ...buildBootstrapPayload({ conversationId }),
        directorTicket: ticket.ticket,
        ...(followUpTicketId ? { followUpDirectorTicket: followUpTicketId } : {}),
      },
    };
  },
);

registerAppAction(
  'story_app_update_director_panel',
  {
    title: 'Update Director Console Tone Tags, Event Pool, or Clear Chat',
    description: 'Persists per-window story tone chips, custom random event pool, or clears Director Console chat history.',
    inputSchema: {
      conversationId: z.string().optional(),
      directorToneTags: z.array(z.string()).optional(),
      customEventPool: z
        .array(
          z.object({
            id: z.string(),
            title: z.string(),
            detail: z.string(),
            polarity: z.enum(['twist', 'boon', 'neutral']).optional(),
            used: z.boolean().optional(),
          }),
        )
        .optional(),
      clearDirectorChat: z.boolean().optional(),
      editDirectorMessage: z
        .object({
          id: z.string().min(1),
          content: z.string().min(1),
        })
        .optional(),
      rollbackDirectorMessageId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({
    conversationId,
    directorToneTags,
    customEventPool,
    clearDirectorChat,
    editDirectorMessage,
    rollbackDirectorMessageId,
  }) => {
    const config = storage.getConfig();
    const targetConvId = (conversationId && conversationId.trim()) || DEFAULT_SESSION_ID;
    const activeCtx = storage.resolveActiveContext(targetConvId, config);
    const session =
      activeCtx.isWindowBound && targetConvId !== DEFAULT_SESSION_ID
        ? storage.getSession(targetConvId)
        : storage.getSession(DEFAULT_SESSION_ID);

    if (directorToneTags !== undefined) {
      session.directorToneTags = directorToneTags.map((s) => s.trim()).filter(Boolean);
    }
    if (customEventPool !== undefined) {
      session.customEventPool = customEventPool;
    }
    if (clearDirectorChat) {
      session.directorChat = [];
      session.pendingDirectorAdvisorTicket = undefined;
    }
    if (editDirectorMessage) {
      session.directorChat = (session.directorChat ?? []).map((m) =>
        m.id === editDirectorMessage.id ? { ...m, content: editDirectorMessage.content.trim() } : m,
      );
    }
    if (rollbackDirectorMessageId) {
      const list = session.directorChat ?? [];
      const cutIdx = list.findIndex((m) => m.id === rollbackDirectorMessageId);
      if (cutIdx >= 0) {
        session.directorChat = list.slice(0, cutIdx);
        session.pendingDirectorAdvisorTicket = undefined;
      }
    }
    storage.saveSession(session);

    return {
      content: [{ type: 'text', text: 'updated' }],
      structuredContent: buildBootstrapPayload({ conversationId }),
    };
  },
);

registerAppAction(
  'story_app_stop_auto_run',
  {
    title: 'Stop Active Auto-Director Run',
    description:
      'Immediately stops the active Auto-Director / Novel-Sim run, cancels any unclaimed turn tickets, and blocks late in-flight writer commits while keeping already-committed floors.',
    inputSchema: {
      conversationId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ conversationId }) => {
    const config = storage.getConfig();
    const targetConvId = resolvePanelConversationId(conversationId) || DEFAULT_SESSION_ID;
    const activeCtx = storage.resolveActiveContext(targetConvId, config);
    const session =
      activeCtx.isWindowBound && targetConvId !== DEFAULT_SESSION_ID
        ? storage.getSession(targetConvId)
        : storage.getSession(DEFAULT_SESSION_ID);

    storage.cancelDispatchTickets(targetConvId);
    if (session.autoRun && session.autoRun.status === 'running') {
      session.autoRun.status = 'paused';
      session.autoRun.brakeReason = 'user_stopped';
      session.autoRun.updatedAt = new Date().toISOString();
    }
    session.pendingAutoTurnMeta = undefined;
    session.turnCancelledAt = Date.now();
    session.directorTurnState = 'idle';
    session.activeTask = undefined;
    storage.saveSession(session);

    return {
      content: [{ type: 'text', text: 'auto_run_stopped' }],
      structuredContent: buildBootstrapPayload({ conversationId }),
    };
  },
);

registerAppAction(
  'story_app_cancel_pending_turn',
  {
    title: 'Cancel Pending Writer Reply',
    description:
      'Cancels unclaimed dispatch tickets and marks the current in-flight writer turn as cancelled so story_commit_turn refuses to commit stale prose.',
    inputSchema: {
      conversationId: z.string().optional(),
      stopAutoRun: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ conversationId, stopAutoRun }) => {
    const config = storage.getConfig();
    const targetConvId = resolvePanelConversationId(conversationId) || DEFAULT_SESSION_ID;
    const activeCtx = storage.resolveActiveContext(targetConvId, config);
    const session =
      activeCtx.isWindowBound && targetConvId !== DEFAULT_SESSION_ID
        ? storage.getSession(targetConvId)
        : storage.getSession(DEFAULT_SESSION_ID);

    storage.cancelDispatchTickets(targetConvId);
    session.turnCancelledAt = Date.now();
    session.pendingAutoTurnMeta = undefined;
    session.pendingChapterRewriteTicket = undefined;
    session.stagedSidePaneInput = undefined;
    session.stagedSidePaneInputAt = undefined;
    session.directorTurnState = 'idle';
    session.activeTask = undefined;
    if (stopAutoRun !== false && session.autoRun?.status === 'running') {
      session.autoRun.status = 'paused';
      session.autoRun.brakeReason = 'user_stopped';
      session.autoRun.updatedAt = new Date().toISOString();
    }
    storage.saveSession(session);

    return {
      content: [{ type: 'text', text: 'pending_turn_cancelled' }],
      structuredContent: buildBootstrapPayload({ conversationId }),
    };
  },
);

registerAppAction(
  'story_app_rollback_auto_run',
  {
    title: 'Rollback Latest Auto-Director Run',
    description: 'Reverts all floors generated during the latest Auto-Director run and restores pre-run state.',
    inputSchema: {
      conversationId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ conversationId }) => {
    const config = storage.getConfig();
    const targetConvId = resolvePanelConversationId(conversationId) || DEFAULT_SESSION_ID;
    const activeCtx = storage.resolveActiveContext(targetConvId, config);
    const session =
      activeCtx.isWindowBound && targetConvId !== DEFAULT_SESSION_ID
        ? storage.getSession(targetConvId)
        : storage.getSession(DEFAULT_SESSION_ID);

    const run = session.autoRun;
    if (run) {
      const storyKey = getActiveStoryKey(config, targetConvId);
      const prevFloorCount = storyLog.countTurns(storyKey);
      const remaining = storyLog.truncateToCount(storyKey, run.startFloorIndex);
      const activeCard = activeCtx.cardId ? storage.getCard(activeCtx.cardId) : null;
      rollbackStoryDirectorForTurns(storyKey, prevFloorCount, remaining, activeCard);
      const latestTurn = remaining[remaining.length - 1];
      if (run.preRunSnapshotId) {
        const snap = storage.listSnapshots().find((s) => s.id === run.preRunSnapshotId);
        if (snap) {
          session.state = { ...snap.state };
          session.variables = { ...snap.variables };
          session.recentMessages = [...snap.recentMessages];
        }
      }
      if (latestTurn?.statData) {
        session.statData = { ...latestTurn.statData };
      }
      run.status = 'rolled_back';
      run.brakeReason = 'user_stopped';
      run.updatedAt = new Date().toISOString();
      session.pendingAutoTurnMeta = undefined;
      storage.saveSession(session);
    }

    return {
      content: [{ type: 'text', text: 'rolled_back' }],
      structuredContent: buildBootstrapPayload({ conversationId }),
    };
  },
);

registerAppAction(
  'story_app_preview_sensitive_filter',
  {
    title: 'Preview Sensitive Word Bopomofo Filter',
    description: 'Preview how text is converted to Taiwan Bopomofo using the current or draft filter config.',
    inputSchema: {
      text: z.string().max(20_000),
      config: z
        .object({
          enabled: z.boolean().optional(),
          useBuiltInWords: z.boolean().optional(),
          customWordsText: z.string().max(200_000).optional(),
          excludeWordsText: z.string().max(100_000).optional(),
          injectHint: z.boolean().optional(),
        })
        .optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ text, config: draftConfig }) => {
    const current = resolveSensitiveWordFilterConfig(storage.getConfig().sensitiveWordFilter);
    const effective = resolveSensitiveWordFilterConfig({
      ...current,
      ...draftConfig,
    });
    const result = filterSensitiveWordsToBopomofo(text, effective, { forceEnable: true });
    return {
      content: [{ type: 'text', text: result.text }],
      structuredContent: {
        filteredText: result.text,
        hitCount: result.hitCount,
        matchedWords: result.matchedWords,
        activeWordCount: result.activeWordCount,
        builtInCount: BUILTIN_SENSITIVE_WORDS.length,
      },
    };
  },
);

registerAppAction(
  'story_app_preview_prompt_padding',
  {
    title: 'Preview Random Prompt Prefix Padding',
    description: 'Randomly draws one entry from the active calibration corpus pool and returns the wrapped block.',
    inputSchema: {
      config: z
        .object({
          enabled: z.boolean().optional(),
          mode: z.enum(['random', 'fixed']).optional(),
          fixedEntryId: z.string().max(120).optional(),
          useBuiltInPool: z.boolean().optional(),
          customCorpusText: z.string().max(500_000).optional(),
          customIgnoreInstruction: z.string().max(2_000).optional(),
        })
        .optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ config: draftConfig }) => {
    const current = resolvePromptPaddingConfig(storage.getConfig().promptPadding);
    const effective = resolvePromptPaddingConfig({
      ...current,
      ...draftConfig,
    });
    const res = buildPromptPaddingBlock(effective, { forceEnable: true });
    return {
      content: [{ type: 'text', text: res.block }],
      structuredContent: {
        block: res.block,
        title: res.entry?.title ?? '',
        charLength: res.entry?.content.length ?? 0,
        poolSize: res.poolSize,
        builtInCount: res.builtInCount,
      },
    };
  },
);

registerAppAction(
  'story_app_card_avatars',
  {
    title: 'Get Character Card Thumbnails',
    description: 'Fetch bounded thumbnails for the character cards visible on the current library page.',
    inputSchema: { ids: z.array(z.string().max(256)).max(CARD_LIBRARY_PAGE_SIZE) },
    _meta: APP_ONLY_META,
  },
  ({ ids }) => {
    const avatars: Array<{ id: string; dataUrl: string }> = [];
    let remainingBudget = CARD_AVATAR_RESPONSE_BUDGET;
    for (const id of new Set(ids)) {
      const card = storage.getCard(id);
      const dataUrl = card?.avatarDataUrl;
      if (
        card?.id !== id ||
        !dataUrl ||
        dataUrl.length > remainingBudget ||
        !/^data:image\/(?:jpeg|png|webp|gif);base64,/i.test(dataUrl)
      ) {
        continue;
      }
      avatars.push({ id, dataUrl });
      remainingBudget -= dataUrl.length;
    }
    return { content: [], structuredContent: { avatars } };
  },
);

registerAppAction(
  'story_app_card_favorites',
  {
    title: 'Read or Update Character Card Favorites',
    description: 'Read the favorites shelf, or set the favorite flag for one character card.',
    inputSchema: { change: z.object({ id: z.string().max(256), favorite: z.boolean() }).optional() },
    _meta: APP_ONLY_META,
  },
  ({ change }) => ({
    content: [],
    structuredContent: {
      favoriteIds: change
        ? storage.setCardFavorite(change.id, change.favorite)
        : storage.listCardFavoriteIds(),
    },
  }),
);

registerAppAction(
  'story_app_user_personas',
  {
    title: 'Manage Player Personas',
    inputSchema: {
      revision: z.string().optional(),
      change: z
        .discriminatedUnion('type', [
          z.object({ type: z.literal('create'), name: z.string(), description: z.string() }),
          z.object({ type: z.literal('edit'), id: z.string(), name: z.string(), description: z.string() }),
          z.object({ type: z.literal('activate'), id: z.string() }),
          z.object({ type: z.literal('delete'), id: z.string() }),
        ])
        .optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ change, revision }) => {
    const current = storage.getConfig();
    const next = change ? storage.saveConfig(changeUserPersona(current, change, revision)) : current;
    const library = readUserPersonas(next);
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: {
        ...library,
        revision: personaRevision(library),
        legacyUserName: next.legacyUserName,
      },
    };
  },
);

registerAppAction(
  'story_app_import_helper_script',
  {
    title: 'Import Standalone TavernHelper Script',
    description: 'Import a standalone TavernHelper script JSON into global helper scripts (disabled by default).',
    inputSchema: {
      jsonText: z.string(),
      filename: z.string().optional(),
      mode: z.enum(['merge', 'replace']).optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ jsonText, filename, mode }) => {
    const raw = JSON.parse(jsonText.replace(/^\uFEFF/, ''));
    const imported = parseHelperScriptImportJson(raw, (filename || 'helper').replace(/\.json$/i, ''), {
      preserveMissingId: true,
    });
    const existing = mode === 'replace' ? [] : storage.getGlobalHelperScripts();
    const merged = [...existing];
    for (const item of imported) {
      const idx = merged.findIndex(
        (s) => (item.id && s.id === item.id) || (!item.id && s.name === item.name),
      );
      const safeItem = { ...item, id: item.id || `global-${crypto.randomBytes(4).toString('hex')}`, enabled: false };
      if (idx >= 0) merged[idx] = safeItem;
      else merged.push(safeItem);
    }
    storage.saveGlobalHelperScripts(merged);
    return {
      content: [{ type: 'text', text: `Imported ${imported.length} global helper script(s)` }],
      structuredContent: buildBootstrapPayload(),
    };
  },
);

registerAppAction(
  'story_app_toggle_global_helper',
  {
    title: 'Toggle Global Helper Script',
    inputSchema: {
      id: z.string().optional(),
      index: z.number().int().min(0).optional(),
      enabled: z.boolean(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ id, index, enabled }) => {
    const scripts = storage.getGlobalHelperScripts();
    const idx = id ? scripts.findIndex((s) => s.id === id) : (index ?? -1);
    if (idx < 0 || idx >= scripts.length) {
      return { isError: true, content: [{ type: 'text', text: '未找到指定全局助手脚本' }] };
    }
    const next = scripts.map((s, i) => (i === idx ? { ...s, enabled } : s));
    storage.saveGlobalHelperScripts(next);
    return {
      content: [{ type: 'text', text: 'global helper toggled' }],
      structuredContent: buildBootstrapPayload(),
    };
  },
);

registerAppAction(
  'story_app_delete_global_helper',
  {
    title: 'Delete Global Helper Script',
    inputSchema: {
      id: z.string().optional(),
      index: z.number().int().min(0).optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ id, index }) => {
    const scripts = storage.getGlobalHelperScripts();
    const idx = id ? scripts.findIndex((s) => s.id === id) : (index ?? -1);
    if (idx < 0 || idx >= scripts.length) {
      return { isError: true, content: [{ type: 'text', text: '未找到指定全局助手脚本' }] };
    }
    const next = scripts.filter((_, i) => i !== idx);
    storage.saveGlobalHelperScripts(next);
    return {
      content: [{ type: 'text', text: 'global helper deleted' }],
      structuredContent: buildBootstrapPayload(),
    };
  },
);

registerAppAction(
  'story_app_get_analyzer_status',
  {
    title: 'Get Periodic Analyzer Status',
    description: 'Return current card periodic-analyzer config, bookmarks, dynamic archive entries, and logs.',
    inputSchema: {},
    _meta: APP_ONLY_META,
  },
  async () => {
    const analyzerStatus = buildAnalyzerStatusSnapshot(storage);
    return {
      content: [{ type: 'text', text: analyzerStatus.hasCardConfig ? 'ready' : 'none' }],
      structuredContent: { analyzerStatus },
    };
  },
);

registerAppAction(
  'story_app_update_analyzer_config',
  {
    title: 'Update Periodic Analyzer Configuration',
    description: 'Persist periodic-analyzer executor, model tier, external API settings, and isolated API key.',
    inputSchema: {
      enabled: z.boolean().optional(),
      executor: z.enum(['subagent', 'external_api']).optional(),
      subagentModel: z.enum(['flash', 'flash_lite', 'pro', 'inherit']).optional(),
      enableSanitizer: z.boolean().optional(),
      respectCardFraming: z.boolean().optional(),
      useMemorySummary: z.boolean().optional(),
      summarySource: z.enum(['auto', 'off', 'memory_summary', 'table_db']).optional(),
      unlimitedInputChars: z.boolean().optional(),
      activePresetId: z.string().optional(),
      externalApi: z
        .object({
          url: z.string().optional(),
          model: z.string().optional(),
          thinkingEnabled: z.boolean().optional(),
          temperature: z.number().nullable().optional(),
          topP: z.number().nullable().optional(),
          maxTokens: z.number().nullable().optional(),
          reasoningEffort: z.enum(['low', 'medium', 'high', '']).optional(),
        })
        .optional(),
      externalApiKey: z.string().optional(),
      clearExternalApiKey: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args) => {
    const cfg = storage.getConfig();
    const current = resolvePeriodicAnalyzerConfig(cfg.periodicAnalyzer);
    const nextPresets = { ...(current.activePresetByCard ?? {}) };
    if (args.activePresetId !== undefined && cfg.activeCardId) {
      nextPresets[cfg.activeCardId] = args.activePresetId.trim();
    }
    const nextExt = { ...current.externalApi };
    if (args.externalApi) {
      if (args.externalApi.url !== undefined) nextExt.url = args.externalApi.url.trim().replace(/\/+$/, '');
      if (args.externalApi.model !== undefined) nextExt.model = args.externalApi.model.trim();
      if (args.externalApi.thinkingEnabled !== undefined) nextExt.thinkingEnabled = args.externalApi.thinkingEnabled;
      if (args.externalApi.reasoningEffort !== undefined) nextExt.reasoningEffort = args.externalApi.reasoningEffort;
      if ('temperature' in args.externalApi) nextExt.temperature = args.externalApi.temperature ?? undefined;
      if ('topP' in args.externalApi) nextExt.topP = args.externalApi.topP ?? undefined;
      if ('maxTokens' in args.externalApi) nextExt.maxTokens = args.externalApi.maxTokens ?? undefined;
    }
    const nextAnalyzer = resolvePeriodicAnalyzerConfig({
      ...current,
      ...(args.enabled !== undefined ? { enabled: args.enabled } : {}),
      ...(args.executor !== undefined ? { executor: args.executor } : {}),
      ...(args.subagentModel !== undefined ? { subagentModel: args.subagentModel } : {}),
      ...(args.enableSanitizer !== undefined ? { enableSanitizer: args.enableSanitizer } : {}),
      ...(args.respectCardFraming !== undefined ? { respectCardFraming: args.respectCardFraming } : {}),
      ...(args.useMemorySummary !== undefined ? { useMemorySummary: args.useMemorySummary } : {}),
      ...(args.summarySource !== undefined ? { summarySource: args.summarySource } : {}),
      ...(args.unlimitedInputChars !== undefined ? { unlimitedInputChars: args.unlimitedInputChars } : {}),
      externalApi: nextExt,
      activePresetByCard: nextPresets,
    });
    storage.saveConfig({ periodicAnalyzer: nextAnalyzer });
    if (!nextAnalyzer.enabled) {
      const shared = storage.getSession(DEFAULT_SESSION_ID);
      if (shared.pendingAnalyzerQueue) {
        const kept = shared.pendingAnalyzerQueue.filter((j) => (j.kind ?? 'ruby_archive') !== 'ruby_archive');
        shared.pendingAnalyzerQueue = kept.length > 0 ? kept : undefined;
      }
      if (shared.activeAnalyzerJob && (shared.activeAnalyzerJob.kind ?? 'ruby_archive') === 'ruby_archive') {
        shared.activeAnalyzerJob = undefined;
      }
      storage.saveSession(shared);
      if (!resolveTableDatabaseConfig(cfg.tableDatabase).enabled && !resolvePlotPlannerConfig(cfg.plotPlanner).enabled) {
        clearPendingAnalyzerQueue(storage);
      }
    }
    if (args.clearExternalApiKey) {
      storage.saveAnalyzerSecrets({ externalApiKey: '' });
    } else if (args.externalApiKey !== undefined && args.externalApiKey.trim()) {
      storage.saveAnalyzerSecrets({ externalApiKey: args.externalApiKey.trim() });
    }
    return {
      content: [{ type: 'text', text: 'analyzer config updated' }],
      structuredContent: {
        analyzerStatus: buildAnalyzerStatusSnapshot(storage),
        tableDbStatus: getTableDatabaseStatusSnapshot(storage, { skipDiskIfDisabled: true }),
      },
    };
  },
);

registerAppAction(
  'story_app_run_analyzer',
  {
    title: 'Run Periodic Analyzer Task(s)',
    inputSchema: {
      taskSpec: z.string().optional(),
      runAll: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ taskSpec, runAll }, { signal }) => {
    const result = await runManualAnalyzerTasks(storage, { taskSpec, runAll, signal });
    return {
      content: [{ type: 'text', text: result.summary }],
      structuredContent: {
        result,
        analyzerStatus: buildAnalyzerStatusSnapshot(storage),
      },
      ...(result.ok ? {} : { isError: true }),
    };
  },
);

registerAppAction(
  'story_app_rollback_analyzer',
  {
    title: 'Rollback Last Analyzer Output Snapshot',
    inputSchema: {},
    _meta: APP_ONLY_META,
  },
  async () => {
    const res = rollbackAnalyzerOutput(storage);
    return {
      content: [{ type: 'text', text: res.ok ? `已回滚档案条目：${res.outputKey}` : (res.reason ?? '回滚失败') }],
      structuredContent: {
        result: res,
        analyzerStatus: buildAnalyzerStatusSnapshot(storage),
      },
      ...(res.ok ? {} : { isError: true }),
    };
  },
);

registerAppAction(
  'story_app_fetch_analyzer_models',
  {
    title: 'Fetch External Analyzer API Models',
    inputSchema: {
      url: z.string().optional(),
      apiKey: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ url, apiKey }, { signal }) => {
    const res = await fetchAnalyzerExternalModels(storage, { url, apiKey, signal });
    return {
      content: [{ type: 'text', text: res.ok ? `找到 ${res.models.length} 个模型` : (res.error ?? '拉取失败') }],
      structuredContent: res,
      ...(res.ok ? {} : { isError: true }),
    };
  },
);

registerAppAction(
  'story_app_update_analyzer_entry',
  {
    title: 'Edit, Toggle, or Delete Dynamic Analysis Lorebook Entry',
    inputSchema: {
      uid: z.string(),
      content: z.string().optional(),
      enabled: z.boolean().optional(),
      deleteEntry: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ uid, content, enabled, deleteEntry }) => {
    const config = storage.getConfig();
    const card = config.activeCardId ? storage.getCard(config.activeCardId) : null;
    if (!card) {
      return {
        content: [{ type: 'text', text: '未激活角色卡' }],
        structuredContent: { analyzerStatus: buildAnalyzerStatusSnapshot(storage) },
        isError: true,
      };
    }
    const storyKey = getActiveStoryKey(config);
    const book =
      storage.getChatAnalysisLorebook(storyKey) ??
      createEmptyChatAnalysisLorebook(storyKey, card.name);
    const idx = book.entries.findIndex((e) => e.uid === uid);
    if (idx >= 0) {
      if (deleteEntry) {
        book.entries.splice(idx, 1);
      } else {
        book.entries[idx] = {
          ...book.entries[idx],
          ...(content !== undefined ? { content } : {}),
          ...(enabled !== undefined ? { enabled } : {}),
        };
      }
      storage.saveChatAnalysisLorebook(storyKey, book);
    }
    return {
      content: [{ type: 'text', text: deleteEntry ? 'entry deleted' : 'entry updated' }],
      structuredContent: { analyzerStatus: buildAnalyzerStatusSnapshot(storage) },
    };
  },
);

registerAppAction(
  'story_app_get_table_db_status',
  {
    title: 'Get Structured Memory Database, Story Director & Periodic Analyzer Status',
    inputSchema: {},
    _meta: APP_ONLY_META,
  },
  async () => ({
    content: [{ type: 'text', text: 'table db status loaded' }],
    structuredContent: {
      tableDbStatus: getTableDatabaseStatusSnapshot(storage),
      analyzerStatus: buildAnalyzerStatusSnapshot(storage),
    },
  }),
);

registerAppAction(
  'story_app_update_table_db_config',
  {
    title: 'Update Structured Memory Database & Story Director Config',
    inputSchema: {
      tableDatabase: z
        .object({
          enabled: z.boolean().optional(),
          autoUpdateFrequency: z.number().int().min(1).max(50).optional(),
          autoUpdateThreshold: z.number().int().min(1).max(50).optional(),
          updateBatchSize: z.number().int().min(1).max(20).optional(),
          skipUpdateFloors: z.number().int().min(0).max(20).optional(),
          recentChronicleBlueLightCount: z.number().int().min(0).max(30).optional(),
          specialIndexLockEnabled: z.boolean().optional(),
          externalModelOverride: z.string().optional(),
          worldbookTokenBudget: z.number().int().min(2048).max(65536).optional(),
        })
        .optional(),
      plotPlanner: z
        .object({
          enabled: z.boolean().optional(),
          contextTurns: z.number().int().min(1).max(30).optional(),
          includeTableDbContext: z.boolean().optional(),
          enableChronicleRecall: z.boolean().optional(),
          customPrompt: z.string().optional(),
          subagentModel: z.enum(['flash', 'flash_lite', 'pro', 'inherit']).optional(),
          externalModelOverride: z.string().optional(),
          interval: z.number().int().min(1).max(200).optional(),
          adaptive: z.boolean().optional(),
          maxInterval: z.number().int().min(2).max(60).optional(),
          retryLimit: z.number().int().min(0).max(5).optional(),
          minSpacing: z.number().int().min(0).max(60).optional(),
          stallFloors: z.number().int().min(0).max(200).optional(),
        })
        .optional(),
      enableDirectorMode: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args) => {
    const cfg = storage.getConfig();
    const patch: Partial<TavernConfig> = {};
    if (args.enableDirectorMode === true) patch.directorMode = true;
    if (args.tableDatabase) {
      patch.tableDatabase = resolveTableDatabaseConfig({ ...cfg.tableDatabase, ...args.tableDatabase });
    }
    if (args.plotPlanner) {
      patch.plotPlanner = resolvePlotPlannerConfig({ ...cfg.plotPlanner, ...args.plotPlanner });
    }
    storage.saveConfig(patch);
    return {
      content: [{ type: 'text', text: 'table database config updated' }],
      structuredContent: {
        tableDbStatus: getTableDatabaseStatusSnapshot(storage),
        analyzerStatus: buildAnalyzerStatusSnapshot(storage),
      },
    };
  },
);

registerAppAction(
  'story_app_run_table_db',
  {
    title: 'Manually Run Structured Memory Table Fill',
    inputSchema: {
      targetSheetKeys: z.array(z.string()).optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ targetSheetKeys }, { signal }) => {
    const result = await runManualTableDbUpdate(storage, { targetSheetKeys, signal });
    return {
      content: [{ type: 'text', text: result.summary }],
      structuredContent: {
        result,
        tableDbStatus: getTableDatabaseStatusSnapshot(storage),
      },
      ...(result.ok ? {} : { isError: true }),
    };
  },
);

registerAppAction(
  'story_app_mutate_table_db_row',
  {
    title: 'Edit, Add, Delete, Lock Row or Restore TableDB Snapshot',
    inputSchema: {
      action: z.enum(['update_row', 'add_row', 'delete_row', 'toggle_lock', 'clear_sheet', 'restore_snapshot']),
      sheetUid: z.string().optional(),
      rowIndex: z.number().int().optional(),
      cells: z.array(z.string()).optional(),
      rowId: z.string().optional(),
      ordinal: z.number().int().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args) => {
    const res = mutateStoryTableDbRow(storage, args);
    return {
      content: [{ type: 'text', text: res.message }],
      structuredContent: {
        result: res,
        tableDbStatus: getTableDatabaseStatusSnapshot(storage),
      },
      ...(res.ok ? {} : { isError: true }),
    };
  },
);

registerAppAction(
  'story_app_import_table_db_template',
  {
    title: 'Import Shujuku Table Template JSON',
    inputSchema: {
      templateJson: z.string().optional(),
      templateName: z.string().optional(),
      resetToDefault: z.boolean().optional(),
      applyToCurrentStory: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args) => {
    const res = applyCustomTemplateToTableDb(storage, args);
    return {
      content: [{ type: 'text', text: res.ok ? `已应用模板：${res.templateName} (${res.sheetCount} 表)` : (res.error ?? '导入失败') }],
      structuredContent: {
        result: res,
        tableDbStatus: getTableDatabaseStatusSnapshot(storage),
      },
      ...(res.ok ? {} : { isError: true }),
    };
  },
);

registerAppAction(
  'story_app_export_table_db_template',
  {
    title: 'Export Shujuku Table Template JSON',
    inputSchema: {
      includeDataRows: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ includeDataRows }) => {
    const res = exportActiveTableDbTemplateJson(storage, Boolean(includeDataRows));
    return {
      content: [{ type: 'text', text: res.json }],
      structuredContent: res,
    };
  },
);

registerAppAction(
  'story_app_save_chronicle_spine',
  {
    title: 'Save Chronicle Spine & Main/Sub-Track Lock',
    description:
      'Update the per-playthrough locked main goal, active main/sub track, unbreakable key detail anchors, and pure-text 【事件及时间线】+【成长线】 chronicle.',
    inputSchema: {
      pinnedMainGoal: z.string().optional(),
      mainGoalLocked: z.boolean().optional(),
      activeTrack: z.enum(['main', 'sub']).optional(),
      activeSubThread: z.string().optional(),
      pinnedKeyFacts: z.array(z.string()).optional(),
      storyChronicle: z.string().optional(),
      conversationId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({
    pinnedMainGoal,
    mainGoalLocked,
    activeTrack,
    activeSubThread,
    pinnedKeyFacts,
    storyChronicle,
    conversationId,
  }) => {
    const config = storage.getConfig();
    const targetConvId = resolvePanelConversationId(conversationId) || DEFAULT_SESSION_ID;
    const storyKey = getActiveStoryKey(config, targetConvId);
    const floors = storyLog.countTurns(storyKey);
    const dirBase = ensureDirectorState(storage.getStoryDirectorState(storyKey), floors);

    if (pinnedMainGoal !== undefined) {
      const cleanedMain = sanitizeChronicleSpineText(pinnedMainGoal);
      dirBase.pinnedMainGoal = cleanedMain || undefined;
      if (cleanedMain && dirBase.goals) {
        dirBase.goals = { ...dirBase.goals, long: cleanedMain };
      }
      if (floors === 0) {
        dirBase.initialPinnedMainGoal = dirBase.pinnedMainGoal;
      }
    }
    if (mainGoalLocked !== undefined) {
      dirBase.mainGoalLocked = mainGoalLocked;
    }
    if (activeTrack !== undefined) {
      dirBase.activeTrack = activeTrack;
      if (activeTrack === 'main' && activeSubThread === undefined) {
        dirBase.activeSubThread = undefined;
      }
    }
    if (activeSubThread !== undefined) {
      const cleanedSub = sanitizeChronicleSpineText(activeSubThread);
      dirBase.activeSubThread = cleanedSub || undefined;
    }
    if (pinnedKeyFacts !== undefined) {
      dirBase.pinnedKeyFacts = normalizeKeyFacts(pinnedKeyFacts);
      if (floors === 0) {
        dirBase.initialPinnedKeyFacts = [...dirBase.pinnedKeyFacts];
      }
    }
    if (storyChronicle !== undefined) {
      const cleanedChron = sanitizeChronicleSpineText(storyChronicle);
      dirBase.storyChronicle = cleanedChron || undefined;
      if (floors === 0) {
        dirBase.initialStoryChronicle = dirBase.storyChronicle;
      }
    }
    dirBase.updatedAt = new Date().toISOString();
    storage.saveStoryDirectorState(storyKey, dirBase);
    if (floors > 0) {
      storyLog.updateLatestTurnChronicleSnapshot(
        storyKey,
        buildChronicleSnapshotFromDirector(dirBase),
      );
    }

    return {
      content: [{ type: 'text', text: 'chronicle spine & track lock saved' }],
      structuredContent: buildBootstrapPayload({ conversationId: targetConvId }),
    };
  },
);

registerAppAction(
  'story_app_import_rewrite_rules',
  {
    title: 'Import Veridis-Rewrite Ruleset or Load Built-in Starter',
    description:
      'Import a Veridis-Rewrite v3.6.3 JSON ruleset (or load the built-in Chinese anti-cliché starter ruleset) into rewrite-rules.json.',
    inputSchema: {
      filename: z.string().optional(),
      jsonText: z.string().optional(),
      uploadId: z.string().optional(),
      builtinStarter: z.boolean().optional(),
      conversationId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ filename, jsonText, uploadId, builtinStarter, conversationId }) => {
    let doc;
    if (builtinStarter) {
      const starter = createBuiltinAntiClicheRewriteDoc();
      const existing = storage.getRewriteDocument();
      if (existing?.presets && typeof existing.presets === 'object') {
        doc = {
          ...existing,
          activePreset: starter.activePreset,
          presets: { ...existing.presets, ...starter.presets },
        };
      } else {
        doc = starter;
      }
    } else {
      const resolvedJson = uploadId ? consumeUploadPayload(uploadId) : jsonText;
      if (!resolvedJson) {
        throw new Error('缺少词汇映射规则 JSON 内容');
      }
      const presetName = (filename || '导入预设').replace(/\.json$/i, '').trim() || '导入预设';
      doc = normalizeRewriteDocument(JSON.parse(resolvedJson), {
        existing: storage.getRewriteDocument(),
        presetName,
      });
    }
    storage.saveRewriteDocument(doc);
    const prevCfg = storage.getConfig();
    const nextRewrite = {
      ...(prevCfg.rewriteEngine ?? { enabled: true, applyOnCommit: true }),
      enabled: prevCfg.rewriteEngine?.enabled ?? true,
      applyOnCommit: prevCfg.rewriteEngine?.applyOnCommit ?? true,
      ...(doc.activePreset ? { activePreset: doc.activePreset } : {}),
    };
    storage.saveConfig({ rewriteEngine: nextRewrite });
    const summary = summarizeRewriteDocument(doc, nextRewrite.activePreset);
    return {
      content: [{ type: 'text', text: `loaded rewrite rules (${summary.subRuleCount} sub-rules)` }],
      structuredContent: buildBootstrapPayload({ conversationId }),
    };
  },
);

registerAppAction(
  'story_app_apply_rewrite_now',
  {
    title: 'Purify Committed Floors with Veridis-Rewrite Rules',
    description: 'Applies the active Veridis-Rewrite ruleset to the latest floor or all floors in the current chat slot.',
    inputSchema: {
      scope: z.enum(['latest', 'all']),
      conversationId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ scope, conversationId }) => {
    const config = storage.getConfig();
    const targetConvId = resolvePanelConversationId(conversationId) || DEFAULT_SESSION_ID;
    const storyKey = getActiveStoryKey(config, targetConvId);
    const doc = storage.getRewriteDocument();
    if (!doc) {
      throw new Error('尚未导入或加载词汇映射规则集');
    }
    const plan = compileRewritePlan(doc, { presetName: config.rewriteEngine?.activePreset });
    if (plan.processors.length === 0) {
      throw new Error('当前规则预设中没有已启用的程序化替换规则');
    }
    const turns = storyLog.readTurns(storyKey);
    let totalReplacements = 0;
    let touchedFloors = 0;
    if (turns.length > 0) {
      const targets = scope === 'latest' ? [turns[turns.length - 1]] : turns;
      for (const t of targets) {
        const seed = (t.index * 2654435761 + t.narrative.length) >>> 0;
        const res = applyRewriteText(t.narrative, plan, {
          rng: createDeterministicRewriteRng(seed),
        });
        if (res.replacements > 0 && res.text !== t.narrative) {
          storyLog.editTurn(storyKey, t.turnId, res.text);
          totalReplacements += res.replacements;
          touchedFloors += 1;
        }
      }
    }
    return {
      content: [{ type: 'text', text: `purified ${touchedFloors} floors (${totalReplacements} replacements)` }],
      structuredContent: {
        ...buildBootstrapPayload({ conversationId: targetConvId }),
        rewriteApplied: { touchedFloors, totalReplacements },
      },
    };
  },
);

registerAppAction(
  'story_app_delete_asset',
  {
    title: 'Delete Tavern Asset',
    description: 'Delete a card, preset, or lorebook by id.',
    inputSchema: {
      kind: z.enum(['card', 'preset', 'lorebook']),
      id: z.string(),
      conversationId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ kind, id, conversationId }) => {
    const prevCardId = storage.getConfig().activeCardId;
    if (kind === 'card') {
      storage.deleteCard(id);
      if (prevCardId === id) {
        const session = storage.getSession(DEFAULT_SESSION_ID);
        session.statData = {};
        session.state = createDefaultState();
        session.latestOptions = [];
        storage.saveSession(session);
      }
    }
    if (kind === 'preset') storage.deletePreset(id);
    if (kind === 'lorebook') storage.deleteLorebook(id);
    return {
      content: [{ type: 'text', text: 'deleted' }],
      structuredContent: buildBootstrapPayload({ conversationId }),
    };
  },
);


registerAppAction(
  'story_app_forge_list_refs',
  {
    title: 'List Local Forge Reference Files (Side-Pane Only)',
    description: 'Lists local reference lorebooks/presets from pluginData/forge/references and workspace antigravity-card/ for mounting inside the side-pane Forge Console.',
    inputSchema: {},
    _meta: APP_ONLY_META,
  },
  async () => {
    const roots = [
      { dir: path.join(storage.rootDir, 'forge', 'references'), source: 'forge/references' },
      { dir: path.join(process.cwd(), 'antigravity-card'), source: 'antigravity-card' },
      { dir: path.join(process.cwd(), '写卡助手'), source: '写卡助手' },
    ];
    const files = listForgeReferenceFiles(roots);
    return {
      content: [{ type: 'text', text: `found ${files.length} reference files` }],
      structuredContent: { files },
    };
  },
);

registerAppAction(
  'story_app_forge_simulate',
  {
    title: 'Simulate Lorebook Trigger Load from Side Pane',
    description: 'Runs live keyword/constant/recursion simulation for an external or embedded lorebook from the side pane.',
    inputSchema: {
      source: z.enum(['lorebook', 'embedded']),
      targetId: z.string().min(1),
      sampleText: z.string(),
      allowRecursion: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ source, targetId, sampleText, allowRecursion }) => {
    touchActiveTaskTool('模拟触发');
    let entries: Lorebook['entries'] = [];
    let targetName = targetId;
    if (source === 'lorebook') {
      const lb = storage.getLorebook(targetId);
      if (!lb) return { content: [{ type: 'text', text: '世界书不存在' }], isError: true };
      entries = lb.entries;
      targetName = lb.name;
    } else {
      const card = storage.getCard(targetId);
      if (!card) return { content: [{ type: 'text', text: '角色卡不存在' }], isError: true };
      entries = card.embeddedLorebook?.entries ?? [];
      targetName = `${card.name}（内嵌世界书）`;
    }
    const sim = simulateLorebookTrigger(entries, sampleText, { allowRecursion: Boolean(allowRecursion) });
    return {
      content: [{ type: 'text', text: `simulated ${sim.totalInjectedChars} chars` }],
      structuredContent: { targetName, ...sim },
    };
  },
);

registerAppAction(
  'story_app_forge_stage_task',
  {
    title: 'Stage Isolated Side-Pane Forge Console Task',
    description: 'Privately stages a World-Forge Console task with mounted local reference files into a one-time DispatchTicket so the main chat never sees NSFW prompts or reference content.',
    inputSchema: {
      mode: z.enum(['collaborate', 'patch', 'self_check']),
      targetType: z.enum(['card', 'lorebook', 'embedded_lorebook']),
      targetId: z.string().min(1),
      targetName: z.string().min(1),
      referencePaths: z.array(z.string()).optional(),
      instruction: z.string().min(1),
      conversationId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ mode, targetType, targetId, targetName, referencePaths, instruction, conversationId }) => {
    const config = storage.getConfig();
    const targetConvId = resolvePanelConversationId(conversationId) || DEFAULT_SESSION_ID;
    const activeCtx = storage.resolveActiveContext(targetConvId, config);
    const session =
      activeCtx.isWindowBound && targetConvId !== DEFAULT_SESSION_ID
        ? storage.getSession(targetConvId)
        : storage.getSession(DEFAULT_SESSION_ID);

    const now = new Date().toISOString();
    const cleanInstruction = instruction.trim();
    session.forgeChat = [
      ...(session.forgeChat ?? []),
      {
        id: `fmsg_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        role: 'user' as const,
        content: cleanInstruction,
        createdAt: now,
      },
    ].slice(-60);

    const ticket = storage.createDispatchTicket({
      ticketKind: 'world_forge',
      conversationId: targetConvId,
      cardId: activeCtx.cardId || targetId,
      slotId: activeCtx.slotId || 'default',
      presetId: activeCtx.presetId ?? null,
      input: cleanInstruction,
      dispatchedAt: Date.now(),
      forgeTask: {
        mode,
        targetType,
        targetId,
        targetName,
        referencePaths: referencePaths ?? [],
        instruction: cleanInstruction,
      },
    });
    session.pendingForgeTicket = ticket.ticket;
    session.forgeSelectedRefs = referencePaths ?? [];
    session.activeTask = {
      kind: 'forge',
      phase: 'dispatched',
      label: '⏳ 派发工坊任务…',
      startedAt: Date.now(),
      updatedAt: Date.now(),
    };
    storage.saveSession(session);
    if (targetConvId !== DEFAULT_SESSION_ID) {
      const shared = storage.getSession(DEFAULT_SESSION_ID);
      shared.pendingForgeTicket = ticket.ticket;
      storage.saveSession(shared);
    }

    return {
      content: [{ type: 'text', text: `staged forge ticket ${ticket.ticket}` }],
      structuredContent: {
        ...buildBootstrapPayload({ conversationId: targetConvId }),
        stagedForgeTicket: ticket.ticket,
      },
    };
  },
);

registerAppAction(
  'story_app_forge_apply_patch',
  {
    title: 'Apply Staged Side-Pane Forge Patch (With Backup)',
    description: 'Applies the pending Forge Console incremental patch to the target card, external lorebook, or embedded lorebook with automatic backup.',
    inputSchema: {
      conversationId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ conversationId }) => {
    const config = storage.getConfig();
    const targetConvId = resolvePanelConversationId(conversationId) || DEFAULT_SESSION_ID;
    const activeCtx = storage.resolveActiveContext(targetConvId, config);
    const session =
      activeCtx.isWindowBound && targetConvId !== DEFAULT_SESSION_ID
        ? storage.getSession(targetConvId)
        : storage.getSession(DEFAULT_SESSION_ID);

    const patch = session.pendingForgePatch;
    if (!patch) {
      return { content: [{ type: 'text', text: '当前没有待审批的工坊提案' }], isError: true };
    }

    let summaryMsg = '';
    if (patch.targetType === 'lorebook' && patch.lorebookOps && patch.lorebookOps.length > 0) {
      const lb = storage.getLorebook(patch.targetId);
      if (!lb) return { content: [{ type: 'text', text: `未找到世界书 ${patch.targetId}` }], isError: true };
      forgeStore.saveBackup('sidepane_patches', 'lorebook', lb.id, lb);
      const { entries, appliedCount } = applyLorebookPatchOps(lb.entries, patch.lorebookOps);
      storage.saveLorebook({ ...lb, entries });
      summaryMsg = `已将 ${appliedCount} 项修改写入世界书「${lb.name}」（共 ${entries.length} 条，已自动备份）`;
    } else if (
      (patch.targetType === 'embedded_lorebook' || patch.targetType === 'card') &&
      ((patch.lorebookOps && patch.lorebookOps.length > 0) || patch.cardPatch)
    ) {
      const card = storage.getCard(patch.targetId);
      if (!card) return { content: [{ type: 'text', text: `未找到角色卡 ${patch.targetId}` }], isError: true };
      forgeStore.saveBackup('sidepane_patches', 'card', card.id, card);
      let nextCard = card;
      const parts: string[] = [];
      if (patch.cardPatch) {
        nextCard = applyCardFieldPatch(nextCard, patch.cardPatch);
        parts.push('角色卡字段/开场白');
      }
      if (patch.lorebookOps && patch.lorebookOps.length > 0) {
        const baseBook: Lorebook = nextCard.embeddedLorebook ?? {
          id: `embedded_${nextCard.id}`,
          name: `${nextCard.name} 内嵌世界书`,
          entries: [],
          scanDepth: 4,
          tokenBudget: 8000,
          recursiveScanning: false,
          maxRecursionSteps: 0,
          importedAt: new Date().toISOString(),
        };
        const { entries, appliedCount } = applyLorebookPatchOps(baseBook.entries, patch.lorebookOps);
        nextCard = { ...nextCard, embeddedLorebook: { ...baseBook, entries } };
        parts.push(`${appliedCount} 项内嵌世界书修改（现有 ${entries.length} 条）`);
      }
      storage.saveCard(nextCard);
      summaryMsg = `已将 ${parts.join(' + ')} 写入角色卡「${nextCard.name}」（已自动备份）`;
    } else {
      return { content: [{ type: 'text', text: '提案内没有可应用的修改项' }], isError: true };
    }

    session.pendingForgePatch = null;
    storage.saveSession(session);
    return {
      content: [{ type: 'text', text: summaryMsg }],
      structuredContent: {
        ...buildBootstrapPayload({ conversationId: targetConvId }),
        appliedMessage: summaryMsg,
      },
    };
  },
);

registerAppAction(
  'story_app_forge_manage_chat',
  {
    title: 'Manage Side-Pane Forge Console Chat & Pending Patch',
    description: 'Discard pending patch or clear/rollback Forge Console messages.',
    inputSchema: {
      action: z.enum(['discard_patch', 'clear_chat']),
      conversationId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ action, conversationId }) => {
    const config = storage.getConfig();
    const targetConvId = resolvePanelConversationId(conversationId) || DEFAULT_SESSION_ID;
    const activeCtx = storage.resolveActiveContext(targetConvId, config);
    const session =
      activeCtx.isWindowBound && targetConvId !== DEFAULT_SESSION_ID
        ? storage.getSession(targetConvId)
        : storage.getSession(DEFAULT_SESSION_ID);
    if (action === 'discard_patch') {
      session.pendingForgePatch = null;
    } else if (action === 'clear_chat') {
      session.forgeChat = [];
      session.pendingForgePatch = null;
    }
    storage.saveSession(session);
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: buildBootstrapPayload({ conversationId: targetConvId }),
    };
  },
);

registerAppAction(
  'story_app_save_card_fields',
  {
    title: 'Save Character Card Fields Inline (With Backup)',
    description: 'Directly save edited character card fields and alternate greetings from the side-pane Character tab.',
    inputSchema: {
      cardId: z.string().min(1),
      name: z.string().optional(),
      description: z.string().optional(),
      personality: z.string().optional(),
      scenario: z.string().optional(),
      firstMessage: z.string().optional(),
      alternateGreetings: z.array(z.string()).optional(),
      systemPrompt: z.string().optional(),
      postHistoryInstructions: z.string().optional(),
      conversationId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ cardId, conversationId, ...fields }) => {
    const card = storage.getCard(cardId);
    if (!card) return { content: [{ type: 'text', text: `未找到角色卡 ${cardId}` }], isError: true };
    forgeStore.saveBackup('sidepane_edits', 'card', card.id, card);
    const next: CharacterCard = {
      ...card,
      ...(fields.name !== undefined ? { name: fields.name } : {}),
      ...(fields.description !== undefined ? { description: fields.description } : {}),
      ...(fields.personality !== undefined ? { personality: fields.personality } : {}),
      ...(fields.scenario !== undefined ? { scenario: fields.scenario } : {}),
      ...(fields.firstMessage !== undefined ? { firstMessage: fields.firstMessage } : {}),
      ...(fields.alternateGreetings !== undefined ? { alternateGreetings: fields.alternateGreetings } : {}),
      ...(fields.systemPrompt !== undefined ? { systemPrompt: fields.systemPrompt } : {}),
      ...(fields.postHistoryInstructions !== undefined
        ? { postHistoryInstructions: fields.postHistoryInstructions }
        : {}),
    };
    storage.saveCard(next);
    return {
      content: [{ type: 'text', text: `已保存角色卡「${next.name}」` }],
      structuredContent: buildBootstrapPayload({ conversationId }),
    };
  },
);


registerAppAction(
  'story_app_canon_import_volume',
  {
    title: 'Import Novel TXT/MD Volume into Canon Shelf',
    description: 'Imports a novel volume (.txt/.md) into a multi-volume Canon Shelf series, auto-splitting chapters and tagging character appearances.',
    inputSchema: {
      seriesTitle: z.string().min(1),
      seriesId: z.string().optional(),
      volumeTitle: z.string().optional(),
      fileName: z.string().min(1),
      uploadId: z.string().optional(),
      rawText: z.string().optional(),
      conversationId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ seriesTitle, seriesId, volumeTitle, fileName, uploadId, rawText, conversationId }) => {
    const content = uploadId ? consumeUploadPayload(uploadId) : rawText ?? '';
    if (!content.trim()) {
      return { content: [{ type: 'text', text: '原著文件内容为空' }], isError: true };
    }
    // Collect known character names from active card + lorebooks for automatic per-chapter appearance tagging!
    const knownNames = new Set<string>();
    for (const c of storage.listCards()) {
      if (c.name) knownNames.add(c.name);
      for (const e of c.embeddedLorebook?.entries ?? []) {
        for (const k of e.keys ?? []) {
          if (k.trim().length >= 2 && k.trim().length <= 12) knownNames.add(k.trim());
        }
      }
    }
    for (const lb of storage.listLorebooks()) {
      for (const e of lb.entries) {
        for (const k of e.keys ?? []) {
          if (k.trim().length >= 2 && k.trim().length <= 12) knownNames.add(k.trim());
        }
      }
    }
    const { series, volume } = canonShelf.addVolume({
      seriesId,
      seriesTitle,
      volumeTitle: volumeTitle || fileName.replace(/\.(txt|md)$/i, ''),
      fileName,
      rawText: content,
      knownCharacterNames: Array.from(knownNames),
    });
    return {
      content: [{ type: 'text', text: `已导入《${series.title}》· ${volume.title}（切分 ${volume.chapterCount} 章）` }],
      structuredContent: {
        ...buildBootstrapPayload({ conversationId }),
        importedSeriesId: series.seriesId,
        importedChapterCount: volume.chapterCount,
      },
    };
  },
);

registerAppAction(
  'story_app_canon_delete',
  {
    title: 'Delete Canon Series or Volume',
    description: 'Deletes an entire Canon Shelf series or a single volume within it.',
    inputSchema: {
      seriesId: z.string().min(1),
      volumeId: z.string().optional(),
      conversationId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ seriesId, volumeId, conversationId }) => {
    if (volumeId) {
      canonShelf.deleteVolume(seriesId, volumeId);
    } else {
      canonShelf.deleteSeries(seriesId);
    }
    return {
      content: [{ type: 'text', text: 'deleted' }],
      structuredContent: buildBootstrapPayload({ conversationId }),
    };
  },
);

registerAppAction(
  'story_app_canon_save_style',
  {
    title: 'Save Work Style & Essence Profile (Optionally Sync to Embedded Lorebook)',
    description: 'Saves the 5-dimension Work Style & Essence Profile on a Canon Shelf series and optionally writes it as a constant depth=2 entry into the active card embedded lorebook.',
    inputSchema: {
      seriesId: z.string().min(1),
      essenceAndAppeal: z.string(),
      povAndRhythm: z.string(),
      motifsAndBlacklist: z.string(),
      dialogueAndChemistry: z.string(),
      canonicalExcerpts: z.string(),
      syncToCardId: z.string().optional(),
      conversationId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ seriesId, syncToCardId, conversationId, ...style }) => {
    const updated = canonShelf.saveSummaryOrStyle({ seriesId, styleProfile: style });
    if (!updated) {
      return { content: [{ type: 'text', text: '书架不存在' }], isError: true };
    }
    if (syncToCardId) {
      const card = storage.getCard(syncToCardId);
      if (card) {
        forgeStore.saveBackup('style_sync', 'card', card.id, card);
        const formatted = formatWorkStyleProfileBlock(updated.styleProfile, updated.title);
        const baseBook: Lorebook = card.embeddedLorebook ?? {
          id: `embedded_${card.id}`,
          name: `${card.name} 内嵌世界书`,
          entries: [],
          scanDepth: 4,
          tokenBudget: 8000,
          recursiveScanning: false,
          maxRecursionSteps: 0,
          importedAt: new Date().toISOString(),
        };
        const entryTitle = `【文风与作品神髓】${updated.title}`;
        const existing = baseBook.entries.find((e) => e.comment === entryTitle);
        const { entries } = applyLorebookPatchOps(baseBook.entries, [
          existing
            ? { op: 'update', uid: String(existing.uid), content: formatted, constant: true, enabled: true, position: 'in_chat', depth: 2, order: 525 }
            : { op: 'add', comment: entryTitle, content: formatted, keys: [], constant: true, enabled: true, position: 'in_chat', depth: 2, order: 525 },
        ]);
        storage.saveCard({ ...card, embeddedLorebook: { ...baseBook, entries } });
      }
    }
    return {
      content: [{ type: 'text', text: 'style saved' }],
      structuredContent: buildBootstrapPayload({ conversationId }),
    };
  },
);

registerAppAction(
  'story_app_forge_create_blank',
  {
    title: 'Create Blank Character Card or External Lorebook From Scratch',
    description: 'Creates a brand-new blank character card (with empty embedded lorebook) or external lorebook in the library.',
    inputSchema: {
      kind: z.enum(['card', 'lorebook']),
      name: z.string().min(1),
      activate: z.boolean().optional(),
      conversationId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ kind, name, activate, conversationId }) => {
    const cleanName = name.trim();
    const slug =
      cleanName
        .toLowerCase()
        .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 40) || kind;
    const id = `${slug}-${crypto.randomBytes(3).toString('hex')}`;
    const now = new Date().toISOString();

    if (kind === 'card') {
      const created: CharacterCard = {
        id,
        name: cleanName,
        creator: 'TavernInAGY Forge',
        characterVersion: '1.0',
        description: '',
        personality: '',
        scenario: '',
        firstMessage: '',
        alternateGreetings: [],
        messageExample: '',
        systemPrompt: '',
        postHistoryInstructions: '',
        creatorNotes: '',
        tags: [],
        embeddedLorebook: {
          id: `embedded_${id}`,
          name: `${cleanName} · 内嵌世界书`,
          entries: [],
          scanDepth: 4,
          tokenBudget: 8000,
          recursiveScanning: false,
          maxRecursionSteps: 0,
          importedAt: now,
        },
        importedAt: now,
      };
      storage.saveCard(created);
      if (activate !== false) {
        storage.saveConfig({ activeCardId: created.id });
      }
      return {
        content: [{ type: 'text', text: `已新建角色卡「${cleanName}」` }],
        structuredContent: {
          ...buildBootstrapPayload({ conversationId }),
          createdId: created.id,
          createdKind: 'card',
        },
      };
    }

    const createdBook: Lorebook = {
      id,
      name: cleanName,
      entries: [],
      scanDepth: 4,
      tokenBudget: 8000,
      recursiveScanning: false,
      maxRecursionSteps: 0,
      importedAt: now,
    };
    storage.saveLorebook(createdBook);
    if (activate !== false) {
      const cfg = storage.getConfig();
      if (!cfg.activeLorebookIds.includes(createdBook.id)) {
        storage.saveConfig({ activeLorebookIds: [...cfg.activeLorebookIds, createdBook.id] });
      }
    }
    return {
      content: [{ type: 'text', text: `已新建世界书「${cleanName}」` }],
      structuredContent: {
        ...buildBootstrapPayload({ conversationId }),
        createdId: createdBook.id,
        createdKind: 'lorebook',
      },
    };
  },
);

registerAppAction(
  'story_app_forge_export_card',
  {
    title: 'Export Character Card as V2/V3 PNG or JSON',
    description: 'Packs a character card (including embedded lorebook, alternate greetings, regex scripts, and helper scripts) into a SillyTavern-compatible PNG or JSON file.',
    inputSchema: {
      cardId: z.string().min(1),
      format: z.enum(['png', 'json']).default('png'),
      coverPngBase64: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ cardId, format, coverPngBase64 }) => {
    const card = storage.getCard(cardId);
    if (!card) {
      return { content: [{ type: 'text', text: `未找到角色卡 ${cardId}` }], isError: true };
    }
    const safeName = card.name.replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 56) || 'character_card';
    let fileBuf: Buffer;
    let filename: string;
    let mimeType: string;

    if (format === 'json') {
      const obj = exportCharacterCardV2Json(card, 'v2');
      fileBuf = Buffer.from(JSON.stringify(obj, null, 2), 'utf8');
      filename = `${safeName}.json`;
      mimeType = 'application/json';
    } else {
      let coverBuf: Buffer | undefined;
      if (coverPngBase64) {
        const cleanB64 = coverPngBase64.replace(/^data:image\/[a-z0-9.+-]+;base64,/i, '');
        coverBuf = Buffer.from(cleanB64, 'base64');
        // Persist updated PNG avatar on the card if user provided a new cover PNG
        if (coverBuf.length > 8) {
          storage.saveCard({
            ...card,
            avatarDataUrl: `data:image/png;base64,${coverBuf.toString('base64')}`,
          });
        }
      }
      fileBuf = packCharacterCardPng(card, coverBuf);
      filename = `${safeName}.png`;
      mimeType = 'image/png';
    }

    const exportDir = path.join(storage.rootDir, 'exports', 'cards');
    fs.mkdirSync(exportDir, { recursive: true });
    const savedPath = path.join(exportDir, filename);
    fs.writeFileSync(savedPath, fileBuf);

    return {
      content: [{ type: 'text', text: `已导出角色卡 ${filename}` }],
      structuredContent: {
        ok: true,
        filename,
        mimeType,
        base64Data: fileBuf.toString('base64'),
        savedPath,
      },
    };
  },
);

registerAppAction(
  'story_app_canon_scan_characters',
  {
    title: 'Scan Character Candidates Across Canon Shelf Series',
    description: 'Zero-token fast scan of recurring character names and dialogue speakers across all volumes of a Canon Shelf series.',
    inputSchema: {
      seriesId: z.string().min(1),
    },
    _meta: APP_ONLY_META,
  },
  async ({ seriesId }) => {
    const candidates = scanCanonSeriesCharacters(canonShelf, seriesId);
    return {
      content: [{ type: 'text', text: `扫描到 ${candidates.length} 名候选角色` }],
      structuredContent: { ok: true, candidates },
    };
  },
);

registerAppAction(
  'story_app_manga_get_status',
  {
    title: 'Get Manga-to-Shelf Multimodal Config & Job Status',
    inputSchema: {},
    _meta: APP_ONLY_META,
  },
  async () => ({
    content: [{ type: 'text', text: 'manga status loaded' }],
    structuredContent: {
      config: resolveMangaIngestConfig(storage.getConfig().mangaIngest),
      hasApiKey: Boolean(storage.getMangaSecrets().apiKey),
      jobStatus: getMangaIngestJobStatus(),
    },
  }),
);

registerAppAction(
  'story_app_manga_update_config',
  {
    title: 'Update Manga-to-Shelf Multimodal Config & Secret API Key',
    inputSchema: {
      mangaIngest: z
        .object({
          executor: z.enum(['external_api', 'subagent']).optional(),
          apiBaseUrl: z.string().optional(),
          model: z.string().optional(),
          subagentModel: z.enum(['flash', 'flash_lite', 'pro', 'inherit']).optional(),
          batchSize: z.number().int().min(1).max(6).optional(),
          concurrency: z.number().int().min(1).max(4).optional(),
          bilingualDialogue: z.boolean().optional(),
          temperature: z.number().min(0).max(1.5).optional(),
          maxTokens: z.number().int().min(512).max(32768).optional(),
          visualRosterBySeries: z.record(z.string()).optional(),
        })
        .optional(),
      apiKey: z.string().optional(),
      clearApiKey: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ mangaIngest, apiKey, clearApiKey }) => {
    if (mangaIngest) {
      const prev = resolveMangaIngestConfig(storage.getConfig().mangaIngest);
      const next = resolveMangaIngestConfig({
        ...prev,
        ...mangaIngest,
        visualRosterBySeries: {
          ...(prev.visualRosterBySeries ?? {}),
          ...(mangaIngest.visualRosterBySeries ?? {}),
        },
      });
      storage.saveConfig({ mangaIngest: next });
    }
    if (clearApiKey) {
      storage.saveMangaSecrets({ apiKey: '' });
    } else if (apiKey !== undefined && apiKey.trim().length > 0) {
      storage.saveMangaSecrets({ apiKey: apiKey.trim() });
    }
    return {
      content: [{ type: 'text', text: 'manga config updated' }],
      structuredContent: {
        config: resolveMangaIngestConfig(storage.getConfig().mangaIngest),
        hasApiKey: Boolean(storage.getMangaSecrets().apiKey),
        jobStatus: getMangaIngestJobStatus(),
      },
    };
  },
);

registerAppAction(
  'story_app_manga_fetch_models',
  {
    title: 'Fetch Models From Custom Multimodal Endpoint',
    inputSchema: {
      apiBaseUrl: z.string().optional(),
      apiKey: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ apiBaseUrl, apiKey }) => {
    const res = await fetchMangaVisionModels(storage, apiBaseUrl, apiKey);
    return {
      content: [{ type: 'text', text: res.ok ? `获取到 ${res.models.length} 个模型` : (res.error || 'failed') }],
      structuredContent: res,
      ...(res.ok ? {} : { isError: true }),
    };
  },
);

registerAppAction(
  'story_app_manga_test_vision',
  {
    title: 'Test Custom Multimodal Vision Endpoint',
    inputSchema: {
      apiBaseUrl: z.string().optional(),
      apiKey: z.string().optional(),
      model: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ apiBaseUrl, apiKey, model }) => {
    const res = await testMangaVisionEndpoint(storage, { apiBaseUrl, apiKey, model });
    return {
      content: [{ type: 'text', text: res.detail }],
      structuredContent: res,
      ...(res.ok ? {} : { isError: true }),
    };
  },
);

registerAppAction(
  'story_app_manga_preview_folder',
  {
    title: 'Preview Chapters & Pages in Local Manga Folder',
    inputSchema: {
      folderPath: z.string().min(1),
      chapterTitle: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ folderPath, chapterTitle }) => {
    const { preview } = scanMangaFolderChapters(folderPath, chapterTitle);
    return {
      content: [{ type: 'text', text: preview.ok ? `共 ${preview.chapters.length} 话 / ${preview.totalPages} 页` : (preview.reason || 'failed') }],
      structuredContent: { ...preview },
      ...(preview.ok ? {} : { isError: true }),
    };
  },
);

registerAppAction(
  'story_app_manga_start_job',
  {
    title: 'Start Multimodal Manga-to-Shelf Ingestion Job',
    inputSchema: {
      seriesId: z.string().optional(),
      seriesTitle: z.string().min(1),
      volumeTitle: z.string().optional(),
      visualRoster: z.string().optional(),
      folderPath: z.string().optional(),
      chapterTitle: z.string().optional(),
      uploadedPages: z
        .array(
          z.object({
            name: z.string(),
            dataUrl: z.string(),
          }),
        )
        .optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ seriesId, seriesTitle, volumeTitle, visualRoster, folderPath, chapterTitle, uploadedPages }) => {
    // Persist visual roster for this series automatically
    if (visualRoster !== undefined && seriesTitle.trim()) {
      const prev = resolveMangaIngestConfig(storage.getConfig().mangaIngest);
      storage.saveConfig({
        mangaIngest: resolveMangaIngestConfig({
          ...prev,
          visualRosterBySeries: {
            ...(prev.visualRosterBySeries ?? {}),
            [seriesId || seriesTitle.trim()]: visualRoster,
          },
        }),
      });
    }

    let chapters = [] as ReturnType<typeof scanMangaFolderChapters>['chapters'];
    if (uploadedPages && uploadedPages.length > 0) {
      chapters = [
        {
          chapterTitle: chapterTitle?.trim() || '第 1 话',
          pages: uploadedPages,
        },
      ];
    } else if (folderPath?.trim()) {
      const scanned = scanMangaFolderChapters(folderPath, chapterTitle);
      if (!scanned.preview.ok) {
        return {
          content: [{ type: 'text', text: scanned.preview.reason || '扫描文件夹失败' }],
          structuredContent: { ok: false, reason: scanned.preview.reason, status: getMangaIngestJobStatus() },
          isError: true,
        };
      }
      chapters = scanned.chapters;
    } else {
      return {
        content: [{ type: 'text', text: '请填写本地漫画文件夹路径或拖入漫画单页图片' }],
        isError: true,
      };
    }

    const started = startMangaIngestJob(storage, {
      seriesId,
      seriesTitle,
      volumeTitle,
      visualRoster,
      chapters,
    });
    return {
      content: [{ type: 'text', text: started.ok ? '已启动漫画多模态转写任务' : (started.reason || 'failed') }],
      structuredContent: started,
      ...(started.ok ? {} : { isError: true }),
    };
  },
);

registerAppAction(
  'story_app_manga_stop_job',
  {
    title: 'Stop Active Manga Ingestion Job',
    inputSchema: {},
    _meta: APP_ONLY_META,
  },
  async () => {
    const status = stopMangaIngestJob();
    return {
      content: [{ type: 'text', text: '已发送停止信号' }],
      structuredContent: { ok: true, jobStatus: status },
    };
  },
);

registerAppAction(
  'story_app_stage_chapter_rewrite',
  {
    title: 'Stage In-Place Annotated Chapter Rewrite Ticket',
    description: 'Stages an isolated chapter_rewrite DispatchTicket with the user keep/fix annotations so the main chat never touches raw prose.',
    inputSchema: {
      turnId: z.string().min(1),
      floorIndex: z.number().int().min(1),
      keepAndFixNote: z.string().min(1),
      canonSeriesId: z.string().optional(),
      styleGuidance: z.string().optional(),
      conversationId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ turnId, floorIndex, keepAndFixNote, canonSeriesId, styleGuidance, conversationId }) => {
    const config = storage.getConfig();
    const targetConvId = resolvePanelConversationId(conversationId) || DEFAULT_SESSION_ID;
    const activeCtx = storage.resolveActiveContext(targetConvId, config);
    if (!activeCtx.cardId) {
      return { content: [{ type: 'text', text: '当前未激活角色卡' }], isError: true };
    }
    const session =
      activeCtx.isWindowBound && targetConvId !== DEFAULT_SESSION_ID
        ? storage.getSession(targetConvId)
        : storage.getSession(DEFAULT_SESSION_ID);

    const ticket = storage.createDispatchTicket({
      ticketKind: 'chapter_rewrite',
      conversationId: targetConvId,
      cardId: activeCtx.cardId,
      slotId: activeCtx.slotId || 'default',
      presetId: activeCtx.presetId ?? null,
      input: `[第 #${floorIndex} 章批注重写] ${keepAndFixNote.trim()}`,
      dispatchedAt: Date.now(),
      chapterRewriteTask: {
        turnId,
        floorIndex,
        keepAndFixNote: keepAndFixNote.trim(),
        canonSeriesId,
        styleGuidance,
      },
    });
    session.pendingChapterRewriteTicket = ticket.ticket;
    session.activeTask = {
      kind: 'rewrite',
      phase: 'dispatched',
      label: '⏳ 派发批注重写…',
      startedAt: Date.now(),
      updatedAt: Date.now(),
    };
    storage.saveSession(session);
    if (targetConvId !== DEFAULT_SESSION_ID) {
      const shared = storage.getSession(DEFAULT_SESSION_ID);
      shared.pendingChapterRewriteTicket = ticket.ticket;
      storage.saveSession(shared);
    }
    return {
      content: [{ type: 'text', text: `staged rewrite ticket ${ticket.ticket}` }],
      structuredContent: {
        ...buildBootstrapPayload({ conversationId: targetConvId }),
        stagedRewriteTicket: ticket.ticket,
      },
    };
  },
);

registerAppAction(
  'story_app_undo_chapter_rewrite',
  {
    title: 'Undo In-Place Chapter Rewrite',
    description: 'Restores the backed-up previousNarrative on a rewritten floor/chapter.',
    inputSchema: {
      turnId: z.string().min(1),
      conversationId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ turnId, conversationId }) => {
    const config = storage.getConfig();
    const targetConvId = resolvePanelConversationId(conversationId) || DEFAULT_SESSION_ID;
    const storyKey = getActiveStoryKey(config, targetConvId);
    const restored = storyLog.undoTurnRewrite(storyKey, turnId);
    if (!restored) {
      return { content: [{ type: 'text', text: '没有可撤回的旧版本' }], isError: true };
    }
    const totalFloors = storyLog.countTurns(storyKey);
    if (restored.index === totalFloors) {
      const existingDir = storage.getStoryDirectorState(storyKey);
      if (existingDir) {
        existingDir.characterMatrix = restored.characterMatrixSnapshot
          ? cloneCharacterMatrix(restored.characterMatrixSnapshot)
          : cloneCharacterMatrix(existingDir.initialCharacterMatrix);
        existingDir.updatedAt = new Date().toISOString();
        storage.saveStoryDirectorState(storyKey, existingDir);
      }
    }
    return {
      content: [{ type: 'text', text: 'restored' }],
      structuredContent: buildBootstrapPayload({ conversationId: targetConvId }),
    };
  },
);

registerAppAction(
  'story_app_export_novel',
  {
    title: 'Export Novel Playthrough as EPUB 3 or TOC HTML (With Local Disk Save)',
    description: 'Exports the active slot chapters into a standard .epub e-book (with full TOC) or standalone sidebar-TOC .html reader, saving directly to local disk and returning base64 for browser download.',
    inputSchema: {
      format: z.enum(['epub', 'html']).optional(),
      bookTitle: z.string().optional(),
      includeOpening: z.boolean().optional(),
      includeSummary: z.boolean().optional(),
      conversationId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ format, bookTitle, includeOpening, includeSummary, conversationId }) => {
    const config = storage.getConfig();
    const targetConvId = resolvePanelConversationId(conversationId) || DEFAULT_SESSION_ID;
    const activeCtx = storage.resolveActiveContext(targetConvId, config);
    const card = activeCtx.cardId ? storage.getCard(activeCtx.cardId) : null;
    if (!card) {
      return { content: [{ type: 'text', text: '当前未选择角色卡' }], isError: true };
    }
    const slotId = activeCtx.slotId || 'default';
    const storyKey = resolveStoryKey(card.id, slotId);
    const turns = storyLog.readTurns(storyKey);
    if (turns.length === 0) {
      return { content: [{ type: 'text', text: '当前存档还没有已生成的章节/楼层可导出' }], isError: true };
    }

    const allGreetings = [card.firstMessage, ...(card.alternateGreetings ?? [])];
    const gIdx = Math.max(0, Math.min(Math.max(0, allGreetings.length - 1), config.activeGreetingIndices?.[storyKey] ?? 0));
    const openingRaw = allGreetings[gIdx] ?? '';
    const slotLabel = config.slotLabels?.[storyKey]?.trim();
    const resolvedTitle =
      bookTitle?.trim() ||
      (slotLabel ? `${card.name} · ${slotLabel}` : card.name);
    const safeName = resolvedTitle.replace(/[\\/:*?"<>|]/g, '_').slice(0, 80) || 'novel';
    const fmt = format ?? 'epub';

    let fileBuf: Buffer;
    let ext: string;
    let mimeType: string;
    let chapterCount = 0;
    let totalChars = 0;

    if (fmt === 'html') {
      const res = exportNovelAsReaderHtml({
        bookTitle: resolvedTitle,
        author: config.userName || 'Tavern Auto-Director',
        opening: openingRaw,
        includeOpeningAsPrologue: includeOpening ?? false,
        includeChapterSummary: includeSummary ?? false,
        turns,
      });
      fileBuf = Buffer.from(res.html, 'utf-8');
      ext = 'html';
      mimeType = 'text/html;charset=utf-8';
      chapterCount = res.chapters.length;
      totalChars = res.totalChars;
    } else {
      const res = exportNovelAsEpub({
        bookTitle: resolvedTitle,
        author: config.userName || 'Tavern Auto-Director',
        opening: openingRaw,
        includeOpeningAsPrologue: includeOpening ?? false,
        includeChapterSummary: includeSummary ?? false,
        turns,
      });
      fileBuf = res.buffer;
      ext = 'epub';
      mimeType = 'application/epub+zip';
      chapterCount = res.chapters.length;
      totalChars = res.totalChars;
    }

    const stamp = new Date().toISOString().slice(0, 10);
    const fileName = `${safeName}_${chapterCount}章_${stamp}.${ext}`;
    const savedPaths: string[] = [];

    const primaryOutDir = path.join(storage.rootDir, 'exports');
    fs.mkdirSync(primaryOutDir, { recursive: true });
    const primaryPath = path.join(primaryOutDir, fileName);
    fs.writeFileSync(primaryPath, fileBuf);
    savedPaths.push(primaryPath);

    // Also save to workspace `小说导出/` when available on this machine for 1-second access
    const workspaceHint = 'D:/文档/antigravity-anka';
    if (fs.existsSync(workspaceHint)) {
      try {
        const wsExportDir = path.join(workspaceHint, '小说导出');
        fs.mkdirSync(wsExportDir, { recursive: true });
        const wsPath = path.join(wsExportDir, fileName);
        fs.writeFileSync(wsPath, fileBuf);
        savedPaths.unshift(wsPath);
      } catch {
        // ignore if non-writable
      }
    }

    return {
      content: [{ type: 'text', text: `已导出《${resolvedTitle}》（${chapterCount} 章，${totalChars} 字）至 ${savedPaths[0]}` }],
      structuredContent: {
        ok: true,
        fileName,
        mimeType,
        base64Data: fileBuf.toString('base64'),
        chapterCount,
        totalChars,
        savedPath: savedPaths[0],
        savedPaths,
      },
    };
  },
);

registerAppAction(
  'story_app_get_floor_character_matrix',
  {
    title: 'Get Historical Floor Character Matrix Snapshot',
    description:
      'Returns the exact Character Node State Matrix snapshot as of a specific committed floor (or #0 baseline) without bloating every bootstrap poll.',
    inputSchema: {
      floorIndex: z.number().int().min(0),
      conversationId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ floorIndex, conversationId }) => {
    const config = storage.getConfig();
    const targetConvId = resolvePanelConversationId(conversationId) || DEFAULT_SESSION_ID;
    const storyKey = getActiveStoryKey(config, targetConvId);
    const dirState = storage.getStoryDirectorState(storyKey);
    if (floorIndex === 0) {
      const baseSnap = dirState?.initialCharacterMatrix ?? [];
      return {
        content: [{ type: 'text', text: 'floor #0 baseline character matrix' }],
        structuredContent: {
          floorIndex: 0,
          found: baseSnap.length > 0,
          characterMatrix: baseSnap,
        },
      };
    }
    const turns = storyLog.readTurns(storyKey);
    const candidates = turns.filter((t) => t.index <= floorIndex && Array.isArray(t.characterMatrixSnapshot));
    const snap =
      candidates.length > 0
        ? candidates[candidates.length - 1].characterMatrixSnapshot ?? []
        : dirState?.initialCharacterMatrix ?? dirState?.characterMatrix ?? [];
    return {
      content: [{ type: 'text', text: `floor #${floorIndex} character matrix (${snap.length} roles)` }],
      structuredContent: {
        floorIndex,
        found: candidates.length > 0 || snap.length > 0,
        characterMatrix: snap,
      },
    };
  },
);

registerAppAction(
  'story_app_update_character_matrix',
  {
    title: 'Save or Mutate 6-Layer Character Node State Matrix',
    description:
      'Persists user edits, additions, deletions, or lock toggles on the underlying per-playthrough 6-layer Character Node Matrix (shared across /rp, Scheduled Director, Auto-Director, and Novel Simulation).',
    inputSchema: {
      conversationId: z.string().optional(),
      replaceAll: z.boolean().optional(),
      deleteCharacterName: z.string().optional(),
      characters: z
        .array(
          z.object({
            name: z.string().min(1),
            roleTag: z.string().optional(),
            aliases: z.array(z.string()).optional(),
            physicalState: z.string().optional(),
            longTermPursuit: z.string().optional(),
            shortTermGoal: z.string().optional(),
            immediateWorryAndGrudge: z.string().optional(),
            dailyNeedsAndCircle: z.string().optional(),
            knowledgeAndBlindSpots: z.string().optional(),
            relationalStance: z.string().optional(),
            arcTension: z.string().optional(),
            unexpectedVariable: z.string().optional(),
            locked: z.boolean().optional(),
            presenceMode: z.enum(['auto', 'pinned', 'dormant']).optional(),
          }),
        )
        .optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ conversationId, replaceAll, deleteCharacterName, characters }) => {
    const config = storage.getConfig();
    const targetConvId = resolvePanelConversationId(conversationId) || DEFAULT_SESSION_ID;
    const storyKey = getActiveStoryKey(config, targetConvId);
    const floors = storyLog.countTurns(storyKey);
    const dirBase = ensureDirectorState(storage.getStoryDirectorState(storyKey), floors);

    if (deleteCharacterName?.trim()) {
      const targetNorm = deleteCharacterName.trim().toLowerCase();
      dirBase.characterMatrix = (dirBase.characterMatrix ?? []).filter(
        (c) => c.name.trim().toLowerCase() !== targetNorm,
      );
    } else if (characters) {
      dirBase.characterMatrix = mergeCharacterMatrix(dirBase.characterMatrix, characters, floors, {
        fromUserUi: true,
        replaceAll: Boolean(replaceAll),
      });
    }
    if (floors === 0) {
      dirBase.initialCharacterMatrix = cloneCharacterMatrix(dirBase.characterMatrix ?? []) ?? [];
      dirBase.matrixGreetingIndex = config.activeGreetingIndices?.[storyKey] ?? 0;
    } else {
      if (dirBase.initialCharacterMatrix === undefined) {
        dirBase.initialCharacterMatrix = [];
      }
      storyLog.updateLatestTurnCharacterMatrix(storyKey, dirBase.characterMatrix);
    }
    dirBase.updatedAt = new Date().toISOString();
    storage.saveStoryDirectorState(storyKey, dirBase);

    return {
      content: [{ type: 'text', text: 'character matrix updated' }],
      structuredContent: {
        ok: true,
        characterMatrix: dirBase.characterMatrix ?? [],
      },
    };
  },
);

registerAppAction(
  'story_app_update_phased_plan',
  {
    title: 'Save or Mutate Underlying Phased Stage Blueprint',
    description: 'Persists edits to the per-playthrough Phased Stage Blueprint (masterObjective, stages, beats, active stage, or clear).',
    inputSchema: {
      conversationId: z.string().optional(),
      clear: z.boolean().optional(),
      phasedPlan: z
        .object({
          masterObjective: z.string().min(1),
          chosenRouteLabel: z.string().optional(),
          stopOnCriticalDice: z.boolean().optional(),
          originMode: z.enum(['from_scratch', 'canon_fork']).optional(),
          canonSeriesId: z.string().optional(),
          forkVolumeIndex: z.number().int().min(0).optional(),
          forkChapterIndex: z.number().int().min(0).optional(),
          includeForwardRadar: z.boolean().optional(),
          targetMinChars: z.number().int().min(500).max(15000).optional(),
          targetMaxChars: z.number().int().min(800).max(20000).optional(),
          styleGuidance: z.string().optional(),
          stages: z.array(
            z.object({
              stageId: z.string().optional(),
              title: z.string().min(1),
              objective: z.string().min(1),
              targetChapters: z.number().int().min(1).max(8).optional(),
              completedChapters: z.number().int().min(0).optional(),
              status: z.enum(['pending', 'active', 'completed']).optional(),
              chapterBeats: z.array(z.string()).optional(),
            }),
          ),
        })
        .optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ conversationId, clear, phasedPlan }) => {
    const config = storage.getConfig();
    const targetConvId = resolvePanelConversationId(conversationId) || DEFAULT_SESSION_ID;
    const storyKey = getActiveStoryKey(config, targetConvId);
    const floors = storyLog.countTurns(storyKey);
    const dirBase = ensureDirectorState(storage.getStoryDirectorState(storyKey), floors);

    if (clear) {
      dirBase.phasedPlan = undefined;
    } else if (phasedPlan) {
      dirBase.phasedPlan = {
        ...(dirBase.phasedPlan ?? {}),
        ...phasedPlan,
        stages: normalizePhasedStages(phasedPlan.stages),
        updatedAt: new Date().toISOString(),
      };
    }
    dirBase.updatedAt = new Date().toISOString();
    storage.saveStoryDirectorState(storyKey, dirBase);

    return {
      content: [{ type: 'text', text: 'phased plan updated' }],
      structuredContent: {
        ok: true,
        phasedPlan: dirBase.phasedPlan ?? null,
      },
    };
  },
);

async function main() {
  imRelayManager.startWatchLoop();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

if (isDirectMain(import.meta.url)) {
  main().catch((err) => {
    console.error('TavernInAGY MCP server error:', err);
    process.exit(1);
  });
}
