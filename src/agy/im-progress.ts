import type { TavernStorage } from '../core/storage.js';
import {
  resolveImBridgeConfig,
  type ImBridgeConfig,
  type ImBridgeSecrets,
  type ImProvider,
  type ImProcessProgressState,
  type ImTargetRef,
} from '../core/types.js';
import {
  deleteImProgressMessage,
  editImProgressMessage,
  imProgressEditable,
  sendImProgressMessage,
} from './im-channels.js';
import { readLatestDirectorProgressNote } from './transcript-reader.js';

/**
 * IM process output (过程输出): short, quiet progress lines sent to the IM channel while a turn is
 * being generated — 正在构思 → 规划已完成 → 后台整理中 → 后台整理已完成.
 *
 * When the story-director posts its own playful progress note in the main window
 * (e.g. `🎨 正在进行剧情规划喵～，请稍等一下下～`), that model-written text is mirrored onto the
 * progress line and the fixed stage copy below is only the fallback.
 *
 * Discord / Telegram get ONE message that is edited in place and removed when the reply lands (or
 * kept as a small "整理已完成" note when post-commit background work ran). Feishu / Matrix cannot
 * cheaply edit messages, so they only receive finished milestones as one-off notices.
 */

export type ImProcessStage = 'started' | 'planning' | 'background' | 'background_done';

export interface ImProcessBackgroundCounts {
  tableDb: number;
  ruby: number;
}

/** A progress line older than this is treated as abandoned (crashed turn) and cleaned up. */
const PROGRESS_STALE_MS = 5 * 60_000;
/** A second "started" for the same target inside this window is the same turn, not a new one. */
const STARTED_DEDUPE_MS = 15_000;

const STAGE_TEXT: Record<ImProcessStage, string> = {
  started: '🖋️ 正在构思剧情…',
  planning: '🗺️ 剧情规划已完成 · 正在落笔…',
  background: '📚 后台整理中（记忆库 / 动态档案）…',
  background_done: '📚 后台整理已完成',
};

export function renderImProcessText(
  provider: ImProvider,
  stage: ImProcessStage,
  opts: { background?: ImProcessBackgroundCounts } = {},
): string {
  let text = STAGE_TEXT[stage];
  if (stage === 'background_done' && opts.background) {
    const parts: string[] = [];
    if (opts.background.tableDb > 0) parts.push(`记忆库 ${opts.background.tableDb} 组`);
    if (opts.background.ruby > 0) parts.push(`档案 ${opts.background.ruby} 项`);
    if (parts.length > 0) text = `${text}（${parts.join(' · ')}）`;
  }
  // Discord: Markdown subtext renders as one quiet gray line instead of a full message.
  return provider === 'discord' ? `-# ${text}` : text;
}

/** Renders a director progress note from the main window (Discord: as Markdown subtext). */
export function renderImNoteText(provider: ImProvider, note: string): string {
  return provider === 'discord' ? `-# ${note}` : note;
}

/** The story-director's latest progress note in the main conversation (null when none yet). */
function readCurrentDirectorNote(storage: TavernStorage): string | null {
  const convId = storage.getSession('default').activeRpConversationId;
  return readLatestDirectorProgressNote(convId);
}

/** Where progress lines go: the chat that triggered this turn, else the default target (same rule as replies). */
export function resolveImProgressTarget(storage: TavernStorage, config: ImBridgeConfig): ImTargetRef | null {
  const origin = storage.getSession('default').lastTurnImTarget;
  if (origin && origin.provider === config.provider && origin.chatId) {
    return {
      provider: origin.provider,
      chatId: origin.chatId,
      ...(origin.receiveIdType ? { receiveIdType: origin.receiveIdType } : {}),
    };
  }
  if (config.onlyReplyToImTurns) return null;
  switch (config.provider) {
    case 'feishu':
      return config.feishu.defaultChatId
        ? {
            provider: 'feishu',
            chatId: config.feishu.defaultChatId,
            receiveIdType: config.feishu.defaultReceiveIdType ?? 'chat_id',
          }
        : null;
    case 'discord':
      return config.discord.defaultChannelId
        ? { provider: 'discord', chatId: config.discord.defaultChannelId }
        : null;
    case 'matrix':
      return config.matrix.defaultRoomId
        ? { provider: 'matrix', chatId: config.matrix.defaultRoomId }
        : null;
    default:
      return config.telegram.defaultChatId
        ? { provider: 'telegram', chatId: config.telegram.defaultChatId }
        : null;
  }
}

