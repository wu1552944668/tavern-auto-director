import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { CharacterCard, Lorebook, LorebookEntry } from './types.js';
import { renameWithRetry } from './storage.js';

export type ForgeMediaType = 'novel' | 'manga' | 'mixed';
export type ForgeArtifactKind =
  | 'provenance'
  | 'canon'
  | 'divergence'
  | 'style'
  | 'character';

/**
 * 6-tier SillyTavern Lorebook architecture distilled from production reference worldbooks:
 * - character:   before_char (pos=0), order 2..19 (core cast & selective side characters)
 * - world_canon: after_char  (pos=1), order 20..199 (history, institutions, factions, locations)
 * - timeline:    in_chat @depth=999,  order 300..399 (immutable canon timeline anchors)
 * - divergence:  in_chat @depth=4,    order 500..519 (What-if subjective/objective divergence slices)
 * - style_voice: in_chat @depth=2,    order 520..549 (prose style bible, theme, diction & anti-AI rules)
 * - arc_optional:in_chat @depth=2,    order 550..599 (phase-gated entries, disabled by default)
 */
export type ForgeEntryLayer =
  | 'character'
  | 'world_canon'
  | 'timeline'
  | 'divergence'
  | 'style_voice'
  | 'arc_optional';

export interface ForgeProjectMeta {
  id: string;
  title: string;
  mediaType: ForgeMediaType;
  eraAndHistory: string;
  themeAndTone: string;
  sourceNotes?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ForgeArtifactRecord {
  id: string;
  kind: ForgeArtifactKind;
  title: string;
  content: string;
  sourceRefs: string[];
  updatedAt: string;
}

export interface ForgeLorebookDraftEntry {
  layer: ForgeEntryLayer;
  comment: string;
  content: string;
  keys: string[];
  secondaryKeys?: string[];
  constant?: boolean;
  enabled?: boolean;
  order?: number;
  depth?: number;
}

export interface ForgeCardDraft {
  id?: string;
  name: string;
  description: string;
  personality: string;
  scenario: string;
  firstMessage: string;
  alternateGreetings?: string[];
  messageExample?: string;
  systemPrompt?: string;
  postHistoryInstructions?: string;
  creatorNotes?: string;
  tags?: string[];
}

export interface ForgeLintWarning {
  severity: 'error' | 'warn';
  code: string;
  entryComment?: string;
  message: string;
}

export interface ForgeProposal {
  id: string;
  projectId: string;
  targetType: 'lorebook' | 'card';
  targetId: string;
  targetName: string;
  summary: string;
  status: 'pending' | 'applied' | 'rejected';
  lorebookEntries?: LorebookEntry[];
  cardDraft?: ForgeCardDraft;
  lintWarnings: ForgeLintWarning[];
  backupPath?: string;
  createdAt: string;
  appliedAt?: string;
}

function safeSlug(raw: string): string {
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5]/g, '_');
  return cleaned || `proj_${crypto.randomBytes(3).toString('hex')}`;
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf-8');
  renameWithRetry(tmp, filePath);
}

function readJsonSafe<T>(filePath: string): T | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf-8')) as T;
  } catch {
    return null;
  }
}

const LAYER_DEFAULTS: Record<
  ForgeEntryLayer,
  {
    prefix: string;
    position: LorebookEntry['position'];
    depth: number;
    baseOrder: number;
    defaultConstant: boolean;
    defaultEnabled: boolean;
  }
> = {
  character: {
    prefix: '【角色】',
    position: 'before_char',
    depth: 4,
    baseOrder: 2,
    defaultConstant: false,
    defaultEnabled: true,
  },
  world_canon: {
    prefix: '【设定】',
    position: 'after_char',
    depth: 4,
    baseOrder: 20,
    defaultConstant: false,
    defaultEnabled: true,
  },
  timeline: {
    prefix: '【时间线】',
    position: 'in_chat',
    depth: 999,
    baseOrder: 300,
    defaultConstant: true,
    defaultEnabled: true,
  },
  divergence: {
    prefix: '【变动切面】',
    position: 'in_chat',
    depth: 4,
    baseOrder: 500,
    defaultConstant: true,
    defaultEnabled: true,
  },
  style_voice: {
    prefix: '【文风主旨】',
    position: 'in_chat',
    depth: 2,
    baseOrder: 520,
    defaultConstant: true,
    defaultEnabled: true,
  },
  arc_optional: {
    prefix: '【阶段档案】',
    position: 'in_chat',
    depth: 2,
    baseOrder: 550,
    defaultConstant: false,
    defaultEnabled: false,
  },
};

/**
 * Compiles high-level Forge draft entries into standards-compliant SillyTavern LorebookEntry objects
 * following the 6-tier position/depth/order layout.
 */
