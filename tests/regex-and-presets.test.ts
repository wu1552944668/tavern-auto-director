import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import { evaluateMacros } from '../src/core/macro-engine.js';
import { compilePreset, parsePresetJson } from '../src/core/preset-parser.js';
import { applyRegexScripts, foldUnknownCustomTags, splitFloorSegments, validateNarrativeHasProse } from '../src/core/regex-engine.js';
import { applyMvuUpdates } from '../src/core/mvu-engine.js';
import {
  buildSandboxedSrcDoc,
  parseSlashCommandAction,
  parseSlashCommandToMessage,
  proseTextToStMesHtml,
} from '../src/ui/sandbox-shim.js';
import { applyHideImagesToSrcDoc, normalizeInlineHtmlForHideImages } from '../src/ui/FloorRenderer.js';
import { renderEjsTemplate } from '../src/core/ejs-engine.js';

describe('extended ST macros & depth/prefill preset compilation', () => {
  it('evaluates space/colon roll, pick, global/inc/dec vars, and context macros', () => {
    const ctx = {
      char: '诗子',
      user: '主人',
      vars: {},
      lastUserMessage: '今晚喝什么茶？',
      lastCharMessage: '红茶已经温好了。',
      lastMessageId: 7,
      rng: () => 0.5,
    };
    const out = evaluateMacros(
      '{{setglobalvar::turn::1}}{{incglobalvar::turn}}|{{roll 1d100}}|{{roll:2d6+1}}|{{pick::甲::乙::丙}}|{{lastUserMessage}}|{{lastCharMessage}}|{{lastMessageId}}',
      ctx,
    );
    expect(out).toContain('2|51|9|');
    expect(out).toContain('今晚喝什么茶？|红茶已经温好了。|7');
  });

  it('orders injection_position=1 by depth desc + order asc and bridges assistant prefill', () => {
    const raw = {
      prompts: [
        { identifier: 'chatHistory', name: 'History', role: 'system', content: '', marker: true },
        {
          identifier: 'd0',
          name: 'Depth0',
          role: 'system',
          content: 'DEPTH_ZERO',
          injection_position: 1,
          injection_depth: 0,
          injection_order: 100,
        },
        {
          identifier: 'd4',
          name: 'Depth4',
          role: 'system',
          content: 'DEPTH_FOUR',
          injection_position: 1,
          injection_depth: 4,
          injection_order: 100,
        },
        {
          identifier: 'prefill',
          name: 'Prefill',
          role: 'assistant',
          content: '明白了，我现在开始。',
          injection_position: 0,
        },
      ],
      prompt_order: [
        {
          character_id: 100001,
          order: [
            { identifier: 'chatHistory', enabled: true },
            { identifier: 'd0', enabled: true },
            { identifier: 'd4', enabled: true },
            { identifier: 'prefill', enabled: true },
          ],
        },
      ],
    };
    const preset = parsePresetJson(raw, { name: 'DepthAndPrefill' });
    const compiled = compilePreset(preset, { char: 'A', user: 'B', vars: {} }, {});
    expect(compiled.stats.prefillCount).toBe(1);
    const idx4 = compiled.postHistoryText.indexOf('DEPTH_FOUR');
    const idx0 = compiled.postHistoryText.indexOf('DEPTH_ZERO');
    const idxPrefill = compiled.postHistoryText.indexOf('明白了，我现在开始。');
    expect(compiled.postHistoryText).not.toContain('[Assistant Continuation Anchor]');
    expect(idx4).toBeGreaterThanOrEqual(0);
    expect(idx0).toBeGreaterThan(idx4);
    expect(idxPrefill).toBeGreaterThan(idx0);
  });

  it('supports EJS rendering inside postHistoryText as well as staticText', () => {
    const raw = {
      prompts: [
        { identifier: 'chatHistory', name: 'History', role: 'system', content: '', marker: true },
        {
          identifier: 'ejsPost',
          name: 'EJS Post',
          role: 'system',
          content: '<% if (stat_data.mood === "happy") { %>KEEP_SMILING<% } %>',
        },
      ],
      prompt_order: [
        {
          character_id: 100001,
          order: [
            { identifier: 'chatHistory', enabled: true },
            { identifier: 'ejsPost', enabled: true },
          ],
        },
      ],
    };
    const preset = parsePresetJson(raw, { name: 'EjsPost' });
    const compiled = compilePreset(
      preset,
      { char: 'A', user: 'B', vars: {} },
      {},
      {
        ejsRender: (s) =>
          renderEjsTemplate(s, {
            statData: { mood: 'happy' },
            vars: {},
            userName: 'B',
          }),
      },
    );
    expect(compiled.postHistoryText).toBe('KEEP_SMILING');
  });
});

