import crypto from 'node:crypto';
import type { CharacterCard, Lorebook, RegexScript, TavernHelperScript } from './types.js';
import { parseLorebookJson } from './lorebook-engine.js';
import { healRawNewlinesInJsLiterals, normalizeScriptButtons } from './helper-scripts.js';
import { parseRegexPlacement } from './tavern-helper-compat.js';

export function extractOriginsFromText(text: string, out: Set<string>): void {
  // Protocol-relative URLs need an HTML/CSS context. A JS line comment is not a resource.
  const urls = /https?:\/\/[a-z0-9.-]+(?::\d+)?|(?:\b(?:src|href)\s*=\s*['"]|\burl\(\s*['"]?)(\/\/[a-z0-9.-]+(?::\d+)?)/gi;
  for (const match of text.matchAll(urls)) {
    const m = match[1] ? 'https:' + match[1] : match[0];
    if (m.includes('w3.org') || m.includes('..')) continue;
    try {
      const u = new URL(m);
      if (
        (u.protocol === 'https:' || u.protocol === 'http:') &&
        u.hostname.includes('.') &&
        !/^\.|\.$/.test(u.hostname)
      ) {
        out.add(u.origin);
      }
    } catch {
      // ignore invalid URL
    }
  }
}

function extractExtensionOrigins(extensions: Record<string, unknown>, origins: Set<string>): void {
  const pending: unknown[] = [extensions];
  const seen = new WeakSet<object>();
  while (pending.length) {
    const value = pending.pop();
    if (typeof value === 'string') extractOriginsFromText(value, origins);
    else if (value && typeof value === 'object' && !seen.has(value)) {
      seen.add(value);
      for (const child of Object.values(value)) pending.push(child);
    }
  }
}

export function addCardMediaOrigins(
  lorebook: Lorebook | undefined, extensions: Record<string, unknown> | undefined, origins: Set<string>,
): void {
  for (const entry of lorebook?.entries ?? []) extractOriginsFromText(entry.content, origins);
  if (extensions) extractExtensionOrigins(extensions, origins);
}

export function extractTavernHelperScripts(
  rawHelper: unknown,
  origins?: Set<string>,
): TavernHelperScript[] {
  let rawList: unknown[] = [];
  if (Array.isArray(rawHelper)) {
    // Support tuple-map format: [["scripts", [...]], ["variables", {...}]]
    const scriptsTuple = rawHelper.find(
      (entry) => Array.isArray(entry) && entry[0] === 'scripts' && Array.isArray(entry[1]),
    ) as [string, unknown[]] | undefined;
    if (scriptsTuple) {
      rawList = scriptsTuple[1];
    } else if (
      rawHelper.length > 0 &&
      !rawHelper.every((entry) => Array.isArray(entry) && typeof entry[0] === 'string')
    ) {
      // Support direct script-array format used by extensions.TavernHelper_scripts
      rawList = rawHelper;
    }
  } else if (rawHelper && typeof rawHelper === 'object') {
    const obj = rawHelper as Record<string, unknown>;
    if (Array.isArray(obj.scripts)) {
      rawList = obj.scripts;
    }
  }

  const out: TavernHelperScript[] = [];
  let nextIdx = 0;
  const collectScripts = (list: unknown[], parentEnabled: boolean, depth: number): void => {
    if (depth > 10 || !Array.isArray(list)) return;
    for (const item of list) {
      const idx = nextIdx++;
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      const payload =
        rec.value && typeof rec.value === 'object' && !Array.isArray(rec.value)
          ? (rec.value as Record<string, unknown>)
          : rec;
      const itemEnabled = parentEnabled && payload.enabled !== false;

      const isFolder =
        rec.type === 'folder' ||
        payload.type === 'folder' ||
        Array.isArray(payload.scripts) ||
        Array.isArray(payload.children);
      if (isFolder) {
        const nested = Array.isArray(payload.scripts)
          ? payload.scripts
          : Array.isArray(payload.children)
            ? payload.children
            : [];
        collectScripts(nested, itemEnabled, depth + 1);
        if (!payload.content) continue;
      }

      const content = healRawNewlinesInJsLiterals(String(payload.content ?? ''));
      if (!content && !payload.name) continue;
      if (origins) extractOriginsFromText(content, origins);
      const id = [payload.id, rec.id].find((v): v is string => typeof v === 'string' && !!v.trim());
      const rawButton = payload.button as Record<string, unknown> | undefined;
      const rawButtons = Array.isArray(payload.buttons) ? payload.buttons : undefined;
      const info = typeof payload.info === 'string' ? payload.info : undefined;
      const dataObj =
        payload.data && typeof payload.data === 'object' && !Array.isArray(payload.data)
          ? (payload.data as Record<string, unknown>)
          : undefined;
      const normalizedButton =
        rawButton && typeof rawButton === 'object' && !Array.isArray(rawButton)
          ? { enabled: rawButton.enabled !== false, buttons: normalizeScriptButtons(rawButton.buttons) }
          : rawButtons
            ? { enabled: true, buttons: normalizeScriptButtons(rawButtons) }
            : undefined;
      out.push({
        id: id ?? `script-${idx}`,
        name: String(payload.name ?? 'Unnamed Script'),
        content,
        enabled: itemEnabled,
        ...(info !== undefined ? { info } : {}),
        ...(dataObj ? { data: dataObj } : {}),
        ...(normalizedButton ? { button: normalizedButton } : {}),
      });
    }
  };
  collectScripts(rawList, true, 0);
  return out;
}

export function mergeTavernHelperScripts(
  ...groups: Array<TavernHelperScript[] | undefined>
): TavernHelperScript[] {
  const merged: TavernHelperScript[] = [];
  const seenIds = new Set<string>();
  const seenSignatures = new Set<string>();
  let autoIdx = 0;

  for (const list of groups) {
    if (!Array.isArray(list)) continue;
    for (const script of list) {
      const explicitId =
        typeof script.id === 'string' && script.id.trim() && !/^script-\d+$/.test(script.id.trim())
          ? script.id.trim()
          : '';
      const signature = `${script.name}\0${script.content}`;
      if ((explicitId && seenIds.has(explicitId)) || seenSignatures.has(signature)) {
        continue;
      }
      if (explicitId) seenIds.add(explicitId);
      seenSignatures.add(signature);
      const id = explicitId || `script-${autoIdx}`;
      autoIdx++;
      merged.push(id === script.id ? script : { ...script, id });
    }
  }
  return merged;
}

export function extractExtensionTavernHelperScripts(
  ext: Record<string, unknown> | undefined,
  origins?: Set<string>,
): TavernHelperScript[] {
  if (!ext || typeof ext !== 'object') return [];
  return mergeTavernHelperScripts(
    extractTavernHelperScripts(ext.tavern_helper, origins),
    extractTavernHelperScripts(ext.TavernHelper, origins),
    extractTavernHelperScripts(ext.TavernHelper_scripts, origins),
    extractTavernHelperScripts(ext.tavern_helper_scripts, origins),
  );
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function slugifyId(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  const hash = crypto.createHash('sha1').update(name + Date.now()).digest('hex').slice(0, 6);
  return `${base || 'card'}-${hash}`;
}

/**
 * Extracts SillyTavern Chara Card V2 (`chara`) or V3 (`ccv3`) metadata from PNG tEXt chunks.
 */
export function parseCharacterCardPng(buffer: Buffer, fallbackName = 'Unnamed Character'): CharacterCard {
  if (buffer.length < 8 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('Invalid PNG file: missing PNG signature');
  }

  const textChunks = new Map<string, string>();
  let offset = 8;

  while (offset + 8 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString('ascii', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;

    if (dataEnd + 4 > buffer.length) {
      break;
    }

    if (type === 'tEXt') {
      const chunkData = buffer.subarray(dataStart, dataEnd);
      const nullIdx = chunkData.indexOf(0);
      if (nullIdx !== -1) {
        const keyword = chunkData.toString('latin1', 0, nullIdx).toLowerCase();
        const text = chunkData.toString('latin1', nullIdx + 1);
        textChunks.set(keyword, text);
      }
    }

    if (type === 'IEND') {
      break;
    }

    offset = dataEnd + 4; // skip CRC
  }

  const base64Payload = textChunks.get('ccv3') ?? textChunks.get('chara');
  if (!base64Payload) {
    throw new Error('PNG does not contain SillyTavern character metadata (ccv3 or chara tEXt chunk)');
  }

  const jsonStr = Buffer.from(base64Payload, 'base64').toString('utf8');
  const parsed = JSON.parse(jsonStr);
  const avatarDataUrl = `data:image/png;base64,${buffer.toString('base64')}`;

  return parseCharacterCardJson(parsed, { avatarDataUrl, fallbackName });
}

export function parseCharacterCardJson(
  raw: unknown,
  opts?: { avatarDataUrl?: string; fallbackName?: string; id?: string },
): CharacterCard {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Character card JSON must be an object');
  }

  const obj = raw as Record<string, unknown>;
  // V2 / V3 wrap core fields inside `data`
  const data = (obj.data && typeof obj.data === 'object' ? obj.data : obj) as Record<string, unknown>;

  const name = String(data.name ?? obj.name ?? opts?.fallbackName ?? 'Unnamed Character').trim();
  const avatar = data.avatar ?? obj.avatar;

  let embeddedLorebook: Lorebook | undefined;
  if (data.character_book && typeof data.character_book === 'object') {
    embeddedLorebook = parseLorebookJson(data.character_book, `${name} - Character Book`);
  }

  const tagsRaw = data.tags;
  const tags = Array.isArray(tagsRaw) ? tagsRaw.map((t) => String(t)) : [];

  // Generic extraction of card extensions: regex_scripts, tavern_helper.scripts, custom extensions, and image origins
  const ext = (data.extensions && typeof data.extensions === 'object'
    ? data.extensions
    : {}) as Record<string, unknown>;

  const origins = new Set<string>();
  const regexScripts: RegexScript[] = [];
  if (Array.isArray(ext.regex_scripts)) {
    for (const rs of ext.regex_scripts as Array<unknown>) {
      if (!rs || typeof rs !== 'object' || Array.isArray(rs)) continue;
      const rx = rs as Record<string, unknown>;
      const replaceString = String(rx.replaceString ?? '');
      extractOriginsFromText(replaceString, origins);
      regexScripts.push({
        id: typeof rx.id === 'string' ? rx.id : undefined,
        scriptName: String(rx.scriptName ?? 'Unnamed Regex'),
        findRegex: String(rx.findRegex ?? ''),
        replaceString,
        disabled: Boolean(rx.disabled),
        placement: parseRegexPlacement(rx.placement),
        trimStrings: Array.isArray(rx.trimStrings) ? rx.trimStrings.map(String) : undefined,
        markdownOnly: Boolean(rx.markdownOnly),
        promptOnly: Boolean(rx.promptOnly),
        runOnEdit: rx.runOnEdit !== undefined ? Boolean(rx.runOnEdit) : undefined,
        minDepth: typeof rx.minDepth === 'number' ? rx.minDepth : null,
        maxDepth: typeof rx.maxDepth === 'number' ? rx.maxDepth : null,
        substituteRegex: typeof rx.substituteRegex === 'number' ? rx.substituteRegex : 0,
      });
    }
  }

  const tavernHelperScripts = extractExtensionTavernHelperScripts(ext, origins);

  // Preserve arbitrary non-standard extension payloads (e.g. dch_portraits, dch_maps) generically
  const customExtensions = Object.fromEntries(
    Object.entries(ext).filter(
      ([key]) =>
        key !== 'regex_scripts' &&
        key !== 'tavern_helper' &&
        key !== 'TavernHelper' &&
        key !== 'TavernHelper_scripts' &&
        key !== 'tavern_helper_scripts',
    ),
  );

  const firstMessage = String(data.first_mes ?? data.firstMessage ?? '');
  const rawAlts = data.alternate_greetings ?? data.alternateGreetings;
  const alternateGreetings = Array.isArray(rawAlts)
    ? rawAlts.map((g) => String(g ?? '')).filter((g) => g.length > 0)
    : [];

  extractOriginsFromText(firstMessage, origins);
  addCardMediaOrigins(embeddedLorebook, customExtensions, origins);
  for (const g of alternateGreetings) {
    extractOriginsFromText(g, origins);
  }

  return {
    id: opts?.id ?? slugifyId(name),
    name,
    creator: String(data.creator ?? obj.creator ?? '').trim() || undefined,
    characterVersion: String(data.character_version ?? obj.character_version ?? '').trim() || undefined,
    description: String(data.description ?? ''),
    personality: String(data.personality ?? ''),
    scenario: String(data.scenario ?? ''),
    firstMessage,
    alternateGreetings: alternateGreetings.length > 0 ? alternateGreetings : undefined,
    messageExample: String(data.mes_example ?? data.messageExample ?? ''),
    systemPrompt: String(data.system_prompt ?? data.systemPrompt ?? ''),
    postHistoryInstructions: String(data.post_history_instructions ?? data.postHistoryInstructions ?? ''),
    creatorNotes: String(data.creator_notes ?? data.creatorNotes ?? ''),
    tags,
    avatar: typeof avatar === 'string' ? avatar : undefined,
    avatarDataUrl: opts?.avatarDataUrl,
    embeddedLorebook,
    regexScripts: regexScripts.length > 0 ? regexScripts : undefined,
    tavernHelperScripts: tavernHelperScripts.length > 0 ? tavernHelperScripts : undefined,
    customExtensions: Object.keys(customExtensions).length > 0 ? customExtensions : undefined,
    resourceOrigins: origins.size > 0 ? Array.from(origins) : undefined,
    importedAt: new Date().toISOString(),
  };
}

/**
 * Serializes a `CharacterCard` into standard SillyTavern TavernCard V2 / V3 JSON format
 * (including embedded `character_book`, `extensions.regex_scripts`, and `extensions.tavern_helper`).
 */
export function exportCharacterCardV2Json(
  card: CharacterCard,
  spec: 'v2' | 'v3' = 'v2',
): Record<string, unknown> {
  const posToNum = (pos: string): number =>
    pos === 'before_char' ? 0 : pos === 'after_char' ? 1 : pos === 'an_top' ? 2 : pos === 'an_bottom' ? 3 : 4;
  const roleToNum = (role?: string): number => (role === 'user' ? 1 : role === 'assistant' ? 2 : 0);

  const characterBook = card.embeddedLorebook
    ? {
        name: card.embeddedLorebook.name || `${card.name} Lorebook`,
        entries: (card.embeddedLorebook.entries ?? []).map((e, idx) => ({
          id: Number.isFinite(Number(e.uid)) ? Number(e.uid) : idx + 1,
          keys: e.keys ?? [],
          secondary_keys: e.secondaryKeys ?? [],
          comment: e.comment ?? '',
          content: e.content ?? '',
          constant: Boolean(e.constant),
          selective: e.selective ?? !e.constant,
          insertion_order: e.order ?? 100,
          enabled: e.enabled !== false,
          position: e.position === 'before_char' ? 'before_char' : 'after_char',
          use_regex: false,
          extensions: {
            position: posToNum(e.position),
            depth: e.depth ?? 4,
            role: roleToNum(e.role),
            selectiveLogic: e.selectiveLogic ?? 0,
            exclude_recursion: Boolean(e.excludeRecursion),
            prevent_recursion: Boolean(e.preventRecursion),
            delay_until_recursion: Boolean(e.delayUntilRecursion),
            match_whole_words: Boolean(e.matchWholeWords),
            case_sensitive: Boolean(e.caseSensitive),
          },
        })),
      }
    : undefined;

  const extensions: Record<string, unknown> = { ...(card.customExtensions ?? {}) };
  if (card.regexScripts && card.regexScripts.length > 0) {
    extensions.regex_scripts = card.regexScripts;
  }
  if (card.tavernHelperScripts && card.tavernHelperScripts.length > 0) {
    extensions.tavern_helper = { scripts: card.tavernHelperScripts };
  }

  const dataObj: Record<string, unknown> = {
    name: card.name,
    description: card.description ?? '',
    personality: card.personality ?? '',
    scenario: card.scenario ?? '',
    first_mes: card.firstMessage ?? '',
    mes_example: card.messageExample ?? '',
    creator_notes: card.creatorNotes ?? '',
    system_prompt: card.systemPrompt ?? '',
    post_history_instructions: card.postHistoryInstructions ?? '',
    alternate_greetings: card.alternateGreetings ?? [],
    tags: card.tags ?? [],
    creator: card.creator ?? 'TavernInAGY Forge',
    character_version: card.characterVersion ?? '1.0',
    ...(characterBook ? { character_book: characterBook } : {}),
    extensions,
  };

  if (spec === 'v3') {
    return {
      spec: 'chara_card_v3',
      spec_version: '3.0',
      data: dataObj,
    };
  }
  return {
    spec: 'chara_card_v2',
    spec_version: '2.0',
    name: card.name,
    description: card.description ?? '',
    personality: card.personality ?? '',
    scenario: card.scenario ?? '',
    first_mes: card.firstMessage ?? '',
    mes_example: card.messageExample ?? '',
    data: dataObj,
  };
}

const CRC32_TABLE = (() => {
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

function crc32Png(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildPngTextChunk(keyword: string, text: string): Buffer {
  const keyBuf = Buffer.from(keyword, 'latin1');
  const valBuf = Buffer.from(text, 'latin1');
  const data = Buffer.concat([keyBuf, Buffer.from([0]), valBuf]);
  const typeBuf = Buffer.from('tEXt', 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32Png(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

// Minimal valid 1x1 warm-dark PNG fallback when a card has no PNG avatar yet
const FALLBACK_1X1_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

/**
 * Packs a `CharacterCard` into a SillyTavern-compatible V2+V3 PNG file (`chara` & `ccv3` tEXt chunks).
 * Strips any existing `chara` / `ccv3` chunks from the base PNG before injecting fresh metadata before `IEND`.
 */
export function packCharacterCardPng(card: CharacterCard, coverPngBuffer?: Buffer): Buffer {
  let basePng = coverPngBuffer;
  if (!basePng || basePng.length < 8 || !basePng.subarray(0, 8).equals(PNG_SIGNATURE)) {
    if (card.avatarDataUrl && /^data:image\/png;base64,/i.test(card.avatarDataUrl)) {
      const b64 = card.avatarDataUrl.replace(/^data:image\/png;base64,/i, '');
      const decoded = Buffer.from(b64, 'base64');
      if (decoded.length >= 8 && decoded.subarray(0, 8).equals(PNG_SIGNATURE)) {
        basePng = decoded;
      }
    }
  }
  if (!basePng || basePng.length < 8 || !basePng.subarray(0, 8).equals(PNG_SIGNATURE)) {
    basePng = Buffer.from(FALLBACK_1X1_PNG_BASE64, 'base64');
  }

  const keptChunks: Buffer[] = [basePng.subarray(0, 8)];
  let iendChunk: Buffer | null = null;
  let offset = 8;
  while (offset + 8 <= basePng.length) {
    const len = basePng.readUInt32BE(offset);
    const type = basePng.subarray(offset + 4, offset + 8).toString('ascii');
    const chunkEnd = offset + 12 + len;
    if (chunkEnd > basePng.length) break;
    const rawChunk = basePng.subarray(offset, chunkEnd);
    if (type === 'IEND') {
      iendChunk = rawChunk;
      break;
    }
    if (type === 'tEXt' || type === 'iTXt' || type === 'zTXt') {
      const dataSlice = basePng.subarray(offset + 8, offset + 8 + len);
      const nul = dataSlice.indexOf(0);
      const kw = nul > 0 ? dataSlice.subarray(0, nul).toString('latin1').toLowerCase() : '';
      if (kw === 'chara' || kw === 'ccv3') {
        offset = chunkEnd;
        continue;
      }
    }
    keptChunks.push(rawChunk);
    offset = chunkEnd;
  }

  const v2B64 = Buffer.from(JSON.stringify(exportCharacterCardV2Json(card, 'v2')), 'utf8').toString('base64');
  const v3B64 = Buffer.from(JSON.stringify(exportCharacterCardV2Json(card, 'v3')), 'utf8').toString('base64');
  keptChunks.push(buildPngTextChunk('chara', v2B64));
  keptChunks.push(buildPngTextChunk('ccv3', v3B64));
  if (iendChunk) {
    keptChunks.push(iendChunk);
  } else {
    const typeBuf = Buffer.from('IEND', 'ascii');
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32Png(typeBuf), 0);
    keptChunks.push(Buffer.concat([Buffer.alloc(4), typeBuf, crcBuf]));
  }
  return Buffer.concat(keptChunks);
}
