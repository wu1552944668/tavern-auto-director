import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { packCharacterCardPng, parseCharacterCardPng } from '../src/core/card-parser.js';
import { CanonShelfStore } from '../src/core/canon-shelf.js';
import { applyCardFieldPatch, lintForgeStagedPatch } from '../src/core/forge-engine.js';
import { TavernStorage } from '../src/core/storage.js';
import type { CharacterCard } from '../src/core/types.js';
import { scanCanonSeriesCharacters, scanMangaFolderChapters } from '../src/agy/manga-ingest-runner.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-forge-manga-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Forge craft upgrades: hard AI-slop/noisy-key linter, MVU regex patching, PNG card packer, and Manga-to-Shelf', () => {
  it('flags AI-slop clichés and noisy green-light trigger keys on staged patches and passes clean prose', () => {
    const warnings = lintForgeStagedPatch({
      lorebookOps: [
        {
          op: 'add',
          comment: '【角色】测试人设',
          keys: ['霞之丘诗羽', '学校', '她'],
          constant: false,
          content: '她嘴角勾起一抹弧度，心湖似乎泛起涟漪，像只受惊的小兽。',
        },
      ],
      cardPatch: {
        firstMessage: '空气仿佛凝固了，她眼里闪过一丝不易察觉的情绪。',
      },
    });

    expect(warnings.some((w) => w.code === 'NOISY_TRIGGER_KEY' && w.matchedTokens?.includes('学校'))).toBe(true);
    expect(warnings.some((w) => w.code === 'NOISY_TRIGGER_KEY' && w.matchedTokens?.includes('她'))).toBe(true);
    expect(warnings.filter((w) => w.code === 'AI_SLOP_CLICHE').length).toBe(2);

    const cleanWarnings = lintForgeStagedPatch({
      lorebookOps: [
        {
          op: 'add',
          comment: '【角色】霞之丘诗羽',
          keys: ['霞之丘诗羽', '诗羽学姐', '霞诗子'],
          constant: false,
          content: '私立丰之崎学园三年C班学生，笔名霞诗子。说话习惯压低尾音，独处时会把圆珠笔夹在食指与中指间转动。',
        },
      ],
    });
    expect(cleanWarnings).toHaveLength(0);
  });

  it('applies regexOps + greetingOps and round-trips V2+V3 PNG character card packing with embedded lorebook', () => {
    const baseCard: CharacterCard = {
      id: 'utaha-1',
      name: '霞之丘诗羽',
      description: '黑长直轻小说作家。',
      personality: '毒舌而敏锐。',
      scenario: '放学后的视听教室。',
      firstMessage: '门没锁，进来吧。',
      messageExample: '',
      systemPrompt: '',
      postHistoryInstructions: '',
      creatorNotes: '',
      tags: ['学姐'],
      embeddedLorebook: {
        id: 'emb-1',
        name: '诗羽设定集',
        entries: [
          {
            uid: '1',
            comment: '[initvar]',
            keys: [],
            secondaryKeys: [],
            content: '好感度: 20\n当前穿搭: 校服与黑丝',
            constant: true,
            selective: false,
            order: 1,
            position: 'before_char',
            enabled: true,
          },
        ],
        scanDepth: 4,
        tokenBudget: 8000,
        recursiveScanning: false,
        maxRecursionSteps: 0,
        importedAt: new Date().toISOString(),
      },
      importedAt: new Date().toISOString(),
    };

    const patched = applyCardFieldPatch(baseCard, {
      greetingOps: [
        { op: 'add', content: '深夜截稿日前的酒店房间，桌上摊着未完的原稿。' },
      ],
      regexOps: [
        {
          op: 'add',
          scriptName: 'MVU状态栏面板',
          findRegex: '<status>([\\s\\S]*?)</status>',
          replaceString: '<details><summary>状态</summary>$1</details>',
          markdownOnly: true,
        },
      ],
    });

    expect(patched.alternateGreetings).toHaveLength(1);
    expect(patched.regexScripts).toHaveLength(1);

    const pngBuf = packCharacterCardPng(patched);
    const reparsed = parseCharacterCardPng(pngBuf);
    expect(reparsed.name).toBe('霞之丘诗羽');
    expect(reparsed.alternateGreetings).toEqual(['深夜截稿日前的酒店房间，桌上摊着未完的原稿。']);
    expect(reparsed.embeddedLorebook?.entries).toHaveLength(1);
    expect(reparsed.embeddedLorebook?.entries[0].comment).toBe('[initvar]');
    expect(reparsed.regexScripts?.[0].scriptName).toBe('MVU状态栏面板');
  });

  it('scans manga folders in natural numeric order, isolates manga API secrets, and detects series speakers', () => {
    const dir = makeTempDir();
    const storage = new TavernStorage(dir);
    storage.saveConfig({ enabled: true });
    storage.saveMangaSecrets({ apiKey: 'sk-test-secret-key' });
    expect(storage.getMangaSecrets().apiKey).toBe('sk-test-secret-key');
    expect(fs.readFileSync(path.join(dir, 'config.json'), 'utf8')).not.toContain('sk-test-secret-key');

    const mangaRoot = path.join(dir, 'manga_raw');
    for (const ch of ['第10话', '第2话', '第1话']) {
      const chDir = path.join(mangaRoot, ch);
      fs.mkdirSync(chDir, { recursive: true });
      fs.writeFileSync(path.join(chDir, '10.jpg'), 'fake');
      fs.writeFileSync(path.join(chDir, '2.jpg'), 'fake');
      fs.writeFileSync(path.join(chDir, '1.jpg'), 'fake');
    }

    const scanned = scanMangaFolderChapters(mangaRoot);
    expect(scanned.preview.ok).toBe(true);
    expect(scanned.chapters.map((c) => c.chapterTitle)).toEqual(['第1话', '第2话', '第10话']);
    expect(scanned.chapters[0].pages.map((p) => p.name)).toEqual(['1.jpg', '2.jpg', '10.jpg']);

    const shelf = new CanonShelfStore(dir);
    const added = shelf.addVolume({
      seriesTitle: '测试漫画场记',
      volumeTitle: '第1~2话',
      fileName: 'vol1.md',
      rawText: [
        '第 1 话 雨夜偶遇',
        '**霞之丘诗羽**（挑眉）：「伦理君这么晚还在教室？」',
        '**泽村英梨梨**（炸毛）：「才不是特意等你的！」',
        '**霞之丘诗羽**（轻笑）：「嘴硬的小学生呢。」',
        '**霞之丘诗羽**：「明天社团活动室见。」',
      ].join('\n\n'),
    });

    const roster = scanCanonSeriesCharacters(shelf, added.series.seriesId);
    expect(roster[0]?.name).toBe('霞之丘诗羽');
    expect(roster.some((r) => r.name === '泽村英梨梨')).toBe(true);
  });
});
