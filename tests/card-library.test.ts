import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CardAvatarCache, batchCardAvatars, getCardLibraryPage, indexCardLibrary, mergeReplacedCharacterCard, parseCardLibraryPageInput } from '../src/core/card-library.js';
import { TavernStorage } from '../src/core/storage.js';
import { createDefaultState, type CharacterCard } from '../src/core/types.js';

const cards = Array.from({ length: 100 }, (_, i) => ({
  id: String(i),
  name: i % 2 ? `云岚 ${i}` : `Evelyn ${i}`,
  tags: [i % 5 === 0 ? 'Sword' : '灵药'],
  importedAt: new Date(i * 1000).toISOString(),
}));
const index = indexCardLibrary(cards);

describe('character card library', () => {
  it('shows at most 20 cards and reaches all 100 exactly once without mutating the source order', () => {
    const pages = Array.from({ length: 5 }, (_, page) => getCardLibraryPage(index, '', page));
    expect(pages.map((p) => p.cards.length)).toEqual([20, 20, 20, 20, 20]);
    expect(new Set(pages.flatMap((p) => p.cards.map((c) => c.id))).size).toBe(100);
    expect(pages[0].cards[0].id).toBe('99');
    expect(cards[0].id).toBe('0');
  });

  it('finds Chinese, English, full-width input and combinations of name and tags', () => {
    expect(getCardLibraryPage(index, '云岚 ９９', 0).cards.map((c) => c.id)).toEqual(['99']);
    expect(getCardLibraryPage(index, '  ＥＶＥＬＹＮ sword ', 0).count).toBe(10);
    expect(getCardLibraryPage(index, '不存在', 0).count).toBe(0);
    expect(getCardLibraryPage(index, '   ', 0).count).toBe(100);
  });

  it('clamps the page after the final page empties or a search narrows the list', () => {
    const newIndex = indexCardLibrary(cards.slice(0, 80));
    expect(getCardLibraryPage(newIndex, '', 4)).toMatchObject({ count: 80, pageCount: 4, page: 3 });
    expect(getCardLibraryPage(index, '云岚 99', 4)).toMatchObject({ count: 1, pageCount: 1, page: 0 });
    expect(getCardLibraryPage(index, '不存在', 4)).toMatchObject({ count: 0, page: 0, cards: [] });
  });

  it('parses and clamps direct page jump input including full-width digits', () => {
    expect(parseCardLibraryPageInput('3', 5)).toBe(2);
    expect(parseCardLibraryPageInput('  ３ ', 5)).toBe(2);
    expect(parseCardLibraryPageInput('99', 5)).toBe(4);
    expect(parseCardLibraryPageInput('0', 5)).toBe(0);
    expect(parseCardLibraryPageInput('-2', 5)).toBe(0);
    expect(parseCardLibraryPageInput('', 5)).toBeNull();
    expect(parseCardLibraryPageInput('abc', 5)).toBeNull();
    expect(parseCardLibraryPageInput('2.5', 5)).toBeNull();
  });

  it('batches only valid-sized thumbnails within the app response budget and page size', () => {
    expect(batchCardAvatars([
      { id: 'a', size: 800_000 },
      { id: 'b', size: 300_000 },
      { id: 'c', size: 400_000 },
      { id: 'd', size: 1_200_001 },
      { id: 'e', size: 0 },
    ])).toEqual([['a', 'b'], ['c']]);
    expect(batchCardAvatars(Array.from({ length: 21 }, (_, i) => ({ id: String(i), size: 40 }))).map((batch) => batch.length)).toEqual([20, 1]);
  });

  it('keeps only recent valid covers, invalidates size changes and honors deletion/refresh', () => {
    const cache = new CardAvatarCache();
    const cover = 'x'.repeat(900_000);
    cache.set('a', cover);
    cache.set('b', cover);
    for (let i = 0; i < 8; i++) cache.set('filler-' + i, cover);
    expect(cache.get('a', cover.length)).toBe(cover);
    cache.set('c', cover);
    expect(cache.get('b', cover.length)).toBeUndefined();
    expect(cache.get('c', cover.length + 1)).toBeUndefined();
    cache.retain(new Set(['c']));
    expect(cache.get('a', cover.length)).toBeUndefined();
    cache.clear();
    expect(cache.get('c', cover.length)).toBeUndefined();
    for (let i = 0; i < 201; i++) cache.set(String(i), 'x');
    expect(cache.get('0', 1)).toBeUndefined();
    expect(cache.get('200', 1)).toBe('x');
  });

  it('lists older saved cards even if they have no tags', () => {
    const legacy = indexCardLibrary([{ id: 'old', name: '白鹭' }]);
    expect(getCardLibraryPage(legacy, '白鹭', 0).count).toBe(1);
  });

  it('pins the active card once before pagination, but never bypasses search or favorites', () => {
    const pinned = indexCardLibrary(cards, '0');
    expect(getCardLibraryPage(pinned, '', 0).cards.map((c) => c.id)).toEqual([
      '0', '99', '98', '97', '96', '95', '94', '93', '92', '91',
      '90', '89', '88', '87', '86', '85', '84', '83', '82', '81',
    ]);
    expect(getCardLibraryPage(pinned, '', 4).cards.map((c) => c.id)).not.toContain('0');
    expect(getCardLibraryPage(pinned, '云岚', 0).firstId).toBe('99');
    expect(getCardLibraryPage(pinned, '', 0, new Set(['99', '4'])).cards.map((c) => c.id)).toEqual(['99', '4']);
    expect(getCardLibraryPage(pinned, '云岚', 0, new Set(['99', '0'])).cards.map((c) => c.id)).toEqual(['99']);
    expect(getCardLibraryPage(pinned, '', 0, new Set(['99', '0'])).firstId).toBe('0');
  });

  it('clamps a favorites page after removing its last item, and supports an empty shelf', () => {
    const favorites = new Set(cards.slice(0, 21).map((c) => c.id));
    expect(getCardLibraryPage(index, '', 1, favorites)).toMatchObject({ count: 21, page: 1, pageCount: 2 });
    favorites.delete('0');
    expect(getCardLibraryPage(index, '', 1, favorites)).toMatchObject({ count: 20, page: 0, pageCount: 1 });
    expect(getCardLibraryPage(index, '', 1, new Set())).toMatchObject({ count: 0, page: 0, pageCount: 1 });
  });

  it('merges in-place card replacement while preserving id, importedAt, and portrait fallback for JSON cards', () => {
    const existing = {
      id: 'card-keep',
      name: 'Old Name',
      importedAt: '2026-01-01T00:00:00.000Z',
      avatar: 'old.png',
      avatarDataUrl: 'data:image/png;base64,OLD',
      description: 'old desc',
    };
    const fromJson = mergeReplacedCharacterCard(existing, {
      id: 'card-new-uuid',
      name: 'New Name',
      importedAt: '2026-12-24T00:00:00.000Z',
      description: 'new desc',
    });
    expect(fromJson).toEqual({
      id: 'card-keep',
      name: 'New Name',
      importedAt: '2026-01-01T00:00:00.000Z',
      avatar: 'old.png',
      avatarDataUrl: 'data:image/png;base64,OLD',
      description: 'new desc',
    });

    const fromPng = mergeReplacedCharacterCard(existing, {
      id: 'card-new-uuid-2',
      name: 'New PNG Name',
      importedAt: '2026-12-24T01:00:00.000Z',
      avatar: 'new.png',
      avatarDataUrl: 'data:image/png;base64,NEW',
      description: 'png desc',
    });
    expect(fromPng).toEqual({
      id: 'card-keep',
      name: 'New PNG Name',
      importedAt: '2026-01-01T00:00:00.000Z',
      avatar: 'new.png',
      avatarDataUrl: 'data:image/png;base64,NEW',
      description: 'png desc',
    });
  });

  it('cascade-deletes all history artifacts for a deleted card without touching similarly named cards', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-del-card-'));
    try {
      const storage = new TavernStorage(dir);
      const makeCard = (id: string, name: string): CharacterCard => ({
        id,
        name,
        description: '',
        personality: '',
        scenario: '',
        firstMessage: '',
        messageExample: '',
        systemPrompt: '',
        postHistoryInstructions: '',
        creatorNotes: '',
        tags: [],
        importedAt: new Date().toISOString(),
      });
      storage.saveCard(makeCard('hero', 'Hero'));
      storage.saveCard(makeCard('hero-2', 'Hero 2'));
      storage.saveConfig({ activeCardId: 'hero', activeChatSlots: { hero: '999', 'hero-2': 'default' } });
      storage.setCardFavorite('hero', true);
      storage.setPendingFork({ cardId: 'hero', turns: [], state: createDefaultState(), createdAt: new Date().toISOString() });

      const writeFile = (sub: string, name: string) => {
        const full = path.join(dir, sub, name);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, '{}', 'utf8');
        return full;
      };
      const removed = [
        writeFile('stories', 'hero.jsonl'),
        writeFile('stories', 'hero.jsonl.swipes'),
        writeFile('stories', 'hero__slot_999.jsonl'),
        writeFile('stories', 'hero__slot_999.jsonl.swipes'),
        writeFile('chat-lorebooks', 'hero.json'),
        writeFile('analyzer-state', 'hero.json'),
        writeFile('director', 'hero.json'),
        writeFile('table-db', 'hero.json'),
        writeFile('table-db', 'hero__slot_999.json'),
      ];
      const kept = [
        writeFile('stories', 'hero-2.jsonl'),
        writeFile('table-db', 'hero-2.json'),
      ];

      const session = storage.getSession('default');
      session.scopedVariables = {
        characterByCardId: { hero: { a: 1 }, 'hero-2': { b: 2 } },
        chatByStoryKey: { hero: { x: 1 }, hero__slot_999: { x: 2 }, 'hero-2': { y: 3 } },
        scriptByStoryKey: { hero: { s: {} }, 'hero-2': { s: {} } },
      };
      session.writerLease = {
        conversationId: 'w-hero',
        rootConversationId: 'main',
        storyKey: 'hero__slot_999',
        contextSignature: 'sig',
        turnsServed: 1,
        servedFloor: 1,
        servedFloorsHash: 'h',
        contextTokens: 100,
        createdAt: 1,
        lastUsedAt: 1,
      };
      session.pendingAnalyzerQueue = [
        { jobId: 'j1', storyKey: 'hero', cardId: 'hero', presetId: 'p', taskKey: 't', displayName: 'd', source: 'manual', endOrdinal: 1, createdAt: 1 },
        { jobId: 'j2', storyKey: 'hero-2', cardId: 'hero-2', presetId: 'p', taskKey: 't', displayName: 'd', source: 'manual', endOrdinal: 1, createdAt: 1 },
      ];
      storage.saveSession(session);

      expect(storage.deleteCard('hero')).toBe(true);
      for (const fp of removed) expect(fs.existsSync(fp)).toBe(false);
      for (const fp of kept) expect(fs.existsSync(fp)).toBe(true);
      expect(storage.getConfig().activeCardId).toBeNull();
      expect(storage.getConfig().activeChatSlots).toEqual({ 'hero-2': 'default' });
      expect(storage.readCardFavoriteIds()).toEqual([]);
      expect(storage.peekPendingFork()).toBeNull();

      const after = storage.getSession('default');
      expect(after.scopedVariables?.characterByCardId).toEqual({ 'hero-2': { b: 2 } });
      expect(after.scopedVariables?.chatByStoryKey).toEqual({ 'hero-2': { y: 3 } });
      expect(after.scopedVariables?.scriptByStoryKey).toEqual({ 'hero-2': { s: {} } });
      expect(after.writerLease).toBeUndefined();
      expect(after.pendingAnalyzerQueue?.map((j) => j.jobId)).toEqual(['j2']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
