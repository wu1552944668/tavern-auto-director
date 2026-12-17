import { AsyncLocalStorage } from 'node:async_hooks';
import { channel } from 'node:diagnostics_channel';
import { BlockList, isIP, type Socket } from 'node:net';
import { lookup } from 'node:dns/promises';
import { aborted } from 'node:util';
import { load as parseYaml } from 'js-yaml';

const blockedAddresses = new BlockList();
blockedAddresses.addAddress('0.0.0.0');
blockedAddresses.addSubnet('169.254.0.0', 16);
blockedAddresses.addAddress('100.100.100.200');
blockedAddresses.addAddress('::', 'ipv6');
blockedAddresses.addSubnet('fe80::', 10, 'ipv6');
blockedAddresses.addAddress('fd00:ec2::254', 'ipv6');

function isBlockedAddress(address: string): boolean {
  const family = isIP(address);
  return family !== 0 && blockedAddresses.check(address, family === 6 ? 'ipv6' : 'ipv4');
}

const blockedTargetMessage = '禁止向云元数据、链路本地或未指定地址转发请求';

// Node fetch pools sockets and may resolve a hostname again after the initial DNS check.
// Check the actual peer before Undici writes any headers, including on reused connections.
const proxyScope = new AsyncLocalStorage<boolean>();
const proxyRequests = new WeakSet<object>();
channel('undici:request:create').subscribe(message => {
  if (proxyScope.getStore()) proxyRequests.add((message as { request: object }).request);
});
channel('undici:client:sendHeaders').subscribe(message => {
  const { request, socket } = message as { request: object; socket: Socket };
  if (proxyRequests.has(request) && socket.remoteAddress && isBlockedAddress(socket.remoteAddress)) {
    socket.destroy(new Error(blockedTargetMessage));
  }
});

function fetchProxyTarget(url: URL, init: RequestInit) {
  return proxyScope.run(true, () => fetch(url, init));
}

export function validateExternalProxyTargetUrl(rawUrl: string): { ok: true; url: URL } | { ok: false; reason: string } {
  let url: URL;
  try { url = new URL(rawUrl); } catch { return { ok: false, reason: '无效的外部 API 地址' }; }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    return { ok: false, reason: '请使用 HTTP/HTTPS 地址，并在密钥栏中填写凭据' };
  }
  const host = url.hostname.replace(/^\[|\]$|\.+$/g, '');
  if (['metadata.google.internal', 'metadata.goog'].includes(host) || isBlockedAddress(host)) {
    return { ok: false, reason: blockedTargetMessage };
  }
  url.hash = '';
  return { ok: true, url };
}

export interface ExternalProxyRequest {
  mode: 'status' | 'generate' | 'models_get';
  payload?: Record<string, unknown>;
  url?: string;
  apiKey?: string;
}

function proxyResult(status: number, body: unknown, retryAfter?: string | null) {
  return {
    content: [{ type: 'text' as const, text: `HTTP ${status}` }],
    structuredContent: { status, body, ...(retryAfter ? { headers: { 'Retry-After': retryAfter } } : {}) },
  };
}

