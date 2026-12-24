import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import {
  classifyCharacterMatrixForWriter,
  extractAndStripCharacterStateUpdates,
  formatActivePhasedStagePromptBlock,
  formatCharacterMatrixPromptBlock,
  mergeCharacterMatrix,
  normalizePhasedStages,
} from '../src/core/character-matrix.js';
import {
  applyDirectorSuccess,
  createDirectorState,
  formatDirectorLedgerText,
  parseDirectorOutput,
} from '../src/core/story-director.js';
import { buildPlotPlannerPrompt } from '../src/core/plot-planner.js';
import { DEFAULT_PLOT_PLANNER_CONFIG } from '../src/core/table-db-types.js';
import { buildDefaultTableTemplate } from '../src/core/table-db-defaults.js';
import { captureTableFloorSnapshot, createStoryTableDatabaseState } from '../src/core/table-db-engine.js';
import { exportNovelAsEpub } from '../src/core/epub-exporter.js';
import { StoryLogStore, resolveStoryKey } from '../src/core/story-log.js';
import { TavernStorage } from '../src/core/storage.js';
import { buildWriterTicketInjection } from '../src/agy/hook-session-start.js';
import { handlePreInvocation } from '../src/agy/hook-pre-invocation.js';
import { buildTurnDelta, markTurnDeltaDelivered } from '../src/agy/turn-delta.js';

const tempDirs: string[] = [];
const children: ChildProcessWithoutNullStreams[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-char-matrix-'));
  tempDirs.push(dir);
  return dir;
}

/** Minimal ZIP Central Directory reader to inspect EPUB XML contents without external dependencies. */
function readZipEntriesUtf8(zipBuf: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let offset = 0;
  while (offset + 30 <= zipBuf.length) {
    const sig = zipBuf.readUInt32LE(offset);
    if (sig !== 0x04034b50) break;
    const method = zipBuf.readUInt16LE(offset + 8);
    const compSize = zipBuf.readUInt32LE(offset + 18);
    const nameLen = zipBuf.readUInt16LE(offset + 26);
    const extraLen = zipBuf.readUInt16LE(offset + 28);
    const name = zipBuf.subarray(offset + 30, offset + 30 + nameLen).toString('utf8');
    const dataStart = offset + 30 + nameLen + extraLen;
    const compData = zipBuf.subarray(dataStart, dataStart + compSize);
    const raw = method === 0 ? compData : zlib.inflateRawSync(compData);
    out[name] = raw.toString('utf8');
    offset = dataStart + compSize;
  }
  return out;
}

class StdioMcpClient {
  private nextId = 1;
  private buf = '';
  private pending = new Map<number, (msg: Record<string, unknown>) => void>();

