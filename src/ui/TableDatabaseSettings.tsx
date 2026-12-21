import React, { useEffect, useRef, useState } from 'react';
import {
  resolvePlotPlannerConfig,
  resolveTableDatabaseConfig,
  type PlotPlannerConfig,
  type TableDatabaseConfig,
  type TableDbRunLogEntry,
  type TableSheet,
} from '../core/types';

export interface TableDatabaseStatusSummary {
  config: TableDatabaseConfig;
  plotPlanner: PlotPlannerConfig;
  plotPlannerEffectivelyActive: boolean;
  directorMode: boolean;
  sharedExecutor: 'subagent' | 'external_api';
  sharedSubagentModel: string;
  sharedExternalApi: { url: string; model: string };
  hasExternalApiKey: boolean;
  storyKey: string;
  templateName: string;
  effectiveBoundaryOrdinal: number;
  hasDataRows: boolean;
  sheets: TableSheet[];
  lastProcessedOrdinalBySheet: Record<string, number>;
  lockedRowsBySheet: Record<string, string[]>;
  snapshotOrdinals: number[];
  logs: TableDbRunLogEntry[];
  pendingTableDbJobs: number;
}

interface TableDatabaseSettingsProps {
  mode: 'table_db' | 'plot_planner';
  status?: TableDatabaseStatusSummary;
  onSaveConfig: (payload: Record<string, unknown>) => Promise<void>;
  onRunFill: (targetSheetKeys?: string[]) => Promise<void>;
  onMutateRow: (payload: Record<string, unknown>) => Promise<void>;
  onImportTemplate: (payload: Record<string, unknown>) => Promise<boolean>;
  onExportTemplate: (includeDataRows: boolean) => Promise<string | null>;
  onRefresh: () => Promise<void>;
  /** Merged 「周期档案分析」 card rendered between the database overview and the sheet editor. */
  afterOverview?: React.ReactNode;
  /** Shared background executor controls (executor / tier / external API), rendered in the overview card. */
  executorSection?: React.ReactNode;
}

function fmtTime(ts?: number): string {
  if (!ts) return '';
  try {
    return new Date(ts).toLocaleTimeString();
  } catch {
    return '';
  }
}

