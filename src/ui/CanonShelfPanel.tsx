import React, { useEffect, useState } from 'react';
import type { App } from '@modelcontextprotocol/ext-apps';
import { callAppTool } from './app-rpc';
import { MangaIngestPanel } from './MangaIngestPanel';

export interface CanonChapterSummaryItem {
  index: number;
  title: string;
  charCount: number;
  detectedCharacters: string[];
  hasSummary: boolean;
}

export interface CanonVolumeSummaryItem {
  volumeId: string;
  volumeIndex: number;
  title: string;
  totalChars: number;
  chapterCount: number;
  volumeSummary: string;
  chapters: CanonChapterSummaryItem[];
}

export interface WorkStyleProfileData {
  essenceAndAppeal: string;
  povAndRhythm: string;
  motifsAndBlacklist: string;
  dialogueAndChemistry: string;
  canonicalExcerpts: string;
  updatedAt?: string;
}

export interface CanonSeriesSummaryItem {
  seriesId: string;
  title: string;
  styleProfile: WorkStyleProfileData | null;
  notesCount: number;
  volumes: CanonVolumeSummaryItem[];
}

interface CanonShelfPanelProps {
  app: App | null;
  windowConvId: string | null;
  canonSeries: CanonSeriesSummaryItem[];
  activeCardId: string | null;
  onRefreshBootstrap: () => Promise<void>;
  onStatusMsg: (msg: string) => void;
  onQuickPrompt?: (promptText: string) => void;
}

