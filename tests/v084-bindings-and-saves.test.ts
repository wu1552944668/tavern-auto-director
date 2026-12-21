import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { TavernStorage, resolveDataDir } from '../src/core/storage.js';
import {
  StoryLogStore,
  exportSlotAsBundle,
  exportSlotAsMarkdown,
  exportSlotAsSillyTavernJsonl,
  parseImportedSlot,
  resolveStoryKey,
} from '../src/core/story-log.js';
import { handlePreInvocation } from '../src/agy/hook-pre-invocation.js';
import { handleSessionStart } from '../src/agy/hook-session-start.js';
import type { CharacterCard, Lorebook } from '../src/core/types.js';

const tempDirs: string[] = [];

function createTempStorage(): TavernStorage {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-v084-'));
  tempDirs.push(dir);
  return new TavernStorage(dir);
}

function makeCard(id: string, name: string, extra?: Partial<CharacterCard>): CharacterCard {
  return {
    id,
    name,
    description: `${name} 的人物设定`,
    personality: '生动自然',
    scenario: `${name} 的专属场景`,
    firstMessage: `你好，我是${name}。`,
    messageExample: '',
    systemPrompt: '',
    postHistoryInstructions: '',
    creatorNotes: '',
    tags: [],
    importedAt: new Date().toISOString(),
    ...extra,
  };
}

