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
        cameraHint: `【${CAMERA_MODE_LABELS.external_gaze}】把叙事重心切入「${focusRole}」带私心、防备、偏见或隐秘暗涌的主观滤镜，去审视、揣测甚至误读 {{user}}${peer ? ` 与「${peer.name}」` : ''}的言行；着力写出她表层体面应付与内心真实算盘的反差（若场外暗线有戏，末尾可附 150~300 字无 {{user}} 在场的幕间切镜）。`,
      };
    case 'offscreen_interlude':
      return {
        cameraMode,
        secondaryRole: peer?.name,
        cameraHint: isNovel
          ? `【${CAMERA_MODE_LABELS.offscreen_interlude}】本章大胆将大片镜头切到**无 {{user}} 在场**的私密空间或他人社交圈（聚焦「${peer?.name || focusRole}」独处时的面具松动/隐秘失态，或角色之间背着 {{user}} 的私下交锋与筹划），与主线形成强烈戏剧反讽！`
          : `【${CAMERA_MODE_LABELS.offscreen_interlude}】拒绝全程黏在 {{user}} 身边！除推进当前现场外，必须用鲜明篇幅（或转场切镜）演出**无 {{user}} 在场**的一幕（如「${peer?.name || focusRole}」背着 {{user}} 的私下行动、独处时卸下伪装的真实反应、或与他人私下通气/较劲），制造读者知情但剧内 {{user}} 绝不知情的暗流张力！`,
      };
    case 'cross_cut':
      return {
        cameraMode,
        secondaryRole: peer?.name,
        cameraHint: `【${CAMERA_MODE_LABELS.cross_cut}】采用双线平行蒙太奇：一边推进「${focusRole}」所在现场的博弈拉扯，另一边交叉切入「${peer?.name || '场外关联方/第三方'}」同一时间正在逼近的行动或信息差错位，让两条线在本轮产生因果擦碰或悬念挤压！`,
      };
    case 'ensemble_live':
    default:
      return {
        cameraMode: 'ensemble_live',
        secondaryRole: peer?.name,
        cameraHint: `【${CAMERA_MODE_LABELS.ensemble_live}】多方同场立体调度（严禁退化成单人客服式一问一答）：以「${focusRole}」为主轴的同时，同步写出在场${peer ? `「${peer.name}」或` : ''}旁观者的微表情、插话拆台、暗中吃味或利益算计；有场外暗线发酵时允许在末尾自然带出 150~300 字幕间场外切镜。`,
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
      return `【起 · 算盘错位与防线试探】围绕「${run.direction}」撰写第 1/${total} 章：先主动毙掉平淡顺推的套路开局，从「${focusRole}」的私心算盘${peerMention}的不兼容处切入，在具体生活/冲突细节中撬出表层面具的第一道裂痕，章末留暗流钩子`;
    }
    if (turnIndex === total) {
      return `【合 · 临界碰撞与弧光定格】围绕「${run.direction}」撰写第 ${turnIndex}/${total} 章：汇聚前文积累的信息差与情感/利益挤压，迫使「${focusRole}」等人在两难中按真实本性做出越界、反击或破防抉择，定格在余震未平的高张力文学悬念处`;
    }
    return `【承/转 · 多线发酵与面具撕扯】围绕「${run.direction}」撰写第 ${turnIndex}/${total} 章：拒绝原地重复上一章模式，引入「${focusRole}」${peerMention}的信息差误判、场外暗线汇入或体面防线与隐秘私欲的正面拉扯，把矛盾推深一层`;
  }

  if (turnIndex === 1 && total >= 2) {
    return `【第 1/${total} 拍 · 起：算盘分歧与反套路切入】围绕「${run.direction}」破题：先淘汰全员顺从附和的温吞走向，让「${focusRole}」带着自己的短期算盘、自尊防线或小脾气主动出招/试探（允许阳奉阴违、谈条件或反向拿捏），挑起真实戏剧张力`;
  }
  if (turnIndex === total) {
    return `【第 ${turnIndex}/${total} 拍 · 合：暗线汇流与自主拍板定格】收束本幕「${run.direction}」：让前几拍铺垫的信息差或各方算盘正面擦碰，「${focusRole}」依自身性格与私心直接做出独立行动或越界举动，定格在极具悬念与拉扯感的瞬间（严禁角色口头报菜单请示 User）`;
  }
  return `【第 ${turnIndex}/${total} 拍 · 承/转：多视角破局与弧光施压】围绕「${run.direction}」升级局势：严禁停在原地干聊，通过场外暗线切入、信息差错位或直击「${focusRole}」面具下的真软肋${peerMention}产生新化学反应，迫使关系或局势发生实质位移`;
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
}): AutoTurnMeta {
  const { run, turnIndex, focusRole, isNarratorTurn, diceEvent, sandwichContext, directorContext } = params;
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
    '- 叙事、反套路与群像推演准则：',
    '  1. **反套路第一直觉淘汰 & 多视角与多人物联动（多机位切换）**：落笔前先主动避开最平淡温吞、最顺水推舟的套路写法！严格执行上方【导演机位调度】（主现场群像 / 他者滤镜反看 User / 穿插无 User 在场的幕间暗线切镜 / 平行双线交叉剪辑），利用信息差、误判与各自算盘制造戏剧张力。',
    '  2. **议程不对称与人物弧光（严禁媚 User / 严禁客服式端菜单 OOC）**：角色绝非配合 User 演出的工具人——在互动中贯彻其【面具 vs 真软肋】，允许护短、嘴硬心虚、藏私、阳奉阴违、借机讨价还价、反向试探/拿捏 User 或忙自己的事；**绝对禁止**在结尾列举 A/B/C 选项请示“您看怎么安排/我都听您的”，角色必须按自身性格与私心**直接拍板行动**，靠客观局势悬念定格！',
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
