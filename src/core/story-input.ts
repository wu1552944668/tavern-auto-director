import { resolveActiveOpeningGreeting } from './analyzer-engine.js';
import { LORE_SCAN_RECENT_TURNS } from './lorebook-engine.js';
import { stripMemorySummaryTags } from './memory-engine.js';
import { promptOptionBody, stripPromptOptionBlocks } from './regex-engine.js';
import type { CharacterCard, StoryTurn, TavernConfig } from './types.js';

export function cleanAssistantHistory(text: string): string {
  return stripPromptOptionBlocks(stripMemorySummaryTags(text));
}

// Only an entire, explicit selection is actionable. Numbers inside prose, quantities and
// ambiguous menus must not silently become player actions.
export function choiceNumber(input: string): number | undefined {
  if (/^[1-9]\d?$/.test(input.trim())) return Number(input);
  const match =
    /^(?:(?:我)?(?:选择?|选项)\s*(?:第\s*)?|第\s*)([1-9]\d?|[一二三四五六七八九十两])\s*(?:个|项|条|种)?[。.!！]?$/.exec(
      input.trim(),
    );
  if (!match) return undefined;
  return match[1] === '两' ? 2 : Number(match[1]) || '一二三四五六七八九十'.indexOf(match[1]) + 1;
}

function numberedActions(text: string): string[] {
  const menu = promptOptionBody(text);
  const labels = [...menu.matchAll(/(?:^|\s)([1-9]\d?)[.、．)）:：](?!\d)\s*/g)];
  if (labels.some((m, i) => Number(m[1]) !== i + 1)) return [];
  return labels.map((label, i) => menu.slice(label.index + label[0].length, labels[i + 1]?.index).trim());
}

/** Resolve against the immediately preceding assistant only, never a stale session.latestOptions. */
export function withSelectedAction(input: string, previous?: StoryTurn, opening = ''): string {
  const number = choiceNumber(input);
  if (!number || (previous as { userOnly?: boolean } | undefined)?.userOnly) return input;
  const structured = previous?.options ?? [];
  const numbered = numberedActions(previous?.narrative ?? opening);
  // A host may have extracted only the first label of a one-line menu.
  const useMenu = numbered.length > structured.length;
  const count = useMenu ? numbered.length : structured.length;
  if (/^\d+$/.test(input.trim()) && count < 2) return input;
  const action = useMenu ? numbered[number - 1] : structured[number - 1]?.text?.trim();
  return action ? input + '\n【已选行动】' + action : input;
}

/** Keep original turn objects for storage and hashing. Only prompt copies get choice context. */
export const SKIP_SMALL_LABEL = '⏩ 小跨幕';
export const SKIP_LARGE_LABEL = '⏭️ 大跨幕';

const SKIP_SMALL_RE = /^(?:⏩\s*小跨幕|\/skip(?:_small|small)?\b)(?:\s*[:：\-—]?\s*(.*))?$/i;
const SKIP_LARGE_RE = /^(?:⏭️?\s*大跨幕|\/skip(?:_large|large|big)\b)(?:\s*[:：\-—]?\s*(.*))?$/i;

export function parseSceneSkipKind(input: string): { kind: 'small' | 'large'; note: string } | null {
  const trimmed = input.trim();
  const large = SKIP_LARGE_RE.exec(trimmed);
  if (large) return { kind: 'large', note: (large[1] ?? '').trim() };
  const small = SKIP_SMALL_RE.exec(trimmed);
  if (small) return { kind: 'small', note: (small[1] ?? '').trim() };
  return null;
}

export function withSceneSkipDirective(input: string): string {
  const parsed = parseSceneSkipKind(input);
  if (!parsed) return input;
  const noteClause = parsed.note ? `（玩家指定跨幕目标落点：${parsed.note}）` : '';
  if (parsed.kind === 'small') {
    return (
      `${input.trim()}\n` +
      `【跨幕导演指令 · ⏩ 小跨幕 Skip Small】${noteClause}请先自然收束当前已完成的寒暄或琐碎过渡（如赶路、收拾、短暂等待或几十分钟至半天内的日常流转），**严禁无端制造未经铺垫的突发袭击/危机**；随后直接切入下一个有看点的互动现场开端，并遵循「单拍落点停笔规则（Single-Beat Stopping Rule）」在角色率先开口或做出第一个鲜活动作处利落停笔，把互动权交还玩家。`
    );
  }
  return (
    `${input.trim()}\n` +
    `【跨幕导演指令 · ⏭️ 大跨幕 Skip Large】${noteClause}请采用有生活质感与角色魅力的蒙太奇过渡，自然跨过接下来一段平稳日常或既定筹备期（跨度约一天至数天，或推进至当前短期目标/约定日程的下一个关键节点前夕），简练交代期间人物状态、关系余韵与场外自然流转（同步更新状态栏时间/地点），随后直接拉开新节点的核心现场并在第一拍关键互动处利落停笔（严禁替玩家做重大抉择）。`
  );
}

function promptHistory(turns: StoryTurn[], opening = ''): StoryTurn[] {
  return turns.map((turn, i) => {
    if (!turn.userMessage) return turn;
    const userMessage = withSceneSkipDirective(withSelectedAction(turn.userMessage, turns[i - 1], opening));
    return userMessage === turn.userMessage ? turn : { ...turn, userMessage };
  });
}

export function recentStoryMessages(turns: readonly StoryTurn[], limit = LORE_SCAN_RECENT_TURNS): string[] {
  const messages: string[] = [];
  for (const turn of turns.slice(-limit)) {
    if (turn.userMessage) messages.push(turn.userMessage);
    const narrative = cleanAssistantHistory(turn.narrative || '');
    if (narrative) messages.push(narrative);
  }
  return messages;
}

export function buildStoryInput(
  turns: StoryTurn[],
  input: string,
  config: TavernConfig,
  card: CharacterCard | null,
  storyKey: string,
) {
  const opening = card ? resolveActiveOpeningGreeting(card, config.activeGreetingIndices?.[storyKey]) : '';
  const userInput = withSceneSkipDirective(withSelectedAction(input, turns.at(-1), opening));
  const history = promptHistory(turns, opening);
  const scanMessages = recentStoryMessages(history);
  if (userInput) scanMessages.push(userInput);
  return { userInput, history, scanMessages };
}
