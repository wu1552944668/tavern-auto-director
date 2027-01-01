import type { CharacterCard, Preset, RegexScript } from './types.js';
import { evaluateMacros, type MacroContext } from './macro-engine.js';
import { blankSpans, findNestedTagSpans, findProtectedSpans, removeSpans, type TextSpan } from './text-ranges.js';

export function resolveRegexScripts(
  globalScripts: readonly RegexScript[],
  preset: Preset | null | undefined,
  card: CharacterCard | null | undefined,
): RegexScript[] {
  return [
    ...globalScripts,
    ...(preset?.regexScripts ?? []),
    ...(card?.regexScripts ?? []),
  ];
}

export interface RegexRunOptions {
  /** SillyTavern regex placement id (1 = User Input, 2 = AI Output, etc.) */
  placement: number;
  /** 'display' = side-pane reader; 'prompt' = model context / fork resume compression */
  target: 'display' | 'prompt';
  /** 0 = latest message, 1 = previous message, etc. */
  depth: number;
  macroCtx?: MacroContext;
}

const COT_TAG_TOKEN_RE =
  /<(\/?)((?:[a-z0-9_-]*(?:think|thought|reason|scratchpad)[a-z0-9_-]*)|cot|report_nya)(~?)(?:\s[^>]*)?>/gi;
const PROSE_BOUNDARY_RE =
  /<\/?(?:game|content|story|narrative|prose|response|text|main_text|body_text)(?:\s[^>]*)?>/i;

/**
 * Closes a dangling top-level reasoning/CoT tag (e.g. unclosed `<think_nya>`) right before
 * a prose container boundary (`<game>`, `<content>`, `<text>`, etc.) so downstream MVU and
 * display-regex passes treat the reasoning section and narrative prose separately.
 * Properly ignores CoT/prose tag mentions inside fenced or inline code and handles replies
 * where an earlier CoT block closed normally before a subsequent unclosed CoT tag.
 */
export function closeDanglingCotTags(input: string): string {
  if (!input) return input;

  const protectedSpans = findProtectedSpans(input, {
    fencedCode: true,
    inlineCode: true,
  });
  const scannable = blankSpans(input, protectedSpans);

  const openStack: Array<{ tagName: string; suffix: string; bodyStart: number }> = [];
  COT_TAG_TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = COT_TAG_TOKEN_RE.exec(scannable)) !== null) {
    const isClose = Boolean(m[1]);
    const tagName = m[2];
    const suffix = m[3] ?? '';
    if (!isClose) {
      if (/\/>\s*$/.test(m[0])) continue;
      openStack.push({ tagName, suffix, bodyStart: m.index + m[0].length });
      continue;
    }
    const closeKey = `${tagName.toLowerCase()}${suffix}`;
    for (let i = openStack.length - 1; i >= 0; i--) {
      const candidate = openStack[i];
      if (`${candidate.tagName.toLowerCase()}${candidate.suffix}` === closeKey) {
        openStack.splice(i, 1);
        break;
      }
    }
  }

  if (openStack.length === 0) return input;
  const dangling = openStack[0];
  const tail = scannable.slice(dangling.bodyStart);
  const boundary = PROSE_BOUNDARY_RE.exec(tail);
  if (!boundary) return input;

  const splitPos = dangling.bodyStart + boundary.index;
  return `${input.slice(0, splitPos)}\n</${dangling.tagName}${dangling.suffix}>\n${input.slice(splitPos)}`;
}

const PROMPT_OPTION_TAG_NAMES = [
  'wave_options',
  'options',
  'choices',
  'actions',
  'branches',
  'suggestions',
  'action_options',
  'next_actions',
  'choice_list',
  'user_options',
  'player_options',
  'story_options',
  'prompt_options',
] as const;

function pairedPromptSpans(input: string, tagNames: readonly string[]): TextSpan[] {
  if (!input || !input.includes('<')) return [];
  const protectedSpans = findProtectedSpans(input, {
    fencedCode: true,
    inlineCode: true,
  });
  const scannable = blankSpans(input, protectedSpans);
  const spans: TextSpan[] = [];
  for (const tagName of tagNames) {
    spans.push(...findNestedTagSpans(scannable, tagName));
  }
  return spans;
}

/** Only a single unambiguous menu can be the target of a numbered reply. */
export function promptOptionBody(input: string): string {
  const spans = pairedPromptSpans(input, PROMPT_OPTION_TAG_NAMES);
  if (spans.length !== 1) return '';
  const { start, end } = spans[0];
  return input.slice(input.indexOf('>', start) + 1, input.lastIndexOf('<', end - 1)).trim();
}

