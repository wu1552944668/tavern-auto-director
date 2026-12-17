import { describe, expect, it } from 'vitest';
import {
  BUILTIN_SENSITIVE_WORDS,
  chineseWordToBopomofo,
  filterSensitiveWordsToBopomofo,
  pinyinSyllableToBopomofo,
} from '../src/core/bopomofo-filter.js';
import { assemblePreInvocation, assembleSessionStart } from '../src/core/prompt-assembler.js';
import {
  createDefaultConfig,
  createDefaultState,
  type CharacterCard,
  type Lorebook,
  type SessionRuntime,
} from '../src/core/types.js';

function makeCard(): CharacterCard {
  return {
    id: 'card-filter-test',
    name: '林晚',
    description: '她曾在高潮迭起的剧情中出场。',
    personality: '冷静克制',
    scenario: '深夜密室中的赤裸雕像',
    firstMessage: '她看着那尊裸露的雕像，低声说：“别碰。”',
    messageExample: '',
    systemPrompt: '',
    postHistoryInstructions: '',
    creatorNotes: '',
    tags: [],
    importedAt: new Date().toISOString(),
  };
}

function makeLorebook(): Lorebook {
  return {
    id: 'lb-filter-test',
    name: '测试世界书',
    scanDepth: 4,
    tokenBudget: 2048,
    recursiveScanning: false,
    maxRecursionSteps: 1,
    importedAt: new Date().toISOString(),
    entries: [
      {
        uid: 'e1',
        keys: ['高潮'],
        secondaryKeys: [],
        selective: false,
        selectiveLogic: 0,
        constant: false,
        content: '故事在这里进入高潮阶段。',
        comment: '剧情设定',
        enabled: true,
        order: 100,
        position: 'after_char',
      },
    ],
  };
}

