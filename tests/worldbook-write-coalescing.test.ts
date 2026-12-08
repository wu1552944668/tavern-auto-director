import vm from 'node:vm';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z as zod4 } from 'zod4';
import { buildSandboxedSrcDoc } from '../src/ui/sandbox-shim.js';
import { createWorldbookWriteQueue } from '../src/ui/worldbook-write-queue.js';
import { stableStringify } from '../src/ui/stable-json.js';

function createSandboxVm(opts: Parameters<typeof buildSandboxedSrcDoc>[1]) {
  const events = new EventTarget();
  const posted: Array<Record<string, unknown>> = [];
  const parent = {
    __TAVERN_ZOD4__: zod4,
    postMessage(msg: Record<string, unknown>) {
      posted.push(msg);
    },
  };
  const doc = buildSandboxedSrcDoc('<div></div>', opts);
  const shimJs = doc.slice(doc.indexOf('<script>') + '<script>'.length, doc.indexOf('</script>'));
  const frame = vm.createContext({
    parent,
    document: Object.assign(new EventTarget(), {
      readyState: 'complete',
      body: { children: [], offsetHeight: 0 },
      querySelectorAll: () => [],
    }),
    addEventListener: events.addEventListener.bind(events),
    console,
    setTimeout,
    clearTimeout,
    URL,
    Headers,
    Request,
    Response,
  });
  frame.window = frame;
  vm.runInContext(shimJs, frame);
  const sync = (data: Record<string, unknown>) => {
    events.dispatchEvent(
      Object.assign(new Event('message'), {
        source: parent,
        data: { type: 'tavern:statSync', ...data },
      }),
    );
  };
  const writes = () => posted.filter((m) => m.type === 'tavern:updateStat');
  return { frame, posted, sync, writes };
}

