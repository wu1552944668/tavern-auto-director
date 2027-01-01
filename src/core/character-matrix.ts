import crypto from 'node:crypto';
import { blankSpans, findProtectedSpans, removeSpans, type TextSpan } from './text-ranges.js';
import type {
  CharacterNodeState,
  PhasedStageItem,
  StoryPhasedPlan,
} from './types.js';

/** Default floors before an unrefreshed `unexpectedVariable` automatically decays/clears. */
export const DEFAULT_UNEXPECTED_VARIABLE_TTL_FLOORS = 3;

export interface PartialCharacterNodeUpdate {
  name: string;
  roleTag?: string;
  aliases?: string[];
  physicalState?: string;
  longTermPursuit?: string;
  shortTermGoal?: string;
  immediateWorryAndGrudge?: string;
  dailyNeedsAndCircle?: string;
  knowledgeAndBlindSpots?: string;
  relationalStance?: string;
  arcTension?: string;
  unexpectedVariable?: string;
  unexpectedVariableFloor?: number;
  locked?: boolean;
  presenceMode?: 'auto' | 'pinned' | 'dormant';
}

export interface CharacterMatrixFormatOptions {
  /**
   * 'director': full view of ALL characters (for director-advisor & story-plot-planner).
   * 'writer': 3-tier on-demand filtering (Active full card + Off-screen 1-line digest + Unintroduced/Dormant 0-token).
   * Defaults to 'director' unless explicitly set to 'writer'.
   */
  audience?: 'writer' | 'director';
  /** Immediate context texts (current userInput, latest 2 floors, focusRole/beat, active stage objective, directive). */
  activeScanTexts?: ReadonlyArray<string | undefined>;
  /** Historical context texts proving prior debut in this playthrough (#0 opening + earlier committed floors). */
  historyScanTexts?: ReadonlyArray<string | undefined>;
  /** Primary card character name (treated as active unless explicitly dormant or unintroduced). */
  primaryCardName?: string;
  /** Current committed floor count (used for TTL filtering of stale unexpected variables). */
  currentFloor?: number;
}

export function cloneCharacterMatrix(
  matrix: ReadonlyArray<CharacterNodeState> | undefined,
): CharacterNodeState[] | undefined {
  if (!matrix) return undefined;
  return matrix.map((c) => ({
    ...c,
    ...(c.aliases ? { aliases: [...c.aliases] } : {}),
  }));
}