function stripPairedTagsForPrompt(input: string, tagNames: readonly string[]): string {
  const spans = pairedPromptSpans(input, tagNames);
  if (spans.length === 0) return input;
  return removeSpans(input, spans).replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Strips non-narrative action-option blocks (e.g. `<wave_options>`, `<options>`, `<choices>`)
 * from historical assistant prose before sending it back into the model prompt or lorebook scanner,
 * while ignoring literal tag mentions inside fenced/inline code blocks and never mutating stored floors.
 */
export function stripPromptOptionBlocks(input: string): string {
  return stripPairedTagsForPrompt(input, PROMPT_OPTION_TAG_NAMES);
}

/**
 * Strips `<initvar>...</initvar>` initialization blocks from opening scenes before injecting them
 * into the model prompt (their data has already been extracted into `statData`).
 */
export function stripInitVarBlocks(input: string): string {
  return stripPairedTagsForPrompt(input, ['initvar']);
}

const ANY_COT_OPEN_RE =
  /<(?:[a-z0-9_-]*(?:think|thought|reason|scratchpad)[a-z0-9_-]*|cot|report_nya)(~?)(?:\s[^>]*)?>/i;
const PAIRED_COT_BLOCK_RE =
  /<((?:[a-z0-9_-]*(?:think|thought|reason|scratchpad)[a-z0-9_-]*)|cot|report_nya)(~?)(?:\s[^>]*)?>[\s\S]*?<\/\1\2\s*>/gi;
const UNCLOSED_COT_TAIL_RE =
  /<(?:[a-z0-9_-]*(?:think|thought|reason|scratchpad)[a-z0-9_-]*|cot|report_nya)(~?)(?:\s[^>]*)?>[\s\S]*$/i;
const META_BLOCK_RE =
  /<(update|updatevariable|memory_summary|char_state_update|character_matrix_delta|characters)(?:\s[^>]*)?>(?:(?!<\1\b)[\s\S])*?<\/\1\s*>|<StatusPlaceHolderImpl\s*\/>|<!--[\s\S]*?-->/gi;

/**
 * Validates that a model output containing a CoT tag (`<think_nya>`, `<think>`, etc.) actually
 * includes story prose outside the CoT block rather than truncating inside an unclosed CoT tag
 * or emitting CoT-only without prose.
 */
export function validateNarrativeHasProse(rawInput: string, minProseChars = 20): {
  ok: boolean;
  proseChars: number;
  unclosedCot: boolean;
  reason?: string;
} {
  const raw = String(rawInput ?? '');
  if (!ANY_COT_OPEN_RE.test(raw)) {
    const plainLen = raw.replace(/\s+/g, '').length;
    return { ok: true, proseChars: plainLen, unclosedCot: false };
  }
  const healed = closeDanglingCotTags(raw);
  const withoutPairedCot = healed.replace(PAIRED_COT_BLOCK_RE, '');
  const unclosedCot = UNCLOSED_COT_TAIL_RE.test(withoutPairedCot);
  const withoutAnyCot = withoutPairedCot.replace(UNCLOSED_COT_TAIL_RE, '');
  const proseOnly = withoutAnyCot
    .replace(META_BLOCK_RE, '')
    .replace(/<\/?(?:game|content|story|narrative|prose|response|text|main_text|body_text)(?:\s[^>]*)?>/gi, '')
    .replace(/\s+/g, '')
    .trim();

  if (proseOnly.length < minProseChars) {
    return {
      ok: false,
      proseChars: proseOnly.length,
      unclosedCot,
      reason: unclosedCot
        ? `检测到思维链标签（如 <think_nya>）未闭合且缺少正文（有效正文仅 ${proseOnly.length} 字），疑似思考过长被截断`
        : `检测到回复仅包含思维链而无实际正文内容（有效正文仅 ${proseOnly.length} 字）`,
    };
  }
  return { ok: true, proseChars: proseOnly.length, unclosedCot };
}

export type FloorSegment =
  | { kind: 'text'; content: string }
  | { kind: 'html'; html: string }
  | { kind: 'widget'; html: string; title?: string };

function escapeRegexChars(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const BOUNDED_QUOTE_PAIRS: ReadonlyArray<[string, string]> = [
  ['「', '」'],
  ['『', '』'],
  ['“', '”'],
];

/**
 * Prevents pathological dialogue regexes such as `/「[\s\S]*?（([\s\S]*?)）」/gm` from bridging
 * across a closing quote (`」`) when an earlier dialogue line lacks `（...）`, which would otherwise
 * swallow entire paragraphs of story prose and rip open downstream `<!DOCTYPE html>` widgets.
 * `[^「」]` still matches `\r` and `\n`, so multi-line bilingual quotes inside a single `「...」` keep working.
 */
export function constrainUnboundedPairedQuotePattern(body: string): string {
  for (const [openQ, closeQ] of BOUNDED_QUOTE_PAIRS) {
    if (body.startsWith(openQ) && body.endsWith(closeQ) && /\[\\[sS]\\[sS]\]/.test(body)) {
      const inner = body.slice(openQ.length, body.length - closeQ.length);
      // Skip if the inner pattern explicitly references the quote characters itself
      if (!inner.includes(openQ) && !inner.includes(closeQ)) {
        const safeCharClass = `[^${openQ}${closeQ}]`;
        return `${openQ}${inner.replace(/\[\\[sS]\\[sS]\]/g, safeCharClass)}${closeQ}`;
      }
    }
  }
  return body;
}

/**
 * Parses a SillyTavern regex string (either `/pattern/flags` or bare `pattern`).
 */
export function parseStRegex(rawPattern: string): RegExp | null {
  if (!rawPattern) return null;
  const trimmed = rawPattern.trim();
  if (!trimmed) return null;

  const slashMatch = trimmed.match(/^\/([\s\S]+)\/([gimsuyd]*)$/);
  try {
    if (slashMatch) {
      return new RegExp(constrainUnboundedPairedQuotePattern(slashMatch[1]), slashMatch[2]);
    }
    return new RegExp(constrainUnboundedPairedQuotePattern(trimmed), 'g');
  } catch {
    return null;
  }
}

function applyTrimStrings(value: string, trimStrings?: string[]): string {
  if (!trimStrings || trimStrings.length === 0 || !value) return value;
  let out = value;
  for (const t of trimStrings) {
    if (!t) continue;
    out = out.split(t).join('');
  }
  return out;
}

function shouldRunScript(script: RegexScript, opts: RegexRunOptions): boolean {
  if (script.disabled) return false;
  if (!script.findRegex || !script.findRegex.trim()) return false;

  // Placement check (if placement is non-empty, must include opts.placement)
  if (Array.isArray(script.placement) && script.placement.length > 0) {
    if (!script.placement.includes(opts.placement)) return false;
  }

  // Target check: ST semantics
  // - markdownOnly=true, promptOnly=false -> display only
  // - markdownOnly=false, promptOnly=true -> prompt only
  // - both true or both false -> runs on both
  const md = Boolean(script.markdownOnly);
  const pr = Boolean(script.promptOnly);
  if (opts.target === 'display' && pr && !md) return false;
  if (opts.target === 'prompt' && md && !pr) return false;

  // Depth check (inclusive bounds, matching ST regex engine)
  if (typeof script.minDepth === 'number' && !Number.isNaN(script.minDepth)) {
    if (opts.depth < script.minDepth) return false;
  }
  if (typeof script.maxDepth === 'number' && !Number.isNaN(script.maxDepth)) {
    if (opts.depth > script.maxDepth) return false;
  }

  return true;
}

const RENDERED_HTML_WIDGET_RE =
  /```(?:html)?[ \t]*\r?\n\s*(?:<!doctype\s+html[\s\S]*?<\/html>|<html\b[\s\S]*?<\/html>)\s*\r?\n?```|(?:<!doctype\s+html[\s\S]*?<\/html>|<html\b[\s\S]*?<\/html>)/gi;

const EXPLICIT_HTML_DOC_TARGET_RE = /(?:<!doctype|<\s*\/?\s*(?:html|head|style|script)\b|```)/i;

/**
 * Executes a list of SillyTavern regex scripts in order, honoring placement,
 * markdownOnly/promptOnly, minDepth/maxDepth, trimStrings, {{match}}, and substituteRegex.
 * Automatically isolates already-expanded full `<!DOCTYPE html>...</html>` widgets from
 * subsequent prose-level regexes so card dialogue/cleanup scripts cannot corrupt CSS/JS widgets.
 */
export function applyRegexScripts(
  input: string,
  scripts: RegexScript[],
  opts: RegexRunOptions,
): string {
  if (!input || !scripts || scripts.length === 0) return input;

  let text = input;

  for (const script of scripts) {
    if (!shouldRunScript(script, opts)) continue;

    let patternStr = script.findRegex;
    if (opts.macroCtx && (script.substituteRegex === 1 || script.substituteRegex === 2)) {
      if (script.substituteRegex === 2) {
        // ESCAPED mode: escape ONLY the macro replacement values, preserving regex metacharacters in findRegex
        patternStr = patternStr.replace(/\{\{[^{}]+\}\}/g, (macroToken) =>
          escapeRegexChars(evaluateMacros(macroToken, opts.macroCtx!)),
        );
      } else {
        patternStr = evaluateMacros(patternStr, opts.macroCtx);
      }
    }

    const regex = parseStRegex(patternStr);
    if (!regex) continue;

    const rawReplace = script.replaceString ?? '';
    const trimStrings = script.trimStrings;

    const freezeHtmlWidgets =
      !EXPLICIT_HTML_DOC_TARGET_RE.test(patternStr) && /(?:<!doctype\s+html|<html\b)/i.test(text);
    const frozenWidgets: string[] = [];
    const workingText = freezeHtmlWidgets
      ? text.replace(RENDERED_HTML_WIDGET_RE, (widgetBlock) => {
          const idx = frozenWidgets.length;
          frozenWidgets.push(widgetBlock);
          return `\u0000TAVERN_HTML_WIDGET_${idx}\u0000`;
        })
      : text;

    try {
      const replacedText = workingText.replace(regex, (...args: unknown[]) => {
        const fullMatch = String(args[0] ?? '');
        const lastArg = args[args.length - 1];
        const namedGroups: Record<string, string | undefined> | null =
          lastArg && typeof lastArg === 'object' ? (lastArg as Record<string, string | undefined>) : null;
        const positionalEnd = namedGroups ? args.length - 3 : args.length - 2;

        // Extract positional capture groups (before offset, source string, and optional named groups)
        const groups: string[] = [];
        for (let i = 1; i < positionalEnd; i++) {
          const g = args[i];
          if (typeof g === 'string') {
            groups.push(applyTrimStrings(g, trimStrings));
          } else if (typeof g === 'number') {
            break;
          } else {
            groups.push('');
          }
        }

        const trimmedMatch = applyTrimStrings(fullMatch, trimStrings);

        // Single-pass replacement on rawReplace so `$` sequences inside matched prose are never re-interpreted,
        // `$$` unescapes to literal `$`, `$&` / `{{match}}` resolve safely, and `$<name>` named captures work.
        let replaced = rawReplace.replace(
          /\{\{match\}\}|\$\$|\$&|\$<([^>]+)>|\$(\d{1,2})/gi,
          (tok, namedRef: string | undefined, numRef: string | undefined) => {
            if (tok.toLowerCase() === '{{match}}') return trimmedMatch;
            if (tok === '$$') return '$';
            if (tok === '$&') return trimmedMatch;
            if (namedRef !== undefined) {
              if (namedGroups && Object.prototype.hasOwnProperty.call(namedGroups, namedRef)) {
                return applyTrimStrings(String(namedGroups[namedRef] ?? ''), trimStrings);
              }
              return tok;
            }
            if (numRef !== undefined) {
              const idx = Number(numRef) - 1;
              if (idx >= 0 && idx < groups.length) {
                return groups[idx] ?? '';
              }
              return tok;
            }
            return tok;
          },
        );

        // Evaluate macros on rawReplace template markers BEFORE interpolating captured prose,
        // or safely evaluate without dollar-sign re-interpretation on `<user>`/`<char>`.
        if (opts.macroCtx) {
          if (replaced.includes('{{')) {
            replaced = evaluateMacros(replaced, opts.macroCtx);
          }
          if (/<(?:user|char)>/i.test(replaced)) {
            replaced = replaced
              .replace(/<user>/gi, () => opts.macroCtx!.user)
              .replace(/<char>/gi, () => opts.macroCtx!.char);
          }
        }

        return replaced;
      });
      text =
        frozenWidgets.length > 0
          ? replacedText.replace(
              /\u0000TAVERN_HTML_WIDGET_(\d+)\u0000/g,
              (_m, idxStr: string) => frozenWidgets[Number(idxStr)] ?? '',
            )
          : replacedText;
    } catch {
      // Defensive: never crash on a pathological user regex
    }
  }

  return text;
}

function escapeHtmlText(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

const STANDARD_HTML_TAGS = new Set([
  'a', 'abbr', 'address', 'area', 'article', 'aside', 'audio', 'b', 'base', 'bdi', 'bdo',
  'blockquote', 'body', 'br', 'button', 'canvas', 'caption', 'center', 'cite', 'code', 'col',
  'colgroup', 'data', 'datalist', 'dd', 'del', 'details', 'dfn', 'dialog', 'div', 'dl', 'dt',
  'em', 'embed', 'fieldset', 'figcaption', 'figure', 'font', 'footer', 'form', 'h1', 'h2',
  'h3', 'h4', 'h5', 'h6', 'head', 'header', 'hgroup', 'hr', 'html', 'i', 'iframe', 'img',
  'input', 'ins', 'kbd', 'label', 'legend', 'li', 'link', 'main', 'map', 'mark', 'menu',
  'meta', 'meter', 'nav', 'noscript', 'object', 'ol', 'optgroup', 'option', 'output', 'p',
  'param', 'picture', 'pre', 'progress', 'q', 'rp', 'rt', 'ruby', 's', 'samp', 'script',
  'search', 'section', 'select', 'slot', 'small', 'source', 'span', 'strong', 'style', 'sub',
  'summary', 'sup', 'svg', 'path', 'circle', 'rect', 'line', 'polyline', 'polygon', 'g',
  'defs', 'lineargradient', 'radialgradient', 'stop', 'text', 'tspan', 'use', 'symbol',
  'clippath', 'mask', 'filter', 'table', 'tbody', 'td', 'template', 'textarea', 'tfoot',
  'th', 'thead', 'time', 'title', 'tr', 'track', 'u', 'ul', 'var', 'video', 'wbr',
]);

const PROSE_WRAPPER_TAGS = new Set([
  'content', 'story', 'narrative', 'prose', 'response', 'reply', 'dialogue', 'story_text',
  'scene_text', 'game', 'interleaving', 'output', 'text', 'chapter', 'novel', 'roleplay',
  'rp', 'main_text', 'body_text',
]);

function pickTagIcon(tagLower: string): string {
  if (/think|thought|cot|reason|mind/.test(tagLower)) return '💭';
  if (/plan|outline|draft|director|stage|beat/.test(tagLower)) return '📋';
  if (/summary|recap|memory|log|chronicle/.test(tagLower)) return '📝';
  if (/status|stat|panel|hud|sheet|state/.test(tagLower)) return '📊';
  if (/option|choice|action|branch|move/.test(tagLower)) return '🧭';
  if (/review|check|audit|eval|comment|note|disclaimer|report/.test(tagLower)) return '🔍';
  if (/background|lore|world|setting|scene/.test(tagLower)) return '📜';
  return '🏷️';
}

/**
 * Generic post-regex fallback for ANY unknown custom XML tags (from unseen presets or cards).
 * - Protects fenced code blocks and full HTML documents from modification.
 * - Unwraps generic prose container tags (e.g. `<content>`, `<narrative>`, `<story>`).
 * - Strips leftover self-closing custom placeholder tags (e.g. `<StatusPlaceHolderImpl/>`) if no regex consumed them.
 * - Folds all other non-HTML paired custom tags (`<foo_bar>...</foo_bar>`) into native zero-script `<details>` drawers
 *   so unknown preset/card metadata NEVER leaks raw into narrative prose.
 */
export function foldUnknownCustomTags(
  input: string,
  mode: 'fold' | 'keep' | 'hide' = 'fold',
): string {
  if (!input || mode === 'keep') return input;

  // 1. Freeze protected spans (fenced/inline code, full HTML docs, <style>/<script>, and <svg> so SVG <text> stays intact)
  const protectedSpans = findProtectedSpans(input, {
    fencedCode: true,
    inlineCode: true,
    htmlDocs: true,
    svgBlocks: true,
  });

  const savedFragments: string[] = [];
  let out = '';
  let cursor = 0;
  for (const span of protectedSpans) {
    if (span.start > cursor) {
      out += input.slice(cursor, span.start);
    }
    const tokenIdx = savedFragments.length;
    savedFragments.push(input.slice(span.start, span.end));
    out += `\u0000TAVERN_PROTECTED_${tokenIdx}\u0000`;
    cursor = span.end;
  }
  if (cursor < input.length) {
    out += input.slice(cursor);
  }

  const restoreFragments = (str: string): string =>
    str.replace(/\u0000TAVERN_PROTECTED_(\d+)\u0000/g, (_m, idxStr: string) => savedFragments[Number(idxStr)] ?? '');

  // 2. Strip leftover self-closing non-HTML placeholder tags (e.g. <StatusPlaceHolderImpl/>)
  out = out.replace(/<([a-zA-Z][\w:-]*)(?:\s[^>]*)?\s*\/>/g, (full, rawTag: string) => {
    const lower = rawTag.toLowerCase();
    return STANDARD_HTML_TAGS.has(lower) ? full : '';
  });

  // 3. Iteratively unwrap prose containers and fold/hide innermost custom tag pairs (case-insensitive)
  const pairedTagRe = /<([a-zA-Z][\w:-]*)(~?)(?:\s[^>]*)?>((?:(?!<\1~?(?:\s|>))[\s\S])*?)<\/\1~?>/gi;
  for (let pass = 0; pass < 6; pass++) {
    let changed = false;
    out = out.replace(pairedTagRe, (full, rawTag: string, _suffix: string, inner: string) => {
      const lower = rawTag.toLowerCase();
      // Prose wrappers take precedence over STANDARD_HTML_TAGS so `<text>` unwraps outside protected `<svg>` blocks
      if (PROSE_WRAPPER_TAGS.has(lower)) {
        changed = true;
        const body = inner.trim();
        return body ? `\n${body}\n` : '';
      }
      if (STANDARD_HTML_TAGS.has(lower)) {
        return full;
      }
      const trimmedInner = inner.trim();
      changed = true;
      if (!trimmedInner || mode === 'hide') {
        return '';
      }
      const icon = pickTagIcon(lower);
      const safeBody = escapeHtmlText(restoreFragments(trimmedInner)).replace(/\n/g, '<br/>');
      return `\n<details><summary>${icon} ${escapeHtmlText(rawTag)}</summary><div class="cot-body">${safeBody}</div></details>\n`;
    });
    if (!changed) break;
  }

  // 4. Restore protected blocks
  return restoreFragments(out);
}

/**
 * Strips potentially executable attributes/tags from static HTML fragments
 * intended for inline native rendering (e.g. `<details><summary>...</summary></details>`).
 * Defends against slash-separated attributes (`<img src=x/onerror=...>`, `<svg/onload=...>`),
 * embedded active containers (`<iframe>`, `<object>`, `<embed>`), and entity-encoded `javascript:` URIs.
 */
export function sanitizeStaticHtml(html: string): string {
  return html
    .replace(/<(script|iframe|object|embed)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<(script|iframe|object|embed)\b[^>]*\/?>/gi, '')
    .replace(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi, (full, css: string) => {
      if (/@import|javascript:|expression\s*\(/i.test(css)) return '';
      return full;
    })
    .replace(/[\s/]+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/(?:href|src|xlink:href|formaction|action)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi, (full, d?: string, s?: string, u?: string) => {
      const val = d ?? s ?? u ?? '';
      const decoded = val
        .replace(/&#x([0-9a-f]+);?/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
        .replace(/&#(\d+);?/g, (_, dec: string) => String.fromCharCode(parseInt(dec, 10)))
        .replace(/[\u0000-\u0020]+/g, '')
        .toLowerCase();
      if (decoded.startsWith('javascript:') || decoded.startsWith('vbscript:') || decoded.startsWith('data:text/html')) {
        return '';
      }
      return full;
    })
    .replace(/javascript:/gi, '');
}

function stripAtRulesForSelectorCheck(css: string): string {
  const out: string[] = [];
  let i = 0;
  let quote: string | null = null;
  while (i < css.length) {
    const ch = css[i];
    if (quote) {
      out.push(ch);
      if (ch === '\\' && i + 1 < css.length) {
        out.push(css[++i]);
      } else if (ch === quote) {
        quote = null;
      }
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out.push(ch);
      i += 1;
      continue;
    }
    if (ch === '@') {
      const rest = css.slice(i);
      const atMatch = rest.match(/^@([a-zA-Z-]+)[^{;]*(\{|;)/);
      if (atMatch) {
        const atName = atMatch[1].toLowerCase();
        const openIdx = i + atMatch[0].length - 1;
        if (atMatch[2] === ';') {
          out.push(css.slice(i, openIdx + 1));
          i = openIdx + 1;
          continue;
        }
        let depth = 1;
        let j = openIdx + 1;
        let innerQuote: string | null = null;
        while (j < css.length && depth > 0) {
          const c = css[j];
          if (innerQuote) {
            if (c === '\\') j += 1;
            else if (c === innerQuote) innerQuote = null;
          } else if (c === '"' || c === "'") {
            innerQuote = c;
          } else if (c === '{') {
            depth += 1;
          } else if (c === '}') {
            depth -= 1;
          }
          j += 1;
        }
        const blockInner = css.slice(openIdx + 1, depth === 0 ? j - 1 : j);
        if (
          atName === 'keyframes' ||
          atName === '-webkit-keyframes' ||
          atName === '-moz-keyframes' ||
          atName === 'font-face' ||
          atName === 'page'
        ) {
          i = j;
          continue;
        }
        out.push(stripAtRulesForSelectorCheck(blockInner));
        i = j;
        continue;
      }
    }
    out.push(ch);
    i += 1;
  }
  return out.join('');
}

/**
 * Returns true when an HTML fragment only contains tiny, scoped, script-free `<style>` tags
 * (e.g. inline dialogue decorators like `<style>.hhz-dialogue q{...}</style><div class="hhz-dialogue">...</div>`)
 * so it can render natively inline instead of swallowing surrounding narrative prose into an iframe widget.
 */
function isLightweightInlineStyleOnly(html: string): boolean {
  if (
    /<!doctype\s+html/i.test(html) ||
    /<html\b/i.test(html) ||
    /<script\b/i.test(html) ||
    /<(?:iframe|object|embed)\b/i.test(html) ||
    /[\s/]+on[a-z]+\s*=/i.test(html)
  ) {
    return false;
  }
  const styleBlocks = html.match(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi);
  if (!styleBlocks || styleBlocks.length === 0) return false;
  for (const block of styleBlocks) {
    if (block.length > 350) return false;
    const inner = block.replace(/^<style\b[^>]*>|<\/style\s*>$/gi, '');
    if (/@import|javascript:|expression\s*\(/i.test(inner)) return false;
    // Reject global page-level or bare element selectors that could leak into the host reader UI
    const strippedCss = stripAtRulesForSelectorCheck(inner.replace(/\/\*[\s\S]*?\*\//g, ''));
    const selectorRe = /(?:^|\})\s*([^{}@]+)\{/g;
    let selMatch: RegExpExecArray | null;
    while ((selMatch = selectorRe.exec(strippedCss)) !== null) {
      const selectors = selMatch[1].split(',').map((s) => s.trim()).filter(Boolean);
      for (const sel of selectors) {
        if (/(?:^|[\s>+~])(?:html|body|:root|\*)(?=[\s.:#[>+~]|$)/i.test(sel)) return false;
        // Every top-level selector must be scoped with a class (`.foo`) or id (`#foo`)
        if (!/[.#][a-zA-Z_-]/.test(sel)) return false;
      }
    }
  }
  // Only inline-render when the lightweight <style> block is actually interleaved with
  // trailing narrative prose paragraphs; standalone/trailing styled cards still stay isolated widgets.
  const paras = html.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  let seenStylePara = false;
  for (const para of paras) {
    if (/<style\b/i.test(para)) {
      seenStylePara = true;
    } else if (seenStylePara && !/<(?:!doctype|html|style|script|div|section|aside|article|table|nav|header|footer|blockquote)\b/i.test(para)) {
      return true;
    }
  }
  return false;
}

function needsSandboxWidget(html: string): boolean {
  if (
    /<!doctype\s+html/i.test(html) ||
    /<html\b/i.test(html) ||
    /<script\b/i.test(html) ||
    /<(?:iframe|object|embed)\b/i.test(html) ||
    /[\s/]+on[a-z]+\s*=/i.test(html)
  ) {
    return true;
  }
  if (/<style\b/i.test(html)) {
    return !isLightweightInlineStyleOnly(html);
  }
  return false;
}

function decodeBasicHtmlEntities(text: string): string {
  return text
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#(\d+);/g, (m, dec) => {
      const code = Number(dec);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
    })
    .replace(/&#x([0-9a-f]+);/gi, (m, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
    })
    .replace(/&amp;/gi, '&');
}

