import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { batchCardAvatars, getCardLibraryPage, indexCardLibrary, parseCardLibraryPageInput, CardAvatarCache, type CardLibraryEntry } from '../core/card-library';

interface LibraryCard extends CardLibraryEntry {
  avatarDataUrl?: string;
  avatarSize?: number;
  scenario: string;
  hasEmbeddedLorebook: boolean;
  embeddedLorebookCount: number;
}

interface Props {
  cards: readonly LibraryCard[];
  activeId?: string | null;
  avatarRefresh: number;
  activateDisabled: boolean;
  deleteDisabled: boolean;
  replaceDisabled?: boolean;
  onSelect: (id: string | null) => void;
  onDelete: (id: string) => void;
  onReplace?: (id: string, name: string, file: File) => void;
  requestFavorites: (change?: { id: string; favorite: boolean }, signal?: AbortSignal) => Promise<string[]>;
  loadAvatars: (ids: string[], signal: AbortSignal) => Promise<Array<{ id: string; dataUrl: string }>>;
}

export function CharacterCardLibrary({ cards, activeId, avatarRefresh, activateDisabled, deleteDisabled, replaceDisabled, onSelect, onDelete, onReplace, loadAvatars, requestFavorites }: Props) {
  const [input, setInput] = useState('');
  const [query, setQuery] = useState('');
  const [pendingReplaceId, setPendingReplaceId] = useState<string | null>(null);
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);
  const [favoriteIds, setFavoriteIds] = useState<ReadonlySet<string> | null>(null);
  const [onlyFavorites, setOnlyFavorites] = useState(false);
  const [favoriteBusy, setFavoriteBusy] = useState(false);
  const [favoriteError, setFavoriteError] = useState<'read' | 'write' | null>(null);
  const [favoriteRetry, setFavoriteRetry] = useState(0);
  const favoriteWriting = useRef(false);
  const favoriteSequence = useRef(0);
  const previousActive = useRef(activeId);
  const [requestedPage, setRequestedPage] = useState(0);
  const [pageInput, setPageInput] = useState('1');
  const [avatars, setAvatars] = useState<ReadonlyMap<string, string>>(() => new Map());
  const avatarCache = useRef(new CardAvatarCache());
  const refreshedAt = useRef(avatarRefresh);
  const previousQuery = useRef(query);
  const isComposing = useRef(false);
  const search = useRef<HTMLInputElement>(null);
  const libraryRef = useRef<HTMLElement>(null);
  const searchId = useId();
  const index = useMemo(() => indexCardLibrary(cards, activeId), [cards, activeId]);
  const favoriteCount = useMemo(
    () => cards.reduce((count, card) => count + (favoriteIds?.has(card.id) ? 1 : 0), 0),
    [cards, favoriteIds],
  );
  const { cards: visibleCards, count, page, pageCount, firstId } = useMemo(
    () => getCardLibraryPage(index, query, requestedPage, onlyFavorites ? favoriteIds ?? undefined : undefined),
    [index, query, requestedPage, onlyFavorites, favoriteIds],
  );
  const hasCards = cards.length > 0;

  useEffect(() => {
    if (!hasCards || favoriteWriting.current) return;
    const controller = new AbortController();
    let settled = false;
    const seq = ++favoriteSequence.current;
    void requestFavorites(undefined, controller.signal).then((ids) => {
      if (!controller.signal.aborted && seq === favoriteSequence.current) {
        setFavoriteIds(new Set(ids));
        setFavoriteError(null);
      }
    }).catch(() => {
      if (!controller.signal.aborted && seq === favoriteSequence.current) setFavoriteError('read');
    }).finally(() => {
      settled = true;
    });
    return () => { if (!settled) controller.abort(); };
  }, [hasCards, avatarRefresh, favoriteRetry, requestFavorites]);

  // Activating on a later page moves the card to page one. Keep the current
  // page if a change from elsewhere is not in the current search/filter.
  useEffect(() => {
    const changed = previousActive.current !== activeId;
    previousActive.current = activeId;
    if (changed && activeId && activeId === firstId) setRequestedPage(0);
  }, [activeId, firstId]);

  // Survives unrelated app refreshes; only reruns when the visible subset changes.
  const avatarKey = JSON.stringify(visibleCards
    .filter((card) => !card.avatarDataUrl && Boolean(card.avatarSize))
    .map((card) => ({ id: card.id, size: card.avatarSize! })));

  // Removing the last row on a page must not strand the user on an empty page.
  useEffect(() => {
    if (page !== requestedPage) setRequestedPage(page);
  }, [page, requestedPage]);

  useEffect(() => {
    setPageInput(String(page + 1));
  }, [page]);

  useEffect(() => {
    const idSet = new Set(cards.map(({ id }) => id));
    avatarCache.current.retain(idSet);
    setPendingReplaceId((cur) => (cur && idSet.has(cur) ? cur : null));
    setPendingDeleteId((cur) => (cur && idSet.has(cur) ? cur : null));
  }, [cards]);

  useEffect(() => {
    const cache = avatarCache.current;
    if (refreshedAt.current !== avatarRefresh) {
      refreshedAt.current = avatarRefresh;
      cache.clear();
    }

    const entries = JSON.parse(avatarKey) as Array<{ id: string; size: number }>;
    const ready = new Map<string, string>();
    const missing = entries.filter(({ id, size }) => {
      const dataUrl = cache.get(id, size);
      if (dataUrl) ready.set(id, dataUrl);
      return !dataUrl;
    });
    setAvatars(ready);
    const batches = batchCardAvatars(missing);
    const debounceMs = previousQuery.current === query ? 0 : 120;
    previousQuery.current = query;
    if (!batches.length) return;

    let disposed = false;
    let inFlight: AbortController | undefined;
    const timer = window.setTimeout(async () => {
      for (const batch of batches) {
        if (disposed) return;
        const controller = new AbortController();
        inFlight = controller;
        try {
          const result = await loadAvatars(batch, controller.signal);
          if (disposed) return;
          const wanted = new Set(batch);
          const received = result.filter(({ id }) => wanted.has(id));
          for (const { id, dataUrl } of received) cache.set(id, dataUrl);
          if (received.length) {
            setAvatars((prev) => {
              const next = new Map(prev);
              for (const { id, dataUrl } of received) next.set(id, dataUrl);
              return next;
            });
          }
        } catch {
          // Cards remain usable; revisiting the page or refreshing can retry covers.
        } finally {
          inFlight = undefined;
        }
      }
    }, debounceMs);
    return () => {
      disposed = true;
      window.clearTimeout(timer);
      inFlight?.abort();
    };
  }, [avatarKey, avatarRefresh, loadAvatars, query]);

  function applySearch(value: string) {
    setQuery(value);
    setRequestedPage(0);
    setPendingDeleteId(null);
  }

  function setFavoriteFilter(next: boolean) {
    setOnlyFavorites(next);
    setRequestedPage(0);
  }

  function goToPage(nextPage: number, fromBottom: boolean) {
    setRequestedPage(nextPage);
    setPageInput(String(nextPage + 1));
    if (fromBottom) libraryRef.current?.scrollIntoView({ block: 'nearest' });
  }

  function commitPageJump(fromBottom: boolean) {
    const parsed = parseCardLibraryPageInput(pageInput, pageCount);
    if (parsed === null) {
      setPageInput(String(page + 1));
      return;
    }
    goToPage(parsed, fromBottom);
  }

  function renderPagination(position: 'top' | 'bottom') {
    const fromBottom = position === 'bottom';
    return (
      <nav aria-label={fromBottom ? '角色卡底部分页' : '角色卡分页'}>
        <button type="button" className="btn" disabled={page === 0} onClick={() => goToPage(page - 1, fromBottom)}>上一页</button>
        <form
          className="character-library-jump"
          onSubmit={(e) => {
            e.preventDefault();
            commitPageJump(fromBottom);
          }}
        >
          <span className="muted">第</span>
          <input
            type="text"
            inputMode="numeric"
            className="input character-library-page-input"
            value={pageInput}
            aria-label={fromBottom ? '底部跳转页码' : '跳转页码'}
            onFocus={(e) => e.currentTarget.select()}
            onChange={(e) => setPageInput(e.currentTarget.value)}
          />
          <span className="muted" aria-live="polite">/ {pageCount} 页</span>
          <button type="submit" className="btn">跳转</button>
        </form>
        <button type="button" className="btn" disabled={page + 1 === pageCount} onClick={() => goToPage(page + 1, fromBottom)}>下一页</button>
      </nav>
    );
  }

  async function toggleFavorite(id: string) {
    if (favoriteWriting.current || !favoriteIds) return;
    favoriteWriting.current = true;
    favoriteSequence.current++;
    setFavoriteBusy(true);
    setFavoriteError(null);
    try {
      setFavoriteIds(new Set(await requestFavorites({ id, favorite: !favoriteIds.has(id) })));
    } catch {
      setFavoriteError('write');
    } finally {
      favoriteWriting.current = false;
      setFavoriteBusy(false);
    }
  }

  if (!cards.length) return <div className="muted">暂未导入角色卡，点击右上角导入标准 PNG/JSON 角色卡。</div>;

  return (
    <section ref={libraryRef} className="character-library" aria-label="角色卡列表">
      <div className="character-library-search" role="search">
        <label htmlFor={searchId}>搜索角色卡</label>
        <div className="character-library-input">
          <input id={searchId} ref={search} type="search" className="input" value={input}
            placeholder="输入角色名或标签" autoComplete="off"
            onCompositionStart={() => { isComposing.current = true; }}
            onCompositionEnd={(e) => {
              isComposing.current = false;
              setInput(e.currentTarget.value);
              applySearch(e.currentTarget.value);
            }}
            onChange={(e) => {
              const value = e.currentTarget.value;
              setInput(value);
              if (!isComposing.current) applySearch(value);
            }}
          />
          {input && (
            <button type="button" className="btn" onClick={() => {
              isComposing.current = false;
              setInput('');
              applySearch('');
              search.current?.focus();
            }}>清除</button>
          )}
        </div>
      </div>

      <div className="character-library-tabs" role="group" aria-label="角色卡收藏筛选">
        <button type="button" className="btn" aria-pressed={!onlyFavorites} onClick={() => setFavoriteFilter(false)}>全部</button>
        <button type="button" className="btn" disabled={favoriteIds === null} aria-pressed={onlyFavorites}
          onClick={() => setFavoriteFilter(true)}>收藏{favoriteIds && ` · ${favoriteCount}`}</button>
      </div>
      {favoriteError && (
        <div className="character-library-favorite-error" role="status">
          <span className="muted">{favoriteError === 'read' ? '没能读取收藏。' : '收藏没保存，再点一次星标。'}</span>
          {favoriteError === 'read' && <button type="button" className="btn" onClick={() => setFavoriteRetry((n) => n + 1)}>重试</button>}
        </div>
      )}

      <div className="character-library-nav">
        <span className="muted" role="status">
          {query.trim() ? `找到 ${count} / ${onlyFavorites ? favoriteCount : cards.length} 张`
            : onlyFavorites ? `已收藏 ${favoriteCount} 张` : `共 ${cards.length} 张`}
        </span>
        {pageCount > 1 && renderPagination('top')}
      </div>

      {count ? (
        <>
          <ul className="character-library-list">
            {visibleCards.map((card) => {
              const isActive = activeId === card.id;
              const isFavorite = favoriteIds?.has(card.id) ?? false;
              const avatar = card.avatarDataUrl ?? avatars.get(card.id);
              return (
                <li key={card.id} className="character-library-card" aria-current={isActive || undefined}>
                  <div className="character-library-cover" aria-hidden="true">
                    <span>{Array.from(card.name.trim())[0] || '·'}</span>
                    {avatar && <img className="avatar" src={avatar} alt="" decoding="async" />}
                  </div>
                  <div className="character-library-info">
                    <strong title={card.name}>{card.name}</strong>
                    {card.scenario && <div className="muted character-library-scenario" title={card.scenario}>情境：{card.scenario}</div>}
                    <div className="muted">
                      {card.hasEmbeddedLorebook ? `内嵌世界书 ${card.embeddedLorebookCount} 条` : '无内嵌世界书'}
                    </div>
                  </div>
                  <div className="character-library-actions">
                    <button type="button" className="btn character-library-star"
                      disabled={favoriteBusy || favoriteIds === null} aria-pressed={isFavorite}
                      aria-label={`${isFavorite ? '取消收藏' : '收藏'} ${card.name}`}
                      title={isFavorite ? '取消收藏' : '收藏角色卡'} onClick={() => void toggleFavorite(card.id)}>
                      {isFavorite ? '★' : '☆'}
                    </button>
                    <button type="button" className={`btn ${isActive ? 'btn-primary' : ''}`}
                      disabled={activateDisabled} aria-pressed={isActive} onClick={() => onSelect(isActive ? null : card.id)}>
                      {isActive ? '已激活' : '激活'}
                    </button>
                    {onReplace && (
                      <button type="button" className="btn"
                        disabled={Boolean(replaceDisabled) || favoriteBusy}
                        aria-expanded={pendingReplaceId === card.id}
                        aria-label={`更新 ${card.name}`}
                        title="用新版角色卡覆盖此卡（保留所有聊天记录与存档）"
                        onClick={() => {
                          setPendingDeleteId(null);
                          setPendingReplaceId((cur) => (cur === card.id ? null : card.id));
                        }}>
                        更新
                      </button>
                    )}
                    <button type="button" className="btn btn-danger" disabled={deleteDisabled || favoriteBusy}
                      aria-label={`删除 ${card.name}`} aria-expanded={pendingDeleteId === card.id}
                      onClick={() => {
                        setPendingReplaceId(null);
                        setPendingDeleteId((cur) => (cur === card.id ? null : card.id));
                      }}>删</button>
                  </div>
                  {onReplace && pendingReplaceId === card.id && (
                    <div className="character-library-replace-confirm" role="region" aria-label={`确认更新 ${card.name}`}>
                      <span className="muted">
                        用新版 .png / .json 覆盖此卡的设定、内嵌世界书、正则与脚本；<strong>所有聊天记录、存档与收藏会完整保留</strong>（.json 保留原头像）。
                      </span>
                      <div className="character-library-replace-actions">
                        <label className="btn btn-primary" style={{ cursor: replaceDisabled ? 'not-allowed' : 'pointer' }}>
                          选择新卡文件
                          <input
                            type="file"
                            accept=".png,.json"
                            hidden
                            disabled={Boolean(replaceDisabled)}
                            onChange={(e) => {
                              const file = e.currentTarget.files?.[0];
                              e.currentTarget.value = '';
                              if (!file) return;
                              setPendingReplaceId(null);
                              onReplace(card.id, card.name, file);
                            }}
                          />
                        </label>
                        <button type="button" className="btn" onClick={() => setPendingReplaceId(null)}>取消</button>
                      </div>
                    </div>
                  )}
                  {pendingDeleteId === card.id && (
                    <div className="character-library-replace-confirm" role="region" aria-label={`确认删除 ${card.name}`}>
                      <span>
                        确定删除角色卡「<strong>{card.name}</strong>」吗？此操作<strong>不可恢复</strong>。
                      </span>
                      <span className="muted">
                        除角色卡本体外，将级联删除该卡的<strong>全部聊天记录与所有存档槽</strong>、聊天/分析世界书、剧情状态、剧情导演与分析器状态、结构化数据库，并清除收藏、活跃槽位绑定及未完成的分析任务。
                      </span>
                      <div className="character-library-replace-actions">
                        <button type="button" className="btn btn-danger"
                          disabled={deleteDisabled || favoriteBusy}
                          aria-label={`确认删除 ${card.name}`}
                          onClick={() => {
                            setPendingDeleteId(null);
                            onDelete(card.id);
                          }}>确认删除（含全部存档）</button>
                        <button type="button" className="btn" disabled={deleteDisabled}
                          onClick={() => setPendingDeleteId(null)}>取消</button>
                      </div>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
          {pageCount > 1 && (
            <div className="character-library-nav character-library-nav-bottom">
              {renderPagination('bottom')}
            </div>
          )}
        </>
      ) : (
        <div className="muted character-library-empty">
          {onlyFavorites && !query.trim() ? '还没有收藏的角色卡，回到「全部」点 ☆ 收藏。' : '没有匹配的角色卡，试试其他角色名或标签。'}
        </div>
      )}
    </section>
  );
}