export function normalizeCharNameKey(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[\s·•・\-_（）()【】「」『』"']/g, '');
}

const CLEARED_VALUE_RE =
  /^(?:无|暂无|无明显|没有|已消解|已解决|已解除|已平复|已过去|已结束|\[已消解\]|【已消解】|\[clear\]|none|clear|null|-|—)$/i;

export function isClearedStateValue(val: string | undefined): boolean {
  if (val === undefined) return false;
  const trimmed = val.trim();
  return trimmed.length === 0 || CLEARED_VALUE_RE.test(trimmed);
}

const GENERIC_ROLE_WORDS = new Set([
  '女主',
  '男主',
  '主角',
  '配角',
  '核心',
  '路人',
  '反派',
  '学姐',
  '学妹',
  '老师',
  '前辈',
  '后辈',
  '妹妹',
  '姐姐',
  '青梅',
]);

/**
 * Generates raw candidate name/alias tokens for a single character name.
 * Note: For multi-character matrices, use `buildDisambiguatedMatrixTokenMap` so shared
 * family surnames (e.g. `雪之下雪乃` vs `雪之下阳乃`, `波岛出海` vs `波岛伊织`) are automatically removed!
 */
export function buildCharacterNameTokens(
  rawName: string,
  explicitAliases?: ReadonlyArray<string>,
): { exactTokens: string[]; subTokens: string[] } {
  const trimmed = String(rawName ?? '').trim();
  if (!trimmed) return { exactTokens: [], subTokens: [] };

  const exact = new Set<string>();
  const subs = new Set<string>();

  const parenMatch = /^([^（(]+?)\s*[（(]([^）)]+)[）)]\s*$/.exec(trimmed);
  const baseName = (parenMatch ? parenMatch[1] : trimmed).trim();
  if (baseName.length >= 1) exact.add(baseName);

  for (const al of explicitAliases ?? []) {
    const clean = al.trim();
    if (clean.length >= 2) exact.add(clean);
  }

  if (parenMatch?.[2]) {
    for (const part of parenMatch[2].split(/[\/／、,，\s]+/)) {
      const clean = part.trim();
      if (clean.length >= 2 && !GENERIC_ROLE_WORDS.has(clean)) {
        subs.add(clean);
      }
    }
  }

  const segments = baseName
    .split(/[\s·•・\/／\-_]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2);
  if (segments.length > 1) {
    for (const seg of segments) {
      subs.add(seg);
    }
  } else if (/^[\u4e00-\u9fa5]{3,6}$/.test(baseName)) {
    // Undivided CJK full name: generate surname prefix(es) and given-name suffix.
    // Shared family prefixes across siblings will be pruned by `buildDisambiguatedMatrixTokenMap`.
    subs.add(baseName.slice(0, 2));
    if (baseName.length >= 5) {
      subs.add(baseName.slice(0, 3)); // e.g. 雪之下 / 霞之丘 / 小木曾
    }
    subs.add(baseName.slice(-2)); // e.g. 雪乃 / 阳乃 / 诗羽 / 黛玉
  }

  return {
    exactTokens: Array.from(exact),
    subTokens: Array.from(subs).filter((t) => !exact.has(t)),
  };
}

/**
 * Builds per-character search tokens across the whole matrix with **automatic shared-surname / prefix disambiguation**:
 * Any sub-token shared by 2+ characters (such as `雪之`/`雪之下` for `雪之下雪乃` & `雪之下阳乃`,
 * or `波岛` for `波岛出海` & `波岛伊织`, or `泽村` for mother/daughter) is stripped so one sibling's
 * appearance never false-triggers the other sibling!
 */
export function buildDisambiguatedMatrixTokenMap(
  matrix: ReadonlyArray<CharacterNodeState>,
): Map<string, string[]> {
  const perChar = matrix.map((c) => ({
    key: normalizeCharNameKey(c.name),
    ...buildCharacterNameTokens(c.name, c.aliases),
  }));

  const subTokenOwnerCount = new Map<string, number>();
  for (const item of perChar) {
    const seenForThisChar = new Set<string>();
    for (const tk of [...item.exactTokens, ...item.subTokens]) {
      const lower = tk.toLowerCase();
      if (seenForThisChar.has(lower)) continue;
      seenForThisChar.add(lower);
      subTokenOwnerCount.set(lower, (subTokenOwnerCount.get(lower) ?? 0) + 1);
    }
  }

  const out = new Map<string, string[]>();
  for (const item of perChar) {
    const uniqueSubs = item.subTokens.filter(
      (tk) => (subTokenOwnerCount.get(tk.toLowerCase()) ?? 0) <= 1,
    );
    // Also remove any subToken that is a prefix/substring of ANOTHER character's exact name!
    const safeSubs = uniqueSubs.filter((tk) => {
      const lower = tk.toLowerCase();
      return !perChar.some(
        (other) =>
          other.key !== item.key &&
          other.exactTokens.some((et) => et.toLowerCase().includes(lower)),
      );
    });
    out.set(item.key, [...item.exactTokens, ...safeSubs]);
  }
  return out;
}

function textMentionsCharacter(blobLower: string, tokens: ReadonlyArray<string>): boolean {
  if (!blobLower || tokens.length === 0) return false;
  for (const tk of tokens) {
    const t = tk.toLowerCase();
    if (t && blobLower.includes(t)) return true;
  }
  return false;
}

function isExplicitlyUnintroducedTag(roleTag?: string): boolean {
  if (!roleTag) return false;
  return /未登场|未出场|暂未出场|远期登场/.test(roleTag);
}

function isUnexpectedVariableExpired(
  c: CharacterNodeState,
  currentFloor?: number,
  ttlFloors = DEFAULT_UNEXPECTED_VARIABLE_TTL_FLOORS,
): boolean {
  if (!c.unexpectedVariable) return false;
  if (currentFloor === undefined) return false;
  const setFloor = c.unexpectedVariableFloor ?? c.updatedAtFloor;
  if (setFloor === undefined) return false;
  return currentFloor - setFloor >= ttlFloors;
}

export interface ClassifiedCharacterMatrix {
  active: CharacterNodeState[];
  offscreen: CharacterNodeState[];
  omitted: CharacterNodeState[];
}

/**
 * Splits the playthrough's character matrix into 3 tiers for `story-writer`:
 * 1. `active`: On-screen / mentioned in recent 2 floors, current input, beat, directive, or `pinned` -> Full layers.
 * 2. `offscreen`: Previously debuted in `#0` opening or earlier floors, currently away -> 1-line compact off-screen digest.
 * 3. `omitted`: Not yet debuted in the story (or explicitly `dormant`) -> 0 tokens (excluded from writer prompt).
 */
export function classifyCharacterMatrixForWriter(
  matrix: ReadonlyArray<CharacterNodeState> | undefined,
  opts?: CharacterMatrixFormatOptions,
): ClassifiedCharacterMatrix {
  if (!matrix || matrix.length === 0) {
    return { active: [], offscreen: [], omitted: [] };
  }
  if (!opts || opts.audience !== 'writer') {
    return { active: [...matrix], offscreen: [], omitted: [] };
  }

  const activeBlob = (opts.activeScanTexts ?? [])
    .filter((s): s is string => Boolean(s && s.trim()))
    .join('\n')
    .toLowerCase();
  const historyBlob = (opts.historyScanTexts ?? [])
    .filter((s): s is string => Boolean(s && s.trim()))
    .join('\n')
    .toLowerCase();
  const primaryLower = (opts.primaryCardName ?? '').trim().toLowerCase();
  const tokenMap = buildDisambiguatedMatrixTokenMap(matrix);

  const active: CharacterNodeState[] = [];
  const offscreen: CharacterNodeState[] = [];
  const omitted: CharacterNodeState[] = [];

  for (const c of matrix) {
    if (c.presenceMode === 'dormant') {
      omitted.push(c);
      continue;
    }
    if (c.presenceMode === 'pinned') {
      active.push(c);
      continue;
    }

    const key = normalizeCharNameKey(c.name);
    const tokens = tokenMap.get(key) ?? [c.name];
    const inActive = textMentionsCharacter(activeBlob, tokens);
    const matchesPrimaryCard =
      Boolean(primaryLower) &&
      !isExplicitlyUnintroducedTag(c.roleTag) &&
      (key === normalizeCharNameKey(primaryLower) ||
        (tokens.some((tk) => tk.toLowerCase() === primaryLower) && matrix.length <= 3));

    if (inActive || matchesPrimaryCard) {
      active.push(c);
      continue;
    }

    const inHistory =
      !isExplicitlyUnintroducedTag(c.roleTag) &&
      (textMentionsCharacter(historyBlob, tokens) || textMentionsCharacter(activeBlob, tokens));
    if (inHistory) {
      offscreen.push(c);
    } else {
      omitted.push(c);
    }
  }

  if (active.length === 0 && offscreen.length === 0) {
    const candidates = omitted.filter(
      (c) => c.presenceMode !== 'dormant' && !isExplicitlyUnintroducedTag(c.roleTag),
    );
    const promoted = candidates.slice(0, 3);
    if (promoted.length > 0) {
      const promotedSet = new Set(promoted);
      return {
        active: promoted,
        offscreen: [],
        omitted: omitted.filter((c) => !promotedSet.has(c)),
      };
    }
  }

  return { active, offscreen, omitted };
}

/**
 * Automatically expires stale `unexpectedVariable` fields older than `ttlFloors` across unlocked characters.
 */
export function expireStaleCharacterVariables(
  matrix: ReadonlyArray<CharacterNodeState> | undefined,
  currentFloor: number,
  ttlFloors = DEFAULT_UNEXPECTED_VARIABLE_TTL_FLOORS,
): { matrix: CharacterNodeState[]; expiredAny: boolean } {
  if (!matrix || matrix.length === 0) return { matrix: [], expiredAny: false };
  let expiredAny = false;
  const next = matrix.map((c) => {
    if (!c.locked && isUnexpectedVariableExpired(c, currentFloor, ttlFloors)) {
      expiredAny = true;
      const copy = { ...c };
      delete copy.unexpectedVariable;
      delete copy.unexpectedVariableFloor;
      return copy;
    }
    return { ...c };
  });
  return { matrix: next, expiredAny };
}

/**
 * Merges full or partial character node state updates into the existing matrix.
 * - Matches characters by normalized name.
 * - Supports explicit clearing (`[已消解]` / `无` / empty) for `unexpectedVariable` & `immediateWorryAndGrudge`.
 * - Auto-expires stale `unexpectedVariable` older than `DEFAULT_UNEXPECTED_VARIABLE_TTL_FLOORS` when `currentFloor` advances.
 * - Respects `locked === true` on automated model updates unless `fromUserUi === true`.
 */
export function mergeCharacterMatrix(
  existing: ReadonlyArray<CharacterNodeState> | undefined,
  incoming: ReadonlyArray<PartialCharacterNodeUpdate>,
  currentFloor?: number,
  opts?: { fromUserUi?: boolean; replaceAll?: boolean; ttlFloors?: number },
): CharacterNodeState[] {
  const base: CharacterNodeState[] = opts?.replaceAll
    ? []
    : (existing ?? []).map((c) => ({ ...c, ...(c.aliases ? { aliases: [...c.aliases] } : {}) }));

  const updatedKeysThisCall = new Set<string>();

  for (const raw of incoming) {
    const cleanName = String(raw.name ?? '').trim();
    if (!cleanName) continue;
    const key = normalizeCharNameKey(cleanName);
    if (!key) continue;

    const idx = base.findIndex((c) => normalizeCharNameKey(c.name) === key);
    if (idx >= 0) {
      const prev = base[idx];
      if (prev.locked && !opts?.fromUserUi) {
        continue;
      }

      let nextWorry = prev.immediateWorryAndGrudge;
      if (raw.immediateWorryAndGrudge !== undefined) {
        const w = raw.immediateWorryAndGrudge.trim();
        if (isClearedStateValue(w)) {
          nextWorry = '原有情绪疙瘩已消解，当前心态平稳';
        } else if (w) {
          nextWorry = w;
        }
      }

      let nextUnexpected = prev.unexpectedVariable;
      let nextUnexpectedFloor = prev.unexpectedVariableFloor;
      if (raw.unexpectedVariable !== undefined) {
        const uv = raw.unexpectedVariable.trim();
        if (isClearedStateValue(uv)) {
          nextUnexpected = undefined;
          nextUnexpectedFloor = undefined;
        } else {
          nextUnexpected = uv;
          nextUnexpectedFloor =
            raw.unexpectedVariableFloor ?? currentFloor ?? prev.unexpectedVariableFloor ?? 0;
          updatedKeysThisCall.add(key);
        }
      }

      let nextStance = prev.relationalStance;
      if (raw.relationalStance !== undefined) {
        const rs = raw.relationalStance.trim();
        nextStance = isClearedStateValue(rs) ? undefined : rs;
      }

      let nextArc = prev.arcTension;
      if (raw.arcTension !== undefined) {
        const at = raw.arcTension.trim();
        nextArc = isClearedStateValue(at) ? undefined : at;
      }

      let nextPhysical = prev.physicalState;
      if (raw.physicalState !== undefined) {
        const ps = raw.physicalState.trim();
        nextPhysical = isClearedStateValue(ps) ? '身体无恙、衣着整洁' : ps;
      }

      base[idx] = {
        ...prev,
        name: cleanName,
        ...(raw.roleTag !== undefined && raw.roleTag.trim() ? { roleTag: raw.roleTag.trim() } : {}),
        ...(raw.aliases !== undefined ? { aliases: raw.aliases.map((a) => a.trim()).filter(Boolean) } : {}),
        physicalState: nextPhysical,
        ...(raw.longTermPursuit !== undefined && raw.longTermPursuit.trim()
          ? { longTermPursuit: raw.longTermPursuit.trim() }
          : {}),
        ...(raw.shortTermGoal !== undefined && raw.shortTermGoal.trim()
          ? { shortTermGoal: raw.shortTermGoal.trim() }
          : {}),
        immediateWorryAndGrudge: nextWorry,
        ...(raw.dailyNeedsAndCircle !== undefined && raw.dailyNeedsAndCircle.trim()
          ? { dailyNeedsAndCircle: raw.dailyNeedsAndCircle.trim() }
          : {}),
        ...(raw.knowledgeAndBlindSpots !== undefined && raw.knowledgeAndBlindSpots.trim()
          ? { knowledgeAndBlindSpots: raw.knowledgeAndBlindSpots.trim() }
          : {}),
        relationalStance: nextStance,
        arcTension: nextArc,
        unexpectedVariable: nextUnexpected,
        unexpectedVariableFloor: nextUnexpected ? nextUnexpectedFloor : undefined,
        ...(raw.locked !== undefined ? { locked: raw.locked } : {}),
        ...(raw.presenceMode !== undefined ? { presenceMode: raw.presenceMode } : {}),
        ...(currentFloor !== undefined ? { updatedAtFloor: currentFloor } : {}),
      };
    } else {
      const uvRaw = raw.unexpectedVariable?.trim();
      const hasUv = Boolean(uvRaw && !isClearedStateValue(uvRaw));
      if (hasUv) updatedKeysThisCall.add(key);
      const rsRaw = raw.relationalStance?.trim();
      const hasRs = Boolean(rsRaw && !isClearedStateValue(rsRaw));
      const arcRaw = raw.arcTension?.trim();
      const hasArc = Boolean(arcRaw && !isClearedStateValue(arcRaw));
      const physRaw = raw.physicalState?.trim();
      const hasPhys = Boolean(physRaw && !isClearedStateValue(physRaw));
      const worryRaw = raw.immediateWorryAndGrudge?.trim();
      base.push({
        name: cleanName,
        ...(raw.roleTag?.trim() ? { roleTag: raw.roleTag.trim() } : {}),
        ...(raw.aliases?.length ? { aliases: raw.aliases.map((a) => a.trim()).filter(Boolean) } : {}),
        ...(hasPhys ? { physicalState: physRaw } : {}),
        longTermPursuit: raw.longTermPursuit?.trim() || '待明确个人长线执念',
        shortTermGoal: raw.shortTermGoal?.trim() || '按自身步调推进眼前事务',
        immediateWorryAndGrudge:
          worryRaw && !isClearedStateValue(worryRaw) ? worryRaw : '暂无明显情绪疙瘩',
        dailyNeedsAndCircle: raw.dailyNeedsAndCircle?.trim() || '维持自有日常作息与人际圈',
        knowledgeAndBlindSpots: raw.knowledgeAndBlindSpots?.trim() || '仅知晓亲历事件，不知场外隐情',
        ...(hasRs ? { relationalStance: rsRaw } : {}),
        ...(hasArc ? { arcTension: arcRaw } : {}),
        ...(hasUv
          ? {
              unexpectedVariable: uvRaw,
              unexpectedVariableFloor: raw.unexpectedVariableFloor ?? currentFloor ?? 0,
            }
          : {}),
        ...(raw.locked !== undefined ? { locked: raw.locked } : {}),
        ...(raw.presenceMode !== undefined ? { presenceMode: raw.presenceMode } : {}),
        ...(currentFloor !== undefined ? { updatedAtFloor: currentFloor } : {}),
      });
    }
  }

  // Decay stale `unexpectedVariable` on characters whose variable wasn't freshly set this floor
  if (currentFloor !== undefined && !opts?.fromUserUi) {
    const ttl = opts?.ttlFloors ?? DEFAULT_UNEXPECTED_VARIABLE_TTL_FLOORS;
    for (let i = 0; i < base.length; i++) {
      const c = base[i];
      const key = normalizeCharNameKey(c.name);
      if (!c.locked && !updatedKeysThisCall.has(key) && isUnexpectedVariableExpired(c, currentFloor, ttl)) {
        const cleaned = { ...c };
        delete cleaned.unexpectedVariable;
        delete cleaned.unexpectedVariableFloor;
        base[i] = cleaned;
      }
    }
  }

  return base;
}

const CHAR_BLOCK_TAG_RE =
  /<\s*(characters|char_state_update|character_matrix_delta)\b[^>]*>((?:(?!<\s*(?:characters|char_state_update|character_matrix_delta)\b)[\s\S])*?)<\/\s*\1\s*>/gi;

function mapFieldKey(rawKey: string): keyof PartialCharacterNodeUpdate | null {
  const k = rawKey.replace(/[\s🩺💭🕸️🏔️🎯🌧️☕🔒🤝🎭🎲*•\-]/g, '').toLowerCase();
  if (k === '角色' || k === '姓名' || k === '名字' || k === 'name') return 'name';
  if (k === '定位' || k === '身份' || k === '标签' || k === 'roletag') return 'roleTag';
  if (
    k.includes('身体') ||
    k.includes('生理') ||
    k.includes('体力') ||
    k.includes('体态') ||
    k.includes('衣着痕迹') ||
    k === 'physicalstate'
  ) {
    return 'physicalState';
  }
  if (k.includes('长线') || k.includes('长期追求') || k.includes('核心执念') || k === 'longtermpursuit') {
    return 'longTermPursuit';
  }
  if (
    k.includes('短期') ||
    k.includes('近期目标') ||
    k.includes('目标与困难') ||
    k.includes('本阶段行动') ||
    k === 'shorttermgoal'
  ) {
    return 'shortTermGoal';
  }
  if (
    k.includes('烦恼') ||
    k.includes('疙瘩') ||
    k.includes('情绪') ||
    k.includes('脾气') ||
    k.includes('心结') ||
    k === 'immediateworryandgrudge'
  ) {
    return 'immediateWorryAndGrudge';
  }
  if (
    k.includes('日常') ||
    k.includes('圈子') ||
    k.includes('社交动态') ||
    k.includes('社交情况') ||
    k.includes('朋友圈') ||
    k === 'dailyneedsandcircle'
  ) {
    return 'dailyNeedsAndCircle';
  }
  if (
    k.includes('认知') ||
    k.includes('盲区') ||
    k.includes('知情') ||
    k.includes('视角') ||
    k === 'knowledgeandblindspots'
  ) {
    return 'knowledgeAndBlindSpots';
  }
  if (
    k.includes('弧光') ||
    k.includes('面具') ||
    k.includes('软肋') ||
    k.includes('防线') ||
    k.includes('伪装') ||
    k.includes('真实想法') ||
    k === 'arctension'
  ) {
    return 'arcTension';
  }
  if (
    k.includes('人际') ||
    k.includes('张力') ||
    k.includes('态度') ||
    k.includes('关系') ||
    k.includes('社交问题') ||
    k.includes('社交目标') ||
    k === 'relationalstance'
  ) {
    return 'relationalStance';
  }
  if (k.includes('意外') || k.includes('变数') || k === 'unexpectedvariable') {
    return 'unexpectedVariable';
  }
  return null;
}

/**
 * Parses character state blocks from `<characters>...</characters>` or `<char_state_update>...</char_state_update>`.
 */
export function parseCharacterUpdatesFromBlockBody(body: string): PartialCharacterNodeUpdate[] {
  const results: PartialCharacterNodeUpdate[] = [];
  let current: PartialCharacterNodeUpdate | null = null;

  const flush = () => {
    if (current && current.name.trim()) {
      const hasAnyField = Boolean(
        current.physicalState !== undefined ||
          current.longTermPursuit ||
          current.shortTermGoal ||
          current.immediateWorryAndGrudge !== undefined ||
          current.dailyNeedsAndCircle ||
          current.knowledgeAndBlindSpots ||
          current.relationalStance !== undefined ||
          current.arcTension !== undefined ||
          current.unexpectedVariable !== undefined ||
          current.roleTag,
      );
      if (hasAnyField) results.push(current);
    }
    current = null;
  };

  for (const rawLine of body.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || /^---+$/.test(trimmed)) {
      continue;
    }

    const headingMatch =
      /^#{2,4}\s*([^（(\n]+?)(?:[（(]([^）)\n]+)[）)])?\s*$/.exec(trimmed) ||
      /^[\[【]\s*(?:角色\s*[:：]\s*)?([^\]】（）()\n]+?)(?:[（(]([^）)\n]+)[）)])?\s*[\]】]$/.exec(trimmed);
    if (headingMatch) {
      flush();
      current = {
        name: headingMatch[1].trim(),
        ...(headingMatch[2]?.trim() ? { roleTag: headingMatch[2].trim() } : {}),
      };
      continue;
    }

    const cleanLine = trimmed.replace(/^[-*•]\s*/, '').replace(/\*\*/g, '');
    const kvMatch = /^([^:：]{1,18})\s*[:：]\s*(.+)$/.exec(cleanLine);
    if (!kvMatch) continue;
    const mapped = mapFieldKey(kvMatch[1]);
    const val = kvMatch[2].trim();
    if (!mapped || !val) continue;

    if (mapped === 'name') {
      flush();
      current = { name: val };
      continue;
    }
    if (!current) continue;
    if (
      mapped !== 'locked' &&
      mapped !== 'presenceMode' &&
      mapped !== 'aliases' &&
      mapped !== 'unexpectedVariableFloor'
    ) {
      current[mapped] = val;
    }
  }
  flush();
  return results;
}

