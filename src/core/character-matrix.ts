import crypto from 'node:crypto';
import type {
  CharacterNodeState,
  PhasedStageItem,
  StoryPhasedPlan,
} from './types.js';

export interface PartialCharacterNodeUpdate {
  name: string;
  roleTag?: string;
  longTermPursuit?: string;
  shortTermGoal?: string;
  immediateWorryAndGrudge?: string;
  dailyNeedsAndCircle?: string;
  knowledgeAndBlindSpots?: string;
  unexpectedVariable?: string;
  locked?: boolean;
  presenceMode?: 'auto' | 'pinned' | 'dormant';
}

export interface CharacterMatrixFormatOptions {
  /**
   * 'director': full 6-layer view of ALL characters (for director-advisor & story-plot-planner).
   * 'writer': 3-tier on-demand filtering (Active 6-layer + Off-screen 1-line digest + Unintroduced/Dormant 0-token).
   * Defaults to 'director' unless explicitly set to 'writer'.
   */
  audience?: 'writer' | 'director';
  /** Immediate context texts (current userInput, latest 2 floors, focusRole/beat, active stage objective, directive). */
  activeScanTexts?: ReadonlyArray<string | undefined>;
  /** Historical context texts proving prior debut in this playthrough (#0 opening + earlier committed floors). */
  historyScanTexts?: ReadonlyArray<string | undefined>;
  /** Primary card character name (treated as active unless explicitly dormant or unintroduced). */
  primaryCardName?: string;
}

export function cloneCharacterMatrix(
  matrix: ReadonlyArray<CharacterNodeState> | undefined,
): CharacterNodeState[] | undefined {
  if (!matrix) return undefined;
  return matrix.map((c) => ({ ...c }));
}

