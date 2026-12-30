import type {
  PendingPlotPlan,
  PlotPlannerConfig,
  TableDatabaseConfig,
} from './table-db-types.js';
export * from './table-db-types.js';

export interface LorebookEntry {
  uid: string;
  keys: string[];
  secondaryKeys: string[];
  selective: boolean;
  /** 0 = AND_ANY, 1 = NOT_ALL, 2 = NOT_ANY, 3 = AND_ALL */
  selectiveLogic: 0 | 1 | 2 | 3;
  constant: boolean;
  content: string;
  comment: string;
  enabled: boolean;
  order: number;
  position: 'before_char' | 'after_char' | 'in_chat';
  depth?: number;
  /** SillyTavern in-chat injection role (0=system, 1=user, 2=assistant) */
  role?: 'system' | 'user' | 'assistant';
  caseSensitive?: boolean;
  matchWholeWords?: boolean;
  excludeRecursion?: boolean;
  preventRecursion?: boolean;
  delayUntilRecursion?: boolean;
  scanDepth?: number;
  recallCodes?: string[];
}

export interface Lorebook {
  id: string;
  name: string;
  description?: string;
  scanDepth: number;
  tokenBudget: number;
  recursiveScanning: boolean;
  maxRecursionSteps: number;
  entries: LorebookEntry[];
  importedAt: string;
}

export interface TavernHelperScriptButton {
  name: string;
  visible: boolean;
}

export interface TavernHelperScript {
  id?: string;
  name: string;
  content: string;
  enabled: boolean;
  info?: string;
  buttons?: TavernHelperScriptButton[];
  button?: { enabled: boolean; buttons: TavernHelperScriptButton[] };
  data?: Record<string, unknown>;
}

export interface CharacterCard {
  id: string;
  name: string;
  creator?: string;
  characterVersion?: string;
  description: string;
  personality: string;
  scenario: string;
  firstMessage: string;
  alternateGreetings?: string[];
  messageExample: string;
  systemPrompt: string;
  postHistoryInstructions: string;
  creatorNotes: string;
  tags: string[];
  avatar?: string;
  avatarDataUrl?: string;
  embeddedLorebook?: Lorebook;
  /** When true, ignore global config.activeLorebookIds and only use embeddedLorebook + boundLorebookIds */
  lockLorebooks?: boolean;
  /** Card-specific external lorebook IDs used when lockLorebooks is true */
  boundLorebookIds?: string[];
  regexScripts?: RegexScript[];
  tavernHelperScripts?: TavernHelperScript[];
  customExtensions?: Record<string, unknown>;
  resourceOrigins?: string[];
  importedAt: string;
}

export interface PresetPromptItem {
  identifier: string;
  name: string;
  role: 'system' | 'user' | 'assistant';
  content: string;
  enabled: boolean;
  marker: boolean;
  injectionPosition: number;
  injectionDepth: number;
  injectionOrder: number;
  isSectionHeader: boolean;
  forbidOverrides?: boolean;
  extra?: Record<string, unknown>;
  unused?: boolean;
}

export interface RegexScript {
  id?: string;
  scriptName: string;
  findRegex: string;
  replaceString: string;
  disabled: boolean;
  placement: number[];
  trimStrings?: string[];
  markdownOnly?: boolean;
  promptOnly?: boolean;
  minDepth?: number | null;
  maxDepth?: number | null;
  /** 0 = NONE, 1 = RAW, 2 = ESCAPED */
  substituteRegex?: number;
  runOnEdit?: boolean;
  strictPlacement?: boolean;
}

export interface Preset {
  id: string;
  name: string;
  prompts: PresetPromptItem[];
  regexScripts: RegexScript[];
  tavernHelperScripts?: TavernHelperScript[];
  samplingMeta: Record<string, unknown>;
  extensions?: Record<string, unknown>;
  resourceOrigins?: string[];
  importedAt: string;
}

export interface LiveCharacterState {
  location: string;
  timeOfDay: string;
  mood: string;
  outfit: string;
  affection: number;
  inventory: string[];
  activeGoals: string[];
  customFields: Record<string, string>;
  summary: string;
  updatedAt: string;
}

export type RandomIntensity = 'off' | 'low' | 'medium' | 'high';

export type DiceTier =
  | 'crit_fail'
  | 'minor_twist'
  | 'normal'
  | 'minor_boon'
  | 'crit_success';

export interface DiceEventRecord {
  roll: number;
  sides: number;
  intensity: RandomIntensity;
  tier: DiceTier;
  label: string;
  directive: string;
  triggersBrake: boolean;
  suggestNarratorTurn: boolean;
}

export type AutoTurnMode = 'auto' | 'fixed';
export type AutoPacingMode = 'focus' | 'round';
export type AutoWriterModel = 'inherit' | 'flash_lite' | 'flash' | 'pro';
export type AutoRunMode = 'rp' | 'novel';
export type AutoBrakeReason =
  | 'none'
  | 'goal_reached'
  | 'major_choice'
  | 'critical_dice'
  | 'redline'
  | 'max_turns'
  | 'stage_checkpoint'
  | 'user_stopped';

/**
 * Six-layer de-centered Character Node State Card (shared across /rp, Scheduled Story Director,
 * Director Advisor, Auto-Director, and Phased Novel Simulation).
 */
export interface CharacterNodeState {
  name: string;
  roleTag?: string;
  /** Optional explicit aliases/nicknames for on-screen detection */
  aliases?: string[];
  /** 1. 🏔️ 长线追求：构成主线脊梁的个人核心执念、理想或底线 */
  longTermPursuit: string;
  /** 2. 🎯 短期目的：本阶段/眼下主动在筹划推进的具体行动（不等别人推） */
  shortTermGoal: string;
  /** 🩺 身体与生理状态：体力/伤病/醉意/疲惫、衣着与外貌痕迹、情动余韵/敏感度或私密印记（未恢复绝不隔楼自动满血清零） */
  physicalState?: string;
  /** 3. 💭 当下小情绪与心结：此刻小脾气/委屈/吃醋/心虚（未解开绝不自动清零） */
  immediateWorryAndGrudge: string;
  /** 4. ☕ 日常需求与自有圈子：日常作息、私密需求/喘息习惯，及独立于 {{user}} 的朋友/师门/同僚关系 */
  dailyNeedsAndCircle: string;
  /** 5. 🔒 认知视角与盲区：此刻知道什么、不知道什么、误判了什么（切断上帝全知视角） */
  knowledgeAndBlindSpots: string;
  /** 6. 🤝 人际张力与对人态度：对其他核心角色及对 {{user}} 的真实态度、暗地较劲或利用/护短关系（多向化学反应锚点） */
  relationalStance?: string;
  /** 7. 🎭 面具与弧光张力：表层防卫面具 vs 深层软肋/不可告人私欲 + 当前弧光刻度（固守防线 / 裂痕初显 / 动摇失衡 / 临界破防或沉沦 / 余震重构） */
  arcTension?: string;
  /** 8. 🎲 突遭意外 / 命运变数：跑团骰子或局势新砸进她计划里的意外插曲（默认3楼未续写自动代谢消解） */
  unexpectedVariable?: string;
  /** Floor index when `unexpectedVariable` was set/refreshed, used for automatic TTL decay */
  unexpectedVariableFloor?: number;
  updatedAtFloor?: number;
  /** When locked by the user in UI, automatic background updates will not overwrite this character until unlocked */
  locked?: boolean;
  /**
   * Controls how this character is injected into `story-writer` prompts:
   * - 'auto' (default): Full layers when on-screen/recent/mentioned; 1-line digest when previously debuted but currently off-screen; 0-token omitted when not yet debuted.
   * - 'pinned': Always injected with full layers.
   * - 'dormant': Force-omitted (0 tokens) from writer prompts until switched back.
   */
  presenceMode?: 'auto' | 'pinned' | 'dormant';
}