export function extractAndStripCharacterStateUpdates(rawText: string): {
  strippedText: string;
  updates: PartialCharacterNodeUpdate[];
} {
  if (!rawText) return { strippedText: '', updates: [] };
  // Blank out CoT blocks (<think_nya>, <think>, etc.), fenced code blocks, and inline backtick code spans
  // so a literal checklist mention like ``⑦ 确认格式：... → `<char_state_update>` `` inside <think_nya>
  // can NEVER bridge across </think_nya> and swallow the entire story prose!
  const protectedSpans = findProtectedSpans(rawText, {
    cotBlocks: true,
    fencedCode: true,
    inlineCode: true,
  });
  const scannable = blankSpans(rawText, protectedSpans);

  const updates: PartialCharacterNodeUpdate[] = [];
  const spansToStrip: TextSpan[] = [];
  for (const m of scannable.matchAll(CHAR_BLOCK_TAG_RE)) {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    const tagLower = (m[1] ?? '').toLowerCase();
    const openEnd = scannable.indexOf('>', start) + 1;
    const closeTagIdx = scannable.lastIndexOf('<', end - 1);
    const body = openEnd > 0 && closeTagIdx >= openEnd ? rawText.slice(openEnd, closeTagIdx) : (m[2] ?? '');
    const parsed = parseCharacterUpdatesFromBlockBody(body);
    updates.push(...parsed);
    // Always strip explicit <char_state_update> / <character_matrix_delta> blocks even if empty;
    // only strip <characters> when it actually contained character state fields.
    if (parsed.length > 0 || tagLower !== 'characters') {
      spansToStrip.push({ start, end });
    }
  }
  if (spansToStrip.length === 0) {
    return { strippedText: rawText.trimEnd(), updates };
  }
  const strippedText = removeSpans(rawText, spansToStrip).trimEnd();
  return { strippedText, updates };
}

