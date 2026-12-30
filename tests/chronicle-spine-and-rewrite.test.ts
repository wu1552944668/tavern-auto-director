import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  extractAndStripChronicleBlock,
  sanitizeChronicleSpineText,
  validateChronicleFormat,
} from '../src/core/chronicle-spine.js';
import {
  applyDirectorSuccess,
  createDirectorState,
  formatDirectorLedgerDeltaText,
  formatDirectorLedgerText,
  parseDirectorOutput,
  reconcileDirectorStateOnRollback,
  computeDirectorLedgerDeliveryDigests,
} from '../src/core/story-director.js';
import {
  applyRewriteText,
  compileRewritePlan,
  createBuiltinAntiClicheRewriteDoc,
  createDeterministicRewriteRng,
  normalizeRewriteDocument,
} from '../src/core/rewrite-engine.js';
import { TavernStorage } from '../src/core/storage.js';
import { StoryLogStore, resolveStoryKey } from '../src/core/story-log.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Chronicle Spine & Pin-and-Slot Dual-Track Director', () => {
  it('enforces pure-text zero-XML chronicle formatting while preserving exact timestamps and sensitive facts', () => {
    const raw = [
      '<chronicle>',
      '<event_tag attr="1">【事件及时间线】</event_tag>',
      '• I.东厢查账风波开始（崇祯九年三月初四 申时初）',
      '  - 1.账房暗盘底册（三月初四 申时末）: 查出三百两亏空系二房挪用，拿到管事画押私条。',
      '  - 2.雨夜偏厢越界（三月初四 戌时三刻）: 避雨独处时王熙凤借酒试探，两人在榻上发生背德亲密关系，她表面冷脸警告不许声张，实则默许留宿并交出内院小门铜钥。',
      '• I.东厢查账风波结束（三月初五 辰时）: 亏空私条握于手中，主线进入清明家宴发难筹备。',
      '',
      '<growth>【成长线】</growth>',
      '• 王熙凤 :掌控欲防线因把柄与肉体越界出现裂痕，对男主从纯防范转为既忌惮又暗生隐秘依赖。',
      '• 两人表面维持上下尊卑，私下已形成共犯与肉体纠缠的双重秘密同盟。',
      '</chronicle>',
    ].join('\n');

    const extracted = extractAndStripChronicleBlock(raw);
    expect(extracted.chronicle).toBeDefined();
    expect(extracted.chronicle).not.toMatch(/<\/?[a-zA-Z]/);
    expect(extracted.chronicle).toContain('【事件及时间线】');
    expect(extracted.chronicle).toContain('戌时三刻');
    expect(extracted.chronicle).toContain('背德亲密关系');
    expect(extracted.chronicle).toContain('【成长线】');
    expect(validateChronicleFormat(extracted.chronicle!).ok).toBe(true);
    expect(validateChronicleFormat(sanitizeChronicleSpineText('只有流水账没有标题')).ok).toBe(false);
  });

  it('locks pinnedMainGoal against background drift until mainGoalConcluded is explicitly signaled, and mounts sub-threads', () => {
    const base = createDirectorState(0);

    // Run 1: establishes main goal I -> automatically locked
    const out1 = parseDirectorOutput(
      [
        '<chronicle>',
        '【事件及时间线】',
        '• I.查清东厢亏空开始（第1天 14:00）',
        '  - 1.初次接手账册（第1天 14:30）: 发现三页缺漏。',
        '',
        '【成长线】',
        '• 林管事 :对男主提高戒备。',
        '• 双方表面客套实则互相试探。',
        '</chronicle>',
        '<director>',
        '阶段: 继续中期',
        '主线状态: 进行中',
        '当前轨道: 主线推进',
        '长期目标: I. 查清东厢亏空并揪出幕后主使',
        '中期目标: 核对近三月银库出入凭条',
        '短期目标: 套出库房小厮口风',
        '下一步: 傍晚去后巷茶寮堵小厮',
        '关键锚点: 第1天14:30发现账册缺三页；林管事已起疑',
        '本轮推进: 茶寮偶遇小厮试探口风',
        '停笔点: 停在小厮看到碎银眼神松动的一瞬',
        '</director>',
      ].join('\n'),
      { enableChronicleRecall: false },
    );
    expect(out1.ok).toBe(true);
    expect(out1.activeTrack).toBe('main');

    const state1 = applyDirectorSuccess(base, {
      runFloor: 1,
      goals: out1.goals,
      chronicle: out1.chronicle,
      activeTrack: out1.activeTrack,
      activeSubThread: out1.activeSubThread,
      mainGoalConcluded: out1.mainGoalConcluded,
      keyFacts: out1.keyFacts,
      directive: out1.directive,
      interval: 5,
      adaptive: false,
      maxInterval: 60,
      warnings: out1.warnings,
    });
    expect(state1.pinnedMainGoal).toBe('I. 查清东厢亏空并揪出幕后主使');
    expect(state1.mainGoalLocked).toBe(true);
    expect(state1.pinnedKeyFacts).toEqual(['第1天14:30发现账册缺三页', '林管事已起疑']);

    // Run 2: enters sub-thread AND model tries to silently drift 长期目标 while 主线状态: 进行中 -> blocked!
    const out2 = parseDirectorOutput(
      [
        '<director>',
        '阶段: 继续中期',
        '主线状态: 进行中',
        '当前轨道: 支线展开',
        '当前支线: 2. 雨夜留宿偏院升温',
        '长期目标: 去江南游山玩水开酒楼',
        '短期目标: 雨夜共处一室化解白日紧绷情绪',
        '本轮推进: 借烘衣近距离相处试探心意',
        '停笔点: 停在她耳根泛红别过脸的一瞬',
        '</director>',
      ].join('\n'),
      { enableChronicleRecall: false },
    );
    const state2 = applyDirectorSuccess(state1, {
      runFloor: 6,
      goals: out2.goals,
      activeTrack: out2.activeTrack,
      activeSubThread: out2.activeSubThread,
      mainGoalConcluded: out2.mainGoalConcluded,
      directive: out2.directive,
      interval: 5,
      adaptive: false,
      maxInterval: 60,
      warnings: out2.warnings,
    });
    // Locked main goal is strictly preserved!
    expect(state2.pinnedMainGoal).toBe('I. 查清东厢亏空并揪出幕后主使');
    expect(state2.goals?.long).toBe('I. 查清东厢亏空并揪出幕后主使');
    expect(state2.activeTrack).toBe('sub');
    expect(state2.activeSubThread).toBe('2. 雨夜留宿偏院升温');
    expect(state2.history.at(-1)?.warnings?.some((w) => w.includes('已拦截偏航改写'))).toBe(true);

    // Ledger & delta injection check
    const ledgerFull = formatDirectorLedgerText(state2, { audience: 'writer', currentFloor: 6 });
    expect(ledgerFull).toContain('🔒已锁定主线锚点（严禁偏航丢弃）: I. 查清东厢亏空并揪出幕后主使');
    expect(ledgerFull).toContain('🌿 当前运行轨道: 支线展开（2. 雨夜留宿偏院升温）');
    expect(ledgerFull).toContain('【事件及时间线】');
    const digests1 = computeDirectorLedgerDeliveryDigests(state2, { audience: 'writer', currentFloor: 6 });
    const deltaUnchanged = formatDirectorLedgerDeltaText(state2, { audience: 'writer', currentFloor: 7 }, digests1);
    expect(deltaUnchanged.text).not.toContain('已更新事件时间线与成长线总账');

    // Run 3: explicitly concludes Main Event I -> advances pinnedMainGoal to II!
    const out3 = parseDirectorOutput(
      [
        '<chronicle>',
        '【事件及时间线】',
        '• I.查清东厢亏空开始（第1天 14:00）',
        '  - 1.初次接手账册（第1天 14:30）: 发现三页缺漏。',
        '  - 2.雨夜留宿偏院（第1天 22:00）: 取得内院通行默契。',
        '• I.查清东厢亏空结束（第2天 09:00）: 拿到二房挪用铁证，主线第一阶段完结。',
        '• II.清明家宴当众发难开始（第2天 10:00）',
        '',
        '【成长线】',
        '• 林管事 :彻底倒向男主。',
        '• 核心同盟正式确立。',
        '</chronicle>',
        '<director>',
        '阶段: 切换中期',
        '主线状态: 已收束切换',
        '当前轨道: 主线推进',
        '长期目标: II. 清明家宴当众发难夺回掌家权',
        '短期目标: 联络大房长辈定下家宴座次',
        '本轮推进: 拜访大房递交铁证摘要',
        '停笔点: 停在长辈拍案定夺的一瞬',
        '</director>',
      ].join('\n'),
      { enableChronicleRecall: false },
    );
    const state3 = applyDirectorSuccess(state2, {
      runFloor: 11,
      goals: out3.goals,
      chronicle: out3.chronicle,
      activeTrack: out3.activeTrack,
      mainGoalConcluded: out3.mainGoalConcluded,
      directive: out3.directive,
      interval: 5,
      adaptive: false,
      maxInterval: 60,
      warnings: out3.warnings,
    });
    expect(state3.pinnedMainGoal).toBe('II. 清明家宴当众发难夺回掌家权');
    expect(state3.activeTrack).toBe('main');
    expect(state3.activeSubThread).toBeUndefined();

    const deltaUpdated = formatDirectorLedgerDeltaText(state3, { audience: 'writer', currentFloor: 11 }, digests1);
    expect(deltaUpdated.text).toContain('已更新事件时间线与成长线总账');
    expect(deltaUpdated.text).toContain('II.清明家宴当众发难开始');
  });

  it('rolls back chronicleSnapshot atomically with floors and injects macro-chronicle in sliding-window resume', () => {
    const dir = makeTempDir('tavern-chron-rollback-');
    const log = new StoryLogStore(dir);
    const key = resolveStoryKey('hero');

    const t1 = log.appendTurn(key, {
      userMessage: '第1步',
      narrative: '第1楼正文',
      memorySummary: '第1楼摘要',
      chronicleSnapshot: {
        pinnedMainGoal: 'I. 第一幕主线',
        mainGoalLocked: true,
        activeTrack: 'main',
        pinnedKeyFacts: ['第1天拿到铜钥'],
        storyChronicle: '【事件及时间线】\n• I.第一幕开始（第1天 08:00）\n\n【成长线】\n• 女主 :初识警惕',
      },
    });
    log.appendTurn(key, {
      userMessage: '第2步',
      narrative: '第2楼正文',
      memorySummary: '第2楼摘要',
      chronicleSnapshot: {
        pinnedMainGoal: 'II. 第二幕剧透主线',
        mainGoalLocked: true,
        activeTrack: 'sub',
        activeSubThread: '2. 未来支线',
        pinnedKeyFacts: ['第1天拿到铜钥', '第5天未来剧透事实'],
        storyChronicle: '【事件及时间线】\n• II.未来剧透（第5天 20:00）\n\n【成长线】\n• 女主 :未来状态',
      },
    });

    const resumedWithChron = log.formatForForkResume(log.readTurns(key), '女主', '玩家', {
      memoryPlugin: { enabled: true, recentFullFloors: 2 },
      storyChronicle: '【事件及时间线】\n• I.第一幕开始（第1天 08:00）\n\n【成长线】\n• 女主 :初识警惕',
    });
    expect(resumedWithChron).toContain('[Story Macro-Chronicle & Growth Spine · 前文事件时间线与成长线总账]');
    expect(resumedWithChron).toContain('I.第一幕开始（第1天 08:00）');

    const remaining = log.rollbackToTurn(key, t1.turnId, true);
    const dirStateAt2 = {
      ...createDirectorState(2),
      pinnedMainGoal: 'II. 第二幕剧透主线',
      mainGoalLocked: true,
      activeTrack: 'sub' as const,
      activeSubThread: '2. 未来支线',
      pinnedKeyFacts: ['第1天拿到铜钥', '第5天未来剧透事实'],
      storyChronicle: '【事件及时间线】\n• II.未来剧透（第5天 20:00）\n\n【成长线】\n• 女主 :未来状态',
    };
    const reconciled = reconcileDirectorStateOnRollback(dirStateAt2, 2, remaining)!;
    expect(reconciled.pinnedMainGoal).toBe('I. 第一幕主线');
    expect(reconciled.activeTrack).toBe('main');
    expect(reconciled.activeSubThread).toBeUndefined();
    expect(reconciled.pinnedKeyFacts).toEqual(['第1天拿到铜钥']);
    expect(reconciled.storyChronicle).not.toContain('未来剧透');
  });
});

