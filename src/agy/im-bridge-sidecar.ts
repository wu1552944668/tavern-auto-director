import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { isDirectMain } from './is-direct-main.js';
import { TavernStorage } from '../core/storage.js';
import { StoryLogStore, resolveStoryKey } from '../core/story-log.js';
import { resolveImBridgeConfig, type ImQueuedInboundMessage } from '../core/types.js';
import {
  ImInboundListener,
  registerTelegramBotCommands,
  sendImTextChunks,
  triggerDiscordTyping,
} from './im-channels.js';
import {
  handleDiscordComponentInteraction,
  handleTelegramCallbackQuery,
  markDiscordInboundAccepted,
  tryHandleImSlashCommand,
} from './im-commands.js';
import {
  enqueueInboundImMessage,
  hasImProviderCredentials,
  isDirectorBusy,
  popNextReadyInboundMessage,
  stageImInboundTurn,
} from './im-dispatcher.js';
import { emitImProcessStage, syncImProgressFromTranscript } from './im-progress.js';

const execFileAsync = promisify(execFile);

export type AgentApiInvoker = (conversationId: string, message: string) => Promise<void>;

export interface ResolvedAgentApiCommand {
  command: string;
  prefixArgs: string[];
}

/**
 * Unwraps Antigravity's Windows `agentapi.bat` shim (`"<path>\language_server.exe" agentapi %*`)
 * so Node.js `execFile` invokes the native `.exe` directly without `cmd.exe` codepage mangling.
 */
export function unwrapAgentApiBatchShim(batPath: string): ResolvedAgentApiCommand | null {
  try {
    const content = fs.readFileSync(batPath, 'utf8');
    const match = /^\s*"([^"]+\.exe)"\s+agentapi\s+%\*/im.exec(content);
    if (match?.[1] && fs.existsSync(match[1])) {
      return { command: match[1], prefixArgs: ['agentapi'] };
    }
  } catch {
    // ignore read failures
  }
  return null;
}

export function resolveAgentApiCommand(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): ResolvedAgentApiCommand {
  const pathEnv = env.PATH || env.Path || '';
  const searchDirs = [
    ...pathEnv.split(path.delimiter).map((d) => d.trim()).filter(Boolean),
    path.join(os.homedir(), '.gemini', 'antigravity', 'bin'),
    path.join(os.homedir(), '.gemini', 'antigravity-cli', 'bin'),
  ];

  if (platform === 'win32') {
    for (const dir of searchDirs) {
      const exeCandidate = path.join(dir, 'agentapi.exe');
      if (fs.existsSync(exeCandidate)) {
        return { command: exeCandidate, prefixArgs: [] };
      }
      for (const ext of ['.bat', '.cmd']) {
        const shimPath = path.join(dir, `agentapi${ext}`);
        if (fs.existsSync(shimPath)) {
          const unwrapped = unwrapAgentApiBatchShim(shimPath);
          if (unwrapped) return unwrapped;
          return {
            command: env.ComSpec || 'cmd.exe',
            prefixArgs: ['/d', '/s', '/c', shimPath],
          };
        }
      }
    }
    return {
      command: env.ComSpec || 'cmd.exe',
      prefixArgs: ['/d', '/s', '/c', 'agentapi'],
    };
  }

  for (const dir of searchDirs) {
    const binCandidate = path.join(dir, 'agentapi');
    if (fs.existsSync(binCandidate)) {
      return { command: binCandidate, prefixArgs: [] };
    }
  }
  return { command: 'agentapi', prefixArgs: [] };
}

async function defaultInvokeAgentApi(conversationId: string, message: string): Promise<void> {
  const resolved = resolveAgentApiCommand();
  await execFileAsync(
    resolved.command,
    [...resolved.prefixArgs, 'send-message', '--as-user', conversationId, message],
    {
      timeout: 30_000,
      windowsHide: true,
    },
  );
}

export class ImBridgeSidecarRunner {
  private readonly storyLog: StoryLogStore;
  private readonly listener: ImInboundListener;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private pumpTimer: ReturnType<typeof setInterval> | null = null;
  private typingTimer: ReturnType<typeof setInterval> | null = null;
  private pumping = false;
  private heartbeatPublished = false;
  private registeredTgCommandsTokenHash = '';

