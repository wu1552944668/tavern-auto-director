import type { CardFrontendPayload, HelperScriptItem } from './TavernFrontendHost';

export type HelperScriptCache = ReadonlyMap<string, { hash: string; text: string }>;

// Only keep text from one successful load, not iframe/runtime state. Limit retained
// UTF-16 code units and entry count even when a large imported library is active.
const MAX_SCRIPT_CHARS = 2 * 1024 * 1024;
const MAX_SCRIPT_ENTRIES = 128;

function restoreScripts(payload: CardFrontendPayload, cache: HelperScriptCache): CardFrontendPayload | null {
  const scripts: HelperScriptItem[] = [];
  for (const script of payload.helperScripts) {
    if (!script.omittedContent) {
      scripts.push(script);
      continue;
    }
    const saved = script.id ? cache.get(script.id) : undefined;
    if (!saved || saved.hash !== script.contentHash) return null;
    const { omittedContent: _, ...metadata } = script;
    scripts.push({ ...metadata, content: saved.text });
  }
  return { ...payload, helperScripts: scripts };
}

export async function loadFrontendWithScriptCache(
  fetch: (skipScriptHashes?: Record<string, string>) => Promise<CardFrontendPayload>,
  previous: HelperScriptCache,
): Promise<{ payload: CardFrontendPayload; cache: HelperScriptCache }> {
  const hashes = previous.size ? Object.fromEntries([...previous].map(([id, entry]) => [id, entry.hash])) : undefined;
  const response = await fetch(hashes);
  const payload = restoreScripts(response, previous) ??
    (hashes ? restoreScripts(await fetch(), new Map()) : null);
  if (!payload) throw new Error('助手脚本内容缺失');

  const cache = new Map<string, { hash: string; text: string }>();
  let totalChars = 0;
  for (const { id, contentHash, content } of payload.helperScripts) {
    if (!id || !contentHash || cache.size >= MAX_SCRIPT_ENTRIES || totalChars + content.length > MAX_SCRIPT_CHARS) continue;
    cache.set(id, { hash: contentHash, text: content });
    totalChars += content.length;
  }
  return { payload, cache };
}
