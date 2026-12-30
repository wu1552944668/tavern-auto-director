import React, { useEffect, useState } from 'react';
import type { App } from '@modelcontextprotocol/ext-apps';
import type { CharacterNodeState } from '../core/types';
import { callAppTool } from './app-rpc';

interface CharacterMatrixBoardProps {
  app: App | null;
  windowConvId: string | null;
  characterMatrix: CharacterNodeState[];
  matrixGreetingStale?: boolean;
  maxFloorIndex?: number;
  canDispatchDirector?: boolean;
  directorSending?: boolean;
  forkContextHint?: string;
  compact?: boolean;
  /** 'reader-strip' renders a compact clickable pill bar for the top of the Chat tab; 'board' renders the full panel */
  mode?: 'board' | 'reader-strip';
  onMatrixUpdated: (next: CharacterNodeState[]) => void;
  onDispatchDirectorPrompt?: (promptText: string) => Promise<void>;
  onStatusMsg: (msg: string) => void;
}

const EMPTY_DRAFT: CharacterNodeState = {
  name: '',
  roleTag: '',
  physicalState: '',
  longTermPursuit: '',
  shortTermGoal: '',
  immediateWorryAndGrudge: '',
  dailyNeedsAndCircle: '',
  knowledgeAndBlindSpots: '',
  relationalStance: '',
  arcTension: '',
  unexpectedVariable: '',
};

