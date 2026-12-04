export interface SandboxExportPayload {
  filename: string;
  content: string;
  encoding?: 'utf8' | 'base64';
  mimeType?: string;
}

export type SandboxExportHandler = (payload: SandboxExportPayload) => void | Promise<void>;

const TEXT_MIME_RE = /^(?:text\/|application\/(?:json|xml|javascript|ecmascript|x-yaml|yaml|csv|markdown)|image\/svg\+xml)/i;

function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

async function readBlobPayload(blob: Blob, filename: string): Promise<SandboxExportPayload> {
  const mimeType = blob.type || '';
  if (!mimeType || TEXT_MIME_RE.test(mimeType) || /\.(?:json|txt|md|yaml|yml|csv|html|css|js|xml|svg)$/i.test(filename)) {
    return { filename, content: await blob.text(), encoding: 'utf8', mimeType };
  }
  return { filename, content: arrayBufferToBase64(await blob.arrayBuffer()), encoding: 'base64', mimeType };
}

function parseDataUrlPayload(href: string, filename: string): SandboxExportPayload | null {
  const match = /^data:([^;,]*)(;base64)?,([\s\S]*)$/i.exec(href);
  if (!match) return null;
  const mimeType = match[1] || '';
  const isBase64 = Boolean(match[2]);
  const raw = match[3] || '';
  if (isBase64) {
    return { filename, content: raw, encoding: 'base64', mimeType };
  }
  try {
    return { filename, content: decodeURIComponent(raw), encoding: 'utf8', mimeType };
  } catch {
    return { filename, content: raw, encoding: 'utf8', mimeType };
  }
}

/**
 * Intercepts `<a download>` exports (`blob:` and `data:` URLs) on the outer MCP App window so
 * card scripts exporting from `window.parent.document` still produce real saved files via MCP
 * even when the host webview omits `allow-downloads`, while still allowing native browser downloads.
 */
export function installWindowExportBridge(win: Window & typeof globalThis, onExport: SandboxExportHandler): () => void {
  const blobs = new Map<string, Blob>();
  const revokeTimers = new Map<string, number>();
  const recentAnchors = new WeakMap<HTMLAnchorElement, number>();

  const URLCtor = win.URL;
  const origCreate = URLCtor?.createObjectURL?.bind(URLCtor);
  const origRevoke = URLCtor?.revokeObjectURL?.bind(URLCtor);

  if (URLCtor && origCreate && origRevoke) {
    URLCtor.createObjectURL = ((obj: Blob | MediaSource) => {
      const url = origCreate(obj);
      if (typeof Blob !== 'undefined' && obj instanceof Blob) {
        blobs.set(url, obj);
      }
      return url;
    }) as typeof URL.createObjectURL;

    URLCtor.revokeObjectURL = ((url: string) => {
      // Keep the Blob readable briefly in case a script revokes immediately after link.click()
      const existing = revokeTimers.get(url);
      if (existing) win.clearTimeout(existing);
      const timer = win.setTimeout(() => {
        blobs.delete(url);
        revokeTimers.delete(url);
      }, 5000);
      revokeTimers.set(url, timer);
      return origRevoke(url);
    }) as typeof URL.revokeObjectURL;
  }

  function captureAnchor(anchor: HTMLAnchorElement): void {
    if (!anchor || !anchor.hasAttribute('download')) return;
    const href = anchor.getAttribute('href') || anchor.href || '';
    if (!href || (!href.startsWith('blob:') && !href.startsWith('data:'))) return;
    const now = Date.now();
    const prev = recentAnchors.get(anchor) ?? 0;
    if (now - prev < 250) return;
    recentAnchors.set(anchor, now);

    const filename = (anchor.getAttribute('download') || anchor.download || 'export.json').trim() || 'export.json';
    if (href.startsWith('data:')) {
      const parsed = parseDataUrlPayload(href, filename);
      if (parsed) void onExport(parsed);
      return;
    }
    const blob = blobs.get(href);
    if (blob) {
      void readBlobPayload(blob, filename).then((payload) => onExport(payload)).catch(() => {});
      return;
    }
    if (typeof win.fetch === 'function') {
      void win.fetch(href)
        .then((res) => res.blob())
        .then((fetched) => readBlobPayload(fetched, filename))
        .then((payload) => onExport(payload))
        .catch(() => {});
    }
  }

  const AnchorProto = win.HTMLAnchorElement?.prototype;
  const origClick = AnchorProto?.click;
  if (AnchorProto && origClick) {
    AnchorProto.click = function patchedAnchorClick(this: HTMLAnchorElement) {
      captureAnchor(this);
      return origClick.call(this);
    };
  }

  const onDocClick = (evt: MouseEvent) => {
    const target = evt.target as Element | null;
    const anchor = target?.closest?.('a[download]') as HTMLAnchorElement | null;
    if (anchor) captureAnchor(anchor);
  };
  win.document.addEventListener('click', onDocClick, true);

  return () => {
    if (URLCtor && origCreate) URLCtor.createObjectURL = origCreate;
    if (URLCtor && origRevoke) URLCtor.revokeObjectURL = origRevoke;
    if (AnchorProto && origClick) AnchorProto.click = origClick;
    win.document.removeEventListener('click', onDocClick, true);
    for (const timer of revokeTimers.values()) win.clearTimeout(timer);
    revokeTimers.clear();
    blobs.clear();
  };
}