function targetOfProgress(p: ImProcessProgressState): ImTargetRef {
  return {
    provider: p.provider,
    chatId: p.chatId,
    ...(p.receiveIdType ? { receiveIdType: p.receiveIdType } : {}),
  };
}

function sameTarget(p: ImProcessProgressState, target: ImTargetRef): boolean {
  return p.provider === target.provider && p.chatId === target.chatId;
}

function progressSlot(
  target: ImTargetRef,
): Pick<ImProcessProgressState, 'provider' | 'chatId' | 'receiveIdType'> {
  return {
    provider: target.provider,
    chatId: target.chatId,
    ...(target.receiveIdType ? { receiveIdType: target.receiveIdType } : {}),
  };
}

function processOutputEnabled(config: ImBridgeConfig): boolean {
  return config.enabled && config.outboundEnabled && config.processOutput !== false;
}

async function discardProgress(
  storage: TavernStorage,
  progress: ImProcessProgressState,
  fetchImpl: typeof fetch,
): Promise<void> {
  // Clear the slot first so a late/double caller cannot delete a newer progress line.
  storage.updateImRuntime((cur) => {
    const p = cur.progress;
    if (!p || p.updatedAt !== progress.updatedAt) return cur;
    return { ...cur, progress: undefined };
  });
  if (progress.editable && progress.messageId) {
    const config = resolveImBridgeConfig(storage.getConfig().imBridge);
    await deleteImProgressMessage(
      { config, secrets: storage.getImSecrets(), target: targetOfProgress(progress), messageId: progress.messageId },
      fetchImpl,
    ).catch(() => false);
  }
}

/** Drops any in-flight progress line (used when the turn ends without background follow-up). */
export async function finalizeImProgress(storage: TavernStorage, fetchImpl: typeof fetch = fetch): Promise<void> {
  const progress = storage.getImRuntime().progress;
  if (!progress) return;
  await discardProgress(storage, progress, fetchImpl);
}

/**
 * Emits a progress milestone for the turn in flight. Best-effort: never throws to callers that
 * wrap it in `.catch(() => {})`, and never affects the turn itself.
 */
export async function emitImProcessStage(
  storage: TavernStorage,
  stage: Exclude<ImProcessStage, 'background'>,
  opts: { target?: ImTargetRef; floor?: number } = {},
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  if (stage === 'background_done') {
    await completeImBackgroundProgress(storage, fetchImpl);
    return;
  }
  const config = resolveImBridgeConfig(storage.getConfig().imBridge);
  if (!processOutputEnabled(config)) return;
  const secrets = storage.getImSecrets();
  const explicit = opts.target && opts.target.provider === config.provider ? opts.target : null;
  const target = explicit ?? resolveImProgressTarget(storage, config);
  if (!target) return;

  const now = Date.now();
  let progress = storage.getImRuntime().progress;
  if (progress && now - progress.updatedAt > PROGRESS_STALE_MS) {
    await discardProgress(storage, progress, fetchImpl);
    progress = undefined;
  }
  // The story-director's own playful progress note (mirrored from the main window) wins over the
  // fixed stage copy whenever one exists for this turn.
  const note = stage === 'planning' ? readCurrentDirectorNote(storage) : null;
  const text = note ? renderImNoteText(target.provider, note) : renderImProcessText(target.provider, stage);

  if (stage === 'started') {
    // The placeholder line only exists where it can be edited and later removed (Discord / Telegram).
    if (progress && sameTarget(progress, target) && now - progress.updatedAt < STARTED_DEDUPE_MS) {
      return;
    }
    if (progress) {
      await discardProgress(storage, progress, fetchImpl);
      progress = undefined;
    }
    if (!imProgressEditable(target.provider)) return;
    const sent = await sendImProgressMessage({ config, secrets, target, text }, fetchImpl);
    if (!sent.ok || !sent.messageId) return;
    const next: ImProcessProgressState = {
      ...progressSlot(target),
      messageId: sent.messageId,
      editable: true,
      stage,
      text,
      ...(opts.floor !== undefined ? { floor: opts.floor } : {}),
      updatedAt: Date.now(),
    };
    storage.updateImRuntime((cur) => ({ ...cur, progress: next, progressBackgroundDoneAt: undefined }));
    return;
  }

  // stage === 'planning'
  if (progress && sameTarget(progress, target)) {
    if (progress.editable && progress.messageId) {
      if (progress.text === text) {
        if (note && progress.noteText !== note) {
          storage.updateImRuntime((cur) =>
            cur.progress && cur.progress.messageId === progress!.messageId
              ? { ...cur, progress: { ...cur.progress, noteText: note, updatedAt: Date.now() } }
              : cur,
          );
        }
        return; // duplicate signal for the same turn
      }
      const edited = await editImProgressMessage(
        { config, secrets, target, messageId: progress.messageId, text },
        fetchImpl,
      );
      if (edited) {
        storage.updateImRuntime((cur) =>
          cur.progress && cur.progress.messageId === progress!.messageId
            ? {
                ...cur,
                progress: { ...cur.progress, stage, text, ...(note ? { noteText: note } : {}), updatedAt: Date.now() },
              }
            : cur,
        );
        return;
      }
      // The placeholder vanished (e.g. deleted by the user): drop the stale slot and post fresh below.
      await discardProgress(storage, progress, fetchImpl);
      progress = undefined;
    } else {
      // One-off channel: no placeholder to update — just send the finished milestone as a notice.
      await sendImProgressMessage({ config, secrets, target, text }, fetchImpl).catch(() => undefined);
      return;
    }
  } else if (progress) {
    await discardProgress(storage, progress, fetchImpl);
    progress = undefined;
  }

  const sent = await sendImProgressMessage({ config, secrets, target, text }, fetchImpl);
  if (!sent.ok) return;
  if (sent.editable && sent.messageId) {
    const next: ImProcessProgressState = {
      ...progressSlot(target),
      messageId: sent.messageId,
      editable: true,
      stage,
      text,
      ...(note ? { noteText: note } : {}),
      ...(opts.floor !== undefined ? { floor: opts.floor } : {}),
      updatedAt: Date.now(),
    };
    storage.updateImRuntime((cur) => ({ ...cur, progress: next }));
  }
}

