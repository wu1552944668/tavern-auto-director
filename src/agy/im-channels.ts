import crypto from 'node:crypto';
import * as lark from '@larksuiteoapi/node-sdk';
import { validateExternalProxyTargetUrl } from './external-api-proxy.js';
import { splitImMessageChunks } from '../core/im-formatter.js';
import type { DiscordEmbed, DiscordOutboundPayload } from '../core/discord-formatter.js';
import type {
  ImBridgeConfig,
  ImBridgeSecrets,
  ImProvider,
  ImQueuedInboundMessage,
  ImTargetRef,
} from '../core/types.js';

export interface ImSendResult {
  ok: boolean;
  chunksSent: number;
  detail: string;
}

export interface ImInboundResumeCursors {
  telegramLastUpdateId?: number;
  matrixNextBatch?: string;
}

export interface DiscordComponentInteraction {
  id: string;
  token: string;
  channelId: string;
  userId?: string;
  userName?: string;
  messageId?: string;
  customId: string;
}

export interface TelegramInlineButton {
  text: string;
  callback_data: string;
}

export interface TelegramCallbackQuery {
  id: string;
  chatId: string;
  senderId?: string;
  senderName?: string;
  messageId?: string;
  data: string;
}

export interface ImInboundCallbacks {
  onMessage: (msg: ImQueuedInboundMessage) => void | Promise<void>;
  onDiscordInteraction?: (interaction: DiscordComponentInteraction) => void | Promise<void>;
  onTelegramCallback?: (cb: TelegramCallbackQuery) => void | Promise<void>;
  onStateChange?: (state: 'idle' | 'connecting' | 'connected' | 'error', error?: string) => void;
  onTelegramOffset?: (updateId: number) => void;
  onMatrixNextBatch?: (nextBatch: string) => void;
}

const DISCORD_INTENTS_FULL = (1 << 0) | (1 << 9) | (1 << 12) | (1 << 15); // 37377 (GUILDS + GUILD_MESSAGES + DIRECT_MESSAGES + MESSAGE_CONTENT)
const DISCORD_INTENTS_NO_PRIVILEGED = (1 << 0) | (1 << 9) | (1 << 12); // 4609 (fallback for DMs without privileged intent)
const DISCORD_USER_AGENT = 'TavernInAGY (https://github.com/FACK-ANTHROPEEC/Tavern-In-AGY, 0.8.9)';

const feishuTokenCache = new Map<string, { token: string; expiresAt: number }>();

function sanitizeErrorText(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw.replace(/\/bot[^/\s?]+/gi, '/bot***');
}

const STDERR_ONLY_LOGGER = {
  error: (...msg: unknown[]) => console.error('[TavernIM][Feishu]', ...msg),
  warn: (...msg: unknown[]) => console.error('[TavernIM][Feishu][warn]', ...msg),
  info: () => {},
  debug: () => {},
  trace: () => {},
};

export function isImChatAllowed(
  provider: ImProvider,
  candidateIds: Array<string | undefined>,
  config: ImBridgeConfig,
  senderId?: string,
): boolean {
  const cleanedCandidates = candidateIds.map((id) => (id ?? '').trim()).filter(Boolean);
  if (cleanedCandidates.length === 0) return false;

  const allowedSet = new Set<string>();
  let senderAllowList: string[] = [];

  if (provider === 'feishu') {
    for (const id of config.feishu.allowedChatIds ?? []) {
      if (id.trim()) allowedSet.add(id.trim());
    }
    if (config.feishu.defaultChatId?.trim()) allowedSet.add(config.feishu.defaultChatId.trim());
  } else if (provider === 'discord') {
    for (const id of config.discord.allowedChannelIds ?? []) {
      if (id.trim()) allowedSet.add(id.trim());
    }
    if (config.discord.defaultChannelId?.trim()) allowedSet.add(config.discord.defaultChannelId.trim());
    senderAllowList = (config.discord.allowedUserIds ?? []).map((id) => id.trim()).filter(Boolean);
  } else if (provider === 'matrix') {
    for (const id of config.matrix.allowedRoomIds ?? []) {
      if (id.trim()) allowedSet.add(id.trim());
    }
    if (config.matrix.defaultRoomId?.trim()) allowedSet.add(config.matrix.defaultRoomId.trim());
    senderAllowList = (config.matrix.allowedSenderIds ?? []).map((id) => id.trim()).filter(Boolean);
  } else {
    for (const id of config.telegram.allowedChatIds ?? []) {
      if (id.trim()) allowedSet.add(id.trim());
    }
    if (config.telegram.defaultChatId?.trim()) allowedSet.add(config.telegram.defaultChatId.trim());
  }

  // Fail-closed: require at least one explicitly configured allowed target or default target
  if (allowedSet.size === 0) return false;
  const chatMatched = allowedSet.has('*') || cleanedCandidates.some((id) => allowedSet.has(id));
  if (!chatMatched) return false;

  if (senderAllowList.length > 0 && !senderAllowList.includes('*')) {
    const cleanSender = (senderId ?? '').trim();
    if (!cleanSender || !senderAllowList.includes(cleanSender)) return false;
  }
  return true;
}

export function resolveHttpBaseUrl(
  rawUrl: string | undefined,
  fallbackUrl: string,
): { ok: true; baseUrl: string } | { ok: false; reason: string } {
  const candidate = (rawUrl || fallbackUrl).trim().replace(/\/+$/, '');
  const checked = validateExternalProxyTargetUrl(candidate);
  if (!checked.ok) return { ok: false, reason: checked.reason };
  return { ok: true, baseUrl: checked.url.toString().replace(/\/+$/, '') };
}

export function resolveTelegramBaseUrl(rawUrl: string | undefined) {
  return resolveHttpBaseUrl(rawUrl, 'https://api.telegram.org');
}

export function resolveDiscordBaseUrl(rawUrl: string | undefined) {
  return resolveHttpBaseUrl(rawUrl, 'https://discord.com/api/v10');
}

export function resolveMatrixHomeserverUrl(rawUrl: string | undefined) {
  return resolveHttpBaseUrl(rawUrl, 'https://matrix.org');
}

export function resolveDiscordGatewayUrl(rawUrl: string): { ok: true; wsUrl: string } | { ok: false; reason: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, reason: '无效的 Discord Gateway WebSocket 地址' };
  }
  if (!['wss:', 'ws:'].includes(parsed.protocol)) {
    return { ok: false, reason: 'Gateway 地址必须使用 wss:// 或 ws://' };
  }
  // Reuse HTTP SSRF blocklist by checking equivalent https:// URL
  const httpCheck = validateExternalProxyTargetUrl(rawUrl.trim().replace(/^ws(s?):/i, 'http$1:'));
  if (!httpCheck.ok) return { ok: false, reason: httpCheck.reason };
  if (!parsed.searchParams.has('v')) parsed.searchParams.set('v', '10');
  if (!parsed.searchParams.has('encoding')) parsed.searchParams.set('encoding', 'json');
  return { ok: true, wsUrl: parsed.toString() };
}

function resolveFeishuBaseUrl(domain: 'feishu' | 'lark'): string {
  return domain === 'lark' ? 'https://open.larksuite.com' : 'https://open.feishu.cn';
}

async function getFeishuTenantToken(
  domain: 'feishu' | 'lark',
  appId: string,
  appSecret: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const secretHash = crypto.createHash('sha256').update(appSecret).digest('hex').slice(0, 16);
  const cacheKey = `${domain}|${appId}|${secretHash}`;
  const cached = feishuTokenCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now() + 60_000) {
    return cached.token;
  }

  const base = resolveFeishuBaseUrl(domain);
  const res = await fetchImpl(`${base}/open-apis/auth/v3/tenant_access_token/internal`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
    signal: AbortSignal.timeout(15_000),
  });
  const json = (await res.json().catch(() => ({}))) as {
    code?: number;
    msg?: string;
    tenant_access_token?: string;
    expire?: number;
  };
  if (!res.ok || json.code !== 0 || !json.tenant_access_token) {
    throw new Error(`飞书获取 tenant_access_token 失败: ${json.msg || `HTTP ${res.status}`}`);
  }
  const expireSec = typeof json.expire === 'number' && json.expire > 120 ? json.expire : 3600;
  feishuTokenCache.set(cacheKey, {
    token: json.tenant_access_token,
    expiresAt: Date.now() + (expireSec - 120) * 1000,
  });
  return json.tenant_access_token;
}