export interface PhasedStageItem {
  stageId: string;
  stageIndex: number; // 1-based
  title: string;
  /** Situation & motivation collision milestone (never predetermining who yields to whom) */
  objective: string;
  targetChapters: number;
  completedChapters: number;
  status: 'pending' | 'active' | 'completed';
  /** Near-Fine / Far-Coarse: concrete situation-collision beats expanded for the active stage */
  chapterBeats: string[];
  stageEventPool?: CustomRandomEvent[];
  startFloor?: number;
  endFloor?: number;
}

export interface StoryPhasedPlan {
  masterObjective: string;
  chosenRouteLabel?: string;
  possibilities?: DirectorBranchOption[];
  stopOnCriticalDice?: boolean;
  originMode?: 'from_scratch' | 'canon_fork';
  canonSeriesId?: string;
  forkVolumeIndex?: number;
  forkChapterIndex?: number;
  includeForwardRadar?: boolean;
  targetMinChars?: number;
  targetMaxChars?: number;
  styleGuidance?: string;
  stages: PhasedStageItem[];
  updatedAt: string;
}

export type DirectorCameraMode =
  | 'ensemble_live'
  | 'external_gaze'
  | 'offscreen_interlude'
  | 'cross_cut';

export interface AutoTurnMeta {
  runId: string;
  runMode?: AutoRunMode;
  turnIndex: number;
  plannedTurns: number;
  maxTurns: number;
  pacingMode: AutoPacingMode;
  focusRole: string;
  isNarratorTurn: boolean;
  /** Dynamic camera / POV mode scheduled for multi-perspective richness */
  cameraMode?: DirectorCameraMode;
  /** Concrete camera instruction for this turn */
  cameraHint?: string;
  /** Character arc / asymmetric agenda friction highlight pulled from live Character Matrix & Director Ledger */
  frictionFocus?: string;
  /** Exact final freeze-frame & unfinished thread from the preceding floor so fresh auto-writers never drop continuity */
  previousTurnRelay?: string;
  direction: string;
  beatInstruction: string;
  guidelines: string[];
  redlines: string[];
  toneTags?: string[];
  diceEvent?: DiceEventRecord;
  targetMinChars?: number;
  targetMaxChars?: number;
  styleGuidance?: string;
  sandwichContext?: string;
  stageIndex?: number;
  stageTitle?: string;
}

export interface AutoRunTurnSummary {
  turnIndex: number;
  floorNumber: number;
  focusRole: string;
  isNarratorTurn: boolean;
  /** Cleaned prose character length for pure technical health check (zero prose in gatekeeper) */
  charCount?: number;
  diceRoll?: number;
  diceTier?: DiceTier;
  diceLabel?: string;
  neutralBrief?: string;
  brakeReason?: AutoBrakeReason;
}

export interface CustomRandomEvent {
  id: string;
  title: string;
  detail: string;
  polarity?: 'twist' | 'boon' | 'neutral';
  used?: boolean;
}

export type DirectorTrackMode = 'main' | 'sub';

export interface StoryChronicleSnapshot {
  storyChronicle?: string;
  pinnedMainGoal?: string;
  mainGoalLocked?: boolean;
  activeTrack?: DirectorTrackMode;
  activeSubThread?: string;
  pinnedKeyFacts?: string[];
}

export interface DirectorBranchOption {
  label: string;
  direction: string;
  /** Explicit track classification: 'main' (推进主线) or 'sub' (在当前主线下展开支线) */
  track?: DirectorTrackMode;
  /** Optional sub-thread title when track === 'sub' (e.g. '2. 雨夜留宿试探底线') */
  subThreadLabel?: string;
  purpose?: string;
  upside?: string;
  consequence?: string;
  guidelines?: string[];
  redlines?: string[];
}

export interface DirectorChatMessage {
  id: string;
  role: 'user' | 'director';
  content: string;
  suggestedDirection?: string;
  suggestedGuidelines?: string[];
  suggestedRedlines?: string[];
  suggestedBranches?: DirectorBranchOption[];
  suggestedEventPool?: CustomRandomEvent[];
  suggestedCharacterMatrix?: CharacterNodeState[];
  suggestedPhasedPlan?: StoryPhasedPlan;
  suggestedChronicle?: string;
  suggestedPinnedMainGoal?: string;
  suggestedTrack?: DirectorTrackMode;
  suggestedSubThread?: string;
  suggestedKeyFacts?: string[];
  createdAt: string;
}

export interface AutoRunState {
  runId: string;
  runMode?: AutoRunMode;
  status: 'running' | 'paused' | 'completed' | 'rolled_back';
  direction: string;
  guidelines: string[];
  redlines: string[];
  toneTags?: string[];
  beats: string[];
  activeRoles: string[];
  turnMode: AutoTurnMode;
  pacingMode: AutoPacingMode;
  randomIntensity: RandomIntensity;
  writerModel: AutoWriterModel;
  plannedTurns: number;
  maxTurns: number;
  completedTurns: number;
  startFloorIndex: number;
  preRunSnapshotId?: string;
  stopOnGoal: boolean;
  stopOnCriticalDice: boolean;
  /** Optional Novel Mode settings */
  canonSeriesId?: string;
  forkVolumeIndex?: number;
  forkChapterIndex?: number;
  includeForwardRadar?: boolean;
  targetMinChars?: number;
  targetMaxChars?: number;
  styleGuidance?: string;
  stageId?: string;
  stageIndex?: number;
  stageTitle?: string;
  brakeReason: AutoBrakeReason;
  brakeNote?: string;
  lastStagedAt?: number;
  lastStagedTicket?: string;
  lastCommittedAt?: number;
  retryCountForCurrentTurn?: number;
  turnSummaries: AutoRunTurnSummary[];
  createdAt: string;
  updatedAt: string;
}

export interface StoryTurn {
  turnId: string;
  index: number;
  userMessage?: string;
  /** Speaker at the time of the turn. Older logs use the pre-migration name. */
  userName?: string;
  narrative: string;
  /** Optional regex-beautified display narrative */
  displayNarrative?: string;
  thought?: string;
  /** Per-turn concise plot summary (~200 chars) used when this floor falls outside the full-prose window */
  memorySummary?: string;
  statsSnapshot?: {
    location?: string;
    timeOfDay?: string;
    mood?: string;
    outfit?: string;
    affection?: number;
  };
  /** Per-floor MVU stat_data snapshot for exact rollback on Swipe/Re-roll */
  statData?: Record<string, unknown>;
  statDataReplaced?: boolean;
  /** Per-floor 6-layer Character Node Matrix snapshot for exact atomic rollback on floor delete / Re-roll */
  characterMatrixSnapshot?: CharacterNodeState[];
  /** Backup of prior `characterMatrixSnapshot` before an in-place annotated rewrite, restored on undoTurnRewrite */
  previousCharacterMatrixSnapshot?: CharacterNodeState[];
  /** Per-floor Chronicle Spine & Main/Sub-Track lock snapshot for exact atomic rollback on floor delete / Re-roll */
  chronicleSnapshot?: StoryChronicleSnapshot;
  /** Backup of prior `chronicleSnapshot` before an in-place annotated rewrite */
  previousChronicleSnapshot?: StoryChronicleSnapshot;
  options?: Array<{ label: string; category: string; text: string }>;
  /** Auto-Director metadata (displayed as side-pane badges; never echoed with prose in main chat) */
  isAutoTurn?: boolean;
  autoRunId?: string;
  focusRole?: string;
  isNarratorTurn?: boolean;
  diceEvent?: DiceEventRecord;
  neutralBrief?: string;
  brakeReason?: AutoBrakeReason;
  /** Optional stage/act grouping metadata for Phased Novel Simulation & 2-level EPUB TOC */
  stageIndex?: number;
  stageTitle?: string;
  /** Saved pre-rewrite chapter/floor text so the user can 1-click undo an annotated rewrite */
  previousNarrative?: string;
  lastRewriteNote?: string;
  /** Director directive active when this floor was written (collapsible & editable per-floor in UI) */
  directorDirective?: string;
  createdAt: string;
}

