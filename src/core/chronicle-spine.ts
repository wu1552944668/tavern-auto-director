import { blankSpans, findProtectedSpans, removeSpans, type TextSpan } from './text-ranges.js';
import type { StoryChronicleSnapshot, StoryDirectorState } from './types.js';

export const DEFAULT_CHRONICLE_TEMPLATE = [
  '【事件及时间线】',
  '• I.{主线事件I}开始（{具体时间节点}）',
  '  - 1.{支线事件1}（{具体时间节点}）: {简要描述}',
  '• I.{主线事件I}结束（{具体时间节点}）: {支线总结、主线进度}',
  '',
  '【成长线】',
  '• {人物名} :{主线和支线事件对人物性格的影响}',
  '• {人物间关系进展}',
].join('\n');

export const CHRONICLE_PRINCIPLES_PROMPT = [
  '【编年总账八条铁律（严格执行）】',
  '1. 按时间顺序或逻辑顺序组织信息，每条主线起止与支线事件必须明确给出具体时间节点（如具体日期/第几天/时辰/钟点）；【事件及时间线必须精确记录时间推进】。',
  '2. 保留关键事件、重要细节、承诺约定、把柄筹码与实质进展，省略冗余环境与修饰描述。',
  '3. 直接陈述已发生的客观事实，避免任何主观评价、抒情或空泛套话。',
  '4. 使用简洁清晰的语言，避免过度修饰。',
  '5. 突出事件发展脉络（主线 I/II 嵌套支线 1/2/3）和关键转折点；尚未真正完结的主线不要提前伪造「结束」行。',
  '6. 总账正文内部严禁使用任何 XML/HTML 标签包裹，100% 使用纯文字进行叙述。',
  '7. 不回避、不弱化任何敏感/亲密/背德内容，如实直白记录身体关系、欲望越界与情感既成事实，保证记录完全还原前文。',
  '8. 必须严格使用以下固定双栏格式输出（一字不改栏目标题）：',
  '',
  '【事件及时间线】',
  '• I.{主线事件I}开始（{具体时间节点}）',
  '  - 1.{支线事件1}（{具体时间节点}）: {简要描述}',
  '  - 2.{支线事件2}（{具体时间节点}）: {简要描述}',
  '• I.{主线事件I}结束（{具体时间节点}）: {支线总结、主线进度}',
  '• II.{主线事件II}开始（{具体时间节点}）',
  '  - 1.{主线事件II内发生的支线事件}（{具体时间节点}）: {简要描述}',
  '',
  '【成长线】',
  '• {人物名} :{主线和支线事件对人物性格的影响}',
  '• {人物间关系进展}',
].join('\n');

const CHRONICLE_BLOCK_RE = /<\s*chronicle\b[^>]*>((?:(?!<\s*chronicle\b)[\s\S])*?)<\/\s*chronicle\s*>/gi;

/**
 * Sanitizes a chronicle text to enforce Principle #6 (zero XML tags inside pure-text narrative)
 * while preserving `【事件及时间线】` and `【成长线】` structure, bullets (`•`, `-`), and timestamps.
 */
export function sanitizeChronicleSpineText(raw: string): string {
  if (!raw) return '';
  let text = String(raw)
    .replace(/```[a-z]*\r?\n?/gi, '')
    .replace(/```/g, '')
    // Strip any accidental XML/HTML tags (<foo>, </foo>, <foo attr="x"/>) while keeping Chinese brackets 【】/《》/「」
    .replace(/<\/?[a-zA-Z][\w:-]*(?:\s+[^<>]*?)?\/?>/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  if (!text) return '';
  return text;
}

/**
 * Extracts `<chronicle>...</chronicle>` from director output (or standalone formatted text containing
 * `【事件及时间线】` + `【成长线】`), returning stripped outer text and clean pure-text chronicle.
 */
export function extractAndStripChronicleBlock(rawText: string): {
  strippedText: string;
  chronicle?: string;
} {
  if (!rawText) return { strippedText: '' };
  const protectedSpans = findProtectedSpans(rawText, {
    cotBlocks: true,
    fencedCode: true,
    inlineCode: true,
  });
  const scannable = blankSpans(rawText, protectedSpans);
  const spans: TextSpan[] = [];
  let lastChronicle = '';
  for (const m of scannable.matchAll(CHRONICLE_BLOCK_RE)) {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    spans.push({ start, end });
    const openEnd = scannable.indexOf('>', start) + 1;
    const closeIdx = scannable.lastIndexOf('<', end - 1);
    const inner = openEnd > 0 && closeIdx >= openEnd ? rawText.slice(openEnd, closeIdx) : (m[1] ?? '');
    const sanitized = sanitizeChronicleSpineText(inner);
    if (sanitized) lastChronicle = sanitized;
  }
  if (spans.length > 0) {
    const strippedText = removeSpans(rawText, spans).replace(/\n{3,}/g, '\n\n').trim();
    return {
      strippedText,
      ...(lastChronicle ? { chronicle: lastChronicle } : {}),
    };
  }
  return { strippedText: rawText };
}

export function validateChronicleFormat(text: string): { ok: boolean; reason?: string } {
  const cleaned = sanitizeChronicleSpineText(text);
  if (!cleaned) return { ok: false, reason: '总账内容为空' };
  if (!cleaned.includes('【事件及时间线】')) {
    return { ok: false, reason: '缺少「【事件及时间线】」标题' };
  }
  if (!cleaned.includes('【成长线】')) {
    return { ok: false, reason: '缺少「【成长线】」标题' };
  }
  return { ok: true };
}

export function normalizeKeyFacts(facts: ReadonlyArray<string> | undefined, maxFacts = 16): string[] {
  if (!Array.isArray(facts)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of facts) {
    const cleaned = sanitizeChronicleSpineText(String(raw ?? ''))
      .replace(/^[-*•\d.)\s]+/, '')
      .trim();
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
    if (out.length >= maxFacts) break;
  }
  return out;
}

export function mergeKeyFacts(
  existing: ReadonlyArray<string> | undefined,
  incoming: ReadonlyArray<string> | undefined,
  maxFacts = 16,
): string[] {
  return normalizeKeyFacts([...(existing ?? []), ...(incoming ?? [])], maxFacts);
}

export function buildChronicleSnapshotFromDirector(
  state: StoryDirectorState | null | undefined,
): StoryChronicleSnapshot | undefined {
  if (!state) return undefined;
  const hasAny = Boolean(
    state.storyChronicle?.trim() ||
      state.pinnedMainGoal?.trim() ||
      state.activeSubThread?.trim() ||
      (state.pinnedKeyFacts && state.pinnedKeyFacts.length > 0) ||
      state.activeTrack,
  );
  if (!hasAny) return undefined;
  return {
    ...(state.storyChronicle?.trim() ? { storyChronicle: state.storyChronicle.trim() } : {}),
    ...(state.pinnedMainGoal?.trim() ? { pinnedMainGoal: state.pinnedMainGoal.trim() } : {}),
    ...(state.mainGoalLocked !== undefined ? { mainGoalLocked: state.mainGoalLocked } : {}),
    ...(state.activeTrack ? { activeTrack: state.activeTrack } : {}),
    ...(state.activeSubThread?.trim() ? { activeSubThread: state.activeSubThread.trim() } : {}),
    ...(state.pinnedKeyFacts?.length ? { pinnedKeyFacts: [...state.pinnedKeyFacts] } : {}),
  };
}