export async function sendImTextChunks(
  params: {
    config: ImBridgeConfig;
    secrets: ImBridgeSecrets;
    target: ImTargetRef;
    chunks: string[];
  },
  fetchImpl: typeof fetch = fetch,
): Promise<ImSendResult> {
  const { config, secrets, target, chunks } = params;
  const nonEmptyChunks = chunks.map((c) => c.trim()).filter(Boolean);
  if (nonEmptyChunks.length === 0) {
    return { ok: false, chunksSent: 0, detail: '待发送内容为空' };
  }

  if (target.provider === 'telegram') {
    const token = secrets.telegramBotToken?.trim();
    if (!token) {
      return { ok: false, chunksSent: 0, detail: '未配置 Telegram Bot Token' };
    }
    const baseCheck = resolveTelegramBaseUrl(config.telegram.apiBaseUrl);
    if (!baseCheck.ok) {
      return { ok: false, chunksSent: 0, detail: `Telegram API 地址无效: ${baseCheck.reason}` };
    }
    const endpoint = `${baseCheck.baseUrl}/bot${token}/sendMessage`;
    let sent = 0;
    for (const chunk of nonEmptyChunks) {
      const res = await fetchImpl(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: target.chatId,
          text: chunk,
          disable_web_page_preview: true,
        }),
        signal: AbortSignal.timeout(20_000),
      });
      const body = (await res.json().catch(() => ({}))) as { ok?: boolean; description?: string };
      if (!res.ok || body.ok === false) {
        return {
          ok: false,
          chunksSent: sent,
          detail: `Telegram 发送失败 (第 ${sent + 1}/${nonEmptyChunks.length} 段): ${body.description || `HTTP ${res.status}`}`,
        };
      }
      sent += 1;
    }
    return {
      ok: true,
      chunksSent: sent,
      detail: `已发送至 Telegram (${target.chatId})，共 ${sent} 段`,
    };
  }

  if (target.provider === 'discord') {
    const token = secrets.discordBotToken?.trim();
    if (!token) {
      return { ok: false, chunksSent: 0, detail: '未配置 Discord Bot Token' };
    }
    const baseCheck = resolveDiscordBaseUrl(config.discord.apiBaseUrl);
    if (!baseCheck.ok) {
      return { ok: false, chunksSent: 0, detail: `Discord API 地址无效: ${baseCheck.reason}` };
    }
    // Discord enforces a strict 2000-character hard limit per message
    const discordChunks = nonEmptyChunks.flatMap((c) => (c.length > 1950 ? splitImMessageChunks(c, 1950) : [c]));
    const endpoint = `${baseCheck.baseUrl}/channels/${encodeURIComponent(target.chatId)}/messages`;
    let sent = 0;
    for (const chunk of discordChunks) {
      const res = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bot ${token}`,
          'Content-Type': 'application/json',
          'User-Agent': DISCORD_USER_AGENT,
        },
        body: JSON.stringify({ content: chunk }),
        signal: AbortSignal.timeout(20_000),
      });
      const body = (await res.json().catch(() => ({}))) as { message?: string; code?: number };
      if (!res.ok) {
        return {
          ok: false,
          chunksSent: sent,
          detail: `Discord 发送失败 (第 ${sent + 1}/${discordChunks.length} 段): ${body.message || `HTTP ${res.status}`}`,
        };
      }
      sent += 1;
    }
    return {
      ok: true,
      chunksSent: sent,
      detail: `已发送至 Discord (${target.chatId})，共 ${sent} 段`,
    };
  }

  if (target.provider === 'matrix') {
    const accessToken = secrets.matrixAccessToken?.trim();
    if (!accessToken) {
      return { ok: false, chunksSent: 0, detail: '未配置 Matrix Access Token' };
    }
    const baseCheck = resolveMatrixHomeserverUrl(config.matrix.homeserverUrl);
    if (!baseCheck.ok) {
      return { ok: false, chunksSent: 0, detail: `Matrix Homeserver 地址无效: ${baseCheck.reason}` };
    }
    let sent = 0;
    for (const chunk of nonEmptyChunks) {
      const txnId = `tavern-${Date.now()}-${sent}-${Math.random().toString(36).slice(2, 8)}`;
      const endpoint = `${baseCheck.baseUrl}/_matrix/client/v3/rooms/${encodeURIComponent(target.chatId)}/send/m.room.message/${encodeURIComponent(txnId)}`;
      const res = await fetchImpl(endpoint, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          msgtype: 'm.text',
          body: chunk,
        }),
        signal: AbortSignal.timeout(20_000),
      });
      const body = (await res.json().catch(() => ({}))) as { errcode?: string; error?: string };
      if (!res.ok || body.errcode) {
        return {
          ok: false,
          chunksSent: sent,
          detail: `Matrix 发送失败 (第 ${sent + 1}/${nonEmptyChunks.length} 段): ${body.error || body.errcode || `HTTP ${res.status}`}`,
        };
      }
      sent += 1;
    }
    return {
      ok: true,
      chunksSent: sent,
      detail: `已发送至 Matrix (${target.chatId})，共 ${sent} 段`,
    };
  }

  // Feishu / Lark
  const appId = config.feishu.appId?.trim();
  const appSecret = secrets.feishuAppSecret?.trim();
  if (!appId || !appSecret) {
    return { ok: false, chunksSent: 0, detail: '未完整配置飞书 App ID 与 App Secret' };
  }
  let token: string;
  try {
    token = await getFeishuTenantToken(config.feishu.domain, appId, appSecret, fetchImpl);
  } catch (err) {
    return { ok: false, chunksSent: 0, detail: err instanceof Error ? err.message : String(err) };
  }
  const base = resolveFeishuBaseUrl(config.feishu.domain);
  const receiveIdType = target.receiveIdType || config.feishu.defaultReceiveIdType || 'chat_id';
  const endpoint = `${base}/open-apis/im/v1/messages?receive_id_type=${encodeURIComponent(receiveIdType)}`;
  let sent = 0;
  for (const chunk of nonEmptyChunks) {
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json; charset=utf-8',
      },
      body: JSON.stringify({
        receive_id: target.chatId,
        msg_type: 'text',
        content: JSON.stringify({ text: chunk }),
      }),
      signal: AbortSignal.timeout(20_000),
    });
    const body = (await res.json().catch(() => ({}))) as { code?: number; msg?: string };
    if (!res.ok || (body.code !== undefined && body.code !== 0)) {
      return {
        ok: false,
        chunksSent: sent,
        detail: `飞书发送失败 (第 ${sent + 1}/${nonEmptyChunks.length} 段): ${body.msg || `HTTP ${res.status}`}`,
      };
    }
    sent += 1;
  }
  return {
    ok: true,
    chunksSent: sent,
    detail: `已发送至飞书 (${target.chatId})，共 ${sent} 段`,
  };
}

async function postSingleDiscordPayload(
  endpoint: string,
  token: string,
  item: DiscordOutboundPayload,
  fetchImpl: typeof fetch,
): Promise<{ ok: boolean; status: number; code?: number; message?: string }> {
  const jsonPayload: Record<string, unknown> = {};
  if (item.content !== undefined) jsonPayload.content = item.content;
  if (item.embeds && item.embeds.length > 0) jsonPayload.embeds = item.embeds;
  if (item.components && item.components.length > 0) jsonPayload.components = item.components;

  let res: Response;
  if (item.attachment) {
    jsonPayload.attachments = [{ id: 0, filename: item.attachment.filename }];
    const form = new FormData();
    form.append('payload_json', JSON.stringify(jsonPayload));
    const blob = new Blob([new Uint8Array(item.attachment.bytes)], { type: item.attachment.mimeType });
    form.append('files[0]', blob, item.attachment.filename);
    res = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bot ${token}`,
        'User-Agent': DISCORD_USER_AGENT,
      },
      body: form,
      signal: AbortSignal.timeout(25_000),
    });
  } else {
    res = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bot ${token}`,
        'Content-Type': 'application/json',
        'User-Agent': DISCORD_USER_AGENT,
      },
      body: JSON.stringify(jsonPayload),
      signal: AbortSignal.timeout(20_000),
    });
  }

  const body = (await res.json().catch(() => ({}))) as { message?: string; code?: number };
  return { ok: res.ok, status: res.status, code: body.code, message: body.message };
}

function stripAttachmentFromDiscordPayload(item: DiscordOutboundPayload): DiscordOutboundPayload {
  const cleanedEmbeds = item.embeds?.map((e) => {
    if (e.thumbnail?.url?.startsWith('attachment://')) {
      const { thumbnail: _omit, ...rest } = e;
      return rest;
    }
    return e;
  });
  return {
    ...(item.content !== undefined ? { content: item.content } : {}),
    ...(cleanedEmbeds ? { embeds: cleanedEmbeds } : {}),
    ...(item.components ? { components: item.components } : {}),
  };
}

export async function sendDiscordOutboundPayloads(
  params: {
    config: ImBridgeConfig;
    secrets: ImBridgeSecrets;
    channelId: string;
    payloads: DiscordOutboundPayload[];
  },
  fetchImpl: typeof fetch = fetch,
): Promise<ImSendResult> {
  const { config, secrets, channelId, payloads } = params;
  if (payloads.length === 0) {
    return { ok: false, chunksSent: 0, detail: '待发送内容为空' };
  }
  const token = secrets.discordBotToken?.trim();
  if (!token) {
    return { ok: false, chunksSent: 0, detail: '未配置 Discord Bot Token' };
  }
  const baseCheck = resolveDiscordBaseUrl(config.discord.apiBaseUrl);
  if (!baseCheck.ok) {
    return { ok: false, chunksSent: 0, detail: `Discord API 地址无效: ${baseCheck.reason}` };
  }
  const endpoint = `${baseCheck.baseUrl}/channels/${encodeURIComponent(channelId)}/messages`;
  let sent = 0;

  for (let i = 0; i < payloads.length; i += 1) {
    const item = payloads[i];
    let outcome = await postSingleDiscordPayload(endpoint, token, item, fetchImpl);

    // Fallback 1: HTTP 413 / 40005 on multipart attachment -> retry as pure JSON without attachment
    if (!outcome.ok && (outcome.status === 413 || outcome.code === 40005) && item.attachment) {
      outcome = await postSingleDiscordPayload(
        endpoint,
        token,
        stripAttachmentFromDiscordPayload(item),
        fetchImpl,
      );
    }

    // Fallback 2: HTTP 413 / 40005 on oversized embed description -> bisect into 2 sequential embeds
    if (
      !outcome.ok &&
      (outcome.status === 413 || outcome.code === 40005) &&
      item.embeds?.[0]?.description &&
      item.embeds[0].description.length > 600
    ) {
      const baseItem = stripAttachmentFromDiscordPayload(item);
      const origEmbed = baseItem.embeds![0];
      const halfLimit = Math.max(500, Math.floor(origEmbed.description!.length / 2));
      const subParts = splitImMessageChunks(origEmbed.description!, halfLimit);
      let allSubOk = true;
      for (let s = 0; s < subParts.length; s += 1) {
        const isFirstSub = s === 0;
        const isLastSub = s === subParts.length - 1;
        const subItem: DiscordOutboundPayload = {
          embeds: [
            {
              ...(isFirstSub && origEmbed.title ? { title: origEmbed.title } : {}),
              description: subParts[s],
              color: origEmbed.color,
              ...(isLastSub && origEmbed.fields ? { fields: origEmbed.fields } : {}),
              ...(isLastSub && origEmbed.footer ? { footer: origEmbed.footer } : {}),
              ...(isLastSub && origEmbed.timestamp ? { timestamp: origEmbed.timestamp } : {}),
            },
          ],
          ...(isLastSub && baseItem.components ? { components: baseItem.components } : {}),
        };
        outcome = await postSingleDiscordPayload(endpoint, token, subItem, fetchImpl);
        if (!outcome.ok) {
          allSubOk = false;
          break;
        }
        sent += 1;
      }
      if (allSubOk) continue;
    }

    if (!outcome.ok) {
      return {
        ok: false,
        chunksSent: sent,
        detail: `Discord 发送失败 (第 ${i + 1}/${payloads.length} 条): ${outcome.message || `HTTP ${outcome.status}`}`,
      };
    }
    sent += 1;
  }

  return {
    ok: true,
    chunksSent: sent,
    detail: `已发送至 Discord (${channelId})，共 ${sent} 条`,
  };
}

export async function triggerDiscordTyping(
  config: ImBridgeConfig,
  secrets: ImBridgeSecrets,
  channelId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const token = secrets.discordBotToken?.trim();
  if (!token || !channelId) return;
  const baseCheck = resolveDiscordBaseUrl(config.discord.apiBaseUrl);
  if (!baseCheck.ok) return;
  try {
    await fetchImpl(`${baseCheck.baseUrl}/channels/${encodeURIComponent(channelId)}/typing`, {
      method: 'POST',
      headers: {
        Authorization: `Bot ${token}`,
        'User-Agent': DISCORD_USER_AGENT,
      },
      signal: AbortSignal.timeout(8_000),
    });
  } catch {
    // non-fatal best-effort typing indicator
  }
}

export async function addDiscordReaction(
  config: ImBridgeConfig,
  secrets: ImBridgeSecrets,
  channelId: string,
  messageId: string,
  emoji: string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const token = secrets.discordBotToken?.trim();
  if (!token || !channelId || !messageId) return;
  const baseCheck = resolveDiscordBaseUrl(config.discord.apiBaseUrl);
  if (!baseCheck.ok) return;
  try {
    await fetchImpl(
      `${baseCheck.baseUrl}/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(messageId)}/reactions/${encodeURIComponent(emoji)}/@me`,
      {
        method: 'PUT',
        headers: {
          Authorization: `Bot ${token}`,
          'User-Agent': DISCORD_USER_AGENT,
        },
        signal: AbortSignal.timeout(8_000),
      },
    );
  } catch {
    // non-fatal (e.g. missing Add Reactions permission)
  }
}

export async function removeDiscordOwnReaction(
  config: ImBridgeConfig,
  secrets: ImBridgeSecrets,
  channelId: string,
  messageId: string,
  emoji: string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const token = secrets.discordBotToken?.trim();
  if (!token || !channelId || !messageId) return;
  const baseCheck = resolveDiscordBaseUrl(config.discord.apiBaseUrl);
  if (!baseCheck.ok) return;
  try {
    await fetchImpl(
      `${baseCheck.baseUrl}/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(messageId)}/reactions/${encodeURIComponent(emoji)}/@me`,
      {
        method: 'DELETE',
        headers: {
          Authorization: `Bot ${token}`,
          'User-Agent': DISCORD_USER_AGENT,
        },
        signal: AbortSignal.timeout(8_000),
      },
    );
  } catch {
    // non-fatal
  }
}

export interface ImProgressSendResult {
  ok: boolean;
  /** True when this provider's progress line can be edited / deleted in place (Discord / Telegram). */
  editable: boolean;
  messageId?: string;
  detail?: string;
}

/** Providers whose progress line can be edited and removed in place. */
export function imProgressEditable(provider: ImProvider): boolean {
  return provider === 'discord' || provider === 'telegram';
}

/**
 * Sends one short, single-line progress notice (never the turn reply).
 * Discord / Telegram return the message id so the caller can update or delete that line in place;
 * Feishu / Matrix fall back to a plain one-off message (editable = false).
 */
export async function sendImProgressMessage(
  params: { config: ImBridgeConfig; secrets: ImBridgeSecrets; target: ImTargetRef; text: string },
  fetchImpl: typeof fetch = fetch,
): Promise<ImProgressSendResult> {
  const { config, secrets, target, text } = params;
  const content = text.trim();
  if (!content) return { ok: false, editable: imProgressEditable(target.provider), detail: '待发送内容为空' };

  if (target.provider === 'discord') {
    const token = secrets.discordBotToken?.trim();
    if (!token) return { ok: false, editable: true, detail: '未配置 Discord Bot Token' };
    const baseCheck = resolveDiscordBaseUrl(config.discord.apiBaseUrl);
    if (!baseCheck.ok) return { ok: false, editable: true, detail: `Discord API 地址无效: ${baseCheck.reason}` };
    try {
      const res = await fetchImpl(
        `${baseCheck.baseUrl}/channels/${encodeURIComponent(target.chatId)}/messages`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bot ${token}`,
            'Content-Type': 'application/json',
            'User-Agent': DISCORD_USER_AGENT,
          },
          body: JSON.stringify({ content }),
          signal: AbortSignal.timeout(15_000),
        },
      );
      const body = (await res.json().catch(() => ({}))) as { id?: string; message?: string };
      if (!res.ok || !body.id) {
        return { ok: false, editable: true, detail: body.message || `HTTP ${res.status}` };
      }
      return { ok: true, editable: true, messageId: String(body.id) };
    } catch (err) {
      return { ok: false, editable: true, detail: sanitizeErrorText(err) };
    }
  }

  if (target.provider === 'telegram') {
    const token = secrets.telegramBotToken?.trim();
    if (!token) return { ok: false, editable: true, detail: '未配置 Telegram Bot Token' };
    const baseCheck = resolveTelegramBaseUrl(config.telegram.apiBaseUrl);
    if (!baseCheck.ok) return { ok: false, editable: true, detail: `Telegram API 地址无效: ${baseCheck.reason}` };
    try {
      const res = await fetchImpl(`${baseCheck.baseUrl}/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: target.chatId, text: content, disable_web_page_preview: true }),
        signal: AbortSignal.timeout(15_000),
      });
      const body = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        description?: string;
        result?: { message_id?: number };
      };
      const id = body.result?.message_id;
      if (!res.ok || body.ok === false || id === undefined) {
        return { ok: false, editable: true, detail: body.description || `HTTP ${res.status}` };
      }
      return { ok: true, editable: true, messageId: String(id) };
    } catch (err) {
      return { ok: false, editable: true, detail: sanitizeErrorText(err) };
    }
  }

  const res = await sendImTextChunks({ config, secrets, target, chunks: [content] }, fetchImpl).catch((err) => ({
    ok: false,
    chunksSent: 0,
    detail: sanitizeErrorText(err),
  }));
  return { ok: res.ok, editable: false, detail: res.detail };
}

/** Edits a progress line in place (Discord PATCH / Telegram editMessageText). Returns false when unsupported or failed. */
export async function editImProgressMessage(
  params: { config: ImBridgeConfig; secrets: ImBridgeSecrets; target: ImTargetRef; messageId: string; text: string },
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  const { config, secrets, target, messageId, text } = params;
  const content = text.trim();
  if (!content || !messageId) return false;

  if (target.provider === 'discord') {
    const token = secrets.discordBotToken?.trim();
    if (!token) return false;
    const baseCheck = resolveDiscordBaseUrl(config.discord.apiBaseUrl);
    if (!baseCheck.ok) return false;
    try {
      const res = await fetchImpl(
        `${baseCheck.baseUrl}/channels/${encodeURIComponent(target.chatId)}/messages/${encodeURIComponent(messageId)}`,
        {
          method: 'PATCH',
          headers: {
            Authorization: `Bot ${token}`,
            'Content-Type': 'application/json',
            'User-Agent': DISCORD_USER_AGENT,
          },
          body: JSON.stringify({ content }),
          signal: AbortSignal.timeout(15_000),
        },
      );
      return res.ok;
    } catch {
      return false;
    }
  }

  if (target.provider === 'telegram') {
    const token = secrets.telegramBotToken?.trim();
    if (!token) return false;
    const baseCheck = resolveTelegramBaseUrl(config.telegram.apiBaseUrl);
    if (!baseCheck.ok) return false;
    const numericId = Number(messageId);
    if (!Number.isFinite(numericId)) return false;
    try {
      const res = await fetchImpl(`${baseCheck.baseUrl}/bot${token}/editMessageText`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: target.chatId,
          message_id: numericId,
          text: content,
          disable_web_page_preview: true,
        }),
        signal: AbortSignal.timeout(15_000),
      });
      const body = (await res.json().catch(() => ({}))) as { ok?: boolean; description?: string };
      if (res.ok && body.ok !== false) return true;
      // Same text edited twice → Telegram answers 400 "message is not modified"; treat as success.
      return /message is not modified/i.test(body.description ?? '');
    } catch {
      return false;
    }
  }

  return false;
}

/** Deletes a progress line in place (Discord DELETE / Telegram deleteMessage). Returns false when unsupported or failed. */
export async function deleteImProgressMessage(
  params: { config: ImBridgeConfig; secrets: ImBridgeSecrets; target: ImTargetRef; messageId: string },
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  const { config, secrets, target, messageId } = params;
  if (!messageId) return false;

  if (target.provider === 'discord') {
    const token = secrets.discordBotToken?.trim();
    if (!token) return false;
    const baseCheck = resolveDiscordBaseUrl(config.discord.apiBaseUrl);
    if (!baseCheck.ok) return false;
    try {
      const res = await fetchImpl(
        `${baseCheck.baseUrl}/channels/${encodeURIComponent(target.chatId)}/messages/${encodeURIComponent(messageId)}`,
        {
          method: 'DELETE',
          headers: { Authorization: `Bot ${token}`, 'User-Agent': DISCORD_USER_AGENT },
          signal: AbortSignal.timeout(15_000),
        },
      );
      return res.ok || res.status === 404;
    } catch {
      return false;
    }
  }

  if (target.provider === 'telegram') {
    const token = secrets.telegramBotToken?.trim();
    if (!token) return false;
    const baseCheck = resolveTelegramBaseUrl(config.telegram.apiBaseUrl);
    if (!baseCheck.ok) return false;
    const numericId = Number(messageId);
    if (!Number.isFinite(numericId)) return false;
    try {
      const res = await fetchImpl(`${baseCheck.baseUrl}/bot${token}/deleteMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: target.chatId, message_id: numericId }),
        signal: AbortSignal.timeout(15_000),
      });
      const body = (await res.json().catch(() => ({}))) as { ok?: boolean; description?: string };
      return (res.ok && body.ok !== false) || /message to delete not found/i.test(body.description ?? '');
    } catch {
      return false;
    }
  }

  return false;
}

