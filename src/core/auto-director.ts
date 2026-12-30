import crypto from 'node:crypto';
import { normalizeCharNameKey } from './character-matrix.js';
import type {
  AutoBrakeReason,
  AutoPacingMode,
  AutoRunMode,
  AutoRunState,
  AutoTurnMeta,
  AutoTurnMode,
  AutoWriterModel,
  CharacterNodeState,
  CustomRandomEvent,
  DiceEventRecord,
  DirectorCameraMode,
  DirectorGoalSet,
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

export interface AutoTurnDirectorContext {
  characterMatrix?: ReadonlyArray<CharacterNodeState>;
  goals?: DirectorGoalSet;
  directive?: string;
}

const CAMERA_MODE_LABELS: Record<DirectorCameraMode, string> = {
  ensemble_live: '🎥 主现场群像博弈机位',
  external_gaze: '🎥 他者滤镜机位（反看 User 与暗算盘）',
  offscreen_interlude: '🎥 幕间暗线/独处破防机位（穿插无 User 视角）',
  cross_cut: '🎥 平行双线交叉剪辑机位（暗线汇流碰撞）',
};

/**
 * Schedules a dynamic Camera / POV mode across Auto-Director turns so multi-turn runs
 * never get stuck in a single over-the-shoulder perspective.
 */
export function selectCameraForAutoTurn(params: {
  run: AutoRunState;
  turnIndex: number;
  focusRole: string;
  isNarratorTurn: boolean;
  characterMatrix?: ReadonlyArray<CharacterNodeState>;
  diceEvent?: DiceEventRecord;
}): { cameraMode: DirectorCameraMode; cameraHint: string; secondaryRole?: string } {
  const { run, turnIndex, focusRole, isNarratorTurn, characterMatrix, diceEvent } = params;
  const isNovel = run.runMode === 'novel';
  const activeCards = (characterMatrix ?? []).filter((c) => c.presenceMode !== 'dormant');
  const focusKey = normalizeCharNameKey(focusRole);
  const peerCards = activeCards.filter((c) => normalizeCharNameKey(c.name) !== focusKey);
  const peer = peerCards.length > 0 ? peerCards[(turnIndex - 1) % peerCards.length] : undefined;

  if (isNarratorTurn || diceEvent?.suggestNarratorTurn) {
    return {
      cameraMode: 'cross_cut',
      secondaryRole: peer?.name,
      cameraHint:
        '【🎥 平行双线交叉剪辑 · 全局变数轮】切开单一房间限制，平行展现主现场与场外关联方/环境突变的连锁反应（读者看见山雨欲来的全貌，但剧内各角色仅知晓自己眼前的一角）。',
    };
  }

  let cameraMode: DirectorCameraMode;
  if (run.plannedTurns <= 1) {
    cameraMode = peer ? 'ensemble_live' : 'external_gaze';
  } else if (turnIndex === 1) {
    // Turn 1 (起): Lead with biased character lens (external gaze) or multi-party live friction
    cameraMode = 'external_gaze';
  } else if (turnIndex === run.plannedTurns) {
    // Final planned turn (合): Converge threads on the live stage and freeze on decisive character action
    cameraMode = peer && run.plannedTurns >= 3 ? 'cross_cut' : 'ensemble_live';
  } else {
    // Middle turns (承 / 转): Rotate off-screen interlude, cross-cut, and ensemble live
    const midCycle: DirectorCameraMode[] = ['offscreen_interlude', 'cross_cut', 'ensemble_live', 'external_gaze'];
    cameraMode = midCycle[(turnIndex - 2) % midCycle.length];
  }

  switch (cameraMode) {
    case 'external_gaze':
      return {
        cameraMode,
        secondaryRole: peer?.name,
        cameraHint: `【${CAMERA_MODE_LABELS.external_gaze}】先无缝接住上一幕最后一秒的现场动作与对话，再把叙事重心切入「${focusRole}」带真实脾气、小习惯、私心或暗涌的主观滤镜去观察 {{user}}${peer ? ` 与「${peer.name}」` : ''}；既可展现表层体面与内心的可爱反差/魅力，也可展现微妙试探（有场外暗线发酵时末尾可附 150~300 字幕间切镜）。`,
      };
    case 'offscreen_interlude':
      return {
        cameraMode,
        secondaryRole: peer?.name,
        cameraHint: isNovel
          ? `【${CAMERA_MODE_LABELS.offscreen_interlude}】先把上一章留下的现场过渡自然落定（严禁悬置跳戏），随后将重心切到**无 {{user}} 在场**的私密空间或他人圈子（聚焦「${peer?.name || focusRole}」独处时的真实魅力/面具松动，或角色间背着 {{user}} 的私下互动与暗线），与主线形成自然呼应！`
          : `【${CAMERA_MODE_LABELS.offscreen_interlude}】**必须先稳稳接住并落定当前现场上一秒的话头与动作（严禁把上一楼抛出的球晾在半空跳戏！）**，待主现场自然告一段落或转场时，切出一幕**无 {{user}} 在场**的切片（如「${peer?.name || focusRole}」独处时卸下防备的真实模样/小癖好，或背着 {{user}} 的私下行动），制造自然的戏剧反讽！`,
      };
    case 'cross_cut':
      return {
        cameraMode,
        secondaryRole: peer?.name,
        cameraHint: `【${CAMERA_MODE_LABELS.cross_cut}】先承接好上一幕定格现场，再采用双线平行蒙太奇：一边细致展开「${focusRole}」眼前的互动，另一边交叉切入「${peer?.name || '场外关联方'}」同一时间的动向，让两条线产生自然因果呼应或悬念汇流！`,
      };
    case 'ensemble_live':
    default:
      return {
        cameraMode: 'ensemble_live',
        secondaryRole: peer?.name,
        cameraHint: `【${CAMERA_MODE_LABELS.ensemble_live}】无缝接续上一幕现场，多方立体调度（拒绝单调一问一答）：以「${focusRole}」为主轴展现鲜活神态、个人魅力与真实反应，同时带出在场${peer ? `「${peer.name}」或` : ''}旁观者的微表情与互动化学反应；场外暗线有戏时末尾可自然带出 150~300 字幕间切镜。`,
      };
  }
}

function buildAutoFrictionFocus(params: {
  focusRole: string;
  secondaryRole?: string;
  directorContext?: AutoTurnDirectorContext;
}): string | undefined {
  const { focusRole, secondaryRole, directorContext } = params;
  if (!directorContext) return undefined;
  const matrix = (directorContext.characterMatrix ?? []).filter((c) => c.presenceMode !== 'dormant');
  const focusCard = matrix.find((c) => normalizeCharNameKey(c.name) === normalizeCharNameKey(focusRole));
  const peerCard = secondaryRole
    ? matrix.find((c) => normalizeCharNameKey(c.name) === normalizeCharNameKey(secondaryRole))
    : matrix.find((c) => normalizeCharNameKey(c.name) !== normalizeCharNameKey(focusRole));

  const bits: string[] = [];
  if (focusCard) {
    const fParts = [
      `短期算盘「${focusCard.shortTermGoal}」`,
      focusCard.arcTension ? `面具与软肋「${focusCard.arcTension}」` : '',
      focusCard.immediateWorryAndGrudge && !/^暂无|^无明显|^原有情绪疙瘩已消解/.test(focusCard.immediateWorryAndGrudge)
        ? `未消疙瘩「${focusCard.immediateWorryAndGrudge}」`
        : '',
      focusCard.relationalStance ? `对人态度「${focusCard.relationalStance}」` : '',
    ].filter(Boolean);
    if (fParts.length > 0) {
      bits.push(`【${focusCard.name}】${fParts.join(' ｜ ')}`);
    }
  }
  if (peerCard) {
    const pParts = [
      `异向目的「${peerCard.shortTermGoal}」`,
      peerCard.arcTension ? `弧光「${peerCard.arcTension}」` : '',
      peerCard.knowledgeAndBlindSpots ? `信息边界「${peerCard.knowledgeAndBlindSpots}」` : '',
    ].filter(Boolean);
    if (pParts.length > 0) {
      bits.push(`【对照/暗线 · ${peerCard.name}】${pParts.join(' ｜ ')}`);
    }
  }
  if (directorContext.goals?.short) {
    bits.push(`【底层导演短期靶点】${directorContext.goals.short}`);
  }
  if (directorContext.directive) {
    const compactDir = directorContext.directive.replace(/\s+/g, ' ').trim().slice(0, 220);
    if (compactDir) bits.push(`【近期导演切口】${compactDir}`);
  }
  return bits.length > 0 ? bits.join('\n  ') : undefined;
}

function buildSmartFallbackBeat(params: {
  run: AutoRunState;
  turnIndex: number;
  focusRole: string;
  secondaryRole?: string;
}): string {
  const { run, turnIndex, focusRole, secondaryRole } = params;
  const isNovel = run.runMode === 'novel';
  const total = Math.max(1, run.plannedTurns);
  const peerMention = secondaryRole ? `与「${secondaryRole}」/场外因素` : '与周围人事';

  if (isNovel) {
    if (turnIndex === 1 && total >= 2) {
      return `【起 · 小切口切入与人物魅力立像】围绕「${run.direction}」撰写第 1/${total} 章：先无缝承接当前现场与时间线，从眼前最自然的一件具体小事切入主轴，把「${focusRole}」鲜活的性格魅力、生活质感${peerMention}的微妙张力写透，章末留自然钩子承接下一章`;
    }
    if (turnIndex === total) {
      return `【合 · 因果汇流与余韵定格】围绕「${run.direction}」撰写第 ${turnIndex}/${total} 章：收束前文铺垫的暗线、情绪或关系变化，让「${focusRole}」等人按真实本性与分寸做出合乎逻辑的抉择或情感回应（严守比例守恒，不强行狗血也不突兀倒贴），定格在富有余韵或悬念的画面`;
    }
    return `【承/转 · 连贯递进（日常魅力与暗线并重）】围绕「${run.direction}」撰写第 ${turnIndex}/${total} 章：严丝合缝接住上一章末尾定格的因果与情绪，明确本章核心看点（既可通过生活细节深挖「${focusRole}」${peerMention}的角色魅力与关系默契，也可借信息差将主线矛盾推深一层）`;
  }

  if (turnIndex === 1 && total >= 2) {
    return `【第 1/${total} 拍 · 起：无缝接力与小切口破题】围绕「${run.direction}」自然展开：第一段先接稳上一楼最后一秒的动作与话头，借眼前具体小事带出「${focusRole}」鲜活的性格魅力与真实态度（比例守恒：既不无端敌对找茬，也不无脑顺从媚 User）`;
  }
  if (turnIndex === total) {
    return `【第 ${turnIndex}/${total} 拍 · 合：因果落子与自主定格】收束本幕「${run.direction}」：承接前几拍积累的互动或暗线，让「${focusRole}」依自身真实性格与当前关系分寸直接做出自然行动或回应，定格在有味道或有悬念的瞬间（严禁角色口头列菜单请示 User）`;
  }
  return `【第 ${turnIndex}/${total} 拍 · 承/转：连贯深化（品日常魅力或推主线切口）】围绕「${run.direction}」无缝续写：先接住上一轮留下的现场扣子，把本轮的核心趣味点写透（若是日常情境就专注写出「${focusRole}」的迷人细节与相处默契；若是事件情境就借${peerMention}把关系或线索自然往前推半步）`;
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
  directorContext?: AutoTurnDirectorContext;
  previousTurnRelay?: string;
}): AutoTurnMeta {
  const {
    run,
    turnIndex,
    focusRole,
    isNarratorTurn,
    diceEvent,
    sandwichContext,
    directorContext,
    previousTurnRelay,
  } = params;
  const cam = selectCameraForAutoTurn({
    run,
    turnIndex,
    focusRole,
    isNarratorTurn,
    characterMatrix: directorContext?.characterMatrix,
    diceEvent,
  });
  const frictionFocus = buildAutoFrictionFocus({
    focusRole,
    secondaryRole: cam.secondaryRole,
    directorContext,
  });
  const fallbackBeat =
    run.beats[turnIndex - 1] ||
    buildSmartFallbackBeat({
      run,
      turnIndex,
      focusRole,
      secondaryRole: cam.secondaryRole,
    });

  return {
    runId: run.runId,
    runMode: run.runMode ?? 'rp',
    turnIndex,
    plannedTurns: run.plannedTurns,
    maxTurns: run.maxTurns,
    pacingMode: run.pacingMode,
    focusRole,
    isNarratorTurn,
    cameraMode: cam.cameraMode,
    cameraHint: cam.cameraHint,
    ...(frictionFocus ? { frictionFocus } : {}),
    ...(previousTurnRelay?.trim() ? { previousTurnRelay: previousTurnRelay.trim() } : {}),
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
      ...(meta.previousTurnRelay
        ? [`- 🔗 上一章末尾定格接力锁（开篇必须无缝接住此处的画面、话头与情绪，严禁断档跳戏！）：${meta.previousTurnRelay}`]
        : []),
      `- 本章主视角锚点：${meta.focusRole}`,
      ...(meta.cameraHint ? [`- 本章导演机位调度：${meta.cameraHint}`] : []),
      ...(meta.frictionFocus ? [`- 本章各方算盘分歧与人物弧光支点：\n  ${meta.frictionFocus}`] : []),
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
      '  3. **日常魅力、主线与色色的自然呼吸（推进 ≠ 强行转折 · 拒绝每章硬凑色色 KPI，也拒绝两极极端）**：**推进 ≠ 强行制造突发危机或生硬打断**（情绪沉淀、深入对话与日常魅力延展本身就是有效推进，不必催命赶进度，**纯粹的日常相处同样极具价值**）；每章聚焦写透核心节拍并在自然余韵/悬念落点收笔（Single-Beat Stopping Rule，严禁单章贪多快进连跨多场戏）；**绝不套用现实道德规范束缚虚构角色**——当情境氛围、私欲、交易或距离感自然到火候时，大胆细腻写透**背德感、身份反差、羞耻与沉沦的拉扯**；当处于日常破冰、主线铺垫或严肃冲突章时，安心把人物魅力与剧情写扎实，绝不为硬凑色色让角色突兀发情或无脑倒贴（严格遵循情感反馈比例守恒）！',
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
    ...(meta.previousTurnRelay
      ? [`- 🔗 上一轮定格接力锁（开篇第一段必须无缝接住此处的动作、话头与现场，严禁悬置跳戏！）：${meta.previousTurnRelay}`]
      : []),
    `- 本轮主锚点：${meta.focusRole}${perspectiveHint}`,
    ...(meta.cameraHint ? [`- 本轮导演机位调度：${meta.cameraHint}`] : []),
    ...(meta.frictionFocus ? [`- 本轮算盘分歧与人物弧光支点：\n  ${meta.frictionFocus}`] : []),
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
    '- 叙事、连贯性与比例守恒推演准则：',
    '  1. **跨楼无缝连贯、推进 ≠ 强行转折 & 单拍落点停笔（多视角与多人物联动）**：开篇先稳稳接住上一楼最后一秒的现场动作与对话，绝不生硬跳戏！**推进 ≠ 强行制造意外/硬拐话题**（**纯粹的日常相处完全有独立价值**，情绪沉淀、把当前话题聊深或展现角色独特魅力、冷幽默与相处默契本身就是极佳推进；主线轮则从眼前具体小事顺滑切入）；严格遵循**单拍落点停笔规则（Single-Beat Stopping Rule）**——本轮只专注把这一拍核心互动写透，在角色刚做出自然反应/抛出关键话头或余韵钩子处利落停笔，严禁一楼连跨多场戏草草快进！',
    '  2. **比例守恒与人物主体性（严禁走两极：既防无端敌对，也防无脑媚 User / 严禁客服式端菜单 OOC）**：严格遵守**反馈比例守恒**——既不把正常分歧刻意夸大成深仇大恨，也不夸大正向好感让角色一轮破防倒贴媚 User（一分行动只换一分合乎性格的松动）；**绝对禁止**在结尾列举 A/B/C 选项请示“您看怎么安排/我都听您的”，角色必须按自身性格与分寸**直接做出自然行动**！',
    '  3. **四条铁律禁区**：严禁性格 OOC（包括毫无逻辑地听从或迎合 User）；严禁角色全知（每个角色只能依据自身亲见、亲闻或合理推断的信息行动，绝不隔空读心或共享上帝视角）；**严禁前后文、时间线与世界设定打架**；严禁替 User 擅自做出重大不可逆抉择。',
    '  4. **色色与正剧/人设双轨平衡（日常魅力与主线自然呼吸 · 拒绝每轮硬凑色色 KPI）**：**绝不以现实道德规范束缚虚构角色**，当情境氛围、私密距离、交易诱导或隐秘欲望自然到火候时，大胆细腻刻画**背德感、身份反差、理智与欲望撕扯及诚实的身体微反应**；当处于日常魅力相处、主线铺垫或严肃交锋轮次时，安心把人物魅力与剧情张力写扎实，**绝不为凑色色硬让角色突兀发情倒贴**！',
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