function normalizeCharNameKey(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[\s·•・\-_（）()【】「」『』"']/g, '');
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
 * Generates searchable name/alias tokens for a character so both full names (`霞之丘诗羽`,
 * `泽村·斯潘塞·英梨梨`, `安达樱`) and natural in-story forms (`诗羽`, `英梨梨`, `安达`) match reliably.
 */
export function buildCharacterNameTokens(rawName: string): string[] {
  const trimmed = String(rawName ?? '').trim();
  if (!trimmed) return [];

  const tokens = new Set<string>();
  const parenMatch = /^([^（(]+?)\s*[（(]([^）)]+)[）)]\s*$/.exec(trimmed);
  const baseName = (parenMatch ? parenMatch[1] : trimmed).trim();
  if (baseName.length >= 2) tokens.add(baseName);

  if (parenMatch?.[2]) {
    for (const part of parenMatch[2].split(/[\/／、,，\s]+/)) {
      const clean = part.trim();
      if (clean.length >= 2 && !GENERIC_ROLE_WORDS.has(clean)) {
        tokens.add(clean);
      }
    }
  }

  const segments = baseName
    .split(/[\s·•・\/／\-_]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2);
  for (const seg of segments) {
    tokens.add(seg);
  }

  // For undivided 3..6 CJK full names (e.g. 霞之丘诗羽, 雪之下雪乃, 安达樱, 林黛玉),
  // include first-2 (surname form like 安达) and last-2 (given-name form like 诗羽 / 黛玉).
  if (segments.length <= 1 && /^[\u4e00-\u9fa5]{3,6}$/.test(baseName)) {
    tokens.add(baseName.slice(0, 2));
    tokens.add(baseName.slice(-2));
  }

  if (tokens.size === 0 && baseName.length === 1) {
    tokens.add(baseName);
  }
  return Array.from(tokens);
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

export interface ClassifiedCharacterMatrix {
  active: CharacterNodeState[];
  offscreen: CharacterNodeState[];
  omitted: CharacterNodeState[];
}

/**
 * Splits the playthrough's character matrix into 3 tiers for `story-writer`:
 * 1. `active`: On-screen / mentioned in recent 2 floors, current input, beat, directive, or `pinned` -> Full 6 layers.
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

    const tokens = buildCharacterNameTokens(c.name);
    const inActive = textMentionsCharacter(activeBlob, tokens);
    const matchesPrimaryCard =
      Boolean(primaryLower) &&
      !isExplicitlyUnintroducedTag(c.roleTag) &&
      (normalizeCharNameKey(c.name) === normalizeCharNameKey(primaryLower) ||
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

  // Fallback safeguard: on a brand-new from-scratch start with generic input ("开始第一章") where
  // neither activeBlob nor historyBlob named anyone yet, keep up to 3 non-dormant, non-unintroduced leads active.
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
 * Merges full or partial character node state updates into the existing matrix.
 * - Matches characters by normalized name.
 * - Preserves untouched layers on partial incremental updates.
 * - Respects `locked === true` on automated model updates unless `fromUserUi === true`.
 */
export function mergeCharacterMatrix(
  existing: ReadonlyArray<CharacterNodeState> | undefined,
  incoming: ReadonlyArray<PartialCharacterNodeUpdate>,
  currentFloor?: number,
  opts?: { fromUserUi?: boolean; replaceAll?: boolean },
): CharacterNodeState[] {
  const base: CharacterNodeState[] = opts?.replaceAll
    ? []
    : (existing ?? []).map((c) => ({ ...c }));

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
      base[idx] = {
        ...prev,
        name: cleanName,
        ...(raw.roleTag !== undefined && raw.roleTag.trim() ? { roleTag: raw.roleTag.trim() } : {}),
        ...(raw.longTermPursuit !== undefined && raw.longTermPursuit.trim()
          ? { longTermPursuit: raw.longTermPursuit.trim() }
          : {}),
        ...(raw.shortTermGoal !== undefined && raw.shortTermGoal.trim()
          ? { shortTermGoal: raw.shortTermGoal.trim() }
          : {}),
        ...(raw.immediateWorryAndGrudge !== undefined && raw.immediateWorryAndGrudge.trim()
          ? { immediateWorryAndGrudge: raw.immediateWorryAndGrudge.trim() }
          : {}),
        ...(raw.dailyNeedsAndCircle !== undefined && raw.dailyNeedsAndCircle.trim()
          ? { dailyNeedsAndCircle: raw.dailyNeedsAndCircle.trim() }
          : {}),
        ...(raw.knowledgeAndBlindSpots !== undefined && raw.knowledgeAndBlindSpots.trim()
          ? { knowledgeAndBlindSpots: raw.knowledgeAndBlindSpots.trim() }
          : {}),
        ...(raw.unexpectedVariable !== undefined
          ? { unexpectedVariable: raw.unexpectedVariable.trim() || undefined }
          : {}),
        ...(raw.locked !== undefined ? { locked: raw.locked } : {}),
        ...(raw.presenceMode !== undefined ? { presenceMode: raw.presenceMode } : {}),
        ...(currentFloor !== undefined ? { updatedAtFloor: currentFloor } : {}),
      };
    } else {
      base.push({
        name: cleanName,
        ...(raw.roleTag?.trim() ? { roleTag: raw.roleTag.trim() } : {}),
        longTermPursuit: raw.longTermPursuit?.trim() || '待明确个人长线执念',
        shortTermGoal: raw.shortTermGoal?.trim() || '按自身步调推进眼前事务',
        immediateWorryAndGrudge: raw.immediateWorryAndGrudge?.trim() || '暂无明显情绪疙瘩',
        dailyNeedsAndCircle: raw.dailyNeedsAndCircle?.trim() || '维持自有日常作息与人际圈',
        knowledgeAndBlindSpots: raw.knowledgeAndBlindSpots?.trim() || '仅知晓亲历事件，不知场外隐情',
        ...(raw.unexpectedVariable?.trim() ? { unexpectedVariable: raw.unexpectedVariable.trim() } : {}),
        ...(raw.locked !== undefined ? { locked: raw.locked } : {}),
        ...(raw.presenceMode !== undefined ? { presenceMode: raw.presenceMode } : {}),
        ...(currentFloor !== undefined ? { updatedAtFloor: currentFloor } : {}),
      });
    }
  }

  return base;
}

const CHAR_BLOCK_TAG_RE = /<\s*(?:characters|char_state_update)\b[^>]*>([\s\S]*?)<\/\s*(?:characters|char_state_update)\s*>/gi;

function mapFieldKey(rawKey: string): keyof PartialCharacterNodeUpdate | null {
  const k = rawKey.replace(/[\s🏔️🎯🌧️☕🔒🎲*•\-]/g, '').toLowerCase();
  if (k === '角色' || k === '姓名' || k === '名字' || k === 'name') return 'name';
  if (k === '定位' || k === '身份' || k === '标签' || k === 'roletag') return 'roleTag';
  if (k.includes('长线') || k.includes('长期追求') || k.includes('核心执念') || k === 'longtermpursuit') {
    return 'longTermPursuit';
  }
  if (k.includes('短期') || k.includes('近期目标') || k.includes('本阶段行动') || k === 'shorttermgoal') {
    return 'shortTermGoal';
  }
  if (
    k.includes('烦恼') ||
    k.includes('疙瘩') ||
    k.includes('情绪') ||
    k.includes('脾气') ||
    k === 'immediateworryandgrudge'
  ) {
    return 'immediateWorryAndGrudge';
  }
  if (
    k.includes('日常') ||
    k.includes('圈子') ||
    k.includes('社交') ||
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
  if (k.includes('意外') || k.includes('变数') || k === 'unexpectedvariable') {
    return 'unexpectedVariable';
  }
  return null;
}

/**
 * Parses character 6-layer state blocks from `<characters>...</characters>` or `<char_state_update>...</char_state_update>`.
 * Accepts flexible headings (`### 角色名`, `[角色: 角色名]`, `- 角色: 角色名`) followed by `键: 值` lines.
 */
export function parseCharacterUpdatesFromBlockBody(body: string): PartialCharacterNodeUpdate[] {
  const results: PartialCharacterNodeUpdate[] = [];
  let current: PartialCharacterNodeUpdate | null = null;

  const flush = () => {
    if (current && current.name.trim()) {
      const hasAnyField = Boolean(
        current.longTermPursuit ||
          current.shortTermGoal ||
          current.immediateWorryAndGrudge ||
          current.dailyNeedsAndCircle ||
          current.knowledgeAndBlindSpots ||
          current.unexpectedVariable ||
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
    if (mapped !== 'locked' && mapped !== 'presenceMode') {
      current[mapped] = val;
    }
  }
  flush();
  return results;
}

/**
 * Extracts all `<characters>` / `<char_state_update>` blocks from model text and returns both the
 * parsed updates and the cleaned text with those blocks stripped (safe for display prose).
 */
export function extractAndStripCharacterStateUpdates(rawText: string): {
  strippedText: string;
  updates: PartialCharacterNodeUpdate[];
} {
  if (!rawText) return { strippedText: '', updates: [] };
  const updates: PartialCharacterNodeUpdate[] = [];
  for (const m of rawText.matchAll(CHAR_BLOCK_TAG_RE)) {
    const parsed = parseCharacterUpdatesFromBlockBody(m[1]);
    updates.push(...parsed);
  }
  if (updates.length === 0) {
    const strippedEmpty = rawText
      .replace(/<\s*char_state_update\b[^>]*>[\s\S]*?<\/\s*char_state_update\s*>/gi, '')
      .trimEnd();
    return { strippedText: strippedEmpty, updates: [] };
  }
  const strippedText = rawText.replace(CHAR_BLOCK_TAG_RE, '').trimEnd();
  return { strippedText, updates };
}

function truncateCompact(s: string, maxLen = 48): string {
  const clean = s.replace(/\s+/g, ' ').trim();
  return clean.length <= maxLen ? clean : `${clean.slice(0, maxLen - 1)}…`;
}

function formatOffscreenOneLiner(c: CharacterNodeState): string {
  const hasRealGrudge =
    c.immediateWorryAndGrudge &&
    !/^暂无|^无明显|^无$/.test(c.immediateWorryAndGrudge.trim());
  const parts = [
    `🎯 短期正忙于：${truncateCompact(c.shortTermGoal, 42)}`,
    `☕ 日常/圈子：${truncateCompact(c.dailyNeedsAndCircle, 42)}`,
    hasRealGrudge ? `🌧️ 仍有疙瘩：${truncateCompact(c.immediateWorryAndGrudge, 36)}` : '',
  ].filter(Boolean);
  return `- 【${c.name}】${c.roleTag ? `（${c.roleTag}）` : ''}：${parts.join(' ｜ ')}`;
}

/**
 * Formats the 6-Layer Character Node State Matrix for prompt injection.
 * - For `audience: 'director'` (default): outputs full 6 layers for all characters.
 * - For `audience: 'writer'`: applies 3-tier on-demand filtering (Active full 6-layer + Off-screen 1-line digest + Unintroduced/Dormant 0-token omitted).
 */
export function formatCharacterMatrixPromptBlock(
  matrix: ReadonlyArray<CharacterNodeState> | undefined,
  opts?: CharacterMatrixFormatOptions,
): string {
  if (!matrix || matrix.length === 0) return '';

  const { active, offscreen } = classifyCharacterMatrixForWriter(matrix, opts);
  if (active.length === 0 && offscreen.length === 0) return '';

  const isDirectorView = !opts || opts.audience !== 'writer';

  const lines: string[] = [
    '[🧭 当前节点全员分层状态矩阵 · 角色主体性、独立生活与逻辑硬锁]',
    '以下为当前剧情节点人物的实时状态账本。落笔与推演时必须 100% 遵守以下四条底层铁律：',
    '1. **去中心化独立圆心（严禁媚 {{user}} / 严禁工具人）**：每个角色都以自己的【长线追求】【短期目的】与【日常需求/自有圈子】为圆心运转，绝非围着 {{user}} 公转的附庸；凡是不符合其自身目的、占用其既有约定的要求，默认按其真实性格敷衍、谈条件、推脱或拒绝，绝不说啥听啥。',
    '2. **情绪惯性与小脾气硬锁**：【眼下烦恼与情绪疙瘩】中的委屈、烦躁、吃醋或戒备在未被具体行动真正解开前，**严禁隔轮/隔章自动清零原谅**！必须自然表现为冷脸、没耐心、夹枪带棒、耍小脾气、唱反调或翻旧账。',
    '3. **认知盲区硬锁（严禁上帝全知）**：严格受限于每人的【认知视角与盲区】，不在场或被隐瞒的事实绝不可未卜先知地配合演戏。',
    '4. **场外时间真实流动**：未与 {{user}} 同场的角色也在过自己的日子、推进自己的短期目的与社交圈；允许自然擦碰，也允许在小说/群像段落切入无 {{user}} 在场的角色独立视角。',
  ];

  for (const c of active) {
    const modeTag =
      isDirectorView && c.presenceMode === 'dormant'
        ? ' [💤休眠]'
        : isDirectorView && c.presenceMode === 'pinned'
          ? ' [📌常驻]'
          : '';
    const header = `### 【${c.name}】${c.roleTag ? `（${c.roleTag}）` : ''}${modeTag}${c.updatedAtFloor !== undefined ? ` · 更新于 #${c.updatedAtFloor} 楼` : ''}`;
    const cardLines = [
      header,
      `- 🏔️ 长线追求：${c.longTermPursuit}`,
      `- 🎯 短期目的：${c.shortTermGoal}`,
      `- 🌧️ 眼下烦恼与情绪疙瘩：${c.immediateWorryAndGrudge}`,
      `- ☕ 日常需求与自有圈子：${c.dailyNeedsAndCircle}`,
      `- 🔒 认知视角与盲区：${c.knowledgeAndBlindSpots}`,
      c.unexpectedVariable ? `- 🎲 突遭意外/变数：${c.unexpectedVariable}` : '',
    ].filter(Boolean);
    lines.push(cardLines.join('\n'));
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

/**
 * Formats the active stage from `StoryPhasedPlan` (Near-Fine / Far-Coarse) for prompt injection.
 */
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

/**
 * Compact tail instruction prompting `story-writer` to emit incremental `<char_state_update>`
 * whenever a turn genuinely shifts a character's 6-layer state.
 */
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
    '若本轮/本章剧情实际改变了任意角色的【短期目的进展】【眼下烦恼与情绪疙瘩（新增不满/委屈，或原有疙瘩被真正解开）】【日常日程/圈子变动】【认知视角与盲区（得知新真相或产生新误会）】或【突遭意外】，请在全文最末尾（所有正文与 `<memory_summary>` 之后）附带一个增量结算块（系统会自动更新底层状态卡并从显示正文中剥离；未发生变化的字段无需重复写出）：',
    '<char_state_update>',
    '[角色: 角色名]',
    '短期目的: ...',
    '眼下烦恼与情绪疙瘩: ...',
    '认知视角与盲区: ...',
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
