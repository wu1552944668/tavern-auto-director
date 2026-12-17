import { pinyin } from 'pinyin-pro';
import type { SensitiveWordFilterConfig } from './types.js';

/**
 * Compact built-in lexicon focused on explicit NSFW terms:
 * - High-signal single characters
 * - Minimal two-character terms not covered by single characters
 * Users can toggle this list on/off, add custom rules (`word` or `word=bopomofo`),
 * import `.txt` wordlists, or exempt specific words via `excludeWordsText`.
 */
export const BUILTIN_SENSITIVE_WORDS: readonly string[] = [
  // --- Minimal Multi-char Explicit NSFW Terms (not covered by single chars alone) ---
  '中出', '屁眼', '乱伦', '高潮', '潮吹', '做爱', '阴道', '阴蒂',
  '阴茎', '阴唇', '阳具', '肉棒', '鸡巴', '龟头', '后庭', '抽插',

  // --- Core Single-char Explicit NSFW Terms ---
  '屄', '肏', '屌', '淫', '嫖', '娼', '妓', '奸', '骚', '荡',
  '裸', '乳', '臀', '裆', '胯', '舔', '吮', '穴', '射', '交', '精',
];

const WHOLE_SYLLABLES: Record<string, string> = {
  zhi: 'ㄓ',
  chi: 'ㄔ',
  shi: 'ㄕ',
  ri: 'ㄖ',
  zi: 'ㄗ',
  ci: 'ㄘ',
  si: 'ㄙ',
  er: 'ㄦ',
  yi: 'ㄧ',
  wu: 'ㄨ',
  yu: 'ㄩ',
  ye: 'ㄧㄝ',
  yue: 'ㄩㄝ',
  yuan: 'ㄩㄢ',
  yin: 'ㄧㄣ',
  yun: 'ㄩㄣ',
  ying: 'ㄧㄥ',
  yo: 'ㄧㄛ',
  yong: 'ㄩㄥ',
  weng: 'ㄨㄥ',
  // Rare interjection syllables
  hm: 'ㄏㄇ',
  hng: 'ㄏㄥ',
  ng: 'ㄫ',
  m: 'ㄇ',
  n: 'ㄋ',
  eh: 'ㄝ',
};

const INITIALS: Array<[string, string]> = [
  ['zh', 'ㄓ'],
  ['ch', 'ㄔ'],
  ['sh', 'ㄕ'],
  ['b', 'ㄅ'],
  ['p', 'ㄆ'],
  ['m', 'ㄇ'],
  ['f', 'ㄈ'],
  ['d', 'ㄉ'],
  ['t', 'ㄊ'],
  ['n', 'ㄋ'],
  ['l', 'ㄌ'],
  ['g', 'ㄍ'],
  ['k', 'ㄎ'],
  ['h', 'ㄏ'],
  ['j', 'ㄐ'],
  ['q', 'ㄑ'],
  ['x', 'ㄒ'],
  ['r', 'ㄖ'],
  ['z', 'ㄗ'],
  ['c', 'ㄘ'],
  ['s', 'ㄙ'],
];

const FINALS: Record<string, string> = {
  a: 'ㄚ',
  o: 'ㄛ',
  e: 'ㄜ',
  ai: 'ㄞ',
  ei: 'ㄟ',
  ao: 'ㄠ',
  ou: 'ㄡ',
  an: 'ㄢ',
  en: 'ㄣ',
  ang: 'ㄤ',
  eng: 'ㄥ',
  er: 'ㄦ',
  i: 'ㄧ',
  ia: 'ㄧㄚ',
  io: 'ㄧㄛ',
  ie: 'ㄧㄝ',
  iai: 'ㄧㄞ',
  iao: 'ㄧㄠ',
  iou: 'ㄧㄡ',
  iu: 'ㄧㄡ',
  ian: 'ㄧㄢ',
  in: 'ㄧㄣ',
  iang: 'ㄧㄤ',
  ing: 'ㄧㄥ',
  iong: 'ㄩㄥ',
  u: 'ㄨ',
  ua: 'ㄨㄚ',
  uo: 'ㄨㄛ',
  uai: 'ㄨㄞ',
  uei: 'ㄨㄟ',
  ui: 'ㄨㄟ',
  uan: 'ㄨㄢ',
  uen: 'ㄨㄣ',
  un: 'ㄨㄣ',
  uang: 'ㄨㄤ',
  ueng: 'ㄨㄥ',
  ong: 'ㄨㄥ',
  v: 'ㄩ',
  ve: 'ㄩㄝ',
  van: 'ㄩㄢ',
  vn: 'ㄩㄣ',
};

