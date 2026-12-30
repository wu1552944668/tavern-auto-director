import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { App } from '@modelcontextprotocol/ext-apps';
import { readerArrowAction } from './reader-arrows';
import { z as zod4 } from 'zod4';
import * as lodash from 'lodash-es';
import type {
  BackgroundTaskStatus,
  CharacterNodeState,
  DirectorTrackMode,
  ForgeConsoleMessage,
  ForgeStagedPatch,
  ImBridgeConfig,
  ImQueuedInboundMessage,
  ImTargetRef,
  MemoryPluginConfig,
  PromptPaddingConfig,
  RegexScript,
  RewriteEngineSettings,
  SensitiveWordFilterConfig,
  StoryChronicleSnapshot,
  StoryPhasedPlan,
  WriterCommitMode,
} from '../core/types';
import { resolveMemoryPluginConfig, splitTurnsByRecentFloors } from '../core/memory-engine';
import { MvuTreeView } from './MvuTreeView';
import { TavernFrontendHost, type CardFrontendPayload } from './TavernFrontendHost';
import { MvuZodRuntimeHost } from './MvuZodRuntimeHost';
import { FloorRenderer } from './FloorRenderer';
import {
  isProseBeautifierScript,
  type SandboxHelperControlHandler,
  type SandboxMessageMutator,
  type SandboxMessageOp,
  type SandboxMessageResult,
  type SandboxWorldbookEntry,
} from './sandbox-shim';
import { buildChatRows, type ChatRowTarget } from './chat-rows';
import { callAppTool } from './app-rpc';
import { createWorldbookWriteQueue } from './worldbook-write-queue';
import { stableStringify } from './stable-json';
import { ForgeConsoleTab } from './ForgeConsoleTab';
import { InlineCardEditor, type ActiveCardDetail } from './InlineCardEditor';
import type { CanonSeriesSummaryItem } from './CanonShelfPanel';
import { NovelSimSetupPanel } from './NovelSimSetupPanel';
import { CharacterMatrixBoard } from './CharacterMatrixBoard';
import { unpackCharacterCardPng } from './png-unpack';
import { SensitiveFilterSettings, type SensitiveFilterPreviewResult } from './SensitiveFilterSettings';
import { PromptPaddingSettings, type PromptPaddingPreviewResult } from './PromptPaddingSettings';
import { RewriteSettings, type RewriteSummary } from './RewriteSettings';
import { ChronicleSpinePanel } from './ChronicleSpinePanel';
import { CharacterCardLibrary } from './CharacterCardLibrary';
import { UserPersonas, type PersonaSnapshot } from './UserPersonas';
import { GlobalHelperManager, prepareGlobalHelperImport } from './GlobalHelperManager';
import { TableDatabaseSettings, type TableDatabaseStatusSummary } from './TableDatabaseSettings';
import { PeriodicAnalyzerSettings, type AnalyzerStatusSummary } from './PeriodicAnalyzerSettings';
import { ImBridgeSettings, type ImBridgeStatusSummary } from './ImBridgeSettings';

if (typeof window !== 'undefined') {
  const w = window as unknown as Record<string, unknown>;
  w.__TAVERN_ZOD4__ = zod4;
  w.__TAVERN_LODASH__ = lodash;
}

interface EmbeddedLoreEntrySummary {
  uid: string;
  comment: string;
  keys: string[];
  constant: boolean;
  enabled: boolean;
  order: number;
}

interface HelperScriptSummary {
  index: number;
  name: string;
  enabled: boolean;
  charLength: number;
}

interface CardSummary {
  id: string;
  name: string;
  description: string;
  personality: string;
  scenario: string;
  firstMessage: string;
  allGreetings?: string[];
  activeGreetingIndex?: number;
  tags: string[];
  charData?: {
    name: string;
    description?: string;
    personality?: string;
    scenario?: string;
    first_mes?: string;
    tags?: string[];
  };
  avatarDataUrl?: string;
  avatarSize?: number;
  hasEmbeddedLorebook: boolean;
  embeddedLorebookName?: string;
  embeddedLorebookCount: number;
  embeddedLorebookEntries?: EmbeddedLoreEntrySummary[];
  lockLorebooks?: boolean;
  boundLorebookIds?: string[];
  hasFrontendHtml?: boolean;
  hasHelperScripts?: boolean;
  regexScripts?: PresetRegexSummary[];
  helperScripts?: HelperScriptSummary[];
}

interface PresetPromptSummary {
  identifier: string;
  name: string;
  role: string;
  enabled: boolean;
  marker: boolean;
  isSectionHeader: boolean;
  charLength: number;
}

interface PresetRegexSummary {
  index: number;
  scriptName: string;
  disabled: boolean;
  placement: number[];
  markdownOnly: boolean;
  promptOnly: boolean;
  minDepth: number | null;
  maxDepth: number | null;
}

interface PresetSummary {
  id: string;
  name: string;
  regexCount: number;
  samplingMeta: Record<string, unknown>;
  prompts: PresetPromptSummary[];
  regexScripts?: PresetRegexSummary[];
  helperScripts?: HelperScriptSummary[];
}

interface LorebookSummary {
  id: string;
  name: string;
  entryCount: number;
  constantCount: number;
  scanDepth: number;
  tokenBudget: number;
}

interface LiveState {
  location: string;
  timeOfDay: string;
  mood: string;
  outfit: string;
  affection: number;
  inventory: string[];
  activeGoals: string[];
  summary: string;
}

interface WaveOption {
  label: string;
  category: string;
  text: string;
}

interface DiceEventItem {
  roll: number;
  sides: number;
  intensity: 'off' | 'low' | 'medium' | 'high';
  tier: 'crit_fail' | 'minor_twist' | 'normal' | 'minor_boon' | 'crit_success';
  label: string;
  directive: string;
  triggersBrake: boolean;
  suggestNarratorTurn: boolean;
}

interface AutoRunSummary {
  runId: string;
  status: 'running' | 'paused' | 'completed' | 'rolled_back';
  direction: string;
  turnMode: 'auto' | 'fixed';
  pacingMode: 'focus' | 'round';
  randomIntensity: 'off' | 'low' | 'medium' | 'high';
  writerModel: 'inherit' | 'flash_lite' | 'flash' | 'pro';
  plannedTurns: number;
  maxTurns: number;
  completedTurns: number;
  startFloorIndex: number;
  brakeReason: string;
}

interface StoryTurnItem {
  turnId: string;
  index: number;
  userMessage?: string;
  narrative: string;
  memorySummary?: string;
  statsSnapshot?: {
    location?: string;
    mood?: string;
    outfit?: string;
    affection?: number;
  };
  isAutoTurn?: boolean;
  focusRole?: string;
  isNarratorTurn?: boolean;
  diceEvent?: DiceEventItem;
  neutralBrief?: string;
  brakeReason?: string;
  previousNarrative?: string;
  lastRewriteNote?: string;
  directorDirective?: string;
  createdAt: string;
}

interface ChatSlotSummary {
  slotId: string;
  storyKey: string;
  label: string;
  turnCount: number;
  updatedAt: string;
}

interface TavernConfig {
  enabled: boolean;
  userName: string;
  userPersona: string;
  activeCardId: string | null;
  activePresetId: string | null;
  activeLorebookIds: string[];
  cooldownTurns: number;
  postHistoryRefreshInterval: number;
  enablePostHistoryInjection: boolean;
  statelessPerTurn?: boolean;
  directorMode?: boolean;
  directorSubagentType?: 'story-writer' | 'self';
  autoDirectorModel?: 'inherit' | 'flash_lite' | 'flash' | 'pro';
  autoDirectorDefaults?: {
    turnMode: 'auto' | 'fixed';
    maxTurns: number;
    pacingMode: 'focus' | 'round';
    randomIntensity: 'off' | 'low' | 'medium' | 'high';
    stopOnGoal: boolean;
    stopOnCriticalDice: boolean;
  };
  uiScale?: number;
  proseFontSize?: number;
  proseLineHeight?: number;
  maxReadingWidth?: number;
  scrollToReplyStart?: boolean;
  enableRegexBeautify?: boolean;
  unknownTagMode?: 'fold' | 'keep' | 'hide';
  authorsNote?: string;
  authorsNoteEnabled?: boolean;
  visibleFloorLimit?: number;
  memoryPlugin?: MemoryPluginConfig;
  writerCommitMode?: WriterCommitMode;
  writerLeaseMaxTurns?: number;
  sensitiveWordFilter?: SensitiveWordFilterConfig;
  promptPadding?: PromptPaddingConfig;
  rewriteEngine?: RewriteEngineSettings;
  imBridge?: ImBridgeConfig;
}

interface WindowBindingSummary {
  conversationId: string;
  cardId: string | null;
  slotId: string;
  presetId?: string | null;
  updatedAt: string;
}

interface CustomEventItem {
  id: string;
  title: string;
  detail: string;
  polarity?: 'twist' | 'boon' | 'neutral';
  used?: boolean;
}

interface DirectorBranchItem {
  label: string;
  direction: string;
  track?: DirectorTrackMode;
  subThreadLabel?: string;
  purpose?: string;
  upside?: string;
  consequence?: string;
  guidelines?: string[];
  redlines?: string[];
}

interface DirectorChatItem {
  id: string;
  role: 'user' | 'director';
  content: string;
  suggestedDirection?: string;
  suggestedGuidelines?: string[];
  suggestedRedlines?: string[];
  suggestedBranches?: DirectorBranchItem[];
  suggestedEventPool?: CustomEventItem[];
  suggestedChronicle?: string;
  suggestedPinnedMainGoal?: string;
  suggestedTrack?: DirectorTrackMode;
  suggestedSubThread?: string;
  suggestedKeyFacts?: string[];
  createdAt: string;
}

const DIRECTOR_TONE_PRESETS = [
  '群像正剧',
  '慢热细腻',
  '悬疑推理',
  '权谋博弈',
  '日常治愈',
  '暗黑压抑',
  '甜宠升温',
  '节奏加快',
];

interface BootstrapData {
  pendingSwipe?: string;
  swipe?: { changed: boolean; prompt?: string; index?: number; count?: number };
  config: TavernConfig;
  boundConversationId?: string | null;
  activeStoryKey?: string;
  activeWindowBinding?: WindowBindingSummary | null;
  windowBindings?: WindowBindingSummary[];
  cards: CardSummary[];
  presets: PresetSummary[];
  lorebooks: LorebookSummary[];
  sessionState: LiveState;
  statData?: Record<string, unknown>;
  latestOptions: WaveOption[];
  autoRun?: AutoRunSummary | null;
  directorChat?: DirectorChatItem[];
  directorToneTags?: string[];
  customEventPool?: CustomEventItem[];
  forgeChat?: ForgeConsoleMessage[];
  pendingForgePatch?: ForgeStagedPatch | null;
  forgeSelectedRefs?: string[];
  globalHelperScripts?: Array<{ id: string; index: number; name: string; enabled: boolean; contentHash: string }>;
  analyzerStatus?: AnalyzerStatusSummary;
  tableDbStatus?: TableDatabaseStatusSummary;
  imBridgeStatus?: ImBridgeStatusSummary;
  activeTask?: BackgroundTaskStatus | null;
  canonSeries?: CanonSeriesSummaryItem[];
  activeCardDetail?: ActiveCardDetail | null;
  storyTurns: StoryTurnItem[];
  chatSlots?: ChatSlotSummary[];
  activeChatSlot?: string;
  characterMatrix?: CharacterNodeState[];
  matrixGreetingStale?: boolean;
  phasedPlan?: StoryPhasedPlan | null;
  activeDirectorDirective?: string | null;
  chronicleSpine?: StoryChronicleSnapshot | null;
  rewriteSummary?: RewriteSummary;
  activeDisplayRegexScripts?: RegexScript[];
  dataDir: string;
}

type TabKey = 'chat' | 'cards' | 'presets' | 'lorebooks' | 'forge' | 'memory' | 'state';