function truncateCompact(s: string, maxLen = 48): string {
  const clean = s.replace(/\s+/g, ' ').trim();
  return clean.length <= maxLen ? clean : `${clean.slice(0, maxLen - 1)}…`;
}

function hasActiveGrudgeText(worry: string | undefined): boolean {
  if (!worry) return false;
  const t = worry.trim();
  return Boolean(t && !/^暂无|^无明显|^无$|^原有情绪疙瘩已消解/.test(t));
}

function formatOffscreenOneLiner(c: CharacterNodeState): string {
  const parts = [
    `🎯 短期正忙于：${truncateCompact(c.shortTermGoal, 42)}`,
    `☕ 日常/圈子：${truncateCompact(c.dailyNeedsAndCircle, 42)}`,
    hasActiveGrudgeText(c.immediateWorryAndGrudge)
      ? `🌧️ 仍有疙瘩：${truncateCompact(c.immediateWorryAndGrudge, 36)}`
      : '',
  ].filter(Boolean);
  return `- 【${c.name}】${c.roleTag ? `（${c.roleTag}）` : ''}：${parts.join(' ｜ ')}`;
}

function renderFullCharacterCardLines(
  c: CharacterNodeState,
  opts?: { isDirectorView?: boolean; currentFloor?: number; badgeSuffix?: string },
): string {
  const modeTag =
    opts?.isDirectorView && c.presenceMode === 'dormant'
      ? ' [💤休眠]'
      : opts?.isDirectorView && c.presenceMode === 'pinned'
        ? ' [📌常驻]'
        : '';
  const suffix = opts?.badgeSuffix ? ` ${opts.badgeSuffix}` : '';
  const header = `### 【${c.name}】${c.roleTag ? `（${c.roleTag}）` : ''}${modeTag}${suffix}${c.updatedAtFloor !== undefined ? ` · 更新于 #${c.updatedAtFloor} 楼` : ''}`;
  const showUv = Boolean(c.unexpectedVariable && !isUnexpectedVariableExpired(c, opts?.currentFloor));
  const cardLines = [
    header,
    c.physicalState ? `- 🩺 身体与生理状态：${c.physicalState}` : '',
    `- 🎯 近期目标与现实困难：${c.shortTermGoal}`,
    `- 💭 小情绪与心结：${c.immediateWorryAndGrudge}`,
    c.arcTension ? `- 🎭 面具与弧光张力：${c.arcTension}` : '',
    `- 🔒 认知视角与盲区：${c.knowledgeAndBlindSpots}`,
    `- 🕸️ 社交圈动态与日常：${c.dailyNeedsAndCircle}`,
    c.relationalStance ? `- 🤝 人际张力与对人态度：${c.relationalStance}` : '',
    `- 🏔️ 长线追求：${c.longTermPursuit}`,
    showUv ? `- 🎲 突遭意外/变数：${c.unexpectedVariable}` : '',
  ].filter(Boolean);
  return cardLines.join('\n');
}