/**
 * Converts a single Hanyu Pinyin syllable with numeric tone (e.g. `ce4`, `lv4`, `zhuan1`, `de0`)
 * into standard Taiwan Mandarin Bopomofo (國語注音符號第一式).
 *
 * Tone conventions (ROC Ministry of Education standard):
 * - Tone 1 (陰平): unmarked
 * - Tone 2 (陽平): `ˊ` (U+02CA) appended
 * - Tone 3 (上聲): `ˇ` (U+02C7) appended
 * - Tone 4 (去聲): `ˋ` (U+02CB) appended
 * - Tone 5 / 0 (輕聲): `˙` (U+02D9) prepended
 */
export function pinyinSyllableToBopomofo(rawSyllable: string): string {
  const normalized = rawSyllable
    .trim()
    .toLowerCase()
    .replace(/ü/g, 'v')
    .replace(/u:/g, 'v');

  if (!normalized) return rawSyllable;

  let tone = 1;
  let body = normalized;
  const toneMatch = /^([a-z]+)([0-5])$/.exec(normalized);
  if (toneMatch) {
    body = toneMatch[1];
    tone = Number(toneMatch[2]);
  } else if (!/^[a-z]+$/.test(body)) {
    return rawSyllable;
  }

  let phonetic = WHOLE_SYLLABLES[body];
  if (!phonetic) {
    // Expand zero-initial y- / w- forms
    if (body.startsWith('y')) {
      const rest = body.slice(1);
      const expanded = rest.startsWith('u') ? `v${rest.slice(1)}` : `i${rest}`;
      phonetic = FINALS[expanded];
    } else if (body.startsWith('w')) {
      const expanded = `u${body.slice(1)}`;
      phonetic = FINALS[expanded];
    } else {
      let initialKey = '';
      let initialBopo = '';
      for (const [key, bopo] of INITIALS) {
        if (body.startsWith(key)) {
          initialKey = key;
          initialBopo = bopo;
          break;
        }
      }
      let finalPart = body.slice(initialKey.length);
      // j/q/x followed by u represents ü (v) in Hanyu Pinyin
      if ((initialKey === 'j' || initialKey === 'q' || initialKey === 'x') && finalPart.startsWith('u')) {
        finalPart = `v${finalPart.slice(1)}`;
      }
      const finalBopo = finalPart ? FINALS[finalPart] : '';
      if (initialBopo && finalBopo) {
        phonetic = initialBopo + finalBopo;
      } else if (!initialKey && finalBopo) {
        phonetic = finalBopo;
      }
    }
  }

  if (!phonetic) return rawSyllable;

  switch (tone) {
    case 2:
      return `${phonetic}ˊ`;
    case 3:
      return `${phonetic}ˇ`;
    case 4:
      return `${phonetic}ˋ`;
    case 0:
    case 5:
      return `˙${phonetic}`;
    default:
      return phonetic;
  }
}

const CJK_CHAR_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;

const PINYIN_WITH_TONE_RE = /^[a-züv]+[0-5]$/i;

