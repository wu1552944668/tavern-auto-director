import React, { useRef, useState } from 'react';
import type { RewriteEngineSettings } from '../core/types';

export interface RewriteSummary {
  compatVersion?: string;
  hasDocument: boolean;
  activePreset: string;
  presets: string[];
  scopeTagMode: 'protect' | 'cleanse-inside' | 'only';
  scopeTagCount: number;
  protectXmlComments?: boolean;
  ruleGroupCount: number;
  subRuleCount: number;
  processorCount: number;
  textTargetCount: number;
  simpleCount: number;
  regexCount: number;
}

interface RewriteSettingsProps {
  config?: RewriteEngineSettings;
  summary?: RewriteSummary;
  busy?: boolean;
  onUpdateConfig: (patch: Partial<RewriteEngineSettings>, toast?: string) => Promise<void>;
  onImportRules: (jsonText: string, filename: string) => Promise<void>;
  onLoadBuiltinStarter: () => Promise<void>;
  onApplyNow: (scope: 'latest' | 'all') => Promise<void>;
}

export function RewriteSettings({
  config,
  summary,
  busy = false,
  onUpdateConfig,
  onImportRules,
  onLoadBuiltinStarter,
  onApplyNow,
}: RewriteSettingsProps) {
  const fileRef = useRef<HTMLInputElement | null>(null);
  const [running, setRunning] = useState(false);

  const enabled = Boolean(config?.enabled);
  const applyOnCommit = config?.applyOnCommit !== false;
  const activePreset = config?.activePreset || summary?.activePreset || '';
  const presets = summary?.presets ?? [];

  return (
    <div className="card-box">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <strong>✨ 杀八股词汇映射（Veridis-Rewrite v{summary?.compatVersion || '3.6.3'} 兼容）</strong>
        <label className="st-switch" title="启用词汇映射自动净化">
          <input
            type="checkbox"
            checked={enabled}
            disabled={busy || running}
            onChange={(e) => {
              const next = e.currentTarget.checked;
              void onUpdateConfig(
                { enabled: next },
                next ? '已开启杀八股词汇映射自动净化' : '已关闭杀八股词汇映射自动净化',
              );
            }}
          />
          <span className="st-slider" />
        </label>
      </div>
      <div className="muted">
        原生兼容 SillyTavern Veridis-Rewrite 规则集（文本 / 简易通配 / 正则 + <code>{'{{random::...}}'}</code> 随机候选），自动保护 MVU 变量与思维链标签，压制高频 AI 套话。
      </div>

      {summary?.hasDocument ? (
        <div className="muted">
          已加载规则集：<strong>{summary.ruleGroupCount}</strong> 组 / <strong>{summary.subRuleCount}</strong> 条子规则
          （文本 {summary.textTargetCount} · 简易 {summary.simpleCount} · 正则 {summary.regexCount} ·{' '}
          {summary.scopeTagMode === 'cleanse-inside' || summary.scopeTagMode === 'only' ? '仅净化标签内' : '保护标签'}{' '}
          {summary.scopeTagCount} 个{summary.protectXmlComments ? ' · 注释/HTML保护' : ''}）
        </div>
      ) : (
        <div className="muted">
          尚未导入规则集，可一键载入内置去八股精选规则，或导入社区 Veridis-Rewrite JSON 配置。
        </div>
      )}

      {presets.length > 0 && (
        <div className="row">
          <span className="muted">规则预设</span>
          <select
            className="input"
            style={{ width: 200 }}
            value={activePreset}
            disabled={busy || running}
            onChange={(e) => {
              const nextPreset = e.currentTarget.value;
              void onUpdateConfig({ activePreset: nextPreset }, `已切换词汇映射预设：${nextPreset}`);
            }}
          >
            {presets.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        </div>
      )}

      <div className="row">
        <span className="muted">新楼层落盘时自动净化正文</span>
        <label className="st-switch" title="新楼层落盘时自动净化正文">
          <input
            type="checkbox"
            checked={applyOnCommit}
            disabled={busy || running || !enabled}
            onChange={(e) => {
              void onUpdateConfig({ applyOnCommit: e.currentTarget.checked });
            }}
          />
          <span className="st-slider" />
        </label>
      </div>

      <div className="row" style={{ gap: 6, flexWrap: 'wrap', justifyContent: 'flex-start' }}>
        <button
          type="button"
          className="btn btn-xs btn-primary"
          disabled={busy || running}
          onClick={async () => {
            setRunning(true);
            try {
              await onLoadBuiltinStarter();
            } finally {
              setRunning(false);
            }
          }}
        >
          ⚡ 载入内置去八股规则
        </button>
        <button
          type="button"
          className="btn btn-xs"
          disabled={busy || running}
          onClick={() => fileRef.current?.click()}
        >
          📥 导入规则 JSON
        </button>
        <input
          ref={fileRef}
          type="file"
          accept=".json,application/json"
          hidden
          onChange={async (e) => {
            const file = e.currentTarget.files?.[0];
            e.currentTarget.value = '';
            if (!file) return;
            setRunning(true);
            try {
              const text = await file.text();
              await onImportRules(text, file.name);
            } finally {
              setRunning(false);
            }
          }}
        />
        {summary?.hasDocument && (
          <>
            <button
              type="button"
              className="btn btn-xs"
              disabled={busy || running}
              onClick={async () => {
                setRunning(true);
                try {
                  await onApplyNow('latest');
                } finally {
                  setRunning(false);
                }
              }}
            >
              净化最新楼层
            </button>
            <button
              type="button"
              className="btn btn-xs"
              disabled={busy || running}
              onClick={async () => {
                setRunning(true);
                try {
                  await onApplyNow('all');
                } finally {
                  setRunning(false);
                }
              }}
            >
              净化当前存档全部楼层
            </button>
          </>
        )}
      </div>
    </div>
  );
}
