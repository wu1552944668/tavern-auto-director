import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { renameWithRetry } from './storage.js';

export interface CanonChapterMeta {
  index: number; // 0-based within volume
  title: string;
  charCount: number;
  startOffset: number;
  endOffset: number;
  /** Auto-detected character names appearing in this chapter */
  detectedCharacters: string[];
  /** Optional AI-distilled or user-written chapter summary cached for fast Sandwich Window recall */
  summary?: string;
}

export interface CanonVolumeMeta {
  volumeId: string;
  volumeIndex: number; // 0-based order in series
  title: string;
  fileName: string;
  totalChars: number;
  chapterCount: number;
  chapters: CanonChapterMeta[];
  /** Optional volume-level macro arc summary */
  volumeSummary?: string;
  importedAt: string;
}

export interface WorkStyleProfile {
  /** ① 作品神髓与趣味锚点 */
  essenceAndAppeal: string;
  /** ② 叙事镜头与节奏指纹 */
  povAndRhythm: string;
  /** ③ 专属风物、高频意象与违和词黑名单 */
  motifsAndBlacklist: string;
  /** ④ 对白质地与群像化学反应 */
  dialogueAndChemistry: string;
  /** ⑤ 原著黄金样段（2~3段代表性原文节选） */
  canonicalExcerpts: string;
  updatedAt: string;
}

export interface CanonResearchNote {
  id: string;
  topic: string;
  content: string;
  sourceRefs: string[];
  updatedAt: string;
}

export interface CanonSeries {
  seriesId: string;
  title: string;
  volumes: CanonVolumeMeta[];
  styleProfile?: WorkStyleProfile;
  notes: CanonResearchNote[];
  createdAt: string;
  updatedAt: string;
}

export interface CanonSearchHit {
  volumeId: string;
  volumeIndex: number;
  volumeTitle: string;
  chapterIndex: number;
  chapterTitle: string;
  snippet: string;
  score: number;
}

function safeSlug(raw: string): string {
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5]/g, '_');
  return cleaned || `series_${crypto.randomBytes(3).toString('hex')}`;
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf-8');
  renameWithRetry(tmp, filePath);
}

const CHAPTER_HEADING_RE =
  /^(?:[ \t　]*)(?:第[零〇一二三四五六七八九十百千万0-9]+[章回节卷幕话篇]|Chapter\s+\d+|CHAPTER\s+\d+|序章|楔子|终章|尾声|番外|Prologue|Epilogue|Interlude)(?:[ \t　:：·\-—]|$).{0,60}$/gm;

/**
 * Splits a raw novel TXT/MD string into structured chapters with character appearance tags.
 * Falls back to ~4,500-char segments if the file has no explicit chapter headings.
 */
export function splitNovelIntoChapters(
  rawText: string,
  knownCharacterNames: string[] = [],
): { normalizedText: string; chapters: CanonChapterMeta[] } {
  const normalized = rawText.replace(/\r\n/g, '\n');
  const matches: Array<{ title: string; index: number }> = [];
  CHAPTER_HEADING_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = CHAPTER_HEADING_RE.exec(normalized)) !== null) {
    const line = m[0].trim();
    if (line.length > 0 && line.length <= 70) {
      matches.push({ title: line, index: m.index });
    }
  }

  const cleanNames = Array.from(
    new Set(knownCharacterNames.map((n) => n.trim()).filter((n) => n.length >= 2)),
  );

  const detectChars = (slice: string): string[] => {
    if (cleanNames.length === 0) return [];
    return cleanNames.filter((name) => slice.includes(name)).slice(0, 12);
  };

  const chapters: CanonChapterMeta[] = [];

  if (matches.length >= 2) {
    // Include leading preface if substantial (> 300 chars)
    if (matches[0].index > 300) {
      const preSlice = normalized.slice(0, matches[0].index);
      chapters.push({
        index: 0,
        title: '序幕 / 前言',
        charCount: preSlice.length,
        startOffset: 0,
        endOffset: matches[0].index,
        detectedCharacters: detectChars(preSlice),
      });
    }
    for (let i = 0; i < matches.length; i++) {
      const start = matches[i].index;
      const end = i + 1 < matches.length ? matches[i + 1].index : normalized.length;
      const slice = normalized.slice(start, end);
      chapters.push({
        index: chapters.length,
        title: matches[i].title,
        charCount: slice.length,
        startOffset: start,
        endOffset: end,
        detectedCharacters: detectChars(slice),
      });
    }
  } else {
    // Fallback chunking (~4500 chars aligned on paragraph breaks)
    const targetChunk = 4500;
    let pos = 0;
    let idx = 0;
    while (pos < normalized.length) {
      let end = Math.min(normalized.length, pos + targetChunk);
      if (end < normalized.length) {
        const nextBreak = normalized.indexOf('\n\n', end - 400);
        if (nextBreak > pos && nextBreak < end + 800) {
          end = nextBreak + 2;
        }
      }
      const slice = normalized.slice(pos, end);
      const firstLine = slice.split('\n').find((l) => l.trim().length > 0)?.trim() ?? '';
      chapters.push({
        index: idx,
        title: `片段 ${idx + 1}${firstLine ? ` · ${firstLine.slice(0, 18)}` : ''}`,
        charCount: slice.length,
        startOffset: pos,
        endOffset: end,
        detectedCharacters: detectChars(slice),
      });
      pos = end;
      idx++;
    }
  }

  return { normalizedText: normalized, chapters };
}