describe('PR #12: MVU re-entrancy guard, stable JSON equality, and worldbook write coalescing', () => {
  it('does not re-enter VARIABLE_UPDATE_ENDED when a listener saves variables via Mvu.replaceMvuData or replaceVariables', async () => {
    const { frame, sync, writes } = createSandboxVm({
      widgetId: 'mvu-reentrant',
      charName: 'Alice',
      userName: 'User',
      statData: { chapter: 1 },
    });
    let lastChapter = 1;
    let calls = 0;
    frame.eventOn(frame.Mvu.events.VARIABLE_UPDATE_ENDED, async (next: any) => {
      calls += 1;
      const chapter = next?.stat_data?.chapter;
      if (chapter !== lastChapter) {
        next.stat_data.scene = `ch-${chapter}`;
        await frame.Mvu.replaceMvuData(next, { type: 'message', message_id: 'latest' });
      }
      lastChapter = chapter;
    });
    sync({ statData: { chapter: 2 }, latestTurn: { index: 1, narrative: 'Reply' }, lastMessageId: 1, turnCountChanged: true });
    await vi.waitFor(() => expect(lastChapter).toBe(2));
    expect(calls).toBe(1);
    expect(writes()).toMatchObject([{ statData: { chapter: 2, scene: 'ch-2' }, scope: { messageVariables: true } }]);

    await new Promise((resolve) => setTimeout(resolve, 0));
    frame.Mvu.replaceMvuData({ stat_data: { chapter: 3 } }, { type: 'message', message_id: 'latest' });
    await vi.waitFor(() => expect(lastChapter).toBe(3));
    expect(calls).toBe(2);
    expect(writes()).toHaveLength(3);
  });

  it('skips tavern:worldbookReplace postMessage when updateWorldbookWith makes no actual change', async () => {
    const { frame, posted } = createSandboxVm({
      widgetId: 'wb-noop',
      charName: 'Alice',
      userName: 'User',
      statData: {},
      worldbooks: [
        {
          name: 'PlotBook',
          entries: [
            { uid: '1', name: 'A1_C1', comment: 'A1_C1', enabled: false, content: 'c1', keys: [] },
            { uid: '2', name: 'A1_C2', comment: 'A1_C2', enabled: true, content: 'c2', keys: [] },
          ],
        },
      ],
      worldbookNames: ['PlotBook'],
      charWorldbookName: 'PlotBook',
    });

    const TH = frame.TavernHelper as {
      updateWorldbookWith: (name: string, fn: (entries: Array<Record<string, unknown>>) => Array<Record<string, unknown>>) => Promise<unknown>;
    };

    for (let i = 0; i < 20; i += 1) {
      await TH.updateWorldbookWith('PlotBook', (entries) =>
        entries.map((entry) => (entry.name === 'A1_C1' ? { ...entry, enabled: false } : entry)),
      );
    }
    expect(posted.filter((m) => m.type === 'tavern:worldbookReplace')).toHaveLength(0);

    await TH.updateWorldbookWith('PlotBook', (entries) =>
      entries.map((entry) => (entry.name === 'A1_C2' ? { ...entry, enabled: false } : entry)),
    );
    await TH.updateWorldbookWith('PlotBook', (entries) =>
      entries.map((entry) => (entry.name === 'A1_C2' ? { ...entry, enabled: false } : entry)),
    );
    const replaces = posted.filter((m) => m.type === 'tavern:worldbookReplace');
    expect(replaces).toHaveLength(1);
    const entries = replaces[0].entries as Array<{ name: string; enabled: boolean }>;
    expect(entries.find((e) => e.name === 'A1_C2')?.enabled).toBe(false);
  });

  it('coalesces 86 rapid worldbook writes into 1 RPC and enforces single-flight serialization', async () => {
    let active = 0;
    let maxActive = 0;
    const persisted: Array<{ bookName: string; marker: number }> = [];
    let releaseFirst!: () => void;

    const queue = createWorldbookWriteQueue<{ marker: number }>(async (batch) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      persisted.push({ bookName: batch.bookName, marker: batch.entries[0].marker });
      if (persisted.length === 1) {
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      }
      active -= 1;
    }, 10);

    for (let i = 1; i <= 86; i += 1) {
      queue.enqueue({ bookName: 'BookA', entries: [{ marker: i }], allowEmpty: false, cardId: 'c1' });
    }
    await new Promise((r) => setTimeout(r, 30));
    expect(persisted).toEqual([{ bookName: 'BookA', marker: 86 }]);
    expect(maxActive).toBe(1);

    for (let i = 87; i <= 96; i += 1) {
      queue.enqueue({ bookName: 'BookA', entries: [{ marker: i }], allowEmpty: false, cardId: 'c1' });
    }
    expect(persisted).toHaveLength(1);
    releaseFirst();
    await new Promise((r) => setTimeout(r, 20));

    expect(persisted).toEqual([
      { bookName: 'BookA', marker: 86 },
      { bookName: 'BookA', marker: 96 },
    ]);
    expect(maxActive).toBe(1);
    queue.dispose();
  });

  it('ignores Go/host alphabetical key reordering vs Zod schema key order in runRegisteredSchemas and statSync', () => {
    expect(stableStringify({ z: 1, a: { c: 3, b: 2, u: undefined } })).toBe(
      stableStringify({ a: { b: 2, c: 3 }, z: 1 }),
    );

    const goSortedStat = {
      calendar: { day: 6, year: 2024 },
      game_mode: '1',
      world_info: { location: 'cell', time: '08:00' },
    };
    const { frame, posted, sync } = createSandboxVm({
      helperRuntime: true,
      widgetId: 'key-order-test',
      charName: 'Alice',
      userName: 'User',
      statData: goSortedStat,
    });

    let updateEndedCount = 0;
    frame.eventOn(frame.Mvu.events.VARIABLE_UPDATE_ENDED, () => {
      updateEndedCount += 1;
    });

    const Schema = zod4.object({
      game_mode: zod4.enum(['1', '2']),
      world_info: zod4.object({
        time: zod4.string(),
        location: zod4.string(),
      }),
      calendar: zod4.object({
        year: zod4.number(),
        day: zod4.number(),
      }),
    });
    frame.registerMvuSchema(Schema);

    expect(posted.filter((m) => m.type === 'tavern:updateStat')).toHaveLength(0);
    expect(updateEndedCount).toBe(0);

    sync({ statData: goSortedStat });
    expect(posted.filter((m) => m.type === 'tavern:updateStat')).toHaveLength(0);
    expect(updateEndedCount).toBe(0);

    const SchemaWithDefault = Schema.extend({
      extra_flag: zod4.boolean().prefault(true),
    });
    frame.registerMvuSchema(SchemaWithDefault);
    expect(posted.filter((m) => m.type === 'tavern:updateStat')).toHaveLength(1);

    sync({
      statData: {
        calendar: { day: 6, year: 2024 },
        extra_flag: true,
        game_mode: '1',
        world_info: { location: 'cell', time: '08:00' },
      },
    });
    expect(posted.filter((m) => m.type === 'tavern:updateStat')).toHaveLength(1);
    expect(updateEndedCount).toBe(0);
  });

  describe('MCP server no-op disk write guards and receiptOnly mode', () => {
    let dataDir: string;
    let client: Client;
    let serverModule: typeof import('../src/agy/mcp-server.js');
    let cardId: string;

    const callApp = (action: string, params: Record<string, unknown>) =>
      client.callTool({
        name: 'story_app_call',
        arguments: { action, params },
      });

    beforeAll(async () => {
      dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-wb-coalesce-'));
      vi.stubEnv('TAVERN_DATA_DIR', dataDir);
      vi.resetModules();
      serverModule = await import('../src/agy/mcp-server.js');
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await serverModule.server.connect(st);
      client = new Client({ name: 'test-wb-coalesce', version: '1.0.0' });
      await client.connect(ct);
      const imported = await callApp('story_app_import_card', {
        filename: 'chapter-card.json',
        setActive: true,
        jsonText: JSON.stringify({
          name: 'Chapter Card',
          first_mes: 'hello',
          character_book: {
            name: 'ChapterBook',
            entries: [
              { id: 1, comment: 'A1_C1', content: 'plot 1', enabled: true },
              { id: 2, comment: 'A1_C2', content: 'plot 2', enabled: false },
            ],
          },
        }),
      });
      cardId = (imported.structuredContent as { config: { activeCardId: string } }).config.activeCardId;
    });

    afterAll(async () => {
      await client.close();
      await serverModule?.server.close();
      vi.unstubAllEnvs();
      fs.rmSync(dataDir, { recursive: true, force: true });
    });

    it('skips rewriting the card file on identical worldbook writes and returns a slim receipt when receiptOnly is set', async () => {
      const cardPath = path.join(dataDir, 'cards', `${cardId}.json`);
      const nextEntries = [
        { uid: 1, name: 'A1_C1', comment: 'A1_C1', content: 'plot 1', enabled: false, keys: [] },
        { uid: 2, name: 'A1_C2', comment: 'A1_C2', content: 'plot 2', enabled: false, keys: [] },
      ];

      const first = await callApp('story_app_replace_worldbook_entries', {
        bookName: 'ChapterBook',
        entries: nextEntries,
        cardId,
        receiptOnly: true,
      });
      expect(first.isError).not.toBe(true);
      const firstSc = first.structuredContent as Record<string, unknown>;
      expect(firstSc).toMatchObject({
        saved: true,
        changed: true,
        bookName: 'ChapterBook',
        embeddedCardId: cardId,
        entryCount: 2,
      });
      expect(firstSc).not.toHaveProperty('config');
      expect(firstSc).not.toHaveProperty('storyTurns');

      const past = new Date(Date.now() - 60_000);
      fs.utimesSync(cardPath, past, past);
      const mtimeBefore = fs.statSync(cardPath).mtimeMs;

      const second = await callApp('story_app_replace_worldbook_entries', {
        bookName: 'ChapterBook',
        entries: nextEntries,
        cardId,
        receiptOnly: true,
      });
      expect(second.isError).not.toBe(true);
      expect(second.structuredContent).toMatchObject({
        saved: true,
        changed: false,
        bookName: 'ChapterBook',
        embeddedCardId: cardId,
        entryCount: 2,
      });
      expect(fs.statSync(cardPath).mtimeMs).toBe(mtimeBefore);

      const stale = await callApp('story_app_replace_worldbook_entries', {
        bookName: 'ChapterBook',
        entries: nextEntries,
        cardId: 'other-card',
        receiptOnly: true,
      });
      expect(stale.isError).toBe(true);
    });

    it('skips rewriting sessions/default.json when story_app_set_stat_data receives identical statData', async () => {
      const stat = { game_mode: '2', hp: 100 };
      const first = await callApp('story_app_set_stat_data', {
        statData: stat,
        receiptOnly: true,
      });
      expect(first.isError).not.toBe(true);
      expect(first.structuredContent).toEqual({ statData: stat });

      const sessPath = path.join(dataDir, 'sessions', 'default.json');
      const past = new Date(Date.now() - 60_000);
      fs.utimesSync(sessPath, past, past);
      const mtimeBefore = fs.statSync(sessPath).mtimeMs;

      const second = await callApp('story_app_set_stat_data', {
        statData: { game_mode: '2', hp: 100 },
        receiptOnly: true,
      });
      expect(second.isError).not.toBe(true);
      expect(second.structuredContent).toEqual({ statData: stat });
      expect(fs.statSync(sessPath).mtimeMs).toBe(mtimeBefore);
    });
  });
});
