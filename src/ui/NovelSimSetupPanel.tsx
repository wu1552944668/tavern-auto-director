import React, { useEffect, useState } from 'react';
import type { App } from '@modelcontextprotocol/ext-apps';
import type {
  CharacterNodeState,
  PhasedStageItem,
  StoryPhasedPlan,
} from '../core/types';
import { callAppTool } from './app-rpc';
import type { CanonSeriesSummaryItem } from './CanonShelfPanel';
import { CharacterMatrixBoard } from './CharacterMatrixBoard';

export interface DirectorDispatchOptions {
  followUpMessage?: string;
  displaySummary?: string;
  taskLabel?: string;
  followUpTaskLabel?: string;
}

interface NovelSimSetupPanelProps {
  app: App | null;
  windowConvId: string | null;
  canonSeries: CanonSeriesSummaryItem[];
  characterMatrix: CharacterNodeState[];
  matrixGreetingStale?: boolean;
  maxFloorIndex?: number;
  phasedPlan: StoryPhasedPlan | null;
  canDispatchDirector?: boolean;
  directorSending?: boolean;
  direction: string;
  setDirection: (v: string) => void;
  guidelinesText: string;
  setGuidelinesText: (v: string) => void;
  redlinesText: string;
  setRedlinesText: (v: string) => void;
  toneTags: string[];
  randomIntensity: 'off' | 'low' | 'medium' | 'high';
  setRandomIntensity: (v: 'off' | 'low' | 'medium' | 'high') => void;
  writerModel: 'inherit' | 'flash_lite' | 'flash' | 'pro';
  setWriterModel: (v: 'inherit' | 'flash_lite' | 'flash' | 'pro') => void;
  onMatrixUpdated: (next: CharacterNodeState[]) => void;
  onPhasedPlanUpdated: (next: StoryPhasedPlan | null) => void;
  onDispatchDirectorPrompt?: (promptText: string, opts?: DirectorDispatchOptions) => Promise<void>;
  onSwitchToDirectorChat?: () => void;
  onStarted: () => Promise<void>;
  onExportNovel?: (format: 'epub' | 'html') => void;
  onStatusMsg: (msg: string) => void;
}

