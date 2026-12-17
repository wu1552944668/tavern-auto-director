import { describe, expect, it } from 'vitest';
import {
  BUILTIN_PADDING_CORPUS,
  DEFAULT_PADDING_IGNORE_INSTRUCTION,
  buildPromptPaddingBlock,
  parseCustomCorpusEntries,
} from '../src/core/prompt-padding.js';
import { assembleSessionStart } from '../src/core/prompt-assembler.js';
import {
  createDefaultConfig,
  createDefaultState,
  type CharacterCard,
  type SessionRuntime,
} from '../src/core/types.js';

function makeCard(): CharacterCard {
  return {
    id: 'card-padding-test',
    name: '苏明',
    description: '一位安静的钟表匠。',
    personality: '温和守时',
    scenario: '雨夜钟表店',
    firstMessage: '挂钟刚刚敲响九下。',
    messageExample: '',
    systemPrompt: '',
    postHistoryInstructions: '',
    creatorNotes: '',
    tags: [],
    importedAt: new Date().toISOString(),
  };
}

function makeSession(): SessionRuntime {
  return {
    conversationId: 'conv-padding',
    turnCount: 0,
    variables: {},
    statData: {},
    state: createDefaultState(),
    injectedLorebookTurns: {},
    lastPostHistoryTurn: 0,
    lastStateInjectedHash: '',
    latestOptions: [],
    recentMessages: [],
  };
}

describe('prompt-padding corpus & builder', () => {
  it('loads all 8 built-in corpus files cleanly without replacement characters', () => {
    expect(BUILTIN_PADDING_CORPUS.length).toBe(8);
    for (const entry of BUILTIN_PADDING_CORPUS) {
      expect(entry.title.length).toBeGreaterThan(0);
      expect(entry.content.length).toBeGreaterThan(1000);
      expect(entry.content).not.toContain('\uFFFD');
    }
  });

  it('parses custom entries separated by --- and wraps selected entry with isolation tag and directive', () => {
    const custom = parseCustomCorpusEntries('第一篇内容\n---\n第二篇内容\n  ---  \n第三篇内容');
    expect(custom).toHaveLength(3);
    expect(custom[1].content).toBe('第二篇内容');

    const res = buildPromptPaddingBlock(
      {
        enabled: true,
        useBuiltInPool: false,
        customCorpusText: '自定义校准段A\n---\n自定义校准段B',
        customIgnoreInstruction: '',
      },
      { randomIndex: 1 },
    );

    expect(res.poolSize).toBe(2);
    expect(res.block.startsWith('<layout_calibration_noise ignore="true">\n')).toBe(true);
    expect(res.block).toContain(DEFAULT_PADDING_IGNORE_INSTRUCTION);
    expect(res.block).toContain('自定义校准段B');
    expect(res.block.endsWith('</layout_calibration_noise>')).toBe(true);
  });

  it('pins a deterministic entry in fixed mode for KV-Cache prefix stability and falls back gracefully', () => {
    const fixedA = buildPromptPaddingBlock({
      enabled: true,
      mode: 'fixed',
      fixedEntryId: 'builtin-4',
      useBuiltInPool: true,
      customCorpusText: '自定义固定篇',
      customIgnoreInstruction: '',
    });
    const fixedB = buildPromptPaddingBlock({
      enabled: true,
      mode: 'fixed',
      fixedEntryId: 'builtin-4',
      useBuiltInPool: true,
      customCorpusText: '自定义固定篇',
      customIgnoreInstruction: '',
    });
    expect(fixedA.entry?.id).toBe('builtin-4');
    expect(fixedA.block).toBe(fixedB.block);

    const fixedCustom = buildPromptPaddingBlock({
      enabled: true,
      mode: 'fixed',
      fixedEntryId: 'custom-1',
      useBuiltInPool: true,
      customCorpusText: '自定义固定篇',
      customIgnoreInstruction: '',
    });
    expect(fixedCustom.entry?.id).toBe('custom-1');
    expect(fixedCustom.block).toContain('自定义固定篇');

    const fallback = buildPromptPaddingBlock({
      enabled: true,
      mode: 'fixed',
      fixedEntryId: 'non-existent-id',
      useBuiltInPool: false,
      customCorpusText: '兜底篇目',
      customIgnoreInstruction: '',
    });
    expect(fallback.entry?.id).toBe('custom-1');
    expect(fallback.block).toContain('兜底篇目');
  });
});

describe('assembleSessionStart prompt prefix padding integration', () => {
  it('prepends the isolated noise block at the very beginning of systemMessage when enabled, and omits it when disabled', () => {
    const config = createDefaultConfig();
    config.promptPadding = {
      enabled: true,
      useBuiltInPool: true,
      customCorpusText: '',
      customIgnoreInstruction: '',
    };

    const enabledBundle = assembleSessionStart({
      config,
      card: makeCard(),
      preset: null,
      lorebooks: [],
      session: makeSession(),
      currentUserInput: '我推开了钟表店的门。',
    });

    expect(enabledBundle.systemMessage.startsWith('<layout_calibration_noise ignore="true">')).toBe(true);
    expect(enabledBundle.systemMessage).toContain(DEFAULT_PADDING_IGNORE_INSTRUCTION);
    expect(enabledBundle.systemMessage).toContain('</layout_calibration_noise>');
    expect(enabledBundle.systemMessage).toContain('[Character: 苏明]');
    expect(enabledBundle.systemMessage).toContain('我推开了钟表店的门。');

    // Noise block strictly precedes all character/prompt sections
    const noiseEndIdx = enabledBundle.systemMessage.indexOf('</layout_calibration_noise>');
    const charIdx = enabledBundle.systemMessage.indexOf('[Character: 苏明]');
    expect(noiseEndIdx).toBeGreaterThan(0);
    expect(noiseEndIdx).toBeLessThan(charIdx);

    // Disabled -> zero injection
    config.promptPadding.enabled = false;
    const disabledBundle = assembleSessionStart({
      config,
      card: makeCard(),
      preset: null,
      lorebooks: [],
      session: makeSession(),
      currentUserInput: '我推开了钟表店的门。',
    });
    expect(disabledBundle.systemMessage).not.toContain('<layout_calibration_noise');
  });
});
