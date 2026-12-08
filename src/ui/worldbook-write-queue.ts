export interface WorldbookWriteBatch<TEntry = unknown> {
  bookName: string;
  entries: TEntry[];
  allowEmpty: boolean;
  cardId: string;
}

export interface WorldbookWriteQueue<TEntry = unknown> {
  enqueue: (batch: WorldbookWriteBatch<TEntry>) => void;
  flush: () => void;
  dispose: () => void;
}

/**
 * Serializes worldbook replace RPCs and coalesces rapid bursts (such as card
 * scripts updating dozens of entries inside a tight `for` loop) into a single
 * latest-state write per `(cardId, bookName)` key, preventing MCP concurrency
 * overload (`Too many concurrent tool calls`) and redundant disk rewrites.
 */
export function createWorldbookWriteQueue<TEntry>(
  persist: (batch: WorldbookWriteBatch<TEntry>) => Promise<void>,
  coalesceMs = 16,
): WorldbookWriteQueue<TEntry> {
  const pending = new Map<string, WorldbookWriteBatch<TEntry>>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let inFlight = false;
  let disposed = false;

  const drain = async () => {
    if (inFlight) return;
    inFlight = true;
    try {
      while (pending.size > 0) {
        const nextEntry = pending.entries().next().value as [string, WorldbookWriteBatch<TEntry>] | undefined;
        if (!nextEntry) break;
        const [key, batch] = nextEntry;
        pending.delete(key);
        try {
          await persist(batch);
        } catch {
          // Caller handles error reporting inside persist; never wedge the queue.
        }
      }
    } finally {
      inFlight = false;
      if (pending.size > 0 && !timer && !disposed) {
        void drain();
      }
    }
  };

  const enqueue = (batch: WorldbookWriteBatch<TEntry>) => {
    if (disposed) return;
    const key = `${batch.cardId}\0${batch.bookName}`;
    pending.set(key, batch);
    if (inFlight) return;
    if (!timer) {
      timer = setTimeout(() => {
        timer = null;
        void drain();
      }, coalesceMs);
    }
  };

  const flush = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (pending.size > 0 && !inFlight) {
      void drain();
    }
  };

  const dispose = () => {
    disposed = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (pending.size > 0 && !inFlight) {
      void drain();
    }
  };

  return { enqueue, flush, dispose };
}
