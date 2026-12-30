import crypto from 'node:crypto';
import { cleanAnalyzerBodyText, extractAnalyzerBodyContent } from './analyzer-engine.js';
import { scanLorebooks } from './lorebook-engine.js';
import { stripThinkingBlocks } from './table-db-engine.js';
import {
  buildDisambiguatedMatrixTokenMap,
  formatCharacterMatrixPromptBlock,
  normalizeCharNameKey,
} from './character-matrix.js';
import type { PlotPlannerConfig } from './table-db-types.js';
import type { CharacterCard, LiveCharacterState, Lorebook, StoryDirectorState, StoryTurn } from './types.js';
import type { DirectorStallInfo } from './story-director.js';

/** One world-book entry whose full text is shown to the planner this turn. */
export interface PlannerMatchedLoreEntry {
  /** World-book index id shown to the planner (`L001` …). */
  id: string;
  /** Rendered block (`### L001 标题\n正文`). */
  text: string;
  /** `${bookId}:${uid}#${content digest}` — identifies the entry text for cross-turn dedupe. */
  token: string;
}

/** What a reused planner already holds from its previous task prompt. */
export interface PlannerIncrementalState {
  /** Section digests the planner has already received (e.g. `index`). */
  digests: Record<string, string>;
  /** Entry / row tokens the planner has already read. */
  seenEntries: ReadonlyArray<string>;
  /** Last story turn index the planner has already seen. */
  lastTurnIndex: number;
}

/** State after this prompt was delivered; stored on the planner lease when the plan is committed. */
export interface PlannerPromptState {
  digests: Record<string, string>;
  seenEntries: string[];
  lastTurnIndex: number;
}

export interface PlotPlannerPromptBundle {
  systemPrompt: string;
  userPrompt: string;
  /** Cross-turn bookkeeping for a reused planner's incremental tasks. */
  state: PlannerPromptState;
}

function shortDigest(text: string): string {
  return crypto.createHash('sha1').update(text).digest('hex').slice(0, 16);
}

function tableLineToken(sectionTitle: string, line: string): string {
  return `tbl:${shortDigest(sectionTitle)}:${shortDigest(line)}`;
}

function tableSectionTitle(section: string): { title: string; body: string } {
  const nl = section.indexOf('\n');
  return nl >= 0
    ? { title: section.slice(0, nl).trim(), body: section.slice(nl + 1) }
    : { title: section.trim(), body: '' };
}

function rubyArchiveEntriesOf(book: Lorebook | null | undefined): Array<{ token: string; text: string }> {
  if (!book || book.entries.length === 0) return [];
  return book.entries
    .filter((e) => e.enabled && e.content.trim())
    .slice(0, 8)
    .map((e) => {
      const text = `### ${e.comment}\n${e.content.slice(0, 800)}`;
      return { token: `ruby:${e.uid}#${shortDigest(text)}`, text };
    });
}

export interface ParsedPlotPlanOutput {
  planText: string;
  recalledCodes: string[];
  /** World-book index ids the planner asked to hand to the writer (`<lore>L001, L003</lore>`) */
  promotedLoreCodes: string[];
}

const CHRONICLE_CODE_RE = /\bAM\d{4}\b/gi;
const LORE_CODE_RE = /\bL\d{3,5}\b/gi;
const LORE_BLOCK_RE = /<\s*lore\b[^>]*>([\s\S]*?)<\/\s*lore\s*>/gi;
const LORE_OPEN_RE = /<\s*lore\b[^>]*>([^\n<]*)/gi;

/** The planner names at most this many world-book entries per turn. */
export const PLANNER_LORE_MAX_PROMOTIONS = 6;
const LORE_INDEX_MAX_ENTRIES = 150;
const LORE_INDEX_MAX_CHARS = 8_000;
const LORE_MATCHED_MAX_ENTRY_CHARS = 800;
const LORE_MATCHED_MAX_CHARS = 8_000;

export function extractRecalledChronicleCodes(text: string): string[] {
  if (!text) return [];
  const found = new Set<string>();

  // Prefer explicit <recall>...</recall> block when present, else scan full output
  const recallMatch = text.match(/<\s*recall\b[^>]*>([\s\S]*?)<\/\s*recall\s*>/i);
  const scanTarget = recallMatch ? recallMatch[1] : text;
  for (const m of scanTarget.matchAll(CHRONICLE_CODE_RE)) {
    found.add(m[0].toUpperCase());
  }
  return Array.from(found);
}

/**
 * Ids named inside `<lore>...</lore>` only. Unlike chronicle codes, an id is never taken from the
 * plan prose: the planner has not read those entries, so a stray "L003" in a sentence is not a request.
 */
