import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  extractAndStripCharacterStateUpdates,
  formatCharacterMatrixDeltaBlock,
  formatCharacterMatrixPromptBlock,
  mergeCharacterMatrix,
} from '../src/core/character-matrix.js';
import { TavernStorage } from '../src/core/storage.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.unstubAllEnvs();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('4-pillar dynamic character status & historical floor snapshot inspector', () => {
  it('parses physicalState aliases, merges incrementally, clears via [已消解], and formats 4-pillar prompt & delta diff', () => {
    const raw = [
      '夜风微凉，她拢紧了湿透的外套。',
      '<char_state_update>',
      '[雪之下雪乃]',
      '身体状态: 淋雨后指尖冰凉微颤，制服衬衫领口微湿贴肤',
      '近期目标与困难: 赶在门禁前整理完文化祭预算表，但委员会人手不足',
      '小情绪: 嘴上嫌弃帮忙多余，实则怕给别人添麻烦',
      '社交动态: 母亲刚发来催促短信；与姐姐阳乃处于冷战期',
      '关系: 对比企谷既嘴硬防备又暗自信任其兜底能力',
      '</char_state_update>',
    ].join('\n');

    const { strippedText, updates } = extractAndStripCharacterStateUpdates(raw);
    expect(strippedText).toBe('夜风微凉，她拢紧了湿透的外套。');
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({
      name: '雪之下雪乃',
      physicalState: '淋雨后指尖冰凉微颤，制服衬衫领口微湿贴肤',
      shortTermGoal: '赶在门禁前整理完文化祭预算表，但委员会人手不足',
      immediateWorryAndGrudge: '嘴上嫌弃帮忙多余，实则怕给别人添麻烦',
      dailyNeedsAndCircle: '母亲刚发来催促短信；与姐姐阳乃处于冷战期',
      relationalStance: '对比企谷既嘴硬防备又暗自信任其兜底能力',
    });

    const merged1 = mergeCharacterMatrix([], updates, 1);
    expect(merged1[0].physicalState).toContain('淋雨后指尖冰凉');

    const promptBlock = formatCharacterMatrixPromptBlock(merged1, {
      audience: 'writer',
      activeScanTexts: ['雪之下雪乃递过预算表'],
      currentFloor: 1,
    });
    expect(promptBlock).toContain('🩺 身体与生理状态：淋雨后指尖冰凉微颤');
    expect(promptBlock).toContain('🎯 近期目标与现实困难：赶在门禁前整理完文化祭预算表');
    expect(promptBlock).toContain('🤝 人际张力与对人态度：对比企谷既嘴硬防备又暗自信任其兜底能力');

    // Delta diff across reused lease turns tracks physicalState shifts
    const turn1Delivery = formatCharacterMatrixDeltaBlock(merged1, {
      audience: 'writer',
      activeScanTexts: ['雪之下雪乃'],
      currentFloor: 1,
    });
    const { updates: clearUpdates } = extractAndStripCharacterStateUpdates(
      '<char_state_update>\n[雪之下雪乃]\n生理状态: [已消解]\n</char_state_update>',
    );
    const merged2 = mergeCharacterMatrix(merged1, clearUpdates, 2);
    expect(merged2[0].physicalState).toBe('身体无恙、衣着整洁');

    const turn2Delta = formatCharacterMatrixDeltaBlock(
      merged2,
      {
        audience: 'writer',
        activeScanTexts: ['雪之下雪乃'],
        currentFloor: 2,
      },
      turn1Delivery.nextDigests,
    );
    expect(turn2Delta.text).toContain('🩺 身体与生理状态：身体无恙、衣着整洁');
  });

  it('serves historical floor snapshots via story_app_get_floor_character_matrix over MCP', async () => {
    const dir = makeTempDir('tavern-char-pillars-mcp-');
    vi.resetModules();
    vi.stubEnv('TAVERN_DATA_DIR', dir);

    const storage = new TavernStorage(dir);
    storage.saveCard({
      id: 'heroine',
      name: '由比滨结衣',
      description: '',
      personality: '',
      scenario: '',
      firstMessage: '放学后的活动室夕阳斜照。',
      messageExample: '',
      systemPrompt: '',
      postHistoryInstructions: '',
      creatorNotes: '',
      tags: [],
      importedAt: new Date().toISOString(),
    });
    storage.saveConfig({ activeCardId: 'heroine' });

    const { server } = await import('../src/agy/mcp-server.js');
    const client = new Client({ name: 'char-pillars-mcp', version: '1' });
    const [host, transport] = InMemoryTransport.createLinkedPair();
    await server.connect(host);
    await client.connect(transport);

    const appTool = (action: string, params: Record<string, unknown> = {}) =>
      client.callTool({ name: 'story_app_call', arguments: { action, params } });

    try {
      // Seed #0 baseline via UI update
      const seedRes = await appTool('story_app_update_character_matrix', {
        characters: [
          {
            name: '由比滨结衣',
            physicalState: '精神饱满，校服领结微歪',
            longTermPursuit: '维系侍奉部三人关系并表达真实心意',
            shortTermGoal: '把亲手烤的曲奇送出去',
            immediateWorryAndGrudge: '怕点心烤焦被嫌弃',
            dailyNeedsAndCircle: '放学后现充小团体约唱K，借故推掉赶来活动室',
            knowledgeAndBlindSpots: '不知雪乃昨晚淋雨感冒',
            relationalStance: '对大老师既亲近又怕越界打破平衡',
            unexpectedVariable: '',
          },
        ],
      });
      expect(seedRes.isError).not.toBe(true);

      // Commit Turn #1 with updated physicalState & mood
      const turn1 = await client.callTool({
        name: 'story_commit_turn',
        arguments: {
          userMessage: '尝了一口曲奇夸她手艺进步了',
          narrative:
            '结衣耳根一下子红透了。\n<char_state_update>\n[由比滨结衣]\n身体状态: 耳根滚烫泛红，手指紧攥纸袋边缘\n短期目的: 趁气氛正好约周末一起去挑生日礼物\n</char_state_update>',
        },
      });
      expect(turn1.isError).not.toBe(true);

      // Commit Turn #2 with new physicalState
      const turn2 = await client.callTool({
        name: 'story_commit_turn',
        arguments: {
          userMessage: '答应周末一起去车站商场',
          narrative:
            '回家路上她脚步轻快。\n<char_state_update>\n[由比滨结衣]\n身体状态: 嘴角藏不住笑意，跑下楼梯时微喘\n短期目的: 今晚挑选周日约会穿的私服连衣裙\n</char_state_update>',
        },
      });
      expect(turn2.isError).not.toBe(true);

      // Inspect Floor #0 baseline vs Floor #1 snapshot vs Floor #2 snapshot
      const snap0 = (await appTool('story_app_get_floor_character_matrix', { floorIndex: 0 }))
        .structuredContent as {
        floorIndex: number;
        found: boolean;
        characterMatrix: Array<{ physicalState?: string; shortTermGoal: string }>;
      };
      expect(snap0.found).toBe(true);
      expect(snap0.characterMatrix[0].physicalState).toContain('校服领结微歪');

      const snap1 = (await appTool('story_app_get_floor_character_matrix', { floorIndex: 1 }))
        .structuredContent as {
        floorIndex: number;
        found: boolean;
        characterMatrix: Array<{ physicalState?: string; shortTermGoal: string }>;
      };
      expect(snap1.found).toBe(true);
      expect(snap1.floorIndex).toBe(1);
      expect(snap1.characterMatrix[0].physicalState).toContain('耳根滚烫泛红');
      expect(snap1.characterMatrix[0].shortTermGoal).toContain('挑生日礼物');

      const snap2 = (await appTool('story_app_get_floor_character_matrix', { floorIndex: 2 }))
        .structuredContent as {
        floorIndex: number;
        found: boolean;
        characterMatrix: Array<{ physicalState?: string; shortTermGoal: string }>;
      };
      expect(snap2.found).toBe(true);
      expect(snap2.floorIndex).toBe(2);
      expect(snap2.characterMatrix[0].physicalState).toContain('跑下楼梯时微喘');
      expect(snap2.characterMatrix[0].shortTermGoal).toContain('私服连衣裙');
    } finally {
      await client.close();
      await server.close();
    }
  }, 30_000);

  it('verifies App.tsx UI redundancy cleanup and reader-strip wiring', () => {
    const appSource = fs.readFileSync(path.resolve('src/ui/App.tsx'), 'utf-8');
    // Clickable reader-strip character status pills at top of chat tab
    expect(appSource).toContain('mode="reader-strip"');
    // Merged scene-skip dropdown button
    expect(appSource).toContain('⏩ 跨幕 ▾');
    // State sub-tabs grouping
    expect(appSource).toContain('📊 实时状态（角色卡 · MVU）');
    expect(appSource).toContain('🎨 外观 · 人设 · 作者注释');
    expect(appSource).toContain('⚙️ 引擎 · 净化 · 外部通道');
    // Removed obsolete/duplicate controls
    expect(appSource).not.toContain('<option value="self">子体：self</option>');
    expect(appSource).not.toContain('<strong>基础状态栏</strong>');
    expect(appSource).not.toContain('多周目存档管理（');
  });

  it('never swallows </think_nya> or story prose when <char_state_update> is mentioned inside <think_nya> or backticks', () => {
    const fullWriterReply = [
      '<think_nya>',
      '喵呜~ 先核对分镜与标签顺序：',
      '⑦ 确认格式：`<think_nya>` → `<game>` → `<summary>` → `<comment>` → `<memory_summary>` → `<char_state_update>`',
      '</think_nya>',
      '<game>',
      '后楼梯间的幽绿应急灯在水泥墙面上投下冷冽的光斑。京子收起手机，推开防火门走进道具间，挂烫机腾起的白雾正缓缓漫过穿衣镜边缘。',
      '</game>',
      '<summary>京子核对时间线后进入道具间协助试装定妆。</summary>',
      '<char_state_update>',
      '[星野爱]',
      '身体状态: 换上复古酒红洋装，腰侧别有收腰别针',
      '</char_state_update>',
    ].join('\n');

    const { strippedText, updates } = extractAndStripCharacterStateUpdates(fullWriterReply);
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({
      name: '星野爱',
      physicalState: '换上复古酒红洋装，腰侧别有收腰别针',
    });
    // Both </think_nya> and the entire <game> prose stay 100% intact!
    expect(strippedText).toContain('</think_nya>');
    expect(strippedText).toContain('后楼梯间的幽绿应急灯在水泥墙面上投下冷冽的光斑');
    expect(strippedText).toContain('<summary>京子核对时间线后进入道具间协助试装定妆。</summary>');
    expect(strippedText).not.toContain('腰侧别有收腰别针');
  });
});