/**
 * Mirrors the story-director's latest playful progress note (from the main conversation transcript)
 * onto the in-place IM progress line. Cheap no-op unless an editable progress line is in flight and
 * the note changed since the last sync. Called by the sidecar pump loop and the relay poll action.
 */
export async function syncImProgressFromTranscript(
  storage: TavernStorage,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const runtime = storage.getImRuntime();
  const progress = runtime.progress;
  if (!progress || !progress.editable || !progress.messageId) return;
  if (progress.stage === 'background_done') return;
  if (Date.now() - progress.updatedAt > PROGRESS_STALE_MS) return;
  const note = readCurrentDirectorNote(storage);
  if (!note || note === progress.noteText) return;
  const config = resolveImBridgeConfig(storage.getConfig().imBridge);
  if (!processOutputEnabled(config)) return;
  const text = renderImNoteText(progress.provider, note);
  if (text !== progress.text) {
    const edited = await editImProgressMessage(
      { config, secrets: storage.getImSecrets(), target: targetOfProgress(progress), messageId: progress.messageId, text },
      fetchImpl,
    );
    if (!edited) return;
  }
  storage.updateImRuntime((cur) =>
    cur.progress && cur.progress.messageId === progress.messageId && cur.progress.updatedAt === progress.updatedAt
      ? { ...cur, progress: { ...cur.progress, text, noteText: note, updatedAt: Date.now() } }
      : cur,
  );
}

/** A "background_done" that arrived before settle() is honoured only this long. */
const EARLY_DONE_TTL_MS = 60_000;

async function finishBackgroundLine(
  storage: TavernStorage,
  params: {
    progress: ImProcessProgressState | null;
    target: ImTargetRef;
    background?: ImProcessBackgroundCounts;
    config: ImBridgeConfig;
    secrets: ImBridgeSecrets;
    fetchImpl: typeof fetch;
  },
): Promise<void> {
  const { progress, target, background, config, secrets, fetchImpl } = params;
  const text = renderImProcessText(target.provider, 'background_done', { background });
  if (progress) {
    // Consume the slot first so duplicate completion signals are no-ops.
    storage.updateImRuntime((cur) =>
      cur.progress && cur.progress.updatedAt === progress.updatedAt ? { ...cur, progress: undefined } : cur,
    );
    if (progress.editable && progress.messageId) {
      // Keep the finished status line as a small record in the channel.
      const edited = await editImProgressMessage(
        { config, secrets, target, messageId: progress.messageId, text },
        fetchImpl,
      ).catch(() => false);
      if (edited) return;
    }
  }
  if (!processOutputEnabled(config)) return;
  await sendImProgressMessage({ config, secrets, target, text }, fetchImpl).catch(() => undefined);
}

/**
 * Called by the IM dispatcher once a turn's reply has been handled: removes the in-place
 * placeholder, or turns it into "后台整理中…" when post-commit background work is still queued.
 */
