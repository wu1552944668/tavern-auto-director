import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { TavernStorage } from '../src/core/storage.js';
import { handlePreInvocation } from '../src/agy/hook-pre-invocation.js';

const tempDirs: string[] = [];
const children: ChildProcessWithoutNullStreams[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-mcp-e2e-'));
  tempDirs.push(dir);
  return dir;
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

  async callTool(name: string, args: Record<string, unknown> = {}): Promise<{
    text: string;
    structured: Record<string, unknown>;
  }> {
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

describe('Live MCP Server E2E (Auto-Director Cruise + Brake + Rollback & /forge Lint Gate)', () => {
  it('runs full Auto-Director cruise, enforces brake on major_choice, rolls back cleanly, and enforces /forge lint/idempotency gates', async () => {
    const serverEntry = path.resolve(process.cwd(), 'dist/agy/mcp-server.js');
    if (!fs.existsSync(serverEntry)) {
      execSync('npm run build:backend', { cwd: process.cwd(), stdio: 'pipe' });
    }
    expect(fs.existsSync(serverEntry)).toBe(true);

    const dataDir = makeTempDir();
    const storage = new TavernStorage(dataDir);
    storage.saveCard({
      id: 'card_e2e',
      name: '黛玉',
      description: '潇湘馆主人',
      personality: '聪慧敏感',
      scenario: '大观园春日',
      firstMessage: '花谢花飞花满天。',
      alternateGreetings: [],
      messageExample: '',
      systemPrompt: '',
      postHistoryInstructions: '',
      creatorNotes: '',
      tags: [],
      importedAt: new Date().toISOString(),
    });
    storage.saveConfig({ activeCardId: 'card_e2e', enabled: true, directorMode: true });
    storage.setWindowBinding('conv_e2e', { cardId: 'card_e2e', slotId: 'default' });
    const sess = storage.getSession('conv_e2e');
    sess.rpModeActive = true;
    storage.saveSession(sess);

    // Verify PreInvocation deduplicates follow-up invocationNum=2 for natural-language auto-run command
    const firstAutoHook = handlePreInvocation(
      { conversationId: 'conv_e2e', lastUserInput: '先自动跑 3 轮，聊聊诗社', invocationNum: 1 },
      storage,
    );
    expect(firstAutoHook.injectSteps?.[0]?.systemMessage?.systemMessage).toContain('[Story Director · Auto-Run Router]');
    const secondAutoHook = handlePreInvocation(
      { conversationId: 'conv_e2e', lastUserInput: '先自动跑 3 轮，聊聊诗社', invocationNum: 2 },
      storage,
    );
    expect(secondAutoHook.injectSteps).toBeUndefined();

    const proc = spawn('node', [serverEntry], {
      env: { ...process.env, TAVERN_DATA_DIR: dataDir },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    children.push(proc);
    const client = new StdioMcpClient(proc);

    await client.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'e2e-test', version: '1.0' },
    });

    // 1. Auto-Director prepare -> turn 1 -> commit -> turn 2 -> commit with major_choice brake -> turn 3 blocked
    const prep = await client.callTool('story_prepare_auto_run', {
      conversationId: 'conv_e2e',
      direction: '海棠诗社起社讨论',
      turnMode: 'fixed',
      requestedTurns: 4,
      randomIntensity: 'off',
    });
    expect(prep.structured.ok).toBe(true);

    const stage1 = await client.callTool('story_stage_auto_turn', { conversationId: 'conv_e2e' });
    expect(stage1.structured.status).toBe('staged');
    expect(stage1.structured.turnIndex).toBe(1);

    const commit1 = await client.callTool('story_commit_turn', {
      conversationId: 'conv_e2e',
      narrative: '第一轮剧情正文_绝不可出现在探针里。',
      focusRole: '黛玉',
      neutralBrief: '议定诗社题目',
      brakeSignal: 'none',
    });
    expect(commit1.text).toContain('AUTO-RUN CONTINUE');

    // Watchdog probe after commit should report advance_next with ZERO prose leakage
    const probeAfterCommit = await client.callTool('story_check_auto_progress', {
      conversationId: 'conv_e2e',
    });
    expect(probeAfterCommit.structured.committedSinceStaged).toBe(true);
    expect(probeAfterCommit.structured.recommendedAction).toBe('advance_next');
    expect(probeAfterCommit.text).not.toContain('绝不可出现在探针里');
    expect(JSON.stringify(probeAfterCommit.structured)).not.toContain('绝不可出现在探针里');

    const stage2 = await client.callTool('story_stage_auto_turn', { conversationId: 'conv_e2e' });
    expect(stage2.structured.status).toBe('staged');
    expect(stage2.structured.turnIndex).toBe(2);

    const commit2 = await client.callTool('story_commit_turn', {
      conversationId: 'conv_e2e',
      narrative: '第二轮剧情正文，出现重大选择分支。',
      focusRole: '黛玉',
      neutralBrief: '抵达诗社主持权抉择',
      brakeSignal: 'major_choice',
    });
    expect(commit2.text).toContain('AUTO-RUN BRAKE: major_choice');

    const stage3 = await client.callTool('story_stage_auto_turn', { conversationId: 'conv_e2e' });
    expect(stage3.structured.status).toBe('braked');
    expect(stage3.structured.brakeReason).toBe('major_choice');

    // Rollback should revert both auto-generated turns back to 0
    const rollbackRes = await client.callTool('story_stop_auto_run', {
      conversationId: 'conv_e2e',
      rollback: true,
    });
    expect(rollbackRes.structured.ok).toBe(true);
    expect(rollbackRes.structured.rolledBackToFloor).toBe(0);

    // 2. /forge lint gate & idempotency check
    await client.callTool('forge_init_project', { id: 'hlm_e2e', title: '红楼梦E2E' });

    const badProp = await client.callTool('forge_stage_proposal', {
      projectId: 'hlm_e2e',
      targetType: 'lorebook',
      targetId: 'hlm_lb_e2e',
      targetName: '红楼测试世界书',
      summary: '含缺失触发词错误',
      entries: [{ layer: 'character', comment: '无键角色', keys: [], content: '内容' }],
    });
    const badId = (badProp.structured.proposal as { id: string }).id;
    const blockedApply = await client.callTool('forge_apply_proposal', {
      projectId: 'hlm_e2e',
      proposalId: badId,
    });
    expect(blockedApply.structured.ok).toBe(false);
    expect(blockedApply.structured.error).toBe('LINT_ERRORS_BLOCKED');

    const goodProp = await client.callTool('forge_stage_proposal', {
      projectId: 'hlm_e2e',
      targetType: 'lorebook',
      targetId: 'hlm_lb_e2e',
      targetName: '红楼测试世界书',
      summary: '修正后通过体检',
      entries: [
        { layer: 'character', comment: '林黛玉', keys: ['黛玉', '林姑娘'], content: '潇湘馆主人。' },
        { layer: 'style_voice', comment: '红楼文风', keys: [], content: '半文半白，含蓄克制。' },
      ],
    });
    const goodId = (goodProp.structured.proposal as { id: string }).id;
    const okApply = await client.callTool('forge_apply_proposal', {
      projectId: 'hlm_e2e',
      proposalId: goodId,
    });
    expect(okApply.structured.ok).toBe(true);

    // Re-applying the same proposal without force=true is blocked cleanly
    const dupApply = await client.callTool('forge_apply_proposal', {
      projectId: 'hlm_e2e',
      proposalId: goodId,
    });
    expect(dupApply.structured.ok).toBe(false);
    expect(dupApply.structured.error).toBe('ALREADY_APPLIED');
  }, 20_000);
});
