export type TablePlacementPosition = 'before_char' | 'after_char' | 'at_depth_as_system' | 'in_chat';

/** Model tiers accepted by `invoke_subagent` and by an agent's `model:` frontmatter. */
export type SubagentModelTier = 'flash' | 'flash_lite' | 'pro' | 'inherit';

export interface TableEntryPlacement {
  position: TablePlacementPosition;
  depth: number;
  order: number;
}

export interface TableSheetSourceData {
  note: string;
  initNode: string;
  insertNode: string;
  updateNode: string;
  deleteNode: string;
  /** Optional SQL DDL kept purely for community shujuku template round-trip compatibility */
  ddl?: string;
}

export interface TableSheetUpdateConfig {
  /** -1 = inherit global; >0 = context turn depth */
  contextDepth: number;
  /** -1 = inherit global; 0 = manual only (disable auto update); >0 = update every N new AI floors */
  updateFrequency: number;
  /** -1 = inherit global; >0 = max floors processed per batch */
  batchSize: number;
  /** -1 = inherit global; >=0 = skip latest N floors before updating */
  skipFloors: number;
  /** -1 = default group; >=0 = explicit batch group ID */
  groupId: number;
  /** Optional sendLatestRows hint from community templates */
  sendLatestRows?: number;
  /** Optional UI sentinel preserved for template round-trip */
  uiSentinel?: number;
}

export type TableExtraIndexColumnMode = 'both' | 'index_only';

export interface TableSheetExportConfig {
  enabled: boolean;
  splitByRow: boolean;
  entryName: string;
  entryType: 'constant' | 'keyword';
  /** Comma-separated column names (or literal keywords) used as green-light keys */
  keywords: string;
  preventRecursion: boolean;
  /** Supports `$1` placeholder for rendered markdown table or row */
  injectionTemplate: string;
  extraIndexEnabled: boolean;
  extraIndexEntryName: string;
  extraIndexColumns: string[];
  extraIndexColumnModes: Record<string, TableExtraIndexColumnMode>;
  extraIndexInjectionTemplate: string;
  entryPlacement: TableEntryPlacement;
  extraIndexPlacement: TableEntryPlacement;
  fixedEntryPlacement?: TableEntryPlacement;
  fixedIndexPlacement?: TableEntryPlacement;
}

export interface TableSheet {
  uid: string;
  name: string;
  orderNo: number;
  /** Optional template domain/type/enable flags preserved for compatibility */
  domain?: string;
  type?: string;
  enable?: boolean;
  required?: boolean;
  /**
   * 2D string array matching shujuku format:
   * - content[0] = ['row_id', col1Header, col2Header, ...]
   * - content[1..N] = [rowIdStr, val1, val2, ...]
   */
  content: string[][];
  sourceData: TableSheetSourceData;
  updateConfig: TableSheetUpdateConfig;
  exportConfig: TableSheetExportConfig;
}

export interface TableTemplateDocument {
  sheets: TableSheet[];
  mate?: Record<string, unknown>;
}

export interface TableFloorSnapshot {
  ordinal: number;
  capturedAt: string;
  sheets: Record<string, string[][]>;
  lastProcessedOrdinalBySheet: Record<string, number>;
}

export interface TableDbRunLogEntry {
  at: number;
  kind: 'table_db' | 'plot_plan';
  label: string;
  ok: boolean;
  executor: 'subagent' | 'external_api';
  reason?: string;
  floorsRead?: string;
  appliedOps?: number;
}

export interface StoryTableDatabaseState {
  storyKey: string;
  cardId: string;
  /** Active template name or id */
  templateName: string;
  /** Ordered sheet keys (`sheet_*`) */
  sheetOrder: string[];
  /** Sheet map keyed by `sheet.uid` */
  sheets: Record<string, TableSheet>;
  /** Preserved template mate block */
  mate?: Record<string, unknown>;
  /** Independent per-sheet processed floor frontier (AI ordinal, opening=#1 when present) */
  lastProcessedOrdinalBySheet: Record<string, number>;
  /** Locked row IDs per sheet UID (protected from AI updateRow/deleteRow) */
  lockedRowsBySheet: Record<string, string[]>;
  /** Per-floor snapshots for atomic rollback/delete/branch sync */
  floorSnapshots: Record<number, TableFloorSnapshot>;
  /** Recent execution logs (capped) */
  logs: TableDbRunLogEntry[];
  updatedAt: string;
}