export async function respondDiscordInteraction(
  config: ImBridgeConfig,
  interactionId: string,
  interactionToken: string,
  response: { content?: string; embeds?: DiscordEmbed[]; ephemeral?: boolean },
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  const baseCheck = resolveDiscordBaseUrl(config.discord.apiBaseUrl);
  if (!baseCheck.ok) return false;
  const data: Record<string, unknown> = {};
  if (response.content !== undefined) data.content = response.content;
  if (response.embeds && response.embeds.length > 0) data.embeds = response.embeds;
  if (response.ephemeral) data.flags = 64;
  try {
    const res = await fetchImpl(
      `${baseCheck.baseUrl}/interactions/${encodeURIComponent(interactionId)}/${encodeURIComponent(interactionToken)}/callback`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': DISCORD_USER_AGENT,
        },
        body: JSON.stringify({ type: 4, data }),
        signal: AbortSignal.timeout(10_000),
      },
    );
    return res.ok;
  } catch {
    return false;
  }
}

export function extractFeishuTextContent(messageType: string | undefined, rawContent: string | undefined): string {
  if (!rawContent) return '';
  if (messageType && messageType !== 'text') return '';
  try {
    const parsed = JSON.parse(rawContent) as { text?: unknown };
    if (typeof parsed.text !== 'string') return '';
    return parsed.text.replace(/@_user_\d+\s*/g, '').trim();
  } catch {
    return '';
  }
}

