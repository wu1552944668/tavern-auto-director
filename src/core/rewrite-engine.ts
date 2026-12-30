export const VERIDIS_REWRITE_COMPAT_VERSION = '3.6.3';

export type RewriteScopeTagMode = 'protect' | 'cleanse-inside';

export interface RewriteScopeTagGroup {
  id: string;
  name?: string;
  enabled?: boolean;
}

export interface RewriteScopeTag {
  id?: string;
  startTag: string;
  endTag?: string;
  label?: string;
  enabled?: boolean;
  groupId?: string;
  builtinKey?: string;
  builtin?: boolean;
}

export interface RewriteSubRule {
  enabled?: boolean;
  mode?: 'text' | 'simple' | 'regex' | string;
  rewriteMode?: 'program' | 'ai' | string;
  remark?: string;
  targets?: string[];
  replacements?: string[];
  aiPromptTemplate?: string;
}

export interface RewriteRuleGroup {
  name: string;
  enabled?: boolean;
  subRules?: RewriteSubRule[];
}

export interface RewritePresetData {
  rules?: RewriteRuleGroup[];
  scopeTagMode?: 'protect' | 'cleanse-inside' | 'only' | string;
  scopeTags?: RewriteScopeTag[];
  scopeTagGroups?: RewriteScopeTagGroup[];
  aiRewrite?: {
    protectXmlComments?: boolean;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface RewriteDocument {
  activePreset?: string;
  defaultPreset?: string;
  presets?: Record<string, RewritePresetData | RewriteRuleGroup[]>;
  rules?: RewriteRuleGroup[];
  scopeTagMode?: 'protect' | 'cleanse-inside' | 'only' | string;
  scopeTags?: RewriteScopeTag[];
  scopeTagGroups?: RewriteScopeTagGroup[];
  scopeTagBuiltinDismissed?: string[];
  skipUserMessages?: boolean;
  aiRewrite?: {
    protectXmlComments?: boolean;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

interface TextTargetEntry {
  target: string;
  replacements: string[];
  pattern: string;
}

interface CompiledProcessor {
  kind: 'text' | 'simple' | 'regex';
  regex: RegExp;
  replacements?: string[];
  replacerMap?: Record<string, string[]>;
  targetEntries?: TextTargetEntry[];
}

interface NormalizedScopeTag {
  id: string;
  startTag: string;
  endTag: string;
  label?: string;
  enabled: boolean;
  groupId: string;
  builtinKey?: string;
  builtin?: boolean;
}

export interface CompiledRewritePlan {
  compatVersion: string;
  presetName: string;
  processors: CompiledProcessor[];
  scopeTagMode: RewriteScopeTagMode;
  scopeTags: NormalizedScopeTag[];
  protectXmlComments: boolean;
  ruleGroupCount: number;
  subRuleCount: number;
  textTargetCount: number;
  simpleCount: number;
  regexCount: number;
}

const DEFAULT_SCOPE_TAG_GROUP_ID = 'default';
const SIMPLE_WILDCARD_STOP_CHARS = ',，。.!?！？；;\n';
const REGEX_LITERAL_ALLOWED_FLAGS = new Set(['d', 'g', 'i', 'm', 's', 'u', 'v', 'y']);
const RANDOM_MACRO_PATTERN = /\{\{random::([^{}]*)\}\}/g;
const XML_COMMENT_PATTERN = /<!--[\s\S]*?-->/g;
const HTML_FENCE_PATTERN = /```html\b[\s\S]*?```/gi;
const MVU_UPDATE_BLOCK_PATTERN = /<(update(?:variable)?)(?:\s[^>]*)?>[\s\S]*?<\/\1>/gi;
const LEADING_BLANK_LINES_PATTERN = /(?:[^\S\r\n]*\r?\n)+[^\S\r\n]*$/;
const SCOPE_TAG_START_PATTERN = /^<([\p{L}\p{N}_:][\p{L}\p{N}\p{M}_.:~-]*)>$/u;

const DEFAULT_PROTECTED_TAGS: NormalizedScopeTag[] = [
  { id: 'builtin-update-var', startTag: '<UpdateVariable>', endTag: '</UpdateVariable>', label: 'MVU变量', enabled: true, groupId: DEFAULT_SCOPE_TAG_GROUP_ID, builtinKey: '<UpdateVariable>', builtin: true },
  { id: 'builtin-think', startTag: '<think>', endTag: '</think>', label: 'COT思维链', enabled: true, groupId: DEFAULT_SCOPE_TAG_GROUP_ID, builtinKey: '<think>', builtin: true },
  { id: 'builtin-thinking', startTag: '<thinking>', endTag: '</thinking>', label: 'COT思维链', enabled: true, groupId: DEFAULT_SCOPE_TAG_GROUP_ID, builtinKey: '<thinking>', builtin: true },
  { id: 'builtin-think-nya', startTag: '<think_nya>', endTag: '</think_nya>', label: '预设COT思维链', enabled: true, groupId: DEFAULT_SCOPE_TAG_GROUP_ID, builtinKey: '<think_nya>', builtin: true },
  { id: 'builtin-report-nya', startTag: '<report_nya>', endTag: '</report_nya>', label: '预设状态汇报', enabled: true, groupId: DEFAULT_SCOPE_TAG_GROUP_ID, builtinKey: '<report_nya>', builtin: true },
  { id: 'builtin-options', startTag: '<options>', endTag: '</options>', label: '选项块', enabled: true, groupId: DEFAULT_SCOPE_TAG_GROUP_ID, builtinKey: '<options>', builtin: true },
];

function escapeRegExpLiteral(value: string): string {
  return String(value ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildSimpleWildcardPattern(): string {
  const escapedStops = SIMPLE_WILDCARD_STOP_CHARS.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return `[^${escapedStops}]{0,15}?`;
}

/**
 * Veridis-Rewrite v3.6.3 compatible simple-mode pattern compiler:
 * - `*`: bounded non-punctuation wildcard (`[^,，。.!?！？；;\n]{0,15}?`)
 * - `?`: optional quantifier for preceding atom (literal `\?` when following `*`, `?`, or at start)
 * - `{a,b}` / `{a，b}`: escaped alternation group (metacharacters inside alternatives stay literal)
 * - all other characters are escaped literally.
 */
export function buildSimpleTargetPattern(target: string): string {
  const source = String(target ?? '');
  let pattern = '';
  let previousWasQuantifier = true;
  for (let index = 0; index < source.length;) {
    const char = source[index];
    if (char === '*') {
      pattern += buildSimpleWildcardPattern();
      previousWasQuantifier = true;
      index++;
      continue;
    }
    if (char === '?') {
      pattern += previousWasQuantifier ? '\\?' : '?';
      previousWasQuantifier = false;
      index++;
      continue;
    }
    if (char === '{') {
      const closeIndex = source.indexOf('}', index + 1);
      if (closeIndex > index) {
        const alternatives = source
          .slice(index + 1, closeIndex)
          .split(/[,，]/)
          .map((item) => item.trim())
          .filter(Boolean)
          .map((item) => escapeRegExpLiteral(item));
        if (alternatives.length > 0) {
          pattern += `(?:${alternatives.join('|')})`;
          previousWasQuantifier = false;
          index = closeIndex + 1;
          continue;
        }
      }
    }
    pattern += escapeRegExpLiteral(char);
    previousWasQuantifier = false;
    index++;
  }
  return pattern;
}

/**
 * Expands SillyTavern / Veridis-Rewrite v3.6+ `{{random::a::b::c}}` macros
 * independently within a replacement string.
 */
export function expandRandomMacros(text: string, rng: () => number = Math.random): string {
  const source = String(text ?? '');
  if (!source.includes('{{random::')) return source;
  return source.replace(RANDOM_MACRO_PATTERN, (_whole, body: string) => {
    const candidates = String(body)
      .split('::')
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
    if (candidates.length === 0) return '';
    if (candidates.length === 1) return candidates[0];
    const idx = Math.floor(rng() * candidates.length);
    return candidates[Math.max(0, Math.min(candidates.length - 1, idx))] ?? candidates[0];
  });
}

export function normalizeScopeTagMode(raw: unknown): RewriteScopeTagMode {
  return raw === 'cleanse-inside' || raw === 'only' ? 'cleanse-inside' : 'protect';
}

function findLastUnescapedSlash(text: string): number {
  for (let i = text.length - 1; i > 0; i--) {
    if (text[i] !== '/') continue;
    let backslashes = 0;
    for (let j = i - 1; j >= 0 && text[j] === '\\'; j--) backslashes++;
    if (backslashes % 2 === 0) return i;
  }
  return -1;
}

function compileRegexTarget(target: string): RegExp | null {
  const source = String(target ?? '').trim();
  if (!source) return null;
  let pattern = source;
  let flags = 'gmu';
  if (source.startsWith('/')) {
    const lastSlash = findLastUnescapedSlash(source);
    if (lastSlash <= 0) return null;
    pattern = source.slice(1, lastSlash);
    const rawFlags = source.slice(lastSlash + 1);
    let normalized = '';
    const seen = new Set<string>();
    for (const ch of rawFlags) {
      if (!REGEX_LITERAL_ALLOWED_FLAGS.has(ch) || seen.has(ch)) return null;
      seen.add(ch);
      normalized += ch;
    }
    if (!seen.has('g')) normalized += 'g';
    flags = normalized;
  }
  try {
    const regex = new RegExp(pattern, flags);
    if (regex.test('')) return null;
    regex.lastIndex = 0;
    return regex;
  } catch {
    return null;
  }
}

function normalizeScopeTagEntry(tag: RewriteScopeTag, index: number): NormalizedScopeTag | null {
  if (!tag || typeof tag !== 'object') return null;
  let rawStart = String(tag.startTag ?? '').trim();
  if (!rawStart) return null;
  if (rawStart === '<horea>') rawStart = '<horaeevent>';
  let startTag = rawStart;
  let endTag = String(tag.endTag ?? '').trim();
  if (endTag === '</horea>') endTag = '</horaeevent>';
  if (!endTag) {
    const match = rawStart.match(SCOPE_TAG_START_PATTERN);
    if (match) {
      startTag = `<${match[1]}>`;
      endTag = `</${match[1]}>`;
    } else if (!rawStart.startsWith('<') && !rawStart.endsWith('>')) {
      startTag = `<${rawStart}>`;
      endTag = `</${rawStart}>`;
    } else {
      return null;
    }
  }
  const groupId = String(tag.groupId || DEFAULT_SCOPE_TAG_GROUP_ID).trim() || DEFAULT_SCOPE_TAG_GROUP_ID;
  const rawBuiltinKey = String(tag.builtinKey ?? '').trim();
  const builtinKey = rawBuiltinKey === '<horea>' ? '<horaeevent>' : rawBuiltinKey || undefined;
  return {
    id: String(tag.id || `scope-tag-${index + 1}`),
    startTag,
    endTag,
    label: typeof tag.label === 'string' ? tag.label : undefined,
    enabled: tag.enabled !== false,
    groupId,
    builtinKey,
    builtin: tag.builtin,
  };
}

function getEffectiveScopeTags(
  rawTags: RewriteScopeTag[] | undefined,
  rawGroups: RewriteScopeTagGroup[] | undefined,
  dismissedBuiltinKeys?: string[],
): NormalizedScopeTag[] {
  if (!Array.isArray(rawTags) || rawTags.length === 0) {
    const dismissed = new Set((dismissedBuiltinKeys ?? []).map((k) => String(k).trim()));
    return DEFAULT_PROTECTED_TAGS.filter((t) => !t.builtinKey || !dismissed.has(t.builtinKey));
  }
  const disabledGroups = new Set<string>();
  if (Array.isArray(rawGroups)) {
    for (const g of rawGroups) {
      if (g && typeof g === 'object' && g.id && g.enabled === false) {
        disabledGroups.add(String(g.id).trim());
      }
    }
  }
  const dismissed = new Set(
    (dismissedBuiltinKeys ?? []).map((k) => (String(k).trim() === '<horea>' ? '<horaeevent>' : String(k).trim())),
  );
  const seen = new Set<string>();
  const out: NormalizedScopeTag[] = [];
  rawTags.forEach((raw, idx) => {
    const entry = normalizeScopeTagEntry(raw, idx);
    if (!entry || seen.has(entry.startTag)) return;
    seen.add(entry.startTag);
    if (entry.builtinKey && dismissed.has(entry.builtinKey)) return;
    const effectivelyEnabled = entry.enabled && !disabledGroups.has(entry.groupId);
    out.push({ ...entry, enabled: effectivelyEnabled });
  });
  return out;
}

function isRuleLikeObject(value: unknown): value is RewriteRuleGroup {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  return (
    Array.isArray(obj.subRules) ||
    Array.isArray(obj.targets) ||
    (typeof obj.name === 'string' && ('enabled' in obj || 'subRules' in obj))
  );
}

function extractStandaloneRuleList(payload: unknown): RewriteRuleGroup[] | null {
  if (Array.isArray(payload)) {
    return payload.filter(isRuleLikeObject);
  }
  if (!payload || typeof payload !== 'object') return null;
  const obj = payload as Record<string, unknown>;
  if ('__content__' in obj) return extractStandaloneRuleList(obj.__content__);
  if ('content' in obj) return extractStandaloneRuleList(obj.content);
  const numericKeys = Object.keys(obj)
    .filter((key) => /^\d+$/.test(key))
    .sort((a, b) => Number(a) - Number(b));
  if (numericKeys.length > 0) {
    const numericRules = numericKeys.map((k) => obj[k]).filter(isRuleLikeObject);
    if (numericRules.length > 0) return numericRules;
  }
  return null;
}

/**
 * Built-in starter anti-cliché ruleset so users can test or enable vocabulary purification
 * immediately without hunting for an external JSON file first.
 */
export function createBuiltinAntiClicheRewriteDoc(): RewriteDocument {
  const presetName = '内置·中文小说去八股精选';
  const rules: RewriteRuleGroup[] = [
    {
      name: '高频眼神与微表情去套话',
      enabled: true,
      subRules: [
        {
          enabled: true,
          mode: 'simple',
          rewriteMode: 'program',
          targets: ['瞳孔{骤然,猛地,微微}?{一缩,收缩,微缩,紧缩}'],
          replacements: ['目光微凝', '神色微敛', '眼底掠过一丝波澜', '视线倏地定住'],
        },
        {
          enabled: true,
          mode: 'simple',
          rewriteMode: 'program',
          targets: ['嘴角{勾起,扬起,掀起}一抹{不易察觉的,意味深长的,淡淡的,似笑非笑的}?弧度'],
          replacements: ['唇角微挑', '唇边浮起一点淡笑', '似笑非笑地弯了弯唇'],
        },
        {
          enabled: true,
          mode: 'simple',
          rewriteMode: 'program',
          targets: ['眼{神,眸,底}中闪过一{丝,抹}{不易察觉的}?复杂的情绪'],
          replacements: ['目光微微一顿', '神色间多了几分难辨的意味', '垂下眼睫未置可否'],
        },
      ],
    },
    {
      name: '高频氛围与生理反应去套话',
      enabled: true,
      subRules: [
        {
          enabled: true,
          mode: 'simple',
          rewriteMode: 'program',
          targets: ['空气仿佛{在这一刻}?凝固了{一般,似的}?'],
          replacements: ['四周一时静了下来', '室内只余下浅浅的呼吸声', '话音落下，一时无人接腔'],
        },
        {
          enabled: true,
          mode: 'text',
          rewriteMode: 'program',
          targets: ['不由自主地咽了口唾沫', '倒吸了一口凉气'],
          replacements: ['呼吸微滞', '心头微微一凛'],
        },
      ],
    },
  ];
  return {
    activePreset: presetName,
    presets: {
      [presetName]: { rules },
    },
    rules,
    scopeTagMode: 'protect',
    aiRewrite: { protectXmlComments: true },
  };
}

/**
 * Normalizes either a full Veridis-Rewrite v3.6.3 settings document OR a standalone
 * preset export (`RuleGroup[]`, `{ __content__ }`, `{ content }`, numeric-keyed map)
 * into a canonical `RewriteDocument`.
 */
export function normalizeRewriteDocument(
  raw: unknown,
  opts?: { existing?: RewriteDocument | null; presetName?: string },
): RewriteDocument {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    const looksLikeFullDoc =
      ('presets' in obj && obj.presets && typeof obj.presets === 'object' && !Array.isArray(obj.presets)) ||
      Array.isArray(obj.rules) ||
      'scopeTags' in obj ||
      'scopeTagMode' in obj ||
      'activePreset' in obj;
    if (looksLikeFullDoc) {
      return obj as RewriteDocument;
    }
  }
  const standaloneRules = extractStandaloneRuleList(raw);
  if (standaloneRules && standaloneRules.length > 0) {
    const presetName = (opts?.presetName || '导入预设').trim() || '导入预设';
    const base = opts?.existing && typeof opts.existing === 'object' ? { ...opts.existing } : {};
    const nextPresets = {
      ...(base.presets && typeof base.presets === 'object' && !Array.isArray(base.presets) ? base.presets : {}),
      [presetName]: { rules: standaloneRules },
    };
    return {
      ...base,
      activePreset: presetName,
      presets: nextPresets,
      rules: standaloneRules,
    };
  }
  throw new Error('词汇映射规则 JSON 格式无法识别（需为完整 Veridis-Rewrite 配置或独立规则预设）');
}

export function listRewritePresetNames(doc: RewriteDocument | null | undefined): string[] {
  if (!doc || typeof doc !== 'object') return [];
  if (!doc.presets || typeof doc.presets !== 'object' || Array.isArray(doc.presets)) return [];
  return Object.keys(doc.presets);
}

export function resolveRewriteRulesForPreset(
  doc: RewriteDocument | null | undefined,
  presetOverride?: string,
): {
  presetName: string;
  rules: RewriteRuleGroup[];
  scopeTagMode: RewriteScopeTagMode;
  scopeTags: NormalizedScopeTag[];
  protectXmlComments: boolean;
} {
  if (!doc || typeof doc !== 'object') {
    return {
      presetName: '',
      rules: [],
      scopeTagMode: 'protect',
      scopeTags: DEFAULT_PROTECTED_TAGS,
      protectXmlComments: false,
    };
  }
  const presetName = presetOverride?.trim() || doc.activePreset?.trim() || doc.defaultPreset?.trim() || '';
  const presetEntry =
    presetName && doc.presets && typeof doc.presets === 'object' ? doc.presets[presetName] : undefined;
  let rules: RewriteRuleGroup[] = [];
  let scopeTagModeRaw = doc.scopeTagMode;
  let scopeTagsRaw = doc.scopeTags;
  let scopeTagGroupsRaw = doc.scopeTagGroups;
  let protectXmlComments = doc.aiRewrite?.protectXmlComments === true;

  if (Array.isArray(presetEntry)) {
    rules = presetEntry;
  } else if (presetEntry && typeof presetEntry === 'object') {
    if (Array.isArray(presetEntry.rules)) rules = presetEntry.rules;
    if (presetEntry.scopeTagMode) scopeTagModeRaw = presetEntry.scopeTagMode;
    if (Array.isArray(presetEntry.scopeTags) && presetEntry.scopeTags.length > 0) scopeTagsRaw = presetEntry.scopeTags;
    if (Array.isArray(presetEntry.scopeTagGroups) && presetEntry.scopeTagGroups.length > 0) {
      scopeTagGroupsRaw = presetEntry.scopeTagGroups;
    }
    if (typeof presetEntry.aiRewrite?.protectXmlComments === 'boolean') {
      protectXmlComments = presetEntry.aiRewrite.protectXmlComments;
    }
  }
  if (rules.length === 0 && Array.isArray(doc.rules)) {
    rules = doc.rules;
  }
  const scopeTagMode = normalizeScopeTagMode(scopeTagModeRaw);
  const scopeTags = getEffectiveScopeTags(scopeTagsRaw, scopeTagGroupsRaw, doc.scopeTagBuiltinDismissed);
  return { presetName, rules, scopeTagMode, scopeTags, protectXmlComments };
}

export function compileRewritePlan(
  doc: RewriteDocument | null | undefined,
  opts?: { presetName?: string; includeAiFallback?: boolean },
): CompiledRewritePlan {
  const { presetName, rules, scopeTagMode, scopeTags, protectXmlComments } = resolveRewriteRulesForPreset(
    doc,
    opts?.presetName,
  );
  const textTargets: string[] = [];
  const wordToReplacements: Record<string, string[]> = Object.create(null);
  const processors: CompiledProcessor[] = [];
  let ruleGroupCount = 0;
  let subRuleCount = 0;
  let simpleCount = 0;
  let regexCount = 0;

  for (const group of rules) {
    if (!group || typeof group !== 'object' || group.enabled === false) continue;
    ruleGroupCount += 1;
    const subRules = Array.isArray(group.subRules) ? group.subRules : [];
    for (const sub of subRules) {
      if (!sub || typeof sub !== 'object' || sub.enabled === false) continue;
      const rewriteMode = sub.rewriteMode === 'ai' ? 'ai' : 'program';
      if (rewriteMode !== 'program' && !opts?.includeAiFallback) continue;
      subRuleCount += 1;

      const mode = sub.mode || 'text';
      const targets = Array.isArray(sub.targets)
        ? sub.targets.filter((t): t is string => typeof t === 'string' && t.length > 0)
        : [];
      const replacements = Array.isArray(sub.replacements) ? sub.replacements.map((r) => String(r ?? '')) : [];

      if (mode === 'text') {
        for (const t of targets) {
          textTargets.push(t);
          wordToReplacements[t] = replacements;
        }
      } else if (mode === 'simple') {
        for (const t of targets) {
          try {
            const pattern = buildSimpleTargetPattern(t);
            const testRe = new RegExp(pattern, 'gmu');
            if (testRe.test('')) continue;
            processors.push({ kind: 'simple', regex: new RegExp(pattern, 'gmu'), replacements });
            simpleCount += 1;
          } catch {
            // skip invalid pattern
          }
        }
      } else if (mode === 'regex') {
        for (const t of targets) {
          const compiled = compileRegexTarget(t);
          if (!compiled) continue;
          processors.push({ kind: 'regex', regex: compiled, replacements });
          regexCount += 1;
        }
      }
    }
  }

  if (textTargets.length > 0) {
    const uniqueSorted = [...new Set(textTargets)].sort((a, b) => b.length - a.length);
    const targetEntries: TextTargetEntry[] = uniqueSorted.map((target) => ({
      target,
      replacements: wordToReplacements[target] ?? [],
      pattern: escapeRegExpLiteral(target),
    }));
    const textRegex = new RegExp(`(${targetEntries.map((e) => e.pattern).join('|')})`, 'gmu');
    processors.unshift({
      kind: 'text',
      regex: textRegex,
      replacerMap: wordToReplacements,
      targetEntries,
    });
  }

  return {
    compatVersion: VERIDIS_REWRITE_COMPAT_VERSION,
    presetName,
    processors,
    scopeTagMode,
    scopeTags,
    protectXmlComments,
    ruleGroupCount,
    subRuleCount,
    textTargetCount: textTargets.length,
    simpleCount,
    regexCount,
  };
}

interface Range {
  start: number;
  end: number;
}

interface ScopeRange {
  start: number;
  bodyStart: number;
  bodyEnd: number;
  end: number;
  unclosed: boolean;
}

function mergeRanges(ranges: Range[]): Range[] {
  if (ranges.length <= 1) return ranges;
  const sorted = [...ranges].sort((a, b) => a.start - b.start || a.end - b.end);
  const out: Range[] = [{ ...sorted[0] }];
  for (let i = 1; i < sorted.length; i++) {
    const cur = sorted[i];
    const prev = out[out.length - 1];
    if (cur.start <= prev.end) {
      if (cur.end > prev.end) prev.end = cur.end;
    } else {
      out.push({ ...cur });
    }
  }
  return out;
}

function findNextScopeTagMatch(
  lowerText: string,
  fromIndex: number,
  enabledTags: Array<{ startLower: string; endLower: string; startLen: number; endLen: number }>,
): { index: number; tag: { startLower: string; endLower: string; startLen: number; endLen: number } } | null {
  let nextMatch: { index: number; tag: { startLower: string; endLower: string; startLen: number; endLen: number } } | null = null;
  for (const tag of enabledTags) {
    const idx = lowerText.indexOf(tag.startLower, fromIndex);
    if (idx < 0) continue;
    if (!nextMatch || idx < nextMatch.index || (idx === nextMatch.index && tag.startLen > nextMatch.tag.startLen)) {
      nextMatch = { index: idx, tag };
    }
  }
  return nextMatch;
}

function collectScopeRanges(text: string, tags: NormalizedScopeTag[]): ScopeRange[] {
  const enabledTags = tags
    .filter((t) => t.enabled && t.startTag && t.endTag)
    .map((t) => ({
      startLower: t.startTag.toLowerCase(),
      endLower: t.endTag.toLowerCase(),
      startLen: t.startTag.length,
      endLen: t.endTag.length,
    }));
  if (!text || enabledTags.length === 0) return [];

  const lowerText = text.toLowerCase();
  const ranges: ScopeRange[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    const nextMatch = findNextScopeTagMatch(lowerText, cursor, enabledTags);
    if (!nextMatch) break;
    const { index, tag } = nextMatch;
    const bodyStart = index + tag.startLen;
    const endIndex = lowerText.indexOf(tag.endLower, bodyStart);
    if (endIndex < 0) {
      ranges.push({
        start: index,
        bodyStart,
        bodyEnd: bodyStart,
        end: text.length,
        unclosed: true,
      });
      break;
    }
    const end = endIndex + tag.endLen;
    ranges.push({
      start: index,
      bodyStart,
      bodyEnd: endIndex,
      end,
      unclosed: false,
    });
    cursor = end;
  }
  return ranges;
}

function collectPatternRanges(source: string, pattern: RegExp): Range[] {
  const ranges: Range[] = [];
  pattern.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    ranges.push({ start, end });
    if (match[0].length === 0) pattern.lastIndex += 1;
  }
  pattern.lastIndex = 0;
  return ranges;
}

function collectProtectedInnerRanges(text: string, protectXmlComments: boolean): Range[] {
  const ranges: Range[] = [];
  const literal = '<StatusPlaceHolderImpl/>';
  let idx = text.indexOf(literal);
  while (idx >= 0) {
    const end = idx + literal.length;
    const blankLines = LEADING_BLANK_LINES_PATTERN.exec(text.slice(0, idx));
    const start = blankLines ? idx - blankLines[0].length : idx;
    ranges.push({ start, end });
    idx = text.indexOf(literal, end);
  }
  ranges.push(...collectPatternRanges(text, MVU_UPDATE_BLOCK_PATTERN));
  if (protectXmlComments) {
    ranges.push(...collectPatternRanges(text, XML_COMMENT_PATTERN));
    ranges.push(...collectPatternRanges(text, HTML_FENCE_PATTERN));
  }
  return mergeRanges(ranges);
}

function pickCandidate(replacements: string[] | undefined, rng: () => number): string {
  if (!Array.isArray(replacements) || replacements.length === 0) return '';
  if (replacements.length === 1) return replacements[0] ?? '';
  const idx = Math.floor(rng() * replacements.length);
  return replacements[Math.max(0, Math.min(replacements.length - 1, idx))] ?? '';
}

function renderRegexReplacementTemplate(template: string, captures: string[]): string {
  let out = '';
  for (let i = 0; i < template.length; i++) {
    const ch = template[i];
    if (ch === '\\') {
      const next = template[i + 1];
      if (next === undefined) {
        out += '\\';
        continue;
      }
      if (next === 'n') out += '\n';
      else if (next === 'r') out += '\r';
      else if (next === 't') out += '\t';
      else if (next === '\\') out += '\\';
      else if (next === '$') out += '$';
      else out += `\\${next}`;
      i++;
      continue;
    }
    if (ch === '$') {
      const d1 = template[i + 1];
      if (d1 && /[1-9]/.test(d1)) {
        let digits = d1;
        const d2 = template[i + 2];
        if (d2 && /\d/.test(d2)) digits += d2;
        out += captures[Number(digits) - 1] ?? '';
        i += digits.length;
        continue;
      }
    }
    out += ch;
  }
  return out;
}

function applyProcessorsToSegment(
  segment: string,
  processors: CompiledProcessor[],
  protectXmlComments: boolean,
  rng: () => number,
): { text: string; replacements: number } {
  if (!segment || processors.length === 0) return { text: segment, replacements: 0 };
  let text = segment;
  let replacements = 0;
  for (const proc of processors) {
    proc.regex.lastIndex = 0;
    const protectedInner = collectProtectedInnerRanges(text, protectXmlComments);
    let delta = 0;
    text = text.replace(proc.regex, (match, ...args: unknown[]) => {
      const hasNamed = typeof args[args.length - 1] === 'object' && args[args.length - 1] !== null;
      const offsetArg = args[args.length - (hasNamed ? 3 : 2)];
      const rawOffset = typeof offsetArg === 'number' ? offsetArg : -1;
      if (rawOffset >= 0 && protectedInner.length > 0) {
        const start = rawOffset + delta;
        const end = start + match.length;
        if (protectedInner.some((r) => start < r.end && r.start < end)) return match;
      }
      let nextVal = '';
      if (proc.kind === 'text') {
        nextVal = expandRandomMacros(pickCandidate(proc.replacerMap?.[match], rng), rng);
      } else if (proc.kind === 'simple') {
        nextVal = expandRandomMacros(pickCandidate(proc.replacements, rng), rng);
      } else {
        const trailing = hasNamed ? 3 : 2;
        const captures = args
          .slice(0, Math.max(0, args.length - trailing))
          .map((x) => (typeof x === 'string' ? x : ''));
        const rendered = renderRegexReplacementTemplate(pickCandidate(proc.replacements, rng), captures);
        nextVal = expandRandomMacros(rendered, rng);
      }
      if (nextVal !== match) {
        replacements += 1;
        const d = nextVal.length - match.length;
        if (rawOffset >= 0 && d !== 0 && protectedInner.length > 0) {
          const s = rawOffset + delta;
          const e = s + match.length;
          for (const r of protectedInner) {
            if (r.start >= e) {
              r.start += d;
              r.end += d;
            }
          }
        }
        delta += d;
      }
      return nextVal;
    });
  }
  return { text, replacements };
}

/**
 * Deterministic PRNG (Mulberry32) so paired narrative/displayNarrative rewrites
 * on the same floor draw the exact same random replacement sequence.
 */
export function createDeterministicRewriteRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function applyRewriteText(
  input: string,
  plan: CompiledRewritePlan,
  opts?: { rng?: () => number },
): { text: string; replacements: number } {
  if (!input || plan.processors.length === 0) return { text: input, replacements: 0 };
  const rng = opts?.rng ?? Math.random;
  const enabledTags = plan.scopeTags.filter((t) => t.enabled);
  const shouldCleanseInside = plan.scopeTagMode === 'cleanse-inside';

  if (enabledTags.length === 0) {
    if (shouldCleanseInside) return { text: input, replacements: 0 };
    return applyProcessorsToSegment(input, plan.processors, plan.protectXmlComments, rng);
  }

  const scopeRanges = collectScopeRanges(input, enabledTags);
  if (scopeRanges.length === 0) {
    if (shouldCleanseInside) return { text: input, replacements: 0 };
    return applyProcessorsToSegment(input, plan.processors, plan.protectXmlComments, rng);
  }

  let out = '';
  let cursor = 0;
  let totalReplacements = 0;

  const appendSegment = (start: number, end: number, shouldTransform: boolean) => {
    if (end <= start) return;
    const seg = input.slice(start, end);
    if (!shouldTransform) {
      out += seg;
      return;
    }
    const res = applyProcessorsToSegment(seg, plan.processors, plan.protectXmlComments, rng);
    out += res.text;
    totalReplacements += res.replacements;
  };

  for (const r of scopeRanges) {
    if (r.start > cursor) appendSegment(cursor, r.start, !shouldCleanseInside);
    appendSegment(r.start, r.bodyStart, false);
    if (r.unclosed) {
      appendSegment(r.bodyStart, r.end, false);
    } else {
      appendSegment(r.bodyStart, r.bodyEnd, shouldCleanseInside);
      appendSegment(r.bodyEnd, r.end, false);
    }
    cursor = r.end;
  }
  if (cursor < input.length) appendSegment(cursor, input.length, !shouldCleanseInside);

  return { text: out, replacements: totalReplacements };
}

export function summarizeRewriteDocument(doc: RewriteDocument | null | undefined, activePresetOverride?: string) {
  const presets = listRewritePresetNames(doc);
  const plan = compileRewritePlan(doc, { presetName: activePresetOverride });
  return {
    compatVersion: plan.compatVersion,
    hasDocument: Boolean(doc && (presets.length > 0 || (doc.rules?.length ?? 0) > 0)),
    activePreset: plan.presetName,
    presets,
    scopeTagMode: plan.scopeTagMode,
    scopeTagCount: plan.scopeTags.filter((t) => t.enabled).length,
    protectXmlComments: plan.protectXmlComments,
    ruleGroupCount: plan.ruleGroupCount,
    subRuleCount: plan.subRuleCount,
    processorCount: plan.processors.length,
    textTargetCount: plan.textTargetCount,
    simpleCount: plan.simpleCount,
    regexCount: plan.regexCount,
  };
}
