import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { CanonShelfStore } from '../core/canon-shelf.js';
import type { TavernStorage } from '../core/storage.js';
import {
  resolveMangaIngestConfig,
  type MangaIngestJobStatus,
} from '../core/types.js';
import { extractAssistantTextFromProxyBody } from './background-api-utils.js';
import { proxyChatApi } from './external-api-proxy.js';

const IMAGE_EXT_RE = /\.(png|jpe?g|webp)$/i;
const naturalCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

const TINY_TEST_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

export interface MangaChapterSource {
  chapterTitle: string;
  pages: Array<{
    name: string;
    filePath?: string;
    dataUrl?: string;
  }>;
}

export interface MangaFolderPreview {
  ok: boolean;
  reason?: string;
  chapters: Array<{ title: string; pageCount: number }>;
  totalPages: number;
}

let activeJobStatus: MangaIngestJobStatus = {
  jobId: '',
  state: 'idle',
  seriesTitle: '',
  totalChapters: 0,
  completedChapters: 0,
  totalBatches: 0,
  completedBatches: 0,
  logs: [],
  startedAt: 0,
  updatedAt: 0,
};

let activeAbortController: AbortController | null = null;

function pushJobLog(line: string): void {
  const stamped = `[${new Date().toLocaleTimeString()}] ${line}`;
  activeJobStatus = {
    ...activeJobStatus,
    logs: [...activeJobStatus.logs.slice(-39), stamped],
    updatedAt: Date.now(),
  };
}

export function getMangaIngestJobStatus(): MangaIngestJobStatus {
  return activeJobStatus;
}

export function stopMangaIngestJob(): MangaIngestJobStatus {
  if (activeAbortController && activeJobStatus.state === 'running') {
    activeAbortController.abort();
    activeAbortController = null;
    activeJobStatus = {
      ...activeJobStatus,
      state: 'stopped',
      updatedAt: Date.now(),
    };
    pushJobLog('⏹ 已收到用户停止指令，正在中止后续批次…');
  }
  return activeJobStatus;
}

function guessMimeFromExt(filename: string): string {
  const lower = filename.toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.webp')) return 'image/webp';
  return 'image/jpeg';
}

function readPageAsDataUrl(page: { name: string; filePath?: string; dataUrl?: string }): string {
  if (page.dataUrl && page.dataUrl.startsWith('data:image/')) {
    return page.dataUrl;
  }
  if (!page.filePath || !fs.existsSync(page.filePath)) {
    throw new Error(`找不到漫画图片文件: ${page.filePath || page.name}`);
  }
  const buf = fs.readFileSync(page.filePath);
  const mime = guessMimeFromExt(page.filePath);
  return `data:${mime};base64,${buf.toString('base64')}`;
}