export function stripDiscordBotMention(content: string, botUserId?: string): string {
  if (!botUserId) return content.trim();
  const escaped = botUserId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return content.replace(new RegExp(`<@!?${escaped}>\\s*`, 'g'), '').trim();
}

export class ImInboundListener {
  private abortController: AbortController | null = null;
  private feishuWsClient: lark.WSClient | null = null;
  private discordWs: WebSocket | null = null;
  private discordHeartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private discordReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private activeKey = '';

  constructor(
    private readonly callbacks: ImInboundCallbacks,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly WebSocketCtor: typeof WebSocket = globalThis.WebSocket,
  ) {}

  isRunning(): boolean {
    return this.running;
  }

  getActiveKey(): string {
    return this.activeKey;
  }

  start(
    config: ImBridgeConfig,
    secrets: ImBridgeSecrets,
    resume: ImInboundResumeCursors | number = {},
  ): void {
    const cursors: ImInboundResumeCursors =
      typeof resume === 'number' ? { telegramLastUpdateId: resume } : resume;

    const nextKey = JSON.stringify({
      provider: config.provider,
      tgBase: config.telegram.apiBaseUrl,
      tgTokenHash: secrets.telegramBotToken?.slice(-8) ?? '',
      tgAllowed: config.telegram.allowedChatIds,
      tgDefault: config.telegram.defaultChatId,
      fsDomain: config.feishu.domain,
      fsAppId: config.feishu.appId,
      fsSecretHash: secrets.feishuAppSecret?.slice(-8) ?? '',
      fsAllowed: config.feishu.allowedChatIds,
      fsDefault: config.feishu.defaultChatId,
      dcBase: config.discord.apiBaseUrl,
      dcGw: config.discord.gatewayUrl,
      dcTokenHash: secrets.discordBotToken?.slice(-8) ?? '',
      dcDefault: config.discord.defaultChannelId,
      dcAllowedCh: config.discord.allowedChannelIds,
      dcAllowedUsr: config.discord.allowedUserIds,
      mxUrl: config.matrix.homeserverUrl,
      mxBot: config.matrix.botUserId,
      mxTokenHash: secrets.matrixAccessToken?.slice(-8) ?? '',
      mxDefault: config.matrix.defaultRoomId,
      mxAllowedRoom: config.matrix.allowedRoomIds,
      mxAllowedSender: config.matrix.allowedSenderIds,
    });
    if (this.running && this.activeKey === nextKey) return;
    this.stop();

    this.activeKey = nextKey;
    this.running = true;
    if (config.provider === 'feishu') {
      this.startFeishuWs(config, secrets);
    } else if (config.provider === 'discord') {
      this.startDiscordGateway(config, secrets);
    } else if (config.provider === 'matrix') {
      this.startMatrixSync(config, secrets, cursors.matrixNextBatch);
    } else {
      this.startTelegramPolling(config, secrets, cursors.telegramLastUpdateId ?? 0);
    }
  }