export async function settleImTurnProgress(
  storage: TavernStorage,
  params: { ok: boolean; target: ImTargetRef | null; backgroundPending?: ImProcessBackgroundCounts },
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const runtime = storage.getImRuntime();
  const progress = runtime.progress ?? null;
  const bg = params.backgroundPending;
  const hasBackground = Boolean(bg && bg.tableDb + bg.ruby > 0);
  const config = resolveImBridgeConfig(storage.getConfig().imBridge);
  const enabled = processOutputEnabled(config);
  const now = Date.now();
  const stale = progress ? now - progress.updatedAt > PROGRESS_STALE_MS : true;
  // A background_done that fired before settle() (fast external API chain) is remembered on the
  // runtime; consume it here so this turn finishes directly with the 已完成 line.
  const doneAt = runtime.progressBackgroundDoneAt;
  const backgroundAlreadyDone = Boolean(doneAt && now - doneAt < EARLY_DONE_TTL_MS);
  if (doneAt !== undefined) {
    storage.updateImRuntime((cur) => ({ ...cur, progressBackgroundDoneAt: undefined }));
  }

  if (!hasBackground || !bg || !enabled) {
    if (progress) await discardProgress(storage, progress, fetchImpl);
    return;
  }

  const secrets = storage.getImSecrets();
  const target: ImTargetRef | null = progress
    ? targetOfProgress(progress)
    : params.target ?? resolveImProgressTarget(storage, config);
  if (!target) {
    if (progress) await discardProgress(storage, progress, fetchImpl);
    return;
  }

  if (backgroundAlreadyDone) {
    await finishBackgroundLine(storage, { progress, target, background: bg, config, secrets, fetchImpl });
    return;
  }

  const text = renderImProcessText(target.provider, 'background');
  // Remember which director note has already been shown (e.g. the "正在码字" note) so the sync only
  // replaces the 后台整理中 line once a *newer* note (e.g. the "整理档案" one) appears.
  const seenNote = readCurrentDirectorNote(storage) ?? undefined;

  if (progress && sameTarget(progress, target) && progress.editable && progress.messageId && !stale) {
    const edited = await editImProgressMessage(
      { config, secrets, target, messageId: progress.messageId, text },
      fetchImpl,
    );
    if (edited) {
      storage.updateImRuntime((cur) =>
        cur.progress && cur.progress.messageId === progress.messageId
          ? {
              ...cur,
              progress: {
                ...cur.progress,
                stage: 'background',
                text,
                background: bg,
                noteText: progress.noteText ?? seenNote,
                updatedAt: Date.now(),
              },
            }
          : cur,
      );
      return;
    }
  }
  if (progress) await discardProgress(storage, progress, fetchImpl);

  if (imProgressEditable(target.provider)) {
    const sent = await sendImProgressMessage({ config, secrets, target, text }, fetchImpl);
    if (sent.ok && sent.messageId) {
      const next: ImProcessProgressState = {
        ...progressSlot(target),
        messageId: sent.messageId,
        editable: true,
        stage: 'background',
        text,
        background: bg,
        ...(seenNote ? { noteText: seenNote } : {}),
        updatedAt: Date.now(),
      };
      storage.updateImRuntime((cur) => ({ ...cur, progress: next }));
      return;
    }
  }

  // One-off channels (Feishu / Matrix) or a failed placeholder: keep a silent marker so the
  // completion notice still fires from completeImBackgroundProgress().
  const marker: ImProcessProgressState = {
    ...progressSlot(target),
    editable: false,
    stage: 'background',
    text,
    background: bg,
    updatedAt: Date.now(),
  };
  storage.updateImRuntime((cur) => ({ ...cur, progress: marker }));
}

/** Emits the final "后台整理已完成（…）" line once the queued background work has drained. */
async function completeImBackgroundProgress(storage: TavernStorage, fetchImpl: typeof fetch): Promise<void> {
  const progress = storage.getImRuntime().progress;
  if (!progress || progress.stage !== 'background') {
    // The queued work drained before the reply's settle() ran: remember it for settle().
    storage.updateImRuntime((cur) => ({ ...cur, progressBackgroundDoneAt: Date.now() }));
    return;
  }
  const config = resolveImBridgeConfig(storage.getConfig().imBridge);
  const secrets = storage.getImSecrets();
  await finishBackgroundLine(storage, {
    progress,
    target: targetOfProgress(progress),
    background: progress.background,
    config,
    secrets,
    fetchImpl,
  });
}