function extractHtmlTitle(html: string): string | undefined {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (titleMatch?.[1]?.trim()) return decodeBasicHtmlEntities(titleMatch[1].trim());
  const sumMatch = html.match(/<summary[^>]*>([\s\S]*?)<\/summary>/i);
  if (sumMatch?.[1]?.trim()) {
    return decodeBasicHtmlEntities(sumMatch[1].replace(/<[^>]+>/g, '').trim()).slice(0, 40);
  }
  return undefined;
}

const VOID_TAGS = new Set(
  'area base br col embed hr img input link meta param source track wbr'.split(' '),
);
const WIDGET_CONTAINER =
  /^(?:div|section|aside|article|table|nav|header|footer|blockquote|details|svg|form|main|p|ul|ol|pre|figure|textarea)$/;

/**
 * Scans widget markup in-place without blank-line re-joining so `<script>` template literals,
 * `<pre>`, and `<textarea>` contents stay byte-identical while locating closed prose boundaries.
 */
function scanWidgetMarkup(html: string, findProse = false): { open: boolean; boundary: number } {
  const tags = /<!--|<(\/?)([a-z][\w:-]*)(?=[\s/>])(?:[^<>"']|"[^"]*"|'[^']*')*>/gi;
  const stack: string[] = [];
  let styled = false;
  let visible = false;
  let boundary = -1;
  let match: RegExpExecArray | null;
  while ((match = tags.exec(html))) {
    if (match[0] === '<!--') {
      const end = html.indexOf('-->', tags.lastIndex);
      if (end < 0) return { open: true, boundary: -1 };
      tags.lastIndex = end + 3;
      continue;
    }
    const tag = match[2].toLowerCase();
    if (match[1]) {
      const index = stack.lastIndexOf(tag);
      if (index < 0) continue;
      stack.length = index;
    } else if (tag === 'script' || tag === 'style' || tag === 'textarea' || tag === 'title') {
      if (tag === 'style' && boundary >= 0) break;
      if (tag === 'script') boundary = -1;
      if (tag === 'style') styled = true;
      if (tag === 'textarea') visible = true;
      const close = new RegExp('</' + tag + '\\s*>', 'ig');
      close.lastIndex = tags.lastIndex;
      if (!close.exec(html)) return { open: true, boundary: -1 };
      tags.lastIndex = close.lastIndex;
    } else if (!VOID_TAGS.has(tag) && !match[0].endsWith('/>')) {
      if (WIDGET_CONTAINER.test(tag)) visible = true;
      if (STANDARD_HTML_TAGS.has(tag) || tag.includes('-')) stack.push(tag);
      continue;
    }
    if (findProse && styled && visible && !stack.length && boundary < 0) {
      const gap = /[ \t]*\r?\n[ \t]*\r?\n\s*(?=[^\s<])/y;
      gap.lastIndex = tags.lastIndex;
      if (gap.test(html)) boundary = tags.lastIndex;
    }
  }
  return { open: stack.length > 0, boundary };
}

function hasUnclosedContainerTag(fragment: string): boolean {
  return scanWidgetMarkup(fragment).open;
}

function splitTrailingProseFromWidget(htmlPart: string): { widgetHtml: string; trailing: string } {
  if (!/<style\b/i.test(htmlPart) || /(?:<!doctype\s+html|<html\b)/i.test(htmlPart)) {
    return { widgetHtml: htmlPart, trailing: '' };
  }
  const { boundary } = scanWidgetMarkup(htmlPart, true);
  return boundary < 0
    ? { widgetHtml: htmlPart, trailing: '' }
    : { widgetHtml: htmlPart.slice(0, boundary), trailing: htmlPart.slice(boundary).trimStart() };
}

/**
 * Deterministic 3-way splitter for post-regex AI floor output:
 * 1. `widget`: Fenced ```html ...``` blocks, full HTML documents, or any HTML containing `<style>`/`<script>`/event handlers -> sandbox iframe host
 * 2. `html`: Static lightweight HTML blocks (e.g., `<details>...</details>`) without styles/scripts -> native inline HTML
 * 3. `text`: Plain narrative / Markdown paragraphs -> Warm Ink Serif reader
 */
export function splitFloorSegments(input: string): FloorSegment[] {
  if (!input || !input.trim()) return [];

  const segments: FloorSegment[] = [];
  // Match in priority order:
  // 1) Fenced ```html ... ``` blocks (or bare ``` ... ``` blocks wrapping a full <!DOCTYPE html> / <html> document)
  // 2) Full <!DOCTYPE html>...</html> or <html>...</html> documents
  // 3) <details>...</details> blocks (only when NOT nested inside an unclosed outer container like <div>)
  const blockPattern =
    /```html[ \t]*\r?\n([\s\S]*?)```|```[ \t]*\r?\n(\s*(?:<!doctype\s+html|<html\b)[\s\S]*?)```|(<!doctype\s+html[\s\S]*?<\/html>|<html\b[\s\S]*?<\/html>)|(<details\b[\s\S]*?<\/details>)/gi;

  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = blockPattern.exec(input)) !== null) {
    const fencedHtml = match[1] ?? match[2];
    const fullDocHtml = match[3];
    const detailsHtml = match[4];

    // If this <details> sits inside an unclosed outer <div>/<section>/etc., skip splitting so the outer wrapper stays intact
    if (detailsHtml !== undefined && hasUnclosedContainerTag(input.slice(lastIndex, match.index))) {
      continue;
    }

    if (match.index > lastIndex) {
      const before = input.slice(lastIndex, match.index).trim();
      if (before) {
        pushTextOrHtml(segments, before);
      }
    }

    if (fencedHtml !== undefined) {
      const trimmed = fencedHtml.trim();
      if (needsSandboxWidget(trimmed)) {
        segments.push({ kind: 'widget', html: trimmed, title: extractHtmlTitle(trimmed) });
      } else {
        segments.push({ kind: 'html', html: sanitizeStaticHtml(trimmed) });
      }
    } else if (fullDocHtml !== undefined) {
      segments.push({
        kind: 'widget',
        html: fullDocHtml.trim(),
        title: extractHtmlTitle(fullDocHtml),
      });
    } else if (detailsHtml !== undefined) {
      if (needsSandboxWidget(detailsHtml)) {
        // If a <details> wrapper encloses a full HTML document (optionally fenced with ```),
        // unwrap the inner HTML document and preserve <summary> as the widget title.
        // Keeping <details> closed inside an iframe srcDoc breaks HTML5 <!doctype>/<head>
        // and causes Chromium's `element.innerText` to return "" on closed-details descendants.
        const innerDocMatch = detailsHtml.match(/(<!doctype\s+html[\s\S]*?<\/html>|<html\b[\s\S]*?<\/html>)/i);
        const summaryTitle = extractHtmlTitle(detailsHtml);
        const widgetHtml = innerDocMatch ? innerDocMatch[1].trim() : detailsHtml.trim();
        segments.push({
          kind: 'widget',
          html: widgetHtml,
          title: summaryTitle || extractHtmlTitle(widgetHtml),
        });
      } else {
        segments.push({ kind: 'html', html: sanitizeStaticHtml(detailsHtml.trim()) });
      }
    }

    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < input.length) {
    const tail = input.slice(lastIndex).trim();
    if (tail) {
      pushTextOrHtml(segments, tail);
    }
  }

  return segments;
}