export function formatWorkStyleProfileBlock(style: WorkStyleProfile | undefined, title?: string): string {
  if (!style) return '';
  const lines: string[] = [
    `[🎨 作品神髓与文风特色指导${title ? ` · ${title}` : ''}]`,
  ];
  if (style.essenceAndAppeal.trim()) {
    lines.push(`- **作品神髓与趣味锚点**：${style.essenceAndAppeal.trim()}`);
  }
  if (style.povAndRhythm.trim()) {
    lines.push(`- **叙事运镜与节奏指纹**：${style.povAndRhythm.trim()}`);
  }
  if (style.motifsAndBlacklist.trim()) {
    lines.push(`- **专属风物意象与违和词禁区**：${style.motifsAndBlacklist.trim()}`);
  }
  if (style.dialogueAndChemistry.trim()) {
    lines.push(`- **对白质地与群像张力**：${style.dialogueAndChemistry.trim()}`);
  }
  if (style.canonicalExcerpts.trim()) {
    lines.push(`- **原著黄金样段定调（仅供学习笔触与呼吸感，严禁照抄原句）**：\n${style.canonicalExcerpts.trim().slice(0, 1800)}`);
  }
  return lines.length > 1 ? lines.join('\n') : '';
}

export class CanonShelfStore {
  readonly baseDir: string;

  constructor(dataDir: string) {
    this.baseDir = path.join(dataDir, 'canon_shelf');
  }

  private seriesDir(seriesId: string): string {
    return path.join(this.baseDir, safeSlug(seriesId));
  }

  private metaPath(seriesId: string): string {
    return path.join(this.seriesDir(seriesId), 'series.json');
  }

  private volumeTextPath(seriesId: string, volumeId: string): string {
    return path.join(this.seriesDir(seriesId), 'volumes', `${safeSlug(volumeId)}.txt`);
  }

