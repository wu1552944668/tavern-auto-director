import React, { useEffect, useRef, useState } from 'react';
import type { PromptPaddingConfig } from '../core/types';

export interface PromptPaddingPreviewResult {
  block: string;
  title: string;
  charLength: number;
  poolSize: number;
  builtInCount: number;
}

interface PromptPaddingSettingsProps {
  config?: PromptPaddingConfig;
  onSave: (patch: Partial<PromptPaddingConfig>, toast?: string) => Promise<void>;
  onPreview: (
    draftConfig: Partial<PromptPaddingConfig>,
  ) => Promise<PromptPaddingPreviewResult | null>;
}

const DEFAULT_CFG: PromptPaddingConfig = {
  enabled: false,
  mode: 'random',
  fixedEntryId: 'builtin-1',
  useBuiltInPool: true,
  customCorpusText: '',
  customIgnoreInstruction: '',
};

const BUILTIN_CORPUS_TITLES: ReadonlyArray<{ id: string; title: string }> = [
  { id: 'builtin-1', title: '1（极地探险百科）' },
  { id: 'builtin-2', title: '2（麻将英文 FAQ）' },
  { id: 'builtin-3', title: '3（英文学术定义）' },
  { id: 'builtin-4', title: '4（晶圆厂分析）' },
  { id: 'builtin-5', title: '5（韩文古籍介绍）' },
  { id: 'builtin-6', title: '龙族' },
  { id: 'builtin-7', title: '龙族2' },
  { id: 'builtin-8', title: '龙族3' },
];

