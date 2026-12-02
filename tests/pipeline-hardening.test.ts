import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { applyMvuUpdates } from '../src/core/mvu-engine.js';
import {
  applyRegexScripts,
  closeDanglingCotTags,
  foldUnknownCustomTags,
  splitFloorSegments,
} from '../src/core/regex-engine.js';
import { extractMemorySummary, stripMemorySummaryTags } from '../src/core/memory-engine.js';
import { parseCharacterCardJson } from '../src/core/card-parser.js';
import { StoryLogStore } from '../src/core/story-log.js';

describe('Pipeline hardening (CoT closure, MVU/Memory span protection, SVG safety, fast line count)', () => {
  it('closes dangling <think_nya> before <game> and preserves prose through MVU -> Regex -> Memory', () => {
    const raw = [
      '<think_nya>',
      '计划本轮在末尾使用 `<UpdateVariable>` 更新好感，并附上 `<memory_summary>`。',
      '<game>',
      '<text>',
      '夕阳洒在体育馆的木地板上，她轻轻扬起嘴角。',
      '</text>',
      '</game>',
      '<UpdateVariable>',
      '_.set("好感", 15);',
      '</UpdateVariable>',
      '<memory_summary>体育馆夕阳对话，好感提升至 15。</memory_summary>',
    ].join('\n');

    const healed = closeDanglingCotTags(raw);
    expect(healed).toContain('</think_nya>\n<game>');

    const mvu = applyMvuUpdates({ 好感: 5 }, healed);
    expect(mvu.statData['好感']).toBe(15);
    expect(mvu.cleanedText).toContain('夕阳洒在体育馆的木地板上，她轻轻扬起嘴角。');
    expect(mvu.cleanedText).toContain('`<UpdateVariable>`');

    const mem = extractMemorySummary(mvu.cleanedText);
    expect(mem.matchedTag).toBe('memory_summary');
    expect(mem.summary).toBe('体育馆夕阳对话，好感提升至 15。');
    expect(mem.strippedText).toContain('夕阳洒在体育馆的木地板上，她轻轻扬起嘴角。');
    expect(mem.strippedText).toContain('`<memory_summary>`');

    const folded = foldUnknownCustomTags(mem.strippedText, 'fold');
    expect(folded).toContain('夕阳洒在体育馆的木地板上，她轻轻扬起嘴角。');
    expect(folded).not.toContain('<text>');
    expect(folded).not.toContain('</text>');
    expect(folded).toContain('<details><summary>💭 think_nya</summary>');
  });

  it('preserves <text> inside <svg> while unwrapping standalone <text> prose wrappers', () => {
    const input = '<svg viewBox="0 0 100 20"><text x="0" y="15">SVG标题</text></svg>\n<text>正文段落</text>';
    const folded = foldUnknownCustomTags(input, 'fold');
    expect(folded).toContain('<svg viewBox="0 0 100 20"><text x="0" y="15">SVG标题</text></svg>');
    expect(folded).toContain('正文段落');
    expect(folded).not.toContain('<text>正文段落</text>');
  });

  it('masks CoT blocks nested inside outer containers like <response> and custom reasoning tags', () => {
    const raw = [
      '<response>',
      '<reasoning>计划里提到了 <UpdateVariable> 但不该吞正文。</reasoning>',
      '<think_nya>再次提到 <UpdateVariable> 示例。</think_nya>',
      '这是外层容器内必须完整保留的正文段落。',
      '</response>',
      '<UpdateVariable>',
      '_.set("gold", 88);',
      '</UpdateVariable>',
    ].join('\n');

    const mvu = applyMvuUpdates({ gold: 10 }, raw);
    expect(mvu.statData['gold']).toBe(88);
    expect(mvu.cleanedText).toContain('这是外层容器内必须完整保留的正文段落。');
    expect(mvu.cleanedText).toContain('<reasoning>计划里提到了 <UpdateVariable> 但不该吞正文。</reasoning>');
  });

  it('does not let distant stray backticks on a long line mask a genuine MVU block', () => {
    const filler = '文'.repeat(200);
    const raw = `开头\`${filler}<UpdateVariable>_.set("mp", 77);</UpdateVariable>${filler}\`结尾`;
    const mvu = applyMvuUpdates({ mp: 1 }, raw);
    expect(mvu.statData['mp']).toBe(77);
  });

  it('prevents cross-tag <update>...</UpdateVariable> mismatch from swallowing prose', () => {
    const raw = [
      '正文里提到了 <update> 这个词。',
      '接下来是一大段绝对不能被吞掉的正文内容。',
      '<UpdateVariable>',
      '_.set("hp", 99);',
      '</UpdateVariable>',
    ].join('\n');

    const mvu = applyMvuUpdates({ hp: 50 }, raw);
    expect(mvu.statData['hp']).toBe(99);
    expect(mvu.cleanedText).toContain('正文里提到了 <update> 这个词。');
    expect(mvu.cleanedText).toContain('接下来是一大段绝对不能被吞掉的正文内容。');
  });

  it('prevents $& injection when replacing <user> and <char> in regex scripts', () => {
    const out = applyRegexScripts(
      'Hello world',
      [
        {
          scriptName: 'user-char-test',
          findRegex: '/world/g',
          replaceString: '<user> & <char>',
          disabled: false,
          placement: [2],
        },
      ],
      {
        placement: 2,
        target: 'display',
        depth: 0,
        macroCtx: {
          user: 'A$&B',
          char: 'C$$D',
          vars: {},
        },
      },
    );
    expect(out).toBe('Hello A$&B & C$$D');
  });

  it('ignores <summary> inside arbitrarily deep nested <details> blocks', () => {
    const html = [
      '<details><summary>L1</summary>',
      '<details><summary>L2</summary>',
      '<details><summary>L3</summary>',
      '<details><summary>L4</summary>',
      '<details><summary>L5</summary><p>深层内容</p></details>',
      '</details></details></details></details>',
      '普通正文内容。',
    ].join('\n');
    const mem = extractMemorySummary(html);
    expect(mem.summary).toBe('');
    expect(mem.matchedTag).toBeNull();
    expect(stripMemorySummaryTags('`<memory_summary>fake</memory_summary>`\n正文')).toContain(
      '`<memory_summary>fake</memory_summary>`',
    );
  });

  it('parses creator and character_version and counts JSONL turns via raw byte scan', () => {
    const card = parseCharacterCardJson({
      spec: 'chara_card_v2',
      data: {
        name: '测试角色',
        creator: '原创作者',
        character_version: '2.4.1',
      },
    });
    expect(card.creator).toBe('原创作者');
    expect(card.characterVersion).toBe('2.4.1');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-byte-count-'));
    try {
      const store = new StoryLogStore(tmpDir);
      expect(store.countTurns('demo')).toBe(0);
      store.appendTurn('demo', { narrative: '第一轮' });
      store.appendTurn('demo', { narrative: '第二轮' });
      expect(store.countTurns('demo')).toBe(2);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('closes a second unclosed CoT tag after an earlier closed one and ignores code spans', () => {
    const multiCot = [
      '<think>第一段已经正常闭合</think>',
      '<report_nya>第二段忘了闭合',
      '<game>正式剧情正文。</game>',
    ].join('\n');
    const healed = closeDanglingCotTags(multiCot);
    expect(healed).toContain('</report_nya>\n<game>');

    const codeOnly = [
      '说明示例：`<think>` 标签不要乱用。',
      '```xml',
      '<think_nya>',
      '```',
      '<game>正文不受影响。</game>',
    ].join('\n');
    expect(closeDanglingCotTags(codeOnly)).toBe(codeOnly);
  });

  it('allows @keyframes inside scoped lightweight inline <style> while still isolating @media body selectors', () => {
    const withKeyframes = [
      '<style>.pulse{animation:p 1s infinite}@keyframes p{from{opacity:.5}to{opacity:1}}</style>',
      '<div class="pulse">微光闪烁</div>',
      '',
      '后面紧跟正常的暖墨正文段落。',
    ].join('\n');
    const segs = splitFloorSegments(withKeyframes);
    expect(segs.map((s) => s.kind)).toEqual(['html', 'text']);

    const unsafeMedia = [
      '<style>@media (max-width:600px){body{background:red}}</style>',
      '<div class="pulse">危险样式</div>',
      '',
      '后面正文。',
    ].join('\n');
    const unsafeSegs = splitFloorSegments(unsafeMedia);
    expect(unsafeSegs.some((s) => s.kind === 'widget')).toBe(true);
  });
});