  listSeries(): CanonSeries[] {
    if (!fs.existsSync(this.baseDir)) return [];
    const out: CanonSeries[] = [];
    for (const d of fs.readdirSync(this.baseDir, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      const s = this.getSeries(d.name);
      if (s) out.push(s);
    }
    return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  getSeries(seriesId: string): CanonSeries | null {
    try {
      const p = this.metaPath(seriesId);
      if (!fs.existsSync(p)) return null;
      return JSON.parse(fs.readFileSync(p, 'utf-8')) as CanonSeries;
    } catch {
      return null;
    }
  }

  ensureSeries(title: string, explicitSeriesId?: string): CanonSeries {
    const id = safeSlug(explicitSeriesId || title);
    const existing = this.getSeries(id);
    if (existing) return existing;
    const now = new Date().toISOString();
    const created: CanonSeries = {
      seriesId: id,
      title: title.trim() || id,
      volumes: [],
      notes: [],
      createdAt: now,
      updatedAt: now,
    };
    writeJsonAtomic(this.metaPath(id), created);
    return created;
  }

  addVolume(params: {
    seriesId?: string;
    seriesTitle: string;
    volumeTitle: string;
    fileName: string;
    rawText: string;
    knownCharacterNames?: string[];
  }): { series: CanonSeries; volume: CanonVolumeMeta } {
    const series = this.ensureSeries(params.seriesTitle, params.seriesId);
    const volumeId = `vol_${String(series.volumes.length + 1).padStart(2, '0')}_${crypto.randomBytes(2).toString('hex')}`;
    const { normalizedText, chapters } = splitNovelIntoChapters(
      params.rawText,
      params.knownCharacterNames ?? [],
    );

    const textPath = this.volumeTextPath(series.seriesId, volumeId);
    fs.mkdirSync(path.dirname(textPath), { recursive: true });
    fs.writeFileSync(textPath, normalizedText, 'utf-8');

    const volMeta: CanonVolumeMeta = {
      volumeId,
      volumeIndex: series.volumes.length,
      title: params.volumeTitle.trim() || params.fileName.replace(/\.(txt|md)$/i, ''),
      fileName: params.fileName,
      totalChars: normalizedText.length,
      chapterCount: chapters.length,
      chapters,
      importedAt: new Date().toISOString(),
    };
    series.volumes.push(volMeta);
    series.updatedAt = new Date().toISOString();
    writeJsonAtomic(this.metaPath(series.seriesId), series);
    return { series, volume: volMeta };
  }

  deleteSeries(seriesId: string): boolean {
    const dir = this.seriesDir(seriesId);
    if (!fs.existsSync(dir)) return false;
    fs.rmSync(dir, { recursive: true, force: true });
    return true;
  }

  deleteVolume(seriesId: string, volumeId: string): CanonSeries | null {
    const series = this.getSeries(seriesId);
    if (!series) return null;
    const txtPath = this.volumeTextPath(seriesId, volumeId);
    if (fs.existsSync(txtPath)) fs.rmSync(txtPath, { force: true });
    series.volumes = series.volumes
      .filter((v) => v.volumeId !== volumeId)
      .map((v, idx) => ({ ...v, volumeIndex: idx }));
    series.updatedAt = new Date().toISOString();
    writeJsonAtomic(this.metaPath(series.seriesId), series);
    return series;
  }

  readChapterText(
    seriesId: string,
    volumeIndexOrId: number | string,
    chapterIndex: number,
  ): { volume: CanonVolumeMeta; chapter: CanonChapterMeta; text: string } | null {
    const series = this.getSeries(seriesId);
    if (!series) return null;
    const vol =
      typeof volumeIndexOrId === 'number'
        ? series.volumes[volumeIndexOrId]
        : series.volumes.find((v) => v.volumeId === volumeIndexOrId) ??
          series.volumes[Number(volumeIndexOrId)];
    if (!vol) return null;
    const ch = vol.chapters[chapterIndex];
    if (!ch) return null;
    const txtPath = this.volumeTextPath(series.seriesId, vol.volumeId);
    if (!fs.existsSync(txtPath)) return null;
    const full = fs.readFileSync(txtPath, 'utf-8');
    return {
      volume: vol,
      chapter: ch,
      text: full.slice(ch.startOffset, ch.endOffset),
    };
  }

  /**
   * Cross-volume paragraph/chunk search across all volumes in a CanonSeries (~800-char windows).
   */
  searchAcrossSeries(seriesId: string, query: string, maxHits = 8): CanonSearchHit[] {
    const series = this.getSeries(seriesId);
    if (!series || !query.trim()) return [];
    const rawTokens = query
      .trim()
      .toLowerCase()
      .split(/[\s,，。、；;：:]+/)
      .filter((t) => t.length >= 1);
    if (rawTokens.length === 0) return [];

    const hits: CanonSearchHit[] = [];
    for (const vol of series.volumes) {
      const txtPath = this.volumeTextPath(series.seriesId, vol.volumeId);
      if (!fs.existsSync(txtPath)) continue;
      const full = fs.readFileSync(txtPath, 'utf-8');
      for (const ch of vol.chapters) {
        const chText = full.slice(ch.startOffset, ch.endOffset);
        const chLower = chText.toLowerCase();
        // Fast skip if none of the tokens appear in this chapter
        if (!rawTokens.some((tok) => chLower.includes(tok))) continue;

        // Scan ~700-char windows with 500-char stride
        const windowSize = 700;
        const stride = 500;
        let bestScore = 0;
        let bestSnippet = '';
        for (let pos = 0; pos < chText.length; pos += stride) {
          const win = chText.slice(pos, pos + windowSize);
          const winLower = win.toLowerCase();
          let score = 0;
          for (const tok of rawTokens) {
            let idx = winLower.indexOf(tok);
            while (idx !== -1) {
              score += tok.length >= 2 ? 3 : 1;
              idx = winLower.indexOf(tok, idx + tok.length);
            }
          }
          if (ch.title.toLowerCase().includes(rawTokens[0])) score += 4;
          if (score > bestScore) {
            bestScore = score;
            bestSnippet = win.trim();
          }
        }
        if (bestScore > 0) {
          hits.push({
            volumeId: vol.volumeId,
            volumeIndex: vol.volumeIndex,
            volumeTitle: vol.title,
            chapterIndex: ch.index,
            chapterTitle: ch.title,
            snippet: bestSnippet,
            score: bestScore,
          });
        }
      }
    }

    return hits.sort((a, b) => b.score - a.score).slice(0, maxHits);
  }

  saveSummaryOrStyle(params: {
    seriesId: string;
    volumeIndex?: number;
    chapterIndex?: number;
    summary?: string;
    note?: { topic: string; content: string; sourceRefs?: string[] };
    styleProfile?: Partial<WorkStyleProfile>;
  }): CanonSeries | null {
    const series = this.getSeries(params.seriesId);
    if (!series) return null;
    const now = new Date().toISOString();

    if (typeof params.volumeIndex === 'number' && params.summary !== undefined) {
      const vol = series.volumes[params.volumeIndex];
      if (vol) {
        if (typeof params.chapterIndex === 'number') {
          const ch = vol.chapters[params.chapterIndex];
          if (ch) ch.summary = params.summary.trim();
        } else {
          vol.volumeSummary = params.summary.trim();
        }
      }
    }

    if (params.note && params.note.topic.trim() && params.note.content.trim()) {
      const topic = params.note.topic.trim();
      const existingIdx = series.notes.findIndex((n) => n.topic === topic);
      const record: CanonResearchNote = {
        id: existingIdx >= 0 ? series.notes[existingIdx].id : `cnote_${crypto.randomBytes(3).toString('hex')}`,
        topic,
        content: params.note.content.trim(),
        sourceRefs: params.note.sourceRefs ?? [],
        updatedAt: now,
      };
      if (existingIdx >= 0) {
        series.notes[existingIdx] = record;
      } else {
        series.notes.push(record);
      }
    }

    if (params.styleProfile) {
      const prev = series.styleProfile ?? {
        essenceAndAppeal: '',
        povAndRhythm: '',
        motifsAndBlacklist: '',
        dialogueAndChemistry: '',
        canonicalExcerpts: '',
        updatedAt: now,
      };
      series.styleProfile = {
        essenceAndAppeal: params.styleProfile.essenceAndAppeal ?? prev.essenceAndAppeal,
        povAndRhythm: params.styleProfile.povAndRhythm ?? prev.povAndRhythm,
        motifsAndBlacklist: params.styleProfile.motifsAndBlacklist ?? prev.motifsAndBlacklist,
        dialogueAndChemistry: params.styleProfile.dialogueAndChemistry ?? prev.dialogueAndChemistry,
        canonicalExcerpts: params.styleProfile.canonicalExcerpts ?? prev.canonicalExcerpts,
        updatedAt: now,
      };
    }

    series.updatedAt = now;
    writeJsonAtomic(this.metaPath(series.seriesId), series);
    return series;
  }

  /**
   * Builds the 3-layer "Sandwich Sliding Window" for Novel Simulation anchored at `(forkVolumeIndex, forkChapterIndex)`:
   * 1. Macro Prior Layer: Prior volume summaries + current volume chapters 0..forkChapterIndex-1 TOC/summaries;
   * 2. Near-Field Canon Anchor: When on generated chapter 1..2, includes tail of forkChapter-1 + full forkChapter text
   *    so prose style and scene state connect seamlessly; on later chapters, fades to a concise fork anchor summary;
   * 3. Forward Parallel-Timeline Radar: Next 3..5 canon chapters' titles/summaries/key openings with strict Anti-Railroading rule.
   */
  buildSandwichWindow(params: {
    seriesId: string;
    forkVolumeIndex: number;
    forkChapterIndex: number;
    novelChapterNumber: number; // 1-based chapter currently being generated
    includeForwardRadar?: boolean;
  }): string {
    const series = this.getSeries(params.seriesId);
    if (!series) return '';
    const vol = series.volumes[params.forkVolumeIndex];
    if (!vol) return '';
    const forkCh = vol.chapters[params.forkChapterIndex];
    if (!forkCh) return '';

    const out: string[] = [
      `[📚 原著底本三明治视窗 · 书架《${series.title}》 · 分叉锚点：${vol.title} → ${forkCh.title}]`,
      `（提示：如需跨卷回查更早伏笔、外传人物或原话细节，可随时调用 \`canon_read(seriesId="${series.seriesId}", mode="search"|"chapter"|"toc", ...)\`）`,
    ];

    // Layer 0: Style profile if attached to series
    if (series.styleProfile) {
      out.push(formatWorkStyleProfileBlock(series.styleProfile, series.title));
    }

    // Layer 1: Macro Prior Context
    const macroLines: string[] = [];
    for (let vIdx = 0; vIdx < params.forkVolumeIndex; vIdx++) {
      const pv = series.volumes[vIdx];
      macroLines.push(
        `- [前序第 ${vIdx + 1} 卷 · ${pv.title}]：${pv.volumeSummary || `共 ${pv.chapterCount} 章（可通过 canon_read 按需检索）`}`,
      );
    }
    if (params.forkChapterIndex > 0) {
      const priorChs = vol.chapters.slice(Math.max(0, params.forkChapterIndex - 8), params.forkChapterIndex);
      for (const c of priorChs) {
        const charTag = c.detectedCharacters.length > 0 ? ` [出场: ${c.detectedCharacters.slice(0, 6).join('/')}]` : '';
        macroLines.push(
          `- [本卷前文 #${c.index + 1} ${c.title}]${charTag}：${c.summary || `（${c.charCount}字）`}`,
        );
      }
    }
    if (macroLines.length > 0) {
      out.push(`### ① 宏观前情脉络\n${macroLines.join('\n')}`);
    }

    // Layer 2: Near-Field Fork Anchor
    const isEarlyBranch = params.novelChapterNumber <= 2;
    if (isEarlyBranch) {
      const prevRead =
        params.forkChapterIndex > 0
          ? this.readChapterText(params.seriesId, params.forkVolumeIndex, params.forkChapterIndex - 1)
          : null;
      const forkRead = this.readChapterText(params.seriesId, params.forkVolumeIndex, params.forkChapterIndex);
      const nearParts: string[] = [];
      if (prevRead && prevRead.text.length > 0) {
        nearParts.push(
          `#### 分叉前一章末尾（${prevRead.chapter.title} · 末尾节选）\n${prevRead.text.slice(-1800)}`,
        );
      }
      if (forkRead) {
        const cap = 8500;
        const txt =
          forkRead.text.length > cap
            ? `${forkRead.text.slice(0, 3500)}\n...(中段略，完整可调 canon_read)...\n${forkRead.text.slice(-5000)}`
            : forkRead.text;
        nearParts.push(`#### 分叉基准章原文（${forkRead.chapter.title}）\n${txt}`);
      }
      if (nearParts.length > 0) {
        out.push(`### ② 分叉点近景原著现场（无缝承接笔触、站位与伏笔）\n${nearParts.join('\n\n')}`);
      }
    } else {
      out.push(
        `### ② 分叉点基准锚定\n- 本次推演自「${vol.title} · ${forkCh.title}」分叉（现已推进至分叉后第 ${params.novelChapterNumber} 章，近景现场以最近已生成的推演章节与场记为准）。` +
          (forkCh.summary ? `\n- 原分叉章提要：${forkCh.summary}` : ''),
      );
    }

    // Layer 3: Forward Parallel-Timeline Radar (Anti-Railroading!)
    if (params.includeForwardRadar !== false) {
      const forwardItems: string[] = [];
      let curVolIdx = params.forkVolumeIndex;
      let curChIdx = params.forkChapterIndex + 1;
      let collected = 0;
      while (curVolIdx < series.volumes.length && collected < 5) {
        const cv = series.volumes[curVolIdx];
        while (curChIdx < cv.chapters.length && collected < 5) {
          const ch = cv.chapters[curChIdx];
          let preview = ch.summary || '';
          if (!preview) {
            const rd = this.readChapterText(params.seriesId, curVolIdx, curChIdx);
            preview = rd ? rd.text.replace(/\s+/g, ' ').slice(0, 320) + '…' : '';
          }
          const charTag = ch.detectedCharacters.length > 0 ? ` [涉及: ${ch.detectedCharacters.slice(0, 6).join('/')}]` : '';
          forwardItems.push(`- [${cv.title} · ${ch.title}]${charTag}：${preview}`);
          collected++;
          curChIdx++;
        }
        curVolIdx++;
        curChIdx = 0;
      }
      if (forwardItems.length > 0) {
        out.push(
          `### ③ 后文原著平行暗线雷达（反铁路因果准则）\n` +
            `> **铁律**：以下为原著若无干预时的后续走向参照。**未被当前蝴蝶效应波及的外部阵营、幕后阴谋或客观天灾/事件按原时间表自然发生**，可作为合理的外部变数切入；**凡已被新剧情改变前置条件的人物抉择与结局，必须顺应新因果自然分叉，绝对禁止强行拉回原著死结局！**\n` +
            forwardItems.join('\n'),
        );
      }
    }

    return out.join('\n\n');
  }
}
