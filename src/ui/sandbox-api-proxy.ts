export type SandboxProxyMode = 'status' | 'generate';
export interface SandboxProxyResult {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
}
export type SandboxApiProxy = (
  mode: SandboxProxyMode, payload: Record<string, unknown>, signal?: AbortSignal,
) => Promise<SandboxProxyResult>;

interface CompletionChoice {
  index?: number;
  finish_reason?: string;
  text?: string;
  message?: {
    content?: string | Array<{ text?: string }>;
    tool_calls?: Array<Record<string, unknown>>;
    reasoning_content?: string;
    reasoning?: string;
    function_call?: unknown;
    refusal?: string;
  };
}

interface CompletionBody {
  choices?: CompletionChoice[];
  error?: { message?: string };
  text?: string;
  id?: string;
  model?: string;
  created?: number;
  usage?: unknown;
}

/** Also inlined into srcDoc. Keep the factory self-contained and free of module references. */
export function createChatApiFetch(nativeFetch: typeof fetch, proxy: SandboxApiProxy, baseUrl: string): typeof fetch {
  return async function(input, init) {
    const request = typeof input === 'object' && 'url' in input ? input : undefined;
    const method = (init?.method ?? request?.method ?? 'GET').toUpperCase();
    if (method !== 'POST' && method !== 'GET') return nativeFetch(input, init);
    const raw = request?.url ?? String(input);
    let localPath: string | undefined;
    let external: URL | undefined;
    try {
      const base = new URL(baseUrl);
      const url = new URL(raw, base);
      if (url.protocol === base.protocol && url.host === base.host) localPath = url.pathname;
      else if (url.protocol === 'https:' || url.protocol === 'http:') external = url;
    } catch {
      // An opaque srcDoc can still use ST's root-relative backend paths.
      if (raw.startsWith('/') && !raw.startsWith('//')) localPath = raw.split(/[?#]/, 1)[0];
    }
    let mode: SandboxProxyMode | undefined;
    if (external) {
      if (method === 'GET' && /\/models\/?$/.test(external.pathname)) mode = 'status';
      if (method === 'POST' && /\/chat\/completions\/?$/.test(external.pathname)) mode = 'generate';
    } else if (method === 'POST') {
      if (localPath === '/api/backends/chat-completions/status') mode = 'status';
      if (localPath === '/api/backends/chat-completions/generate') mode = 'generate';
    }
    if (!mode) return nativeFetch(input, init);
    const signal = init?.signal ?? request?.signal;
    signal?.throwIfAborted();
    let body;
    try {
      body = init?.body != null ? await new Response(init.body).json() : request?.body ? await request.clone().json() : {};
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error();
    } catch {
      signal?.throwIfAborted();
      return Response.json({ error: { message: '请求体必须是 JSON 对象' } }, { status: 400 });
    }
    let payload: Record<string, unknown> = body;
    if (external) {
      if (external.username || external.password) {
        return Response.json({ error: { message: '模型 URL 不能包含账号或密码' } }, { status: 400 });
      }
      external.hash = '';
      const authorization = new Headers(init?.headers ?? request?.headers).get('Authorization');
      const bearer = /^Bearer\s+([^\s]+)$/i.exec(authorization ?? '')?.[1];
      payload = { custom_url: external.href };
      if (bearer) payload.proxy_password = bearer;
      if (mode === 'generate') {
        // Keep provider options in the completion body, separate from the relay's destination and credentials.
        const { model, messages, stream, ...parameters } = body;
        for (const field of ['custom_url', 'reverse_proxy', 'proxy_password', 'custom_include_headers', 'custom_include_body']) {
          delete parameters[field];
        }
        Object.assign(payload, { model, messages, stream, custom_include_body: parameters });
      }
    }
    const result = await proxy(mode, payload, signal);
    const headers = new Headers(result.headers);
    headers.set('Content-Type', 'application/json');
    const status = result.status;
    if ([204, 205, 304].includes(status)) return new Response(null, { status, headers });
    if (mode === 'generate' && body.stream === true && status >= 200 && status < 300) {
      const completion = result.body as CompletionBody | null;
      const choices = completion?.choices?.length ? completion.choices : completion?.text ? [{ text: completion.text }] : [];
      const deltas = choices.map((choice, index) => {
        const delta = { ...choice.message, content: choice.message?.content ?? choice.text };
        if (Array.isArray(delta.content)) delta.content = delta.content.map(part => part.text ?? '').join('');
        if (delta.tool_calls) delta.tool_calls = delta.tool_calls.map((call, i) => ({ index: i, ...call }));
        return { index: choice.index ?? index, finish_reason: choice.finish_reason ?? null, delta };
      });
      if (!deltas.some(({ delta }) => delta.content || delta.tool_calls?.length || delta.function_call ||
        delta.reasoning || delta.reasoning_content || delta.refusal)) {
        return Response.json({ error: { message: completion?.error?.message || '接口返回了空的补全结果' } }, { status: 422, headers });
      }
      const chunk = {
        id: completion?.id,
        object: 'chat.completion.chunk',
        model: completion?.model,
        created: completion?.created,
        usage: completion?.usage,
        choices: deltas,
      };
      headers.set('Content-Type', 'text/event-stream');
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { status, headers });
    }
    return new Response(JSON.stringify(result.body), { status, headers });
  };
}

/** Called only after the host matches the sending frame and its widget ID. */
export async function replyToApiProxy(
  frame: Window, msg: { widgetId: string; requestId?: unknown; mode?: unknown; payload?: unknown }, proxy?: SandboxApiProxy,
) {
  if (typeof msg.requestId !== 'string' || (msg.mode !== 'status' && msg.mode !== 'generate')) return;
  let result: SandboxProxyResult;
  try {
    if (!proxy) throw new Error();
    result = await proxy(msg.mode, (msg.payload ?? {}) as Record<string, unknown>);
  } catch {
    result = { status: 502, body: { error: { message: '侧栏无法连接模型转发工具' } } };
  }
  frame.postMessage({ type: 'tavern:apiProxyResponse', widgetId: msg.widgetId, requestId: msg.requestId, ...result }, '*');
}