function pushTextOrHtml(segments: FloorSegment[], chunk: string): void {
  while (needsSandboxWidget(chunk)) {
    // Preserve leading plain prose before the first styled/interactive HTML block so prose stays Warm Ink Serif
    const firstHtmlTag = chunk.search(
      /<(?:!doctype|html|style|script|div|section|aside|article|table|nav|header|footer|blockquote)\b/i,
    );
    if (firstHtmlTag > 0) {
      const leading = chunk.slice(0, firstHtmlTag).trim();
      if (leading) {
        pushTextOrHtml(segments, leading);
      }
      chunk = chunk.slice(firstHtmlTag).trim();
    }
    const { widgetHtml, trailing } = splitTrailingProseFromWidget(chunk);
    segments.push({ kind: 'widget', html: widgetHtml, title: extractHtmlTitle(widgetHtml) });
    if (!trailing) return;
    chunk = trailing;
  }
  // If chunk contains inline lightweight HTML wrapper tags like <div style=...> or <table>,
  // split on blank lines (preserving multi-line open HTML containers) so surrounding plain prose
  // paragraphs stay `kind: 'text'` and keep Warm Ink Serif Markdown rendering.
  if (/<(div|section|blockquote|table|aside|article|figure|hr|style)\b/i.test(chunk)) {
    const rawParas = chunk.split(/\n{2,}/);
    const mergedParas: string[] = [];
    for (const p of rawParas) {
      const trimmed = p.trim();
      if (!trimmed) continue;
      if (mergedParas.length > 0 && hasUnclosedContainerTag(mergedParas[mergedParas.length - 1])) {
        mergedParas[mergedParas.length - 1] += `\n\n${trimmed}`;
      } else {
        mergedParas.push(trimmed);
      }
    }
    let textBuf: string[] = [];
    const flushText = () => {
      if (textBuf.length > 0) {
        segments.push({ kind: 'text', content: textBuf.join('\n\n') });
        textBuf = [];
      }
    };
    for (const para of mergedParas) {
      if (/<(div|section|blockquote|table|aside|article|figure|hr|style)\b/i.test(para)) {
        flushText();
        segments.push({ kind: 'html', html: sanitizeStaticHtml(para) });
      } else {
        textBuf.push(para);
      }
    }
    flushText();
    return;
  }
  segments.push({ kind: 'text', content: chunk });
}
