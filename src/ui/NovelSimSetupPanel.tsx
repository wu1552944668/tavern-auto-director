import React, { useEffect, useState } from 'react';
import type { App } from '@modelcontextprotocol/ext-apps';
import { callAppTool } from './app-rpc';
import type { CanonSeriesSummaryItem } from './CanonShelfPanel';

interface NovelSimSetupPanelProps {
  app: App | null;
  windowConvId: string | null;
  canonSeries: CanonSeriesSummaryItem[];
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
  onStarted: () => Promise<void>;
  onExportNovel?: (format: 'epub' | 'html') => void;
  onStatusMsg: (msg: string) => void;
}

export function NovelSimSetupPanel({
  app,
  windowConvId,
  canonSeries,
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
  onStarted,
  onExportNovel,
  onStatusMsg,
}: NovelSimSetupPanelProps) {
  const [originMode, setOriginMode] = useState<'from_scratch' | 'canon_fork'>(
    canonSeries.length > 0 ? 'canon_fork' : 'from_scratch',
  );
  const [selectedSeriesId, setSelectedSeriesId] = useState<string>(canonSeries[0]?.seriesId || '');
  const [forkVolIdx, setForkVolIdx] = useState<number>(0);
  const [forkChIdx, setForkChIdx] = useState<number>(0);
  const [forwardRadar, setForwardRadar] = useState<boolean>(true);
  const [chapterCount, setChapterCount] = useState<number>(6);
  const [minChars, setMinChars] = useState<number>(2000);
  const [maxChars, setMaxChars] = useState<number>(3500);
  const [chapterBeatsText, setChapterBeatsText] = useState<string>('');
  const [customStyleNote, setCustomStyleNote] = useState<string>('');
  const [starting, setStarting] = useState(false);

  const selectedSeries = canonSeries.find((s) => s.seriesId === selectedSeriesId) ?? canonSeries[0] ?? null;
  const selectedVol = selectedSeries?.volumes[forkVolIdx] ?? selectedSeries?.volumes[0] ?? null;

  useEffect(() => {
    if (!selectedSeriesId && canonSeries.length > 0) {
      setSelectedSeriesId(canonSeries[0].seriesId);
    }
  }, [canonSeries, selectedSeriesId]);

  useEffect(() => {
    setForkChIdx(0);
  }, [selectedSeriesId, forkVolIdx]);

  async function handleStartNovelRun() {
    if (!app || !direction.trim()) {
      onStatusMsg('请先填写本卷核心大方向 / 总大纲');
      return;
    }
    setStarting(true);
    try {
      const beats = chapterBeatsText
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      const effectiveChapters = beats.length > 0 ? Math.min(15, beats.length) : Math.max(1, Math.min(15, chapterCount));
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
        stopOnCriticalDice: randomIntensity === 'high',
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
      onStatusMsg(`📖 已启动小说推演（共 ${effectiveChapters} 章，每章目标 ${minChars}~${maxChars} 字）`);
    } catch (err) {
      onStatusMsg(`启动小说推演失败: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setStarting(false);
    }
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <div className="muted" style={{ fontSize: 11 }}>
        挂载当前角色卡 + 世界书 + 预设，按大纲连续生成多章完整小说（无 RP 选项打断；任意生成章均可随时点「✏️ 批注重写」局部保真打磨）。
      </div>

      {/* 1. Origin Mode: From Scratch vs Canon Fork Node */}
      <div className="row" style={{ gap: 6, justifyContent: 'flex-start', flexWrap: 'wrap' }}>
        <button
          type="button"
          className={`btn btn-xs ${originMode === 'from_scratch' ? 'btn-primary' : ''}`}
          onClick={() => setOriginMode('from_scratch')}
        >
          🌱 从零 / 纯世界书时间点推演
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
              当前尚未导入原著底本，请先前往顶部「🧪 工坊」Tab 上传原著 TXT/MD（支持多选多卷），或切回「🌱 从零推演」。
            </div>
          ) : (
            <>
              <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                <select
                  className="input"
                  style={{ flex: 1, minWidth: 130, fontSize: 11, padding: '3px 6px' }}
                  value={selectedSeries?.seriesId || ''}
                  onChange={(e) => setSelectedSeriesId(e.target.value)}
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
                    onChange={(e) => setForkVolIdx(Number(e.target.value))}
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
                <div>
                  <div className="muted" style={{ fontSize: 11, marginBottom: 2 }}>
                    分叉基准节点（自动注入前序脉络 + 本章近景原文 + 后文平行暗线雷达）：
                  </div>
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
                </div>
              )}

              <label style={{ fontSize: 11, display: 'inline-flex', alignItems: 'center', gap: 5, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={forwardRadar}
                  onChange={(e) => setForwardRadar(e.target.checked)}
                />
                开启「后文原著平行暗线雷达」（未受蝴蝶效应波及的幕后事件照常发生，已波及线反铁路自然分叉）
              </label>
            </>
          )}
        </div>
      )}

      {/* 2. Total Outline & Per-Chapter Beats */}
      <div>
        <div className="muted" style={{ fontSize: 11, marginBottom: 2 }}>
          本卷总大方向 / 核心蝴蝶效应（可先在「💬 对话导演」里共创敲定）：
        </div>
        <textarea
          className="textarea"
          style={{ minHeight: 56, fontSize: 12 }}
          placeholder="例：从第3卷雨夜分叉，主角提前识破密信陷阱并暗中联络潜伏盟友，围绕城防异变与两人暧昧拉扯推演本卷…"
          value={direction}
          onChange={(e) => setDirection(e.target.value)}
        />
      </div>

      <div>
        <div className="muted" style={{ fontSize: 11, marginBottom: 2 }}>
          逐章细纲（可选，每行 1 章；填写后将严格按行数生成对应章数，留空则按下方章数自动拆拍）：
        </div>
        <textarea
          className="textarea"
          style={{ minHeight: 84, fontSize: 11 }}
          placeholder={
            '第1章：雨夜截获密信，茶寮独处试探与界限拉扯\n第2章：暗查城东矿道异动，幕后黑手提前布网\n第3章：……（每行一章，支持 1~15 章）'
          }
          value={chapterBeatsText}
          onChange={(e) => setChapterBeatsText(e.target.value)}
        />
      </div>

      {/* 3. Chapter Count, Word Count & Style Guidance */}
      <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
        <label style={{ fontSize: 11, display: 'inline-flex', alignItems: 'center', gap: 4 }}>
          计划章数
          <input
            type="number"
            className="input"
            style={{ width: 54, padding: '2px 5px', fontSize: 11 }}
            min={1}
            max={15}
            value={chapterCount}
            disabled={chapterBeatsText.trim().length > 0}
            onChange={(e) => setChapterCount(Math.max(1, Math.min(15, Number(e.target.value) || 6)))}
          />
        </label>
        <label style={{ fontSize: 11, display: 'inline-flex', alignItems: 'center', gap: 4 }}>
          单章字数
          <input
            type="number"
            className="input"
            style={{ width: 64, padding: '2px 5px', fontSize: 11 }}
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
            style={{ width: 64, padding: '2px 5px', fontSize: 11 }}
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
          <option value="off">随机变数：关（纯按细纲）</option>
          <option value="low">随机变数：低（微澜）</option>
          <option value="medium">随机变数：中（戏剧波折）</option>
          <option value="high">随机变数：高（强意外）</option>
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

      <input
        className="input"
        style={{ fontSize: 11 }}
        placeholder="补充文风/作品特色叮嘱（可选；若所选书架已配五维文风卡会自动注入）"
        value={customStyleNote}
        onChange={(e) => setCustomStyleNote(e.target.value)}
      />

      <div className="row" style={{ gap: 6 }}>
        <input
          className="input"
          style={{ flex: 1, fontSize: 11 }}
          placeholder="附加注意事项（分号分隔，可选）"
          value={guidelinesText}
          onChange={(e) => setGuidelinesText(e.target.value)}
        />
        <input
          className="input"
          style={{ flex: 1, fontSize: 11 }}
          placeholder="绝对红线（分号分隔，可选）"
          value={redlinesText}
          onChange={(e) => setRedlinesText(e.target.value)}
        />
      </div>

      <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
        <div style={{ display: 'flex', gap: 6 }}>
          {onExportNovel && (
            <>
              <button type="button" className="btn btn-xs" onClick={() => onExportNovel('epub')} title="一键导出标准 EPUB 电子书（带完整章节目录树，同时落盘本地 小说导出/ 目录）">
                📕 导出 EPUB（含目录）
              </button>
              <button type="button" className="btn btn-xs" onClick={() => onExportNovel('html')} title="导出带左侧悬浮目录树的单文件网页阅读器，双击即看">
                🌐 导出带目录 HTML
              </button>
            </>
          )}
        </div>
        <button
          type="button"
          className="btn btn-primary"
          disabled={starting || !direction.trim()}
          onClick={handleStartNovelRun}
        >
          {starting ? '启动中…' : '📖 开始连续章节推演'}
        </button>
      </div>
    </div>
  );
}
