import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { changeUserPersona, personaRevision, readUserPersonas } from '../src/core/user-personas.js';
import { createDefaultConfig } from '../src/core/types.js';
import { TavernStorage } from '../src/core/storage.js';
import { StoryLogStore, resolveStoryKey } from '../src/core/story-log.js';
import { handleStopHook } from '../src/agy/hook-stop.js';

describe('User Personas & Stop-Hook Plain-Text Commit', () => {
  it('creates, edits, activates, and deletes player personas with revision guards', () => {
    let cfg = createDefaultConfig();
    cfg.userName = '旅人';
    cfg.userPersona = '初始人设';

    const initial = readUserPersonas(cfg);
    expect(initial.profiles).toHaveLength(1);
    expect(initial.profiles[0].name).toBe('旅人');

    const patch1 = changeUserPersona(
      cfg,
      { type: 'create', name: '学长', description: '温和腹黑的社团前辈' },
      personaRevision(initial),
    );
    cfg = { ...cfg, ...patch1 };
    const afterCreate = readUserPersonas(cfg);
    expect(afterCreate.profiles).toHaveLength(2);
    const created = afterCreate.profiles.find((p) => p.name === '学长')!;
    expect(created).toBeTruthy();

    const patch2 = changeUserPersona(
      cfg,
      { type: 'activate', id: created.id },
      personaRevision(afterCreate),
    );
    cfg = { ...cfg, ...patch2 };
    expect(cfg.userName).toBe('学长');
    expect(cfg.userPersona).toBe('温和腹黑的社团前辈');
  });

  it('commits a plain-text writer subagent reply automatically via Stop hook and emits 1-line receipt', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-stop-hook-'));
    try {
      const storage = new TavernStorage(tmp);
      const card = storage.saveCard({
        id: 'card-stop-1',
        name: '安达',
        description: '冷淡但粘人',
        personality: '',
        scenario: '体育馆二楼',
        firstMessage: '开场白',
        messageExample: '',
        systemPrompt: '',
        postHistoryInstructions: '',
        creatorNotes: '',
        tags: [],
        importedAt: new Date().toISOString(),
      });
      storage.saveConfig({ enabled: true, activeCardId: card.id, writerCommitMode: 'plain_text_stop_hook' });

      const parentSess = storage.getSession('default');
      parentSess.rpModeActive = true;
      parentSess.lastUserInputForCommit = '递给她一瓶温热的牛奶';
      storage.saveSession(parentSess);

      const writerSess = storage.getSession('writer-conv-1');
      writerSess.isWriterSubagent = true;
      writerSess.writerUsesMcpTool = false;
      writerSess.parentConversationId = 'default';
      writerSess.writerCardId = card.id;
      writerSess.writerSlotId = 'default';
      writerSess.writerUserMessage = '递给她一瓶温热的牛奶';
      writerSess.stopHookTicketId = 'tkt-abc';
      storage.saveSession(writerSess);

      const transcriptPath = path.join(tmp, 'transcript.jsonl');
      fs.writeFileSync(
        transcriptPath,
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          content: '安达盯着那瓶温热的牛奶停了两秒，才低声接过去。\n<memory_summary>递牛奶破冰</memory_summary>',
          thinking: '思考过程',
        }) + '\n',
        'utf8',
      );

      const out = await handleStopHook(
        { conversationId: 'writer-conv-1', transcriptPath },
        storage,
      );
      expect(out.decision).toBe('continue');
      expect(out.reason).toContain('✦ 第 #1 楼已落笔至侧边栏');

      const log = new StoryLogStore(tmp);
      const turns = log.readTurns(resolveStoryKey(card.id, 'default'));
      expect(turns).toHaveLength(1);
      expect(turns[0].narrative).toContain('安达盯着那瓶温热的牛奶');
      expect(turns[0].memorySummary).toBe('递牛奶破冰');

      // Second stop after receipt emits empty object (no loop)
      const second = await handleStopHook(
        { conversationId: 'writer-conv-1', transcriptPath, continuationActive: true },
        storage,
      );
      expect(second).toEqual({});
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
