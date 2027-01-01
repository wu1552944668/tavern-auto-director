import crypto from 'node:crypto';
import { stripThinkingBlocks } from './table-db-engine.js';
import { extractPromotedLoreCodes, extractRecalledChronicleCodes } from './plot-planner.js';
import {
  extractAndStripChronicleBlock,
  mergeKeyFacts,
  normalizeKeyFacts,
  sanitizeChronicleSpineText,
  validateChronicleFormat,
} from './chronicle-spine.js';
import {
  buildCharacterMatrixWriterTailContract,
  cloneCharacterMatrix,
  computeCharacterMatrixDeliveryDigests,
  extractAndStripCharacterStateUpdates,
  formatActivePhasedStagePromptBlock,
  formatCharacterMatrixDeltaBlock,
  formatCharacterMatrixPromptBlock,
  mergeCharacterMatrix,
  type CharacterMatrixFormatOptions,
  type PartialCharacterNodeUpdate,
} from './character-matrix.js';
import type { DirectorGoalSet, DirectorTrackMode, StoryDirectorState, StoryTurn } from './types.js';

/**
 * Story director (阶段目标生成器) core: scheduling, output parsing and the goal ledger.
 *
 * The director replaces the old per-turn QRF scene planner. Like RUBY's director it runs on a cycle
 * (fixed interval in committed floors, or an adaptive interval the model picks itself) and keeps a
 * persistent product: the goal ledger (long / mid / short term + next step) and the latest directive.
 */

/** Long-prose default cycle (5 floors ≈ 10k–15k chars; adaptive mode lets the director stretch or tighten). */
export const DEFAULT_DIRECTOR_INTERVAL = 5;
/** Same upper bound as RUBY's aggressive interval range (2..60). */
export const DEFAULT_DIRECTOR_MAX_INTERVAL = 60;
/** Same retry count as RUBY's `retryLimit`. */
export const DEFAULT_DIRECTOR_RETRY_LIMIT = 2;
/** Same default as RUBY's `minSpacing` (0 = no minimum spacing). */
export const DEFAULT_DIRECTOR_MIN_SPACING = 0;
/** Short-term goal stall threshold (floors) before a rewrite is required. */
export const DEFAULT_DIRECTOR_STALL_FLOORS = 15;

const DIRECTOR_HISTORY_MAX = 20;
const RECEIPT_MAX = 12;
const DIRECTOR_BLOCK_RE = /<\s*director\b[^>]*>((?:(?!<\s*director\b)[\s\S])*?)<\/\s*director\s*>/i;
const PLOT_BLOCK_RE = /<\s*plot\b[^>]*>((?:(?!<\s*plot\b)[\s\S])*?)<\/\s*plot\s*>/i;
const SPARK_BLOCK_RE = /<\s*spark\b[^>]*>(?:(?!<\s*spark\b)[\s\S])*?<\/\s*spark\s*>/gi;

/** Lower bound a `minSpacing` setting imposes on the gap between two director runs (0 = none). */
export function directorSpacingFloor(minSpacing: unknown): number {
  const n = Math.floor(Number(minSpacing) || 0);
  return n >= 2 ? n : 0;
}