export function NovelSimSetupPanel({
  app,
  windowConvId,
  canonSeries,
  characterMatrix,
  matrixGreetingStale = false,
  maxFloorIndex = 0,
  phasedPlan,
  canDispatchDirector = true,
  directorSending = false,
  direction,
  setDirection,
  guidelinesText,
  setGuidelinesText,
  redlinesText,
  setRedlinesText,
  toneTags,
  randomIntensity,
  setRandomIntensity,
  writerModel,
  setWriterModel,
  onMatrixUpdated,
  onPhasedPlanUpdated,
  onDispatchDirectorPrompt,
  onSwitchToDirectorChat,
  onStarted,
  onExportNovel,
  onStatusMsg,
}: NovelSimSetupPanelProps) {
  const [originMode, setOriginMode] = useState<'from_scratch' | 'canon_fork'>(
    phasedPlan?.originMode ?? (canonSeries.length > 0 ? 'canon_fork' : 'from_scratch'),
  );
  const [selectedSeriesId, setSelectedSeriesId] = useState<string>(
    phasedPlan?.canonSeriesId || canonSeries[0]?.seriesId || '',
  );
  const [forkVolIdx, setForkVolIdx] = useState<number>(phasedPlan?.forkVolumeIndex ?? 0);
  const [forkChIdx, setForkChIdx] = useState<number>(phasedPlan?.forkChapterIndex ?? 0);
  const [forwardRadar, setForwardRadar] = useState<boolean>(phasedPlan?.includeForwardRadar ?? true);

  const [minChars, setMinChars] = useState<number>(phasedPlan?.targetMinChars ?? 2000);
  const [maxChars, setMaxChars] = useState<number>(phasedPlan?.targetMaxChars ?? 3500);
  const [customStyleNote, setCustomStyleNote] = useState<string>(phasedPlan?.styleGuidance ?? '');
  const [weaveCriticalDice, setWeaveCriticalDice] = useState<boolean>(
    phasedPlan?.stopOnCriticalDice === undefined ? true : !phasedPlan.stopOnCriticalDice,
  );
  const [pauseAfterCharStep, setPauseAfterCharStep] = useState<boolean>(false);
  const [showInlineMatrixDrawer, setShowInlineMatrixDrawer] = useState<boolean>(false);

  // Stage editor state
  const [editingStageId, setEditingStageId] = useState<string | null>(null);
  const [stageDraft, setStageDraft] = useState<{
    title: string;
    objective: string;
    targetChapters: number;
    beatsText: string;
  }>({ title: '', objective: '', targetChapters: 3, beatsText: '' });

  // Legacy one-shot fallback drawer
  const [showLegacyOneShot, setShowLegacyOneShot] = useState(false);
  const [legacyChapters, setLegacyChapters] = useState(6);
  const [legacyBeatsText, setLegacyBeatsText] = useState('');
  const [starting, setStarting] = useState(false);

  const selectedSeries = canonSeries.find((s) => s.seriesId === selectedSeriesId) ?? canonSeries[0] ?? null;
  const selectedVol = selectedSeries?.volumes[forkVolIdx] ?? selectedSeries?.volumes[0] ?? null;
  const selectedCh = selectedVol?.chapters[forkChIdx] ?? null;

  useEffect(() => {
    if (!selectedSeriesId && canonSeries.length > 0) {
      setSelectedSeriesId(canonSeries[0].seriesId);
    }
  }, [canonSeries, selectedSeriesId]);

  const forkContextHint =
    originMode === 'canon_fork' && selectedSeries && selectedVol
      ? `以原著书架《${selectedSeries.title}》（seriesId="${selectedSeries.seriesId}"）第 ${selectedVol.volumeIndex + 1} 卷《${selectedVol.title}》第 #${forkChIdx + 1} 章《${selectedCh?.title || ''}》为分叉基准节点`
      : '从当前角色卡与世界书初始时间点（或最新楼层现场）出发';

  const stages = phasedPlan?.stages ?? [];
  const activeStage =
    stages.find((s) => s.status === 'active') ??
    stages.find((s) => s.status === 'pending') ??
    null;

  async function persistPlan(nextPlan: StoryPhasedPlan | null) {
    if (!app) return;
    const res = await callAppTool(app, 'story_app_update_phased_plan', {
      ...(windowConvId ? { conversationId: windowConvId } : {}),
      ...(nextPlan ? { phasedPlan: nextPlan } : { clear: true }),
    });
    const sc = res?.structuredContent as { phasedPlan?: StoryPhasedPlan | null } | undefined;
    onPhasedPlanUpdated(sc?.phasedPlan ?? null);
  }

  function buildStep1CharacterOnlyPrompt(): string {
    const canonReadNote =
      originMode === 'canon_fork' && selectedSeries
        ? `（请先调用 canon_read 核对该分叉章节及前后暗线事实！）`
        : '';
    return [
      `【后台第 1 次独立调用：专心锚定当前节点全员独立生活状态卡（物理禁止构思后续剧情！）】`,
      `- 起点基准：${forkContextHint}${canonReadNote}`,
      '本步严禁构思后续剧情大纲、路线分支或阶段！请将 100% 算力用于深挖当前节点在场及场外关联核心人物的真实底盘（去 {{user}} 中心化，绝不把角色捏成配合剧情的工具人；若有久未出场角色同步按时间流逝推进场外时钟）：',
      '1. 为每位核心角色建立/校准四维动态状态与长线锚点（🩺身体与生理状态[体力伤病/衣着痕迹/情动余韵] / 🎯近期目标与现实困难 / 💭小情绪·真实想法与认知盲区[含面具防线 vs 深层软肋私欲+刻度] / 🕸️社交情况·自有圈子与对人态度 / 🏔️长线追求 / 🎲突遭变数）；',
      '2. 将完整的全员状态卡填入 `director_commit_reply` 的 `suggestedCharacterMatrix` 直接写入底层账本，并在 `reply` 中简明总结各人物此刻的真实算盘分歧、面具软肋反差与潜在碰撞点。',
    ].join('\n');
  }

  function buildStep2PlotBlueprintPrompt(): string {
    const seedIdea = direction.trim()
      ? `我的初步念头/引子：${direction.trim()}`
      : '我未预设固定套路，请纯粹顺着各角色各自的长短线追求、日常圈子与人际张力自然碰撞出最有张力的主线方向。';
    return [
      `【后台第 2 次独立调用：基于已锁死的人物生活状态卡，碰撞多路线与「近细远粗」阶段蓝图】`,
      `- 起点基准：${forkContextHint}`,
      `- ${seedIdea}`,
      '请严格以上下文刚刚落盘的《全员分层状态矩阵》为不可篡改的硬前提（顺因推果，既不刻意夸大敌意搞狗血极端，也不夸大正向反馈让角色无脑媚 {{user}}），通过 `director_commit_reply` 提交：',
      '1. 在 `reply` 与 `suggestedBranches` 中给出 **3~5 条主线脊梁清晰、切入点自然的差异化大方向**（每条讲清：**从眼前哪件具体小事切入 + 核心有趣之处 + 对角色魅力/关系与主线的合理意义**，并对路上可能遇到的难题按 `🟢当场化解 / 🟡是否值得开支线专线攻克 / 🔴客观死局需绕行` 实事求是评估，绝不刻意渲染灾难后果）；',
      '2. 将最优主轴拆为 **3~4 个阶段/幕**（每幕默认 `targetChapters: 3`）填入 `suggestedPhasedPlan`：',
      '   - **近细远粗 + 连贯节奏铁律**：仅在 **第 1 阶段** 展开 `2~3` 条前后因果严丝合缝的 `chapterBeats`（每章都写明**如何承接上一幕话头、本章核心看点[允许慢节奏展现角色魅力的日常回，与关系拉扯/主线推进张弛交替]**，并自然穿插多视角/场外暗线，绝不预写死谁顺从谁），并附上 4~6 条合乎逻辑的 `suggestedEventPool` 跑团变数；',
      '   - **第 2~4 远期阶段**：只写 1~2 句阶段碰撞里程碑 `objective`，`chapterBeats` 留空 `[]`，留待第 1 阶段跑团骰子与每层人物状态更新后再动态展开！',
    ].join('\n');
  }

  function handleCoCreateMasterAndStages(onlyStep2 = false) {
    if (!onDispatchDirectorPrompt) return;
    if (onlyStep2) {
      void onDispatchDirectorPrompt(buildStep2PlotBlueprintPrompt(), {
        displaySummary: `🎬 基于已确认的全员状态卡（${characterMatrix.length}人），生成多路线与近细远粗阶段蓝图`,
        taskLabel: '② 正在碰撞多路线与阶段蓝图…',
      });
      onSwitchToDirectorChat?.();
      return;
    }
    if (pauseAfterCharStep) {
      setShowInlineMatrixDrawer(true);
      void onDispatchDirectorPrompt(buildStep1CharacterOnlyPrompt(), {
        displaySummary: '👥 先独立定盘当前节点全员生活状态卡（定完暂停供过目微调）',
        taskLabel: '① 正在锚定全员生活状态…',
      });
      return;
    }
    void onDispatchDirectorPrompt(buildStep1CharacterOnlyPrompt(), {
      followUpMessage: buildStep2PlotBlueprintPrompt(),
      displaySummary: `🎬 两步人物驱动规划：① 锚定全员生活状态 → ② 碰撞全卷多路线与分阶段跑团蓝图${direction.trim() ? `（引子：${direction.trim()}）` : ''}`,
      taskLabel: '① 正在锚定全员生活状态…',
      followUpTaskLabel: '② 正在碰撞多路线与阶段蓝图…',
    });
    onSwitchToDirectorChat?.();
  }

  function handleExpandNextStageViaDirector(stage: PhasedStageItem) {
    if (!onDispatchDirectorPrompt || !phasedPlan) return;
    const step1Settle = [
      `【阶段停靠 · 第 1 次独立调用：结算上一幕蝴蝶效应与推进场外角色时钟（本步禁排章纲！）】`,
      `- 上一幕刚刚跑完，请结合最新楼层里**跑团骰子实际引发的变数**与已流逝的剧情时间：`,
      `1. 全面校准全员四维状态卡（谁的身体与衣着状态留下了新痕迹？谁的近期目标受阻或达成了？谁攒了新小情绪或真正解开了旧疙瘩？谁的认知盲区被打破了？社交关系与企图有何新变化？**对上一幕未出场的已建档角色，按时间流逝把她们的场外生活时钟往前推进一格**）；`,
      `2. 将最新全员状态卡填入 \`director_commit_reply\` 的 \`suggestedCharacterMatrix\` 写入底层账本，简要说明各角色最新处境。`,
    ].join('\n');
    const step2Expand = [
      `【阶段停靠 · 第 2 次独立调用：基于最新全员状态，动态展开第 ${stage.stageIndex} 幕《${stage.title}》碰撞细纲】`,
      `- 全卷主轴：${phasedPlan.masterObjective}`,
      `- 请严格基于刚刚校准落盘的《全员分层状态矩阵》，动态修正后续阶段走向（如有必要可调整远期里程碑），并为当前激活的 **第 ${stage.stageIndex} 幕《${stage.title}》**（原定焦点：${stage.objective}）展开 \`${stage.targetChapters}\` 章具体的「处境 + 动机碰撞式」\`chapterBeats\`（绝不强扭顺从，保留角色自有圈子与多视角切片），连同完整 \`stages\` 填入 \`suggestedPhasedPlan\`，并刷新本幕专属 \`suggestedEventPool\`！`,
    ].join('\n');
    void onDispatchDirectorPrompt(step1Settle, {
      followUpMessage: step2Expand,
      displaySummary: `🎬 阶段停靠两步复盘：① 结算人物状态与场外时钟 → ② 动态展开第 ${stage.stageIndex} 幕《${stage.title}》`,
      taskLabel: `① 结算人物状态与场外时钟…`,
      followUpTaskLabel: `② 展开第 ${stage.stageIndex} 幕碰撞细纲…`,
    });
    onSwitchToDirectorChat?.();
  }

  async function handleStartActiveStage() {
    if (!app || !phasedPlan || !activeStage) return;
    setStarting(true);
    try {
      const guidelines = guidelinesText
        .split(/\r?\n|；|;/)
        .map((s) => s.trim())
        .filter(Boolean);
      const redlines = redlinesText
        .split(/\r?\n|；|;/)
        .map((s) => s.trim())
        .filter(Boolean);
      const useCanonFork = originMode === 'canon_fork' && Boolean(selectedSeries && selectedVol);
      const remainingChapters = Math.max(1, activeStage.targetChapters - activeStage.completedChapters);
      const beatsForRun =
        activeStage.chapterBeats.length > 0
          ? activeStage.chapterBeats.slice(activeStage.completedChapters, activeStage.completedChapters + remainingChapters)
          : [];

      // Ensure activeStage is marked active in persisted plan
      const updatedPlan: StoryPhasedPlan = {
        ...phasedPlan,
        stopOnCriticalDice: !weaveCriticalDice,
        originMode,
        canonSeriesId: selectedSeries?.seriesId,
        forkVolumeIndex: selectedVol?.volumeIndex,
        forkChapterIndex: forkChIdx,
        includeForwardRadar: forwardRadar,
        targetMinChars: minChars,
        targetMaxChars: maxChars,
        styleGuidance: customStyleNote.trim() || undefined,
        stages: phasedPlan.stages.map((s) => ({
          ...s,
          status: s.stageId === activeStage.stageId ? 'active' : s.status === 'active' ? 'pending' : s.status,
        })),
        updatedAt: new Date().toISOString(),
      };
      await persistPlan(updatedPlan);

      const effectiveRandom = randomIntensity === 'off' ? 'off' : randomIntensity;
      const stageDirection = `【全卷主轴】${phasedPlan.masterObjective} ｜ 【当前第 ${activeStage.stageIndex}/${phasedPlan.stages.length} 幕：${activeStage.title}】${activeStage.objective}`;

      const res = await callAppTool(app, 'story_app_prepare_auto_run', {
        runMode: 'novel',
        direction: stageDirection,
        ...(beatsForRun.length > 0 ? { beats: beatsForRun } : {}),
        guidelines,
        redlines,
        toneTags,
        turnMode: 'fixed',
        requestedTurns: remainingChapters,
        maxTurns: remainingChapters,
        randomIntensity: effectiveRandom,
        writerModel,
        stopOnGoal: false,
        stopOnCriticalDice: !weaveCriticalDice,
        stageId: activeStage.stageId,
        stageIndex: activeStage.stageIndex,
        stageTitle: activeStage.title,
        ...(useCanonFork && selectedSeries
          ? {
              canonSeriesId: selectedSeries.seriesId,
              forkVolumeIndex: selectedVol!.volumeIndex,
              forkChapterIndex: forkChIdx,
              includeForwardRadar: forwardRadar,
            }
          : selectedSeries
            ? { canonSeriesId: selectedSeries.seriesId }
            : {}),
        targetMinChars: minChars,
        targetMaxChars: maxChars,
        ...(customStyleNote.trim() ? { styleGuidance: customStyleNote.trim() } : {}),
        ...(windowConvId ? { conversationId: windowConvId } : {}),
      });
      if (res?.isError) {
        onStatusMsg('暂存阶段推演蓝图失败');
        return;
      }
      await onStarted();
      await app.sendMessage({
        role: 'user',
        content: [{ type: 'text', text: '[Auto-Director] 执行已就绪的自动推进' }],
      });
      onStatusMsg(
        `🎲 已启动第 ${activeStage.stageIndex} 幕《${activeStage.title}》（共 ${remainingChapters} 章，跑完本幕自动停靠复盘）`,
      );
    } catch (err) {
      onStatusMsg(`启动阶段推演失败: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setStarting(false);
    }
  }

  async function handleStartLegacyOneShot() {
    if (!app || !direction.trim()) {
      onStatusMsg('请先填写本卷总大方向');
      return;
    }
    setStarting(true);
    try {
      const beats = legacyBeatsText
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      const effectiveChapters = beats.length > 0 ? Math.min(15, beats.length) : Math.max(1, Math.min(15, legacyChapters));
      const guidelines = guidelinesText
        .split(/\r?\n|；|;/)
        .map((s) => s.trim())
        .filter(Boolean);
      const redlines = redlinesText
        .split(/\r?\n|；|;/)
        .map((s) => s.trim())
        .filter(Boolean);
      const useCanonFork = originMode === 'canon_fork' && Boolean(selectedSeries && selectedVol);

      const res = await callAppTool(app, 'story_app_prepare_auto_run', {
        runMode: 'novel',
        direction: direction.trim(),
        ...(beats.length > 0 ? { beats: beats.slice(0, 15) } : {}),
        guidelines,
        redlines,
        toneTags,
        turnMode: 'fixed',
        requestedTurns: effectiveChapters,
        maxTurns: effectiveChapters,
        randomIntensity,
        writerModel,
        stopOnGoal: false,
        stopOnCriticalDice: !weaveCriticalDice,
        ...(useCanonFork && selectedSeries
          ? {
              canonSeriesId: selectedSeries.seriesId,
              forkVolumeIndex: selectedVol!.volumeIndex,
              forkChapterIndex: forkChIdx,
              includeForwardRadar: forwardRadar,
            }
          : selectedSeries
            ? { canonSeriesId: selectedSeries.seriesId }
            : {}),
        targetMinChars: minChars,
        targetMaxChars: maxChars,
        ...(customStyleNote.trim() ? { styleGuidance: customStyleNote.trim() } : {}),
        ...(windowConvId ? { conversationId: windowConvId } : {}),
      });
      if (res?.isError) {
        onStatusMsg('暂存小说推演蓝图失败');
        return;
      }
      await onStarted();
      await app.sendMessage({
        role: 'user',
        content: [{ type: 'text', text: '[Auto-Director] 执行已就绪的自动推进' }],
      });
      onStatusMsg(`📖 已启动连续推演（共 ${effectiveChapters} 章）`);
    } finally {
      setStarting(false);
    }
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <div className="muted" style={{ fontSize: 11 }}>
        <strong>分阶段跑团小说推演</strong>：点击下方「🎬 AI 共创大方向 & 拆分阶段蓝图」，后台会自动分<strong>两次独立调用</strong>串行完成（① 先专心定盘全员生活状态卡，禁凑剧情套路 → ② 再顺着人物追求碰撞总主轴与近细远粗阶段）；推进中每一章默认自动更新人物状态，每幕结束自动停靠复盘！
      </div>

      {/* 0. Origin Mode: From Scratch vs Canon Fork Node */}
      <div className="row" style={{ gap: 6, justifyContent: 'flex-start', flexWrap: 'wrap' }}>
        <button
          type="button"
          className={`btn btn-xs ${originMode === 'from_scratch' ? 'btn-primary' : ''}`}
          onClick={() => setOriginMode('from_scratch')}
        >
          🌱 从当前卡/世界书起点推演
        </button>
        <button
          type="button"
          className={`btn btn-xs ${originMode === 'canon_fork' ? 'btn-primary' : ''}`}
          onClick={() => setOriginMode('canon_fork')}
        >
          🔀 以原著某卷某章为基准分叉推演
        </button>
      </div>

      {originMode === 'canon_fork' && (
        <div
          style={{
            padding: 8,
            borderRadius: 6,
            background: 'rgba(255,255,255,0.03)',
            border: '1px solid var(--ink-border)',
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
          }}
        >
          {canonSeries.length === 0 ? (
            <div className="muted" style={{ fontSize: 11 }}>
              当前尚未导入原著底本，请先前往顶部「🧪 工坊」Tab 上传原著小说 TXT/MD 或转写漫画场记。
            </div>
          ) : (
            <>
              <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                <select
                  className="input"
                  style={{ flex: 1, minWidth: 130, fontSize: 11, padding: '3px 6px' }}
                  value={selectedSeries?.seriesId || ''}
                  onChange={(e) => {
                    setSelectedSeriesId(e.target.value);
                    setForkVolIdx(0);
                    setForkChIdx(0);
                  }}
                >
                  {canonSeries.map((s) => (
                    <option key={s.seriesId} value={s.seriesId}>
                      《{s.title}》（{s.volumes.length}卷{s.styleProfile ? ' · 🎨含文风卡' : ''}）
                    </option>
                  ))}
                </select>
                {selectedSeries && selectedSeries.volumes.length > 0 && (
                  <select
                    className="input"
                    style={{ flex: 1, minWidth: 130, fontSize: 11, padding: '3px 6px' }}
                    value={forkVolIdx}
                    onChange={(e) => {
                      setForkVolIdx(Number(e.target.value));
                      setForkChIdx(0);
                    }}
                  >
                    {selectedSeries.volumes.map((v) => (
                      <option key={v.volumeId} value={v.volumeIndex}>
                        第 {v.volumeIndex + 1} 卷：{v.title}（{v.chapterCount}章）
                      </option>
                    ))}
                  </select>
                )}
              </div>

              {selectedVol && selectedVol.chapters.length > 0 && (
                <select
                  className="input"
                  style={{ width: '100%', fontSize: 11, padding: '3px 6px' }}
                  value={forkChIdx}
                  onChange={(e) => setForkChIdx(Number(e.target.value))}
                >
                  {selectedVol.chapters.map((c) => (
                    <option key={c.index} value={c.index}>
                      #{c.index + 1} {c.title}（{c.charCount}字
                      {c.detectedCharacters.length > 0 ? ` · 登场:${c.detectedCharacters.slice(0, 4).join('/')}` : ''}）
                    </option>
                  ))}
                </select>
              )}

              <label style={{ fontSize: 11, display: 'inline-flex', alignItems: 'center', gap: 5, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={forwardRadar}
                  onChange={(e) => setForwardRadar(e.target.checked)}
                />
                开启「后文原著平行暗线雷达」（未受蝴蝶效应波及的外部事件照常演化）
              </label>
            </>
          )}
        </div>
      )}

      {/* Unified Master Possibilities & Near-Fine/Far-Coarse Stage Blueprint (runs 2 serial backend calls automatically) */}
      <div
        style={{
          padding: 8,
          borderRadius: 6,
          background: 'rgba(255,255,255,0.03)',
          border: '1px solid var(--ink-border)',
          display: 'flex',
          flexDirection: 'column',
          gap: 6,
        }}
      >
        <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
          <strong style={{ fontSize: 12 }}>
            🗺️ 全卷总主轴 & 分阶段跑团蓝图（近细远粗）
          </strong>
          <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', alignItems: 'center' }}>
            {onDispatchDirectorPrompt && (
              <button
                type="button"
                className="btn btn-xs btn-primary"
                disabled={!canDispatchDirector || directorSending}
                onClick={() => handleCoCreateMasterAndStages(false)}
                title="后台自动串行发起两次独立调用：① 先专心考据定盘全员生活状态卡 → ② 再基于已落盘状态卡碰撞 3~5 条路线与近细远粗阶段蓝图"
              >
                {directorSending
                  ? '后台两步规划中…'
                  : pauseAfterCharStep
                    ? '👥 先定盘全员状态卡'
                    : '🎬 AI 共创大方向 & 拆分阶段蓝图'}
              </button>
            )}
            {onDispatchDirectorPrompt && pauseAfterCharStep && characterMatrix.length > 0 && (
              <button
                type="button"
                className="btn btn-xs btn-primary"
                disabled={!canDispatchDirector || directorSending}
                onClick={() => handleCoCreateMasterAndStages(true)}
                title="人物状态已确认，执行第 2 次调用碰撞路线与阶段蓝图"
              >
                ▶ 继续碰撞阶段蓝图
              </button>
            )}
            <button
              type="button"
              className="btn btn-xs"
              onClick={() => {
                const basePlan: StoryPhasedPlan = phasedPlan ?? {
                  masterObjective: direction.trim() || '各方长线追求交汇下的全卷主轴',
                  stages: [],
                  updatedAt: new Date().toISOString(),
                };
                const nextIdx = basePlan.stages.length + 1;
                const added: StoryPhasedPlan = {
                  ...basePlan,
                  stages: [
                    ...basePlan.stages,
                    {
                      stageId: `stage_${Date.now()}`,
                      stageIndex: nextIdx,
                      title: `第 ${nextIdx} 幕`,
                      objective: '填写本阶段各方追求的碰撞焦点（不预设谁顺从谁）',
                      targetChapters: 3,
                      completedChapters: 0,
                      status: basePlan.stages.some((s) => s.status === 'active') ? 'pending' : 'active',
                      chapterBeats: [],
                    },
                  ],
                  updatedAt: new Date().toISOString(),
                };
                void persistPlan(added);
              }}
            >
              ➕ 手动加阶段
            </button>
            {phasedPlan && (
              <button
                type="button"
                className="btn btn-xs"
                onClick={() => void persistPlan(null)}
              >
                清空阶段
              </button>
            )}
          </div>
        </div>

        <input
          className="input"
          style={{ fontSize: 11.5, padding: '4px 6px' }}
          placeholder="初步念头 / 全卷总主轴（可留空直接点上方「🎬 AI 共创大方向 & 拆分阶段蓝图」，或在此输入你想看的核心冲突）"
          value={phasedPlan ? phasedPlan.masterObjective : direction}
          onChange={(e) => {
            setDirection(e.target.value);
            if (phasedPlan) {
              onPhasedPlanUpdated({ ...phasedPlan, masterObjective: e.target.value });
            }
          }}
          onBlur={() => {
            if (phasedPlan) void persistPlan(phasedPlan);
          }}
        />

        <div className="row" style={{ flexWrap: 'wrap', gap: 8, fontSize: 10.5 }}>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, cursor: 'pointer' }} className="muted">
            <input
              type="checkbox"
              checked={pauseAfterCharStep}
              onChange={(e) => setPauseAfterCharStep(e.target.checked)}
            />
            ⏸ 定完人物状态先暂停让我过目（默认不勾：后台自动串行跑完两次调用一气呵成）
          </label>
          <button
            type="button"
            className="btn btn-xs"
            style={{ fontSize: 10, padding: '1px 6px' }}
            onClick={() => setShowInlineMatrixDrawer((v) => !v)}
          >
            🧭 底层人物状态已自动同步（{characterMatrix.length} 人）{showInlineMatrixDrawer || matrixGreetingStale ? '▲ 收起' : '▼ 查看/微调'}
          </button>
        </div>

        {(showInlineMatrixDrawer || matrixGreetingStale) && (
          <CharacterMatrixBoard
            app={app}
            windowConvId={windowConvId}
            characterMatrix={characterMatrix}
            matrixGreetingStale={matrixGreetingStale}
            maxFloorIndex={maxFloorIndex}
            canDispatchDirector={canDispatchDirector}
            directorSending={directorSending}
            forkContextHint={forkContextHint}
            compact
            onMatrixUpdated={onMatrixUpdated}
            onDispatchDirectorPrompt={(p) =>
              onDispatchDirectorPrompt ? onDispatchDirectorPrompt(p) : Promise.resolve()
            }
            onStatusMsg={onStatusMsg}
          />
        )}

        {stages.length === 0 ? (
          <div className="muted" style={{ fontSize: 11 }}>
            直接点击上方 <strong>「🎬 AI 共创大方向 & 拆分阶段蓝图」</strong> 即可：后台第 1 次调用先专心锚定人物生活状态卡，第 2 次调用自动碰撞出 3~5 种可能性并拆出 3~4 个阶段（第 1 阶段含具体碰撞节拍与跑团事件池，远期阶段留白给骰子发挥）。
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {stages.map((st) => {
              const isAct = activeStage?.stageId === st.stageId;
              const isEditing = editingStageId === st.stageId;
              return (
                <div
                  key={st.stageId}
                  style={{
                    padding: '6px 8px',
                    borderRadius: 6,
                    fontSize: 11,
                    background: isAct ? 'rgba(212, 163, 89, 0.14)' : 'rgba(0,0,0,0.2)',
                    border: isAct
                      ? '1.5px solid #d4a359'
                      : '1px solid rgba(255,255,255,0.07)',
                  }}
                >
                  {isEditing ? (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                      <div className="row" style={{ gap: 6 }}>
                        <input
                          className="input"
                          style={{ flex: 1, fontSize: 11, padding: '2px 6px' }}
                          value={stageDraft.title}
                          onChange={(e) => setStageDraft({ ...stageDraft, title: e.target.value })}
                          placeholder="阶段标题"
                        />
                        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                          章数
                          <input
                            type="number"
                            className="input"
                            style={{ width: 48, fontSize: 11, padding: '2px 4px' }}
                            min={1}
                            max={8}
                            value={stageDraft.targetChapters}
                            onChange={(e) =>
                              setStageDraft({
                                ...stageDraft,
                                targetChapters: Math.max(1, Math.min(8, Number(e.target.value) || 3)),
                              })
                            }
                          />
                        </label>
                      </div>
                      <input
                        className="input"
                        style={{ fontSize: 11, padding: '2px 6px' }}
                        value={stageDraft.objective}
                        onChange={(e) => setStageDraft({ ...stageDraft, objective: e.target.value })}
                        placeholder="本阶段碰撞焦点（严禁预先写死谁顺从谁）"
                      />
                      <textarea
                        className="textarea"
                        style={{ minHeight: 58, fontSize: 11 }}
                        value={stageDraft.beatsText}
                        onChange={(e) => setStageDraft({ ...stageDraft, beatsText: e.target.value })}
                        placeholder="本阶段逐章处境碰撞节拍（每行 1 章；远期阶段建议留空）"
                      />
                      <div className="row" style={{ justifyContent: 'flex-end', gap: 6 }}>
                        <button type="button" className="btn btn-xs" onClick={() => setEditingStageId(null)}>
                          取消
                        </button>
                        <button
                          type="button"
                          className="btn btn-xs btn-primary"
                          onClick={async () => {
                            if (!phasedPlan) return;
                            const nextBeats = stageDraft.beatsText
                              .split(/\r?\n/)
                              .map((l) => l.trim())
                              .filter(Boolean);
                            const nextStages = phasedPlan.stages.map((x) =>
                              x.stageId === st.stageId
                                ? {
                                    ...x,
                                    title: stageDraft.title.trim() || x.title,
                                    objective: stageDraft.objective.trim() || x.objective,
                                    targetChapters:
                                      nextBeats.length > 0 ? nextBeats.length : stageDraft.targetChapters,
                                    chapterBeats: nextBeats,
                                  }
                                : x,
                            );
                            await persistPlan({ ...phasedPlan, stages: nextStages });
                            setEditingStageId(null);
                            onStatusMsg(`💾 已保存第 ${st.stageIndex} 幕蓝图`);
                          }}
                        >
                          保存本幕
                        </button>
                      </div>
                    </div>
                  ) : (
                    <>
                      <div className="row" style={{ marginBottom: 2, flexWrap: 'wrap', gap: 4 }}>
                        <div>
                          <strong>
                            {st.status === 'completed'
                              ? '✅ '
                              : isAct
                                ? '▶ '
                                : '⏳ '}
                            第 {st.stageIndex} 幕 · {st.title}
                          </strong>
                          <span className="muted" style={{ marginLeft: 6 }}>
                            （进度 {st.completedChapters}/{st.targetChapters} 章）
                          </span>
                        </div>
                        <div style={{ display: 'flex', gap: 4 }}>
                          {!isAct && st.status !== 'completed' && phasedPlan && (
                            <button
                              type="button"
                              className="btn btn-xs"
                              style={{ fontSize: 10, padding: '0 5px' }}
                              onClick={() => {
                                const nextStages = phasedPlan.stages.map((x) => ({
                                  ...x,
                                  status:
                                    x.stageId === st.stageId
                                      ? ('active' as const)
                                      : x.status === 'active'
                                        ? ('pending' as const)
                                        : x.status,
                                }));
                                void persistPlan({ ...phasedPlan, stages: nextStages });
                              }}
                            >
                              设为当前幕
                            </button>
                          )}
                          {isAct && st.chapterBeats.length === 0 && onDispatchDirectorPrompt && (
                            <button
                              type="button"
                              className="btn btn-xs btn-primary"
                              style={{ fontSize: 10, padding: '0 6px' }}
                              disabled={!canDispatchDirector || directorSending}
                              onClick={() => handleExpandNextStageViaDirector(st)}
                            >
                              🧭 结合上幕实况展开本幕细纲
                            </button>
                          )}
                          <button
                            type="button"
                            className="btn btn-xs"
                            style={{ fontSize: 10, padding: '0 5px' }}
                            onClick={() => {
                              setStageDraft({
                                title: st.title,
                                objective: st.objective,
                                targetChapters: st.targetChapters,
                                beatsText: st.chapterBeats.join('\n'),
                              });
                              setEditingStageId(st.stageId);
                            }}
                          >
                            ✏️ 编辑
                          </button>
                        </div>
                      </div>
                      <div style={{ opacity: 0.92 }}>焦点：{st.objective}</div>
                      {st.chapterBeats.length > 0 ? (
                        <div className="muted" style={{ marginTop: 3, whiteSpace: 'pre-wrap' }}>
                          {st.chapterBeats.map((b, idx) => `  • 第${idx + 1}章：${b}`).join('\n')}
                        </div>
                      ) : (
                        <div className="muted" style={{ marginTop: 2, fontStyle: 'italic' }}>
                          （远期留白：待前序阶段跑团骰子与人物状态结算后再动态展开）
                        </div>
                      )}
                    </>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* STEP 3: TTRPG Randomness, Word Count & Launch Bar */}
      <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
        <label style={{ fontSize: 11, display: 'inline-flex', alignItems: 'center', gap: 4 }}>
          单章字数
          <input
            type="number"
            className="input"
            style={{ width: 62, padding: '2px 5px', fontSize: 11 }}
            min={800}
            max={12000}
            step={200}
            value={minChars}
            onChange={(e) => setMinChars(Number(e.target.value) || 2000)}
          />
          ~
          <input
            type="number"
            className="input"
            style={{ width: 62, padding: '2px 5px', fontSize: 11 }}
            min={1000}
            max={15000}
            step={200}
            value={maxChars}
            onChange={(e) => setMaxChars(Number(e.target.value) || 3500)}
          />
        </label>
        <select
          className="input"
          style={{ width: 'auto', fontSize: 11, padding: '2px 6px' }}
          value={randomIntensity}
          onChange={(e) => setRandomIntensity(e.target.value as 'off' | 'low' | 'medium' | 'high')}
        >
          <option value="low">🎲 跑团随机：低（生活微澜）</option>
          <option value="medium">🎲 跑团随机：中（推荐·人际与意外波折）</option>
          <option value="high">🎲 跑团随机：高（强戏剧变数）</option>
          <option value="off">跑团随机：关</option>
        </select>
        <select
          className="input"
          style={{ width: 'auto', fontSize: 11, padding: '2px 6px' }}
          value={writerModel}
          onChange={(e) => setWriterModel(e.target.value as 'inherit' | 'flash_lite' | 'flash' | 'pro')}
        >
          <option value="inherit">模型：跟随当前窗口</option>
          <option value="pro">模型：Pro（深度文学推荐）</option>
          <option value="flash">模型：Flash（快速试推）</option>
        </select>
      </div>

      <label style={{ fontSize: 11, display: 'inline-flex', alignItems: 'center', gap: 5, cursor: 'pointer' }}>
        <input
          type="checkbox"
          checked={weaveCriticalDice}
          onChange={(e) => setWeaveCriticalDice(e.target.checked)}
        />
        阶段中途骰出极端变数（大成功/大失败）时，顺着变数自然圆完本幕剩余 1~2 章，到阶段停靠点再复盘（取消勾选则当场紧急刹车）
      </label>

      <div className="row" style={{ gap: 6 }}>
        <input
          className="input"
          style={{ flex: 1, fontSize: 11 }}
          placeholder="补充文风叮嘱（可选）"
          value={customStyleNote}
          onChange={(e) => setCustomStyleNote(e.target.value)}
        />
        <input
          className="input"
          style={{ flex: 1, fontSize: 11 }}
          placeholder="附加注意事项（分号分隔）"
          value={guidelinesText}
          onChange={(e) => setGuidelinesText(e.target.value)}
        />
        <input
          className="input"
          style={{ flex: 1, fontSize: 11 }}
          placeholder="绝对红线（分号分隔）"
          value={redlinesText}
          onChange={(e) => setRedlinesText(e.target.value)}
        />
      </div>

      <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          {onExportNovel && (
            <>
              <button
                type="button"
                className="btn btn-xs"
                onClick={() => onExportNovel('epub')}
                title="一键导出标准 EPUB 电子书（自动按「第X幕 → 第Y章」生成两级目录树！）"
              >
                📕 导出两级目录 EPUB
              </button>
              <button type="button" className="btn btn-xs" onClick={() => onExportNovel('html')}>
                🌐 导出 HTML
              </button>
            </>
          )}
          <button
            type="button"
            className="btn btn-xs"
            onClick={() => setShowLegacyOneShot((v) => !v)}
          >
            {showLegacyOneShot ? '收起单次直推' : '⚡ 传统单次直推'}
          </button>
        </div>

        {activeStage && phasedPlan && (
          <button
            type="button"
            className="btn btn-primary"
            disabled={starting}
            onClick={handleStartActiveStage}
          >
            {starting
              ? '启动中…'
              : `🎲 推进第 ${activeStage.stageIndex} 幕《${activeStage.title}》（${Math.max(1, activeStage.targetChapters - activeStage.completedChapters)} 章 · 完幕自动停靠）`}
          </button>
        )}
      </div>

      {showLegacyOneShot && (
        <div
          style={{
            padding: 8,
            borderRadius: 6,
            background: 'rgba(0,0,0,0.18)',
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
          }}
        >
          <div className="muted" style={{ fontSize: 11 }}>
            传统一次性连续生成（不拆阶段，适合短篇一次性跑完）：
          </div>
          <textarea
            className="textarea"
            style={{ minHeight: 54, fontSize: 11 }}
            placeholder="逐章细纲（可选，每行 1 章；留空则按章数自动拆拍）"
            value={legacyBeatsText}
            onChange={(e) => setLegacyBeatsText(e.target.value)}
          />
          <div className="row">
            <label style={{ fontSize: 11, display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              连续章数
              <input
                type="number"
                className="input"
                style={{ width: 52, fontSize: 11, padding: '2px 4px' }}
                min={1}
                max={15}
                value={legacyChapters}
                onChange={(e) => setLegacyChapters(Math.max(1, Math.min(15, Number(e.target.value) || 6)))}
              />
            </label>
            <button
              type="button"
              className="btn btn-xs btn-primary"
              disabled={starting || !direction.trim()}
              onClick={handleStartLegacyOneShot}
            >
              📖 一次性连续推演
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