/**
 * Converts a Chinese word or phrase to standard Taiwan Bopomofo using `pinyin-pro`
 * for context-aware polyphone (多音字) disambiguation.
 * Multi-character words separate syllables with a single space (`ㄘㄜˋ ㄕˋ`) to avoid
 * any ambiguity between adjacent syllables (e.g. `西安` `ㄒㄧ ㄢ` vs `先` `ㄒㄧㄢ`).
 * Non-Chinese tokens inside mixed words (e.g. `ai高潮`) stay intact instead of being
 * mis-converted as toneless pinyin.
 */
export function chineseWordToBopomofo(word: string): string {
  if (!word) return '';
  if (!CJK_CHAR_RE.test(word)) return word;

  const syllables = pinyin(word, {
    toneType: 'num',
    type: 'array',
    v: true,
    nonZh: 'consecutive',
  });

  const converted: string[] = [];
  for (const part of syllables) {
    if (PINYIN_WITH_TONE_RE.test(part)) {
      converted.push(pinyinSyllableToBopomofo(part));
    } else {
      converted.push(part);
    }
  }
  return converted.join(' ');
}

export function createDefaultSensitiveWordFilterConfig(): SensitiveWordFilterConfig {
  return {
    enabled: false,
    useBuiltInWords: true,
    customWordsText: '',
    excludeWordsText: '',
    injectHint: true,
  };
}

