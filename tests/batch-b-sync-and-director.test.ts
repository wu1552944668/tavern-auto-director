import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  CURRENT_USER_INPUT_NOTICE,
  assembleSessionStart,
} from '../src/core/prompt-assembler.js';
import {
  stripInitVarBlocks,
  stripPromptOptionBlocks,
} from '../src/core/regex-engine.js';
import {
  buildStoryInput,
  choiceNumber,
  parseSceneSkipKind,
  withSceneSkipDirective,
  withSelectedAction,
} from '../src/core/story-input.js';
import {
  computeServedFloorsHash,
  evaluateLease,
  isLeaseOwnedByWindow,
  resolveLeasePolicy,
} from '../src/core/writer-lease.js';
import {
  applyDirectorSuccess,
  createDirectorState,
  formatDirectorLedgerDeltaText,
  formatDirectorLedgerText,
  parseDirectorOutput,
} from '../src/core/story-director.js';
import { buildPlotPlannerPrompt } from '../src/core/plot-planner.js';
import { buildAutoTurnMeta, createAutoRunState, formatAutoTurnPromptBlock } from '../src/core/auto-director.js';
import { TavernStorage } from '../src/core/storage.js';
import { StoryLogStore } from '../src/core/story-log.js';
import { handlePreInvocation } from '../src/agy/hook-pre-invocation.js';
import { buildTurnDelta } from '../src/agy/turn-delta.js';
import { handleTelegramCallbackQuery, tryHandleImSlashCommand } from '../src/agy/im-commands.js';
import {
  createDefaultConfig,
  createDefaultState,
  resolveImBridgeConfig,
  resolvePlotPlannerConfig,
  type AgentLease,
  type CharacterCard,
  type SessionRuntime,
  type StoryTurn,
} from '../src/core/types.js';

function makeCard(overrides: Partial<CharacterCard> = {}): CharacterCard {
  return {
    id: 'card-batch-b',
    name: '诗子',
    description: '温柔沉稳的书房执事。',
    personality: '细致敏锐',
    scenario: '雨夜暖墨书房',
    firstMessage: '外面下着细雨。',
    messageExample: '',
    systemPrompt: '',
    postHistoryInstructions: '',
    creatorNotes: '',
    tags: [],
    importedAt: new Date().toISOString(),
    ...overrides,
  };
}

function makeSession(overrides: Partial<SessionRuntime> = {}): SessionRuntime {
  return {
    conversationId: 'default',
    turnCount: 0,
    lastUserInputHash: '',
    injectedLorebookTurns: {},
    lastStateInjectedHash: '',
    lastPostHistoryTurn: 0,
    recentMessages: [],
    variables: {},
    statData: {},
    state: createDefaultState(),
    latestOptions: [],
    ...overrides,
  };
}