export interface MemoryPluginConfig {
  /** Enable sliding-window history with per-turn summaries. */
  enabled: boolean;
  /** Let the preset alone decide whether and how to write a summary (e.g. `<summary>` in Meowssiah). */
  usePresetSummary?: boolean;
  /** Number of latest floors (each user input = 1 floor, each assistant narrative = 1 floor) sent in full prose */
  recentFullFloors: number;
  /** Target character length hint for the per-turn summary (default 200) */
  summaryLengthHint: number;
  /** Optional custom instruction prompt overriding the built-in summary contract */
  customPrompt?: string;
  /** How <memory_summary> is displayed in the side-pane reader: 'fold' (collapsible chip) or 'hide' */
  summaryDisplayMode?: 'fold' | 'hide';
}

export interface PendingForkContext {
  cardId: string;
  turns: StoryTurn[];
  state: LiveCharacterState;
  statData?: Record<string, unknown>;
  createdAt: string;
}

export interface PendingDirectorDispatch {
  conversationId: string;
  input: string;
  dispatchedAt: number;
}

export type ForgeConsoleMode = 'collaborate' | 'patch' | 'self_check';

export interface ForgeLorebookPatchOp {
  op: 'add' | 'update' | 'delete' | 'toggle';
  uid?: string;
  comment?: string;
  content?: string;
  keys?: string[];
  secondaryKeys?: string[];
  constant?: boolean;
  enabled?: boolean;
  position?: 'before_char' | 'after_char' | 'in_chat';
  depth?: number;
  order?: number;
}

export interface ForgeCardRegexPatchOp {
  op: 'add' | 'update' | 'delete';
  index?: number;
  scriptName?: string;
  findRegex?: string;
  replaceString?: string;
  disabled?: boolean;
  markdownOnly?: boolean;
  promptOnly?: boolean;
}

export interface ForgePatchLintItem {
  severity: 'error' | 'warn';
  code: string;
  entryComment?: string;
  message: string;
  matchedTokens?: string[];
}

export interface ForgeCardFieldPatch {
  name?: string;
  description?: string;
  personality?: string;
  scenario?: string;
  firstMessage?: string;
  systemPrompt?: string;
  postHistoryInstructions?: string;
  greetingOps?: Array<{
    op: 'add' | 'update' | 'delete';
    index?: number;
    content?: string;
  }>;
  regexOps?: ForgeCardRegexPatchOp[];
}

export interface ForgeStagedPatch {
  id: string;
  targetType: 'card' | 'lorebook' | 'embedded_lorebook';
  targetId: string;
  targetName: string;
  summary: string;
  lorebookOps?: ForgeLorebookPatchOp[];
  cardPatch?: ForgeCardFieldPatch;
  lintWarnings?: ForgePatchLintItem[];
  createdAt: string;
}

export interface ForgeConsoleTask {
  mode: ForgeConsoleMode;
  targetType: 'card' | 'lorebook' | 'embedded_lorebook';
  targetId: string;
  targetName: string;
  referencePaths: string[];
  instruction: string;
}

export interface ForgeConsoleMessage {
  id: string;
  role: 'user' | 'forge';
  content: string;
  stagedPatch?: ForgeStagedPatch;
  createdAt: string;
}

export interface ChapterRewriteTask {
  turnId: string;
  floorIndex: number;
  keepAndFixNote: string;
  canonSeriesId?: string;
  styleGuidance?: string;
}

/** One-time per-turn dispatch ticket stored as `dispatches/<ticket>.json` for lock-free concurrent multi-window RP */
export interface DispatchTicket {
  ticket: string;
  /** 'writer' (default) | 'director_advisor' | 'world_forge' | 'chapter_rewrite' */
  ticketKind?: 'writer' | 'director_advisor' | 'world_forge' | 'chapter_rewrite';
  conversationId: string;
  cardId: string;
  slotId: string;
  presetId?: string | null;
  input: string;
  dispatchedAt: number;
  /** Optional custom telemetry pill label shown in the side pane while this ticket executes */
  taskLabel?: string;
  /** Optional Auto-Director metadata attached when staged via story_stage_auto_turn */
  autoTurnMeta?: AutoTurnMeta;
  /** Optional Forge Console task payload (kept strictly private from main chat) */
  forgeTask?: ForgeConsoleTask;
  /** Optional in-place Chapter Annotated Rewrite payload */
  chapterRewriteTask?: ChapterRewriteTask;
}

export interface SensitiveWordFilterConfig {
  /** Master toggle for pre-prompt sensitive-word to Taiwan Bopomofo (注音符号) filtering */
  enabled: boolean;
  /** Whether to include the built-in common single-char & two-char sensitive word list (default true) */
  useBuiltInWords: boolean;
  /** User custom rules, one per line: `词` (auto Bopomofo) or `词=自定义注音` (`#` lines are comments) */
  customWordsText: string;
  /** Whitelist of words exempted from replacement, one per line */
  excludeWordsText: string;
  /** Whether to inject a brief system hint so the model naturally understands Bopomofo terms (default true) */
  injectHint: boolean;
}

export interface PromptPaddingConfig {
  /** Master toggle for prepending a calibration corpus entry to assembled prompts */
  enabled: boolean;
  /** Selection mode: 'random' picks a random entry each turn; 'fixed' pins one entry for KV-Cache prefix stability */
  mode?: 'random' | 'fixed';
  /** Entry ID pinned when mode === 'fixed' (e.g. 'builtin-1' or 'custom-1') */
  fixedEntryId?: string;
  /** Whether to include the built-in corpus pool (default true) */
  useBuiltInPool: boolean;
  /** Optional user custom corpus entries separated by a standalone `---` line */
  customCorpusText: string;
  /** Optional custom ignore directive placed at the top of the isolation tag (blank = built-in directive) */
  customIgnoreInstruction?: string;
}

export type WriterCommitMode = 'plain_text_stop_hook' | 'mcp_tool';

export interface BackgroundTaskStatus {
  kind: 'writer' | 'auto_writer' | 'novel_writer' | 'forge' | 'director' | 'rewrite';
  phase: 'dispatched' | 'running' | 'tool' | 'done';
  label: string;
  startedAt: number;
  updatedAt: number;
  toolCalls?: number;
  lastTool?: string;
  transcriptPath?: string;
  transcriptBytes?: number;
  turnProgress?: string;
  committedChars?: number;
  committedFloor?: number;
}

export interface ScopedVariablesBuckets {
  chatByStoryKey?: Record<string, Record<string, unknown>>;
  scriptByStoryKey?: Record<string, Record<string, Record<string, unknown>>>;
  characterByCardId?: Record<string, Record<string, unknown>>;
  presetByPresetId?: Record<string, Record<string, unknown>>;
  global?: Record<string, unknown>;
}

export type PeriodicAnalyzerExecutor = 'subagent' | 'external_api';
export type PeriodicAnalyzerSubagentModel = 'flash' | 'flash_lite' | 'pro' | 'inherit';

export interface PeriodicAnalyzerExternalApiConfig {
  url: string;
  model: string;
  thinkingEnabled?: boolean;
  temperature?: number;
  topP?: number;
  maxTokens?: number;
  reasoningEffort?: 'low' | 'medium' | 'high' | '';
}

export type PeriodicAnalyzerSummarySource = 'auto' | 'off' | 'memory_summary' | 'table_db';

export interface PeriodicAnalyzerConfig {
  enabled: boolean;
  executor: PeriodicAnalyzerExecutor;
  subagentModel: PeriodicAnalyzerSubagentModel;
  externalApi: PeriodicAnalyzerExternalApiConfig;
  enableSanitizer: boolean;
  respectCardFraming: boolean;
  useMemorySummary: boolean;
  summarySource?: PeriodicAnalyzerSummarySource;
  unlimitedInputChars: boolean;
  activePresetByCard?: Record<string, string>;
}

export interface PeriodicAnalyzerSecrets {
  externalApiKey?: string;
}

export type BackgroundAnalyzerJobKind = 'ruby_archive' | 'table_db' | 'plot_plan';

export type LeaseRole = 'writer' | 'planner';

