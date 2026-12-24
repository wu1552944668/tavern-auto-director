import crypto from 'node:crypto';
import zlib from 'node:zlib';
import type { StoryTurn } from './types.js';

export interface NovelChapterItem {
  number: number;
  title: string;
  paragraphs: string[];
  charCount: number;
  summary?: string;
  stageIndex?: number;
  stageTitle?: string;
}

export interface NovelBookInput {
  bookTitle: string;
  author?: string;
  description?: string;
  opening?: string;
  includeOpeningAsPrologue?: boolean;
  includeChapterSummary?: boolean;
  turns: StoryTurn[];
}

function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Strips CoT blocks (<think>, <think_nya>, <thinking>), <summary>, <comment>,
 * <memory_summary>, MVU <update>, and wrapper tags (<game>, <StatusPlaceHolderImpl/>)
 * so exported chapters contain only clean, publication-ready literary prose.
 */
export function cleanTurnProseForExport(raw: string): string {
  if (!raw) return '';
  let s = raw.replace(/\r\n/g, '\n');
  // Remove CoT / metadata blocks
  s = s.replace(/<(think|thinking|think_nya|thought|summary|comment|memory_summary|update|wave_options)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
  // Remove unclosed trailing CoT if any
  s = s.replace(/<(think|thinking|think_nya)\b[^>]*>[\s\S]*$/gi, '');
  // Unwrap <game>...</game> or <content>...</content> while keeping inner prose
  s = s.replace(/<\/?(game|content|prose)\b[^>]*>/gi, '');
  // Remove self-closing status placeholders or HTML script/style blocks from card templates
  s = s.replace(/<StatusPlaceHolderImpl\s*\/?>/gi, '');
  s = s.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
  // Strip remaining raw HTML tags while preserving line breaks
  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(/<\/p>/gi, '\n\n');
  s = s.replace(/<[^>]+>/g, '');
  return s.replace(/\n{3,}/g, '\n\n').trim();
}

const HEADING_EXTRACT_RE =
  /^(?:#{1,4}\s*)?((?:第[零〇一二三四五六七八九十百千万0-9]+[章回节幕篇]|序章|楔子|终章|尾声|Chapter\s+\d+)[^\n]{0,50})\n+/i;

/**
 * Extracts structured chapters (title + clean paragraphs + word count) from turns.
 */
export function extractNovelChapters(input: NovelBookInput): NovelChapterItem[] {
  const chapters: NovelChapterItem[] = [];

  if (input.includeOpeningAsPrologue !== false && input.opening?.trim()) {
    const cleanedOpen = cleanTurnProseForExport(input.opening);
    if (cleanedOpen.length > 20) {
      const paras = cleanedOpen
        .split(/\n+/)
        .map((p) => p.trim())
        .filter(Boolean);
      chapters.push({
        number: 0,
        title: '序幕 · 开篇',
        paragraphs: paras,
        charCount: cleanedOpen.length,
      });
    }
  }

  input.turns.forEach((turn, idx) => {
    let cleaned = cleanTurnProseForExport(turn.narrative);
    if (!cleaned) return;
    const chNum = idx + 1;
    let title = '';

    // 1. Check markdown heading `# ...` or explicit `第X章 ...` on line 1
    const hm = HEADING_EXTRACT_RE.exec(cleaned + '\n');
    if (hm) {
      title = hm[1].trim();
      cleaned = cleaned.slice(hm[0].length).trim();
    } else {
      const firstLineMatch = /^#{1,4}\s+(.{1,50})\n+/.exec(cleaned + '\n');
      if (firstLineMatch) {
        const rawHeading = firstLineMatch[1].trim();
        title = /^第.+[章回节]/.test(rawHeading) ? rawHeading : `第${chNum}章 · ${rawHeading}`;
        cleaned = cleaned.slice(firstLineMatch[0].length).trim();
      }
    }

    if (!title) {
      const brief = turn.neutralBrief?.trim().replace(/^完成第\s*\d+\s*[章轮][:：]?\s*/, '');
      title = brief ? `第${chNum}章 · ${brief}` : `第${chNum}章`;
    }

    const paragraphs = cleaned
      .split(/\n+/)
      .map((p) => p.trim())
      .filter(Boolean);

    chapters.push({
      number: chNum,
      title,
      paragraphs,
      charCount: cleaned.length,
      ...(input.includeChapterSummary && turn.memorySummary ? { summary: turn.memorySummary } : {}),
      ...(turn.stageIndex !== undefined ? { stageIndex: turn.stageIndex } : {}),
      ...(turn.stageTitle ? { stageTitle: turn.stageTitle } : {}),
    });
  });

  return chapters;
}

// --- Pure Node.js Minimal ZIP Builder (supports STORE for mimetype & DEFLATE for XHTML/XML) ---

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

interface ZipEntryInput {
  name: string;
  data: Buffer;
  store?: boolean; // true = uncompressed (required for EPUB `mimetype` first entry)
}

function buildZipBuffer(entries: ZipEntryInput[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf-8');
    const uncompressed = entry.data;
    const crc = crc32(uncompressed);
    const useStore = Boolean(entry.store);
    const compressed = useStore ? uncompressed : zlib.deflateRawSync(uncompressed);
    const method = useStore ? 0 : 8;

    // Local file header (30 bytes + name)
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4); // version needed
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(0, 10); // mod time
    localHeader.writeUInt16LE(0x21, 12); // mod date
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(uncompressed.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, compressed);

    // Central directory header (46 bytes + name)
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0x21, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(uncompressed.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

/**
 * Exports a novel playthrough as a standard EPUB 3.0 (+ NCX 2.0 backwards-compatible) e-book
 * with full hierarchical Table of Contents (`nav.xhtml` + `toc.ncx` + inline TOC page).
 */
export function exportNovelAsEpub(input: NovelBookInput): {
  buffer: Buffer;
  chapters: NovelChapterItem[];
  totalChars: number;
} {
  const chapters = extractNovelChapters(input);
  const totalChars = chapters.reduce((s, c) => s + c.charCount, 0);
  const bookUuid = `urn:uuid:${crypto.randomUUID()}`;
  const nowIso = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
  const title = input.bookTitle.trim() || '推演小说';
  const author = input.author?.trim() || 'Tavern Auto-Director';

  const css = `
body { font-family: "Noto Serif CJK SC", "Source Han Serif SC", "Songti SC", Georgia, serif; line-height: 1.85; color: #222; margin: 0; padding: 1.2em 1em; }
h1, h2 { font-weight: 600; color: #1a1a1a; line-height: 1.35; }
.book-cover { text-align: center; padding: 3em 1em; }
.book-cover h1 { font-size: 1.8em; margin-bottom: 0.4em; }
.book-cover .meta { color: #666; font-size: 0.92em; margin-bottom: 1.5em; }
.toc-list { list-style: none; padding-left: 0; }
.toc-list li { margin: 0.55em 0; border-bottom: 1px dashed #ddd; padding-bottom: 0.35em; }
.toc-list a { text-decoration: none; color: #2c3e50; }
.toc-list .ch-meta { color: #888; font-size: 0.85em; margin-left: 0.5em; }
.chapter-title { font-size: 1.35em; border-bottom: 1px solid #e2dcd3; padding-bottom: 0.4em; margin-bottom: 1.2em; }
p { text-indent: 2em; margin: 0.7em 0; text-align: justify; }
.ch-summary { margin-top: 2em; padding: 0.8em; background: #f7f5f0; border-left: 3px solid #c89b5a; font-size: 0.9em; color: #555; }
.ch-summary p { text-indent: 0; margin: 0.3em 0; }
`.trim();

  const containerXml = `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`;

  const hasStages = chapters.some((c) => Boolean(c.stageTitle));
  const stageGroups: Array<{ label: string | null; items: Array<{ chapter: NovelChapterItem; fileIdx: number }> }> = [];
  chapters.forEach((c, i) => {
    const label = c.stageTitle
      ? `第${c.stageIndex ?? 1}幕 · ${c.stageTitle}`
      : null;
    const prev = stageGroups[stageGroups.length - 1];
    if (!prev || prev.label !== label) {
      stageGroups.push({ label, items: [{ chapter: c, fileIdx: i + 1 }] });
    } else {
      prev.items.push({ chapter: c, fileIdx: i + 1 });
    }
  });

  const navLinks = hasStages
    ? stageGroups
        .map((g) => {
          const inner = g.items
            .map(
              ({ chapter: c, fileIdx }) =>
                `          <li><a href="ch_${String(fileIdx).padStart(3, '0')}.xhtml">${escapeXml(c.title)}</a> <span class="ch-meta">（${c.charCount}字）</span></li>`,
            )
            .join('\n');
          if (!g.label) return inner;
          const firstHref = `ch_${String(g.items[0].fileIdx).padStart(3, '0')}.xhtml`;
          return `        <li><a href="${firstHref}"><strong>${escapeXml(g.label)}</strong></a>\n          <ol class="toc-list" style="padding-left:1.2em;">\n${inner}\n          </ol>\n        </li>`;
        })
        .join('\n')
    : chapters
        .map(
          (c, i) =>
            `        <li><a href="ch_${String(i + 1).padStart(3, '0')}.xhtml">${escapeXml(c.title)}</a> <span class="ch-meta">（${c.charCount}字）</span></li>`,
        )
        .join('\n');

  const navXhtml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="zh-CN">
<head>
  <meta charset="UTF-8"/>
  <title>${escapeXml(title)} · 目录</title>
  <link rel="stylesheet" type="text/css" href="style.css"/>
</head>
<body>
  <div class="book-cover">
    <h1>${escapeXml(title)}</h1>
    <div class="meta">作者：${escapeXml(author)} ｜ 共 ${chapters.length} 章 ｜ 总计 ${(totalChars / 10000).toFixed(2)} 万字</div>
    ${input.description ? `<div class="meta">${escapeXml(input.description)}</div>` : ''}
  </div>
  <nav epub:type="toc" id="toc">
    <h2>目录</h2>
    <ol class="toc-list">
${navLinks}
    </ol>
  </nav>
</body>
</html>`;

  let playOrderSeq = 1;
  const ncxPoints = hasStages
    ? stageGroups
        .map((g, gIdx) => {
          if (!g.label) {
            return g.items
              .map(({ chapter: c, fileIdx }) => {
                const po = playOrderSeq++;
                return `    <navPoint id="navPoint-ch-${fileIdx}" playOrder="${po}">\n      <navLabel><text>${escapeXml(c.title)}</text></navLabel>\n      <content src="ch_${String(fileIdx).padStart(3, '0')}.xhtml"/>\n    </navPoint>`;
              })
              .join('\n');
          }
          const stagePo = playOrderSeq++;
          const firstFile = `ch_${String(g.items[0].fileIdx).padStart(3, '0')}.xhtml`;
          const children = g.items
            .map(({ chapter: c, fileIdx }, cIdx) => {
              const po = cIdx === 0 ? stagePo : playOrderSeq++;
              return `      <navPoint id="navPoint-ch-${fileIdx}" playOrder="${po}">\n        <navLabel><text>${escapeXml(c.title)}</text></navLabel>\n        <content src="ch_${String(fileIdx).padStart(3, '0')}.xhtml"/>\n      </navPoint>`;
            })
            .join('\n');
          return `    <navPoint id="navPoint-stage-${gIdx + 1}" playOrder="${stagePo}">\n      <navLabel><text>${escapeXml(g.label)}</text></navLabel>\n      <content src="${firstFile}"/>\n${children}\n    </navPoint>`;
        })
        .join('\n')
    : chapters
        .map(
          (c, i) => `    <navPoint id="navPoint-${i + 1}" playOrder="${i + 1}">
      <navLabel><text>${escapeXml(c.title)}</text></navLabel>
      <content src="ch_${String(i + 1).padStart(3, '0')}.xhtml"/>
    </navPoint>`,
        )
        .join('\n');

  const tocNcx = `<?xml version="1.0" encoding="UTF-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <head>
    <meta name="dtb:uid" content="${escapeXml(bookUuid)}"/>
    <meta name="dtb:depth" content="${hasStages ? '2' : '1'}"/>
    <meta name="dtb:totalPageCount" content="0"/>
    <meta name="dtb:maxPageNumber" content="0"/>
  </head>
  <docTitle><text>${escapeXml(title)}</text></docTitle>
  <navMap>
${ncxPoints}
  </navMap>
</ncx>`;

  const chapterFiles = chapters.map((c, i) => {
    const fileName = `ch_${String(i + 1).padStart(3, '0')}.xhtml`;
    const bodyParas = c.paragraphs.map((p) => `  <p>${escapeXml(p)}</p>`).join('\n');
    const summaryBox = c.summary
      ? `\n  <div class="ch-summary"><p><strong>本章场记：</strong>${escapeXml(c.summary)}</p></div>`
      : '';
    const xhtml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="zh-CN">
<head>
  <meta charset="UTF-8"/>
  <title>${escapeXml(c.title)}</title>
  <link rel="stylesheet" type="text/css" href="style.css"/>
</head>
<body>
  <h1 class="chapter-title">${escapeXml(c.title)}</h1>
${bodyParas}${summaryBox}
</body>
</html>`;
    return { id: `ch_${i + 1}`, fileName, xhtml };
  });

  const manifestItems = [
    `    <item id="style" href="style.css" media-type="text/css"/>`,
    `    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>`,
    `    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>`,
    ...chapterFiles.map(
      (cf) => `    <item id="${cf.id}" href="${cf.fileName}" media-type="application/xhtml+xml"/>`,
    ),
  ].join('\n');

  const spineItems = [
    `    <itemref idref="nav"/>`,
    ...chapterFiles.map((cf) => `    <itemref idref="${cf.id}"/>`),
  ].join('\n');

  const contentOpf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid" xml:lang="zh-CN">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="bookid">${escapeXml(bookUuid)}</dc:identifier>
    <dc:title>${escapeXml(title)}</dc:title>
    <dc:creator>${escapeXml(author)}</dc:creator>
    <dc:language>zh-CN</dc:language>
    <meta property="dcterms:modified">${nowIso}</meta>
  </metadata>
  <manifest>
${manifestItems}
  </manifest>
  <spine toc="ncx">
${spineItems}
  </spine>
</package>`;

  const zipEntries: ZipEntryInput[] = [
    // EPUB spec: mimetype MUST be first and uncompressed (STORE)
    { name: 'mimetype', data: Buffer.from('application/epub+zip', 'ascii'), store: true },
    { name: 'META-INF/container.xml', data: Buffer.from(containerXml, 'utf-8') },
    { name: 'OEBPS/style.css', data: Buffer.from(css, 'utf-8') },
    { name: 'OEBPS/content.opf', data: Buffer.from(contentOpf, 'utf-8') },
    { name: 'OEBPS/nav.xhtml', data: Buffer.from(navXhtml, 'utf-8') },
    { name: 'OEBPS/toc.ncx', data: Buffer.from(tocNcx, 'utf-8') },
    ...chapterFiles.map((cf) => ({
      name: `OEBPS/${cf.fileName}`,
      data: Buffer.from(cf.xhtml, 'utf-8'),
    })),
  ];

  return {
    buffer: buildZipBuffer(zipEntries),
    chapters,
    totalChars,
  };
}

/**
 * Exports a novel playthrough as a standalone single-file HTML reader with a fixed left-sidebar TOC
 * so double-clicking the file in any desktop/mobile browser immediately shows the full directory tree.
 */
export function exportNovelAsReaderHtml(input: NovelBookInput): {
  html: string;
  chapters: NovelChapterItem[];
  totalChars: number;
} {
  const chapters = extractNovelChapters(input);
  const totalChars = chapters.reduce((s, c) => s + c.charCount, 0);
  const title = input.bookTitle.trim() || '推演小说';

  const sidebarItems = chapters
    .map(
      (c, i) =>
        `<a class="toc-item" href="#ch-${i + 1}"><span class="toc-title">${escapeXml(c.title)}</span><span class="toc-count">${c.charCount}字</span></a>`,
    )
    .join('\n');

  const sections = chapters
    .map((c, i) => {
      const paras = c.paragraphs.map((p) => `<p>${escapeXml(p)}</p>`).join('\n');
      return `<section id="ch-${i + 1}" class="chapter">
  <h2>${escapeXml(c.title)}</h2>
  <div class="ch-sub">${c.charCount} 字</div>
  ${paras}
</section>`;
    })
    .join('\n');

  const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1.0"/>
<title>${escapeXml(title)}</title>
<style>
  :root { --bg: #181614; --panel: #211e1b; --ink: #e8e0d5; --muted: #9c9184; --accent: #d4a359; --border: #332e29; }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--ink); font-family: "Noto Serif SC", "Source Han Serif SC", "Songti SC", serif; display: flex; min-height: 100vh; }
  aside { width: 280px; flex-shrink: 0; background: var(--panel); border-right: 1px solid var(--border); height: 100vh; position: sticky; top: 0; overflow-y: auto; padding: 18px 14px; }
  .book-head { font-size: 16px; font-weight: 700; color: var(--accent); margin-bottom: 4px; }
  .book-sub { font-size: 12px; color: var(--muted); margin-bottom: 14px; padding-bottom: 10px; border-bottom: 1px solid var(--border); }
  .toc-item { display: flex; justify-content: space-between; gap: 8px; padding: 7px 8px; border-radius: 5px; color: var(--ink); text-decoration: none; font-size: 13px; margin-bottom: 2px; }
  .toc-item:hover { background: rgba(212, 163, 89, 0.14); color: var(--accent); }
  .toc-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .toc-count { color: var(--muted); font-size: 11px; flex-shrink: 0; }
  main { flex: 1; max-width: 820px; margin: 0 auto; padding: 36px 28px 90px; line-height: 1.95; font-size: 17px; }
  .chapter { margin-bottom: 56px; padding-bottom: 36px; border-bottom: 1px solid var(--border); scroll-margin-top: 24px; }
  .chapter h2 { color: var(--accent); font-size: 23px; margin: 0 0 4px; }
  .ch-sub { color: var(--muted); font-size: 12px; margin-bottom: 22px; }
  p { text-indent: 2em; margin: 0.85em 0; text-align: justify; }
  @media (max-width: 760px) { body { flex-direction: column; } aside { width: 100%; height: auto; max-height: 240px; position: relative; } main { padding: 20px 16px 60px; } }
</style>
</head>
<body>
  <aside>
    <div class="book-head">${escapeXml(title)}</div>
    <div class="book-sub">共 ${chapters.length} 章 · ${(totalChars / 10000).toFixed(2)} 万字</div>
    ${sidebarItems}
  </aside>
  <main>
    ${sections}
  </main>
</body>
</html>`;

  return { html, chapters, totalChars };
}
