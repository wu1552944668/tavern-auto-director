import React, { useEffect, useState } from 'react';
import type { DirectorTrackMode, StoryChronicleSnapshot } from '../core/types';
import { DEFAULT_CHRONICLE_TEMPLATE } from '../core/chronicle-spine';

interface ChronicleSpinePanelProps {
  spine?: StoryChronicleSnapshot | null;
  compact?: boolean;
  disabled?: boolean;
  onSave: (patch: {
    pinnedMainGoal: string;
    mainGoalLocked: boolean;
    activeTrack: DirectorTrackMode;
    activeSubThread: string;
    pinnedKeyFacts: string[];
    storyChronicle: string;
  }) => Promise<void>;
}

export function ChronicleSpinePanel({
  spine,
  compact = false,
  disabled = false,
  onSave,
}: ChronicleSpinePanelProps) {
  const [pinnedMainGoal, setPinnedMainGoal] = useState(spine?.pinnedMainGoal ?? '');
  const [mainGoalLocked, setMainGoalLocked] = useState(spine?.mainGoalLocked ?? true);
  const [activeTrack, setActiveTrack] = useState<DirectorTrackMode>(spine?.activeTrack ?? 'main');
  const [activeSubThread, setActiveSubThread] = useState(spine?.activeSubThread ?? '');
  const [keyFactsText, setKeyFactsText] = useState((spine?.pinnedKeyFacts ?? []).join('\n'));
  const [storyChronicle, setStoryChronicle] = useState(spine?.storyChronicle ?? '');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setPinnedMainGoal(spine?.pinnedMainGoal ?? '');
    setMainGoalLocked(spine?.mainGoalLocked ?? true);
    setActiveTrack(spine?.activeTrack ?? 'main');
    setActiveSubThread(spine?.activeSubThread ?? '');
    setKeyFactsText((spine?.pinnedKeyFacts ?? []).join('\n'));
    setStoryChronicle(spine?.storyChronicle ?? '');
  }, [
    spine?.pinnedMainGoal,
    spine?.mainGoalLocked,
    spine?.activeTrack,
    spine?.activeSubThread,
    spine?.storyChronicle,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    (spine?.pinnedKeyFacts ?? []).join('\n'),
  ]);

  const trimmedChron = storyChronicle.trim();
  const hasTimelineHeader = trimmedChron.includes('【事件及时间线】');
  const hasGrowthHeader = trimmedChron.includes('【成长线】');
  const formatValid = !trimmedChron || (hasTimelineHeader && hasGrowthHeader);

  const handleSave = async () => {
    setSaving(true);
    try {
      const facts = keyFactsText
        .split(/\r?\n/)
        .map((s) => s.replace(/^[-*•\d.)\s]+/, '').trim())
        .filter(Boolean);
      await onSave({
        pinnedMainGoal: pinnedMainGoal.trim(),
        mainGoalLocked,
        activeTrack,
        activeSubThread: activeSubThread.trim(),
        pinnedKeyFacts: facts,
        storyChronicle: storyChronicle.trim(),
      });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="card-box" style={compact ? { padding: '8px 10px', gap: 6 } : undefined}>
      <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
        <div>
          <strong>📜 主支线双轨锚定 & 事件时间线/成长线总账</strong>
          {!compact && (
            <div className="muted" style={{ marginTop: 2 }}>
              锁定长期主线节点防止后台导演跑偏；支线事件（日常/关系/专线/背德）挂在主线 I/II 下自由生长；纯文字精确时间总账随滑窗注入并支持退楼回退。
            </div>
          )}
        </div>
        <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
          <button
            type="button"
            className={`btn btn-xs ${mainGoalLocked ? 'btn-primary' : ''}`}
            disabled={disabled || saving}
            onClick={() => setMainGoalLocked((v) => !v)}
            title="加锁后，后台周期导演在主线未真正收束前无权擅自篡改主线节点"
          >
            {mainGoalLocked ? '🔒 主线已加锁' : '🔓 主线未加锁'}
          </button>
          <button
            type="button"
            className="btn btn-xs btn-primary"
            disabled={disabled || saving}
            onClick={() => void handleSave()}
          >
            {saving ? '保存中…' : '💾 保存锚点与总账'}
          </button>
        </div>
      </div>

      <div className="row" style={{ gap: 6, alignItems: 'center' }}>
        <span className="muted" style={{ whiteSpace: 'nowrap' }}>当前主线节点：</span>
        <input
          className="input"
          placeholder="例：I. 借东厢修缮查清账目亏空（锁定后未完结前绝不偏航）"
          value={pinnedMainGoal}
          disabled={disabled || saving}
          onChange={(e) => setPinnedMainGoal(e.target.value)}
        />
      </div>

      <div className="row" style={{ gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
        <span className="muted" style={{ whiteSpace: 'nowrap' }}>当前运行轨道：</span>
        <div style={{ display: 'flex', gap: 4 }}>
          <button
            type="button"
            className={`btn btn-xs ${activeTrack === 'main' ? 'btn-primary' : ''}`}
            disabled={disabled || saving}
            onClick={() => setActiveTrack('main')}
          >
            🧭 推进主线
          </button>
          <button
            type="button"
            className={`btn btn-xs ${activeTrack === 'sub' ? 'btn-primary' : ''}`}
            disabled={disabled || saving}
            onClick={() => setActiveTrack('sub')}
          >
            🌿 挂载支线
          </button>
        </div>
        {activeTrack === 'sub' && (
          <input
            className="input"
            style={{ flex: 1, minWidth: 180 }}
            placeholder="当前支线编号与名称（例：2. 雨夜留宿试探底线）"
            value={activeSubThread}
            disabled={disabled || saving}
            onChange={(e) => setActiveSubThread(e.target.value)}
          />
        )}
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
        <span className="muted">📌 不可违背关键细节 / 承诺 / 关系既成事实锚点（每行一条）：</span>
        <textarea
          className="textarea"
          style={{ minHeight: compact ? 52 : 64, fontSize: 12 }}
          placeholder="例：崇祯九年三月初四酉时，东厢查账约定三日后交底册&#10;两人已在雨夜越界亲吻，女方表面嘴硬但私下留了后门钥匙"
          value={keyFactsText}
          disabled={disabled || saving}
          onChange={(e) => setKeyFactsText(e.target.value)}
        />
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
        <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
          <span className="muted">
            📜 纯文字滚动总账（零 XML · 精确时间节点 · 不回避敏感事实）：
            {trimmedChron && (
              <span style={{ marginLeft: 6, color: formatValid ? '#6ee7b7' : '#fcd34d' }}>
                {formatValid ? '✓ 双栏结构规范' : '⚠️ 请保留【事件及时间线】与【成长线】两个标题'}
              </span>
            )}
          </span>
          <button
            type="button"
            className="btn btn-xs"
            disabled={disabled || saving}
            onClick={() => {
              if (!storyChronicle.trim()) {
                setStoryChronicle(DEFAULT_CHRONICLE_TEMPLATE);
              } else {
                setStoryChronicle((prev) => `${prev.trim()}\n\n${DEFAULT_CHRONICLE_TEMPLATE}`);
              }
            }}
          >
            📋 插入标准模板
          </button>
        </div>
        <textarea
          className="textarea"
          style={{ minHeight: compact ? 130 : 190, fontSize: 12, fontFamily: 'var(--font-serif)' }}
          placeholder={DEFAULT_CHRONICLE_TEMPLATE}
          value={storyChronicle}
          disabled={disabled || saving}
          onChange={(e) => setStoryChronicle(e.target.value)}
        />
      </div>
    </div>
  );
}
