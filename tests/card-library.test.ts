import { describe, expect, it } from 'vitest';
import { CardAvatarCache, batchCardAvatars, getCardLibraryPage, indexCardLibrary, parseCardLibraryPageInput } from '../src/core/card-library.js';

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
});