/**
 * Self-contained inline script fragment for sandboxed `srcDoc` iframes.
 * Captures `<a download>` clicks on `blob:`/`data:` URLs and posts `tavern:exportFile`
 * to `window.parent` while letting the native browser download click proceed as well.
 */
export function buildSandboxExportBridgeScript(): string {
  return `(function(){
    const blobs = new Map();
    const recent = new WeakMap();
    const textMimeRe = /^(?:text\\/|application\\/(?:json|xml|javascript|ecmascript|x-yaml|yaml|csv|markdown)|image\\/svg\\+xml)/i;
    const textExtRe = /\\.(?:json|txt|md|yaml|yml|csv|html|css|js|xml|svg)$/i;
    function toBase64(buf){
      const bytes = new Uint8Array(buf);
      let bin = '';
      for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
      return btoa(bin);
    }
    async function emitBlob(blob, filename){
      const mimeType = blob.type || '';
      if (!mimeType || textMimeRe.test(mimeType) || textExtRe.test(filename)) {
        const content = await blob.text();
        window.parent.postMessage({ widgetId: WID, type: 'tavern:exportFile', filename, content, encoding: 'utf8', mimeType }, '*');
      } else {
        const content = toBase64(await blob.arrayBuffer());
        window.parent.postMessage({ widgetId: WID, type: 'tavern:exportFile', filename, content, encoding: 'base64', mimeType }, '*');
      }
    }
    const origCreate = window.URL && window.URL.createObjectURL ? window.URL.createObjectURL.bind(window.URL) : null;
    const origRevoke = window.URL && window.URL.revokeObjectURL ? window.URL.revokeObjectURL.bind(window.URL) : null;
    if (origCreate && origRevoke) {
      window.URL.createObjectURL = function(obj){
        const url = origCreate(obj);
        if (typeof Blob !== 'undefined' && obj instanceof Blob) blobs.set(url, obj);
        return url;
      };
      window.URL.revokeObjectURL = function(url){
        setTimeout(function(){ blobs.delete(url); }, 5000);
        return origRevoke(url);
      };
    }
    function capture(anchor){
      if (!anchor || !anchor.hasAttribute || !anchor.hasAttribute('download')) return;
      const href = anchor.getAttribute('href') || anchor.href || '';
      if (!href || (!href.startsWith('blob:') && !href.startsWith('data:'))) return;
      const now = Date.now();
      if (now - (recent.get(anchor) || 0) < 250) return;
      recent.set(anchor, now);
      const filename = String(anchor.getAttribute('download') || anchor.download || 'export.json').trim() || 'export.json';
      if (href.startsWith('data:')) {
        const m = /^data:([^;,]*)(;base64)?,([\\s\\S]*)$/i.exec(href);
        if (!m) return;
        const mimeType = m[1] || '';
        const encoding = m[2] ? 'base64' : 'utf8';
        let content = m[3] || '';
        if (!m[2]) { try { content = decodeURIComponent(content); } catch {} }
        window.parent.postMessage({ widgetId: WID, type: 'tavern:exportFile', filename, content, encoding, mimeType }, '*');
        return;
      }
      const blob = blobs.get(href);
      if (blob) { emitBlob(blob, filename).catch(function(){}); return; }
      if (typeof window.fetch === 'function') {
        window.fetch(href).then(function(r){ return r.blob(); }).then(function(b){ return emitBlob(b, filename); }).catch(function(){});
      }
    }
    if (window.HTMLAnchorElement && window.HTMLAnchorElement.prototype && window.HTMLAnchorElement.prototype.click) {
      const origClick = window.HTMLAnchorElement.prototype.click;
      window.HTMLAnchorElement.prototype.click = function(){
        capture(this);
        return origClick.call(this);
      };
    }
    document.addEventListener('click', function(evt){
      const t = evt && evt.target;
      const a = t && t.closest ? t.closest('a[download]') : null;
      if (a) capture(a);
    }, true);
  })();`;
}