export interface AgentLease {
  role: LeaseRole;
  conversationId: string;
  rootConversationId?: string;
  turnsServed: number;
  contextTokens: number;
  storyKey: string;
  contextSignature: string;
  servedFloorsHash: string;
  seenLorebookKeys?: string[];
  staticPromptDigest?: string;
  plannerPromptDigests?: Record<string, string>;
  /** Per-character & off-screen digests already delivered to a reused story-writer subagent */
  deliveredMatrixDigests?: Record<string, string>;
  servedFloor: number;
  spawnedAt: number;
  lastUsedAt: number;
  /** Turn id of the latest reuse wake-up (`send_message`), cleared once that turn commits. */
  pendingReuseTurnId?: string;
  /** Writer lease only: committed floor count when `pendingReuseTurnId` was dispatched. */
  pendingReuseFloorCount?: number;
}

export interface DirectorGoalSet {
  long: string;
  mid: string;
  short: string;
  next: string;
}

export interface StoryDirectorState {
  anchor: number;
  nextDirectorFloor: number;
  lastDirectorFloor: number;
  goals?: DirectorGoalSet;
  goalSetFloor?: number;
  /** Locked main storyline event node (e.g. 'I. 借修缮东厢查清账目亏空') so periodic runs cannot silently drift */
  pinnedMainGoal?: string;
  /** When true (default once pinnedMainGoal is set), background periodic runs cannot overwrite pinnedMainGoal unless mainGoalConcluded is explicitly signaled */
  mainGoalLocked?: boolean;
  /** Floor #0 baseline pinnedMainGoal restored when rolling back to #0 */
  initialPinnedMainGoal?: string;
  /** Current execution track: 'main' (推进主线) or 'sub' (在主线框架内展开支线 1/2/3) */
  activeTrack?: DirectorTrackMode;
  /** Active sub-thread mounted under the current main event (e.g. '2. 茶寮私会试探口风') */
  activeSubThread?: string;
  /** Locked key events / critical details / unbreakable relationship facts that writers & planners must never contradict */
  pinnedKeyFacts?: string[];
  /** Floor #0 baseline key facts */
  initialPinnedKeyFacts?: string[];
  /** Pure-text rolling chronicle strictly formatted with 【事件及时间线】 + 【成长线】 and exact timestamps */
  storyChronicle?: string;
  /** Floor #0 baseline storyChronicle restored when rolling back to #0 */
  initialStoryChronicle?: string;
  directive?: string;
  directiveFloor?: number;
  /** Per-playthrough 6-layer Character Node State Matrix (underlying engine truth for all modes) */
  characterMatrix?: CharacterNodeState[];
  /** Floor #0 baseline Character Node State Matrix restored when rolling back all floors to #0 */
  initialCharacterMatrix?: CharacterNodeState[];
  /** Opening greeting index (`0..N`) active when Floor #0 `characterMatrix` was established, used to detect stale opening switches */
  matrixGreetingIndex?: number;
  /** Per-playthrough Phased Stage Blueprint (near-fine / far-coarse stages) */
  phasedPlan?: StoryPhasedPlan;
  receipts?: Array<{ floor: number; note: string }>;
  history: Array<{ floor: number; ok: boolean; reason?: string; nextRefresh?: number; warnings?: string[] }>;
  updatedAt: string;
}

export interface PendingAnalyzerTaskJob {
  jobId: string;
  kind?: BackgroundAnalyzerJobKind;
  storyKey: string;
  cardId: string;
  presetId: string;
  taskKey: string;
  displayName: string;
  source: 'auto' | 'manual';
  endOrdinal: number;
  createdAt: number;
  tableDbScope?: 'incremental' | 'full';
  tableDbTargetTables?: number[];
  plotUserInput?: string;
  tableGroup?: {
    groupId: number;
    sheetKeys: string[];
    sheetNames: string[];
    startOrdinal: number;
    endOrdinal: number;
    batchSize: number;
    contextDepth: number;
  };
  plotRequest?: {
    userInput: string;
    inputHash: string;
  };
  loreSnapshot?: Array<{ id: string; bookId: string; uid: string; comment: string }>;
  runFloor?: number;
  directorAttempts?: number;
  plannerContext?: {
    digests: Record<string, string>;
    seenEntries: string[];
    lastTurnIndex: number;
  };
}

export function createDefaultPeriodicAnalyzerConfig(): PeriodicAnalyzerConfig {
  return {
    enabled: false,
    executor: 'subagent',
    subagentModel: 'flash',
    externalApi: {
      url: '',
      model: '',
      thinkingEnabled: false,
      reasoningEffort: '',
    },
    enableSanitizer: true,
    respectCardFraming: true,
    useMemorySummary: false,
    summarySource: 'auto',
    unlimitedInputChars: false,
    activePresetByCard: {},
  };
}

export function resolvePeriodicAnalyzerConfig(
  partial?: Partial<PeriodicAnalyzerConfig> | null,
): PeriodicAnalyzerConfig {
  const def = createDefaultPeriodicAnalyzerConfig();
  if (!partial || typeof partial !== 'object') return def;
  const executor: PeriodicAnalyzerExecutor =
    partial.executor === 'external_api' ? 'external_api' : 'subagent';
  const subagentModel: PeriodicAnalyzerSubagentModel =
    partial.subagentModel === 'flash_lite' ||
    partial.subagentModel === 'pro' ||
    partial.subagentModel === 'inherit'
      ? partial.subagentModel
      : 'flash';
  const ext = partial.externalApi;
  const temp = typeof ext?.temperature === 'number' && Number.isFinite(ext.temperature)
    ? Math.max(0, Math.min(2, ext.temperature))
    : undefined;
  const topP = typeof ext?.topP === 'number' && Number.isFinite(ext.topP)
    ? Math.max(0, Math.min(1, ext.topP))
    : undefined;
  const maxTokens = typeof ext?.maxTokens === 'number' && Number.isFinite(ext.maxTokens)
    ? Math.max(256, Math.min(65536, Math.round(ext.maxTokens)))
    : undefined;
  const reasoningEffort =
    ext?.reasoningEffort === 'low' ||
    ext?.reasoningEffort === 'medium' ||
    ext?.reasoningEffort === 'high'
      ? ext.reasoningEffort
      : '';
  return {
    enabled: partial.enabled ?? def.enabled,
    executor,
    subagentModel,
    externalApi: {
      url: String(ext?.url ?? '').trim().replace(/\/+$/, ''),
      model: String(ext?.model ?? '').trim(),
      thinkingEnabled: ext?.thinkingEnabled === true,
      ...(temp !== undefined ? { temperature: temp } : {}),
      ...(topP !== undefined ? { topP } : {}),
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      reasoningEffort,
    },
    enableSanitizer: partial.enableSanitizer ?? def.enableSanitizer,
    respectCardFraming: partial.respectCardFraming ?? def.respectCardFraming,
    useMemorySummary: Boolean(partial.useMemorySummary),
    summarySource:
      partial.summarySource === 'off' ||
      partial.summarySource === 'memory_summary' ||
      partial.summarySource === 'table_db' ||
      partial.summarySource === 'auto'
        ? partial.summarySource
        : partial.useMemorySummary
          ? 'memory_summary'
          : 'auto',
    unlimitedInputChars: Boolean(partial.unlimitedInputChars),
    activePresetByCard:
      partial.activePresetByCard && typeof partial.activePresetByCard === 'object'
        ? { ...partial.activePresetByCard }
        : {},
  };
}