describe('Batch B: numeric choice expansion, prompt sanitization & root-window leases', () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('resolves numeric choices (2 / 选2 / 第二个) without matching prose numbers or mutating stored turns', () => {
    expect(choiceNumber('2')).toBe(2);
    expect(choiceNumber('选2')).toBe(2);
    expect(choiceNumber('第二个')).toBe(2);
    expect(choiceNumber('选择第3项')).toBe(3);
    expect(choiceNumber('我买第二个苹果')).toBeUndefined();

    const prevTurn: StoryTurn = {
      turnId: 't1',
      index: 1,
      narrative: '前方岔路。<wave_options>1. 前往秘境 2. 返回驿站</wave_options>',
      options: [
        { label: '1', category: '', text: '前往秘境' },
        { label: '2', category: '', text: '返回驿站' },
      ],
      createdAt: '',
    };
    expect(withSelectedAction('选2', prevTurn)).toBe('选2\n【已选行动】返回驿站');
    expect(withSelectedAction('我买第二个苹果', prevTurn)).toBe('我买第二个苹果');
    expect(withSelectedAction('选5', prevTurn)).toBe('选5');

    // Inline menu inside opening greeting when no structured options exist
    const opening = '开场岔路。<options>1. 推开木门\n2. 绕去后院</options>';
    expect(withSelectedAction('2', undefined, opening)).toBe('2\n【已选行动】绕去后院');
  });

  it('strips exact paired option & initvar tags while preserving hyphen/colon tags and applying attributed opening MVU', () => {
    const keep = '<actions-log>归还钥匙</actions-log><choices:history>出门</choices:history>';
    expect(stripPromptOptionBlocks(keep + '<actions type="a"><actions/>隐藏选项</actions>')).toBe(keep);
    expect(stripInitVarBlocks('正文前<initvar>{"gold":50}</initvar>正文后')).toBe('正文前正文后');

    const opening =
      '<initvar>{"gold":50}</initvar>书房烛火微晃。<update type="change">_.add("gold", 25);</update><wave_options>1. 喝茶 2. 看信</wave_options>';
    const bundle = assembleSessionStart({
      config: createDefaultConfig(),
      card: makeCard({ firstMessage: opening }),
      preset: null,
      lorebooks: [],
      session: makeSession(),
      currentUserInput: '2\n【已选行动】看信',
    });
    expect(bundle.statData.gold).toBe(75);
    expect(bundle.systemMessage).toContain('书房烛火微晃。');
    expect(bundle.systemMessage).not.toContain('<initvar>');
    expect(bundle.systemMessage).not.toContain('1. 喝茶');
    expect(bundle.systemMessage).toContain(CURRENT_USER_INPUT_NOTICE);
  });

  it('enforces root-window lease ownership and self-heals uncommitted zombie writer reuses', () => {
    const turns: StoryTurn[] = [{ turnId: 't1', index: 1, narrative: '第一楼', createdAt: '' }];
    const hash = computeServedFloorsHash(turns, 1);
    const lease: AgentLease = {
      role: 'writer',
      conversationId: 'sub-writer-a',
      rootConversationId: 'win-A',
      turnsServed: 1,
      contextTokens: 2000,
      storyKey: 'hero',
      contextSignature: 'sig-1',
      servedFloorsHash: hash,
      servedFloor: 1,
      spawnedAt: Date.now(),
      lastUsedAt: Date.now(),
    };

    expect(isLeaseOwnedByWindow(lease, 'win-A')).toBe(true);
    expect(isLeaseOwnedByWindow(lease, 'win-B')).toBe(false);

    const policy = resolveLeasePolicy(createDefaultConfig(), 'writer');
    expect(
      evaluateLease({
        lease,
        policy,
        storyKey: 'hero',
        contextSignature: 'sig-1',
        servedFloorsHash: hash,
        measuredContextTokens: 2000,
        rootConversationId: 'win-B',
        currentFloorCount: 1,
      }),
    ).toEqual({ usable: false, reason: 'different-root-window' });

    // Zombie reuse: pendingReuseTurnId is still set and floor count did NOT advance
    const zombieLease: AgentLease = {
      ...lease,
      pendingReuseTurnId: 'ticket-stuck',
      pendingReuseFloorCount: 1,
    };
    expect(
      evaluateLease({
        lease: zombieLease,
        policy,
        storyKey: 'hero',
        contextSignature: 'sig-1',
        servedFloorsHash: hash,
        measuredContextTokens: 2000,
        rootConversationId: 'win-A',
        currentFloorCount: 1,
      }),
    ).toEqual({ usable: false, reason: 'previous-reuse-uncommitted' });
  });

  it('dispatches fresh writer & delta with expanded numeric selection and bypasses stale dedup when transcript step advances', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-batchb-hook-'));
    tempDirs.push(dir);
    const storage = new TavernStorage(dir);
    const card = makeCard({ id: 'hero' });
    storage.saveCard(card);
    storage.saveConfig({ enabled: true, activeCardId: card.id, directorMode: true });
    const log = new StoryLogStore(dir);
    log.appendTurn(card.id, {
      userMessage: '出发',
      narrative: '走到了渡口。<wave_options>1. 登船过江 2. 留宿酒家</wave_options>',
      options: [
        { label: '1', category: '', text: '登船过江' },
        { label: '2', category: '', text: '留宿酒家' },
      ],
    });

    handlePreInvocation({ conversationId: 'win-1', lastUserInput: '/rp' }, storage);
    const transcriptPath = path.join(dir, 'transcript.jsonl');
    fs.writeFileSync(transcriptPath, JSON.stringify({ type: 'USER_INPUT', step_index: 1, content: '2' }) + '\n');

    const out1 = handlePreInvocation(
      { conversationId: 'win-1', lastUserInput: '2', invocationNum: 1, transcriptPath },
      storage,
    );
    expect(out1.injectSteps?.[0]?.systemMessage.systemMessage).toContain('Turn Router');
    expect(storage.getSession('win-1').lastUserInputForCommit).toBe('2');

    // Delta carries expanded action & notice while keeping raw userInput = '2'
    const delta = buildTurnDelta({
      storage,
      storyKey: card.id,
      sessionConversationId: 'win-1',
    });
    expect(delta?.text).toContain('【已选行动】留宿酒家');
    expect(delta?.text).not.toContain('登船过江');
    expect(delta?.text).toContain(CURRENT_USER_INPUT_NOTICE);

    // Same step_index = 1 -> deduplicated
    const dup = handlePreInvocation(
      { conversationId: 'win-1', lastUserInput: '2', invocationNum: 2, transcriptPath },
      storage,
    );
    expect(dup).toEqual({});

    // Advancing step_index = 2 with identical text '2' is treated as a real retry -> dispatches again!
    fs.appendFileSync(transcriptPath, JSON.stringify({ type: 'USER_INPUT', step_index: 2, content: '2' }) + '\n');
    const retry = handlePreInvocation(
      { conversationId: 'win-1', lastUserInput: '2', invocationNum: 1, transcriptPath },
      storage,
    );
    expect(retry.injectSteps?.[0]?.systemMessage.systemMessage).toContain('Turn Router');
  });
});

