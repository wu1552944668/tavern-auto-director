/**
 * Shapes the story log into the SillyTavern-style chat array that card scripts see.
 *
 * Kept in its own module (no React, no browser globals) so the row/target mapping can be unit
 * tested directly and so a UI-side module-level side effect can never break those tests.
 */

/** Where a visible chat row actually lives in the JSONL story log. */
export type ChatRowTarget =
  | { kind: 'greeting'; greetingIndex: number }
  | { kind: 'assistant'; turnId: string; index: number }
  | { kind: 'user'; turnId: string; index: number };

export interface ChatRowSourceTurn {
  turnId: string;
  index: number;
  userMessage?: string;
  narrative: string;
}

export interface ChatRowBuildInput {
  opening?: string;
  characterName: string;
  userName: string;
  activeGreetingIndex: number;
  greetings: string[];
  turns: ChatRowSourceTurn[];
  statData?: Record<string, unknown>;
  savedSnapshots: Map<string, Record<string, unknown> | null>;
  recentSnapshots: Map<string, Record<string, unknown> | null>;
}

export interface ChatRowView {
  rows: Array<Record<string, unknown>>;
  targets: Array<ChatRowTarget | null>;
  lastTurnIndex: number | null;
}

/**
 * `rows[i]` and `targets[i]` must always describe the same floor. They are pushed inside the same
 * branches on purpose: a drift between them would make a helper script's `setChatMessages(id)`
 * rewrite a different turn, silently and without any error.
 */
export function buildChatRows(input: ChatRowBuildInput): ChatRowView {
  const {
    opening, characterName: character, userName: user, activeGreetingIndex: openingSwipe,
    greetings, turns, statData, savedSnapshots, recentSnapshots,
  } = input;
  const row = (name: string, text: string, is_user: boolean) => ({ name, is_user, is_system: false, mes: text, message: text });
  const rows: Array<Record<string, unknown>> = [];
  const targets: Array<ChatRowTarget | null> = [];
  if (opening !== undefined) {
    rows.push({
      ...row(character, opening, false), tavernTurnIndex: 0, swipe_id: openingSwipe, swipes: greetings,
      variables: greetings.map((_, i) => i === openingSwipe && turns.length === 0 ? { stat_data: statData ?? {} } : {}),
    });
    targets.push({ kind: 'greeting', greetingIndex: openingSwipe });
  }
  turns.forEach((turn, i) => {
    if (turn.userMessage) {
      rows.push({ ...row(user, turn.userMessage, true), variables: [{}] });
      targets.push({ kind: 'user', turnId: turn.turnId, index: turn.index });
    }
    rows.push({
      ...row(character, turn.narrative, false), tavernTurnIndex: turn.index, swipe_id: 0,
      get variables() {
        const stat = i === turns.length - 1 ? statData : savedSnapshots.has(turn.turnId)
          ? savedSnapshots.get(turn.turnId) : recentSnapshots.get(turn.turnId);
        return [stat == null ? {} : { stat_data: stat }];
      },
    });
    targets.push({ kind: 'assistant', turnId: turn.turnId, index: turn.index });
  });
  return { rows, targets, lastTurnIndex: turns.at(-1)?.index ?? null };
}
