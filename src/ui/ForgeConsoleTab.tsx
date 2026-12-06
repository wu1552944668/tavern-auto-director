import React, { useEffect, useState } from 'react';
import type { App } from '@modelcontextprotocol/ext-apps';
import { callAppTool } from './app-rpc';
import { CanonShelfPanel, type CanonSeriesSummaryItem } from './CanonShelfPanel';
import type {
  ForgeConsoleMessage,
  ForgeConsoleMode,
  ForgeStagedPatch,
} from '../core/types';

export interface ForgeRefItem {
  path: string;
  name: string;
  size: number;
  source: string;
  kind: 'lorebook' | 'preset' | 'card' | 'json';
}

interface SimHit {
  uid: string;
  comment: string;
  chars: number;
  constant: boolean;
  matchedKey?: string;
  viaRecursion?: boolean;
}

interface SimResult {
  targetName: string;
  totalEntries: number;
  enabledEntries: number;
  constantEntries: SimHit[];
  dynamicScriptEntries?: SimHit[];
  triggeredEntries: SimHit[];
  constantChars: number;
  staticConstantChars?: number;
  dynamicScriptSourceChars?: number;
  triggeredChars: number;
  totalInjectedChars: number;
  recursionHits: number;
  warnings: string[];
}

interface ForgeConsoleTabProps {
  app: App | null;
  windowConvId: string | null;
  cards: Array<{ id: string; name: string; hasEmbeddedLorebook?: boolean }>;
  lorebooks: Array<{ id: string; name: string; entryCount: number }>;
  activeCardId: string | null;
  forgeChat: ForgeConsoleMessage[];
  pendingForgePatch: ForgeStagedPatch | null;
  initialSelectedRefPaths?: string[];
  canonSeries?: CanonSeriesSummaryItem[];
  onRefreshBootstrap: () => Promise<void>;
  onStatusMsg: (msg: string) => void;
}

