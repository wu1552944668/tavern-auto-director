import React, { useEffect, useRef, useState } from 'react';
import type { SensitiveWordFilterConfig } from '../core/types';

export interface SensitiveFilterPreviewResult {
  filteredText: string;
  hitCount: number;
  matchedWords: string[];
  activeWordCount: number;
  builtInCount: number;
}

interface SensitiveFilterSettingsProps {
  config?: SensitiveWordFilterConfig;
  onSave: (patch: Partial<SensitiveWordFilterConfig>, toast?: string) => Promise<void>;
  onPreview: (
    text: string,
    draftConfig: Partial<SensitiveWordFilterConfig>,
  ) => Promise<SensitiveFilterPreviewResult | null>;
}

const DEFAULT_CFG: SensitiveWordFilterConfig = {
  enabled: false,
  useBuiltInWords: true,
  customWordsText: '',
  excludeWordsText: '',
  injectHint: true,
};

export function SensitiveFilterSettings({
  config: rawConfig,
  onSave,
  onPreview,
}: SensitiveFilterSettingsProps) {
  const cfg: SensitiveWordFilterConfig = {
    enabled: rawConfig?.enabled ?? DEFAULT_CFG.enabled,
    useBuiltInWords: rawConfig?.useBuiltInWords ?? DEFAULT_CFG.useBuiltInWords,
    customWordsText: rawConfig?.customWordsText ?? DEFAULT_CFG.customWordsText,
    excludeWordsText: rawConfig?.excludeWordsText ?? DEFAULT_CFG.excludeWordsText,
    injectHint: rawConfig?.injectHint ?? DEFAULT_CFG.injectHint,
  };

  const [expanded, setExpanded] = useState(cfg.enabled);
  const [busy, setBusy] = useState(false);
  const [customDraft, setCustomDraft] = useState(cfg.customWordsText);
  const [excludeDraft, setExcludeDraft] = useState(cfg.excludeWordsText);
  const [previewInput, setPreviewInput] = useState('这是一段包含高潮与测试词的预览文本。');
  const [previewRes, setPreviewRes] = useState<SensitiveFilterPreviewResult | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setCustomDraft(cfg.customWordsText);
  }, [cfg.customWordsText]);

  useEffect(() => {
    setExcludeDraft(cfg.excludeWordsText);
  }, [cfg.excludeWordsText]);

  const applyPatch = async (patch: Partial<SensitiveWordFilterConfig>, toast?: string) => {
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
      const res = await onPreview(previewInput, {
        ...cfg,
        customWordsText: customDraft,
        excludeWordsText: excludeDraft,
      });
      if (res) setPreviewRes(res);
    } finally {
      setPreviewing(false);
    }
  };

  const handleImportTxt = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    const text = await file.text();
    const merged = customDraft.trim() ? `${customDraft.trim()}\n${text.trim()}` : text.trim();
    setCustomDraft(merged);
    await applyPatch({ customWordsText: merged }, `已导入词表：${file.name}`);
  };

  const handleExportTxt = () => {
    const content = customDraft.trim();
    if (!content) return;
    const blob = new Blob([content + '\n'], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'bopomofo-custom-words.txt';
    a.click();
    URL.revokeObjectURL(url);
  };

  const hasUnsavedText =
    customDraft !== cfg.customWordsText || excludeDraft !== cfg.excludeWordsText;

  return (
    <div className="card-box">
      <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <strong>敏感词注音过滤（台湾注音脱敏）</strong>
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
        在提示词组装完成后，自动将全文（用户输入、历史正文、角色卡、世界书与预设）中的敏感词转为标准台湾注音符号（如 <code>ㄍㄠ ㄔㄠˊ</code>），同时自动保护 <code>&lt;update&gt;</code> 与 HTML/XML 标签；本地存档与侧栏阅读原文保持不变。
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
                  enabled ? '已开启敏感词注音过滤' : '已关闭敏感词注音过滤',
                );
              }}
            />
            <span>启用敏感词台湾注音过滤（作用于组装后的全部提示词）</span>
          </label>

          <label className="row" style={{ gap: 8, cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={cfg.useBuiltInWords}
              disabled={busy}
              onChange={(e) => {
                const useBuiltInWords = e.currentTarget.checked;
                void applyPatch({ useBuiltInWords }, '已更新内置敏感词库开关');
              }}
            />
            <span>启用内置精简词库（单字 + 少量重度双字词）</span>
          </label>

          <label className="row" style={{ gap: 8, cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={cfg.injectHint}
              disabled={busy}
              onChange={(e) => {
                const injectHint = e.currentTarget.checked;
                void applyPatch({ injectHint }, '已更新模型注音理解提示开关');
              }}
            />
            <span>命中敏感词时附加轻量注音阅读提示（帮助模型自然理解并流畅续写中文）</span>
          </label>

          <div>
            <div className="row" style={{ justifyContent: 'space-between', marginBottom: 4 }}>
              <span className="muted" style={{ fontSize: 12 }}>
                自定义敏感词（每行一词，支持 <code>原词=自定义注音</code> 覆写多音字，<code>#</code> 为注释）
              </span>
              <div style={{ display: 'flex', gap: 6 }}>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".txt,.csv,text/plain"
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
                <button
                  type="button"
                  className="btn btn-xs"
                  disabled={!customDraft.trim()}
                  onClick={handleExportTxt}
                >
                  导出 .txt
                </button>
              </div>
            </div>
            <textarea
              rows={4}
              value={customDraft}
              onChange={(e) => setCustomDraft(e.target.value)}
              placeholder={'# 每行一词，支持原词=注音覆写多音字：\n自定义词\n重逢=ㄔㄨㄥˊ ㄈㄥˊ'}
              style={{ width: '100%', boxSizing: 'border-box', fontFamily: 'monospace', fontSize: 12 }}
            />
          </div>

          <div>
            <div className="muted" style={{ fontSize: 12, marginBottom: 4 }}>
              排除白名单（豁免内置词库中不想被过滤的字词，每行一词）
            </div>
            <textarea
              rows={2}
              value={excludeDraft}
              onChange={(e) => setExcludeDraft(e.target.value)}
              placeholder={'裸\n乳'}
              style={{ width: '100%', boxSizing: 'border-box', fontFamily: 'monospace', fontSize: 12 }}
            />
          </div>

          <div className="row" style={{ justifyContent: 'flex-end', gap: 8 }}>
            <button
              type="button"
              className="btn btn-xs"
              disabled={busy || !hasUnsavedText}
              onClick={() =>
                void applyPatch(
                  { customWordsText: customDraft, excludeWordsText: excludeDraft },
                  '敏感词表与白名单已保存',
                )
              }
            >
              {busy ? '保存中…' : hasUnsavedText ? '保存词表修改' : '词表已保存'}
            </button>
          </div>

          <div
            style={{
              borderTop: '1px solid var(--border)',
              paddingTop: 8,
              display: 'flex',
              flexDirection: 'column',
              gap: 6,
            }}
          >
            <div className="row" style={{ justifyContent: 'space-between' }}>
              <span className="muted" style={{ fontSize: 12 }}>实时注音转换测试</span>
              <button
                type="button"
                className="btn btn-xs"
                disabled={previewing || !previewInput.trim()}
                onClick={() => void runPreview()}
              >
                {previewing ? '转换中…' : '测试转换'}
              </button>
            </div>
            <textarea
              rows={2}
              value={previewInput}
              onChange={(e) => setPreviewInput(e.target.value)}
              placeholder="输入任意测试句子，检查敏感词转台湾注音的效果…"
              style={{ width: '100%', boxSizing: 'border-box', fontSize: 12 }}
            />
            {previewRes && (
              <div
                style={{
                  background: 'var(--bg-elevated, rgba(0,0,0,0.04))',
                  border: '1px solid var(--border)',
                  borderRadius: 6,
                  padding: '8px 10px',
                  fontSize: 12,
                  lineHeight: 1.6,
                }}
              >
                <div style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                  {previewRes.filteredText}
                </div>
                <div className="muted" style={{ fontSize: 11, marginTop: 4 }}>
                  生效词条：{previewRes.activeWordCount}（内置 {previewRes.builtInCount}） · 本次命中：
                  {previewRes.hitCount} 处
                  {previewRes.matchedWords.length > 0
                    ? `（${previewRes.matchedWords.join('、')}）`
                    : ''}
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