export function compileForgeLorebookEntries(drafts: ForgeLorebookDraftEntry[]): LorebookEntry[] {
  const layerCounters: Record<ForgeEntryLayer, number> = {
    character: 0,
    world_canon: 0,
    timeline: 0,
    divergence: 0,
    style_voice: 0,
    arc_optional: 0,
  };

  return drafts.map((d, idx) => {
    const spec = LAYER_DEFAULTS[d.layer];
    const seq = layerCounters[d.layer]++;
    const comment = d.comment.startsWith('【') ? d.comment : `${spec.prefix}${d.comment}`;
    const constant = d.constant ?? spec.defaultConstant;
    const enabled = d.enabled ?? spec.defaultEnabled;
    const keys = (d.keys ?? []).map((k) => k.trim()).filter(Boolean);
    const secondaryKeys = (d.secondaryKeys ?? []).map((k) => k.trim()).filter(Boolean);

    return {
      uid: String(idx + 1),
      keys,
      secondaryKeys,
      comment,
      content: d.content.trim(),
      constant,
      selective: !constant,
      selectiveLogic: 0,
      order: d.order ?? spec.baseOrder + seq,
      position: spec.position,
      depth: d.depth ?? spec.depth,
      role: 'system',
      enabled,
      caseSensitive: false,
      matchWholeWords: false,
      excludeRecursion: false,
      preventRecursion: false,
      delayUntilRecursion: false,
    };
  });
}

/**
 * Lints compiled lorebook entries for common production pitfalls:
 * - Selective entries with empty trigger keys
 * - Duplicate exact key-sets across different entries (copy-paste key collisions)
 * - Oversized single entry (>4500 chars) or excessive constant token footprint (>18000 chars)
 */
export function lintForgeLorebookEntries(entries: LorebookEntry[]): ForgeLintWarning[] {
  const warnings: ForgeLintWarning[] = [];
  const keySignatureMap = new Map<string, string>();
  let totalConstantChars = 0;

  for (const e of entries) {
    if (!e.content.trim()) {
      warnings.push({
        severity: 'error',
        code: 'EMPTY_CONTENT',
        entryComment: e.comment,
        message: `词条「${e.comment}」内容为空。`,
      });
    }
    if (e.enabled && !e.constant && e.keys.length === 0) {
      warnings.push({
        severity: 'error',
        code: 'MISSING_TRIGGER_KEYS',
        entryComment: e.comment,
        message: `绿灯词条「${e.comment}」未配置触发关键词（keys），永远不会被触发。`,
      });
    }
    if (e.keys.length > 0) {
      const sig = [...e.keys].map((k) => k.toLowerCase()).sort().join('|');
      const prev = keySignatureMap.get(sig);
      if (prev) {
        warnings.push({
          severity: 'warn',
          code: 'DUPLICATE_KEY_SET',
          entryComment: e.comment,
          message: `词条「${e.comment}」与「${prev}」的触发词集合完全相同，请检查是否误复制了关键词。`,
        });
      } else {
        keySignatureMap.set(sig, e.comment);
      }
    }
    if (e.content.length > 4500) {
      warnings.push({
        severity: 'warn',
        code: 'ENTRY_TOO_LARGE',
        entryComment: e.comment,
        message: `词条「${e.comment}」长达 ${e.content.length} 字，建议拆分为更细粒度的绿灯词条以节省上下文。`,
      });
    }
    if (e.enabled && e.constant) {
      totalConstantChars += e.content.length;
    }
  }

  if (totalConstantChars > 18000) {
    warnings.push({
      severity: 'warn',
      code: 'CONSTANT_BUDGET_HIGH',
      message: `常驻词条总字数达 ${totalConstantChars} 字（建议控制在 18,000 字以内），可将次要设定改为绿灯按需触发。`,
    });
  }

  return warnings;
}

export class ForgeStore {
  readonly forgeRoot: string;

  constructor(dataDir: string) {
    this.forgeRoot = path.join(dataDir, 'forge');
    fs.mkdirSync(this.forgeRoot, { recursive: true });
  }

  private projectDir(projectId: string): string {
    return path.join(this.forgeRoot, safeSlug(projectId));
  }

  initProject(params: {
    id?: string;
    title: string;
    mediaType?: ForgeMediaType;
    eraAndHistory?: string;
    themeAndTone?: string;
    sourceNotes?: string;
  }): ForgeProjectMeta {
    const id = safeSlug(params.id || params.title);
    const dir = this.projectDir(id);
    const metaPath = path.join(dir, 'project.json');
    const existing = readJsonSafe<ForgeProjectMeta>(metaPath);
    const now = new Date().toISOString();

    const meta: ForgeProjectMeta = {
      id,
      title: params.title.trim(),
      mediaType: params.mediaType ?? existing?.mediaType ?? 'novel',
      eraAndHistory: params.eraAndHistory?.trim() ?? existing?.eraAndHistory ?? '',
      themeAndTone: params.themeAndTone?.trim() ?? existing?.themeAndTone ?? '',
      sourceNotes: params.sourceNotes?.trim() ?? existing?.sourceNotes,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };

    for (const sub of ['artifacts', 'proposals', 'backups']) {
      fs.mkdirSync(path.join(dir, sub), { recursive: true });
    }
    writeJsonAtomic(metaPath, meta);
    return meta;
  }