export function ForgeConsoleTab({
  app,
  windowConvId,
  cards,
  lorebooks,
  activeCardId,
  forgeChat,
  pendingForgePatch,
  initialSelectedRefPaths,
  canonSeries,
  onRefreshBootstrap,
  onStatusMsg,
}: ForgeConsoleTabProps) {
  const [refs, setRefs] = useState<ForgeRefItem[]>([]);
  const [selectedRefPaths, setSelectedRefPaths] = useState<string[]>(initialSelectedRefPaths ?? []);
  const [refsLoading, setRefsLoading] = useState(false);

  useEffect(() => {
    if (initialSelectedRefPaths && initialSelectedRefPaths.length > 0) {
      setSelectedRefPaths((prev) => (prev.length === 0 ? initialSelectedRefPaths : prev));
    }
  }, [initialSelectedRefPaths]);

  const [mode, setMode] = useState<ForgeConsoleMode>('patch');
  const [targetType, setTargetType] = useState<'card' | 'lorebook' | 'embedded_lorebook'>('card');
  const [targetId, setTargetId] = useState<string>(activeCardId || cards[0]?.id || '');
  const [instruction, setInstruction] = useState('');
  const [sending, setSending] = useState(false);

  // Simulator state
  const [simSource, setSimSource] = useState<'embedded' | 'lorebook'>(
    lorebooks.length > 0 ? 'lorebook' : 'embedded',
  );
  const [simTargetId, setSimTargetId] = useState<string>(
    lorebooks[0]?.id || activeCardId || cards[0]?.id || '',
  );
  const [simText, setSimText] = useState('');
  const [simRecursion, setSimRecursion] = useState(false);
  const [simResult, setSimResult] = useState<SimResult | null>(null);
  const [simBusy, setSimBusy] = useState(false);

  useEffect(() => {
    if (targetType === 'lorebook') {
      if (!lorebooks.some((l) => l.id === targetId)) {
        setTargetId(lorebooks[0]?.id || '');
      }
    } else {
      if (!cards.some((c) => c.id === targetId)) {
        setTargetId(activeCardId || cards[0]?.id || '');
      }
    }
  }, [targetType, cards, lorebooks, activeCardId, targetId]);

  useEffect(() => {
    if (simSource === 'lorebook') {
      if (!lorebooks.some((l) => l.id === simTargetId)) {
        setSimTargetId(lorebooks[0]?.id || '');
      }
    } else {
      if (!cards.some((c) => c.id === simTargetId)) {
        setSimTargetId(activeCardId || cards[0]?.id || '');
      }
    }
  }, [simSource, cards, lorebooks, activeCardId, simTargetId]);

  async function loadRefs() {
    if (!app) return;
    setRefsLoading(true);
    try {
      const res = await callAppTool(app, 'story_app_forge_list_refs', {});
      const sc = res?.structuredContent as { files?: ForgeRefItem[] } | undefined;
      setRefs(sc?.files ?? []);
    } catch {
      // ignore
    } finally {
      setRefsLoading(false);
    }
  }

  useEffect(() => {
    void loadRefs();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [app]);

  function toggleRef(p: string) {
    setSelectedRefPaths((prev) =>
      prev.includes(p) ? prev.filter((x) => x !== p) : prev.length < 4 ? [...prev, p] : prev,
    );
  }

  function resolveTargetName(): string {
    if (targetType === 'lorebook') {
      return lorebooks.find((l) => l.id === targetId)?.name || targetId;
    }
    const c = cards.find((x) => x.id === targetId);
    return targetType === 'embedded_lorebook' ? `${c?.name || targetId}（内嵌世界书）` : c?.name || targetId;
  }

  async function handleSendForgeTask() {
    if (!app || !instruction.trim() || !targetId) return;
    setSending(true);
    try {
      const res = await callAppTool(app, 'story_app_forge_stage_task', {
        mode,
        targetType,
        targetId,
        targetName: resolveTargetName(),
        referencePaths: selectedRefPaths,
        instruction: instruction.trim(),
        ...(windowConvId ? { conversationId: windowConvId } : {}),
      });
      if (res?.isError) {
        onStatusMsg('暂存工坊任务失败');
        return;
      }
      setInstruction('');
      await onRefreshBootstrap();
      // Dispatch strictly neutral trigger to main Gatekeeper window (zero NSFW prose leak!)
      await app.sendMessage({
        role: 'user',
        content: [{ type: 'text', text: '[Gatekeeper] 派发已就绪的工坊任务' }],
      });
      onStatusMsg('🧪 已派发隔离写卡子代理，完成后将自动同步至本页（主窗口零敏感正文泄漏）');
    } catch (err) {
      onStatusMsg(`工坊任务派发失败: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSending(false);
    }
  }

  async function handleApplyPatch() {
    if (!app) return;
    const res = await callAppTool(app, 'story_app_forge_apply_patch', {
      ...(windowConvId ? { conversationId: windowConvId } : {}),
    });
    const sc = res?.structuredContent as { appliedMessage?: string } | undefined;
    if (res?.isError) {
      onStatusMsg('应用工坊提案失败');
      return;
    }
    await onRefreshBootstrap();
    onStatusMsg(sc?.appliedMessage || '✅ 工坊提案已批准落盘（已自动备份）');
  }

  async function handleManageChat(action: 'discard_patch' | 'clear_chat') {
    if (!app) return;
    await callAppTool(app, 'story_app_forge_manage_chat', {
      action,
      ...(windowConvId ? { conversationId: windowConvId } : {}),
    });
    await onRefreshBootstrap();
    onStatusMsg(action === 'discard_patch' ? '已丢弃待审批提案' : '已清空工坊对话记录');
  }

  async function handleSimulate() {
    if (!app || !simTargetId) return;
    setSimBusy(true);
    try {
      const res = await callAppTool(app, 'story_app_forge_simulate', {
        source: simSource,
        targetId: simTargetId,
        sampleText: simText,
        allowRecursion: simRecursion,
      });
      if (!res?.isError && res?.structuredContent) {
        setSimResult(res.structuredContent as unknown as SimResult);
      }
    } finally {
      setSimBusy(false);
    }
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      {/* 0. Multi-Volume Canon Shelf & 5-Dim Style Profile (shared with Novel Simulation Mode!) */}
      <CanonShelfPanel
        app={app}
        windowConvId={windowConvId}
        canonSeries={canonSeries ?? []}
        activeCardId={activeCardId}
        onRefreshBootstrap={onRefreshBootstrap}
        onStatusMsg={onStatusMsg}
        onQuickPrompt={(txt) => setInstruction(txt)}
      />

      {/* 1. Reference Library (NSFW-safe side-pane mounting) */}
      <div className="card-box">
        <div className="row" style={{ marginBottom: 4 }}>
          <strong>📚 本地参考资料库（侧边栏隔离挂载 · 主窗口零泄漏）</strong>
          <button className="btn btn-xs" onClick={loadRefs} disabled={refsLoading}>
            {refsLoading ? '扫描中…' : '🔄 刷新'}
          </button>
        </div>
        <div className="muted" style={{ fontSize: 11, marginBottom: 6 }}>
          勾选最多 4 份参考世界书/写卡预设（含 NSFW 资料），仅私有投递给隔离 `world-forge` 写手，绝不进入主窗口。
        </div>
        {refs.length === 0 ? (
          <div className="muted" style={{ fontSize: 11 }}>
            未发现参考 JSON（可放于 <code>antigravity-card/</code> 或 <code>plugin_data/.../forge/references/</code>）。
          </div>
        ) : (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, maxHeight: 110, overflowY: 'auto' }}>
            {refs.map((r) => {
              const checked = selectedRefPaths.includes(r.path);
              const badge = r.kind === 'preset' ? '📝' : r.kind === 'lorebook' ? '📖' : '🃏';
              return (
                <button
                  key={r.path}
                  type="button"
                  className={`btn btn-xs ${checked ? 'btn-primary' : ''}`}
                  onClick={() => toggleRef(r.path)}
                  title={`${r.source} · ${(r.size / 1024).toFixed(0)} KB`}
                  style={{ fontSize: 11 }}
                >
                  {checked ? '✓ ' : ''}
                  {badge} {r.name.replace(/\.json$/i, '')}
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* 2. Isolated Forge Console (Collaborate / Patch / Self-Check) */}
      <div className="card-box">
        <div className="row" style={{ marginBottom: 6 }}>
          <strong>🧪 隔离写卡 / 改卡控制台</strong>
          {forgeChat.length > 0 && (
            <button className="btn btn-xs" onClick={() => handleManageChat('clear_chat')}>
              清空记录
            </button>
          )}
        </div>

        <div className="row" style={{ gap: 6, flexWrap: 'wrap', marginBottom: 6 }}>
          <select
            className="input"
            style={{ width: 'auto', fontSize: 11, padding: '3px 6px' }}
            value={targetType}
            onChange={(e) => setTargetType(e.target.value as 'card' | 'lorebook' | 'embedded_lorebook')}
          >
            <option value="card">目标：角色卡字段/开场白</option>
            <option value="embedded_lorebook">目标：角色卡内嵌世界书</option>
            <option value="lorebook">目标：外部世界书</option>
          </select>

          <select
            className="input"
            style={{ flex: 1, minWidth: 120, fontSize: 11, padding: '3px 6px' }}
            value={targetId}
            onChange={(e) => setTargetId(e.target.value)}
          >
            {targetType === 'lorebook'
              ? lorebooks.map((l) => (
                  <option key={l.id} value={l.id}>
                    {l.name} ({l.entryCount}条)
                  </option>
                ))
              : cards.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
          </select>
        </div>

        <div className="row" style={{ gap: 4, justifyContent: 'flex-start', marginBottom: 6 }}>
          {(
            [
              ['patch', '🔧 精准局部修改'],
              ['collaborate', '🤝 协作起草（明月秋青式）'],
              ['self_check', '🔍 一键自查去八股'],
            ] as const
          ).map(([k, label]) => (
            <button
              key={k}
              type="button"
              className={`btn btn-xs ${mode === k ? 'btn-primary' : ''}`}
              onClick={() => setMode(k)}
            >
              {label}
            </button>
          ))}
        </div>

        {/* Forge Chat History */}
        {forgeChat.length > 0 && (
          <div
            style={{
              maxHeight: 240,
              overflowY: 'auto',
              display: 'flex',
              flexDirection: 'column',
              gap: 6,
              marginBottom: 8,
              padding: 6,
              borderRadius: 6,
              background: 'rgba(0,0,0,0.14)',
            }}
          >
            {forgeChat.map((m) => (
              <div
                key={m.id}
                style={{
                  padding: '6px 8px',
                  borderRadius: 6,
                  fontSize: 12,
                  whiteSpace: 'pre-wrap',
                  background: m.role === 'user' ? 'rgba(90,120,180,0.18)' : 'rgba(255,255,255,0.04)',
                }}
              >
                <div className="muted" style={{ fontSize: 10, marginBottom: 2 }}>
                  {m.role === 'user' ? '你' : '🧪 隔离写卡工坊'}
                </div>
                {m.content}
              </div>
            ))}
          </div>
        )}

        {/* Pending Patch Approval Box — placed right below chat & above input so it is always visible */}
        {pendingForgePatch && (
          <div
            style={{
              border: '2px solid #d4a359',
              borderRadius: 6,
              padding: 8,
              marginBottom: 8,
              background: 'rgba(212, 163, 89, 0.14)',
            }}
          >
            <div className="row" style={{ marginBottom: 4, flexWrap: 'wrap', gap: 6 }}>
              <strong style={{ fontSize: 12, color: '#f3d19c' }}>
                ✨ 待审批提案：{pendingForgePatch.targetName}
                {pendingForgePatch.lorebookOps?.length ? `（${pendingForgePatch.lorebookOps.length} 项世界书改动）` : ''}
              </strong>
              <div style={{ display: 'flex', gap: 4 }}>
                <button className="btn btn-xs btn-primary" onClick={handleApplyPatch}>
                  ✅ 批准落盘（自动备份）
                </button>
                <button className="btn btn-xs" onClick={() => handleManageChat('discard_patch')}>
                  丢弃
                </button>
              </div>
            </div>
            <div className="muted" style={{ fontSize: 11, marginBottom: 4 }}>
              {pendingForgePatch.summary}
            </div>
            {pendingForgePatch.lorebookOps && pendingForgePatch.lorebookOps.length > 0 && (
              <div style={{ fontSize: 11, maxHeight: 160, overflowY: 'auto' }}>
                {pendingForgePatch.lorebookOps.map((op, i) => (
                  <div
                    key={i}
                    style={{
                      padding: '4px 6px',
                      marginBottom: 4,
                      borderRadius: 4,
                      background: 'rgba(0,0,0,0.22)',
                    }}
                  >
                    <strong>
                      [{op.op.toUpperCase()}] {op.comment || op.uid || '(词条)'}
                    </strong>
                    {op.keys && op.keys.length > 0 && (
                      <span className="muted"> · keys: {op.keys.join(', ')}</span>
                    )}
                    {op.content && (
                      <div style={{ whiteSpace: 'pre-wrap', marginTop: 2, opacity: 0.9 }}>
                        {op.content.slice(0, 400)}
                        {op.content.length > 400 ? '…' : ''}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
            {pendingForgePatch.cardPatch && (
              <div style={{ fontSize: 11, maxHeight: 160, overflowY: 'auto', whiteSpace: 'pre-wrap' }}>
                {Object.entries(pendingForgePatch.cardPatch)
                  .filter(([, v]) => v !== undefined)
                  .map(([k, v]) => (
                    <div key={k} style={{ marginBottom: 4 }}>
                      <strong>{k}</strong>:{' '}
                      {typeof v === 'string'
                        ? v.slice(0, 400) + (v.length > 400 ? '…' : '')
                        : JSON.stringify(v).slice(0, 400)}
                    </div>
                  ))}
              </div>
            )}
          </div>
        )}

        <textarea
          className="textarea"
          style={{ minHeight: 68, fontSize: 12, marginBottom: 6 }}
          placeholder="输入写卡/改卡需求（可包含 NSFW 档案/语料、局部改开场白、去八股自查；全程不泄漏至主窗口）…"
          value={instruction}
          onChange={(e) => setInstruction(e.target.value)}
        />
        <div className="row">
          <span className="muted" style={{ fontSize: 11 }}>
            已挂载参考资料：{selectedRefPaths.length} 份
          </span>
          <button
            className="btn btn-primary btn-xs"
            disabled={sending || !instruction.trim() || !targetId}
            onClick={handleSendForgeTask}
          >
            {sending ? '派发中…' : '🚀 发送至隔离写卡工坊'}
          </button>
        </div>
      </div>

      {/* 3. Live Trigger Load Simulator (antigravity-card simulate) */}
      <div className="card-box">
        <div className="row" style={{ marginBottom: 6 }}>
          <strong>📊 世界书触发负载实测（Simulate）</strong>
          <label style={{ fontSize: 11, display: 'inline-flex', alignItems: 'center', gap: 4 }}>
            <input
              type="checkbox"
              checked={simRecursion}
              onChange={(e) => setSimRecursion(e.target.checked)}
            />
            允许递归扫描
          </label>
        </div>
        <div className="row" style={{ gap: 6, marginBottom: 6 }}>
          <select
            className="input"
            style={{ width: 'auto', fontSize: 11, padding: '3px 6px' }}
            value={simSource}
            onChange={(e) => setSimSource(e.target.value as 'embedded' | 'lorebook')}
          >
            <option value="lorebook">外部世界书</option>
            <option value="embedded">角色卡内嵌书</option>
          </select>
          <select
            className="input"
            style={{ flex: 1, fontSize: 11, padding: '3px 6px' }}
            value={simTargetId}
            onChange={(e) => setSimTargetId(e.target.value)}
          >
            {simSource === 'lorebook'
              ? lorebooks.map((l) => (
                  <option key={l.id} value={l.id}>
                    {l.name} ({l.entryCount}条)
                  </option>
                ))
              : cards.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
          </select>
          <button className="btn btn-xs btn-primary" disabled={simBusy || !simTargetId} onClick={handleSimulate}>
            {simBusy ? '测试中…' : '▶ 实测'}
          </button>
        </div>
        <textarea
          className="textarea"
          style={{ minHeight: 46, fontSize: 11 }}
          placeholder="粘贴一段开场白或测试对话，实测会触发哪几条世界书、注入多少字…"
          value={simText}
          onChange={(e) => setSimText(e.target.value)}
        />
        {simResult && (
          <div style={{ marginTop: 6, fontSize: 11, lineHeight: 1.5 }}>
            <div>
              <strong>{simResult.targetName}</strong> · 共 {simResult.totalEntries} 条（启用 {simResult.enabledEntries}）
            </div>
            <div>
              纯文本常驻：<strong>{simResult.constantEntries.length - (simResult.dynamicScriptEntries?.length ?? 0)}</strong> 条（{simResult.staticConstantChars ?? simResult.constantChars} 字）
              {(simResult.dynamicScriptEntries?.length ?? 0) > 0 && (
                <span className="muted">
                  {' '}
                  + EJS脚本 {simResult.dynamicScriptEntries!.length} 条（源码 {simResult.dynamicScriptSourceChars ?? 0} 字，不计入静态预算）
                </span>
              )}
              ｜本句命中绿灯：<strong>{simResult.triggeredEntries.length}</strong> 条（{simResult.triggeredChars} 字）｜
              <strong>纯文本合计注入：{simResult.totalInjectedChars} 字</strong>
              {simResult.recursionHits > 0 ? `（含递归 ${simResult.recursionHits} 条）` : ''}
            </div>
            {simResult.triggeredEntries.length > 0 && (
              <div className="muted" style={{ marginTop: 3 }}>
                命中：{simResult.triggeredEntries.map((t) => `${t.comment}[${t.matchedKey},${t.chars}字]`).join('、')}
              </div>
            )}
            {simResult.warnings.length > 0 ? (
              simResult.warnings.map((w, i) => (
                <div key={i} style={{ color: '#e59a4c', marginTop: 2 }}>
                  ⚠️ {w}
                </div>
              ))
            ) : (
              <div style={{ color: '#7cc576', marginTop: 2 }}>✅ 触发负载健康，未超预算</div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
