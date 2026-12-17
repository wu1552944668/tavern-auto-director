import React, { useId, useRef, useState } from 'react';
import { isHelperScriptImportJson, parseHelperScriptImportJson } from '../core/tavern-helper-compat';

interface GlobalHelper {
  id: string;
  index: number;
  name: string;
  enabled: boolean;
  contentHash: string;
}

interface Props {
  scripts: GlobalHelper[];
  busy: boolean;
  onImport: (file: File) => Promise<boolean>;
  onToggle: (script: GlobalHelper, enabled: boolean) => void;
  onDelete: (script: GlobalHelper) => void;
}

// A standalone file can contain folders or legacy tuples. Never activate new
// code merely because the author marked it enabled, even on an ID match.
export function prepareGlobalHelperImport(text: string, filename: string): string {
  const raw = JSON.parse(text.replace(/^\uFEFF/, ''));
  if (!isHelperScriptImportJson(raw)) throw new Error('请选择独立的助手脚本 JSON，而不是预设或正则文件。');
  const items = parseHelperScriptImportJson(raw, filename.replace(/\.json$/i, ''), { preserveMissingId: true });
  return JSON.stringify(items.map(script => ({ ...script, enabled: false })));
}

export function GlobalHelperManager({ scripts, busy, onImport, onToggle, onDelete }: Props) {
  const input = useRef<HTMLInputElement>(null);
  const listId = useId();
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState<File | GlobalHelper | null>(null);
  const deleting = pending && 'index' in pending ? pending : null;
  const stillCurrent = !deleting || scripts.some(s => s.id === deleting.id && s.contentHash === deleting.contentHash);
  return (
    <div className="regex-manager">
      <div className="regex-manager-header">
        <button type="button" className="section-header regex-manager-title" aria-expanded={open}
          aria-controls={listId} onClick={() => setOpen(!open)}>
          <span className="st-prompt-name">{open ? '▾' : '▸'} 全局助手脚本</span>
          <span className="muted">{scripts.filter(s => s.enabled).length}/{scripts.length}</span>
        </button>
        <button type="button" className="btn btn-xs" disabled={busy} onClick={() => input.current?.click()}>
          + 导入助手 JSON
        </button>
        <input ref={input} type="file" accept=".json,application/json" hidden disabled={busy}
          onChange={e => {
            const file = e.currentTarget.files?.[0];
            e.currentTarget.value = '';
            if (file) setPending(file);
          }} />
      </div>
      {pending && (
        <div className="regex-import-choice" role="group" aria-label="确认全局助手操作">
          <div>{deleting
            ? stillCurrent ? `从所有角色中移除「${deleting.name}」？` : '脚本已变更，请重新选择。'
            : `导入「${pending.name}」？相同 ID（无 ID 时按名称）将更新。导入的脚本默认关闭。`}</div>
          <div className="regex-manager-actions">
            <button type="button" className="btn btn-xs" disabled={busy} onClick={() => setPending(null)}>取消</button>
            <button type="button" className={`btn btn-xs${deleting ? ' btn-danger' : ''}`} disabled={busy || !stillCurrent}
              onClick={async () => {
                setPending(null);
                if ('index' in pending) onDelete(pending);
                else if (await onImport(pending)) setOpen(true);
              }}>
              {deleting ? '确认移除' : '确认导入'}
            </button>
          </div>
        </div>
      )}
      <div id={listId} hidden={!open}>
        <div className="muted">启用后适用于所有角色，能读取和修改对话数据。请只启用可信脚本。</div>
        <div className="st-prompt-list">
          {scripts.map(script => (
            <div key={script.id} className={`st-prompt-row regex-rule-row${script.enabled ? '' : ' disabled'}`}>
              <div className="st-prompt-left">
                <span className="st-prompt-name" title={script.name}>{script.name}</span>
              </div>
              <div className="st-prompt-right">
                <label className="st-switch">
                  <input type="checkbox" disabled={busy || !!pending} checked={script.enabled}
                    aria-label={`启用全局助手 ${script.name}`} onChange={e => onToggle(script, e.currentTarget.checked)} />
                  <span className="st-slider" />
                </label>
                <button type="button" className="btn btn-xs btn-danger" disabled={busy || !!pending}
                  aria-label={`移除全局助手 ${script.name}`} onClick={() => setPending(script)}>移除</button>
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