export interface SessionRuntime {
  conversationId: string;
  turnCount: number;
  lastUserInputHash: string;
  /** Tracks which card & preset had SessionStart injected into this conversation */
  sessionStartCardId?: string;
  sessionStartPresetId?: string;
  sessionStartPersonaSignature?: string;
  /** Lorebook entry key (`${bookId}:${uid}`) -> last turn injected */
  injectedLorebookTurns: Record<string, number>;
  lastStateInjectedHash: string;
  lastPostHistoryTurn: number;
  recentMessages: string[];
  variables: Record<string, string>;
  /** True MVU stat_data tree (initialized from [initvar] & updated via RFC 6902 JSON Patch) */
  statData: Record<string, unknown>;
  state: LiveCharacterState;
  latestOptions: Array<{ label: string; category: string; text: string }>;
  /** FIFO queue of pending Director Mode dispatches across concurrent RP windows (stored on shared 'default' session) */
  pendingDirectorQueue?: PendingDirectorDispatch[];
  /** Latest user input cached by PreInvocation in directorMode for the spawned subagent's SessionStart lorebook scan */
  pendingDirectorInput?: string;
  pendingDirectorInputAt?: number;
  /** Parent conversationId dispatched by Director Mode so story-writer loads & commits to the exact bound window */
  pendingDirectorConversationId?: string;
  /** Active conversationId for the in-flight story_commit_turn from a story-writer subagent */
  activeCommitConversationId?: string;
  /** Real user input staged by the side-pane reader so the main chat only receives a minimal floor-trigger signal */
  stagedSidePaneInput?: string;
  stagedSidePaneInputAt?: number;
  stagedSubmissionId?: string;
  /** Fallback user message captured by PreInvocation in case story_commit_turn omits userMessage */
  lastUserInputForCommit?: string;
  lastTurnPersona?: { storyKey: string; userName: string; userPersona: string; startedAt: number };
  scopedVariables?: ScopedVariablesBuckets;
  isAnalyzerSubagent?: boolean;
  pendingAnalyzerQueue?: PendingAnalyzerTaskJob[];
  activeAnalyzerJob?: PendingAnalyzerTaskJob;
  activeAnalyzerJobParts?: string[];
  analyzerDispatchCount?: number;
  pendingPlotPlan?: PendingPlotPlan;
  writerLease?: AgentLease;
  plannerLease?: AgentLease;
  lastIssuedCommitId?: string;
  lastDeltaPullTurnId?: string;
  pendingDirectorScriptPrompts?: Array<{ id?: string; position?: string; depth?: number; role?: string; content: string }>;
  /** Older sessions store true for the built-in or custom summary instruction, 'preset' when reusing preset summary. */
  memoryContractInjected?: boolean | 'preset';
  /** Stream-scoped MVU signature (`${cardId}#${slotId}|${hash}`) of blocks applied by latest story_commit_turn */
  lastCommittedMvuSignature?: string;
  /** Stream-scoped signature of MVU blocks already applied by PreInvocation fallback */
  lastFallbackMvuSignature?: string;
  /** Marks a subagent session unlocked by SessionStart as story-writer so PreInvocation never injects director prompts into it */
  isWriterSubagent?: boolean;
  /** Director Mode per-turn handshake state stored on the shared 'default' session to prevent duplicate dispatch on subagent wakeup */
  directorTurnState?: 'idle' | 'dispatched' | 'committed';
  /** Timestamp when story_commit_turn finished the latest director turn (used to suppress post-commit kill-tool PreInvocation echoes) */
  directorCommittedAt?: number;
  /** Unique USER_INPUT step stamp from transcript.jsonl (`step_index|created_at`) for exact per-turn PreInvocation deduplication */
  lastDispatchedUserStep?: string;
  /** Timestamp (`stagedSidePaneInputAt`) of the side-pane staged input already dispatched by PreInvocation */
  lastDispatchedStagedAt?: number;
  /** Per-conversation RP activation flag set by `/rp` and cleared by `/rp off`, keeping normal AGY chats 100% isolated */
  rpModeActive?: boolean;
  /** Per-conversation World-Forge activation flag set by `/forge` and cleared by `/forge off` (strictly isolated from `/rp`) */
  forgeModeActive?: boolean;
  /** Active World-Forge project ID bound to this `/forge` window */
  activeForgeProjectId?: string;
  /** Per-window independent card/slot/preset binding stored directly on this window's session file (zero config.json contention) */
  windowBinding?: WindowBinding;
  /** For a story-writer subagent session, records the parent RP conversationId it was dispatched from */
  parentConversationId?: string;
  /** Most recently `/rp`-activated conversationId (stored on shared 'default' session) for auto-binding story_open_panel */
  lastRpActivatedConversationId?: string;
  lastRpActivatedAt?: number;
  /** Active or most recent Auto-Director run state for this conversation window */
  autoRun?: AutoRunState;
  /** Pending Auto-Director turn metadata awaiting story_commit_turn from the spawned writer subagent */
  pendingAutoTurnMeta?: AutoTurnMeta;
  /** Timestamp set when the user clicks "Cancel reply" or "Stop Auto-Director" in the side pane; blocks any in-flight writer from committing a cancelled turn until a new turn is dispatched */
  turnCancelledAt?: number;
  /** Live background subagent heartbeat status shown in the side-pane top bar */
  activeTask?: BackgroundTaskStatus;
  /** Set on writer subagent session when Stop-hook plain-text commit is disabled for this specific turn (e.g. Auto-Director / Rewrite / MCP mode) */
  writerUsesMcpTool?: boolean;
  /** Parent card/slot/userMessage metadata cached on writer subagent session for Stop-hook plain-text commit */
  writerCardId?: string;
  writerSlotId?: string;
  writerUserMessage?: string;
  /** Ticket/turn ID already committed by Stop hook so second-round receipt stop exits cleanly */
  stopHookCommittedTurnId?: string;
  stopHookTicketId?: string;
  /** Host-verified writer subagent turn binding for leased writer reuse */
  writerTurnBinding?: { turnId: string; rootConversationId?: string; requiresDelta?: boolean };
  /** Monotonic epoch incremented on slot/card switch or rollback to invalidate stale leases */
  storyContextEpoch?: number;
  /** Most recently `/rp`-bound Antigravity conversationId so external IM Sidecar can invoke `agentapi send-message` */
  activeRpConversationId?: string;
  /** Origin of the currently staged/dispatched turn ('im' | 'ui' | 'chat') */
  lastTurnSource?: 'im' | 'ui' | 'chat';
  /** IM target that triggered the current/pending turn (for reply-to-origin routing & onlyReplyToImTurns) */
  lastTurnImTarget?: ImTargetRef;
  /** Interactive Director Console conversation history (strictly isolated from story floors & main chat) */
  directorChat?: DirectorChatMessage[];
  /** Per-window selected story tone chips (inspired by ST-Director-Planner) */
  directorToneTags?: string[];
  /** Per-window custom random event pool generated/edited in Director Console (inspired by random-event-director) */
  customEventPool?: CustomRandomEvent[];
  /** Staged director_advisor ticket ID awaiting Gatekeeper dispatch (keeps ticket ID out of main chat user input) */
  pendingDirectorAdvisorTicket?: string;
  /** Optional second serial `director_advisor` ticket ID for Two-Call Character-First -> Plot-Second planning */
  pendingDirectorAdvisorFollowUpTicket?: string;
  /** Remaining serial `director_advisor` steps in flight so UI spinner stays active across Call 1 -> Call 2 */
  directorPipelinePendingSteps?: number;
  /** Isolated Side-Pane Forge Console conversation history (zero main-window NSFW leak) */
  forgeChat?: ForgeConsoleMessage[];
  /** Currently staged incremental patch from world-forge awaiting side-pane approval */
  pendingForgePatch?: ForgeStagedPatch | null;
  /** Staged world_forge ticket ID awaiting Gatekeeper dispatch */
  pendingForgeTicket?: string;
  /** Persisted mounted reference file paths for the side-pane Forge Console */
  forgeSelectedRefs?: string[];
  /** Staged chapter_rewrite ticket ID awaiting Gatekeeper dispatch */
  pendingChapterRewriteTicket?: string;
}

export interface SessionSnapshot {
  id: string;
  title: string;
  cardId: string | null;
  presetId: string | null;
  state: LiveCharacterState;
  variables: Record<string, string>;
  recentMessages: string[];
  createdAt: string;
}

export interface WindowBinding {
  conversationId: string;
  cardId: string | null;
  slotId: string;
  presetId?: string | null;
  updatedAt: string;
}

export interface ChatSlotSummary {
  slotId: string;
  storyKey: string;
  label: string;
  turnCount: number;
  updatedAt: string;
}

export interface UserPersona {
  id: string;
  name: string;
  description: string;
}

export interface UserPersonaLibrary {
  activeId: string;
  profiles: UserPersona[];
}