  stop(): void {
    this.running = false;
    this.activeKey = '';
    if (this.abortController) {
      try {
        this.abortController.abort();
      } catch {
        // ignore abort error
      }
      this.abortController = null;
    }
    if (this.feishuWsClient) {
      try {
        this.feishuWsClient.close({ force: true });
      } catch {
        // ignore close error
      }
      this.feishuWsClient = null;
    }
    this.cleanupDiscordWs();
    this.callbacks.onStateChange?.('idle');
  }

  private cleanupDiscordWs(): void {
    if (this.discordHeartbeatTimer) {
      clearInterval(this.discordHeartbeatTimer);
      this.discordHeartbeatTimer = null;
    }
    if (this.discordReconnectTimer) {
      clearTimeout(this.discordReconnectTimer);
      this.discordReconnectTimer = null;
    }
    if (this.discordWs) {
      try {
        this.discordWs.close(1000, 'stopped');
      } catch {
        // ignore close error
      }
      this.discordWs = null;
    }
  }

  private startTelegramPolling(config: ImBridgeConfig, secrets: ImBridgeSecrets, initialOffset: number): void {
    const token = secrets.telegramBotToken?.trim();
    if (!token) {
      this.running = false;
      this.callbacks.onStateChange?.('error', '未配置 Telegram Bot Token');
      return;
    }
    const baseCheck = resolveTelegramBaseUrl(config.telegram.apiBaseUrl);
    if (!baseCheck.ok) {
      this.running = false;
      this.callbacks.onStateChange?.('error', `Telegram API 地址无效: ${baseCheck.reason}`);
      return;
    }

    const controller = new AbortController();
    this.abortController = controller;
    const pollTimeoutSec = config.telegram.pollTimeoutSec ?? 25;
    const endpoint = `${baseCheck.baseUrl}/bot${token}/getUpdates`;
    let nextOffset = initialOffset > 0 ? initialOffset + 1 : 0;
    let backoffMs = 2000;

    this.callbacks.onStateChange?.('connecting');

    const loop = async () => {
      let connectedOnce = false;
      while (this.running && !controller.signal.aborted) {
        try {
          const reqSignal = AbortSignal.any([
            controller.signal,
            AbortSignal.timeout((pollTimeoutSec + 15) * 1000),
          ]);
          const res = await this.fetchImpl(endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              offset: nextOffset || undefined,
              timeout: pollTimeoutSec,
              allowed_updates: ['message', 'callback_query'],
            }),
            signal: reqSignal,
          });
          const data = (await res.json().catch(() => ({}))) as {
            ok?: boolean;
            description?: string;
            result?: Array<{
              update_id: number;
              message?: {
                message_id: number;
                text?: string;
                caption?: string;
                document?: {
                  file_id?: string;
                  file_name?: string;
                  mime_type?: string;
                  file_size?: number;
                };
                from?: { id?: number; is_bot?: boolean; username?: string; first_name?: string };
                chat?: { id?: number };
              };
              callback_query?: {
                id?: string;
                data?: string;
                from?: { id?: number; is_bot?: boolean; username?: string; first_name?: string };
                message?: { message_id?: number; chat?: { id?: number } };
              };
            }>;
          };

          if (!res.ok || data.ok !== true) {
            throw new Error(data.description || `HTTP ${res.status}`);
          }

          if (!connectedOnce) {
            connectedOnce = true;
            this.callbacks.onStateChange?.('connected');
          }
          backoffMs = 2000;

          for (const upd of data.result ?? []) {
            if (typeof upd.update_id === 'number' && upd.update_id >= nextOffset) {
              nextOffset = upd.update_id + 1;
              this.callbacks.onTelegramOffset?.(upd.update_id);
            }
            if (upd.callback_query) {
              const cq = upd.callback_query;
              const cbChatId = cq.message?.chat?.id !== undefined ? String(cq.message.chat.id) : '';
              const cbSenderId = cq.from?.id !== undefined ? String(cq.from.id) : undefined;
              const cbData = (cq.data ?? '').trim();
              if (
                cq.id &&
                cbChatId &&
                cbData &&
                !cq.from?.is_bot &&
                isImChatAllowed('telegram', [cbChatId, cbSenderId], config, cbSenderId)
              ) {
                try {
                  await this.callbacks.onTelegramCallback?.({
                    id: cq.id,
                    chatId: cbChatId,
                    senderId: cbSenderId,
                    senderName: cq.from?.first_name || cq.from?.username,
                    messageId: cq.message?.message_id !== undefined ? String(cq.message.message_id) : undefined,
                    data: cbData,
                  });
                } catch (cbErr) {
                  console.error('[TavernIM][Telegram] onTelegramCallback error:', sanitizeErrorText(cbErr));
                }
              }
              continue;
            }
            const msg = upd.message;
            if (!msg || msg.from?.is_bot) continue;
            const chatId = msg.chat?.id !== undefined ? String(msg.chat.id) : '';
            const senderId = msg.from?.id !== undefined ? String(msg.from.id) : undefined;
            const text = (msg.text ?? msg.caption ?? '').trim();
            const doc = msg.document;
            const attachment =
              doc?.file_id && doc.file_name
                ? {
                    fileId: doc.file_id,
                    fileName: doc.file_name,
                    mimeType: doc.mime_type,
                    fileSize: doc.file_size,
                  }
                : undefined;
            if (!chatId || (!text && !attachment)) continue;
            if (!isImChatAllowed('telegram', [chatId, senderId], config, senderId)) continue;

            try {
              await this.callbacks.onMessage({
                id: `tg-${upd.update_id}-${msg.message_id}`,
                provider: 'telegram',
                chatId,
                senderId,
                senderName: msg.from?.first_name || msg.from?.username,
                messageId: String(msg.message_id),
                text,
                ...(attachment ? { attachment } : {}),
                receivedAt: Date.now(),
              });
            } catch (cbErr) {
              console.error('[TavernIM][Telegram] onMessage handler error:', sanitizeErrorText(cbErr));
            }
          }
        } catch (err) {
          if (controller.signal.aborted || !this.running) break;
          connectedOnce = false;
          const reason = sanitizeErrorText(err);
          this.callbacks.onStateChange?.('error', `Telegram 轮询异常: ${reason}`);
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, backoffMs);
            controller.signal.addEventListener('abort', () => {
              clearTimeout(timer);
              resolve();
            }, { once: true });
          });
          backoffMs = Math.min(20_000, Math.round(backoffMs * 1.8));
        }
      }
    };

    void loop();
  }

  private startDiscordGateway(config: ImBridgeConfig, secrets: ImBridgeSecrets): void {
    const token = secrets.discordBotToken?.trim();
    if (!token) {
      this.running = false;
      this.callbacks.onStateChange?.('error', '未配置 Discord Bot Token');
      return;
    }
    const baseCheck = resolveDiscordBaseUrl(config.discord.apiBaseUrl);
    if (!baseCheck.ok) {
      this.running = false;
      this.callbacks.onStateChange?.('error', `Discord API 地址无效: ${baseCheck.reason}`);
      return;
    }
    if (typeof this.WebSocketCtor !== 'function') {
      this.running = false;
      this.callbacks.onStateChange?.('error', '当前 Node 运行时不支持原生 WebSocket');
      return;
    }

    const controller = new AbortController();
    this.abortController = controller;
    let intents = DISCORD_INTENTS_FULL;
    let fallbackNotice: string | undefined;
    let backoffMs = 2000;
    let botUserId: string | undefined;

    const scheduleReconnect = (delayMs: number) => {
      if (!this.running || controller.signal.aborted) return;
      if (this.discordReconnectTimer) clearTimeout(this.discordReconnectTimer);
      this.discordReconnectTimer = setTimeout(() => {
        this.discordReconnectTimer = null;
        void connectOnce();
      }, delayMs);
    };

    const connectOnce = async () => {
      if (!this.running || controller.signal.aborted) return;
      this.cleanupDiscordWs();
      this.callbacks.onStateChange?.('connecting');

      let rawWsUrl = config.discord.gatewayUrl?.trim() || '';
      if (!rawWsUrl) {
        try {
          const res = await this.fetchImpl(`${baseCheck.baseUrl}/gateway/bot`, {
            headers: {
              Authorization: `Bot ${token}`,
              'User-Agent': DISCORD_USER_AGENT,
            },
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]),
          });
          const data = (await res.json().catch(() => ({}))) as { url?: string; message?: string };
          if (!res.ok || !data.url) {
            throw new Error(data.message || `HTTP ${res.status}`);
          }
          rawWsUrl = data.url;
        } catch (err) {
          if (controller.signal.aborted || !this.running) return;
          const reason = err instanceof Error ? err.message : String(err);
          this.callbacks.onStateChange?.('error', `获取 Discord Gateway 失败: ${reason}`);
          scheduleReconnect(backoffMs);
          backoffMs = Math.min(30_000, Math.round(backoffMs * 1.8));
          return;
        }
      }

      const gwCheck = resolveDiscordGatewayUrl(rawWsUrl);
      if (!gwCheck.ok) {
        this.callbacks.onStateChange?.('error', gwCheck.reason);
        return;
      }

      let lastSeq: number | null = null;
      const ws = new this.WebSocketCtor(gwCheck.wsUrl);
      this.discordWs = ws;

      ws.addEventListener('message', (evt) => {
        if (!this.running || this.discordWs !== ws) return;
        let packet: { op?: number; t?: string | null; s?: number | null; d?: unknown };
        try {
          const raw = typeof evt.data === 'string' ? evt.data : String(evt.data);
          packet = JSON.parse(raw) as typeof packet;
        } catch {
          return;
        }

        if (typeof packet.s === 'number') {
          lastSeq = packet.s;
        }

        if (packet.op === 10) {
          // HELLO -> start heartbeat & send IDENTIFY
          const intervalMs = Number((packet.d as { heartbeat_interval?: number })?.heartbeat_interval) || 41_250;
          if (this.discordHeartbeatTimer) clearInterval(this.discordHeartbeatTimer);
          this.discordHeartbeatTimer = setInterval(() => {
            if (ws.readyState === ws.OPEN) {
              ws.send(JSON.stringify({ op: 1, d: lastSeq }));
            }
          }, Math.max(5_000, intervalMs));
          ws.send(
            JSON.stringify({
              op: 2,
              d: {
                token,
                intents,
                properties: {
                  os: process.platform,
                  browser: 'tavern-in-agy',
                  device: 'tavern-in-agy',
                },
              },
            }),
          );
          return;
        }

        if (packet.op === 1) {
          if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ op: 1, d: lastSeq }));
          return;
        }

        if (packet.op === 7 || packet.op === 9) {
          try {
            ws.close(4000, 'reconnect');
          } catch {
            // ignore
          }
          return;
        }

        if (packet.op === 0 && packet.t === 'READY') {
          const ready = packet.d as { user?: { id?: string } } | undefined;
          botUserId = ready?.user?.id;
          backoffMs = 2000;
          this.callbacks.onStateChange?.('connected', fallbackNotice);
          return;
        }

        if (packet.op === 0 && packet.t === 'MESSAGE_CREATE') {
          const msg = packet.d as {
            id?: string;
            channel_id?: string;
            content?: string;
            author?: { id?: string; username?: string; global_name?: string; bot?: boolean };
          } | undefined;
          if (!msg || msg.author?.bot) return;
          if (botUserId && msg.author?.id === botUserId) return;
          const channelId = msg.channel_id?.trim() ?? '';
          const authorId = msg.author?.id?.trim();
          const messageId = msg.id?.trim() ?? '';
          const text = stripDiscordBotMention(msg.content ?? '', botUserId);
          if (!channelId || !messageId || !text) return;
          if (!isImChatAllowed('discord', [channelId], config, authorId)) return;

          Promise.resolve(
            this.callbacks.onMessage({
              id: `dc-${messageId}`,
              provider: 'discord',
              chatId: channelId,
              senderId: authorId,
              senderName: msg.author?.global_name || msg.author?.username,
              messageId,
              text,
              receivedAt: Date.now(),
            }),
          ).catch((cbErr) => {
            console.error('[TavernIM][Discord] onMessage handler error:', sanitizeErrorText(cbErr));
          });
          return;
        }

        if (packet.op === 0 && packet.t === 'INTERACTION_CREATE') {
          const inter = packet.d as {
            id?: string;
            token?: string;
            type?: number;
            channel_id?: string;
            message?: { id?: string };
            member?: { user?: { id?: string; username?: string; global_name?: string } };
            user?: { id?: string; username?: string; global_name?: string };
            data?: { custom_id?: string };
          } | undefined;
          // type 3 = MESSAGE_COMPONENT (buttons)
          if (!inter || inter.type !== 3) return;
          const id = inter.id?.trim() ?? '';
          const tokenStr = inter.token?.trim() ?? '';
          const channelId = inter.channel_id?.trim() ?? '';
          const customId = inter.data?.custom_id?.trim() ?? '';
          const actor = inter.member?.user ?? inter.user;
          const userId = actor?.id?.trim();
          if (!id || !tokenStr || !channelId || !customId) return;
          if (!isImChatAllowed('discord', [channelId], config, userId)) return;

          Promise.resolve(
            this.callbacks.onDiscordInteraction?.({
              id,
              token: tokenStr,
              channelId,
              userId,
              userName: actor?.global_name || actor?.username,
              messageId: inter.message?.id,
              customId,
            }),
          ).catch((cbErr) => {
            console.error('[TavernIM][Discord] onDiscordInteraction handler error:', sanitizeErrorText(cbErr));
          });
        }
      });

      ws.addEventListener('error', () => {
        if (!this.running || this.discordWs !== ws) return;
        this.callbacks.onStateChange?.('error', 'Discord Gateway WebSocket 连接出错，正在重试...');
      });

      ws.addEventListener('close', (evt) => {
        if (!this.running || this.discordWs !== ws) return;
        if (this.discordHeartbeatTimer) {
          clearInterval(this.discordHeartbeatTimer);
          this.discordHeartbeatTimer = null;
        }
        this.discordWs = null;

        if (evt.code === 4004) {
          this.running = false;
          this.callbacks.onStateChange?.('error', 'Discord Bot Token 无效 (4004)，请检查凭据');
          return;
        }
        if (evt.code === 4014 && intents === DISCORD_INTENTS_FULL) {
          // Graceful downgrade: DMs still work without Message Content privileged intent
          intents = DISCORD_INTENTS_NO_PRIVILEGED;
          fallbackNotice = '已降级为私聊兼容模式（若需在服务器频道读取消息，请在 Discord 开发者后台开启 Message Content Intent）';
          scheduleReconnect(1000);
          return;
        }
        this.callbacks.onStateChange?.('error', `Discord Gateway 已断开 (code=${evt.code})，正在重连...`);
        scheduleReconnect(backoffMs);
        backoffMs = Math.min(30_000, Math.round(backoffMs * 1.8));
      });
    };

    void connectOnce();
  }

  private startMatrixSync(config: ImBridgeConfig, secrets: ImBridgeSecrets, initialNextBatch?: string): void {
    const accessToken = secrets.matrixAccessToken?.trim();
    if (!accessToken) {
      this.running = false;
      this.callbacks.onStateChange?.('error', '未配置 Matrix Access Token');
      return;
    }
    const baseCheck = resolveMatrixHomeserverUrl(config.matrix.homeserverUrl);
    if (!baseCheck.ok) {
      this.running = false;
      this.callbacks.onStateChange?.('error', `Matrix Homeserver 地址无效: ${baseCheck.reason}`);
      return;
    }

    const controller = new AbortController();
    this.abortController = controller;
    const baseUrl = baseCheck.baseUrl;
    const syncTimeoutMs = config.matrix.syncTimeoutMs ?? 25_000;
    const authHeaders = { Authorization: `Bearer ${accessToken}` };
    let selfUserId = config.matrix.botUserId?.trim() || '';
    let nextBatch = initialNextBatch?.trim() || '';
    let backoffMs = 2000;

    this.callbacks.onStateChange?.('connecting');

    const loop = async () => {
      let connectedOnce = false;

      // Resolve own Matrix user ID once so we never echo our own outbound turns
      if (!selfUserId) {
        try {
          const whoRes = await this.fetchImpl(`${baseUrl}/_matrix/client/v3/account/whoami`, {
            headers: authHeaders,
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]),
          });
          const whoJson = (await whoRes.json().catch(() => ({}))) as { user_id?: string };
          if (whoRes.ok && whoJson.user_id) {
            selfUserId = whoJson.user_id.trim();
          }
        } catch {
          // non-fatal: user can also configure botUserId explicitly
        }
      }

      const syncFilter = encodeURIComponent(
        JSON.stringify({
          presence: { types: [] },
          account_data: { types: [] },
          room: {
            ephemeral: { types: [] },
            state: { types: [] },
            timeline: { limit: 20, types: ['m.room.message', 'm.room.encrypted'] },
          },
        }),
      );

      while (this.running && !controller.signal.aborted) {
        try {
          const isBaseline = !nextBatch;
          const url = isBaseline
            ? `${baseUrl}/_matrix/client/v3/sync?timeout=0&filter=${syncFilter}`
            : `${baseUrl}/_matrix/client/v3/sync?since=${encodeURIComponent(nextBatch)}&timeout=${syncTimeoutMs}&filter=${syncFilter}`;

          const reqSignal = AbortSignal.any([
            controller.signal,
            AbortSignal.timeout(syncTimeoutMs + 20_000),
          ]);
          const res = await this.fetchImpl(url, {
            headers: authHeaders,
            signal: reqSignal,
          });
          const data = (await res.json().catch(() => ({}))) as {
            errcode?: string;
            error?: string;
            next_batch?: string;
            rooms?: {
              join?: Record<
                string,
                {
                  timeline?: {
                    events?: Array<{
                      type?: string;
                      event_id?: string;
                      sender?: string;
                      content?: { msgtype?: string; body?: string };
                    }>;
                  };
                }
              >;
            };
          };

          if (!res.ok || data.errcode) {
            throw new Error(data.error || data.errcode || `HTTP ${res.status}`);
          }

          if (data.next_batch) {
            nextBatch = data.next_batch;
            this.callbacks.onMatrixNextBatch?.(nextBatch);
          }

          if (!connectedOnce) {
            connectedOnce = true;
            this.callbacks.onStateChange?.('connected');
          }
          backoffMs = 2000;

          // Skip replaying old timeline events on initial baseline sync
          if (isBaseline) continue;

          const joinedRooms = data.rooms?.join ?? {};
          for (const [roomId, roomData] of Object.entries(joinedRooms)) {
            for (const ev of roomData?.timeline?.events ?? []) {
              const sender = ev.sender?.trim() ?? '';
              if (!sender || (selfUserId && sender === selfUserId)) continue;

              if (ev.type === 'm.room.encrypted') {
                if (isImChatAllowed('matrix', [roomId], config, sender)) {
                  this.callbacks.onStateChange?.(
                    'connected',
                    '检测到 Matrix 加密房间消息 (m.room.encrypted)：请使用非加密私密房间，或将 Homeserver 指向本地 Pantalaimon E2EE 代理。',
                  );
                }
                continue;
              }

              if (ev.type !== 'm.room.message') continue;
              if (ev.content?.msgtype !== 'm.text') continue;
              const eventId = ev.event_id?.trim() ?? '';
              const text = (ev.content?.body ?? '').trim();
              if (!eventId || !text) continue;
              if (!isImChatAllowed('matrix', [roomId], config, sender)) continue;

              try {
                await this.callbacks.onMessage({
                  id: `mx-${eventId}`,
                  provider: 'matrix',
                  chatId: roomId,
                  senderId: sender,
                  senderName: sender,
                  messageId: eventId,
                  text,
                  receivedAt: Date.now(),
                });
              } catch (cbErr) {
                console.error('[TavernIM][Matrix] onMessage handler error:', sanitizeErrorText(cbErr));
              }
            }
          }
        } catch (err) {
          if (controller.signal.aborted || !this.running) break;
          connectedOnce = false;
          const reason = err instanceof Error ? err.message : String(err);
          this.callbacks.onStateChange?.('error', `Matrix /sync 异常: ${reason}`);
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, backoffMs);
            controller.signal.addEventListener('abort', () => {
              clearTimeout(timer);
              resolve();
            }, { once: true });
          });
          backoffMs = Math.min(20_000, Math.round(backoffMs * 1.8));
        }
      }
    };

    void loop();
  }

  private startFeishuWs(config: ImBridgeConfig, secrets: ImBridgeSecrets): void {
    const appId = config.feishu.appId?.trim();
    const appSecret = secrets.feishuAppSecret?.trim();
    if (!appId || !appSecret) {
      this.running = false;
      this.callbacks.onStateChange?.('error', '未完整配置飞书 App ID 与 App Secret');
      return;
    }

    this.callbacks.onStateChange?.('connecting');
    const wsClient = new lark.WSClient({
      appId,
      appSecret,
      domain: config.feishu.domain === 'lark' ? lark.Domain.Lark : lark.Domain.Feishu,
      loggerLevel: lark.LoggerLevel.error,
      logger: STDERR_ONLY_LOGGER,
      autoReconnect: true,
    });
    this.feishuWsClient = wsClient;

    const dispatcher = new lark.EventDispatcher({
      loggerLevel: lark.LoggerLevel.error,
      logger: STDERR_ONLY_LOGGER,
    }).register({
      'im.message.receive_v1': async (rawEvent: unknown) => {
        if (!this.running) return;
        const evt = rawEvent as {
          sender?: {
            sender_type?: string;
            sender_id?: { open_id?: string; user_id?: string };
          };
          message?: {
            message_id?: string;
            chat_id?: string;
            message_type?: string;
            content?: string;
          };
        };
        if (evt.sender?.sender_type === 'app') return;
        const chatId = evt.message?.chat_id?.trim() ?? '';
        const openId = evt.sender?.sender_id?.open_id?.trim();
        const messageId = evt.message?.message_id?.trim() ?? '';
        const text = extractFeishuTextContent(evt.message?.message_type, evt.message?.content);
        if (!chatId || !messageId || !text) return;
        if (!isImChatAllowed('feishu', [chatId, openId], config, openId)) return;

        try {
          await this.callbacks.onMessage({
            id: `fs-${messageId}`,
            provider: 'feishu',
            chatId,
            receiveIdType: 'chat_id',
            senderId: openId,
            messageId,
            text,
            receivedAt: Date.now(),
          });
        } catch (cbErr) {
          console.error('[TavernIM][Feishu] onMessage handler error:', sanitizeErrorText(cbErr));
        }
      },
    });

    wsClient
      .start({ eventDispatcher: dispatcher })
      .then(() => {
        if (this.feishuWsClient === wsClient && this.running) {
          this.callbacks.onStateChange?.('connected');
        }
      })
      .catch((err: unknown) => {
        if (this.feishuWsClient === wsClient && this.running) {
          const reason = err instanceof Error ? err.message : String(err);
          this.callbacks.onStateChange?.('error', `飞书长连接异常: ${reason}`);
        }
      });
  }
}