export function extractPromotedLoreCodes(text: string): string[] {
  if (!text) return [];
  const found = new Set<string>();
  for (const block of text.matchAll(LORE_BLOCK_RE)) {
    for (const m of block[1].matchAll(LORE_CODE_RE)) {
      found.add(m[0].toUpperCase());
    }
  }
  // An unclosed `<lore>` at the end of the output still names entries; take them up to the line end.
  for (const block of text.replace(LORE_BLOCK_RE, '').matchAll(LORE_OPEN_RE)) {
    for (const m of block[1].matchAll(LORE_CODE_RE)) {
      found.add(m[0].toUpperCase());
    }
  }
  return Array.from(found);
}

/** Strips the `<lore>` block, closed or not, so it never reaches the writer's directive. */
function stripLoreBlocks(text: string): string {
  return text.replace(LORE_BLOCK_RE, '').replace(LORE_OPEN_RE, '').trim();
}

export function parsePlotPlanOutput(
  rawText: string,
  enableChronicleRecall = true,
): ParsedPlotPlanOutput {
  const cleaned = stripThinkingBlocks(rawText);
  if (!cleaned) return { planText: '', recalledCodes: [], promotedLoreCodes: [] };

  const recalledCodes = enableChronicleRecall ? extractRecalledChronicleCodes(cleaned) : [];
  const promotedLoreCodes = extractPromotedLoreCodes(cleaned);

  // Extract <plot>...</plot> when present; strip <recall>/<lore> wrappers from final directive text
  const plotMatch = cleaned.match(/<\s*plot\b[^>]*>([\s\S]*?)<\/\s*plot\s*>/i);
  let planText = plotMatch ? plotMatch[1].trim() : cleaned;
  planText = stripLoreBlocks(
    planText.replace(/<\s*recall\b[^>]*>[\s\S]*?<\/\s*recall\s*>/gi, ''),
  );

  return { planText, recalledCodes, promotedLoreCodes };
}

export interface PlannerLoreEntry {
  id: string;
  bookId: string;
  uid: string;
  comment: string;
}

