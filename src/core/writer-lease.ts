import crypto from 'node:crypto';
import type { AgentLease, CharacterCard, LeaseRole, Lorebook, Preset, SessionRuntime, StoryTurn, TavernConfig } from './types.js';

/**
 * Lease policy for the reusable subagents.
 *
 * The background analyzer is deliberately NOT leased: it is disposable and killed after every job.
 * The story-writer and the story-plot-planner keep their context across turns and are retired once
 * they have served too many turns or grown past the context budget.
 */
export interface LeasePolicy {
  /** Turns a subagent may serve before it is retired (0 = unlimited). */
  maxTurns: number;
  /** Context size (tokens) a subagent may reach before it is retired (0 = unlimited). */
  maxContextTokens: number;
}

export const DEFAULT_LEASE_POLICY: LeasePolicy = {
  maxTurns: 8,
  maxContextTokens: 100_000,
};

export function resolveLeasePolicy(config: TavernConfig, role: LeaseRole): LeasePolicy {
  if (role === 'planner') {
    return {
      maxTurns: config.plannerLeaseMaxTurns ?? DEFAULT_LEASE_POLICY.maxTurns,
      maxContextTokens: config.plannerLeaseMaxContextTokens ?? DEFAULT_LEASE_POLICY.maxContextTokens,
    };
  }
  return {
    maxTurns: config.writerLeaseMaxTurns ?? DEFAULT_LEASE_POLICY.maxTurns,
    maxContextTokens: config.writerLeaseMaxContextTokens ?? DEFAULT_LEASE_POLICY.maxContextTokens,
  };
}

function sha1(text: string): string {
  return crypto.createHash('sha1').update(text).digest('hex');
}

/** Short content digest used to key derived lorebook entries in `seenLorebookKeys`. */
export function contentDigest(text: string): string {
  return sha1(text).slice(0, 16);
}

/**
 * Seen-key of a constant entry of a dynamic (memory-layer) world book. TableDB row uids are
 * positional, so the token carries a content digest: an updated table re-sends its new text once.
 */
export function constantEntryToken(bookId: string, entry: { uid: string; content: string }): string {
  return `const:${bookId}:${entry.uid}#${contentDigest(entry.content)}`;
}

/**
 * Seen-key of a chronicle row delivered through the planner's `<recall>`. Keyed on the recalled
 * codes plus the row text (never on the positional uid, which points at another row after inserts).
 */
export function recalledEntryToken(codes: ReadonlyArray<string>, content: string): string {
  return `recalled:${codes.map((c) => c.toUpperCase()).sort().join('+')}:${contentDigest(content)}`;
}

/**
 * Signature of the story context a lease was opened with. Any change to the card, the chat slot,
 * the persona or the preset makes the cached context of the leased subagent stale.
 */
export function computeLeaseSignature(params: {
  storyKey: string;
  cardId?: string;
  personaKey?: string;
  presetId?: string;
  contextEpoch?: number;
  /** Role-specific extra key (e.g. the model tier): a change retires the lease and respawns the subagent. */
  extra?: string;
  /** Fingerprint of the story content the subagent was given (card / preset / lorebooks). */
  contentKey?: string;
}): string {
  return sha1(
    JSON.stringify([
      params.storyKey ?? '',
      params.cardId ?? '',
      params.personaKey ?? '',
      params.presetId ?? '',
      params.contextEpoch ?? 0,
      params.extra ?? '',
      params.contentKey ?? '',
    ]),
  );
}

/**
 * Fingerprint of the static story content a lease was opened with: the card's own text and embedded
 * world book, the preset, and the active external lorebooks.
 *
 * The signature alone only sees ids, so editing a card's description, a preset entry or a
 * lorebook would otherwise leave the leased subagent holding the old text. Dynamic memory layers
 * (the analyzer's chat lorebook and the TableDB worldbook) are deliberately excluded: they change
 * every few turns by design and are carried by the turn delta instead.
 */
export function computeLeaseContentKey(params: {
  card: CharacterCard;
  preset: Preset | null;
  lorebooks: Lorebook[];
}): string {
  const { card, preset, lorebooks } = params;
  return sha1(
    JSON.stringify([
      card.id,
      card.name,
      card.description,
      card.personality,
      card.scenario,
      card.firstMessage,
      card.messageExample,
      card.systemPrompt,
      card.postHistoryInstructions,
      card.alternateGreetings ?? [],
      card.embeddedLorebook ?? null,
      preset ?? null,
      lorebooks,
    ]),
  );
}

/**
 * Digest of the static prompt blocks that ride along with the story content: the Author's Note and
 * the memory-plugin contract. The reused writer keeps them from its first bundle; the turn delta
 * only re-sends them when this digest changes.
 */
export function computeStaticPromptDigest(config: TavernConfig): string {
  return sha1(
    JSON.stringify([
      config.authorsNoteEnabled ? (config.authorsNote ?? '') : '',
      config.memoryPlugin ?? null,
    ]),
  );
}

/**
 * Rolling hash over the floors a lease has already served.
 *
 * Only the floors up to `uptoFloor` are covered, so appending a new floor (the normal case: the
 * writer commits it) never invalidates the lease. Editing, deleting or rolling back a floor that
 * the leased writer already saw does change the hash, which retires the lease.
 */
export function computeServedFloorsHash(turns: StoryTurn[], uptoFloor: number): string {
  let hash = sha1('tavern-served-floors-v1');
  for (const turn of turns) {
    if (typeof turn.index !== 'number' || turn.index > uptoFloor) continue;
    hash = sha1(
      `${hash}|${turn.index}|${turn.userMessage ?? ''}|${turn.narrative ?? ''}|${turn.memorySummary ?? ''}`,
    );
  }
  return hash;
}

