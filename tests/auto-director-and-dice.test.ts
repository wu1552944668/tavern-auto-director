import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { rollAutoTurnEvent, rollDice } from '../src/core/dice-engine.js';
import {
  applyCustomEventPoolToDice,
  buildAutoTurnMeta,
  createAutoRunState,
  formatAutoTurnPromptBlock,
  formatNeutralAutoRunReport,
  NARRATOR_ROLE_LABEL,
  selectFocusRoleForTurn,
} from '../src/core/auto-director.js';
import {
  extractAndStripCharacterStateUpdates,
  formatCharacterMatrixDeltaBlock,
  formatCharacterMatrixPromptBlock,
  mergeCharacterMatrix,
} from '../src/core/character-matrix.js';
import { parseDirectorOutput } from '../src/core/story-director.js';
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
    expect(advisorPrompt).toContain('arcTension');
  });

  it('parses Character Arc (arcTension), strips <spark> subversion gate, and schedules 4-camera multi-POV Auto-Director beats', () => {
    // 1. Parse <characters> + <spark> + <director> (with 叙事机位 / 冲突切口 / 弧光推进)
    const rawDirector = [
      '<characters>',
      '[角色: 雪乃（学生会副会长）]',
      '长线追求: 证明不依赖家族也能独立把事做好',
      '短期目的: 独自核查文化祭预算漏洞，不让外人插手',
      '眼下烦恼与情绪疙瘩: 不满被当成需要照顾的大小姐',
      '日常需求与自有圈子: 傍晚固定去猫咖喂流浪猫，与姐姐保持冷淡距离',
      '认知视角与盲区: 不知道阳乃今晚已经提前联系了赞助商',
      '人际张力与对人态度: 对 user 嘴硬防备、暗中观察其真实企图；对阳乃高度戒备',
      '面具与弧光张力: 表层完美冷静毒舌公事公办 vs 深层极怕被人看穿孤立无援（当前刻度：裂痕初显）',
      '[角色: 阳乃（场外长姐）]',
      '长线追求: 替家族试探妹妹与身边人的成色',
      '短期目的: 今晚假借顺路送资料突然造访社团室',
      '日常需求与自有圈子: 周旋于校友酒会圈',
      '认知视角与盲区: 已掌握赞助商底牌，但低估了妹妹的反抗欲',
      '面具与弧光张力: 表层游刃有余的温柔笑面虎 vs 深层对失控自由的嫉妒（当前刻度：固守防线）',
      '</characters>',
      '<spark>',
      '淘汰俗套直觉: 两人坐下来心平气和商量预算并顺利和解——太温吞平淡，当场毙掉！',
      '戏剧化学反应: 利用阳乃即将突袭的信息差 + 雪乃死撑体面却算漏账目的软肋制造两难博弈。',
      '</spark>',
      '<director>',
      '阶段: 继续中期',
      '长期目标: 文化祭权力与姐妹心结破局',
      '中期目标: 预算危机公开化前守住主导权',
      '短期目标: 雪乃试图甩开 user 独自补窟窿却露出破绽',
      '下一步: 雪乃借口清场锁门核账，阳乃的车已停在校门外',
      '叙事机位: 主现场+末尾幕间场外切镜（末尾切 200 字阳乃在校门外挂断赞助商电话的冷笑切片）',
      '冲突切口: 雪乃宁可吃亏也不肯向 user 低头求助，而 user 手里恰好捏着她缺失的那页收据',
      '弧光推进: 撬动雪乃「公事公办面具」下的逞强软肋，推向动摇失衡',
      '本轮推进: 账目缺口浮出水面，雪乃嘴硬推拒协助但指尖露怯；篇末切镜校门外逼近的脚步',
      '伏笔: 埋 赞助商撤资名单上的熟人签名',
      '禁则: 严禁雪乃轻易软化顺从或无代价吐露家事；剧内 user 不得知晓门外阳乃已到',
      '</director>',
    ].join('\n');

    const parsed = parseDirectorOutput(rawDirector, { enableChronicleRecall: false });
    expect(parsed.ok).toBe(true);
    expect(parsed.characterUpdates).toHaveLength(2);
    expect(parsed.characterUpdates?.[0]?.arcTension).toContain('裂痕初显');
    // <spark> scratchpad must NOT leak into writer directive, while camera/friction/arc MUST appear
    expect(parsed.directive).not.toContain('淘汰俗套直觉');
    expect(parsed.directive).toContain('【叙事机位】主现场+末尾幕间场外切镜');
    expect(parsed.directive).toContain('【冲突与算盘分歧】雪乃宁可吃亏');
    expect(parsed.directive).toContain('【人物弧光支点】撬动雪乃');

    const matrix = mergeCharacterMatrix([], parsed.characterUpdates!, 3);
    const writerMatrixPrompt = formatCharacterMatrixPromptBlock(matrix, {
      audience: 'writer',
      activeScanTexts: ['雪乃合上账本'],
      historyScanTexts: ['阳乃曾在走廊露面'],
      currentFloor: 3,
    });
    expect(writerMatrixPrompt).toContain('🎭 面具与弧光张力');
    expect(writerMatrixPrompt).toContain('幕间场外切镜');
    expect(writerMatrixPrompt).toContain('议程不对称与态度代价守恒');

    // Reused writer delta detects arcTension shift cleanly
    const prevDigests = formatCharacterMatrixDeltaBlock(
      matrix,
      { audience: 'writer', activeScanTexts: ['雪乃'], currentFloor: 3 },
      undefined,
    ).nextDigests;
    const updated = extractAndStripCharacterStateUpdates(
      '正文内容\n<char_state_update>\n[角色: 雪乃]\n面具与弧光张力: 防线松动，嘴硬掩饰被戳穿后的慌乱（当前刻度：动摇失衡）\n</char_state_update>',
    );
    const matrixAfter = mergeCharacterMatrix(matrix, updated.updates, 4);
    const delta = formatCharacterMatrixDeltaBlock(
      matrixAfter,
      { audience: 'writer', activeScanTexts: ['雪乃'], currentFloor: 4 },
      prevDigests,
    );
    expect(delta.text).toContain('🎭 面具与弧光张力');
    expect(delta.text).toContain('动摇失衡');

    // 2. Smart Auto-Director 4-turn run rotates across distinct camera modes & injects colliding agendas
    const run = createAutoRunState({
      direction: '文化祭夜留校核账风波',
      activeRoles: ['雪乃', '阳乃'],
      defaultCharName: '雪乃',
      turnMode: 'fixed',
      requestedTurns: 4,
      maxTurns: 4,
      startFloorIndex: 4,
    });
    const directorContext = {
      characterMatrix: matrixAfter,
      goals: parsed.goals,
      directive: parsed.directive,
    };

    const m1 = buildAutoTurnMeta({ run, turnIndex: 1, focusRole: '雪乃', isNarratorTurn: false, directorContext });
    const m2 = buildAutoTurnMeta({ run, turnIndex: 2, focusRole: '阳乃', isNarratorTurn: false, directorContext });
    const m3 = buildAutoTurnMeta({ run, turnIndex: 3, focusRole: '雪乃', isNarratorTurn: false, directorContext });
    const m4 = buildAutoTurnMeta({ run, turnIndex: 4, focusRole: '阳乃', isNarratorTurn: false, directorContext });

    expect(m1.cameraMode).toBe('external_gaze');
    expect(m2.cameraMode).toBe('offscreen_interlude');
    expect(m3.cameraMode).toBe('cross_cut');
    // Final turn with peer converges via cross_cut / ensemble_live and uses climax hook beat
    expect(['cross_cut', 'ensemble_live']).toContain(m4.cameraMode);
    expect(new Set([m1.cameraMode, m2.cameraMode, m3.cameraMode]).size).toBe(3);

    const brief2 = formatAutoTurnPromptBlock({
      ...m2,
      previousTurnRelay: '【上轮进度：社团室核对收据】定格尾帧：「雪乃指尖按住那页缺失的发票，抬眼看向门口。」',
    });
    expect(brief2).toContain('本轮导演机位调度');
    expect(brief2).toContain('无 {{user}} 在场');
    expect(brief2).toContain('上一轮定格接力锁');
    expect(brief2).toContain('雪乃指尖按住那页缺失的发票');
    expect(brief2).toContain('纯粹的日常相处');
    expect(brief2).not.toContain('任何一次回复都不能只写干巴巴的纯正剧');
    expect(brief2).toContain('本轮算盘分歧与人物弧光支点');
    expect(brief2).toContain('动摇失衡');

    // Verify new <director> entryHook & sceneValue fields + 3-tier problem grading in advisor prompt
    const parsedWithValue = parseDirectorOutput(
      [
        '<director>',
        '长期目标: 借日常相处与文化祭筹备慢慢拉近真实距离',
        '短期目标: 放学顺路去猫咖躲雨的闲暇日常',
        '切入点: 先接住她刚合上伞的动作，从猫咖橱窗里那只眼熟的三花猫自然切入',
        '本段价值: 【🌸日常魅力与生活质感】不赶大事件，专注写出她面对小动物时卸下毒舌防备的反差魅力',
        '本轮推进: 两人隔着圆桌喝热红茶逗猫，气氛松弛自然，关系微暖半寸但不突兀倒贴',
        '</director>',
      ].join('\n'),
      { enableChronicleRecall: false },
    );
    expect(parsedWithValue.ok).toBe(true);
    expect(parsedWithValue.directive).toContain('【跨楼接力与切入引线】先接住她刚合上伞的动作');
    expect(parsedWithValue.directive).toContain('【本段核心看点与价值】【🌸日常魅力与生活质感】');
  });
});