export function scanMangaFolderChapters(
  folderPath: string,
  fallbackChapterTitle?: string,
): { preview: MangaFolderPreview; chapters: MangaChapterSource[] } {
  const cleanPath = folderPath.trim().replace(/^["']|["']$/g, '');
  if (!cleanPath || !fs.existsSync(cleanPath)) {
    return {
      preview: { ok: false, reason: `目录不存在：${cleanPath || '(空)'}`, chapters: [], totalPages: 0 },
      chapters: [],
    };
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(cleanPath);
  } catch (err) {
    return {
      preview: { ok: false, reason: `无法读取目录：${String(err)}`, chapters: [], totalPages: 0 },
      chapters: [],
    };
  }
  if (!stat.isDirectory()) {
    return {
      preview: { ok: false, reason: `该路径不是文件夹：${cleanPath}`, chapters: [], totalPages: 0 },
      chapters: [],
    };
  }

  const entries = fs.readdirSync(cleanPath, { withFileTypes: true });
  const subDirs = entries
    .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
    .sort((a, b) => naturalCollator.compare(a.name, b.name));

  const chapters: MangaChapterSource[] = [];
  for (const sub of subDirs) {
    const subFull = path.join(cleanPath, sub.name);
    const imgs = fs
      .readdirSync(subFull, { withFileTypes: true })
      .filter((f) => f.isFile() && IMAGE_EXT_RE.test(f.name))
      .sort((a, b) => naturalCollator.compare(a.name, b.name));
    if (imgs.length > 0) {
      chapters.push({
        chapterTitle: sub.name,
        pages: imgs.map((f) => ({ name: f.name, filePath: path.join(subFull, f.name) })),
      });
    }
  }

  // Also check top-level images if no chapter subdirectories contained images
  if (chapters.length === 0) {
    const directImgs = entries
      .filter((f) => f.isFile() && IMAGE_EXT_RE.test(f.name))
      .sort((a, b) => naturalCollator.compare(a.name, b.name));
    if (directImgs.length > 0) {
      chapters.push({
        chapterTitle: fallbackChapterTitle?.trim() || path.basename(cleanPath) || '第 1 话',
        pages: directImgs.map((f) => ({ name: f.name, filePath: path.join(cleanPath, f.name) })),
      });
    }
  }

  if (chapters.length === 0) {
    return {
      preview: {
        ok: false,
        reason: '未在该目录（或一级子目录）下找到 .png / .jpg / .webp 漫画图片',
        chapters: [],
        totalPages: 0,
      },
      chapters: [],
    };
  }

  const totalPages = chapters.reduce((acc, c) => acc + c.pages.length, 0);
  return {
    preview: {
      ok: true,
      chapters: chapters.map((c) => ({ title: c.chapterTitle, pageCount: c.pages.length })),
      totalPages,
    },
    chapters,
  };
}

export async function fetchMangaVisionModels(
  storage: TavernStorage,
  overrideUrl?: string,
  overrideApiKey?: string,
): Promise<{ ok: boolean; models: string[]; error?: string }> {
  const cfg = resolveMangaIngestConfig(storage.getConfig().mangaIngest);
  const secrets = storage.getMangaSecrets();
  const url = (overrideUrl ?? cfg.apiBaseUrl).trim();
  const apiKey = (overrideApiKey ?? secrets.apiKey ?? '').trim();
  if (!url) {
    return { ok: false, models: [], error: '请先填写多模态 API 地址（如 https://codex.ximuai.com/v1）' };
  }
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 15_000);
  try {
    const res = await proxyChatApi({ mode: 'models_get', url, apiKey }, true, ac.signal);
    const sc = res.structuredContent as { status: number; body: Record<string, unknown> };
    if (sc.status < 200 || sc.status >= 300) {
      const msg =
        (sc.body?.error as { message?: string } | undefined)?.message || `HTTP ${sc.status}`;
      return { ok: false, models: [], error: msg };
    }
    const list = Array.isArray(sc.body?.data) ? (sc.body.data as Array<Record<string, unknown>>) : [];
    const models = list
      .map((m) => String(m.id ?? '').trim())
      .filter(Boolean);
    return { ok: true, models };
  } catch (err) {
    return { ok: false, models: [], error: err instanceof Error ? err.message : String(err) };
  } finally {
    clearTimeout(timer);
  }
}

export async function testMangaVisionEndpoint(
  storage: TavernStorage,
  opts?: { apiBaseUrl?: string; apiKey?: string; model?: string },
): Promise<{ ok: boolean; detail: string }> {
  const cfg = resolveMangaIngestConfig(storage.getConfig().mangaIngest);
  const secrets = storage.getMangaSecrets();
  const url = (opts?.apiBaseUrl ?? cfg.apiBaseUrl).trim();
  const apiKey = (opts?.apiKey ?? secrets.apiKey ?? '').trim();
  const model = (opts?.model ?? cfg.model).trim();
  if (!url || !model) {
    return { ok: false, detail: '请填写完整的 API 地址与多模态模型名（如 glm-5.3-flash）' };
  }

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 25_000);
  try {
    const res = await proxyChatApi(
      {
        mode: 'generate',
        url,
        apiKey,
        payload: {
          model,
          temperature: 0.1,
          max_tokens: 64,
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: '这是一次多模态连通性测试。请仅回复“视觉通道就绪”六个字。' },
                { type: 'image_url', image_url: { url: TINY_TEST_PNG_DATA_URL } },
              ],
            },
          ],
        },
      },
      true,
      ac.signal,
    );
    const sc = res.structuredContent as { status: number; body: unknown };
    if (sc.status < 200 || sc.status >= 300) {
      const errMsg =
        ((sc.body as Record<string, unknown>)?.error as { message?: string } | undefined)?.message ||
        `HTTP ${sc.status}`;
      return { ok: false, detail: `接口报错 (${sc.status}): ${errMsg}` };
    }
    const reply = extractAssistantTextFromProxyBody(sc.body).trim();
    return {
      ok: true,
      detail: `✅ 多模态连通成功（模型: ${model}）→ ${reply.slice(0, 60) || 'OK'}`,
    };
  } catch (err) {
    return { ok: false, detail: `请求异常: ${err instanceof Error ? err.message : String(err)}` };
  } finally {
    clearTimeout(timer);
  }
}