describe('Batch B: SillyTavern-Director 4 gems (forward!=twist, single-beat stop, skip small/large, per-floor directive)', () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    vi.unstubAllEnvs();
    for (const d of tempDirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('embeds forward!=forced-twist & Single-Beat Stopping Rule in planner/auto-director and parses 停笔点:', () => {
    const planner = buildPlotPlannerPrompt({
      config: resolvePlotPlannerConfig({ enabled: true }),
      userInput: '继续喝茶聊天',
      card: makeCard(),
      userName: 'Master',
      turns: [],
    });
    expect(planner.systemPrompt).toContain('推进 ≠ 强行');
    expect(planner.systemPrompt).toContain('Single-Beat Stopping Rule');
    expect(planner.systemPrompt).toContain('停笔点:');

    const parsed = parseDirectorOutput(
      [
        '<director>',
        '阶段: 继续中期',
        '长期目标: 守住书房秘密',
        '中期目标: 试探来客底细',
        '短期目标: 借品茶观察对方反应',
        '下一步: 诗子添茶并提起旧书签',
        '本轮推进: 两人围炉夜话，茶香氤氲中自然聊起书签来历',
        '停笔点: 停在诗子把书签推过桌面、抬眼等玩家接话的一瞬',
        '</director>',
      ].join('\n'),
      { enableChronicleRecall: false },
    );
    expect(parsed.ok).toBe(true);
    expect(parsed.directive).toContain('【本轮推进】两人围炉夜话');
    expect(parsed.directive).toContain('【单拍停笔点】停在诗子把书签推过桌面');

    const run = createAutoRunState({
      direction: '雨夜茶叙',
      defaultCharName: '诗子',
      startFloorIndex: 1,
    });
    const autoMeta = buildAutoTurnMeta({
      run,
      turnIndex: 1,
      focusRole: '诗子',
      isNarratorTurn: false,
    });
    const autoPrompt = formatAutoTurnPromptBlock(autoMeta);
    expect(autoPrompt).toContain('推进 ≠ 强行');
    expect(autoPrompt).toContain('Single-Beat Stopping Rule');
  });

  it('expands ⏩ 小跨幕 and ⏭️ 大跨幕 in prompts and wires Telegram /skip, /skipbig & inline skip buttons', async () => {
    expect(parseSceneSkipKind('⏩ 小跨幕：到晚饭后')).toEqual({ kind: 'small', note: '到晚饭后' });
    expect(parseSceneSkipKind('/skipbig 到三天后祭典前夜')).toEqual({ kind: 'large', note: '到三天后祭典前夜' });

    const smallExpanded = withSceneSkipDirective('⏩ 小跨幕：到晚饭后');
    expect(smallExpanded).toContain('【跨幕导演指令 · ⏩ 小跨幕 Skip Small】（玩家指定跨幕目标落点：到晚饭后）');
    expect(smallExpanded).toContain('Single-Beat Stopping Rule');

    const largeExpanded = withSceneSkipDirective('⏭️ 大跨幕');
    expect(largeExpanded).toContain('【跨幕导演指令 · ⏭️ 大跨幕 Skip Large】');
    expect(largeExpanded).toContain('蒙太奇过渡');

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-batchb-tgskip-'));
    tempDirs.push(dir);
    const storage = new TavernStorage(dir);
    const card = makeCard({ id: 'hero' });
    storage.saveCard(card);
    storage.saveConfig({
      enabled: true,
      activeCardId: card.id,
      imBridge: resolveImBridgeConfig({
        enabled: true,
        provider: 'telegram',
        telegram: { defaultChatId: '5753724907', allowedChatIds: ['5753724907'] },
      }),
    });
    storage.saveImSecrets({ telegramBotToken: '123456:TEST_TOKEN' });

    const built = buildStoryInput([], '⏩ 小跨幕', storage.getConfig(), card, card.id);
    expect(built.userInput).toContain('【跨幕导演指令 · ⏩ 小跨幕 Skip Small】');

    const fakeFetch = vi.fn(async () => new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 }));
    const inboundMsg = {
      id: 'm1',
      provider: 'telegram' as const,
      chatId: '5753724907',
      messageId: '101',
      text: '/skip 到放学后天台',
      receivedAt: Date.now(),
    };
    const handled = await tryHandleImSlashCommand(storage, inboundMsg, fakeFetch as unknown as typeof fetch);
    // Returns false after rewriting msg.text so Sidecar/Relay queues it as a real turn!
    expect(handled).toBe(false);
    expect(inboundMsg.text).toBe('⏩ 小跨幕：到放学后天台');

    let enqueuedCalls = 0;
    await handleTelegramCallbackQuery(
      storage,
      { id: 'cb1', chatId: '5753724907', messageId: '102', data: 'tg:skip:large' },
      fakeFetch as unknown as typeof fetch,
      { onEnqueued: () => { enqueuedCalls += 1; } },
    );
    expect(enqueuedCalls).toBe(1);
    expect(storage.getImRuntime().pendingQueue?.at(-1)?.text).toBe('⏭️ 大跨幕');
  });

  it('stamps per-floor directorDirective on commit, edits it via story_app_edit_turn_directive, and syncs active directive to writer ledger', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-batchb-directive-'));
    tempDirs.push(dir);
    vi.resetModules();
    vi.stubEnv('TAVERN_DATA_DIR', dir);
    vi.stubEnv('TAVERN_APP_HTML', path.resolve('src/ui/index.html'));

    const storage = new TavernStorage(dir);
    const card = makeCard({ id: 'hero' });
    storage.saveCard(card);
    storage.saveConfig({ enabled: true, activeCardId: card.id, directorMode: true });

    const dirState = applyDirectorSuccess(createDirectorState(0), {
      runFloor: 0,
      goals: { long: '长线', mid: '中线', short: '短线', next: '下一步' },
      directive: '【本轮推进】初始导演指令\n【单拍停笔点】停在递茶瞬间',
      interval: 5,
      adaptive: false,
      maxInterval: 60,
    });
    storage.saveStoryDirectorState('hero', dirState);
    expect(formatDirectorLedgerText(dirState)).toContain('当前生效导演指令:\n【本轮推进】初始导演指令');
    expect(
      formatDirectorLedgerDeltaText(dirState, { audience: 'writer', currentFloor: 0 }).text,
    ).toContain('当前生效导演指令:\n【本轮推进】初始导演指令');

    const { server } = await import('../src/agy/mcp-server.js');
    const client = new Client({ name: 'batchb-test', version: '1.0' });
    const [host, app] = InMemoryTransport.createLinkedPair();
    await server.connect(host);
    await client.connect(app);

    try {
      const sess = storage.getSession('default');
      sess.lastUserInputForCommit = '⏩ 小跨幕';
      storage.saveSession(sess);

      const commitRes = await client.callTool({
        name: 'story_commit_turn',
        arguments: {
          narrative: '跨过走廊后，诗子在茶桌前抬起眼眸，轻轻将白瓷茶盏推到你面前。',
          userMessage: '⏩ 小跨幕\n【跨幕导演指令 · ⏩ 小跨幕 Skip Small】被写手回显的展开文本',
        },
      });
      const sc1 = commitRes.structuredContent as Record<string, any>;
      // Preserves clean compact trigger on stored turn AND stamps directorDirective!
      expect(sc1.committedTurn.userMessage).toBe('⏩ 小跨幕');
      expect(sc1.committedTurn.directorDirective).toContain('【本轮推进】初始导演指令');

      // Hand-edit floor directive & apply to next turn
      const editRes = await client.callTool({
        name: 'story_app_call',
        arguments: {
          action: 'story_app_edit_turn_directive',
          params: {
            turnId: sc1.committedTurn.turnId,
            directive: '【本轮推进】玩家手改的新指令：聊起旧信封上的火漆印\n【单拍停笔点】停在拆信前',
            applyToNextTurn: true,
          },
        },
      });
      const boot = editRes.structuredContent as Record<string, any>;
      expect(boot.activeDirectorDirective).toContain('玩家手改的新指令');
      expect(boot.storyTurns[0].directorDirective).toContain('玩家手改的新指令');
      expect(storage.getStoryDirectorState('hero')?.directive).toContain('玩家手改的新指令');
    } finally {
      await client.close();
      await server.close();
    }
  });
});
