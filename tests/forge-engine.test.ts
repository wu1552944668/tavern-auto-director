import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  applyCardFieldPatch,
  applyLorebookPatchOps,
  compileForgeLorebookEntries,
  ForgeStore,
  lintForgeLorebookEntries,
  simulateLorebookTrigger,
} from '../src/core/forge-engine.js';
import { TavernStorage } from '../src/core/storage.js';
import { handlePreInvocation } from '../src/agy/hook-pre-invocation.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-forge-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('World-Forge (/forge) Isolation, 6-Tier Compiler, Linter & Hongloumeng Pipeline', () => {
  it('strictly isolates /forge windows from /rp story-writer dispatch', () => {
    const dir = makeTempDir();
    const storage = new TavernStorage(dir);
    storage.saveCard({
      id: 'card_hlm',
      name: '林黛玉',
      description: '姑苏林氏孤女',
      personality: '敏感聪慧，孤高自许',
      scenario: '荣国府初见',
      firstMessage: '步步留心，时时在意。',
      alternateGreetings: [],
      messageExample: '',
      systemPrompt: '',
      postHistoryInstructions: '',
      creatorNotes: '',
      tags: [],
      importedAt: new Date().toISOString(),
    });
    storage.saveConfig({ activeCardId: 'card_hlm', enabled: true, directorMode: true });

    // Activate /rp first, then switch this window to /forge
    handlePreInvocation({ conversationId: 'conv_forge_1', lastUserInput: '/rp', invocationNum: 1 }, storage);
    expect(storage.getSession('conv_forge_1').rpModeActive).toBe(true);

    handlePreInvocation({ conversationId: 'conv_forge_1', lastUserInput: '/forge', invocationNum: 2 }, storage);
    const sess = storage.getSession('conv_forge_1');
    expect(sess.forgeModeActive).toBe(true);
    expect(sess.rpModeActive).toBe(false);

    // Normal discussion in /forge must NEVER trigger story-writer dispatch
    const res = handlePreInvocation(
      { conversationId: 'conv_forge_1', lastUserInput: '先理清红楼梦的家族财政与历史观', invocationNum: 3 },
      storage,
    );
    expect(res.injectSteps).toBeUndefined();

    handlePreInvocation({ conversationId: 'conv_forge_1', lastUserInput: '/forge off', invocationNum: 4 }, storage);
    expect(storage.getSession('conv_forge_1').forgeModeActive).toBe(false);
  });

  it('compiles 6-tier lorebook entries and catches duplicate/missing trigger keys', () => {
    const entries = compileForgeLorebookEntries([
      {
        layer: 'character',
        comment: '林黛玉',
        keys: ['黛玉', '林姑娘', '颦儿', '潇湘妃子'],
        content: '姑苏巡盐御史林如海之女，孤高自许，目无下尘，口齿尖利而内怀真情。',
      },
      {
        layer: 'world_canon',
        comment: '荣宁二府与四大家族护官符',
        keys: ['贾府', '荣国府', '宁国府', '护官符'],
        constant: true,
        content: '贾史王薛一损俱损、一荣俱荣；表象烈火烹油、鲜花着锦，内里安富尊荣者尽多，运筹谋划者无一。',
      },
      {
        layer: 'timeline',
        comment: '原著基线时间锚点',
        keys: [],
        content: '第二回冷子兴演说荣国府；第三回林黛玉抛父进京都；第四回葫芦僧乱判葫芦案。',
      },
      {
        layer: 'divergence',
        comment: '变动切面：林如海晚逝三年（客观变动）',
        keys: [],
        content: '一阶影响：林家盐政家产未遭贾琏经手暗损，黛玉在府中经济独立、有外家实权倚仗；二阶影响：王夫人与薛家推行金玉良缘的阻力倍增，贾母护孙更具底气。',
      },
      {
        layer: 'style_voice',
        comment: '红楼文风与主旨圣经',
        keys: [],
        content: '半文半白京味白话，草蛇灰线、伏脉千里；忌现代网络流行语与直白说教，情绪须藏于礼数、眼神与诗词机锋之中。',
      },
      {
        layer: 'arc_optional',
        comment: '元妃省亲与大观园落成（阶段档案）',
        keys: ['省亲', '大观园', '元春'],
        content: '元春晋封凤藻宫尚书加封贤德妃，贾府大兴土木筑大观园，财政自此急剧透支。',
      },
    ]);

    expect(entries[0].position).toBe('before_char');
    expect(entries[1].position).toBe('after_char');
    expect(entries[2].position).toBe('in_chat');
    expect(entries[2].depth).toBe(999);
    expect(entries[3].depth).toBe(4);
    expect(entries[4].depth).toBe(2);
    expect(entries[5].enabled).toBe(false);

    expect(lintForgeLorebookEntries(entries)).toHaveLength(0);

    // Verify linter catches copy-pasted duplicate keys & missing selective keys
    const badEntries = compileForgeLorebookEntries([
      { layer: 'character', comment: '角色A', keys: ['达芙妮', '暴食'], content: '内容A' },
      { layer: 'character', comment: '角色B', keys: ['暴食', '达芙妮'], content: '内容B' },
      { layer: 'character', comment: '无键角色', keys: [], content: '永远触发不了' },
    ]);
    const warnings = lintForgeLorebookEntries(badEntries);
    expect(warnings.some((w) => w.code === 'DUPLICATE_KEY_SET')).toBe(true);
    expect(warnings.some((w) => w.code === 'MISSING_TRIGGER_KEYS')).toBe(true);
  });

  it('runs a full Hongloumeng ForgeStore workflow with Plan -> Backup -> Apply', () => {
    const dir = makeTempDir();
    const forge = new ForgeStore(dir);
    const meta = forge.initProject({
      id: 'hongloumeng',
      title: '红楼梦',
      mediaType: 'novel',
      eraAndHistory: '明清之际勋贵世家由盛转衰的宗法礼教社会，表象盛世而内囊已尽',
      themeAndTone: '繁华落尽、真情与礼教的张力；草蛇灰线、含蓄克制',
    });
    expect(meta.id).toBe('hongloumeng');

    forge.saveArtifact('hongloumeng', {
      kind: 'provenance',
      title: '前三回核心材料索引',
      content: '第二回：冷子兴演说荣国府揭示“外面的架子虽未甚倒，内囊却也尽上来了”；第三回：黛玉入府“步步留心，时时在意”。',
      sourceRefs: ['第二回', '第三回'],
    });
    forge.saveArtifact('hongloumeng', {
      kind: 'divergence',
      title: '客观变动：林如海晚逝三年',
      content: '林如海在扬州盐政任上多撑三年并提前妥善安置林氏宗族与陪嫁田产，改变黛玉“寄人篱下”的底层处境。',
      sourceRefs: ['第二回', '第十四回'],
    });

    const proposal = forge.stageLorebookProposal({
      projectId: 'hongloumeng',
      targetId: 'hlm_canon_whatif',
      targetName: '红楼梦·原作还原与变动世界书',
      summary: '基于前三回考据与林如海晚逝三年变动切面生成的 6 层世界书草案',
      entries: [
        {
          layer: 'world_canon',
          comment: '贾府礼法与财政实情',
          keys: ['贾府', '荣国府'],
          constant: true,
          content: '外架未倒、内囊渐空，日常起居极讲长幼尊卑与礼数分寸。',
        },
        {
          layer: 'divergence',
          comment: '林如海晚逝三年切面',
          keys: [],
          content: '林家尚有实权与完整家产，黛玉底气更足但仍保有清高敏感本性。',
        },
        {
          layer: 'style_voice',
          comment: '红楼白话文风与OOC禁区',
          keys: [],
          content: '用清代世情白话，忌现代心理学术语与网文腔，对白藏锋不露骨。',
        },
      ],
    });

    expect(proposal.status).toBe('pending');
    expect(proposal.lintWarnings).toHaveLength(0);
    expect(proposal.lorebookEntries).toHaveLength(3);

    const backupPath = forge.saveBackup('hongloumeng', 'lorebook', 'hlm_canon_whatif', {
      id: 'hlm_canon_whatif',
      name: '旧版',
      scanDepth: 4,
      tokenBudget: 2048,
      recursiveScanning: true,
      maxRecursionSteps: 3,
      entries: [],
      importedAt: new Date().toISOString(),
    });
    expect(fs.existsSync(backupPath)).toBe(true);
  });

  it('simulates keyword/constant/recursion triggers and applies incremental lorebook & card patches', () => {
    const entries = compileForgeLorebookEntries([
      { layer: 'world_canon', comment: '基础世界观', keys: [], constant: true, content: '冬木市圣杯战争总纲。' },
      { layer: 'world_canon', comment: 'EJS预处理脚本', keys: [], constant: true, content: '@@preprocessing\n<% const big = "' + 'x'.repeat(12000) + '"; %>' },
      { layer: 'character', comment: '远坂凛-人设', keys: ['远坂凛', '凛'], content: '优等生魔术师，常与红A搭档。' },
      { layer: 'character', comment: '红A-人设', keys: ['红A', 'Archer'], content: '弓兵从者。' },
    ]);

    const noRec = simulateLorebookTrigger(entries, '远坂凛走出了教室。', { allowRecursion: false });
    expect(noRec.constantEntries).toHaveLength(2);
    expect(noRec.dynamicScriptEntries).toHaveLength(1);
    expect(noRec.staticConstantChars).toBe('冬木市圣杯战争总纲。'.length);
    expect(noRec.warnings).toHaveLength(0);
    expect(noRec.triggeredEntries.map((t) => t.comment)).toEqual(['【角色】远坂凛-人设']);
    expect(noRec.recursionHits).toBe(0);

    const withRec = simulateLorebookTrigger(entries, '远坂凛走出了教室。', { allowRecursion: true });
    expect(withRec.triggeredEntries.map((t) => t.comment)).toEqual(['【角色】远坂凛-人设', '【角色】红A-人设']);
    expect(withRec.recursionHits).toBe(1);

    const patched = applyLorebookPatchOps(entries, [
      { op: 'add', comment: '远坂凛-NSFW档案', keys: ['远坂凛'], content: '绿灯按需触发私密设定' },
      { op: 'toggle', comment: '【角色】红A-人设', enabled: false },
    ]);
    expect(patched.appliedCount).toBe(2);
    expect(patched.entries.some((e) => e.comment === '远坂凛-NSFW档案')).toBe(true);
    expect(patched.entries.find((e) => e.comment === '【角色】红A-人设')?.enabled).toBe(false);

    const card = applyCardFieldPatch(
      {
        id: 'rin',
        name: '远坂凛',
        description: '旧设定',
        personality: '傲娇',
        scenario: '冬木市',
        firstMessage: '开场白一',
        alternateGreetings: ['开场白二'],
        mesExample: '',
        systemPrompt: '',
        postHistoryInstructions: '',
        tags: [],
        importedAt: new Date().toISOString(),
      },
      {
        description: '新设定',
        greetingOps: [
          { op: 'update', index: 1, content: '微调后的开场白二' },
          { op: 'add', content: '新增开场白三' },
        ],
      },
    );
    expect(card.description).toBe('新设定');
    expect(card.firstMessage).toBe('开场白一');
    expect(card.alternateGreetings).toEqual(['微调后的开场白二', '新增开场白三']);
  });
});
