import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TavernStorage } from '../src/core/storage.js';
import { resolveImBridgeConfig, type ImBridgeConfig } from '../src/core/types.js';
import { dispatchImTurnOutput } from '../src/agy/im-dispatcher.js';
import {
  emitImProcessStage,
  finalizeImProgress,
  renderImProcessText,
  settleImTurnProgress,
  syncImProgressFromTranscript,
} from '../src/agy/im-progress.js';
import {
  normalizeDirectorProgressNote,
  readLatestDirectorProgressNote,
} from '../src/agy/transcript-reader.js';

const tempDirs: string[] = [];

function createTempStorage(): TavernStorage {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-im-progress-'));
  tempDirs.push(dir);
  return new TavernStorage(dir);
}

function createTempHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-im-home-'));
  tempDirs.push(dir);
  vi.stubEnv('USERPROFILE', dir);
  vi.stubEnv('HOME', dir);
  return dir;
}

function writeDirectorTranscript(homeDir: string, convId: string, records: Array<Record<string, unknown>>) {
  const dir = path.join(homeDir, '.gemini', 'antigravity', 'brain', convId, '.system_generated', 'logs');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'transcript.jsonl'),
    records.map((r) => JSON.stringify(r)).join('\n') + '\n',
    'utf8',
  );
}

afterEach(() => {
  vi.unstubAllEnvs();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  }
});

interface FetchCall {
  url: string;
  method: string;
  body: Record<string, unknown>;
}

/** Routes mock fetch calls per provider endpoint; records every call in order. */
function makeFetchMock(handlers: {
  onDiscordPost?: (body: Record<string, unknown>) => unknown;
  onDiscordPatch?: (messageId: string, body: Record<string, unknown>) => unknown;
  onTelegramSend?: (body: Record<string, unknown>) => unknown;
  onTelegramEdit?: (body: Record<string, unknown>) => unknown;
  onMatrixSend?: (body: Record<string, unknown>) => unknown;
}) {
  const calls: FetchCall[] = [];
  const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    calls.push({ url, method, body });
    const json = (value: unknown, status = 200) =>
      new Response(JSON.stringify(value), { status });
    if (url.includes('/channels/') && url.includes('/messages/')) {
      const messageId = url.split('/messages/')[1].split('?')[0];
      if (method === 'PATCH') {
        return json(handlers.onDiscordPatch ? handlers.onDiscordPatch(messageId, body) : { id: messageId });
      }
      if (method === 'DELETE') return new Response(null, { status: 204 });
    }
    if (url.includes('/channels/') && url.endsWith('/messages') && method === 'POST') {
      return json(handlers.onDiscordPost ? handlers.onDiscordPost(body) : { id: 'p1' });
    }
    if (url.endsWith('/sendMessage')) {
      return json(handlers.onTelegramSend ? handlers.onTelegramSend(body) : { ok: true, result: { message_id: 42 } });
    }
    if (url.endsWith('/editMessageText')) {
      return json(handlers.onTelegramEdit ? handlers.onTelegramEdit(body) : { ok: true, result: true });
    }
    if (url.endsWith('/deleteMessage')) return json({ ok: true, result: true });
    if (url.includes('/send/m.room.message/')) {
      return json(handlers.onMatrixSend ? handlers.onMatrixSend(body) : { event_id: '$evt1' });
    }
    return json({}, 404);
  });
  return { fetchMock: fetchMock as unknown as typeof fetch, calls, raw: fetchMock };
}

function saveDiscord(storage: TavernStorage, extra: Partial<ImBridgeConfig> = {}): ImBridgeConfig {
  const cfg = resolveImBridgeConfig({
    enabled: true,
    provider: 'discord',
    discord: {
      apiBaseUrl: 'https://discord.com/api/v10',
      defaultChannelId: 'C1',
      allowedChannelIds: ['C1'],
    },
    ...extra,
  });
  storage.saveConfig({ imBridge: cfg });
  storage.saveImSecrets({ discordBotToken: 'discord-test-token' });
  return cfg;
}

function saveTelegram(storage: TavernStorage, extra: Partial<ImBridgeConfig> = {}): ImBridgeConfig {
  const cfg = resolveImBridgeConfig({
    enabled: true,
    provider: 'telegram',
    telegram: { apiBaseUrl: 'https://api.telegram.org', defaultChatId: '10001', allowedChatIds: ['10001'] },
    ...extra,
  });
  storage.saveConfig({ imBridge: cfg });
  storage.saveImSecrets({ telegramBotToken: '123:TEST' });
  return cfg;
}

