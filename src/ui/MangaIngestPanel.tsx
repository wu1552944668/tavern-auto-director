import React, { useEffect, useState } from 'react';
import type { App } from '@modelcontextprotocol/ext-apps';
import type { MangaIngestConfig, MangaIngestJobStatus } from '../core/types';
import { callAppTool } from './app-rpc';

interface MangaIngestPanelProps {
  app: App | null;
  defaultSeriesId?: string;
  defaultSeriesTitle?: string;
  onRefreshBootstrap: () => Promise<void>;
  onStatusMsg: (msg: string) => void;
}

const naturalCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

export function MangaIngestPanel({
  app,
  defaultSeriesId,
  defaultSeriesTitle,
  onRefreshBootstrap,
  onStatusMsg,
}: MangaIngestPanelProps) {
  const [open, setOpen] = useState(false);
  const [apiBaseUrl, setApiBaseUrl] = useState('');
  const [apiKeyDraft, setApiKeyDraft] = useState('');
  const [hasApiKey, setHasApiKey] = useState(false);
  const [model, setModel] = useState('glm-5.3-flash');
  const [fetchedModels, setFetchedModels] = useState<string[]>([]);
  const [batchSize, setBatchSize] = useState(4);
  const [concurrency, setConcurrency] = useState(2);
  const [bilingualDialogue, setBilingualDialogue] = useState(false);
  const [rosterMap, setRosterMap] = useState<Record<string, string>>({});

  const [seriesTitle, setSeriesTitle] = useState(defaultSeriesTitle || '');
  const [volumeTitle, setVolumeTitle] = useState('');
  const [chapterTitle, setChapterTitle] = useState('第 1 话');
  const [visualRoster, setVisualRoster] = useState('');
  const [sourceMode, setSourceMode] = useState<'folder' | 'upload'>('folder');
  const [folderPath, setFolderPath] = useState('');
  const [folderPreview, setFolderPreview] = useState<{
    ok: boolean;
    reason?: string;
    chapters: Array<{ title: string; pageCount: number }>;
    totalPages: number;
  } | null>(null);
  const [uploadedPages, setUploadedPages] = useState<Array<{ name: string; dataUrl: string }>>([]);
  const [dragActive, setDragActive] = useState(false);

  const [busy, setBusy] = useState(false);
  const [jobStatus, setJobStatus] = useState<MangaIngestJobStatus | null>(null);

  useEffect(() => {
    if (defaultSeriesTitle && !seriesTitle) {
      setSeriesTitle(defaultSeriesTitle);
    }
  }, [defaultSeriesTitle, seriesTitle]);

  useEffect(() => {
    const key = defaultSeriesId || seriesTitle.trim();
    if (key && rosterMap[key] && !visualRoster) {
      setVisualRoster(rosterMap[key]);
    }
  }, [defaultSeriesId, seriesTitle, rosterMap, visualRoster]);

  async function loadStatus() {
    if (!app) return;
    try {
      const res = await callAppTool(app, 'story_app_manga_get_status', {});
      const sc = res?.structuredContent as
        | { config?: MangaIngestConfig; hasApiKey?: boolean; jobStatus?: MangaIngestJobStatus }
        | undefined;
      if (sc?.config) {
        setApiBaseUrl(sc.config.apiBaseUrl || '');
        setModel(sc.config.model || 'glm-5.3-flash');
        setBatchSize(sc.config.batchSize || 4);
        setConcurrency(sc.config.concurrency || 2);
        setBilingualDialogue(Boolean(sc.config.bilingualDialogue));
        setRosterMap(sc.config.visualRosterBySeries ?? {});
        const rKey = defaultSeriesId || defaultSeriesTitle || '';
        if (rKey && sc.config.visualRosterBySeries?.[rKey]) {
          setVisualRoster(sc.config.visualRosterBySeries[rKey]);
        }
      }
      if (typeof sc?.hasApiKey === 'boolean') setHasApiKey(sc.hasApiKey);
      if (sc?.jobStatus) setJobStatus(sc.jobStatus);
    } catch {
      // ignore
    }
  }

  useEffect(() => {
    if (open) {
      void loadStatus();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, app]);

  // Poll live progress every 2s while job is running
  useEffect(() => {
    if (!open || !app || jobStatus?.state !== 'running') return;
    let cancelled = false;
    const timer = window.setInterval(async () => {
      try {
        const res = await callAppTool(app, 'story_app_manga_get_status', {});
        const sc = res?.structuredContent as { jobStatus?: MangaIngestJobStatus } | undefined;
        if (!cancelled && sc?.jobStatus) {
          setJobStatus(sc.jobStatus);
          if (sc.jobStatus.state === 'done') {
            await onRefreshBootstrap();
            onStatusMsg(`🎉 漫画转写完成，已写入原著书架《${sc.jobStatus.seriesTitle}》！`);
          } else if (sc.jobStatus.state === 'error') {
            onStatusMsg(`❌ 漫画转写异常：${sc.jobStatus.error || '请查看日志'}`);
          }
        }
      } catch {
        // ignore
      }
    }, 2000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [open, app, jobStatus?.state, onRefreshBootstrap, onStatusMsg]);

  async function handleSaveConfig() {
    if (!app) return;
    setBusy(true);
    try {
      const rKey = defaultSeriesId || seriesTitle.trim();
      const res = await callAppTool(app, 'story_app_manga_update_config', {
        mangaIngest: {
          executor: 'external_api',
          apiBaseUrl: apiBaseUrl.trim(),
          model: model.trim(),
          batchSize,
          concurrency,
          bilingualDialogue,
          ...(rKey ? { visualRosterBySeries: { [rKey]: visualRoster } } : {}),
        },
        ...(apiKeyDraft.trim() ? { apiKey: apiKeyDraft.trim() } : {}),
      });
      const sc = res?.structuredContent as { hasApiKey?: boolean } | undefined;
      if (typeof sc?.hasApiKey === 'boolean') setHasApiKey(sc.hasApiKey);
      setApiKeyDraft('');
      onStatusMsg('💾 漫画多模态配置与认脸表已保存');
    } finally {
      setBusy(false);
    }
  }

  async function handleFetchModels() {
    if (!app) return;
    setBusy(true);
    try {
      const res = await callAppTool(app, 'story_app_manga_fetch_models', {
        apiBaseUrl: apiBaseUrl.trim(),
        ...(apiKeyDraft.trim() ? { apiKey: apiKeyDraft.trim() } : {}),
      });
      const sc = res?.structuredContent as { ok?: boolean; models?: string[]; error?: string } | undefined;
      if (sc?.ok && sc.models) {
        setFetchedModels(sc.models);
        onStatusMsg(`获取到 ${sc.models.length} 个模型`);
      } else {
        onStatusMsg(`拉取模型列表失败：${sc?.error || '未知错误'}`);
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleTestVision() {
    if (!app) return;
    setBusy(true);
    try {
      const res = await callAppTool(app, 'story_app_manga_test_vision', {
        apiBaseUrl: apiBaseUrl.trim(),
        model: model.trim(),
        ...(apiKeyDraft.trim() ? { apiKey: apiKeyDraft.trim() } : {}),
      });
      const sc = res?.structuredContent as { ok?: boolean; detail?: string } | undefined;
      onStatusMsg(sc?.detail || (res?.isError ? '多模态测试失败' : '多模态测试通过'));
    } finally {
      setBusy(false);
    }
  }

  async function handlePreviewFolder() {
    if (!app || !folderPath.trim()) return;
    setBusy(true);
    try {
      const res = await callAppTool(app, 'story_app_manga_preview_folder', {
        folderPath: folderPath.trim(),
        chapterTitle: chapterTitle.trim() || undefined,
      });
      const sc = res?.structuredContent as typeof folderPreview;
      if (sc) {
        setFolderPreview(sc);
        onStatusMsg(
          sc.ok
            ? `🔍 扫描到 ${sc.chapters.length} 话 / 共 ${sc.totalPages} 页漫画原图`
            : `⚠️ ${sc.reason || '未找到漫画图片'}`,
        );
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleImageFiles(files: FileList | File[]) {
    const arr = Array.from(files)
      .filter((f) => /\.(png|jpe?g|webp)$/i.test(f.name))
      .sort((a, b) => naturalCollator.compare(a.name, b.name));
    if (arr.length === 0) {
      onStatusMsg('请拖入或选择 .png / .jpg / .webp 格式的漫画单页原图');
      return;
    }
    const loaded: Array<{ name: string; dataUrl: string }> = [];
    for (const f of arr) {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result ?? ''));
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(f);
      });
      loaded.push({ name: f.name, dataUrl });
    }
    setUploadedPages(loaded);
    onStatusMsg(`已载入 ${loaded.length} 页漫画图片（已按文件名自然排序）`);
  }

  async function handleStartJob() {
    if (!app) return;
    const finalSeriesTitle = seriesTitle.trim() || defaultSeriesTitle || '漫画原著';
    setBusy(true);
    try {
      // Save latest model/key settings first if changed
      await handleSaveConfig();
      const targetSeriesId =
        defaultSeriesTitle && finalSeriesTitle === defaultSeriesTitle ? defaultSeriesId : undefined;
      const res = await callAppTool(app, 'story_app_manga_start_job', {
        ...(targetSeriesId ? { seriesId: targetSeriesId } : {}),
        seriesTitle: finalSeriesTitle,
        volumeTitle: volumeTitle.trim() || undefined,
        visualRoster,
        ...(sourceMode === 'folder'
          ? { folderPath: folderPath.trim(), chapterTitle: chapterTitle.trim() || undefined }
          : { chapterTitle: chapterTitle.trim() || '第 1 话', uploadedPages }),
      });
      const sc = res?.structuredContent as
        | { ok?: boolean; reason?: string; status?: MangaIngestJobStatus }
        | undefined;
      if (sc?.status) setJobStatus(sc.status);
      onStatusMsg(
        sc?.ok
          ? `🚀 已启动《${finalSeriesTitle}》并发转写，完成后将自动写入书架！`
          : `❌ 启动失败：${sc?.reason || '请检查配置'}`,
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleStopJob() {
    if (!app) return;
    const res = await callAppTool(app, 'story_app_manga_stop_job', {});
    const sc = res?.structuredContent as { jobStatus?: MangaIngestJobStatus } | undefined;
    if (sc?.jobStatus) setJobStatus(sc.jobStatus);
    onStatusMsg('⏹ 已发送停止信号');
  }

  const isRunning = jobStatus?.state === 'running';
  const pct =
    jobStatus && jobStatus.totalBatches > 0
      ? Math.round((jobStatus.completedBatches / jobStatus.totalBatches) * 100)
      : 0;

  return (
    <div style={{ marginTop: 8, borderTop: '1px dashed rgba(255,255,255,0.12)', paddingTop: 6 }}>
      <div className="row" style={{ gap: 6 }}>
        <button
          type="button"
          className={`btn btn-xs ${open ? 'btn-primary' : ''}`}
          onClick={() => setOpen((v) => !v)}
        >
          🖼️ {open ? '收起漫画入书架面板' : '漫画多模态转场记入书架（自定义 Vision 模型 + 认脸表）'}
        </button>
        {isRunning && (
          <span style={{ fontSize: 11, color: '#f3d19c' }}>
            ⏳ 转写中：{jobStatus?.completedBatches}/{jobStatus?.totalBatches} 批（{pct}%）
          </span>
        )}
      </div>

      {open && (
        <div
          style={{
            marginTop: 8,
            padding: 8,
            borderRadius: 6,
            background: 'rgba(0,0,0,0.18)',
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
          }}
        >
          {/* 1. Custom Multimodal Endpoint Settings */}
          <div style={{ fontSize: 11, fontWeight: 600 }}>
            ① 自定义多模态模型配置（兼容 OpenAI Vision 接口，密钥独立加密存储）
          </div>
          <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
            <input
              className="input"
              style={{ flex: 2, minWidth: 180, fontSize: 11, padding: '3px 6px' }}
              placeholder="API Base URL（如 https://codex.ximuai.com/v1）"
              value={apiBaseUrl}
              onChange={(e) => setApiBaseUrl(e.target.value)}
            />
            <input
              type="password"
              className="input"
              style={{ flex: 1, minWidth: 140, fontSize: 11, padding: '3px 6px' }}
              placeholder={hasApiKey ? '✓ 已保存密钥（留空不修改）' : '输入 API Key (sk-...)'}
              value={apiKeyDraft}
              onChange={(e) => setApiKeyDraft(e.target.value)}
            />
            {hasApiKey && (
              <button
                type="button"
                className="btn btn-xs"
                onClick={async () => {
                  if (!app) return;
                  await callAppTool(app, 'story_app_manga_update_config', { clearApiKey: true });
                  setHasApiKey(false);
                  onStatusMsg('已清空保存的漫画多模态密钥');
                }}
              >
                清除密钥
              </button>
            )}
          </div>

          <div className="row" style={{ gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
            <input
              className="input"
              list="manga-vision-models"
              style={{ flex: 1, minWidth: 140, fontSize: 11, padding: '3px 6px' }}
              placeholder="多模态模型 ID（如 glm-5.3-flash）"
              value={model}
              onChange={(e) => setModel(e.target.value)}
            />
            {fetchedModels.length > 0 && (
              <datalist id="manga-vision-models">
                {fetchedModels.map((m) => (
                  <option key={m} value={m} />
                ))}
              </datalist>
            )}
            <button type="button" className="btn btn-xs" disabled={busy} onClick={handleFetchModels}>
              🔄 拉取模型
            </button>
            <button type="button" className="btn btn-xs" disabled={busy} onClick={handleTestVision}>
              ⚡ 测试视觉连通
            </button>
            <button type="button" className="btn btn-xs btn-primary" disabled={busy} onClick={handleSaveConfig}>
              💾 保存配置
            </button>
          </div>

          <div className="row" style={{ gap: 8, flexWrap: 'wrap', fontSize: 11 }}>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              每批页数
              <input
                type="number"
                className="input"
                style={{ width: 46, fontSize: 11, padding: '2px 4px' }}
                min={1}
                max={6}
                value={batchSize}
                onChange={(e) => setBatchSize(Math.max(1, Math.min(6, Number(e.target.value) || 4)))}
              />
            </label>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              并发批次
              <input
                type="number"
                className="input"
                style={{ width: 46, fontSize: 11, padding: '2px 4px' }}
                min={1}
                max={4}
                value={concurrency}
                onChange={(e) => setConcurrency(Math.max(1, Math.min(4, Number(e.target.value) || 2)))}
              />
            </label>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <input
                type="checkbox"
                checked={bilingualDialogue}
                onChange={(e) => setBilingualDialogue(e.target.checked)}
              />
              关键台词保留日中双语（适合日版生肉提炼人称/敬语声线）
            </label>
          </div>

          {/* 2. Character Appearance Visual Roster */}
          <div>
            <div style={{ fontSize: 11, fontWeight: 600, marginBottom: 3 }}>
              ② 👁️ 出场人物外貌认脸表（强烈推荐：防黑白漫画群像认混角色，按作品自动记忆）
            </div>
            <textarea
              className="textarea"
              style={{ minHeight: 58, fontSize: 11 }}
              placeholder={
                '每行一个角色外貌锚点（格式：外貌特征=角色名），例如：\n黑长直+白色发箍+黑丝学姐=霞之丘诗羽\n金发双马尾+虎牙+运动外套=泽村英梨梨\n波波头短发+贝雷帽=加藤惠'
              }
              value={visualRoster}
              onChange={(e) => setVisualRoster(e.target.value)}
            />
          </div>

          {/* 3. Series & Manga Image Source */}
          <div style={{ fontSize: 11, fontWeight: 600 }}>③ 目标书架与漫画原图来源（严禁拼长条图，自动按单页分批）</div>
          <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
            <input
              className="input"
              style={{ flex: 1, minWidth: 130, fontSize: 11, padding: '3px 6px' }}
              placeholder="归属书架名（如：路人女主的养成方法）"
              value={seriesTitle}
              onChange={(e) => setSeriesTitle(e.target.value)}
            />
            <input
              className="input"
              style={{ flex: 1, minWidth: 130, fontSize: 11, padding: '3px 6px' }}
              placeholder="卷标题（可选，如：漫画第1~10话场记）"
              value={volumeTitle}
              onChange={(e) => setVolumeTitle(e.target.value)}
            />
          </div>

          <div className="row" style={{ gap: 4, justifyContent: 'flex-start' }}>
            <button
              type="button"
              className={`btn btn-xs ${sourceMode === 'folder' ? 'btn-primary' : ''}`}
              onClick={() => setSourceMode('folder')}
            >
              📁 本地文件夹路径（适合多话批量）
            </button>
            <button
              type="button"
              className={`btn btn-xs ${sourceMode === 'upload' ? 'btn-primary' : ''}`}
              onClick={() => setSourceMode('upload')}
            >
              🖼️ 拖入/多选单话图片
            </button>
          </div>

          {sourceMode === 'folder' ? (
            <div>
              <div className="row" style={{ gap: 6 }}>
                <input
                  className="input"
                  style={{ flex: 1, fontSize: 11, padding: '3px 6px' }}
                  placeholder="粘贴本地漫画文件夹路径（支持含「第01话/第02话」子目录的总文件夹，或单话文件夹）"
                  value={folderPath}
                  onChange={(e) => setFolderPath(e.target.value)}
                />
                <button
                  type="button"
                  className="btn btn-xs"
                  disabled={busy || !folderPath.trim()}
                  onClick={handlePreviewFolder}
                >
                  🔍 扫描预览
                </button>
              </div>
              {folderPreview && (
                <div className="muted" style={{ fontSize: 11, marginTop: 4 }}>
                  {folderPreview.ok
                    ? `✓ 共识别 ${folderPreview.chapters.length} 话 / ${folderPreview.totalPages} 页：${folderPreview.chapters
                        .slice(0, 8)
                        .map((c) => `${c.title}(${c.pageCount}P)`)
                        .join('、')}${folderPreview.chapters.length > 8 ? '…' : ''}`
                    : `⚠️ ${folderPreview.reason}`}
                </div>
              )}
            </div>
          ) : (
            <div
              onDragOver={(e) => {
                e.preventDefault();
                setDragActive(true);
              }}
              onDragLeave={() => setDragActive(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragActive(false);
                if (e.dataTransfer.files?.length) {
                  void handleImageFiles(e.dataTransfer.files);
                }
              }}
              style={{
                border: dragActive ? '2px dashed #d4a359' : '1px dashed rgba(255,255,255,0.2)',
                borderRadius: 6,
                padding: 8,
                textAlign: 'center',
                fontSize: 11,
              }}
            >
              <div className="row" style={{ gap: 6, marginBottom: 6 }}>
                <input
                  className="input"
                  style={{ width: 130, fontSize: 11, padding: '2px 6px' }}
                  placeholder="话数标题（如：第 1 话）"
                  value={chapterTitle}
                  onChange={(e) => setChapterTitle(e.target.value)}
                />
                <label className="btn btn-xs" style={{ cursor: 'pointer' }}>
                  + 选择单页原图（可多选）
                  <input
                    type="file"
                    accept=".png,.jpg,.jpeg,.webp,image/png,image/jpeg,image/webp"
                    multiple
                    hidden
                    onChange={(e) => {
                      if (e.target.files?.length) void handleImageFiles(e.target.files);
                      e.target.value = '';
                    }}
                  />
                </label>
              </div>
              <div className="muted">
                {uploadedPages.length > 0
                  ? `已就绪 ${uploadedPages.length} 页：${uploadedPages
                      .slice(0, 5)
                      .map((p) => p.name)
                      .join('、')}${uploadedPages.length > 5 ? '…' : ''}`
                  : '可将整话单页漫画原图直接拖入此处（自动按文件名自然排序）'}
              </div>
            </div>
          )}

          {/* 4. Action & Live Progress */}
          <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
            <span className="muted" style={{ fontSize: 11 }}>
              每话转写为【场景穿搭 + 原味台词 + 分镜动作白描 + 设定线索】并自动写入原著书架
            </span>
            {isRunning ? (
              <button type="button" className="btn btn-xs btn-danger" onClick={handleStopJob}>
                ⏹ 停止转写
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-xs btn-primary"
                disabled={
                  busy ||
                  (sourceMode === 'folder' ? !folderPath.trim() : uploadedPages.length === 0)
                }
                onClick={handleStartJob}
              >
                🚀 开始并发转写入书架
              </button>
            )}
          </div>

          {jobStatus && jobStatus.state !== 'idle' && (
            <div
              style={{
                padding: 6,
                borderRadius: 4,
                background: 'rgba(0,0,0,0.25)',
                fontSize: 11,
              }}
            >
              <div className="row" style={{ marginBottom: 4 }}>
                <strong>
                  状态：
                  {jobStatus.state === 'running'
                    ? `⏳ 运行中（当前：${jobStatus.currentChapterTitle || ''}）`
                    : jobStatus.state === 'done'
                      ? '✅ 已完成入库'
                      : jobStatus.state === 'stopped'
                        ? '⏹ 已手动停止'
                        : `❌ 出错：${jobStatus.error || ''}`}
                </strong>
                <span>
                  话数 {jobStatus.completedChapters}/{jobStatus.totalChapters} · 批次{' '}
                  {jobStatus.completedBatches}/{jobStatus.totalBatches} ({pct}%)
                </span>
              </div>
              {jobStatus.logs.length > 0 && (
                <div
                  style={{
                    maxHeight: 90,
                    overflowY: 'auto',
                    fontFamily: 'monospace',
                    fontSize: 10,
                    opacity: 0.88,
                  }}
                >
                  {jobStatus.logs.slice(-12).map((line, i) => (
                    <div key={i}>{line}</div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
