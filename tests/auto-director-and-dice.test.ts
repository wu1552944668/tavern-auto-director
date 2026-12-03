import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { rollAutoTurnEvent, rollDice } from '../src/core/dice-engine.js';
import {
  applyCustomEventPoolToDice,
  buildAutoTurnMeta,
  createAutoRunState,
  formatNeutralAutoRunReport,
  NARRATOR_ROLE_LABEL,
  selectFocusRoleForTurn,
} from '../src/core/auto-director.js';
import { TavernStorage } from '../src/core/storage.js';
import { StoryLogStore, resolveStoryKey } from '../src/core/story-log.js';
import { buildWriterTicketInjection } from '../src/agy/hook-session-start.js';
import { handlePreInvocation } from '../src/agy/hook-pre-invocation.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-auto-director-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Cryptographic Dice & Random Event Engine', () => {
  it('rolls within exact bounds for rollDice', () => {
    const res = rollDice(20, 5);
    expect(res.rolls).toHaveLength(5);
    for (const r of res.rolls) {
      expect(r).toBeGreaterThanOrEqual(1);
      expect(r).toBeLessThanOrEqual(20);
    }
    expect(res.total).toBe(res.rolls.reduce((a, b) => a + b, 0));
  });

  it('evaluates off/low/medium/high tiers and critical brake triggers', () => {
    expect(rollAutoTurnEvent('off')).toBeUndefined();

    const lowNormal = rollAutoTurnEvent('low', { forcedRoll: 50 })!;
    expect(lowNormal.tier).toBe('normal');
    expect(lowNormal.triggersBrake).toBe(false);

    const medCritFail = rollAutoTurnEvent('medium', { forcedRoll: 3 })!;
    expect(medCritFail.tier).toBe('crit_fail');
    expect(medCritFail.triggersBrake).toBe(true);
    expect(medCritFail.suggestNarratorTurn).toBe(true);

    const highCritSuccess = rollAutoTurnEvent('high', { forcedRoll: 97 })!;
    expect(highCritSuccess.tier).toBe('crit_success');
    expect(highCritSuccess.triggersBrake).toBe(true);
  });
});