function saveMatrix(storage: TavernStorage): ImBridgeConfig {
  const cfg = resolveImBridgeConfig({
    enabled: true,
    provider: 'matrix',
    onlyReplyToImTurns: true,
    matrix: {
      homeserverUrl: 'https://matrix.example.org',
      defaultRoomId: '',
      allowedRoomIds: ['!room:example.org'],
      allowedSenderIds: [],
    },
  });
  storage.saveConfig({ imBridge: cfg });
  storage.saveImSecrets({ matrixAccessToken: 'syt_test_token' });
  return cfg;
}

describe('IM process output: config and copy', () => {
  it('defaults processOutput to on and honours the explicit toggle', () => {
    expect(resolveImBridgeConfig({}).processOutput).toBe(true);
    expect(resolveImBridgeConfig({ processOutput: false }).processOutput).toBe(false);
  });

  it('renders quiet progress lines; Discord gets Markdown subtext and the done line carries counts', () => {
    expect(renderImProcessText('discord', 'started')).toBe('-# 🖋️ 正在构思剧情…');
    expect(renderImProcessText('telegram', 'started')).toBe('🖋️ 正在构思剧情…');
    expect(renderImProcessText('telegram', 'planning')).toBe('🗺️ 剧情规划已完成 · 正在落笔…');
    expect(renderImProcessText('telegram', 'background')).toBe('📚 后台整理中（记忆库 / 动态档案）…');
    expect(renderImProcessText('discord', 'background_done', { background: { tableDb: 2, ruby: 1 } })).toBe(
      '-# 📚 后台整理已完成（记忆库 2 组 · 档案 1 项）',
    );
    expect(renderImProcessText('telegram', 'background_done', { background: { tableDb: 0, ruby: 1 } })).toBe(
      '📚 后台整理已完成（档案 1 项）',
    );
    expect(renderImProcessText('telegram', 'background_done')).toBe('📚 后台整理已完成');
  });
});