/** Normalized goal text for "was it rewritten?" comparisons (case / whitespace / punctuation blind). */
export function normalizeGoalText(text: unknown): string {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[\s\u3000.,，。;；:：!！?？、'"“”‘’()（）[\]【】<>《》\-—_·~～]+/g, '');
}

/** How stale the ledger's short-term goal is at a given floor (see `stallFloors`). */
export interface DirectorStallInfo {
  /** Floors since the short-term goal was set / last rewritten. */
  age: number;
  /** Threshold in floors (0 = stall detection off). */
  threshold: number;
  /** True when the goal has gone `threshold` floors without a rewrite. */
  stalled: boolean;
  /** Writer receipts since the short-term goal was set. */
  receipts: number;
  /** The short-term goal currently in the ledger (what a rewrite is compared against). */
  prevShort: string;
  /** Floor at which the current short-term goal was set. */
  goalSetFloor?: number;
}

export function computeDirectorStall(
  state: StoryDirectorState,
  floors: number,
  stallFloors: unknown,
): DirectorStallInfo {
  const threshold = Math.max(0, Math.floor(Number(stallFloors) || 0));
  const short = state.goals?.short?.trim() ?? '';
  const goalSetFloor = state.goalSetFloor ?? (state.lastDirectorFloor >= 0 ? state.lastDirectorFloor : state.anchor);
  const floor = Math.max(0, Math.floor(Number(floors) || 0));
  const age = Math.max(0, floor - goalSetFloor);
  const receipts = (state.receipts ?? []).filter((r) => r.floor > goalSetFloor).length;
  const stalled = threshold > 0 && Boolean(short) && age >= threshold;
  return { age, threshold, stalled, receipts, prevShort: short, goalSetFloor };
}

export interface ParsedDirectorOutput {
  ok: boolean;
  /** Failure that a retry may fix (missing block / fields, or a stalled short-term goal not rewritten). */
  retryable: boolean;
  reason?: string;
  phase?: string;
  goals?: DirectorGoalSet;
  /** Pure-text rolling chronicle strictly formatted as 【事件及时间线】 + 【成长线】 */
  chronicle?: string;
  /** Current execution track: 'main' (推进主线) or 'sub' (在主线框架内展开支线) */
  activeTrack?: DirectorTrackMode;
  /** Active sub-thread label when on 'sub' track */
  activeSubThread?: string;
  /** True only when the director explicitly signals that the currently locked main event I has concluded to transition to II */
  mainGoalConcluded?: boolean;
  /** Key facts / critical details / relationship anchors extracted this run */
  keyFacts?: string[];
  /** The directive block handed to the writer this turn (advance + foreshadow + forbid). */
  directive: string;
  /** Adaptive next interval, already clamped to [max(2, minSpacing), maxInterval]. */
  nextRefresh?: number;
  /** Non-fatal rule violations recorded for this run (e.g. a 下次刷新 below minSpacing was raised). */
  warnings: string[];
  recalledCodes: string[];
  promotedLoreCodes: string[];
  characterUpdates?: PartialCharacterNodeUpdate[];
}

export function createDirectorState(floors: number): StoryDirectorState {
  return {
    anchor: Math.max(0, Math.floor(floors)),
    // First run happens as soon as the director is enabled (at the next dispatch).
    nextDirectorFloor: 0,
    lastDirectorFloor: -1,
    history: [],
    updatedAt: new Date().toISOString(),
  };
}

export function ensureDirectorState(state: StoryDirectorState | null, floors: number): StoryDirectorState {
  if (!state) return createDirectorState(floors);
  const anchor = Number.isFinite(state.anchor) ? state.anchor : Math.max(0, floors);
  const lastDirectorFloor = Number.isFinite(state.lastDirectorFloor) ? state.lastDirectorFloor : -1;
  const goalSetFloor = Number.isFinite(state.goalSetFloor)
    ? state.goalSetFloor
    : state.goals
      ? lastDirectorFloor >= 0
        ? lastDirectorFloor
        : anchor
      : undefined;
  return {
    ...state,
    anchor,
    nextDirectorFloor: Number.isFinite(state.nextDirectorFloor) ? state.nextDirectorFloor : 0,
    lastDirectorFloor,
    ...(goalSetFloor !== undefined ? { goalSetFloor } : {}),
    history: Array.isArray(state.history) ? state.history : [],
    receipts: Array.isArray(state.receipts) ? state.receipts : [],
    updatedAt: state.updatedAt || new Date().toISOString(),
  };
}

/** True when the director should run at this committed-floor count (and has not run for it yet). */
export function isDirectorDue(state: StoryDirectorState, floors: number): boolean {
  return floors >= state.nextDirectorFloor && state.lastDirectorFloor !== floors;
}

export function clampDirectorInterval(value: unknown, maxInterval: number, minSpacing = 0): number | undefined {
  const n = Number(value);
  if (!Number.isFinite(n)) return undefined;
  const upper = Math.max(2, Math.floor(maxInterval));
  // RUBY's minSpacing: the gap between two director runs never drops below the creator's floor.
  const lower = Math.min(upper, Math.max(2, directorSpacingFloor(minSpacing)));
  return Math.max(lower, Math.min(upper, Math.floor(n)));
}

export function applyDirectorSuccess(
  state: StoryDirectorState,
  params: {
    runFloor: number;
    goals?: DirectorGoalSet;
    chronicle?: string;
    activeTrack?: DirectorTrackMode;
    activeSubThread?: string;
    mainGoalConcluded?: boolean;
    keyFacts?: string[];
    directive: string;
    nextRefresh?: number;
    interval: number;
    adaptive: boolean;
    maxInterval: number;
    minSpacing?: number;
    warnings?: string[];
    characterUpdates?: PartialCharacterNodeUpdate[];
  },
): StoryDirectorState {
  const spacingFloor = directorSpacingFloor(params.minSpacing);
  const fixed = Math.max(1, Math.floor(params.interval) || DEFAULT_DIRECTOR_INTERVAL);
  const adaptiveGap = params.adaptive
    ? clampDirectorInterval(params.nextRefresh, params.maxInterval, params.minSpacing)
    : undefined;
  let gap = adaptiveGap ?? fixed;
  if (spacingFloor > 0 && gap < spacingFloor) gap = spacingFloor;

  const mergedWarnings = [...(params.warnings ?? [])];

  // Enforce Main-Goal Lock (Pin & Slot anti-drift gate):
  // Once pinnedMainGoal is locked, background periodic runs CANNOT silently overwrite it unless
  // mainGoalConcluded === true (recording I结束 and advancing to II开始).
  const isLocked = state.mainGoalLocked !== false && Boolean(state.pinnedMainGoal?.trim());
  let nextPinnedMainGoal = state.pinnedMainGoal;
  let nextMainGoalLocked = state.mainGoalLocked;
  let effectiveGoals = params.goals ? { ...params.goals } : state.goals ? { ...state.goals } : undefined;

  if (isLocked && !params.mainGoalConcluded) {
    if (
      effectiveGoals?.long?.trim() &&
      normalizeGoalText(effectiveGoals.long) !== normalizeGoalText(state.pinnedMainGoal)
    ) {
      mergedWarnings.push(
        `主线节点「${state.pinnedMainGoal}」处于锁定状态且未标记主线收束，已拦截偏航改写并保持锁定主线`,
      );
      effectiveGoals.long = state.pinnedMainGoal!;
    } else if (effectiveGoals && !effectiveGoals.long?.trim()) {
      effectiveGoals.long = state.pinnedMainGoal!;
    }
  } else if (params.goals?.long?.trim()) {
    nextPinnedMainGoal = params.goals.long.trim();
    if (nextMainGoalLocked === undefined) {
      nextMainGoalLocked = true;
    }
  }

  const history = [
    ...(state.history ?? []),
    {
      floor: params.runFloor,
      ok: true,
      nextRefresh: gap,
      ...(mergedWarnings.length > 0 ? { warnings: mergedWarnings } : {}),
    },
  ].slice(-DIRECTOR_HISTORY_MAX);
  // The stall clock restarts only when the short-term goal actually changed (or was set for the first time).
  const newShort = effectiveGoals?.short?.trim() ?? '';
  let goalSetFloor = state.goalSetFloor;
  if (effectiveGoals && newShort) {
    if (normalizeGoalText(newShort) !== normalizeGoalText(state.goals?.short) || goalSetFloor === undefined) {
      goalSetFloor = params.runFloor;
    }
  }
  const nextMatrix =
    params.characterUpdates && params.characterUpdates.length > 0
      ? mergeCharacterMatrix(state.characterMatrix, params.characterUpdates, params.runFloor)
      : state.characterMatrix;
  const initialCharacterMatrix =
    state.initialCharacterMatrix ??
    (state.characterMatrix && state.characterMatrix.length > 0
      ? cloneCharacterMatrix(state.characterMatrix)
      : params.runFloor === 0 && nextMatrix && nextMatrix.length > 0
        ? cloneCharacterMatrix(nextMatrix)
        : undefined);

  const cleanedChronicle = params.chronicle ? sanitizeChronicleSpineText(params.chronicle) : '';
  const nextStoryChronicle =
    cleanedChronicle && validateChronicleFormat(cleanedChronicle).ok
      ? cleanedChronicle
      : state.storyChronicle;
  const initialStoryChronicle =
    state.initialStoryChronicle ??
    (params.runFloor === 0 && nextStoryChronicle ? nextStoryChronicle : undefined);
  const initialPinnedMainGoal =
    state.initialPinnedMainGoal ??
    (params.runFloor === 0 && nextPinnedMainGoal ? nextPinnedMainGoal : undefined);

  const nextKeyFacts =
    params.keyFacts && params.keyFacts.length > 0
      ? mergeKeyFacts(state.pinnedKeyFacts, params.keyFacts)
      : state.pinnedKeyFacts;
  const initialPinnedKeyFacts =
    state.initialPinnedKeyFacts ??
    (params.runFloor === 0 && nextKeyFacts?.length ? [...nextKeyFacts] : undefined);

  const nextTrack = params.activeTrack ?? state.activeTrack;
  const nextSubThread =
    params.activeTrack === 'main' && !params.activeSubThread
      ? undefined
      : (params.activeSubThread?.trim() || state.activeSubThread);

  return {
    ...state,
    lastDirectorFloor: params.runFloor,
    nextDirectorFloor: params.runFloor + gap,
    ...(effectiveGoals ? { goals: effectiveGoals } : {}),
    ...(goalSetFloor !== undefined ? { goalSetFloor } : {}),
    ...(nextPinnedMainGoal !== undefined ? { pinnedMainGoal: nextPinnedMainGoal } : {}),
    ...(nextMainGoalLocked !== undefined ? { mainGoalLocked: nextMainGoalLocked } : {}),
    ...(initialPinnedMainGoal !== undefined ? { initialPinnedMainGoal } : {}),
    ...(nextTrack ? { activeTrack: nextTrack } : {}),
    activeSubThread: nextSubThread,
    ...(nextKeyFacts && nextKeyFacts.length > 0 ? { pinnedKeyFacts: nextKeyFacts } : {}),
    ...(initialPinnedKeyFacts ? { initialPinnedKeyFacts } : {}),
    ...(nextStoryChronicle ? { storyChronicle: nextStoryChronicle } : {}),
    ...(initialStoryChronicle !== undefined ? { initialStoryChronicle } : {}),
    ...(nextMatrix && nextMatrix.length > 0 ? { characterMatrix: nextMatrix } : {}),
    ...(initialCharacterMatrix ? { initialCharacterMatrix } : {}),
    directive: params.directive,
    directiveFloor: params.runFloor,
    // Receipts up to this floor have been reviewed by this run.
    receipts: (state.receipts ?? []).filter((r) => r.floor > params.runFloor),
    history,
    updatedAt: new Date().toISOString(),
  };
}

/**
 * A failed director run: remember the floor so the same floor is not retried in a loop, and keep the
 * schedule untouched — the next floor is due again, which gives the parse failure a natural retry.
 */
export function applyDirectorFailure(
  state: StoryDirectorState,
  params: { runFloor: number; reason: string },
): StoryDirectorState {
  const history = [
    ...(state.history ?? []),
    { floor: params.runFloor, ok: false, reason: params.reason },
  ].slice(-DIRECTOR_HISTORY_MAX);
  return {
    ...state,
    lastDirectorFloor: params.runFloor,
    history,
    updatedAt: new Date().toISOString(),
  };
}

/** Records a writer receipt ("what did this floor advance?"). */
export function appendDirectorReceipt(
  state: StoryDirectorState,
  params: { floor: number; note: string },
): StoryDirectorState {
  const note = String(params.note || '').trim();
  if (!note) return state;
  const floor = Math.max(0, Math.floor(params.floor));
  const receipts = [...(state.receipts ?? []).filter((r) => r.floor !== floor), { floor, note }].slice(-RECEIPT_MAX);
  return { ...state, receipts, updatedAt: new Date().toISOString() };
}

/**
 * Floor-shift rule copied from RUBY's director: a deleted floor only shifts a target when it lies
 * before it and no longer exists after the deletion (re-generating the last floor keeps indexes).
 */
export function directorFloorShift(deletedOldIndexes: ReadonlyArray<number>, floor: number, floorsAfter: number): number {
  if (floor < 0) return floor;
  const shifted = deletedOldIndexes.filter((d) => d < floor && d <= floorsAfter).length;
  return floor - shifted;
}

/** Shifts the whole director state after story turns were deleted (rollback). */
export function shiftDirectorStateOnRollback(
  state: StoryDirectorState,
  deletedOldIndexes: ReadonlyArray<number>,
  floorsAfter: number,
): StoryDirectorState {
  if (deletedOldIndexes.length === 0) return state;
  const move = (f: number | undefined): number | undefined =>
    f === undefined ? undefined : directorFloorShift(deletedOldIndexes, f, floorsAfter);
  return {
    ...state,
    anchor: move(state.anchor) ?? state.anchor,
    nextDirectorFloor: move(state.nextDirectorFloor) ?? state.nextDirectorFloor,
    lastDirectorFloor: move(state.lastDirectorFloor) ?? state.lastDirectorFloor,
    directiveFloor: move(state.directiveFloor),
    ...(state.goalSetFloor !== undefined ? { goalSetFloor: move(state.goalSetFloor) } : {}),
    receipts: (state.receipts ?? [])
      .map((r) => ({ ...r, floor: move(r.floor) ?? r.floor }))
      .filter((r) => r.floor >= 0),
    updatedAt: new Date().toISOString(),
  };
}

/**
 * Atomically reconciles `StoryDirectorState` (6-layer Character Node Matrix, Phased Stage Blueprint
 * progress, and Scheduled Director floor cursors) when floors are deleted or rolled back.
 */
export function reconcileDirectorStateOnRollback(
  state: StoryDirectorState | null | undefined,
  previousFloorCount: number,
  remainingTurns: ReadonlyArray<StoryTurn>,
): StoryDirectorState | null {
  if (!state) return null;
  const floorsAfter = remainingTurns.length;
  const deletedOldIndexes: number[] = [];
  for (let f = floorsAfter + 1; f <= Math.max(floorsAfter, previousFloorCount); f++) {
    deletedOldIndexes.push(f);
  }
  let next =
    deletedOldIndexes.length > 0
      ? shiftDirectorStateOnRollback(state, deletedOldIndexes, floorsAfter)
      : { ...state };

  next.receipts = (next.receipts ?? []).filter((r) => r.floor <= floorsAfter);
  if (next.directiveFloor !== undefined && next.directiveFloor > floorsAfter) {
    next.directive = undefined;
    next.directiveFloor = undefined;
  }
  if (next.lastDirectorFloor > floorsAfter) {
    const validHist = (next.history ?? []).filter((h) => h.floor <= floorsAfter);
    next.history = validHist;
    const prevOk = [...validHist].reverse().find((h) => h.ok);
    next.lastDirectorFloor = prevOk ? prevOk.floor : -1;
    next.nextDirectorFloor = Math.min(next.nextDirectorFloor, floorsAfter);
  }

  // Restore exact Character Node Matrix as of the latest remaining floor (or Floor #0 baseline)
  const latestSnapTurn = [...remainingTurns]
    .reverse()
    .find((t) => Array.isArray(t.characterMatrixSnapshot));
  if (latestSnapTurn?.characterMatrixSnapshot) {
    next.characterMatrix = cloneCharacterMatrix(latestSnapTurn.characterMatrixSnapshot);
  } else if (Array.isArray(state.initialCharacterMatrix)) {
    next.characterMatrix = cloneCharacterMatrix(state.initialCharacterMatrix);
  } else if (next.characterMatrix) {
    next.characterMatrix = next.characterMatrix.map((c) =>
      c.updatedAtFloor !== undefined && c.updatedAtFloor > floorsAfter
        ? { ...c, updatedAtFloor: floorsAfter }
        : { ...c },
    );
  }

  // Restore exact Chronicle Spine & Main/Sub-Track Lock as of the latest remaining floor (or Floor #0 baseline)
  const latestChronTurn = [...remainingTurns].reverse().find((t) => Boolean(t.chronicleSnapshot));
  if (latestChronTurn?.chronicleSnapshot) {
    const cs = latestChronTurn.chronicleSnapshot;
    next.storyChronicle = cs.storyChronicle;
    next.pinnedMainGoal = cs.pinnedMainGoal;
    if (cs.mainGoalLocked !== undefined) next.mainGoalLocked = cs.mainGoalLocked;
    next.activeTrack = cs.activeTrack;
    next.activeSubThread = cs.activeSubThread;
    next.pinnedKeyFacts = cs.pinnedKeyFacts ? [...cs.pinnedKeyFacts] : undefined;
  } else if (floorsAfter === 0) {
    next.storyChronicle = state.initialStoryChronicle;
    if (state.initialPinnedMainGoal !== undefined) {
      next.pinnedMainGoal = state.initialPinnedMainGoal;
    }
    if (state.initialPinnedKeyFacts !== undefined) {
      next.pinnedKeyFacts = [...state.initialPinnedKeyFacts];
    }
    next.activeSubThread = undefined;
  }

  // Reconcile Phased Stage Blueprint progress & active stage status from remaining turns
  if (next.phasedPlan?.stages?.length) {
    const anyStageStarted = next.phasedPlan.stages.some(
      (s) => s.completedChapters > 0 || s.startFloor !== undefined || s.status === 'completed',
    );
    if (anyStageStarted) {
      let assignedActive = false;
      const reconciledStages = next.phasedPlan.stages.map((s) => {
        const matching = remainingTurns.filter(
          (t) =>
            t.stageIndex === s.stageIndex ||
            (t.stageIndex === undefined && Boolean(t.stageTitle) && t.stageTitle === s.title),
        );
        const completedChapters = Math.min(s.targetChapters, matching.length);
        let status: 'pending' | 'active' | 'completed';
        if (completedChapters >= s.targetChapters) {
          status = 'completed';
        } else if (!assignedActive) {
          status = 'active';
          assignedActive = true;
        } else {
          status = 'pending';
        }
        return {
          ...s,
          completedChapters,
          status,
          startFloor: matching[0]?.index,
          endFloor: matching[matching.length - 1]?.index,
        };
      });
      next.phasedPlan = {
        ...next.phasedPlan,
        stages: reconciledStages,
        updatedAt: new Date().toISOString(),
      };
    }
  }

  next.updatedAt = new Date().toISOString();
  return next;
}

const CHRONICLE_DIGEST_KEY = '__story_chronicle__';

function chronicleDigestOf(chronicle: string | undefined): string {
  const text = (chronicle ?? '').trim();
  if (!text) return '';
  return crypto.createHash('sha1').update(text).digest('hex').slice(0, 16);
}

function formatTrackAndAnchorsLines(state: StoryDirectorState): string[] {
  const lines: string[] = [];
  const mainGoal = state.pinnedMainGoal?.trim() || state.goals?.long?.trim();
  if (mainGoal) {
    const lockTag = state.mainGoalLocked !== false ? '🔒已锁定主线锚点（严禁偏航丢弃）' : '🔓当前主线节点';
    lines.push(`${lockTag}: ${mainGoal}`);
  }
  if (state.activeTrack === 'sub') {
    lines.push(
      `🌿 当前运行轨道: 支线展开${state.activeSubThread?.trim() ? `（${state.activeSubThread.trim()}）` : ''} —— 挂载于当前主线框架内，安心把本段支线/日常/关系细节写透，无需强行催赶主线，但绝不可违背主线设定与既成事实`,
    );
  } else if (state.activeTrack === 'main') {
    lines.push('🧭 当前运行轨道: 主线推进 —— 围绕当前锁定主线节点稳步推进关键一步并单拍利落停笔');
  }
  if (state.pinnedKeyFacts && state.pinnedKeyFacts.length > 0) {
    lines.push('📌 不可违背关键细节与关系既成事实:');
    for (const fact of state.pinnedKeyFacts) {
      lines.push(`  - ${fact}`);
    }
  }
  return lines;
}

export function formatDirectorLedgerText(
  state: StoryDirectorState | null | undefined,
  matrixOpts?: CharacterMatrixFormatOptions,
): string {
  if (!state) {
    return matrixOpts?.audience === 'writer'
      ? formatCharacterMatrixPromptBlock(undefined, matrixOpts)
      : '';
  }
  const blocks: string[] = [];

  if (state.storyChronicle?.trim()) {
    blocks.push(
      `[Story Chronicle & Growth Spine · 精确事件时间线与成长线总账（既成事实硬约束，严禁吃书或错乱时间）]\n${state.storyChronicle.trim()}`,
    );
  }

  const matrixBlock = formatCharacterMatrixPromptBlock(state.characterMatrix, matrixOpts);
  if (matrixBlock) blocks.push(matrixBlock);

  const stageBlock = formatActivePhasedStagePromptBlock(state.phasedPlan);
  if (stageBlock) blocks.push(stageBlock);

  const g = state.goals;
  const trackLines = formatTrackAndAnchorsLines(state);
  const activeDirective = matrixOpts?.audience === 'director' ? '' : (state.directive?.trim() ?? '');
  if (g || trackLines.length > 0 || activeDirective) {
    const lines: string[] = ['[Director Ledger]', ...trackLines];
    if (g?.long && !state.pinnedMainGoal?.trim()) lines.push(`长期目标: ${g.long}`);
    if (g?.mid) lines.push(`中期目标: ${g.mid}`);
    if (g?.short) lines.push(`短期目标: ${g.short}`);
    if (g?.next) lines.push(`下一步: ${g.next}`);
    if (activeDirective) lines.push(`当前生效导演指令:\n${activeDirective}`);
    if (lines.length > 1) blocks.push(lines.join('\n'));
  }

  const tailContract = buildCharacterMatrixWriterTailContract(state.characterMatrix, matrixOpts);
  if (tailContract) blocks.push(tailContract);

  return blocks.join('\n\n');
}

/**
 * Computes initial delivery digests for a Turn-1 fresh leased writer so Turn 2..N deltas omit unchanged cards.
 */
export function computeDirectorLedgerDeliveryDigests(
  state: StoryDirectorState | null | undefined,
  matrixOpts?: CharacterMatrixFormatOptions,
): Record<string, string> {
  const digests = computeCharacterMatrixDeliveryDigests(state?.characterMatrix, matrixOpts);
  const cHash = chronicleDigestOf(state?.storyChronicle);
  if (cHash) digests[CHRONICLE_DIGEST_KEY] = cHash;
  return digests;
}

/**
 * Incremental delta formatter for a REUSED leased writer (`turn-delta.ts`):
 * sends only newly active character cards, changed fields of active characters, off-screen shifts,
 * updated chronicle spine, plus the compact active stage & goal ledger.
 */
export function formatDirectorLedgerDeltaText(
  state: StoryDirectorState | null | undefined,
  matrixOpts: CharacterMatrixFormatOptions,
  prevDigests?: Record<string, string>,
): { text: string; nextDigests: Record<string, string> } {
  if (!state) {
    const seedDelta = formatCharacterMatrixDeltaBlock(undefined, matrixOpts, prevDigests);
    return { text: seedDelta.text, nextDigests: seedDelta.nextDigests };
  }
  const blocks: string[] = [];

  const matrixDelta = formatCharacterMatrixDeltaBlock(state.characterMatrix, matrixOpts, prevDigests);
  const nextDigests = { ...matrixDelta.nextDigests };
  const cHash = chronicleDigestOf(state.storyChronicle);
  if (cHash) {
    nextDigests[CHRONICLE_DIGEST_KEY] = cHash;
    if (prevDigests?.[CHRONICLE_DIGEST_KEY] !== cHash && state.storyChronicle?.trim()) {
      blocks.push(
        `[Story Chronicle & Growth Spine · 已更新事件时间线与成长线总账]\n${state.storyChronicle.trim()}`,
      );
    }
  }
  if (matrixDelta.text) blocks.push(matrixDelta.text);

  const stageBlock = formatActivePhasedStagePromptBlock(state.phasedPlan);
  if (stageBlock) blocks.push(stageBlock);

  const g = state.goals;
  const trackLines = formatTrackAndAnchorsLines(state);
  const activeDirective = matrixOpts?.audience === 'director' ? '' : (state.directive?.trim() ?? '');
  if (g || trackLines.length > 0 || activeDirective) {
    const lines: string[] = ['[Director Ledger]', ...trackLines];
    if (g?.long && !state.pinnedMainGoal?.trim()) lines.push(`长期目标: ${g.long}`);
    if (g?.mid) lines.push(`中期目标: ${g.mid}`);
    if (g?.short) lines.push(`短期目标: ${g.short}`);
    if (g?.next) lines.push(`下一步: ${g.next}`);
    if (activeDirective) lines.push(`当前生效导演指令:\n${activeDirective}`);
    if (lines.length > 1) blocks.push(lines.join('\n'));
  }

  return { text: blocks.join('\n\n'), nextDigests };
}

function parseDirectorFields(block: string): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const raw of block.split(/\r?\n/)) {
    const line = raw.replace(/^\s*[-*•]\s*/, '').replace(/\*\*/g, '').trim();
    const m = /^([^:：]{1,14})\s*[:：]\s*(.*)$/.exec(line);
    if (!m) continue;
    const key = m[1].trim();
    const val = m[2].trim();
    if (!key || !val) continue;
    fields[key] = fields[key] ? `${fields[key]}\n${val}` : val;
  }
  return fields;
}