function buildMangaBatchPrompt(params: {
  seriesTitle: string;
  chapterTitle: string;
  startPage: number;
  endPage: number;
  visualRoster?: string;
  bilingualDialogue?: boolean;
}): string {
  const rosterBlock = params.visualRoster?.trim()
    ? `\n【👁️ 出场人物外貌认脸锚点（说话人归属最高准则，严禁认混角色！）】\n${params.visualRoster.trim()}\n`
    : '';
  const dialogueRule = params.bilingualDialogue
    ? '2. **逐句台词（日中双语声线保留）**：按日漫阅读顺序（先右后左、先上后下）抄录全部气泡台词与框外手写吐槽小字，格式为 `**说话人**（对谁/语气）：「中文译文」（原文：日文原句）`；注意标注人称（私/あたし/君/アンタ等）与敬语/平语切换。'
    : '2. **逐句台词（原味声线）**：按漫画阅读顺序（日漫先右后左、先上后下）完整抄录气泡台词与框外手写小字吐槽，格式为 `**说话人**（对谁/情绪）：「台词内容」`，忠实保留口癖、停顿与潜台词。';

  return [
    `你是专业的漫画原作考据与角色制卡场记员。正在精读《${params.seriesTitle}》· ${params.chapterTitle} 的第 ${params.startPage}~${params.endPage} 页（共 ${params.endPage - params.startPage + 1} 张按顺序排列的单页原图）。`,
    rosterBlock,
    '请严格按页码顺序输出结构化 Markdown 场记剧本（用于后续导入原著书架提取角色卡与世界书），每页必须包含以下四项：',
    '1. **场景与穿搭细节**：具体地点、时间氛围、在场人物当前的服装/配饰/姿态细节（供提取角色「衣柜模块」）。',
    dialogueRule,
    '3. **分镜动作与神态白描**：客观白描画出的真实小动作、视线躲闪、肢体距离变化与无台词分镜留白（拒绝“心湖泛起涟漪/嘴角勾起”等小说八股词！）。',
    '4. **设定与关系线索**：本页体现的人物性格侧面、软肋/执念、关系张力或新出现的专有名词/伏笔。',
    '',
    '铁律：100% 忠实画面与文字，绝不脑补未画出的剧情；实在看不清的极小字标注 `[字迹模糊]`；若某角色未能从认脸表确认姓名，用具象外貌特征指代（如 `短发虎牙女生`），严禁乱套名字。',
  ]
    .filter(Boolean)
    .join('\n');
}

async function runSingleVisionBatch(params: {
  url: string;
  apiKey: string;
  model: string;
  temperature: number;
  maxTokens: number;
  prompt: string;
  pages: Array<{ name: string; filePath?: string; dataUrl?: string }>;
  signal: AbortSignal;
}): Promise<string> {
  const contentBlocks: Array<Record<string, unknown>> = [{ type: 'text', text: params.prompt }];
  for (const p of params.pages) {
    const dataUrl = readPageAsDataUrl(p);
    contentBlocks.push({
      type: 'image_url',
      image_url: { url: dataUrl },
    });
  }

  let lastErr = '';
  for (let attempt = 1; attempt <= 2; attempt++) {
    if (params.signal.aborted) throw new Error('已取消');
    const batchAc = new AbortController();
    const onAbort = () => batchAc.abort();
    params.signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => batchAc.abort(), 120_000);
    try {
      const res = await proxyChatApi(
        {
          mode: 'generate',
          url: params.url,
          apiKey: params.apiKey,
          payload: {
            model: params.model,
            temperature: params.temperature,
            max_tokens: params.maxTokens,
            messages: [{ role: 'user', content: contentBlocks }],
          },
        },
        true,
        batchAc.signal,
      );
      const sc = res.structuredContent as { status: number; body: unknown };
      if (sc.status >= 200 && sc.status < 300) {
        const text = extractAssistantTextFromProxyBody(sc.body).trim();
        if (text) return text;
        lastErr = '模型返回内容为空';
      } else {
        lastErr =
          ((sc.body as Record<string, unknown>)?.error as { message?: string } | undefined)?.message ||
          `HTTP ${sc.status}`;
      }
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
    } finally {
      clearTimeout(timer);
      params.signal.removeEventListener('abort', onAbort);
    }
  }
  throw new Error(lastErr || '多模态批次请求失败');
}