describe('IM process output: Discord in-place line', () => {
  it('posts one placeholder, edits it at each milestone and deletes it when the turn ends', async () => {
    const storage = createTempStorage();
    saveDiscord(storage);
    const { fetchMock, calls } = makeFetchMock({});

    await emitImProcessStage(storage, 'started', { floor: 3 }, fetchMock);
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe('POST');
    expect(calls[0].url).toBe('https://discord.com/api/v10/channels/C1/messages');
    expect(calls[0].body.content).toBe('-# 🖋️ 正在构思剧情…');
    let progress = storage.getImRuntime().progress;
    expect(progress).toMatchObject({ messageId: 'p1', stage: 'started', editable: true, floor: 3 });

    await emitImProcessStage(storage, 'planning', {}, fetchMock);
    expect(calls).toHaveLength(2);
    expect(calls[1].method).toBe('PATCH');
    expect(calls[1].url).toBe('https://discord.com/api/v10/channels/C1/messages/p1');
    expect(calls[1].body.content).toBe('-# 🗺️ 剧情规划已完成 · 正在落笔…');
    progress = storage.getImRuntime().progress;
    expect(progress).toMatchObject({ messageId: 'p1', stage: 'planning' });

    // Duplicate planning signal → no extra request.
    await emitImProcessStage(storage, 'planning', {}, fetchMock);
    expect(calls).toHaveLength(2);

    // Reply delivered, no background work → the placeholder line is removed.
    await settleImTurnProgress(storage, { ok: true, target: null }, fetchMock);
    expect(calls).toHaveLength(3);
    expect(calls[2].method).toBe('DELETE');
    expect(calls[2].url).toBe('https://discord.com/api/v10/channels/C1/messages/p1');
    expect(storage.getImRuntime().progress).toBeUndefined();
  });

  it('keeps the line alive through background work: 整理中 → 整理已完成（counts）', async () => {
    const storage = createTempStorage();
    saveDiscord(storage);
    const { fetchMock, calls } = makeFetchMock({});

    await emitImProcessStage(storage, 'started', {}, fetchMock);
    await settleImTurnProgress(
      storage,
      { ok: true, target: { provider: 'discord', chatId: 'C1' }, backgroundPending: { tableDb: 2, ruby: 1 } },
      fetchMock,
    );
    expect(calls.at(-1)?.method).toBe('PATCH');
    expect(calls.at(-1)?.body.content).toBe('-# 📚 后台整理中（记忆库 / 动态档案）…');
    expect(storage.getImRuntime().progress).toMatchObject({
      messageId: 'p1',
      stage: 'background',
      background: { tableDb: 2, ruby: 1 },
    });

    await emitImProcessStage(storage, 'background_done', {}, fetchMock);
    expect(calls.at(-1)?.method).toBe('PATCH');
    expect(calls.at(-1)?.body.content).toBe('-# 📚 后台整理已完成（记忆库 2 组 · 档案 1 项）');
    expect(storage.getImRuntime().progress).toBeUndefined();

    // A second completion signal is a no-op.
    const countBefore = calls.length;
    await emitImProcessStage(storage, 'background_done', {}, fetchMock);
    expect(calls.length).toBe(countBefore);
  });

  it('handles a background_done that arrives before the reply was settled (fast external chain)', async () => {
    const storage = createTempStorage();
    saveDiscord(storage);
    const { fetchMock, calls } = makeFetchMock({});

    await emitImProcessStage(storage, 'started', {}, fetchMock);
    await emitImProcessStage(storage, 'background_done', {}, fetchMock);
    // Early completion only leaves a marker; the placeholder stays untouched.
    expect(calls).toHaveLength(1);
    expect(storage.getImRuntime().progressBackgroundDoneAt).toBeTypeOf('number');
    expect(storage.getImRuntime().progress).toMatchObject({ stage: 'started' });

    await settleImTurnProgress(
      storage,
      { ok: true, target: { provider: 'discord', chatId: 'C1' }, backgroundPending: { tableDb: 0, ruby: 2 } },
      fetchMock,
    );
    expect(calls).toHaveLength(2);
    expect(calls[1].method).toBe('PATCH');
    expect(calls[1].body.content).toBe('-# 📚 后台整理已完成（档案 2 项）');
    expect(storage.getImRuntime().progress).toBeUndefined();
    expect(storage.getImRuntime().progressBackgroundDoneAt).toBeUndefined();
  });
});

describe('IM process output: Telegram in-place line', () => {
  it('uses sendMessage → editMessageText → deleteMessage on the same message id', async () => {
    const storage = createTempStorage();
    saveTelegram(storage);
    const { fetchMock, calls } = makeFetchMock({});

    await emitImProcessStage(storage, 'started', {}, fetchMock);
    expect(calls[0].url).toBe('https://api.telegram.org/bot123:TEST/sendMessage');
    expect(calls[0].body.text).toBe('🖋️ 正在构思剧情…');
    expect(storage.getImRuntime().progress).toMatchObject({ messageId: '42', editable: true });

    await emitImProcessStage(storage, 'planning', {}, fetchMock);
    expect(calls[1].url).toBe('https://api.telegram.org/bot123:TEST/editMessageText');
    expect(calls[1].body).toMatchObject({ chat_id: '10001', message_id: 42, text: '🗺️ 剧情规划已完成 · 正在落笔…' });

    await finalizeImProgress(storage, fetchMock);
    expect(calls[2].url).toBe('https://api.telegram.org/bot123:TEST/deleteMessage');
    expect(calls[2].body).toMatchObject({ chat_id: '10001', message_id: 42 });
    expect(storage.getImRuntime().progress).toBeUndefined();
  });
});

