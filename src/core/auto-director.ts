import crypto from 'node:crypto';
import type {
  AutoBrakeReason,
  AutoPacingMode,
  AutoRunState,
  AutoTurnMeta,
  AutoTurnMode,
  AutoWriterModel,
  DiceEventRecord,
  RandomIntensity,
} from './types.js';

export const NARRATOR_ROLE_LABEL = '旁白/环境';

export interface PrepareAutoRunParams {
  direction: string;
  guidelines?: string[];
  redlines?: string[];
  beats?: string[];
  activeRoles?: string[];
  defaultCharName: string;
  turnMode?: AutoTurnMode;
  requestedTurns?: number;
  maxTurns?: number;
  pacingMode?: AutoPacingMode;
  randomIntensity?: RandomIntensity;
  writerModel?: AutoWriterModel;
  stopOnGoal?: boolean;
  stopOnCriticalDice?: boolean;
  startFloorIndex: number;
  preRunSnapshotId?: string;
}

function cleanList(items?: string[]): string[] {
  if (!Array.isArray(items)) return [];
  return items.map((s) => s.trim()).filter(Boolean);
}

/**
 * Estimates a sensible turn count and hard cap when `turnMode === 'auto'`.
 */
export function estimateAutoTurns(params: {
  direction: string;
  beats: string[];
  activeRoles: string[];
  pacingMode: AutoPacingMode;
  turnMode: AutoTurnMode;
  requestedTurns?: number;
  maxTurns?: number;
}): { plannedTurns: number; maxTurns: number } {
  const hardCeiling = 12;
  const roleCount = Math.max(1, params.activeRoles.length);

  if (params.turnMode === 'fixed') {
    const fixed = Math.max(1, Math.min(hardCeiling, Math.floor(params.requestedTurns ?? params.maxTurns ?? 4)));
    return { plannedTurns: fixed, maxTurns: fixed };
  }

  // Auto mode: base on explicit beats, role count, and direction complexity
  let planned: number;
  if (params.beats.length > 0) {
    planned = params.beats.length;
  } else if (params.pacingMode === 'round') {
    planned = Math.max(3, Math.min(6, roleCount * (roleCount <= 2 ? 2 : 1)));
  } else {
    const len = params.direction.trim().length;
    if (len < 24) planned = Math.max(3, Math.min(4, roleCount + 1));
    else if (len < 80) planned = Math.max(4, Math.min(5, roleCount + 2));
    else planned = Math.max(5, Math.min(6, roleCount + 2));
  }

  const maxCap = Math.max(
    planned,
    Math.min(hardCeiling, Math.floor(params.maxTurns ?? Math.min(hardCeiling, planned + 2))),
  );
  return {
    plannedTurns: Math.max(1, Math.min(maxCap, planned)),
    maxTurns: maxCap,
  };
}