const MAX_TELEGRAM_FILE_BYTES = 25 * 1024 * 1024; // 25 MiB

export async function downloadTelegramFile(
  config: ImBridgeConfig,
  secrets: ImBridgeSecrets,
  fileId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: true; buffer: Buffer; filePath: string } | { ok: false; reason: string }> {
  const token = secrets.telegramBotToken?.trim();
  if (!token) return { ok: false, reason: '未配置 Telegram Bot Token' };
  const baseCheck = resolveTelegramBaseUrl(config.telegram.apiBaseUrl);
  if (!baseCheck.ok) return { ok: false, reason: `Telegram API 地址无效: ${baseCheck.reason}` };

  try {
    const infoRes = await fetchImpl(`${baseCheck.baseUrl}/bot${token}/getFile`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ file_id: fileId }),
      signal: AbortSignal.timeout(15_000),
    });
    const info = (await infoRes.json().catch(() => ({}))) as {
      ok?: boolean;
      description?: string;
      result?: { file_path?: string; file_size?: number };
    };
    if (!infoRes.ok || info.ok !== true || !info.result?.file_path) {
      return { ok: false, reason: info.description || `getFile HTTP ${infoRes.status}` };
    }
    if (info.result.file_size && info.result.file_size > MAX_TELEGRAM_FILE_BYTES) {
      return { ok: false, reason: '文件过大（超过 25 MB 限制）' };
    }
    const fileUrl = `${baseCheck.baseUrl}/file/bot${token}/${info.result.file_path.replace(/^\/+/, '')}`;
    const binRes = await fetchImpl(fileUrl, { signal: AbortSignal.timeout(45_000) });
    if (!binRes.ok) {
      return { ok: false, reason: `下载文件失败: HTTP ${binRes.status}` };
    }
    const arrBuf = await binRes.arrayBuffer();
    if (arrBuf.byteLength > MAX_TELEGRAM_FILE_BYTES) {
      return { ok: false, reason: '文件过大（超过 25 MB 限制）' };
    }
    return { ok: true, buffer: Buffer.from(arrBuf), filePath: info.result.file_path };
  } catch (err) {
    return { ok: false, reason: sanitizeErrorText(err) };
  }
}

