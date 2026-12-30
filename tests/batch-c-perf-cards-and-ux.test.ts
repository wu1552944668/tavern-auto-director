import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { TavernStorage } from '../src/core/storage.js';
import { StoryLogStore, resolveStoryKey } from '../src/core/story-log.js';
import { readerArrowAction } from '../src/ui/reader-arrows.js';
import type { CharacterCard } from '../src/core/types.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeCard(id: string, overrides: Partial<CharacterCard> = {}): CharacterCard {
  return {
    id,
    name: `Card ${id}`,
    description: 'Desc',
    personality: 'Kind',
    scenario: 'A'.repeat(200),
    firstMessage: 'Hello',
    messageExample: '',
    systemPrompt: '',
    postHistoryInstructions: '',
    creatorNotes: '',
    tags: ['fantasy'],
    avatarDataUrl: 'data:image/png;base64,' + 'B'.repeat(512),
    resourceOrigins: ['https://cdn.example.com'],
    regexScripts: [
      {
        id: 'rx-1',
        scriptName: 'Status Bar',
        findRegex: '<status>(.*?)</status>',
        replaceString: '<div style="color:red">$1</div>',
        placement: [2],
        disabled: false,
        markdownOnly: true,
        promptOnly: false,
      },
    ],
    tavernHelperScripts: [
      {
        id: 'hs-1',
        type: 'script',
        name: 'Helper',
        enabled: true,
        content: 'fetch("https://scripts.example.org/app.js");',
      },
    ],
    importedAt: '2026-12-26T00:00:00.000Z',
    ...overrides,
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Batch C: stat-validated card summary index & lazy floor iframes', () => {
  it('persists .card-index.json, skips unchanged card JSONs on restart, and survives external edit or cross-process save', async () => {
    const dir = makeTempDir('tavern-card-index-');
    vi.resetModules();
    vi.stubEnv('TAVERN_DATA_DIR', dir);
    const { collectDynamicResourceDomains } = await import('../src/agy/mcp-server.js');

    const storage1 = new TavernStorage(dir);
    storage1.saveCard(makeCard('alpha'));
    storage1.saveCard(makeCard('beta', { name: 'Beta Original', resourceOrigins: ['https://img.example.net'] }));

    const summaries1 = storage1.listCardSummaries();
    expect(summaries1).toHaveLength(2);
    expect(fs.existsSync(path.join(dir, '.card-index.json'))).toBe(true);

    const alpha = summaries1.find((s) => s.id === 'alpha')!;
    expect(alpha.scenarioPreview).toHaveLength(120);
    expect(alpha.hasFrontendHtml).toBe(true);
    expect(alpha.hasHelperScripts).toBe(true);
    expect(alpha.avatarSize).toBeGreaterThan(500);
    expect(alpha.allResourceOrigins).toContain('https://cdn.example.com');
    expect(alpha.allResourceOrigins).toContain('https://scripts.example.org');

    const storage2 = new TavernStorage(dir);
    expect(storage2.listCardSummaries()).toEqual(summaries1);

    const domainsViaIndex = collectDynamicResourceDomains(storage2).sort();
    const domainsViaFullCards = collectDynamicResourceDomains({
      listCards: () => storage2.listCards(),
      listPresets: () => storage2.listPresets(),
      listLorebooks: () => storage2.listLorebooks(),
      getGlobalRegexScripts: () => storage2.getGlobalRegexScripts(),
      getGlobalHelperScripts: () => storage2.getGlobalHelperScripts(),
    }).sort();
    expect(domainsViaIndex).toEqual(domainsViaFullCards);

    // External modification on disk invalidates cache entry via mtime/size
    const betaPath = path.join(dir, 'cards', 'beta.json');
    const betaRaw = JSON.parse(fs.readFileSync(betaPath, 'utf8')) as CharacterCard;
    betaRaw.name = 'Beta Externally Edited With New Length';
    betaRaw.resourceOrigins = ['https://updated.example.io'];
    fs.writeFileSync(betaPath, JSON.stringify(betaRaw, null, 2), 'utf8');

    const summaries3 = storage2.listCardSummaries();
    const betaUpdated = summaries3.find((s) => s.id === 'beta')!;
    expect(betaUpdated.name).toBe('Beta Externally Edited With New Length');
    expect(betaUpdated.allResourceOrigins).toContain('https://updated.example.io');
    expect(betaUpdated.allResourceOrigins).not.toContain('https://img.example.net');

    // Corrupted .card-index.json gracefully rebuilds
    fs.writeFileSync(path.join(dir, '.card-index.json'), '{not valid json', 'utf8');
    const storage3 = new TavernStorage(dir);
    expect(storage3.listCardSummaries().map((s) => s.id).sort()).toEqual(['alpha', 'beta']);

    // Multi-process index safety: another TavernStorage saving a card is never clobbered
    expect(storage3.deleteCard('alpha')).toBe(true);
    const storageOther = new TavernStorage(dir);
    storageOther.saveCard(makeCard('gamma', { name: 'Gamma From Other Process' }));
    storage3.saveCard(makeCard('delta', { name: 'Delta From Original Process' }));
    const diskIndex = JSON.parse(fs.readFileSync(path.join(dir, '.card-index.json'), 'utf8')) as {
      entries: Record<string, { summary: { id: string } }>;
    };
    expect(Object.keys(diskIndex.entries).sort()).toEqual(['beta.json', 'delta.json', 'gamma.json']);
  }, 30_000);

  it('lazily mounts off-screen floor iframes while keeping the latest 2 floors eager and stat-caching loadAppHtml', () => {
    const root = path.resolve(__dirname, '..');
    const floorSrc = fs.readFileSync(path.join(root, 'src', 'ui', 'FloorRenderer.tsx'), 'utf8');
    const appSrc = fs.readFileSync(path.join(root, 'src', 'ui', 'App.tsx'), 'utf8');
    const mcpSrc = fs.readFileSync(path.join(root, 'src', 'agy', 'mcp-server.ts'), 'utf8');

    expect(floorSrc).toContain('function useLazyIframeMount(eager: boolean)');
    expect(floorSrc).toContain("rootMargin: '400px 0px'");
    expect(floorSrc).toContain('eager={depth < 2}');
    expect(floorSrc).toContain('requestAnimationFrame');
    expect(appSrc).toContain("chatEndRef.current?.scrollIntoView({ behavior: 'auto' })");
    expect(mcpSrc).toContain('cachedAppHtml.mtimeMs === st.mtimeMs &&');
  });
});

