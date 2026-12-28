import React, { useState } from 'react';
import type { App } from '@modelcontextprotocol/ext-apps';
import type { CharacterNodeState } from '../core/types';
import { callAppTool } from './app-rpc';

interface CharacterMatrixBoardProps {
  app: App | null;
  windowConvId: string | null;
  characterMatrix: CharacterNodeState[];
  matrixGreetingStale?: boolean;
  canDispatchDirector?: boolean;
  directorSending?: boolean;
  forkContextHint?: string;
  compact?: boolean;
  onMatrixUpdated: (next: CharacterNodeState[]) => void;
  onDispatchDirectorPrompt?: (promptText: string) => Promise<void>;
  onStatusMsg: (msg: string) => void;
}

const EMPTY_DRAFT: CharacterNodeState = {
  name: '',
  roleTag: '',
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
  canDispatchDirector = true,
  directorSending = false,
  forkContextHint,
  compact = false,
  onMatrixUpdated,
  onDispatchDirectorPrompt,
  onStatusMsg,
}: CharacterMatrixBoardProps) {
  const [editingName, setEditingName] = useState<string | null>(null);
  const [addingNew, setAddingNew] = useState(false);
  const [draft, setDraft] = useState<CharacterNodeState>(EMPTY_DRAFT);
  const [saving, setSaving] = useState(false);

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
      setEditingName(null);
      setAddingNew(false);
      onStatusMsg(`💾 已更新「${card.name}」的 6 层节点状态卡（底层全局生效）`);
    } finally {
      setSaving(false);
    }
  }

  async function handleToggleLock(c: CharacterNodeState) {
    if (!app) return;
    const nextLocked = !c.locked;
    const res = await callAppTool(app, 'story_app_update_character_matrix', {
      ...(windowConvId ? { conversationId: windowConvId } : {}),
      characters: [{ ...c, locked: nextLocked }],
    });
    const sc = res?.structuredContent as { characterMatrix?: CharacterNodeState[] } | undefined;
    if (sc?.characterMatrix) onMatrixUpdated(sc.characterMatrix);
    onStatusMsg(nextLocked ? `🔒 已锁定「${c.name}」（后台回合不会自动覆盖你的手改内容）` : `🔓 已解锁「${c.name}」（允许随剧情自动结算更新）`);
  }

  async function handleCyclePresenceMode(c: CharacterNodeState) {
    if (!app) return;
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
      auto: '🔄 自动按需读取（在场完整6层 / 已登场场外1行摘要 / 未登场0Token省略）',
      pinned: '📌 常驻精读（每轮始终注入完整6层状态卡）',
      dormant: '💤 休眠隐藏（写手侧强制 0 Token 不注入）',
    };
    onStatusMsg(`已切换「${c.name}」为 ${labelMap[nextMode]}`);
  }

  async function handleDelete(name: string) {
    if (!app) return;
    const res = await callAppTool(app, 'story_app_update_character_matrix', {
      ...(windowConvId ? { conversationId: windowConvId } : {}),
      deleteCharacterName: name,
    });
    const sc = res?.structuredContent as { characterMatrix?: CharacterNodeState[] } | undefined;
    if (sc?.characterMatrix) onMatrixUpdated(sc.characterMatrix);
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
    onStatusMsg('🗑️ 已清空旧开场白的人物状态卡');
  }

  function handleInferMatrixViaDirector() {
    if (!onDispatchDirectorPrompt) return;
    const forkLine = forkContextHint ? `\n基准起点：${forkContextHint}` : '';
    const prompt = [
      `【第一步：推演/结算当前节点全员分层状态矩阵（底层全局生效）】${forkLine}`,
      '请严格紧扣当前最新定格现场（或最新 #0 楼开场白/原著分叉点）与世界书真实设定，梳理当前在场及场外关联的所有核心人物（去 {{user}} 中心化！每个角色必须以自身生活、长线执念、朋友圈与日常日程为圆心，严禁写成围着 {{user}} 转的工具人；若有久未出场的已登场角色，同步结合时间流逝推进其场外进度）：',
      '1. 为每位核心角色逐一推演分层状态：',
      '   - 🏔️ 长线追求（longTermPursuit）：构成主线脊梁的个人理想、核心执念或底线；',
      '   - 🎯 短期目的（shortTermGoal）：眼下/本阶段她自己主动在筹划推进的具体行动；',
      '   - 🌧️ 眼下烦恼与情绪疙瘩（immediateWorryAndGrudge）：正卡着她的难题或未消化的委屈/吃醋/不满（未解开绝不自动清零）；',
      '   - ☕ 日常需求与自有圈子（dailyNeedsAndCircle）：她的日常作息、私密需求/喘息习惯，以及独立于 {{user}} 的闺蜜/同僚/家人社交约定；',
      '   - 🔒 认知视角与盲区（knowledgeAndBlindSpots）：她此刻知道什么、不知道什么、误会了什么（硬切断全知视角）；',
      '   - 🤝 人际张力与对人态度（relationalStance）：对其他核心角色及对 {{user}} 的双向真实态度、暗地较劲或利用/护短关系；',
      '   - 🎭 面具与弧光张力（arcTension）：表层防卫面具/体面伪装 vs 深层软肋/不可告人私欲，以及当前弧光刻度（固守防线 / 裂痕初显 / 动摇失衡 / 临界破防或沉沦 / 余震重构）；',
      '   - 🎲 突遭意外/变数（unexpectedVariable，如有；已过去的临时插曲写 [已消解]）；',
      '2. 在 reply 中简要说明各角色当前的利益交集与潜在摩擦点，并将完整的全员状态卡填入 `director_commit_reply` 的 `suggestedCharacterMatrix` 参数直接同步到底层引擎！最后询问我是否需要微调某个角色的状态，以便进入第二步推导剧情。',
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
          fontSize: 11,
        }}
      >
        <div className="row" style={{ gap: 6 }}>
          <input
            className="input"
            style={{ flex: 1, fontSize: 11, padding: '3px 6px' }}
            placeholder="角色姓名（必填）"
            value={draft.name}
            disabled={!isNew}
            onChange={(e) => setDraft({ ...draft, name: e.target.value })}
          />
          <input
            className="input"
            style={{ flex: 1, fontSize: 11, padding: '3px 6px' }}
            placeholder="身份/定位标签（如：核心女主 / 场外暗线）"
            value={draft.roleTag ?? ''}
            onChange={(e) => setDraft({ ...draft, roleTag: e.target.value })}
          />
        </div>
        <input
          className="input"
          style={{ fontSize: 11, padding: '3px 6px' }}
          placeholder="🏔️ 长线追求（构成主线脊梁的个人执念/理想/底线）"
          value={draft.longTermPursuit}
          onChange={(e) => setDraft({ ...draft, longTermPursuit: e.target.value })}
        />
        <input
          className="input"
          style={{ fontSize: 11, padding: '3px 6px' }}
          placeholder="🎯 短期目的（本阶段她自己主动在干的具体事，不等别人发令）"
          value={draft.shortTermGoal}
          onChange={(e) => setDraft({ ...draft, shortTermGoal: e.target.value })}
        />
        <input
          className="input"
          style={{ fontSize: 11, padding: '3px 6px' }}
          placeholder="🌧️ 眼下烦恼与情绪疙瘩（卡点难题、未消化的委屈/吃醋/小脾气，未哄好不自动清零）"
          value={draft.immediateWorryAndGrudge}
          onChange={(e) => setDraft({ ...draft, immediateWorryAndGrudge: e.target.value })}
        />
        <input
          className="input"
          style={{ fontSize: 11, padding: '3px 6px' }}
          placeholder="☕ 日常需求与自有圈子（日常作息、私密需求、独立于 user 的朋友圈/同僚约定）"
          value={draft.dailyNeedsAndCircle}
          onChange={(e) => setDraft({ ...draft, dailyNeedsAndCircle: e.target.value })}
        />
        <input
          className="input"
          style={{ fontSize: 11, padding: '3px 6px' }}
          placeholder="🔒 认知视角与盲区（知道什么 / 被瞒着什么 / 误会了什么，切断全知视角）"
          value={draft.knowledgeAndBlindSpots}
          onChange={(e) => setDraft({ ...draft, knowledgeAndBlindSpots: e.target.value })}
        />
        <input
          className="input"
          style={{ fontSize: 11, padding: '3px 6px' }}
          placeholder="🤝 人际张力与对人态度（对其他角色及对 user 的真实态度、较劲或护短/利用关系）"
          value={draft.relationalStance ?? ''}
          onChange={(e) => setDraft({ ...draft, relationalStance: e.target.value })}
        />
        <input
          className="input"
          style={{ fontSize: 11, padding: '3px 6px' }}
          placeholder="🎭 面具与弧光张力（表层伪装防线 vs 深层软肋/私欲 + 当前刻度：固守防线/裂痕初显/动摇失衡/临界破防…）"
          value={draft.arcTension ?? ''}
          onChange={(e) => setDraft({ ...draft, arcTension: e.target.value })}
        />
        <input
          className="input"
          style={{ fontSize: 11, padding: '3px 6px' }}
          placeholder="🎲 突遭意外/命运变数（可选，默认3楼自动消解，填 [已消解] 立即清除）"
          value={draft.unexpectedVariable ?? ''}
          onChange={(e) => setDraft({ ...draft, unexpectedVariable: e.target.value })}
        />
        <div className="row" style={{ justifyContent: 'flex-end', gap: 6 }}>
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
            onClick={() => saveSingleCard(draft)}
          >
            💾 保存状态卡
          </button>
        </div>
      </div>
    );
  }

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
          🧭 角色分层状态卡（{characterMatrix.length} 人 · 每层落笔默认自动建卡与同步）
        </strong>
        <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
          {onDispatchDirectorPrompt && (
            <button
              type="button"
              className="btn btn-xs"
              disabled={!canDispatchDirector || directorSending}
              onClick={handleInferMatrixViaDirector}
              title="让全上下文导演根据当前现场、世界书与分叉节点校准所有核心人物的独立生活状态卡"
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
            ⚠️ 第 #0 楼已切换为新开场白！当前状态卡建于旧开场白，认知盲区或处境可能穿帮：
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
            <button type="button" className="btn btn-xs" onClick={handleClearAll}>
              🗑️ 清空旧卡
            </button>
          </div>
        </div>
      )}

      {addingNew && renderEditor(true)}

      {characterMatrix.length === 0 && !addingNew ? (
        <div className="muted" style={{ fontSize: 11 }}>
          当前尚未跑楼建卡：从第 <strong>#1 楼</strong>落笔起，系统每层会默认自动为在场核心角色建卡并增量更新（退楼自动回退）；启动分阶段小说规划时也会在后台第 1 次调用自动定盘全员状态。你也可随时手动添加或点上方按钮提前校准。
        </div>
      ) : (
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
            maxHeight: compact ? 220 : 320,
            overflowY: 'auto',
          }}
        >
          {characterMatrix.map((c) =>
            editingName === c.name ? (
              <React.Fragment key={c.name}>{renderEditor(false)}</React.Fragment>
            ) : (
              <div
                key={c.name}
                style={{
                  padding: '6px 8px',
                  borderRadius: 6,
                  background: 'rgba(0,0,0,0.2)',
                  border: c.locked ? '1px solid rgba(212,163,89,0.5)' : '1px solid rgba(255,255,255,0.06)',
                  fontSize: 11,
                  lineHeight: 1.45,
                }}
              >
                <div className="row" style={{ marginBottom: 3 }}>
                  <div>
                    <strong style={{ color: '#f3d19c' }}>{c.name}</strong>
                    {c.roleTag && (
                      <span className="muted" style={{ marginLeft: 6, fontSize: 10 }}>
                        [{c.roleTag}]
                      </span>
                    )}
                    {c.updatedAtFloor !== undefined && (
                      <span className="muted" style={{ marginLeft: 6, fontSize: 10 }}>
                        · #{c.updatedAtFloor}楼更新
                      </span>
                    )}
                  </div>
                  <div style={{ display: 'flex', gap: 4 }}>
                    <button
                      type="button"
                      className="btn btn-xs"
                      style={{ fontSize: 10, padding: '0 5px' }}
                      onClick={() => handleCyclePresenceMode(c)}
                      title="点击切换写手注入策略：🔄按需（在场6层/场外1行/未出场0Token） → 📌常驻（始终6层） → 💤休眠（写手0Token）"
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
                      style={{ fontSize: 10, padding: '0 5px' }}
                      onClick={() => handleToggleLock(c)}
                      title={c.locked ? '已锁定：后台不会自动改写此卡' : '点击锁定：防止后台自动覆盖你的手改设定'}
                    >
                      {c.locked ? '🔒 已锁' : '🔓'}
                    </button>
                    <button
                      type="button"
                      className="btn btn-xs"
                      style={{ fontSize: 10, padding: '0 5px' }}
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
                      className="btn btn-xs"
                      style={{ fontSize: 10, padding: '0 5px' }}
                      onClick={() => handleDelete(c.name)}
                    >
                      ×
                    </button>
                  </div>
                </div>
                <div>🏔️ <strong>长线追求</strong>：{c.longTermPursuit}</div>
                <div>🎯 <strong>短期目的</strong>：{c.shortTermGoal}</div>
                <div>🌧️ <strong>烦恼与疙瘩</strong>：{c.immediateWorryAndGrudge}</div>
                <div>☕ <strong>日常与圈子</strong>：{c.dailyNeedsAndCircle}</div>
                <div>🔒 <strong>认知与盲区</strong>：{c.knowledgeAndBlindSpots}</div>
                {c.relationalStance && (
                  <div>🤝 <strong>人际张力</strong>：{c.relationalStance}</div>
                )}
                {c.arcTension && (
                  <div style={{ color: '#e9d5ff' }}>🎭 <strong>面具与弧光</strong>：{c.arcTension}</div>
                )}
                {c.unexpectedVariable && (
                  <div style={{ color: '#fde68a' }}>🎲 <strong>突遭变数</strong>：{c.unexpectedVariable}</div>
                )}
              </div>
            ),
          )}
        </div>
      )}
    </div>
  );
}