/**
 * Emitted to `story-writer` on Floor #1 (or whenever `characterMatrix` is still empty `0 人`)
 * so every playthrough automatically obeys the 4 character-agency laws and auto-creates initial
 * state cards for on-screen characters on Floor #1 without any manual UI button click!
 */
export function buildAutoSeedCharacterAgencyAndContractBlock(): string {
  return [
    '[🧭 角色主体性、跨楼连贯、本段价值与比例守恒硬锁（每层默认自动建卡与同步）]',
    '落笔时必须 100% 遵守以下五条底层戏剧与人物铁律：',
    '1. **去中心化独立圆心 · 议程不对称与态度代价守恒（严禁媚 {{user}} · 深度反媚博弈 / 严禁工具人 · 比例守恒防走极端）**：每个角色都带着自己的【长线追求】【短期目的】【日常圈子】与私心底线上桌，绝非围着 {{user}} 公转的附庸！同时严格遵循**反馈比例守恒（绝不走极端）**：① **不夸大正向（防无脑媚 {{user}}）**——一次帮忙、几句好话或一时亲近只能换来合乎性格的半步松动（如多一分好奇或局部配合），严禁一轮彻底攻略、无脑倒贴或丢掉原则；② **不夸大负向（防无端找茬）**——普通分歧或试探只产生真实的小别扭、吐槽、谈条件或适度防备，严禁无故上纲上线成深仇大恨或歇斯底里敌对。',
    '2. **跨楼无缝接力 & 本段存在价值（日常魅力与主线并重）**：开篇第一段必须**先稳稳接住上一楼最后一秒定格的现场动作、未落地的对话与紧迫扣子**（严禁悬置上一幕话头强行跳戏！）；同时明确本段的核心看点与意义——**纯粹的日常相处同样极具价值**（不必每轮硬赶大事件：通过生活琐事、冷幽默、小癖好或反差细节把**角色独特魅力**写活，或细腻沉淀**关系默契与微妙张力**，本身就是极佳的有效剧情；若是推进主线轮，则从眼前具体小事顺理成章切入主线）。',
    '3. **面具反差与情绪惯性硬锁**：刻画角色【表层防卫面具】与【深层软肋/私欲】的反差；委屈、烦躁、吃醋或戒备在未被具体行动解开前，**严禁隔轮/隔章自动清零原谅**，自然表现为冷淡、嘴硬或小脾气。',
    '4. **多视角群像与「幕间场外切镜」许可**：严格受限于每人的知情边界（严禁上帝全知配合演戏）；主现场须带出旁观者微表情或他者带滤镜反看 {{user}} 的主观视角；**当场外暗线发酵或离场角色私下有鲜明反差反应时，允许在正文末尾自然切出一小段 `150~300 字` 无 {{user}} 在场的「幕间场外切镜」**（仅在有戏可挖时点睛使用，不必每层硬塞，剧内 {{user}} 绝不知情）。',
    '5. **本层默认自动建卡结算**：当前周目尚未建立在场人物分层状态卡——请在全文最末尾（所有正文与 `<memory_summary>` 之后）为**本层实际在场/切镜出场的核心人物**自动建立初始状态卡（系统会自动存入底层状态账本并从显示正文剥离；未出场角色无需建卡）：',
    '<char_state_update>',
    '[角色: 角色名]',
    '身体状态: 体力/伤病/醉意、衣着痕迹、情动敏感余韵或私密印记（正常时简写即可）',
    '近期目标与困难: 近期主动在推进的目标 + 眼下卡在哪道现实困难/缺口上',
    '小情绪与心结: 此刻的小脾气/吃醋/委屈/心虚（未解开不自动清零）',
    '面具与真实想法: 嘴上怎么装 vs 心里真实想法/隐秘私欲（含弧光刻度）',
    '认知视角与盲区: 知道什么、还被瞒着什么',
    '社交动态与圈子: 自有圈子近期动向与日常作息需求',
    '人际张力与对人态度: 与谁有社交摩擦/把柄，对其他角色及对 {{user}} 的真实企图与态度',
    '长线追求: 核心执念/底线',
    '</char_state_update>',
  ].join('\n');
}

