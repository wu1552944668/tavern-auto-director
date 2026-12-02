import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { evaluateMacros } from '../src/core/macro-engine.js';
import { applyMvuUpdates, computeMvuBlockSignature } from '../src/core/mvu-engine.js';
import { blankSpans, mergeSpans, removeSpans } from '../src/core/text-ranges.js';
import { TavernStorage } from '../src/core/storage.js';
import { StoryLogStore } from '../src/core/story-log.js';
import { handlePreInvocation } from '../src/agy/hook-pre-invocation.js';
import { handleSessionStart } from '../src/agy/hook-session-start.js';
import type { CharacterCard, Lorebook } from '../src/core/types.js';

const baseCtx = { char: 'A', user: 'U', vars: {} as Record<string, string> };

const TEST_CARD: CharacterCard = {
  id: 'testcard',
  name: '测试',
  description: 'd',
  personality: 'p',
  scenario: 's',
  firstMessage: '',
  messageExample: '',
  systemPrompt: '',
  postHistoryInstructions: '',
  creatorNotes: '',
  tags: [],
  importedAt: new Date().toISOString(),
};

/** Builds a throwaway data dir with one card, one transcript, and a controllable session. */
function makeHookFixture(aiText: string) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-regr-'));
  const storage = new TavernStorage(tmpDir);
  storage.saveCard(TEST_CARD);
  storage.saveConfig({
    enabled: true,
    activeCardId: TEST_CARD.id,
    directorMode: false,
    statelessPerTurn: false,
    activeLorebookIds: [],
  });
  const transcriptPath = path.join(tmpDir, 'transcript.jsonl');
  fs.writeFileSync(
    transcriptPath,
    `${JSON.stringify({ type: 'USER_INPUT', step_index: 1, created_at: '2026-12-01T10:00:00Z', text: '继续' })}\n${JSON.stringify({ type: 'MODEL_OUTPUT', step_index: 2, created_at: '2026-12-01T10:00:05Z', text: aiText })}\n`,
    'utf8',
  );
  return { tmpDir, storage, transcriptPath };
}

function seedSession(
  storage: TavernStorage,
  patch: Record<string, unknown>,
): void {
  const s = storage.getSession('default');
  storage.saveSession({
    ...s,
    rpModeActive: true,
    sessionStartCardId: TEST_CARD.id,
    sessionStartPresetId: '',
    lastDispatchedUserStep: 'seed',
    ...patch,
  } as never);
}

