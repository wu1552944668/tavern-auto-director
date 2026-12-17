import type { PromptPaddingConfig } from './types.js';
import {
  BUILTIN_PADDING_CORPUS,
  type PaddingCorpusEntry,
} from './prompt-padding-corpus.js';

export { BUILTIN_PADDING_CORPUS, type PaddingCorpusEntry };

export const DEFAULT_PADDING_IGNORE_INSTRUCTION =
  '这里面全部是排版校准噪音内容，100% 忽略，不要在思考、正文或状态栏里引用任何物体和场景。';

export function createDefaultPromptPaddingConfig(): PromptPaddingConfig {
  return {
    enabled: false,
    mode: 'random',
    fixedEntryId: BUILTIN_PADDING_CORPUS[0]?.id ?? '',
    useBuiltInPool: true,
    customCorpusText: '',
    customIgnoreInstruction: '',
  };
}

export function resolvePromptPaddingConfig(
  partial?: Partial<PromptPaddingConfig>,
): PromptPaddingConfig {
  const def = createDefaultPromptPaddingConfig();
  if (!partial) return def;
  return {
    enabled: typeof partial.enabled === 'boolean' ? partial.enabled : def.enabled,
    mode: partial.mode === 'fixed' ? 'fixed' : 'random',
    fixedEntryId:
      typeof partial.fixedEntryId === 'string' ? partial.fixedEntryId.trim() : def.fixedEntryId,
    useBuiltInPool:
      typeof partial.useBuiltInPool === 'boolean' ? partial.useBuiltInPool : def.useBuiltInPool,
    customCorpusText:
      typeof partial.customCorpusText === 'string' ? partial.customCorpusText : def.customCorpusText,
    customIgnoreInstruction:
      typeof partial.customIgnoreInstruction === 'string'
        ? partial.customIgnoreInstruction
        : def.customIgnoreInstruction,
  };
}

/**
 * Parses user-supplied custom corpus entries separated by a standalone `---` line.
 */
export function parseCustomCorpusEntries(rawText: string): PaddingCorpusEntry[] {
  if (!rawText || !rawText.trim()) return [];
  const parts = rawText
    .replace(/\r\n/g, '\n')
    .split(/\n[ \t]*---[ \t]*\n/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return parts.map((content, idx) => ({
    id: `custom-${idx + 1}`,
    title: `自定义语料 #${idx + 1}`,
    content,
  }));
}

export function resolvePaddingPool(config: PromptPaddingConfig): PaddingCorpusEntry[] {
  const pool: PaddingCorpusEntry[] = [];
  if (config.useBuiltInPool) {
    pool.push(...BUILTIN_PADDING_CORPUS);
  }
  pool.push(...parseCustomCorpusEntries(config.customCorpusText));
  return pool;
}

export interface PromptPaddingResult {
  block: string;
  entry: PaddingCorpusEntry | null;
  poolSize: number;
  builtInCount: number;
}

/**
 * Randomly selects one entry from the active corpus pool and wraps it in an isolated
 * `<layout_calibration_noise>` tag with a hard ignore directive at the top.
 */
export function buildPromptPaddingBlock(
  partialConfig?: Partial<PromptPaddingConfig>,
  options?: { forceEnable?: boolean; randomIndex?: number },
): PromptPaddingResult {
  const config = resolvePromptPaddingConfig(partialConfig);
  const builtInCount = BUILTIN_PADDING_CORPUS.length;
  if (!config.enabled && !options?.forceEnable) {
    return { block: '', entry: null, poolSize: 0, builtInCount };
  }

  const pool = resolvePaddingPool(config);
  if (pool.length === 0) {
    return { block: '', entry: null, poolSize: 0, builtInCount };
  }

  let entry: PaddingCorpusEntry;
  if (config.mode === 'fixed') {
    entry =
      (config.fixedEntryId ? pool.find((item) => item.id === config.fixedEntryId) : undefined) ??
      pool[0];
  } else {
    const rawIdx =
      typeof options?.randomIndex === 'number' && Number.isFinite(options.randomIndex)
        ? Math.abs(Math.floor(options.randomIndex)) % pool.length
        : Math.floor(Math.random() * pool.length);
    entry = pool[rawIdx];
  }

  const instruction =
    config.customIgnoreInstruction?.trim() || DEFAULT_PADDING_IGNORE_INSTRUCTION;

  const block = [
    '<layout_calibration_noise ignore="true">',
    instruction,
    '---',
    entry.content,
    '</layout_calibration_noise>',
  ].join('\n');

  return {
    block,
    entry,
    poolSize: pool.length,
    builtInCount,
  };
}