export function CharacterMatrixBoard({
  app,
  windowConvId,
  characterMatrix,
  matrixGreetingStale = false,
  maxFloorIndex = 0,
  canDispatchDirector = true,
  directorSending = false,
  forkContextHint,
  compact = false,
  mode = 'board',
  onMatrixUpdated,
  onDispatchDirectorPrompt,
  onStatusMsg,
}: CharacterMatrixBoardProps) {
  const [selectedName, setSelectedName] = useState<string | null>(null);
  const [editingName, setEditingName] = useState<string | null>(null);
  const [addingNew, setAddingNew] = useState(false);
  const [draft, setDraft] = useState<CharacterNodeState>(EMPTY_DRAFT);
  const [saving, setSaving] = useState(false);

  // Historical floor snapshot inspection ('live' or floor number)
  const [inspectFloor, setInspectFloor] = useState<'live' | number>('live');
  const [historicalMatrix, setHistoricalMatrix] = useState<CharacterNodeState[] | null>(null);
  const [loadingHistory, setLoadingHistory] = useState(false);

  const displayedMatrix = inspectFloor === 'live' ? characterMatrix : (historicalMatrix ?? []);

  useEffect(() => {
    if (inspectFloor !== 'live' && inspectFloor > maxFloorIndex) {
      setInspectFloor('live');
      setHistoricalMatrix(null);
    }
  }, [inspectFloor, maxFloorIndex]);

  useEffect(() => {
    if (mode === 'board' && !selectedName && displayedMatrix.length > 0) {
      setSelectedName(displayedMatrix[0].name);
    } else if (selectedName && displayedMatrix.length > 0 && !displayedMatrix.some((c) => c.name === selectedName)) {
      setSelectedName(mode === 'board' ? displayedMatrix[0].name : null);
    }
  }, [displayedMatrix, mode, selectedName]);

  async function handleSelectHistoryFloor(val: string) {
    if (val === 'live' || !app) {
      setInspectFloor('live');
      setHistoricalMatrix(null);
      return;
    }
    const floorNum = Number(val);
    if (!Number.isFinite(floorNum) || floorNum < 0) return;
    setInspectFloor(floorNum);
    setLoadingHistory(true);
    try {
      const res = await callAppTool(app, 'story_app_get_floor_character_matrix', {
        floorIndex: floorNum,
        ...(windowConvId ? { conversationId: windowConvId } : {}),
      });
      const sc = res?.structuredContent as { characterMatrix?: CharacterNodeState[] } | undefined;
      setHistoricalMatrix(sc?.characterMatrix ?? []);
    } finally {
      setLoadingHistory(false);
    }
  }

  async function saveSingleCard(card: CharacterNodeState) {
    if (!app || !card.name.trim()) return;
    setSaving(true);
    try {
      const res = await callAppTool(app, 'story_app_update_character_matrix', {
        ...(windowConvId ? { conversationId: windowConvId } : {}),
        characters: [card],
      });
      const sc = res?.structuredContent as { characterMatrix?: CharacterNodeState[] } | undefined;
      if (sc?.characterMatrix) {
        onMatrixUpdated(sc.characterMatrix);
      }
      setInspectFloor('live');
      setHistoricalMatrix(null);
      setEditingName(null);
      setAddingNew(false);
      setSelectedName(card.name.trim());
      onStatusMsg(`💾 已保存「${card.name}」的状态卡`);
    } finally {
      setSaving(false);
    }
  }

  async function handleToggleLock(c: CharacterNodeState) {
    if (!app || inspectFloor !== 'live') return;
    const nextLocked = !c.locked;
    const res = await callAppTool(app, 'story_app_update_character_matrix', {
      ...(windowConvId ? { conversationId: windowConvId } : {}),
      characters: [{ ...c, locked: nextLocked }],
    });
    const sc = res?.structuredContent as { characterMatrix?: CharacterNodeState[] } | undefined;
    if (sc?.characterMatrix) onMatrixUpdated(sc.characterMatrix);
    onStatusMsg(
      nextLocked
        ? `🔒 已锁定「${c.name}」（后台回合不会自动覆盖你的手改内容）`
        : `🔓 已解锁「${c.name}」（允许随剧情自动增量更新）`,
    );
  }

  async function handleCyclePresenceMode(c: CharacterNodeState) {
    if (!app || inspectFloor !== 'live') return;
    const cur = c.presenceMode ?? 'auto';
    const nextMode: CharacterNodeState['presenceMode'] =
      cur === 'auto' ? 'pinned' : cur === 'pinned' ? 'dormant' : 'auto';
    const res = await callAppTool(app, 'story_app_update_character_matrix', {
      ...(windowConvId ? { conversationId: windowConvId } : {}),
      characters: [{ ...c, presenceMode: nextMode }],
    });
    const sc = res?.structuredContent as { characterMatrix?: CharacterNodeState[] } | undefined;
    if (sc?.characterMatrix) onMatrixUpdated(sc.characterMatrix);
    const labelMap = {
      auto: '🔄 自动按需读取（在场完整状态 / 已登场场外1行摘要 / 未登场0Token省略）',
      pinned: '📌 常驻精读（每轮始终注入完整状态卡）',
      dormant: '💤 休眠隐藏（写手侧强制 0 Token 不注入）',
    };
    onStatusMsg(`已切换「${c.name}」为 ${labelMap[nextMode]}`);
  }

  async function handleDelete(name: string) {
    if (!app || inspectFloor !== 'live') return;
    const res = await callAppTool(app, 'story_app_update_character_matrix', {
      ...(windowConvId ? { conversationId: windowConvId } : {}),
      deleteCharacterName: name,
    });
    const sc = res?.structuredContent as { characterMatrix?: CharacterNodeState[] } | undefined;
    if (sc?.characterMatrix) onMatrixUpdated(sc.characterMatrix);
    if (selectedName === name) setSelectedName(null);
    onStatusMsg(`已移除「${name}」的状态卡`);
  }

  async function handleClearAll() {
    if (!app) return;
    const res = await callAppTool(app, 'story_app_update_character_matrix', {
      ...(windowConvId ? { conversationId: windowConvId } : {}),
      replaceAll: true,
      characters: [],
    });
    const sc = res?.structuredContent as { characterMatrix?: CharacterNodeState[] } | undefined;
    onMatrixUpdated(sc?.characterMatrix ?? []);
    setSelectedName(null);
    onStatusMsg('🗑️ 已清空旧开场白的人物状态卡');
  }

  function handleInferMatrixViaDirector() {
    if (!onDispatchDirectorPrompt) return;
    const forkLine = forkContextHint ? `\n基准起点：${forkContextHint}` : '';
    const prompt = [
      `【校准当前节点全员四大维度活人状态卡（底层全局生效）】${forkLine}`,
      '请严格紧扣当前最新定格现场（或最新 #0 楼开场白/原著分叉点）与世界书真实设定，梳理当前在场及场外关联的所有核心人物（去 {{user}} 中心化；久未出场角色同步结合时间流逝推进场外进度）：',
      '1. 为每位核心角色推演四大核心动态维度 + 底色锚点：',
      '   - 🩺 身体与生理状态（physicalState）：体力/伤病/醉意/疲惫、衣着外貌痕迹、情动敏感余韵或私密印记；',
      '   - 🎯 近期目标与现实困难（shortTermGoal）：眼下主动在推进的目标 + 正卡在哪道具体困难/缺口上；',
      '   - 💭 小情绪 · 表里想法与盲区：当下小脾气/委屈/心虚（immediateWorryAndGrudge） + 嘴上防卫面具 vs 心里真实想法/隐秘欲望（arcTension） + 认知视角与盲区（knowledgeAndBlindSpots）；',
      '   - 🕸️ 社交情况 · 人际问题与企图：自有圈子近期动态与日常（dailyNeedsAndCircle） + 与谁有摩擦/把柄、对其他角色及对 {{user}} 的真实企图与态度（relationalStance）；',
      '   - 🏔️ 长线追求（longTermPursuit）与 🎲 突遭变数（unexpectedVariable，如有）；',
      '2. 将完整的全员状态卡填入 `director_commit_reply` 的 `suggestedCharacterMatrix` 参数直接同步到底层引擎，并在 reply 简述各角色当前状态亮点与摩擦切口。',
    ].join('\n');
    void onDispatchDirectorPrompt(prompt);
  }

  function renderEditor(isNew: boolean) {
    return (
      <div
        style={{
          padding: 8,
          borderRadius: 6,
          background: 'rgba(212, 163, 89, 0.12)',
          border: '1px solid rgba(212, 163, 89, 0.4)',
          display: 'flex',
          flexDirection: 'column',
          gap: 5,
          fontSize: 11.5,
        }}
      >
        <div className="row" style={{ gap: 6 }}>
          <input
            className="input"
            style={{ flex: 1, fontSize: 11.5, padding: '3px 6px' }}
            placeholder="角色姓名（必填）"
            value={draft.name}
            disabled={!isNew}
            onChange={(e) => setDraft({ ...draft, name: e.target.value })}
          />
          <input
            className="input"
            style={{ flex: 1, fontSize: 11.5, padding: '3px 6px' }}
            placeholder="身份/状态标签（如：核心女主 / 场外暗线）"
            value={draft.roleTag ?? ''}
            onChange={(e) => setDraft({ ...draft, roleTag: e.target.value })}
          />
        </div>
        <input
          className="input"
          style={{ fontSize: 11.5, padding: '3px 6px' }}
          placeholder="🩺 身体与生理状态（体力/伤病/醉意、衣着痕迹、情动敏感余韵或私密印记）"
          value={draft.physicalState ?? ''}
          onChange={(e) => setDraft({ ...draft, physicalState: e.target.value })}
        />
        <input
          className="input"
          style={{ fontSize: 11.5, padding: '3px 6px' }}
          placeholder="🎯 近期目标与现实困难（主动在忙的事 + 眼下卡在哪道具体难题/缺口上）"
          value={draft.shortTermGoal}
          onChange={(e) => setDraft({ ...draft, shortTermGoal: e.target.value })}
        />
        <input
          className="input"
          style={{ fontSize: 11.5, padding: '3px 6px' }}
          placeholder="💭 当下小情绪与心结（委屈/吃醋/小脾气/心虚，未解开不自动清零）"
          value={draft.immediateWorryAndGrudge}
          onChange={(e) => setDraft({ ...draft, immediateWorryAndGrudge: e.target.value })}
        />
        <input
          className="input"
          style={{ fontSize: 11.5, padding: '3px 6px' }}
          placeholder="🎭 表里反差与真实想法（嘴上怎么装 vs 心里真实想法/隐秘欲望 + 弧光刻度）"
          value={draft.arcTension ?? ''}
          onChange={(e) => setDraft({ ...draft, arcTension: e.target.value })}
        />
        <input
          className="input"
          style={{ fontSize: 11.5, padding: '3px 6px' }}
          placeholder="🔒 认知视角与盲区（知道什么 / 还被瞒着什么 / 误会了什么）"
          value={draft.knowledgeAndBlindSpots}
          onChange={(e) => setDraft({ ...draft, knowledgeAndBlindSpots: e.target.value })}
        />
        <input
          className="input"
          style={{ fontSize: 11.5, padding: '3px 6px' }}
          placeholder="🕸️ 社交圈动态与日常（自有圈子近期动向、作息与私密需求）"
          value={draft.dailyNeedsAndCircle}
          onChange={(e) => setDraft({ ...draft, dailyNeedsAndCircle: e.target.value })}
        />
        <input
          className="input"
          style={{ fontSize: 11.5, padding: '3px 6px' }}
          placeholder="🤝 社交问题与人际企图（跟谁有矛盾/把柄，对其他角色及 user 的真实算盘）"
          value={draft.relationalStance ?? ''}
          onChange={(e) => setDraft({ ...draft, relationalStance: e.target.value })}
        />
        <details style={{ marginTop: 2 }}>
          <summary className="muted" style={{ cursor: 'pointer', fontSize: 11 }}>
            ▾ 更多底色锚点（长线执念 & 临时突发变数）
          </summary>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 5, marginTop: 5 }}>
            <input
              className="input"
              style={{ fontSize: 11.5, padding: '3px 6px' }}
              placeholder="🏔️ 长线追求（构成主线脊梁的个人执念/理想/底线）"
              value={draft.longTermPursuit}
              onChange={(e) => setDraft({ ...draft, longTermPursuit: e.target.value })}
            />
            <input
              className="input"
              style={{ fontSize: 11.5, padding: '3px 6px' }}
              placeholder="🎲 突遭意外/变数（可选，默认3楼自动消解，填 [已消解] 立即清除）"
              value={draft.unexpectedVariable ?? ''}
              onChange={(e) => setDraft({ ...draft, unexpectedVariable: e.target.value })}
            />
          </div>
        </details>
        <div className="row" style={{ justifyContent: 'flex-end', gap: 6, marginTop: 2 }}>
          <button
            type="button"
            className="btn btn-xs"
            onClick={() => {
              setEditingName(null);
              setAddingNew(false);
            }}
          >
            取消
          </button>
          <button
            type="button"
            className="btn btn-xs btn-primary"
            disabled={saving || !draft.name.trim()}
            onClick={() => void saveSingleCard(draft)}
          >
            {saving ? '保存中…' : '💾 保存状态卡'}
          </button>
        </div>
      </div>
    );
  }

  function renderFourPillarCard(c: CharacterNodeState) {
    if (editingName === c.name && inspectFloor === 'live') {
      return renderEditor(false);
    }
    const isHistorical = inspectFloor !== 'live';
    const pillarBoxStyle: React.CSSProperties = {
      padding: '6px 8px',
      borderRadius: 5,
      background: 'rgba(15, 23, 42, 0.42)',
      border: '1px solid rgba(255,255,255,0.07)',
      display: 'flex',
      flexDirection: 'column',
      gap: 3,
      fontSize: 11.5,
      lineHeight: 1.5,
    };

    return (
      <div
        style={{
          padding: '8px 10px',
          borderRadius: 6,
          background: 'rgba(20, 18, 15, 0.92)',
          border: c.locked ? '1px solid rgba(212,163,89,0.55)' : '1px solid var(--ink-border-strong)',
          display: 'flex',
          flexDirection: 'column',
          gap: 6,
        }}
      >
        <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <strong style={{ color: '#f3d19c', fontSize: 13 }}>{c.name}</strong>
            {c.roleTag && (
              <span className="badge" style={{ fontSize: 10 }}>
                {c.roleTag}
              </span>
            )}
            {c.updatedAtFloor !== undefined && (
              <span className="muted" style={{ fontSize: 10.5 }}>
                #{c.updatedAtFloor}楼结算
              </span>
            )}
            {isHistorical && (
              <span className="badge" style={{ fontSize: 10, background: 'rgba(99,102,241,0.22)', color: '#c7d2fe' }}>
                📜 回看第 #{inspectFloor} 楼快照
              </span>
            )}
          </div>

          <div style={{ display: 'flex', gap: 4, alignItems: 'center', flexWrap: 'wrap' }}>
            {maxFloorIndex > 0 && (
              <select
                className="input"
                style={{ width: 'auto', height: 22, padding: '1px 6px', fontSize: 10.5 }}
                value={String(inspectFloor)}
                onChange={(e) => void handleSelectHistoryFloor(e.target.value)}
                title="切换查看当前最新状态或历史任意楼层当时的角色状态快照"
              >
                <option value="live">最新实时 (#{maxFloorIndex}楼)</option>
                {Array.from({ length: maxFloorIndex }, (_, i) => maxFloorIndex - 1 - i).map((fl) => (
                  <option key={fl} value={String(fl)}>
                    {fl === 0 ? '#0 开场基线' : `回看 #${fl} 楼快照`}
                  </option>
                ))}
              </select>
            )}
            {!isHistorical && (
              <>
                <button
                  type="button"
                  className="btn btn-xs"
                  style={{ fontSize: 10.5, padding: '1px 6px' }}
                  onClick={() => void handleCyclePresenceMode(c)}
                  title="写手注入策略：🔄按需（在场精读/场外1行/未出场0Token） → 📌常驻 → 💤休眠"
                >
                  {c.presenceMode === 'pinned'
                    ? '📌 常驻'
                    : c.presenceMode === 'dormant'
                      ? '💤 休眠'
                      : '🔄 按需'}
                </button>
                <button
                  type="button"
                  className="btn btn-xs"
                  style={{ fontSize: 10.5, padding: '1px 6px' }}
                  onClick={() => void handleToggleLock(c)}
                  title={c.locked ? '已锁定：后台不会自动改写此卡' : '点击锁定：防止后台覆盖手改设定'}
                >
                  {c.locked ? '🔒 已锁' : '🔓'}
                </button>
                <button
                  type="button"
                  className="btn btn-xs"
                  style={{ fontSize: 10.5, padding: '1px 6px' }}
                  onClick={() => {
                    setAddingNew(false);
                    setDraft({ ...c });
                    setEditingName(c.name);
                  }}
                >
                  ✏️ 编辑
                </button>
                <button
                  type="button"
                  className="btn btn-xs btn-danger"
                  style={{ fontSize: 10.5, padding: '1px 5px' }}
                  onClick={() => void handleDelete(c.name)}
                  title="移除该角色状态卡"
                >
                  ×
                </button>
              </>
            )}
            {mode === 'reader-strip' && (
              <button
                type="button"
                className="btn btn-xs"
                style={{ fontSize: 10.5, padding: '1px 6px' }}
                onClick={() => setSelectedName(null)}
              >
                收起
              </button>
            )}
          </div>
        </div>

        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
            gap: 6,
          }}
        >
          <div style={pillarBoxStyle}>
            <strong style={{ color: '#fda4af', fontSize: 11 }}>🩺 身体与生理状态</strong>
            <div>{c.physicalState?.trim() || <span className="muted">身体无恙、衣着常态（有伤病/醉意/亲密痕迹时自动记录）</span>}</div>
          </div>

          <div style={pillarBoxStyle}>
            <strong style={{ color: '#93c5fd', fontSize: 11 }}>🎯 近期目标与现实困难</strong>
            <div>{c.shortTermGoal}</div>
          </div>

          <div style={pillarBoxStyle}>
            <strong style={{ color: '#d8b4fe', fontSize: 11 }}>💭 小情绪 · 真实想法与盲区</strong>
            <div>
              <span className="muted">情绪心结：</span>
              {c.immediateWorryAndGrudge}
            </div>
            {c.arcTension && (
              <div style={{ color: '#e9d5ff' }}>
                <span className="muted">表里想法：</span>
                {c.arcTension}
              </div>
            )}
            <div>
              <span className="muted">知情盲区：</span>
              {c.knowledgeAndBlindSpots}
            </div>
          </div>

          <div style={pillarBoxStyle}>
            <strong style={{ color: '#6ee7b7', fontSize: 11 }}>🕸️ 社交情况 · 人际问题与企图</strong>
            <div>
              <span className="muted">圈子动态：</span>
              {c.dailyNeedsAndCircle}
            </div>
            {c.relationalStance && (
              <div>
                <span className="muted">人际算盘：</span>
                {c.relationalStance}
              </div>
            )}
          </div>
        </div>

        <details>
          <summary className="muted" style={{ cursor: 'pointer', fontSize: 11, userSelect: 'none' }}>
            ▾ 底色锚点：🏔️ 长线追求{c.unexpectedVariable ? ' · 🎲 有临时变数' : ''}
          </summary>
          <div style={{ marginTop: 4, fontSize: 11, lineHeight: 1.45, display: 'flex', flexDirection: 'column', gap: 3 }}>
            <div>
              🏔️ <strong>长线追求</strong>：{c.longTermPursuit}
            </div>
            {c.unexpectedVariable && (
              <div style={{ color: '#fde68a' }}>
                🎲 <strong>突遭变数</strong>：{c.unexpectedVariable}
              </div>
            )}
          </div>
        </details>
      </div>
    );
  }

  // --- Mode 1: Compact clickable pill strip at top of Chat Reader ---
  if (mode === 'reader-strip') {
    const activeChar = displayedMatrix.find((c) => c.name === selectedName) ?? null;
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
          <span className="muted" style={{ fontSize: 11 }}>👥 角色状态：</span>
          {characterMatrix.length === 0 ? (
            <button
              type="button"
              className="btn btn-xs"
              style={{ fontSize: 10.5, padding: '1px 7px' }}
              onClick={() => {
                setDraft(EMPTY_DRAFT);
                setAddingNew((v) => !v);
              }}
              title="第 #1 楼落笔会自动为出场角色建卡；也可点此手动建卡或让导演校准"
            >
              {addingNew ? '收起建卡' : '+ 角色状态卡（首楼自动生成）'}
            </button>
          ) : (
            displayedMatrix.map((c) => {
              const isOpen = selectedName === c.name && !addingNew;
              const hasSpecialBody = Boolean(
                c.physicalState && !/^身体无恙|^正常|^暂无/.test(c.physicalState.trim()),
              );
              return (
                <button
                  key={c.name}
                  type="button"
                  className={`btn btn-xs ${isOpen ? 'btn-primary' : ''}`}
                  style={{
                    fontSize: 11,
                    padding: '1px 8px',
                    opacity: c.presenceMode === 'dormant' ? 0.55 : 1,
                  }}
                  onClick={() => {
                    setAddingNew(false);
                    setEditingName(null);
                    setSelectedName((cur) => (cur === c.name ? null : c.name));
                  }}
                  title={`点击查看/收起「${c.name}」的身体、目标困难、小情绪想法与社交状态`}
                >
                  👤 {c.name}
                  {hasSpecialBody ? ' 🩺' : ''}
                  {c.presenceMode === 'dormant' ? ' [休眠]' : ''}
                  {isOpen ? ' ▴' : ' ▾'}
                </button>
              );
            })
          )}
          {characterMatrix.length > 0 && (
            <button
              type="button"
              className="btn btn-xs"
              style={{ fontSize: 10.5, padding: '1px 6px' }}
              onClick={() => {
                setSelectedName(null);
                setEditingName(null);
                setDraft(EMPTY_DRAFT);
                setAddingNew((v) => !v);
              }}
              title="手动新增一名角色状态卡"
            >
              +
            </button>
          )}
          {onDispatchDirectorPrompt && (selectedName || addingNew) && (
            <button
              type="button"
              className="btn btn-xs"
              style={{ fontSize: 10.5, padding: '1px 6px' }}
              disabled={!canDispatchDirector || directorSending}
              onClick={handleInferMatrixViaDirector}
              title="让全上下文导演根据最新现场与世界书校准全员四大维度状态"
            >
              {directorSending ? '校准中…' : '🔄 AI校准'}
            </button>
          )}
        </div>

        {addingNew && renderEditor(true)}
        {loadingHistory && <div className="muted" style={{ fontSize: 11 }}>正在读取第 #{inspectFloor} 楼角色快照…</div>}
        {!addingNew && !loadingHistory && activeChar && renderFourPillarCard(activeChar)}
      </div>
    );
  }

  // --- Mode 2: Full management board (used in Status Tab & Novel Setup) ---
  const selectedBoardChar =
    displayedMatrix.find((c) => c.name === selectedName) ?? displayedMatrix[0] ?? null;

  return (
    <div
      style={{
        padding: compact ? 8 : 10,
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
          👥 角色四大动态状态卡（{characterMatrix.length} 人 · 正文顶部可随时点开）
        </strong>
        <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
          {onDispatchDirectorPrompt && (
            <button
              type="button"
              className="btn btn-xs"
              disabled={!canDispatchDirector || directorSending}
              onClick={handleInferMatrixViaDirector}
              title="让全上下文导演根据当前现场、世界书与分叉节点校准所有核心人物的四大维度状态卡"
            >
              {directorSending ? '推演中…' : '🔄 AI 校准全员状态'}
            </button>
          )}
          <button
            type="button"
            className="btn btn-xs"
            onClick={() => {
              setEditingName(null);
              setDraft(EMPTY_DRAFT);
              setAddingNew((v) => !v);
            }}
          >
            ➕ 手动加人
          </button>
        </div>
      </div>

      {matrixGreetingStale && characterMatrix.length > 0 && (
        <div
          style={{
            padding: '6px 8px',
            borderRadius: 6,
            background: 'rgba(245, 158, 11, 0.14)',
            border: '1px solid rgba(245, 158, 11, 0.45)',
            fontSize: 11,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: 6,
          }}
        >
          <span style={{ color: '#fcd34d' }}>
            ⚠️ 第 #0 楼已切换为新开场白！当前状态卡建于旧开场白：
          </span>
          <div style={{ display: 'flex', gap: 4 }}>
            {onDispatchDirectorPrompt && (
              <button
                type="button"
                className="btn btn-xs btn-primary"
                disabled={!canDispatchDirector || directorSending}
                onClick={handleInferMatrixViaDirector}
              >
                🔄 按新开场白重推
              </button>
            )}
            <button type="button" className="btn btn-xs" onClick={() => void handleClearAll()}>
              🗑️ 清空旧卡
            </button>
          </div>
        </div>
      )}

      {addingNew && renderEditor(true)}

      {characterMatrix.length === 0 && !addingNew ? (
        <div className="muted" style={{ fontSize: 11 }}>
          从第 <strong>#1 楼</strong>落笔起每层默认自动为出场角色建卡并增量更新（退楼同步回退），也可点右上角提前校准或手动加人。
        </div>
      ) : (
        displayedMatrix.length > 0 && (
          <>
            <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
              {displayedMatrix.map((c) => (
                <button
                  key={c.name}
                  type="button"
                  className={`btn btn-xs ${selectedBoardChar?.name === c.name ? 'btn-primary' : ''}`}
                  onClick={() => {
                    setAddingNew(false);
                    setEditingName(null);
                    setSelectedName(c.name);
                  }}
                >
                  👤 {c.name}
                  {c.locked ? ' 🔒' : ''}
                  {c.presenceMode === 'dormant' ? ' [休眠]' : ''}
                </button>
              ))}
            </div>
            {loadingHistory ? (
              <div className="muted" style={{ fontSize: 11 }}>正在加载历史快照…</div>
            ) : (
              selectedBoardChar && renderFourPillarCard(selectedBoardChar)
            )}
          </>
        )
      )}
    </div>
  );
}