export function formatCharacterMatrixPromptBlock(
  matrix: ReadonlyArray<CharacterNodeState> | undefined,
  opts?: CharacterMatrixFormatOptions,
): string {
  if (!matrix || matrix.length === 0) {
    return opts?.audience === 'writer' ? buildAutoSeedCharacterAgencyAndContractBlock() : '';
  }

  const { active, offscreen } = classifyCharacterMatrixForWriter(matrix, opts);
  if (active.length === 0 && offscreen.length === 0) return '';

  const isDirectorView = !opts || opts.audience !== 'writer';

  const lines: string[] = [
    '[🧭 当前节点全员分层状态矩阵 · 角色主体性、跨楼连贯、本段价值与比例守恒硬锁]',
    '以下为当前剧情节点人物的实时状态账本。落笔与推演时必须 100% 遵守以下四条底层铁律：',
    '1. **去中心化独立圆心 · 议程不对称与态度代价守恒（严禁媚 {{user}} · 深度反媚博弈 / 严禁工具人 · 比例守恒防极端）**：每个角色都带着自己的【长线追求】【短期目的】【日常圈子】与私心算盘上桌。严格执行**反馈比例守恒（绝不走两极）**：① **防正向夸大媚 {{user}}**——一分示好或帮助只换来合乎性格的半步松动（如稍减防备、局部合作、嘴硬但动作微松），绝不因小事就无脑崇拜倒贴或瞬间丢光立场；② **防负向夸大敌对**——正常分歧或试探只产生符合性格的小别扭、吐槽、谈条件或防备，绝不无故上纲上线成深仇大恨或处处防贼。',
    '2. **跨楼无缝接力、本段价值与情绪惯性**：开篇必须**先无缝接住上一楼最后一秒定格的话头、动作与现场处境**（严禁悬置跳戏）；明确本段的核心看点（**纯粹的日常回完全有存在价值**：不硬赶主线事件，专注写出角色的独特魅力、生活烟火气与细腻关系变化同样极佳；主线轮则从眼前具体小事顺滑切入）；【眼下烦恼与情绪疙瘩】在未被具体行动真正解开前**严禁隔轮/隔章自动清零原谅**。',
    '3. **认知盲区、面具反差与他者滤镜**：严格受限于每人的【认知视角与盲区】（不在场或被瞒之事绝不未卜先知），结合【面具与弧光张力】展现表层体面与内心真实想法的反差，鼓励用角色的主观滤镜反看 {{user}}。',
    '4. **场外活人运转与「幕间场外切镜」许可**：未同场角色也在推进自己的短期目的与圈子；**当离场角色私下有鲜明反差反应、他人背着 {{user}} 密谈或场外暗线即将汇入时，允许在正文末尾（先把主现场过渡落稳后）自然带出一小段 `150~300 字` 无 {{user}} 在场的「幕间场外切镜」**（有戏可挖时点睛使用，不必每层机械附带，且剧内 {{user}} 严禁隔空获知切镜信息！）。',
  ];

  for (const c of active) {
    lines.push(renderFullCharacterCardLines(c, { isDirectorView, currentFloor: opts?.currentFloor }));
  }

  if (offscreen.length > 0) {
    const offscreenLines = [
      '### 【场外已登场角色 · 各自忙碌动向摘要（不在眼前现场，严禁强行瞬移入场；仅在顺路联络/偶遇/切平行视角时参考）】',
      ...offscreen.map(formatOffscreenOneLiner),
    ];
    lines.push(offscreenLines.join('\n'));
  }

  return lines.join('\n\n');
}

