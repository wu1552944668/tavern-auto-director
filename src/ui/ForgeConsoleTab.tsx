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
  const [showNewAssetBar, setShowNewAssetBar] = useState(false);
  const [newAssetKind, setNewAssetKind] = useState<'card' | 'lorebook'>('card');
  const [newAssetName, setNewAssetName] = useState('');
  const [creatingAsset, setCreatingAsset] = useState(false);
  const [exportingCard, setExportingCard] = useState(false);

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

  async function handleCreateBlankAsset() {
    if (!app || !newAssetName.trim()) return;
    setCreatingAsset(true);
    try {
      const res = await callAppTool(app, 'story_app_forge_create_blank', {
        kind: newAssetKind,
        name: newAssetName.trim(),
        activate: true,
        ...(windowConvId ? { conversationId: windowConvId } : {}),
      });
      const sc = res?.structuredContent as { createdId?: string; createdKind?: 'card' | 'lorebook' } | undefined;
      await onRefreshBootstrap();
      if (sc?.createdId) {
        setTargetType(sc.createdKind === 'lorebook' ? 'lorebook' : 'card');
        setTargetId(sc.createdId);
      }
      setNewAssetName('');
      setShowNewAssetBar(false);
      onStatusMsg(`✨ 已从零新建${newAssetKind === 'card' ? '空白角色卡（含内嵌世界书）' : '外部世界书'}，可直接开始制卡！`);
    } finally {
      setCreatingAsset(false);
    }
  }

  async function handleExportCard(format: 'png' | 'json', coverFile?: File) {
    if (!app || !targetId || targetType === 'lorebook') return;
    setExportingCard(true);
    try {
      let coverPngBase64: string | undefined;
      if (coverFile) {
        // Convert any selected image (PNG/JPG/WebP) to a crisp PNG dataUrl via <canvas> so PNG chunk packing always succeeds!
        coverPngBase64 = await new Promise<string>((resolve, reject) => {
          const img = new Image();
          const url = URL.createObjectURL(coverFile);
          img.onload = () => {
            const canvas = document.createElement('canvas');
            canvas.width = img.naturalWidth || 512;
            canvas.height = img.naturalHeight || 768;
            const ctx = canvas.getContext('2d');
            ctx?.drawImage(img, 0, 0);
            URL.revokeObjectURL(url);
            resolve(canvas.toDataURL('image/png'));
          };
          img.onerror = (e) => {
            URL.revokeObjectURL(url);
            reject(e);
          };
          img.src = url;
        });
      }
      const res = await callAppTool(app, 'story_app_forge_export_card', {
        cardId: targetId,
        format,
        ...(coverPngBase64 ? { coverPngBase64 } : {}),
      });
      const sc = res?.structuredContent as
        | { ok?: boolean; filename?: string; mimeType?: string; base64Data?: string; savedPath?: string }
        | undefined;
      if (sc?.ok && sc.base64Data && sc.filename) {
        const bin = atob(sc.base64Data);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        const blob = new Blob([bytes], { type: sc.mimeType || 'application/octet-stream' });
        const link = document.createElement('a');
        link.href = URL.createObjectURL(blob);
        link.download = sc.filename;
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 5000);
        if (coverFile) await onRefreshBootstrap();
        onStatusMsg(`📦 已导出 ${sc.filename}（同时备份于 ${sc.savedPath || 'exports/cards'}）`);
      } else {
        onStatusMsg('导出角色卡失败');
      }
    } finally {
      setExportingCard(false);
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
        <div className="row" style={{ marginBottom: 6, flexWrap: 'wrap', gap: 4 }}>
          <strong>🧪 隔离写卡 / 改卡控制台</strong>
          <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
            <button
              type="button"
              className={`btn btn-xs ${showNewAssetBar ? 'btn-primary' : ''}`}
              onClick={() => setShowNewAssetBar((v) => !v)}
            >
              ➕ 从 0 新建卡/世界书
            </button>
            {targetType !== 'lorebook' && targetId && (
              <>
                <button
                  type="button"
                  className="btn btn-xs"
                  disabled={exportingCard}
                  onClick={() => handleExportCard('png')}
                  title="将当前角色卡（含内嵌世界书、多开场白、MVU正则）打包导出为 SillyTavern V2+V3 PNG"
                >
                  📦 导出 PNG
                </button>
                <label
                  className="btn btn-xs"
                  style={{ cursor: 'pointer' }}
                  title="任选一张立绘图片（JPG/PNG/WebP）作为卡面并打包导出完整 PNG 角色卡"
                >
                  🖼️ 换封面导出 PNG
                  <input
                    type="file"
                    accept="image/*"
                    hidden
                    disabled={exportingCard}
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (f) void handleExportCard('png', f);
                      e.target.value = '';
                    }}
                  />
                </label>
                <button
                  type="button"
                  className="btn btn-xs"
                  disabled={exportingCard}
                  onClick={() => handleExportCard('json')}
                >
                  导出 JSON
                </button>
              </>
            )}
            {forgeChat.length > 0 && (
              <button className="btn btn-xs" onClick={() => handleManageChat('clear_chat')}>
                清空记录
              </button>
            )}
          </div>
        </div>

        {showNewAssetBar && (
          <div
            className="row"
            style={{
              gap: 6,
              marginBottom: 8,
              padding: 6,
              borderRadius: 6,
              background: 'rgba(212, 163, 89, 0.12)',
              flexWrap: 'wrap',
            }}
          >
            <select
              className="input"
              style={{ width: 'auto', fontSize: 11, padding: '3px 6px' }}
              value={newAssetKind}
              onChange={(e) => setNewAssetKind(e.target.value as 'card' | 'lorebook')}
            >
              <option value="card">🃏 新建空白角色卡（自带内嵌世界书）</option>
              <option value="lorebook">📖 新建空白外部世界书</option>
            </select>
            <input
              className="input"
              style={{ flex: 1, minWidth: 140, fontSize: 11, padding: '3px 6px' }}
              placeholder={newAssetKind === 'card' ? '输入新角色卡名称…' : '输入新世界书名称…'}
              value={newAssetName}
              onChange={(e) => setNewAssetName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && newAssetName.trim()) void handleCreateBlankAsset();
              }}
            />
            <button
              type="button"
              className="btn btn-xs btn-primary"
              disabled={creatingAsset || !newAssetName.trim()}
              onClick={handleCreateBlankAsset}
            >
              {creatingAsset ? '创建中…' : '✨ 立即创建并选中'}
            </button>
          </div>
        )}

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

        <div className="row" style={{ gap: 4, justifyContent: 'flex-start', marginBottom: 6, flexWrap: 'wrap' }}>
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

        {/* Quick Craft Workflow Templates */}
        <div className="row" style={{ gap: 4, justifyContent: 'flex-start', marginBottom: 6, flexWrap: 'wrap' }}>
          <span className="muted" style={{ fontSize: 10 }}>快捷蓝图：</span>
          <button
            type="button"
            className="btn btn-xs"
            style={{ fontSize: 10 }}
            onClick={() => {
              setTargetType('card');
              setMode('patch');
              setInstruction(
                `请按「明月秋青六模块立体拆条规范」为当前目标角色构建完整初版角色卡与内嵌世界书（同时在 stagedPatch 中提交 cardPatch 与 lorebookOps）：\n1. 内嵌世界书拆分为：①【角色】人设（常驻或核心绿灯） ②【语料】分情境纯台词示例（depth=1绿灯，不带神态描写） ③【性格】缺点与独立人格 ④【日常】爱好与衣柜 ⑤【亲密】双轨NSFW档案与语料（绿灯按需触发，平时0占用：同时写清正常恋人态 + 非恋人态诱导杠杆/界限拉扯/事后清醒余震） ⑥【指导】是vs而不是演绎边界；\n2. 角色卡核心字段精炼 + 撰写 1 个高临场感开场白 #0（确定值白描，零八股词）。`,
              );
            }}
          >
            🧱 六模块从零建卡
          </button>
          <button
            type="button"
            className="btn btn-xs"
            style={{ fontSize: 10 }}
            onClick={() => {
              setTargetType('card');
              setMode('patch');
              setInstruction(
                `请结合当前角色的设定与核心玩法，为其配套设计一套轻量实用的 MVU 变量系统与折叠状态栏正则（在同一个 stagedPatch 中一并提交）：\n1. 在 lorebookOps 中新增常驻词条 \`[initvar]\`（定义好感度/信任或关系阶段/当前穿搭/私密动摇度/随身物品/近期暗线目标等结构化初始变量）与常驻词条 \`【MVU变量更新规范】\`（指导每轮末尾输出 \`<UpdateVariable>\` 增量更新规则）；\n2. 在 cardPatch.regexOps 中新增一条 markdownOnly=true 的状态栏美化正则脚本（将状态标签渲染为干净清爽的折叠手札面板）。`,
              );
            }}
          >
            📊 配套生成 MVU + 状态栏正则
          </button>
          <button
            type="button"
            className="btn btn-xs"
            style={{ fontSize: 10 }}
            onClick={() => {
              setTargetType('card');
              setMode('patch');
              setInstruction(
                `请在不破坏现有开场白 #0 的前提下，基于当前角色与世界书设定，通过 cardPatch.greetingOps(op="add") 批量新增 3 个不同切入点的多开场白（Alternate Greetings）：\n1. 【日常破冰线】：贴合原作日常场景的自然独处交集，展现角色鲜活小习惯与口癖；\n2. 【高张力危机/共犯线】：突发窘境或秘密被撞破，迫使双方临时结盟或博弈；\n3. 【私密暧昧/背德拉扯 IF 线】：关系微妙错位或夜间私密空间独处，突出角色克制表象下的欲望动摇与界限试探（符合非恋人态自主权衡逻辑，绝不强行OOC倒贴）。`,
              );
            }}
          >
            🎭 批量派生 3 条多开场白（IF线）
          </button>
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
            {pendingForgePatch.lintWarnings && pendingForgePatch.lintWarnings.length > 0 ? (
              <div
                style={{
                  padding: '6px 8px',
                  marginBottom: 6,
                  borderRadius: 4,
                  background: 'rgba(220, 80, 60, 0.16)',
                  border: '1px solid rgba(235, 110, 85, 0.45)',
                  fontSize: 11,
                }}
              >
                <div className="row" style={{ marginBottom: 3 }}>
                  <strong style={{ color: '#ffb4a2' }}>
                    🚨 代码级硬性体检发现 {pendingForgePatch.lintWarnings.length} 项八股词 / 噪音触发词隐患：
                  </strong>
                  <button
                    type="button"
                    className="btn btn-xs"
                    onClick={() => {
                      const summaryList = pendingForgePatch.lintWarnings!
                        .map((w) => `- ${w.message}`)
                        .join('\n');
                      setMode('self_check');
                      setInstruction(
                        `方才提案经代码级硬性体检检出以下问题，请保留原有有效设定与剧情张力，精准消除所有八股模糊词与高危噪音触发词后重新提交 stagedPatch：\n${summaryList}`,
                      );
                    }}
                  >
                    🧹 一键填入去八股修正指令
                  </button>
                </div>
                {pendingForgePatch.lintWarnings.map((w, idx) => (
                  <div key={idx} style={{ marginTop: 2, color: w.severity === 'error' ? '#ff8a80' : '#ffd180' }}>
                    {w.severity === 'error' ? '🔴 ' : '🟡 '}
                    {w.message}
                  </div>
                ))}
              </div>
            ) : (
              <div style={{ fontSize: 11, color: '#7cc576', marginBottom: 4 }}>
                ✅ 代码级八股禁词与噪音触发词硬检通过（0 告警）
              </div>
            )}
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