describe('Auto-Director Turn Planning, Focus Rotation & Ticket Injection', () => {
  it('auto-estimates turns and inserts narrator on global random events without breaking role rotation', () => {
    const run = createAutoRunState({
      direction: '放学后社团排练闲聊，引出周末合宿计划',
      activeRoles: ['唯', '澪', '律'],
      defaultCharName: '唯',
      turnMode: 'auto',
      pacingMode: 'round',
      randomIntensity: 'medium',
      startFloorIndex: 2,
    });

    expect(run.plannedTurns).toBeGreaterThanOrEqual(3);
    expect(run.maxTurns).toBeGreaterThanOrEqual(run.plannedTurns);

    const f1 = selectFocusRoleForTurn(run, 1);
    expect(f1).toEqual({ focusRole: '唯', isNarratorTurn: false });
    run.turnSummaries.push({ turnIndex: 1, floorNumber: 3, focusRole: '唯', isNarratorTurn: false });

    const critEvent = rollAutoTurnEvent('medium', { forcedRoll: 2 })!;
    const f2 = selectFocusRoleForTurn(run, 2, { diceEvent: critEvent });
    expect(f2).toEqual({ focusRole: NARRATOR_ROLE_LABEL, isNarratorTurn: true });
    run.turnSummaries.push({
      turnIndex: 2,
      floorNumber: 4,
      focusRole: NARRATOR_ROLE_LABEL,
      isNarratorTurn: true,
      diceRoll: 2,
      diceTier: 'crit_fail',
      diceLabel: critEvent.label,
    });

    // Next role turn should pick '澪' (index 1), not skip her because of the narrator insert
    const f3 = selectFocusRoleForTurn(run, 3);
    expect(f3).toEqual({ focusRole: '澪', isNarratorTurn: false });

    run.turnSummaries[0].charCount = 1200;
    run.turnSummaries[1].charCount = 1500;
    run.turnSummaries[1].neutralBrief = '不应出现在守门员回执中的剧情摘要';
    run.status = 'paused';
    run.brakeReason = 'critical_dice';
    const report = formatNeutralAutoRunReport(run);
    expect(report).toContain('#3 ~ #4');
    expect(report).toContain('🎲 2');
    expect(report).toContain('字数正常');
    expect(report).toContain('已刹车');
    expect(report).not.toContain('不应出现在守门员回执中的剧情摘要');

    // Custom event pool draw prioritizes matching polarity
    const pool = [
      { id: 'e1', title: '丘比暗中接触沙耶香', detail: '在医院走廊偶遇并提出契约诱惑', polarity: 'twist' as const, used: false },
      { id: 'e2', title: '巴麻美主动来援', detail: '察觉异常魔力波动后赶到现场', polarity: 'boon' as const, used: false },
    ];
    const drawn = applyCustomEventPoolToDice(critEvent, pool);
    expect(drawn.pickedEventId).toBe('e1');
    expect(drawn.diceEvent?.directive).toContain('丘比暗中接触沙耶香');
  });

  it('injects Auto-Director beat & dice event into story-writer via DispatchTicket and supports rollback truncation', () => {
    const dir = makeTempDir();
    const storage = new TavernStorage(dir);
    const storyLog = new StoryLogStore(dir);

    storage.saveCard({
      id: 'card_test',
      name: '澪',
      description: '轻音部贝斯手',
      personality: '认真但容易害羞',
      scenario: '放学后的部室',
      firstMessage: '大家，今天要好好练习哦。',
      alternateGreetings: [],
      mesExample: '',
      systemPrompt: '',
      postHistoryInstructions: '',
      tags: [],
      importedAt: new Date().toISOString(),
    });
    storage.saveConfig({ activeCardId: 'card_test', directorMode: true, directorSubagentType: 'self' });
    storage.setWindowBinding('conv_auto_1', { cardId: 'card_test', slotId: 'default' });
    const sess = storage.getSession('conv_auto_1');
    sess.rpModeActive = true;
    storage.saveSession(sess);

    // Pre-invocation should recognize [Auto-Director] control command and respect directorSubagentType='self'
    const hookRes = handlePreInvocation(
      {
        conversationId: 'conv_auto_1',
        lastUserInput: '[Auto-Director] 开始自动推进 4 轮',
      },
      storage,
    );
    const injectedRouter = hookRes.injectSteps?.[0]?.systemMessage?.systemMessage ?? '';
    expect(injectedRouter).toContain('[Story Director · Auto-Run Router]');
    expect(injectedRouter).toContain('TypeName="self"');

    // Ticket injection should include the Auto-Director Turn Brief & dice event
    const run = createAutoRunState({
      direction: '排练新曲',
      guidelines: ['轻日常基调'],
      redlines: ['不替主角做重大决定'],
      defaultCharName: '澪',
      startFloorIndex: 1,
    });
    const dice = rollAutoTurnEvent('medium', { forcedRoll: 98 })!;
    const meta = buildAutoTurnMeta({
      run,
      turnIndex: 1,
      focusRole: '澪',
      isNarratorTurn: false,
      diceEvent: dice,
    });
    const ticket = storage.createDispatchTicket({
      conversationId: 'conv_auto_1',
      cardId: 'card_test',
      slotId: 'default',
      input: '自动推进第 1 轮',
      dispatchedAt: Date.now(),
      autoTurnMeta: meta,
    });
    const writerInject = buildWriterTicketInjection(ticket, 'writer_sub_1', storage);
    const fullPrompt = (writerInject.injectSteps ?? [])
      .map((s) => s.systemMessage?.systemMessage ?? '')
      .join('\n');
    expect(fullPrompt).toContain('[Auto-Director Turn Brief');
    expect(fullPrompt).toContain('1d100 = 98');
    expect(fullPrompt).toContain('不替主角做重大决定');
    expect(fullPrompt).toContain('多视角与多人物联动');
    expect(fullPrompt).toContain('严禁客服式端菜单 OOC');
    expect(fullPrompt).toContain('严禁角色全知');
    expect(fullPrompt).toContain('严禁前后文、时间线与世界设定打架');
    expect(fullPrompt).toContain('色色与正剧/人设双轨平衡');
    expect(fullPrompt).not.toContain('天气变化');

    // StoryLogStore.truncateToCount cleanly rolls back an auto-run batch
    const key = resolveStoryKey('card_test', 'default');
    storyLog.appendTurn(key, { narrative: '开场第1楼' });
    storyLog.appendTurn(key, { narrative: '自动第2楼', isAutoTurn: true });
    storyLog.appendTurn(key, { narrative: '自动第3楼', isAutoTurn: true });
    expect(storyLog.readTurns(key)).toHaveLength(3);
    const kept = storyLog.truncateToCount(key, 1);
    expect(kept).toHaveLength(1);
    expect(kept[0].narrative).toBe('开场第1楼');
  });

  it('injects Greeting #0, embedded lorebook entries, and 5-step scene methodology into director-advisor on turn 0', () => {
    const dir = makeTempDir();
    const storage = new TavernStorage(dir);

    storage.saveCard({
      id: 'card_kemono',
      name: '轻音少女_兽耳少女',
      description: '兽耳世界观角色卡',
      personality: '元气温柔',
      scenario: '街头初遇',
      firstMessage: '“忧，你看，那个哥哥的头顶……好光滑哦。”妹妹的水豚耳朵因担忧竖了起来。',
      alternateGreetings: [],
      messageExample: '',
      systemPrompt: '',
      postHistoryInstructions: '',
      creatorNotes: '',
      tags: [],
      embeddedLorebook: {
        id: 'emb_kemono',
        name: '兽耳世界设定',
        scanDepth: 4,
        tokenBudget: 2048,
        recursiveScanning: true,
        maxRecursionSteps: 2,
        importedAt: new Date().toISOString(),
        entries: [
          {
            uid: '1',
            keys: ['兽耳'],
            secondaryKeys: [],
            selective: false,
            selectiveLogic: 0,
            constant: true,
            comment: '世界常识',
            content: '本世界全人类天生拥有兽耳与尾巴，没有兽耳的人极为罕见。',
            enabled: true,
            order: 10,
            position: 'before_char',
          },
        ],
      },
      importedAt: new Date().toISOString(),
    });
    storage.saveConfig({ activeCardId: 'card_kemono', userPersona: '穿越而来的无兽耳少年' });

    const advisorTicket = storage.createDispatchTicket({
      ticketKind: 'director_advisor',
      conversationId: 'conv_kemono',
      cardId: 'card_kemono',
      slotId: 'default',
      input: '请讨论下一步走向',
      dispatchedAt: Date.now(),
    });

    const gatekeeperSess = storage.getSession('conv_kemono');
    gatekeeperSess.rpModeActive = true;
    gatekeeperSess.pendingDirectorAdvisorTicket = advisorTicket.ticket;
    storage.saveSession(gatekeeperSess);

    // Main Gatekeeper window MUST ONLY receive the 1-line subagent router, ZERO lorebook/card prose!
    const mainHook = handlePreInvocation(
      { conversationId: 'conv_kemono', lastUserInput: '[Gatekeeper] 派发已就绪的导演参谋', invocationNum: 1 },
      storage,
    );
    const mainInjected = (mainHook.injectSteps ?? []).map((s) => s.systemMessage?.systemMessage ?? '').join('\n');
    expect(mainInjected).toContain('[Gatekeeper · Director Advisor Router]');
    expect(mainInjected).toContain(`turn:${advisorTicket.ticket}`);
    expect(mainInjected).not.toContain('全人类天生拥有兽耳与尾巴');

    // Ticket remains unclaimed on disk until the spawned director-advisor subagent claims it!
    const claimed = storage.claimDispatchTicket(advisorTicket.ticket);
    expect(claimed).not.toBeNull();
    const advisorInject = buildWriterTicketInjection(claimed!, 'advisor_sub_1', storage);
    const advisorPrompt = (advisorInject.injectSteps ?? [])
      .map((s) => s.systemMessage?.systemMessage ?? '')
      .join('\n');

    expect(advisorPrompt).toContain('全人类天生拥有兽耳与尾巴');
    expect(advisorPrompt).toContain('那个哥哥的头顶……好光滑哦');
    expect(advisorPrompt).toContain('穿越而来的无兽耳少年');
    expect(advisorPrompt).toContain('前一幕最新定格现场');
    expect(advisorPrompt).toContain('suggestedBranches');
  });
});