  constructor(
    private readonly storage: TavernStorage,
    private readonly invokeAgentApi: AgentApiInvoker = defaultInvokeAgentApi,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.storyLog = new StoryLogStore(storage.rootDir);
    this.listener = new ImInboundListener(
      {
        onMessage: async (msg) => {
          await this.handleIncomingMessage(msg);
        },
        onDiscordInteraction: async (interaction) => {
          await handleDiscordComponentInteraction(this.storage, interaction, {
            onEnqueued: () => {
              void this.pumpOnce();
            },
            fetchImpl: this.fetchImpl,
          });
        },
        onTelegramCallback: async (cb) => {
          await handleTelegramCallbackQuery(this.storage, cb, this.fetchImpl, {
            onEnqueued: () => {
              void this.pumpOnce();
            },
          });
        },
        onStateChange: (state, error) => {
          this.storage.updateImRuntime((cur) => ({
            ...cur,
            activeInboundOwner: state === 'idle' ? 'none' : 'sidecar',
            connectionState: state,
            connectionError: error,
          }));
        },
        onTelegramOffset: (updateId) => {
          this.storage.updateImRuntime((cur) => ({
            ...cur,
            telegramLastUpdateId: Math.max(cur.telegramLastUpdateId ?? 0, updateId),
          }));
        },
        onMatrixNextBatch: (nextBatch) => {
          this.storage.updateImRuntime((cur) => ({
            ...cur,
            matrixNextBatch: nextBatch,
          }));
        },
      },
      fetchImpl,
    );
  }

  private stopTypingPulse(): void {
    if (this.typingTimer) {
      clearInterval(this.typingTimer);
      this.typingTimer = null;
    }
  }

  private startDiscordTypingPulse(channelId: string): void {
    this.stopTypingPulse();
    const imCfg = resolveImBridgeConfig(this.storage.getConfig().imBridge);
    if (imCfg.discord.enableTypingFeedback === false) return;
    const secrets = this.storage.getImSecrets();
    const startedAt = Date.now();
    const MAX_TYPING_MS = 180_000;

    void triggerDiscordTyping(imCfg, secrets, channelId, this.fetchImpl);
    this.typingTimer = setInterval(() => {
      if (Date.now() - startedAt > MAX_TYPING_MS || !isDirectorBusy(this.storage)) {
        this.stopTypingPulse();
        return;
      }
      const latestCfg = resolveImBridgeConfig(this.storage.getConfig().imBridge);
      if (latestCfg.discord.enableTypingFeedback === false) {
        this.stopTypingPulse();
        return;
      }
      void triggerDiscordTyping(latestCfg, this.storage.getImSecrets(), channelId, this.fetchImpl);
    }, 8_000);
    this.typingTimer.unref?.();
  }

  private async handleIncomingMessage(msg: ImQueuedInboundMessage): Promise<void> {
    if (await tryHandleImSlashCommand(this.storage, msg, this.fetchImpl)) {
      return;
    }
    const res = enqueueInboundImMessage(this.storage, msg);
    if (res.accepted) {
      void markDiscordInboundAccepted(this.storage, msg, this.fetchImpl);
    }
    void this.pumpOnce();
  }

  syncConfigAndHeartbeat(): void {
    const config = resolveImBridgeConfig(this.storage.getConfig().imBridge);
    if (!config.enabled) {
      if (this.listener.isRunning()) {
        this.listener.stop();
      }
      if (this.heartbeatPublished) {
        this.heartbeatPublished = false;
        this.storage.updateImRuntime((cur) => ({
          ...cur,
          sidecarHeartbeatAt: undefined,
          activeInboundOwner: cur.activeInboundOwner === 'sidecar' ? 'none' : cur.activeInboundOwner,
        }));
      }
      return;
    }

    const now = Date.now();
    const secrets = this.storage.getImSecrets();
    const runtime = this.storage.updateImRuntime((cur) => ({
      ...cur,
      sidecarHeartbeatAt: now,
      sidecarPid: process.pid,
    }));
    this.heartbeatPublished = true;

    const shouldListen =
      config.inboundEnabled &&
      (config.inboundMode === 'auto' || config.inboundMode === 'sidecar');

    if (!shouldListen || !hasImProviderCredentials(config, secrets)) {
      if (this.listener.isRunning()) {
        this.listener.stop();
      }
      return;
    }

    if (config.provider === 'telegram' && secrets.telegramBotToken && this.fetchImpl === fetch) {
      const tokSlice = secrets.telegramBotToken.slice(-8);
      if (this.registeredTgCommandsTokenHash !== tokSlice) {
        this.registeredTgCommandsTokenHash = tokSlice;
        void registerTelegramBotCommands(config, secrets, this.fetchImpl).catch(() => undefined);
      }
    }

    this.listener.start(config, secrets, {
      telegramLastUpdateId: runtime.telegramLastUpdateId ?? 0,
      matrixNextBatch: runtime.matrixNextBatch,
    });
  }