describe('IM process output: one-off channels (Matrix)', () => {
  it('skips the placeholder and only sends finished milestones as plain notices', async () => {
    const storage = createTempStorage();
    saveMatrix(storage);
    const { fetchMock, calls } = makeFetchMock({});
    // Origin chat from the inbound IM message (onlyReplyToImTurns = true, empty default room).
    const shared = storage.getSession('default');
    shared.lastTurnImTarget = { provider: 'matrix', chatId: '!room:example.org', replyToMessageId: '$u1' };
    storage.saveSession(shared);

    await emitImProcessStage(storage, 'started', {}, fetchMock);
    expect(calls).toHaveLength(0);
    expect(storage.getImRuntime().progress).toBeUndefined();

    await emitImProcessStage(storage, 'planning', {}, fetchMock);
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe('PUT');
    expect(calls[0].url).toContain('/_matrix/client/v3/rooms/!room%3Aexample.org/send/m.room.message/');
    expect(calls[0].body.body).toBe('🗺️ 剧情规划已完成 · 正在落笔…');

    // Background starts → nothing is posted yet, only a silent marker.
    await settleImTurnProgress(
      storage,
      { ok: true, target: null, backgroundPending: { tableDb: 1, ruby: 0 } },
      fetchMock,
    );
    expect(calls).toHaveLength(1);
    expect(storage.getImRuntime().progress).toMatchObject({ stage: 'background', editable: false });

    await emitImProcessStage(storage, 'background_done', {}, fetchMock);
    expect(calls).toHaveLength(2);
    expect(calls[1].body.body).toBe('📚 后台整理已完成（记忆库 1 组）');
    expect(storage.getImRuntime().progress).toBeUndefined();
  });
});

describe('IM process output: gating', () => {
  it('stays silent when processOutput is off or onlyReplyToImTurns blocks local turns', async () => {
    const storage = createTempStorage();
    saveDiscord(storage, { processOutput: false });
    const { fetchMock, calls } = makeFetchMock({});
    await emitImProcessStage(storage, 'started', {}, fetchMock);
    await emitImProcessStage(storage, 'planning', {}, fetchMock);
    await settleImTurnProgress(
      storage,
      { ok: true, target: { provider: 'discord', chatId: 'C1' }, backgroundPending: { tableDb: 1, ruby: 0 } },
      fetchMock,
    );
    await emitImProcessStage(storage, 'background_done', {}, fetchMock);
    expect(calls).toHaveLength(0);
    expect(storage.getImRuntime().progress).toBeUndefined();

    // onlyReplyToImTurns: a local turn (no lastTurnImTarget) gets no progress line.
    const storage2 = createTempStorage();
    saveDiscord(storage2, { onlyReplyToImTurns: true });
    const mock2 = makeFetchMock({});
    await emitImProcessStage(storage2, 'planning', {}, mock2.fetchMock);
    expect(mock2.calls).toHaveLength(0);
  });

  it('dispatchImTurnOutput turns the placeholder into 整理中 and the last analyzer commit completes it', async () => {
    const storage = createTempStorage();
    saveTelegram(storage);
    let replySent = 0;
    const { fetchMock, calls } = makeFetchMock({
      onTelegramSend: (body) => {
        const text = String(body.text ?? '');
        if (text.includes('正在构思') || text.includes('正在落笔') || text.includes('后台整理')) {
          return { ok: true, result: { message_id: 42 } };
        }
        replySent += 1;
        return { ok: true, result: { message_id: 100 + replySent } };
      },
    });
    await emitImProcessStage(storage, 'started', {}, fetchMock);

    const res = await dispatchImTurnOutput(
      storage,
      {
        turn: { turnId: 'turn-9', index: 9, narrative: '夜色渐深，灯火通明。' },
        charName: '林晚',
        turnSource: 'im',
        turnImTarget: { provider: 'telegram', chatId: '10001' },
        backgroundPending: { tableDb: 1, ruby: 1 },
      },
      fetchMock,
    );
    expect(res.ok).toBe(true);
    // Reply went to the chat, and the progress line (id 42) was edited to 后台整理中 — not deleted.
    expect(calls.some((c) => c.url.endsWith('/sendMessage') && String(c.body.text).includes('夜色渐深'))).toBe(true);
    const editCall = calls.find((c) => c.url.endsWith('/editMessageText'));
    expect(editCall?.body).toMatchObject({
      chat_id: '10001',
      message_id: 42,
      text: '📚 后台整理中（记忆库 / 动态档案）…',
    });
    expect(calls.some((c) => c.url.endsWith('/deleteMessage'))).toBe(false);
    expect(storage.getImRuntime().progress).toMatchObject({ stage: 'background', background: { tableDb: 1, ruby: 1 } });

    await emitImProcessStage(storage, 'background_done', {}, fetchMock);
    const doneCall = calls.filter((c) => c.url.endsWith('/editMessageText')).at(-1);
    expect(doneCall?.body).toMatchObject({
      message_id: 42,
      text: '📚 后台整理已完成（记忆库 1 组 · 档案 1 项）',
    });
    expect(storage.getImRuntime().progress).toBeUndefined();
  });
});