export interface TableDatabaseConfig {
  /** Master enable switch (false = strict zero-footprint: 0 reads, 0 writes, 0 injections, 0 calls) */
  enabled: boolean;
  /** Global default update frequency (update every N new AI floors, default 1) */
  autoUpdateFrequency: number;
  /** Global default context depth (number of recent floors included as context, default 3) */
  autoUpdateThreshold: number;
  /** Global default floors per fill batch when catching up (default 3) */
  updateBatchSize: number;
  /** Global default floors to skip from the very latest message (default 0) */
  skipUpdateFloors: number;
  /** Number of latest chronicle rows kept as constant blue-light entries (default 3; 0 disables) */
  recentChronicleBlueLightCount: number;
  /** Enforce chronicle AM0001 monotonic index code sequence (default true) */
  specialIndexLockEnabled: boolean;
  /** Optional model ID override when using shared external_api executor */
  externalModelOverride?: string;
  /** Worldbook token budget for DB-projected virtual lorebook (default 16384 so high-order DB entries never starve card lore) */
  worldbookTokenBudget: number;
  /** Stored custom template JSON string (imported shujuku template); empty = built-in 8 default sheets */
  customTemplateJson?: string;
  /** Display name of active template */
  customTemplateName?: string;
}

export interface PlotPlannerConfig {
  /** Master enable switch for the story director / stage-goal generator (requires directorMode; false = strict zero-footprint) */
  enabled: boolean;
  /** Recent story turns fed to the director (default 6) */
  contextTurns: number;
  /** Include active TableDB summary + chronicle index when TableDB is enabled (default true) */
  includeTableDbContext: boolean;
  /** Automatically promote AM000x chronicle rows named by the director to temporary blue-light (default true) */
  enableChronicleRecall: boolean;
  /** Custom system prompt override (empty = clean-room default director prompt) */
  customPrompt: string;
  /** Model tier passed to invoke_subagent for the director subagent (default 'inherit') */
  subagentModel?: SubagentModelTier;
  /** Optional model ID override when using shared external_api executor */
  externalModelOverride?: string;
  /** Fixed scheduling interval in committed floors (same default as RUBY's director cycleLength: 20) */
  interval: number;
  /** Adaptive mode: the director may pick the next interval itself ("下次刷新: K", 2..maxInterval) */
  adaptive: boolean;
  /** Upper bound of the adaptive interval (default 60, same as RUBY's aggressive range) */
  maxInterval: number;
  /** Retries when the director output cannot be parsed (default 2, same as RUBY's retryLimit) */
  retryLimit: number;
  /** Minimum floors between two director runs; 0 = no limit (same default as RUBY's minSpacing) */
  minSpacing: number;
  /** Short-term goal stall threshold: unchanged for N floors → the next run must rewrite it (0 = off) */
  stallFloors: number;
}

export interface PendingPlotPlan {
  inputHash: string;
  planText: string;
  recalledCodes: string[];
  /** World-book entries the planner named in `<lore>`; injected in full to this turn's writer only */
  promotedLore?: Array<{ bookId: string; uid: string; comment: string }>;
  createdAt: number;
  storyKey: string;
}

export const DEFAULT_TABLE_DATABASE_CONFIG: TableDatabaseConfig = {
  enabled: false,
  autoUpdateFrequency: 1,
  autoUpdateThreshold: 3,
  updateBatchSize: 3,
  skipUpdateFloors: 0,
  recentChronicleBlueLightCount: 3,
  specialIndexLockEnabled: true,
  externalModelOverride: '',
  worldbookTokenBudget: 16384,
  customTemplateJson: '',
  customTemplateName: '',
};