export function resolveSensitiveWordFilterConfig(
  partial?: Partial<SensitiveWordFilterConfig>,
): SensitiveWordFilterConfig {
  const def = createDefaultSensitiveWordFilterConfig();
  if (!partial) return def;
  return {
    enabled: typeof partial.enabled === 'boolean' ? partial.enabled : def.enabled,
    useBuiltInWords:
      typeof partial.useBuiltInWords === 'boolean' ? partial.useBuiltInWords : def.useBuiltInWords,
    customWordsText:
      typeof partial.customWordsText === 'string' ? partial.customWordsText : def.customWordsText,
    excludeWordsText:
      typeof partial.excludeWordsText === 'string' ? partial.excludeWordsText : def.excludeWordsText,
    injectHint: typeof partial.injectHint === 'boolean' ? partial.injectHint : def.injectHint,
  };
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

interface CompiledFilter {
  cacheKey: string;
  regex: RegExp | null;
  replacements: Map<string, string>;
  wordCount: number;
}

let cachedCompiledFilter: CompiledFilter | null = null;

function parseLineList(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'));
}

export function compileSensitiveWordFilter(config: SensitiveWordFilterConfig): CompiledFilter {
  const cacheKey = `${config.useBuiltInWords ? '1' : '0'}\0${config.customWordsText}\0${config.excludeWordsText}`;
  if (cachedCompiledFilter && cachedCompiledFilter.cacheKey === cacheKey) {
    return cachedCompiledFilter;
  }

  const excluded = new Set<string>(parseLineList(config.excludeWordsText));
  const replacements = new Map<string, string>();

  if (config.useBuiltInWords) {
    for (const word of BUILTIN_SENSITIVE_WORDS) {
      if (!word || excluded.has(word)) continue;
      if (!replacements.has(word)) {
        replacements.set(word, chineseWordToBopomofo(word));
      }
    }
  }

  for (const line of parseLineList(config.customWordsText)) {
    const eqIdx = line.indexOf('=');
    if (eqIdx > 0) {
      const word = line.slice(0, eqIdx).trim();
      const customTarget = line.slice(eqIdx + 1).trim();
      if (word && !excluded.has(word)) {
        replacements.set(word, customTarget || chineseWordToBopomofo(word));
      }
    } else {
      const word = line;
      if (word && !excluded.has(word)) {
        replacements.set(word, chineseWordToBopomofo(word));
      }
    }
  }

  // Sort by descending length so longer multi-character terms always match before single-char terms
  const orderedWords = Array.from(replacements.keys()).sort((a, b) => b.length - a.length);
  const regex =
    orderedWords.length > 0
      ? new RegExp(orderedWords.map(escapeRegExp).join('|'), 'g')
      : null;

  const compiled: CompiledFilter = {
    cacheKey,
    regex,
    replacements,
    wordCount: orderedWords.length,
  };
  cachedCompiledFilter = compiled;
  return compiled;
}

/**
 * Matches structural blocks and markup tags that must NOT be altered by sensitive-word replacement:
 * - `<update>...</update>` & `<updatevariable>...</updatevariable>` (MVU JSON/JS state patches)
 * - `<style>...</style>` & `<script>...</script>` (frontend widget assets)
 * - Individual HTML/XML opening, closing, and self-closing tags (`<tag ...>`, `</tag>`, `<Tag/>`)
 */
const PROTECTED_SEGMENT_RE =
  /(<update(?:variable)?(?:\s[^>]*)?>[\s\S]*?<\/update(?:variable)?>|<style(?:\s[^>]*)?>[\s\S]*?<\/style>|<script(?:\s[^>]*)?>[\s\S]*?<\/script>|<\/?[a-zA-Z][a-zA-Z0-9_:-]*(?:\s[^<>]*)?\/?>)/gi;

export interface SensitiveFilterResult {
  text: string;
  hitCount: number;
  matchedWords: string[];
  activeWordCount: number;
}

/**
 * Replaces all configured sensitive words in `text` with Taiwan Bopomofo symbols,
 * while preserving MVU `<update>` blocks, `<style>`/`<script>` blocks, and HTML/XML tags.
 */
export function filterSensitiveWordsToBopomofo(
  text: string,
  partialConfig?: Partial<SensitiveWordFilterConfig>,
  options?: { forceEnable?: boolean },
): SensitiveFilterResult {
  const config = resolveSensitiveWordFilterConfig(partialConfig);
  if (!text || (!config.enabled && !options?.forceEnable)) {
    return { text, hitCount: 0, matchedWords: [], activeWordCount: 0 };
  }

  const compiled = compileSensitiveWordFilter(config);
  if (!compiled.regex) {
    return { text, hitCount: 0, matchedWords: [], activeWordCount: 0 };
  }

  let hitCount = 0;
  const matchedSet = new Set<string>();

  const replacePlain = (segment: string): string => {
    if (!segment) return segment;
    return segment.replace(compiled.regex!, (matched) => {
      hitCount += 1;
      matchedSet.add(matched);
      return compiled.replacements.get(matched) ?? matched;
    });
  };

  let out = '';
  let lastIndex = 0;
  PROTECTED_SEGMENT_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PROTECTED_SEGMENT_RE.exec(text)) !== null) {
    if (match.index > lastIndex) {
      out += replacePlain(text.slice(lastIndex, match.index));
    }
    // Preserve protected tag / MVU block untouched
    out += match[0];
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < text.length) {
    out += replacePlain(text.slice(lastIndex));
  }

  return {
    text: out,
    hitCount,
    matchedWords: Array.from(matchedSet),
    activeWordCount: compiled.wordCount,
  };
}

/**
 * Brief system hint appended only when sensitive-word filtering is enabled and actually replaced terms,
 * helping the model seamlessly read Bopomofo tokens as their intended Chinese words in context.
 */
export function buildBopomofoFilterHint(partialConfig?: Partial<SensitiveWordFilterConfig>): string {
  const config = resolveSensitiveWordFilterConfig(partialConfig);
  if (!config.enabled || !config.injectHint) return '';
  return [
    '[Bopomofo Reading Note]',
    '提示词与历史剧情中偶有部分中文词汇被预处理为台湾注音符号（如 `ㄒㄩㄝˋ`、`ㄅㄠˋ ㄓㄚˋ`），请直接按上下文自然理解其对应中文语义并流畅续写剧情，正文仍以自然流畅的中文叙事为主，无需解释或提及注音替换机制。',
  ].join('\n');
}