describe('IM process output: mirrors the director\'s playful progress notes', () => {
  const PLANNING_NOTE = '🎨 正在进行剧情规划喵～，请稍等一下下～';
  const WRITING_NOTE = '✍️ 剧情规划好啦，正在努力码字中喵～，请稍等一下下～';
  const ARCHIVE_NOTE = '📝 故事写好啦，正在整理小本本档案喵～，马上就好～';

  function seed(storage: TavernStorage, convId: string) {
    const shared = storage.getSession('default');
    shared.activeRpConversationId = convId;
    storage.saveSession(shared);
  }

  it('normalizes only short playful notes and rejects floor-index / OOC / internal lines', () => {
    expect(normalizeDirectorProgressNote(PLANNING_NOTE)).toBe(PLANNING_NOTE);
    expect(normalizeDirectorProgressNote(`  ${WRITING_NOTE}\n`)).toBe(WRITING_NOTE);
    // playful Chinese text without a leading emoji is still accepted
    expect(normalizeDirectorProgressNote('正在认真码字喵～，马上就好～')).toBe('正在认真码字喵～，马上就好～');
    // final floor-index line, OOC replies, internal tags / ids, long texts are not notes
    expect(normalizeDirectorProgressNote('✦ 第 #9 楼已落笔至侧边栏（小山包 · 暮色将至）')).toBeNull();
    expect(normalizeDirectorProgressNote('第 #9 楼 已落笔')).toBeNull();
    expect(normalizeDirectorProgressNote('当前窗口已退出 RP 模式并恢复为普通对话（其他窗口不受影响）。')).toBeNull();
    expect(normalizeDirectorProgressNote('侧边栏阅读器已打开，**当前对话窗口**已绑定为单窗口导演模式。')).toBeNull();
    expect(normalizeDirectorProgressNote('🎨 规划完成 [PLOT_READY]')).toBeNull();
    expect(normalizeDirectorProgressNote('🎨 story-plot-planner 已完成喵～')).toBeNull();
    expect(normalizeDirectorProgressNote(`🎨 ${'喵'.repeat(200)}`)).toBeNull();
  });

  it('reads only notes written after the current turn\'s user message', () => {
    const home = createTempHome();
    writeDirectorTranscript(home, 'conv-1', [
      { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>旧回合</USER_REQUEST>' },
      { type: 'PLANNER_RESPONSE', source: 'MODEL', content: PLANNING_NOTE },
      { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>新回合</USER_REQUEST>' },
      { type: 'PLANNER_RESPONSE', source: 'MODEL', tool_calls: [{ name: 'invoke_subagent' }] },
    ]);
    expect(readLatestDirectorProgressNote('conv-1')).toBeNull();

    writeDirectorTranscript(home, 'conv-1', [
      { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>新回合</USER_REQUEST>' },
      { type: 'PLANNER_RESPONSE', source: 'MODEL', content: WRITING_NOTE },
      { type: 'PLANNER_RESPONSE', source: 'MODEL', content: '✦ 第 #4 楼已落笔至侧边栏（雨夜 · 书店）' },
    ]);
    expect(readLatestDirectorProgressNote('conv-1')).toBe(WRITING_NOTE);
    expect(readLatestDirectorProgressNote('missing-conv')).toBeNull();
    expect(readLatestDirectorProgressNote(undefined)).toBeNull();
  });

  it('edits the in-place line to the planning note, follows new notes, and never bounces back to an older one', async () => {
    const home = createTempHome();
    const storage = createTempStorage();
    saveDiscord(storage);
    seed(storage, 'conv-main');
    const turnRecords: Array<Record<string, unknown>> = [
      { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>第 #3 楼 · 开始演绎</USER_REQUEST>' },
      { type: 'PLANNER_RESPONSE', source: 'MODEL', content: PLANNING_NOTE },
      { type: 'PLANNER_RESPONSE', source: 'MODEL', tool_calls: [{ name: 'invoke_subagent' }] },
    ];
    writeDirectorTranscript(home, 'conv-main', turnRecords);
    const { fetchMock, calls } = makeFetchMock({});

    // Placeholder first, then sync picks up the director's planning note.
    await emitImProcessStage(storage, 'started', { floor: 3 }, fetchMock);
    expect(calls.at(-1)?.body.content).toBe('-# 🖋️ 正在构思剧情…');
    await syncImProgressFromTranscript(storage, fetchMock);
    expect(calls.at(-1)?.method).toBe('PATCH');
    expect(calls.at(-1)?.body.content).toBe(`-# ${PLANNING_NOTE}`);
    expect(storage.getImRuntime().progress).toMatchObject({ noteText: PLANNING_NOTE });

    // Same note again → no extra request.
    const afterFirst = calls.length;
    await syncImProgressFromTranscript(storage, fetchMock);
    expect(calls.length).toBe(afterFirst);

    // Planning commit: re-emitting "planning" keeps the director's note rather than the fixed copy.
    await emitImProcessStage(storage, 'planning', {}, fetchMock);
    expect(calls.at(-1)?.body.content).toBe(`-# ${PLANNING_NOTE}`);

    // Director posts the writing note while the writer runs.
    turnRecords.push({ type: 'PLANNER_RESPONSE', source: 'MODEL', content: WRITING_NOTE });
    writeDirectorTranscript(home, 'conv-main', turnRecords);
    await syncImProgressFromTranscript(storage, fetchMock);
    expect(calls.at(-1)?.body.content).toBe(`-# ${WRITING_NOTE}`);

    // Reply delivered with background work pending → fixed "整理中" line; the old writing note must not bounce back.
    await settleImTurnProgress(
      storage,
      { ok: true, target: { provider: 'discord', chatId: 'C1' }, backgroundPending: { tableDb: 1, ruby: 1 } },
      fetchMock,
    );
    expect(calls.at(-1)?.body.content).toBe('-# 📚 后台整理中（记忆库 / 动态档案）…');
    const beforeBounceCheck = calls.length;
    await syncImProgressFromTranscript(storage, fetchMock);
    expect(calls.length).toBe(beforeBounceCheck);

    // Director posts its archive note → the 整理中 line becomes the model's own words.
    turnRecords.push({ type: 'PLANNER_RESPONSE', source: 'MODEL', content: ARCHIVE_NOTE });
    writeDirectorTranscript(home, 'conv-main', turnRecords);
    await syncImProgressFromTranscript(storage, fetchMock);
    expect(calls.at(-1)?.body.content).toBe(`-# ${ARCHIVE_NOTE}`);

    // Completion still uses the counted "已完成" line and clears the slot.
    await emitImProcessStage(storage, 'background_done', {}, fetchMock);
    expect(calls.at(-1)?.body.content).toBe('-# 📚 后台整理已完成（记忆库 1 组 · 档案 1 项）');
    expect(storage.getImRuntime().progress).toBeUndefined();
  });

  it('falls back to the fixed planning copy when no note exists, and notes feed one-off channels too', async () => {
    const home = createTempHome();
    // Discord without any transcript: fixed fallback text.
    const storage = createTempStorage();
    saveDiscord(storage);
    seed(storage, 'conv-none');
    const discord = makeFetchMock({});
    await emitImProcessStage(storage, 'planning', {}, discord.fetchMock);
    expect(discord.calls.at(-1)?.body.content).toBe('-# 🗺️ 剧情规划已完成 · 正在落笔…');
    expect(storage.getImRuntime().progress).not.toHaveProperty('noteText');

    // Matrix (one-off notices): the planning notice is the director's own note when available.
    const storage2 = createTempStorage();
    saveMatrix(storage2);
    const shared = storage2.getSession('default');
    shared.lastTurnImTarget = { provider: 'matrix', chatId: '!room:example.org', replyToMessageId: '$u1' };
    storage2.saveSession(shared);
    seed(storage2, 'conv-matrix');
    writeDirectorTranscript(home, 'conv-matrix', [
      { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>第 #5 楼 · 开始演绎</USER_REQUEST>' },
      { type: 'PLANNER_RESPONSE', source: 'MODEL', content: PLANNING_NOTE },
    ]);
    const matrix = makeFetchMock({});
    await emitImProcessStage(storage2, 'planning', {}, matrix.fetchMock);
    expect(matrix.calls).toHaveLength(1);
    expect(matrix.calls[0].body.body).toBe(PLANNING_NOTE);
  });
});