export function createAutoRunState(params: PrepareAutoRunParams): AutoRunState {
  const now = new Date().toISOString();
  const guidelines = cleanList(params.guidelines);
  const redlines = cleanList(params.redlines);
  const beats = cleanList(params.beats);
  const rawRoles = cleanList(params.activeRoles);
  const activeRoles = rawRoles.length > 0 ? rawRoles : [params.defaultCharName || '主角团'];
  const turnMode: AutoTurnMode = params.turnMode ?? 'auto';
  const pacingMode: AutoPacingMode = params.pacingMode ?? 'focus';
  const randomIntensity: RandomIntensity = params.randomIntensity ?? 'low';
  const writerModel: AutoWriterModel = params.writerModel ?? 'inherit';

  const { plannedTurns, maxTurns } = estimateAutoTurns({
    direction: params.direction,
    beats,
    activeRoles,
    pacingMode,
    turnMode,
    requestedTurns: params.requestedTurns,
    maxTurns: params.maxTurns,
  });

  return {
    runId: `autorun_${crypto.randomBytes(4).toString('hex')}`,
    status: 'running',
    direction: params.direction.trim(),
    guidelines,
    redlines,
    beats,
    activeRoles,
    turnMode,
    pacingMode,
    randomIntensity,
    writerModel,
    plannedTurns,
    maxTurns,
    completedTurns: 0,
    startFloorIndex: params.startFloorIndex,
    preRunSnapshotId: params.preRunSnapshotId,
    stopOnGoal: params.stopOnGoal !== false,
    stopOnCriticalDice: params.stopOnCriticalDice !== false,
    brakeReason: 'none',
    turnSummaries: [],
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * Picks the focus role for the upcoming auto turn.
 * - Normal role turns blend narrative/environment into the character's floor (no wasted narrator turns).
 * - Only global random events or explicit narrator/scene-transition requests allocate a dedicated Narrator turn.
 */
export function selectFocusRoleForTurn(
  run: AutoRunState,
  turnIndex: number,
  options?: { explicitFocusRole?: string; forceNarratorTurn?: boolean; diceEvent?: DiceEventRecord },
): { focusRole: string; isNarratorTurn: boolean } {
  if (options?.forceNarratorTurn) {
    return { focusRole: NARRATOR_ROLE_LABEL, isNarratorTurn: true };
  }
  if (options?.explicitFocusRole?.trim()) {
    const label = options.explicitFocusRole.trim();
    const isNarrator = /^(旁白|环境|narrator|scene)/i.test(label);
    return { focusRole: label, isNarratorTurn: isNarrator };
  }
  if (options?.diceEvent?.suggestNarratorTurn) {
    return { focusRole: NARRATOR_ROLE_LABEL, isNarratorTurn: true };
  }

  const roles = run.activeRoles.length > 0 ? run.activeRoles : ['焦点角色'];
  // Count how many non-narrator turns have occurred so round-robin stays balanced even after an event insert
  const roleTurnsSoFar = run.turnSummaries.filter((t) => !t.isNarratorTurn).length;
  const idx = (roleTurnsSoFar >= 0 ? roleTurnsSoFar : turnIndex - 1) % roles.length;
  return { focusRole: roles[idx], isNarratorTurn: false };
}

/**
 * Builds the concise, isolated per-turn directive injected into the disposable story-writer subagent.
 * Strictly scopes to the current beat so later plot beats are not spoiled prematurely.
 */
export function buildAutoTurnMeta(params: {
  run: AutoRunState;
  turnIndex: number;
  focusRole: string;
  isNarratorTurn: boolean;
  beatInstruction?: string;
  diceEvent?: DiceEventRecord;
}): AutoTurnMeta {
  const { run, turnIndex, focusRole, isNarratorTurn, diceEvent } = params;
  const fallbackBeat =
    run.beats[turnIndex - 1] ||
    (turnIndex === run.plannedTurns
      ? `收束本幕方向「${run.direction}」，推进至阶段目标或留出清晰抉择钩子`
      : `围绕「${run.direction}」自然推进第 ${turnIndex}/${run.plannedTurns} 拍，产生新信息或互动进展，避免原地踏步`);

  return {
    runId: run.runId,
    turnIndex,
    plannedTurns: run.plannedTurns,
    maxTurns: run.maxTurns,
    pacingMode: run.pacingMode,
    focusRole,
    isNarratorTurn,
    direction: run.direction,
    beatInstruction: params.beatInstruction?.trim() || fallbackBeat,
    guidelines: run.guidelines,
    redlines: run.redlines,
    diceEvent,
  };
}

export function formatAutoTurnPromptBlock(meta: AutoTurnMeta): string {
  const isMidRun = meta.turnIndex > 1 && meta.turnIndex < meta.plannedTurns;
  const perspectiveHint = meta.isNarratorTurn
    ? '（跨场景/多方动向或全局事件转场轮：可展示不同地点、阵营或暗线人物的连锁反应）'
    : isMidRun
      ? '（主镜头聚焦该角色并自然融入环境/叙述；鼓励多角度、多人物联动，必要时可穿插简短切镜展现关联人物或暗线动向，切忌死锁单一视角原地水对话）'
      : '（将环境变化与叙述自然融入本角色楼层，带动多人物互动与冲突推进，不水字数）';

  const lines: string[] = [
    `[Auto-Director Turn Brief · 第 ${meta.turnIndex}/${meta.plannedTurns} 轮（上限 ${meta.maxTurns} 轮）]`,
    `- 本幕总方向：${meta.direction}`,
    `- 本轮焦点：${meta.focusRole}${perspectiveHint}`,
    `- 本轮节拍任务：${meta.beatInstruction}`,
  ];

  if (meta.diceEvent) {
    lines.push(
      `- 真随机命运检定（后端密码学真随机，严禁篡改）：1d${meta.diceEvent.sides} = ${meta.diceEvent.roll}【${meta.diceEvent.label}】`,
    );
    lines.push(`  → 因果演绎要求：${meta.diceEvent.directive}`);
  }

  if (meta.guidelines.length > 0) {
    lines.push(`- 导演注意事项：${meta.guidelines.join('；')}`);
  }
  if (meta.redlines.length > 0) {
    lines.push(`- 绝对红线（严禁触碰，若剧情必然逼近请立即刹车交还选择权）：${meta.redlines.join('；')}`);
  }

  lines.push(
    '- 叙事与群像推演准则：',
    '  1. **多视角与多人物联动**：围绕主线与人物核心冲突推进，避免单视角原地打转；鼓励提出有趣、有戏剧张力且合乎世界观的新剧情发展。',
    '  2. **角色自主能动性**：鼓励剧中人物（而不是总是被动等待 User 发号施令）基于自身性格、欲望、立场与利益，主动独立做出决定、采取行动、推动甚至改变剧情走向。',
    '  3. **四条铁律禁区**：严禁性格 OOC；严禁角色全知（每个角色只能依据自身亲见、亲闻或合理推断的信息行动，绝不隔空读心或共享上帝视角）；严禁时间线/规则/设定逻辑冲突；严禁替 User 擅自做出重大不可逆抉择（遇重大分支停在抉择瞬间并刹车）。',
    '  4. **成熟/NSFW 内容原则**：符合剧情发展与预设基调时不刻意回避或生硬打断，但绝不可因 NSFW 而脱离主线，更不可因此导致性格 OOC、角色全知或逻辑崩坏。',
    '- 提交流程（主窗口零正文隔离协议）：调用 `story_commit_turn` 提交完整正文时，务必同时填写中性调度字段 `focusRole`、`neutralBrief`（15~30字纯中性脱敏进度标签，严禁含敏感词或露骨细节）以及 `brakeSignal`（`"none"` / `"goal_reached"` / `"major_choice"` / `"critical_dice"` / `"redline"`）。完成后向主导演仅回复 1 行中性楼层索引！',
  );

  return lines.join('\n');
}

const BRAKE_LABELS: Record<AutoBrakeReason, string> = {
  none: '继续推进',
  goal_reached: '已达成阶段目标',
  major_choice: '抵达关键抉择分支',
  critical_dice: '触发真随机极端事件',
  redline: '逼近红线/注意事项边界',
  max_turns: '已达设定轮数上限',
  user_stopped: '玩家手动中止',
};

export function describeBrakeReason(reason: AutoBrakeReason): string {
  return BRAKE_LABELS[reason] || reason;
}

/**
 * Formats a strictly neutral, prose-free summary for the main chat window (zero NSFW/prose leakage).
 */
export function formatNeutralAutoRunReport(run: AutoRunState): string {
  const count = run.turnSummaries.length;
  if (count === 0) {
    return `🎬 自动导演已准备就绪（方向：${run.direction}｜预计 ${run.plannedTurns} 轮，上限 ${run.maxTurns} 轮｜随机档位：${run.randomIntensity}）。`;
  }

  const firstFloor = run.turnSummaries[0].floorNumber;
  const lastFloor = run.turnSummaries[count - 1].floorNumber;
  const floorRange = firstFloor === lastFloor ? `#${firstFloor}` : `#${firstFloor} ~ #${lastFloor}`;
  const diceHighlights = run.turnSummaries
    .filter((t) => typeof t.diceRoll === 'number' && t.diceTier && t.diceTier !== 'normal')
    .map((t) => `#${t.floorNumber}（🎲 ${t.diceRoll} · ${t.diceLabel}）`);

  const statusTag =
    run.status === 'running'
      ? `进行中（${run.completedTurns}/${run.plannedTurns}）`
      : `已刹车（${describeBrakeReason(run.brakeReason)}）`;

  const lines = [
    `🎬 **自动导演战报**`,
    `- **已落笔**：第 ${floorRange} 楼（共 ${count} 轮）｜**状态**：${statusTag}`,
  ];
  if (diceHighlights.length > 0) {
    lines.push(`- **🎲 随机事件**：${diceHighlights.join('、')}`);
  }
  const latest = run.turnSummaries[count - 1];
  if (latest?.neutralBrief) {
    lines.push(`- **📌 最新进度**：${latest.neutralBrief}`);
  }
  if (run.status !== 'running') {
    lines.push('', '👉 详细正文与状态栏变化请前往侧边栏查看；如需回退可点侧边栏「一键回滚本段」。');
  }
  return lines.join('\n');
}