export async function sendTelegramDocument(
  config: ImBridgeConfig,
  secrets: ImBridgeSecrets,
  chatId: string,
  doc: { filename: string; buffer: Buffer; mimeType: string; caption?: string },
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: boolean; detail: string }> {
  const token = secrets.telegramBotToken?.trim();
  if (!token) return { ok: false, detail: '未配置 Telegram Bot Token' };
  const baseCheck = resolveTelegramBaseUrl(config.telegram.apiBaseUrl);
  if (!baseCheck.ok) return { ok: false, detail: `Telegram API 地址无效: ${baseCheck.reason}` };

  try {
    const form = new FormData();
    form.append('chat_id', chatId);
    if (doc.caption?.trim()) {
      form.append('caption', doc.caption.trim().slice(0, 1000));
    }
    form.append('document', new Blob([new Uint8Array(doc.buffer)], { type: doc.mimeType }), doc.filename);
    const res = await fetchImpl(`${baseCheck.baseUrl}/bot${token}/sendDocument`, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(45_000),
    });
    const body = (await res.json().catch(() => ({}))) as { ok?: boolean; description?: string };
    if (!res.ok || body.ok !== true) {
      return { ok: false, detail: body.description || `HTTP ${res.status}` };
    }
    return { ok: true, detail: `已发送文件 ${doc.filename}` };
  } catch (err) {
    return { ok: false, detail: sanitizeErrorText(err) };
  }
}