describe('v0.8.3 regression · A batch', () => {
  it('#6 {{date}} / {{isodate}} resolve to the LOCAL calendar date, not UTC', () => {
    // 2026-12-01T17:30:00Z == 2026-12-02 01:30 in UTC+8 — the UTC date must never leak out.
    const lateNight = new Date('2026-12-01T17:30:00Z');
    const expected = `${lateNight.getFullYear()}-${String(lateNight.getMonth() + 1).padStart(2, '0')}-${String(lateNight.getDate()).padStart(2, '0')}`;

    expect(evaluateMacros('{{date}}', { ...baseCtx, now: lateNight })).toBe(expected);
    expect(evaluateMacros('{{isodate}}', { ...baseCtx, now: lateNight })).toBe(expected);
    expect(expected).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('#6 {{time}} / {{weekday}} stay consistent with the local date', () => {
    const d = new Date('2026-12-01T17:30:00Z');
    expect(evaluateMacros('{{time}}', { ...baseCtx, now: d })).toMatch(/^\d{2}:\d{2}$/);
    expect(['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']).toContain(
      evaluateMacros('{{weekday}}', { ...baseCtx, now: d }),
    );
  });

  it('#8 mergeSpans drops inverted spans instead of letting blankSpans throw RangeError', () => {
    const inverted = [{ start: 5, end: 3 }];
    expect(mergeSpans(inverted)).toEqual([]);
    expect(() => blankSpans('hello world', inverted)).not.toThrow();
    expect(blankSpans('hello world', inverted)).toBe('hello world');
    expect(() => removeSpans('hello world', inverted)).not.toThrow();
    expect(removeSpans('hello world', inverted)).toBe('hello world');
  });

  it('#8 mergeSpans keeps valid single spans and still merges overlaps', () => {
    expect(mergeSpans([{ start: 0, end: 3 }])).toEqual([{ start: 0, end: 3 }]);
    expect(mergeSpans([{ start: 0, end: 5 }, { start: 3, end: 8 }])).toEqual([{ start: 0, end: 8 }]);
    expect(mergeSpans([{ start: 2, end: 6 }, { start: 9, end: 4 }])).toEqual([{ start: 2, end: 6 }]);
  });

  it('#7 JSON Patch array add rejects negative indexes instead of splicing from the tail', () => {
    const res = applyMvuUpdates(
      { 背包: ['a', 'b'] },
      '<update>[{"op":"add","path":"/背包/-1","value":"c"}]</update>',
    );
    expect(res.statData).toEqual({ 背包: ['a', 'b'] });
    expect(res.appliedCount).toBe(0);
    expect(res.rejectedPaths).toEqual(['/背包/-1']);
  });

  it('#7 JSON Patch array add still supports "-" append and in-range insert', () => {
    expect(
      applyMvuUpdates({ 背包: ['a', 'b'] }, '<update>[{"op":"add","path":"/背包/-","value":"c"}]</update>').statData,
    ).toEqual({ 背包: ['a', 'b', 'c'] });
    expect(
      applyMvuUpdates({ 背包: ['a', 'b'] }, '<update>[{"op":"add","path":"/背包/1","value":"c"}]</update>').statData,
    ).toEqual({ 背包: ['a', 'c', 'b'] });
  });
});

describe('v0.8.3 regression · B batch (MVU double-apply + fork)', () => {
  it('#1 signature ignores surrounding prose but distinguishes payload changes', () => {
    const a = computeMvuBlockSignature('她笑了。<update>_.add("好感度",5)</update>');
    const b = computeMvuBlockSignature('她微微一笑。\n\n<update>_.add("好感度",5)</update>\n（完）');
    const c = computeMvuBlockSignature('她笑了。<update>_.add("好感度",50)</update>');

    expect(a).not.toBe('');
    expect(b).toBe(a);
    expect(c).not.toBe(a);
    expect(computeMvuBlockSignature('没有变量更新的普通正文')).toBe('');
  });

  it('#1 PreInvocation skips MVU blocks already applied by story_commit_turn', () => {
    const aiText = '她笑了。<update>_.add("好感度", 5)</update>';
    const { tmpDir, storage, transcriptPath } = makeHookFixture(aiText);
    try {
      seedSession(storage, {
        statData: { 好感度: 15 },
        // Signatures are card-scoped: `${cardId}|${blockSignature}`.
        lastCommittedMvuSignature: `${TEST_CARD.id}#default|${computeMvuBlockSignature(aiText)}`,
      });

      handlePreInvocation(
        { conversationId: 'default', lastUserInput: '继续', transcriptPath, invocationNum: 1 },
        storage,
      );

      // Must stay 15 — the payload was already applied by the commit path.
      expect(storage.getSession('default').statData).toEqual({ 好感度: 15 });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('#1 a payload committed under ANOTHER card cannot shadow this card update', () => {
    const aiText = '她笑了。<update>_.add("好感度", 5)</update>';
    const { tmpDir, storage, transcriptPath } = makeHookFixture(aiText);
    try {
      // Card B has committed a DIFFERENT payload before; this turn's payload must still apply.
      // (With an unscoped signature, a byte-identical payload from card A would have swallowed it.)
      seedSession(storage, {
        statData: { 好感度: 0 },
        lastCommittedMvuSignature: `${TEST_CARD.id}#default|deadbeef`,
        sessionStartCardId: TEST_CARD.id,
      });

      handlePreInvocation(
        { conversationId: 'default', lastUserInput: '继续', transcriptPath, invocationNum: 1 },
        storage,
      );

      expect(storage.getSession('default').statData).toEqual({ 好感度: 5 });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('#1 the turn after a card switch never applies the previous card leftover transcript text', () => {
    const aiText = '她笑了。<update>_.add("好感度", 5)</update>';
    const { tmpDir, storage, transcriptPath } = makeHookFixture(aiText);
    try {
      // `sessionStartCardId` already equals the new card (2nd turn after the switch), but the last
      // COMMITTED payload still names the OLD card -> the transcript tail belongs to OLD-CARD.
      seedSession(storage, {
        statData: { 好感度: 0 },
        lastCommittedMvuSignature: `OLD-CARD#default|${computeMvuBlockSignature(aiText)}`,
        sessionStartCardId: TEST_CARD.id,
      });

      handlePreInvocation(
        { conversationId: 'default', lastUserInput: '继续', transcriptPath, invocationNum: 1 },
        storage,
      );

      // The tail belongs to OLD-CARD; it must not leak into the new card's statData.
      expect(storage.getSession('default').statData).toEqual({ 好感度: 0 });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('#1 switching playthrough slot must not leak the previous playthrough tail', () => {
    const aiText = '她笑了。<update>_.add("好感度", 5)</update>';
    const { tmpDir, storage, transcriptPath } = makeHookFixture(aiText);
    try {
      // Active playthrough is now slot-2, but the last commit belonged to `default`.
      storage.saveConfig({ activeChatSlots: { [TEST_CARD.id]: 'slot-2' } });
      seedSession(storage, {
        statData: { 好感度: 0 },
        lastCommittedMvuSignature: `${TEST_CARD.id}#default|${computeMvuBlockSignature(aiText)}`,
        sessionStartCardId: TEST_CARD.id,
      });

      handlePreInvocation(
        { conversationId: 'default', lastUserInput: '继续', transcriptPath, invocationNum: 1 },
        storage,
      );

      expect(storage.getSession('default').statData).toEqual({ 好感度: 0 });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('#1 fresh <update> in a switched slot/card applies via fallback instead of locking permanently', () => {
    const oldCommitText = '旧周目。<update>_.add("好感度", 5)</update>';
    const newSlotText = '新周目剧情。<update>_.add("好感度", 8)</update>';
    const { tmpDir, storage, transcriptPath } = makeHookFixture(newSlotText);
    try {
      storage.saveConfig({ activeChatSlots: { [TEST_CARD.id]: 'slot-2' } });
      seedSession(storage, {
        statData: { 好感度: 10 },
        lastCommittedMvuSignature: `${TEST_CARD.id}#default|${computeMvuBlockSignature(oldCommitText)}`,
        sessionStartCardId: TEST_CARD.id,
      });

      handlePreInvocation(
        { conversationId: 'default', lastUserInput: '继续', transcriptPath, invocationNum: 1 },
        storage,
      );

      const saved = storage.getSession('default');
      expect(saved.statData).toEqual({ 好感度: 18 });
      expect(saved.lastCommittedMvuSignature).toBeUndefined();

      // Even if a subsequent card switch had an empty-block commit signature (`OLD-CARD#default|`),
      // fallback on the active card must still apply.
      const thirdText = '第三轮。<update>_.add("好感度", 2)</update>';
      fs.writeFileSync(
        transcriptPath,
        `${JSON.stringify({ type: 'USER_INPUT', step_index: 3, created_at: '2026-12-01T10:02:00Z', text: '再继续' })}\n${JSON.stringify({ type: 'MODEL_OUTPUT', step_index: 4, created_at: '2026-12-01T10:02:05Z', text: thirdText })}\n`,
        'utf8',
      );
      seedSession(storage, {
        statData: { 好感度: 18 },
        lastCommittedMvuSignature: 'OLD-CARD#default|',
        sessionStartCardId: TEST_CARD.id,
      });

      handlePreInvocation(
        { conversationId: 'default', lastUserInput: '再继续', transcriptPath, invocationNum: 1 },
        storage,
      );

      expect(storage.getSession('default').statData).toEqual({ 好感度: 20 });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('#1 the very first turn after a card switch is skipped via sessionStartCardId mismatch', () => {
    const aiText = '她笑了。<update>_.add("好感度", 5)</update>';
    const { tmpDir, storage, transcriptPath } = makeHookFixture(aiText);
    try {
      seedSession(storage, {
        statData: { 好感度: 0 },
        sessionStartCardId: 'OLD-CARD',
      });

      handlePreInvocation(
        { conversationId: 'default', lastUserInput: '继续', transcriptPath, invocationNum: 1 },
        storage,
      );

      expect(storage.getSession('default').statData).toEqual({ 好感度: 0 });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('#1 PreInvocation fallback applies an uncommitted payload exactly once', () => {
    const aiText = '她笑了。<update>_.add("好感度", 5)</update>';
    const { tmpDir, storage, transcriptPath } = makeHookFixture(aiText);
    try {
      seedSession(storage, { statData: { 好感度: 15 } });

      for (let i = 1; i <= 3; i += 1) {
        const s = storage.getSession('default');
        storage.saveSession({ ...s, lastDispatchedUserStep: `round-${i}` });
        handlePreInvocation(
          { conversationId: 'default', lastUserInput: '继续', transcriptPath, invocationNum: 1 },
          storage,
        );
        expect(storage.getSession('default').statData).toEqual({ 好感度: 20 });
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('#4 a fork staged for another card survives a PreInvocation from the active card', () => {
    const { tmpDir, storage, transcriptPath } = makeHookFixture('普通正文');
    try {
      const forkPath = path.join(tmpDir, 'pending-fork.json');
      fs.writeFileSync(
        forkPath,
        JSON.stringify({
          cardId: 'OTHER-CARD',
          turns: [{ turnId: 't1', index: 1, narrative: '别的卡的故事' }],
          state: {},
          statData: { x: 1 },
          createdAt: new Date().toISOString(),
        }),
        'utf8',
      );
      // Force the fallback SessionStart branch so consumePendingFork() is actually reached.
      seedSession(storage, { sessionStartCardId: 'STALE-CARD' });

      handlePreInvocation(
        { conversationId: 'default', lastUserInput: '继续', transcriptPath, invocationNum: 1 },
        storage,
      );

      expect(fs.existsSync(forkPath)).toBe(true);
      expect(JSON.parse(fs.readFileSync(forkPath, 'utf8')).cardId).toBe('OTHER-CARD');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('v0.8.3 regression · C batch (lorebook slots + dup + ghost slot)', () => {
  const LOREBOOK: Lorebook = {
    id: 'bk',
    name: 'BK',
    scanDepth: 4,
    tokenBudget: 4096,
    recursiveScanning: false,
    maxRecursionSteps: 1,
    importedAt: new Date().toISOString(),
    entries: [
      {
        uid: 'k1',
        keys: ['森林'],
        secondaryKeys: [],
        selective: false,
        selectiveLogic: 0,
        constant: false,
        content: '<<AFTERCHAR 命中森林>>',
        comment: 'after词条',
        enabled: true,
        order: 100,
        position: 'after_char',
      },
      {
        uid: 'k2',
        keys: ['森林'],
        secondaryKeys: [],
        selective: false,
        selectiveLogic: 0,
        constant: false,
        content: '<<INCHAT-D2 命中森林>>',
        comment: 'inchat词条',
        enabled: true,
        order: 100,
        position: 'in_chat',
        depth: 2,
        role: 'system',
      },
      {
        uid: 'k3',
        keys: [],
        secondaryKeys: [],
        selective: false,
        selectiveLogic: 0,
        constant: true,
        content: '<<CONST 常驻>>',
        comment: '常驻',
        enabled: true,
        order: 100,
        position: 'before_char',
      },
    ],
  };

  it('#3 SessionStart injects keyword entries into their ST slots AND records them for cooldown', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-regr-c-'));
    try {
      const storage = new TavernStorage(tmpDir);
      storage.saveCard(TEST_CARD);
      storage.saveLorebook(LOREBOOK);
      storage.saveConfig({
        enabled: true,
        activeCardId: TEST_CARD.id,
        directorMode: false,
        statelessPerTurn: false,
        activeLorebookIds: ['bk'],
        cooldownTurns: 3,
      });

      const log = new StoryLogStore(tmpDir);
      log.appendTurn('testcard', {
        userMessage: '我走进森林',
        narrative: '森林深处有座黑塔。',
      });

      const transcriptPath = path.join(tmpDir, 'transcript.jsonl');
      fs.writeFileSync(
        transcriptPath,
        `${JSON.stringify({ type: 'USER_INPUT', step_index: 10, created_at: '2026-12-01T13:00:00Z', text: '继续深入森林' })}\n`,
        'utf8',
      );

      const seeded = storage.getSession('default');
      storage.saveSession({ ...seeded, rpModeActive: true } as never);

      const start = handleSessionStart({ conversationId: 'default', transcriptPath }, storage);
      const startMsg = (start.injectSteps ?? []).map((x) => x.systemMessage.systemMessage).join('\n\n');

      // Both keyword entries must land in the bundle (not only the constant one).
      expect(startMsg).toContain('<<AFTERCHAR 命中森林>>');
      expect(startMsg).toContain('<<INCHAT-D2 命中森林>>');
      // after_char entries belong to the Additional World Info slot, not the tail.
      expect(startMsg.indexOf('[Additional World Info]')).toBeLessThan(
        startMsg.indexOf('<<AFTERCHAR 命中森林>>'),
      );

      // And they must be recorded so the next scan can cooldown-dedupe them.
      const recorded = storage.getSession('default').injectedLorebookTurns;
      expect(Object.keys(recorded).sort()).toEqual(['bk:k1', 'bk:k2']);

      // The immediately following PreInvocation must NOT repeat them.
      fs.writeFileSync(
        transcriptPath,
        `${JSON.stringify({ type: 'USER_INPUT', step_index: 11, created_at: '2026-12-01T13:01:00Z', text: '继续深入森林' })}\n`,
        'utf8',
      );
      const pre = handlePreInvocation(
        { conversationId: 'default', lastUserInput: '继续深入森林', transcriptPath, invocationNum: 1 },
        storage,
      );
      const preMsg = (pre.injectSteps ?? []).map((x) => x.systemMessage.systemMessage).join('\n\n');
      expect(preMsg).not.toContain('<<AFTERCHAR 命中森林>>');
      expect(preMsg).not.toContain('<<INCHAT-D2 命中森林>>');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('#9 listSlots never materialises a non-existent active slot as a ghost entry', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-regr-slot-'));
    try {
      const log = new StoryLogStore(tmpDir);
      expect(log.listSlots('testcard', 'ghost-does-not-exist').map((s) => s.slotId)).toEqual(['default']);

      // A real slot file must still be listed.
      const { slotId } = log.createSlot('testcard');
      expect(log.listSlots('testcard', slotId).map((s) => s.slotId)).toEqual(['default', slotId]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('#10 computeMvuBlockSignature ignores CoT/code mentions and enforces strict same-tag pairing', () => {
    const bare = '正文。\n<UpdateVariable>_.add("hp", 5);</UpdateVariable>';
    const withCotAndProseUpdate = [
      '<think_nya>计划用 `<UpdateVariable>` 和 <UpdateVariable> 来更新属性</think_nya>',
      '正文里提到了 <update> 这个词。',
      '<UpdateVariable>_.add("hp", 5);</UpdateVariable>',
    ].join('\n');
    expect(computeMvuBlockSignature(withCotAndProseUpdate)).toBe(computeMvuBlockSignature(bare));
    expect(computeMvuBlockSignature('<think_nya><UpdateVariable>_.add("hp", 1);</UpdateVariable></think_nya>')).toBe('');
  });
});