export type UserPersonaChange =
  | { type: 'create'; name: string; description: string }
  | { type: 'edit'; id: string; name: string; description: string }
  | { type: 'activate' | 'delete'; id: string };

export interface RewriteEngineSettings {
  enabled: boolean;
  applyOnCommit?: boolean;
  activePreset?: string;
}

export interface TavernConfig {
  enabled: boolean;
  userName: string;
  userPersona: string;
  userPersonas?: UserPersonaLibrary;
  legacyUserName?: string;
  activeCardId: string | null;
  activePresetId: string | null;
  activeLorebookIds: string[];
  cooldownTurns: number;
  stateRefreshInterval: number;
  postHistoryRefreshInterval: number;
  enablePostHistoryInjection: boolean;
  /** When true, every side-pane send spawns a fresh background conversation with full re-assembled context */
  statelessPerTurn?: boolean;
  /** When true, main window PreInvocation skips heavy injection and relays user input to a disposable writer subagent */
  directorMode?: boolean;
  /** Writer subagent type dispatched by Director Mode per turn ('story-writer' isolated or built-in 'self') */
  directorSubagentType?: 'story-writer' | 'self';
  /** Optional model tier override for standard story-writer subagent dispatches */
  writerModel?: PeriodicAnalyzerSubagentModel;
  /** Preferred model tier for Auto-Director writer subagent dispatches */
  autoDirectorModel?: AutoWriterModel;
  /** Default Auto-Director preferences persisted across sessions */
  autoDirectorDefaults?: {
    turnMode: AutoTurnMode;
    maxTurns: number;
    pacingMode: AutoPacingMode;
    randomIntensity: RandomIntensity;
    stopOnGoal: boolean;
    stopOnCriticalDice: boolean;
  };
  /** UI visual scale percentage (80 - 130, default 100) */
  uiScale?: number;
  /** Narrative prose font size in px (12 - 22, default 14) */
  proseFontSize?: number;
  /** Narrative prose line height (1.4 - 2.2, default 1.7) */
  proseLineHeight?: number;
  /** Max reading width in px (0 = full width, e.g. 720 / 860 / 1000) */
  maxReadingWidth?: number;
  /** Align newly generated replies with the top of the reading pane */
  scrollToReplyStart?: boolean;
  /** Persistent toggle for ST display regex beautification */
  enableRegexBeautify?: boolean;
  /** Fallback handling ONLY for leftover custom XML tags not consumed by any preset/card regex */
  unknownTagMode?: 'fold' | 'keep' | 'hide';
  /** SillyTavern-style Author's Note injected near the end of story history */
  authorsNote?: string;
  authorsNoteEnabled?: boolean;
  /** Per-card active multi-playthrough chat slot id (`cardId -> slotId`, default `'default'`) */
  activeChatSlots?: Record<string, string>;
  /** Custom user-defined labels for chat slots (`storyKey -> custom label`) */
  slotLabels?: Record<string, string>;
  /** Per-conversation independent window bindings (`conversationId -> WindowBinding`) for multi-window RP */
  windowBindings?: Record<string, WindowBinding>;
  /** Selected opening greeting index per storyKey (0 = firstMessage, 1..N = alternateGreetings) */
  activeGreetingIndices?: Record<string, number>;
  /** Number of recent floors (user + assistant messages) shown by default before clicking "load earlier" (default 10 = 5 turns) */
  visibleFloorLimit?: number;
  /** Memory & sliding-window summary plugin configuration */
  memoryPlugin?: MemoryPluginConfig;
  /** Writer subagent commit mode: default 'plain_text_stop_hook' (zero-tool plain text auto-committed by Stop hook) or legacy 'mcp_tool' */
  writerCommitMode?: WriterCommitMode;
  /** Turns one story-writer subagent may serve before it is retired and respawned (default 8, 1 = no reuse, 0 = unlimited) */
  writerLeaseMaxTurns?: number;
  /** Context size (tokens) one story-writer subagent may reach before it is retired and respawned (default 100000, 0 = unlimited) */
  writerLeaseMaxContextTokens?: number;
  /** Turns one story-plot-planner subagent may serve before it is retired and respawned (default 8, 0 = unlimited) */
  plannerLeaseMaxTurns?: number;
  /** Context size (tokens) one story-plot-planner subagent may reach before it is retired and respawned (default 100000, 0 = unlimited) */
  plannerLeaseMaxContextTokens?: number;
  /** Pre-prompt sensitive-word to Taiwan Bopomofo (注音符号) filter configuration */
  sensitiveWordFilter?: SensitiveWordFilterConfig;
  /** Optional random prefix calibration corpus injection configuration */
  promptPadding?: PromptPaddingConfig;
  /** Veridis-Rewrite v3.6.3 compatible anti-cliché vocabulary rewrite settings */
  rewriteEngine?: RewriteEngineSettings;
  /** Structured memory table database configuration */
  tableDatabase?: TableDatabaseConfig;
  /** Periodic archive analyzer configuration */
  periodicAnalyzer?: PeriodicAnalyzerConfig;
  /** Pre-generation QRF plot planner configuration */
  plotPlanner?: PlotPlannerConfig;
  /** External IM two-way bridge configuration (non-secret settings; secrets live in im-secrets.json) */
  imBridge?: ImBridgeConfig;
  /** Manga-to-Canon-Shelf multimodal ingestion configuration (API key stored separately in manga-secrets.json) */
  mangaIngest?: MangaIngestConfig;
}

export type MangaIngestExecutor = 'external_api' | 'subagent';

export interface MangaIngestConfig {
  executor: MangaIngestExecutor;
  /** OpenAI-compatible Vision endpoint base URL (e.g. https://codex.ximuai.com/v1) */
  apiBaseUrl: string;
  /** Multimodal vision model ID (e.g. glm-5.3-flash, gemini-2.5-flash, gpt-4o-mini) */
  model: string;
  /** Subagent model tier when executor === 'subagent' */
  subagentModel: PeriodicAnalyzerSubagentModel;
  /** Pages per batch (1 - 6, recommended 4) */
  batchSize: number;
  /** Parallel batch requests per chapter (1 - 4, default 2) */
  concurrency: number;
  /** Keep original Japanese lines alongside Chinese translation for key bubbles */
  bilingualDialogue: boolean;
  temperature?: number;
  maxTokens?: number;
  /** Per-series character appearance roster (`seriesTitleOrId -> roster text`) */
  visualRosterBySeries?: Record<string, string>;
}

export interface MangaIngestSecrets {
  apiKey?: string;
}

export interface MangaIngestJobStatus {
  jobId: string;
  state: 'idle' | 'running' | 'done' | 'stopped' | 'error';
  seriesId?: string;
  seriesTitle: string;
  totalChapters: number;
  completedChapters: number;
  currentChapterTitle?: string;
  totalBatches: number;
  completedBatches: number;
  logs: string[];
  error?: string;
  startedAt: number;
  updatedAt: number;
}

export function createDefaultMangaIngestConfig(): MangaIngestConfig {
  return {
    executor: 'external_api',
    apiBaseUrl: '',
    model: 'glm-5.3-flash',
    subagentModel: 'flash',
    batchSize: 4,
    concurrency: 2,
    bilingualDialogue: false,
    temperature: 0.2,
    maxTokens: 4096,
    visualRosterBySeries: {},
  };
}