export async function sendTelegramInlineKeyboard(
  config: ImBridgeConfig,
  secrets: ImBridgeSecrets,
  chatId: string,
  text: string,
  inlineKeyboard: TelegramInlineButton[][],
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: boolean; messageId?: string; detail: string }> {
  const token = secrets.telegramBotToken?.trim();
  if (!token) return { ok: false, detail: '未配置 Telegram Bot Token' };
  const baseCheck = resolveTelegramBaseUrl(config.telegram.apiBaseUrl);
  if (!baseCheck.ok) return { ok: false, detail: `Telegram API 地址无效: ${baseCheck.reason}` };

  try {
    const res = await fetchImpl(`${baseCheck.baseUrl}/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        disable_web_page_preview: true,
        reply_markup: { inline_keyboard: inlineKeyboard },
      }),
      signal: AbortSignal.timeout(15_000),
    });
    const body = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      description?: string;
      result?: { message_id?: number };
    };
    if (!res.ok || body.ok !== true) {
      return { ok: false, detail: body.description || `HTTP ${res.status}` };
    }
    return {
      ok: true,
      messageId: body.result?.message_id !== undefined ? String(body.result.message_id) : undefined,
      detail: 'ok',
    };
  } catch (err) {
    return { ok: false, detail: sanitizeErrorText(err) };
  }
}

export async function editTelegramMessageWithKeyboard(
  config: ImBridgeConfig,
  secrets: ImBridgeSecrets,
  chatId: string,
  messageId: string,
  text: string,
  inlineKeyboard: TelegramInlineButton[][] = [],
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  const token = secrets.telegramBotToken?.trim();
  if (!token) return false;
  const baseCheck = resolveTelegramBaseUrl(config.telegram.apiBaseUrl);
  if (!baseCheck.ok) return false;
  try {
    const res = await fetchImpl(`${baseCheck.baseUrl}/bot${token}/editMessageText`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        message_id: Number(messageId) || messageId,
        text,
        disable_web_page_preview: true,
        reply_markup: { inline_keyboard: inlineKeyboard },
      }),
      signal: AbortSignal.timeout(12_000),
    });
    const body = (await res.json().catch(() => ({}))) as { ok?: boolean; description?: string };
    if (res.ok && body.ok === true) return true;
    return typeof body.description === 'string' && /message is not modified/i.test(body.description);
  } catch {
    return false;
  }
}

export async function answerTelegramCallbackQuery(
  config: ImBridgeConfig,
  secrets: ImBridgeSecrets,
  callbackQueryId: string,
  text?: string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const token = secrets.telegramBotToken?.trim();
  if (!token) return;
  const baseCheck = resolveTelegramBaseUrl(config.telegram.apiBaseUrl);
  if (!baseCheck.ok) return;
  try {
    await fetchImpl(`${baseCheck.baseUrl}/bot${token}/answerCallbackQuery`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        callback_query_id: callbackQueryId,
        ...(text ? { text: text.slice(0, 180) } : {}),
      }),
      signal: AbortSignal.timeout(8_000),
    });
  } catch {
    // Best-effort ack
  }
}

export const DEFAULT_TELEGRAM_BOT_COMMANDS: Array<{ command: string; description: string }> = [
  { command: 'menu', description: '🎛️ 打开手机全按钮总控台' },
  { command: 'skip', description: '⏩ 小跨幕（收束琐碎过渡到下一互动开端）' },
  { command: 'skipbig', description: '⏭️ 大跨幕（蒙太奇跨过日常到下一关键节点）' },
  { command: 'toc', description: '📋 楼层目录与自由跳楼' },
  { command: 'recent', description: '📜 前情脉络提要与最新楼层' },
  { command: 'cards', description: '🎭 角色卡列表（按钮一键切卡）' },
  { command: 'slots', description: '💾 存档管理（切档/新建周目）' },
  { command: 'mvu', description: '📊 查看当前 MVU 变量与状态' },
  { command: 'matrix', description: '🧭 查看角色分层内心状态卡' },
  { command: 'auto', description: '▶️ 自动推进（如 /auto 3）' },
  { command: 'stop', description: '⏹️ 紧急暂停当前生成或自动推进' },
  { command: 'rollback', description: '⏪ 撤回上一楼或退回指定楼层' },
  { command: 'export', description: '📚 一键导出 EPUB 电子书' },
  { command: 'windows', description: '🪟 查看或切换绑定的 RP 窗口' },
  { command: 'help', description: '❓ 查看全部指令说明' },
];

export async function registerTelegramBotCommands(
  config: ImBridgeConfig,
  secrets: ImBridgeSecrets,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  const token = secrets.telegramBotToken?.trim();
  if (!token) return false;
  const baseCheck = resolveTelegramBaseUrl(config.telegram.apiBaseUrl);
  if (!baseCheck.ok) return false;
  try {
    const res = await fetchImpl(`${baseCheck.baseUrl}/bot${token}/setMyCommands`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ commands: DEFAULT_TELEGRAM_BOT_COMMANDS }),
      signal: AbortSignal.timeout(10_000),
    });
    const body = (await res.json().catch(() => ({}))) as { ok?: boolean };
    return Boolean(res.ok && body.ok === true);
  } catch {
    return false;
  }
}

export async function sendTelegramTextChunksWithFinalKeyboard(
  params: {
    config: ImBridgeConfig;
    secrets: ImBridgeSecrets;
    chatId: string;
    chunks: string[];
    inlineKeyboard?: TelegramInlineButton[][];
  },
  fetchImpl: typeof fetch = fetch,
): Promise<ImSendResult> {
  const { config, secrets, chatId, chunks, inlineKeyboard } = params;
  const nonEmptyChunks = chunks.map((c) => c.trim()).filter(Boolean);
  if (nonEmptyChunks.length === 0) {
    return { ok: false, chunksSent: 0, detail: '待发送内容为空' };
  }
  const token = secrets.telegramBotToken?.trim();
  if (!token) {
    return { ok: false, chunksSent: 0, detail: '未配置 Telegram Bot Token' };
  }
  const baseCheck = resolveTelegramBaseUrl(config.telegram.apiBaseUrl);
  if (!baseCheck.ok) {
    return { ok: false, chunksSent: 0, detail: `Telegram API 地址无效: ${baseCheck.reason}` };
  }
  const endpoint = `${baseCheck.baseUrl}/bot${token}/sendMessage`;
  const hasKb = Boolean(inlineKeyboard && inlineKeyboard.length > 0);
  let sent = 0;

  for (let idx = 0; idx < nonEmptyChunks.length; idx++) {
    const isLast = idx === nonEmptyChunks.length - 1;
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: nonEmptyChunks[idx],
        disable_web_page_preview: true,
        ...(isLast && hasKb ? { reply_markup: { inline_keyboard: inlineKeyboard } } : {}),
      }),
      signal: AbortSignal.timeout(20_000),
    });
    const body = (await res.json().catch(() => ({}))) as { ok?: boolean; description?: string };
    if (!res.ok || body.ok === false) {
      return {
        ok: false,
        chunksSent: sent,
        detail: `Telegram 发送失败 (第 ${sent + 1}/${nonEmptyChunks.length} 段): ${body.description || `HTTP ${res.status}`}`,
      };
    }
    sent += 1;
  }

  return {
    ok: true,
    chunksSent: sent,
    detail: `已发送至 Telegram (${chatId})，共 ${sent} 段`,
  };
}