  getProject(projectId: string): {
    meta: ForgeProjectMeta;
    artifacts: ForgeArtifactRecord[];
    proposals: ForgeProposal[];
  } | null {
    const dir = this.projectDir(projectId);
    const meta = readJsonSafe<ForgeProjectMeta>(path.join(dir, 'project.json'));
    if (!meta) return null;

    const readDirJson = <T>(sub: string): T[] => {
      const p = path.join(dir, sub);
      if (!fs.existsSync(p)) return [];
      return fs
        .readdirSync(p)
        .filter((f) => f.endsWith('.json'))
        .map((f) => readJsonSafe<T>(path.join(p, f)))
        .filter((x): x is T => Boolean(x));
    };

    return {
      meta,
      artifacts: readDirJson<ForgeArtifactRecord>('artifacts'),
      proposals: readDirJson<ForgeProposal>('proposals'),
    };
  }

  listProjects(): ForgeProjectMeta[] {
    if (!fs.existsSync(this.forgeRoot)) return [];
    const results: ForgeProjectMeta[] = [];
    for (const entry of fs.readdirSync(this.forgeRoot)) {
      const meta = readJsonSafe<ForgeProjectMeta>(path.join(this.forgeRoot, entry, 'project.json'));
      if (meta) results.push(meta);
    }
    return results.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  saveArtifact(
    projectId: string,
    params: {
      id?: string;
      kind: ForgeArtifactKind;
      title: string;
      content: string;
      sourceRefs?: string[];
    },
  ): ForgeArtifactRecord {
    const dir = this.projectDir(projectId);
    const id = safeSlug(params.id || `${params.kind}_${params.title}`);
    const record: ForgeArtifactRecord = {
      id,
      kind: params.kind,
      title: params.title.trim(),
      content: params.content.trim(),
      sourceRefs: (params.sourceRefs ?? []).map((s) => s.trim()).filter(Boolean),
      updatedAt: new Date().toISOString(),
    };
    writeJsonAtomic(path.join(dir, 'artifacts', `${id}.json`), record);
    return record;
  }

  stageLorebookProposal(params: {
    projectId: string;
    targetId?: string;
    targetName: string;
    summary: string;
    entries: ForgeLorebookDraftEntry[];
  }): ForgeProposal {
    const compiled = compileForgeLorebookEntries(params.entries);
    const lintWarnings = lintForgeLorebookEntries(compiled);
    const id = `prop_lb_${crypto.randomBytes(4).toString('hex')}`;
    const targetId = safeSlug(params.targetId || params.targetName);
    const proposal: ForgeProposal = {
      id,
      projectId: safeSlug(params.projectId),
      targetType: 'lorebook',
      targetId,
      targetName: params.targetName.trim(),
      summary: params.summary.trim(),
      status: 'pending',
      lorebookEntries: compiled,
      lintWarnings,
      createdAt: new Date().toISOString(),
    };
    writeJsonAtomic(path.join(this.projectDir(params.projectId), 'proposals', `${id}.json`), proposal);
    return proposal;
  }

  stageCardProposal(params: {
    projectId: string;
    summary: string;
    card: ForgeCardDraft;
  }): ForgeProposal {
    const id = `prop_card_${crypto.randomBytes(4).toString('hex')}`;
    const targetId = safeSlug(params.card.id || params.card.name);
    const lintWarnings: ForgeLintWarning[] = [];
    if (!params.card.description.trim()) {
      lintWarnings.push({ severity: 'warn', code: 'EMPTY_DESCRIPTION', message: '角色描述（description）为空。' });
    }
    if (!params.card.firstMessage.trim()) {
      lintWarnings.push({ severity: 'warn', code: 'EMPTY_FIRST_MESSAGE', message: '未提供开场白（firstMessage）。' });
    }
    const proposal: ForgeProposal = {
      id,
      projectId: safeSlug(params.projectId),
      targetType: 'card',
      targetId,
      targetName: params.card.name.trim(),
      summary: params.summary.trim(),
      status: 'pending',
      cardDraft: { ...params.card, id: targetId },
      lintWarnings,
      createdAt: new Date().toISOString(),
    };
    writeJsonAtomic(path.join(this.projectDir(params.projectId), 'proposals', `${id}.json`), proposal);
    return proposal;
  }

  getProposal(projectId: string, proposalId: string): ForgeProposal | null {
    return readJsonSafe<ForgeProposal>(
      path.join(this.projectDir(projectId), 'proposals', `${safeSlug(proposalId)}.json`),
    );
  }

  saveProposal(proposal: ForgeProposal): void {
    writeJsonAtomic(
      path.join(this.projectDir(proposal.projectId), 'proposals', `${safeSlug(proposal.id)}.json`),
      proposal,
    );
  }

  saveBackup(projectId: string, targetType: 'lorebook' | 'card', targetId: string, payload: Lorebook | CharacterCard): string {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupPath = path.join(
      this.projectDir(projectId),
      'backups',
      `${targetType}_${safeSlug(targetId)}_${stamp}.json`,
    );
    writeJsonAtomic(backupPath, payload);
    return backupPath;
  }
}
