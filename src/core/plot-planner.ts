import { cleanAssistantHistory } from './story-input.js';
import crypto from 'node:crypto';
import { cleanAnalyzerBodyText, extractAnalyzerBodyContent } from './analyzer-engine.js';
import { scanLorebooks } from './lorebook-engine.js';
import { stripThinkingBlocks } from './table-db-engine.js';
import {
  buildDisambiguatedMatrixTokenMap,
  formatCharacterMatrixPromptBlock,
  normalizeCharNameKey,
} from './character-matrix.js';
import { CHRONICLE_PRINCIPLES_PROMPT } from './chronicle-spine.js';
import type { PlotPlannerConfig } from './table-db-types.js';
import type { CharacterCard, LiveCharacterState, Lorebook, StoryDirectorState, StoryTurn } from './types.js';
import type { DirectorStallInfo } from './story-director.js';

/** One world-book entry whose full text is shown to the planner this turn. */
export interface PlannerMatchedLoreEntry {
  /** Only entries listed in the title index carry an `L001` id; unindexed matches still provide full text. */
  id?: string;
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
 * for these messages (constants plus matches), including full text even when beyond the 150-entry title index.
 */
export function buildPlannerMatchedLoreEntries(
  books: ReadonlyArray<Lorebook | null | undefined>,
  scanMessages: ReadonlyArray<string>,
  index: PlannerLoreIndex,
): PlannerMatchedLoreEntry[] {
  const usable = books.filter((b): b is Lorebook => Boolean(b));
  if (usable.length === 0 || index.total === 0) return [];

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

  return active.map(({ entry, entryKey }) => {
    const id = idByKey.get(entryKey);
    const title = entry.comment.trim() || '未命名词条';
    const text = `### ${id ? id + ' ' : ''}${title}${entry.constant ? '（常驻）' : ''}\n${entry.content.trim()}`;
    return { id, text, token: `${entryKey}#${shortDigest(text)}` };
  });
}

export function formatPlannerMatchedLoreBlocks(entries: ReadonlyArray<PlannerMatchedLoreEntry>): string {
  return entries.map((e) => e.text).join('\n\n');
}

export function buildPlannerMatchedLoreText(
  books: ReadonlyArray<Lorebook | null | undefined>,
  scanMessages: ReadonlyArray<string>,
  index: PlannerLoreIndex,
): string {
  return formatPlannerMatchedLoreBlocks(buildPlannerMatchedLoreEntries(books, scanMessages, index));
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
    '你是本故事的戏剧总导演（主支线双轨锚定、精确时间线总账维护、日常/冲突节奏调控与人物弧光生成器）：不写小说正文。你在写手落笔之前运行，严格遵循「① 先定锚（更新角色状态 + 维护纯文字【事件及时间线】与【成长线】总账） → ② 再判轨（确认锁定主线不偏航，明确本轮是推进主线还是在主线内走支线） → ③ 下发单拍接力推进指令」工作流。',
    '第一步（定锚一 · 角色四大活人状态）：输出 `<characters>...</characters>` 结算有状态变化的角色（含场外久未同场角色的时钟自然推进），聚焦四大动态维度：身体状态（体力/伤病/醉意/衣着痕迹/情动敏感余韵或私密印记） / 近期目标与困难（主动在忙的事+卡在哪道现实难题） / 小情绪与心结 + 面具与真实想法 + 认知视角与盲区 / 社交动态与圈子 + 人际张力与对人态度（社交摩擦与对他人/user企图），以及长线追求 / 突遭意外（已过去写 [已消解]）。',
    '第二步（定锚二 · 精确编年总账，当存在历史剧情时必填）：输出 `<chronicle>...</chronicle>`，**注意 `<chronicle>` 内部正文严禁包含任何 XML 标签，必须 100% 纯文字**，把新增楼层发生的事件按以下八条铁律归并到总账中：',
    CHRONICLE_PRINCIPLES_PROMPT,
    '第三步（创造力与判轨闸门，推荐）：输出简短 `<spark>...</spark>`（系统自动剥离不进正文）：',
    '  - 跨楼接力与双轨判定: 先核对上一楼最后一秒停在什么话头/动作（无缝接住，严禁跳戏！），以及当前锁定的主线节点（未真正完结前严禁擅自偷换主线！），明确本轮适合【主线推进】还是在当前主线框架下【支线展开】（日常角色魅力、关系拉扯、棘手问题解难专线、背德升温事件均可作为当前主线 I 下的支线 1/2/3 安心展开，写完支线自然回流主线）。',
    '  - 推进 ≠ 强行转折 & 比例守恒 & 单拍停笔: 情绪消化、日常魅力延展、关系半步试探都是有效推进（严禁空降突发危机硬掐好戏）；既不夸大敌意搞狗血，也不夸大好感让角色无脑媚玩家；每楼只写透单一互动节拍并在悬停点利落停笔。',
    '第四步（必填）：输出一个 `<director>...</director>` 块；块内每项一行「键: 值」，块外不要写多余解释：',
    '阶段: 继续中期 | 切换中期 | 收束长期（三选一）',
    '主线状态: 进行中 | 已收束切换（仅当当前锁定的主线事件 I 已彻底完结并在 `<chronicle>` 记入 `• I...结束` 时，才允许填「已收束切换」并推进到主线 II；否则必须填「进行中」并严守锁定主线！）',
    '当前轨道: 主线推进 | 支线展开（二者择一）',
    '当前支线: 若走「支线展开」，写明挂载在当前主线下的支线编号与简称（如 `2. 雨夜留宿试探底线`）；走主线则留空',
    '长期目标: 当前锁定的主线事件节点（若已加锁且主线状态=进行中，必须原样保持锁定主线，严禁偷换偏航！）',
    '中期目标: 当前篇章（通常 3–8 楼）要解开的具体局面或关系课题',
    '短期目标: 接下来 1–3 楼的具体落点（出现【停滞告警】时必须改写）',
    '下一步: 本轮之后谁做什么、局面怎么自然延续（具体到人，不替玩家做决定）',
    '关键锚点: 1–3 条不可违背的关键事件/细节/承诺/身体与关系既成事实（分号分隔，供引擎锁定防吃书）',
    '切入点: 如何从上一楼最后一秒的话头/动作无缝接力，并借眼前具体小事自然展开',
    '本段价值: 标明属于【🌸日常魅力与生活质感】/【💞关系默契与张力拉扯】/【🧭主线小切口破局】/【🔥背德张力】哪一类，写明这段戏好玩在哪、对角色成长线或主线有什么实质意义',
    '叙事机位: 主现场群像 | 他者滤镜反看 | 主现场+末尾幕间场外切镜 | 平行交叉剪辑',
    '冲突切口: 本轮互动中的微妙张力、性格反差或信息差支点（比例守恒：不夸大敌对，不无脑顺从媚玩家）',
    '本轮推进: 写手本轮正文要落地的单一核心场面与互动重点（1–2 句，推进 ≠ 强行转折，不预写死谁顺从谁）',
    '停笔点: 单拍落点停笔位置（Single-Beat Stopping Rule：写到角色哪句关键话头、微动作反应或悬停点就干脆收笔交还互动，严禁贪多连跨多场戏）',
    '伏笔: 埋 <新伏笔> / 收 <已有伏笔>（无则留空）',
    '禁则: 本轮不能发生的 1–2 条（如违背关键锚点吃书、偷换锁定主线、夸大好感倒贴媚玩家、提前透支主线结局）',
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
      const ai = cleanAnalyzerBodyText(extractAnalyzerBodyContent(cleanAssistantHistory(t.narrative || '')));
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
    const pinnedMain = dstate?.pinnedMainGoal?.trim();
    const isMainLocked = dstate?.mainGoalLocked !== false && Boolean(pinnedMain);
    if (dstate?.storyChronicle?.trim()) {
      directorSections.push(
        `【当前事件及时间线 + 成长线滚动总账（请在此基础上按时间推进归并新增楼层，输出在 <chronicle> 内且内部纯文字无 XML）】\n${dstate.storyChronicle.trim()}`,
      );
    } else if (turns.length > 0) {
      directorSections.push(
        '【当前事件及时间线 + 成长线滚动总账】\n（尚未建立：请结合下方剧情在 `<chronicle>...</chronicle>` 中建立首版纯文字 `【事件及时间线】` + `【成长线】` 总账，精确标明时间节点且不回避任何敏感细节！）',
      );
    }
    if (pinnedMain || dstate?.activeTrack || (dstate?.pinnedKeyFacts && dstate.pinnedKeyFacts.length > 0)) {
      directorSections.push(
        [
          '【主支线双轨锁与不可违背事实锚点】',
          pinnedMain
            ? `${isMainLocked ? '🔒 已锁定主线节点（未真正完结写入 `• I...结束` 前严禁擅自偷换！）' : '🔓 当前主线节点'}: ${pinnedMain}`
            : '',
          dstate?.activeTrack === 'sub'
            ? `🌿 上轮运行轨道: 支线展开${dstate.activeSubThread ? `（${dstate.activeSubThread}）` : ''}`
            : dstate?.activeTrack === 'main'
              ? '🧭 上轮运行轨道: 主线推进'
              : '',
          ...(dstate?.pinnedKeyFacts && dstate.pinnedKeyFacts.length > 0
            ? ['📌 已锁定关键细节与关系既成事实:', ...dstate.pinnedKeyFacts.map((f) => `  - ${f}`)]
            : []),
        ]
          .filter(Boolean)
          .join('\n'),
      );
    }
    directorSections.push(
      g
        ? [
            '【当前目标账本】',
            (pinnedMain || g.long) ? `长期目标: ${pinnedMain || g.long}` : '',
            g.mid ? `中期目标: ${g.mid}` : '',
            g.short ? `短期目标: ${g.short}` : '',
            g.next ? `下一步: ${g.next}` : '',
          ]
            .filter(Boolean)
            .join('\n')
        : '【当前目标账本】\n（尚未建立：这是你第一次运行，请先立下长期主线节点 / 中期 / 短期目标。）',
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
      '请按四步法输出：① `<characters>...</characters>`（更新有变动的角色状态与弧光） → ② `<chronicle>...</chronicle>`（纯文字无内部 XML，精确记录时间节点、主线 I/II 与支线 1/2/3 及【成长线】，不回避任何敏感细节） → ③ `<spark>...</spark>`（先核对锁定主线与关键细节锚点，再判轨决定本轮走主线推进还是支线展开） → ④ `<director>...</director>`（含 `主线状态:`、`当前轨道:`、`当前支线:`、`关键锚点:`、`切入点:`、`本段价值:`、`本轮推进:` 与 `停笔点:`）：',
    );
    return {
      systemPrompt: [
        '[System Rule]',
        '你是本故事的底层戏剧总导演（主支线双轨锚定、精确时间线总账维护与戏剧张力调控器）。严格遵循：① `<characters>` 结算角色状态；② `<chronicle>` 维护纯文字无内部 XML 的 `【事件及时间线】` + `【成长线】`（精确时间节点，不回避敏感事实）；③ `<spark>` 定锚后判轨（推进主线 vs 挂载支线）；④ `<director>`（阶段 / 主线状态 / 当前轨道 / 当前支线 / 长期目标 / 中期目标 / 短期目标 / 下一步 / 关键锚点 / 切入点 / 本段价值 / 叙事机位 / 冲突切口 / 本轮推进 / 停笔点 / 伏笔 / 禁则），锁定主线在未完结前严禁偏航改写，不写小说正文。',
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
    '请严格按四步法输出：\n1. `<characters>` 块（更新核心角色独立节点状态与【面具与弧光张力】）；\n2. `<chronicle>` 块（若已有剧情楼层则必填：块内 100% 纯文字无任何 XML 标签，严格按 `【事件及时间线】` + `【成长线】` 双栏格式精确记录时间节点、主线 I/II 与支线 1/2/3 及人物关系/性格实质进展，不回避任何敏感/背德事实）；\n3. `<spark>` 块（先核对锁定主线与关键细节锚点，再明确判定本轮走「主线推进」还是在当前主线下走「支线展开」）；\n4. `<director>` 块（包含 `主线状态:`、`当前轨道:`、`当前支线:`、`长期目标:`、`关键锚点:`、`切入点:`、`本段价值:`、`本轮推进:` 与 `停笔点:`，锁定主线未收束前严禁偷换，比例守恒防极端）：',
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
