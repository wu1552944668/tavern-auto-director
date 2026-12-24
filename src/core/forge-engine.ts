import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  CharacterCard,
  ForgeCardFieldPatch,
  ForgeLorebookPatchOp,
  Lorebook,
  LorebookEntry,
} from './types.js';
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
  matchedTokens?: string[];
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

const AI_CLICHE_WORDS = [
  '似乎',
  '仿佛',
  '宛如',
  '心湖',
  '泛起涟漪',
  '像只受惊的小兽',
  '像小兽',
  '嘴角勾起',
  '嘴角上扬',
  '扇形统计图',
  '三分凉薄',
  '眼里闪过一丝',
  '指尖泛白',
  '带着一丝不易察觉',
  '空气仿佛凝固',
  '某种莫名的',
];

const NOISY_GENERIC_TRIGGER_KEYS = new Set([
  '我',
  '你',
  '他',
  '她',
  '它',
  '的',
  '了',
  '是',
  '在',
  '今天',
  '明天',
  '现在',
  '房间',
  '学校',
  '教室',
  '家里',
  '街道',
  '时间',
  '自己',
  '少女',
  '少年',
  '男人',
  '女人',
  '声音',
  '目光',
  '眼神',
  '身体',
  '日常',
]);

export function scanAiClicheTokens(text: string): string[] {
  if (!text) return [];
  const hits: string[] = [];
  for (const w of AI_CLICHE_WORDS) {
    let idx = text.indexOf(w);
    let count = 0;
    while (idx !== -1) {
      count += 1;
      idx = text.indexOf(w, idx + w.length);
    }
    if (count > 0) {
      hits.push(count > 1 ? `${w}×${count}` : w);
    }
  }
  return hits;
}

export function scanNoisyTriggerKeys(keys: string[]): string[] {
  const noisy: string[] = [];
  for (const raw of keys) {
    const k = raw.trim();
    if (!k) continue;
    if (NOISY_GENERIC_TRIGGER_KEYS.has(k.toLowerCase()) || [...k].length === 1) {
      noisy.push(k);
    }
  }
  return noisy;
}

/**
 * Lints compiled lorebook entries for common production pitfalls:
 * - Selective entries with empty trigger keys
 * - Noisy single-char or everyday generic green-light trigger keys
 * - AI-slop cliché hedging & mechanical micro-expression phrases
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
    if (e.enabled && !e.constant && e.keys.length > 0) {
      const noisy = scanNoisyTriggerKeys(e.keys);
      if (noisy.length > 0) {
        warnings.push({
          severity: 'warn',
          code: 'NOISY_TRIGGER_KEY',
          entryComment: e.comment,
          matchedTokens: noisy,
          message: `绿灯词条「${e.comment}」包含高频噪音/单字触发词（${noisy.join('、')}），极易每轮误触发浪费上下文。`,
        });
      }
    }
    const cliches = scanAiClicheTokens(e.content);
    if (cliches.length > 0) {
      warnings.push({
        severity: 'warn',
        code: 'AI_SLOP_CLICHE',
        entryComment: e.comment,
        matchedTokens: cliches,
        message: `词条「${e.comment}」检出 AI 八股/模糊高频词（${cliches.join('、')}），建议改为具象白描与确定值。`,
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

/**
 * Lints an incremental staged patch (`lorebookOps` and/or `cardPatch`) right before side-pane review,
 * highlighting AI clichés and noisy green-light trigger keys directly on the modified fields/entries.
 */