export function AppView() {
  const appRef = useRef<App | null>(null);
  const windowConvIdRef = useRef<string | null>(null);
  const [windowConvId, setWindowConvId] = useState<string | null>(null);
  const chatEndRef = useRef<HTMLDivElement | null>(null);
  const latestReplyRef = useRef<HTMLDivElement | null>(null);
  const chatStreamRef = useRef<HTMLDivElement | null>(null);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const composerTextRef = useRef<string>('');
  const [data, setData] = useState<BootstrapData | null>(null);
  const [tab, setTab] = useState<TabKey>('chat');
  const [statusMsg, setStatusMsg] = useState<string>('正在连接 TavernInAGY 本地引擎...');
  const [presetSearch, setPresetSearch] = useState('');
  const [collapsedSections, setCollapsedSections] = useState<Record<string, boolean>>({});
  const [canMessage, setCanMessage] = useState(false);
  const [editingNarrativeId, setEditingTurnId] = useState<string | null>(null);
  const [playerEdit, setPlayerEdit] = useState<{
    turnId: string;
    original: string;
    text: string;
    lastTurnId: string;
    confirm: boolean;
  } | null>(null);
  const editingTurnId = playerEdit?.turnId ?? editingNarrativeId;
  const playerEditor = useRef<HTMLDivElement | null>(null);
  const replayLock = useRef(false);
  const confirmedReplay = useRef<{ scope: string; parent?: string; text: string } | null>(null);
  const swiping = useRef(false);
  const [rollingBack, setRollingBack] = useState<boolean>(false);
  const [editingDirectiveTurnId, setEditingDirectiveTurnId] = useState<string | null>(null);
  const [directiveDraft, setDirectiveDraft] = useState<string>('');
  const [editingDraft, setEditingDraft] = useState<string>('');
  const [editingOpening, setEditingOpening] = useState<boolean>(false);
  const [editingOpeningDraft, setEditingOpeningDraft] = useState<string>('');
  const [extraLoadedTurns, setExtraLoadedTurns] = useState<number>(0);
  const [composerText, setComposerText] = useState<string>('');
  const [pendingSend, setPendingSend] = useState<string | null>(null);
  const sendingRef = useRef<boolean>(false);
  const pendingBaseLastTurnIdRef = useRef<string | null>(null);
  const [cardFrontend, setCardFrontend] = useState<CardFrontendPayload | null>(null);
  const [runtimeRevision, setRuntimeRevision] = useState(0);
  const [runtimeReady, setRuntimeReady] = useState(false);
  const [mvuSchemaCount, setMvuSchemaCount] = useState<number>(0);
  const [scriptErrors, setScriptErrors] = useState<Array<{ scriptName: string; message: string; at: string }>>([]);
  const [jumpingGreeting, setJumpingGreeting] = useState<boolean>(false);
  const [jumpGreetingInput, setJumpGreetingInput] = useState<string>('');
  const [cardAvatarRefresh, setCardAvatarRefresh] = useState<number>(0);
  const [showPresetRegexList, setShowPresetRegexList] = useState<boolean>(false);
  const [showPresetHelperList, setShowPresetHelperList] = useState<boolean>(false);
  const [showCardRegexList, setShowCardRegexList] = useState<boolean>(false);
  const [showCardHelperList, setShowCardHelperList] = useState<boolean>(false);
  const [showEmbeddedLore, setShowEmbeddedLore] = useState<boolean>(true);
  const [loreEditorTarget, setLoreEditorTarget] = useState<{
    source: 'embedded' | 'external';
    id: string;
    name: string;
  } | null>(null);
  const [loreEditorEntries, setLoreEditorEntries] = useState<
    Array<{
      uid: string;
      comment: string;
      content: string;
      keys: string[];
      secondaryKeys?: string[];
      constant: boolean;
      enabled: boolean;
      position: 'before_char' | 'after_char' | 'in_chat';
      depth?: number;
      order: number;
    }>
  >([]);
  const [loreEditorSearch, setLoreEditorSearch] = useState<string>('');
  const [editingLoreUid, setEditingLoreUid] = useState<string | null>(null);
  const [loreDraft, setLoreDraft] = useState<{
    comment: string;
    keysText: string;
    content: string;
    constant: boolean;
    enabled: boolean;
    position: 'before_char' | 'after_char' | 'in_chat';
    depth: number;
    order: number;
  }>({
    comment: '',
    keysText: '',
    content: '',
    constant: false,
    enabled: true,
    position: 'after_char',
    depth: 4,
    order: 100,
  });
  const [editingPromptId, setEditingPromptId] = useState<string | null>(null);
  const [editingPromptName, setEditingPromptName] = useState<string>('');
  const [editingPromptContent, setEditingPromptContent] = useState<string>('');
  const [editingPromptRole, setEditingPromptRole] = useState<'system' | 'user' | 'assistant'>('system');
  const [draftUiScale, setDraftUiScale] = useState<number | null>(null);
  const [draftFontSize, setDraftFontSize] = useState<number | null>(null);
  const [confirmDeleteSlotId, setConfirmDeleteSlotId] = useState<string | null>(null);
  const [hideImages, setHideImages] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem('tavern_hide_images') === '1';
    } catch {
      return false;
    }
  });
  const [draftLineHeight, setDraftLineHeight] = useState<number | null>(null);
  const [authorsNoteDraft, setAuthorsNoteDraft] = useState<string>('');
  const [userNameDraft, setUserNameDraft] = useState<string>('');
  const [userPersonaDraft, setUserPersonaDraft] = useState<string>('');
  const [memoryPromptDraft, setMemoryPromptDraft] = useState<string>('');
  const [recentFloorsDraft, setRecentFloorsDraft] = useState<string>('10');
  const [summaryLengthDraft, setSummaryLengthDraft] = useState<string>('200');
  const [visibleFloorLimitDraft, setVisibleFloorLimitDraft] = useState<string>('10');
  const [editingSummaryTurnId, setEditingSummaryTurnId] = useState<string | null>(null);
  const [editingSummaryDraft, setEditingSummaryDraft] = useState<string>('');
  const [showAutoDirector, setShowAutoDirector] = useState<boolean>(false);
  const [cardDragActive, setCardDragActive] = useState<boolean>(false);
  const [memorySubTab, setMemorySubTab] = useState<
    'chronicle_spine' | 'summary' | 'table_db' | 'plot_planner' | 'analyzer'
  >('chronicle_spine');
  const [liveTask, setLiveTask] = useState<BackgroundTaskStatus | null>(null);
  const [nowTick, setNowTick] = useState<number>(() => Date.now());
  const [toolbarMenu, setToolbarMenu] = useState<'none' | 'slots' | 'jump' | 'skip'>('none');
  const [openFloorMenuId, setOpenFloorMenuId] = useState<string | null>(null);
  const [stateSubTab, setStateSubTab] = useState<'live' | 'appearance' | 'engine'>('live');
  const [jumpFloorInput, setJumpFloorInput] = useState<string>('');
  const [highlightedFloor, setHighlightedFloor] = useState<number | null>(null);
  const [directorTab, setDirectorTab] = useState<'cruise' | 'novel' | 'chat'>('cruise');
  const [rewritingTurnId, setRewritingTurnId] = useState<string | null>(null);
  const [rewriteNoteDraft, setRewriteNoteDraft] = useState<string>('');
  const [rewriteSending, setRewriteSending] = useState<boolean>(false);
  const [directorInput, setDirectorInput] = useState<string>('');
  const [directorSending, setDirectorSending] = useState<boolean>(false);
  const [editingDirectorMsgId, setEditingDirectorMsgId] = useState<string | null>(null);
  const [editingDirectorDraft, setEditingDirectorDraft] = useState<string>('');
  const [autoDirection, setAutoDirection] = useState<string>('');
  const [autoGuidelines, setAutoGuidelines] = useState<string>('');
  const [autoRedlines, setAutoRedlines] = useState<string>('');
  const [autoRoles, setAutoRoles] = useState<string>('');
  const [autoTurnMode, setAutoTurnMode] = useState<'auto' | 'fixed'>('auto');
  const [autoTurnCount, setAutoTurnCount] = useState<number>(4);
  const [autoPacingMode, setAutoPacingMode] = useState<'focus' | 'round'>('focus');
  const [autoRandomIntensity, setAutoRandomIntensity] = useState<'off' | 'low' | 'medium' | 'high'>('low');
  const [autoWriterModel, setAutoWriterModel] = useState<'inherit' | 'flash_lite' | 'flash' | 'pro'>('inherit');
  const autoDefaultsHydratedRef = useRef<boolean>(false);

  useEffect(() => {
    if (!data?.config || autoDefaultsHydratedRef.current) return;
    autoDefaultsHydratedRef.current = true;
    const defs = data.config.autoDirectorDefaults;
    if (defs) {
      if (defs.turnMode) setAutoTurnMode(defs.turnMode);
      if (typeof defs.maxTurns === 'number' && defs.maxTurns >= 1) setAutoTurnCount(defs.maxTurns);
      if (defs.pacingMode) setAutoPacingMode(defs.pacingMode);
      if (defs.randomIntensity) setAutoRandomIntensity(defs.randomIntensity);
    }
    if (data.config.autoDirectorModel) {
      setAutoWriterModel(data.config.autoDirectorModel);
    }
  }, [data?.config]);

  useEffect(() => {
    const app = new App({ name: 'TavernInAGY', version: '0.7.0' }, {});
    appRef.current = app;

    app.ontoolresult = (result) => {
      const sc = result?.structuredContent as
        | (BootstrapData & { delta?: false })
        | {
            delta: true;
            conversationId?: string | null;
            cardId?: string | null;
            slotId?: string | null;
            storyKey?: string;
            committedTurn?: StoryTurnItem;
            sessionState?: LiveState;
            statData?: Record<string, unknown>;
            latestOptions?: WaveOption[];
            autoRun?: AutoRunSummary | null;
            characterMatrix?: CharacterNodeState[];
            phasedPlan?: StoryPhasedPlan | null;
          }
        | undefined;
      if (!sc) return;

      if ('delta' in sc && sc.delta) {
        // Strict multi-window isolation: ignore deltas belonging to another conversation window or card/slot
        if (sc.conversationId && windowConvIdRef.current && sc.conversationId !== windowConvIdRef.current) {
          return;
        }
        let applied = false;
        setData((prev) => {
          if (!prev) return prev;
          if (sc.storyKey && prev.activeStoryKey && sc.storyKey !== prev.activeStoryKey) {
            return prev;
          }
          if (sc.cardId && prev.config.activeCardId && sc.cardId !== prev.config.activeCardId) {
            return prev;
          }
          applied = true;
          const nextTurns = sc.committedTurn
            ? [
                ...prev.storyTurns.filter((t) => t.turnId !== sc.committedTurn!.turnId),
                sc.committedTurn,
              ].slice(-200)
            : prev.storyTurns;
          return {
            ...prev,
            storyTurns: nextTurns,
            sessionState: sc.sessionState ?? prev.sessionState,
            statData: sc.statData ?? prev.statData,
            latestOptions: sc.latestOptions ?? prev.latestOptions,
            autoRun: sc.autoRun !== undefined ? sc.autoRun : prev.autoRun,
            characterMatrix: sc.characterMatrix ?? prev.characterMatrix,
            phasedPlan: sc.phasedPlan !== undefined ? sc.phasedPlan : prev.phasedPlan,
          };
        });
        if (applied) {
          setPendingSend(null);
          setStatusMsg(
            sc.committedTurn
              ? `已同步第 #${sc.committedTurn.index} 楼与最新状态`
              : '正文与 MVU 状态已同步',
          );
        }
        return;
      }

      if ('config' in sc && sc.config) {
        // If this side-pane is already bound to a specific conversation window, ignore foreign story_open_panel payloads
        if (sc.boundConversationId && windowConvIdRef.current && sc.boundConversationId !== windowConvIdRef.current) {
          return;
        }
        const newlyBound = Boolean(sc.boundConversationId && !windowConvIdRef.current);
        if (newlyBound && sc.boundConversationId) {
          windowConvIdRef.current = sc.boundConversationId;
          setWindowConvId(sc.boundConversationId);
        }
        setData((prev) => ({
          ...sc,
          activeDisplayRegexScripts: sc.activeDisplayRegexScripts ?? prev?.activeDisplayRegexScripts,
          cards: sc.cards.map((c) => {
            const old = prev?.cards.find((x) => x.id === c.id);
            return {
              ...c,
              avatarDataUrl: c.avatarDataUrl ?? old?.avatarDataUrl,
              embeddedLorebookEntries: c.embeddedLorebookEntries ?? old?.embeddedLorebookEntries,
            };
          }),
        }));
        setPendingSend(null);
        setStatusMsg('正文与 MVU 状态已同步');
        // story_open_panel returns slim payload (storyTurns=[]); immediately hydrate full turns for this bound window
        if (newlyBound && sc.boundConversationId) {
          void callTool('story_app_bootstrap', { conversationId: sc.boundConversationId });
        }
      }
    };

    app.onhostcontextchanged = () => {
      const caps = app.getHostCapabilities();
      if (caps) {
        setCanMessage('message' in caps);
      }
    };

    app
      .connect()
      .then(async () => {
        const caps = app.getHostCapabilities();
        setCanMessage(Boolean(caps && 'message' in caps));
        await callTool('story_app_bootstrap', {});
      })
      .catch((err) => {
        setStatusMsg(`连接失败: ${String(err)}`);
      });
  }, []);

  // Sync controlled text & numeric drafts whenever persisted config updates
  useEffect(() => {
    if (!data?.config) return;
    setAuthorsNoteDraft(data.config.authorsNote ?? '');
    setUserNameDraft(data.config.userName ?? '');
    setUserPersonaDraft(data.config.userPersona ?? '');
    setMemoryPromptDraft(data.config.memoryPlugin?.customPrompt ?? '');
    setRecentFloorsDraft(String(data.config.memoryPlugin?.recentFullFloors ?? 10));
    setSummaryLengthDraft(String(data.config.memoryPlugin?.summaryLengthHint ?? 200));
    setVisibleFloorLimitDraft(String(data.config.visibleFloorLimit ?? 10));
  }, [
    data?.config.authorsNote,
    data?.config.userName,
    data?.config.userPersona,
    data?.config.memoryPlugin?.customPrompt,
    data?.config.memoryPlugin?.recentFullFloors,
    data?.config.memoryPlugin?.summaryLengthHint,
    data?.config.visibleFloorLimit,
  ]);

  // Reset transient editing & pagination state whenever active card or playthrough slot switches
  useEffect(() => {
    setPlayerEdit(null);
    setEditingTurnId(null);
    setEditingOpening(false);
    setEditingSummaryTurnId(null);
    setJumpingGreeting(false);
    setExtraLoadedTurns(0);
  }, [data?.config.activeCardId, data?.activeChatSlot]);

  // Keep composerTextRef synced and bridge native `input` events dispatched by preset option widgets
  useEffect(() => {
    composerTextRef.current = composerText;
  }, [composerText]);

  useEffect(() => {
    const el = composerRef.current;
    if (!el) return;
    const onNativeInput = () => {
      composerTextRef.current = el.value;
      setComposerText(el.value);
    };
    el.addEventListener('input', onNativeInput);
    return () => el.removeEventListener('input', onNativeInput);
  }, [tab, Boolean(data)]);

  // Reset pagination when switching active card or chat slot
  useEffect(() => {
    setExtraLoadedTurns(0);
    setEditingOpening(false);
    setEditingTurnId(null);
  }, [data?.config.activeCardId, data?.activeChatSlot]);

  // Auto-scroll: jump immediately on initial load / tab switch / save switch so off-screen lazy iframes
  // above the viewport are never swept by smooth scrolling; optionally align newly generated replies to line 1.
  const prevChatScrollRef = useRef<{
    scope: string;
    turnId?: string;
    index: number;
    waiting: boolean;
    pendingSwipe?: string;
  } | null>(null);
  const scrollScope =
    tab === 'chat' && data ? `${data.config.activeCardId ?? 'default'}::${data.activeChatSlot || 'default'}` : null;
  const latestTurnForScroll = data?.storyTurns?.at(-1);
  const scrollTurnId = latestTurnForScroll?.turnId;
  const scrollTurnIndex = latestTurnForScroll?.index ?? 0;
  const scrollPendingSwipe = data?.pendingSwipe;
  const scrollFromStart = Boolean(data?.config.scrollToReplyStart);
  const scrollWaiting = Boolean(pendingSend);

  useLayoutEffect(() => {
    const prev = prevChatScrollRef.current;
    prevChatScrollRef.current = scrollScope
      ? {
          scope: scrollScope,
          turnId: scrollTurnId,
          index: scrollTurnIndex,
          waiting: scrollWaiting,
          pendingSwipe: scrollPendingSwipe,
        }
      : null;
    if (!scrollScope) return;
    if (!prev || scrollScope !== prev.scope) {
      chatEndRef.current?.scrollIntoView({ behavior: 'auto' });
      return;
    }
    if (scrollTurnId === prev.turnId && !(scrollWaiting && !prev.waiting)) return;

    const isNewReply =
      !scrollWaiting &&
      scrollTurnIndex > prev.index &&
      scrollTurnId !== prev.pendingSwipe;
    const end = chatEndRef.current;
    const stream = end?.parentElement;
    const paper = latestReplyRef.current;
    if (!scrollFromStart || !isNewReply || !end || !stream || !paper) {
      end?.scrollIntoView({ behavior: 'smooth' });
      return;
    }

    const fitSpace = () => {
      const body = paper.querySelector<HTMLElement>(':scope > .floor-segments');
      const space = body ? stream.clientHeight - body.offsetHeight : 0;
      end.style.flex = space > 0 ? `0 0 ${space}px` : '';
      return body;
    };
    fitSpace()?.scrollIntoView({ block: 'start', behavior: 'instant' as ScrollBehavior });
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(fitSpace);
    observer.observe(stream);
    observer.observe(paper);
    return () => {
      observer.disconnect();
      end.style.flex = '';
    };
  }, [scrollScope, scrollTurnId, scrollTurnIndex, scrollPendingSwipe, scrollWaiting, scrollFromStart]);

  // Lightweight auto-poll ONLY while waiting for a reply (tracks latest turnId so >50 turns never stalls)
  useEffect(() => {
    if (!pendingSend) return;
    let cancelled = false;
    let ticks = 0;
    const timer = window.setInterval(async () => {
      if (cancelled) return;
      ticks += 1;
      if (ticks > 90) {
        // Stop polling after ~3.75 minutes
        window.clearInterval(timer);
        return;
      }
      const app = appRef.current;
      if (!app) return;
      try {
        const res = await callAppTool(
          app,
          'story_app_bootstrap',
          windowConvIdRef.current ? { conversationId: windowConvIdRef.current } : {},
        );
        const sc = res?.structuredContent as BootstrapData | undefined;
        if (!cancelled && sc && sc.config) {
          const turns = sc.storyTurns ?? [];
          const latestTurn = turns[turns.length - 1];
          const latestId = latestTurn?.turnId ?? null;
          if (latestId && latestId !== pendingBaseLastTurnIdRef.current) {
            setData(sc);
            setPendingSend(null);
            setStatusMsg(`已自动同步第 #${latestTurn.index} 楼正文`);
            window.clearInterval(timer);
          }
        }
      } catch {
        // ignore transient poll errors
      }
    }, 2500);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [pendingSend]);

  // Real-time background sync probe for Auto-Director & main-chat turns (subagent commits never emit host delta events)
  const latestKnownRef = useRef<{
    turnCount: number;
    lastTurnId: string | null;
    totalNarrativeChars: number;
    autoRunUpdatedAt: string | null;
    directorChatCount: number;
    forgeChatCount: number;
    pendingForgePatchId: string | null;
  }>({
    turnCount: 0,
    lastTurnId: null,
    totalNarrativeChars: 0,
    autoRunUpdatedAt: null,
    directorChatCount: 0,
    forgeChatCount: 0,
    pendingForgePatchId: null,
  });

  useEffect(() => {
    const turns = data?.storyTurns ?? [];
    latestKnownRef.current = {
      turnCount: turns.length,
      lastTurnId: turns[turns.length - 1]?.turnId ?? null,
      totalNarrativeChars: turns.reduce((s, x) => s + (x.narrative?.length ?? 0), 0),
      autoRunUpdatedAt: data?.autoRun ? `${data.autoRun.runId}:${data.autoRun.status}:${data.autoRun.completedTurns}` : null,
      directorChatCount: data?.directorChat?.length ?? 0,
      forgeChatCount: data?.forgeChat?.length ?? 0,
      pendingForgePatchId: data?.pendingForgePatch?.id ?? null,
    };
  }, [data?.storyTurns, data?.autoRun, data?.directorChat, data?.forgeChat, data?.pendingForgePatch]);

  useEffect(() => {
    if (data?.activeTask !== undefined) {
      setLiveTask(data.activeTask ?? null);
    }
  }, [data?.activeTask]);

  const effectiveTask: BackgroundTaskStatus | null = useMemo(() => {
    const t = liveTask ?? data?.activeTask ?? null;
    if (!t) return null;
    if (t.phase === 'done' && nowTick - t.updatedAt > 12_000) return null;
    if (t.phase !== 'done' && nowTick - t.startedAt > 12 * 60_000) return null;
    return t;
  }, [liveTask, data?.activeTask, nowTick]);

  useEffect(() => {
    if (!effectiveTask) return;
    setNowTick(Date.now());
    const id = window.setInterval(() => setNowTick(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [effectiveTask?.startedAt, effectiveTask?.phase]);

  useEffect(() => {
    if (editingTurnId || editingOpening) return;
    let cancelled = false;
    let busy = false;
    const timer = window.setInterval(async () => {
      if (cancelled || busy || document.visibilityState === 'hidden') return;
      const app = appRef.current;
      if (!app) return;
      busy = true;
      try {
        const probeRes = await callAppTool(
          app,
          'story_app_poll_sync',
          windowConvIdRef.current ? { conversationId: windowConvIdRef.current } : {},
        );
        const probe = probeRes?.structuredContent as
          | {
              turnCount?: number;
              lastTurnId?: string | null;
              totalNarrativeChars?: number;
              lastTurnIndex?: number;
              autoRunId?: string | null;
              autoRunStatus?: string | null;
              autoRunCompleted?: number;
              directorChatCount?: number;
              forgeChatCount?: number;
              pendingForgePatchId?: string | null;
              activeTask?: BackgroundTaskStatus | null;
            }
          | undefined;
        if (!probe || cancelled) return;
        if (probe.activeTask !== undefined) {
          setLiveTask(probe.activeTask ?? null);
        }
        const known = latestKnownRef.current;
        const probeAutoSig = probe.autoRunId
          ? `${probe.autoRunId}:${probe.autoRunStatus}:${probe.autoRunCompleted}`
          : null;
        const hasNewFloor =
          (typeof probe.turnCount === 'number' && probe.turnCount !== known.turnCount) ||
          (probe.lastTurnId && probe.lastTurnId !== known.lastTurnId) ||
          (typeof probe.totalNarrativeChars === 'number' && probe.totalNarrativeChars !== known.totalNarrativeChars);
        const hasAutoChange = probeAutoSig !== known.autoRunUpdatedAt;
        const hasDirectorChatChange =
          typeof probe.directorChatCount === 'number' &&
          probe.directorChatCount !== known.directorChatCount;
        const hasForgeChange =
          (typeof probe.forgeChatCount === 'number' && probe.forgeChatCount !== known.forgeChatCount) ||
          (probe.pendingForgePatchId ?? null) !== known.pendingForgePatchId;
        if (hasNewFloor || hasAutoChange || hasDirectorChatChange || hasForgeChange) {
          const bootRes = await callAppTool(
            app,
            'story_app_bootstrap',
            windowConvIdRef.current ? { conversationId: windowConvIdRef.current } : {},
          );
          const sc = bootRes?.structuredContent as BootstrapData | undefined;
          if (!cancelled && sc && sc.config) {
            setData(sc);
            if (
              hasDirectorChatChange &&
              !(sc.activeTask?.kind === 'director' && sc.activeTask.phase !== 'done')
            ) {
              setDirectorSending(false);
            }
            if (hasNewFloor) {
              setPendingSend(null);
              const latestIdx = sc.storyTurns?.[sc.storyTurns.length - 1]?.index;
              setStatusMsg(
                latestIdx
                  ? `已自动同步至第 #${latestIdx} 楼`
                  : '正文与 MVU 状态已自动同步',
              );
            }
          }
        }
      } catch {
        // ignore transient poll errors
      } finally {
        busy = false;
      }
    }, 2500);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [tab, editingTurnId, editingOpening]);

  async function refreshBootstrap(): Promise<void> {
    await callTool('story_app_bootstrap', {});
  }

  async function callTool(
    name: string,
    args: Record<string, unknown>,
    opts?: { throwOnError?: boolean },
  ): Promise<BootstrapData | undefined> {
    const app = appRef.current;
    if (!app) return undefined;
    const caps = app.getHostCapabilities();
    if (caps) {
      setCanMessage('message' in caps);
    }
    const skipConvId =
      name === 'story_app_upload_chunk' || name === 'story_app_get_preset_prompt';
    const finalArgs =
      !skipConvId && windowConvIdRef.current && args.conversationId === undefined
        ? { ...args, conversationId: windowConvIdRef.current }
        : args;
    try {
      const res = await callAppTool(app, name, finalArgs);
      if (res?.isError) {
        const errText =
          (res.content ?? [])
            .map((c) => ('text' in c && typeof c.text === 'string' ? c.text : ''))
            .filter(Boolean)
            .join(' ') || '未知工具错误';
        setStatusMsg(`操作失败: ${errText}`);
        if (opts?.throwOnError) {
          throw new Error(errText);
        }
        return undefined;
      }
      const sc = res?.structuredContent as BootstrapData | undefined;
      if (sc && sc.config) {
        setData(sc);
        if (name === 'story_app_bootstrap') {
          setPendingSend(null);
        }
      }
      return sc;
    } catch (err) {
      setStatusMsg(`操作失败: ${String(err)}`);
      if (opts?.throwOnError) {
        throw err;
      }
      return undefined;
    }
  }

  async function stageUploadText(
    text: string,
    label: string,
  ): Promise<{ jsonText?: string; uploadId?: string } | null> {
    const CHUNK_SIZE = 384 * 1024;
    if (text.length <= CHUNK_SIZE) {
      return { jsonText: text };
    }
    const app = appRef.current;
    if (!app) return null;
    const uploadId = `up-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const totalChunks = Math.ceil(text.length / CHUNK_SIZE);
    for (let i = 0; i < totalChunks; i += 1) {
      setStatusMsg(`正在分片上传${label} (${i + 1}/${totalChunks})...`);
      const slice = text.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE);
      try {
        const res = await callAppTool(app, 'story_app_upload_chunk', {
          uploadId,
          chunkIndex: i,
          totalChunks,
          data: slice,
        });
        if (res?.isError) {
          const errText =
            (res.content ?? [])
              .map((c) => ('text' in c && typeof c.text === 'string' ? c.text : ''))
              .filter(Boolean)
              .join(' ') || '分片上传失败';
          setStatusMsg(`上传失败: ${errText}`);
          return null;
        }
      } catch (err) {
        setStatusMsg(`分片上传失败 (${i + 1}/${totalChunks}): ${String(err)}`);
        return null;
      }
    }
    return { uploadId };
  }

  const imPendingRef = useRef<boolean>(false);
  const sendTextToChatRef = useRef<
    ((rawText: string, opts?: { source?: 'im' | 'ui' | 'chat'; imTarget?: ImTargetRef }) => Promise<void>) | null
  >(null);

  function restoreSwipe(base: BootstrapData | null | undefined) {
    if (!base?.pendingSwipe || !base.config.activeCardId) return undefined;
    return callTool('story_app_swipe_reply', {
      cardId: base.config.activeCardId,
      chatSlot: base.activeChatSlot || 'default',
      turnId: base.storyTurns.at(-1)?.turnId ?? null,
      direction: 'restore',
      restoreId: base.pendingSwipe,
    });
  }

  async function sendTextToChat(
    rawText: string,
    opts?: { source?: 'im' | 'ui' | 'chat'; imTarget?: ImTargetRef },
    swipeBase?: BootstrapData,
  ) {
    const text = rawText.trim();
    if (!text || sendingRef.current || pendingSend || (swiping.current && !swipeBase)) return;
    const app = appRef.current;
    if (!app || !canMessage) {
      setStatusMsg('左侧尚未建立对话：请先在左侧发送第一句，再重开或刷新此面板以启用直聊。');
      return;
    }
    sendingRef.current = true;
    const useDirector = Boolean(data?.config.directorMode);
    const useStateless = !useDirector && Boolean(data?.config.statelessPerTurn);
    composerTextRef.current = '';
    setComposerText('');
    if (composerRef.current) {
      composerRef.current.value = '';
    }
    const currentTurns = swipeBase?.storyTurns ?? data?.storyTurns ?? [];
    pendingBaseLastTurnIdRef.current = currentTurns[currentTurns.length - 1]?.turnId ?? null;
    setPendingSend(text);
    setStatusMsg(
      useDirector
        ? '已交由导演派发全新 story-writer 子智能体落笔（写完自动销毁并同步）...'
        : useStateless
          ? '已按无状态单轮模式拉起全新上下文，等待角色落笔（完成后自动同步）...'
          : '已发送，等待角色落笔回应（完成后将自动同步）...',
    );
    try {
      let outboundText = text;
      if (useDirector && !/^\[Auto-Director\]/i.test(text.trim())) {
        try {
          const stageRes = await callAppTool(
            app,
            'story_app_stage_director_input',
            {
              text,
              ...(windowConvIdRef.current ? { conversationId: windowConvIdRef.current } : {}),
              ...(opts?.source ? { source: opts.source } : {}),
              ...(opts?.imTarget ? { imTarget: opts.imTarget } : {}),
            },
          );
          if (!stageRes?.isError) {
            const nextFloor = currentTurns.length + 1;
            outboundText = `第 #${nextFloor} 楼 · 开始演绎`;
          }
        } catch {
          // Fallback to sending raw text if staging fails
        }
      }
      const payload = useStateless
        ? ({
            role: 'user',
            content: [{ type: 'text', text: outboundText }],
            _meta: { 'com.google.antigravity/message': { target: 'new' } },
          } as Parameters<App['sendMessage']>[0])
        : {
            role: 'user' as const,
            content: [{ type: 'text' as const, text: outboundText }],
          };
      const delivery = await app.sendMessage(payload);
      if (delivery && typeof delivery === 'object' && 'isError' in delivery && delivery.isError) {
        throw new Error('宿主未接收消息');
      }
    } catch (err) {
      setPendingSend(null);
      const restored = swipeBase && (await restoreSwipe(swipeBase));
      if (!restored) {
        composerTextRef.current = text;
        setComposerText(text);
      }
      const errText = err instanceof Error ? err.message : String(err);
      setStatusMsg(restored ? `发送失败，已恢复原回复（${errText}）` : `发送失败: ${errText}`);
    } finally {
      sendingRef.current = false;
    }
  }

  sendTextToChatRef.current = sendTextToChat;
  imPendingRef.current = Boolean(pendingSend || playerEdit);

  const imEnabled = Boolean(data?.config.imBridge?.enabled);
  const imInboundMode = data?.config.imBridge?.inboundMode ?? 'auto';
  useEffect(() => {
    if (!imEnabled || imInboundMode === 'outbound_only') return;
    let cancelled = false;
    const tick = async () => {
      const app = appRef.current;
      if (!app || cancelled) return;
      try {
        const res = await callAppTool(app, 'story_app_im_poll_inbox', {
          takeMessage: !imPendingRef.current,
        });
        const sc = res?.structuredContent as
          | { message?: ImQueuedInboundMessage | null; imBridgeStatus?: ImBridgeStatusSummary }
          | undefined;
        if (!cancelled && sc) {
          if (sc.imBridgeStatus) {
            setData((prev) => (prev ? { ...prev, imBridgeStatus: sc.imBridgeStatus } : prev));
          }
          if (sc.message && !imPendingRef.current && !sendingRef.current && sendTextToChatRef.current) {
            setStatusMsg(`收到外部 IM 指令（${sc.message.provider}），正在触发演绎...`);
            void sendTextToChatRef.current(sc.message.text, {
              source: 'im',
              imTarget: {
                provider: sc.message.provider,
                chatId: sc.message.chatId,
                receiveIdType: sc.message.receiveIdType,
                replyToMessageId: sc.message.messageId,
              },
            });
          }
        }
      } catch {
        // Non-fatal relay poll error
      }
    };
    void tick();
    const timer = window.setInterval(() => {
      void tick();
    }, 3000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [imEnabled, imInboundMode]);

  async function dispatchDirectorAdvisorPrompt(
    promptText: string,
    opts?: {
      followUpMessage?: string;
      displaySummary?: string;
      taskLabel?: string;
      followUpTaskLabel?: string;
    },
  ) {
    const app = appRef.current;
    if (!app || !canMessage || directorSending || !promptText.trim()) return;
    setDirectorSending(true);
    const res = (await callTool('story_app_stage_director_chat', {
      message: promptText.trim(),
      ...(opts?.followUpMessage?.trim() ? { followUpMessage: opts.followUpMessage.trim() } : {}),
      ...(opts?.displaySummary?.trim() ? { displaySummary: opts.displaySummary.trim() } : {}),
      ...(opts?.taskLabel?.trim() ? { taskLabel: opts.taskLabel.trim() } : {}),
      ...(opts?.followUpTaskLabel?.trim() ? { followUpTaskLabel: opts.followUpTaskLabel.trim() } : {}),
    })) as (BootstrapData & { directorTicket?: string; followUpDirectorTicket?: string }) | undefined;
    const ticket = res?.directorTicket;
    if (ticket) {
      await app.sendMessage({
        role: 'user',
        content: [{ type: 'text', text: '[Gatekeeper] 派发已就绪的导演参谋' }],
      } as Parameters<App['sendMessage']>[0]);
      setStatusMsg(
        opts?.followUpMessage
          ? '🎬 已启动后台两次串行调用：① 先定盘全员生活状态 → ② 再碰撞路线与阶段蓝图…'
          : '🎬 已唤醒全上下文导演参谋，推演结果将自动同步至本面板…',
      );
    } else {
      setDirectorSending(false);
    }
  }

  async function importCardFiles(files: File[]) {
    const valid = files.filter((f) => /\.(png|json)$/i.test(f.name));
    if (valid.length === 0) {
      setStatusMsg('请拖入或选择 .png / .json 格式的角色卡文件');
      return;
    }
    let importedCount = 0;
    const errors: string[] = [];
    for (let i = 0; i < valid.length; i++) {
      const file = valid[i];
      const prefix = valid.length > 1 ? `[${i + 1}/${valid.length}] ` : '';
      setStatusMsg(`${prefix}正在解析角色卡 ${file.name}...`);
      try {
        const isPng = file.name.toLowerCase().endsWith('.png');
        let jsonText: string;
        let avatarDataUrl: string | undefined;
        if (isPng) {
          const unpacked = await unpackCharacterCardPng(file);
          jsonText = unpacked.jsonText;
          avatarDataUrl = unpacked.avatarDataUrl;
        } else {
          jsonText = await file.text();
          JSON.parse(jsonText);
        }
        const staged = await stageUploadText(jsonText, `角色卡 ${file.name}`);
        if (!staged) continue;
        setStatusMsg(`${prefix}正在保存角色卡 ${file.name}...`);
        const ok = await callTool('story_app_import_card', {
          filename: file.name,
          ...staged,
          avatarDataUrl,
          isPng: false,
          setActive: i === valid.length - 1,
        });
        if (ok) importedCount += 1;
      } catch (err) {
        errors.push(`${file.name}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (errors.length > 0) {
      setStatusMsg(`已导入 ${importedCount} 张，失败 ${errors.length} 张：${errors[0]}`);
    } else if (importedCount === 1) {
      setStatusMsg(`已导入并启用角色卡: ${valid[0].name}`);
    } else if (importedCount > 1) {
      setStatusMsg(`已批量导入 ${importedCount} 张角色卡（当前激活：${valid[valid.length - 1].name}）`);
    }
  }

  async function handleCardUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const list = e.target.files ? Array.from(e.target.files) : [];
    if (list.length === 0) return;
    try {
      await importCardFiles(list);
    } finally {
      e.target.value = '';
    }
  }

  async function handleCardReplace(id: string, name: string, file: File) {
    setStatusMsg(`正在解析新卡 ${file.name} 以更新「${name}」...`);
    try {
      const isPng = file.name.toLowerCase().endsWith('.png');
      let jsonText: string;
      let avatarDataUrl: string | undefined;
      if (isPng) {
        const unpacked = await unpackCharacterCardPng(file);
        jsonText = unpacked.jsonText;
        avatarDataUrl = unpacked.avatarDataUrl;
      } else {
        jsonText = await file.text();
        JSON.parse(jsonText);
      }
      const staged = await stageUploadText(jsonText, `角色卡 ${file.name}`);
      if (!staged) return;
      setStatusMsg(`正在更新角色卡「${name}」...`);
      const ok = await callTool('story_app_import_card', {
        filename: file.name,
        ...staged,
        avatarDataUrl,
        isPng: false,
        setActive: false,
        replaceCardId: id,
      });
      if (ok) {
        setCardAvatarRefresh((rev) => rev + 1);
        setStatusMsg(`已更新角色卡「${name}」（原聊天记录、存档与收藏已完整保留）`);
      }
    } catch (err) {
      setStatusMsg(`更新角色卡「${name}」失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function handlePresetUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    setStatusMsg(`正在解析社区预设 ${file.name}...`);
    try {
      const jsonText = await file.text();
      JSON.parse(jsonText);
      const staged = await stageUploadText(jsonText, `预设 ${file.name}`);
      if (!staged) return;
      const ok = await callTool('story_app_import_preset', {
        filename: file.name,
        ...staged,
        setActive: true,
      });
      if (ok) {
        setStatusMsg(`已导入并启用预设: ${file.name}`);
      }
    } catch (err) {
      setStatusMsg(`导入预设失败: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      e.target.value = '';
    }
  }

  async function openLorebookEditor(
    source: 'embedded' | 'external',
    id: string,
    name: string,
    initialUid?: string,
  ): Promise<void> {
    const app = appRef.current;
    if (!app) return;
    try {
      let entries = loreEditorEntries;
      if (!loreEditorTarget || loreEditorTarget.source !== source || loreEditorTarget.id !== id) {
        const res = await callAppTool(
          app,
          'story_app_get_lorebook_detail',
          source === 'embedded' ? { source, cardId: id } : { source, lorebookId: id },
        );
        const sc = res?.structuredContent as
          | { entries?: typeof loreEditorEntries; name?: string }
          | undefined;
        entries = sc?.entries ?? [];
        setLoreEditorTarget({ source, id, name: sc?.name || name });
        setLoreEditorEntries(entries);
        setLoreEditorSearch('');
      }
      if (initialUid === '__new__') {
        setEditingLoreUid('__new__');
        setLoreDraft({
          comment: '',
          keysText: '',
          content: '',
          constant: false,
          enabled: true,
          position: 'after_char',
          depth: 4,
          order: 100,
        });
      } else if (initialUid) {
        if (editingLoreUid === initialUid && loreEditorTarget?.id === id && loreEditorTarget?.source === source) {
          setEditingLoreUid(null);
          return;
        }
        const found = entries.find((e) => e.uid === initialUid);
        if (found) {
          setEditingLoreUid(found.uid);
          setLoreDraft({
            comment: found.comment || '',
            keysText: (found.keys ?? []).join('，'),
            content: found.content || '',
            constant: Boolean(found.constant),
            enabled: Boolean(found.enabled),
            position: found.position || 'after_char',
            depth: found.depth ?? 4,
            order: found.order ?? 100,
          });
        }
      } else {
        setEditingLoreUid(null);
      }
    } catch (err) {
      setStatusMsg(`读取世界书失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function saveLoreEntryDraft(): Promise<void> {
    if (!loreEditorTarget) return;
    const keys = loreDraft.keysText
      .split(/[,，\n；;]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const res = (await callTool('story_app_save_lorebook_entry', {
      source: loreEditorTarget.source,
      ...(loreEditorTarget.source === 'embedded'
        ? { cardId: loreEditorTarget.id }
        : { lorebookId: loreEditorTarget.id }),
      action: 'upsert',
      uid: editingLoreUid && editingLoreUid !== '__new__' ? editingLoreUid : undefined,
      entry: {
        comment: loreDraft.comment.trim() || '未命名词条',
        content: loreDraft.content,
        keys,
        constant: loreDraft.constant,
        enabled: loreDraft.enabled,
        position: loreDraft.position,
        depth: loreDraft.depth,
        order: loreDraft.order,
      },
    })) as (BootstrapData & { updatedEntries?: typeof loreEditorEntries }) | undefined;
    if (res?.updatedEntries) {
      setLoreEditorEntries(res.updatedEntries);
    }
    setEditingLoreUid(null);
    setStatusMsg(`已保存世界书词条「${loreDraft.comment.trim() || '未命名词条'}」`);
  }

  async function deleteLoreEntryByUid(uid: string): Promise<void> {
    if (!loreEditorTarget) return;
    const res = (await callTool('story_app_save_lorebook_entry', {
      source: loreEditorTarget.source,
      ...(loreEditorTarget.source === 'embedded'
        ? { cardId: loreEditorTarget.id }
        : { lorebookId: loreEditorTarget.id }),
      action: 'delete',
      uid,
    })) as (BootstrapData & { updatedEntries?: typeof loreEditorEntries }) | undefined;
    if (res?.updatedEntries) {
      setLoreEditorEntries(res.updatedEntries);
    }
    if (editingLoreUid === uid) setEditingLoreUid(null);
    setStatusMsg('已删除世界书词条');
  }

  async function handleLorebookUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    setStatusMsg(`正在导入世界书 ${file.name}...`);
    try {
      const jsonText = await file.text();
      JSON.parse(jsonText);
      const staged = await stageUploadText(jsonText, `世界书 ${file.name}`);
      if (!staged) return;
      const ok = await callTool('story_app_import_lorebook', {
        filename: file.name,
        ...staged,
        activate: true,
      });
      if (ok) {
        setStatusMsg(`已导入世界书: ${file.name}`);
      }
    } catch (err) {
      setStatusMsg(`导入世界书失败: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      e.target.value = '';
    }
  }

  async function handleExportSlot(slotId: string | undefined, format: 'bundle' | 'st_jsonl' | 'markdown') {
    setStatusMsg('正在打包导出存档...');
    const res = (await callTool('story_app_export_slot', { slotId, format })) as
      | { filename?: string; mimeType?: string; content?: string; turnCount?: number; savedPath?: string; error?: string }
      | undefined;
    if (!res || res.error || typeof res.content !== 'string') {
      setStatusMsg(`导出失败: ${res?.error || '未知错误'}`);
      return;
    }
    try {
      const blob = new Blob([res.content], { type: res.mimeType || 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = res.filename || 'tavern-slot.json';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setStatusMsg(
        res.savedPath
          ? `✅ 已导出至 ${res.savedPath}（共 ${res.turnCount ?? 0} 轮）`
          : `已导出 ${res.filename}（共 ${res.turnCount ?? 0} 轮）`,
      );
    } catch (err) {
      setStatusMsg(
        res.savedPath
          ? `✅ 已保存至 ${res.savedPath}（共 ${res.turnCount ?? 0} 轮）`
          : `下载导出文件失败: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async function handleExportNovel(format: 'epub' | 'html' = 'epub') {
    const app = appRef.current;
    if (!app) return;
    setStatusMsg(`正在打包导出 ${format.toUpperCase()}（自动清洗思维链与提取章节目录）...`);
    try {
      const res = await callAppTool(app, 'story_app_export_novel', {
        format,
        ...(windowConvIdRef.current ? { conversationId: windowConvIdRef.current } : {}),
      });
      if (res?.isError) {
        const msg =
          (res.content ?? [])
            .map((c) => ('text' in c && typeof c.text === 'string' ? c.text : ''))
            .join(' ') || '导出失败';
        setStatusMsg(msg);
        return;
      }
      const sc = res?.structuredContent as
        | {
            fileName?: string;
            mimeType?: string;
            base64Data?: string;
            chapterCount?: number;
            totalChars?: number;
            savedPath?: string;
          }
        | undefined;
      if (sc?.base64Data) {
        try {
          const binStr = window.atob(sc.base64Data);
          const bytes = new Uint8Array(binStr.length);
          for (let i = 0; i < binStr.length; i++) bytes[i] = binStr.charCodeAt(i);
          const blob = new Blob([bytes], { type: sc.mimeType || 'application/epub+zip' });
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = sc.fileName || `novel.${format}`;
          document.body.appendChild(a);
          a.click();
          a.remove();
          window.setTimeout(() => URL.revokeObjectURL(url), 1500);
        } catch {
          // Sandboxed desktop iframe may suppress <a download>; local disk copy is already saved!
        }
      }
      setStatusMsg(
        `📕 已保存《${sc?.fileName ?? ''}》（共 ${sc?.chapterCount ?? 0} 章 · ${sc?.totalChars ?? 0} 字）→ ${sc?.savedPath ?? 'exports/'}`,
      );
    } catch (err) {
      setStatusMsg(`导出小说失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function handleSlotImport(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    setStatusMsg(`正在导入存档 ${file.name}...`);
    try {
      const text = await file.text();
      const res = (await callTool('story_app_import_slot', {
        fileName: file.name,
        content: text,
      })) as { importedTurnCount?: number; detectedFormat?: string; error?: string } | undefined;
      if (res?.error) {
        setStatusMsg(`导入存档失败: ${res.error}`);
      } else if (res) {
        setStatusMsg(
          `已导入为新存档（${res.importedTurnCount ?? 0} 轮 · ${res.detectedFormat ?? 'json'}）`,
        );
      }
    } catch (err) {
      setStatusMsg(`导入存档失败: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      e.target.value = '';
    }
  }

  async function handleRenameSlot(slotId: string, currentLabel: string) {
    const defaultName = currentLabel.replace(/\s*·\s*\d+轮$/, '').trim();
    const nextName = window.prompt('输入存档名称（留空恢复默认编号）：', defaultName);
    if (nextName === null) return;
    await callTool('story_app_rename_slot', { slotId, label: nextName });
    setStatusMsg(nextName.trim() ? `已重命名存档为「${nextName.trim()}」` : '已恢复默认存档名称');
  }

  async function handleForkBranch() {
    await callTool('story_app_prepare_fork', {});
    const app = appRef.current;
    if (app && canMessage) {
      try {
        await app.sendMessage({
          role: 'user',
          content: [{ type: 'text', text: '请从当前分支点无缝续写下一轮剧情。' }],
          _meta: { 'com.google.antigravity/message': { target: 'new' } },
        } as Parameters<App['sendMessage']>[0]);
        setStatusMsg('已拉起全新分支会话，SessionStart 将自动接力修剪后的楼层！');
        return;
      } catch {
        // Fallback to manual new chat
      }
    }
    setStatusMsg('分支状态已就绪！请新建对话，SessionStart 将自动接力修剪后的楼层。');
  }

  const activeCard = useMemo(() => {
    if (!data?.config.activeCardId) return null;
    return data.cards.find((c) => c.id === data.config.activeCardId) ?? null;
  }, [data]);

  const activePreset = useMemo(() => {
    if (!data?.config.activePresetId) return null;
    return data.presets.find((p) => p.id === data.config.activePresetId) ?? null;
  }, [data]);

  const enabledHelperSig = useMemo(() => {
    const cardPart = (activeCard?.helperScripts ?? [])
      .filter((s) => s.enabled)
      .map((s) => `${s.index}:${s.name}`)
      .join(',');
    const presetPart = (activePreset?.helperScripts ?? [])
      .filter((s) => s.enabled)
      .map((s) => `${s.index}:${s.name}`)
      .join(',');
    return `${activeCard?.id ?? ''}|${activePreset?.id ?? ''}|${cardPart}|${presetPart}`;
  }, [activeCard, activePreset]);

  // Clear manually loaded cardFrontend only when switching active card
  useEffect(() => {
    setCardFrontend(null);
    setMvuSchemaCount(0);
    setScriptErrors([]);
  }, [activeCard?.id]);

  // Extract enabled SillyTavern `#chat .mes .mes_text` prose-beautifier scripts for FloorRenderer
  const activeProseBeautifierScripts = useMemo(() => {
    if (!cardFrontend || !activeCard || cardFrontend.cardId !== activeCard.id) return [];
    return (cardFrontend.helperScripts ?? []).filter(
      (s) => s.enabled && isProseBeautifierScript(s.content),
    );
  }, [cardFrontend, activeCard]);

  // Auto-load card/preset helper scripts in the background so MVU Zod schemas register automatically
  useEffect(() => {
    const hasAnyHelper =
      Boolean(activeCard?.hasHelperScripts) ||
      Boolean(activeCard?.hasFrontendHtml) ||
      Boolean(activePreset?.helperScripts?.some((s) => s.enabled));
    if (!activeCard || !hasAnyHelper) {
      setMvuSchemaCount(0);
      return;
    }
    let cancelled = false;
    const app = appRef.current;
    if (!app) return;
    callAppTool(
      app,
      'story_app_get_card_frontend',
      windowConvIdRef.current
        ? { cardId: activeCard.id, conversationId: windowConvIdRef.current }
        : { cardId: activeCard.id },
    )
      .then((res) => {
        if (cancelled || res?.isError) return;
        const sc = res?.structuredContent as CardFrontendPayload | undefined;
        if (sc) setCardFrontend(sc);
      })
      .catch(() => {
        // ignore transient errors
      });
    return () => {
      cancelled = true;
    };
    // Depend ONLY on primitive enabledHelperSig (includes cardId, presetId, and enabled script lists)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabledHelperSig]);

  const presetNames = useMemo(
    () => (data?.presets ?? []).map((p) => p.name),
    [data?.presets],
  );
  const activePresetName = activePreset?.name ?? null;
  const floorCardContext = useMemo(
    () => ({
      cardId: activeCard?.id,
      chatSlot: data?.activeChatSlot,
      charData: activeCard?.charData ?? cardFrontend?.charData,
      customExtensions:
        cardFrontend && activeCard && cardFrontend.cardId === activeCard.id
          ? cardFrontend.customExtensions
          : undefined,
      presetNames,
      activePresetName,
    }),
    [
      activeCard?.id,
      data?.activeChatSlot,
      activeCard?.charData,
      cardFrontend,
      presetNames,
      activePresetName,
    ],
  );

  const handleHelperControl = useCallback<SandboxHelperControlHandler>(async ({ op, payload }) => {
    const app = appRef.current;
    if (!app) return { ok: false, error: '侧栏尚未连接后端服务' };

    const withConv = (args: Record<string, unknown>) =>
      windowConvIdRef.current ? { ...args, conversationId: windowConvIdRef.current } : args;

    const scheduleBootstrapSync = () => {
      void callAppTool(app, 'story_app_bootstrap', withConv({}))
        .then((res) => {
          const next = res?.structuredContent as BootstrapData | undefined;
          if (!res?.isError && next && next.config) {
            setData((prev) => (prev ? { ...prev, ...next } : next));
          }
        })
        .catch(() => {});
    };

    try {
      if (op === 'regexGet') {
        const res = await callAppTool(
          app,
          'story_app_get_regexes',
          withConv({
            scope: payload.scope,
            targetName: typeof payload.targetName === 'string' ? payload.targetName : undefined,
          }),
        );
        const sc = (res?.structuredContent ?? {}) as Record<string, unknown>;
        return res?.isError ? { ok: false, error: '读取正则失败' } : { ok: true, data: sc };
      }
      if (op === 'regexReplace') {
        const res = await callAppTool(
          app,
          'story_app_replace_regexes',
          withConv({
            scope: payload.scope,
            targetName: typeof payload.targetName === 'string' ? payload.targetName : undefined,
            regexes: Array.isArray(payload.regexes) ? payload.regexes : [],
            receiptOnly: true,
          }),
        );
        const sc = (res?.structuredContent ?? {}) as Record<string, unknown>;
        if (res?.isError) return { ok: false, error: '保存正则失败' };
        if (sc.changed) scheduleBootstrapSync();
        return { ok: true, data: sc };
      }
      if (op === 'worldbookCreate') {
        const res = await callAppTool(
          app,
          'story_app_create_worldbook',
          withConv({
            name: String(payload.name ?? ''),
            entries: Array.isArray(payload.entries) ? payload.entries : undefined,
          }),
        );
        const sc = (res?.structuredContent ?? {}) as Record<string, unknown>;
        if (res?.isError) return { ok: false, error: '创建世界书失败' };
        if (sc.created) scheduleBootstrapSync();
        return { ok: true, data: sc };
      }
      if (op === 'worldbookDelete') {
        const res = await callAppTool(
          app,
          'story_app_delete_worldbook',
          withConv({
            name: String(payload.name ?? ''),
          }),
        );
        const sc = (res?.structuredContent ?? {}) as Record<string, unknown>;
        if (res?.isError) return { ok: false, error: '删除世界书失败' };
        if (sc.deleted) scheduleBootstrapSync();
        return { ok: true, data: sc };
      }
      if (op === 'worldbookRebind') {
        const res = await callAppTool(
          app,
          'story_app_rebind_char_worldbooks',
          withConv({
            primary: payload.primary === null ? null : (typeof payload.primary === 'string' ? payload.primary : undefined),
            additional: Array.isArray(payload.additional) ? payload.additional.map(String) : undefined,
          }),
        );
        const sc = (res?.structuredContent ?? {}) as Record<string, unknown>;
        if (res?.isError) return { ok: false, error: '重绑世界书失败' };
        scheduleBootstrapSync();
        return { ok: true, data: sc };
      }
      if (op === 'presetGet') {
        const res = await callAppTool(app, 'story_app_get_preset_full', {
          name: String(payload.name ?? 'in_use'),
        });
        const sc = (res?.structuredContent ?? {}) as Record<string, unknown>;
        return res?.isError ? { ok: false, error: '读取预设失败' } : { ok: true, data: sc };
      }
      if (op === 'presetReplace') {
        const res = await callAppTool(app, 'story_app_replace_preset', {
          name: String(payload.name ?? 'in_use'),
          preset: payload.preset && typeof payload.preset === 'object' ? payload.preset : {},
          createIfMissing: Boolean(payload.createIfMissing),
          receiptOnly: true,
        });
        const sc = (res?.structuredContent ?? {}) as Record<string, unknown>;
        if (res?.isError) return { ok: false, error: '保存预设失败' };
        if (sc.changed) scheduleBootstrapSync();
        return { ok: true, data: sc };
      }
      if (op === 'presetLoad') {
        const res = await callAppTool(app, 'story_app_load_preset_by_name', {
          name: String(payload.name ?? ''),
        });
        const sc = (res?.structuredContent ?? {}) as Record<string, unknown>;
        if (res?.isError) return { ok: false, error: '切换预设失败' };
        scheduleBootstrapSync();
        return { ok: true, data: { ok: true, name: String(payload.name ?? ''), ...sc } };
      }
      if (op === 'presetDelete') {
        const res = await callAppTool(app, 'story_app_delete_preset_by_name', {
          name: String(payload.name ?? ''),
        });
        const sc = (res?.structuredContent ?? {}) as Record<string, unknown>;
        if (res?.isError) return { ok: false, error: '删除预设失败' };
        scheduleBootstrapSync();
        return { ok: true, data: { ok: true, ...sc } };
      }
      if (op === 'presetRename') {
        const res = await callAppTool(app, 'story_app_rename_preset', {
          oldName: String(payload.oldName ?? ''),
          newName: String(payload.newName ?? ''),
        });
        const sc = (res?.structuredContent ?? {}) as Record<string, unknown>;
        if (res?.isError) return { ok: false, error: '重命名预设失败' };
        scheduleBootstrapSync();
        return { ok: true, data: { ok: true, ...sc } };
      }
      return { ok: false, error: `未知控制操作: ${String(op)}` };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }, []);

  const lastStatSaveJsonRef = useRef<string>('');
  const handleSilentStatUpdate = useCallback((nextStat: Record<string, unknown>) => {
    const serialized = stableStringify(nextStat ?? {});
    if (serialized === lastStatSaveJsonRef.current) return;
    lastStatSaveJsonRef.current = serialized;
    callTool('story_app_set_stat_data', { statData: nextStat });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleGetWorldbook = useCallback(
    async (bookName: string): Promise<{ found: boolean; entries: SandboxWorldbookEntry[] }> => {
      const app = appRef.current;
      if (!app) return { found: false, entries: [] };
      try {
        const res = await callAppTool(
          app,
          'story_app_get_worldbook',
          windowConvIdRef.current
            ? { bookName, conversationId: windowConvIdRef.current }
            : { bookName },
        );
        if (res?.isError) return { found: false, entries: [] };
        const sc = res?.structuredContent as
          | { found?: boolean; entries?: SandboxWorldbookEntry[] }
          | undefined;
        return {
          found: Boolean(sc?.found),
          entries: Array.isArray(sc?.entries) ? sc.entries : [],
        };
      } catch {
        return { found: false, entries: [] };
      }
    },
    [],
  );

  const activeCardKey = data?.config.activeCardId ?? '';
  const persistWorldbookBatchRef = useRef<
    (batch: { bookName: string; entries: SandboxWorldbookEntry[]; allowEmpty: boolean; cardId: string }) => Promise<void>
  >(async () => {});

  persistWorldbookBatchRef.current = async ({ bookName, entries, allowEmpty, cardId }) => {
    const app = appRef.current;
    if (!app) return;
    try {
      const payload: Record<string, unknown> = {
        bookName,
        entries,
        allowEmpty,
        cardId,
        receiptOnly: true,
      };
      if (windowConvIdRef.current) payload.conversationId = windowConvIdRef.current;
      const res = await callAppTool(app, 'story_app_replace_worldbook_entries', payload);
      if (res?.isError) {
        const errText =
          (res.content ?? [])
            .map((c) => ('text' in c && typeof c.text === 'string' ? c.text : ''))
            .filter(Boolean)
            .join(' ') || '未知工具错误';
        setStatusMsg(`操作失败: ${errText}`);
        return;
      }
      const receipt = res?.structuredContent as
        | {
            saved?: boolean;
            changed?: boolean;
            bookName?: string;
            bookId?: string;
            embeddedCardId?: string;
            entryCount?: number;
            constantCount?: number;
            embeddedEntries?: EmbeddedLoreEntrySummary[];
          }
        | undefined;
      if (receipt?.changed === false) return;
      if (receipt?.saved) {
        setData((current) => {
          if (!current) return current;
          if (receipt.embeddedCardId) {
            return {
              ...current,
              cards: current.cards.map((card) =>
                card.id === receipt.embeddedCardId
                  ? {
                      ...card,
                      embeddedLorebookCount: receipt.entryCount ?? card.embeddedLorebookCount,
                      embeddedLorebookEntries: receipt.embeddedEntries ?? card.embeddedLorebookEntries,
                    }
                  : card,
              ),
            };
          }
          if (receipt.bookId) {
            return {
              ...current,
              lorebooks: current.lorebooks.map((book) =>
                book.id === receipt.bookId
                  ? {
                      ...book,
                      entryCount: receipt.entryCount ?? book.entryCount,
                      constantCount: receipt.constantCount ?? book.constantCount,
                    }
                  : book,
              ),
            };
          }
          return current;
        });
      }
    } catch (err) {
      setStatusMsg(`操作失败: ${String(err)}`);
    }
  };

  const worldbookWriteQueue = useMemo(
    () =>
      createWorldbookWriteQueue<SandboxWorldbookEntry>(
        (batch) => persistWorldbookBatchRef.current(batch),
        64,
      ),
    [],
  );

  useEffect(() => {
    const onPageHide = () => worldbookWriteQueue.flush();
    window.addEventListener('pagehide', onPageHide);
    return () => {
      window.removeEventListener('pagehide', onPageHide);
      worldbookWriteQueue.dispose();
    };
  }, [worldbookWriteQueue]);

  useEffect(() => {
    return () => {
      worldbookWriteQueue.flush();
    };
  }, [activeCardKey, worldbookWriteQueue]);

  const handleReplaceWorldbook = useCallback(
    (bookName: string, entries: SandboxWorldbookEntry[], allowEmpty?: boolean) => {
      worldbookWriteQueue.enqueue({
        bookName,
        entries,
        allowEmpty: Boolean(allowEmpty),
        cardId: activeCardKey,
      });
    },
    [activeCardKey, worldbookWriteQueue],
  );

  const emptySnapshotsRef = useRef<Map<string, Record<string, unknown> | null>>(new Map());
  const chatView = useMemo(() => {
    const openingText = activeCard?.allGreetings?.[activeCard.activeGreetingIndex ?? 0] ?? activeCard?.firstMessage;
    const greetingsList = activeCard?.allGreetings?.length
      ? activeCard.allGreetings
      : openingText !== undefined
        ? [openingText]
        : [];
    return buildChatRows({
      opening: openingText,
      characterName: activeCard?.name || 'Character',
      userName: data?.config.userName || 'User',
      activeGreetingIndex: activeCard?.activeGreetingIndex ?? 0,
      greetings: greetingsList,
      turns: data?.storyTurns ?? [],
      statData: data?.statData ?? {},
      savedSnapshots: emptySnapshotsRef.current,
      recentSnapshots: emptySnapshotsRef.current,
    });
  }, [
    activeCard?.name,
    activeCard?.firstMessage,
    activeCard?.allGreetings,
    activeCard?.activeGreetingIndex,
    data?.config.userName,
    data?.storyTurns,
    data?.statData,
  ]);
  const chatViewRef = useRef(chatView);
  chatViewRef.current = chatView;

  const handleMutateMessages = useCallback<SandboxMessageMutator>(
    async (ops: SandboxMessageOp[]) => {
      const results: SandboxMessageResult[] = [];
      for (const op of ops) {
        results.push(await applyOp(op));
      }
      return results;

      async function applyOp(op: SandboxMessageOp): Promise<SandboxMessageResult> {
        const view = chatViewRef.current;
        const targets = view.targets;
        try {
          if (op.kind === 'edit') {
            const messageId = op.message_id;
            const target = typeof messageId === 'number' ? targets[messageId] : null;
            if (!target) return { ok: false, reason: '楼层不存在或尚未加载' };
            const text = op.message ?? '';
            if (target.kind === 'greeting') {
              const res = await callTool('story_app_edit_greeting', { index: target.greetingIndex, content: text });
              if (!res) return { ok: false, reason: '开场白写入失败' };
            } else if (target.kind === 'assistant') {
              const res = await callTool('story_app_edit_turn', { turnId: target.turnId, narrative: text });
              if (!res) return { ok: false, reason: '正文写入失败' };
            } else {
              const res = await callTool('story_app_edit_turn', { turnId: target.turnId, userMessage: text });
              if (!res) return { ok: false, reason: '用户消息写入失败' };
            }
            return { ok: true };
          }
          if (op.kind === 'create') {
            const text = op.message ?? '';
            if (op.role === 'user') {
              composerTextRef.current = text;
              setComposerText(text);
              return { ok: true };
            }
            if (op.role === 'assistant') {
              const res = await callTool('story_app_append_turn', { narrative: text });
              return res ? { ok: true } : { ok: false, reason: '追加楼层失败' };
            }
            return { ok: false, reason: '暂不支持插入 system 楼层' };
          }
          if (op.kind === 'delete') {
            const ids = op.message_ids ?? [];
            const lastIndex = view.lastTurnIndex;
            const removable: ChatRowTarget[] = [];
            for (const id of ids) {
              const target = targets[id];
              if (!target) return { ok: false, reason: '楼层不存在或尚未加载' };
              if (target.kind === 'greeting') return { ok: false, reason: '开场白楼层不可删除' };
              if (lastIndex === null || target.index !== lastIndex) {
                return { ok: false, reason: '仅支持删除最新一楼' };
              }
              removable.push(target);
            }
            if (removable.length === 0) return { ok: true };
            const assistantTarget = removable.find((t) => t.kind === 'assistant');
            if (assistantTarget) {
              const res = await callTool('story_app_rollback_turn', {
                turnId: assistantTarget.turnId,
                inclusive: true,
              });
              if (!res) return { ok: false, reason: '删除楼层失败' };
            } else {
              const userTarget = removable[0];
              const res = await callTool('story_app_edit_turn', {
                turnId: userTarget.turnId,
                userMessage: '',
              });
              if (!res) return { ok: false, reason: '删除用户楼层失败' };
            }
            return { ok: true };
          }
          if (op.kind === 'rotate') {
            const messageId = op.message_id;
            const target = typeof messageId === 'number' ? targets[messageId] : null;
            if (!target || target.kind !== 'greeting') {
              return { ok: false, reason: '仅开场白支持切换 swipe' };
            }
            const res = await callTool('story_app_select_greeting', { index: op.swipe_id ?? 0 });
            return res ? { ok: true } : { ok: false, reason: '切换开场白失败' };
          }
          return { ok: false, reason: '不支持的楼层修改操作' };
        } catch (err) {
          return { ok: false, reason: err instanceof Error ? err.message : String(err) };
        }
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const handleScriptError = useCallback((scriptName: string, message: string) => {
    setScriptErrors((prev) => {
      const exists = prev.some((e) => e.scriptName === scriptName && e.message === message);
      if (exists) return prev;
      return [
        { scriptName, message, at: new Date().toLocaleTimeString() },
        ...prev,
      ].slice(0, 10);
    });
  }, []);

  const groupedPresetSections = useMemo(() => {
    if (!activePreset) return [];
    const query = presetSearch.trim().toLowerCase();
    const groups: Array<{ title: string; id: string; items: PresetPromptSummary[] }> = [];
    let current = { title: '通用模块', id: '__default__', items: [] as PresetPromptSummary[] };

    for (const item of activePreset.prompts) {
      if (item.isSectionHeader) {
        if (current.items.length > 0) groups.push(current);
        current = { title: item.name, id: item.identifier, items: [] };
        continue;
      }
      if (
        query &&
        !item.name.toLowerCase().includes(query) &&
        !item.identifier.toLowerCase().includes(query)
      ) {
        continue;
      }
      current.items.push(item);
    }
    if (current.items.length > 0) groups.push(current);
    return groups;
  }, [activePreset, presetSearch]);

  const cardKey = data?.config.activeCardId ?? '';
  const slotKey = data?.activeChatSlot || 'default';
  const proxyScope = `${cardKey}::${slotKey}`;

  async function prepareReplay(turn: StoryTurnItem | undefined) {
    if (!turn || rollingBack || pendingSend || sendingRef.current || swiping.current) return;
    // Card widgets can write directly into #send_textarea even before/during rollback; preserve any unsent draft!
    const syncDraft = () => {
      const input = composerRef.current?.value;
      if (input?.trim() && input !== composerTextRef.current) {
        composerTextRef.current = input;
        setComposerText(input);
      }
      return composerTextRef.current.trim();
    };
    if (syncDraft()) {
      setStatusMsg('底部输入框已有草稿，未撤回楼层。请先保存或清空草稿后再重Roll。');
      return;
    }
    setRollingBack(true);
    try {
      const ok = await callTool('story_app_rollback_turn', {
        turnId: turn.turnId,
        inclusive: false,
      });
      const draft = syncDraft();
      if (!ok) return;
      if (draft) {
        setStatusMsg(`已撤回第 #${turn.index} 楼，保留了新草稿，未填回原指令。`);
        return;
      }
      const prompt = turn.userMessage ?? '';
      composerTextRef.current = prompt;
      setComposerText(prompt);
      if (prompt.trim()) {
        setStatusMsg(`已撤回第 #${turn.index} 楼并将原指令填回输入框，可修改后按 Enter 重发`);
      } else {
        setStatusMsg(`已撤回第 #${turn.index} 楼，请在下方输入新指令`);
      }
    } finally {
      setRollingBack(false);
    }
  }

  // Consume confirmed inline player edit once rolled-back history is settled
  useEffect(() => {
    const replay = confirmedReplay.current;
    if (!replay || rollingBack || playerEdit) return;
    confirmedReplay.current = null;
    replayLock.current = false;
    if (
      proxyScope !== replay.scope ||
      data?.storyTurns.at(-1)?.turnId !== replay.parent ||
      !appRef.current ||
      !canMessage ||
      sendingRef.current ||
      pendingSend ||
      composerTextRef.current.trim()
    ) {
      if (proxyScope === replay.scope && !composerTextRef.current.trim()) {
        composerTextRef.current = replay.text;
        setComposerText(replay.text);
      }
      setStatusMsg('当前存档或连接已变化，请核对楼层。未自动重发（草稿已回填）。');
      return;
    }
    void sendTextToChatRef.current?.(replay.text);
  }, [rollingBack, playerEdit, proxyScope, data, canMessage, pendingSend]);

  useEffect(() => {
    if (!playerEdit || tab !== 'chat' || replayLock.current) return;
    if (!playerEditor.current) setPlayerEdit(null);
    else playerEditor.current.scrollIntoView({ block: 'nearest' });
  }, [tab, playerEdit?.turnId, playerEdit?.confirm, data?.storyTurns, data?.config.visibleFloorLimit]);

  async function submitPlayerEdit(turn: StoryTurnItem, later: number) {
    if (
      !playerEdit ||
      playerEdit.turnId !== turn.turnId ||
      !data ||
      !canMessage ||
      !appRef.current ||
      pendingSend ||
      sendingRef.current ||
      rollingBack ||
      replayLock.current ||
      composerTextRef.current.trim()
    ) {
      return;
    }
    const text = playerEdit.text.trim();
    if (!text) return;
    if (later > 0 && !playerEdit.confirm) {
      setPlayerEdit({ ...playerEdit, confirm: true });
      return;
    }
    replayLock.current = true;
    setRollingBack(true);
    try {
      const next = await callTool(
        'story_app_rollback_turn',
        {
          turnId: turn.turnId,
          inclusive: false,
          expected: {
            cardId: cardKey,
            chatSlot: slotKey,
            lastTurnId: playerEdit.lastTurnId,
            userMessage: playerEdit.original,
          },
        },
        { throwOnError: true },
      );
      const parent = next?.storyTurns?.at(-1);
      if (
        !next?.storyTurns ||
        next.config.activeCardId !== cardKey ||
        (next.activeChatSlot || 'default') !== slotKey ||
        (parent?.index ?? 0) !== turn.index - 1
      ) {
        throw new Error('存档或楼层与预期不一致');
      }
      confirmedReplay.current = { scope: proxyScope, parent: parent?.turnId, text };
      setPlayerEdit(null);
    } catch (error) {
      setStatusMsg('未重发，请先复制草稿并核对存档。' + (error instanceof Error ? error.message : String(error)));
    } finally {
      if (!confirmedReplay.current) replayLock.current = false;
      setRollingBack(false);
    }
  }

  const allGreetings = activeCard?.allGreetings?.length
    ? activeCard.allGreetings
    : [activeCard?.firstMessage ?? ''];
  const gIdx = Math.max(0, Math.min(allGreetings.length - 1, activeCard?.activeGreetingIndex ?? 0));
  const currentOpening = allGreetings[gIdx] || activeCard?.firstMessage || '';
  const selectingGreeting = useRef(false);

  async function selectGreeting(targetIdx: number) {
    if (!activeCard || selectingGreeting.current) return;
    const wrapped = ((targetIdx % allGreetings.length) + allGreetings.length) % allGreetings.length;
    selectingGreeting.current = true;
    setJumpingGreeting(false);
    setEditingOpening(false);
    try {
      const ok = await callTool('story_app_select_greeting', { index: wrapped });
      if (ok) {
        setStatusMsg(`已切换至第 ${wrapped + 1}/${allGreetings.length} 个开场白`);
      }
    } finally {
      selectingGreeting.current = false;
    }
  }

  async function swipeReply(direction: -1 | 1) {
    if (!data || !cardKey || swiping.current || pendingSend || sendingRef.current) return;
    swiping.current = true;
    setRollingBack(true);
    try {
      if (data.pendingSwipe) {
        if (await restoreSwipe(data)) setStatusMsg('已恢复原回复');
        return;
      }
      const result = await callTool('story_app_swipe_reply', {
        cardId: cardKey,
        chatSlot: slotKey,
        turnId: data.storyTurns.at(-1)?.turnId ?? null,
        direction: direction === -1 ? 'left' : 'right',
      });
      if (!result?.swipe?.changed) return;
      if (result.swipe.prompt) {
        await sendTextToChat(result.swipe.prompt, undefined, result);
      } else {
        setStatusMsg(`已切换至第 ${(result.swipe.index ?? 0) + 1}/${result.swipe.count} 条回复候选`);
      }
    } finally {
      swiping.current = false;
      setRollingBack(false);
    }
  }

  useEffect(() => {
    if (
      tab !== 'chat' ||
      !data ||
      !activeCard ||
      !canMessage ||
      pendingSend ||
      rollingBack ||
      editingOpening ||
      editingTurnId ||
      jumpingGreeting
    ) {
      return;
    }
    const latest = data.storyTurns.at(-1);
    const restore = data.pendingSwipe;
    const canCycle = Boolean(currentOpening) && data.storyTurns.length === 0 && allGreetings.length > 1;
    function onKeyDown(event: KeyboardEvent) {
      if (sendingRef.current || swiping.current || selectingGreeting.current || composerTextRef.current) return;
      const direction = readerArrowAction(event, composerRef.current);
      if (!direction) return;
      if (restore && direction !== -1) return;
      if (!restore && (latest ? false : !canCycle)) return;
      event.preventDefault();
      if (latest || restore) void swipeReply(direction);
      else void selectGreeting(gIdx + direction);
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });

  if (!data) {
    return (
      <div className="app-shell">
        <div className="card-box">
          <strong>TavernInAGY</strong>
          <div className="muted">{statusMsg}</div>
        </div>
      </div>
    );
  }

  const hasMvuInfo = Boolean(
    data.sessionState.timeOfDay ||
      data.sessionState.location ||
      data.sessionState.mood ||
      data.sessionState.outfit ||
      data.sessionState.affection !== 0,
  );

  const enableRegexBeautify = data.config.enableRegexBeautify !== false;
  const unknownTagMode = data.config.unknownTagMode ?? 'fold';
  const visibleFloorLimit = Math.max(2, Math.min(200, data.config.visibleFloorLimit ?? 10));
  const turnsPerPage = Math.max(1, Math.ceil(visibleFloorLimit / 2));
  const allStoryTurns = data.storyTurns ?? [];
  const shownTurnsCount = turnsPerPage + extraLoadedTurns;
  const hiddenTurnsCount = Math.max(0, allStoryTurns.length - shownTurnsCount);
  const visibleStoryTurns = hiddenTurnsCount > 0 ? allStoryTurns.slice(-shownTurnsCount) : allStoryTurns;
  const uiScale = Math.max(80, Math.min(130, draftUiScale ?? data.config.uiScale ?? 100));
  const proseFontSize = Math.max(12, Math.min(22, draftFontSize ?? data.config.proseFontSize ?? 14));
  const proseLineHeight = Math.max(1.4, Math.min(2.2, draftLineHeight ?? data.config.proseLineHeight ?? 1.7));
  const maxReadingWidth = data.config.maxReadingWidth ?? 0;

  const shellStyle = {
    zoom: uiScale / 100,
    height: `${(10000 / uiScale).toFixed(2)}vh`,
    '--prose-font-size': `${proseFontSize}px`,
    '--prose-line-height': String(proseLineHeight),
    '--reading-max-width': maxReadingWidth > 0 ? `${maxReadingWidth}px` : '100%',
  } as React.CSSProperties;

  return (
    <div className={`app-shell ${hideImages ? 'hide-images' : ''}`} style={shellStyle}>
      <MvuZodRuntimeHost
        runtimeRevision={runtimeRevision}
        onReadyChange={setRuntimeReady}
        onHelperControl={handleHelperControl}
        presetNames={presetNames}
        activePresetName={activePresetName}
        frontend={cardFrontend && activeCard && cardFrontend.cardId === activeCard.id ? cardFrontend : null}
        statData={data.statData ?? {}}
        userName={data.config.userName || 'User'}
        chatSlot={data.activeChatSlot}
        storyTurns={data.storyTurns ?? []}
        onUpdateStatData={handleSilentStatUpdate}
        onGetWorldbook={handleGetWorldbook}
        onReplaceWorldbook={handleReplaceWorldbook}
        onMutateMessages={handleMutateMessages}
        onSchemaCountChange={setMvuSchemaCount}
        onScriptError={handleScriptError}
      />
      <div className="header">
        <div className="header-title">
          {activeCard?.avatarDataUrl ? (
            <img
              src={activeCard.avatarDataUrl}
              alt={activeCard.name}
              style={{ width: 22, height: 22, borderRadius: 2, objectFit: 'cover' }}
            />
          ) : (
            <span>🕯️</span>
          )}
          <span>{activeCard ? activeCard.name : 'TavernInAGY'}</span>
          <span className="badge">{data.config.enabled ? 'RP 运行中' : '已暂停'}</span>
          {windowConvId && (
            <span
              className="badge"
              style={{ opacity: 0.8 }}
              title={`独立窗口绑定: ${windowConvId}（切卡与切存档仅作用于本窗口，互不干扰）`}
            >
              独立窗口
            </span>
          )}
        </div>
        {effectiveTask && (() => {
          const isDone = effectiveTask.phase === 'done';
          const elapsedSec = Math.max(0, Math.floor((nowTick - effectiveTask.startedAt) / 1000));
          const elapsedText =
            elapsedSec >= 60
              ? `${Math.floor(elapsedSec / 60)}m ${elapsedSec % 60}s`
              : `${elapsedSec}s`;
          const kbText =
            !isDone && effectiveTask.transcriptBytes && effectiveTask.transcriptBytes > 1024
              ? ` · ~${Math.round(effectiveTask.transcriptBytes / 1024)}KB`
              : '';
          const toolText =
            !isDone && effectiveTask.lastTool
              ? ` · ${effectiveTask.lastTool}${effectiveTask.toolCalls && effectiveTask.toolCalls > 1 ? `×${effectiveTask.toolCalls}` : ''}`
              : '';
          const doneCharsText =
            isDone && effectiveTask.committedChars
              ? ` · ${effectiveTask.committedChars.toLocaleString()} 字`
              : '';
          return (
            <div
              className={`task-heartbeat-pill ${isDone ? 'done' : ''}`}
              title={
                isDone
                  ? `${effectiveTask.label}${doneCharsText}`
                  : `后台子体运行中（${effectiveTask.label}，已用时 ${elapsedText}${toolText}${kbText}）`
              }
            >
              <span className={`task-heartbeat-dot ${isDone ? 'done' : ''}`} />
              <span className="task-heartbeat-text">
                {effectiveTask.label}
                {effectiveTask.turnProgress && !isDone ? ` ${effectiveTask.turnProgress}` : ''}
                {toolText}
                {!isDone ? ` · ${elapsedText}` : doneCharsText}
                {kbText}
              </span>
              {!isDone && (
                <button
                  className="btn btn-xs btn-danger"
                  style={{ padding: '1px 5px', fontSize: 10, lineHeight: '14px', flexShrink: 0 }}
                  title="撤回本轮派发并停止后台推进"
                  onClick={async () => {
                    setPendingSend(null);
                    setLiveTask(null);
                    await callTool('story_app_cancel_pending_turn', { stopAutoRun: true });
                    setStatusMsg('已取消后台任务写入（如需立刻中断主对话生成，可顺手点主聊天的停止键）');
                  }}
                >
                  ⏹ 停
                </button>
              )}
            </div>
          );
        })()}
        <div className="row" style={{ gap: 4 }}>
          <button
            className="btn btn-xs"
            onClick={() => callTool('story_app_bootstrap', {})}
            title="手动同步最新楼层与状态"
          >
            刷新
          </button>
          <button
            className={`btn btn-xs ${data.config.enabled ? '' : 'btn-primary'}`}
            onClick={() =>
              callTool('story_app_update_config', { enabled: !data.config.enabled })
            }
          >
            {data.config.enabled ? '暂停' : '启用'}
          </button>
        </div>
      </div>

      <div className="tabs">
        <button className={`tab-btn ${tab === 'chat' ? 'active' : ''}`} onClick={() => setTab('chat')}>
          正文 ({data.storyTurns?.length ?? 0})
        </button>
        <button className={`tab-btn ${tab === 'cards' ? 'active' : ''}`} onClick={() => setTab('cards')}>
          角色 ({data.cards.length})
        </button>
        <button className={`tab-btn ${tab === 'presets' ? 'active' : ''}`} onClick={() => setTab('presets')}>
          预设 ({data.presets.length})
        </button>
        <button className={`tab-btn ${tab === 'lorebooks' ? 'active' : ''}`} onClick={() => setTab('lorebooks')}>
          世界书 ({data.lorebooks.length + (activeCard?.hasEmbeddedLorebook ? 1 : 0)})
        </button>
        <button className={`tab-btn ${tab === 'forge' ? 'active' : ''}`} onClick={() => setTab('forge')}>
          🧪 工坊{data.pendingForgePatch ? ' ●' : ''}
        </button>
        <button className={`tab-btn ${tab === 'memory' ? 'active' : ''}`} onClick={() => setTab('memory')}>
          记忆{data.config.memoryPlugin?.enabled ? ' ●' : ''}
        </button>
        <button className={`tab-btn ${tab === 'state' ? 'active' : ''}`} onClick={() => setTab('state')}>
          状态与设置
        </button>
      </div>

      {tab === 'chat' && (
        <>
          {hasMvuInfo && (
            <div className="mvu-strip">
              {data.sessionState.timeOfDay && (
                <span>时辰：<strong>{data.sessionState.timeOfDay}</strong></span>
              )}
              {data.sessionState.location && (
                <span>地点：<strong>{data.sessionState.location}</strong></span>
              )}
              {data.sessionState.mood && (
                <span>情绪：<strong>{data.sessionState.mood}</strong></span>
              )}
              {data.sessionState.outfit && (
                <span>衣着：<strong>{data.sessionState.outfit}</strong></span>
              )}
              {data.sessionState.affection !== 0 && (
                <span>好感：<strong>{data.sessionState.affection}</strong></span>
              )}
            </div>
          )}

          {activeCard && (
            <CharacterMatrixBoard
              mode="reader-strip"
              app={appRef.current}
              windowConvId={windowConvIdRef.current}
              characterMatrix={data.characterMatrix ?? []}
              matrixGreetingStale={Boolean(data.matrixGreetingStale)}
              maxFloorIndex={allStoryTurns.at(-1)?.index ?? 0}
              canDispatchDirector={canMessage}
              directorSending={directorSending}
              onMatrixUpdated={(next) =>
                setData((prev) =>
                  prev ? { ...prev, characterMatrix: next, matrixGreetingStale: false } : prev,
                )
              }
              onDispatchDirectorPrompt={(p) => dispatchDirectorAdvisorPrompt(p)}
              onStatusMsg={setStatusMsg}
            />
          )}

          <div className="chat-stream" ref={chatStreamRef}>
            {!activeCard && (
              <div className="story-paper">
                <div className="story-prose">
                  <p>欢迎来到暖墨书房。请先前往顶部「角色」与「预设」页导入角色卡与社区预设，即可在此直接落笔开演。</p>
                </div>
                <div className="row" style={{ justifyContent: 'flex-start' }}>
                  <button className="btn btn-primary" onClick={() => setTab('cards')}>
                    去导入角色卡
                  </button>
                  <button className="btn" onClick={() => setTab('presets')}>
                    去导入社区预设
                  </button>
                </div>
              </div>
            )}

            {hiddenTurnsCount > 0 && (
              <button
                className="load-more-floors-btn"
                onClick={() => setExtraLoadedTurns((prev) => prev + turnsPerPage)}
              >
                ↑ 点击加载更早的 {Math.min(visibleFloorLimit, hiddenTurnsCount * 2)} 楼（还有 {hiddenTurnsCount * 2} 楼未显示）
              </button>
            )}

            {hiddenTurnsCount === 0 && activeCard && currentOpening && (() => {
              return (
                <div
                  id="story-floor-0"
                  className="story-paper"
                  style={
                    highlightedFloor === 0
                      ? { boxShadow: '0 0 0 2px rgba(99,102,241,0.75)', transition: 'box-shadow 0.3s ease' }
                      : undefined
                  }
                >
                  <div className="row">
                    <span className="muted">#0 · 开场白 · {activeCard.name}</span>
                    <div className="floor-actions floor-actions-visible">
                      <span className="badge">
                        {allGreetings.length > 1 ? `Opening ${gIdx + 1}/${allGreetings.length}` : 'Opening'}
                      </span>
                      {!editingOpening ? (
                        <button
                          className="pencil-btn"
                          title="编辑本层开场白正文"
                          onClick={() => {
                            setEditingOpening(true);
                            setEditingOpeningDraft(currentOpening);
                          }}
                        >
                          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                            <path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />
                            <path d="m15 5 4 4" />
                          </svg>
                        </button>
                      ) : (
                        <>
                          <button
                            className="btn btn-xs btn-primary"
                            onClick={async () => {
                              const ok = await callTool('story_app_edit_greeting', {
                                index: gIdx,
                                content: editingOpeningDraft,
                              });
                              if (ok) {
                                setEditingOpening(false);
                                setStatusMsg('已保存开场白修改');
                              }
                            }}
                          >
                            保存
                          </button>
                          <button
                            className="btn btn-xs"
                            onClick={() => setEditingOpening(false)}
                          >
                            取消
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                  {editingOpening ? (
                    <textarea
                      className="textarea"
                      style={{ minHeight: 140 }}
                      value={editingOpeningDraft}
                      onChange={(e) => setEditingOpeningDraft(e.target.value)}
                    />
                  ) : (
                    <FloorRenderer
                      cardContext={floorCardContext}
                      onHelperControl={handleHelperControl}
                      key={`opening-${activeCard.id}-${gIdx}`}
                      narrative={currentOpening
                        .replace(/\{\{char\}\}|<char>/gi, activeCard.name)
                        .replace(/\{\{user\}\}|<user>/gi, data.config.userName || 'User')}
                      messageId={0}
                      depth={allStoryTurns.length}
                      regexScripts={data.activeDisplayRegexScripts ?? []}
                      enableRegex={enableRegexBeautify}
                      hideImages={hideImages}
                      proseBeautifierScripts={activeProseBeautifierScripts}
                      unknownTagMode={unknownTagMode}
                      charName={activeCard.name}
                      userName={data.config.userName || 'User'}
                      statData={data.statData ?? {}}
                      storyTurns={allStoryTurns}
                      greetings={allGreetings}
                      activeGreetingIndex={gIdx}
                      worldbookNames={cardFrontend?.cardId === activeCard.id ? cardFrontend.worldbookNames : undefined}
                      charWorldbookName={cardFrontend?.cardId === activeCard.id ? cardFrontend.charWorldbookName : undefined}
                      charData={activeCard.charData}
                      customExtensions={
                        cardFrontend?.cardId === activeCard.id ? cardFrontend.customExtensions : undefined
                      }
                      onSendMessage={sendTextToChat}
                      onSetInput={(txt) => {
                        composerTextRef.current = txt;
                        setComposerText(txt);
                        setStatusMsg('已将选项填入下方输入框');
                      }}
                      onUpdateStatData={(nextStat) =>
                        callTool('story_app_set_stat_data', { statData: nextStat })
                      }
                      onGetWorldbook={handleGetWorldbook}
                      onReplaceWorldbook={handleReplaceWorldbook}
                      onMutateMessages={handleMutateMessages}
                      onSelectGreeting={selectGreeting}
                    />
                  )}
                  {allGreetings.length > 1 && (
                    <div className="greeting-swipe-bar">
                      <button
                        className="btn btn-xs"
                        title="上一个开场白"
                        onClick={() => selectGreeting(gIdx - 1)}
                      >
                        ‹
                      </button>
                      {jumpingGreeting ? (
                        <form
                          style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}
                          onSubmit={(e) => {
                            e.preventDefault();
                            const n = parseInt(jumpGreetingInput, 10);
                            if (Number.isFinite(n) && n >= 1 && n <= allGreetings.length) {
                              selectGreeting(n - 1);
                            } else {
                              setJumpingGreeting(false);
                            }
                          }}
                        >
                          <input
                            type="number"
                            className="input"
                            style={{ width: 54, height: 22, padding: '1px 5px', fontSize: 11, textAlign: 'center' }}
                            min={1}
                            max={allGreetings.length}
                            autoFocus
                            value={jumpGreetingInput}
                            onChange={(e) => setJumpGreetingInput(e.target.value)}
                            onBlur={() => setJumpingGreeting(false)}
                            onKeyDown={(e) => {
                              if (e.key === 'Escape') setJumpingGreeting(false);
                            }}
                          />
                          <span className="muted">/ {allGreetings.length}</span>
                        </form>
                      ) : (
                        <button
                          className="greeting-counter-btn"
                          title="点击输入序号直接跳转到指定开场白"
                          onClick={() => {
                            setJumpGreetingInput(String(gIdx + 1));
                            setJumpingGreeting(true);
                          }}
                        >
                          {gIdx + 1}/{allGreetings.length}
                        </button>
                      )}
                      <button
                        className="btn btn-xs"
                        title="下一个开场白"
                        onClick={() => selectGreeting(gIdx + 1)}
                      >
                        ›
                      </button>
                    </div>
                  )}
                </div>
              );
            })()}

            {visibleStoryTurns.map((t, idx, arr) => {
              const isEditing = editingNarrativeId === t.turnId;
              const editingPlayer = playerEdit?.turnId === t.turnId;
              const later = arr.length - idx - 1;
              const depth = arr.length - 1 - idx;
              const userDisplayName = data.config.userName || 'User';
              const userText = t.userMessage ?? '';
              return (
                <React.Fragment key={t.turnId}>
                  {t.userMessage &&
                    (editingPlayer && playerEdit ? (
                      <div className="user-bubble" ref={playerEditor}>
                        <div className="muted">
                          {userDisplayName} · 第 #{t.index} 楼
                        </div>
                        <textarea
                          className="textarea"
                          aria-label="我的发言"
                          autoFocus
                          rows={4}
                          value={playerEdit.text}
                          disabled={rollingBack}
                          onChange={(e) => setPlayerEdit({ ...playerEdit, text: e.target.value, confirm: false })}
                          onKeyDown={(e) => {
                            if (e.key === 'Escape' && !e.nativeEvent.isComposing) setPlayerEdit(null);
                          }}
                        />
                        {playerEdit.confirm && (
                          <div role="alert" style={{ color: '#fcd34d', fontSize: 12 }}>
                            ⚠️ 将撤回本楼和后续 {later} 楼，确认后立即重新生成。
                          </div>
                        )}
                        <div className="row">
                          <span className="muted">
                            {composerText.trim()
                              ? '请先保存或清空底部输入框草稿。'
                              : '修改并重Roll 会撤回原回复，并用新指令重新演绎。'}
                          </span>
                          <div className="floor-actions floor-actions-visible">
                            <button className="btn btn-xs" disabled={rollingBack} onClick={() => setPlayerEdit(null)}>
                              取消
                            </button>
                            <button
                              className="btn btn-xs btn-primary"
                              disabled={
                                !canMessage ||
                                rollingBack ||
                                Boolean(pendingSend) ||
                                !playerEdit.text.trim() ||
                                Boolean(composerText.trim())
                              }
                              onClick={() => void submitPlayerEdit(t, later)}
                            >
                              {playerEdit.confirm ? '确认重Roll' : '修改并重Roll'}
                            </button>
                          </div>
                        </div>
                      </div>
                    ) : (
                      <div className={canMessage ? 'user-bubble editable-player-message' : 'user-bubble'}>
                        {canMessage && (
                          <button
                            className="pencil-btn"
                            title="编辑我的发言并重Roll"
                            aria-label="编辑我的发言"
                            disabled={rollingBack || Boolean(pendingSend) || Boolean(editingTurnId) || editingOpening}
                            onClick={() =>
                              setPlayerEdit({
                                turnId: t.turnId,
                                original: userText,
                                text: userText,
                                lastTurnId: data.storyTurns.at(-1)?.turnId ?? t.turnId,
                                confirm: false,
                              })
                            }
                          >
                            <svg
                              width="13"
                              height="13"
                              viewBox="0 0 24 24"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="2"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                            >
                              <path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />
                              <path d="m15 5 4 4" />
                            </svg>
                          </button>
                        )}
                        <span className="muted">{userDisplayName}：</span>
                        {t.userMessage}
                      </div>
                    ))}
                  <div
                    id={`story-floor-${t.index}`}
                    ref={depth === 0 ? latestReplyRef : undefined}
                    className="story-paper"
                    style={
                      highlightedFloor === t.index
                        ? { boxShadow: '0 0 0 2px rgba(99,102,241,0.75)', transition: 'box-shadow 0.3s ease' }
                        : undefined
                    }
                  >
                    <div className="row">
                      <span className="muted" style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
                        <span>
                          #{t.index} · {activeCard?.name ?? '角色'}
                          {t.statsSnapshot?.location ? ` · ${t.statsSnapshot.location}` : ''}
                        </span>
                        {t.isAutoTurn && (
                          <span
                            className="badge"
                            style={{ fontSize: 10, padding: '1px 6px', background: 'rgba(99,102,241,0.16)', color: '#a5b4fc' }}
                            title={t.neutralBrief || '自动导演推进楼层'}
                          >
                            🎬 {t.isNarratorTurn ? '旁白/环境' : t.focusRole || '自动推进'}
                          </span>
                        )}
                        {t.diceEvent && (
                          <span
                            className="badge"
                            style={{
                              fontSize: 10,
                              padding: '1px 6px',
                              background:
                                t.diceEvent.tier === 'crit_success' || t.diceEvent.tier === 'minor_boon'
                                  ? 'rgba(16,185,129,0.18)'
                                  : t.diceEvent.tier === 'crit_fail' || t.diceEvent.tier === 'minor_twist'
                                    ? 'rgba(244,63,94,0.18)'
                                    : 'rgba(148,163,184,0.16)',
                              color:
                                t.diceEvent.tier === 'crit_success' || t.diceEvent.tier === 'minor_boon'
                                  ? '#6ee7b7'
                                  : t.diceEvent.tier === 'crit_fail' || t.diceEvent.tier === 'minor_twist'
                                    ? '#fda4af'
                                    : '#cbd5e1',
                            }}
                            title={t.diceEvent.directive}
                          >
                            🎲 {t.diceEvent.roll}/{t.diceEvent.sides} · {t.diceEvent.label}
                          </span>
                        )}
                        {t.brakeReason && t.brakeReason !== 'none' && (
                          <span
                            className="badge"
                            style={{ fontSize: 10, padding: '1px 6px', background: 'rgba(245,158,11,0.18)', color: '#fcd34d' }}
                          >
                            🛑 已刹车
                          </span>
                        )}
                      </span>
                      <div className="floor-actions floor-actions-visible">
                        {!isEditing ? (
                          <button
                            className="pencil-btn"
                            title="编辑本层正文"
                            disabled={Boolean(playerEdit) || rollingBack}
                            onClick={() => {
                              setEditingTurnId(t.turnId);
                              setEditingDraft(t.narrative);
                            }}
                          >
                            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                              <path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />
                              <path d="m15 5 4 4" />
                            </svg>
                          </button>
                        ) : (
                          <>
                            <button
                              className="btn btn-xs btn-primary"
                              onClick={async () => {
                                const ok = await callTool('story_app_edit_turn', {
                                  turnId: t.turnId,
                                  narrative: editingDraft,
                                });
                                if (ok) {
                                  setEditingTurnId(null);
                                  setStatusMsg(`已保存第 #${t.index} 楼修改`);
                                }
                              }}
                            >
                              保存
                            </button>
                            <button
                              className="btn btn-xs"
                              onClick={() => setEditingTurnId(null)}
                            >
                              取消
                            </button>
                          </>
                        )}
                        {t.previousNarrative && (
                          <button
                            className="btn btn-xs"
                            onClick={async () => {
                              await callTool('story_app_undo_chapter_rewrite', { turnId: t.turnId });
                              setStatusMsg(`已撤回第 #${t.index} 楼/章重写，恢复至上一版正文`);
                            }}
                            title="撤回最近一次批注重写，恢复上一版原文"
                          >
                            ↩ 撤回重写
                          </button>
                        )}
                        <button
                          className={`btn btn-xs ${
                            openFloorMenuId === t.turnId ||
                            rewritingTurnId === t.turnId ||
                            editingDirectiveTurnId === t.turnId
                              ? 'btn-primary'
                              : ''
                          }`}
                          title="更多本楼操作（定向批注重写 / 查看编辑导演指令 / 保留至此）"
                          onClick={() =>
                            setOpenFloorMenuId((prev) => (prev === t.turnId ? null : t.turnId))
                          }
                        >
                          ⋯
                        </button>
                        <button
                          className="btn btn-xs btn-danger"
                          disabled={rollingBack || Boolean(pendingSend) || Boolean(playerEdit)}
                          title="撤回本楼及后续楼层，并将原指令填回下方输入框（有未发草稿时自动保护不覆盖）"
                          onClick={() => void prepareReplay(t)}
                        >
                          重Roll
                        </button>
                      </div>
                    </div>
                    {openFloorMenuId === t.turnId && (
                      <div
                        style={{
                          display: 'flex',
                          flexWrap: 'wrap',
                          gap: 6,
                          alignItems: 'center',
                          justifyContent: 'flex-end',
                          padding: '5px 8px',
                          marginBottom: 6,
                          borderRadius: 6,
                          background: 'rgba(15, 23, 42, 0.55)',
                          border: '1px solid rgba(148, 163, 184, 0.2)',
                        }}
                      >
                        <button
                          className={`btn btn-xs ${rewritingTurnId === t.turnId ? 'btn-primary' : ''}`}
                          onClick={() => {
                            setOpenFloorMenuId(null);
                            if (rewritingTurnId === t.turnId) {
                              setRewritingTurnId(null);
                            } else {
                              setRewritingTurnId(t.turnId);
                              setRewriteNoteDraft(t.lastRewriteNote || '');
                            }
                          }}
                          title="指明本章哪里保留、哪里有问题怎么改，由隔离写手原地重写（保留旧版可撤回）"
                        >
                          ✏️ 批注重写
                        </button>
                        <button
                          className={`btn btn-xs ${editingDirectiveTurnId === t.turnId ? 'btn-primary' : ''}`}
                          onClick={() => {
                            setOpenFloorMenuId(null);
                            if (editingDirectiveTurnId === t.turnId) {
                              setEditingDirectiveTurnId(null);
                            } else {
                              const initialDir =
                                t.directorDirective ||
                                (idx === arr.length - 1 ? (data.activeDirectorDirective ?? '') : '');
                              setEditingDirectiveTurnId(t.turnId);
                              setDirectiveDraft(initialDir);
                            }
                          }}
                          title="查看或手动修改本楼导演指令（并可一键同步为下一楼生效导演指令）"
                        >
                          🎬 导演指令
                        </button>
                        <button
                          className="btn btn-xs"
                          disabled={Boolean(playerEdit) || rollingBack}
                          onClick={async () => {
                            setOpenFloorMenuId(null);
                            const ok = await callTool('story_app_rollback_turn', {
                              turnId: t.turnId,
                              inclusive: true,
                            });
                            if (ok) {
                              setStatusMsg(`已保留至第 #${t.index} 楼（后续楼层已裁剪，角色状态与总账已同步回退）`);
                            }
                          }}
                          title="保留到当前楼层并裁剪后续楼层（自动同步回退角色状态卡、MVU 与时间线总账）"
                        >
                          ✂️ 保留至此
                        </button>
                      </div>
                    )}
                    {rewritingTurnId === t.turnId && (
                      <div
                        style={{
                          padding: 8,
                          marginBottom: 8,
                          borderRadius: 6,
                          border: '1px solid #d4a359',
                          background: 'rgba(212, 163, 89, 0.1)',
                          display: 'flex',
                          flexDirection: 'column',
                          gap: 6,
                        }}
                      >
                        <div className="muted" style={{ fontSize: 11 }}>
                          🎯 <strong>第 #{t.index} 章/楼 定向批注重写</strong>（写明【保留哪些段落/对话】+【修改哪些问题点】，原稿自动备份可随时撤回）：
                        </div>
                        <textarea
                          className="textarea"
                          style={{ minHeight: 68, fontSize: 12 }}
                          placeholder="例：保留前半段茶寮试探对话与环境描写；中段她答应得太草率，请增加内心权衡与划界条件；结尾改成听见窗外巡逻脚步声…"
                          value={rewriteNoteDraft}
                          onChange={(e) => setRewriteNoteDraft(e.target.value)}
                        />
                        <div className="row" style={{ justifyContent: 'flex-end', gap: 6 }}>
                          <button className="btn btn-xs" onClick={() => setRewritingTurnId(null)}>
                            取消
                          </button>
                          <button
                            className="btn btn-xs btn-primary"
                            disabled={rewriteSending || !rewriteNoteDraft.trim()}
                            onClick={async () => {
                              const app = appRef.current;
                              if (!app || !rewriteNoteDraft.trim()) return;
                              setRewriteSending(true);
                              try {
                                const res = (await callTool('story_app_stage_chapter_rewrite', {
                                  turnId: t.turnId,
                                  floorIndex: t.index,
                                  keepAndFixNote: rewriteNoteDraft.trim(),
                                  ...(data.canonSeries?.[0]?.seriesId ? { canonSeriesId: data.canonSeries[0].seriesId } : {}),
                                })) as (BootstrapData & { stagedRewriteTicket?: string }) | undefined;
                                if (res?.stagedRewriteTicket) {
                                  setRewritingTurnId(null);
                                  await app.sendMessage({
                                    role: 'user',
                                    content: [{ type: 'text', text: '[Gatekeeper] 派发已就绪的章节批注重写' }],
                                  } as Parameters<App['sendMessage']>[0]);
                                  setStatusMsg(`✏️ 已派发第 #${t.index} 章隔离批注重写，完成后将自动原地更新（可随时撤回）…`);
                                }
                              } finally {
                                setRewriteSending(false);
                              }
                            }}
                          >
                            {rewriteSending ? '派发中…' : '🚀 提交批注重写'}
                          </button>
                        </div>
                      </div>
                    )}
                    {(t.directorDirective ||
                      editingDirectiveTurnId === t.turnId ||
                      (idx === arr.length - 1 && data.activeDirectorDirective)) && (
                      <div
                        style={{
                          marginBottom: 8,
                          borderRadius: 6,
                          border: '1px solid rgba(165, 180, 252, 0.28)',
                          background: 'rgba(30, 41, 59, 0.45)',
                          padding: '6px 9px',
                          fontSize: 12,
                        }}
                      >
                        {editingDirectiveTurnId === t.turnId ? (
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                            <div className="muted" style={{ fontSize: 11 }}>
                              🎬 <strong>编辑第 #{t.index} 楼导演指令</strong>（可记录本楼推进方向/停笔点，或直接覆盖作为下一楼写手的生效导演指令）：
                            </div>
                            <textarea
                              className="textarea"
                              style={{ minHeight: 72, fontSize: 12 }}
                              placeholder="例：【本轮推进】两人顺着雨声聊起旧照片的来历（推进≠强行转折，保持静谧温情）&#10;【单拍停笔点】停在她把旧铜钥匙推到桌角、抬头看你反应的一瞬"
                              value={directiveDraft}
                              onChange={(e) => setDirectiveDraft(e.target.value)}
                            />
                            <div className="row" style={{ justifyContent: 'flex-end', gap: 6, flexWrap: 'wrap' }}>
                              <button className="btn btn-xs" onClick={() => setEditingDirectiveTurnId(null)}>
                                取消
                              </button>
                              <button
                                className="btn btn-xs"
                                onClick={async () => {
                                  await callTool('story_app_edit_turn_directive', {
                                    turnId: t.turnId,
                                    directive: directiveDraft,
                                    applyToNextTurn: false,
                                  });
                                  setEditingDirectiveTurnId(null);
                                  setStatusMsg(`已保存第 #${t.index} 楼导演指令记录`);
                                }}
                              >
                                💾 仅存本楼
                              </button>
                              <button
                                className="btn btn-xs btn-primary"
                                onClick={async () => {
                                  await callTool('story_app_edit_turn_directive', {
                                    turnId: t.turnId,
                                    directive: directiveDraft,
                                    applyToNextTurn: true,
                                  });
                                  setEditingDirectiveTurnId(null);
                                  setStatusMsg(`🎬 已更新第 #${t.index} 楼导演指令，并设为下一楼生效导演指令`);
                                }}
                              >
                                🚀 保存并用于下一楼
                              </button>
                            </div>
                          </div>
                        ) : (
                          <details>
                            <summary
                              style={{
                                cursor: 'pointer',
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'space-between',
                                gap: 8,
                                color: '#c7d2fe',
                                userSelect: 'none',
                              }}
                            >
                              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                🎬 本楼导演指令：
                                <span className="muted" style={{ marginLeft: 4 }}>
                                  {(t.directorDirective || data.activeDirectorDirective || '')
                                    .replace(/\s+/g, ' ')
                                    .slice(0, 48)}
                                  {(t.directorDirective || data.activeDirectorDirective || '').length > 48 ? '…' : ''}
                                </span>
                              </span>
                              <button
                                className="btn btn-xs"
                                style={{ padding: '1px 6px', fontSize: 11, flexShrink: 0 }}
                                onClick={(e) => {
                                  e.preventDefault();
                                  e.stopPropagation();
                                  setEditingDirectiveTurnId(t.turnId);
                                  setDirectiveDraft(t.directorDirective || data.activeDirectorDirective || '');
                                }}
                              >
                                ✏️ 手改
                              </button>
                            </summary>
                            <div
                              style={{
                                marginTop: 6,
                                paddingTop: 6,
                                borderTop: '1px dashed rgba(148, 163, 184, 0.2)',
                                whiteSpace: 'pre-wrap',
                                lineHeight: 1.55,
                                color: '#e2e8f0',
                              }}
                            >
                              {t.directorDirective || data.activeDirectorDirective}
                            </div>
                          </details>
                        )}
                      </div>
                    )}
                    {isEditing ? (
                      <textarea
                        className="textarea"
                        style={{ minHeight: 110 }}
                        value={editingDraft}
                        onChange={(e) => setEditingDraft(e.target.value)}
                      />
                    ) : (
                      <FloorRenderer
                        cardContext={floorCardContext}
                        onHelperControl={handleHelperControl}
                        narrative={t.narrative}
                        messageId={t.index}
                        depth={depth}
                        regexScripts={data.activeDisplayRegexScripts ?? []}
                        enableRegex={enableRegexBeautify}
                        hideImages={hideImages}
                        proseBeautifierScripts={activeProseBeautifierScripts}
                        allowSandboxIframe={depth < 10}
                        unknownTagMode={unknownTagMode}
                        memorySummary={t.memorySummary}
                        memorySummaryDisplayMode={data.config.memoryPlugin?.summaryDisplayMode ?? 'fold'}
                        charName={activeCard?.name ?? '角色'}
                        userName={data.config.userName || 'User'}
                        statData={data.statData ?? {}}
                        storyTurns={data.storyTurns ?? []}
                        worldbookNames={cardFrontend?.cardId === activeCard?.id ? cardFrontend.worldbookNames : undefined}
                        charWorldbookName={cardFrontend?.cardId === activeCard?.id ? cardFrontend.charWorldbookName : undefined}
                        charData={activeCard?.charData}
                        customExtensions={
                          cardFrontend?.cardId === activeCard?.id ? cardFrontend.customExtensions : undefined
                        }
                        onSendMessage={sendTextToChat}
                        onSetInput={(txt) => {
                          composerTextRef.current = txt;
                          setComposerText(txt);
                          setStatusMsg('已将选项填入下方输入框');
                        }}
                        onUpdateStatData={(nextStat) =>
                          callTool('story_app_set_stat_data', { statData: nextStat })
                        }
                        onGetWorldbook={handleGetWorldbook}
                        onReplaceWorldbook={handleReplaceWorldbook}
                        onMutateMessages={handleMutateMessages}
                      />
                    )}
                  </div>
                </React.Fragment>
              );
            })}

            {pendingSend && (
              <>
                <div className="user-bubble">
                  <span className="muted">{data.config.userName || 'User'}：</span>
                  {pendingSend}
                </div>
                <div className="story-paper">
                  <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                    <div className="muted">🕯️ {activeCard?.name ?? '角色'} 正在落笔构思中……（若主界面已回复完，可点右上角「刷新」）</div>
                    <button
                      className="btn btn-xs btn-danger"
                      style={{ flexShrink: 0 }}
                      title="撤回本轮派发并阻止写手落盘，同时把原文回填到输入框"
                      onClick={async () => {
                        const prevText = pendingSend;
                        setPendingSend(null);
                        await callTool('story_app_cancel_pending_turn', { stopAutoRun: true });
                        if (data.pendingSwipe && (await restoreSwipe(data))) {
                          setStatusMsg('已取消重 Roll，恢复原回复（如需立刻中断生成可顺手点主聊天的停止按钮）');
                          return;
                        }
                        if (prevText && !composerTextRef.current.trim()) {
                          composerTextRef.current = prevText;
                          setComposerText(prevText);
                        }
                        setStatusMsg('已取消本轮回复（写手不会写入本楼，原文已回填输入框；如需立刻中断生成可顺手点主聊天的停止按钮）');
                      }}
                    >
                      ⏹ 取消回复
                    </button>
                  </div>
                </div>
              </>
            )}

            {!pendingSend && data.autoRun?.status === 'running' && (
              <div className="story-paper" style={{ borderColor: 'rgba(99,102,241,0.4)' }}>
                <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                  <div className="muted" style={{ color: '#c7d2fe' }}>
                    🎬 {data.autoRun.runMode === 'novel' ? '小说连续推演中' : '自动导演巡航推进中'}（已完成 {data.autoRun.completedTurns}/{data.autoRun.plannedTurns} 轮 · 上限 {data.autoRun.maxTurns} 轮），每楼落笔后将自动实时同步……
                  </div>
                  <button
                    className="btn btn-xs btn-danger"
                    style={{ flexShrink: 0 }}
                    title="立刻停止后续自动推进并阻止未落盘写手写回（已生成楼层保留）"
                    onClick={async () => {
                      await callTool('story_app_stop_auto_run', {});
                      setStatusMsg('已停止自动推进（已生成楼层已保留；若主对话仍在运行可顺手点主聊天停止按钮）');
                    }}
                  >
                    ⏹ 停止自动推进
                  </button>
                </div>
              </div>
            )}

            <div ref={chatEndRef} />
          </div>

          <div className="composer-dock">
            {showAutoDirector && (
              <div
                style={{
                  border: '1px solid rgba(99,102,241,0.35)',
                  borderRadius: 8,
                  padding: '8px 10px',
                  marginBottom: 8,
                  background: 'rgba(15,23,42,0.55)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 6,
                  fontSize: 12,
                }}
              >
                <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <span style={{ fontWeight: 600, color: '#c7d2fe' }}>🎬 导演控制台</span>
                    <button
                      className={`btn btn-xs ${directorTab === 'cruise' ? 'btn-primary' : ''}`}
                      onClick={() => setDirectorTab('cruise')}
                    >
                      ▶ 自动推进
                    </button>
                    <button
                      className={`btn btn-xs ${directorTab === 'novel' ? 'btn-primary' : ''}`}
                      onClick={() => setDirectorTab('novel')}
                    >
                      📖 分阶段小说
                    </button>
                    <button
                      className={`btn btn-xs ${directorTab === 'chat' ? 'btn-primary' : ''}`}
                      onClick={() => setDirectorTab('chat')}
                    >
                      💬 对话导演{(data.directorChat?.length ?? 0) > 0 ? ` (${data.directorChat!.length})` : ''}
                    </button>
                  </div>
                  <button className="btn btn-xs" onClick={() => setShowAutoDirector(false)}>
                    收起
                  </button>
                </div>

                <div
                  className="row"
                  style={{
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: 6,
                    padding: '4px 7px',
                    borderRadius: 5,
                    background: 'rgba(30, 41, 59, 0.72)',
                    border: '1px dashed rgba(148, 163, 184, 0.25)',
                    fontSize: 11,
                    flexWrap: 'wrap',
                  }}
                >
                  <span className="muted" style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    {data.chronicleSpine?.pinnedMainGoal
                      ? `${data.chronicleSpine.mainGoalLocked !== false ? '🔒 锁定主线' : '🔓 当前主线'}：${data.chronicleSpine.pinnedMainGoal}`
                      : '💡 尚未锁定主线节点（点「讨论下一步走向」或右侧手动锁定防偏航）'}
                    {data.chronicleSpine?.activeTrack === 'sub'
                      ? ` ｜ 🌿 支线：${data.chronicleSpine.activeSubThread || '进行中'}`
                      : data.chronicleSpine?.activeTrack === 'main'
                        ? ' ｜ 🧭 主线推进中'
                        : ''}
                  </span>
                  <button
                    type="button"
                    className="btn btn-xs"
                    style={{ fontSize: 10.5, padding: '1px 6px', flexShrink: 0 }}
                    onClick={() => {
                      setMemorySubTab('chronicle_spine');
                      setTab('memory');
                    }}
                  >
                    📜 编辑总账/主线锁
                  </button>
                </div>

                {directorTab === 'chat' ? (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                      {[
                        {
                          label: '🧭 先定锚→再选主/支线',
                          prompt:
                            '请严格按「先定锚复盘 → 再判轨选主线/支线」两步法分析当前节点：① 先核对当前定格现场的具体时间节点、不可违背的关键事件与细节锚点（填入 suggestedKeyFacts）、当前锁定主线事件节点（填入 suggestedPinnedMainGoal，未完结前保持稳定），并按八条铁律（纯文字无 XML、精确时间节点、直接陈述事实零主观评价、不回避任何敏感/背德细节完整还原前文）整理最新的【事件及时间线】+【成长线】填入 suggestedChronicle；② 分析主要人物真实心态与比例守恒反应（同步更新 suggestedCharacterMatrix），明确评估眼下适合推进主线还是在当前主线下切入短期支线，并给出 4~6 个明确标注 track（"main" 主线推进 vs "sub" 支线挂载 + subThreadLabel）的差异化分支（写清切入原因/有趣点、对成长线或主线的合理意义、以及三级可解问题评估），最后请我确认锚点并选择推主线还是进支线。',
                        },
                        {
                          label: '📖 共创分阶段小说蓝图',
                          prompt:
                            '【后台第 1 次独立调用：专心锚定当前节点全员独立生活状态卡（物理禁止构思后续剧情！）】请紧扣当前现场（或 #0 楼开场白/原著书架）与世界书设定，深挖所有在场及关联核心人物的分层状态（长线追求 / 短期目的 / 眼下烦恼与情绪疙瘩 / 日常需求与自有圈子 / 认知视角与盲区 / 人际张力与对人态度），填入 suggestedCharacterMatrix 写入底层账本！',
                          opts: {
                            followUpMessage:
                              '【后台第 2 次独立调用：基于已锁死的人物生活状态卡，碰撞多路线与「近细远粗」阶段蓝图】请严格以上下文刚刚落盘的《全员分层状态矩阵》为硬前提：① 给出 3~5 条全卷大方向可能性（填入 suggestedBranches）；② 按「近细远粗」原则拆出 3~4 个阶段填入 suggestedPhasedPlan（仅第 1 阶段展开 2~3 章处境+动机碰撞节拍，远期阶段留空待骰子结算后再展开，并附上第 1 阶段专属 suggestedEventPool）！',
                            displaySummary:
                              '🎬 两步人物驱动规划：① 先独立定盘全员生活状态卡 → ② 再碰撞全卷多路线与分阶段跑团蓝图',
                            taskLabel: '① 正在锚定全员生活状态…',
                            followUpTaskLabel: '② 正在碰撞多路线与阶段蓝图…',
                          },
                        },
                        {
                          label: '🎲 生成专属事件池',
                          prompt:
                            '请紧扣前一幕定格现场与当前世界书设定，生成 5 个自然衔接此刻处境与人物生活线的专属随机事件（涵盖暗流变数与意外契机，禁止脱离当前场景瞎编），并通过 suggestedEventPool 提交给我一键导入。',
                        },
                        {
                          label: '🔍 伏笔与状态体检',
                          prompt:
                            '请检查当前 MVU 状态变量、全员分层状态卡（含场外角色时钟是否需要推进）与近期楼层，列出尚未回收的伏笔、潜在逻辑风险以及各角色当前的信息差。',
                        },
                      ].map((q) => (
                        <button
                          key={q.label}
                          className="btn btn-xs"
                          disabled={!canMessage || directorSending}
                          onClick={() => void dispatchDirectorAdvisorPrompt(q.prompt, q.opts)}
                        >
                          {q.label}
                        </button>
                      ))}
                      {(data.directorChat?.length ?? 0) > 0 && (
                        <button
                          className="btn btn-xs"
                          onClick={() =>
                            callTool('story_app_update_director_panel', { clearDirectorChat: true })
                          }
                        >
                          清空记录
                        </button>
                      )}
                    </div>

                    <div
                      style={{
                        maxHeight: 280,
                        overflowY: 'auto',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 6,
                        padding: '4px 2px',
                      }}
                    >
                      {(data.directorChat ?? []).length === 0 ? (
                        <div className="muted" style={{ fontSize: 11, padding: '6px 2px' }}>
                          独立全上下文导演参谋（读取角色卡 / 世界书 / MVU / 近期楼层，绝不写正文楼层）。可直接提问、商量幕纲或生成专属随机事件池。
                        </div>
                      ) : (
                        (data.directorChat ?? []).map((m) => (
                          <div
                            key={m.id}
                            style={{
                              padding: '6px 8px',
                              borderRadius: 6,
                              background:
                                m.role === 'user'
                                  ? 'rgba(99,102,241,0.16)'
                                  : 'rgba(30,41,59,0.8)',
                              border: '1px solid rgba(148,163,184,0.18)',
                              whiteSpace: 'pre-wrap',
                              lineHeight: 1.55,
                              fontSize: 11.5,
                            }}
                          >
                            <div
                              className="row"
                              style={{ justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}
                            >
                              <span className="muted" style={{ fontSize: 10 }}>
                                {m.role === 'user' ? '你' : '🎬 导演参谋'}
                              </span>
                              <div style={{ display: 'flex', gap: 4 }}>
                                {editingDirectorMsgId === m.id ? (
                                  <>
                                    <button
                                      className="btn btn-xs btn-primary"
                                      onClick={async () => {
                                        if (!editingDirectorDraft.trim()) return;
                                        await callTool('story_app_update_director_panel', {
                                          editDirectorMessage: {
                                            id: m.id,
                                            content: editingDirectorDraft.trim(),
                                          },
                                        });
                                        setEditingDirectorMsgId(null);
                                        setStatusMsg('已保存导演对话修改');
                                      }}
                                    >
                                      保存
                                    </button>
                                    <button
                                      className="btn btn-xs"
                                      onClick={() => setEditingDirectorMsgId(null)}
                                    >
                                      取消
                                    </button>
                                  </>
                                ) : (
                                  <>
                                    <button
                                      className="btn btn-xs"
                                      style={{ fontSize: 10, padding: '1px 5px' }}
                                      title="编辑这条消息"
                                      onClick={() => {
                                        setEditingDirectorMsgId(m.id);
                                        setEditingDirectorDraft(m.content);
                                      }}
                                    >
                                      编辑
                                    </button>
                                    <button
                                      className="btn btn-xs btn-danger"
                                      style={{ fontSize: 10, padding: '1px 5px' }}
                                      title="撤回此条及之后的导演对话（若是你的提问会回填到输入框）"
                                      onClick={async () => {
                                        await callTool('story_app_update_director_panel', {
                                          rollbackDirectorMessageId: m.id,
                                        });
                                        setDirectorSending(false);
                                        if (editingDirectorMsgId === m.id) {
                                          setEditingDirectorMsgId(null);
                                        }
                                        if (m.role === 'user') {
                                          setDirectorInput(m.content);
                                        }
                                        setStatusMsg('已撤回该条导演对话');
                                      }}
                                    >
                                      撤回
                                    </button>
                                  </>
                                )}
                              </div>
                            </div>
                            {editingDirectorMsgId === m.id ? (
                              <textarea
                                className="textarea"
                                style={{ minHeight: 72, fontSize: 11.5 }}
                                value={editingDirectorDraft}
                                onChange={(e) => setEditingDirectorDraft(e.target.value)}
                              />
                            ) : (
                              <div>{m.content}</div>
                            )}
                            {((m.suggestedBranches?.length ?? 0) > 0 ||
                              m.suggestedDirection ||
                              (m.suggestedEventPool?.length ?? 0) > 0) && (
                              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 6 }}>
                                {(m.suggestedBranches ?? []).map((b, bIdx) => (
                                  <button
                                    key={`${m.id}_br_${bIdx}`}
                                    className="btn btn-xs"
                                    style={{
                                      display: 'flex',
                                      flexDirection: 'column',
                                      alignItems: 'flex-start',
                                      textAlign: 'left',
                                      gap: 2,
                                      padding: '5px 8px',
                                      borderColor: 'rgba(129, 140, 248, 0.45)',
                                      background: 'rgba(99, 102, 241, 0.14)',
                                      maxWidth: '100%',
                                      whiteSpace: 'normal',
                                    }}
                                    title={b.direction}
                                    onClick={() => {
                                      setAutoDirection(b.direction);
                                      if (b.guidelines?.length) {
                                        setAutoGuidelines(b.guidelines.join('，'));
                                      }
                                      if (b.redlines?.length) {
                                        setAutoRedlines(b.redlines.join('，'));
                                      }
                                      if (b.track) {
                                        void callTool('story_app_save_chronicle_spine', {
                                          activeTrack: b.track,
                                          activeSubThread: b.track === 'sub' ? (b.subThreadLabel || b.label) : '',
                                        });
                                      }
                                      setDirectorTab('cruise');
                                      setStatusMsg(
                                        `已采纳「${b.label}」${b.track === 'sub' ? '（已挂载为当前支线轨道）' : b.track === 'main' ? '（已切换为主线推进轨道）' : ''}至自动推进面板`,
                                      );
                                    }}
                                  >
                                    <span style={{ fontWeight: 600, color: '#e0e7ff' }}>
                                      📋 采纳 {b.label}
                                      {b.track ? (
                                        <span
                                          className="badge"
                                          style={{
                                            marginLeft: 6,
                                            fontSize: 10,
                                            padding: '0 5px',
                                            background:
                                              b.track === 'main'
                                                ? 'rgba(99,102,241,0.28)'
                                                : 'rgba(16,185,129,0.22)',
                                            color: b.track === 'main' ? '#c7d2fe' : '#6ee7b7',
                                          }}
                                        >
                                          {b.track === 'main'
                                            ? '🧭 主线推进'
                                            : `🌿 支线${b.subThreadLabel ? ` · ${b.subThreadLabel}` : ''}`}
                                        </span>
                                      ) : null}
                                      {b.purpose ? (
                                        <span
                                          className="badge"
                                          style={{
                                            marginLeft: 6,
                                            fontSize: 10,
                                            padding: '0 5px',
                                            background: 'rgba(201,168,108,0.2)',
                                            color: '#f3e2bc',
                                          }}
                                        >
                                          {b.purpose}
                                        </span>
                                      ) : null}
                                    </span>
                                    {b.upside && (
                                      <span style={{ fontSize: 10.5, color: '#bbf7d0', lineHeight: 1.35 }}>
                                        ✨ 收益：{b.upside}
                                      </span>
                                    )}
                                    {b.consequence && (
                                      <span style={{ fontSize: 10.5, color: '#fde68a', lineHeight: 1.35 }}>
                                        ⚠️ 后果：{b.consequence}
                                      </span>
                                    )}
                                  </button>
                                ))}
                                {!(m.suggestedBranches?.length) && m.suggestedDirection && (
                                  <button
                                    className="btn btn-xs btn-primary"
                                    onClick={() => {
                                      setAutoDirection(m.suggestedDirection || '');
                                      if (m.suggestedGuidelines?.length) {
                                        setAutoGuidelines(m.suggestedGuidelines.join('，'));
                                      }
                                      if (m.suggestedRedlines?.length) {
                                        setAutoRedlines(m.suggestedRedlines.join('，'));
                                      }
                                      setDirectorTab('cruise');
                                      setStatusMsg('已将导演建议采纳到「自动推进」面板');
                                    }}
                                  >
                                    📋 采纳为本幕方向
                                  </button>
                                )}
                                {(m.suggestedEventPool?.length ?? 0) > 0 && (
                                  <button
                                    className="btn btn-xs btn-primary"
                                    onClick={async () => {
                                      await callTool('story_app_update_director_panel', {
                                        customEventPool: m.suggestedEventPool,
                                      });
                                      setStatusMsg(
                                        `已导入 ${m.suggestedEventPool!.length} 条专属随机事件到事件池`,
                                      );
                                    }}
                                  >
                                    🎲 导入 {m.suggestedEventPool!.length} 条专属事件池
                                  </button>
                                )}
                              </div>
                            )}
                          </div>
                        ))
                      )}
                      {directorSending && (
                        <div className="muted" style={{ fontSize: 11 }}>
                          🎬 全上下文导演参谋正在思考中（回复将自动同步至此）…
                        </div>
                      )}
                    </div>

                    <div style={{ display: 'flex', gap: 6 }}>
                      <input
                        className="input"
                        style={{ fontSize: 12, padding: '4px 8px', flex: 1 }}
                        placeholder="向导演提问（例：她为什么隐瞒真相？下一幕怎么切视角？）"
                        value={directorInput}
                        disabled={!canMessage || directorSending}
                        onChange={(e) => setDirectorInput(e.target.value)}
                        onKeyDown={async (e) => {
                          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && directorInput.trim()) {
                            e.preventDefault();
                            const app = appRef.current;
                            if (!app) return;
                            const text = directorInput.trim();
                            setDirectorInput('');
                            setDirectorSending(true);
                            const res = (await callTool('story_app_stage_director_chat', {
                              message: text,
                            })) as (BootstrapData & { directorTicket?: string }) | undefined;
                            const ticket = res?.directorTicket;
                            if (ticket) {
                              await app.sendMessage({
                                role: 'user',
                                content: [{ type: 'text', text: '[Gatekeeper] 派发已就绪的导演参谋' }],
                              } as Parameters<App['sendMessage']>[0]);
                            } else {
                              setDirectorSending(false);
                            }
                          }
                        }}
                      />
                      <button
                        className="btn btn-xs btn-primary"
                        disabled={!canMessage || directorSending || !directorInput.trim()}
                        onClick={async () => {
                          const app = appRef.current;
                          if (!app || !directorInput.trim()) return;
                          const text = directorInput.trim();
                          setDirectorInput('');
                          setDirectorSending(true);
                          const res = (await callTool('story_app_stage_director_chat', {
                            message: text,
                          })) as (BootstrapData & { directorTicket?: string }) | undefined;
                          const ticket = res?.directorTicket;
                          if (ticket) {
                            await app.sendMessage({
                              role: 'user',
                              content: [{ type: 'text', text: '[Gatekeeper] 派发已就绪的导演参谋' }],
                            } as Parameters<App['sendMessage']>[0]);
                          } else {
                            setDirectorSending(false);
                          }
                        }}
                      >
                        发送
                      </button>
                    </div>
                  </div>
                ) : directorTab === 'novel' ? (
                  <NovelSimSetupPanel
                    app={appRef.current}
                    windowConvId={windowConvIdRef.current}
                    canonSeries={data.canonSeries ?? []}
                    characterMatrix={data.characterMatrix ?? []}
                    matrixGreetingStale={Boolean(data.matrixGreetingStale)}
                    maxFloorIndex={allStoryTurns.at(-1)?.index ?? 0}
                    phasedPlan={data.phasedPlan ?? null}
                    canDispatchDirector={canMessage}
                    directorSending={directorSending}
                    direction={autoDirection}
                    setDirection={setAutoDirection}
                    guidelinesText={autoGuidelines}
                    setGuidelinesText={setAutoGuidelines}
                    redlinesText={autoRedlines}
                    setRedlinesText={setAutoRedlines}
                    toneTags={data.directorToneTags ?? []}
                    randomIntensity={autoRandomIntensity}
                    setRandomIntensity={setAutoRandomIntensity}
                    writerModel={autoWriterModel}
                    setWriterModel={setAutoWriterModel}
                    onMatrixUpdated={(next) =>
                      setData((prev) =>
                        prev ? { ...prev, characterMatrix: next, matrixGreetingStale: false } : prev,
                      )
                    }
                    onPhasedPlanUpdated={(next) =>
                      setData((prev) => (prev ? { ...prev, phasedPlan: next } : prev))
                    }
                    onDispatchDirectorPrompt={dispatchDirectorAdvisorPrompt}
                    onSwitchToDirectorChat={() => setDirectorTab('chat')}
                    onStarted={async () => {
                      setShowAutoDirector(false);
                      await refreshBootstrap();
                    }}
                    onExportNovel={handleExportNovel}
                    onStatusMsg={setStatusMsg}
                  />
                ) : (
                  <>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, alignItems: 'center' }}>
                  <span className="muted" style={{ fontSize: 10 }}>基调：</span>
                  {DIRECTOR_TONE_PRESETS.map((tag) => {
                    const active = (data.directorToneTags ?? []).includes(tag);
                    return (
                      <button
                        key={tag}
                        className={`btn btn-xs ${active ? 'btn-primary' : ''}`}
                        style={{ fontSize: 10, padding: '1px 6px' }}
                        onClick={() => {
                          const cur = data.directorToneTags ?? [];
                          const next = active ? cur.filter((t) => t !== tag) : [...cur, tag];
                          void callTool('story_app_update_director_panel', { directorToneTags: next });
                        }}
                      >
                        {tag}
                      </button>
                    );
                  })}
                </div>
                {(data.customEventPool?.length ?? 0) > 0 && (
                  <div className="row" style={{ fontSize: 11, justifyContent: 'space-between', alignItems: 'center' }}>
                    <span className="muted">
                      🎲 专属事件池：{data.customEventPool!.filter((e) => !e.used).length}/{data.customEventPool!.length} 待触发（随机命中时优先从中抽选）
                    </span>
                    <button
                      className="btn btn-xs"
                      onClick={() => callTool('story_app_update_director_panel', { customEventPool: [] })}
                    >
                      清空池
                    </button>
                  </div>
                )}
                <input
                  className="input"
                  style={{ fontSize: 12, padding: '4px 8px' }}
                  placeholder="本幕剧情方向 / 阶段目标（例如：放学后社团排练闲聊，自然引出周末合宿计划）"
                  value={autoDirection}
                  onChange={(e) => setAutoDirection(e.target.value)}
                />
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
                  <input
                    className="input"
                    style={{ fontSize: 11, padding: '4px 8px' }}
                    placeholder="注意事项（逗号分隔，如：轻日常基调,节奏自然）"
                    value={autoGuidelines}
                    onChange={(e) => setAutoGuidelines(e.target.value)}
                  />
                  <input
                    className="input"
                    style={{ fontSize: 11, padding: '4px 8px' }}
                    placeholder="红线禁区（逗号分隔，如：不替主角表白,不强行发刀）"
                    value={autoRedlines}
                    onChange={(e) => setAutoRedlines(e.target.value)}
                  />
                </div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
                  <input
                    className="input"
                    style={{ fontSize: 11, padding: '3px 6px', width: 150 }}
                    placeholder="出场角色（逗号分隔，留空默认主卡）"
                    value={autoRoles}
                    onChange={(e) => setAutoRoles(e.target.value)}
                  />
                  <select
                    className="input"
                    style={{ fontSize: 11, padding: '2px 6px', height: 24, width: 'auto' }}
                    value={autoTurnMode}
                    onChange={(e) => setAutoTurnMode(e.target.value as 'auto' | 'fixed')}
                    title="轮数模式：自动评估会在达成目标时提前刹车"
                  >
                    <option value="auto">轮数：自动评估</option>
                    <option value="fixed">轮数：固定指定</option>
                  </select>
                  <select
                    className="input"
                    style={{ fontSize: 11, padding: '2px 6px', height: 24, width: 'auto' }}
                    value={autoTurnCount}
                    onChange={(e) => setAutoTurnCount(Number(e.target.value))}
                    title={autoTurnMode === 'auto' ? '最大安全轮数上限' : '固定推进轮数'}
                  >
                    {[2, 3, 4, 5, 6, 8, 10].map((n) => (
                      <option key={n} value={n}>
                        {autoTurnMode === 'auto' ? `上限 ${n} 轮` : `${n} 轮`}
                      </option>
                    ))}
                  </select>
                  <select
                    className="input"
                    style={{ fontSize: 11, padding: '2px 6px', height: 24, width: 'auto' }}
                    value={autoPacingMode}
                    onChange={(e) => setAutoPacingMode(e.target.value as 'focus' | 'round')}
                    title="排班模式：叙述和环境默认融入角色轮，突发事件由旁白插队"
                  >
                    <option value="focus">焦点流</option>
                    <option value="round">大回合流</option>
                  </select>
                  <select
                    className="input"
                    style={{ fontSize: 11, padding: '2px 6px', height: 24, width: 'auto' }}
                    value={autoRandomIntensity}
                    onChange={(e) => setAutoRandomIntensity(e.target.value as 'off' | 'low' | 'medium' | 'high')}
                    title="密码学真随机 1d100 意外事件档位"
                  >
                    <option value="off">🎲 随机：关 (0%)</option>
                    <option value="low">🎲 随机：轻度 12%（不刹车）</option>
                    <option value="medium">🎲 随机：标准 36%（极值刹车）</option>
                    <option value="high">🎲 随机：高能 56%（安科向）</option>
                  </select>
                  <select
                    className="input"
                    style={{ fontSize: 11, padding: '2px 6px', height: 24, width: 'auto' }}
                    value={autoWriterModel}
                    onChange={(e) => {
                      const nextModel = e.target.value as 'inherit' | 'flash_lite' | 'flash' | 'pro';
                      setAutoWriterModel(nextModel);
                      callTool('story_app_update_config', { autoDirectorModel: nextModel });
                    }}
                    title="自动连跑使用的写手模型档位"
                  >
                    <option value="inherit">模型：跟随主对话</option>
                    <option value="pro">模型：pro</option>
                    <option value="flash">模型：flash</option>
                    <option value="flash_lite">模型：flash_lite</option>
                  </select>
                </div>
                <div className="row" style={{ gap: 6, justifyContent: 'space-between', alignItems: 'center' }}>
                  <span className="muted" style={{ fontSize: 11 }}>
                    {data.autoRun
                      ? `上次任务：${data.autoRun.completedTurns}/${data.autoRun.plannedTurns}轮（${data.autoRun.status}）`
                      : '提示：开跑前自动存快照，跑偏可随时一键回滚'}
                  </span>
                  <div style={{ display: 'flex', gap: 6 }}>
                    {data.autoRun?.status === 'running' && (
                      <button
                        className="btn btn-xs btn-danger"
                        onClick={async () => {
                          await callTool('story_app_stop_auto_run', {});
                          setStatusMsg('已停止自动推进（已生成楼层保留）');
                        }}
                      >
                        ⏹ 停止推进
                      </button>
                    )}
                    {data.autoRun && data.autoRun.status !== 'rolled_back' && data.autoRun.completedTurns > 0 && (
                      <button
                        className="btn btn-xs btn-danger"
                        onClick={async () => {
                          await callTool('story_app_rollback_auto_run', {});
                          setStatusMsg('已一键回滚本段自动推进并恢复快照状态');
                        }}
                      >
                        ↩ 一键回滚本段
                      </button>
                    )}
                    <button
                      className="btn btn-xs btn-primary"
                      disabled={!canMessage || !autoDirection.trim()}
                      onClick={async () => {
                        const app = appRef.current;
                        if (!app || !autoDirection.trim()) return;
                        const splitList = (raw: string) =>
                          raw
                            .split(/[,，\n；;]+/)
                            .map((s) => s.trim())
                            .filter(Boolean);
                        await callTool('story_app_update_config', {
                          autoDirectorModel: autoWriterModel,
                          autoDirectorDefaults: {
                            turnMode: autoTurnMode,
                            maxTurns: autoTurnCount,
                            pacingMode: autoPacingMode,
                            randomIntensity: autoRandomIntensity,
                            stopOnGoal: true,
                            stopOnCriticalDice: true,
                          },
                        });
                        // Stage all direction/guidelines/redlines privately on the backend so ZERO details appear in the main chat
                        await callTool('story_app_prepare_auto_run', {
                          direction: autoDirection.trim(),
                          guidelines: splitList(autoGuidelines),
                          redlines: splitList(autoRedlines),
                          toneTags: data.directorToneTags ?? [],
                          activeRoles: splitList(autoRoles),
                          turnMode: autoTurnMode,
                          requestedTurns: autoTurnMode === 'fixed' ? autoTurnCount : undefined,
                          maxTurns: autoTurnCount,
                          pacingMode: autoPacingMode,
                          randomIntensity: autoRandomIntensity,
                          writerModel: autoWriterModel,
                          stopOnGoal: true,
                          stopOnCriticalDice: true,
                        });
                        setShowAutoDirector(false);
                        await app.sendMessage({
                          role: 'user',
                          content: [{ type: 'text', text: '[Auto-Director] 执行已就绪的自动推进' }],
                        } as Parameters<App['sendMessage']>[0]);
                        setStatusMsg('蓝图已私密就绪并唤醒守门员，侧边栏将逐楼自动同步…');
                      }}
                    >
                      ▶ 开始自动推进
                    </button>
                  </div>
                </div>
                  </>
                )}
              </div>
            )}
            <div className="composer-row">
              <textarea
                id="send_textarea"
                ref={composerRef}
                className="composer-input"
                placeholder={
                  canMessage
                    ? data.config.directorMode
                      ? '导演模式（story-writer）：每轮自动派发干净子体落笔…（Enter 发送）'
                      : data.config.statelessPerTurn
                        ? '无状态单轮模式：每句自动新开干净上下文全量重拼…（Enter 发送）'
                        : '在此直接输入你的行动或对话…（Enter 发送，Shift+Enter 换行）'
                    : '左侧尚未建立对话：请先在左侧发送第一句，再重开本面板即可启用直聊'
                }
                value={composerText}
                disabled={!canMessage || rollingBack}
                onChange={(e) => {
                  composerTextRef.current = e.target.value;
                  setComposerText(e.target.value);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    if (playerEdit || rollingBack) return;
                    sendTextToChat(composerRef.current?.value ?? composerTextRef.current);
                  }
                }}
              />
              <button
                id="send_but"
                className="btn btn-primary composer-send"
                disabled={!canMessage || Boolean(pendingSend) || Boolean(playerEdit) || rollingBack}
                style={{ opacity: composerText.trim() ? 1 : 0.65 }}
                onClick={() => sendTextToChat(composerRef.current?.value ?? composerTextRef.current)}
              >
                发送
              </button>
            </div>

            {toolbarMenu !== 'none' && (
              <div
                style={{
                  border: '1px solid rgba(148,163,184,0.28)',
                  borderRadius: 8,
                  padding: '8px 10px',
                  marginBottom: 6,
                  background: 'rgba(15,23,42,0.88)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 8,
                  fontSize: 12,
                }}
              >
                {toolbarMenu === 'slots' && activeCard && (
                  <>
                    <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
                      <span style={{ fontWeight: 600 }}>💾 存档与导出</span>
                      <button className="btn btn-xs" onClick={() => setToolbarMenu('none')}>
                        收起
                      </button>
                    </div>
                    {(data.chatSlots?.length ?? 0) > 0 && (
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5 }}>
                        {(data.chatSlots ?? []).map((slot) => {
                          const isCur = (data.activeChatSlot || 'default') === slot.slotId;
                          return (
                            <button
                              key={slot.slotId}
                              className={`btn btn-xs ${isCur ? 'btn-primary' : ''}`}
                              onClick={() => {
                                setConfirmDeleteSlotId(null);
                                if (!isCur) {
                                  callTool('story_app_switch_chat_slot', { slotId: slot.slotId }).then(() =>
                                    setStatusMsg(`已切换至 ${slot.label}`),
                                  );
                                }
                                setToolbarMenu('none');
                              }}
                            >
                              {isCur ? '● ' : ''}
                              {slot.label}
                            </button>
                          );
                        })}
                      </div>
                    )}
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
                      <button
                        className="btn btn-xs"
                        onClick={async () => {
                          setConfirmDeleteSlotId(null);
                          await callTool('story_app_new_chat_slot', {});
                          setToolbarMenu('none');
                          setStatusMsg('已开启新存档（旧记录完好保留，随时可切回）');
                        }}
                      >
                        + 新存档
                      </button>
                      <button
                        className="btn btn-xs"
                        onClick={() => {
                          const curSlot = data.activeChatSlot || 'default';
                          const curLabel =
                            (data.chatSlots ?? []).find((s) => s.slotId === curSlot)?.label ?? curSlot;
                          setToolbarMenu('none');
                          handleRenameSlot(curSlot, curLabel);
                        }}
                        title="重命名当前存档"
                      >
                        ✏️ 改名
                      </button>
                      {(data.chatSlots?.length ?? 0) > 1 && (data.activeChatSlot || 'default') !== 'default' && (
                        <button
                          className={`btn btn-xs ${confirmDeleteSlotId === (data.activeChatSlot || 'default') ? 'btn-danger' : ''}`}
                          onClick={async () => {
                            const curSlot = data.activeChatSlot || 'default';
                            if (confirmDeleteSlotId !== curSlot) {
                              setConfirmDeleteSlotId(curSlot);
                              window.setTimeout(() => {
                                setConfirmDeleteSlotId((prev) => (prev === curSlot ? null : prev));
                              }, 4000);
                              return;
                            }
                            setConfirmDeleteSlotId(null);
                            await callTool('story_app_delete_chat_slot', { slotId: curSlot });
                            setToolbarMenu('none');
                            setStatusMsg('已删除当前存档并切回默认存档');
                          }}
                        >
                          {confirmDeleteSlotId === (data.activeChatSlot || 'default') ? '确认删档？' : '🗑 删当前存档'}
                        </button>
                      )}
                      <label
                        className="btn btn-xs"
                        style={{ cursor: 'pointer', display: 'inline-flex', alignItems: 'center' }}
                        title="导入 TavernInAGY 备份 .json 或 SillyTavern .jsonl 聊天记录为新存档"
                      >
                        ⬆ 导入存档
                        <input
                          type="file"
                          accept=".json,.jsonl,application/json,text/plain"
                          style={{ display: 'none' }}
                          onChange={(e) => {
                            setToolbarMenu('none');
                            handleSlotImport(e);
                          }}
                        />
                      </label>
                    </div>
                    <div
                      style={{
                        display: 'flex',
                        flexWrap: 'wrap',
                        gap: 6,
                        alignItems: 'center',
                        borderTop: '1px solid rgba(148,163,184,0.16)',
                        paddingTop: 6,
                      }}
                    >
                      <span className="muted" style={{ fontSize: 11 }}>导出当前档：</span>
                      {(data.storyTurns?.length ?? 0) > 0 && (
                        <button
                          className="btn btn-xs"
                          onClick={() => {
                            setToolbarMenu('none');
                            handleExportNovel('epub');
                          }}
                          title="一键导出带章节目录树的标准 .epub 电子书"
                        >
                          📕 EPUB
                        </button>
                      )}
                      <button
                        className="btn btn-xs"
                        onClick={() => {
                          setToolbarMenu('none');
                          handleExportSlot(data.activeChatSlot || 'default', 'bundle');
                        }}
                        title="导出当前存档完整备份（.tavern.json，含 MVU 变量、角色状态与时间线总账）"
                      >
                        📦 备份JSON
                      </button>
                      <button
                        className="btn btn-xs"
                        onClick={() => {
                          setToolbarMenu('none');
                          handleExportSlot(data.activeChatSlot || 'default', 'st_jsonl');
                        }}
                        title="导出 SillyTavern 兼容聊天记录 (.jsonl)"
                      >
                        💬 ST(.jsonl)
                      </button>
                      <button
                        className="btn btn-xs"
                        onClick={() => {
                          setToolbarMenu('none');
                          handleExportSlot(data.activeChatSlot || 'default', 'markdown');
                        }}
                        title="导出纯净小说阅读稿 (.md)"
                      >
                        📝 Markdown
                      </button>
                    </div>
                  </>
                )}

                {toolbarMenu === 'skip' && activeCard && (
                  <>
                    <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
                      <span style={{ fontWeight: 600 }}>⏩ 跨幕推进（自动停在下一拍互动开端）</span>
                      <button className="btn btn-xs" onClick={() => setToolbarMenu('none')}>
                        收起
                      </button>
                    </div>
                    {composerText.trim() ? (
                      <div className="muted" style={{ fontSize: 11, color: '#fcd34d' }}>
                        🎯 将以输入框当前草稿作为跨幕目标落点：「{composerText.trim().slice(0, 48)}
                        {composerText.trim().length > 48 ? '…' : ''}」
                      </div>
                    ) : (
                      <div className="muted" style={{ fontSize: 11 }}>
                        💡 可直接点选，也可先在上方输入框写一句跨幕目标（如「跳到晚饭后阳台独处」）再点选。
                      </div>
                    )}
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                      <button
                        className="btn btn-xs btn-primary"
                        disabled={!canMessage || Boolean(pendingSend)}
                        onClick={() => {
                          const note = (composerRef.current?.value ?? composerTextRef.current).trim();
                          setToolbarMenu('none');
                          void sendTextToChat(note ? `⏩ 小跨幕：${note}` : '⏩ 小跨幕');
                        }}
                      >
                        ⏩ 小跨幕（收束寒暄/赶路，切入下一拍）
                      </button>
                      <button
                        className="btn btn-xs"
                        disabled={!canMessage || Boolean(pendingSend)}
                        onClick={() => {
                          const note = (composerRef.current?.value ?? composerTextRef.current).trim();
                          setToolbarMenu('none');
                          void sendTextToChat(note ? `⏭️ 大跨幕：${note}` : '⏭️ 大跨幕');
                        }}
                      >
                        ⏭️ 大跨幕（蒙太奇跨过日常/筹备，至下一关键节点前夕）
                      </button>
                    </div>
                  </>
                )}

                {toolbarMenu === 'jump' && (() => {
                  const maxFloor = allStoryTurns.length > 0 ? allStoryTurns[allStoryTurns.length - 1].index : 0;
                  const jumpToFloor = (targetIdx: number) => {
                    const clamped = Math.max(0, Math.min(maxFloor, Math.floor(targetIdx)));
                    if (clamped > 0) {
                      const targetPos = allStoryTurns.findIndex((t) => t.index === clamped);
                      if (targetPos >= 0 && targetPos < hiddenTurnsCount) {
                        setExtraLoadedTurns((prev) => Math.max(prev, allStoryTurns.length));
                      }
                    }
                    setToolbarMenu('none');
                    setHighlightedFloor(clamped);
                    const doScroll = (retry: boolean) => {
                      const el = document.getElementById(`story-floor-${clamped}`);
                      const container = chatStreamRef.current;
                      if (el && container) {
                        const containerRect = container.getBoundingClientRect();
                        const elRect = el.getBoundingClientRect();
                        const targetTop = Math.max(0, container.scrollTop + (elRect.top - containerRect.top) - 8);
                        container.scrollTo({ top: targetTop, behavior: 'smooth' });
                        setStatusMsg(`已跳转至第 #${clamped} 楼`);
                      } else if (el) {
                        el.scrollIntoView({ behavior: 'smooth', block: 'start' });
                        setStatusMsg(`已跳转至第 #${clamped} 楼`);
                      } else if (retry) {
                        window.setTimeout(() => doScroll(false), 180);
                      } else if (clamped === maxFloor && container) {
                        container.scrollTo({ top: container.scrollHeight, behavior: 'smooth' });
                      }
                    };
                    window.setTimeout(() => doScroll(true), 60);
                    window.setTimeout(() => {
                      setHighlightedFloor((prev) => (prev === clamped ? null : prev));
                    }, 1800);
                  };
                  return (
                    <>
                      <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
                        <span style={{ fontWeight: 600 }}>📍 跳转楼层（#0 ~ #{maxFloor}）</span>
                        <button className="btn btn-xs" onClick={() => setToolbarMenu('none')}>
                          收起
                        </button>
                      </div>
                      <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                        <input
                          type="number"
                          className="input"
                          min={0}
                          max={maxFloor}
                          placeholder={`输入 0~${maxFloor}`}
                          value={jumpFloorInput}
                          onChange={(e) => setJumpFloorInput(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              const n = Number(jumpFloorInput);
                              if (Number.isFinite(n) && jumpFloorInput.trim() !== '') {
                                jumpToFloor(n);
                                setJumpFloorInput('');
                              }
                            }
                          }}
                          style={{ width: 100, padding: '3px 7px', fontSize: 12, height: 26 }}
                        />
                        <button
                          className="btn btn-xs btn-primary"
                          onClick={() => {
                            const n = Number(jumpFloorInput);
                            if (Number.isFinite(n) && jumpFloorInput.trim() !== '') {
                              jumpToFloor(n);
                              setJumpFloorInput('');
                            }
                          }}
                        >
                          跳转
                        </button>
                        <button className="btn btn-xs" onClick={() => jumpToFloor(0)}>
                          ⬆ 顶楼 (#0)
                        </button>
                        <button className="btn btn-xs" onClick={() => jumpToFloor(maxFloor)}>
                          ⬇ 最新 (#{maxFloor})
                        </button>
                      </div>
                      <div
                        style={{
                          maxHeight: 170,
                          overflowY: 'auto',
                          display: 'flex',
                          flexDirection: 'column',
                          gap: 4,
                          borderTop: '1px solid rgba(148,163,184,0.16)',
                          paddingTop: 6,
                        }}
                      >
                        <button
                          className="btn btn-xs"
                          style={{
                            flexShrink: 0,
                            minHeight: 26,
                            textAlign: 'left',
                            justifyContent: 'flex-start',
                            opacity: 0.9,
                          }}
                          onClick={() => jumpToFloor(0)}
                        >
                          #0 · 开场白 · {activeCard?.name ?? '角色'}
                        </button>
                        {allStoryTurns.map((t) => {
                          const rawPreview = (
                            t.neutralBrief ||
                            (t.narrative || '')
                              .replace(/<(think_nya|thought|thinking|update|UpdateVariable|StatusPlaceHolderImpl)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
                              .replace(/<[^>]+>/g, ' ')
                          )
                            .replace(/\s+/g, ' ')
                            .trim();
                          const snippet = rawPreview.length > 32 ? `${rawPreview.slice(0, 32)}…` : rawPreview || '（无正文预览）';
                          return (
                            <button
                              key={t.turnId}
                              className="btn btn-xs"
                              style={{
                                flexShrink: 0,
                                minHeight: 26,
                                textAlign: 'left',
                                justifyContent: 'flex-start',
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                                whiteSpace: 'nowrap',
                              }}
                              onClick={() => jumpToFloor(t.index)}
                            >
                              #{t.index} · {snippet}
                            </button>
                          );
                        })}
                      </div>
                    </>
                  );
                })()}
              </div>
            )}

            <div
              className="row"
              style={{ flexWrap: 'nowrap', gap: 4, alignItems: 'center', justifyContent: 'space-between', overflowX: 'auto' }}
            >
              <div style={{ display: 'flex', flexWrap: 'nowrap', gap: 4, alignItems: 'center' }}>
                <button
                  className={`btn btn-xs ${showAutoDirector ? 'btn-primary' : ''}`}
                  style={{ whiteSpace: 'nowrap', padding: '3px 7px' }}
                  onClick={() => {
                    setToolbarMenu('none');
                    setShowAutoDirector((v) => !v);
                  }}
                  title="展开/收起导演控制台（对话导演参谋、小说推演、自动推进与回滚）"
                >
                  🎬 导演
                </button>
                {activeCard && (
                  <button
                    className={`btn btn-xs ${toolbarMenu === 'slots' ? 'btn-primary' : ''}`}
                    style={{ whiteSpace: 'nowrap', padding: '3px 7px' }}
                    onClick={() => {
                      setShowAutoDirector(false);
                      setToolbarMenu((m) => (m === 'slots' ? 'none' : 'slots'));
                    }}
                    title="存档切换、新建/删档、导出 EPUB 与备份导入导出"
                  >
                    💾 {(data.chatSlots ?? []).find((s) => s.slotId === (data.activeChatSlot || 'default'))?.label ?? '存档'} ▾
                  </button>
                )}
                <button
                  className={`btn btn-xs ${toolbarMenu === 'jump' ? 'btn-primary' : ''}`}
                  style={{ whiteSpace: 'nowrap', padding: '3px 7px' }}
                  onClick={() => {
                    setShowAutoDirector(false);
                    setToolbarMenu((m) => (m === 'jump' ? 'none' : 'jump'));
                  }}
                  title="输入楼层号或从目录快速跳转到任意楼层（#0 ~ 最新楼层）"
                >
                  📍 跳楼
                </button>
                {data.pendingSwipe && !pendingSend && !rollingBack && canMessage && (
                  <button
                    className="btn btn-xs"
                    style={{ whiteSpace: 'nowrap', padding: '3px 7px' }}
                    onClick={() => void swipeReply(-1)}
                    title="恢复方向键重Roll前的原回复候选"
                  >
                    ← 恢复原回复
                  </button>
                )}
                <button
                  className="btn btn-xs"
                  style={{ whiteSpace: 'nowrap', padding: '3px 7px' }}
                  disabled={rollingBack || Boolean(pendingSend) || Boolean(playerEdit) || (data.storyTurns?.length ?? 0) === 0}
                  onClick={() => void prepareReplay(data.storyTurns.at(-1))}
                  title="撤回最新一楼并将原指令填回输入框（输入框已有草稿时自动保护不覆盖）"
                >
                  ↻ 重Roll
                </button>
                {activeCard && (
                  <button
                    className={`btn btn-xs ${toolbarMenu === 'skip' ? 'btn-primary' : ''}`}
                    style={{ whiteSpace: 'nowrap', padding: '3px 7px' }}
                    disabled={!canMessage || Boolean(pendingSend)}
                    onClick={() => {
                      setShowAutoDirector(false);
                      setToolbarMenu((m) => (m === 'skip' ? 'none' : 'skip'));
                    }}
                    title="跨幕推进（小跨幕收束琐碎过渡 / 大跨幕蒙太奇推进至下一关键节点前夕）"
                  >
                    ⏩ 跨幕 ▾
                  </button>
                )}
              </div>

              <div style={{ display: 'flex', flexWrap: 'nowrap', gap: 4, alignItems: 'center' }}>
                <button
                  className={`btn btn-xs ${hideImages ? '' : 'btn-primary'}`}
                  style={{ whiteSpace: 'nowrap', padding: '3px 7px' }}
                  onClick={() => {
                    const next = !hideImages;
                    setHideImages(next);
                    try {
                      window.localStorage.setItem('tavern_hide_images', next ? '1' : '0');
                    } catch {
                      // ignore storage restriction
                    }
                    setStatusMsg(next ? '已开启无图纯净模式（隐藏侧边栏及楼层内所有图片）' : '已恢复显示图片');
                  }}
                  title="一键隐藏/显示侧边栏头像、正文插图与沙箱卡片图片（已持久化）"
                >
                  {hideImages ? '🙈 图关' : '🖼️ 图开'}
                </button>
                <button
                  className="btn btn-xs"
                  style={{ whiteSpace: 'nowrap', padding: '3px 7px' }}
                  onClick={() =>
                    callTool('story_app_update_config', {
                      enableRegexBeautify: !enableRegexBeautify,
                    })
                  }
                  title="切换预设/角色卡正则美化与原始正文（已持久化）"
                >
                  {enableRegexBeautify ? '正则开' : '正则关'}
                </button>
              </div>
            </div>

            <div className="muted" style={{ fontSize: 11, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {statusMsg}
            </div>
          </div>
        </>
      )}

      {tab !== 'chat' && (
        <div className="main-scroll">
          {tab === 'forge' && (
            <ForgeConsoleTab
              app={appRef.current}
              windowConvId={windowConvIdRef.current}
              cards={data.cards}
              lorebooks={data.lorebooks}
              activeCardId={data.config.activeCardId}
              forgeChat={data.forgeChat ?? []}
              pendingForgePatch={data.pendingForgePatch ?? null}
              initialSelectedRefPaths={data.forgeSelectedRefs ?? []}
              canonSeries={data.canonSeries ?? []}
              onRefreshBootstrap={refreshBootstrap}
              onStatusMsg={setStatusMsg}
            />
          )}
          {tab === 'cards' && (
            <div
              className="card-box"
              style={
                cardDragActive
                  ? {
                      borderColor: 'rgba(201, 168, 108, 0.85)',
                      boxShadow: 'inset 0 0 0 2px rgba(201, 168, 108, 0.35)',
                    }
                  : undefined
              }
              onDragEnter={(e) => {
                e.preventDefault();
                e.stopPropagation();
                setCardDragActive(true);
              }}
              onDragOver={(e) => {
                e.preventDefault();
                e.stopPropagation();
                if (!cardDragActive) setCardDragActive(true);
              }}
              onDragLeave={(e) => {
                e.preventDefault();
                e.stopPropagation();
                if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                  setCardDragActive(false);
                }
              }}
              onDrop={(e) => {
                e.preventDefault();
                e.stopPropagation();
                setCardDragActive(false);
                const dropped = Array.from(e.dataTransfer?.files ?? []);
                if (dropped.length > 0) {
                  void importCardFiles(dropped);
                }
              }}
            >
              <div className="row">
                <strong>角色卡库（PNG V2/V3 & JSON）</strong>
                <label className="btn btn-primary" title="点击选择（支持多选）或直接将 .png / .json 角色卡拖入下方区域">
                  + 导入
                  <input type="file" accept=".png,.json" multiple hidden onChange={handleCardUpload} />
                </label>
              </div>
              <div
                style={{
                  border: `1px dashed ${cardDragActive ? 'rgba(201, 168, 108, 0.85)' : 'var(--ink-border)'}`,
                  borderRadius: 4,
                  padding: '6px 10px',
                  textAlign: 'center',
                  fontSize: 11.5,
                  color: cardDragActive ? '#f3e2bc' : 'var(--ink-text-muted)',
                  background: cardDragActive ? 'rgba(201, 168, 108, 0.14)' : 'rgba(255, 255, 255, 0.02)',
                  transition: 'all 0.15s ease',
                }}
              >
                {cardDragActive
                  ? '📥 松开鼠标即可导入角色卡（支持多张 .png / .json）'
                  : '📥 支持直接将本地 .png / .json 角色卡拖入此页导入（可一次拖入多张）'}
              </div>
              <div className="muted">
                💡 新建对话时在输入框下方的 Agent 选择器中切换至{' '}
                <strong>story-director</strong>
                ，在此一键切卡即刻生效。
              </div>
              {data.cards.length === 0 ? (
                <div className="muted">暂未导入角色卡，点击右上角导入标准 PNG/JSON 角色卡。</div>
              ) : (
                <CharacterCardLibrary
                  cards={data.cards}
                  activeId={data.config.activeCardId}
                  avatarRefresh={cardAvatarRefresh}
                  activateDisabled={Boolean(pendingSend)}
                  deleteDisabled={Boolean(pendingSend)}
                  replaceDisabled={Boolean(pendingSend)}
                  onSelect={(id) => callTool('story_app_update_config', { activeCardId: id })}
                  onReplace={(id, name, file) => void handleCardReplace(id, name, file)}
                  onDelete={(id) => callTool('story_app_delete_asset', { kind: 'card', id })}
                  requestFavorites={async (change) => {
                    const app = appRef.current;
                    if (!app) return [];
                    const res = await callAppTool(app, 'story_app_card_favorites', change ? { change } : {});
                    const sc = res?.structuredContent as { favoriteIds?: string[] } | undefined;
                    return Array.isArray(sc?.favoriteIds) ? sc.favoriteIds : [];
                  }}
                  loadAvatars={async (ids) => {
                    const app = appRef.current;
                    if (!app || ids.length === 0) return [];
                    const res = await callAppTool(app, 'story_app_card_avatars', { ids });
                    const sc = res?.structuredContent as { avatars?: Array<{ id: string; dataUrl: string }> } | undefined;
                    return Array.isArray(sc?.avatars) ? sc.avatars : [];
                  }}
                />
              )}

              {activeCard && (
                <div className="card-box" style={{ background: 'var(--ink-header)', marginTop: 6 }}>
                  <div className="row">
                    <strong style={{ fontSize: 12 }}>当前卡世界书绑定：{activeCard.name}</strong>
                    <button
                      className={`btn btn-xs ${activeCard.lockLorebooks ? 'btn-primary' : ''}`}
                      onClick={() =>
                        callTool('story_app_set_card_lorebook_lock', {
                          cardId: activeCard.id,
                          lockLorebooks: !activeCard.lockLorebooks,
                          boundLorebookIds: activeCard.boundLorebookIds ?? [],
                        }).then(() =>
                          setStatusMsg(
                            !activeCard.lockLorebooks
                              ? `已锁定「${activeCard.name}」的世界书（不再受全局开关影响）`
                              : `已解除「${activeCard.name}」的世界书锁定（恢复跟随全局）`,
                          ),
                        )
                      }
                    >
                      {activeCard.lockLorebooks ? '🔒 已锁书' : '🔓 锁世界书'}
                    </button>
                  </div>
                  {activeCard.lockLorebooks && (
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 4 }}>
                      {data.lorebooks.length === 0 ? (
                        <div className="muted" style={{ fontSize: 11 }}>暂无外部世界书（仅用内嵌世界书）</div>
                      ) : (
                        data.lorebooks.map((book) => {
                          const checked = (activeCard.boundLorebookIds ?? []).includes(book.id);
                          return (
                            <label key={book.id} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11, cursor: 'pointer' }}>
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={() => {
                                  const cur = activeCard.boundLorebookIds ?? [];
                                  const nextIds = checked ? cur.filter((id) => id !== book.id) : [...cur, book.id];
                                  callTool('story_app_set_card_lorebook_lock', {
                                    cardId: activeCard.id,
                                    lockLorebooks: true,
                                    boundLorebookIds: nextIds,
                                  });
                                }}
                              />
                              <span>{book.name}</span>
                            </label>
                          );
                        })
                      )}
                    </div>
                  )}
                </div>
              )}

              <InlineCardEditor
                app={appRef.current}
                windowConvId={windowConvIdRef.current}
                cardDetail={data.activeCardDetail ?? null}
                onSaved={refreshBootstrap}
                onStatusMsg={setStatusMsg}
              />

              {activeCard && activeCard.regexScripts && activeCard.regexScripts.length > 0 && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <div
                    className="section-header"
                    onClick={() => setShowCardRegexList((v) => !v)}
                  >
                    <span>
                      {showCardRegexList ? '▾' : '▸'} 角色卡正则脚本（{activeCard.name}）
                    </span>
                    <span className="muted">
                      {activeCard.regexScripts.filter((r) => !r.disabled).length}/{activeCard.regexScripts.length}
                    </span>
                  </div>
                  {showCardRegexList && (
                    <div className="st-prompt-list">
                      {activeCard.regexScripts.map((r) => {
                        const modeTag =
                          r.markdownOnly && !r.promptOnly
                            ? '仅显示'
                            : r.promptOnly && !r.markdownOnly
                              ? '仅注入'
                              : '双向';
                        const depthTag =
                          r.minDepth !== null || r.maxDepth !== null
                            ? `深度 ${r.minDepth ?? 0}~${r.maxDepth ?? '∞'}`
                            : '';
                        return (
                          <div
                            key={r.index}
                            className={`st-prompt-row ${r.disabled ? 'disabled' : ''}`}
                          >
                            <div className="st-prompt-left">
                              <span className="st-star">⌘</span>
                              <span className="st-prompt-name" title={r.scriptName}>
                                {r.scriptName}
                              </span>
                              <span className="badge">{modeTag}</span>
                              {depthTag && <span className="badge">{depthTag}</span>}
                            </div>
                            <div className="st-prompt-right">
                              <label className="st-switch">
                                <input
                                  type="checkbox"
                                  checked={!r.disabled}
                                  onChange={(e) =>
                                    callTool('story_app_toggle_card_regex', {
                                      cardId: activeCard.id,
                                      index: r.index,
                                      disabled: !e.target.checked,
                                    })
                                  }
                                />
                                <span className="st-slider" />
                              </label>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {activeCard && activeCard.helperScripts && activeCard.helperScripts.length > 0 && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <div
                    className="section-header"
                    onClick={() => setShowCardHelperList((v) => !v)}
                  >
                    <span>
                      {showCardHelperList ? '▾' : '▸'} 角色卡助手脚本（{activeCard.name}）
                    </span>
                    <span className="muted">
                      {activeCard.helperScripts.filter((s) => s.enabled).length}/{activeCard.helperScripts.length}
                    </span>
                  </div>
                  {showCardHelperList && (
                    <div className="st-prompt-list">
                      {activeCard.helperScripts.map((s) => (
                        <div
                          key={s.index}
                          className={`st-prompt-row ${s.enabled ? '' : 'disabled'}`}
                        >
                          <div className="st-prompt-left">
                            <span className="st-star">⚙</span>
                            <span className="st-prompt-name" title={s.name}>
                              {s.name}
                            </span>
                            <span className="badge">{Math.max(1, Math.round(s.charLength / 1024))} KB</span>
                          </div>
                          <div className="st-prompt-right">
                            <label className="st-switch">
                              <input
                                type="checkbox"
                                checked={s.enabled}
                                onChange={(e) =>
                                  callTool('story_app_toggle_card_helper_script', {
                                    cardId: activeCard.id,
                                    index: s.index,
                                    enabled: e.target.checked,
                                  })
                                }
                              />
                              <span className="st-slider" />
                            </label>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {tab === 'presets' && (
            <div className="card-box">
              <div className="row">
                <strong>社区预设（Prompt Manager）</strong>
                <label className="btn btn-primary">
                  + 导入 JSON
                  <input type="file" accept=".json" hidden onChange={handlePresetUpload} />
                </label>
              </div>
              {data.presets.length > 0 && (
                <div className="row">
                  <select
                    className="input"
                    value={data.config.activePresetId ?? ''}
                    onChange={(e) =>
                      callTool('story_app_update_config', {
                        activePresetId: e.target.value || null,
                      })
                    }
                  >
                    <option value="">（不使用预设，仅角色卡默认拼装）</option>
                    {data.presets.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}（{p.prompts.length} 条 / 正则 {p.regexCount}）
                      </option>
                    ))}
                  </select>
                  {activePreset && (
                    <button
                      className="btn btn-danger"
                      onClick={() => callTool('story_app_delete_asset', { kind: 'preset', id: activePreset.id })}
                    >
                      删
                    </button>
                  )}
                </div>
              )}

              {activePreset && (
                <>
                  <div className="muted">采样参数由 AGY 宿主托管；点击任意条目名称可展开在线编辑正文，下方亦可独立开关正则。</div>

                  {activePreset.regexScripts && activePreset.regexScripts.length > 0 && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                      <div
                        className="section-header"
                        onClick={() => setShowPresetRegexList((v) => !v)}
                      >
                        <span>
                          {showPresetRegexList ? '▾' : '▸'} 预设正则脚本（Regex）
                        </span>
                        <span className="muted">
                          {activePreset.regexScripts.filter((r) => !r.disabled).length}/{activePreset.regexScripts.length}
                        </span>
                      </div>
                      {showPresetRegexList && (
                        <div className="st-prompt-list">
                          {activePreset.regexScripts.map((r) => {
                            const modeTag =
                              r.markdownOnly && !r.promptOnly
                                ? '仅显示'
                                : r.promptOnly && !r.markdownOnly
                                  ? '仅注入'
                                  : '双向';
                            const depthTag =
                              r.minDepth !== null || r.maxDepth !== null
                                ? `深度 ${r.minDepth ?? 0}~${r.maxDepth ?? '∞'}`
                                : '';
                            return (
                              <div
                                key={r.index}
                                className={`st-prompt-row ${r.disabled ? 'disabled' : ''}`}
                              >
                                <div className="st-prompt-left">
                                  <span className="st-star">⌘</span>
                                  <span className="st-prompt-name" title={r.scriptName}>
                                    {r.scriptName}
                                  </span>
                                  <span className="badge">{modeTag}</span>
                                  {depthTag && <span className="badge">{depthTag}</span>}
                                </div>
                                <div className="st-prompt-right">
                                  <label className="st-switch">
                                    <input
                                      type="checkbox"
                                      checked={!r.disabled}
                                      onChange={(e) =>
                                        callTool('story_app_toggle_preset_regex', {
                                          presetId: activePreset.id,
                                          index: r.index,
                                          disabled: !e.target.checked,
                                        })
                                      }
                                    />
                                    <span className="st-slider" />
                                  </label>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  )}

                  {activePreset.helperScripts && activePreset.helperScripts.length > 0 && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                      <div
                        className="section-header"
                        onClick={() => setShowPresetHelperList((v) => !v)}
                      >
                        <span>
                          {showPresetHelperList ? '▾' : '▸'} 预设助手脚本（Helper Scripts）
                        </span>
                        <span className="muted">
                          {activePreset.helperScripts.filter((s) => s.enabled).length}/{activePreset.helperScripts.length}
                        </span>
                      </div>
                      {showPresetHelperList && (
                        <div className="st-prompt-list">
                          {activePreset.helperScripts.map((s) => (
                            <div
                              key={s.index}
                              className={`st-prompt-row ${s.enabled ? '' : 'disabled'}`}
                            >
                              <div className="st-prompt-left">
                                <span className="st-star">⚙</span>
                                <span className="st-prompt-name" title={s.name}>
                                  {s.name}
                                </span>
                                <span className="badge">{Math.max(1, Math.round(s.charLength / 1024))} KB</span>
                              </div>
                              <div className="st-prompt-right">
                                <label className="st-switch">
                                  <input
                                    type="checkbox"
                                    checked={s.enabled}
                                    onChange={(e) =>
                                      callTool('story_app_toggle_preset_helper_script', {
                                        presetId: activePreset.id,
                                        index: s.index,
                                        enabled: e.target.checked,
                                      })
                                    }
                                  />
                                  <span className="st-slider" />
                                </label>
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}

                  <input
                    className="input"
                    placeholder="搜索预设条目名称或 ID..."
                    value={presetSearch}
                    onChange={(e) => setPresetSearch(e.target.value)}
                  />
                  {groupedPresetSections.map((sec) => {
                    const collapsed = Boolean(collapsedSections[sec.id]);
                    const enabledInSec = sec.items.filter((i) => i.enabled).length;
                    return (
                      <div key={sec.id} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                        <div
                          className="section-header"
                          onClick={() =>
                            setCollapsedSections((prev) => ({ ...prev, [sec.id]: !prev[sec.id] }))
                          }
                        >
                          <span>
                            {collapsed ? '▸' : '▾'} {sec.title}
                          </span>
                          <span className="muted">
                            {enabledInSec}/{sec.items.length}
                          </span>
                        </div>
                        {!collapsed && (
                          <div className="st-prompt-list">
                            {sec.items.map((item) => {
                              const estTokens =
                                item.charLength > 0 ? Math.max(1, Math.round(item.charLength / 2.5)) : 0;
                              const isEditingPrompt = editingPromptId === item.identifier;
                              return (
                                <div key={item.identifier}>
                                  <div className={`st-prompt-row ${item.enabled ? '' : 'disabled'}`}>
                                    <div
                                      className="st-prompt-left"
                                      style={{ cursor: item.marker ? 'default' : 'pointer' }}
                                      onClick={async () => {
                                        if (item.marker) return;
                                        if (isEditingPrompt) {
                                          setEditingPromptId(null);
                                          return;
                                        }
                                        const app = appRef.current;
                                        if (!app) return;
                                        const res = await callAppTool(app, 'story_app_get_preset_prompt', {
                                          presetId: activePreset.id,
                                          identifier: item.identifier,
                                        });
                                        const sc = res?.structuredContent as
                                          | { item?: { content: string; role: 'system' | 'user' | 'assistant' } }
                                          | undefined;
                                        if (sc?.item) {
                                          setEditingPromptId(item.identifier);
                                          setEditingPromptName(item.name);
                                          setEditingPromptContent(sc.item.content);
                                          setEditingPromptRole(sc.item.role);
                                        }
                                      }}
                                    >
                                      <span className="st-star">{item.marker ? '▤' : '✳'}</span>
                                      <span className="st-prompt-name" title={item.identifier}>
                                        {item.name}
                                      </span>
                                      {item.marker ? <span className="badge">插槽</span> : null}
                                      {item.role !== 'system' ? <span className="badge">{item.role}</span> : null}
                                    </div>
                                    <div className="st-prompt-right">
                                      <label className="st-switch">
                                        <input
                                          type="checkbox"
                                          checked={item.enabled}
                                          onChange={(e) =>
                                            callTool('story_app_toggle_preset_prompt', {
                                              presetId: activePreset.id,
                                              identifier: item.identifier,
                                              enabled: e.target.checked,
                                            })
                                          }
                                        />
                                        <span className="st-slider" />
                                      </label>
                                      <span className="st-token-num">{estTokens > 0 ? estTokens : '-'}</span>
                                    </div>
                                  </div>
                                  {isEditingPrompt && (
                                    <div className="prompt-inline-editor">
                                      <div className="row" style={{ gap: 6, marginBottom: 4 }}>
                                        <span className="muted" style={{ whiteSpace: 'nowrap' }}>条目名称</span>
                                        <input
                                          className="input"
                                          style={{ flex: 1 }}
                                          value={editingPromptName}
                                          onChange={(e) => setEditingPromptName(e.target.value)}
                                          placeholder="预设条目名称"
                                        />
                                        <span className="muted" style={{ whiteSpace: 'nowrap' }}>角色</span>
                                        <select
                                          className="input"
                                          style={{ width: 100 }}
                                          value={editingPromptRole}
                                          onChange={(e) =>
                                            setEditingPromptRole(
                                              e.target.value as 'system' | 'user' | 'assistant',
                                            )
                                          }
                                        >
                                          <option value="system">system</option>
                                          <option value="user">user</option>
                                          <option value="assistant">assistant</option>
                                        </select>
                                      </div>
                                      <textarea
                                        className="textarea"
                                        style={{ minHeight: 120 }}
                                        value={editingPromptContent}
                                        onChange={(e) => setEditingPromptContent(e.target.value)}
                                      />
                                      <div className="row" style={{ justifyContent: 'flex-end' }}>
                                        <button
                                          className="btn btn-xs"
                                          onClick={() => setEditingPromptId(null)}
                                        >
                                          取消
                                        </button>
                                        <button
                                          className="btn btn-xs btn-primary"
                                          onClick={async () => {
                                            const nextName = editingPromptName.trim() || item.name;
                                            const ok = await callTool('story_app_edit_preset_prompt', {
                                              presetId: activePreset.id,
                                              identifier: item.identifier,
                                              name: nextName,
                                              content: editingPromptContent,
                                              role: editingPromptRole,
                                            });
                                            if (ok) {
                                              setEditingPromptId(null);
                                              setStatusMsg(`已保存预设条目「${nextName}」`);
                                            }
                                          }}
                                        >
                                          保存条目
                                        </button>
                                      </div>
                                    </div>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </>
              )}
              <GlobalHelperManager
                scripts={data.globalHelperScripts ?? []}
                busy={false}
                onImport={async (file) => {
                  try {
                    const text = await file.text();
                    const prepared = prepareGlobalHelperImport(text, file.name);
                    await callTool('story_app_import_helper_script', {
                      jsonText: prepared,
                      filename: file.name,
                      mode: 'merge',
                    });
                    setStatusMsg(`已导入全局助手脚本：${file.name}（默认关闭，请手动开启）`);
                    return true;
                  } catch (err) {
                    setStatusMsg(`导入全局助手失败：${err instanceof Error ? err.message : String(err)}`);
                    return false;
                  }
                }}
                onToggle={(script, enabled) => {
                  callTool('story_app_toggle_global_helper', {
                    id: script.id,
                    index: script.index,
                    enabled,
                  });
                }}
                onDelete={(script) => {
                  callTool('story_app_delete_global_helper', {
                    id: script.id,
                    index: script.index,
                  });
                }}
              />
            </div>
          )}

          {tab === 'lorebooks' && (
            <div className="card-box">
              <div className="row">
                <strong>世界书（World Info）</strong>
                <label className="btn btn-primary">
                  + 导入 JSON
                  <input type="file" accept=".json" hidden onChange={handleLorebookUpload} />
                </label>
              </div>
              <div className="row">
                <span className="muted">AGY 冷却去重窗口（轮）</span>
                <input
                  type="number"
                  className="input"
                  style={{ width: 80 }}
                  min={0}
                  max={100}
                  value={data.config.cooldownTurns}
                  onChange={(e) =>
                    callTool('story_app_update_config', {
                      cooldownTurns: Math.max(0, Number(e.target.value) || 0),
                    })
                  }
                />
              </div>
              {activeCard && activeCard.hasEmbeddedLorebook && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <div className="section-header" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
                    <span
                      style={{ cursor: 'pointer', flex: 1 }}
                      onClick={() => setShowEmbeddedLore((v) => !v)}
                    >
                      {showEmbeddedLore ? '▾' : '▸'} 角色卡自带世界书：{activeCard.embeddedLorebookName || activeCard.name}
                    </span>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <button
                        className="btn btn-xs btn-primary"
                        onClick={() => {
                          setShowEmbeddedLore(true);
                          void openLorebookEditor(
                            'embedded',
                            activeCard.id,
                            activeCard.embeddedLorebookName || activeCard.name,
                            '__new__',
                          );
                        }}
                      >
                        + 新增词条
                      </button>
                      <span className="muted">
                        {(activeCard.embeddedLorebookEntries ?? []).filter((e) => e.enabled).length}/{activeCard.embeddedLorebookCount}
                      </span>
                    </div>
                  </div>
                  {showEmbeddedLore && (
                    <div className="st-prompt-list">
                      {loreEditorTarget?.source === 'embedded' &&
                        loreEditorTarget.id === activeCard.id &&
                        editingLoreUid === '__new__' && (
                          <div
                            style={{
                              padding: 8,
                              borderRadius: 6,
                              border: '1px solid rgba(99,102,241,0.45)',
                              background: 'rgba(30,41,59,0.9)',
                              display: 'flex',
                              flexDirection: 'column',
                              gap: 6,
                              marginBottom: 4,
                            }}
                          >
                            <div style={{ fontSize: 11.5, fontWeight: 600 }}>新建内嵌词条</div>
                            <input
                              className="input"
                              style={{ fontSize: 12, padding: '4px 8px' }}
                              placeholder="词条标题 / 注释（comment）"
                              value={loreDraft.comment}
                              onChange={(e) => setLoreDraft((d) => ({ ...d, comment: e.target.value }))}
                            />
                            <input
                              className="input"
                              style={{ fontSize: 11.5, padding: '4px 8px' }}
                              placeholder="触发关键词（逗号分隔；蓝灯常驻可留空）"
                              value={loreDraft.keysText}
                              onChange={(e) => setLoreDraft((d) => ({ ...d, keysText: e.target.value }))}
                            />
                            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', fontSize: 11 }}>
                              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                                <input
                                  type="checkbox"
                                  checked={loreDraft.constant}
                                  onChange={(e) => setLoreDraft((d) => ({ ...d, constant: e.target.checked }))}
                                />
                                📌 常驻（蓝灯）
                              </label>
                              <select
                                className="input"
                                style={{ fontSize: 11, padding: '2px 6px', height: 24, width: 'auto' }}
                                value={loreDraft.position}
                                onChange={(e) =>
                                  setLoreDraft((d) => ({
                                    ...d,
                                    position: e.target.value as 'before_char' | 'after_char' | 'in_chat',
                                  }))
                                }
                              >
                                <option value="before_char">角色前</option>
                                <option value="after_char">角色后</option>
                                <option value="in_chat">对话内</option>
                              </select>
                              {loreDraft.position === 'in_chat' && (
                                <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                                  深度
                                  <input
                                    type="number"
                                    className="input"
                                    style={{ width: 52, padding: '2px 4px', fontSize: 11 }}
                                    value={loreDraft.depth}
                                    onChange={(e) =>
                                      setLoreDraft((d) => ({ ...d, depth: Math.max(0, Number(e.target.value) || 0) }))
                                    }
                                  />
                                </label>
                              )}
                              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                                排序
                                <input
                                  type="number"
                                  className="input"
                                  style={{ width: 58, padding: '2px 4px', fontSize: 11 }}
                                  value={loreDraft.order}
                                  onChange={(e) =>
                                    setLoreDraft((d) => ({ ...d, order: Math.max(0, Number(e.target.value) || 0) }))
                                  }
                                />
                              </label>
                            </div>
                            <textarea
                              className="textarea"
                              style={{ minHeight: 120, fontSize: 12, lineHeight: 1.55 }}
                              placeholder="词条正文内容…"
                              value={loreDraft.content}
                              onChange={(e) => setLoreDraft((d) => ({ ...d, content: e.target.value }))}
                            />
                            <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end' }}>
                              <button className="btn btn-xs" onClick={() => setEditingLoreUid(null)}>
                                取消
                              </button>
                              <button className="btn btn-xs btn-primary" onClick={() => void saveLoreEntryDraft()}>
                                💾 保存
                              </button>
                            </div>
                          </div>
                        )}
                      {(activeCard.embeddedLorebookEntries ?? []).map((entry) => {
                        const isExpanded =
                          loreEditorTarget?.source === 'embedded' &&
                          loreEditorTarget.id === activeCard.id &&
                          editingLoreUid === entry.uid;
                        return (
                          <div key={entry.uid} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                            <div className={`st-prompt-row ${entry.enabled ? '' : 'disabled'}`}>
                              <div
                                className="st-prompt-left"
                                style={{ cursor: 'pointer', flex: 1, minWidth: 0 }}
                                title="点击原地展开编辑该词条"
                                onClick={() =>
                                  void openLorebookEditor(
                                    'embedded',
                                    activeCard.id,
                                    activeCard.embeddedLorebookName || activeCard.name,
                                    entry.uid,
                                  )
                                }
                              >
                                <span className="st-star">{isExpanded ? '▾' : entry.constant ? '📌' : '🔑'}</span>
                                <div style={{ minWidth: 0 }}>
                                  <div className="st-prompt-name" title={entry.comment}>
                                    {entry.comment || `词条 #${entry.uid}`}
                                  </div>
                                  <div className="muted" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                    {entry.constant
                                      ? '常驻词条（点击展开编辑）'
                                      : `关键词：${entry.keys.slice(0, 4).join('、') || '无'}（点击展开编辑）`}
                                  </div>
                                </div>
                              </div>
                              <div className="st-prompt-right">
                                <label className="st-switch">
                                  <input
                                    type="checkbox"
                                    checked={entry.enabled}
                                    onChange={(e) =>
                                      callTool('story_app_toggle_card_lore_entry', {
                                        cardId: activeCard.id,
                                        uid: entry.uid,
                                        enabled: e.target.checked,
                                      })
                                    }
                                  />
                                  <span className="st-slider" />
                                </label>
                              </div>
                            </div>
                            {isExpanded && (
                              <div
                                style={{
                                  padding: 8,
                                  borderRadius: 6,
                                  border: '1px solid rgba(99,102,241,0.45)',
                                  background: 'rgba(30,41,59,0.9)',
                                  display: 'flex',
                                  flexDirection: 'column',
                                  gap: 6,
                                }}
                              >
                                <input
                                  className="input"
                                  style={{ fontSize: 12, padding: '4px 8px' }}
                                  placeholder="词条标题 / 注释（comment）"
                                  value={loreDraft.comment}
                                  onChange={(e) => setLoreDraft((d) => ({ ...d, comment: e.target.value }))}
                                />
                                <input
                                  className="input"
                                  style={{ fontSize: 11.5, padding: '4px 8px' }}
                                  placeholder="触发关键词（逗号分隔；蓝灯常驻可留空）"
                                  value={loreDraft.keysText}
                                  onChange={(e) => setLoreDraft((d) => ({ ...d, keysText: e.target.value }))}
                                />
                                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', fontSize: 11 }}>
                                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                                    <input
                                      type="checkbox"
                                      checked={loreDraft.constant}
                                      onChange={(e) => setLoreDraft((d) => ({ ...d, constant: e.target.checked }))}
                                    />
                                    📌 常驻（蓝灯）
                                  </label>
                                  <select
                                    className="input"
                                    style={{ fontSize: 11, padding: '2px 6px', height: 24, width: 'auto' }}
                                    value={loreDraft.position}
                                    onChange={(e) =>
                                      setLoreDraft((d) => ({
                                        ...d,
                                        position: e.target.value as 'before_char' | 'after_char' | 'in_chat',
                                      }))
                                    }
                                  >
                                    <option value="before_char">角色前</option>
                                    <option value="after_char">角色后</option>
                                    <option value="in_chat">对话内</option>
                                  </select>
                                  {loreDraft.position === 'in_chat' && (
                                    <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                                      深度
                                      <input
                                        type="number"
                                        className="input"
                                        style={{ width: 52, padding: '2px 4px', fontSize: 11 }}
                                        value={loreDraft.depth}
                                        onChange={(e) =>
                                          setLoreDraft((d) => ({ ...d, depth: Math.max(0, Number(e.target.value) || 0) }))
                                        }
                                      />
                                    </label>
                                  )}
                                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                                    排序
                                    <input
                                      type="number"
                                      className="input"
                                      style={{ width: 58, padding: '2px 4px', fontSize: 11 }}
                                      value={loreDraft.order}
                                      onChange={(e) =>
                                        setLoreDraft((d) => ({ ...d, order: Math.max(0, Number(e.target.value) || 0) }))
                                      }
                                    />
                                  </label>
                                </div>
                                <textarea
                                  className="textarea"
                                  style={{ minHeight: 130, fontSize: 12, lineHeight: 1.55 }}
                                  placeholder="词条正文内容…"
                                  value={loreDraft.content}
                                  onChange={(e) => setLoreDraft((d) => ({ ...d, content: e.target.value }))}
                                />
                                <div style={{ display: 'flex', gap: 6, justifyContent: 'space-between' }}>
                                  <button
                                    className="btn btn-xs btn-danger"
                                    onClick={() => void deleteLoreEntryByUid(entry.uid)}
                                  >
                                    删除词条
                                  </button>
                                  <div style={{ display: 'flex', gap: 6 }}>
                                    <button className="btn btn-xs" onClick={() => setEditingLoreUid(null)}>
                                      收起
                                    </button>
                                    <button className="btn btn-xs btn-primary" onClick={() => void saveLoreEntryDraft()}>
                                      💾 保存
                                    </button>
                                  </div>
                                </div>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {data.lorebooks.length === 0 && !activeCard?.hasEmbeddedLorebook && (
                <div className="muted">暂未导入外部世界书（角色卡内嵌的 character_book 会自动生效）。</div>
              )}
              {data.lorebooks.map((book) => {
                const active = data.config.activeLorebookIds.includes(book.id);
                const isBookExpanded =
                  loreEditorTarget?.source === 'external' && loreEditorTarget.id === book.id;
                return (
                  <div key={book.id} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    <div className={`st-prompt-row ${active ? '' : 'disabled'}`}>
                      <div
                        className="st-prompt-left"
                        style={{ cursor: 'pointer', flex: 1, minWidth: 0 }}
                        title="点击展开该世界书的词条列表"
                        onClick={() => {
                          if (isBookExpanded) {
                            setLoreEditorTarget(null);
                            setEditingLoreUid(null);
                          } else {
                            void openLorebookEditor('external', book.id, book.name);
                          }
                        }}
                      >
                        <span className="st-star">{isBookExpanded ? '▾' : '▸'}</span>
                        <div>
                          <div className="st-prompt-name">📖 {book.name}</div>
                          <div className="muted">
                            共 {book.entryCount} 条 · 常驻 {book.constantCount} 条 · 深度 {book.scanDepth}（点击展开编辑）
                          </div>
                        </div>
                      </div>
                      <div className="st-prompt-right">
                        <label className="st-switch">
                          <input
                            type="checkbox"
                            checked={active}
                            onChange={(e) => {
                              const next = e.target.checked
                                ? [...data.config.activeLorebookIds, book.id]
                                : data.config.activeLorebookIds.filter((x) => x !== book.id);
                              callTool('story_app_update_config', { activeLorebookIds: next });
                            }}
                          />
                          <span className="st-slider" />
                        </label>
                        <button
                          className="btn btn-danger"
                          onClick={() => callTool('story_app_delete_asset', { kind: 'lorebook', id: book.id })}
                        >
                          删
                        </button>
                      </div>
                    </div>

                    {isBookExpanded && (
                      <div
                        style={{
                          padding: 8,
                          borderRadius: 8,
                          border: '1px solid rgba(99,102,241,0.35)',
                          background: 'rgba(15,23,42,0.55)',
                          display: 'flex',
                          flexDirection: 'column',
                          gap: 6,
                        }}
                      >
                        <div className="row" style={{ gap: 6 }}>
                          <input
                            className="input"
                            style={{ fontSize: 11.5, padding: '4px 8px', flex: 1 }}
                            placeholder="搜索词条标题、关键词或内容…"
                            value={loreEditorSearch}
                            onChange={(e) => setLoreEditorSearch(e.target.value)}
                          />
                          <button
                            className="btn btn-xs btn-primary"
                            onClick={() => {
                              setEditingLoreUid('__new__');
                              setLoreDraft({
                                comment: '',
                                keysText: '',
                                content: '',
                                constant: false,
                                enabled: true,
                                position: 'after_char',
                                depth: 4,
                                order: 100,
                              });
                            }}
                          >
                            + 新增词条
                          </button>
                        </div>

                        {editingLoreUid === '__new__' && (
                          <div
                            style={{
                              padding: 8,
                              borderRadius: 6,
                              border: '1px solid rgba(99,102,241,0.45)',
                              background: 'rgba(30,41,59,0.9)',
                              display: 'flex',
                              flexDirection: 'column',
                              gap: 6,
                            }}
                          >
                            <div style={{ fontSize: 11.5, fontWeight: 600 }}>新建词条</div>
                            <input
                              className="input"
                              style={{ fontSize: 12, padding: '4px 8px' }}
                              placeholder="词条标题 / 注释（comment）"
                              value={loreDraft.comment}
                              onChange={(e) => setLoreDraft((d) => ({ ...d, comment: e.target.value }))}
                            />
                            <input
                              className="input"
                              style={{ fontSize: 11.5, padding: '4px 8px' }}
                              placeholder="触发关键词（逗号分隔；蓝灯常驻可留空）"
                              value={loreDraft.keysText}
                              onChange={(e) => setLoreDraft((d) => ({ ...d, keysText: e.target.value }))}
                            />
                            <textarea
                              className="textarea"
                              style={{ minHeight: 120, fontSize: 12, lineHeight: 1.55 }}
                              placeholder="词条正文内容…"
                              value={loreDraft.content}
                              onChange={(e) => setLoreDraft((d) => ({ ...d, content: e.target.value }))}
                            />
                            <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end' }}>
                              <button className="btn btn-xs" onClick={() => setEditingLoreUid(null)}>
                                取消
                              </button>
                              <button className="btn btn-xs btn-primary" onClick={() => void saveLoreEntryDraft()}>
                                💾 保存
                              </button>
                            </div>
                          </div>
                        )}

                        <div style={{ maxHeight: 340, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 4 }}>
                          {loreEditorEntries
                            .filter((entry) => {
                              const q = loreEditorSearch.trim().toLowerCase();
                              if (!q) return true;
                              return (
                                (entry.comment || '').toLowerCase().includes(q) ||
                                (entry.keys || []).join(',').toLowerCase().includes(q) ||
                                (entry.content || '').toLowerCase().includes(q)
                              );
                            })
                            .map((entry) => {
                              const isEntryOpen = editingLoreUid === entry.uid;
                              return (
                                <div key={entry.uid} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                                  <div
                                    className={`st-prompt-row ${entry.enabled ? '' : 'disabled'}`}
                                    style={{ padding: '5px 8px', cursor: 'pointer' }}
                                    onClick={() => {
                                      if (isEntryOpen) {
                                        setEditingLoreUid(null);
                                      } else {
                                        setEditingLoreUid(entry.uid);
                                        setLoreDraft({
                                          comment: entry.comment || '',
                                          keysText: (entry.keys ?? []).join('，'),
                                          content: entry.content || '',
                                          constant: Boolean(entry.constant),
                                          enabled: Boolean(entry.enabled),
                                          position: entry.position || 'after_char',
                                          depth: entry.depth ?? 4,
                                          order: entry.order ?? 100,
                                        });
                                      }
                                    }}
                                  >
                                    <div className="st-prompt-left" style={{ minWidth: 0 }}>
                                      <span className="st-star">{isEntryOpen ? '▾' : entry.constant ? '📌' : '🔑'}</span>
                                      <div style={{ minWidth: 0 }}>
                                        <div className="st-prompt-name" title={entry.comment}>
                                          {entry.comment || `词条 #${entry.uid}`}
                                        </div>
                                        <div className="muted" style={{ fontSize: 10.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                          {entry.constant ? '常驻' : `关键词：${(entry.keys ?? []).slice(0, 4).join('、') || '无'}`}
                                          {' · '}
                                          {(entry.content ?? '').length}字
                                        </div>
                                      </div>
                                    </div>
                                  </div>
                                  {isEntryOpen && (
                                    <div
                                      style={{
                                        padding: 8,
                                        borderRadius: 6,
                                        border: '1px solid rgba(99,102,241,0.45)',
                                        background: 'rgba(30,41,59,0.9)',
                                        display: 'flex',
                                        flexDirection: 'column',
                                        gap: 6,
                                      }}
                                    >
                                      <input
                                        className="input"
                                        style={{ fontSize: 12, padding: '4px 8px' }}
                                        placeholder="词条标题 / 注释（comment）"
                                        value={loreDraft.comment}
                                        onChange={(e) => setLoreDraft((d) => ({ ...d, comment: e.target.value }))}
                                      />
                                      <input
                                        className="input"
                                        style={{ fontSize: 11.5, padding: '4px 8px' }}
                                        placeholder="触发关键词（逗号分隔；蓝灯常驻可留空）"
                                        value={loreDraft.keysText}
                                        onChange={(e) => setLoreDraft((d) => ({ ...d, keysText: e.target.value }))}
                                      />
                                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', fontSize: 11 }}>
                                        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                                          <input
                                            type="checkbox"
                                            checked={loreDraft.constant}
                                            onChange={(e) => setLoreDraft((d) => ({ ...d, constant: e.target.checked }))}
                                          />
                                          📌 常驻（蓝灯）
                                        </label>
                                        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                                          <input
                                            type="checkbox"
                                            checked={loreDraft.enabled}
                                            onChange={(e) => setLoreDraft((d) => ({ ...d, enabled: e.target.checked }))}
                                          />
                                          启用
                                        </label>
                                        <select
                                          className="input"
                                          style={{ fontSize: 11, padding: '2px 6px', height: 24, width: 'auto' }}
                                          value={loreDraft.position}
                                          onChange={(e) =>
                                            setLoreDraft((d) => ({
                                              ...d,
                                              position: e.target.value as 'before_char' | 'after_char' | 'in_chat',
                                            }))
                                          }
                                        >
                                          <option value="before_char">角色前</option>
                                          <option value="after_char">角色后</option>
                                          <option value="in_chat">对话内</option>
                                        </select>
                                        {loreDraft.position === 'in_chat' && (
                                          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                                            深度
                                            <input
                                              type="number"
                                              className="input"
                                              style={{ width: 52, padding: '2px 4px', fontSize: 11 }}
                                              value={loreDraft.depth}
                                              onChange={(e) =>
                                                setLoreDraft((d) => ({ ...d, depth: Math.max(0, Number(e.target.value) || 0) }))
                                              }
                                            />
                                          </label>
                                        )}
                                        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                                          排序
                                          <input
                                            type="number"
                                            className="input"
                                            style={{ width: 58, padding: '2px 4px', fontSize: 11 }}
                                            value={loreDraft.order}
                                            onChange={(e) =>
                                              setLoreDraft((d) => ({ ...d, order: Math.max(0, Number(e.target.value) || 0) }))
                                            }
                                          />
                                        </label>
                                      </div>
                                      <textarea
                                        className="textarea"
                                        style={{ minHeight: 130, fontSize: 12, lineHeight: 1.55 }}
                                        placeholder="词条正文内容…"
                                        value={loreDraft.content}
                                        onChange={(e) => setLoreDraft((d) => ({ ...d, content: e.target.value }))}
                                      />
                                      <div style={{ display: 'flex', gap: 6, justifyContent: 'space-between' }}>
                                        <button
                                          className="btn btn-xs btn-danger"
                                          onClick={() => void deleteLoreEntryByUid(entry.uid)}
                                        >
                                          删除词条
                                        </button>
                                        <div style={{ display: 'flex', gap: 6 }}>
                                          <button className="btn btn-xs" onClick={() => setEditingLoreUid(null)}>
                                            收起
                                          </button>
                                          <button className="btn btn-xs btn-primary" onClick={() => void saveLoreEntryDraft()}>
                                            💾 保存
                                          </button>
                                        </div>
                                      </div>
                                    </div>
                                  )}
                                </div>
                              );
                            })}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {tab === 'memory' && (() => {
            const memCfg = resolveMemoryPluginConfig(data.config.memoryPlugin);
            const turns = data.storyTurns ?? [];
            const split = splitTurnsByRecentFloors(turns, memCfg.recentFullFloors);
            const summarizedIds = new Set(split.summarizedTurns.map((t) => t.turnId));
            const summarizedWithText = turns.filter((t) => Boolean(t.memorySummary?.trim())).length;

            const patchMemory = (patch: Partial<MemoryPluginConfig>, msg?: string) =>
              callTool('story_app_update_config', { memoryPlugin: patch }).then(() => {
                if (msg) setStatusMsg(msg);
              });

            const updateTableDbConfig = async (payload: Record<string, unknown>) => {
              const app = appRef.current;
              if (!app) return;
              const res = await callAppTool(app, 'story_app_update_table_db_config', payload);
              const sc = res?.structuredContent as
                | { tableDbStatus?: TableDatabaseStatusSummary; analyzerStatus?: AnalyzerStatusSummary }
                | undefined;
              if (sc?.tableDbStatus || sc?.analyzerStatus) {
                setData((prev) =>
                  prev
                    ? {
                        ...prev,
                        ...(sc.tableDbStatus ? { tableDbStatus: sc.tableDbStatus } : {}),
                        ...(sc.analyzerStatus ? { analyzerStatus: sc.analyzerStatus } : {}),
                      }
                    : prev,
                );
              }
              setStatusMsg(res?.isError ? '记忆表格配置保存失败' : '记忆表格配置已保存');
            };

            return (
              <>
                <div className="card-box" style={{ padding: '6px 8px' }}>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                    <button
                      className={`btn btn-xs ${memorySubTab === 'chronicle_spine' ? 'btn-primary' : ''}`}
                      onClick={() => setMemorySubTab('chronicle_spine')}
                    >
                      📜 主支线总账{data.chronicleSpine?.storyChronicle || data.chronicleSpine?.pinnedMainGoal ? ' ●' : ''}
                    </button>
                    <button
                      className={`btn btn-xs ${memorySubTab === 'summary' ? 'btn-primary' : ''}`}
                      onClick={() => setMemorySubTab('summary')}
                    >
                      🪟 滑动窗口小总结{memCfg.enabled ? ' ●' : ''}
                    </button>
                    <button
                      className={`btn btn-xs ${memorySubTab === 'table_db' ? 'btn-primary' : ''}`}
                      onClick={() => setMemorySubTab('table_db')}
                    >
                      📊 结构化记忆表格{data.tableDbStatus?.config?.enabled ? ' ●' : ''}
                    </button>
                    <button
                      className={`btn btn-xs ${memorySubTab === 'plot_planner' ? 'btn-primary' : ''}`}
                      onClick={() => setMemorySubTab('plot_planner')}
                    >
                      🎬 定时剧情导演{data.tableDbStatus?.plotPlanner?.enabled ? ' ●' : ''}
                    </button>
                    <button
                      className={`btn btn-xs ${memorySubTab === 'analyzer' ? 'btn-primary' : ''}`}
                      onClick={() => setMemorySubTab('analyzer')}
                    >
                      🔍 周期归档分析{data.analyzerStatus?.config?.enabled ? ' ●' : ''}
                    </button>
                  </div>
                </div>

                {memorySubTab === 'chronicle_spine' && (
                  <ChronicleSpinePanel
                    spine={data.chronicleSpine}
                    disabled={Boolean(pendingSend) || rollingBack}
                    onSave={async (patch) => {
                      const ok = await callTool('story_app_save_chronicle_spine', patch);
                      if (ok) {
                        setStatusMsg('📜 已保存主支线锁定锚点与【事件及时间线】/【成长线】总账');
                      }
                    }}
                  />
                )}

                {(memorySubTab === 'table_db' || memorySubTab === 'plot_planner') && (
                  <TableDatabaseSettings
                    mode={memorySubTab}
                    status={data.tableDbStatus}
                    onSaveConfig={updateTableDbConfig}
                    onRunFill={async (targetSheetKeys) => {
                      if (pendingSend) {
                        setStatusMsg('当前正在落笔生成正文，请等本轮完成后再手动触发填表');
                        return;
                      }
                      const app = appRef.current;
                      if (!app) return;
                      const res = await callAppTool(app, 'story_app_run_table_db', {
                        ...(targetSheetKeys ? { targetSheetKeys } : {}),
                      });
                      const sc = res?.structuredContent as
                        | { result?: { summary?: string }; tableDbStatus?: TableDatabaseStatusSummary }
                        | undefined;
                      if (sc?.tableDbStatus) {
                        setData((prev) => (prev ? { ...prev, tableDbStatus: sc.tableDbStatus } : prev));
                      }
                      setStatusMsg(sc?.result?.summary || '记忆表格更新已触发');
                    }}
                    onMutateRow={async (payload) => {
                      const app = appRef.current;
                      if (!app) return;
                      const res = await callAppTool(app, 'story_app_mutate_table_db_row', payload);
                      const sc = res?.structuredContent as
                        | { result?: { message?: string }; tableDbStatus?: TableDatabaseStatusSummary }
                        | undefined;
                      if (sc?.tableDbStatus) {
                        setData((prev) => (prev ? { ...prev, tableDbStatus: sc.tableDbStatus } : prev));
                      }
                      if (sc?.result?.message) setStatusMsg(sc.result.message);
                    }}
                    onImportTemplate={async (payload) => {
                      const app = appRef.current;
                      if (!app) return false;
                      const res = await callAppTool(app, 'story_app_import_table_db_template', payload);
                      const sc = res?.structuredContent as
                        | { result?: { ok?: boolean; error?: string }; tableDbStatus?: TableDatabaseStatusSummary }
                        | undefined;
                      if (sc?.tableDbStatus) {
                        setData((prev) => (prev ? { ...prev, tableDbStatus: sc.tableDbStatus } : prev));
                      }
                      setStatusMsg(sc?.result?.ok ? '模板已导入' : (sc?.result?.error || '模板导入失败'));
                      return Boolean(sc?.result?.ok);
                    }}
                    onExportTemplate={async (includeDataRows) => {
                      const app = appRef.current;
                      if (!app) return null;
                      const res = await callAppTool(app, 'story_app_export_table_db_template', { includeDataRows });
                      const sc = res?.structuredContent as { json?: string } | undefined;
                      return sc?.json ?? null;
                    }}
                    onRefresh={async () => {
                      const app = appRef.current;
                      if (!app) return;
                      const res = await callAppTool(app, 'story_app_get_table_db_status', {});
                      const sc = res?.structuredContent as { tableDbStatus?: TableDatabaseStatusSummary } | undefined;
                      if (sc?.tableDbStatus) {
                        setData((prev) => (prev ? { ...prev, tableDbStatus: sc.tableDbStatus } : prev));
                      }
                    }}
                  />
                )}

                {memorySubTab === 'analyzer' && (
                  <PeriodicAnalyzerSettings
                    status={data.analyzerStatus}
                    onSaveConfig={async (payload) => {
                      const app = appRef.current;
                      if (!app) return;
                      const res = await callAppTool(app, 'story_app_update_analyzer_config', payload);
                      const sc = res?.structuredContent as
                        | { analyzerStatus?: AnalyzerStatusSummary; tableDbStatus?: TableDatabaseStatusSummary }
                        | undefined;
                      if (sc?.analyzerStatus || sc?.tableDbStatus) {
                        setData((prev) =>
                          prev
                            ? {
                                ...prev,
                                ...(sc.analyzerStatus ? { analyzerStatus: sc.analyzerStatus } : {}),
                                ...(sc.tableDbStatus ? { tableDbStatus: sc.tableDbStatus } : {}),
                              }
                            : prev,
                        );
                      }
                      setStatusMsg(res?.isError ? '周期分析配置保存失败' : '周期分析配置已保存');
                    }}
                    onRunTasks={async (params) => {
                      const app = appRef.current;
                      if (!app) return;
                      const res = await callAppTool(app, 'story_app_run_analyzer', params);
                      const sc = res?.structuredContent as
                        | { result?: { summary?: string }; analyzerStatus?: AnalyzerStatusSummary }
                        | undefined;
                      if (sc?.analyzerStatus) {
                        setData((prev) => (prev ? { ...prev, analyzerStatus: sc.analyzerStatus } : prev));
                      }
                      setStatusMsg(sc?.result?.summary || '周期分析已触发');
                    }}
                    onRollback={async () => {
                      const app = appRef.current;
                      if (!app) return;
                      const res = await callAppTool(app, 'story_app_rollback_analyzer', {});
                      const sc = res?.structuredContent as { analyzerStatus?: AnalyzerStatusSummary } | undefined;
                      if (sc?.analyzerStatus) {
                        setData((prev) => (prev ? { ...prev, analyzerStatus: sc.analyzerStatus } : prev));
                      }
                      setStatusMsg('已回滚上次周期分析快照');
                    }}
                    onFetchModels={async (params) => {
                      const app = appRef.current;
                      if (!app) return [];
                      const res = await callAppTool(app, 'story_app_fetch_analyzer_models', params);
                      const sc = res?.structuredContent as { models?: string[] } | undefined;
                      return Array.isArray(sc?.models) ? sc.models : [];
                    }}
                    onUpdateEntry={async (params) => {
                      const app = appRef.current;
                      if (!app) return;
                      const res = await callAppTool(app, 'story_app_update_analyzer_entry', params);
                      const sc = res?.structuredContent as { analyzerStatus?: AnalyzerStatusSummary } | undefined;
                      if (sc?.analyzerStatus) {
                        setData((prev) => (prev ? { ...prev, analyzerStatus: sc.analyzerStatus } : prev));
                      }
                    }}
                    onRefresh={async () => {
                      const app = appRef.current;
                      if (!app) return;
                      const res = await callAppTool(app, 'story_app_get_analyzer_status', {});
                      const sc = res?.structuredContent as { analyzerStatus?: AnalyzerStatusSummary } | undefined;
                      if (sc?.analyzerStatus) {
                        setData((prev) => (prev ? { ...prev, analyzerStatus: sc.analyzerStatus } : prev));
                      }
                    }}
                    onEnableTableDb={async () => {
                      await updateTableDbConfig({ tableDatabase: { enabled: true } });
                      setMemorySubTab('table_db');
                    }}
                  />
                )}

                {memorySubTab === 'summary' && (
                <>
                <div className="card-box">
                  <div className="row" style={{ alignItems: 'center' }}>
                    <div>
                      <strong>🧠 记忆插件（滑动窗口 + 逐楼小总结）</strong>
                      <div className="muted" style={{ marginTop: 2 }}>
                        {memCfg.usePresetSummary
                          ? `开启后直接复用当前预设输出的小总结（如 <summary> 场记卡），不再要求额外输出 <memory_summary>；仅最新 ${memCfg.recentFullFloors} 楼喂完整正文。`
                          : `开启后，每轮正文末尾要求模型附带约 ${memCfg.summaryLengthHint} 字 <memory_summary>；发送上下文时仅最新 ${memCfg.recentFullFloors} 楼喂完整正文，更早楼层全部只喂小总结。`}
                      </div>
                    </div>
                    <button
                      className={`btn ${memCfg.enabled ? 'btn-primary' : ''}`}
                      onClick={() =>
                        patchMemory(
                          { enabled: !memCfg.enabled },
                          !memCfg.enabled ? '记忆插件已开启' : '记忆插件已关闭（恢复全量历史）',
                        )
                      }
                    >
                      {memCfg.enabled ? '● 总开关：已开启' : '○ 总开关：已关闭'}
                    </button>
                  </div>

                  <label
                    className="row"
                    style={{ alignItems: 'center', justifyContent: 'flex-start', gap: 8, marginTop: 8, cursor: 'pointer', fontSize: 12 }}
                  >
                    <input
                      type="checkbox"
                      checked={Boolean(memCfg.usePresetSummary)}
                      onChange={(e) =>
                        patchMemory(
                          { usePresetSummary: e.target.checked },
                          e.target.checked
                            ? '已开启「复用预设小总结」：将直接使用预设自带的 <summary> 场记卡'
                            : '已切换回内置 <memory_summary> 总结契约',
                        )
                      }
                    />
                    <span>
                      <strong>直接复用预设自带小总结</strong>
                      <span className="muted">（如小猫之神预设已自带 <code>&lt;summary&gt;</code> 场记卡时勾选，省 Token 零重复）</span>
                    </span>
                  </label>

                  <div className="mem-stats-bar">
                    <span>
                      当前存档：<strong>{split.totalFloors}</strong> 楼（{turns.length} 轮）
                    </span>
                    <span>
                      全量正文窗口：<strong>{memCfg.enabled ? split.fullFloorCount : split.totalFloors}</strong> 楼
                    </span>
                    <span>
                      摘要压缩：<strong>{memCfg.enabled ? split.summarizedFloorCount : 0}</strong> 楼
                    </span>
                    <span>
                      已有小总结：<strong>{summarizedWithText}/{turns.length}</strong> 轮
                    </span>
                  </div>
                </div>

                <div className="card-box">
                  <div className="row" style={{ alignItems: 'center', marginBottom: 8 }}>
                    <div>
                      <strong>完整正文保留楼层数</strong>
                      <div className="muted">
                        玩家输入与 AI 正文各算 1 楼（例如 10 楼 = 最近 5 轮完整对话）
                      </div>
                    </div>
                    <div className="row-actions" style={{ alignItems: 'center', gap: 6 }}>
                      <input
                        type="number"
                        min={1}
                        max={200}
                        className="input"
                        style={{ width: 72, textAlign: 'center', padding: '4px 6px' }}
                        value={recentFloorsDraft}
                        onChange={(e) => setRecentFloorsDraft(e.target.value)}
                        onBlur={() => {
                          const v = parseInt(recentFloorsDraft, 10);
                          if (Number.isFinite(v)) {
                            const clamped = Math.max(1, Math.min(200, v));
                            setRecentFloorsDraft(String(clamped));
                            if (clamped !== memCfg.recentFullFloors) {
                              patchMemory({ recentFullFloors: clamped }, `完整正文窗口已设为最新 ${clamped} 楼`);
                            }
                          } else {
                            setRecentFloorsDraft(String(memCfg.recentFullFloors));
                          }
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                        }}
                      />
                      <span className="muted">楼</span>
                    </div>
                  </div>
                  <div className="row-actions" style={{ flexWrap: 'wrap', gap: 6, marginBottom: 12 }}>
                    {[6, 7, 8, 10, 12, 16, 20].map((n) => (
                      <button
                        key={n}
                        className={`btn btn-xs ${memCfg.recentFullFloors === n ? 'btn-primary' : ''}`}
                        onClick={() => patchMemory({ recentFullFloors: n }, `完整正文窗口已设为最新 ${n} 楼`)}
                      >
                        {n} 楼
                      </button>
                    ))}
                  </div>

                  <div className="row" style={{ alignItems: 'center', marginBottom: 8, paddingTop: 8, borderTop: '1px solid var(--border)' }}>
                    <div>
                      <strong>小总结目标字数</strong>
                      <div className="muted">提示词中建议模型每轮总结的字数（默认 200 字）</div>
                    </div>
                    <div className="row-actions" style={{ alignItems: 'center', gap: 6 }}>
                      {[120, 200, 300].map((len) => (
                        <button
                          key={len}
                          className={`btn btn-xs ${memCfg.summaryLengthHint === len ? 'btn-primary' : ''}`}
                          onClick={() => patchMemory({ summaryLengthHint: len })}
                        >
                          {len}字
                        </button>
                      ))}
                      <input
                        type="number"
                        min={50}
                        max={800}
                        step={20}
                        className="input"
                        style={{ width: 68, textAlign: 'center', padding: '4px 6px' }}
                        value={summaryLengthDraft}
                        onChange={(e) => setSummaryLengthDraft(e.target.value)}
                        onBlur={() => {
                          const v = parseInt(summaryLengthDraft, 10);
                          if (Number.isFinite(v)) {
                            const clamped = Math.max(50, Math.min(800, v));
                            setSummaryLengthDraft(String(clamped));
                            if (clamped !== memCfg.summaryLengthHint) {
                              patchMemory({ summaryLengthHint: clamped });
                            }
                          } else {
                            setSummaryLengthDraft(String(memCfg.summaryLengthHint));
                          }
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                        }}
                      />
                    </div>
                  </div>

                  <div className="row" style={{ alignItems: 'center', paddingTop: 8, borderTop: '1px solid var(--border)' }}>
                    <div>
                      <strong>正文阅读器内显示方式</strong>
                      <div className="muted">控制每楼末尾 <code>&lt;memory_summary&gt;</code> 在正文区的展示</div>
                    </div>
                    <div className="row-actions" style={{ gap: 6 }}>
                      <button
                        className={`btn btn-xs ${memCfg.summaryDisplayMode !== 'hide' ? 'btn-primary' : ''}`}
                        onClick={() => patchMemory({ summaryDisplayMode: 'fold' })}
                      >
                        折叠小条
                      </button>
                      <button
                        className={`btn btn-xs ${memCfg.summaryDisplayMode === 'hide' ? 'btn-primary' : ''}`}
                        onClick={() => patchMemory({ summaryDisplayMode: 'hide' })}
                      >
                        正文内隐藏
                      </button>
                    </div>
                  </div>

                  <div style={{ marginTop: 10, paddingTop: 10, borderTop: '1px solid var(--border)' }}>
                    <div className="row" style={{ alignItems: 'center', marginBottom: 4 }}>
                      <strong>自定义摘要提示词（可选）</strong>
                      <button
                        className="btn btn-xs btn-primary"
                        onClick={() =>
                          patchMemory({ customPrompt: memoryPromptDraft }, '记忆摘要提示词已保存')
                        }
                      >
                        保存提示词
                      </button>
                    </div>
                    <div className="muted" style={{ marginBottom: 6 }}>
                      留空将使用内置标准中文约束（支持 <code>{'{{length}}'}</code> 占位符引用目标字数）。
                    </div>
                    <textarea
                      className="textarea"
                      style={{ minHeight: 68 }}
                      placeholder="留空则使用内置标准约束：要求模型在每轮末尾输出约 {{length}} 字的 <memory_summary>...</memory_summary> 客观剧情小总结。"
                      value={memoryPromptDraft}
                      onChange={(e) => setMemoryPromptDraft(e.target.value)}
                    />
                  </div>
                </div>

                <div className="card-box">
                  <div className="row" style={{ alignItems: 'center', marginBottom: 8 }}>
                    <strong>📜 逐楼记忆时间线（{turns.length} 轮）</strong>
                    <span className="muted">可手动修改或为历史旧楼补写小总结</span>
                  </div>
                  {turns.length === 0 ? (
                    <div className="muted">当前存档还没有楼层记录，开始演绎后每轮摘要会自动汇总在这里。</div>
                  ) : (
                    <div className="mem-timeline">
                      {turns.map((t) => {
                        const isCompressed = memCfg.enabled && summarizedIds.has(t.turnId);
                        const isEditingMem = editingSummaryTurnId === t.turnId;
                        return (
                          <div key={t.turnId} className="mem-turn-item">
                            <div className="row" style={{ alignItems: 'center', marginBottom: 4 }}>
                              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                                <strong>#{t.index}</strong>
                                <span className={`mem-badge ${isCompressed ? 'compressed' : 'full'}`}>
                                  {isCompressed ? '已摘要压缩' : '全量正文窗口'}
                                </span>
                                {!t.memorySummary?.trim() && (
                                  <span className="mem-badge missing">待补写（自动摘录降级）</span>
                                )}
                              </div>
                              <div className="row-actions" style={{ gap: 4 }}>
                                {isEditingMem ? (
                                  <>
                                    <button
                                      className="btn btn-xs btn-primary"
                                      onClick={async () => {
                                        const ok = await callTool('story_app_edit_turn_summary', {
                                          turnId: t.turnId,
                                          memorySummary: editingSummaryDraft,
                                        });
                                        if (ok) {
                                          setEditingSummaryTurnId(null);
                                          setStatusMsg(`已保存第 #${t.index} 楼记忆摘要`);
                                        }
                                      }}
                                    >
                                      保存
                                    </button>
                                    <button
                                      className="btn btn-xs"
                                      onClick={() => setEditingSummaryTurnId(null)}
                                    >
                                      取消
                                    </button>
                                  </>
                                ) : (
                                  <button
                                    className="btn btn-xs"
                                    onClick={() => {
                                      setEditingSummaryTurnId(t.turnId);
                                      setEditingSummaryDraft(t.memorySummary ?? '');
                                    }}
                                  >
                                    {t.memorySummary?.trim() ? '编辑' : '补写'}
                                  </button>
                                )}
                              </div>
                            </div>
                            {isEditingMem ? (
                              <textarea
                                className="textarea"
                                style={{ minHeight: 72 }}
                                placeholder="输入本楼约 200 字客观剧情小总结..."
                                value={editingSummaryDraft}
                                onChange={(e) => setEditingSummaryDraft(e.target.value)}
                              />
                            ) : (
                              <div className="mem-turn-text">
                                {t.memorySummary?.trim() || (
                                  <span className="muted">
                                    暂无独立摘要；超出全量窗口时将自动截取本楼精简要点喂给模型。
                                  </span>
                                )}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
                </>
                )}
              </>
            );
          })()}

          {tab === 'state' && (
            <>
              <div className="row" style={{ gap: 6, flexWrap: 'wrap', justifyContent: 'flex-start' }}>
                <button
                  className={`btn btn-xs ${stateSubTab === 'live' ? 'btn-primary' : ''}`}
                  onClick={() => setStateSubTab('live')}
                >
                  📊 实时状态（角色卡 · MVU）
                </button>
                <button
                  className={`btn btn-xs ${stateSubTab === 'appearance' ? 'btn-primary' : ''}`}
                  onClick={() => setStateSubTab('appearance')}
                >
                  🎨 外观 · 人设 · 作者注释
                </button>
                <button
                  className={`btn btn-xs ${stateSubTab === 'engine' ? 'btn-primary' : ''}`}
                  onClick={() => setStateSubTab('engine')}
                >
                  ⚙️ 引擎 · 净化 · 外部通道
                </button>
              </div>

              {stateSubTab === 'live' && (
                <>
              {activeCard &&
                (activeCard.hasFrontendHtml ||
                  activeCard.hasHelperScripts ||
                  Boolean(activePreset?.helperScripts?.some((s) => s.enabled))) && (
                cardFrontend && cardFrontend.cardId === activeCard.id ? (
                  <TavernFrontendHost
                    frontend={cardFrontend}
                    helperRuntimeReady={runtimeReady}
                    hideImages={hideImages}
                    onHelperControl={handleHelperControl}
                    presetNames={presetNames}
                    activePresetName={activePresetName}
                    onRestartHelperRuntime={() => setRuntimeRevision((revision) => revision + 1)}
                    statData={data.statData ?? {}}
                    userName={data.config.userName || 'User'}
                    storyTurns={data.storyTurns ?? []}
                    onSendSlashOrMessage={(txt) => sendTextToChat(txt)}
                    onUpdateStatData={(nextStat) =>
                      callTool('story_app_set_stat_data', { statData: nextStat })
                    }
                    onGetWorldbook={handleGetWorldbook}
                    onReplaceWorldbook={handleReplaceWorldbook}
                    onMutateMessages={handleMutateMessages}
                    onScriptError={handleScriptError}
                  />
                ) : (
                  <div className="card-box">
                    <div className="row">
                      <div>
                        <strong>✨ 检测到角色卡自带前端美化 / 助手脚本</strong>
                        <div className="muted">
                          可在侧边栏通过 卡片脚本垫片加载，完全不碰 AGY 主窗口。
                        </div>
                      </div>
                      <button
                        className="btn btn-primary"
                        onClick={async () => {
                          const app = appRef.current;
                          if (!app) return;
                          const requestedCardId = activeCard.id;
                          setStatusMsg('正在加载角色卡前端资源...');
                          try {
                            const res = await callAppTool(
                              app,
                              'story_app_get_card_frontend',
                              windowConvIdRef.current
                                ? { cardId: requestedCardId, conversationId: windowConvIdRef.current }
                                : { cardId: requestedCardId },
                            );
                            if (res?.isError) {
                              setStatusMsg('加载角色卡前端资源失败');
                              return;
                            }
                            const sc = res?.structuredContent as CardFrontendPayload | undefined;
                            if (sc && sc.cardId === requestedCardId) {
                              setCardFrontend(sc);
                              setStatusMsg('角色卡前端资源已就绪');
                            }
                          } catch (err) {
                            setStatusMsg(`加载前端资源失败: ${String(err)}`);
                          }
                        }}
                      >
                        加载美化舞台
                      </button>
                    </div>
                  </div>
                )
              )}

              {scriptErrors.length > 0 && (
                <div className="card-box">
                  <details>
                    <summary className="row" style={{ cursor: 'pointer' }}>
                      <strong>⚠️ 助手脚本运行异常 ({scriptErrors.length})</strong>
                      <button
                        className="btn btn-xs"
                        onClick={(e) => {
                          e.preventDefault();
                          setScriptErrors([]);
                        }}
                      >
                        清空
                      </button>
                    </summary>
                    <div className="muted" style={{ marginTop: 6, fontSize: 12, lineHeight: 1.5 }}>
                      {scriptErrors.map((err, idx) => (
                        <div key={idx} style={{ marginBottom: 4, wordBreak: 'break-word' }}>
                          <code>[{err.at}] {err.scriptName}</code>：{err.message}
                        </div>
                      ))}
                    </div>
                  </details>
                </div>
              )}

              <div className="card-box">
                <CharacterMatrixBoard
                  app={appRef.current}
                  windowConvId={windowConvIdRef.current}
                  characterMatrix={data.characterMatrix ?? []}
                  matrixGreetingStale={Boolean(data.matrixGreetingStale)}
                  maxFloorIndex={allStoryTurns.at(-1)?.index ?? 0}
                  canDispatchDirector={canMessage}
                  directorSending={directorSending}
                  onMatrixUpdated={(next) =>
                    setData((prev) =>
                      prev ? { ...prev, characterMatrix: next, matrixGreetingStale: false } : prev,
                    )
                  }
                  onDispatchDirectorPrompt={(p) => dispatchDirectorAdvisorPrompt(p)}
                  onStatusMsg={setStatusMsg}
                />
              </div>

              <div className="card-box">
                <div className="row">
                  <strong>MVU 变量树（stat_data）</strong>
                  {mvuSchemaCount > 0 && (
                    <span className="badge">MVU Zod Schema 已就绪 ({mvuSchemaCount})</span>
                  )}
                </div>
                <MvuTreeView data={data.statData ?? {}} />
                {(data.sessionState.inventory.length > 0 || Boolean(data.sessionState.summary)) && (
                  <div
                    className="muted"
                    style={{
                      marginTop: 6,
                      paddingTop: 6,
                      borderTop: '1px dashed rgba(148,163,184,0.18)',
                      fontSize: 11.5,
                    }}
                  >
                    {data.sessionState.inventory.length > 0 && (
                      <div>🎒 背包：{data.sessionState.inventory.join('、')}</div>
                    )}
                    {data.sessionState.summary && <div>📝 场景摘要：{data.sessionState.summary}</div>}
                  </div>
                )}
              </div>
                </>
              )}

              {stateSubTab === 'appearance' && (
                <>
              <div className="card-box">
                <strong>玩家人设库（多套 User Persona 一键切换）</strong>
                <UserPersonas
                  open={tab === 'state'}
                  pending={Boolean(pendingSend)}
                  refresh={0}
                  request={async (change, revision) => {
                    const app = appRef.current;
                    if (!app) throw new Error('面板未连接');
                    const res = await callAppTool(app, 'story_app_user_personas', {
                      ...(change ? { change } : {}),
                      ...(revision ? { revision } : {}),
                    });
                    if (res?.isError) {
                      const errText = (res.content ?? [])
                        .map((c) => ('text' in c && typeof c.text === 'string' ? c.text : ''))
                        .filter(Boolean)
                        .join(' ');
                      throw new Error(errText || '人设操作失败');
                    }
                    return res?.structuredContent as PersonaSnapshot;
                  }}
                  onSnapshot={(snap) => {
                    const active = snap.profiles.find((p) => p.id === snap.activeId);
                    if (active) {
                      setUserNameDraft(active.name);
                      setUserPersonaDraft(active.description);
                      setData((prev) =>
                        prev
                          ? { ...prev, config: { ...prev.config, userName: active.name, userPersona: active.description } }
                          : prev,
                      );
                    }
                  }}
                />
              </div>

              <div className="card-box">
                <div className="row">
                  <strong>外观与页面尺寸</strong>
                  <button
                    className="btn btn-xs"
                    onClick={() => {
                      setDraftUiScale(null);
                      setDraftFontSize(null);
                      setDraftLineHeight(null);
                      callTool('story_app_update_config', {
                        uiScale: 100,
                        proseFontSize: 14,
                        proseLineHeight: 1.7,
                        maxReadingWidth: 0,
                        scrollToReplyStart: false,
                      });
                    }}
                  >
                    恢复默认
                  </button>
                </div>
                <div className="row">
                  <span className="muted">页面整体缩放：{uiScale}%</span>
                  <input
                    type="range"
                    min={80}
                    max={130}
                    step={5}
                    value={uiScale}
                    onChange={(e) => setDraftUiScale(Number(e.target.value))}
                    onPointerUp={() => {
                      if (draftUiScale !== null) {
                        const val = draftUiScale;
                        setDraftUiScale(null);
                        callTool('story_app_update_config', { uiScale: val });
                      }
                    }}
                    onKeyUp={() => {
                      if (draftUiScale !== null) {
                        const val = draftUiScale;
                        setDraftUiScale(null);
                        callTool('story_app_update_config', { uiScale: val });
                      }
                    }}
                  />
                </div>
                <div className="row">
                  <span className="muted">正文字号：{proseFontSize}px</span>
                  <input
                    type="range"
                    min={12}
                    max={22}
                    step={1}
                    value={proseFontSize}
                    onChange={(e) => setDraftFontSize(Number(e.target.value))}
                    onPointerUp={() => {
                      if (draftFontSize !== null) {
                        const val = draftFontSize;
                        setDraftFontSize(null);
                        callTool('story_app_update_config', { proseFontSize: val });
                      }
                    }}
                    onKeyUp={() => {
                      if (draftFontSize !== null) {
                        const val = draftFontSize;
                        setDraftFontSize(null);
                        callTool('story_app_update_config', { proseFontSize: val });
                      }
                    }}
                  />
                </div>
                <div className="row">
                  <span className="muted">正文行距：{proseLineHeight.toFixed(1)}</span>
                  <input
                    type="range"
                    min={1.4}
                    max={2.2}
                    step={0.1}
                    value={proseLineHeight}
                    onChange={(e) => setDraftLineHeight(Number(Number(e.target.value).toFixed(1)))}
                    onPointerUp={() => {
                      if (draftLineHeight !== null) {
                        const val = draftLineHeight;
                        setDraftLineHeight(null);
                        callTool('story_app_update_config', { proseLineHeight: val });
                      }
                    }}
                    onKeyUp={() => {
                      if (draftLineHeight !== null) {
                        const val = draftLineHeight;
                        setDraftLineHeight(null);
                        callTool('story_app_update_config', { proseLineHeight: val });
                      }
                    }}
                  />
                </div>
                <div className="row">
                  <span className="muted">阅读版心宽度</span>
                  <select
                    className="input"
                    style={{ width: 150 }}
                    value={maxReadingWidth}
                    onChange={(e) =>
                      callTool('story_app_update_config', {
                        maxReadingWidth: Number(e.target.value),
                      })
                    }
                  >
                    <option value={0}>自适应全宽</option>
                    <option value={720}>书卷窄版 (720px)</option>
                    <option value={860}>书卷标准 (860px)</option>
                    <option value={1000}>书卷宽版 (1000px)</option>
                  </select>
                </div>
                <div className="row">
                  <label htmlFor="reply-start" className="muted">新回复定位到正文开头</label>
                  <label className="st-switch">
                    <input
                      id="reply-start"
                      type="checkbox"
                      checked={Boolean(data.config.scrollToReplyStart)}
                      onChange={(e) =>
                        callTool('story_app_update_config', {
                          scrollToReplyStart: e.target.checked,
                        })
                      }
                    />
                    <span className="st-slider" />
                  </label>
                </div>
                <div className="muted" style={{ fontSize: 11 }}>
                  开启后，收到新回复或重 Roll 结果时自动从本楼正文首行开始阅读（短回复下方自动补齐留白）。
                </div>
              </div>

              <div className="card-box">
                <div className="row">
                  <strong>作者注释（Author&apos;s Note）</strong>
                  <label className="st-switch">
                    <input
                      type="checkbox"
                      checked={Boolean(data.config.authorsNoteEnabled)}
                      onChange={(e) =>
                        callTool('story_app_update_config', {
                          authorsNoteEnabled: e.target.checked,
                        })
                      }
                    />
                    <span className="st-slider" />
                  </label>
                </div>
                <div className="muted">
                  不改角色卡或预设原文，随时注入短期导演提醒/文风微调（自动置于历史楼层末尾，支持宏与 EJS）。
                </div>
                <textarea
                  className="textarea"
                  placeholder="例如：接下来几轮保持舒缓温馨的日常互动节奏，重点刻画细节与眼神交流..."
                  value={authorsNoteDraft}
                  onChange={(e) => setAuthorsNoteDraft(e.target.value)}
                  onBlur={() =>
                    callTool('story_app_update_config', { authorsNote: authorsNoteDraft })
                  }
                />
              </div>
                </>
              )}

              {stateSubTab === 'engine' && (
                <>
              <div className="card-box">
                <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
                  <strong>剧情渲染 · 写手调度 · 净化与通道</strong>
                  <span className="mem-badge full" style={{ flexShrink: 0 }} title="主窗口零正文隔离，写手固定锁定为 story-writer">
                    🛡️ 单窗口导演隔离 · story-writer 已锁定
                  </span>
                </div>
                <div className="row">
                  <span className="muted">启用预设/角色卡正则美化（持久化）</span>
                  <label className="st-switch">
                    <input
                      type="checkbox"
                      checked={enableRegexBeautify}
                      onChange={(e) =>
                        callTool('story_app_update_config', {
                          enableRegexBeautify: e.target.checked,
                        })
                      }
                    />
                    <span className="st-slider" />
                  </label>
                </div>
                <div className="row">
                  <div>
                    <div>漏网未知标签兜底</div>
                    <div className="muted">
                      作者正则始终最先执行；仅当某自定义标签未被任何正则匹配时，按此策略兜底。
                    </div>
                  </div>
                  <select
                    className="input"
                    style={{ width: 130, flexShrink: 0 }}
                    value={unknownTagMode}
                    onChange={(e) =>
                      callTool('story_app_update_config', {
                        unknownTagMode: e.target.value as 'fold' | 'keep' | 'hide',
                      })
                    }
                  >
                    <option value="fold">自动折叠（推荐）</option>
                    <option value="keep">原样保留</option>
                    <option value="hide">静默隐藏</option>
                  </select>
                </div>
                <div className="row" style={{ alignItems: 'center', gap: 8 }}>
                  <div style={{ flex: 1 }}>
                    <div style={{ fontSize: 12 }}>普通 RP 写手提交方式（v0.10 Stop-Hook）</div>
                    <div className="muted" style={{ fontSize: 11 }}>
                      推荐「零工具纯文本」：写手直接纯文本落笔，由本地 Stop 钩子自动解析落盘，大幅减少长文 JSON 截断与工具调用拒答（自动推进与小说推演仍保留结构化控制）
                    </div>
                  </div>
                  <select
                    className="input"
                    style={{ width: 150, flexShrink: 0 }}
                    value={data.config.writerCommitMode ?? 'plain_text_stop_hook'}
                    onChange={(e) =>
                      callTool('story_app_update_config', {
                        writerCommitMode: e.target.value as WriterCommitMode,
                      })
                    }
                  >
                    <option value="plain_text_stop_hook">零工具纯文本（推荐）</option>
                    <option value="mcp_tool">传统 MCP 工具提交</option>
                  </select>
                </div>
                <div className="row" style={{ alignItems: 'center', gap: 8 }}>
                  <div style={{ flex: 1 }}>
                    <div style={{ fontSize: 12 }}>♻️ 写手子智能体跨轮复用（租约上限）</div>
                    <div className="muted" style={{ fontSize: 11 }}>
                      普通 RP 写手跨轮复用可大幅节省输入 Token 并加快响应；满轮数、上下文超 100k、或切卡/改档/回滚时自动销毁换新
                    </div>
                  </div>
                  <select
                    className="input"
                    style={{ width: 150, flexShrink: 0 }}
                    value={String(data.config.writerLeaseMaxTurns ?? 8)}
                    onChange={(e) =>
                      callTool('story_app_update_config', {
                        writerLeaseMaxTurns: Number(e.target.value),
                      })
                    }
                  >
                    <option value="8">每 8 轮换新（默认）</option>
                    <option value="15">每 15 轮换新</option>
                    <option value="0">不限轮数（按上下文）</option>
                    <option value="1">关闭（每轮新建）</option>
                  </select>
                </div>
                <RewriteSettings
                  config={data.config.rewriteEngine}
                  summary={data.rewriteSummary}
                  busy={Boolean(pendingSend) || rollingBack}
                  onUpdateConfig={async (patch, toast) => {
                    const nextRewrite: RewriteEngineSettings = {
                      enabled: patch.enabled ?? Boolean(data.config.rewriteEngine?.enabled),
                      applyOnCommit: patch.applyOnCommit ?? (data.config.rewriteEngine?.applyOnCommit ?? true),
                      ...(patch.activePreset !== undefined
                        ? { activePreset: patch.activePreset }
                        : data.config.rewriteEngine?.activePreset
                          ? { activePreset: data.config.rewriteEngine.activePreset }
                          : {}),
                    };
                    await callTool('story_app_update_config', { rewriteEngine: nextRewrite });
                    if (toast) setStatusMsg(toast);
                  }}
                  onLoadBuiltinStarter={async () => {
                    const ok = await callTool('story_app_import_rewrite_rules', { builtinStarter: true });
                    if (ok) {
                      setStatusMsg('⚡ 已载入并启用「内置·中文小说去八股精选」词汇映射规则集');
                    }
                  }}
                  onImportRules={async (jsonText, filename) => {
                    const staged = await stageUploadText(jsonText, `词汇映射规则 ${filename}`);
                    if (!staged) return;
                    const ok = await callTool('story_app_import_rewrite_rules', {
                      filename,
                      ...staged,
                    });
                    if (ok) {
                      setStatusMsg(`已导入词汇映射规则集：${filename}`);
                    }
                  }}
                  onApplyNow={async (scope) => {
                    const res = (await callTool('story_app_apply_rewrite_now', { scope })) as
                      | (BootstrapData & { rewriteApplied?: { touchedFloors: number; totalReplacements: number } })
                      | undefined;
                    if (res?.rewriteApplied) {
                      setStatusMsg(
                        res.rewriteApplied.totalReplacements > 0
                          ? `✨ 已净化 ${res.rewriteApplied.touchedFloors} 层正文（共替换 ${res.rewriteApplied.totalReplacements} 处套话）`
                          : '当前楼层未命中任何需要替换的套话词条',
                      );
                    }
                  }}
                />
                <SensitiveFilterSettings
                  config={data.config.sensitiveWordFilter}
                  onSave={async (patch, toast) => {
                    await callTool('story_app_update_config', { sensitiveWordFilter: patch });
                    if (toast) setStatusMsg(toast);
                  }}
                  onPreview={async (text, draftConfig) => {
                    const app = appRef.current;
                    if (!app) return null;
                    const res = await callAppTool(app, 'story_app_preview_sensitive_filter', {
                      text,
                      config: draftConfig,
                    });
                    return (res?.structuredContent as SensitiveFilterPreviewResult | undefined) ?? null;
                  }}
                />
                <PromptPaddingSettings
                  config={data.config.promptPadding}
                  onSave={async (patch, toast) => {
                    await callTool('story_app_update_config', { promptPadding: patch });
                    if (toast) setStatusMsg(toast);
                  }}
                  onPreview={async (draftConfig) => {
                    const app = appRef.current;
                    if (!app) return null;
                    const res = await callAppTool(app, 'story_app_preview_prompt_padding', {
                      config: draftConfig,
                    });
                    return (res?.structuredContent as PromptPaddingPreviewResult | undefined) ?? null;
                  }}
                />
                <ImBridgeSettings
                  config={data.config.imBridge}
                  status={data.imBridgeStatus}
                  onSave={async (payload) => {
                    const ok = await callTool('story_app_update_im_bridge', payload as Record<string, unknown>);
                    if (ok) {
                      setStatusMsg('外部 IM 双向通道配置已保存');
                    }
                  }}
                  onTestSend={async () => {
                    const app = appRef.current;
                    if (!app) return;
                    const res = await callAppTool(app, 'story_app_im_test_send', {});
                    const sc = res?.structuredContent as
                      | { ok?: boolean; detail?: string; imBridgeStatus?: ImBridgeStatusSummary }
                      | undefined;
                    if (sc?.imBridgeStatus) {
                      setData((prev) => (prev ? { ...prev, imBridgeStatus: sc.imBridgeStatus } : prev));
                    }
                    setStatusMsg(sc?.detail ? `IM 测试：${sc.detail}` : res?.isError ? 'IM 测试发送失败' : 'IM 测试发送成功');
                  }}
                />
                <div className="row">
                  <span className="muted">默认渲染最近楼层数（点击顶部按此步长加载更早楼层）</span>
                  <input
                    type="number"
                    className="input"
                    style={{ width: 72 }}
                    min={2}
                    max={200}
                    step={2}
                    value={visibleFloorLimitDraft}
                    onChange={(e) => setVisibleFloorLimitDraft(e.target.value)}
                    onBlur={() => {
                      const v = parseInt(visibleFloorLimitDraft, 10);
                      if (Number.isFinite(v)) {
                        const clamped = Math.max(2, Math.min(200, v));
                        setVisibleFloorLimitDraft(String(clamped));
                        if (clamped !== visibleFloorLimit) {
                          callTool('story_app_update_config', { visibleFloorLimit: clamped });
                        }
                      } else {
                        setVisibleFloorLimitDraft(String(visibleFloorLimit));
                      }
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                    }}
                  />
                </div>
                <div className="row">
                  <span className="muted">世界书触发冷却回合（0 = 每次命中均触发）</span>
                  <input
                    type="number"
                    className="input"
                    style={{ width: 72 }}
                    min={0}
                    max={50}
                    value={data.config.cooldownTurns}
                    onChange={(e) =>
                      callTool('story_app_update_config', {
                        cooldownTurns: Math.max(0, Number(e.target.value) || 0),
                      })
                    }
                  />
                </div>
              </div>
                </>
              )}
            </>
          )}

          <div className="status-banner">{statusMsg}</div>
        </div>
      )}
    </div>
  );
}