export function CanonShelfPanel({
  app,
  windowConvId,
  canonSeries,
  activeCardId,
  onRefreshBootstrap,
  onStatusMsg,
  onQuickPrompt,
}: CanonShelfPanelProps) {
  const [seriesTitle, setSeriesTitle] = useState('');
  const [selectedSeriesId, setSelectedSeriesId] = useState<string>(canonSeries[0]?.seriesId || '');
  const [uploading, setUploading] = useState(false);
  const [showStyleEditor, setShowStyleEditor] = useState(false);

  const [essence, setEssence] = useState('');
  const [rhythm, setRhythm] = useState('');
  const [motifs, setMotifs] = useState('');
  const [dialogue, setDialogue] = useState('');
  const [excerpts, setExcerpts] = useState('');
  const [savingStyle, setSavingStyle] = useState(false);
  const [scannedChars, setScannedChars] = useState<Array<{ name: string; mentions: number; chaptersCount: number }>>([]);
  const [selectedChars, setSelectedChars] = useState<string[]>([]);
  const [scanningChars, setScanningChars] = useState(false);

  const currentSeries = canonSeries.find((s) => s.seriesId === selectedSeriesId) ?? canonSeries[0] ?? null;

  useEffect(() => {
    if (!selectedSeriesId && canonSeries.length > 0) {
      setSelectedSeriesId(canonSeries[0].seriesId);
    } else if (selectedSeriesId && !canonSeries.some((s) => s.seriesId === selectedSeriesId)) {
      setSelectedSeriesId(canonSeries[0]?.seriesId || '');
    }
  }, [canonSeries, selectedSeriesId]);

  useEffect(() => {
    const sp = currentSeries?.styleProfile;
    setEssence(sp?.essenceAndAppeal ?? '');
    setRhythm(sp?.povAndRhythm ?? '');
    setMotifs(sp?.motifsAndBlacklist ?? '');
    setDialogue(sp?.dialogueAndChemistry ?? '');
    setExcerpts(sp?.canonicalExcerpts ?? '');
    setScannedChars([]);
    setSelectedChars([]);
  }, [currentSeries?.seriesId, currentSeries?.styleProfile?.updatedAt]);

  async function handleScanCharacters() {
    if (!app || !currentSeries) return;
    setScanningChars(true);
    try {
      const res = await callAppTool(app, 'story_app_canon_scan_characters', {
        seriesId: currentSeries.seriesId,
      });
      const sc = res?.structuredContent as
        | { candidates?: Array<{ name: string; mentions: number; chaptersCount: number }> }
        | undefined;
      const list = sc?.candidates ?? [];
      setScannedChars(list);
      setSelectedChars(list.slice(0, Math.min(2, list.length)).map((c) => c.name));
      onStatusMsg(
        list.length > 0
          ? `🔍 从《${currentSeries.title}》扫描到 ${list.length} 名高频出场人物`
          : '未自动检出高频角色名，可直接在下方工坊输入框指定角色名提取',
      );
    } finally {
      setScanningChars(false);
    }
  }

  async function uploadTextChunked(text: string): Promise<string | null> {
    if (!app) return null;
    const CHUNK_SIZE = 240_000;
    const totalChunks = Math.max(1, Math.ceil(text.length / CHUNK_SIZE));
    const uploadId = `canon_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    for (let i = 0; i < totalChunks; i++) {
      const slice = text.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE);
      const res = await callAppTool(app, 'story_app_upload_chunk', {
        uploadId,
        chunkIndex: i,
        totalChunks,
        data: slice,
      });
      if (res?.isError) return null;
    }
    return uploadId;
  }

  async function handleVolumeUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files ?? []);
    if (!app || files.length === 0) return;
    setUploading(true);
    try {
      const targetTitle =
        seriesTitle.trim() ||
        currentSeries?.title ||
        files[0].name.replace(/\.(txt|md)$/i, '').replace(/[第_\-\s]*[0-9一二三四五六七八九十]+[卷册部]?$/i, '') ||
        '原著底本';
      const targetId = seriesTitle.trim() ? undefined : currentSeries?.seriesId;

      let totalCh = 0;
      for (const file of files) {
        const raw = await file.text();
        const uploadId = await uploadTextChunked(raw);
        if (!uploadId) {
          onStatusMsg(`上传分片失败: ${file.name}`);
          continue;
        }
        const res = await callAppTool(app, 'story_app_canon_import_volume', {
          seriesTitle: targetTitle,
          ...(targetId ? { seriesId: targetId } : {}),
          volumeTitle: file.name.replace(/\.(txt|md)$/i, ''),
          fileName: file.name,
          uploadId,
          ...(windowConvId ? { conversationId: windowConvId } : {}),
        });
        const sc = res?.structuredContent as { importedSeriesId?: string; importedChapterCount?: number } | undefined;
        if (sc?.importedSeriesId) setSelectedSeriesId(sc.importedSeriesId);
        totalCh += sc?.importedChapterCount ?? 0;
      }
      setSeriesTitle('');
      await onRefreshBootstrap();
      onStatusMsg(`📚 已导入 ${files.length} 卷原著（自动切分 ${totalCh} 章，已完成人物出场扫描）`);
    } catch (err) {
      onStatusMsg(`导入原著失败: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setUploading(false);
      e.target.value = '';
    }
  }

  async function handleSaveStyle(syncToCard: boolean) {
    if (!app || !currentSeries) return;
    setSavingStyle(true);
    try {
      const res = await callAppTool(app, 'story_app_canon_save_style', {
        seriesId: currentSeries.seriesId,
        essenceAndAppeal: essence,
        povAndRhythm: rhythm,
        motifsAndBlacklist: motifs,
        dialogueAndChemistry: dialogue,
        canonicalExcerpts: excerpts,
        ...(syncToCard && activeCardId ? { syncToCardId: activeCardId } : {}),
        ...(windowConvId ? { conversationId: windowConvId } : {}),
      });
      if (!res?.isError) {
        await onRefreshBootstrap();
        onStatusMsg(
          syncToCard && activeCardId
            ? `🎨 已保存文风与作品特色卡，并同步写入当前角色卡内嵌世界书（depth=2 常驻）`
            : `🎨 已保存《${currentSeries.title}》文风与作品特色卡`,
        );
      }
    } finally {
      setSavingStyle(false);
    }
  }

  async function handleDelete(volumeId?: string) {
    if (!app || !currentSeries) return;
    await callAppTool(app, 'story_app_canon_delete', {
      seriesId: currentSeries.seriesId,
      ...(volumeId ? { volumeId } : {}),
      ...(windowConvId ? { conversationId: windowConvId } : {}),
    });
    await onRefreshBootstrap();
    onStatusMsg(volumeId ? '已删除该卷原著' : `已删除书架《${currentSeries.title}》`);
  }

  return (
    <div className="card-box">
      <div className="row" style={{ marginBottom: 6, flexWrap: 'wrap', gap: 6 }}>
        <strong>📖 原著多本书架 & 🎨 作品神髓/文风模块（工坊与小说推演共用）</strong>
        <div style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
          <input
            className="input"
            style={{ width: 130, fontSize: 11, padding: '2px 6px' }}
            placeholder={currentSeries ? `追加至《${currentSeries.title}》或填新书名` : '输入新书架名（可选）'}
            value={seriesTitle}
            onChange={(e) => setSeriesTitle(e.target.value)}
          />
          <label className="btn btn-xs btn-primary" style={{ cursor: 'pointer' }}>
            {uploading ? '切章导入中…' : '+ 导入原著 TXT/MD（可多选多卷）'}
            <input
              type="file"
              accept=".txt,.md,text/plain,text/markdown"
              multiple
              hidden
              disabled={uploading}
              onChange={handleVolumeUpload}
            />
          </label>
        </div>
      </div>

      {canonSeries.length === 0 ? (
        <div className="muted" style={{ fontSize: 11 }}>
          尚未导入原著底本。支持一次多选上传多卷 TXT/MD（本地 0 Token 毫秒级自动分章 + 扫描每章出场人物，供工坊考据与小说推演三明治视窗共用）。
        </div>
      ) : (
        <>
          <div className="row" style={{ gap: 6, marginBottom: 6, flexWrap: 'wrap' }}>
            <select
              className="input"
              style={{ flex: 1, minWidth: 150, fontSize: 11, padding: '3px 6px' }}
              value={currentSeries?.seriesId || ''}
              onChange={(e) => setSelectedSeriesId(e.target.value)}
            >
              {canonSeries.map((cs) => (
                <option key={cs.seriesId} value={cs.seriesId}>
                  《{cs.title}》 · {cs.volumes.length}卷 / {cs.volumes.reduce((n, v) => n + v.chapterCount, 0)}章
                  {cs.styleProfile ? ' · 🎨已配文风' : ''}
                </option>
              ))}
            </select>

            {currentSeries && onQuickPrompt && (
              <>
                <button
                  type="button"
                  className="btn btn-xs"
                  disabled={scanningChars}
                  onClick={handleScanCharacters}
                  title="0 Token 扫描全书高频人物名录，勾选后一键提取六模块角色卡与世界书"
                >
                  {scanningChars ? '扫描中…' : '🔍 扫描人物建卡'}
                </button>
                <button
                  type="button"
                  className="btn btn-xs"
                  onClick={() =>
                    onQuickPrompt(
                      `请调用 canon_read 抽样精读原著书架《${currentSeries.title}》（seriesId="${currentSeries.seriesId}"）的代表性章节，提炼五维【作品神髓与文风特色】（作品神髓与趣味锚点、叙事运镜与节奏指纹、专属风物与违和词黑名单、对白质地与群像张力、2~3段原著黄金样段），调用 canon_save_summary(seriesId="${currentSeries.seriesId}", styleProfile={...}) 存入书架，同时生成写入当前目标世界书的 stagedPatch！`,
                    )
                  }
                  title="让隔离工坊写手自动抽样阅读原著并提炼五维文风卡"
                >
                  ✨ 提炼文风卡
                </button>
              </>
            )}

            <button
              type="button"
              className="btn btn-xs"
              onClick={() => setShowStyleEditor((v) => !v)}
            >
              🎨 {showStyleEditor ? '收起文风模块' : '编辑文风/作品特色'}
            </button>

            <button
              type="button"
              className="btn btn-xs btn-danger"
              onClick={() => handleDelete()}
              title="删除整部书架"
            >
              删书架
            </button>
          </div>

          {currentSeries && (
            <div style={{ fontSize: 11, maxHeight: 96, overflowY: 'auto', marginBottom: showStyleEditor ? 8 : 0 }}>
              {currentSeries.volumes.map((v) => (
                <div
                  key={v.volumeId}
                  className="row"
                  style={{ padding: '2px 4px', borderBottom: '1px solid rgba(255,255,255,0.05)' }}
                >
                  <span>
                    第 {v.volumeIndex + 1} 卷 · <strong>{v.title}</strong>（{v.chapterCount} 章 · {(v.totalChars / 10000).toFixed(1)} 万字）
                  </span>
                  <button
                    type="button"
                    className="btn btn-xs"
                    style={{ fontSize: 10, padding: '0 5px' }}
                    onClick={() => handleDelete(v.volumeId)}
                  >
                    移除本卷
                  </button>
                </div>
              ))}
            </div>
          )}

          {currentSeries && scannedChars.length > 0 && onQuickPrompt && (
            <div
              style={{
                padding: '6px 8px',
                marginBottom: 8,
                borderRadius: 6,
                background: 'rgba(212, 163, 89, 0.1)',
                border: '1px solid rgba(212, 163, 89, 0.35)',
                fontSize: 11,
              }}
            >
              <div className="row" style={{ marginBottom: 4 }}>
                <strong>🎭 勾选要从《{currentSeries.title}》提取建卡的角色（自动合并别名）：</strong>
                <button
                  type="button"
                  className="btn btn-xs"
                  onClick={() => setScannedChars([])}
                >
                  收起
                </button>
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginBottom: 6 }}>
                {scannedChars.map((c) => {
                  const checked = selectedChars.includes(c.name);
                  return (
                    <button
                      key={c.name}
                      type="button"
                      className={`btn btn-xs ${checked ? 'btn-primary' : ''}`}
                      onClick={() =>
                        setSelectedChars((prev) =>
                          prev.includes(c.name) ? prev.filter((x) => x !== c.name) : [...prev, c.name],
                        )
                      }
                      style={{ fontSize: 11 }}
                    >
                      {checked ? '✓ ' : ''}
                      {c.name} ({c.chaptersCount}章)
                    </button>
                  );
                })}
              </div>
              <div className="row" style={{ justifyContent: 'flex-end', gap: 6 }}>
                <button
                  type="button"
                  className="btn btn-xs btn-primary"
                  disabled={selectedChars.length === 0}
                  onClick={() => {
                    const names = selectedChars.join('、');
                    onQuickPrompt(
                      `请调用 canon_read(seriesId="${currentSeries.seriesId}", mode="search") 跨卷检索《${currentSeries.title}》中角色【${names}】的出场段落、别名称呼、原味台词、衣着习惯与关键因果事件（自动将同一角色的姓氏/名字/外号合并为同一套绿灯触发词 keys，严禁使用单字或日常噪音词！）：\n1. 按「明月秋青六模块立体拆条规范」为【${names}】构建高密度内嵌/目标世界书词条（①人设 ②纯台词语料[depth=1] ③缺点与独立人格 ④爱好与衣柜 ⑤双轨NSFW档案与语料[绿灯按需触发：含正常恋人态+非恋人态界限拉扯与余震] ⑥演绎指导），并补齐核心世界观/时间线词条；\n2. 若目标为角色卡，同步完善角色卡核心字段与 1 个忠实原著味的高张力开场白 #0；\n3. 全程执行绝对零度去八股与确定值原则，通过 forge_commit_reply 一并提交 stagedPatch！`,
                    );
                    onStatusMsg('已生成原著角色提取指令，确认下方目标卡后点击「🚀 发送至隔离写卡工坊」即可');
                  }}
                >
                  ✨ 生成所选角色（{selectedChars.length}人）六模块建卡指令
                </button>
              </div>
            </div>
          )}

          {currentSeries && showStyleEditor && (
            <div
              style={{
                borderTop: '1px solid var(--ink-border)',
                paddingTop: 8,
                display: 'flex',
                flexDirection: 'column',
                gap: 6,
              }}
            >
              <div className="muted" style={{ fontSize: 11 }}>
                五维【作品神髓与文风特色】模块：在小说推演模式中自动挂载，也可一键同步写入当前角色卡内嵌世界书供日常 `/rp` 使用。
              </div>
              <textarea
                className="textarea"
                style={{ minHeight: 46, fontSize: 11 }}
                placeholder="① 作品神髓与趣味锚点（这部作品好看在哪？核心反差、冲突来源与独特味道）"
                value={essence}
                onChange={(e) => setEssence(e.target.value)}
              />
              <textarea
                className="textarea"
                style={{ minHeight: 46, fontSize: 11 }}
                placeholder="② 叙事运镜与节奏指纹（视角切换、段落呼吸感、长短句比例、留白或浓墨）"
                value={rhythm}
                onChange={(e) => setRhythm(e.target.value)}
              />
              <textarea
                className="textarea"
                style={{ minHeight: 46, fontSize: 11 }}
                placeholder="③ 专属风物意象与违和词黑名单（标志性器物/感官细节 + 严禁出戏的网文词/现代词）"
                value={motifs}
                onChange={(e) => setMotifs(e.target.value)}
              />
              <textarea
                className="textarea"
                style={{ minHeight: 46, fontSize: 11 }}
                placeholder="④ 对白质地与群像张力（人物说话潜台词密度、吐槽/机锋节奏、同场化学反应）"
                value={dialogue}
                onChange={(e) => setDialogue(e.target.value)}
              />
              <textarea
                className="textarea"
                style={{ minHeight: 64, fontSize: 11 }}
                placeholder="⑤ 原著黄金样段（粘贴 2~3 段 150~250 字原著代表性片段用于笔触定调）"
                value={excerpts}
                onChange={(e) => setExcerpts(e.target.value)}
              />
              <div className="row" style={{ justifyContent: 'flex-end', gap: 6 }}>
                <button
                  type="button"
                  className="btn btn-xs"
                  disabled={savingStyle}
                  onClick={() => handleSaveStyle(false)}
                >
                  💾 仅保存至书架
                </button>
                {activeCardId && (
                  <button
                    type="button"
                    className="btn btn-xs btn-primary"
                    disabled={savingStyle}
                    onClick={() => handleSaveStyle(true)}
                  >
                    💾 保存并同步至当前角色卡世界书
                  </button>
                )}
              </div>
            </div>
          )}
        </>
      )}

      <MangaIngestPanel
        app={app}
        defaultSeriesId={currentSeries?.seriesId}
        defaultSeriesTitle={currentSeries?.title}
        onRefreshBootstrap={onRefreshBootstrap}
        onStatusMsg={onStatusMsg}
      />
    </div>
  );
}
