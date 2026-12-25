import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { TavernStorage } from '../src/core/storage.js';
import { StoryLogStore, resolveStoryKey } from '../src/core/story-log.js';
import { ensureDirectorState } from '../src/core/story-director.js';
import { createDefaultImBridgeConfig } from '../src/core/types.js';
import { handleTelegramCallbackQuery, tryHandleImSlashCommand } from '../src/agy/im-commands.js';
import { buildTelegramTurnFooterKeyboard, dispatchImTurnOutput, stageImInboundTurn } from '../src/agy/im-dispatcher.js';

const tempDirs: string[] = [];

function createTempStorage(): TavernStorage {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-tg-custom-'));
  tempDirs.push(dir);
  const storage = new TavernStorage(dir);
  storage.saveConfig({
    enabled: true,
    userName: '旅人',
    imBridge: {
      ...createDefaultImBridgeConfig(),
      enabled: true,
      provider: 'telegram',
      telegram: {
        apiBaseUrl: 'https://api.telegram.org',
        defaultChatId: '10001',
        allowedChatIds: ['10001'],
        pollTimeoutSec: 25,
      },
    },
  });
  storage.saveImSecrets({ telegramBotToken: '123456:TEST_TOKEN' });
  return storage;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Telegram custom commands: file card import, EPUB export, and option-based card deletion', () => {
  it('imports a JSON character card sent as a Telegram document and replies with quick-switch buttons', async () => {
    const storage = createTempStorage();
    const cardJson = JSON.stringify({
      spec: 'chara_card_v2',
      data: {
        name: '星野琉璃',
        description: '海港观测站的天文记录员。',
        personality: '冷静而敏锐。',
        scenario: '夜风拂过观测台。',
        first_mes: '望远镜已经校准好了。',
        alternate_greetings: ['今晚的云层散开了。'],
      },
    });

    const sentCalls: Array<{ url: string; body?: unknown }> = [];
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/getFile')) {
        return new Response(JSON.stringify({ ok: true, result: { file_path: 'documents/ruri.json', file_size: cardJson.length } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/file/bot123456:TEST_TOKEN/documents/ruri.json')) {
        return new Response(cardJson, { status: 200 });
      }
      sentCalls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 99 } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    const handled = await tryHandleImSlashCommand(
      storage,
      {
        id: 'tg-doc-1',
        provider: 'telegram',
        chatId: '10001',
        messageId: '42',
        text: '',
        attachment: { fileId: 'FILE_ID_1', fileName: 'ruri.json', mimeType: 'application/json' },
        receivedAt: Date.now(),
      },
      mockFetch,
    );

    expect(handled).toBe(true);
    const cards = storage.listCards();
    expect(cards).toHaveLength(1);
    expect(cards[0].name).toBe('星野琉璃');
    expect(sentCalls.some((c) => c.url.endsWith('/sendMessage'))).toBe(true);
    const sendPayload = sentCalls[0].body as { text: string; reply_markup?: { inline_keyboard: Array<Array<{ callback_data: string }>> } };
    expect(sendPayload.text).toContain('角色卡导入成功');
    expect(sendPayload.reply_markup?.inline_keyboard[0][0].callback_data).toBe(`tg:card_use:${cards[0].id}`);
  });

  it('exports the current story slot as an EPUB document via /export', async () => {
    const storage = createTempStorage();
    storage.saveCard({
      id: 'card-epub',
      name: '雨夜书店',
      description: '',
      personality: '',
      scenario: '',
      firstMessage: '屋檐下的雨声淅沥作响。',
      messageExample: '',
      systemPrompt: '',
      postHistoryInstructions: '',
      creatorNotes: '',
      tags: [],
      importedAt: new Date().toISOString(),
    });
    storage.saveConfig({ activeCardId: 'card-epub' });
    const storyLog = new StoryLogStore(storage.rootDir);
    storyLog.appendTurn(resolveStoryKey('card-epub', 'default'), {
      userMessage: '推开门走进书店',
      narrative: '木门上的铜铃轻轻晃动，暖黄色的灯光落在泛黄的书页上。',
    });

    let uploadedDoc: File | null = null;
    let uploadedCaption = '';
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/sendDocument') && init?.body instanceof FormData) {
        uploadedCaption = String(init.body.get('caption') ?? '');
        uploadedDoc = init.body.get('document') as File | null;
      }
      return new Response(JSON.stringify({ ok: true, result: { message_id: 101 } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    const handled = await tryHandleImSlashCommand(
      storage,
      {
        id: 'tg-exp-1',
        provider: 'telegram',
        chatId: '10001',
        messageId: '43',
        text: '/export',
        receivedAt: Date.now(),
      },
      mockFetch,
    );

    expect(handled).toBe(true);
    expect(uploadedDoc).not.toBeNull();
    expect(uploadedDoc!.name.endsWith('.epub')).toBe(true);
    expect(uploadedCaption).toContain('EPUB');
    const bytes = new Uint8Array(await uploadedDoc!.arrayBuffer());
    // Valid ZIP/EPUB magic header PK\x03\x04
    expect(bytes[0]).toBe(0x50);
    expect(bytes[1]).toBe(0x4b);
  });

  it('lists cards with inline buttons on /delcard and deletes after two-step confirmation callback', async () => {
    const storage = createTempStorage();
    storage.saveCard({
      id: 'c1',
      name: '角色一',
      description: '',
      personality: '',
      scenario: '',
      firstMessage: 'Hi 1',
      messageExample: '',
      systemPrompt: '',
      postHistoryInstructions: '',
      creatorNotes: '',
      tags: [],
      importedAt: new Date().toISOString(),
    });
    storage.saveCard({
      id: 'c2',
      name: '角色二',
      description: '',
      personality: '',
      scenario: '',
      firstMessage: 'Hi 2',
      messageExample: '',
      systemPrompt: '',
      postHistoryInstructions: '',
      creatorNotes: '',
      tags: [],
      importedAt: new Date().toISOString(),
    });
    storage.saveConfig({ activeCardId: 'c1' });

    const calls: Array<{ url: string; body?: Record<string, unknown> }> = [];
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      calls.push({ url, body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 200 } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    // Step 1: /delcard shows inline buttons
    const handled = await tryHandleImSlashCommand(
      storage,
      {
        id: 'tg-del-1',
        provider: 'telegram',
        chatId: '10001',
        messageId: '50',
        text: '/delcard',
        receivedAt: Date.now(),
      },
      mockFetch,
    );
    expect(handled).toBe(true);
    const picker = calls[0].body as { reply_markup?: { inline_keyboard: Array<Array<{ callback_data: string }>> } };
    expect(picker.reply_markup?.inline_keyboard.some((row) => row[0].callback_data === 'tg:delcard_ask:c1')).toBe(true);

    // Step 2: Click card -> asks for confirmation (does NOT delete yet)
    await handleTelegramCallbackQuery(
      storage,
      { id: 'cb-1', chatId: '10001', messageId: '200', data: 'tg:delcard_ask:c1' },
      mockFetch,
    );
    expect(storage.getCard('c1')).not.toBeNull();

    // Step 3: Click confirm -> deletes c1 and switches activeCardId to c2
    await handleTelegramCallbackQuery(
      storage,
      { id: 'cb-2', chatId: '10001', messageId: '200', data: 'tg:delcard_yes:c1' },
      mockFetch,
    );
    expect(storage.getCard('c1')).toBeNull();
    expect(storage.listCards().map((c) => c.id)).toEqual(['c2']);
    expect(storage.getConfig().activeCardId).toBe('c2');
  });

  it('syncs WindowBinding (独立窗口) on concatenated /card2 and pushes automatic catch-up recap + latest floor', async () => {
    const storage = createTempStorage();
    const longChineseId = '从零开始的异世界长名字角色卡测试超长标识符防超限-998877';
    storage.saveCard({
      id: 'card-1',
      name: '中二病',
      description: '',
      personality: '',
      scenario: '',
      firstMessage: '邪王真眼是最强的！',
      messageExample: '',
      systemPrompt: '',
      postHistoryInstructions: '',
      creatorNotes: '',
      tags: [],
      importedAt: '2026-12-20T00:00:00.000Z',
    });
    storage.saveCard({
      id: longChineseId,
      name: '安达与岛村',
      description: '',
      personality: '',
      scenario: '',
      firstMessage: '体育馆二楼总是很安静。',
      messageExample: '',
      systemPrompt: '',
      postHistoryInstructions: '',
      creatorNotes: '',
      tags: [],
      importedAt: '2026-12-21T00:00:00.000Z',
    });

    // Bind an independent /rp window to card-1
    const boundConvId = 'win-rp-001';
    storage.saveConfig({ activeCardId: 'card-1' });
    storage.setWindowBinding(boundConvId, { cardId: 'card-1', slotId: 'default' });
    const shared = storage.getSession('default');
    shared.activeRpConversationId = boundConvId;
    storage.saveSession(shared);

    // Seed 2 floors on card-2 so switching to it triggers catch-up recap
    const storyLog = new StoryLogStore(storage.rootDir);
    const card2Key = resolveStoryKey(longChineseId, 'default');
    storyLog.appendTurn(card2Key, {
      userMessage: '在球网旁边坐下',
      narrative: '安达抱着膝盖，偷偷瞄了岛村一眼。',
    });
    storyLog.appendTurn(card2Key, {
      userMessage: '递过去一罐热茶',
      narrative: '温热的罐身碰到了指尖，安达慌忙接了过来。\n<options>\n1. 顺势聊起放学后的安排\n2. 安静地听外面的风声\n</options>',
    });

    const sentPayloads: Array<Record<string, unknown>> = [];
    const mockFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      if (init?.body && typeof init.body === 'string') {
        sentPayloads.push(JSON.parse(init.body) as Record<string, unknown>);
      }
      return new Response(JSON.stringify({ ok: true, result: { message_id: 301 } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    // Verify /cards keeps all callback_data strictly <= 64 UTF-8 bytes even for long Chinese card IDs
    await tryHandleImSlashCommand(
      storage,
      { id: 'tg-cards-1', provider: 'telegram', chatId: '10001', messageId: '60', text: '/cards', receivedAt: Date.now() },
      mockFetch,
    );
    const cardsMarkup = sentPayloads[0]?.reply_markup as { inline_keyboard: Array<Array<{ callback_data: string }>> };
    for (const row of cardsMarkup.inline_keyboard) {
      for (const btn of row) {
        expect(Buffer.byteLength(btn.callback_data, 'utf8')).toBeLessThanOrEqual(64);
      }
    }

    sentPayloads.length = 0;

    // Send concatenated `/card2` (no space!)
    const handled = await tryHandleImSlashCommand(
      storage,
      { id: 'tg-c2', provider: 'telegram', chatId: '10001', messageId: '61', text: '/card2', receivedAt: Date.now() },
      mockFetch,
    );
    expect(handled).toBe(true);
    expect(storage.getConfig().activeCardId).toBe(longChineseId);
    // Crucial: WindowBinding for the active /rp window must ALSO update!
    expect(storage.getWindowBinding(boundConvId)?.cardId).toBe(longChineseId);

    const combinedText = sentPayloads.map((p) => String(p.text ?? '')).join('\n');
    expect(combinedText).toContain('安达与岛村');
    expect(combinedText).toContain('已同步独立窗口');
    expect(combinedText).toContain('前情脉络速览');
    expect(combinedText).toContain('温热的罐身碰到了指尖');
  });

  it('supports /toc floor directory, /f1 floor reader, non-destructive /branch1, and targeted /rollback1', async () => {
    const storage = createTempStorage();
    storage.saveCard({
      id: 'branch-card',
      name: '命运分岔馆',
      description: '',
      personality: '',
      scenario: '',
      firstMessage: '欢迎来到第零层序幕大厅。',
      messageExample: '',
      systemPrompt: '',
      postHistoryInstructions: '',
      creatorNotes: '',
      tags: [],
      importedAt: new Date().toISOString(),
    });
    storage.saveConfig({ activeCardId: 'branch-card' });

    const storyKey = resolveStoryKey('branch-card', 'default');
    const storyLog = new StoryLogStore(storage.rootDir);

    const mat1 = [
      {
        id: 'char-lin',
        name: '凛',
        roleTag: '守馆人',
        longTermPursuit: '找回遗失的怀表',
        shortTermGoal: '试探来访者第1层的选择',
        immediateWorryAndGrudge: '戒备（第1层）',
        dailyNeedsAndCircle: '擦拭钟摆',
        knowledgeAndBlindSpots: '不知道门外已经下雪',
        presenceMode: 'auto' as const,
        hasAppeared: true,
        updatedAtFloor: 1,
      },
    ];
    const mat2 = [
      {
        ...mat1[0],
        shortTermGoal: '在第2层锁上暗门',
        immediateWorryAndGrudge: '动摇（第2层）',
        updatedAtFloor: 2,
      },
    ];

    storyLog.appendTurn(storyKey, {
      userMessage: '推开左侧铜门',
      narrative: '第一层：走廊尽头摆着一座停摆的落地钟。',
      statData: { affection: 15, location: '左侧长廊' },
      characterMatrixSnapshot: mat1,
    });
    storyLog.appendTurn(storyKey, {
      userMessage: '触碰钟摆',
      narrative: '第二层：齿轮逆向转动，暗门缓缓合拢。',
      statData: { affection: 30, location: '暗门前' },
      characterMatrixSnapshot: mat2,
    });

    const sess = storage.getSession('default');
    sess.statData = { affection: 30, location: '暗门前' };
    storage.saveSession(sess);

    const dirState = ensureDirectorState(storage.getStoryDirectorState(storyKey));
    dirState.characterMatrix = mat2;
    storage.saveStoryDirectorState(storyKey, dirState);

    const sentPayloads: Array<Record<string, unknown>> = [];
    const mockFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      if (init?.body && typeof init.body === 'string') {
        sentPayloads.push(JSON.parse(init.body) as Record<string, unknown>);
      }
      return new Response(JSON.stringify({ ok: true, result: { message_id: 401 } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    // 1. /toc lists floors #0..#2
    await tryHandleImSlashCommand(
      storage,
      { id: 'tg-toc', provider: 'telegram', chatId: '10001', messageId: '70', text: '/toc', receivedAt: Date.now() },
      mockFetch,
    );
    expect(String(sentPayloads.at(-1)?.text ?? '')).toContain('#1');
    expect(String(sentPayloads.at(-1)?.text ?? '')).toContain('#2');

    // 2. /floor0 reads #0 opening greeting & /f1 reads Floor #1
    await tryHandleImSlashCommand(
      storage,
      { id: 'tg-f0', provider: 'telegram', chatId: '10001', messageId: '71', text: '/floor0', receivedAt: Date.now() },
      mockFetch,
    );
    expect(String(sentPayloads.at(-1)?.text ?? '')).toContain('欢迎来到第零层序幕大厅');

    await tryHandleImSlashCommand(
      storage,
      { id: 'tg-f1', provider: 'telegram', chatId: '10001', messageId: '72', text: '/f1', receivedAt: Date.now() },
      mockFetch,
    );
    expect(String(sentPayloads.at(-1)?.text ?? '')).toContain('停摆的落地钟');

    // 3. Non-destructive /branch1 -> confirm callback tg:br_yes:1
    await tryHandleImSlashCommand(
      storage,
      { id: 'tg-br1', provider: 'telegram', chatId: '10001', messageId: '73', text: '/branch1', receivedAt: Date.now() },
      mockFetch,
    );
    await handleTelegramCallbackQuery(
      storage,
      { id: 'cb-br1', chatId: '10001', messageId: '401', data: 'tg:br_yes:1' },
      mockFetch,
    );

    const activeSlotAfterBranch = storage.getConfig().activeChatSlots?.['branch-card'];
    expect(activeSlotAfterBranch).toBeDefined();
    expect(activeSlotAfterBranch).not.toBe('default');

    // Original slot still intact with 2 floors!
    expect(storyLog.countTurns(storyKey)).toBe(2);
    // New branched slot has exactly 1 floor + restored Floor #1 MVU & Character Matrix!
    const branchedKey = resolveStoryKey('branch-card', activeSlotAfterBranch!);
    expect(storyLog.countTurns(branchedKey)).toBe(1);
    expect(storage.getSession('default').statData).toEqual({ affection: 15, location: '左侧长廊' });
    expect(storage.getStoryDirectorState(branchedKey)?.characterMatrix?.[0]?.immediateWorryAndGrudge).toBe('戒备（第1层）');

    // 4. Switch back to slot 1 (default) and test targeted /rollback1 -> tg:rb_yes:1
    await tryHandleImSlashCommand(
      storage,
      { id: 'tg-s1', provider: 'telegram', chatId: '10001', messageId: '74', text: '/slot1', receivedAt: Date.now() },
      mockFetch,
    );
    expect(storage.getConfig().activeChatSlots?.['branch-card']).toBe('default');

    await handleTelegramCallbackQuery(
      storage,
      { id: 'cb-rb1', chatId: '10001', messageId: '401', data: 'tg:rb_yes:1' },
      mockFetch,
    );
    expect(storyLog.countTurns(storyKey)).toBe(1);
    expect(storage.getSession('default').statData).toEqual({ affection: 15, location: '左侧长廊' });
    expect(storage.getStoryDirectorState(storyKey)?.characterMatrix?.[0]?.immediateWorryAndGrudge).toBe('戒备（第1层）');
  });

  it('attaches clickable turn option buttons on Telegram outbound turns and enqueues option reply + /auto3 & /stop', async () => {
    const storage = createTempStorage();
    storage.saveCard({
      id: 'opt-card',
      name: '夜行推理社',
      description: '',
      personality: '',
      scenario: '',
      firstMessage: '社团活动室的灯亮着。',
      messageExample: '',
      systemPrompt: '',
      postHistoryInstructions: '',
      creatorNotes: '',
      tags: [],
      importedAt: new Date().toISOString(),
    });
    storage.saveConfig({ activeCardId: 'opt-card' });

    const storyKey = resolveStoryKey('opt-card', 'default');
    const storyLog = new StoryLogStore(storage.rootDir);
    const turn = storyLog.appendTurn(storyKey, {
      userMessage: '查看桌面上的信封',
      thought: '火漆印章还没有完全干透。',
      narrative: '信封上盖着暗红色的猫头鹰火漆印。\n<options>\n1. 用裁纸刀小心拆开信封\n2. 先对着台灯观察里面的剪影\n</options>',
    });

    const footer = buildTelegramTurnFooterKeyboard(turn);
    expect(footer[0][0].callback_data).toBe(`tg:opt:${turn.index}:0`);
    expect(footer[1][0].callback_data).toBe(`tg:opt:${turn.index}:1`);
    expect(footer.at(-1)?.some((b) => b.callback_data === `tg:thk:${turn.index}`)).toBe(true);

    const sentPayloads: Array<Record<string, unknown>> = [];
    const mockFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      if (init?.body && typeof init.body === 'string') {
        sentPayloads.push(JSON.parse(init.body) as Record<string, unknown>);
      }
      return new Response(JSON.stringify({ ok: true, result: { message_id: 501 } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    const sess = storage.getSession('default');
    sess.activeRpConversationId = 'win-opt-1';
    sess.lastTurnSource = 'im';
    sess.lastTurnImTarget = { provider: 'telegram', chatId: '10001' };
    storage.saveSession(sess);

    const dispatched = await dispatchImTurnOutput(
      storage,
      {
        turn,
        charName: '夜行推理社',
        turnSource: 'im',
        turnImTarget: { provider: 'telegram', chatId: '10001' },
      },
      mockFetch,
    );
    expect(dispatched.ok).toBe(true);
    const outboundMarkup = sentPayloads.at(-1)?.reply_markup as { inline_keyboard: Array<Array<{ callback_data: string }>> };
    expect(outboundMarkup.inline_keyboard[0][0].callback_data).toBe('tg:opt:1:0');

    // Clicking option 1 enqueues the full option text and invokes onEnqueued callback!
    let wakeCount = 0;
    await handleTelegramCallbackQuery(
      storage,
      { id: 'cb-opt-1', chatId: '10001', messageId: '501', data: 'tg:opt:1:0' },
      mockFetch,
      { onEnqueued: () => { wakeCount += 1; } },
    );
    expect(wakeCount).toBe(1);
    expect(storage.getImRuntime().pendingQueue?.at(-1)?.text).toBe('用裁纸刀小心拆开信封');

    // /auto3 arms 3-turn autoRun and enqueues [Auto-Director] trigger; stageImInboundTurn passes it straight through
    await tryHandleImSlashCommand(
      storage,
      { id: 'tg-auto3', provider: 'telegram', chatId: '10001', messageId: '80', text: '/auto3', receivedAt: Date.now() },
      mockFetch,
    );
    expect(storage.getSession('default').autoRun?.status).toBe('running');
    expect(storage.getSession('default').autoRun?.maxTurns).toBe(3);
    const autoMsg = storage.getImRuntime().pendingQueue?.at(-1)!;
    expect(autoMsg.text).toContain('[Auto-Director]');
    const wakePrompt = stageImInboundTurn(storage, autoMsg, 2);
    expect(wakePrompt).toBe('[Auto-Director] 执行已就绪的自动推进');
    expect(storage.getSession('default').stagedSidePaneInput).toBeUndefined();

    // /stop halts autoRun and clears pendingQueue
    await tryHandleImSlashCommand(
      storage,
      { id: 'tg-stop', provider: 'telegram', chatId: '10001', messageId: '81', text: '/stop', receivedAt: Date.now() },
      mockFetch,
    );
    expect(storage.getSession('default').autoRun?.status).toBe('paused');
    expect(storage.getImRuntime().pendingQueue ?? []).toHaveLength(0);
  });
});