function makeBook(id: string, name: string, content: string): Lorebook {
  return {
    id,
    name,
    scanDepth: 4,
    tokenBudget: 2048,
    recursiveScanning: false,
    maxRecursionSteps: 2,
    importedAt: new Date().toISOString(),
    entries: [
      {
        uid: '1',
        comment: name,
        keys: [],
        secondaryKeys: [],
        selective: false,
        selectiveLogic: 0,
        constant: true,
        enabled: true,
        order: 10,
        position: 'before_char',
        depth: 4,
        content,
      },
    ],
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('v0.8.4 Multi-Window Bindings, Card Lorebook Lock & Save Import/Export', () => {
  it('isolates per-window card & slot bindings across two concurrent RP windows', () => {
    const storage = createTempStorage();
    const cardA = makeCard('card-a', '角色甲');
    const cardB = makeCard('card-b', '角色乙');
    storage.saveCard(cardA);
    storage.saveCard(cardB);
    storage.saveConfig({ enabled: true, directorMode: true, activeCardId: 'card-a', plotPlanner: { enabled: false } as any });

    const storyLog = new StoryLogStore(storage.rootDir);
    const slotB = storyLog.createSlot('card-b');
    storyLog.appendTurn(resolveStoryKey('card-a', 'default'), {
      userMessage: '甲线行动',
      narrative: '甲线剧情第一楼',
    });
    storyLog.appendTurn(slotB.storyKey, {
      userMessage: '乙线行动',
      narrative: '乙线剧情第一楼',
    });

    // Window A binds via /rp while global activeCardId is card-a
    handlePreInvocation({ conversationId: 'win-A', lastUserInput: '/rp' }, storage);
    // Global switches to card-b and Window B binds to card-b + slotB
    storage.saveConfig({ activeCardId: 'card-b' });
    storage.setWindowBinding('win-B', { cardId: 'card-b', slotId: slotB.slotId });
    handlePreInvocation({ conversationId: 'win-B', lastUserInput: '/rp' }, storage);

    const ctxA = storage.resolveActiveContext('win-A');
    const ctxB = storage.resolveActiveContext('win-B');
    expect(ctxA.cardId).toBe('card-a');
    expect(ctxA.slotId).toBe('default');
    expect(ctxB.cardId).toBe('card-b');
    expect(ctxB.slotId).toBe(slotB.slotId);

    // Director dispatch from Window A still loads card-a's story even though global activeCardId is card-b!
    const dirA = handlePreInvocation({ conversationId: 'win-A', lastUserInput: '继续甲线' }, storage);
    const routerMsgA = dirA.injectSteps?.[0].systemMessage.systemMessage ?? '';
    const promptMatchA = /Prompt="([^"]+)"/.exec(routerMsgA);
    expect(promptMatchA?.[1]).toMatch(/\[turn:[a-f0-9]{8}\]/);

    // SessionStart in Director Mode is a no-op; writer claims its exact ticket on PreInvocation #1
    expect(handleSessionStart({ conversationId: 'writer-sub-A' }, storage).injectSteps).toBeUndefined();
    const startA = handlePreInvocation(
      { conversationId: 'writer-sub-A', lastUserInput: promptMatchA![1], invocationNum: 1 },
      storage,
    );
    const joinedA = (startA.injectSteps ?? []).map((s) => s.systemMessage.systemMessage).join('\n');
    expect(joinedA).toContain('角色甲');
    expect(joinedA).toContain('甲线剧情第一楼');
    expect(joinedA).not.toContain('乙线剧情第一楼');

    // Window bindings live on per-window session files (zero config.json write contention)
    expect(storage.getSession('win-A').windowBinding?.cardId).toBe('card-a');
    expect(storage.getSession('win-B').windowBinding?.cardId).toBe('card-b');
    expect(storage.listWindowBindings().map((b) => b.conversationId).sort()).toEqual(['win-A', 'win-B']);

    // Unbinding Window A via /rp off removes its windowBinding
    handlePreInvocation({ conversationId: 'win-A', lastUserInput: '/rp off' }, storage);
    expect(storage.getWindowBinding('win-A')).toBeNull();
  });

  it('claims concurrent director dispatch tickets out-of-order with zero cross-window clobbering', () => {
    const storage = createTempStorage();
    const cardA = makeCard('card-a', '六花');
    const cardB = makeCard('card-b', '平泽唯');
    storage.saveCard(cardA);
    storage.saveCard(cardB);
    storage.saveConfig({ enabled: true, directorMode: true, activeCardId: 'card-a', plotPlanner: { enabled: false } as any });

    const storyLog = new StoryLogStore(storage.rootDir);
    storyLog.appendTurn(resolveStoryKey('card-a', 'default'), {
      userMessage: '阳台接住六花',
      narrative: '六花红着脸拽住衣角。',
    });
    storyLog.appendTurn(resolveStoryKey('card-b', 'default'), {
      userMessage: '接过草莓蛋糕',
      narrative: '唯摇着金色犬尾递来蛋糕盒。',
    });

    // Bind Window A -> card-a, Window B -> card-b
    handlePreInvocation({ conversationId: 'win-A', lastUserInput: '/rp' }, storage);
    storage.setWindowBinding('win-B', { cardId: 'card-b', slotId: 'default' });
    handlePreInvocation({ conversationId: 'win-B', lastUserInput: '/rp' }, storage);

    // Stage independent side-pane inputs for both windows simultaneously
    const sA = storage.getSession('win-A');
    sA.stagedSidePaneInput = '帮六花整理眼罩';
    sA.stagedSidePaneInputAt = Date.now();
    storage.saveSession(sA);

    const sB = storage.getSession('win-B');
    sB.stagedSidePaneInput = '摸摸唯的耳朵';
    sB.stagedSidePaneInputAt = Date.now();
    storage.saveSession(sB);

    // BOTH windows dispatch before either writer subagent starts!
    const dirA = handlePreInvocation({ conversationId: 'win-A', lastUserInput: '第 #2 楼 · 开始演绎' }, storage);
    const dirB = handlePreInvocation({ conversationId: 'win-B', lastUserInput: '第 #2 楼 · 开始演绎' }, storage);
    const promptA = /Prompt="([^"]+)"/.exec(dirA.injectSteps?.[0].systemMessage.systemMessage ?? '')?.[1] ?? '';
    const promptB = /Prompt="([^"]+)"/.exec(dirB.injectSteps?.[0].systemMessage.systemMessage ?? '')?.[1] ?? '';
    expect(promptA).toMatch(/\[turn:[a-f0-9]{8}\]/);
    expect(promptB).toMatch(/\[turn:[a-f0-9]{8}\]/);
    expect(promptA).not.toBe(promptB);

    expect(storage.getSession('win-A').lastUserInputForCommit).toBe('帮六花整理眼罩');
    expect(storage.getSession('win-B').lastUserInputForCommit).toBe('摸摸唯的耳朵');
    // Shared 'default' session is untouched!
    expect(storage.getSession('default').pendingDirectorQueue).toBeUndefined();
    expect(storage.getSession('default').pendingDirectorInput).toBeUndefined();

    // Ambiguous untagged writer trigger while 2 tickets exist MUST refuse safely instead of misrouting!
    const ambiguous = handlePreInvocation(
      {
        conversationId: 'writer-rogue',
        lastUserInput: '开始，本轮所有输出内容均通过调用 story_commit_turn 完整包裹并提交至侧边栏。',
        invocationNum: 1,
      },
      storage,
    );
    expect(ambiguous.injectSteps?.[0].systemMessage.systemMessage).toContain('Dispatch Ticket Missing');

    // OUT-OF-ORDER: Writer B starts BEFORE Writer A -> still gets card-b, win-B input, and conversationId="win-B"!
    const startB = handlePreInvocation(
      { conversationId: 'writer-sub-B', lastUserInput: promptB, invocationNum: 1 },
      storage,
    );
    const joinedB = (startB.injectSteps ?? []).map((s) => s.systemMessage.systemMessage).join('\n');
    expect(joinedB).toContain('平泽唯');
    expect(joinedB).toContain('摸摸唯的耳朵');
    expect(joinedB).toContain('"conversationId": "win-B"');
    expect(joinedB).not.toContain('六花');
    expect(joinedB).not.toContain('帮六花整理眼罩');

    // Writer A starts second -> gets card-a, win-A input, and conversationId="win-A"!
    const startA = handlePreInvocation(
      { conversationId: 'writer-sub-A', lastUserInput: promptA, invocationNum: 1 },
      storage,
    );
    const joinedA = (startA.injectSteps ?? []).map((s) => s.systemMessage.systemMessage).join('\n');
    expect(joinedA).toContain('六花');
    expect(joinedA).toContain('帮六花整理眼罩');
    expect(joinedA).toContain('"conversationId": "win-A"');
    expect(joinedA).not.toContain('平泽唯');
    expect(joinedA).not.toContain('摸摸唯的耳朵');

    // Single-use ticket: replaying promptA on another subagent fails cleanly
    const replay = handlePreInvocation(
      { conversationId: 'writer-replay', lastUserInput: promptA, invocationNum: 1 },
      storage,
    );
    expect(replay.injectSteps?.[0].systemMessage.systemMessage).toContain('Dispatch Ticket Missing');
  });

  it('isolates locked card lorebooks from global activeLorebookIds', () => {
    const storage = createTempStorage();
    const globalBook = makeBook('lb-global', '全局世界书', 'GLOBAL_LORE_SECRET');
    const cardBook = makeBook('lb-card', '角色专属书', 'CARD_ONLY_LORE_SECRET');
    storage.saveLorebook(globalBook);
    storage.saveLorebook(cardBook);

    const unlockedCard = makeCard('card-open', '未锁定角色');
    const lockedCard = makeCard('card-locked', '已锁定角色', {
      lockLorebooks: true,
      boundLorebookIds: ['lb-card'],
    });
    const lockedEmbeddedOnly = makeCard('card-embed-only', '纯内嵌角色', {
      lockLorebooks: true,
      boundLorebookIds: [],
    });
    storage.saveCard(unlockedCard);
    storage.saveCard(lockedCard);
    storage.saveCard(lockedEmbeddedOnly);
    storage.saveConfig({ activeLorebookIds: ['lb-global'] });

    expect(storage.resolveEffectiveLorebooks(unlockedCard).map((b) => b.id)).toEqual(['lb-global']);
    expect(storage.resolveEffectiveLorebooks(lockedCard).map((b) => b.id)).toEqual(['lb-card']);
    expect(storage.resolveEffectiveLorebooks(lockedEmbeddedOnly).map((b) => b.id)).toEqual([]);

    // Deleting a lorebook cleans up card.boundLorebookIds too
    storage.deleteLorebook('lb-card');
    expect(storage.getCard('card-locked')?.boundLorebookIds).toEqual([]);
  });

  it('exports and imports save slots as TavernInAGY bundle JSON, SillyTavern JSONL, and Markdown without overwriting existing slots', () => {
    const storage = createTempStorage();
    const storyLog = new StoryLogStore(storage.rootDir);
    const defaultKey = resolveStoryKey('card-1', 'default');

    storyLog.appendTurn(defaultKey, {
      userMessage: '推开阳台门',
      narrative: '<think_nya>内部思考</think_nya>\n<game>清晨的风吹进卧室。</game>',
      memorySummary: '清晨推开阳台门。',
      statData: { 好感度: 152 },
    });
    storyLog.appendTurn(defaultKey, {
      userMessage: '递上热茶',
      narrative: '她接过茶杯轻轻抿了一口。',
      statData: { 好感度: 155 },
    });

    const originalTurns = storyLog.readTurns(defaultKey);

    // 1. Bundle JSON round-trip
    const bundleJson = exportSlotAsBundle(originalTurns, {
      cardId: 'card-1',
      cardName: '六花',
      slotId: 'default',
      slotLabel: '主线周目',
      greetingIndex: 1,
    });
    const parsedBundle = parseImportedSlot(bundleJson);
    expect(parsedBundle.detectedFormat).toBe('bundle');
    expect(parsedBundle.slotLabel).toBe('主线周目');
    expect(parsedBundle.greetingIndex).toBe(1);
    expect(parsedBundle.turns.length).toBe(2);
    expect(parsedBundle.turns[1].statData).toEqual({ 好感度: 155 });

    // Import creates a brand-new slot and preserves default slot intact
    const imported = storyLog.importSlot('card-1', parsedBundle.turns);
    expect(imported.slotId).not.toBe('default');
    expect(storyLog.readTurns(defaultKey).length).toBe(2);
    expect(storyLog.readTurns(imported.storyKey).length).toBe(2);

    // Custom slot label reflected in listSlots
    const slots = storyLog.listSlots('card-1', imported.slotId, {
      [imported.storyKey]: '主线备份',
    });
    expect(slots.find((s) => s.slotId === imported.slotId)?.label).toBe('主线备份 · 2轮');

    // 2. SillyTavern JSONL round-trip
    const stJsonl = exportSlotAsSillyTavernJsonl(originalTurns, {
      charName: '六花',
      userName: '勇太',
      openingGreeting: '开场白内容',
    });
    const parsedSt = parseImportedSlot(stJsonl);
    expect(parsedSt.detectedFormat).toBe('st_jsonl');
    expect(parsedSt.turns.length).toBe(2);
    expect(parsedSt.turns[0].userMessage).toBe('推开阳台门');
    expect(parsedSt.turns[1].narrative).toBe('她接过茶杯轻轻抿了一口。');

    // 3. Clean Markdown export strips <think_nya>
    const md = exportSlotAsMarkdown(originalTurns, {
      cardName: '六花',
      userName: '勇太',
      slotLabel: '主线周目',
      openingGreeting: '开场白内容',
    });
    expect(md).toContain('# 六花 — 主线周目');
    expect(md).toContain('清晨的风吹进卧室。');
    expect(md).not.toContain('内部思考');
  });

  it('aligns hook resolveDataDir with AGY plugin_data when PLUGIN_DATA env is absent in workspace plugins', () => {
    const prevTavern = process.env.TAVERN_DATA_DIR;
    const prevPlugin = process.env.PLUGIN_DATA;
    delete process.env.TAVERN_DATA_DIR;
    delete process.env.PLUGIN_DATA;
    try {
      const fromArtifact = resolveDataDir(undefined, {
        artifactDirectoryPath: 'C:\\Users\\demo\\.gemini\\antigravity\\brain\\conv-123',
      });
      expect(fromArtifact).toBe(path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'tavern-in-agy'));

      const fromIdeTranscript = resolveDataDir(undefined, {
        transcriptPath: '/home/demo/.gemini/antigravity-ide/brain/conv-456/transcript.jsonl',
      });
      expect(fromIdeTranscript).toBe(
        path.join(os.homedir(), '.gemini', 'antigravity-ide', 'plugin_data', 'tavern-in-agy'),
      );
    } finally {
      if (prevTavern !== undefined) process.env.TAVERN_DATA_DIR = prevTavern;
      if (prevPlugin !== undefined) process.env.PLUGIN_DATA = prevPlugin;
    }
  });

  it('claims dispatch ticket from AGY subagent transcript step 0 SYSTEM_MESSAGE when lastUserInput is empty', () => {
    const storage = createTempStorage();
    const cardA = makeCard('card-a', '六花');
    const cardB = makeCard('card-b', '平泽唯');
    storage.saveCard(cardA);
    storage.saveCard(cardB);
    storage.saveConfig({ enabled: true, directorMode: true, activeCardId: 'card-a', plotPlanner: { enabled: false } as any });

    storage.setWindowBinding('win-A', { cardId: 'card-a', slotId: 'default' });
    storage.setWindowBinding('win-B', { cardId: 'card-b', slotId: 'default' });

    // Even if rpModeActive wasn't set yet (e.g. legacy bound window), active windowBinding auto-activates it
    const dirA = handlePreInvocation({ conversationId: 'win-A', lastUserInput: '去天台' }, storage);
    const dirB = handlePreInvocation({ conversationId: 'win-B', lastUserInput: '买草莓蛋糕' }, storage);
    const promptA = /Prompt="([^"]+)"/.exec(dirA.injectSteps?.[0].systemMessage.systemMessage ?? '')?.[1] ?? '';
    expect(promptA).toMatch(/\[turn:[a-f0-9]{8}\]/);
    expect(dirB.injectSteps?.length).toBe(1);

    // Simulate real AGY subagent invocation #1: lastUserInput is "", prompt is in transcript step 0 SYSTEM_MESSAGE
    const subTranscriptA = path.join(storage.rootDir, 'sub-a-transcript.jsonl');
    fs.writeFileSync(
      subTranscriptA,
      `${JSON.stringify({
        step_index: 0,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-30T14:52:37Z sender=win-A priority=MESSAGE_PRIORITY_HIGH content=${promptA}\n</SYSTEM_MESSAGE>`,
      })}\n`,
      'utf8',
    );
    const claimA = handlePreInvocation(
      { conversationId: 'writer-real-A', lastUserInput: '', transcriptPath: subTranscriptA, invocationNum: 1 },
      storage,
    );
    const textA = (claimA.injectSteps ?? []).map((s) => s.systemMessage.systemMessage).join('\n');
    expect(textA).toContain('六花');
    expect(textA).toContain('去天台');
    expect(textA).toContain('"conversationId": "win-A"');

    // Simulate Director omitting [turn:xxxx] for win-B -> host-verified `sender=win-B` still claims win-B's exact ticket!
    const subTranscriptB = path.join(storage.rootDir, 'sub-b-transcript.jsonl');
    fs.writeFileSync(
      subTranscriptB,
      `${JSON.stringify({
        step_index: 0,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content:
          '<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-30T14:52:38Z sender=win-B priority=MESSAGE_PRIORITY_HIGH content=开始，本轮所有输出内容均通过调用 story_commit_turn 完整包裹并提交至侧边栏。\n</SYSTEM_MESSAGE>',
      })}\n`,
      'utf8',
    );
    const claimB = handlePreInvocation(
      { conversationId: 'writer-real-B', lastUserInput: '', transcriptPath: subTranscriptB, invocationNum: 1 },
      storage,
    );
    const textB = (claimB.injectSteps ?? []).map((s) => s.systemMessage.systemMessage).join('\n');
    expect(textB).toContain('平泽唯');
    expect(textB).toContain('买草莓蛋糕');
    expect(textB).toContain('"conversationId": "win-B"');
  });
});