function makeSession(): SessionRuntime {
  return {
    conversationId: 'conv-test',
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

describe('pinyinSyllableToBopomofo & chineseWordToBopomofo', () => {
  it('converts tones, whole syllables, j/q/x+u, n/l+v, and abbreviated finals accurately', () => {
    expect(pinyinSyllableToBopomofo('ce4')).toBe('ㄘㄜˋ');
    expect(pinyinSyllableToBopomofo('shi4')).toBe('ㄕˋ');
    expect(pinyinSyllableToBopomofo('zhi1')).toBe('ㄓ');
    expect(pinyinSyllableToBopomofo('ri4')).toBe('ㄖˋ');
    expect(pinyinSyllableToBopomofo('er2')).toBe('ㄦˊ');
    expect(pinyinSyllableToBopomofo('de0')).toBe('˙ㄉㄜ');
    expect(pinyinSyllableToBopomofo('de5')).toBe('˙ㄉㄜ');
    expect(pinyinSyllableToBopomofo('ju1')).toBe('ㄐㄩ');
    expect(pinyinSyllableToBopomofo('que4')).toBe('ㄑㄩㄝˋ');
    expect(pinyinSyllableToBopomofo('xuan3')).toBe('ㄒㄩㄢˇ');
    expect(pinyinSyllableToBopomofo('jun1')).toBe('ㄐㄩㄣ');
    expect(pinyinSyllableToBopomofo('nv3')).toBe('ㄋㄩˇ');
    expect(pinyinSyllableToBopomofo('lv4')).toBe('ㄌㄩˋ');
    expect(pinyinSyllableToBopomofo('liu2')).toBe('ㄌㄧㄡˊ');
    expect(pinyinSyllableToBopomofo('shui3')).toBe('ㄕㄨㄟˇ');
    expect(pinyinSyllableToBopomofo('lun2')).toBe('ㄌㄨㄣˊ');
    expect(pinyinSyllableToBopomofo('yuan2')).toBe('ㄩㄢˊ');
    expect(pinyinSyllableToBopomofo('yong3')).toBe('ㄩㄥˇ');
    expect(pinyinSyllableToBopomofo('weng1')).toBe('ㄨㄥ');

    // Mixed ASCII + CJK words must NOT mis-convert English words that happen to look like pinyin (e.g. "ai", "ma")
    expect(chineseWordToBopomofo('ai高潮')).toBe('ai ㄍㄠ ㄔㄠˊ');
    expect(chineseWordToBopomofo('ma裸露')).toBe('ma ㄌㄨㄛˇ ㄌㄨˋ');
  });

  it('keeps the built-in lexicon focused on explicit NSFW terms and converts every entry cleanly', () => {
    expect(BUILTIN_SENSITIVE_WORDS.some((w) => w.length === 1)).toBe(true);
    expect(BUILTIN_SENSITIVE_WORDS.some((w) => w.length === 2)).toBe(true);
    // General violence / mild words are intentionally excluded from the compact built-in list
    expect(BUILTIN_SENSITIVE_WORDS).not.toContain('血泊');
    expect(BUILTIN_SENSITIVE_WORDS).not.toContain('尸体');
    expect(BUILTIN_SENSITIVE_WORDS).not.toContain('酥胸');

    const validBopomofoPhrase = /^[\u3105-\u3129ˊˇˋ˙ ]+$/;
    for (const word of BUILTIN_SENSITIVE_WORDS) {
      const bopo = chineseWordToBopomofo(word);
      expect(bopo, `Built-in word "${word}" failed conversion -> "${bopo}"`).toMatch(
        validBopomofoPhrase,
      );
    }
  });
});

describe('filterSensitiveWordsToBopomofo', () => {
  it('prefers longest multi-char match over single-char match and honors custom overrides and whitelist', () => {
    const res = filterSensitiveWordsToBopomofo('裸露雕像与裸体画、以及自定义词。', {
      enabled: true,
      useBuiltInWords: true,
      customWordsText: '# custom override\n自定义词\n裸体=ㄌㄨㄛˇ ㄊㄧˇ',
      excludeWordsText: '',
      injectHint: true,
    });

    expect(res.text).toContain('ㄌㄨㄛˇ ㄊㄧˇ画');
    expect(res.text).not.toContain('裸');
    expect(res.text).not.toContain('自定义词');
    expect(res.matchedWords).toContain('裸体');
    expect(res.matchedWords).toContain('裸');
    expect(res.matchedWords).toContain('自定义词');

    // Exclude whitelist exempts single-char `裸` while keeping multi-char `高潮` filtered
    const exempt = filterSensitiveWordsToBopomofo('裸露的雕塑在高潮时亮起。', {
      enabled: true,
      useBuiltInWords: true,
      customWordsText: '',
      excludeWordsText: '裸',
      injectHint: true,
    });
    expect(exempt.text).toContain('裸露');
    expect(exempt.text).not.toContain('高潮');
  });

  it('preserves <update> MVU blocks, <style>/<script>, and HTML/XML tags untouched', () => {
    const input = [
      '<div class="card">这段剧情迎来了高潮，雕像裸露在外。</div>',
      '<update>',
      "_.set('高潮进度', 80);",
      "_.add('裸露度', 10);",
      '</update>',
      '<StatusPlaceHolderImpl/>',
    ].join('\n');

    const res = filterSensitiveWordsToBopomofo(input, {
      enabled: true,
      useBuiltInWords: true,
      customWordsText: '',
      excludeWordsText: '',
      injectHint: true,
    });

    expect(res.text).toContain('<div class="card">');
    expect(res.text).toContain("_.set('高潮进度', 80);");
    expect(res.text).toContain("_.add('裸露度', 10);");
    expect(res.text).toContain('<StatusPlaceHolderImpl/>');
    expect(res.text).not.toContain('迎来了高潮');
    expect(res.text).not.toContain('雕像裸露');
  });
});

describe('prompt-assembler integration', () => {
  it('filters the entire assembled SessionStart prompt while preserving lorebook keyword triggers and delivery protocol', () => {
    const config = createDefaultConfig();
    config.sensitiveWordFilter = {
      enabled: true,
      useBuiltInWords: true,
      customWordsText: '密室',
      excludeWordsText: '',
      injectHint: true,
    };

    const bundle = assembleSessionStart({
      config,
      card: makeCard(),
      preset: null,
      lorebooks: [makeLorebook()],
      session: makeSession(),
      resumedStoryBlock: '### Turn 1 (User)\n刚才剧情到了高潮。\n### Turn 1 (林晚)\n房间里一片狼藉。',
      recentTurnTexts: ['刚才剧情到了高潮。'],
      currentUserInput: '把高潮部分和密室线索收好。',
    });

    // Lorebook keyword '高潮' must still trigger before filtering!
    expect(bundle.triggeredLorebookKeys).toContain('lb-filter-test:e1');

    // All built-in and custom terms across card, lorebook, opening, history, and current user input are converted
    expect(bundle.systemMessage).not.toContain('高潮');
    expect(bundle.systemMessage).not.toContain('裸');
    expect(bundle.systemMessage).not.toContain('密室');

    // Reading hint & delivery protocol remain intact
    expect(bundle.systemMessage).toContain('[Bopomofo Reading Note]');
    expect(bundle.systemMessage).toContain('[Story Panel Delivery]');
    expect(bundle.systemMessage).toContain('story_commit_turn');
  });

  it('filters assembled PreInvocation prompt when enabled and leaves untouched when disabled', () => {
    const config = createDefaultConfig();
    config.sensitiveWordFilter = {
      enabled: true,
      useBuiltInWords: true,
      customWordsText: '',
      excludeWordsText: '',
      injectHint: true,
    };

    const pre = assemblePreInvocation({
      config,
      card: makeCard(),
      preset: null,
      lorebooks: [makeLorebook()],
      session: makeSession(),
      recentMessages: ['剧情迎来高潮'],
    });

    expect(pre.triggeredLorebookKeys).toContain('lb-filter-test:e1');
    expect(pre.systemMessage).not.toContain('高潮');
    expect(pre.systemMessage).toContain('[Bopomofo Reading Note]');

    // When disabled, original text passes through untouched
    config.sensitiveWordFilter.enabled = false;
    const preDisabled = assemblePreInvocation({
      config,
      card: makeCard(),
      preset: null,
      lorebooks: [makeLorebook()],
      session: makeSession(),
      recentMessages: ['剧情迎来高潮'],
    });
    expect(preDisabled.systemMessage).toContain('故事在这里进入高潮阶段');
    expect(preDisabled.systemMessage).not.toContain('[Bopomofo Reading Note]');
  });
});
