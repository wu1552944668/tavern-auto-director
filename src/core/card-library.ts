export const CARD_LIBRARY_PAGE_SIZE = 20;
export const CARD_AVATAR_RESPONSE_BUDGET = 1_200_000;

export function parseCardLibraryPageInput(raw: string, pageCount: number): number | null {
  const normalized = raw.normalize('NFKC').trim();
  if (!/^-?\d+$/.test(normalized)) return null;
  const parsed = Number.parseInt(normalized, 10);
  if (!Number.isSafeInteger(parsed)) return null;
  const maxPage = Math.max(1, Math.trunc(pageCount));
  return Math.min(Math.max(parsed, 1), maxPage) - 1;
}

export interface CardLibraryEntry {
  id: string;
  name: string;
  tags?: string[];
  importedAt?: string;
}

export interface ReplaceableCharacterCard {
  id: string;
  importedAt: string;
  avatar?: string;
  avatarDataUrl?: string;
  lockLorebooks?: boolean;
  boundLorebookIds?: string[];
}

/**
 * In-place character card replacement (aligned with SillyTavern's `preserved_name` import flow):
 * keeps the original card `id` and `importedAt` so all chats, multi-slot saves, MVU history,
 * favorites, and dynamic archives remain intact, while preserving the old portrait when updating
 * from an imageless JSON card.
 */
export function mergeReplacedCharacterCard<T extends ReplaceableCharacterCard>(existing: T, incoming: T): T {
  const hasIncomingPortrait = Boolean(incoming.avatarDataUrl);
  return {
    ...incoming,
    id: existing.id,
    importedAt: existing.importedAt,
    ...(hasIncomingPortrait
      ? { avatarDataUrl: incoming.avatarDataUrl, ...(incoming.avatar !== undefined ? { avatar: incoming.avatar } : {}) }
      : {
          ...(existing.avatarDataUrl !== undefined ? { avatarDataUrl: existing.avatarDataUrl } : {}),
          ...((incoming.avatar ?? existing.avatar) !== undefined ? { avatar: incoming.avatar ?? existing.avatar } : {}),
        }),
    ...(existing.lockLorebooks !== undefined && incoming.lockLorebooks === undefined
      ? { lockLorebooks: existing.lockLorebooks }
      : {}),
    ...(existing.boundLorebookIds !== undefined && incoming.boundLorebookIds === undefined
      ? { boundLorebookIds: existing.boundLorebookIds }
      : {}),
  };
}

function normalizeSearchText(value: string) {
  return value.normalize('NFKC').toLowerCase();
}

export function indexCardLibrary<T extends CardLibraryEntry>(cards: readonly T[], activeId?: string | null) {
  return [...cards]
    .sort((a, b) => Number(b.id === activeId) - Number(a.id === activeId)
      || (b.importedAt ?? '').localeCompare(a.importedAt ?? ''))
    .map((card) => ({ card, searchText: normalizeSearchText([card.name, ...(Array.isArray(card.tags) ? card.tags : [])].join(' ')) }));
}

export function getCardLibraryPage<T extends CardLibraryEntry>(
  index: ReadonlyArray<{ card: T; searchText: string }>,
  query: string,
  requestedPage: number,
  favoriteIds?: ReadonlySet<string>,
) {
  const terms = normalizeSearchText(query).trim().split(/\s+/).filter(Boolean);
  const matches = favoriteIds || terms.length
    ? index.filter(({ card, searchText }) =>
        (!favoriteIds || favoriteIds.has(card.id)) && terms.every((term) => searchText.includes(term)),
      )
    : index;
  const pageCount = Math.max(1, Math.ceil(matches.length / CARD_LIBRARY_PAGE_SIZE));
  const page = Math.min(Math.max(requestedPage, 0), pageCount - 1);
  const start = page * CARD_LIBRARY_PAGE_SIZE;
  return {
    cards: matches.slice(start, start + CARD_LIBRARY_PAGE_SIZE).map(({ card }) => card),
    count: matches.length,
    firstId: matches[0]?.card.id,
    page,
    pageCount,
  };
}

export function batchCardAvatars(entries: ReadonlyArray<{ id: string; size: number }>): string[][] {
  const batches: string[][] = [];
  let batch: string[] = [];
  let size = 0;
  for (const entry of entries) {
    if (entry.size <= 0 || entry.size > CARD_AVATAR_RESPONSE_BUDGET) continue;
    if (size + entry.size > CARD_AVATAR_RESPONSE_BUDGET || batch.length >= CARD_LIBRARY_PAGE_SIZE) {
      batches.push(batch);
      batch = [];
      size = 0;
    }
    batch.push(entry.id);
    size += entry.size;
  }
  if (batch.length) batches.push(batch);
  return batches;
}

// Keep previously viewed covers within a hard memory budget. A ~100-card library
// with normal thumbnails fits, so flipping across it repeatedly does not re-fetch everything.
const AVATAR_CACHE_COUNT = CARD_LIBRARY_PAGE_SIZE * 10;
const AVATAR_CACHE_BUDGET = CARD_AVATAR_RESPONSE_BUDGET * 8;

export class CardAvatarCache {
  private readonly entries = new Map<string, string>();
  private chars = 0;

  get(id: string, size: number): string | undefined {
    const value = this.entries.get(id);
    if (!value || value.length !== size) return undefined;
    this.entries.delete(id);
    this.entries.set(id, value);
    return value;
  }

  set(id: string, value: string) {
    this.delete(id);
    if (value.length > AVATAR_CACHE_BUDGET) return;
    this.entries.set(id, value);
    this.chars += value.length;
    for (const oldest of this.entries.keys()) {
      if (this.chars <= AVATAR_CACHE_BUDGET && this.entries.size <= AVATAR_CACHE_COUNT) break;
      this.delete(oldest);
    }
  }

  retain(ids: ReadonlySet<string>) {
    for (const id of this.entries.keys()) if (!ids.has(id)) this.delete(id);
  }

  clear() {
    this.entries.clear();
    this.chars = 0;
  }

  private delete(id: string) {
    this.chars -= this.entries.get(id)?.length ?? 0;
    this.entries.delete(id);
  }
}