function extraFields(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') value = parseYaml(value);
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

async function readBody(response: Response) {
  const text = await response.text();
  try { return JSON.parse(text); }
  catch { return { error: { message: text.trim().slice(0, 2000) || `HTTP ${response.status}` } }; }
}

async function fetchModels(url: URL, init: RequestInit) {
  const path = url.pathname.replace(/\/+$/, '');
  const base = path.replace(/\/(?:(?:v\d+|beta)\/)?chat\/completions$/i, '').replace(/\/models$/i, '');
  const root = base.replace(/\/(?:v\d+|beta)$/i, '');
  const candidates = new Set([`${base}/models`, `${base}/v1/models`, `${root}/v1/models`, `${root}/models`]);
  let emptyList;
  let firstFailure;
  for (const pathname of candidates) {
    url.pathname = pathname;
    const response = await fetchProxyTarget(url, init);
    const json = await readBody(response);
    const body = response.ok && Array.isArray(json) ? { data: json } : json;
    const result = proxyResult(response.status, body, response.headers.get('Retry-After'));
    if (response.ok && Array.isArray(body?.data)) {
      if (body.data.length) return result;
      emptyList ??= result;
    } else if (!response.ok && response.status !== 404 && response.status !== 405) {
      return result;
    } else {
      firstFailure ??= response.ok ? proxyResult(502, { error: { message: '接口未返回模型列表' } }) : result;
    }
  }
  return emptyList ?? firstFailure!;
}

const completionFields = [
  'model', 'messages', 'temperature', 'top_p', 'top_k', 'max_tokens', 'max_completion_tokens',
  'presence_penalty', 'frequency_penalty', 'reasoning_effort', 'thinking', 'tools', 'tool_choice',
  'parallel_tool_calls', 'n', 'stop', 'response_format', 'seed', 'logit_bias',
  'logprobs', 'top_logprobs', 'user',
];

export async function proxyChatApi(
  { mode, payload = {}, url, apiKey }: ExternalProxyRequest, enabled: boolean, callerSignal: AbortSignal,
) {
  if (!enabled) {
    return proxyResult(403, { error: { message: 'TavernInAGY 默认关闭外部模型转发；如需使用卡片自定义副模型，请在「状态与设置」中开启「允许外部模型 API 转发」开关。' } });
  }
  const candidates = mode === 'models_get'
    ? [url, payload.custom_url, payload.reverse_proxy]
    : [payload.custom_url, payload.reverse_proxy, url];
  const target = candidates.find((value): value is string => typeof value === 'string' && Boolean(value.trim()));
  if (!target) return proxyResult(400, { error: { message: '请在卡片中填写外部模型 API 地址' } });
  const checked = validateExternalProxyTargetUrl(target);
  if (!checked.ok) return proxyResult(400, { error: { message: checked.reason } });
  const base = checked.url;
  const headers = new Headers({ Accept: 'application/json' });
  let extras;
  try {
    for (const [name, value] of Object.entries(extraFields(payload.custom_include_headers))) {
      if (typeof value === 'string' && !/^(?:host|content-length|connection|transfer-encoding)$/i.test(name)) headers.set(name, value);
    }
    const key = String(payload.proxy_password || apiKey || '').trim();
    if (key && !headers.get('Authorization')?.replace(/^bearer\s*$/i, '').trim()) headers.set('Authorization', `Bearer ${key}`);
    extras = mode === 'generate' ? extraFields(payload.custom_include_body) : {};
  } catch {
    return proxyResult(400, { error: { message: '自定义请求头或请求体格式无效' } });
  }

  const signal = AbortSignal.any([callerSignal, AbortSignal.timeout(mode === 'generate' ? 180_000 : 30_000)]);
  // A redirect must not move credentials or the request to an unvalidated target.
  const init: RequestInit = { headers, signal, redirect: 'error' };
  try {
    const host = base.hostname.replace(/^\[|\]$/g, '');
    if (!isIP(host)) {
      const resolving = lookup(host, { all: true });
      const addresses = await Promise.race([resolving, aborted(signal, resolving).then(() => { throw signal.reason; })]);
      if (addresses.some(({ address }) => isBlockedAddress(address))) {
        return proxyResult(400, { error: { message: blockedTargetMessage } });
      }
    }
    if (mode !== 'generate') {
      headers.delete('Content-Type');
      return await fetchModels(base, init);
    }
    let path = base.pathname.replace(/\/+$/, '').replace(/\/models$/i, '');
    const googleOpenAi = base.hostname === 'generativelanguage.googleapis.com';
    if (googleOpenAi && path === '/v1beta/openai/v1') path = '/v1beta/openai';
    if (!/\/chat\/completions$/i.test(path)) {
      const prefix = /\/(?:v\d+(?:beta\d*|alpha\d*)?|beta)(?:\/|$)/i.test(path) ? path : `${path}/v1`;
      base.pathname = `${prefix}/chat/completions`;
    }
    if (!headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
    const body = Object.fromEntries(completionFields.filter((key) => key in payload).map((key) => [key, payload[key]]));
    if (!googleOpenAi && payload.router_unicode_input !== undefined) body.router_unicode_input = payload.router_unicode_input;
    const response = await fetchProxyTarget(base, { ...init, method: 'POST', body: JSON.stringify({ ...body, ...extras, stream: false }) });
    return proxyResult(response.status, await readBody(response), response.headers.get('Retry-After'));
  } catch {
    return signal.aborted
      ? proxyResult(504, { error: { message: '外部模型请求已取消或超时' } })
      : proxyResult(502, { error: { message: '无法连接外部模型接口' } });
  }
}