function parseCustomTitles(rawText: string): Array<{ id: string; title: string }> {
  if (!rawText.trim()) return [];
  const parts = rawText
    .replace(/\r\n/g, '\n')
    .split(/\n[ \t]*---[ \t]*\n/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return parts.map((content, idx) => {
    const snippet = content.replace(/\s+/g, ' ').slice(0, 14);
    return {
      id: `custom-${idx + 1}`,
      title: `自定义语料 #${idx + 1}${snippet ? `（${snippet}…）` : ''}`,
    };
  });
}

const DEFAULT_IGNORE_HINT =
  '这里面全部是排版校准噪音内容，100% 忽略，不要在思考、正文或状态栏里引用任何物体和场景。';

export function PromptPaddingSettings({
  config: rawConfig,
  onSave,
  onPreview,
}: PromptPaddingSettingsProps) {
  const cfg: PromptPaddingConfig = {
    enabled: rawConfig?.enabled ?? DEFAULT_CFG.enabled,
    mode: rawConfig?.mode === 'fixed' ? 'fixed' : 'random',
    fixedEntryId: rawConfig?.fixedEntryId ?? DEFAULT_CFG.fixedEntryId,
    useBuiltInPool: rawConfig?.useBuiltInPool ?? DEFAULT_CFG.useBuiltInPool,
    customCorpusText: rawConfig?.customCorpusText ?? DEFAULT_CFG.customCorpusText,
    customIgnoreInstruction:
      rawConfig?.customIgnoreInstruction ?? DEFAULT_CFG.customIgnoreInstruction,
  };

  const [expanded, setExpanded] = useState(cfg.enabled);
  const [busy, setBusy] = useState(false);
  const [customCorpusDraft, setCustomCorpusDraft] = useState(cfg.customCorpusText);
  const [ignoreInstrDraft, setIgnoreInstrDraft] = useState(cfg.customIgnoreInstruction ?? '');
  const [previewRes, setPreviewRes] = useState<PromptPaddingPreviewResult | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const selectableEntries = [
    ...(cfg.useBuiltInPool ? BUILTIN_CORPUS_TITLES : []),
    ...parseCustomTitles(customCorpusDraft),
  ];
  const effectiveFixedId =
    selectableEntries.find((e) => e.id === cfg.fixedEntryId)?.id ?? selectableEntries[0]?.id ?? '';

  useEffect(() => {
    setCustomCorpusDraft(cfg.customCorpusText);
  }, [cfg.customCorpusText]);

  useEffect(() => {
    setIgnoreInstrDraft(cfg.customIgnoreInstruction ?? '');
  }, [cfg.customIgnoreInstruction]);

  const applyPatch = async (patch: Partial<PromptPaddingConfig>, toast?: string) => {
    setBusy(true);
    try {
      await onSave(patch, toast);
    } finally {
      setBusy(false);
    }
  };

  const runPreview = async () => {
    setPreviewing(true);
    try {
      const res = await onPreview({
        ...cfg,
        customCorpusText: customCorpusDraft,
        customIgnoreInstruction: ignoreInstrDraft,
      });
      if (res) setPreviewRes(res);
    } finally {
      setPreviewing(false);
    }
  };

  const handleImportTxt = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = '';
    if (files.length === 0) return;
    const contents: string[] = [];
    for (const file of files) {
      const txt = (await file.text()).trim();
      if (txt) contents.push(txt);
    }
    if (contents.length === 0) return;
    const added = contents.join('\n---\n');
    const merged = customCorpusDraft.trim()
      ? `${customCorpusDraft.trim()}\n---\n${added}`
      : added;
    setCustomCorpusDraft(merged);
    await applyPatch({ customCorpusText: merged }, `已追加 ${contents.length} 篇自定义语料`);
  };

  const hasUnsaved =
    customCorpusDraft !== cfg.customCorpusText ||
    ignoreInstrDraft !== (cfg.customIgnoreInstruction ?? '');

  return (
    <div className="card-box">
      <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <strong>前置校准语料注入（随机语料池）</strong>
          <span
            className="muted"
            style={{
              fontSize: 11,
              padding: '1px 6px',
              borderRadius: 4,
              border: '1px solid var(--border)',
              color: cfg.enabled ? 'var(--accent)' : undefined,
            }}
          >
            {cfg.enabled ? '已开启' : '未开启'}
          </span>
        </div>
        <button
          type="button"
          className="btn btn-xs"
          onClick={() => setExpanded((v) => !v)}
        >
          {expanded ? '收起' : '展开配置'}
        </button>
      </div>

      <p className="muted" style={{ margin: '6px 0 0', fontSize: 12, lineHeight: 1.5 }}>
        每次组装提示词时，从语料池中随机抽取一篇并包裹在 <code>&lt;layout_calibration_noise&gt;</code> 隔离标签内，置于整个提示词最前面，并附带强忽略指令防止模型将其写入剧情。
      </p>

      {expanded && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 10 }}>
          <label className="row" style={{ gap: 8, cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={cfg.enabled}
              disabled={busy}
              onChange={(e) => {
                const enabled = e.currentTarget.checked;
                void applyPatch(
                  { enabled },
                  enabled ? '已开启前置校准语料随机注入' : '已关闭前置校准语料注入',
                );
              }}
            />
            <span>启用前置校准语料注入（每次组装随机抽一篇放在提示词最前）</span>
          </label>

          <label className="row" style={{ gap: 8, cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={cfg.useBuiltInPool}
              disabled={busy}
              onChange={(e) => {
                const useBuiltInPool = e.currentTarget.checked;
                void applyPatch({ useBuiltInPool }, '已更新内置语料池开关');
              }}
            />
            <span>启用内置语料池（8 篇台账语料）</span>
          </label>

          <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
            <span className="muted" style={{ fontSize: 12 }}>抽取模式</span>
            <select
              value={cfg.mode}
              disabled={busy}
              onChange={(e) => {
                const mode = e.currentTarget.value === 'fixed' ? 'fixed' : 'random';
                const extra = hasUnsaved
                  ? {
                      customCorpusText: customCorpusDraft,
                      customIgnoreInstruction: ignoreInstrDraft,
                    }
                  : {};
                void applyPatch(
                  { ...extra, mode, fixedEntryId: effectiveFixedId || cfg.fixedEntryId },
                  mode === 'fixed'
                    ? '已切换为固定篇目模式（利于跨轮前缀缓存）'
                    : '已切换为每轮随机抽取模式',
                );
              }}
              style={{ fontSize: 12, flex: 1, maxWidth: 280 }}
            >
              <option value="random">每轮随机抽取一篇</option>
              <option value="fixed">固定指定一篇（利于跨轮 KV-Cache 缓存）</option>
            </select>
          </div>

          {cfg.mode === 'fixed' && (
            <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
              <span className="muted" style={{ fontSize: 12 }}>固定使用篇目</span>
              <select
                value={effectiveFixedId}
                disabled={busy || selectableEntries.length === 0}
                onChange={(e) => {
                  const fixedEntryId = e.currentTarget.value;
                  const extra = hasUnsaved
                    ? {
                        customCorpusText: customCorpusDraft,
                        customIgnoreInstruction: ignoreInstrDraft,
                      }
                    : {};
                  void applyPatch({ ...extra, fixedEntryId }, '已更新固定前置语料篇目');
                }}
                style={{ fontSize: 12, flex: 1, maxWidth: 280 }}
              >
                {selectableEntries.length === 0 ? (
                  <option value="">（当前语料池为空）</option>
                ) : (
                  selectableEntries.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.title}
                    </option>
                  ))
                )}
              </select>
            </div>
          )}

          <div>
            <div className="muted" style={{ fontSize: 12, marginBottom: 4 }}>
              隔离标签开头指令（留空则使用内置默认强忽略指令）
            </div>
            <textarea
              rows={2}
              value={ignoreInstrDraft}
              onChange={(e) => setIgnoreInstrDraft(e.target.value)}
              placeholder={DEFAULT_IGNORE_HINT}
              style={{ width: '100%', boxSizing: 'border-box', fontSize: 12 }}
            />
          </div>

          <div>
            <div className="row" style={{ justifyContent: 'space-between', marginBottom: 4 }}>
              <span className="muted" style={{ fontSize: 12 }}>
                自定义语料池（多篇之间请用单独一行 <code>---</code> 分隔，支持一次多选导入 <code>.txt</code>）
              </span>
              <div>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".txt,.md,text/plain"
                  multiple
                  style={{ display: 'none' }}
                  onChange={handleImportTxt}
                />
                <button
                  type="button"
                  className="btn btn-xs"
                  disabled={busy}
                  onClick={() => fileInputRef.current?.click()}
                >
                  导入 .txt
                </button>
              </div>
            </div>
            <textarea
              rows={4}
              value={customCorpusDraft}
              onChange={(e) => setCustomCorpusDraft(e.target.value)}
              placeholder={'第一篇自定义语料内容…\n---\n第二篇自定义语料内容…'}
              style={{ width: '100%', boxSizing: 'border-box', fontFamily: 'monospace', fontSize: 12 }}
            />
          </div>

          <div className="row" style={{ justifyContent: 'space-between', gap: 8 }}>
            <button
              type="button"
              className="btn btn-xs"
              disabled={previewing}
              onClick={() => void runPreview()}
            >
              {previewing
                ? '抽取中…'
                : cfg.mode === 'fixed'
                  ? '预览当前固定篇目'
                  : '随机抽一篇预览'}
            </button>
            <button
              type="button"
              className="btn btn-xs"
              disabled={busy || !hasUnsaved}
              onClick={() =>
                void applyPatch(
                  {
                    customCorpusText: customCorpusDraft,
                    customIgnoreInstruction: ignoreInstrDraft,
                  },
                  '前置语料配置已保存',
                )
              }
            >
              {busy ? '保存中…' : hasUnsaved ? '保存语料修改' : '已保存'}
            </button>
          </div>

          {previewRes && (
            <div
              style={{
                background: 'var(--bg-elevated, rgba(0,0,0,0.04))',
                border: '1px solid var(--border)',
                borderRadius: 6,
                padding: '8px 10px',
                fontSize: 12,
                lineHeight: 1.5,
              }}
            >
              <div className="muted" style={{ fontSize: 11, marginBottom: 4 }}>
                当前语料池：{previewRes.poolSize} 篇（内置 {previewRes.builtInCount} 篇） · 抽中：
                <strong>{previewRes.title || '无'}</strong>（{previewRes.charLength} 字）
              </div>
              <pre
                style={{
                  margin: 0,
                  maxHeight: 160,
                  overflowY: 'auto',
                  whiteSpace: 'pre-wrap',
                  wordBreak: 'break-word',
                  fontFamily: 'monospace',
                  fontSize: 11,
                }}
              >
                {previewRes.block.length > 900
                  ? `${previewRes.block.slice(0, 900)}\n…（后续共 ${previewRes.block.length - 900} 字省略预览）`
                  : previewRes.block || '（当前语料池为空）'}
              </pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