function pick(fields: Record<string, string>, keys: ReadonlyArray<string>): string {
  for (const key of keys) {
    const v = fields[key];
    if (v && v.trim()) return v.trim();
  }
  return '';
}

/**
 * Parses the director output. A `<director>…</director>` block is preferred; a legacy `<plot>…</plot>`
 * block (or plain key: value text) is accepted so older prompts and custom prompts keep working.
 */
export function parseDirectorOutput(
  rawText: string,
  opts: {
    enableChronicleRecall: boolean;
    adaptive?: boolean;
    maxInterval?: number;
    /** RUBY-style minimum spacing between two director runs (raises the adaptive lower bound). */
    minSpacing?: number;
    /** Stall view of the ledger at this run (see computeDirectorStall). */
    stall?: DirectorStallInfo;
  },
): ParsedDirectorOutput {
  const rawCleaned = stripThinkingBlocks(String(rawText ?? '')).trim();
  const { strippedText: withoutChars, updates: characterUpdates } =
    extractAndStripCharacterStateUpdates(rawCleaned);
  const { strippedText: withoutChronicle, chronicle: extractedChronicle } =
    extractAndStripChronicleBlock(withoutChars);
  const cleaned = withoutChronicle.replace(SPARK_BLOCK_RE, '').trim();
  const recalledCodes = opts.enableChronicleRecall ? extractRecalledChronicleCodes(rawCleaned) : [];
  const promotedLoreCodes = extractPromotedLoreCodes(rawCleaned);
  if (!cleaned) {
    return {
      ok: false,
      retryable: true,
      reason: '导演输出为空',
      directive: '',
      warnings: [],
      recalledCodes,
      promotedLoreCodes,
    };
  }

  const directorMatch = cleaned.match(DIRECTOR_BLOCK_RE);
  const plotMatch = directorMatch ? null : cleaned.match(PLOT_BLOCK_RE);
  const block = directorMatch
    ? directorMatch[1].trim()
    : plotMatch
      ? plotMatch[1].trim()
      : cleaned;

  const fields = parseDirectorFields(block);
  const phase = pick(fields, ['阶段']);
  const long = pick(fields, ['长期目标', '长期', '主线目标', '主线节点']);
  const mid = pick(fields, ['中期目标', '中期']);
  const short = pick(fields, ['短期目标', '短期']);
  const next = pick(fields, ['下一步', '下一步行动']);
  const trackRaw = pick(fields, ['当前轨道', '运行轨道', '轨道', '本轮轨道']);
  const subThreadRaw = pick(fields, ['当前支线', '支线节点', '挂载支线']);
  const mainStatusRaw = pick(fields, ['主线状态', '主线收束']);
  const keyFactsRaw = pick(fields, ['关键锚点', '关键细节', '核心事实', '既成事实']);
  const entryHook = pick(fields, ['切入点', '主线切入', '接力切口']);
  const sceneValue = pick(fields, ['本段价值', '核心看点', '存在意义', '本轮看点']);
  const camera = pick(fields, ['叙事机位', '机位', '视角机位']);
  const friction = pick(fields, ['冲突切口', '摩擦点', '各方算盘', '冲突与弧光', '互动张力']);
  const arc = pick(fields, ['弧光推进', '弧光', '人物弧光']);
  const advance = pick(fields, ['本轮推进', '推进', '指令']);
  const stopPoint = pick(fields, ['停笔点', '单拍停笔点', '落点', '收笔点']);
  const foreshadow = pick(fields, ['伏笔']);
  const forbid = pick(fields, ['禁则']);
  const nextRefreshRaw = pick(fields, ['下次刷新', '下次刷新间隔', '下次间隔']);

  let activeTrack: DirectorTrackMode | undefined;
  let activeSubThread: string | undefined = subThreadRaw || undefined;
  if (trackRaw) {
    if (/支线|日常|sub/i.test(trackRaw)) {
      activeTrack = 'sub';
      if (!activeSubThread) {
        const parenMatch = /[（(]([^()（）]+)[)）]/.exec(trackRaw) || /[:：-]\s*(.+)$/.exec(trackRaw);
        if (parenMatch?.[1]?.trim()) activeSubThread = parenMatch[1].trim();
      }
    } else if (/主线|main/i.test(trackRaw)) {
      activeTrack = 'main';
    }
  } else if (activeSubThread) {
    activeTrack = 'sub';
  }

  const mainGoalConcluded = Boolean(
    mainStatusRaw && /(?:已收束|已结束|已完成|收束切换|进入下一主线|concluded)/i.test(mainStatusRaw),
  );
  const keyFacts = keyFactsRaw
    ? normalizeKeyFacts(
        keyFactsRaw
          .split(/[\n；;|]+/)
          .map((s) => s.trim())
          .filter(Boolean),
      )
    : [];

  const hasStructuredDirective = Boolean(
    advance || stopPoint || entryHook || sceneValue || friction || arc || camera || foreshadow || forbid || activeTrack,
  );
  const legacyText = plotMatch ? plotMatch[1].trim() : '';
  let directive = '';
  if (hasStructuredDirective) {
    const trackLine =
      activeTrack === 'sub'
        ? `【当前轨道】🌿 支线展开${activeSubThread ? `（${activeSubThread}）` : ''}`
        : activeTrack === 'main'
          ? '【当前轨道】🧭 主线推进'
          : '';
    directive = [
      trackLine,
      entryHook ? `【跨楼接力与切入引线】${entryHook}` : '',
      sceneValue ? `【本段核心看点与价值】${sceneValue}` : '',
      camera ? `【叙事机位】${camera}` : '',
      friction ? `【冲突与算盘分歧】${friction}` : '',
      arc ? `【人物弧光支点】${arc}` : '',
      advance ? `【本轮推进】${advance}` : '',
      stopPoint ? `【单拍停笔点】${stopPoint}` : '',
      foreshadow ? `【伏笔】${foreshadow}` : '',
      forbid ? `【禁则】${forbid}` : '',
    ]
      .filter(Boolean)
      .join('\n');
  } else if (legacyText) {
    directive = legacyText;
  } else if (directorMatch) {
    // A <director> block without 推进 / 伏笔 / 禁则: fall back to 短期目标+下一步 as the directive.
    const fallback = [short ? `【短期目标】${short}` : '', next ? `【下一步】${next}` : ''].filter(Boolean).join('\n');
    directive = fallback;
  }

  if (!directive) {
    return {
      ok: false,
      retryable: true,
      reason: '缺少 <director> 块或其中的「本轮推进」字段',
      directive: '',
      warnings: [],
      recalledCodes,
      promotedLoreCodes,
    };
  }

  const goals: DirectorGoalSet | undefined =
    long || mid || short || next ? { long, mid, short, next } : undefined;
  const warnings: string[] = [];
  if (extractedChronicle) {
    const chronCheck = validateChronicleFormat(extractedChronicle);
    if (!chronCheck.ok) {
      warnings.push(`编年总账格式未通过校验（${chronCheck.reason}），已保留上一版总账`);
    }
  }
  const spacingFloor = directorSpacingFloor(opts.minSpacing);
  const refreshMatch = nextRefreshRaw.match(/\d+/);
  let nextRefresh: number | undefined;
  if (opts.adaptive && refreshMatch) {
    const raw = Number(refreshMatch[0]);
    nextRefresh = clampDirectorInterval(raw, opts.maxInterval ?? DEFAULT_DIRECTOR_MAX_INTERVAL, opts.minSpacing);
    if (nextRefresh !== undefined && spacingFloor > 0 && raw < spacingFloor) {
      // RUBY's minSpacing rule, enforced instead of only warned: the gap never drops below the floor.
      warnings.push(`下次刷新 ${raw} 楼低于最低间隔 ${spacingFloor} 楼，已提升至 ${nextRefresh} 楼（按最低间隔执行）`);
    }
  }

  // Anti-stall rule: a short-term goal that has gone `stall.threshold` floors without a rewrite must be
  // rewritten now; the engine rejects a verbatim repeat (or an omitted goal) as a retryable failure.
  if (opts.stall?.stalled) {
    const newShort = goals?.short?.trim() ?? '';
    const stalledReason = (detail: string) =>
      `短期目标${detail}已连续 ${opts.stall!.age} 楼未改写（停滞阈值 ${opts.stall!.threshold} 楼），本轮必须改写短期目标`;
    if (!newShort) {
      return {
        ok: false,
        retryable: true,
        reason: stalledReason('缺省'),
        directive: '',
        warnings,
        recalledCodes,
        promotedLoreCodes,
      };
    }
    if (normalizeGoalText(newShort) === normalizeGoalText(opts.stall.prevShort)) {
      return {
        ok: false,
        retryable: true,
        reason: stalledReason(`「${newShort}」原样重复、`),
        directive: '',
        warnings,
        recalledCodes,
        promotedLoreCodes,
      };
    }
  }

  return {
    ok: true,
    retryable: false,
    ...(phase ? { phase } : {}),
    ...(goals ? { goals } : {}),
    ...(extractedChronicle && validateChronicleFormat(extractedChronicle).ok
      ? { chronicle: extractedChronicle }
      : {}),
    ...(activeTrack ? { activeTrack } : {}),
    ...(activeSubThread ? { activeSubThread } : {}),
    ...(mainGoalConcluded ? { mainGoalConcluded: true } : {}),
    ...(keyFacts.length > 0 ? { keyFacts } : {}),
    ...(characterUpdates.length > 0 ? { characterUpdates } : {}),
    directive,
    ...(nextRefresh !== undefined ? { nextRefresh } : {}),
    warnings,
    recalledCodes,
    promotedLoreCodes,
  };
}