describe('ST regex engine & 3-way floor splitter', () => {
  it('respects minDepth, maxDepth, placement, target, and trimStrings', () => {
    const scripts = [
      {
        scriptName: 'Hide old options',
        findRegex: '/<options>[\\s\\S]*?<\\/options>/g',
        replaceString: '',
        disabled: false,
        placement: [2],
        markdownOnly: true,
        promptOnly: true,
        minDepth: 1,
        maxDepth: null,
      },
      {
        scriptName: 'Compress ancient floor to summary',
        findRegex: '/[\\s\\S]*?<summary>([\\s\\S]*?)<\\/summary>[\\s\\S]*/g',
        replaceString: '摘要：$1',
        disabled: false,
        placement: [2],
        markdownOnly: false,
        promptOnly: true,
        minDepth: 4,
        maxDepth: null,
        trimStrings: ['```'],
      },
    ];

    const sample = '正文内容。<summary>```本楼发生大事```</summary><options>A/B</options>';
    // depth=0 display keeps options
    const d0 = applyRegexScripts(sample, scripts, { placement: 2, target: 'display', depth: 0 });
    expect(d0).toContain('<options>A/B</options>');
    // depth=1 display hides options
    const d1 = applyRegexScripts(sample, scripts, { placement: 2, target: 'display', depth: 1 });
    expect(d1).not.toContain('<options>');
    // depth=5 prompt compresses to trimmed summary
    const d5Prompt = applyRegexScripts(sample, scripts, { placement: 2, target: 'prompt', depth: 5 });
    expect(d5Prompt).toBe('摘要：本楼发生大事');
  });

  it('splits mixed post-regex floor output into text, static html, and interactive widget', () => {
    const mixed = [
      '「今晚月色真好。」',
      '<details><summary>本楼背景</summary>书房内灯火微暗。</details>',
      '```html\n<!DOCTYPE html><html><body><button onclick="triggerSlash(\'/send 喝茶\')">喝茶</button><script>console.log(1)</script></body></html>\n```',
    ].join('\n\n');

    const segs = splitFloorSegments(mixed);
    expect(segs.map((s) => s.kind)).toEqual(['text', 'html', 'widget']);
  });

  it('folds ANY unseen custom XML tags generically while unwrapping prose containers and keeping HTML intact', () => {
    const raw = [
      '<brand_new_cot>未见过的新预设思维链</brand_new_cot>',
      '<narrative>这是真正的暖纸正文。</narrative>',
      '<game>小猫之神包裹的正文段落。</game>',
      '<Interleaving><thinking>交错思考内容</thinking>交错正文内容。</Interleaving>',
      '<custom_xyz_meta>某些元数据</custom_xyz_meta>',
      '<div class="keep">标准HTML保留</div>',
      '<StatusPlaceHolderImpl/>',
    ].join('\n');

    const folded = foldUnknownCustomTags(raw);
    expect(folded).toContain('<details><summary>💭 brand_new_cot</summary>');
    expect(folded).toContain('<details><summary>💭 thinking</summary>');
    expect(folded).toContain('<details><summary>🏷️ custom_xyz_meta</summary>');
    expect(folded).toContain('这是真正的暖纸正文。');
    expect(folded).toContain('小猫之神包裹的正文段落。');
    expect(folded).toContain('交错正文内容。');
    expect(folded).not.toContain('<narrative>');
    expect(folded).not.toContain('<game>');
    expect(folded).not.toContain('<Interleaving>');
    expect(folded).not.toContain('<StatusPlaceHolderImpl/>');
    expect(folded).toContain('<div class="keep">标准HTML保留</div>');
  });

  it('preserves <StatusPlaceHolderImpl/> for card regexes and isolates styled HTML widgets from leading prose', () => {
    const mvuOut = applyMvuUpdates(
      { hp: 100 },
      '夜色深沉。\n<update><JSONPatch>[{"op":"replace","path":"/hp","value":90}]</JSONPatch></update>\n<StatusPlaceHolderImpl/>',
    );
    expect(mvuOut.statData.hp).toBe(90);
    expect(mvuOut.cleanedText).toContain('<StatusPlaceHolderImpl/>');

    const cardStatusRegex = [
      {
        scriptName: 'Render MVU Status Card',
        findRegex: '/<StatusPlaceHolderImpl\\s*\\/?>/gi',
        replaceString: '<style>.hud{color:gold}</style><div class="hud">HP: 90</div>',
        disabled: false,
        placement: [2],
        markdownOnly: true,
        promptOnly: false,
      },
    ];

    const afterRegex = applyRegexScripts(mvuOut.cleanedText, cardStatusRegex, {
      placement: 2,
      target: 'display',
      depth: 0,
    });
    const afterFallback = foldUnknownCustomTags(afterRegex);
    const segs = splitFloorSegments(afterFallback);
    expect(segs.map((s) => s.kind)).toEqual(['text', 'widget']);
    if (segs[0].kind === 'text') expect(segs[0].content).toBe('夜色深沉。');
    if (segs[1].kind === 'widget') expect(segs[1].html).toContain('class="hud"');
  });

  it('parses ST slash commands cleanly for preset option buttons (send & setInput) and exposes getCurrentMessageId', () => {
    expect(parseSlashCommandToMessage('/send 继续探索主殿 || /trigger')).toBe('继续探索主殿');
    expect(parseSlashCommandToMessage('/sendas name="主人" 倒杯红茶')).toBe('倒杯红茶');
    expect(parseSlashCommandAction('/setinput 先观察四周动静')).toEqual({
      action: 'setInput',
      text: '先观察四周动静',
    });
    expect(parseSlashCommandToMessage('直接行动文本')).toBe('直接行动文本');
    expect(parseSlashCommandToMessage('/trigger')).toBeNull();

    const doc = buildSandboxedSrcDoc('<div>widget</div>', {
      widgetId: 'w1',
      charName: 'Lyra',
      userName: 'Reader',
      statData: {},
      currentMessageId: 10,
      currentNarrative: '正文<wave_options>选项A</wave_options>',
      storyTurns: [{ index: 10, narrative: '正文<wave_options>选项A</wave_options>' }],
    });
    expect(doc).toContain('getCurrentMessageId');
    expect(doc).toContain('CURRENT_ID = 10');
  });
});

