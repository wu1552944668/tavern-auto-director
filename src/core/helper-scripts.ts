import type { TavernHelperScriptButton } from './types.js';

export function normalizeScriptButtons(value: unknown): TavernHelperScriptButton[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (!entry || typeof entry !== 'object') return [];
    const name = String(entry.name ?? '');
    return name ? [{ name, visible: entry.visible !== false }] : [];
  });
}

/** Imported cards, presets and older saved scripts share a single iframe namespace. */
export function withHelperScriptIds<T extends { id?: string }>(scripts: T[]): Array<T & { id: string }> {
  const reserved = new Set(scripts.map((script) => script.id));
  const used = new Set<string>();
  return scripts.map((script, index) => {
    const base = script.id || `script-${index}`;
    let id = base;
    let suffix = 2;
    while (used.has(id) || (id !== script.id && reserved.has(id))) id = `${base}#${suffix++}`;
    used.add(id);
    return { ...script, id };
  });
}