describe('Batch C: in-place card replacement, guarded rollback, reply swipes, scrollToReplyStart, and arrow keys', () => {
  it('supports in-place card replacement, guarded inline edit rollback, reply candidate swiping, and scrollToReplyStart over MCP', async () => {
    const dir = makeTempDir('tavern-batch-c-mcp-');
    vi.resetModules();
    vi.stubEnv('TAVERN_DATA_DIR', dir);

    const storage = new TavernStorage(dir);
    const storyLog = new StoryLogStore(dir);
    const oldAvatar = 'data:image/png;base64,OLDAVATARDATA==';
    const newAvatar = 'data:image/png;base64,NEWPORTRAITDATA==';

    storage.saveCard(
      makeCard('hero', {
        name: 'Hero v1',
        description: 'old desc',
        avatarDataUrl: oldAvatar,
        importedAt: '2026-01-01T00:00:00.000Z',
        lockLorebooks: true,
        boundLorebookIds: ['lb-1'],
      }),
    );
    storage.saveCard(
      makeCard('sidekick', {
        name: 'Sidekick v1',
        avatarDataUrl: oldAvatar,
        importedAt: '2026-01-02T00:00:00.000Z',
      }),
    );
    storage.saveConfig({ activeCardId: 'hero' });
    storage.setCardFavorite('hero', true);

    const first = storyLog.appendTurn(resolveStoryKey('hero'), {
      userMessage: '进门',
      narrative: '进了藏书室。',
      statData: { books: 0 },
    });
    const sessionBefore = storage.getSession('default');
    sessionBefore.writerLease = {
      conversationId: 'writer-old',
      storyKey: 'hero',
      contextSignature: 'sig',
      turnsServed: 1,
      servedFloor: 1,
      servedFloorsHash: 'hash',
      contextTokens: 100,
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
    };
    storage.saveSession(sessionBefore);

    const { server } = await import('../src/agy/mcp-server.js');
    const client = new Client({ name: 'batch-c-test', version: '1' });
    const [host, transport] = InMemoryTransport.createLinkedPair();
    await server.connect(host);
    await client.connect(transport);

    const appTool = (action: string, params: Record<string, unknown> = {}) =>
      client.callTool({
        name: 'story_app_call',
        arguments: { action, params },
      });

    try {
      // 1) In-place replace active card with imageless JSON -> preserves id, importedAt, portrait, chats, favorites, lorebook lock, and retires writerLease
      const replacedHero = await appTool('story_app_import_card', {
        filename: 'hero-v2.json',
        jsonText: JSON.stringify({
          spec: 'chara_card_v2',
          spec_version: '2.0',
          data: {
            name: 'Hero v2',
            description: 'new desc',
            scenario: 'new scenario',
            first_mes: 'Hello v2',
            tags: ['v2'],
          },
        }),
        replaceCardId: 'hero',
        setActive: false,
      });
      expect(replacedHero.isError).not.toBe(true);

      const freshStorage = new TavernStorage(dir);
      const updatedHero = freshStorage.getCard('hero');
      expect(updatedHero?.name).toBe('Hero v2');
      expect(updatedHero?.description).toBe('new desc');
      expect(updatedHero?.importedAt).toBe('2026-01-01T00:00:00.000Z');
      expect(updatedHero?.avatarDataUrl).toBe(oldAvatar);
      expect(updatedHero?.lockLorebooks).toBe(true);
      expect(updatedHero?.boundLorebookIds).toEqual(['lb-1']);
      expect(freshStorage.listCardFavoriteIds()).toEqual(['hero']);
      expect(freshStorage.getSession('default').writerLease).toBeUndefined();

      // Replace inactive card with PNG portrait -> updates portrait without switching activeCardId
      const replacedSidekick = await appTool('story_app_import_card', {
        filename: 'sidekick-v2.png',
        jsonText: JSON.stringify({
          spec: 'chara_card_v2',
          data: { name: 'Sidekick v2', description: 'updated', first_mes: 'Hi' },
        }),
        avatarDataUrl: newAvatar,
        replaceCardId: 'sidekick',
        setActive: false,
      });
      expect(replacedSidekick.isError).not.toBe(true);
      expect(freshStorage.getConfig().activeCardId).toBe('hero');
      expect(freshStorage.getCard('sidekick')?.avatarDataUrl).toBe(newAvatar);

      // Replacing non-existent card fails cleanly
      const missingReplace = await appTool('story_app_import_card', {
        filename: 'ghost.json',
        jsonText: JSON.stringify({ name: 'Ghost', description: 'nope' }),
        replaceCardId: 'non-existent',
      });
      expect(missingReplace.isError).toBe(true);

      // 2) scrollToReplyStart preference persists cleanly
      const boot0 = (await appTool('story_app_bootstrap')).structuredContent as { config: { scrollToReplyStart?: boolean } };
      expect(boot0.config.scrollToReplyStart).toBe(false);
      await appTool('story_app_update_config', { scrollToReplyStart: true });
      const boot1 = (await appTool('story_app_bootstrap')).structuredContent as { config: { scrollToReplyStart?: boolean } };
      expect(boot1.config.scrollToReplyStart).toBe(true);

      // 3) Guarded story_app_rollback_turn with `expected` precondition
      const middle = storyLog.appendTurn('hero', {
        userMessage: '借书',
        narrative: '借到古籍。',
        statData: { books: 1 },
      });
      const last = storyLog.appendTurn('hero', {
        userMessage: '还书',
        narrative: '古籍归还。',
        statData: { books: 0 },
      });
      const expected = { cardId: 'hero', chatSlot: 'default', lastTurnId: last.turnId, userMessage: '借书' };
      const rollbackArgs = { turnId: middle.turnId, inclusive: false, expected };
      for (const mismatch of [
        { cardId: 'other' },
        { chatSlot: 'new' },
        { lastTurnId: first.turnId },
        { userMessage: '错误草稿' },
      ]) {
        const bad = await appTool('story_app_rollback_turn', {
          ...rollbackArgs,
          expected: { ...expected, ...mismatch },
        });
        expect(bad.isError).toBe(true);
        expect(storyLog.readTurns('hero')).toHaveLength(3);
      }

      const rewound = (await appTool('story_app_rollback_turn', rollbackArgs)).structuredContent as {
        storyTurns: Array<{ turnId: string }>;
        statData: { books: number };
      };
      expect(rewound.storyTurns.map((t) => t.turnId)).toEqual([first.turnId]);
      expect(rewound.statData).toMatchObject({ books: 0 });

      // 4) Reply candidate swiping & restoration
      const swipeCall = async (turnId: string | null, direction: string, extra: Record<string, unknown> = {}) =>
        (
          await appTool('story_app_swipe_reply', {
            cardId: 'hero',
            chatSlot: 'default',
            turnId,
            direction,
            ...extra,
          })
        ).structuredContent as {
          swipe: { changed: boolean; prompt?: string; index?: number; count?: number };
          storyTurns: Array<{ turnId: string; narrative: string }>;
          statData: Record<string, unknown>;
          pendingSwipe?: string;
        };

      expect((await swipeCall(first.turnId, 'left')).swipe.changed).toBe(false);
      const askRegen = await swipeCall(first.turnId, 'right');
      expect(askRegen.swipe.prompt).toBe('进门');
      expect(askRegen.storyTurns).toEqual([]);
      expect(askRegen.pendingSwipe).toBe(first.turnId);

      const candidate2 = storyLog.appendTurn('hero', {
        userMessage: '进门',
        narrative: '推门见到烛光。',
        statData: { books: 2 },
      });
      const swipedLeft = await swipeCall(candidate2.turnId, 'left');
      expect(swipedLeft.swipe).toEqual({ changed: true, index: 0, count: 2 });
      expect(swipedLeft.storyTurns[0].narrative).toBe('进了藏书室。');
      expect(swipedLeft.statData.books).toBe(0);

      const swipedRight = await swipeCall(first.turnId, 'right');
      expect(swipedRight.swipe.prompt).toBeUndefined();
      expect(swipedRight.storyTurns[0].turnId).toBe(candidate2.turnId);
      expect(swipedRight.statData.books).toBe(2);

      // Trigger another regen and then restore
      await swipeCall(candidate2.turnId, 'right');
      const restored = await swipeCall(null, 'restore', { restoreId: candidate2.turnId });
      expect(restored.storyTurns[0].turnId).toBe(candidate2.turnId);
      expect(restored.pendingSwipe).toBeUndefined();

      // Rejects busy swipe when stagedSidePaneInput is active
      await appTool('story_app_stage_director_input', { text: 'busy turn' });
      const busySwipe = await appTool('story_app_swipe_reply', {
        cardId: 'hero',
        chatSlot: 'default',
        turnId: candidate2.turnId,
        direction: 'right',
      });
      expect(busySwipe.isError).toBe(true);
      expect(storyLog.readTurns('hero').map((t) => t.turnId)).toEqual([candidate2.turnId]);
    } finally {
      await client.close();
      await server.close();
    }
  }, 30_000);

  it('guards readerArrowAction against drafts, IME, modifiers, repeat, and synthetic events', () => {
    const doc = { body: {}, querySelector: () => null, getSelection: () => null };
    const composer = { value: '', ownerDocument: doc } as unknown as HTMLTextAreaElement;
    const press = (props: Partial<KeyboardEvent> = {}) =>
      readerArrowAction(
        {
          target: composer,
          key: 'ArrowRight',
          isTrusted: true,
          ...props,
        } as KeyboardEvent,
        composer,
      );

    expect(press()).toBe(1);
    expect(press({ key: 'ArrowLeft', target: composer.ownerDocument.body })).toBe(-1);
    for (const props of [
      { key: 'Enter' },
      { isTrusted: false },
      { repeat: true },
      { isComposing: true },
      { keyCode: 229 },
      { altKey: true },
      { ctrlKey: true },
      { shiftKey: true },
      { metaKey: true },
      { defaultPrevented: true },
    ]) {
      expect(press(props)).toBeUndefined();
    }
    composer.value = 'draft';
    expect(press()).toBeUndefined();
    composer.value = '';
  });
});