export function TableDatabaseSettings({
  mode,
  status,
  onSaveConfig,
  onRunFill,
  onMutateRow,
  onImportTemplate,
  onExportTemplate,
  onRefresh,
  afterOverview,
  executorSection,
}: TableDatabaseSettingsProps) {
  const dbCfg = resolveTableDatabaseConfig(status?.config);
  const plotCfg = resolvePlotPlannerConfig(status?.plotPlanner);
  const sheets = status?.sheets ?? [];
  const [busy, setBusy] = useState(false);
  const [selectedUid, setSelectedUid] = useState<string>('');
  const [editingRowIdx, setEditingRowIdx] = useState<number | null>(null);
  const [editingCells, setEditingCells] = useState<string[]>([]);
  const [showImportBox, setShowImportBox] = useState(false);
  const [importDraft, setImportDraft] = useState('');
  const [importNameDraft, setImportNameDraft] = useState('');
  const [applyTemplateToCurrent, setApplyTemplateToCurrent] = useState(false);
  const [pendingOverwriteConfirm, setPendingOverwriteConfirm] = useState<{
    kind: 'import' | 'reset';
    payload: Record<string, unknown>;
  } | null>(null);
  const overwriteConfirmDialog = useRef<HTMLDialogElement>(null);
  const [showConfigBox, setShowConfigBox] = useState(false);

  const existingDataRowCount = sheets.reduce((acc, s) => acc + Math.max(0, s.content.length - 1), 0);
  const existingLockCount = Object.values(status?.lockedRowsBySheet ?? {}).reduce(
    (acc, list) => acc + (Array.isArray(list) ? list.length : 0),
    0,
  );
  const existingSnapshotCount = status?.snapshotOrdinals?.length ?? 0;
  const hasExistingTableMemory =
    Boolean(status?.hasDataRows) ||
    existingDataRowCount > 0 ||
    existingLockCount > 0 ||
    existingSnapshotCount > 0;

  useEffect(() => {
    if (pendingOverwriteConfirm && overwriteConfirmDialog.current && !overwriteConfirmDialog.current.open) {
      overwriteConfirmDialog.current.showModal();
    }
  }, [pendingOverwriteConfirm]);
  const [plotPromptDraft, setPlotPromptDraft] = useState(plotCfg.customPrompt);
  const [dbModelOverrideDraft, setDbModelOverrideDraft] = useState(dbCfg.externalModelOverride ?? '');
  const [plotModelOverrideDraft, setPlotModelOverrideDraft] = useState(plotCfg.externalModelOverride ?? '');
  const [freqDraft, setFreqDraft] = useState(String(dbCfg.autoUpdateFrequency));
  const [batchDraft, setBatchDraft] = useState(String(dbCfg.updateBatchSize));
  const [skipDraft, setSkipDraft] = useState(String(dbCfg.skipUpdateFloors));
  const [blueDraft, setBlueDraft] = useState(String(dbCfg.recentChronicleBlueLightCount));
  const [plotIntervalDraft, setPlotIntervalDraft] = useState(String(plotCfg.interval));
  const [plotMinSpacingDraft, setPlotMinSpacingDraft] = useState(String(plotCfg.minSpacing));
  const [plotStallDraft, setPlotStallDraft] = useState(String(plotCfg.stallFloors));
  const [plotContextTurnsDraft, setPlotContextTurnsDraft] = useState(String(plotCfg.contextTurns));

  useEffect(() => {
    if (sheets.length > 0 && !sheets.some((s) => s.uid === selectedUid)) {
      setSelectedUid(sheets[0].uid);
    }
  }, [sheets, selectedUid]);

  useEffect(() => {
    setPlotPromptDraft(plotCfg.customPrompt);
    setPlotModelOverrideDraft(plotCfg.externalModelOverride ?? '');
    setDbModelOverrideDraft(dbCfg.externalModelOverride ?? '');
    setFreqDraft(String(dbCfg.autoUpdateFrequency));
    setBatchDraft(String(dbCfg.updateBatchSize));
    setSkipDraft(String(dbCfg.skipUpdateFloors));
    setBlueDraft(String(dbCfg.recentChronicleBlueLightCount));
    setPlotIntervalDraft(String(plotCfg.interval));
    setPlotMinSpacingDraft(String(plotCfg.minSpacing));
    setPlotStallDraft(String(plotCfg.stallFloors));
    setPlotContextTurnsDraft(String(plotCfg.contextTurns));
  }, [
    plotCfg.customPrompt,
    plotCfg.externalModelOverride,
    plotCfg.interval,
    plotCfg.minSpacing,
    plotCfg.stallFloors,
    plotCfg.contextTurns,
    dbCfg.externalModelOverride,
    dbCfg.autoUpdateFrequency,
    dbCfg.updateBatchSize,
    dbCfg.skipUpdateFloors,
    dbCfg.recentChronicleBlueLightCount,
  ]);

  const runAction = async (fn: () => Promise<void>) => {
    setBusy(true);
    try {
      await fn();
    } finally {
      setBusy(false);
    }
  };

  /** Clamp a numeric draft on blur and save it when it changed (same pattern as 状态与设置 里的数字项). */
  const commitPlotNumber = (
    draft: string,
    setDraft: (v: string) => void,
    current: number,
    min: number,
    max: number,
    key: 'interval' | 'minSpacing' | 'stallFloors' | 'contextTurns',
  ) => {
    const v = parseInt(draft, 10);
    if (!Number.isFinite(v)) {
      setDraft(String(current));
      return;
    }
    const clamped = Math.max(min, Math.min(max, v));
    setDraft(String(clamped));
    if (clamped !== current) {
      void runAction(() => onSaveConfig({ plotPlanner: { [key]: clamped } }));
    }
  };

  const executeTemplateAction = async (kind: 'import' | 'reset', payload: Record<string, unknown>) => {
    await runAction(async () => {
      const ok = await onImportTemplate(payload);
      if (ok) {
        setShowImportBox(false);
        if (kind === 'import') setImportDraft('');
      }
    });
  };

  const requestTemplateAction = (kind: 'import' | 'reset', payload: Record<string, unknown>) => {
    if (payload.applyToCurrentStory !== false && hasExistingTableMemory) {
      setPendingOverwriteConfirm({ kind, payload });
      return;
    }
    void executeTemplateAction(kind, payload);
  };

  const executorLabel =
    status?.sharedExecutor === 'external_api'
      ? `外部副模型 API (${status.sharedExternalApi.model || '未填模型'})`
      : `AGY 子智能体 (${status?.sharedSubagentModel || 'flash'} 档)`;

  const externalIncomplete =
    status?.sharedExecutor === 'external_api' &&
    (!status.sharedExternalApi.url || !status.sharedExternalApi.model);

  if (mode === 'plot_planner') {
    const directorOff = status?.directorMode === false;
    return (
      <>
        <div className="card-box">
          <div className="row" style={{ alignItems: 'center' }}>
            <div>
              <strong>🎬 剧情导演（阶段目标生成器）</strong>
              <div className="muted" style={{ marginTop: 2 }}>
                按楼层周期运行（默认每 20 楼，同 RUBY 导演周期）：维护长期 / 中期 / 短期目标账本，并下达本轮推进指令；写手每轮都带账本，提交时可附一行推进回执。可自动点名 <code>AM000x</code> 纪要并临时提权为蓝灯回溯。可独立开关，关闭零开销。
              </div>
            </div>
            <label className="st-switch" title="启用剧情导演">
              <input
                type="checkbox"
                checked={plotCfg.enabled}
                disabled={busy || (directorOff && !plotCfg.enabled)}
                onChange={(e) =>
                  void runAction(() =>
                    onSaveConfig({ plotPlanner: { enabled: e.currentTarget.checked } }),
                  )
                }
              />
              <span className="st-slider" />
            </label>
          </div>

          {directorOff && (
            <div
              className="muted"
              style={{
                marginTop: 8,
                padding: '6px 8px',
                borderRadius: 6,
                background: 'rgba(184, 134, 11, 0.14)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8,
              }}
            >
              <span>⚠ 剧情导演仅在「单窗口导演模式」下生效，当前导演模式已关闭。</span>
              <button
                className="btn btn-xs btn-primary"
                disabled={busy}
                onClick={() =>
                  void runAction(() =>
                    onSaveConfig({ enableDirectorMode: true, plotPlanner: { enabled: true } }),
                  )
                }
              >
                一键开启导演模式并启用剧情导演
              </button>
            </div>
          )}

          <div className="mem-stats-bar" style={{ marginTop: 8 }}>
            <span>共享后台执行器：<strong>{executorLabel}</strong></span>
            <span>关联记忆库：<strong>{dbCfg.enabled ? '已接入（含纪要索引）' : '未开启（独立导演）'}</strong></span>
          </div>

          {externalIncomplete && (
            <div className="muted" style={{ marginTop: 6, color: '#b45309', fontSize: 12 }}>
              ⚠ 共享执行器已设为外部副模型 API，但尚未在「结构化数据库」栏的「共享后台执行器」填写完整 API 地址/模型名（运行期将安全降级跳过）。
            </div>
          )}
        </div>

        <div className="card-box">
          <div className="row">
            <div>
              <strong>导演触发间隔（已提交楼层）</strong>
              <div className="muted">每 N 楼运行一次（1-200，默认 20，同 RUBY 导演周期）</div>
            </div>
            <input
              type="number"
              className="input"
              style={{ width: 72, flexShrink: 0 }}
              min={1}
              max={200}
              step={1}
              value={plotIntervalDraft}
              disabled={busy}
              onChange={(e) => setPlotIntervalDraft(e.currentTarget.value)}
              onBlur={() =>
                commitPlotNumber(plotIntervalDraft, setPlotIntervalDraft, plotCfg.interval, 1, 200, 'interval')
              }
              onKeyDown={(e) => {
                if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
              }}
            />
          </div>

          <div className="row">
            <div>
              <strong>导演最低间隔（相邻两次运行）</strong>
              <div className="muted">0 = 不限制；开启后自适应「下次刷新」与固定间隔都不会低于此值（同 RUBY minSpacing）</div>
            </div>
            <input
              type="number"
              className="input"
              style={{ width: 72, flexShrink: 0 }}
              min={0}
              max={60}
              step={1}
              value={plotMinSpacingDraft}
              disabled={busy}
              onChange={(e) => setPlotMinSpacingDraft(e.currentTarget.value)}
              onBlur={() =>
                commitPlotNumber(plotMinSpacingDraft, setPlotMinSpacingDraft, plotCfg.minSpacing, 0, 60, 'minSpacing')
              }
              onKeyDown={(e) => {
                if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
              }}
            />
          </div>

          <div className="row">
            <div>
              <strong>短期目标停滞阈值</strong>
              <div className="muted">短期目标连续 N 楼未改写即判定停滞，下一次导演必须改写短期目标（0 = 关闭，默认 40）</div>
            </div>
            <input
              type="number"
              className="input"
              style={{ width: 72, flexShrink: 0 }}
              min={0}
              max={200}
              step={1}
              value={plotStallDraft}
              disabled={busy}
              onChange={(e) => setPlotStallDraft(e.currentTarget.value)}
              onBlur={() =>
                commitPlotNumber(plotStallDraft, setPlotStallDraft, plotCfg.stallFloors, 0, 200, 'stallFloors')
              }
              onKeyDown={(e) => {
                if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
              }}
            />
          </div>

          <div className="row">
            <div>
              <strong>自适应间隔</strong>
              <div className="muted">
                开启后导演可在输出里给「下次刷新: K」，在 2–{plotCfg.maxInterval} 楼之间自定下次运行时间；关闭则固定按触发间隔
              </div>
            </div>
            <label className="st-switch" title="自适应间隔">
              <input
                type="checkbox"
                checked={plotCfg.adaptive}
                disabled={busy}
                onChange={(e) =>
                  void runAction(() =>
                    onSaveConfig({ plotPlanner: { adaptive: e.currentTarget.checked } }),
                  )
                }
              />
              <span className="st-slider" />
            </label>
          </div>

          {plotCfg.adaptive && (
            <div className="row">
              <div>
                <strong>自适应上限</strong>
                <div className="muted">导演自定「下次刷新: K」时允许的最大间隔（2-60 楼）</div>
              </div>
              <select
                className="input"
                style={{ width: 130, flexShrink: 0 }}
                value={plotCfg.maxInterval}
                disabled={busy}
                onChange={(e) =>
                  void runAction(() =>
                    onSaveConfig({ plotPlanner: { maxInterval: Number(e.currentTarget.value) } }),
                  )
                }
              >
                {[10, 20, 30, 45, 60].map((n) => (
                  <option key={n} value={n}>{n} 楼</option>
                ))}
              </select>
            </div>
          )}

          <div className="row">
            <div>
              <strong>格式重试次数</strong>
              <div className="muted">导演输出缺字段 / 缺块 / 停滞目标未改写时，允许用同一任务重交的次数（默认 2，同 RUBY retryLimit）</div>
            </div>
            <select
              className="input"
              style={{ width: 130, flexShrink: 0 }}
              value={plotCfg.retryLimit}
              disabled={busy}
              onChange={(e) =>
                void runAction(() =>
                  onSaveConfig({ plotPlanner: { retryLimit: Number(e.currentTarget.value) } }),
                )
              }
            >
              {[0, 1, 2, 3].map((n) => (
                <option key={n} value={n}>{n} 次</option>
              ))}
            </select>
          </div>

          <div className="row">
            <div>
              <strong>导演参考近几轮剧情</strong>
              <div className="muted">传给导演模型的近期正文轮数（1-30，默认 6）</div>
            </div>
            <input
              type="number"
              className="input"
              style={{ width: 72, flexShrink: 0 }}
              min={1}
              max={30}
              step={1}
              value={plotContextTurnsDraft}
              disabled={busy}
              onChange={(e) => setPlotContextTurnsDraft(e.currentTarget.value)}
              onBlur={() =>
                commitPlotNumber(plotContextTurnsDraft, setPlotContextTurnsDraft, plotCfg.contextTurns, 1, 30, 'contextTurns')
              }
              onKeyDown={(e) => {
                if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
              }}
            />
          </div>

          <div className="row">
            <div>
              <strong>附带结构化数据库概览与纪要索引</strong>
              <div className="muted">TableDB 开启时，把表库概览与 AM 纪要索引一并交给导演（便于点名回溯）</div>
            </div>
            <label className="st-switch" title="附带结构化数据库概览与纪要索引">
              <input
                type="checkbox"
                checked={plotCfg.includeTableDbContext}
                disabled={busy}
                onChange={(e) =>
                  void runAction(() =>
                    onSaveConfig({ plotPlanner: { includeTableDbContext: e.currentTarget.checked } }),
                  )
                }
              />
              <span className="st-slider" />
            </label>
          </div>

          <div className="row">
            <div>
              <strong>自动解析 &lt;recall&gt; 并临时提权蓝灯</strong>
              <div className="muted">导演在输出里点名 AM 编码时，把对应纪要行随本轮写手上下文注入</div>
            </div>
            <label className="st-switch" title="自动解析 recall 并临时提权蓝灯">
              <input
                type="checkbox"
                checked={plotCfg.enableChronicleRecall}
                disabled={busy}
                onChange={(e) =>
                  void runAction(() =>
                    onSaveConfig({ plotPlanner: { enableChronicleRecall: e.currentTarget.checked } }),
                  )
                }
              />
              <span className="st-slider" />
            </label>
          </div>

          {status?.sharedExecutor !== 'external_api' && (
            <div className="row">
              <div>
                <strong>导演子体档位</strong>
                <div className="muted">子智能体执行时传给 invoke_subagent 的 Model</div>
              </div>
              <select
                className="input"
                style={{ width: 240, flexShrink: 0 }}
                value={plotCfg.subagentModel ?? 'inherit'}
                disabled={busy}
                onChange={(e) =>
                  void runAction(() =>
                    onSaveConfig({ plotPlanner: { subagentModel: e.currentTarget.value } }),
                  )
                }
              >
                <option value="inherit">inherit（默认 · 跟随主窗口）</option>
                <option value="flash">flash（轻量快速）</option>
                <option value="flash_lite">flash_lite（极速低耗）</option>
                <option value="pro">pro（强推理）</option>
              </select>
            </div>
          )}

          {status?.sharedExecutor === 'external_api' && (
            <div className="row">
              <div>
                <strong>独立模型覆盖</strong>
                <div className="muted">留空则复用共享外部副模型</div>
              </div>
              <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexShrink: 0, maxWidth: '60%' }}>
                <input
                  className="input"
                  placeholder="留空则复用共享外部副模型"
                  value={plotModelOverrideDraft}
                  onChange={(e) => setPlotModelOverrideDraft(e.currentTarget.value)}
                />
                <button
                  className="btn btn-xs"
                  disabled={busy}
                  onClick={() =>
                    void runAction(() =>
                      onSaveConfig({ plotPlanner: { externalModelOverride: plotModelOverrideDraft.trim() } }),
                    )
                  }
                >
                  保存
                </button>
              </div>
            </div>
          )}

          <div>
            <div className="row" style={{ marginBottom: 4 }}>
              <strong style={{ fontSize: 12 }}>自定义剧情导演提示词（留空使用内置标准模板）</strong>
              <button
                className="btn btn-xs btn-primary"
                disabled={busy}
                onClick={() =>
                  void runAction(() =>
                    onSaveConfig({ plotPlanner: { customPrompt: plotPromptDraft } }),
                  )
                }
              >
                保存提示词
              </button>
            </div>
            <textarea
              className="textarea"
              rows={4}
              placeholder="留空即使用默认剧情导演指令（输出 <director>...</director> 目标账本与本轮推进，及按需 <recall>AM000x</recall>）"
              value={plotPromptDraft}
              onChange={(e) => setPlotPromptDraft(e.currentTarget.value)}
            />
          </div>
        </div>
      </>
    );
  }

  // --- Structured Table Database View ---
  const activeSheet = sheets.find((s) => s.uid === selectedUid) ?? sheets[0];
  const headers = activeSheet?.content[0]?.slice(1) ?? [];
  const dataRows = activeSheet?.content.slice(1) ?? [];
  const lockedSet = new Set(
    activeSheet ? (status?.lockedRowsBySheet?.[activeSheet.uid] ?? []) : [],
  );

  const handleExportDownload = async (includeDataRows: boolean) => {
    const json = await onExportTemplate(includeDataRows);
    if (!json) return;
    try {
      const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${status?.templateName || 'table-db-template'}${includeDataRows ? '-with-data' : ''}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch {
      // ignore download fallback
    }
  };

  return (
    <>
      <div className="card-box">
        <div className="row" style={{ alignItems: 'center' }}>
          <div>
            <strong>🗄️ 结构化记忆数据库（shujuku 模板兼容）</strong>
            <div className="muted" style={{ marginTop: 2 }}>
              多表增量填表 + 行锁 + 逐楼快照随撤回回滚 + 蓝灯核心表/纪要索引 &amp; 绿灯按行关键词世界书投影；自动作为上层 RUBY 周期分析的底层记忆数据源。
            </div>
          </div>
          <label className="st-switch" title="结构化记忆数据库总开关">
            <input
              type="checkbox"
              checked={dbCfg.enabled}
              disabled={busy}
              onChange={(e) =>
                void runAction(() => onSaveConfig({ tableDatabase: { enabled: e.currentTarget.checked } }))
              }
            />
            <span className="st-slider" />
          </label>
        </div>

        <div className="mem-stats-bar" style={{ marginTop: 8 }}>
          <span>模板：<strong>{status?.templateName || '默认 8 表记忆模板'}</strong>（{sheets.length} 表）</span>
          <span>已入库前沿：<strong>第 #{status?.effectiveBoundaryOrdinal ?? 0} 楼</strong></span>
          <span>执行器：<strong>{executorLabel}</strong></span>
          {(status?.pendingTableDbJobs ?? 0) > 0 && (
            <span>待执行队列：<strong>{status?.pendingTableDbJobs} 组</strong></span>
          )}
        </div>

        {status?.directorMode === false && status?.sharedExecutor === 'subagent' && dbCfg.enabled && (
          <div className="muted" style={{ marginTop: 6, color: '#b45309', fontSize: 12 }}>
            ⚠ 当前为非导演模式且执行器为子智能体：自动填表需开启「单窗口导演模式」，或在下方「共享后台执行器」切换为外部副模型 API（仍支持下方手动触发）。
          </div>
        )}

        {executorSection}

        <div className="row-actions" style={{ flexWrap: 'wrap', gap: 6, marginTop: 8 }}>
          <button
            className="btn btn-xs btn-primary"
            disabled={busy}
            onClick={() => void runAction(() => onRunFill())}
          >
            ▶ 立即手动填表
          </button>
          <button
            className="btn btn-xs"
            disabled={busy}
            onClick={() => setShowConfigBox((v) => !v)}
          >
            ⚙ 填表与蓝灯参数
          </button>
          <button
            className="btn btn-xs"
            disabled={busy}
            onClick={() => {
              setShowImportBox((v) => {
                const next = !v;
                if (next) setApplyTemplateToCurrent(!hasExistingTableMemory);
                return next;
              });
            }}
          >
            📥 导入 shujuku 模板
          </button>
          <button
            className="btn btn-xs"
            disabled={busy}
            onClick={() => void runAction(async () => { await handleExportDownload(false); })}
          >
            📤 导出模板
          </button>
          <button
            className="btn btn-xs"
            disabled={busy}
            onClick={() => void runAction(async () => { await handleExportDownload(true); })}
          >
            📤 导出含数据
          </button>
          <button
            className="btn btn-xs"
            disabled={busy}
            onClick={() => void runAction(onRefresh)}
          >
            ↻ 刷新
          </button>
        </div>

        {showConfigBox && (
          <div
            style={{
              marginTop: 10,
              paddingTop: 10,
              borderTop: '1px solid var(--border)',
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
              fontSize: 12,
            }}
          >
            <div className="row">
              <span className="muted">更新频率（楼，1-50）</span>
              <input
                type="number"
                min={1}
                max={50}
                className="input"
                style={{ width: 72, flexShrink: 0 }}
                value={freqDraft}
                onChange={(e) => setFreqDraft(e.currentTarget.value)}
                onBlur={() => {
                  const v = parseInt(freqDraft, 10);
                  if (Number.isFinite(v)) {
                    const clamped = Math.max(1, Math.min(50, v));
                    setFreqDraft(String(clamped));
                    if (clamped !== dbCfg.autoUpdateFrequency) {
                      void runAction(() => onSaveConfig({ tableDatabase: { autoUpdateFrequency: clamped } }));
                    }
                  } else {
                    setFreqDraft(String(dbCfg.autoUpdateFrequency));
                  }
                }}
              />
            </div>
            <div className="row">
              <span className="muted">批处理大小（楼，1-20）</span>
              <input
                type="number"
                min={1}
                max={20}
                className="input"
                style={{ width: 72, flexShrink: 0 }}
                value={batchDraft}
                onChange={(e) => setBatchDraft(e.currentTarget.value)}
                onBlur={() => {
                  const v = parseInt(batchDraft, 10);
                  if (Number.isFinite(v)) {
                    const clamped = Math.max(1, Math.min(20, v));
                    setBatchDraft(String(clamped));
                    if (clamped !== dbCfg.updateBatchSize) {
                      void runAction(() => onSaveConfig({ tableDatabase: { updateBatchSize: clamped } }));
                    }
                  } else {
                    setBatchDraft(String(dbCfg.updateBatchSize));
                  }
                }}
              />
            </div>
            <div className="row">
              <span className="muted">跳楼延迟（楼，0-20）</span>
              <input
                type="number"
                min={0}
                max={20}
                className="input"
                style={{ width: 72, flexShrink: 0 }}
                value={skipDraft}
                onChange={(e) => setSkipDraft(e.currentTarget.value)}
                onBlur={() => {
                  const v = parseInt(skipDraft, 10);
                  if (Number.isFinite(v)) {
                    const clamped = Math.max(0, Math.min(20, v));
                    setSkipDraft(String(clamped));
                    if (clamped !== dbCfg.skipUpdateFloors) {
                      void runAction(() => onSaveConfig({ tableDatabase: { skipUpdateFloors: clamped } }));
                    }
                  } else {
                    setSkipDraft(String(dbCfg.skipUpdateFloors));
                  }
                }}
              />
            </div>
            <div className="row">
              <span className="muted">近期纪要蓝灯（条，0-30）</span>
              <input
                type="number"
                min={0}
                max={30}
                className="input"
                style={{ width: 72, flexShrink: 0 }}
                value={blueDraft}
                onChange={(e) => setBlueDraft(e.currentTarget.value)}
                onBlur={() => {
                  const v = parseInt(blueDraft, 10);
                  if (Number.isFinite(v)) {
                    const clamped = Math.max(0, Math.min(30, v));
                    setBlueDraft(String(clamped));
                    if (clamped !== dbCfg.recentChronicleBlueLightCount) {
                      void runAction(() =>
                        onSaveConfig({ tableDatabase: { recentChronicleBlueLightCount: clamped } }),
                      );
                    }
                  } else {
                    setBlueDraft(String(dbCfg.recentChronicleBlueLightCount));
                  }
                }}
              />
            </div>
            <div className="row">
              <span className="muted">纪要 AM 编码顺延保护</span>
              <label className="st-switch" title="纪要 AM 编码顺延保护">
                <input
                  type="checkbox"
                  checked={dbCfg.specialIndexLockEnabled}
                  disabled={busy}
                  onChange={(e) =>
                    void runAction(() =>
                      onSaveConfig({ tableDatabase: { specialIndexLockEnabled: e.currentTarget.checked } }),
                    )
                  }
                />
                <span className="st-slider" />
              </label>
            </div>
            {status?.sharedExecutor === 'external_api' && (
              <div className="row">
                <span className="muted">独立模型覆盖（留空复用共享外部副模型）</span>
                <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexShrink: 0, maxWidth: '62%' }}>
                  <input
                    className="input"
                    placeholder="留空复用共享外部副模型"
                    value={dbModelOverrideDraft}
                    onChange={(e) => setDbModelOverrideDraft(e.currentTarget.value)}
                  />
                  <button
                    className="btn btn-xs"
                    disabled={busy}
                    onClick={() =>
                      void runAction(() =>
                        onSaveConfig({ tableDatabase: { externalModelOverride: dbModelOverrideDraft.trim() } }),
                      )
                    }
                  >
                    保存
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        {showImportBox && (
          <div
            style={{
              marginTop: 10,
              paddingTop: 10,
              borderTop: '1px solid var(--border)',
              display: 'flex',
              flexDirection: 'column',
              gap: 6,
            }}
          >
            <div className="row" style={{ gap: 6 }}>
              <input
                className="input"
                placeholder="模板名称（可选）"
                value={importNameDraft}
                onChange={(e) => setImportNameDraft(e.currentTarget.value)}
              />
              <label className="btn btn-xs" style={{ cursor: 'pointer', whiteSpace: 'nowrap' }}>
                选择 .json 文件
                <input
                  type="file"
                  accept=".json,application/json"
                  style={{ display: 'none' }}
                  onChange={(e) => {
                    const file = e.currentTarget.files?.[0];
                    if (!file) return;
                    if (!importNameDraft) setImportNameDraft(file.name.replace(/\.json$/i, ''));
                    const reader = new FileReader();
                    reader.onload = () => setImportDraft(String(reader.result ?? ''));
                    reader.readAsText(file, 'utf8');
                  }}
                />
              </label>
            </div>
            <textarea
              className="textarea"
              rows={4}
              placeholder="粘贴社区 shujuku 模板 JSON（支持标准对象或双层编码字符串）"
              value={importDraft}
              onChange={(e) => setImportDraft(e.currentTarget.value)}
            />
            <div className="row">
              <span style={{ fontSize: 12 }}>
                同时应用并重置当前存档的表格
                {hasExistingTableMemory
                  ? `（⚠️ 会清空当前 ${existingDataRowCount} 行记忆、${existingLockCount} 条行锁与 ${existingSnapshotCount} 个快照）`
                  : '（当前存档尚无表格记忆）'}
              </span>
              <label className="st-switch" title="同时应用并重置当前存档的表格">
                <input
                  type="checkbox"
                  checked={applyTemplateToCurrent}
                  onChange={(e) => setApplyTemplateToCurrent(e.currentTarget.checked)}
                />
                <span className="st-slider" />
              </label>
            </div>
            <div className="row-actions" style={{ gap: 6 }}>
              <button
                className="btn btn-xs btn-primary"
                disabled={busy || !importDraft.trim()}
                onClick={() =>
                  requestTemplateAction('import', {
                    templateJson: importDraft,
                    templateName: importNameDraft.trim() || undefined,
                    applyToCurrentStory: applyTemplateToCurrent,
                  })
                }
              >
                {applyTemplateToCurrent ? '导入并覆盖当前存档' : '仅导入为新存档默认模板'}
              </button>
              <button
                className="btn btn-xs"
                disabled={busy}
                onClick={() =>
                  requestTemplateAction('reset', {
                    resetToDefault: true,
                    applyToCurrentStory: applyTemplateToCurrent,
                  })
                }
              >
                {applyTemplateToCurrent ? '恢复默认 8 表并清空当前表格' : '仅恢复新存档默认 8 表'}
              </button>
            </div>
          </div>
        )}
      </div>

      {pendingOverwriteConfirm && (
        <dialog
          ref={overwriteConfirmDialog}
          aria-label="确认覆盖当前存档表格记忆"
          className="card-box helper-notice"
          onCancel={(e) => {
            if (busy) e.preventDefault();
          }}
          onClose={() => {
            if (!busy) setPendingOverwriteConfirm(null);
          }}
        >
          <strong style={{ display: 'block', marginBottom: 8 }}>⚠️ 确认覆盖当前存档表格记忆</strong>
          <p style={{ margin: '0 0 14px', lineHeight: 1.6 }}>
            当前存档已积累 {existingDataRowCount} 行表格记忆
            {existingLockCount > 0 ? `、${existingLockCount} 条行锁` : ''}
            {existingSnapshotCount > 0 ? `、${existingSnapshotCount} 个回滚快照` : ''}。
            {pendingOverwriteConfirm.kind === 'reset'
              ? '恢复内置默认 8 表并应用到当前存档'
              : '导入新模板并应用到当前存档'}
            将清空这些表格记忆且无法撤销（不会删除正文楼层）。确定继续吗？
          </p>
          <div className="row" style={{ justifyContent: 'flex-end', gap: 8 }}>
            <button
              className="btn"
              disabled={busy}
              onClick={() => {
                overwriteConfirmDialog.current?.close();
                setPendingOverwriteConfirm(null);
              }}
            >
              取消
            </button>
            <button
              className="btn btn-danger"
              disabled={busy}
              onClick={async () => {
                const pending = pendingOverwriteConfirm;
                if (!pending) return;
                await executeTemplateAction(pending.kind, pending.payload);
                overwriteConfirmDialog.current?.close();
                setPendingOverwriteConfirm(null);
              }}
            >
              {busy ? '正在应用...' : '确认清空并应用'}
            </button>
          </div>
        </dialog>
      )}

      {afterOverview}

      {/* Multi-sheet tabs & interactive table editor */}
      {sheets.length > 0 && activeSheet && (
        <div className="card-box">
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5, marginBottom: 8 }}>
            {sheets.map((s) => {
              const rowCount = Math.max(0, s.content.length - 1);
              const active = s.uid === activeSheet.uid;
              return (
                <button
                  key={s.uid}
                  className={`btn btn-xs ${active ? 'btn-primary' : ''}`}
                  onClick={() => {
                    setSelectedUid(s.uid);
                    setEditingRowIdx(null);
                  }}
                >
                  {s.name} ({rowCount})
                </button>
              );
            })}
          </div>

          <div className="row" style={{ alignItems: 'center', marginBottom: 6 }}>
            <div className="muted" style={{ fontSize: 12 }}>
              <strong>{activeSheet.name}</strong> · 导出：
              {activeSheet.exportConfig.enabled
                ? `${activeSheet.exportConfig.entryType === 'keyword' ? '绿灯关键词' : '蓝灯常驻'}${activeSheet.exportConfig.splitByRow ? '（按行拆分）' : '（整表）'}`
                : '汇总蓝灯数据表'}
              {' · '}前沿：第 #{status?.lastProcessedOrdinalBySheet?.[activeSheet.uid] ?? 0} 楼
            </div>
            <div className="row-actions" style={{ gap: 4 }}>
              <button
                className="btn btn-xs"
                disabled={busy}
                onClick={() => void runAction(() => onRunFill([activeSheet.uid]))}
              >
                仅填此表
              </button>
              <button
                className="btn btn-xs"
                disabled={busy}
                onClick={() =>
                  void runAction(() =>
                    onMutateRow({
                      action: 'add_row',
                      sheetUid: activeSheet.uid,
                      cells: headers.map(() => ''),
                    }),
                  )
                }
              >
                + 新增行
              </button>
              <button
                className="btn btn-xs"
                disabled={busy || dataRows.length === 0}
                onClick={() =>
                  void runAction(() =>
                    onMutateRow({ action: 'clear_sheet', sheetUid: activeSheet.uid }),
                  )
                }
              >
                清空
              </button>
            </div>
          </div>

          {dataRows.length === 0 ? (
            <div className="muted" style={{ fontSize: 12, padding: '8px 0' }}>
              当前表暂无数据行（开始对话后自动填表，或点击「+ 新增行」/「立即手动填表」）。
            </div>
          ) : (
            <div style={{ overflowX: 'auto' }}>
              <table
                style={{
                  width: '100%',
                  borderCollapse: 'collapse',
                  fontSize: 12,
                }}
              >
                <thead>
                  <tr>
                    <th style={{ borderBottom: '1px solid var(--border)', padding: '4px 6px', textAlign: 'left' }}>#</th>
                    {headers.map((h, i) => (
                      <th
                        key={i}
                        style={{
                          borderBottom: '1px solid var(--border)',
                          padding: '4px 6px',
                          textAlign: 'left',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {h}
                      </th>
                    ))}
                    <th style={{ borderBottom: '1px solid var(--border)', padding: '4px 6px', textAlign: 'right' }}>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {dataRows.map((row, rIdx) => {
                    const rowId = String(row[0] ?? rIdx + 1);
                    const locked = lockedSet.has(rowId);
                    const isEditing = editingRowIdx === rIdx;
                    return (
                      <tr key={`${activeSheet.uid}-${rowId}-${rIdx}`}>
                        <td style={{ borderBottom: '1px solid var(--border)', padding: '4px 6px', verticalAlign: 'top' }}>
                          {rIdx + 1}
                          {locked ? ' 🔒' : ''}
                        </td>
                        {headers.map((_, cIdx) => (
                          <td
                            key={cIdx}
                            style={{
                              borderBottom: '1px solid var(--border)',
                              padding: '4px 6px',
                              verticalAlign: 'top',
                              maxWidth: 220,
                              wordBreak: 'break-word',
                            }}
                          >
                            {isEditing ? (
                              <input
                                className="input"
                                style={{ padding: '2px 4px', fontSize: 12, minWidth: 80 }}
                                value={editingCells[cIdx] ?? ''}
                                onChange={(e) => {
                                  const next = [...editingCells];
                                  next[cIdx] = e.currentTarget.value;
                                  setEditingCells(next);
                                }}
                              />
                            ) : (
                              <span>{row[cIdx + 1] ?? ''}</span>
                            )}
                          </td>
                        ))}
                        <td
                          style={{
                            borderBottom: '1px solid var(--border)',
                            padding: '4px 6px',
                            textAlign: 'right',
                            whiteSpace: 'nowrap',
                            verticalAlign: 'top',
                          }}
                        >
                          {isEditing ? (
                            <>
                              <button
                                className="btn btn-xs btn-primary"
                                disabled={busy}
                                onClick={() =>
                                  void runAction(async () => {
                                    await onMutateRow({
                                      action: 'update_row',
                                      sheetUid: activeSheet.uid,
                                      rowIndex: rIdx,
                                      cells: editingCells,
                                    });
                                    setEditingRowIdx(null);
                                  })
                                }
                              >
                                保存
                              </button>{' '}
                              <button className="btn btn-xs" onClick={() => setEditingRowIdx(null)}>
                                取消
                              </button>
                            </>
                          ) : (
                            <>
                              <button
                                className="btn btn-xs"
                                disabled={busy}
                                title={locked ? '解锁行（允许 AI 更新）' : '锁定行（禁止 AI 修改/删除）'}
                                onClick={() =>
                                  void runAction(() =>
                                    onMutateRow({
                                      action: 'toggle_lock',
                                      sheetUid: activeSheet.uid,
                                      rowIndex: rIdx,
                                      rowId,
                                    }),
                                  )
                                }
                              >
                                {locked ? '🔓' : '🔒'}
                              </button>{' '}
                              <button
                                className="btn btn-xs"
                                disabled={busy}
                                onClick={() => {
                                  setEditingRowIdx(rIdx);
                                  setEditingCells(headers.map((_, ci) => String(row[ci + 1] ?? '')));
                                }}
                              >
                                ✎
                              </button>{' '}
                              <button
                                className="btn btn-xs"
                                disabled={busy}
                                onClick={() =>
                                  void runAction(() =>
                                    onMutateRow({
                                      action: 'delete_row',
                                      sheetUid: activeSheet.uid,
                                      rowIndex: rIdx,
                                      rowId,
                                    }),
                                  )
                                }
                              >
                                ✕
                              </button>
                            </>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Snapshot rollback & execution logs */}
      {((status?.snapshotOrdinals?.length ?? 0) > 0 || (status?.logs?.length ?? 0) > 0) && (
        <div className="card-box">
          {(status?.snapshotOrdinals?.length ?? 0) > 0 && (
            <div className="row" style={{ alignItems: 'center', marginBottom: 8 }}>
              <strong style={{ fontSize: 12 }}>⏪ 按楼层快照回溯</strong>
              <select
                className="input"
                style={{ maxWidth: 200 }}
                value=""
                disabled={busy}
                onChange={(e) => {
                  const ord = parseInt(e.currentTarget.value, 10);
                  if (Number.isFinite(ord)) {
                    void runAction(() =>
                      onMutateRow({ action: 'restore_snapshot', ordinal: ord }),
                    );
                  }
                }}
              >
                <option value="">— 选择历史快照楼层恢复 —</option>
                <option value="0">清空并重置为空表</option>
                {status!.snapshotOrdinals.map((ord) => (
                  <option key={ord} value={ord}>
                    恢复至第 #{ord} 楼快照
                  </option>
                ))}
              </select>
            </div>
          )}

          {(status?.logs?.length ?? 0) > 0 && (
            <div>
              <strong style={{ fontSize: 12 }}>最近填表日志</strong>
              <div style={{ marginTop: 4, display: 'flex', flexDirection: 'column', gap: 3, fontSize: 11 }}>
                {status!.logs.slice(0, 8).map((log, i) => (
                  <div key={`${log.at}-${i}`} className="muted">
                    {log.ok ? '✓' : '✕'} [{fmtTime(log.at)}] {log.label}
                    {log.floorsRead ? ` (${log.floorsRead})` : ''}
                    {typeof log.appliedOps === 'number' ? ` · ${log.appliedOps} 项变更` : ''}
                    {log.reason ? ` · ${log.reason}` : ''}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </>
  );
}