/** True when the lease reached either policy threshold and must be retired. */
export function leaseExhausted(
  lease: AgentLease | undefined,
  policy: LeasePolicy,
  measuredContextTokens: number,
): boolean {
  if (!lease) return true;
  if (policy.maxTurns > 0 && lease.turnsServed >= policy.maxTurns) return true;
  const contextTokens = Math.max(lease.contextTokens || 0, measuredContextTokens || 0);
  if (policy.maxContextTokens > 0 && contextTokens >= policy.maxContextTokens) return true;
  return false;
}

export interface LeaseValidity {
  /** The lease may serve another turn. */
  usable: boolean;
  /** Why the lease was retired (empty when usable). */
  reason: string;
}

/**
 * Checks whether `lease` belongs to `windowConversationId`.
 * Subagents can only be messaged or killed by the root conversation window that spawned them;
 * a lease created in another window must be discarded silently without issuing cross-window calls.
 */
export function isLeaseOwnedByWindow(
  lease: AgentLease | undefined,
  windowConversationId: string | undefined,
): boolean {
  if (!lease) return false;
  if (!windowConversationId || windowConversationId === 'default') return true;
  if (!lease.rootConversationId) return true;
  return lease.rootConversationId === windowConversationId;
}

/**
 * Decides whether a lease may serve another turn.
 *
 * A lease is retired when it belongs to a different root window, when the previous reuse wake-up
 * never committed (zombie subagent after host restart or undelivered message), when the story scope
 * changed (card / slot / persona / preset), when the already-served floors were edited or rolled
 * back, or when a policy threshold was reached.
 */
export function evaluateLease(params: {
  lease?: AgentLease;
  policy: LeasePolicy;
  storyKey: string;
  contextSignature: string;
  servedFloorsHash: string;
  measuredContextTokens: number;
  /** Root (director window) conversation currently dispatching; cross-window leases are never reused. */
  rootConversationId?: string;
  /** Current committed floor count for the story (used to verify whether a pending writer reuse committed). */
  currentFloorCount?: number;
  /** False when the leased conversation no longer exists on disk (the host closed it). */
  conversationAlive?: boolean;
}): LeaseValidity {
  const { lease, policy, storyKey, contextSignature, servedFloorsHash, measuredContextTokens } = params;
  if (!lease) return { usable: false, reason: 'no-lease' };
  if (
    params.rootConversationId &&
    params.rootConversationId !== 'default' &&
    !isLeaseOwnedByWindow(lease, params.rootConversationId)
  ) {
    return { usable: false, reason: 'different-root-window' };
  }
  if (lease.pendingReuseTurnId) {
    const floorAdvanced =
      lease.role === 'writer' &&
      typeof lease.pendingReuseFloorCount === 'number' &&
      typeof params.currentFloorCount === 'number' &&
      params.currentFloorCount > lease.pendingReuseFloorCount;
    if (!floorAdvanced) {
      return { usable: false, reason: 'previous-reuse-uncommitted' };
    }
  }
  if (params.conversationAlive === false) return { usable: false, reason: 'conversation-gone' };
  if (lease.storyKey !== storyKey) return { usable: false, reason: 'story-scope-changed' };
  if (lease.contextSignature !== contextSignature) return { usable: false, reason: 'context-changed' };
  if (lease.servedFloorsHash !== servedFloorsHash) return { usable: false, reason: 'floors-changed' };
  if (leaseExhausted(lease, policy, measuredContextTokens)) return { usable: false, reason: 'policy-threshold' };
  return { usable: true, reason: '' };
}

export function getLease(session: SessionRuntime, role: LeaseRole): AgentLease | undefined {
  return role === 'planner' ? session.plannerLease : session.writerLease;
}

export function setLease(session: SessionRuntime, role: LeaseRole, lease: AgentLease | undefined): void {
  if (role === 'planner') session.plannerLease = lease;
  else session.writerLease = lease;
}

export function clearLease(session: SessionRuntime, role: LeaseRole): void {
  setLease(session, role, undefined);
}

export function clearAllLeases(session: SessionRuntime): void {
  session.writerLease = undefined;
  session.plannerLease = undefined;
}

/**
 * The message that wakes an idle leased subagent for one more turn.
 *
 * The leased writer must pull the per-turn delta before it commits, so the wake-up message names
 * the tool and the parameter that carries it.
 */
export function formatLeaseWakeUp(role: LeaseRole, turnId: string): string {
  if (role === 'planner') {
    return `[Tavern RP lease wake-up: ${turnId}] 复用你已在本会话中积累的上下文，继续执行本轮任务。本轮任务指令已随本消息注入你的上下文，直接按原流程提交结果；只有没收到时才调用 story_get_state 拉取（pullAnalyzerJob: true）。`;
  }
  return `[Tavern RP lease wake-up: ${turnId}] 复用你已在本会话中积累的上下文，继续本轮写作。本轮 turnId: ${turnId}。本轮增量（用户输入、剧情指导、触发或更新的世界书、已促成/召回词条、实时状态）已随本消息注入你的上下文，直接用其中的 turnId 落笔；只有没收到时才调用 story_get_state 拉取（参数 {"pullTurnContext": true}）。只输出正文，不要解释过程。`;
}

/**
 * The marker the director uses when it retires a lease and spawns a fresh subagent in its place.
 */
export function formatLeaseRetire(role: LeaseRole, conversationId: string): string {
  const label = role === 'planner' ? 'story-plot-planner' : 'story-writer';
  return `manage_subagents(Action="kill", ConversationIds=["${conversationId}"]) — retire the spent ${label} lease`;
}