export function lintForgeStagedPatch(params: {
  lorebookOps?: ForgeLorebookPatchOp[];
  cardPatch?: ForgeCardFieldPatch;
}): ForgeLintWarning[] {
  const warnings: ForgeLintWarning[] = [];
  for (const op of params.lorebookOps ?? []) {
    if (op.op === 'delete' || op.op === 'toggle') continue;
    const label = op.comment || op.uid || '未命名词条';
    if (op.op === 'add' && !op.constant && (!op.keys || op.keys.filter((k) => k.trim()).length === 0)) {
      warnings.push({
        severity: 'error',
        code: 'MISSING_TRIGGER_KEYS',
        entryComment: label,
        message: `新增绿灯词条「${label}」未设置触发词（keys）。`,
      });
    }
    if (!op.constant && op.keys && op.keys.length > 0) {
      const noisy = scanNoisyTriggerKeys(op.keys);
      if (noisy.length > 0) {
        warnings.push({
          severity: 'warn',
          code: 'NOISY_TRIGGER_KEY',
          entryComment: label,
          matchedTokens: noisy,
          message: `词条「${label}」含高危噪音触发词：${noisy.join('、')}`,
        });
      }
    }
    if (typeof op.content === 'string' && op.content.trim()) {
      const cliches = scanAiClicheTokens(op.content);
      if (cliches.length > 0) {
        warnings.push({
          severity: 'warn',
          code: 'AI_SLOP_CLICHE',
          entryComment: label,
          matchedTokens: cliches,
          message: `词条「${label}」检出八股/模糊词：${cliches.join('、')}`,
        });
      }
      if (op.content.length > 4500) {
        warnings.push({
          severity: 'warn',
          code: 'ENTRY_TOO_LARGE',
          entryComment: label,
          message: `词条「${label}」长达 ${op.content.length} 字（建议 ≤4500 字）。`,
        });
      }
    }
  }
  const cp = params.cardPatch;
  if (cp) {
    const fieldPairs: Array<[string, string | undefined]> = [
      ['Description', cp.description],
      ['Personality', cp.personality],
      ['Scenario', cp.scenario],
      ['开场白 #0', cp.firstMessage],
    ];
    for (const g of cp.greetingOps ?? []) {
      if ((g.op === 'add' || g.op === 'update') && g.content) {
        fieldPairs.push([`多开场白 (${g.op}${g.index !== undefined ? ` #${g.index}` : ''})`, g.content]);
      }
    }
    for (const [fieldName, text] of fieldPairs) {
      if (!text) continue;
      const cliches = scanAiClicheTokens(text);
      if (cliches.length > 0) {
        warnings.push({
          severity: 'warn',
          code: 'AI_SLOP_CLICHE',
          entryComment: fieldName,
          matchedTokens: cliches,
          message: `${fieldName} 检出八股/模糊词：${cliches.join('、')}`,
        });
      }
    }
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

export interface LorebookSimulationHit {
  uid: string;
  comment: string;
  chars: number;
  constant: boolean;
  isDynamicScript?: boolean;
  matchedKey?: string;
  viaRecursion?: boolean;
}

export interface LorebookSimulationResult {
  totalEntries: number;
  enabledEntries: number;
  constantEntries: LorebookSimulationHit[];
  dynamicScriptEntries: LorebookSimulationHit[];
  triggeredEntries: LorebookSimulationHit[];
  constantChars: number;
  staticConstantChars: number;
  dynamicScriptSourceChars: number;
  triggeredChars: number;
  totalInjectedChars: number;
  recursionHits: number;
  warnings: string[];
}

function isDynamicEjsEntry(content: string): boolean {
  return content.includes('@@preprocessing') || /<%[\s\S]*?%>/.test(content);
}

/**
 * Simulates real SillyTavern keyword + constant + optional recursion triggering on a sample dialogue/opening
 * so authors can measure exact per-turn injection budget before shipping a worldbook.
 * Separates EJS/preprocessing dynamic scripts from plain-text constant entries so raw script source never causes false budget alarms.
 */
export function simulateLorebookTrigger(
  entries: LorebookEntry[],
  sampleText: string,
  options?: { allowRecursion?: boolean; maxRecursionDepth?: number },
): LorebookSimulationResult {
  const enabled = entries.filter((e) => e.enabled !== false);
  const constantEntries: LorebookSimulationHit[] = [];
  const dynamicScriptEntries: LorebookSimulationHit[] = [];
  const triggeredEntries: LorebookSimulationHit[] = [];
  const activatedUids = new Set<string>();

  for (const e of enabled) {
    if (e.constant) {
      activatedUids.add(String(e.uid));
      const content = e.content || '';
      const isDyn = isDynamicEjsEntry(content);
      const hit: LorebookSimulationHit = {
        uid: String(e.uid),
        comment: e.comment || '(无备注)',
        chars: content.length,
        constant: true,
        ...(isDyn ? { isDynamicScript: true } : {}),
      };
      constantEntries.push(hit);
      if (isDyn) dynamicScriptEntries.push(hit);
    }
  }

  const findMatch = (entry: LorebookEntry, haystackLower: string): string | null => {
    const keys = (entry.keys ?? []).map((k) => k.trim()).filter(Boolean);
    if (keys.length === 0) return null;
    const primaryHit = keys.find((k) => haystackLower.includes(k.toLowerCase()));
    if (!primaryHit) return null;
    const secKeys = (entry.secondaryKeys ?? []).map((k) => k.trim()).filter(Boolean);
    if (entry.selective && secKeys.length > 0) {
      const secHit = secKeys.find((k) => haystackLower.includes(k.toLowerCase()));
      if (!secHit) return null;
      return `${primaryHit} + ${secHit}`;
    }
    return primaryHit;
  };

  let scanBuffer = sampleText || '';
  const allowRecursion = options?.allowRecursion === true;
  const maxSteps = allowRecursion ? Math.min(options?.maxRecursionDepth ?? 2, 4) : 1;
  let recursionHits = 0;

  for (let step = 0; step < maxSteps; step++) {
    const lower = scanBuffer.toLowerCase();
    const newlyAdded: string[] = [];
    for (const e of enabled) {
      const uid = String(e.uid);
      if (activatedUids.has(uid)) continue;
      const hit = findMatch(e, lower);
      if (hit) {
        activatedUids.add(uid);
        const viaRecursion = step > 0;
        if (viaRecursion) recursionHits++;
        triggeredEntries.push({
          uid,
          comment: e.comment || '(无备注)',
          chars: (e.content || '').length,
          constant: false,
          matchedKey: hit,
          viaRecursion,
        });
        newlyAdded.push(e.content || '');
      }
    }
    if (!allowRecursion || newlyAdded.length === 0) break;
    scanBuffer = newlyAdded.join('\n');
  }

  const constantChars = constantEntries.reduce((s, x) => s + x.chars, 0);
  const dynamicScriptSourceChars = dynamicScriptEntries.reduce((s, x) => s + x.chars, 0);
  const staticConstantChars = constantChars - dynamicScriptSourceChars;
  const triggeredChars = triggeredEntries.reduce((s, x) => s + x.chars, 0);
  const totalInjectedChars = staticConstantChars + triggeredChars;
  const warnings: string[] = [];
  if (staticConstantChars > 10000) {
    warnings.push(
      `纯文本常驻蓝灯字数偏高（${staticConstantChars} 字 > 建议上限 10,000 字），建议将部分角色/设定改为绿灯按需触发。`,
    );
  }
  if (totalInjectedChars > 30000) {
    warnings.push(`本句实测纯文本总注入达 ${totalInjectedChars} 字（> 30,000 字），请排查是否存在过宽泛的高频触发词。`);
  }
  if (recursionHits > 3) {
    warnings.push(`检测到 ${recursionHits} 条递归连锁触发，建议默认开启 preventRecursion 防止上下文膨胀。`);
  }

  return {
    totalEntries: entries.length,
    enabledEntries: enabled.length,
    constantEntries,
    dynamicScriptEntries,
    triggeredEntries,
    constantChars,
    staticConstantChars,
    dynamicScriptSourceChars,
    triggeredChars,
    totalInjectedChars,
    recursionHits,
    warnings,
  };
}

/**
 * Applies incremental add/update/delete/toggle operations to a lorebook's entries array.
 */
export function applyLorebookPatchOps(
  entries: LorebookEntry[],
  ops: ForgeLorebookPatchOp[],
): { entries: LorebookEntry[]; appliedCount: number } {
  const next = entries.map((e) => ({ ...e, keys: [...(e.keys ?? [])] }));
  let appliedCount = 0;

  const findIdx = (op: ForgeLorebookPatchOp): number => {
    if (op.uid !== undefined && op.uid !== '') {
      const byUid = next.findIndex((e) => String(e.uid) === String(op.uid));
      if (byUid >= 0) return byUid;
    }
    if (op.comment) {
      return next.findIndex((e) => (e.comment || '').trim() === op.comment!.trim());
    }
    return -1;
  };

  for (const op of ops) {
    if (op.op === 'add') {
      const maxUid = next.reduce((m, e) => {
        const n = Number(e.uid);
        return Number.isFinite(n) && n > m ? n : m;
      }, 0);
      next.push({
        uid: op.uid || String(maxUid + 1),
        comment: op.comment || '新词条',
        content: op.content || '',
        keys: op.keys ?? [],
        secondaryKeys: op.secondaryKeys ?? [],
        selective: Boolean(op.secondaryKeys && op.secondaryKeys.length > 0),
        selectiveLogic: 0,
        constant: Boolean(op.constant),
        enabled: op.enabled !== false,
        position: op.position || 'after_char',
        ...(op.position === 'in_chat' ? { depth: op.depth ?? 4 } : {}),
        order: op.order ?? 100,
      });
      appliedCount++;
    } else if (op.op === 'update') {
      const idx = findIdx(op);
      if (idx >= 0) {
        const cur = next[idx];
        next[idx] = {
          ...cur,
          ...(op.comment !== undefined ? { comment: op.comment } : {}),
          ...(op.content !== undefined ? { content: op.content } : {}),
          ...(op.keys !== undefined ? { keys: op.keys } : {}),
          ...(op.secondaryKeys !== undefined ? { secondaryKeys: op.secondaryKeys } : {}),
          ...(op.constant !== undefined ? { constant: op.constant } : {}),
          ...(op.enabled !== undefined ? { enabled: op.enabled } : {}),
          ...(op.position !== undefined ? { position: op.position } : {}),
          ...(op.depth !== undefined ? { depth: op.depth } : {}),
          ...(op.order !== undefined ? { order: op.order } : {}),
        };
        appliedCount++;
      }
    } else if (op.op === 'toggle') {
      const idx = findIdx(op);
      if (idx >= 0) {
        next[idx] = {
          ...next[idx],
          enabled: op.enabled !== undefined ? op.enabled : next[idx].enabled === false,
        };
        appliedCount++;
      }
    } else if (op.op === 'delete') {
      const idx = findIdx(op);
      if (idx >= 0) {
        next.splice(idx, 1);
        appliedCount++;
      }
    }
  }

  return { entries: next, appliedCount };
}

/**
 * Applies targeted field edits and incremental alternate-greeting patches to a CharacterCard.
 */
export function applyCardFieldPatch(
  card: CharacterCard,
  patch: ForgeCardFieldPatch,
): CharacterCard {
  const next: CharacterCard = {
    ...card,
    alternateGreetings: [...(card.alternateGreetings ?? [])],
  };
  if (patch.name !== undefined) next.name = patch.name;
  if (patch.description !== undefined) next.description = patch.description;
  if (patch.personality !== undefined) next.personality = patch.personality;
  if (patch.scenario !== undefined) next.scenario = patch.scenario;
  if (patch.firstMessage !== undefined) next.firstMessage = patch.firstMessage;
  if (patch.systemPrompt !== undefined) next.systemPrompt = patch.systemPrompt;
  if (patch.postHistoryInstructions !== undefined) {
    next.postHistoryInstructions = patch.postHistoryInstructions;
  }
  if (patch.greetingOps && patch.greetingOps.length > 0) {
    const alts = [...(next.alternateGreetings ?? [])];
    for (const gop of patch.greetingOps) {
      if (gop.op === 'add' && typeof gop.content === 'string') {
        alts.push(gop.content);
      } else if (gop.op === 'update' && typeof gop.index === 'number' && typeof gop.content === 'string') {
        if (gop.index === 0) {
          next.firstMessage = gop.content;
        } else {
          const altIdx = gop.index - 1;
          if (altIdx >= 0 && altIdx < alts.length) alts[altIdx] = gop.content;
        }
      } else if (gop.op === 'delete' && typeof gop.index === 'number') {
        const altIdx = gop.index - 1;
        if (altIdx >= 0 && altIdx < alts.length) alts.splice(altIdx, 1);
      }
    }
    next.alternateGreetings = alts;
  }
  if (patch.regexOps && patch.regexOps.length > 0) {
    const scripts = [...(next.regexScripts ?? [])];
    for (const rop of patch.regexOps) {
      if (rop.op === 'add' && rop.findRegex) {
        scripts.push({
          scriptName: rop.scriptName || '状态栏美化脚本',
          findRegex: rop.findRegex,
          replaceString: rop.replaceString ?? '',
          disabled: rop.disabled ?? false,
          markdownOnly: rop.markdownOnly ?? true,
          promptOnly: rop.promptOnly ?? false,
          placement: [2],
        });
      } else if (rop.op === 'update' && typeof rop.index === 'number' && scripts[rop.index]) {
        const cur = scripts[rop.index];
        scripts[rop.index] = {
          ...cur,
          ...(rop.scriptName !== undefined ? { scriptName: rop.scriptName } : {}),
          ...(rop.findRegex !== undefined ? { findRegex: rop.findRegex } : {}),
          ...(rop.replaceString !== undefined ? { replaceString: rop.replaceString } : {}),
          ...(rop.disabled !== undefined ? { disabled: rop.disabled } : {}),
          ...(rop.markdownOnly !== undefined ? { markdownOnly: rop.markdownOnly } : {}),
          ...(rop.promptOnly !== undefined ? { promptOnly: rop.promptOnly } : {}),
        };
      } else if (rop.op === 'delete' && typeof rop.index === 'number') {
        if (rop.index >= 0 && rop.index < scripts.length) scripts.splice(rop.index, 1);
      }
    }
    next.regexScripts = scripts;
  }
  return next;
}

export interface ForgeReferenceFile {
  path: string;
  name: string;
  size: number;
  source: string;
  kind: 'lorebook' | 'preset' | 'card' | 'json';
}

/**
 * Scans local reference directories (pluginData/forge/references & workspace antigravity-card/)
 * for SillyTavern reference lorebooks, presets, and card templates (metadata only).
 */
export function listForgeReferenceFiles(roots: Array<{ dir: string; source: string }>): ForgeReferenceFile[] {
  const found: ForgeReferenceFile[] = [];
  const seen = new Set<string>();

  const walk = (dir: string, source: string, depth: number) => {
    if (depth > 2 || !fs.existsSync(dir)) return;
    let items: fs.Dirent[] = [];
    try {
      items = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const item of items) {
      const full = path.join(dir, item.name);
      if (item.isDirectory()) {
        walk(full, source, depth + 1);
      } else if (item.isFile() && /\.json$/i.test(item.name)) {
        const norm = path.resolve(full);
        if (seen.has(norm)) continue;
        seen.add(norm);
        try {
          const stat = fs.statSync(norm);
          const lower = item.name.toLowerCase();
          const kind: ForgeReferenceFile['kind'] =
            lower.includes('预设') || lower.includes('preset')
              ? 'preset'
              : lower.includes('世界书') || lower.includes('worldbook')
                ? 'lorebook'
                : lower.includes('助手') || lower.includes('card')
                  ? 'card'
                  : 'json';
          found.push({ path: norm, name: item.name, size: stat.size, source, kind });
        } catch {
          // ignore unreadable
        }
      }
    }
  };

  for (const r of roots) {
    walk(r.dir, r.source, 0);
  }
  return found.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
}

/**
 * Builds a complete directory index + representative preview of a local reference JSON file
 * for the isolated world-forge subagent. Always lists ALL entry titles/uids/keys/lengths so no
 * trailing entries are ever hidden; the subagent can call `forge_read_entries` to deep-read any uid.
 */
export function buildForgeReferenceDigest(filePath: string, maxChars = 14000): string {
  try {
    if (!fs.existsSync(filePath)) return '';
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as Record<string, unknown>;
    const name = path.basename(filePath);
    const lines: string[] = [
      `### 参考资料：${name}`,
      `（完整路径 referencePath="${filePath}"；如需精读任意条目原文请调用 \`forge_read_entries(source="reference", referencePath="${filePath}", uids=[...])\`）`,
    ];
    // Lorebook format
    if (raw.entries && typeof raw.entries === 'object') {
      const list = Array.isArray(raw.entries)
        ? (raw.entries as Array<Record<string, unknown>>)
        : (Object.values(raw.entries as Record<string, Record<string, unknown>>) ?? []);
      lines.push(`#### 完整目录索引（共 ${list.length} 条，全部列出）`);
      for (let i = 0; i < list.length; i++) {
        const e = list[i];
        const uid = String(e.uid ?? i);
        const comment = String(e.comment ?? e.name ?? '(无备注)');
        const keys = Array.isArray(e.key) ? e.key : Array.isArray(e.keys) ? e.keys : [];
        const content = String(e.content ?? '');
        const tag = e.constant ? '常驻' : `绿灯 keys=${JSON.stringify(keys.slice(0, 4))}`;
        const dynTag = isDynamicEjsEntry(content) ? ' [EJS脚本]' : '';
        lines.push(`- [uid=${uid}] ${comment} | ${tag}${dynTag} | ${content.length}字`);
      }
      // Append brief previews if space remains
      const previewBudget = Math.max(0, maxChars - lines.join('\n').length - 200);
      if (previewBudget > 500) {
        lines.push(`#### 代表条目节选（完整原文请按 uid 调用 forge_read_entries）`);
        let used = 0;
        for (let i = 0; i < Math.min(list.length, 8); i++) {
          const e = list[i];
          const snippet = `- [uid=${String(e.uid ?? i)}] ${String(e.comment ?? e.name ?? '')}: ${String(e.content ?? '').slice(0, 260)}`;
          if (used + snippet.length > previewBudget) break;
          lines.push(snippet);
          used += snippet.length;
        }
      }
      return lines.join('\n').slice(0, maxChars);
    }
    // Preset format
    if (Array.isArray(raw.prompts)) {
      const prompts = (raw.prompts as Array<Record<string, unknown>>).filter(
        (p) => typeof p.content === 'string' && p.content.trim().length > 30,
      );
      lines.push(`（写卡预设，共 ${prompts.length} 条模块，全部目录如下）`);
      for (const p of prompts) {
        const id = String(p.identifier ?? '');
        const title = String(p.name ?? id);
        lines.push(`- [uid=${id}] ${title} (${String(p.content).length}字)`);
      }
      return lines.join('\n').slice(0, maxChars);
    }
    // Character Card V2/V3 format
    const cardData = (raw.data && typeof raw.data === 'object' ? raw.data : raw) as Record<string, unknown>;
    if (typeof cardData.name === 'string') {
      lines.push(`（角色卡/助手卡：${cardData.name}）`);
      if (typeof cardData.description === 'string') {
        lines.push(`Description: ${cardData.description.slice(0, 1200)}`);
      }
      const book = cardData.character_book as { entries?: Array<Record<string, unknown>> } | undefined;
      if (book && Array.isArray(book.entries)) {
        lines.push(`内嵌世界书完整目录（共 ${book.entries.length} 条）：`);
        for (let i = 0; i < book.entries.length; i++) {
          const e = book.entries[i];
          const content = String(e.content ?? '');
          lines.push(`- [uid=${String(e.id ?? e.uid ?? i)}] ${String(e.comment ?? e.name ?? '')} (${content.length}字)`);
        }
      }
      return lines.join('\n').slice(0, maxChars);
    }
    return JSON.stringify(raw).slice(0, maxChars);
  } catch {
    return '';
  }
}

export interface ForgeReadableEntry {
  uid: string;
  comment: string;
  keys: string[];
  constant: boolean;
  enabled: boolean;
  isDynamicScript: boolean;
  content: string;
}

/**
 * Loads normalized entries from a local reference JSON file (lorebook, preset, or card embedded book)
 * for on-demand deep reading via `forge_read_entries`.
 */
export function loadReferenceEntries(filePath: string): ForgeReadableEntry[] {
  if (!fs.existsSync(filePath)) return [];
  const raw = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as Record<string, unknown>;
  if (raw.entries && typeof raw.entries === 'object') {
    const list = Array.isArray(raw.entries)
      ? (raw.entries as Array<Record<string, unknown>>)
      : (Object.values(raw.entries as Record<string, Record<string, unknown>>) ?? []);
    return list.map((e, i) => {
      const content = String(e.content ?? '');
      const keys = Array.isArray(e.key)
        ? e.key.map(String)
        : Array.isArray(e.keys)
          ? e.keys.map(String)
          : [];
      return {
        uid: String(e.uid ?? i),
        comment: String(e.comment ?? e.name ?? '(无备注)'),
        keys,
        constant: Boolean(e.constant),
        enabled: e.disable !== true && e.enabled !== false,
        isDynamicScript: isDynamicEjsEntry(content),
        content,
      };
    });
  }
  if (Array.isArray(raw.prompts)) {
    return (raw.prompts as Array<Record<string, unknown>>)
      .filter((p) => typeof p.content === 'string' && p.content.trim().length > 0)
      .map((p, i) => {
        const content = String(p.content ?? '');
        return {
          uid: String(p.identifier ?? i),
          comment: String(p.name ?? p.identifier ?? `prompt_${i}`),
          keys: [],
          constant: Boolean(p.enabled),
          enabled: p.enabled !== false,
          isDynamicScript: isDynamicEjsEntry(content),
          content,
        };
      });
  }
  const cardData = (raw.data && typeof raw.data === 'object' ? raw.data : raw) as Record<string, unknown>;
  const book = cardData.character_book as { entries?: Array<Record<string, unknown>> } | undefined;
  if (book && Array.isArray(book.entries)) {
    return book.entries.map((e, i) => {
      const content = String(e.content ?? '');
      const keys = Array.isArray(e.keys)
        ? e.keys.map(String)
        : Array.isArray(e.key)
          ? e.key.map(String)
          : [];
      return {
        uid: String(e.id ?? e.uid ?? i),
        comment: String(e.comment ?? e.name ?? '(无备注)'),
        keys,
        constant: Boolean(e.constant),
        enabled: e.enabled !== false,
        isDynamicScript: isDynamicEjsEntry(content),
        content,
      };
    });
  }
  return [];
}