export function startMangaIngestJob(
  storage: TavernStorage,
  params: {
    seriesId?: string;
    seriesTitle: string;
    volumeTitle?: string;
    visualRoster?: string;
    chapters: MangaChapterSource[];
  },
): { ok: boolean; reason?: string; status: MangaIngestJobStatus } {
  if (activeJobStatus.state === 'running') {
    return { ok: false, reason: '已有正在运行的漫画转写任务，请等待完成或先点击停止', status: activeJobStatus };
  }
  const cfg = resolveMangaIngestConfig(storage.getConfig().mangaIngest);
  const secrets = storage.getMangaSecrets();
  const url = cfg.apiBaseUrl.trim();
  const apiKey = (secrets.apiKey ?? '').trim();
  const model = cfg.model.trim();

  if (!url || !model) {
    return {
      ok: false,
      reason: '请先在漫画入书架面板中配置自定义多模态 API 地址与模型名（如 glm-5.3-flash）',
      status: activeJobStatus,
    };
  }
  if (params.chapters.length === 0) {
    return { ok: false, reason: '没有可处理的漫画话数/图片', status: activeJobStatus };
  }

  const batchSize = cfg.batchSize;
  const concurrency = cfg.concurrency;
  const totalBatches = params.chapters.reduce(
    (sum, ch) => sum + Math.max(1, Math.ceil(ch.pages.length / batchSize)),
    0,
  );
  const jobId = `manga_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`;
  const ac = new AbortController();
  activeAbortController = ac;

  activeJobStatus = {
    jobId,
    state: 'running',
    seriesId: params.seriesId,
    seriesTitle: params.seriesTitle.trim() || '漫画原著',
    totalChapters: params.chapters.length,
    completedChapters: 0,
    currentChapterTitle: params.chapters[0]?.chapterTitle,
    totalBatches,
    completedBatches: 0,
    logs: [],
    startedAt: Date.now(),
    updatedAt: Date.now(),
  };
  pushJobLog(
    `🚀 开始转写《${activeJobStatus.seriesTitle}》：共 ${params.chapters.length} 话 / ${totalBatches} 批（模型=${model}，每批 ${batchSize} 页，并发 ${concurrency}）`,
  );

  // Extract known character names from `visualRoster` (e.g. `特征=名字` or `名字：特征`)
  const rosterNames: string[] = [];
  for (const line of (params.visualRoster ?? '').split(/\r?\n/)) {
    const eqIdx = line.indexOf('=');
    const colonIdx = line.search(/[：:]/);
    if (eqIdx > 0) {
      const rhs = line.slice(eqIdx + 1).trim();
      if (rhs && rhs.length <= 16) rosterNames.push(rhs);
    } else if (colonIdx > 0) {
      const lhs = line.slice(0, colonIdx).trim().replace(/^[-*•\d.\s]+/, '');
      if (lhs && lhs.length <= 16) rosterNames.push(lhs);
    }
  }

  // Launch background async pipeline
  void (async () => {
    const canonShelf = new CanonShelfStore(storage.rootDir);
    const chapterMarkdowns: string[] = [];
    try {
      for (let cIdx = 0; cIdx < params.chapters.length; cIdx++) {
        if (ac.signal.aborted) break;
        const ch = params.chapters[cIdx];
        activeJobStatus = {
          ...activeJobStatus,
          currentChapterTitle: ch.chapterTitle,
          updatedAt: Date.now(),
        };
        pushJobLog(`📖 正在精读 ${ch.chapterTitle}（共 ${ch.pages.length} 页）…`);

        const pageBatches: Array<{ batchIndex: number; startPage: number; endPage: number; pages: typeof ch.pages }> = [];
        for (let i = 0; i < ch.pages.length; i += batchSize) {
          const slice = ch.pages.slice(i, i + batchSize);
          pageBatches.push({
            batchIndex: pageBatches.length,
            startPage: i + 1,
            endPage: i + slice.length,
            pages: slice,
          });
        }

        const batchResults = new Array<string>(pageBatches.length);
        let cursor = 0;
        const worker = async () => {
          while (cursor < pageBatches.length && !ac.signal.aborted) {
            const myIdx = cursor++;
            const b = pageBatches[myIdx];
            const prompt = buildMangaBatchPrompt({
              seriesTitle: activeJobStatus.seriesTitle,
              chapterTitle: ch.chapterTitle,
              startPage: b.startPage,
              endPage: b.endPage,
              visualRoster: params.visualRoster,
              bilingualDialogue: cfg.bilingualDialogue,
            });
            const out = await runSingleVisionBatch({
              url,
              apiKey,
              model,
              temperature: cfg.temperature ?? 0.2,
              maxTokens: cfg.maxTokens ?? 4096,
              prompt,
              pages: b.pages,
              signal: ac.signal,
            });
            batchResults[myIdx] = `### 第 ${b.startPage}~${b.endPage} 页\n\n${out}`;
            activeJobStatus = {
              ...activeJobStatus,
              completedBatches: activeJobStatus.completedBatches + 1,
              updatedAt: Date.now(),
            };
            pushJobLog(`✓ 完成 ${ch.chapterTitle} 第 ${b.startPage}~${b.endPage} 页`);
          }
        };

        await Promise.all(
          Array.from({ length: Math.min(concurrency, pageBatches.length) }, () => worker()),
        );

        if (ac.signal.aborted) break;
        const chHeading = /^第\s*[0-9一二三四五六七八九十百千]+\s*[话章回卷]/.test(ch.chapterTitle)
          ? ch.chapterTitle
          : `第 ${cIdx + 1} 话 ${ch.chapterTitle}`;
        chapterMarkdowns.push(`${chHeading}\n\n${batchResults.join('\n\n')}`);
        activeJobStatus = {
          ...activeJobStatus,
          completedChapters: activeJobStatus.completedChapters + 1,
          updatedAt: Date.now(),
        };
      }

      if (chapterMarkdowns.length > 0) {
        const volTitle =
          params.volumeTitle?.trim() ||
          (params.chapters.length === 1
            ? `漫画场记 · ${params.chapters[0].chapterTitle}`
            : `漫画场记（共 ${chapterMarkdowns.length} 话）`);
        const saved = canonShelf.addVolume({
          seriesId: params.seriesId,
          seriesTitle: activeJobStatus.seriesTitle,
          volumeTitle: volTitle,
          fileName: `${volTitle}.md`,
          rawText: chapterMarkdowns.join('\n\n\n'),
          knownCharacterNames: rosterNames,
        });
        activeJobStatus = {
          ...activeJobStatus,
          seriesId: saved.series.seriesId,
          state: ac.signal.aborted ? 'stopped' : 'done',
          updatedAt: Date.now(),
        };
        pushJobLog(
          `🎉 已将 ${chapterMarkdowns.length} 话结构化场记写入书架《${saved.series.title}》→「${saved.volume.title}」（共 ${saved.volume.totalChars} 字）！`,
        );
      } else if (ac.signal.aborted) {
        activeJobStatus = { ...activeJobStatus, state: 'stopped', updatedAt: Date.now() };
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // Save any already-completed chapters before marking error so progress is never lost!
      if (chapterMarkdowns.length > 0) {
        try {
          const saved = canonShelf.addVolume({
            seriesId: params.seriesId,
            seriesTitle: activeJobStatus.seriesTitle,
            volumeTitle: `漫画场记（已完成前 ${chapterMarkdowns.length} 话）`,
            fileName: 'manga_partial.md',
            rawText: chapterMarkdowns.join('\n\n\n'),
            knownCharacterNames: rosterNames,
          });
          pushJobLog(`💾 已自动抢救保存前 ${chapterMarkdowns.length} 话至《${saved.series.title}》`);
        } catch {
          // ignore
        }
      }
      activeJobStatus = {
        ...activeJobStatus,
        state: ac.signal.aborted ? 'stopped' : 'error',
        error: msg,
        updatedAt: Date.now(),
      };
      pushJobLog(`❌ 转写中止: ${msg}`);
    } finally {
      if (activeAbortController === ac) {
        activeAbortController = null;
      }
    }
  })();

  return { ok: true, status: activeJobStatus };
}

export interface ScannedCharacterCandidate {
  name: string;
  mentions: number;
  chaptersCount: number;
}

const SPEAKER_STOPWORDS = new Set([
  '但是',
  '可是',
  '不过',
  '然后',
  '所以',
  '因为',
  '如果',
  '虽然',
  '这时候',
  '此时',
  '突然',
  '忽然',
  '随后',
  '接着',
  '众人',
  '大家',
  '两人',
  '少女',
  '少年',
  '男人',
  '女人',
  '女孩',
  '男孩',
  '声音',
  '旁白',
  '场景',
  '分镜',
  '画面',
  '设定',
  '自己',
  '我们',
  '他们',
  '她们',
  '你们',
]);

/**
 * Zero-token fast character candidate scanner across all volumes of a Canon Shelf series.
 * Combines stored `detectedCharacters`, manga transcript `**说话人**` tags, and novel dialogue speaker patterns.
 */
export function scanCanonSeriesCharacters(
  canonShelf: CanonShelfStore,
  seriesId: string,
): ScannedCharacterCandidate[] {
  const series = canonShelf.getSeries(seriesId);
  if (!series) return [];

  const counts = new Map<string, { mentions: number; chapters: Set<string> }>();
  const bump = (rawName: string, chKey: string, weight = 1) => {
    const clean = rawName
      .trim()
      .replace(/^[【「『（(\[*]+|[】」』）)\]*]+$/g, '')
      .trim();
    if (clean.length < 2 || clean.length > 10) return;
    if (SPEAKER_STOPWORDS.has(clean)) return;
    if (/^[0-9第话章页卷\s]+$/.test(clean)) return;
    const cur = counts.get(clean) ?? { mentions: 0, chapters: new Set<string>() };
    cur.mentions += weight;
    cur.chapters.add(chKey);
    counts.set(clean, cur);
  };

  for (const vol of series.volumes) {
    for (const ch of vol.chapters) {
      const chKey = `${vol.volumeId}#${ch.index}`;
      for (const det of ch.detectedCharacters ?? []) {
        bump(det, chKey, 5);
      }
      const slice = canonShelf.readChapterText(seriesId, vol.volumeId, ch.index);
      if (!slice?.text) continue;
      // 1. Manga transcript speaker tags: `**角色名**（...）：「` or `**角色名**：「`
      const mangaSpeakerRe = /\*\*([^*\n]{2,10})\*\*\s*(?:[（(][^）)\n]{0,20}[）)])?\s*[：:]\s*[「“"]/g;
      let m: RegExpExecArray | null;
      while ((m = mangaSpeakerRe.exec(slice.text)) !== null) {
        bump(m[1], chKey, 3);
      }
      // 2. Novel dialogue attribution: `XX说道` / `XX轻声问` / `XX冷冷地说`
      const novelSpeakerRe = /(?:^|[，。！？\n\s])([\u4e00-\u9fa5·]{2,5})(?:轻声|低声|冷冷地|笑着|连忙|突然|平静地|微微一笑|皱眉)?(?:说道|问道|喊道|答道|低语道|开口道|反问道)[：:，,“「]/g;
      while ((m = novelSpeakerRe.exec(slice.text)) !== null) {
        bump(m[1], chKey, 2);
      }
    }
  }

  return Array.from(counts.entries())
    .map(([name, info]) => ({
      name,
      mentions: info.mentions,
      chaptersCount: info.chapters.size,
    }))
    .filter((item) => item.mentions >= 3)
    .sort((a, b) => b.mentions - a.mentions)
    .slice(0, 36);
}