describe('Veridis-Rewrite v3.6.3 engine & Live MCP integration', () => {
  it('purifies clichés via text/simple/regex + {{random::...}} while protecting <think_nya> and <UpdateVariable>', () => {
    const starter = createBuiltinAntiClicheRewriteDoc();
    const customDoc = normalizeRewriteDocument({
      activePreset: '测试集',
      presets: {
        测试集: {
          rules: [
            ...starter.rules!,
            {
              name: '正则与随机宏',
              enabled: true,
              subRules: [
                {
                  enabled: true,
                  mode: 'regex',
                  rewriteMode: 'program',
                  targets: ['/不由得心头一([震颤])/gu'],
                  replacements: ['心弦微$1（{{random::暗叹::微怔}}）'],
                },
              ],
            },
          ],
        },
      },
    });
    const plan = compileRewritePlan(customDoc);
    const sample = [
      '<think_nya>思考链里的瞳孔骤然一缩与空气仿佛凝固了一般绝不能被改写！</think_nya>',
      '听到这话，她瞳孔骤然一缩，嘴角勾起一抹不易察觉的弧度。空气仿佛在这一刻凝固了一般，他不由得心头一震。',
      '<UpdateVariable>_.set("备注", "倒吸了一口凉气");</UpdateVariable>',
    ].join('\n');

    const res1 = applyRewriteText(sample, plan, { rng: createDeterministicRewriteRng(42) });
    const res2 = applyRewriteText(sample, plan, { rng: createDeterministicRewriteRng(42) });
    expect(res1).toEqual(res2);
    expect(res1.replacements).toBeGreaterThanOrEqual(4);
    // Protected tags stay 100% untouched
    expect(res1.text).toContain('<think_nya>思考链里的瞳孔骤然一缩与空气仿佛凝固了一般绝不能被改写！</think_nya>');
    expect(res1.text).toContain('<UpdateVariable>_.set("备注", "倒吸了一口凉气");</UpdateVariable>');
    // Prose clichés were purified
    expect(res1.text).not.toContain('嘴角勾起一抹不易察觉的弧度');
    expect(res1.text).toMatch(/心弦微震（(?:暗叹|微怔)）/);
  });

  it('wires director_commit_reply spine anchors, story_app_save_chronicle_spine, and auto-commit rewrite over MCP', async () => {
    const dir = makeTempDir('tavern-spine-rewrite-mcp-');
    vi.resetModules();
    vi.stubEnv('TAVERN_DATA_DIR', dir);

    const storage = new TavernStorage(dir);
    storage.saveCard({
      id: 'hero',
      name: '苏晚晴',
      description: '',
      personality: '',
      scenario: '',
      firstMessage: '夜雨敲窗。',
      messageExample: '',
      systemPrompt: '',
      postHistoryInstructions: '',
      creatorNotes: '',
      tags: [],
      importedAt: new Date().toISOString(),
    });
    storage.saveConfig({ activeCardId: 'hero' });

    const { server } = await import('../src/agy/mcp-server.js');
    const client = new Client({ name: 'spine-rewrite-mcp', version: '1' });
    const [host, transport] = InMemoryTransport.createLinkedPair();
    await server.connect(host);
    await client.connect(transport);

    const appTool = (action: string, params: Record<string, unknown> = {}) =>
      client.callTool({ name: 'story_app_call', arguments: { action, params } });

    try {
      // 1) Load built-in anti-cliché ruleset & verify auto-purify on story_commit_turn
      const loaded = await appTool('story_app_import_rewrite_rules', { builtinStarter: true });
      expect(loaded.isError).not.toBe(true);

      // 2) Director Advisor commits Step 1 anchors + Step 2 dual-track branches
      const advisorRes = await client.callTool({
        name: 'director_commit_reply',
        arguments: {
          reply: '已完成定锚与主支线判轨。',
          suggestedPinnedMainGoal: 'I. 查明书斋密信真相',
          suggestedTrack: 'sub',
          suggestedSubThread: '1. 夜雨煮茶试探旧事',
          suggestedKeyFacts: ['第1夜21:00发现蜡封残片'],
          suggestedChronicle:
            '【事件及时间线】\n• I.查明书斋密信真相开始（第1夜 21:00）\n  - 1.夜雨煮茶试探旧事（第1夜 21:15）: 发现火漆印残片。\n\n【成长线】\n• 苏晚晴 :防备心略微松动。\n• 两人开始共享书斋线索。',
          suggestedBranches: [
            {
              label: '方案A：直奔暗格查信',
              track: 'main',
              direction: '趁她转身去取茶具时试探书架暗格',
            },
            {
              label: '方案B：留宿闲聊旧年私事',
              track: 'sub',
              subThreadLabel: '2. 夜雨留宿聊起往事',
              direction: '放下追问，陪她烤火煮茶拉近距离',
            },
          ],
        },
      });
      expect(advisorRes.isError).not.toBe(true);

      // 3) Commit a turn containing clichés -> rewrite engine purifies prose AND stamps chronicleSnapshot
      const commitRes = await client.callTool({
        name: 'story_commit_turn',
        arguments: {
          userMessage: '递过热茶',
          narrative:
            '<think_nya>嘴角勾起一抹不易察觉的弧度</think_nya>\n接过茶盏时，她瞳孔骤然一缩，空气仿佛凝固了一般。',
        },
      });
      expect(commitRes.isError).not.toBe(true);

      const turns = new StoryLogStore(dir).readTurns('hero');
      expect(turns).toHaveLength(1);
      expect(turns[0].narrative).toContain('<think_nya>嘴角勾起一抹不易察觉的弧度</think_nya>');
      expect(turns[0].narrative).not.toContain('瞳孔骤然一缩');
      expect(turns[0].chronicleSnapshot?.pinnedMainGoal).toBe('I. 查明书斋密信真相');
      expect(turns[0].chronicleSnapshot?.activeTrack).toBe('sub');

      // 4) Manual UI update via story_app_save_chronicle_spine
      const savedSpine = (
        await appTool('story_app_save_chronicle_spine', {
          pinnedMainGoal: 'I. 查明书斋密信真相（已锁定）',
          mainGoalLocked: true,
          activeTrack: 'main',
          activeSubThread: '',
          pinnedKeyFacts: ['第1夜21:00发现蜡封残片', '茶盏底刻有暗纹'],
          storyChronicle:
            '【事件及时间线】\n• I.查明书斋密信真相开始（第1夜 21:00）\n  - 1.递茶察看暗纹（第1夜 21:20）: 确认茶盏底暗纹。\n\n【成长线】\n• 苏晚晴 :默认男主介入调查。\n• 达成初步默契。',
        })
      ).structuredContent as { chronicleSpine: { pinnedMainGoal: string; activeTrack: string } };
      expect(savedSpine.chronicleSpine.pinnedMainGoal).toBe('I. 查明书斋密信真相（已锁定）');
      expect(savedSpine.chronicleSpine.activeTrack).toBe('main');
    } finally {
      await client.close();
      await server.close();
    }
  }, 30_000);
});