describe('synthetic multi-preset compilation & regex pipeline regression', () => {
  it('compiles a full multi-section preset with random macros, prefill, and display regexes cleanly', () => {
    const raw = {
      prompts: [
        { identifier: 'main', name: 'Main Style', role: 'system', content: 'Style seed: {{random::ink::vellum::lantern}} for {{char}}.' },
        { identifier: 'charDescription', name: 'Char', role: 'system', content: '', marker: true },
        { identifier: 'chatHistory', name: 'History', role: 'system', content: '', marker: true },
        { identifier: 'out', name: 'Output Rules', role: 'system', content: 'Reply cleanly to {{user}}.' },
        { identifier: 'prefill', name: 'Prefill', role: 'assistant', content: 'Understood, continuing the scene.' },
      ],
      prompt_order: [
        {
          character_id: 100001,
          order: [
            { identifier: 'main', enabled: true },
            { identifier: 'charDescription', enabled: true },
            { identifier: 'chatHistory', enabled: true },
            { identifier: 'out', enabled: true },
            { identifier: 'prefill', enabled: true },
          ],
        },
      ],
      extensions: {
        regex_scripts: [
          {
            scriptName: 'Beautify Options',
            findRegex: '/<custom_options>([\\s\\S]*?)<\\/custom_options>/g',
            replaceString: '<style>.opt{color:#d8c3a5}</style><div class="opt">$1</div>',
            disabled: false,
            placement: [2],
            markdownOnly: true,
            promptOnly: false,
          },
        ],
      },
    };

    const preset = parsePresetJson(raw, { name: 'SyntheticPreset' });
    const compiled = compilePreset(
      preset,
      { char: 'Lyra', user: 'Reader', vars: {} },
      { charDescription: 'A calm archivist.' },
    );

    expect(compiled.staticText).not.toContain('{{random::');
    expect(compiled.postHistoryText).toContain('Understood, continuing the scene.');
    expect(compiled.postHistoryText).not.toContain('[Assistant Continuation Anchor]');

    const sampleAi = '<custom_think>Drafting beat</custom_think>\n「晚风微凉。」\n<custom_options>选项一</custom_options>';
    const afterRegex = applyRegexScripts(sampleAi, preset.regexScripts, {
      placement: 2,
      target: 'display',
      depth: 0,
    });
    const afterFallback = foldUnknownCustomTags(afterRegex);
    const segments = splitFloorSegments(afterFallback);
    expect(segments.map((s) => s.kind)).toEqual(['html', 'text', 'widget']);
  });

  it('prevents unbounded paired-quote card regexes from eating prose or ripping open preset <!DOCTYPE html> widgets', () => {
    const scripts = [
      {
        scriptName: '前端综合面板',
        findRegex: '/<options>([\\s\\S]*?)<\\/options>/gi',
        replaceString:
          "```html\n<!DOCTYPE html>\n<html><head><style>\n/* —— 暗黑主题（跟随小猫之神控制台） —— */\n:root[data-theme='dark'] { --rose: #e48eab; }\n</style></head><body><script>const raw = `$1`;</script></body></html>\n```",
        disabled: false,
        placement: [2],
        markdownOnly: true,
        promptOnly: false,
      },
      {
        scriptName: '一键双语转中文对话',
        findRegex: '/「[\\s\\S]*?（([\\s\\S]*?)）」/gm',
        replaceString: '「$1」',
        disabled: false,
        placement: [2],
        markdownOnly: false,
        promptOnly: false,
      },
    ];

    const floorRaw = [
      '2011年3月17日，初春的夕阳落在天桥上。',
      '鹿目圆轻声说：「今天放学一起走吧。」',
      '中间有三段绝不能被吞掉的正文描写。',
      '沙耶香笑着回答：「いいよ\n（好呀，顺便去听新CD）」',
      '<options>1. 回应她的提议「去唱片店（顺路观察四周）」</options>',
    ].join('\n\n');

    const rendered = applyRegexScripts(floorRaw, scripts, {
      placement: 2,
      target: 'display',
      depth: 0,
    });

    expect(rendered).toContain('「今天放学一起走吧。」');
    expect(rendered).toContain('中间有三段绝不能被吞掉的正文描写。');
    expect(rendered).toContain('「好呀，顺便去听新CD」');
    expect(rendered).not.toContain('「跟随小猫之神控制台）');

    const segs = splitFloorSegments(rendered);
    expect(segs.map((s) => s.kind)).toEqual(['text', 'widget']);

    // Bare ```\n<!DOCTYPE html>...\n``` fences (used by 思维链折叠 / 状态栏界面) also unwrap cleanly without stray ```
    const bareFenced = '前文段落\n\n```\n<!DOCTYPE html><html><head><style>.a{}</style></head><body>面板</body></html>\n```\n\n后文段落';
    const bareSegs = splitFloorSegments(bareFenced);
    expect(bareSegs.map((s) => s.kind)).toEqual(['text', 'widget', 'text']);
    expect((bareSegs[0] as { kind: 'text'; content: string }).content).toBe('前文段落');
    expect((bareSegs[2] as { kind: 'text'; content: string }).content).toBe('后文段落');
  });

  it('unifies inline-style HTML status cards (kind="html") and late body <style> blocks when hideImages is enabled', () => {
    const inlineCardHtml =
      '<div style="background:linear-gradient(135deg,#fff5f7,#ffeef2);border:1px solid #f4b8c8;border-radius:14px;padding:14px;box-shadow:0 6px 18px rgba(224,132,158,0.18);">' +
      '<div style="display:flex;border-bottom:1px dashed rgba(224,132,158,0.4);"><span style="font-weight:700;color:#b84566;">🌸 新婚日常手账</span></div>' +
      '<div style="background:rgba(244,164,186,0.22);color:#9f3454 !important;border-left:3px solid #e48eab;padding:4px 10px;">💬 小司心声</div>' +
      '</div>';

    const cleaned = normalizeInlineHtmlForHideImages(inlineCardHtml, true);
    expect(cleaned).not.toContain('linear-gradient');
    expect(cleaned).not.toContain('#fff5f7');
    expect(cleaned).not.toContain('#b84566');
    expect(cleaned).not.toContain('#9f3454');
    expect(cleaned).not.toContain('#e48eab');
    expect(cleaned).toContain('display: flex');
    expect(cleaned).toContain('border-radius: 14px');
    expect(cleaned).toContain('border-left: 3px solid rgba(255,255,255,0.16)');

    // srcDoc injection places __tavern_hide_img right before </body> so it overrides <style> blocks inside <body>
    const doc = '<!DOCTYPE html><html><head></head><body><style>.card{background:#fff!important}</style><div class="card">Hi</div></body></html>';
    const hiddenDoc = applyHideImagesToSrcDoc(doc, true);
    expect(hiddenDoc.indexOf('__tavern_hide_img')).toBeGreaterThan(hiddenDoc.indexOf('.card{background:#fff!important}'));
  });

  it('rejects CoT-only or truncated unclosed <think_nya> outputs with zero story prose', () => {
    const truncated = '<think_nya>\n喵呜~先按规矩梳理六个步骤……在探春的目光与动作上，附齐 `<summary>` 与 ';
    const r1 = validateNarrativeHasProse(truncated);
    expect(r1.ok).toBe(false);
    expect(r1.unclosedCot).toBe(true);
    expect(r1.proseChars).toBe(0);

    const closedNoProse = '<think_nya>思考完毕</think_nya>\n<StatusPlaceHolderImpl/>';
    const r2 = validateNarrativeHasProse(closedNoProse);
    expect(r2.ok).toBe(false);
    expect(r2.proseChars).toBe(0);

    const validWithCot = '<think_nya>简短构思</think_nya>\n东厢房内四支红蜡高烧，王熙凤抬眸冷笑了一声，指尖轻轻叩在桌面。';
    const r3 = validateNarrativeHasProse(validWithCot);
    expect(r3.ok).toBe(true);
    expect(r3.proseChars).toBeGreaterThan(20);

    // Short plain prose without CoT tag stays allowed
    expect(validateNarrativeHasProse('她推开门走了进来。').ok).toBe(true);
  });

  it('splits trailing narrative prose out of bare styled widgets and decodes HTML entities in widget titles', () => {
    const bigCss = `.demo-card{color:#e2e8f0;${'border-color:#00a8ff;'.repeat(140)}}`;
    const input = [
      '前文段落一。',
      '',
      `<style>${bigCss}</style><div class="demo-card"><details class="demo-sec"><summary>&gt;&gt; 详情展开</summary><div class="demo-line">30 &gt;= 28</div></details><div class="demo-foot">CARD FOOTER</div></div>`,
      '',
      '卡片之后的后置正文段落。',
      '',
      '第二段后置正文也应保留在阅读器中。',
    ].join('\n');

    const segs = splitFloorSegments(input);
    expect(segs).toHaveLength(3);
    expect(segs[0]).toEqual({ kind: 'text', content: '前文段落一。' });
    expect(segs[1].kind).toBe('widget');
    if (segs[1].kind === 'widget') {
      expect(segs[1].title).toBe('>> 详情展开');
      expect(segs[1].html).toContain('CARD FOOTER');
      expect(segs[1].html).not.toContain('卡片之后的后置正文段落');
    }
    expect(segs[2]).toEqual({
      kind: 'text',
      content: '卡片之后的后置正文段落。\n\n第二段后置正文也应保留在阅读器中。',
    });

    const fullDoc = [
      '<!DOCTYPE html><html><head><title>A &amp; B</title></head><body>',
      '',
      '文档内部段落',
      '',
      '</body></html>',
    ].join('\n');
    const docSegs = splitFloorSegments(fullDoc);
    expect(docSegs).toHaveLength(1);
    expect(docSegs[0].kind).toBe('widget');
    if (docSegs[0].kind === 'widget') {
      expect(docSegs[0].title).toBe('A & B');
      expect(docSegs[0].html).toContain('文档内部段落');
    }
  });

  it('keeps interleaved bare styled widgets, open containers, CRLF scripts, and blank lines inside inline elements intact', () => {
    const bigCss = `.box{color:#fff;${'padding:4px;'.repeat(230)}}`;
    const widget = `<style>${bigCss}</style><div class="box">CARD</div>`;
    const input = ['开头正文。', widget, '中间正文。', widget, '结尾正文。'].join('\n\n');
    const segs = splitFloorSegments(input);
    expect(segs.map((s) => s.kind)).toEqual(['text', 'widget', 'text', 'widget', 'text']);

    for (const tag of ['p', 'pre', 'textarea', 'figure', 'span']) {
      const tagWidget =
        '<style>' + '.box{color:red}'.repeat(180) + '</style><div>Title</div><' + tag + '>first\n\n    second</' + tag + '>';
      expect(splitFloorSegments(tagWidget + '\n\nafter')).toEqual([
        { kind: 'widget', html: tagWidget },
        { kind: 'text', content: 'after' },
      ]);
    }

    const crlfWidget = [
      '<style>.x::after { content: "<div>"; }\n\n   .y { color:red }</style>',
      '<div title="a > b">box</div><!-- <section> -->',
      '<script>const text = `<div>\n\n    keep indent`;</script>',
    ].join('\r\n');
    expect(splitFloorSegments(crlfWidget + '\r\n \t\r\n正文')).toEqual([
      { kind: 'widget', html: crlfWidget },
      { kind: 'text', content: '正文' },
    ]);
  });

  it('renders SillyTavern inline colored <span>, HTML character entities (&#x300E;), and fenced status blocks cleanly while neutralizing XSS', () => {
    const greetingSample = [
      '艾琳露出微笑：<span style=\'color: #FF3333\'>&#x300E;可是我们之间的契约…？&#x300F;</span>她眨了眨眼。',
      '',
      '```json',
      '&#x300E;初次见面&#x300F;',
      '[Day 1|6:30pm | 教室走廊 | 晴朗]',
      '角色姓名: [诺兰 & 艾琳]',
      '```',
    ].join('\n');

    const renderedNormal = proseTextToStMesHtml(greetingSample, true);
    // Inline colored span stays real HTML, entities decoded to 『...』
    expect(renderedNormal).toContain("<span style='color: #FF3333'><q>『可是我们之间的契约…？』</q></span>");
    expect(renderedNormal).not.toContain('&lt;span');
    expect(renderedNormal).not.toContain('&#x300E;');
    // Multi-line fenced block preserves line breaks, strips `json`, and decodes entities
    expect(renderedNormal).toContain('<pre class="story-codeblock"><code class="language-json">『初次见面』\n[Day 1|6:30pm | 教室走廊 | 晴朗]\n角色姓名: [诺兰 &amp; 艾琳]</code></pre>');

    // In hideImages mode, inline color style is cleanly stripped to <span> without leaving escaped `<span >`
    const renderedHideImg = normalizeInlineHtmlForHideImages(renderedNormal, true);
    expect(renderedHideImg).toContain('<span><q>『可是我们之间的契约…？』</q></span>');
    expect(renderedHideImg).not.toContain('#FF3333');
    expect(renderedHideImg).not.toContain('&lt;span');

    // XSS payloads (direct and entity-encoded) are strictly neutralized
    const xss = proseTextToStMesHtml(
      '<script>alert(1)</script><span onclick="evil()" style="color:expression(alert(1))">&#x3c;img src=x onerror=alert(1)&#x3e;</span><img src="javascript:alert(1)" onerror="evil()">',
      true,
    );
    expect(xss).not.toContain('<script>');
    expect(xss).not.toContain('onclick');
    expect(xss).not.toContain('onerror="evil()"');
    expect(xss).not.toContain('javascript:');
    expect(xss).not.toContain('expression(');
    expect(xss).toContain('<span>&lt;img src=x onerror=alert(1)&gt;</span><img>');
  });
});
