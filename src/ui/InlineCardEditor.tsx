import React, { useEffect, useState } from 'react';
import type { App } from '@modelcontextprotocol/ext-apps';
import { callAppTool } from './app-rpc';

export interface ActiveCardDetail {
  id: string;
  name: string;
  description: string;
  personality: string;
  scenario: string;
  firstMessage: string;
  alternateGreetings: string[];
  systemPrompt: string;
  postHistoryInstructions: string;
}

interface InlineCardEditorProps {
  app: App | null;
  windowConvId: string | null;
  cardDetail: ActiveCardDetail | null;
  onSaved: () => Promise<void>;
  onStatusMsg: (msg: string) => void;
}

export function InlineCardEditor({
  app,
  windowConvId,
  cardDetail,
  onSaved,
  onStatusMsg,
}: InlineCardEditorProps) {
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [personality, setPersonality] = useState('');
  const [scenario, setScenario] = useState('');
  const [systemPrompt, setSystemPrompt] = useState('');
  const [postHistory, setPostHistory] = useState('');
  const [firstMessage, setFirstMessage] = useState('');
  const [alts, setAlts] = useState<string[]>([]);

  useEffect(() => {
    if (!cardDetail) return;
    setName(cardDetail.name);
    setDescription(cardDetail.description);
    setPersonality(cardDetail.personality);
    setScenario(cardDetail.scenario);
    setSystemPrompt(cardDetail.systemPrompt);
    setPostHistory(cardDetail.postHistoryInstructions);
    setFirstMessage(cardDetail.firstMessage);
    setAlts([...(cardDetail.alternateGreetings ?? [])]);
  }, [cardDetail]);

  if (!cardDetail) return null;

  async function handleSave() {
    if (!app || !cardDetail) return;
    setSaving(true);
    try {
      const res = await callAppTool(app, 'story_app_save_card_fields', {
        cardId: cardDetail.id,
        name,
        description,
        personality,
        scenario,
        firstMessage,
        alternateGreetings: alts,
        systemPrompt,
        postHistoryInstructions: postHistory,
        ...(windowConvId ? { conversationId: windowConvId } : {}),
      });
      if (res?.isError) {
        onStatusMsg('保存角色卡失败');
        return;
      }
      await onSaved();
      onStatusMsg(`💾 已保存角色卡「${name}」（旧版已自动备份）`);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="card-box" style={{ marginTop: 8 }}>
      <div className="row" style={{ cursor: 'pointer' }} onClick={() => setOpen((v) => !v)}>
        <strong>✏️ 编辑当前角色卡：{cardDetail.name}（点开即改即存）</strong>
        <span className="muted" style={{ fontSize: 11 }}>
          {open ? '▲ 收起' : '▼ 展开编辑字段与多开场白'}
        </span>
      </div>

      {open && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 8 }}>
          <div>
            <div className="muted" style={{ fontSize: 11, marginBottom: 2 }}>角色名称</div>
            <input className="input" value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          <div>
            <div className="muted" style={{ fontSize: 11, marginBottom: 2 }}>
              核心设定 Description（{description.length} 字）
            </div>
            <textarea
              className="textarea"
              style={{ minHeight: 110, fontSize: 12 }}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
            />
          </div>
          <div>
            <div className="muted" style={{ fontSize: 11, marginBottom: 2 }}>性格 Personality</div>
            <textarea
              className="textarea"
              style={{ minHeight: 54, fontSize: 12 }}
              value={personality}
              onChange={(e) => setPersonality(e.target.value)}
            />
          </div>
          <div>
            <div className="muted" style={{ fontSize: 11, marginBottom: 2 }}>场景 Scenario</div>
            <textarea
              className="textarea"
              style={{ minHeight: 54, fontSize: 12 }}
              value={scenario}
              onChange={(e) => setScenario(e.target.value)}
            />
          </div>
          <div>
            <div className="muted" style={{ fontSize: 11, marginBottom: 2 }}>主开场白 #1（{firstMessage.length} 字）</div>
            <textarea
              className="textarea"
              style={{ minHeight: 90, fontSize: 12 }}
              value={firstMessage}
              onChange={(e) => setFirstMessage(e.target.value)}
            />
          </div>

          <div>
            <div className="row" style={{ marginBottom: 4 }}>
              <span className="muted" style={{ fontSize: 11 }}>备用多开场白（共 {alts.length} 条）</span>
              <button
                type="button"
                className="btn btn-xs"
                onClick={() => setAlts((prev) => [...prev, ''])}
              >
                + 新增开场白
              </button>
            </div>
            {alts.map((g, idx) => (
              <div key={idx} style={{ marginBottom: 6 }}>
                <div className="row" style={{ marginBottom: 2 }}>
                  <span className="muted" style={{ fontSize: 11 }}>开场白 #{idx + 2}（{g.length} 字）</span>
                  <button
                    type="button"
                    className="btn btn-xs btn-danger"
                    onClick={() => setAlts((prev) => prev.filter((_, i) => i !== idx))}
                  >
                    删除
                  </button>
                </div>
                <textarea
                  className="textarea"
                  style={{ minHeight: 72, fontSize: 12 }}
                  value={g}
                  onChange={(e) =>
                    setAlts((prev) => prev.map((item, i) => (i === idx ? e.target.value : item)))
                  }
                />
              </div>
            ))}
          </div>

          <div>
            <div className="muted" style={{ fontSize: 11, marginBottom: 2 }}>System Prompt</div>
            <textarea
              className="textarea"
              style={{ minHeight: 50, fontSize: 12 }}
              value={systemPrompt}
              onChange={(e) => setSystemPrompt(e.target.value)}
            />
          </div>
          <div>
            <div className="muted" style={{ fontSize: 11, marginBottom: 2 }}>Post-History Instructions</div>
            <textarea
              className="textarea"
              style={{ minHeight: 50, fontSize: 12 }}
              value={postHistory}
              onChange={(e) => setPostHistory(e.target.value)}
            />
          </div>

          <div className="row" style={{ justifyContent: 'flex-end' }}>
            <button className="btn btn-primary" disabled={saving} onClick={handleSave}>
              {saving ? '保存中…' : '💾 保存角色卡（自动备份）'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