  constructor(private readonly proc: ChildProcessWithoutNullStreams) {
    proc.stdout.on('data', (chunk: Buffer) => {
      this.buf += chunk.toString('utf8');
      const lines = this.buf.split('\n');
      this.buf = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const obj = JSON.parse(line) as Record<string, unknown>;
          const id = obj.id as number | undefined;
          if (typeof id === 'number' && this.pending.has(id)) {
            const resolve = this.pending.get(id)!;
            this.pending.delete(id);
            resolve(obj);
          }
        } catch {
          // ignore non-json log lines
        }
      }
    });
  }

  request(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP timeout waiting for ${method} (id=${id})`));
      }, 6000);
      this.pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  async callTool(
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<{ text: string; structured: Record<string, unknown> }> {
    const resp = await this.request('tools/call', { name, arguments: args });
    const result = (resp.result ?? {}) as {
      content?: Array<{ type: string; text?: string }>;
      structuredContent?: Record<string, unknown>;
    };
    return {
      text: result.content?.[0]?.text ?? '',
      structured: result.structuredContent ?? {},
    };
  }
}

afterEach(() => {
  while (children.length > 0) {
    try {
      children.pop()!.kill();
    } catch {
      // ignore
    }
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('6-Layer Character Node Matrix & Phased Stage Blueprint (Underlying Engine)', () => {
  it('merges partial 6-layer updates, enforces locked protection against AI overwrites, and strips <char_state_update>', () => {
    const initial = mergeCharacterMatrix(
      undefined,
      [
        {
          name: '霞之丘诗羽',
          roleTag: '核心女主 / 轻小说作家',
          longTermPursuit: '写出超越《恋爱节拍器》的新卷并守住创作者尊严',
          shortTermGoal: '周五截稿日前敲定第三章大纲，拒绝无关社团杂事',
          immediateWorryAndGrudge: '上次提案被敷衍打断，心里压着火气没消',
          dailyNeedsAndCircle: '每天下午去固定咖啡馆码字，晚上和町田苑子通电话对稿',
          knowledgeAndBlindSpots: '只知道社团招新受阻，不知道英梨梨私下也在赶原画稿',
          locked: true,
        },
        {
          name: '泽村·斯潘塞·英梨梨',
          roleTag: '同人画师',
          longTermPursuit: '画技得到真正认可',
          shortTermGoal: '赶完夏Comi新刊线稿',
          immediateWorryAndGrudge: '熬夜犯困且嫌弃有人迟到',
          dailyNeedsAndCircle: '放学先去美术室，周末泡同人圈群聊',
          knowledgeAndBlindSpots: '不知道诗羽的新书题材与社团企划撞车',
        },
      ],
      2,
      { fromUserUi: true },
    );

    expect(initial).toHaveLength(2);
    expect(initial[0].locked).toBe(true);

    // Automated writer emits `<char_state_update>` attempting to overwrite BOTH locked Utaha and unlocked Eriri
    const writerRaw = [
      '美术室外的夕阳斜照在走廊上，英梨梨把画笔往桌上一拍，气鼓鼓地别过脸去。',
      '<char_state_update>',
      '[角色: 霞之丘诗羽]',
      '眼下烦恼与情绪疙瘩: 自动原谅了一切（由于被锁定，此条绝不应覆盖用户设定！）',
      '[角色: 泽村·斯潘塞·英梨梨]',
      '眼下烦恼与情绪疙瘩: 发现对方居然忘了约好的看稿时间，正在耍小脾气冷战',
      '认知视角与盲区: 偶然瞥见桌上的文稿封面，开始怀疑诗羽也在掺和企划',
      '</char_state_update>',
    ].join('\n');

    const extracted = extractAndStripCharacterStateUpdates(writerRaw);
    expect(extracted.strippedText).toBe(
      '美术室外的夕阳斜照在走廊上，英梨梨把画笔往桌上一拍，气鼓鼓地别过脸去。',
    );
    expect(extracted.updates).toHaveLength(2);

    const afterAiMerge = mergeCharacterMatrix(initial, extracted.updates, 3);
    // Locked Utaha remains 100% untouched
    expect(afterAiMerge[0].immediateWorryAndGrudge).toBe('上次提案被敷衍打断，心里压着火气没消');
    // Unlocked Eriri updates touched layers while preserving untouched longTermPursuit & dailyNeedsAndCircle
    expect(afterAiMerge[1].immediateWorryAndGrudge).toContain('耍小脾气冷战');
    expect(afterAiMerge[1].knowledgeAndBlindSpots).toContain('开始怀疑诗羽也在掺和企划');
    expect(afterAiMerge[1].longTermPursuit).toBe('画技得到真正认可');
    expect(afterAiMerge[1].updatedAtFloor).toBe(3);

    // Explicit user UI edit (`fromUserUi: true`) CAN update a locked character
    const afterUserEdit = mergeCharacterMatrix(
      afterAiMerge,
      [{ name: '霞之丘诗羽', immediateWorryAndGrudge: '收到诚恳道歉与黑咖啡赔罪后火气消了一半' }],
      3,
      { fromUserUi: true },
    );
    expect(afterUserEdit[0].immediateWorryAndGrudge).toBe('收到诚恳道歉与黑咖啡赔罪后火气消了一半');
  });

  it('parses Two-Step <characters> -> <director> output and injects matrix + active phased stage into writer context', () => {
    const rawDirectorText = [
      '<think>先锚定人物各自的日程与情绪，再推导碰撞</think>',
      '<characters>',
      '### 安达樱（高一学生）',
      '- 长线追求: 找到能让自己安心停留的归属位置',
      '- 短期目的: 今天午休想独自在体育馆二楼占住安静角落喝茶',
      '- 眼下烦恼与情绪疙瘩: 昨晚发出的消息没收到回复，嘴上不说但心里闷闷的',
      '- 日常需求与自有圈子: 放学要去中华料理店打工，不想被临时拉去逛街',
      '- 认知视角与盲区: 不知道岛村其实手机没电关机了',
      '</characters>',
      '<director>',
      '阶段: 第一幕·二楼偶遇与打工冲突',
      '长期目标: 两人在各自生活节奏碰撞中慢慢试探边界',
      '中期目标: 处理放学打工与临时邀约的小摩擦',
      '短期目标: 午休二楼重逢时带着隔夜小闷气试探彼此',
      '下一步: 午休铃响后在二楼楼梯口碰面',
      '本轮推进: 安达因隔夜未回消息而语气冷淡别扭，绝不轻易顺从临时改期要求',
      '伏笔: 料理店排班表装在口袋里',
      '禁则: 严禁一见面就自动消气贴贴',
      '下次刷新: 8',
      '</director>',
    ].join('\n');

    const parsed = parseDirectorOutput(rawDirectorText, {
      enableChronicleRecall: false,
      adaptive: true,
      maxInterval: 40,
    });
    expect(parsed.ok).toBe(true);
    expect(parsed.characterUpdates).toHaveLength(1);
    expect(parsed.characterUpdates?.[0].name).toBe('安达樱');
    expect(parsed.characterUpdates?.[0].dailyNeedsAndCircle).toContain('中华料理店打工');

    let dirState = createDirectorState(0);
    dirState = applyDirectorSuccess(dirState, {
      runFloor: 4,
      goals: parsed.goals,
      directive: parsed.directive,
      nextRefresh: parsed.nextRefresh,
      interval: 10,
      adaptive: true,
      maxInterval: 40,
      characterUpdates: parsed.characterUpdates,
    });
    dirState.phasedPlan = {
      masterObjective: '双人日常拉扯与打工排班风波',
      stages: normalizePhasedStages([
        {
          title: '隔夜闷气与二楼试探',
          objective: '午休重逢时的情绪惯性碰撞',
          targetChapters: 3,
          completedChapters: 1,
          status: 'active',
          chapterBeats: ['第1章：体育馆二楼的沉默便当'],
        },
        {
          title: '夏祭排班取舍',
          objective: '远期粗纲占位',
          targetChapters: 3,
          status: 'pending',
          chapterBeats: [],
        },
      ]),
      updatedAt: new Date().toISOString(),
    };

    const ledgerText = formatDirectorLedgerText(dirState);
    expect(ledgerText).toContain('当前节点全员分层状态矩阵');
    expect(ledgerText).toContain('严禁隔轮/隔章自动清零原谅');
    expect(ledgerText).toContain('中华料理店打工');
    expect(ledgerText).toContain('当前推进阶段：第 1/2 幕《隔夜闷气与二楼试探》（进度 1/3 章）');
    expect(ledgerText).toContain('[Director Ledger]');
    expect(ledgerText).toContain('<char_state_update>');

    // Verify normal `/rp` writer ticket injection (`hook-session-start.ts`) receives the underlying matrix!
    const dir = makeTempDir();
    const storage = new TavernStorage(dir);
    storage.saveCard({
      id: 'card_adachi',
      name: '安达樱',
      description: '高一女生',
      personality: '清冷别扭',
      scenario: '体育馆二楼',
      firstMessage: '……你来了。',
      alternateGreetings: [],
      mesExample: '',
      systemPrompt: '',
      postHistoryInstructions: '',
      tags: [],
      importedAt: new Date().toISOString(),
    });
    storage.saveConfig({ enabled: true, activeCardId: 'card_adachi', directorMode: true });
    storage.setWindowBinding('conv_rp_1', { cardId: 'card_adachi', slotId: 'default' });
    const sess = storage.getSession('conv_rp_1');
    sess.rpModeActive = true;
    storage.saveSession(sess);

    const storyKey = resolveStoryKey('card_adachi', 'default');
    storage.saveStoryDirectorState(storyKey, dirState);

    const ticket = storage.createDispatchTicket({
      conversationId: 'conv_rp_1',
      cardId: 'card_adachi',
      slotId: 'default',
      input: '我推门走上二楼，随口叫她放学陪我去买东西。',
      dispatchedAt: Date.now(),
    });
    const writerOut = buildWriterTicketInjection(ticket, 'writer_conv_1', storage);
    const writerPrompt = writerOut.injectSteps?.[0]?.systemMessage?.systemMessage ?? '';
    expect(writerPrompt).toContain('当前节点全员分层状态矩阵');
    expect(writerPrompt).toContain('中华料理店打工');
    expect(writerPrompt).toContain('严禁媚 {{user}}');
  });

  it('runs Phased Stage auto-cruise via live MCP server, auto-brakes at stage_checkpoint, advances active stage, and exports 2-level EPUB TOC', async () => {
    const serverEntry = path.resolve(process.cwd(), 'dist/agy/mcp-server.js');
    if (!fs.existsSync(serverEntry)) {
      execSync('npm run build:backend', { cwd: process.cwd(), stdio: 'pipe' });
    }
    expect(fs.existsSync(serverEntry)).toBe(true);

    const dataDir = makeTempDir();
    const storage = new TavernStorage(dataDir);
    storage.saveCard({
      id: 'card_phased',
      name: '诗羽',
      description: '新锐轻小说作家',
      personality: '毒舌独立，看重截稿日与作品尊严',
      scenario: '放学后的社团教室与咖啡馆',
      firstMessage: '有话快说，我五点还要去和编辑对稿。',
      alternateGreetings: [],
      mesExample: '',
      systemPrompt: '',
      postHistoryInstructions: '',
      tags: [],
      importedAt: new Date().toISOString(),
    });
    storage.saveConfig({ activeCardId: 'card_phased', enabled: true, directorMode: true });
    storage.setWindowBinding('conv_phased', { cardId: 'card_phased', slotId: 'default' });
    const sess = storage.getSession('conv_phased');
    sess.rpModeActive = true;
    storage.saveSession(sess);

    const proc = spawn('node', [serverEntry], {
      env: { ...process.env, TAVERN_DATA_DIR: dataDir },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    children.push(proc);
    const client = new StdioMcpClient(proc);

    await client.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'phased-e2e', version: '1.0' },
    });

    // Step 1 & Step 2: Director Advisor commits suggestedCharacterMatrix + suggestedPhasedPlan (2 stages, 2 chapters in Stage 1)
    const dirReply = await client.callTool('director_commit_reply', {
      conversationId: 'conv_phased',
      reply: '已先锚定诗羽的截稿生活状态卡，再按近细远粗拆出两幕推演蓝图。',
      suggestedCharacterMatrix: [
        {
          name: '诗羽',
          roleTag: '轻小说作家',
          longTermPursuit: '完成新卷转型力作',
          shortTermGoal: '守住本周五的编辑部截稿线',
          immediateWorryAndGrudge: '卡在第三章转折，心情烦躁不想被人打扰',
          dailyNeedsAndCircle: '每天傍晚与责编町田苑子在咖啡馆碰头',
          knowledgeAndBlindSpots: '还不知道学校场地申请被驳回',
        },
      ],
      suggestedPhasedPlan: {
        masterObjective: '新刊截稿危机与社团企划分歧的真实碰撞',
        chosenRouteLabel: '独立创作优先线',
        stopOnCriticalDice: false,
        stages: [
          {
            stageId: 'st_1',
            title: '截稿前夜的闭门羹',
            objective: '社团催稿与个人出版截稿日的正面冲突',
            targetChapters: 2,
            status: 'active',
            chapterBeats: [
              '第1章：咖啡馆独自赶稿时遭遇不合时宜的催促，诗羽冷淡回绝',
              '第2章：编辑部临时改期引发连锁摩擦，双方各自坚持底线',
            ],
          },
          {
            stageId: 'st_2',
            title: '夏祭印厂风波',
            objective: '根据第一幕碰撞结果与骰子变数待展开',
            targetChapters: 2,
            status: 'pending',
            chapterBeats: [],
          },
        ],
      },
    });
    expect(dirReply.structured.ok).toBe(true);
    const storyKey = resolveStoryKey('card_phased', 'default');
    const initialDirState = storage.getStoryDirectorState(storyKey);
    expect(initialDirState?.characterMatrix).toHaveLength(1);
    expect(initialDirState?.phasedPlan?.stages).toHaveLength(2);

    // Start Stage 1 (`st_1`, 2 chapters)
    const prepStage1 = await client.callTool('story_prepare_auto_run', {
      conversationId: 'conv_phased',
      direction: '第一幕：截稿前夜的闭门羹',
      beats: [
        '第1章：咖啡馆独自赶稿时遭遇催促',
        '第2章：编辑部临时改期引发摩擦',
      ],
      turnMode: 'fixed',
      requestedTurns: 2,
      maxTurns: 2,
      randomIntensity: 'off',
      stopOnCriticalDice: false,
      stageId: 'st_1',
      stageIndex: 1,
      stageTitle: '截稿前夜的闭门羹',
    });
    expect(prepStage1.structured.ok).toBe(true);

    // Stage 1, Chapter 1
    const s1 = await client.callTool('story_stage_auto_turn', { conversationId: 'conv_phased' });
    expect(s1.structured.status).toBe('staged');
    const c1 = await client.callTool('story_commit_turn', {
      conversationId: 'conv_phased',
      narrative:
        '## 第1章 · 黑咖啡与闭门羹\n\n诗羽盯着笔记本屏幕，连头都没抬就把社团企划书推了回去。\n\n<char_state_update>\n[角色: 诗羽]\n眼下烦恼与情绪疙瘩: 赶稿被打断后冷脸下了逐客令，烦躁感升级\n</char_state_update>',
      focusRole: '诗羽',
      neutralBrief: '咖啡馆回绝企划',
      brakeSignal: 'none',
    });
    expect(c1.text).toContain('AUTO-RUN CONTINUE: 1/2');

    // Stage 1, Chapter 2 -> reaches targetChapters=2 -> MUST brake with `stage_checkpoint` & promote Stage 2 to `active`!
    const s2 = await client.callTool('story_stage_auto_turn', { conversationId: 'conv_phased' });
    expect(s2.structured.status).toBe('staged');
    const c2 = await client.callTool('story_commit_turn', {
      conversationId: 'conv_phased',
      narrative:
        '## 第2章 · 町田小姐的加急电话\n\n深夜的便利店外，诗羽挂断责编电话，独自决定先保住文库本终稿。\n\n<char_state_update>\n[角色: 诗羽]\n眼下烦恼与情绪疙瘩: 与责编敲定加急方案，决定彻底搁置社团邀约\n</char_state_update>',
      focusRole: '诗羽',
      neutralBrief: '深夜决定优先保住文库本',
      brakeSignal: 'none',
    });
    expect(c2.text).toContain('AUTO-RUN BRAKE: stage_checkpoint');

    const updatedDirState = storage.getStoryDirectorState(storyKey);
    expect(updatedDirState?.characterMatrix?.[0].immediateWorryAndGrudge).toContain('彻底搁置社团邀约');
    expect(updatedDirState?.phasedPlan?.stages[0].status).toBe('completed');
    expect(updatedDirState?.phasedPlan?.stages[0].completedChapters).toBe(2);
    expect(updatedDirState?.phasedPlan?.stages[1].status).toBe('active');

    // Append 1 chapter in Stage 2 and verify 2-level hierarchical EPUB TOC (`第1幕` -> `第1章/第2章`, `第2幕` -> `第3章`)
    const storyLog = new StoryLogStore(dataDir);
    storyLog.appendTurn(storyKey, {
      narrative: '## 第3章 · 印厂清晨的意外重逢\n\n清晨细雨里，印厂门口排起了长队。',
      stageIndex: 2,
      stageTitle: '夏祭印厂风波',
    });
    const allTurns = storyLog.readTurns(storyKey);
    expect(allTurns).toHaveLength(3);
    expect(allTurns[0].narrative).not.toContain('<char_state_update>');
    expect(allTurns[0].stageTitle).toBe('截稿前夜的闭门羹');
    expect(allTurns[2].stageTitle).toBe('夏祭印厂风波');

    const epub = exportNovelAsEpub({
      bookTitle: '诗羽推演录',
      includeOpeningAsPrologue: false,
      turns: allTurns,
    });
    const files = readZipEntriesUtf8(epub.buffer);
    expect(files['OEBPS/toc.ncx']).toContain('name="dtb:depth" content="2"');
    expect(files['OEBPS/toc.ncx']).toContain('第1幕 · 截稿前夜的闭门羹');
    expect(files['OEBPS/toc.ncx']).toContain('第2幕 · 夏祭印厂风波');
    expect(files['OEBPS/nav.xhtml']).toContain('<strong>第1幕 · 截稿前夜的闭门羹</strong>');
    expect(files['OEBPS/nav.xhtml']).toContain('第1章 · 黑咖啡与闭门羹');
    expect(files['OEBPS/nav.xhtml']).toContain('<strong>第2幕 · 夏祭印厂风波</strong>');
    expect(files['OEBPS/nav.xhtml']).toContain('第3章 · 印厂清晨的意外重逢');

    // Roll back to Floor #1 (`inclusive: true` on turn 1 -> drops #2 and #3):
    // MUST atomically revert characterMatrix to Floor #1 AND revert Stage 1 to active (1/2) & Stage 2 to pending!
    await client.callTool('story_app_call', {
      action: 'story_app_rollback_turn',
      params: {
        conversationId: 'conv_phased',
        turnId: allTurns[0].turnId,
        inclusive: true,
      },
    });
    const afterRollbackTo1 = storage.getStoryDirectorState(storyKey);
    expect(afterRollbackTo1?.characterMatrix?.[0].immediateWorryAndGrudge).toContain('冷脸下了逐客令');
    expect(afterRollbackTo1?.phasedPlan?.stages[0].status).toBe('active');
    expect(afterRollbackTo1?.phasedPlan?.stages[0].completedChapters).toBe(1);
    expect(afterRollbackTo1?.phasedPlan?.stages[1].status).toBe('pending');
    expect(afterRollbackTo1?.phasedPlan?.stages[1].completedChapters).toBe(0);

    // Re-roll Floor #1 (`inclusive: false` on turn 1 -> 0 floors left):
    // MUST atomically revert characterMatrix all the way back to Floor #0 baseline!
    await client.callTool('story_app_call', {
      action: 'story_app_rollback_turn',
      params: {
        conversationId: 'conv_phased',
        turnId: allTurns[0].turnId,
        inclusive: false,
      },
    });
    const afterRollbackTo0 = storage.getStoryDirectorState(storyKey);
    expect(afterRollbackTo0?.characterMatrix?.[0].immediateWorryAndGrudge).toBe(
      '卡在第三章转折，心情烦躁不想被人打扰',
    );
    expect(afterRollbackTo0?.phasedPlan?.stages[0].status).toBe('active');
    expect(afterRollbackTo0?.phasedPlan?.stages[0].completedChapters).toBe(0);
  }, 25_000);

  it('applies 3-tier on-demand character filtering for story-writer while keeping full view for director-advisor', () => {
    const dir = makeTempDir();
    const storage = new TavernStorage(dir);
    const storyLog = new StoryLogStore(dir);

    storage.saveCard({
      id: 'card_ensemble',
      name: '社团群像',
      description: '校园创作社团群像',
      personality: '多角色各自独立',
      scenario: '放学后的视听教室',
      firstMessage: '放学铃声响起，霞之丘诗羽与泽村·斯潘塞·英梨梨在视听教室短暂碰了面。',
      alternateGreetings: [],
      mesExample: '',
      systemPrompt: '',
      postHistoryInstructions: '',
      tags: [],
      importedAt: new Date().toISOString(),
    });
    storage.saveConfig({ enabled: true, activeCardId: 'card_ensemble', directorMode: true });
    storage.setWindowBinding('conv_ens', { cardId: 'card_ensemble', slotId: 'default' });
    const sess = storage.getSession('conv_ens');
    sess.rpModeActive = true;
    storage.saveSession(sess);

    const storyKey = resolveStoryKey('card_ensemble', 'default');
    let dirState = createDirectorState(0);
    dirState.characterMatrix = mergeCharacterMatrix(
      undefined,
      [
        {
          name: '霞之丘诗羽',
          roleTag: '轻小说作家',
          longTermPursuit: '诗羽的专属长线文库本执念',
          shortTermGoal: '今晚在咖啡馆改完第三章',
          immediateWorryAndGrudge: '嫌弃企划书太粗糙',
          dailyNeedsAndCircle: '每晚与町田小姐通电话',
          knowledgeAndBlindSpots: '诗羽专属盲区标记',
        },
        {
          name: '泽村·斯潘塞·英梨梨',
          roleTag: '同人画师',
          longTermPursuit: '英梨梨专属长线画技执念',
          shortTermGoal: '躲在美术室赶夏Comi原画',
          immediateWorryAndGrudge: '还在生昨天迟到的闷气',
          dailyNeedsAndCircle: '同人画师群聊摸鱼',
          knowledgeAndBlindSpots: '英梨梨专属盲区标记',
        },
        {
          name: '冰堂美智留',
          roleTag: '乐队主唱',
          longTermPursuit: '美智留专属乐队执念',
          shortTermGoal: '在地下Livehouse排练新曲',
          immediateWorryAndGrudge: '吉它弦断了',
          dailyNeedsAndCircle: '冰堂乐队朋友圈',
          knowledgeAndBlindSpots: '美智留专属盲区标记',
        },
        {
          name: '波岛出海',
          roleTag: '学妹画师',
          longTermPursuit: '出海专属执念',
          shortTermGoal: '准备漫展摊位',
          immediateWorryAndGrudge: '暂无',
          dailyNeedsAndCircle: '放学练习速写',
          knowledgeAndBlindSpots: '出海专属盲区标记',
          presenceMode: 'dormant',
        },
      ],
      0,
      { fromUserUi: true },
    );
    storage.saveStoryDirectorState(storyKey, dirState);

    // Floor #1 mentions Eriri & Utaha; Floors #2 and #3 ONLY mention Utaha (and出海 is dormant, 美智留 never debuted!)
    storyLog.appendTurn(storyKey, {
      userMessage: '打个招呼',
      narrative: '英梨梨哼了一声背起画袋先去美术室了，只留下诗羽坐在窗边。',
    });
    storyLog.appendTurn(storyKey, {
      userMessage: '坐到诗羽对面',
      narrative: '诗羽合上笔记本电脑，端起微凉的红茶。',
    });
    storyLog.appendTurn(storyKey, {
      userMessage: '和诗羽聊第三章大纲',
      narrative: '诗羽挑了挑眉，把打印稿推过桌面；远处走廊有人顺口提了一句波岛出海的名字。',
    });

    // 1. Writer ticket on Turn #4:
    // - 诗羽 (in latest 2 floors + input) -> Full 6-layer card (includes longTermPursuit & knowledgeAndBlindSpots)
    // - 英梨梨 (debuted in #0/#1, absent from #2/#3 & input) -> 1-line off-screen digest ONLY (omits longTermPursuit & blindSpots!)
    // - 冰堂美智留 (never debuted) -> 0 tokens (completely omitted!)
    // - 波岛出海 (presenceMode='dormant') -> 0 tokens (completely omitted even though mentioned in #3!)
    const writerTicket = storage.createDispatchTicket({
      conversationId: 'conv_ens',
      cardId: 'card_ensemble',
      slotId: 'default',
      input: '继续听诗羽讲她的修改意见',
      dispatchedAt: Date.now(),
    });
    const writerPrompt =
      buildWriterTicketInjection(writerTicket, 'writer_ens_1', storage).injectSteps?.[0]?.systemMessage
        ?.systemMessage ?? '';

    expect(writerPrompt).toContain('### 【霞之丘诗羽】');
    expect(writerPrompt).toContain('诗羽的专属长线文库本执念');
    expect(writerPrompt).toContain('诗羽专属盲区标记');

    expect(writerPrompt).toContain('场外已登场角色 · 各自忙碌动向摘要');
    expect(writerPrompt).toContain('【泽村·斯潘塞·英梨梨】');
    expect(writerPrompt).toContain('躲在美术室赶夏Comi原画');
    expect(writerPrompt).not.toContain('英梨梨专属长线画技执念');
    expect(writerPrompt).not.toContain('英梨梨专属盲区标记');

    expect(writerPrompt).not.toContain('冰堂美智留');
    expect(writerPrompt).not.toContain('美智留专属乐队执念');
    expect(writerPrompt).not.toContain('【波岛出海】');
    expect(writerPrompt).not.toContain('出海专属执念');

    // 2. Director Advisor ticket (`ticketKind: 'director_advisor'`) -> Full 6-layer view of ALL 4 characters!
    const advisorTicket = storage.createDispatchTicket({
      ticketKind: 'director_advisor',
      conversationId: 'conv_ens',
      cardId: 'card_ensemble',
      slotId: 'default',
      input: '看看接下来谁的暗线适合自然切进来',
      dispatchedAt: Date.now(),
    });
    const advisorPrompt =
      buildWriterTicketInjection(advisorTicket, 'advisor_ens_1', storage).injectSteps?.[0]?.systemMessage
        ?.systemMessage ?? '';

    expect(advisorPrompt).toContain('诗羽的专属长线文库本执念');
    expect(advisorPrompt).toContain('英梨梨专属长线画技执念');
    expect(advisorPrompt).toContain('### 【冰堂美智留】');
    expect(advisorPrompt).toContain('美智留专属乐队执念');
    expect(advisorPrompt).toContain('### 【波岛出海】（学妹画师） [💤休眠]');
  });

  it('covers surname disambiguation, relationalStance, TTL decay/[已消解], off-screen clock audit, and reused-writer delta diff', () => {
    // 1. Same-surname sibling disambiguation (`雪之下雪乃` vs `雪之下阳乃`) + `relationalStance` + TTL decay + `[已消解]`
    let matrix = mergeCharacterMatrix(
      undefined,
      [
        {
          name: '雪之下雪乃',
          roleTag: '侍奉部部长',
          longTermPursuit: '不靠家族光环证明自身正确性',
          shortTermGoal: '独自处理文化祭委托',
          immediateWorryAndGrudge: '对有人瞒着她私下求助姐姐感到刺痛与冷淡',
          dailyNeedsAndCircle: '午休独自看文库本喂猫',
          knowledgeAndBlindSpots: '不知道阳乃今晚会突袭公寓',
          relationalStance: '对阳乃既畏惧又好强抗拒；对比企谷表面毒舌实则开始在意其看法',
          unexpectedVariable: '文化祭器材室钥匙突然遗失',
        },
        {
          name: '雪之下阳乃',
          roleTag: '雪之下家长女',
          longTermPursuit: '履行家族继承人职责并试探妹妹极限',
          shortTermGoal: '借社交酒会观察各方反应',
          immediateWorryAndGrudge: '暂无',
          dailyNeedsAndCircle: '大学社交圈与家族应酬',
          knowledgeAndBlindSpots: '不清楚侍奉部内部真正摩擦细节',
          relationalStance: '对雪乃带着残酷的宠溺与审视',
        },
      ],
      1,
      { fromUserUi: true },
    );

    // Mentioning `雪之下雪乃` in active scene MUST NOT false-trigger unintroduced `雪之下阳乃` via shared `雪之下`!
    const classified = classifyCharacterMatrixForWriter(matrix, {
      audience: 'writer',
      activeScanTexts: ['雪之下雪乃合上书本，冷冷地看向窗外。'],
      historyScanTexts: ['侍奉部活动室里只有雪乃一个人。'],
      currentFloor: 1,
    });
    expect(classified.active.map((c) => c.name)).toEqual(['雪之下雪乃']);
    expect(classified.offscreen).toHaveLength(0);
    expect(classified.omitted.map((c) => c.name)).toEqual(['雪之下阳乃']);

    const blockAt1 = formatCharacterMatrixPromptBlock(matrix, {
      audience: 'writer',
      activeScanTexts: ['雪乃坐在窗边。'],
      currentFloor: 1,
    });
    expect(blockAt1).toContain('🤝 人际张力与对人态度：对阳乃既畏惧又好强抗拒');
    expect(blockAt1).toContain('🎲 突遭意外/变数：文化祭器材室钥匙突然遗失');

    // At Floor 4 (1 + 3 >= TTL 3), stale `unexpectedVariable` auto-expires on update, and `[已消解]` clears grudge!
    const parsedClear = extractAndStripCharacterStateUpdates(
      '钥匙找到了，误会也说开了。\n<char_state_update>\n[角色: 雪之下雪乃]\n眼下烦恼与情绪疙瘩: [已消解]\n人际张力与对人态度: 对对方坦白动机后态度缓和\n</char_state_update>',
    );
    matrix = mergeCharacterMatrix(matrix, parsedClear.updates, 4);
    expect(matrix[0].unexpectedVariable).toBeUndefined();
    expect(matrix[0].immediateWorryAndGrudge).toContain('已消解');
    expect(matrix[0].relationalStance).toBe('对对方坦白动机后态度缓和');

    // 2. Off-screen clock audit in `buildPlotPlannerPrompt` when a debuted character has been absent >= 3 floors
    const turns = [
      { turnId: 't1', index: 1, narrative: '阳乃在走廊打了个照面便匆匆离开去赶酒会。', createdAt: '' },
      { turnId: 't2', index: 2, narrative: '雪乃在活动室整理文件。', createdAt: '' },
      { turnId: 't3', index: 3, narrative: '雪乃在天台吹风。', createdAt: '' },
      { turnId: 't4', index: 4, narrative: '雪乃在图书馆查资料。', createdAt: '' },
    ];
    let dirState = createDirectorState(0);
    dirState.characterMatrix = matrix;
    const plannerPrompt = buildPlotPlannerPrompt({
      config: DEFAULT_PLOT_PLANNER_CONFIG,
      turns,
      liveState: {
        location: '图书馆',
        timeOfDay: '三天后·周六傍晚',
        mood: '平静',
        outfit: '校服',
        affection: 50,
        inventory: [],
        activeGoals: [],
        summary: '',
        customFields: {},
        updatedAt: '',
      },
      director: { state: dirState, adaptive: true, maxInterval: 40 },
    });
    expect(plannerPrompt.userPrompt).toContain('【⏱️ 场外角色时钟推进审计（防止不在场人物时间冻结）】');
    expect(plannerPrompt.userPrompt).toContain('【雪之下阳乃】');
    expect(plannerPrompt.userPrompt).toContain('三天后·周六傍晚');

    // 3. Reused leased writer (`buildTurnDelta`) incremental Diff (zero 4-law repetition on Turn 2!)
    const dir = makeTempDir();
    const storage = new TavernStorage(dir);
    const storyLog = new StoryLogStore(dir);
    storage.saveCard({
      id: 'card_lease',
      name: '雪之下雪乃',
      description: '侍奉部部长',
      personality: '清冷毒舌',
      scenario: '活动室',
      firstMessage: '请进，雪乃正在泡红茶。',
      alternateGreetings: [],
      messageExample: '',
      systemPrompt: '',
      postHistoryInstructions: '',
      creatorNotes: '',
      tags: [],
      importedAt: new Date().toISOString(),
    });
    storage.saveConfig({ enabled: true, activeCardId: 'card_lease', directorMode: true, writerLeaseMaxTurns: 6 });
    storage.setWindowBinding('conv_lease', { cardId: 'card_lease', slotId: 'default' });
    const pSess = storage.getSession('conv_lease');
    pSess.rpModeActive = true;
    storage.saveSession(pSess);

    const leaseStoryKey = resolveStoryKey('card_lease', 'default');
    storage.saveStoryDirectorState(leaseStoryKey, dirState);

    // Spawn fresh Turn-1 writer -> records initial `deliveredMatrixDigests` on `writerLease`
    const t1Ticket = storage.createDispatchTicket({
      conversationId: 'conv_lease',
      cardId: 'card_lease',
      slotId: 'default',
      input: '坐下喝茶',
      dispatchedAt: Date.now(),
    });
    const t1Out = buildWriterTicketInjection(t1Ticket, 'writer_reused_sub', storage);
    const t1Sys = t1Out.injectSteps?.[0]?.systemMessage?.systemMessage ?? '';
    expect(t1Sys).toContain('去中心化独立圆心');

    storyLog.appendTurn(leaseStoryKey, { userMessage: '坐下喝茶', narrative: '雪乃递过茶杯。' });
    const afterT1Sess = storage.getSession('conv_lease');
    expect(afterT1Sess.writerLease?.deliveredMatrixDigests).toBeDefined();
    afterT1Sess.lastIssuedCommitId = 'turn_delta_2';
    afterT1Sess.lastUserInputForCommit = '继续闲聊';
    storage.saveSession(afterT1Sess);

    // Turn 2 with ZERO matrix changes -> delta should NOT repeat the 4-law header or unchanged Yukino card!
    const deltaUnchanged = buildTurnDelta({
      storage,
      storyKey: leaseStoryKey,
      sessionConversationId: 'conv_lease',
      cardId: 'card_lease',
    });
    expect(deltaUnchanged).not.toBeNull();
    expect(deltaUnchanged!.text).not.toContain('去中心化独立圆心');
    expect(deltaUnchanged!.text).not.toContain('不靠家族光环证明自身正确性');
    markTurnDeltaDelivered(storage, deltaUnchanged!, 'conv_lease');

    // Turn 3 where Yukino's `shortTermGoal` changed AND Haruno enters the scene -> emits ONLY Yukino's changed field + Haruno's full card!
    dirState.characterMatrix = mergeCharacterMatrix(
      dirState.characterMatrix,
      [{ name: '雪之下雪乃', shortTermGoal: '准备应对姐姐的突然来访' }],
      2,
    );
    storage.saveStoryDirectorState(leaseStoryKey, dirState);
    const s3 = storage.getSession('conv_lease');
    s3.lastIssuedCommitId = 'turn_delta_3';
    s3.lastUserInputForCommit = '门突然被推开，雪之下阳乃笑眯眯地走了进来';
    storage.saveSession(s3);

    const deltaChanged = buildTurnDelta({
      storage,
      storyKey: leaseStoryKey,
      sessionConversationId: 'conv_lease',
      cardId: 'card_lease',
    });
    expect(deltaChanged!.text).toContain('【雪之下雪乃】（🔄 本轮状态变更）');
    expect(deltaChanged!.text).toContain('准备应对姐姐的突然来访');
    expect(deltaChanged!.text).not.toContain('不靠家族光环证明自身正确性');
    expect(deltaChanged!.text).toContain('【雪之下阳乃】（雪之下家长女） [🟢 本轮新入场/升格在场]');
    expect(deltaChanged!.text).toContain('履行家族继承人职责并试探妹妹极限');
  });

  it('syncs TableDB on rollback, backs up/restores matrix on annotated rewrite/undo, packs directorState in slot bundles, cleans deleted slots, and flags stale #0 greeting switches', async () => {
    const serverEntry = path.resolve(process.cwd(), 'dist/agy/mcp-server.js');
    if (!fs.existsSync(serverEntry)) {
      execSync('npm run build:backend', { cwd: process.cwd(), stdio: 'pipe' });
    }

    const dataDir = makeTempDir();
    const storage = new TavernStorage(dataDir);
    storage.saveCard({
      id: 'card_lifecycle',
      name: '冬马和纱',
      description: '天才钢琴少女',
      personality: '孤高别扭',
      scenario: '第二音乐室',
      firstMessage: '开场白A：放学后的第二音乐室传来钢琴声。',
      alternateGreetings: ['开场白B：三年后的维也纳机场重逢。'],
      messageExample: '',
      systemPrompt: '',
      postHistoryInstructions: '',
      creatorNotes: '',
      tags: [],
      importedAt: new Date().toISOString(),
    });
    storage.saveConfig({ activeCardId: 'card_lifecycle', enabled: true, directorMode: true });
    storage.setWindowBinding('conv_life', { cardId: 'card_lifecycle', slotId: 'default' });
    const sess = storage.getSession('conv_life');
    sess.rpModeActive = true;
    storage.saveSession(sess);

    const proc = spawn('node', [serverEntry], {
      env: { ...process.env, TAVERN_DATA_DIR: dataDir },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    children.push(proc);
    const client = new StdioMcpClient(proc);
    await client.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'lifecycle-e2e', version: '1.0' },
    });

    // 1. At Floor #0 (Greeting 0), save matrix -> switching to Greeting 1 flags `matrixGreetingStale: true`!
    await client.callTool('story_app_call', {
      action: 'story_app_update_character_matrix',
      params: {
        conversationId: 'conv_life',
        characters: [
          {
            name: '冬马和纱',
            longTermPursuit: '追逐母亲级别的钢琴境界',
            shortTermGoal: '偷偷在隔壁音乐室合奏',
            immediateWorryAndGrudge: '害怕打破现存距离',
            dailyNeedsAndCircle: '翘课练琴吃甜食',
            knowledgeAndBlindSpots: '不知道雪菜已经察觉琴声',
            relationalStance: '嘴硬嫌弃实则极度依赖',
          },
        ],
      },
    });
    const afterGreetSwitch = await client.callTool('story_app_call', {
      action: 'story_app_select_greeting',
      params: { conversationId: 'conv_life', index: 1 },
    });
    expect(afterGreetSwitch.structured.matrixGreetingStale).toBe(true);
    // Switch back to Greeting 0 -> no longer stale!
    const backToGreet0 = await client.callTool('story_app_call', {
      action: 'story_app_select_greeting',
      params: { conversationId: 'conv_life', index: 0 },
    });
    expect(backToGreet0.structured.matrixGreetingStale).toBe(false);

    // 2. Commit Floor #1 & Floor #2, seed TableDB snapshots at ordinal 2 & 4, then test annotated rewrite + undo!
    const c1 = await client.callTool('story_commit_turn', {
      conversationId: 'conv_life',
      narrative: '第一楼：音乐室午后合奏。\n<char_state_update>\n[角色: 冬马和纱]\n眼下烦恼与情绪疙瘩: 第1楼轻微害羞别扭\n</char_state_update>',
    });
    const turn1Id = (c1.structured.committedTurn as { turnId: string }).turnId;

    const c2 = await client.callTool('story_commit_turn', {
      conversationId: 'conv_life',
      narrative: '第二楼：放学争执。\n<char_state_update>\n[角色: 冬马和纱]\n眼下烦恼与情绪疙瘩: 第2楼摔门冷战\n</char_state_update>',
    });
    const turn2Id = (c2.structured.committedTurn as { turnId: string }).turnId;

    const storyKey = resolveStoryKey('card_lifecycle', 'default');
    expect(storage.getStoryDirectorState(storyKey)?.characterMatrix?.[0].immediateWorryAndGrudge).toBe(
      '第2楼摔门冷战',
    );

    // Annotated in-place rewrite of Floor #2 changes outcome from cold war to reconciliation -> updates matrix!
    await client.callTool('story_commit_turn', {
      conversationId: 'conv_life',
      rewriteTurnId: turn2Id,
      rewriteNote: '改为坦诚留下来练琴',
      narrative:
        '第二楼重写版：和纱停下脚步坐回琴凳。\n<char_state_update>\n[角色: 冬马和纱]\n眼下烦恼与情绪疙瘩: 重写后心结松动愿意留下合奏\n</char_state_update>',
    });
    expect(storage.getStoryDirectorState(storyKey)?.characterMatrix?.[0].immediateWorryAndGrudge).toBe(
      '重写后心结松动愿意留下合奏',
    );

    // Undo chapter rewrite -> restores BOTH old Floor #2 narrative AND old Floor #2 characterMatrix (`第2楼摔门冷战`)!
    await client.callTool('story_app_call', {
      action: 'story_app_undo_chapter_rewrite',
      params: { conversationId: 'conv_life', turnId: turn2Id },
    });
    expect(storage.getStoryDirectorState(storyKey)?.characterMatrix?.[0].immediateWorryAndGrudge).toBe(
      '第2楼摔门冷战',
    );

    // Seed TableDB with snapshot at ordinal 2 (Floor #1) and mutated row at ordinal 3 (Floor #2), then roll back to Floor #1!
    const tdb = createStoryTableDatabaseState(storyKey, 'card_lifecycle', buildDefaultTableTemplate());
    const firstSheetUid = tdb.sheetOrder[0];
    tdb.sheets[firstSheetUid].content.push(['第1楼记录']);
    captureTableFloorSnapshot(tdb, 2);
    tdb.sheets[firstSheetUid].content.push(['第2楼未来剧透记录_退楼后必须消失']);
    captureTableFloorSnapshot(tdb, 3);
    storage.saveStoryTableDatabase(storyKey, tdb);

    await client.callTool('story_app_call', {
      action: 'story_app_rollback_turn',
      params: { conversationId: 'conv_life', turnId: turn1Id, inclusive: true },
    });
    expect(storage.getStoryDirectorState(storyKey)?.characterMatrix?.[0].immediateWorryAndGrudge).toBe(
      '第1楼轻微害羞别扭',
    );
    const tdbAfterRollback = storage.getStoryTableDatabase(storyKey);
    expect(JSON.stringify(tdbAfterRollback?.sheets[firstSheetUid].content)).toContain('第1楼记录');
    expect(JSON.stringify(tdbAfterRollback?.sheets[firstSheetUid].content)).not.toContain('第2楼未来剧透记录');

    // 3. Export `.tavern.json` bundle -> Import into a new slot -> preserves full `characterMatrix` -> Delete imported slot cleans all sidecars!
    const expRes = await client.callTool('story_app_call', {
      action: 'story_app_export_slot',
      params: { conversationId: 'conv_life', format: 'bundle' },
    });
    const bundleText = expRes.structured.content as string;
    expect(bundleText).toContain('第1楼轻微害羞别扭');

    const impRes = await client.callTool('story_app_call', {
      action: 'story_app_import_slot',
      params: {
        conversationId: 'conv_life',
        fileName: 'kazusa_backup.tavern.json',
        content: bundleText,
      },
    });
    const importedSlotId = impRes.structured.activeChatSlot as string;
    expect(importedSlotId).not.toBe('default');
    const importedStoryKey = resolveStoryKey('card_lifecycle', importedSlotId);
    expect(
      storage.getStoryDirectorState(importedStoryKey)?.characterMatrix?.[0].immediateWorryAndGrudge,
    ).toBe('第1楼轻微害羞别扭');

    // Delete imported slot -> cleans up `StoryDirectorState` completely (zero ghost files!)
    await client.callTool('story_app_call', {
      action: 'story_app_delete_chat_slot',
      params: { conversationId: 'conv_life', slotId: importedSlotId },
    });
    expect(storage.getStoryDirectorState(importedStoryKey)).toBeNull();

    // 4. Verify Floor-#1 Zero-Config Auto-Seed Contract (0 人 -> automatic card creation on Floor #1)
    // Create a brand-new empty slot (`0 人`, no director state file yet) and check writer ticket injection!
    const newSlotRes = await client.callTool('story_app_call', {
      action: 'story_app_new_chat_slot',
      params: { conversationId: 'conv_life' },
    });
    const freshSlotId = newSlotRes.structured.activeChatSlot as string;
    const freshStoryKey = resolveStoryKey('card_lifecycle', freshSlotId);
    expect(storage.getStoryDirectorState(freshStoryKey)).toBeNull();

    const freshTicket = storage.createDispatchTicket({
      conversationId: 'conv_life',
      cardId: 'card_lifecycle',
      slotId: freshSlotId,
      input: '推开第二音乐室的门',
      dispatchedAt: Date.now(),
    });
    const freshWriterPrompt =
      buildWriterTicketInjection(freshTicket, 'writer_fresh_slot', storage).injectSteps?.[0]
        ?.systemMessage?.systemMessage ?? '';
    expect(freshWriterPrompt).toContain('每层默认自动建卡与同步');
    expect(freshWriterPrompt).toContain('<char_state_update>');

    // 5. Verify Two-Call Serial Director Planning Pipeline (`story_app_stage_director_chat` with `followUpMessage`):
    // Call 1 commits `characterMatrix` while keeping pipeline running -> Call 2 boots up AFTER Call 1 and automatically receives Call 1's committed `characterMatrix`!
    const stageTwoCallRes = await client.callTool('story_app_call', {
      action: 'story_app_stage_director_chat',
      params: {
        conversationId: 'conv_life',
        message: '【Call 1】只锚定冬马和纱的生活状态卡，物理禁止构思剧情',
        followUpMessage: '【Call 2】基于刚落盘的状态卡碰撞阶段蓝图',
        displaySummary: '🎬 两步人物驱动规划',
      },
    });
    const call1TicketId = stageTwoCallRes.structured.directorTicket as string;
    const call2TicketId = stageTwoCallRes.structured.followUpDirectorTicket as string;
    expect(call1TicketId).toBeTruthy();
    expect(call2TicketId).toBeTruthy();
    expect(call1TicketId).not.toBe(call2TicketId);

    const gatekeeperHook = handlePreInvocation(
      {
        conversationId: 'conv_life',
        lastUserInput: '[Gatekeeper] 派发已就绪的导演参谋',
        invocationNum: 1,
      },
      storage,
    );
    const routerMsg = gatekeeperHook.injectSteps?.[0]?.systemMessage?.systemMessage ?? '';
    expect(routerMsg).toContain('[Gatekeeper · Two-Step Serial Director Router]');
    expect(routerMsg).toContain(`turn:${call1TicketId}`);
    expect(routerMsg).toContain(`turn:${call2TicketId}`);

    // Simulate Call 1 subagent starting & committing `suggestedCharacterMatrix`
    const call1Ticket = storage.claimDispatchTicket(call1TicketId)!;
    buildWriterTicketInjection(call1Ticket, 'sub_call_1', storage);
    expect(storage.getSession('conv_life').activeTask?.label).toContain('①');

    await client.callTool('director_commit_reply', {
      conversationId: 'conv_life',
      reply: '已完成第 1 步全员生活状态定盘。',
      suggestedCharacterMatrix: [
        {
          name: '冬马和纱',
          longTermPursuit: 'Call1独立考据出的维也纳钢琴家执念',
          shortTermGoal: '独自留在第二音乐室加练肖邦练习曲',
          immediateWorryAndGrudge: '害怕有人闯入打破平静',
          dailyNeedsAndCircle: '母亲曜子的跨洋电话与乐谱手稿',
          knowledgeAndBlindSpots: '不知道门外已经有人驻足倾听',
          relationalStance: '孤高戒备下藏着渴望知音的脆弱',
        },
      ],
    });
    // Pipeline still has Step 2 pending -> `activeTask.phase` MUST stay 'running' so UI spinner doesn't drop early!
    expect(storage.getSession('conv_life').activeTask?.phase).toBe('running');
    expect(storage.getSession('conv_life').activeTask?.label).toContain('②');

    // Simulate Call 2 subagent booting AFTER Call 1 -> MUST see Call 1's newly committed `characterMatrix`!
    const call2Ticket = storage.claimDispatchTicket(call2TicketId)!;
    const call2Prompt =
      buildWriterTicketInjection(call2Ticket, 'sub_call_2', storage).injectSteps?.[0]?.systemMessage
        ?.systemMessage ?? '';
    expect(call2Prompt).toContain('Call1独立考据出的维也纳钢琴家执念');
    expect(call2Prompt).toContain('孤高戒备下藏着渴望知音的脆弱');

    await client.callTool('director_commit_reply', {
      conversationId: 'conv_life',
      reply: '已完成第 2 步多路线与分阶段蓝图碰撞。',
      suggestedPhasedPlan: {
        masterObjective: '第二音乐室的琴声试探与冬日合奏碰撞',
        stages: [
          {
            title: '隔门琴声与试探',
            objective: '各自执念在音乐室交汇',
            targetChapters: 3,
            status: 'active',
            chapterBeats: ['第1章：放学后的肖邦练习曲与意外推门'],
          },
        ],
      },
    });
    expect(storage.getSession('conv_life').activeTask?.phase).toBe('done');
    expect(storage.getStoryDirectorState(freshStoryKey)?.phasedPlan?.stages).toHaveLength(1);
  }, 25_000);
});
