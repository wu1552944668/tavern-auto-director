import crypto from 'node:crypto';
import type {
  AutoBrakeReason,
  AutoPacingMode,
  AutoRunMode,
  AutoRunState,
  AutoTurnMeta,
  AutoTurnMode,
  AutoWriterModel,
  CustomRandomEvent,
  DiceEventRecord,
  RandomIntensity,
} from './types.js';

export const NARRATOR_ROLE_LABEL = '旁白/环境';

export interface PrepareAutoRunParams {
  runMode?: AutoRunMode;
  direction: string;
  guidelines?: string[];
  redlines?: string[];
  toneTags?: string[];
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
  runMode?: AutoRunMode;
  direction: string;
  beats: string[];
  activeRoles: string[];
  pacingMode: AutoPacingMode;
  turnMode: AutoTurnMode;
  requestedTurns?: number;
  maxTurns?: number;
}): { plannedTurns: number; maxTurns: number } {
  const isNovel = params.runMode === 'novel';
  const hardCeiling = isNovel ? 15 : 12;
  const roleCount = Math.max(1, params.activeRoles.length);

  if (params.turnMode === 'fixed') {
    const fixed = Math.max(
      1,
      Math.min(hardCeiling, Math.floor(params.requestedTurns ?? params.maxTurns ?? (isNovel ? 6 : 4))),
    );
    return { plannedTurns: fixed, maxTurns: fixed };
  }

  // Auto mode: base on explicit beats, role count, and direction complexity
  let planned: number;
  if (params.beats.length > 0) {
    planned = params.beats.length;
  } else if (isNovel) {
    planned = 6;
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
  const toneTags = cleanList(params.toneTags);
  const beats = cleanList(params.beats);
  const rawRoles = cleanList(params.activeRoles);
  const activeRoles = rawRoles.length > 0 ? rawRoles : [params.defaultCharName || '主角团'];
  const turnMode: AutoTurnMode = params.turnMode ?? 'auto';
  const pacingMode: AutoPacingMode = params.pacingMode ?? 'focus';
  const randomIntensity: RandomIntensity = params.randomIntensity ?? 'low';
  const writerModel: AutoWriterModel = params.writerModel ?? 'inherit';

  const runMode: AutoRunMode = params.runMode ?? 'rp';
  const { plannedTurns, maxTurns } = estimateAutoTurns({
    runMode,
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
    runMode,
    status: 'running',
    direction: params.direction.trim(),
    guidelines,
    redlines,
    toneTags,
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
    ...(params.canonSeriesId ? { canonSeriesId: params.canonSeriesId } : {}),
    ...(typeof params.forkVolumeIndex === 'number' ? { forkVolumeIndex: params.forkVolumeIndex } : {}),
    ...(typeof params.forkChapterIndex === 'number' ? { forkChapterIndex: params.forkChapterIndex } : {}),
    ...(params.includeForwardRadar !== undefined ? { includeForwardRadar: params.includeForwardRadar } : {}),
    ...(typeof params.targetMinChars === 'number' ? { targetMinChars: params.targetMinChars } : {}),
    ...(typeof params.targetMaxChars === 'number' ? { targetMaxChars: params.targetMaxChars } : {}),
    ...(params.styleGuidance?.trim() ? { styleGuidance: params.styleGuidance.trim() } : {}),
    ...(params.stageId ? { stageId: params.stageId } : {}),
    ...(typeof params.stageIndex === 'number' ? { stageIndex: params.stageIndex } : {}),
    ...(params.stageTitle?.trim() ? { stageTitle: params.stageTitle.trim() } : {}),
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
  sandwichContext?: string;
}): AutoTurnMeta {
  const { run, turnIndex, focusRole, isNarratorTurn, diceEvent, sandwichContext } = params;
  const isNovel = run.runMode === 'novel';
  const fallbackBeat =
    run.beats[turnIndex - 1] ||
    (isNovel
      ? `围绕总大纲「${run.direction}」撰写第 ${turnIndex}/${run.plannedTurns} 章完整小说正文，把人物行动、暗线因果与情绪/感官张力扎实写透，章末自然留钩子承接下一章`
      : turnIndex === run.plannedTurns
        ? `收束本幕方向「${run.direction}」，让剧中人物依自身性格直接做出独立行动或推动局势自然演化，定格在富有悬念与动态张力的瞬间（禁止角色口头列菜单询问 User 安排）`
        : `围绕「${run.direction}」自然推进第 ${turnIndex}/${run.plannedTurns} 拍，由剧中人物主动推动互动、多角度展开或引入合理客观变数，避免原地踏步`);

  return {
    runId: run.runId,
    runMode: run.runMode ?? 'rp',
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
    toneTags: run.toneTags,
    diceEvent,
    targetMinChars: run.targetMinChars,
    targetMaxChars: run.targetMaxChars,
    styleGuidance: run.styleGuidance,
    sandwichContext,
    stageIndex: run.stageIndex,
    stageTitle: run.stageTitle,
  };
}

/**
 * Draws a world-specific random event from the user's Director Console custom event pool
 * when a non-normal dice tier is rolled, returning the updated DiceEventRecord + picked event id.
 */
export function applyCustomEventPoolToDice(
  diceEvent: DiceEventRecord | undefined,
  pool: CustomRandomEvent[] | undefined,
): { diceEvent: DiceEventRecord | undefined; pickedEventId?: string } {
  if (!diceEvent || diceEvent.tier === 'normal' || !pool || pool.length === 0) {
    return { diceEvent };
  }
  const available = pool.filter((e) => !e.used && e.title.trim());
  if (available.length === 0) {
    return { diceEvent };
  }
  const wantPolarity =
    diceEvent.tier === 'crit_fail' || diceEvent.tier === 'minor_twist' ? 'twist' : 'boon';
  const matched = available.filter((e) => e.polarity === wantPolarity || !e.polarity || e.polarity === 'neutral');
  const candidates = matched.length > 0 ? matched : available;
  const picked = candidates[crypto.randomInt(0, candidates.length)];

  return {
    pickedEventId: picked.id,
    diceEvent: {
      ...diceEvent,
      label: `${diceEvent.label} · ${picked.title}`,
      directive: `【专属事件池真随机抽选 · 1d100=${diceEvent.roll}】事件「${picked.title}」：${picked.detail || picked.title}。请严格结合当前人物性格、信息差与世界观逻辑自然演绎此变数${diceEvent.triggersBrake ? '，并在关键转折处刹车交还选择权' : ''}。`,
    },
  };
}

export function formatAutoTurnPromptBlock(meta: AutoTurnMeta): string {
  if (meta.runMode === 'novel') {
    const minC = meta.targetMinChars ?? 2000;
    const maxC = meta.targetMaxChars ?? 3500;
    const stageBadge = meta.stageTitle
      ? ` · 第 ${meta.stageIndex ?? 1} 幕《${meta.stageTitle}》`
      : '';
    const novelLines: string[] = [
      `[📖 Novel Chapter Simulation Brief · 分阶段跑团小说模式${stageBadge} · 本阶段第 ${meta.turnIndex}/${meta.plannedTurns} 章]`,
      `- 全卷总主轴 / 本阶段焦点：${meta.direction}`,
      `- 本章处境与动机碰撞任务（严禁剧情大手强扭谁顺从谁）：${meta.beatInstruction}`,
      `- 本章主视角锚点：${meta.focusRole}（极力鼓励切入无 {{user}} 在场的角色独立日常/社交圈/个人暗线视角，展现多线各自运转后自然擦碰！）`,
      `- 单章目标字数：**${minC} ~ ${maxC} 字**（正文字数须扎实饱满，严禁大纲式流水账缩写）`,
    ];
    if (meta.diceEvent) {
      novelLines.push(
        `- 真随机命运/生活阻力变数（密码学真随机，直接作用于角色的短期目的、眼下烦恼或日常圈子）：1d${meta.diceEvent.sides} = ${meta.diceEvent.roll}【${meta.diceEvent.label}】 → ${meta.diceEvent.directive}`,
      );
    }
    if (meta.toneTags && meta.toneTags.length > 0) {
      novelLines.push(`- 作品基调：${meta.toneTags.join('、')}`);
    }
    if (meta.guidelines.length > 0) {
      novelLines.push(`- 推演要求：${meta.guidelines.join('；')}`);
    }
    if (meta.redlines.length > 0) {
      novelLines.push(`- 绝对红线：${meta.redlines.join('；')}`);
    }
    if (meta.styleGuidance) {
      novelLines.push(`\n${meta.styleGuidance}`);
    }
    if (meta.sandwichContext) {
      novelLines.push(`\n${meta.sandwichContext}`);
    }
    novelLines.push(
      '\n- **小说成章核心准则（区别于互动 RP）**：',
      '  1. **纯正长篇小说成章格式**：正文开头请写明章节标题（如 `## 第X章 · 标题`），采用第三人称或多视角文学叙事；**绝对禁止出现 RP 选项列表、第二人称呼叫“玩家”、或在章末让角色停下来请示安排**！所有登场人物（含主角/User 对应角色）均按自身性格、欲望与逻辑完整推进本章冲突，章末定格在文学悬念或余韵钩子处。',
      '  2. **作品神髓与反铁路因果**：严格贴合上方作品文风特色与原著人物知情边界；若挂有原著底本暗线，未被蝴蝶效应波及的外部事件照常演化，已被改变的剧情顺应新因果自然分叉，严禁前后文与设定打架。',
      '  3. **色色/背德张力与主线双轨平衡**：贴合预设基调，**绝不套用现实道德规范去审视或束缚虚构角色**，完全从人物真实性格、私欲、执念与情感/生理需求出发；善用视角、环境氛围、身体细节、身份/关系反差或隐秘近距离情境，放大**背德感、禁忌越界、羞耻与沉沦的拉扯**（兼顾恋人态温存或非恋人态界限摩擦与余震），绝不只写干瘪正剧，也绝不脱离主线与人设硬塞无脑色色。',
      '  4. **提交流程（主窗口零正文隔离）**：调用 `story_commit_turn` 提交完整章节（除非已达红线否则 `brakeSignal` 填 `"none"` 以继续下一章，全部规划章完成时系统会自动收束），并填写 15~30 字纯中性 `neutralBrief`（如 `"完成第3章：雨夜茶寮交锋与密信异动"`）。完成后向主窗口仅回复 1 行中性章节索引！',
    );
    return novelLines.join('\n');
  }

  const perspectiveHint = meta.isNarratorTurn
    ? '（跨场景/多方动向或全局事件转场轮：可展示不同地点、阵营、NPC 或暗线人物的连锁反应与平行事件）'
    : '（作为本轮主锚点展开，绝不死锁单一视角：鼓励自然切镜展现关联人物、NPC、环境变化、幕后局势或平行暗线，带动多角度互动与戏剧推进，避免原地水对话）';

  const lines: string[] = [
    `[Auto-Director Turn Brief · 第 ${meta.turnIndex}/${meta.plannedTurns} 轮（上限 ${meta.maxTurns} 轮）]`,
    `- 本幕总方向：${meta.direction}`,
    `- 本轮主锚点：${meta.focusRole}${perspectiveHint}`,
    `- 本轮节拍任务：${meta.beatInstruction}`,
  ];

  if (meta.diceEvent) {
    lines.push(
      `- 真随机命运检定（后端密码学真随机，严禁篡改）：1d${meta.diceEvent.sides} = ${meta.diceEvent.roll}【${meta.diceEvent.label}】`,
    );
    lines.push(`  → 因果演绎要求：${meta.diceEvent.directive}`);
  }

  if (meta.toneTags && meta.toneTags.length > 0) {
    lines.push(`- 故事基调与倾向：${meta.toneTags.join('、')}`);
  }
  if (meta.guidelines.length > 0) {
    lines.push(`- 导演注意事项：${meta.guidelines.join('；')}`);
  }
  if (meta.redlines.length > 0) {
    lines.push(`- 绝对红线（严禁触碰，若剧情必然逼近请立即刹车交还选择权）：${meta.redlines.join('；')}`);
  }

  lines.push(
    '- 叙事与群像推演准则：',
    '  1. **多视角与多人物联动**：围绕长线主线与人物核心冲突从多角度推进，避免单视角原地打转；鼓励提出有趣、有戏剧张力且合乎世界观的新剧情发展，并适当引入合理客观的意外变数或平行事件。',
    '  2. **角色主观能动性（严禁客服式端菜单 OOC）**：**绝对禁止**让角色在结尾列举 A/B/C 选项、以迎合或请示口吻询问“您看接下来怎么安排/去哪我都陪您”！除非剧情逻辑上**确实只有 User 能做决定且角色身份合乎请示**，否则角色必须按自身性格、偏好与利益**直接拍板、直接采取行动或表达明确倾向**（如直接去点餐、直接揭下某张委托、径直走向感兴趣之处）。互动空间应通过**客观局势变化、角色已迈出的行动或自然悬念**来定格，绝不靠角色口头报菜单征求指示。',
    '  3. **四条铁律禁区**：严禁性格 OOC（包括毫无逻辑地听从或迎合 User）；严禁角色全知（每个角色只能依据自身亲见、亲闻或合理推断的信息行动，绝不隔空读心或共享上帝视角）；**严禁前后文、时间线与世界设定打架**（角色的个人抉择完全可以由情感、欲望、偏执或冲动驱动，不必纯理性，但客观事实、状态与信息边界绝不可自相矛盾）；严禁替 User 擅自做出重大不可逆抉择。',
    '  4. **色色与正剧/人设双轨平衡**：**任何一次回复都不能只写干巴巴的纯正剧，也不能只写脱离主线与人设的无脑色色**！**绝不以现实道德规范束缚或评判虚构角色**，一切越界、试探与沉沦均严格从人物自身真实性格、私欲、执念与隐秘需求自然生发；善用视角切换、感官/衣着细节、身份与关系反差、体面日常下的隐秘越线或突发独处情境，着力刻画**背德感、理智与欲望撕扯、羞耻却诚实的身体反应**，让色色与剧情彼此服务，绝不打架。',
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
  stage_checkpoint: '已完成当前阶段章节（进入阶段停靠复盘与全员状态结算）',
  user_stopped: '玩家手动中止',
};

export function describeBrakeReason(reason: AutoBrakeReason): string {
  return BRAKE_LABELS[reason] || reason;
}

/**
 * Formats a strictly technical, zero-prose, zero-summary telemetry receipt for the main Gatekeeper window.
 */
export function formatNeutralAutoRunReport(run: AutoRunState): string {
  const count = run.turnSummaries.length;
  if (count === 0) {
    return `🛡️ 守门员已就绪：预计 ${run.plannedTurns} 轮（上限 ${run.maxTurns} 轮）｜随机档位：${run.randomIntensity}。`;
  }

  const firstFloor = run.turnSummaries[0].floorNumber;
  const lastFloor = run.turnSummaries[count - 1].floorNumber;
  const floorRange = firstFloor === lastFloor ? `#${firstFloor}` : `#${firstFloor} ~ #${lastFloor}`;
  const diceHighlights = run.turnSummaries
    .filter((t) => typeof t.diceRoll === 'number' && t.diceTier && t.diceTier !== 'normal')
    .map((t) => `#${t.floorNumber}（🎲 ${t.diceRoll}）`);

  const charCounts = run.turnSummaries
    .map((t) => ({ floor: t.floorNumber, chars: t.charCount }))
    .filter((x): x is { floor: number; chars: number } => typeof x.chars === 'number');
  let healthText = '正常写入';
  if (charCounts.length > 0) {
    const avg = Math.round(charCounts.reduce((s, x) => s + x.chars, 0) / charCounts.length);
    const shortFloors = charCounts.filter((x) => x.chars < 200).map((x) => `#${x.floor}(${x.chars}字)`);
    healthText =
      shortFloors.length > 0
        ? `⚠️ 存在偏短楼层：${shortFloors.join('、')}（其余均 ~${avg} 字）`
        : `✅ 字数正常（均 ~${avg} 字）`;
  }

  const statusTag =
    run.status === 'running'
      ? `进行中（${run.completedTurns}/${run.plannedTurns}）`
      : `已刹车（${describeBrakeReason(run.brakeReason)}）`;

  const lines = [
    `🛡️ **场务调度回执**`,
    `- **落笔记录**：第 ${floorRange} 楼（共 ${count} 轮）｜**状态**：${statusTag}`,
    `- **写入体检**：${healthText}`,
  ];
  if (diceHighlights.length > 0) {
    lines.push(`- **🎲 触发检定**：${diceHighlights.join('、')}`);
  }
  if (run.status !== 'running') {
    lines.push('', '👉 正文、剧情讨论与回滚请前往右侧「🎬 导演控制台」与侧边栏阅读。');
  }
  return lines.join('\n');
}
