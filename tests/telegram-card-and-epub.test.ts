import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { TavernStorage } from '../src/core/storage.js';
import { StoryLogStore, resolveStoryKey } from '../src/core/story-log.js';
import { createDefaultImBridgeConfig } from '../src/core/types.js';
import { handleTelegramCallbackQuery, tryHandleImSlashCommand } from '../src/agy/im-commands.js';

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
});