export interface PlannerLoreIndex {
  /** Title-and-keyword lines only; empty when there is no enabled entry. */
  indexText: string;
  entries: Map<string, PlannerLoreEntry>;
  total: number;
  listed: number;
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/**
 * Lists every enabled world-book entry as `id | 常驻/触发 | title | keywords`, without any body text.
 * Ids are assigned in book order and are only stable for as long as the books are unchanged;
 * they are resolved back to `bookId + uid` at commit time, so an unknown id is simply dropped.
 */
export function buildPlannerLoreIndex(
  books: ReadonlyArray<Lorebook | null | undefined>,
): PlannerLoreIndex {
  const entries = new Map<string, PlannerLoreEntry>();
  const lines: string[] = [];
  let total = 0;
  let used = 0;
  let capped = false;

  for (const book of books) {
    if (!book) continue;
    for (const entry of book.entries) {
      if (!entry.enabled || !entry.content.trim()) continue;
      total += 1;
      if (capped) continue;

      const id = `L${String(total).padStart(3, '0')}`;
      const title = truncate(entry.comment.trim() || entry.keys[0]?.trim() || '未命名词条', 40);
      const mode = entry.constant
        ? '常驻'
        : entry.selective && entry.secondaryKeys.length > 0
          ? '触发+次级词'
          : '触发';
      const keywords = entry.constant
        ? '—'
        : entry.keys
            .slice(0, 6)
            .map((k) => truncate(k.trim(), 24))
            .filter(Boolean)
            .join('、') || '无关键词';
      const line = `- ${id} | ${mode} | ${title} | ${keywords}`;
      if (lines.length >= LORE_INDEX_MAX_ENTRIES || used + line.length > LORE_INDEX_MAX_CHARS) {
        capped = true;
        continue;
      }
      lines.push(line);
      used += line.length;
      entries.set(id, { id, bookId: book.id, uid: entry.uid, comment: entry.comment.trim() || title });
    }
  }

  if (capped) {
    lines.push(`（其余 ${total - entries.size} 条词条因长度上限未列出）`);
  }
  return { indexText: lines.join('\n'), entries, total, listed: entries.size };
}

/**
 * Structured full-text blocks for the entries the same keyword scan the writer uses would activate
 * for these messages (constants plus matches), capped per entry and in total.
 */
export function buildPlannerMatchedLoreEntries(
  books: ReadonlyArray<Lorebook | null | undefined>,
  scanMessages: ReadonlyArray<string>,
  index: PlannerLoreIndex,
): { entries: PlannerMatchedLoreEntry[]; skipped: number } {
  const usable = books.filter((b): b is Lorebook => Boolean(b));
  if (usable.length === 0 || index.total === 0) return { entries: [], skipped: 0 };

  const idByKey = new Map<string, string>();
  for (const entry of index.entries.values()) {
    idByKey.set(`${entry.bookId}:${entry.uid}`, entry.id);
  }

  const scan = scanLorebooks(usable, {
    recentMessages: [...scanMessages],
    currentTurn: 1,
    cooldownTurns: 0,
    injectedLorebookTurns: {},
  });
  const active = [...scan.constantBefore, ...scan.constantAfter, ...scan.triggered];

  const entries: PlannerMatchedLoreEntry[] = [];
  let used = 0;
  let skipped = 0;
  for (const item of active) {
    const id = idByKey.get(`${item.bookId}:${item.entry.uid}`);
    if (!id) continue;
    const body = item.entry.content.trim().slice(0, LORE_MATCHED_MAX_ENTRY_CHARS);
    const text = `### ${id} ${item.entry.comment.trim() || '未命名词条'}${item.entry.constant ? '（常驻）' : ''}\n${body}`;
    if (used + text.length > LORE_MATCHED_MAX_CHARS) {
      skipped += 1;
      continue;
    }
    used += text.length;
    entries.push({ id, text, token: `${item.bookId}:${item.entry.uid}#${shortDigest(text)}` });
  }
  return { entries, skipped };
}

/** Joins matched-lore blocks into the text a full (fresh planner) task prompt shows. */
export function formatPlannerMatchedLoreBlocks(
  entries: ReadonlyArray<PlannerMatchedLoreEntry>,
  skipped = 0,
): string {
  const sections = entries.map((e) => e.text);
  if (skipped > 0) sections.push(`（另有 ${skipped} 条命中词条因长度上限未展开，见索引）`);
  return sections.join('\n\n');
}

/**
 * Full text of the entries the same keyword scan the writer uses would activate for these messages
 * (constants plus matches), capped per entry and in total. Everything else stays index-only.
 */
export function buildPlannerMatchedLoreText(
  books: ReadonlyArray<Lorebook | null | undefined>,
  scanMessages: ReadonlyArray<string>,
  index: PlannerLoreIndex,
): string {
  const { entries, skipped } = buildPlannerMatchedLoreEntries(books, scanMessages, index);
  return formatPlannerMatchedLoreBlocks(entries, skipped);
}

/** Maps ids the planner named back to entries; unknown ids and duplicates are dropped. */
export function resolvePromotedLoreFromEntries(
  codes: ReadonlyArray<string>,
  entries: Iterable<PlannerLoreEntry>,
  max = PLANNER_LORE_MAX_PROMOTIONS,
): Array<{ bookId: string; uid: string; comment: string }> {
  const byId = new Map<string, PlannerLoreEntry>();
  for (const entry of entries) byId.set(entry.id, entry);

  const resolved: Array<{ bookId: string; uid: string; comment: string }> = [];
  const seen = new Set<string>();
  for (const raw of codes) {
    const hit = byId.get(String(raw || '').trim().toUpperCase());
    if (!hit) continue;
    const key = `${hit.bookId}:${hit.uid}`;
    if (seen.has(key)) continue;
    seen.add(key);
    resolved.push({ bookId: hit.bookId, uid: hit.uid, comment: hit.comment });
    if (resolved.length >= max) break;
  }
  return resolved;
}

/** Director (阶段目标生成器) context fed into the task prompt. */
export interface DirectorPromptContext {
  /** Committed floors (story turns) at the moment this run is dispatched. */
  floors: number;
  state?: StoryDirectorState;
  interval: number;
  adaptive: boolean;
  maxInterval: number;
  /** Minimum floors between two director runs (0 = no limit, RUBY's minSpacing). */
  minSpacing?: number;
  /** Stall threshold in floors (0 = off). */
  stallFloors?: number;
  /** Pre-computed stall view of the ledger for this run (see computeDirectorStall). */
  stall?: DirectorStallInfo;
}

export function buildPlotPlannerPrompt(params: {
  config: PlotPlannerConfig;
  userInput: string;
  card: CharacterCard | null;
  userName: string;
  turns: ReadonlyArray<StoryTurn>;
  liveState?: LiveCharacterState;
  tableDbOverview?: string;
  hasChronicleCodes?: boolean;
  rubyArchiveLorebook?: Lorebook | null;
  /** Title-and-keyword lines for every enabled world-book entry (see `buildPlannerLoreIndex`) */
  loreIndexText?: string;
  /** Full text of the entries this turn's keyword scan already activates */
  loreMatchedText?: string;
  /** Structured matched-lore blocks (enables cross-turn dedupe for a reused planner) */
  matchedLoreEntries?: PlannerMatchedLoreEntry[];
  /** TableDB overview split into its 【…】 sections (enables row-level dedupe) */
  tableDbSections?: string[];
  /** Set for a reused planner: render only what changed since its previous task */
  incremental?: PlannerIncrementalState;
  /** Story director goal ledger + schedule context. */
  director?: DirectorPromptContext;
}): PlotPlannerPromptBundle {
  const {
    config,
    userInput,
    card,
    userName,
    turns,
    liveState,
    tableDbOverview,
    hasChronicleCodes,
    rubyArchiveLorebook,
    loreIndexText,
    loreMatchedText,
    matchedLoreEntries,
    tableDbSections,
    incremental,
    director,
  } = params;

  const charName = card?.name || '角色';
  const hasLoreIndex = Boolean(loreIndexText && loreIndexText.trim());
  const loreIndexDigest = hasLoreIndex ? shortDigest(loreIndexText!.trim()) : '';
  const recallAllowed = Boolean(hasChronicleCodes && config.enableChronicleRecall);
  const maxInterval = director?.maxInterval ?? 60;
  // RUBY's minSpacing: the smallest allowed gap between two director runs (2..maxInterval window).
  const spacingFloor = Math.floor(Number(director?.minSpacing) || 0) >= 2 ? Math.floor(Number(director?.minSpacing)) : 0;
  const minGapFloor = Math.min(maxInterval, Math.max(2, spacingFloor));
  const stallThreshold = Math.max(0, Math.floor(Number(director?.stallFloors) || 0));
  const defaultSystem = [
    '[System Rule]',
    '你是本故事的戏剧总导演（主线锚定、小切口切入、日常/冲突节奏调控与人物弧光生成器）：不写小说正文，也不写逐句流水账提纲。你在正文写手落笔之前运行，按「① 结算人物状态与弧光 → ② 构思主线切口与本段价值（防走极端） → ③ 下发连贯接力与推进指令」三步法运作。',
    '第一步（强烈推荐）：输出 `<characters>...</characters>` 结算有状态变化的角色（含场外久未同场角色的时钟自然推进），支持字段：长线追求 / 短期目的 / 眼下烦恼与情绪疙瘩（已真正解开写 [已消解]）/ 日常需求与自有圈子 / 认知视角与盲区 / 人际张力与对人态度 / 面具与弧光张力 / 突遭意外（已过去写 [已消解]）。',
    '第二步（创造力与分寸闸门，推荐）：输出简短 `<spark>...</spark>`（系统会自动剥离不进正文）：',
    '  - 跨楼接力与小切口入主线: 检查上一楼最后一秒停在什么动作/话头（必须无缝接住，严禁跳戏！），并找准如何从眼前最自然的一件生活具体小事顺滑切入或呼应长线主线（严禁生硬空降大事件）。',
    '  - 节奏与本段存在价值（日常魅力与冲突并重）: 判断当下最适合哪种节奏——不必每轮催命赶进度！**纯粹的日常相处回同样有极高价值**（专注展现角色独特魅力、生活烟火气、可爱反差与细腻关系默契）；若到冲突节点则用信息差或算盘交锋破局。',
    '  - 比例守恒（严禁两极分化）: 毙掉无聊流水账，但**绝不走极端**——既禁止刻意夸大敌意把正常摩擦写成深仇大恨，也禁止夸大正向反馈让角色无脑倒贴媚玩家（一分行动只换一分合乎性格的微调）。',
    '第三步（必填）：输出一个 `<director>...</director>` 块；块内每项一行「键: 值」，块外不要写多余解释：',
    '阶段: 继续中期 | 切换中期 | 收束长期（三选一）',
    '长期目标: 本故事清晰的长线主线脊梁 / 核心悬念与关系总归宿（未立主线时必须结合角色卡核心执念与处境明确立下，保持稳定）',
    '中期目标: 当前篇章（通常 3–8 楼）要解开的具体局面或关系课题',
    '短期目标: 接下来 1–3 楼的具体落点（可以是一场展现魅力的日常相处，也可以是一次小切口主线试探；出现【停滞告警】时必须改写）',
    '下一步: 本轮之后谁做什么、局面怎么自然延续（具体到人，不替玩家做决定）',
    '切入点: 如何从上一楼最后一秒的话头/动作无缝接力，并借眼前哪件具体小事自然展开（防断档跳戏）',
    '本段价值: 标明属于【🌸日常魅力与生活质感】/【💞关系默契与张力拉扯】/【🧭主线小切口破局】哪一类，写明这段戏为什么写、真正有趣/动人的看点在哪、写完对角色魅力印象/关系或主线有什么自然意义',
    '叙事机位: 主现场群像 | 他者滤镜反看 | 主现场+末尾幕间场外切镜（先把主现场落稳后，有戏时末尾可附 150~300 字无玩家在场的幕间切片） | 平行交叉剪辑',
    '冲突切口: 本轮互动中的微妙张力、性格反差或信息差支点（遵循比例守恒：不无端夸大敌对，也不无代价顺从媚玩家）',
    '本轮推进: 写手本轮正文要落地的具体场面与互动重点（1–2 句，重在把这一幕的味道和人物魅力写透，不预写死谁妥协顺从谁）',
    '伏笔: 埋 <新伏笔> / 收 <已有伏笔>（无则留空）',
    '禁则: 本轮不能发生的 1–2 条（如悬置上一楼话头跳戏、夸大好感突兀倒贴媚玩家、夸大负面搞狗血决裂、提前透支长期目标）',
    `规则: 短期目标只能有效有限楼数${stallThreshold > 0 ? `（停滞阈值 ${stallThreshold} 楼）` : ''}；若提示中出现【停滞告警】，本轮必须改写短期目标——推进为更具体的下一步，或收束后切换——原样重复或省略会被引擎拒绝并要求重交。`,
    ...(director?.adaptive
      ? [
          `下次刷新: K（可选；${minGapFloor}–${maxInterval} 的整数，表示 K 楼后再运行导演${spacingFloor > 0 ? `；最低间隔 ${spacingFloor} 楼，不得低于此值` : ''}）`,
        ]
      : []),
    ...(hasLoreIndex
      ? [`如需给写手临时看某条尚未命中的世界书词条，可在块外附 \`<lore>L003, L017</lore>\`（最多 ${PLANNER_LORE_MAX_PROMOTIONS} 条）。`]
      : []),
    ...(recallAllowed
      ? ['如需回溯纪要里的某段完整历史，可在块外附 `<recall>AM0001, AM0003</recall>`（1–4 个编码）。']
      : []),
  ].join('\n');

  const systemPrompt = config.customPrompt.trim() || defaultSystem;

  const renderTurnLines = (slice: ReadonlyArray<StoryTurn>): string[] => {
    const lines: string[] = [];
    for (const t of slice) {
      const parts: string[] = [];
      if (t.userMessage?.trim()) {
        parts.push(`【${userName || 'User'}】${cleanAnalyzerBodyText(t.userMessage)}`);
      }
      const ai = cleanAnalyzerBodyText(extractAnalyzerBodyContent(t.narrative || ''));
      if (ai) {
        parts.push(`【${charName}】${ai.slice(0, 1200)}`);
      }
      if (parts.length > 0) {
        lines.push(`--- Turn #${t.index} ---\n${parts.join('\n')}`);
      }
    }
    return lines;
  };

  const sections = tableDbSections && tableDbSections.length > 0
    ? tableDbSections
    : tableDbOverview ? [tableDbOverview] : [];
  const rubyEntries = rubyArchiveEntriesOf(rubyArchiveLorebook);
  const liveStateLines = liveState
    ? [
        liveState.timeOfDay ? `时间: ${liveState.timeOfDay}` : '',
        liveState.location ? `地点: ${liveState.location}` : '',
        liveState.mood ? `情绪: ${liveState.mood}` : '',
        liveState.outfit ? `着装: ${liveState.outfit}` : '',
        liveState.activeGoals?.length ? `目标: ${liveState.activeGoals.join('；')}` : '',
      ].filter(Boolean)
    : [];

  // Story director: goal ledger, last directive, writer receipts and schedule context.
  const directorSections: string[] = [];
  if (director) {
    const dstate = director.state;
    if (dstate?.characterMatrix && dstate.characterMatrix.length > 0) {
      directorSections.push(
        formatCharacterMatrixPromptBlock(dstate.characterMatrix, {
          audience: 'director',
          currentFloor: turns.length,
        }),
      );
      // Off-screen character clock audit: flag characters absent for >= 3 floors so their timeline doesn't freeze!
      if (turns.length >= 3) {
        const tokenMap = buildDisambiguatedMatrixTokenMap(dstate.characterMatrix);
        const recent3Blob = turns
          .slice(-3)
          .flatMap((t) => [t.userMessage, t.narrative, t.focusRole])
          .filter(Boolean)
          .join('\n')
          .toLowerCase();
        const earlierBlob = turns
          .slice(0, -3)
          .flatMap((t) => [t.userMessage, t.narrative, t.memorySummary, t.focusRole])
          .filter(Boolean)
          .join('\n')
          .toLowerCase();
        const staleOffscreen = dstate.characterMatrix.filter((c) => {
          if (c.presenceMode === 'dormant' || c.locked) return false;
          const tks = tokenMap.get(normalizeCharNameKey(c.name)) ?? [c.name];
          const inRecent3 = tks.some((tk) => recent3Blob.includes(tk.toLowerCase()));
          if (inRecent3) return false;
          const wasSeenBefore =
            tks.some((tk) => earlierBlob.includes(tk.toLowerCase())) ||
            (c.updatedAtFloor !== undefined && turns.length - c.updatedAtFloor >= 3);
          return wasSeenBefore;
        });
        if (staleOffscreen.length > 0) {
          directorSections.push(
            [
              '【⏱️ 场外角色时钟推进审计（防止不在场人物时间冻结）】',
              `以下已登场角色已连续 ≥3 楼未在眼前现场出现（当前第 #${turns.length} 楼${liveState?.timeOfDay ? `，当前剧情时间：${liveState.timeOfDay}` : ''}）：`,
              ...staleOffscreen.map(
                (c) =>
                  `- 【${c.name}】（上次状态停留在 #${c.updatedAtFloor ?? 0} 楼：短期目的「${c.shortTermGoal}」｜日常「${c.dailyNeedsAndCircle}」）`,
              ),
              '请结合剧情中已经流逝的时间（跨时段/跨天），按各自真实性格与能力在 `<characters>` 中把她们的场外进度往前拨一格（例如原先筹办的事有了阶段结果、遇到新小麻烦、或日程切换），无需强行拉回本轮现场，但要保证下次重逢/联络时她们真的在过自己的日子、绝不卡在几天前的旧日程！',
            ].join('\n'),
          );
        }
      }
    } else {
      directorSections.push(
        '【当前节点全员分层状态矩阵】\n（尚未建立：请按「先人物状态、后推导剧情」两步法，先输出 `<characters>...</characters>` 建立在场及关联核心人物的状态卡，再输出 `<director>...</director>`！）',
      );
    }
    const g = dstate?.goals;
    directorSections.push(
      g
        ? [
            '【当前目标账本】',
            g.long ? `长期目标: ${g.long}` : '',
            g.mid ? `中期目标: ${g.mid}` : '',
            g.short ? `短期目标: ${g.short}` : '',
            g.next ? `下一步: ${g.next}` : '',
          ]
            .filter(Boolean)
            .join('\n')
        : '【当前目标账本】\n（尚未建立：这是你第一次运行，请先立下长期 / 中期 / 短期目标。）',
    );
    if (dstate?.directive) {
      directorSections.push(
        `【上一次导演指令（第 ${dstate.directiveFloor ?? dstate.lastDirectorFloor} 楼）】\n${dstate.directive}`,
      );
    }
    const stall = director.stall;
    if (stall && stall.threshold > 0 && g?.short) {
      if (stall.stalled) {
        directorSections.push(
          [
            '【停滞告警】',
            `短期目标「${g.short}」自第 ${stall.goalSetFloor ?? 0} 楼设定以来已连续 ${stall.age} 楼未改写（停滞阈值 ${stall.threshold} 楼；期间写手回执 ${stall.receipts} 条）。`,
            '本轮必须改写短期目标：把它推进为更具体、更小的下一步，或收束旧目标后切换到新的短期目标 / 中期目标。原样重复旧短期目标（或省略短期目标）会被引擎拒绝并要求重交。',
          ].join('\n'),
        );
      } else {
        directorSections.push(
          `【账本时效】短期目标自第 ${stall.goalSetFloor ?? 0} 楼设定，已保持 ${stall.age} 楼（停滞阈值 ${stall.threshold} 楼，期间写手回执 ${stall.receipts} 条）。`,
        );
      }
    }
    const receipts = (dstate?.receipts ?? []).filter((r) => r.floor > (dstate?.lastDirectorFloor ?? -1));
    if (receipts.length > 0) {
      directorSections.push(
        '【写手回执（上次导演之后，每楼写手自报的推进）】\n' + receipts.map((r) => `- 第 ${r.floor} 楼：${r.note}`).join('\n'),
      );
    }
    directorSections.push(
      [
        '【导演调度】',
        `当前已提交楼层：${director.floors}`,
        `上次导演运行：${dstate && dstate.lastDirectorFloor >= 0 ? `第 ${dstate.lastDirectorFloor} 楼` : '尚未运行'}`,
        director.adaptive
          ? `调度：自适应（可在输出里给「下次刷新: K」，${minGapFloor}–${director.maxInterval} 楼；不给则按每 ${director.interval} 楼）${spacingFloor > 0 ? `；最低间隔 ${spacingFloor} 楼，K 低于此值会被提升到 ${spacingFloor} 楼` : ''}。`
          : `调度：固定每 ${Math.max(director.interval, spacingFloor)} 楼运行一次${spacingFloor > 0 ? `（最低间隔 ${spacingFloor} 楼）` : ''}。`,
      ].join('\n'),
    );
  }

  const digests: Record<string, string> = { ...(incremental?.digests ?? {}) };
  if (hasLoreIndex) digests.index = loreIndexDigest;
  const lastTurnIndex = turns.length > 0
    ? turns[turns.length - 1].index
    : incremental?.lastTurnIndex ?? 0;
  const seen = new Set<string>(incremental?.seenEntries ?? []);
  const addSeen = (token: string) => { seen.add(token); };
  const addTableLines = (onlyFreshOf?: ReadonlySet<string>): Array<{ title: string; lines: string[] }> => {
    const changed: Array<{ title: string; lines: string[] }> = [];
    for (const section of sections) {
      const { title, body } = tableSectionTitle(section);
      if (!title) continue;
      const freshLines: string[] = [];
      for (const raw of body.split('\n')) {
        const line = raw.trim();
        if (!line) continue;
        const token = tableLineToken(title, line);
        if (!onlyFreshOf || !onlyFreshOf.has(token)) freshLines.push(line);
        addSeen(token);
      }
      if (onlyFreshOf && freshLines.length > 0) changed.push({ title, lines: freshLines });
      else if (onlyFreshOf) changed.push({ title, lines: [] });
    }
    return changed;
  };
  const renderRuby = (onlyFreshOf?: ReadonlySet<string>): string[] => {
    const fresh: string[] = [];
    for (const entry of rubyEntries) {
      if (!onlyFreshOf || !onlyFreshOf.has(entry.token)) fresh.push(entry.text);
      addSeen(entry.token);
    }
    return fresh;
  };
  const finishState = (): PlannerPromptState => ({
    digests,
    seenEntries: Array.from(seen),
    lastTurnIndex,
  });

  // ---- incremental task for a reused planner: only what changed since its previous task ----
  if (incremental) {
    const prevSeen = new Set(incremental.seenEntries ?? []);
    const parts: string[] = [
      '【本轮增量任务】\n这是你的本轮任务增量：下面只列出与上一条任务相比新增或变化的部分；未列出的内容（角色基础信息、未变化的世界书索引、已读词条、未变化的表与档案、此前楼层）与上一条任务一致，仍然有效。',
      ...directorSections,
    ];
    if (hasLoreIndex && incremental.digests?.index !== loreIndexDigest) {
      parts.push(
        `【世界书索引（已更新；全部启用词条的标题与关键词；未读全文）】\n${loreIndexText!.trim()}\n` +
          `（未命中的其余词条仍只提供索引：若本轮需要其中某条的设定、角色、地点或线索登场或被引用，请在输出末尾加 \`<lore>L003, L017</lore>\` 点名，最多 ${PLANNER_LORE_MAX_PROMOTIONS} 条；只写方向，不要编造其中细节。）`,
      );
    }
    if (matchedLoreEntries && matchedLoreEntries.length > 0) {
      const freshEntries = matchedLoreEntries.filter((e) => !prevSeen.has(e.token));
      for (const e of matchedLoreEntries) addSeen(e.token);
      if (freshEntries.length > 0) {
        parts.push(`【本轮新增或变化的已命中世界书词条（全文）】\n${freshEntries.map((e) => e.text).join('\n\n')}`);
      }
    } else if (loreMatchedText && loreMatchedText.trim()) {
      parts.push(`【本轮已命中的世界书词条（全文）】\n${loreMatchedText.trim()}`);
    }
    if (liveStateLines.length > 0) {
      parts.push(`【实时状态】\n${liveStateLines.join(' | ')}`);
    }
    if (config.includeTableDbContext && sections.length > 0) {
      for (const { title, lines } of addTableLines(prevSeen)) {
        if (lines.length > 0) parts.push(`${title}（仅新增或变化的行）\n${lines.join('\n')}`);
      }
    }
    const freshArchive = renderRuby(prevSeen);
    if (freshArchive.length > 0) {
      parts.push(`【动态角色/剧情档案（新增或更新）】\n${freshArchive.join('\n\n')}`);
    }
    const newTurns = turns.filter((t) => t.index > incremental.lastTurnIndex).slice(-config.contextTurns);
    const newLines = renderTurnLines(newTurns);
    if (newLines.length > 0) {
      parts.push(`【近期剧情（新增 ${newTurns.length} 轮）】\n${newLines.join('\n\n')}`);
    }
    parts.push(`【本轮玩家输入】\n${userInput}`);
    parts.push(
      '请按三步法输出：① `<characters>...</characters>`（更新有变动的角色状态与【面具与弧光张力】） → ② `<spark>...</spark>`（确认如何无缝接住上一楼最后一秒定格现场、用什么具体小事切入主线或安心品日常角色魅力，严守比例守恒防极端） → ③ `<director>...</director>`（含 `切入点:`、`本段价值:`、`叙事机位:`、`冲突切口:` 与 `本轮推进:`，既不夸大敌意搞狗血，也不夸大好感无脑媚 user）：',
    );
    return {
      systemPrompt: [
        '[System Rule]',
        '你是本故事的底层戏剧总导演（主线锚定、跨楼连贯、日常魅力与戏剧张力调控器）。严格遵循：① `<characters>...</characters>` 结算角色状态与弧光；② `<spark>...</spark>` 锁定上一楼无缝接力切口、本段核心存在价值（🌸日常魅力 / 💞关系拉扯 / 🧭主线小切口）与比例守恒分寸；③ `<director>...</director>`（阶段 / 长期目标 / 中期目标 / 短期目标 / 下一步 / 切入点 / 本段价值 / 叙事机位 / 冲突切口 / 本轮推进 / 伏笔 / 禁则），不写小说正文；严禁悬置上一幕跳戏，严禁刻意夸大负面灾难或正向倒贴媚 user。',
      ].join('\n'),
      userPrompt: parts.join('\n\n'),
      state: finishState(),
    };
  }

  // ---- full task (fresh planner / external API / direct callers) ----------------------------
  const recentLines = renderTurnLines(turns.slice(-config.contextTurns));
  const userParts: string[] = [];
  if (card) {
    const cardBrief = [
      `角色名: ${card.name}`,
      card.scenario ? `当前情景: ${card.scenario.slice(0, 600)}` : '',
      card.personality ? `核心性格: ${card.personality.slice(0, 500)}` : '',
    ]
      .filter(Boolean)
      .join('\n');
    if (cardBrief) userParts.push(`【角色基础信息】\n${cardBrief}`);
  }
  if (directorSections.length > 0) userParts.push(...directorSections);

  if (hasLoreIndex) {
    // The instruction lives with the index, not in the system prompt, so it also reaches a planner
    // running a custom system prompt.
    userParts.push(
      `【世界书索引（全部启用词条的标题与关键词；未读全文）】\n${loreIndexText!.trim()}\n` +
        `（除【本轮已命中的世界书词条】外，你没有读过其他词条的正文。若本轮需要其中某条尚未命中的设定、角色、地点或线索登场或被引用，请在输出末尾加 \`<lore>L003, L017</lore>\` 点名，最多 ${PLANNER_LORE_MAX_PROMOTIONS} 条，系统会把它们的全文临时交给写手。只写方向，不要编造其中细节；无需点名则不要输出 \`<lore>\`。）`,
    );
  }
  if (loreMatchedText && loreMatchedText.trim()) {
    userParts.push(`【本轮已命中的世界书词条（全文）】\n${loreMatchedText.trim()}`);
  }

  if (liveStateLines.length > 0) {
    userParts.push(`【实时状态】\n${liveStateLines.join(' | ')}`);
  }

  if (tableDbOverview && config.includeTableDbContext) {
    userParts.push(`【结构化记忆数据库视图】\n${tableDbOverview}`);
  }

  if (rubyEntries.length > 0) {
    userParts.push(`【动态角色/剧情档案】\n${rubyEntries.map((e) => e.text).join('\n\n')}`);
  }

  if (recentLines.length > 0) {
    userParts.push(`【近期剧情（最近 ${recentLines.length} 轮）】\n${recentLines.join('\n\n')}`);
  }

  userParts.push(`【本轮玩家输入】\n${userInput}`);
  userParts.push(
    '请严格按三步法输出：\n1. `<characters>` 块（每个核心角色用 `[角色: 名字]` 开头，依次列出 `长线追求:` / `短期目的:` / `眼下烦恼与情绪疙瘩:` / `日常需求与自有圈子:` / `认知视角与盲区:` / `人际张力与对人态度:` / `面具与弧光张力:` / `突遭意外:`）；\n2. `<spark>` 块（确认如何无缝接住上一楼最后一秒现场、如何用眼前小事切入主线或写活日常角色魅力，严守比例守恒拒绝走极端）；\n3. `<director>` 块（包含 `长期目标:`、`切入点:`、`本段价值:`、`叙事机位:`、`冲突切口:` 与 `本轮推进:`，确保前后连贯、本段有趣点与角色/主线意义清晰，绝不夸大负面或无脑媚 user）：',
  );

  // Record what this full task showed so the next task of the same lease can be incremental.
  if (matchedLoreEntries) for (const e of matchedLoreEntries) addSeen(e.token);
  if (config.includeTableDbContext) addTableLines();
  renderRuby();

  return {
    systemPrompt,
    userPrompt: userParts.join('\n\n'),
    state: finishState(),
  };
}