  async pumpOnce(): Promise<boolean> {
    if (this.pumping) return false;
    const config = resolveImBridgeConfig(this.storage.getConfig().imBridge);
    if (
      !config.enabled ||
      !config.inboundEnabled ||
      (config.inboundMode !== 'auto' && config.inboundMode !== 'sidecar')
    ) {
      return false;
    }

    this.pumping = true;
    try {
      const msg = popNextReadyInboundMessage(this.storage);
      if (!msg) return false;

      const shared = this.storage.getSession('default');
      const convId = shared.activeRpConversationId?.trim();
      const secrets = this.storage.getImSecrets();

      if (!convId) {
        await sendImTextChunks(
          {
            config,
            secrets,
            target: { provider: msg.provider, chatId: msg.chatId, receiveIdType: msg.receiveIdType },
            chunks: ['⚠️ 尚未绑定 Antigravity RP 窗口：请先在 Antigravity 对话中发送 `/rp` 绑定剧情窗口，再从 IM 发送消息。'],
          },
          this.fetchImpl,
        ).catch(() => {});
        return false;
      }

      const rootCfg = this.storage.getConfig();
      const activeCtx = this.storage.resolveActiveContext(convId, rootCfg);
      const cardId = activeCtx.cardId || 'default';
      const slotId = activeCtx.slotId || 'default';
      const nextFloor = this.storyLog.countTurns(resolveStoryKey(cardId, slotId)) + 1;
      const placeholder = stageImInboundTurn(this.storage, msg, nextFloor);

      try {
        await this.invokeAgentApi(convId, placeholder);
        if (msg.provider === 'discord') {
          this.startDiscordTypingPulse(msg.chatId);
        }
        // Process output: post the quiet "正在构思…" placeholder (Discord / Telegram) for this floor.
        void emitImProcessStage(
          this.storage,
          'started',
          {
            target: { provider: msg.provider, chatId: msg.chatId, receiveIdType: msg.receiveIdType },
            floor: nextFloor,
          },
          this.fetchImpl,
        ).catch(() => undefined);
        this.storage.updateImRuntime((cur) => ({
          ...cur,
          connectionError: undefined,
        }));
        return true;
      } catch (err) {
        // Clear staged input so it cannot hijack a later unrelated turn
        const rollbackShared = this.storage.getSession('default');
        rollbackShared.stagedSidePaneInput = undefined;
        rollbackShared.stagedSidePaneInputAt = undefined;
        rollbackShared.lastTurnSource = undefined;
        rollbackShared.lastTurnImTarget = undefined;
        this.storage.saveSession(rollbackShared);

        const reason = err instanceof Error ? err.message : String(err);
        this.storage.updateImRuntime((cur) => ({
          ...cur,
          connectionError: `agentapi 唤醒失败: ${reason}`,
        }));
        await sendImTextChunks(
          {
            config,
            secrets,
            target: { provider: msg.provider, chatId: msg.chatId, receiveIdType: msg.receiveIdType },
            chunks: [`⚠️ 无法唤醒 Antigravity 会话 (${reason})。请确认 Antigravity App 正在运行且该窗口已发送 /rp。`],
          },
          this.fetchImpl,
        ).catch(() => {});
        return false;
      }
    } finally {
      this.pumping = false;
    }
  }

  start(): void {
    this.syncConfigAndHeartbeat();
    this.heartbeatTimer = setInterval(() => this.syncConfigAndHeartbeat(), 5_000);
    this.pumpTimer = setInterval(() => {
      void this.pumpOnce();
      // Mirror the director's latest playful progress note onto the IM progress line (no-op when idle).
      void syncImProgressFromTranscript(this.storage, this.fetchImpl).catch(() => undefined);
    }, 1_500);
  }

  stop(): void {
    this.stopTypingPulse();
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.pumpTimer) {
      clearInterval(this.pumpTimer);
      this.pumpTimer = null;
    }
    if (this.listener.isRunning()) {
      this.listener.stop();
    }
    if (this.heartbeatPublished) {
      this.heartbeatPublished = false;
      this.storage.updateImRuntime((cur) => ({
        ...cur,
        sidecarHeartbeatAt: undefined,
        activeInboundOwner: cur.activeInboundOwner === 'sidecar' ? 'none' : cur.activeInboundOwner,
      }));
    }
  }
}

function main(): void {
  const storage = new TavernStorage();
  const runner = new ImBridgeSidecarRunner(storage);
  runner.start();
  const shutdown = () => {
    runner.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (isDirectMain(import.meta.url)) {
  main();
}