function serializeActiveCharFields(c: CharacterNodeState, currentFloor?: number): Record<string, string> {
  const showUv = Boolean(c.unexpectedVariable && !isUnexpectedVariableExpired(c, currentFloor));
  return {
    physicalState: c.physicalState ?? '',
    longTermPursuit: c.longTermPursuit,
    shortTermGoal: c.shortTermGoal,
    immediateWorryAndGrudge: c.immediateWorryAndGrudge,
    dailyNeedsAndCircle: c.dailyNeedsAndCircle,
    knowledgeAndBlindSpots: c.knowledgeAndBlindSpots,
    relationalStance: c.relationalStance ?? '',
    arcTension: c.arcTension ?? '',
    unexpectedVariable: showUv ? (c.unexpectedVariable ?? '') : '',
  };
}

/**
 * Computes compact digests of what was delivered to a fresh leased writer on Turn 1,
 * so subsequent reused turns (`turn-delta.ts`) send ONLY incremental diffs + newly active cards!
 */
export function computeCharacterMatrixDeliveryDigests(
  matrix: ReadonlyArray<CharacterNodeState> | undefined,
  opts?: CharacterMatrixFormatOptions,
): Record<string, string> {
  if (!matrix || matrix.length === 0) {
    return opts?.audience === 'writer' ? { __seed_contract__: '1' } : {};
  }
  const { active, offscreen } = classifyCharacterMatrixForWriter(matrix, opts);
  const digests: Record<string, string> = {};
  for (const c of active) {
    digests[`active:${normalizeCharNameKey(c.name)}`] = JSON.stringify(
      serializeActiveCharFields(c, opts?.currentFloor),
    );
  }
  if (offscreen.length > 0) {
    digests['__offscreen__'] = offscreen.map(formatOffscreenOneLiner).join('\n');
  }
  return digests;
}

/**
 * Formats an incremental delta of the Character Node Matrix for a REUSED leased writer (`turn-delta.ts`):
 * - Omits the 500-char static 4-law header & `<char_state_update>` boilerplate already in the writer's Turn-1 context.
 * - Emits full card ONLY for characters newly entering `active` this turn.
 * - Emits changed fields ONLY for already-`active` characters whose state shifted.
 * - Emits a 1-line departure notice when a previously `active` character moved off-screen.
 * - Emits 0 tokens when nothing changed!
 */
export function formatCharacterMatrixDeltaBlock(
  matrix: ReadonlyArray<CharacterNodeState> | undefined,
  opts: CharacterMatrixFormatOptions,
  prevDigests?: Record<string, string>,
): { text: string; nextDigests: Record<string, string> } {
  if (!matrix || matrix.length === 0) {
    if (opts.audience === 'writer' && !prevDigests?.['__seed_contract__']) {
      return {
        text: buildAutoSeedCharacterAgencyAndContractBlock(),
        nextDigests: { __seed_contract__: '1' },
      };
    }
    return { text: '', nextDigests: prevDigests ?? {} };
  }
  if (!prevDigests || Object.keys(prevDigests).length === 0) {
    const full = formatCharacterMatrixPromptBlock(matrix, opts);
    const tail = buildCharacterMatrixWriterTailContract(matrix, opts);
    return {
      text: [full, tail].filter(Boolean).join('\n\n'),
      nextDigests: computeCharacterMatrixDeliveryDigests(matrix, opts),
    };
  }

  const { active, offscreen } = classifyCharacterMatrixForWriter(matrix, opts);
  const nextDigests = computeCharacterMatrixDeliveryDigests(matrix, opts);
  const deltaBlocks: string[] = [];

  const FIELD_LABELS: Array<[string, string]> = [
    ['physicalState', '🩺 身体与生理状态'],
    ['shortTermGoal', '🎯 近期目标与现实困难'],
    ['immediateWorryAndGrudge', '💭 小情绪与心结'],
    ['arcTension', '🎭 面具与弧光张力'],
    ['knowledgeAndBlindSpots', '🔒 认知视角与盲区'],
    ['dailyNeedsAndCircle', '🕸️ 社交圈动态与日常'],
    ['relationalStance', '🤝 人际张力与对人态度'],
    ['longTermPursuit', '🏔️ 长线追求'],
    ['unexpectedVariable', '🎲 突遭意外/变数'],
  ];

  for (const c of active) {
    const dKey = `active:${normalizeCharNameKey(c.name)}`;
    const prevJson = prevDigests[dKey];
    if (!prevJson) {
      deltaBlocks.push(
        renderFullCharacterCardLines(c, {
          isDirectorView: false,
          currentFloor: opts.currentFloor,
          badgeSuffix: '[🟢 本轮新入场/升格在场]',
        }),
      );
      continue;
    }
    if (prevJson === nextDigests[dKey]) {
      continue;
    }
    let prevObj: Record<string, string> = {};
    try {
      prevObj = JSON.parse(prevJson) as Record<string, string>;
    } catch {
      // ignore
    }
    const curObj = serializeActiveCharFields(c, opts.currentFloor);
    const changedLines: string[] = [];
    for (const [fKey, label] of FIELD_LABELS) {
      if ((prevObj[fKey] ?? '') !== (curObj[fKey] ?? '')) {
        changedLines.push(`- ${label}：${curObj[fKey] || '（已消解）'}`);
      }
    }
    if (changedLines.length > 0) {
      deltaBlocks.push(`### 【${c.name}】（🔄 本轮状态变更）\n${changedLines.join('\n')}`);
    }
  }

  const departedNames: string[] = [];
  for (const c of offscreen) {
    const dKey = `active:${normalizeCharNameKey(c.name)}`;
    if (prevDigests[dKey]) {
      departedNames.push(c.name);
    }
  }
  if (departedNames.length > 0) {
    deltaBlocks.push(
      `- ↪ 暂离眼前现场转入场外各自行动：${departedNames.map((n) => `【${n}】`).join('、')}（严禁无故瞬移拉回）`,
    );
  }

  const nextOffscreen = nextDigests['__offscreen__'] ?? '';
  if (nextOffscreen && nextOffscreen !== (prevDigests['__offscreen__'] ?? '')) {
    deltaBlocks.push(`### 【场外已登场角色 · 最新动向】\n${nextOffscreen}`);
  }

  if (deltaBlocks.length === 0) {
    return { text: '', nextDigests };
  }

  return {
    text: `[🧭 角色节点状态增量更新（其余在场人物状态与底层四条铁律同前）]\n${deltaBlocks.join('\n\n')}`,
    nextDigests,
  };
}