export const DEFAULT_PLOT_PLANNER_CONFIG: PlotPlannerConfig = {
  enabled: true,
  contextTurns: 6,
  includeTableDbContext: true,
  enableChronicleRecall: true,
  customPrompt: '',
  subagentModel: 'inherit',
  externalModelOverride: '',
  interval: 20,
  adaptive: false,
  maxInterval: 60,
  retryLimit: 2,
  minSpacing: 0,
  stallFloors: 40,
};

function clampInt(val: unknown, fallback: number, min: number, max: number): number {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

/** Falls back to `fallback` for anything that is not one of the 4 tiers the host accepts. */
export function resolveSubagentModelTier(raw: unknown, fallback: SubagentModelTier): SubagentModelTier {
  return raw === 'flash' || raw === 'flash_lite' || raw === 'pro' || raw === 'inherit' ? raw : fallback;
}

export function resolveTableDatabaseConfig(
  raw?: Partial<TableDatabaseConfig> | null,
): TableDatabaseConfig {
  const r = raw && typeof raw === 'object' ? raw : {};
  return {
    enabled: r.enabled !== false,
    autoUpdateFrequency: clampInt(r.autoUpdateFrequency, DEFAULT_TABLE_DATABASE_CONFIG.autoUpdateFrequency, 1, 50),
    autoUpdateThreshold: clampInt(r.autoUpdateThreshold, DEFAULT_TABLE_DATABASE_CONFIG.autoUpdateThreshold, 1, 50),
    updateBatchSize: clampInt(r.updateBatchSize, DEFAULT_TABLE_DATABASE_CONFIG.updateBatchSize, 1, 20),
    skipUpdateFloors: clampInt(r.skipUpdateFloors, DEFAULT_TABLE_DATABASE_CONFIG.skipUpdateFloors, 0, 20),
    recentChronicleBlueLightCount: clampInt(
      r.recentChronicleBlueLightCount,
      DEFAULT_TABLE_DATABASE_CONFIG.recentChronicleBlueLightCount,
      0,
      30,
    ),
    specialIndexLockEnabled: r.specialIndexLockEnabled !== false,
    externalModelOverride: typeof r.externalModelOverride === 'string' ? r.externalModelOverride.trim() : '',
    worldbookTokenBudget: clampInt(
      r.worldbookTokenBudget,
      DEFAULT_TABLE_DATABASE_CONFIG.worldbookTokenBudget,
      2048,
      65536,
    ),
    customTemplateJson: typeof r.customTemplateJson === 'string' ? r.customTemplateJson : '',
    customTemplateName: typeof r.customTemplateName === 'string' ? r.customTemplateName.trim() : '',
  };
}

export function resolvePlotPlannerConfig(
  raw?: Partial<PlotPlannerConfig> | null,
): PlotPlannerConfig {
  const r = raw && typeof raw === 'object' ? raw : {};
  return {
    enabled: r.enabled !== false,
    contextTurns: clampInt(r.contextTurns, DEFAULT_PLOT_PLANNER_CONFIG.contextTurns, 1, 30),
    includeTableDbContext: r.includeTableDbContext !== false,
    enableChronicleRecall: r.enableChronicleRecall !== false,
    customPrompt: typeof r.customPrompt === 'string' ? r.customPrompt : '',
    subagentModel: resolveSubagentModelTier(r.subagentModel, 'inherit'),
    externalModelOverride: typeof r.externalModelOverride === 'string' ? r.externalModelOverride.trim() : '',
    interval: clampInt(r.interval, DEFAULT_PLOT_PLANNER_CONFIG.interval, 1, 200),
    adaptive: r.adaptive === true,
    maxInterval: clampInt(r.maxInterval, DEFAULT_PLOT_PLANNER_CONFIG.maxInterval, 2, 60),
    retryLimit: clampInt(r.retryLimit, DEFAULT_PLOT_PLANNER_CONFIG.retryLimit, 0, 5),
    minSpacing: clampInt(r.minSpacing, DEFAULT_PLOT_PLANNER_CONFIG.minSpacing, 0, 60),
    stallFloors: clampInt(r.stallFloors, DEFAULT_PLOT_PLANNER_CONFIG.stallFloors, 0, 200),
  };
}