export function resolveMangaIngestConfig(partial?: Partial<MangaIngestConfig> | null): MangaIngestConfig {
  const def = createDefaultMangaIngestConfig();
  if (!partial || typeof partial !== 'object') return def;
  const clamp = (v: unknown, fb: number, min: number, max: number) =>
    typeof v === 'number' && Number.isFinite(v) ? Math.max(min, Math.min(max, Math.round(v))) : fb;
  const subModel =
    partial.subagentModel === 'flash_lite' ||
    partial.subagentModel === 'pro' ||
    partial.subagentModel === 'inherit'
      ? partial.subagentModel
      : 'flash';
  const roster: Record<string, string> = {};
  if (partial.visualRosterBySeries && typeof partial.visualRosterBySeries === 'object') {
    for (const [k, v] of Object.entries(partial.visualRosterBySeries)) {
      if (typeof v === 'string' && k.trim()) roster[k.trim()] = v;
    }
  }
  return {
    executor: partial.executor === 'subagent' ? 'subagent' : 'external_api',
    apiBaseUrl: typeof partial.apiBaseUrl === 'string' ? partial.apiBaseUrl.trim().replace(/\/+$/, '') : def.apiBaseUrl,
    model: typeof partial.model === 'string' && partial.model.trim() ? partial.model.trim() : def.model,
    subagentModel: subModel,
    batchSize: clamp(partial.batchSize, def.batchSize, 1, 6),
    concurrency: clamp(partial.concurrency, def.concurrency, 1, 4),
    bilingualDialogue: Boolean(partial.bilingualDialogue),
    temperature:
      typeof partial.temperature === 'number' && Number.isFinite(partial.temperature)
        ? Math.max(0, Math.min(1.5, partial.temperature))
        : def.temperature,
    maxTokens: clamp(partial.maxTokens, def.maxTokens ?? 4096, 512, 32768),
    visualRosterBySeries: roster,
  };
}

export type ImProvider = 'telegram' | 'feishu' | 'discord' | 'matrix';
export type ImInboundMode = 'auto' | 'sidecar' | 'relay' | 'outbound_only';
export type ImOutputContentMode = 'clean' | 'raw' | 'summary';
export type ImStatsDetailLevel = 'mvu' | 'basic';
export type ImDiscordDisplayStyle = 'prose' | 'embed' | 'plain';

export interface ImOutputFormatConfig {
  mode: ImOutputContentMode;
  includeThinking: boolean;
  includeHeader: boolean;
  includeStats: boolean;
  statsDetail?: ImStatsDetailLevel;
  includeOptions: boolean;
  includeSummary: boolean;
  stripHtmlWidgets: boolean;
  stripCustomTags: boolean;
  maxChunkChars: number;
}

export interface ImTelegramConfig {
  apiBaseUrl: string;
  defaultChatId: string;
  allowedChatIds: string[];
  pollTimeoutSec?: number;
}

export interface ImFeishuConfig {
  domain: 'feishu' | 'lark';
  appId: string;
  defaultChatId: string;
  defaultReceiveIdType?: 'chat_id' | 'open_id';
  allowedChatIds: string[];
}

export interface ImDiscordConfig {
  apiBaseUrl: string;
  gatewayUrl?: string;
  defaultChannelId: string;
  allowedChannelIds: string[];
  allowedUserIds: string[];
  displayStyle?: ImDiscordDisplayStyle;
  useEmbeds?: boolean;
  quoteDialogue?: boolean;
  spoilerThinking?: boolean;
  attachAvatar?: boolean;
  enableButtons?: boolean;
  enableTypingFeedback?: boolean;
  embedColor?: number;
}

export interface ImMatrixConfig {
  homeserverUrl: string;
  botUserId?: string;
  defaultRoomId: string;
  allowedRoomIds: string[];
  allowedSenderIds: string[];
  syncTimeoutMs?: number;
}

export interface ImBridgeConfig {
  enabled: boolean;
  provider: ImProvider;
  inboundMode: ImInboundMode;
  inboundEnabled: boolean;
  outboundEnabled: boolean;
  onlyReplyToImTurns: boolean;
  processOutput?: boolean;
  outputFormat: ImOutputFormatConfig;
  telegram: ImTelegramConfig;
  feishu: ImFeishuConfig;
  discord: ImDiscordConfig;
  matrix: ImMatrixConfig;
}

export interface ImBridgeSecrets {
  telegramBotToken?: string;
  feishuAppSecret?: string;
  discordBotToken?: string;
  matrixAccessToken?: string;
}

export interface ImTargetRef {
  provider: ImProvider;
  chatId: string;
  receiveIdType?: 'chat_id' | 'open_id';
  replyToMessageId?: string;
}

export interface ImInboundAttachment {
  fileId: string;
  fileName: string;
  mimeType?: string;
  fileSize?: number;
}

export interface ImQueuedInboundMessage {
  id: string;
  provider: ImProvider;
  chatId: string;
  receiveIdType?: 'chat_id' | 'open_id';
  senderId?: string;
  senderName?: string;
  messageId: string;
  text: string;
  attachment?: ImInboundAttachment;
  receivedAt: number;
}

export interface ImProcessProgressState {
  provider: ImProvider;
  chatId: string;
  receiveIdType?: 'chat_id' | 'open_id';
  messageId?: string;
  editable: boolean;
  stage: 'started' | 'planning' | 'background' | 'background_done';
  text: string;
  noteText?: string;
  floor?: number;
  background?: { tableDb: number; ruby: number };
  updatedAt: number;
}

export interface ImBridgeRuntimeState {
  sidecarHeartbeatAt?: number;
  sidecarPid?: number;
  relayHeartbeatAt?: number;
  activeInboundOwner?: 'sidecar' | 'relay' | 'none';
  connectionState?: 'idle' | 'connecting' | 'connected' | 'error';
  connectionError?: string;
  telegramLastUpdateId?: number;
  matrixNextBatch?: string;
  processedMessageIds?: string[];
  pendingQueue?: ImQueuedInboundMessage[];
  lastInboundAt?: number;
  lastInboundPreview?: string;
  lastOutboundAt?: number;
  lastOutboundStatus?: 'ok' | 'error' | 'skipped';
  lastOutboundDetail?: string;
  lastOutboundTurnId?: string;
  lastOutboundChunks?: number;
  progress?: ImProcessProgressState;
  progressBackgroundDoneAt?: number;
}

export function createDefaultImOutputFormat(): ImOutputFormatConfig {
  return {
    mode: 'clean',
    includeThinking: false,
    includeHeader: true,
    includeStats: false,
    statsDetail: 'mvu',
    includeOptions: true,
    includeSummary: false,
    stripHtmlWidgets: true,
    stripCustomTags: true,
    maxChunkChars: 3800,
  };
}

export function createDefaultImBridgeConfig(): ImBridgeConfig {
  return {
    enabled: false,
    provider: 'telegram',
    inboundMode: 'auto',
    inboundEnabled: true,
    outboundEnabled: true,
    onlyReplyToImTurns: false,
    processOutput: true,
    outputFormat: createDefaultImOutputFormat(),
    telegram: {
      apiBaseUrl: 'https://api.telegram.org',
      defaultChatId: '',
      allowedChatIds: [],
      pollTimeoutSec: 25,
    },
    feishu: {
      domain: 'feishu',
      appId: '',
      defaultChatId: '',
      defaultReceiveIdType: 'chat_id',
      allowedChatIds: [],
    },
    discord: {
      apiBaseUrl: 'https://discord.com/api/v10',
      gatewayUrl: '',
      defaultChannelId: '',
      allowedChannelIds: [],
      allowedUserIds: [],
      displayStyle: 'prose',
      useEmbeds: false,
      quoteDialogue: true,
      spoilerThinking: true,
      attachAvatar: true,
      enableButtons: true,
      enableTypingFeedback: true,
      embedColor: 0xc9a26b,
    },
    matrix: {
      homeserverUrl: 'https://matrix.org',
      botUserId: '',
      defaultRoomId: '',
      allowedRoomIds: [],
      allowedSenderIds: [],
      syncTimeoutMs: 25_000,
    },
  };
}