export function formatActivePhasedStagePromptBlock(plan: StoryPhasedPlan | undefined): string {
  if (!plan || !plan.stages || plan.stages.length === 0) return '';
  const active =
    plan.stages.find((s) => s.status === 'active') ??
    plan.stages.find((s) => s.status === 'pending') ??
    null;
  const doneStages = plan.stages.filter((s) => s.status === 'completed');

  const lines: string[] = [
    '[🗺️ 长线主轴与阶段里程碑（近细远粗 · 动机碰撞驱动）]',
    `- 全卷核心主轴：${plan.masterObjective}`,
  ];
  if (doneStages.length > 0) {
    lines.push(
      `- 已完成阶段：${doneStages.map((s) => `第${s.stageIndex}幕《${s.title}》`).join(' → ')}`,
    );
  }
  if (active) {
    lines.push(
      `- ▶ 当前推进阶段：第 ${active.stageIndex}/${plan.stages.length} 幕《${active.title}》（进度 ${active.completedChapters}/${active.targetChapters} 章）`,
      `- 本阶段碰撞焦点（严禁剧情大手强扭结果，由各方追求与骰子变数自然决定走向）：${active.objective}`,
    );
  }
  return lines.join('\n');
}

export function buildCharacterMatrixWriterTailContract(
  matrix: ReadonlyArray<CharacterNodeState> | undefined,
  opts?: CharacterMatrixFormatOptions,
): string {
  if (!matrix || matrix.length === 0) return '';
  if (opts?.audience === 'writer') {
    const { active, offscreen } = classifyCharacterMatrixForWriter(matrix, opts);
    if (active.length === 0 && offscreen.length === 0) return '';
  }
  return [
    '[Character Node Matrix Incremental Settlement]',
    '若本轮/本章剧情实际改变了任意角色的【身体与生理状态（体力/伤病/醉意、衣着痕迹、情动敏感余韵或私密印记；已恢复可写 `[已消解]`）】【近期目标与现实困难】【小情绪与心结（新增委屈/吃醋/脾气，或旧疙瘩真正解开时写 `[已消解]`）】【面具与真实想法】【认知视角与盲区】【社交圈动态 / 人际问题与企图】或【突遭意外（已过去写 `[已消解]`）】，请在全文最末尾（所有正文与 `<memory_summary>` 之后）附带增量结算块（未变字段无需写出，系统会自动更新底层状态卡并从显示正文剥离）：',
    '<char_state_update>',
    '[角色: 角色名]',
    '身体状态: ...',
    '近期目标与困难: ...',
    '小情绪与心结: ...（若旧疙瘩真正解开可写 [已消解] 或转化后的新情绪）',
    '面具与真实想法: ...',
    '社交动态与圈子: ...',
    '人际张力与对人态度: ...',
    '</char_state_update>',
  ].join('\n');
}

export function normalizePhasedStages(
  rawStages: Array<{
    stageId?: string;
    stageIndex?: number;
    title: string;
    objective: string;
    targetChapters?: number;
    completedChapters?: number;
    status?: 'pending' | 'active' | 'completed';
    chapterBeats?: string[];
    stageEventPool?: PhasedStageItem['stageEventPool'];
  }>,
): PhasedStageItem[] {
  let sawActive = false;
  const normalized: PhasedStageItem[] = rawStages.map((s, idx) => {
    const targetChapters = Math.max(1, Math.min(8, Math.round(s.targetChapters ?? 3)));
    const completedChapters = Math.max(0, Math.round(s.completedChapters ?? 0));
    let status: PhasedStageItem['status'] = s.status ?? 'pending';
    if (status === 'active') {
      if (sawActive) status = 'pending';
      else sawActive = true;
    }
    return {
      stageId: s.stageId || `stage_${idx + 1}_${crypto.randomBytes(2).toString('hex')}`,
      stageIndex: idx + 1,
      title: s.title.trim() || `第 ${idx + 1} 阶段`,
      objective: s.objective.trim(),
      targetChapters,
      completedChapters,
      status,
      chapterBeats: (s.chapterBeats ?? []).map((b) => b.trim()).filter(Boolean),
      ...(s.stageEventPool && s.stageEventPool.length > 0 ? { stageEventPool: s.stageEventPool } : {}),
    };
  });
  if (!sawActive && normalized.length > 0) {
    const firstPending = normalized.find((s) => s.status === 'pending');
    if (firstPending) firstPending.status = 'active';
  }
  return normalized;
}
