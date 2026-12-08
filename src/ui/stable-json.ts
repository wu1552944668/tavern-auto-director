function canonicalizeJsonValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalizeJsonValue);
  const record = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort()) {
    const entry = record[key];
    if (entry !== undefined) {
      sorted[key] = canonicalizeJsonValue(entry);
    }
  }
  return sorted;
}

/**
 * Key-order-independent JSON serialization for state equality checks.
 * MCP hosts written in Go (such as Antigravity's language_server) re-marshal
 * JSON objects with alphabetically sorted keys, whereas Zod schemas emit keys
 * in schema-declaration order. Comparing raw `JSON.stringify` outputs would
 * treat semantically identical objects as changed on every round-trip.
 */
export function stableStringify(value: unknown): string {
  return JSON.stringify(canonicalizeJsonValue(value));
}