export function resolveImBridgeConfig(partial?: Partial<ImBridgeConfig>): ImBridgeConfig {
  const def = createDefaultImBridgeConfig();
  if (!partial) return def;
  const rawMaxChunk = partial.outputFormat?.maxChunkChars;
  const maxChunkChars =
    typeof rawMaxChunk === 'number' && Number.isFinite(rawMaxChunk)
      ? Math.max(500, Math.min(4096, Math.round(rawMaxChunk)))
      : def.outputFormat.maxChunkChars;
  const rawPollTimeout = partial.telegram?.pollTimeoutSec;
  const pollTimeoutSec =
    typeof rawPollTimeout === 'number' && Number.isFinite(rawPollTimeout)
      ? Math.max(5, Math.min(50, Math.round(rawPollTimeout)))
      : def.telegram.pollTimeoutSec;
  const rawSyncTimeout = partial.matrix?.syncTimeoutMs;
  const syncTimeoutMs =
    typeof rawSyncTimeout === 'number' && Number.isFinite(rawSyncTimeout)
      ? Math.max(5_000, Math.min(50_000, Math.round(rawSyncTimeout)))
      : def.matrix.syncTimeoutMs;
  const provider: ImProvider =
    partial.provider === 'feishu' ||
    partial.provider === 'discord' ||
    partial.provider === 'matrix'
      ? partial.provider
      : 'telegram';
  return {
    enabled: Boolean(partial.enabled),
    provider,
    inboundMode:
      partial.inboundMode === 'sidecar' ||
      partial.inboundMode === 'relay' ||
      partial.inboundMode === 'outbound_only'
        ? partial.inboundMode
        : 'auto',
    inboundEnabled: partial.inboundEnabled ?? def.inboundEnabled,
    outboundEnabled: partial.outboundEnabled ?? def.outboundEnabled,
    onlyReplyToImTurns: Boolean(partial.onlyReplyToImTurns),
    processOutput: partial.processOutput ?? def.processOutput,
    outputFormat: {
      mode:
        partial.outputFormat?.mode === 'raw' || partial.outputFormat?.mode === 'summary'
          ? partial.outputFormat.mode
          : 'clean',
      includeThinking: Boolean(partial.outputFormat?.includeThinking),
      includeHeader: partial.outputFormat?.includeHeader ?? def.outputFormat.includeHeader,
      includeStats: Boolean(partial.outputFormat?.includeStats),
      statsDetail: partial.outputFormat?.statsDetail === 'basic' ? 'basic' : 'mvu',
      includeOptions: partial.outputFormat?.includeOptions ?? def.outputFormat.includeOptions,
      includeSummary: Boolean(partial.outputFormat?.includeSummary),
      stripHtmlWidgets: partial.outputFormat?.stripHtmlWidgets ?? def.outputFormat.stripHtmlWidgets,
      stripCustomTags: partial.outputFormat?.stripCustomTags ?? def.outputFormat.stripCustomTags,
      maxChunkChars,
    },
    telegram: {
      apiBaseUrl: (partial.telegram?.apiBaseUrl || def.telegram.apiBaseUrl).trim().replace(/\/+$/, ''),
      defaultChatId: (partial.telegram?.defaultChatId ?? '').trim(),
      allowedChatIds: Array.isArray(partial.telegram?.allowedChatIds)
        ? partial.telegram.allowedChatIds.map((id) => String(id).trim()).filter(Boolean)
        : [],
      pollTimeoutSec,
    },
    feishu: {
      domain: partial.feishu?.domain === 'lark' ? 'lark' : 'feishu',
      appId: (partial.feishu?.appId ?? '').trim(),
      defaultChatId: (partial.feishu?.defaultChatId ?? '').trim(),
      defaultReceiveIdType: partial.feishu?.defaultReceiveIdType === 'open_id' ? 'open_id' : 'chat_id',
      allowedChatIds: Array.isArray(partial.feishu?.allowedChatIds)
        ? partial.feishu.allowedChatIds.map((id) => String(id).trim()).filter(Boolean)
        : [],
    },
    discord: (() => {
      const explicitStyle = partial.discord?.displayStyle;
      const displayStyle: ImDiscordDisplayStyle =
        explicitStyle === 'prose' || explicitStyle === 'embed' || explicitStyle === 'plain'
          ? explicitStyle
          : partial.discord?.useEmbeds === true
            ? 'embed'
            : partial.discord?.useEmbeds === false
              ? 'plain'
              : def.discord.displayStyle!;
      return {
        apiBaseUrl: (partial.discord?.apiBaseUrl || def.discord.apiBaseUrl).trim().replace(/\/+$/, ''),
        gatewayUrl: (partial.discord?.gatewayUrl ?? '').trim(),
        defaultChannelId: (partial.discord?.defaultChannelId ?? '').trim(),
        allowedChannelIds: Array.isArray(partial.discord?.allowedChannelIds)
          ? partial.discord.allowedChannelIds.map((id) => String(id).trim()).filter(Boolean)
          : [],
        allowedUserIds: Array.isArray(partial.discord?.allowedUserIds)
          ? partial.discord.allowedUserIds.map((id) => String(id).trim()).filter(Boolean)
          : [],
        displayStyle,
        useEmbeds: displayStyle === 'embed',
        quoteDialogue: partial.discord?.quoteDialogue ?? def.discord.quoteDialogue,
        spoilerThinking: partial.discord?.spoilerThinking ?? def.discord.spoilerThinking,
        attachAvatar: partial.discord?.attachAvatar ?? def.discord.attachAvatar,
        enableButtons: partial.discord?.enableButtons ?? def.discord.enableButtons,
        enableTypingFeedback: partial.discord?.enableTypingFeedback ?? def.discord.enableTypingFeedback,
        embedColor:
          typeof partial.discord?.embedColor === 'number' && Number.isFinite(partial.discord.embedColor)
            ? Math.max(0, Math.min(0xffffff, Math.round(partial.discord.embedColor)))
            : def.discord.embedColor,
      };
    })(),
    matrix: {
      homeserverUrl: (partial.matrix?.homeserverUrl || def.matrix.homeserverUrl).trim().replace(/\/+$/, ''),
      botUserId: (partial.matrix?.botUserId ?? '').trim(),
      defaultRoomId: (partial.matrix?.defaultRoomId ?? '').trim(),
      allowedRoomIds: Array.isArray(partial.matrix?.allowedRoomIds)
        ? partial.matrix.allowedRoomIds.map((id) => String(id).trim()).filter(Boolean)
        : [],
      allowedSenderIds: Array.isArray(partial.matrix?.allowedSenderIds)
        ? partial.matrix.allowedSenderIds.map((id) => String(id).trim()).filter(Boolean)
        : [],
      syncTimeoutMs,
    },
  };
}

export function resolveDirectorSubagentTypes(
  raw?: string | null,
): { writerType: string; analyzerType: string; plannerType: string } {
  if (raw === 'self') {
    return { writerType: 'self', analyzerType: 'story-analyzer', plannerType: 'story-plot-planner' };
  }
  return {
    writerType: 'story-writer',
    analyzerType: 'story-analyzer',
    plannerType: 'story-plot-planner',
  };
}

export function resolveDirectorWriterModel(
  raw?: unknown,
): PeriodicAnalyzerSubagentModel | undefined {
  return raw === 'flash' || raw === 'flash_lite' || raw === 'pro' || raw === 'inherit'
    ? raw
    : undefined;
}

export function createDefaultState(): LiveCharacterState {
  return {
    location: '',
    timeOfDay: '',
    mood: '',
    outfit: '',
    affection: 0,
    inventory: [],
    activeGoals: [],
    customFields: {},
    summary: '',
    updatedAt: new Date().toISOString(),
  };
}

export function createDefaultConfig(): TavernConfig {
  return {
    enabled: true,
    userName: 'User',
    userPersona: '',
    activeCardId: null,
    activePresetId: null,
    activeLorebookIds: [],
    cooldownTurns: 3,
    stateRefreshInterval: 3,
    postHistoryRefreshInterval: 0,
    enablePostHistoryInjection: true,
    statelessPerTurn: false,
    directorMode: true,
    directorSubagentType: 'story-writer',
    autoDirectorModel: 'inherit',
    autoDirectorDefaults: {
      turnMode: 'auto',
      maxTurns: 5,
      pacingMode: 'focus',
      randomIntensity: 'low',
      stopOnGoal: true,
      stopOnCriticalDice: true,
    },
    uiScale: 100,
    proseFontSize: 14,
    proseLineHeight: 1.7,
    maxReadingWidth: 0,
    scrollToReplyStart: false,
    enableRegexBeautify: true,
    unknownTagMode: 'fold',
    authorsNote: '',
    authorsNoteEnabled: false,
    activeChatSlots: {},
  };
}
