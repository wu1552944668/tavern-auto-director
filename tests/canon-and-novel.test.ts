import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CanonShelfStore } from '../src/core/canon-shelf.js';
import { exportNovelAsEpub, exportNovelAsReaderHtml } from '../src/core/epub-exporter.js';
import {
  buildAutoTurnMeta,
  createAutoRunState,
  formatAutoTurnPromptBlock,
} from '../src/core/auto-director.js';
import { StoryLogStore, resolveStoryKey } from '../src/core/story-log.js';
import { TavernStorage } from '../src/core/storage.js';
import { buildWriterTicketInjection } from '../src/agy/hook-session-start.js';
import { handlePreInvocation } from '../src/agy/hook-pre-invocation.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-canon-novel-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe('CanonShelf Multi-Volume Engine, Style Profile & Novel Simulation Mode', () => {
  it('splits multi-volume novels, tags characters, searches across volumes, and builds Sandwich Sliding Window', () => {
    const dir = makeTempDir();
    const shelf = new CanonShelfStore(dir);

    const vol1Text = [
      '第一章 初入见泷原',
      '鹿目圆在早晨醒来，与妈妈询子告别后奔向学校。转学生晓美焰静静站在窗边。',
      '第二章 天台的风',
      '巴麻美在放学后邀请鹿目圆与美树沙耶香喝红茶，并展示了灵魂宝石。',
      '第三章 甜蜜的结界',
      '零食魔女夏洛特在医院深处苏醒，巴麻美独自踏入结界迎战。',
    ].join('\n\n');

    const vol2Text = [
      '第一章 雨中的祈愿',
      '美树沙耶香为了治愈上条恭介的手臂，在雨夜与丘比立下契约。',
      '第二章 红发来访者',
      '佐仓杏子从邻镇风见野来到见泷原，在暗巷中与沙耶香交锋。',
    ].join('\n\n');

    const r1 = shelf.addVolume({
      seriesTitle: '魔法少女小圆',
      volumeTitle: '第一卷 起始',
      fileName: 'vol1.txt',
      rawText: vol1Text,
      knownCharacterNames: ['鹿目圆', '晓美焰', '巴麻美', '美树沙耶香', '佐仓杏子', '丘比'],
    });
    const r2 = shelf.addVolume({
      seriesId: r1.series.seriesId,
      seriesTitle: '魔法少女小圆',
      volumeTitle: '第二卷 因果',
      fileName: 'vol2.txt',
      rawText: vol2Text,
      knownCharacterNames: ['鹿目圆', '晓美焰', '巴麻美', '美树沙耶香', '佐仓杏子', '丘比'],
    });

    expect(r1.volume.chapterCount).toBe(3);
    expect(r2.series.volumes).toHaveLength(2);
    expect(r1.volume.chapters[1].detectedCharacters).toContain('巴麻美');

    // Cross-volume search finds Kyoko in Volume 2
    const hits = shelf.searchAcrossSeries(r1.series.seriesId, '佐仓杏子 风见野');
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].volumeIndex).toBe(1);
    expect(hits[0].chapterTitle).toContain('红发来访者');

    // Save 5-dim Style Profile & chapter summary
    shelf.saveSummaryOrStyle({
      seriesId: r1.series.seriesId,
      volumeIndex: 0,
      chapterIndex: 0,
      summary: '小圆与转学生焰初次相遇。',
      styleProfile: {
        essenceAndAppeal: '温馨明亮的少女日常与冰冷残酷的因果法则形成强烈反差。',
        povAndRhythm: '第三人称限制视角切镜，留白克制，战斗与结界意象浓烈诡谲。',
        motifsAndBlacklist: '红茶、灵魂宝石、玻璃彩窗；严禁修仙/网文升级腔。',
        dialogueAndChemistry: '日常轻快克制，关键对峙句短而藏锋。',
        canonicalExcerpts: '窗外的晚霞把走廊染成琥珀色，少女指尖的戒指微微发凉。',
      },
    });

    // Build Sandwich Window anchored at Vol 1, Chapter 2 (index 1: 天台的风)
    const sandwich = shelf.buildSandwichWindow({
      seriesId: r1.series.seriesId,
      forkVolumeIndex: 0,
      forkChapterIndex: 1,
      novelChapterNumber: 1,
      includeForwardRadar: true,
    });
    expect(sandwich).toContain('作品神髓与文风特色指导');
    expect(sandwich).toContain('温馨明亮的少女日常');
    expect(sandwich).toContain('宏观前情脉络');
    expect(sandwich).toContain('小圆与转学生焰初次相遇');
    expect(sandwich).toContain('分叉基准章原文（第二章 天台的风）');
    expect(sandwich).toContain('后文原著平行暗线雷达');
    expect(sandwich).toContain('第三章 甜蜜的结界');
    expect(sandwich).toContain('雨中的祈愿');
    expect(sandwich).toContain('绝对禁止强行拉回原著死结局');

    // Novel Mode prompt assembly
    const run = createAutoRunState({
      runMode: 'novel',
      direction: '在第二章天台喝茶时，晓美焰提前现身点破灵魂宝石的部分隐患，改变麻美孤身战夏洛特的走向',
      beats: [
        '第1章：天台红茶席上的不速之客与微妙对峙',
        '第2章：医院结界前的双人联手与暗流变数',
      ],
      defaultCharName: '巴麻美',
      targetMinChars: 2000,
      targetMaxChars: 3500,
      startFloorIndex: 0,
    });
    expect(run.plannedTurns).toBe(2);
    const meta = buildAutoTurnMeta({
      run,
      turnIndex: 1,
      focusRole: '巴麻美',
      isNarratorTurn: false,
      sandwichContext: sandwich,
    });
    const prompt = formatAutoTurnPromptBlock(meta);
    expect(prompt).toContain('Novel Chapter Simulation Brief');
    expect(prompt).toContain('2000 ~ 3500 字');
    expect(prompt).toContain('绝对禁止出现 RP 选项列表');
    expect(prompt).toContain('后文原著平行暗线雷达');
  });

  it('supports in-place annotated chapter rewrite with undo backup and isolated Gatekeeper dispatch', () => {
    const dir = makeTempDir();
    const storage = new TavernStorage(dir);
    const storyLog = new StoryLogStore(dir);

    storage.saveCard({
      id: 'card_novel',
      name: '巴麻美',
      description: '见泷原老牌魔法少女',
      personality: '温柔稳重但内心孤独',
      scenario: '见泷原',
      firstMessage: '欢迎来到我的房间。',
      alternateGreetings: [],
      mesExample: '',
      systemPrompt: '',
      postHistoryInstructions: '',
      tags: [],
      importedAt: new Date().toISOString(),
    });
    storage.saveConfig({ enabled: true, activeCardId: 'card_novel', directorMode: true });
    storage.setWindowBinding('conv_novel_1', { cardId: 'card_novel', slotId: 'default' });
    const sess = storage.getSession('conv_novel_1');
    sess.rpModeActive = true;

    const storyKey = resolveStoryKey('card_novel', 'default');
    const ch1 = storyLog.appendTurn(storyKey, {
      narrative: '## 第1章 · 茶席微澜\n\n前半段：红茶香气袅袅。\n\n后半段：众人草草散去。',
    });

    // Stage chapter_rewrite ticket
    const ticket = storage.createDispatchTicket({
      ticketKind: 'chapter_rewrite',
      conversationId: 'conv_novel_1',
      cardId: 'card_novel',
      slotId: 'default',
      input: '批注重写第1章',
      dispatchedAt: Date.now(),
      chapterRewriteTask: {
        turnId: ch1.turnId,
        floorIndex: ch1.index,
        keepAndFixNote: '保留前半段红茶香气描写；重写后半段，增加晓美焰推门而入的悬念钩子。',
      },
    });
    sess.pendingChapterRewriteTicket = ticket.ticket;
    storage.saveSession(sess);

    // Gatekeeper pre-invocation routes without leaking prose
    const gateRes = handlePreInvocation(
      { conversationId: 'conv_novel_1', lastUserInput: '[Gatekeeper] 派发已就绪的章节批注重写' },
      storage,
    );
    const routerMsg = gateRes.injectSteps?.[0]?.systemMessage?.systemMessage ?? '';
    expect(routerMsg).toContain('[Gatekeeper · Chapter Rewrite Router]');
    expect(routerMsg).toContain(ticket.ticket);

    // Subagent claims ticket and receives original chapter + keepAndFixNote + rewriteTurnId instruction
    const claimed = storage.claimDispatchTicket(ticket.ticket)!;
    const subInject = buildWriterTicketInjection(claimed, 'sub_rewriter_1', storage);
    const fullSubText = (subInject.injectSteps ?? []).map((s) => s.systemMessage?.systemMessage ?? '').join('\n');
    expect(fullSubText).toContain('Chapter Annotated Rewrite Brief');
    expect(fullSubText).toContain('保留前半段红茶香气描写');
    expect(fullSubText).toContain(`rewriteTurnId: "${ch1.turnId}"`);

    // Apply rewrite in-place and verify backup + 1-click undo
    const updated = storyLog.rewriteTurnWithBackup(
      storyKey,
      ch1.turnId,
      '## 第1章 · 茶席微澜\n\n前半段：红茶香气袅袅。\n\n后半段：门扉轻响，黑长直少女站在逆光里。',
      '保留茶香，重写结尾钩子',
    );
    expect(updated?.narrative).toContain('黑长直少女站在逆光里');
    expect(updated?.previousNarrative).toContain('众人草草散去');

    const undone = storyLog.undoTurnRewrite(storyKey, ch1.turnId);
    expect(undone?.narrative).toContain('众人草草散去');
    expect(undone?.previousNarrative).toBeUndefined();
  });

  it('exports clean EPUB 3 (uncompressed mimetype + TOC) and standalone sidebar-TOC HTML reader', () => {
    const turns = [
      {
        turnId: 't1',
        index: 1,
        narrative:
          '<think_nya>先构思气氛</think_nya><game>## 第一章 · 雨夜截信\n\n茶寮外的雨下得极密。\n\n少女轻轻按住桌上的火漆密信。</game><summary>截获密信</summary><comment>手感不错</comment>',
        createdAt: new Date().toISOString(),
      },
      {
        turnId: 't2',
        index: 2,
        neutralBrief: '完成第2章：矿道暗影与同行约定',
        narrative: '矿道深处传来低沉的风声。\n\n两人并肩走入火把照不到的暗影。',
        createdAt: new Date().toISOString(),
      },
    ];

    const epub = exportNovelAsEpub({
      bookTitle: '测试推演录',
      author: '测试作者',
      turns,
    });
    expect(epub.chapters).toHaveLength(2);
    expect(epub.chapters[0].title).toBe('第一章 · 雨夜截信');
    expect(epub.chapters[1].title).toBe('第2章 · 矿道暗影与同行约定');
    // Verify ZIP magic bytes PK\x03\x04 and uncompressed first entry `mimetype` + `application/epub+zip`
    expect(epub.buffer.subarray(0, 4).toString('binary')).toBe('PK\x03\x04');
    const headerAscii = epub.buffer.subarray(30, 80).toString('ascii');
    expect(headerAscii.startsWith('mimetypeapplication/epub+zip')).toBe(true);
    // Ensure CoT/comment tags were stripped from chapter paragraphs
    expect(epub.chapters[0].paragraphs.join('\n')).not.toContain('先构思气氛');
    expect(epub.chapters[0].paragraphs.join('\n')).not.toContain('手感不错');

    const htmlRes = exportNovelAsReaderHtml({
      bookTitle: '测试推演录',
      turns,
    });
    expect(htmlRes.html).toContain('第一章 · 雨夜截信');
    expect(htmlRes.html).toContain('href="#ch-2"');
  });
});
