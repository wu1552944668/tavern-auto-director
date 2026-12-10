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
  buttons?: TavernHelperScriptButton[];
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
}

export interface Preset {
  id: string;
  name: string;
  prompts: PresetPromptItem[];
  regexScripts: RegexScript[];
  tavernHelperScripts?: TavernHelperScript[];
  samplingMeta: Record<string, unknown>;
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
  | 'user_stopped';

export interface AutoTurnMeta {
  runId: string;
  runMode?: AutoRunMode;
  turnIndex: number;
  plannedTurns: number;
  maxTurns: number;
  pacingMode: AutoPacingMode;
  focusRole: string;
  isNarratorTurn: boolean;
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

export interface DirectorBranchOption {
  label: string;
  direction: string;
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
  narrative: string;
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
  options?: Array<{ label: string; category: string; text: string }>;
  /** Auto-Director metadata (displayed as side-pane badges; never echoed with prose in main chat) */
  isAutoTurn?: boolean;
  autoRunId?: string;
  focusRole?: string;
  isNarratorTurn?: boolean;
  diceEvent?: DiceEventRecord;
  neutralBrief?: string;
  brakeReason?: AutoBrakeReason;
  /** Saved pre-rewrite chapter/floor text so the user can 1-click undo an annotated rewrite */
  previousNarrative?: string;
  lastRewriteNote?: string;
  createdAt: string;
}

export interface MemoryPluginConfig {
  /** Master toggle for per-turn summary prompt injection & sliding-window history compression */
  enabled: boolean;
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
}

export interface ForgeStagedPatch {
  id: string;
  targetType: 'card' | 'lorebook' | 'embedded_lorebook';
  targetId: string;
  targetName: string;
  summary: string;
  lorebookOps?: ForgeLorebookPatchOp[];
  cardPatch?: ForgeCardFieldPatch;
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
  /** Optional Auto-Director metadata attached when staged via story_stage_auto_turn */
  autoTurnMeta?: AutoTurnMeta;
  /** Optional Forge Console task payload (kept strictly private from main chat) */
  forgeTask?: ForgeConsoleTask;
  /** Optional in-place Chapter Annotated Rewrite payload */
  chapterRewriteTask?: ChapterRewriteTask;
}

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

export interface SessionRuntime {
  conversationId: string;
  turnCount: number;
  lastUserInputHash: string;
  /** Tracks which card & preset had SessionStart injected into this conversation */
  sessionStartCardId?: string;
  sessionStartPresetId?: string;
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
  /** Fallback user message captured by PreInvocation in case story_commit_turn omits userMessage */
  lastUserInputForCommit?: string;
  /** Tracks whether [Memory Summary Contract] has already been injected in this session */
  memoryContractInjected?: boolean;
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
  /** Interactive Director Console conversation history (strictly isolated from story floors & main chat) */
  directorChat?: DirectorChatMessage[];
  /** Per-window selected story tone chips (inspired by ST-Director-Planner) */
  directorToneTags?: string[];
  /** Per-window custom random event pool generated/edited in Director Console (inspired by random-event-director) */
  customEventPool?: CustomRandomEvent[];
  /** Staged director_advisor ticket ID awaiting Gatekeeper dispatch (keeps ticket ID out of main chat user input) */
  pendingDirectorAdvisorTicket?: string;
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

export interface TavernConfig {
  enabled: boolean;
  userName: string;
  userPersona: string;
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
    enableRegexBeautify: true,
    unknownTagMode: 'fold',
    authorsNote: '',
    authorsNoteEnabled: false,
    activeChatSlots: {},
  };
}
