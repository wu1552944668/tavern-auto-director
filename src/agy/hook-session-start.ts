import path from 'node:path';
import { isDirectMain } from './is-direct-main.js';
import { TavernStorage, resolveDataDir } from '../core/storage.js';
import {
  assembleSessionStart,
  splitIntoInjectChunks,
} from '../core/prompt-assembler.js';
import { StoryLogStore, resolveStoryKey } from '../core/story-log.js';
import { buildForgeReferenceDigest, listForgeReferenceFiles } from '../core/forge-engine.js';
import { CanonShelfStore, formatWorkStyleProfileBlock } from '../core/canon-shelf.js';
import { buildTableDatabaseLorebook } from '../core/table-db-worldbook.js';
import { resolveTableDatabaseConfig, type DispatchTicket, type Lorebook } from '../core/types.js';
import {
  buildPromotedLorebook,
  consumePendingPlotPlan,
  isPlotPlannerEffectivelyEnabled,
} from './table-db-runner.js';
import {
  computeLeaseContentKey,
  computeLeaseSignature,
  computeServedFloorsHash,
  computeStaticPromptDigest,
  constantEntryToken,
} from '../core/writer-lease.js';
import {
  computeDirectorLedgerDeliveryDigests,
  formatDirectorLedgerText,
} from '../core/story-director.js';
import { LORE_SCAN_RECENT_TURNS } from '../core/lorebook-engine.js';

export interface SessionStartInput {
  conversationId?: string;
  workspacePaths?: string[];
  transcriptPath?: string;
  artifactDirectoryPath?: string;
}

export interface HookOutput {
  injectSteps?: Array<{ systemMessage: { systemMessage: string } }>;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Assembles and injects the complete L1/L2/L3 story-writer context from a claimed
 * one-time `DispatchTicket` (invoked on story-writer's first PreInvocation).
 * Zero reads/writes to shared `sessions/default.json` when the parent window is bound.
 */
export function buildWriterTicketInjection(
  ticket: DispatchTicket,
  writerConvId: string,
  storage: TavernStorage,
  writerTranscriptPath?: string,
): HookOutput {
  const config = storage.getConfig();
  if (!config.enabled) {
    return {};
  }

  const targetConvId = ticket.conversationId || 'default';
  const nowTs = Date.now();
  try {
    const pSess = storage.getSession(targetConvId);
    const kind =
      ticket.ticketKind === 'world_forge'
        ? 'forge'
        : ticket.ticketKind === 'director_advisor'
          ? 'director'
          : ticket.ticketKind === 'chapter_rewrite'
            ? 'rewrite'
            : ticket.autoTurnMeta
              ? pSess.autoRun?.runMode === 'novel'
                ? 'novel_writer'
                : 'auto_writer'
              : 'writer';
    const label =
      ticket.taskLabel ||
      (kind === 'forge'
        ? '🧪 工坊推演中'
        : kind === 'director'
          ? '🎬 导演分析中'
          : kind === 'rewrite'
            ? '✏️ 批注重写中'
            : kind === 'novel_writer'
              ? '📖 小说写作中'
              : kind === 'auto_writer'
                ? '🎬 自动推进写作中'
                : '✍️ 写手落笔中');
    const prevStarted =
      pSess.activeTask && pSess.activeTask.phase !== 'done' && nowTs - pSess.activeTask.startedAt < 600_000
        ? pSess.activeTask.startedAt
        : ticket.dispatchedAt || nowTs;
    pSess.activeTask = {
      kind,
      phase: 'running',
      label,
      startedAt: prevStarted,
      updatedAt: nowTs,
      toolCalls: 0,
      transcriptPath: writerTranscriptPath,
      turnProgress: ticket.autoTurnMeta
        ? `${ticket.autoTurnMeta.turnIndex}/${pSess.autoRun?.plannedTurns ?? ticket.autoTurnMeta.turnIndex}轮`
        : undefined,
    };
    storage.saveSession(pSess);
  } catch {
    // Non-fatal: never block writer injection on heartbeat write
  }

  // Isolated World-Forge Console subagent ticket (zero main-window NSFW leak)
  if (ticket.ticketKind === 'world_forge' && ticket.forgeTask) {
    const task = ticket.forgeTask;
    const parentSession = storage.getSession(targetConvId);
    const writerSession = storage.getSession(writerConvId);
    writerSession.isWriterSubagent = true;
    writerSession.writerUsesMcpTool = true;
    writerSession.parentConversationId = targetConvId;
    storage.saveSession(writerSession);

    const modeDesc =
      task.mode === 'collaborate'
        ? '协作起草模式（严格按用户指示逐步累加，不私自胡乱扩写，回复末尾给出 2~3 个具体补充引导方向）'
        : task.mode === 'self_check'
          ? '一键自查去八股模式（扫描目标资产中的 AI 八股、模糊词、机械微表情、设定自相矛盾与高频噪音触发词，并直接给出修订版 stagedPatch）'
          : '精准局部修改模式（在原资产基础上精准增/改/删指定条目或字段，修改开场白时保留原文骨架做局部增删改，绝不无故推倒重写）';

    // Helper: prevent 20KB single-message truncation on massive 200+ entry worldbooks
    const formatLorebookSmart = (title: string, entries: Lorebook['entries'], queryText: string): string => {
      const totalChars = entries.reduce((sum, e) => sum + (e.content?.length ?? 0), 0);
      if (entries.length <= 16 && totalChars <= 18000) {
        return (
          `### ${title}（共 ${entries.length} 条，全量展示）\n` +
          entries
            .map(
              (e) =>
                `- [uid=${e.uid}] ${e.comment || '(无备注)'} (${e.constant ? '常驻' : `绿灯 keys=${JSON.stringify(e.keys)}`}, enabled=${e.enabled !== false}, pos=${e.position}, order=${e.order}, ${e.content.length}字):\n  ${e.content.slice(0, 2400)}`,
            )
            .join('\n')
        );
      }

      // Extract search tokens from user instruction to pull exact full text of relevant entries
      const queryLower = queryText.toLowerCase();
      const rawTokens = queryLower
        .split(/[\s,，。、；;：:！？!?()（）【】\[\]「」"'/]+/)
        .map((t) => t.trim())
        .filter((t) => t.length >= 2);

      const indexLines = entries.map(
        (e) =>
          `- [uid=${e.uid}] ${e.comment || '(无备注)'} | ${e.constant ? '常驻' : `keys=${JSON.stringify((e.keys ?? []).slice(0, 4))}`} | ${e.enabled === false ? '关' : '开'} | pos=${e.position} | order=${e.order} | ${e.content.length}字`,
      );

      const isDyn = (e: Lorebook['entries'][number]) =>
        (e.content || '').includes('@@preprocessing') || /<%[\s\S]*?%>/.test(e.content || '');

      const scored = entries
        .map((e) => {
          let score = 0;
          const cmt = (e.comment || '').toLowerCase();
          const uidStr = String(e.uid).toLowerCase();
          const keysLower = (e.keys ?? []).map((k) => k.toLowerCase());
          if (queryLower.includes(uidStr) && uidStr.length > 0) score += 10;
          if (cmt && queryLower.includes(cmt)) score += 10;
          for (const k of keysLower) {
            if (k.length >= 2 && queryLower.includes(k)) score += 6;
          }
          for (const tok of rawTokens) {
            if (cmt.includes(tok)) score += 4;
            if (keysLower.some((k) => k.includes(tok))) score += 3;
          }
          // Deprioritize huge EJS/preprocessing controllers unless explicitly matched by comment/uid
          if (isDyn(e) && !queryLower.includes(cmt) && !queryLower.includes('ejs')) {
            score = Math.floor(score * 0.25);
          }
          return { e, score };
        })
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, 10);

      const detailed =
        scored.length > 0
          ? scored.map((x) => x.e)
          : entries.filter((e) => e.constant && e.enabled !== false && !isDyn(e)).slice(0, 6);

      return [
        `### ${title}（共 ${entries.length} 条 · 总计 ${totalChars} 字 · 已自动切换为「目录索引 + 按需精读」防截断模式）`,
        `#### 目录索引`,
        indexLines.join('\n'),
        `#### 与本次需求最相关的条目原文（共 ${detailed.length} 条；如需精读任意其他条目，请调用 \`forge_read_entries\` 按 uid 列表或关键词拉取）`,
        detailed
          .map(
            (e) =>
              `- [uid=${e.uid}] ${e.comment || '(无备注)'} (${e.constant ? '常驻' : `绿灯 keys=${JSON.stringify(e.keys)}`}, ${e.content.length}字):\n${e.content.slice(0, 2400)}`,
          )
          .join('\n\n'),
      ].join('\n\n');
    };

    // STEP 1 (HIGHEST PRIORITY — ALWAYS FIRST, COMPACT, NEVER TRUNCATED):
    // Clean Forge System Frame (skip RP preset framing so structured rules/YAML stay crisp & token-efficient)
    const headerParts: string[] = [];

    headerParts.push(
      `[Forge Console Task · 纯净隔离写卡工坊任务]\n` +
        `- 工作模式：${modeDesc}\n` +
        `- 目标类型：${task.targetType} | 目标ID：${task.targetId} | 名称：${task.targetName}\n` +
        `- 归属会话 conversationId：${targetConvId}\n` +
        `- 精读工具：如需按 uid 或关键词拉取目标内嵌书/角色卡字段与开场白/外部世界书/参考书的完整原文，请直接调用 \`forge_read_entries(source="card_embedded" | "card_fields" | "lorebook" | "reference", targetId="${task.targetId}" 或 referencePath="...", uids=[...], query="...", indexOnly=true|false)\`。`,
      `## 本次用户需求（最高优先级，请严格据此执行）\n${task.instruction}`,
    );

    const recentForgeChat = (parentSession.forgeChat ?? []).slice(-6);
    if (recentForgeChat.length > 0) {
      headerParts.push(
        `## 近期侧边栏工坊对话记录\n` +
          recentForgeChat
            .map((m, idx) => {
              const isRecent = idx >= recentForgeChat.length - 2;
              const cap = isRecent ? 6000 : 1800;
              return `${m.role === 'user' ? '用户' : '工坊助手'}: ${m.content.slice(0, cap)}${m.content.length > cap ? '\n...(更早内容略)...' : ''}`;
            })
            .join('\n\n'),
      );
    }

    if (config.userPersona && config.userPersona.trim()) {
      headerParts.push(
        `## 当前用户人设（User Persona · ${config.userName || 'User'}）\n${config.userPersona.trim().slice(0, 4000)}`,
      );
    } else {
      headerParts.push(
        `## 当前用户人设（User Persona · ${config.userName || 'User'}）\n（全局 User Persona 未填写；如果用户在其他角色卡或外部世界书里写了 \`{{user}}人设\`，请用 \`forge_read_entries\` 查阅下方已导入资产库！）`,
      );
    }

    // List ALL imported tavern cards (with embedded lorebook counts) & external lorebooks so world-forge can cross-read any of them!
    const allCards = storage.listCards();
    const allExternalBooks = storage.listLorebooks();
    const assetInventoryLines: string[] = [];
    if (allCards.length > 0) {
      assetInventoryLines.push(
        `已导入角色卡（共 ${allCards.length} 张；可调用 \`forge_read_entries(source="card_embedded" | "card_fields", targetId="<cardId>", indexOnly=true 或 uids=["greeting_0"] 或 query="...")\` 跨卡查阅内嵌书与开场白/人设字段）：\n` +
          allCards
            .map(
              (c) =>
                `- ${c.name} | targetId="${c.id}" | 内嵌世界书 ${c.embeddedLorebook?.entries?.length ?? 0} 条`,
            )
            .join('\n'),
      );
    }
    if (allExternalBooks.length > 0) {
      assetInventoryLines.push(
        `已导入外部世界书（共 ${allExternalBooks.length} 本；可调用 \`forge_read_entries(source="lorebook", targetId="<lorebookId>", indexOnly=true 或 query="...")\` 查阅）：\n` +
          allExternalBooks
            .map((b) => `- ${b.name} | targetId="${b.id}" | ${b.entries.length} 条`)
            .join('\n'),
      );
    }
    if (assetInventoryLines.length > 0) {
      headerParts.push(`## 酒馆已导入资产库（支持跨卡/跨世界书精读）\n${assetInventoryLines.join('\n\n')}`);
    }

    const canonShelf = new CanonShelfStore(storage.rootDir);
    const canonSeriesList = canonShelf.listSeries();
    if (canonSeriesList.length > 0) {
      headerParts.push(
        `## 📚 原著多本书架（支持跨卷搜索、精读章节与自主沉淀提要/文风）\n` +
          `可调用 \`canon_read(seriesId="...", mode="toc"|"chapter"|"search", ...)\` 查阅原著，并调用 \`canon_save_summary(seriesId="...", ...)\` 将章节提要、考据笔记或五维【作品神髓与文风特色】持久化回书架：\n` +
          canonSeriesList
            .map(
              (s) =>
                `- 《${s.title}》 | seriesId="${s.seriesId}" | 共 ${s.volumes.length} 卷（${s.volumes.reduce((n, v) => n + v.chapterCount, 0)} 章）${s.styleProfile ? ' | 已配文风卡' : ''}`,
            )
            .join('\n'),
      );
    }

    // Always list available local reference files + mounted paths so world-forge can call forge_read_entries reliably
    const allLocalRefs = listForgeReferenceFiles([
      { dir: path.join(storage.rootDir, 'forge', 'references'), source: 'forge/references' },
      { dir: path.join(process.cwd(), 'antigravity-card'), source: 'antigravity-card' },
      { dir: path.join(process.cwd(), '写卡助手'), source: '写卡助手' },
    ]);
    const effectiveRefPaths =
      task.referencePaths && task.referencePaths.length > 0
        ? task.referencePaths
        : parentSession.forgeSelectedRefs ?? [];
    if (effectiveRefPaths.length > 0 || allLocalRefs.length > 0) {
      const refManifestLines: string[] = [];
      if (effectiveRefPaths.length > 0) {
        refManifestLines.push(
          `已勾选挂载（${effectiveRefPaths.length} 份）：\n` +
            effectiveRefPaths.map((p) => `- ${path.basename(p)} | referencePath="${p}"`).join('\n'),
        );
      }
      if (allLocalRefs.length > 0) {
        refManifestLines.push(
          `本地参考目录可用文件（共 ${allLocalRefs.length} 份，均可直接传文件名或完整路径给 \`forge_read_entries(source="reference", referencePath="...")\` 精读）：\n` +
            allLocalRefs.map((r) => `- ${r.name} (${r.source}, ${Math.round(r.size / 1024)}KB)`).join('\n'),
        );
      }
      headerParts.push(`## 本地参考资料清单\n${refManifestLines.join('\n\n')}`);
    }

    headerParts.push(
      `## 交付指令（主窗口零正文隔离）\n` +
        `1. 请调用 \`call_mcp_tool(ServerName="tavern-in-agy_tavern-in-agy", ToolName="forge_commit_reply", Arguments={ conversationId: "${targetConvId}", reply: "...", stagedPatch: { targetType: "${task.targetType}", targetId: "${task.targetId}", targetName: "${task.targetName}", summary: "...", lorebookOps?: [...], cardPatch?: {...} } })\` 将完整答复与可选增量补丁直接送达侧边栏工坊。\n` +
        `2. 如果只是讨论/五问梳理/方案建议，可省略 \`stagedPatch\`；如果产出了具体新增或修改条目/字段，务必填入 \`stagedPatch\` 供用户在侧边栏一键预览并批准落盘。\n` +
        `3. 完成后向主窗口仅回复 1 行纯中性技术回执（例如：\`🧪 工坊回复与提案已送达侧边栏\`），严禁在主窗口输出任何敏感设定或正文。`,
    );

    // STEP 2..N (AUTO-CHUNKED <= 14,000 CHARS PER STEP SO NOTHING IS EVER TRUNCATED):
    const contextBlocks: string[] = [];

    if (task.targetType === 'card' || task.targetType === 'embedded_lorebook') {
      const targetCard = storage.getCard(task.targetId);
      if (targetCard) {
        contextBlocks.push(
          `## 当前目标角色卡字段（仅隔离写手可见）\n` +
            `- Name: ${targetCard.name}\n` +
            `- Description (${targetCard.description.length}字):\n${targetCard.description.slice(0, 8000)}\n` +
            `- Personality:\n${targetCard.personality.slice(0, 2500)}\n` +
            `- Scenario:\n${targetCard.scenario.slice(0, 2500)}\n` +
            `- FirstMessage (#0, ${targetCard.firstMessage.length}字):\n${targetCard.firstMessage.slice(0, 4000)}\n` +
            `- AlternateGreetings (${(targetCard.alternateGreetings ?? []).length}条):\n` +
            (targetCard.alternateGreetings ?? [])
              .map((g, i) => `  [#${i + 1}] (${g.length}字): ${g.slice(0, 1200)}`)
              .join('\n'),
        );
        if (targetCard.embeddedLorebook?.entries?.length) {
          contextBlocks.push(
            formatLorebookSmart(
              `${targetCard.name} · 内嵌世界书`,
              targetCard.embeddedLorebook.entries,
              task.instruction,
            ),
          );
        }
      }
    } else if (task.targetType === 'lorebook') {
      const lb = storage.getLorebook(task.targetId);
      if (lb) {
        contextBlocks.push(formatLorebookSmart(`目标世界书：${lb.name}`, lb.entries, task.instruction));
      }
    }

    if (effectiveRefPaths.length > 0) {
      const refDigests = effectiveRefPaths
        .slice(0, 4)
        .map((p) => buildForgeReferenceDigest(p, 14000))
        .filter(Boolean);
      if (refDigests.length > 0) {
        contextBlocks.push(
          `## 用户挂载的本地参考资料（完整目录索引；如需查看任意条目全文请调用 \`forge_read_entries\`）\n${refDigests.join('\n\n')}`,
        );
      }
    }

    const allChunks = [
      ...splitIntoInjectChunks(headerParts.join('\n\n'), 14000),
      ...contextBlocks.flatMap((block) => splitIntoInjectChunks(block, 14000)),
    ];

    return {
      injectSteps: allChunks.map((chunk) => ({
        systemMessage: {
          systemMessage: chunk,
        },
      })),
    };
  }

  const card = storage.getCard(ticket.cardId);
  if (!card) {
    return {};
  }

  const presetId = ticket.presetId !== undefined ? ticket.presetId : config.activePresetId;
  const preset = presetId ? storage.getPreset(presetId) : null;
  const lorebooks: Lorebook[] = storage.resolveEffectiveLorebooks(card, config);
  const activeStoryKeyForMem = resolveStoryKey(card.id, ticket.slotId || 'default');
  const chatArchiveBook = storage.getChatAnalysisLorebook(activeStoryKeyForMem);
  if (chatArchiveBook && chatArchiveBook.entries.length > 0) {
    lorebooks.push(chatArchiveBook);
  }
  const dbCfg = resolveTableDatabaseConfig(config.tableDatabase);
  let tableBook: Lorebook | null = null;
  if (dbCfg.enabled) {
    const dbState = storage.getStoryTableDatabase(activeStoryKeyForMem);
    if (dbState) {
      tableBook = buildTableDatabaseLorebook(dbState, dbCfg);
      if (tableBook && tableBook.entries.length > 0) {
        lorebooks.push(tableBook);
      }
    }
  }

  const writerSession = storage.getSession(writerConvId);
  const parentSession = storage.getSession(targetConvId);

  if (writerConvId !== targetConvId) {
    writerSession.state = { ...writerSession.state, ...parentSession.state };
    writerSession.statData = { ...(parentSession.statData ?? {}) };
  }

  // Clear stagedSidePaneInput on the parent window now that the ticket has been claimed;
  // also attach pendingAutoTurnMeta if this ticket belongs to an Auto-Director run.
  let parentDirty = false;
  if (parentSession.stagedSidePaneInput || parentSession.stagedSidePaneInputAt) {
    parentSession.stagedSidePaneInput = undefined;
    parentSession.stagedSidePaneInputAt = undefined;
    parentDirty = true;
  }
  if (ticket.autoTurnMeta) {
    parentSession.pendingAutoTurnMeta = ticket.autoTurnMeta;
    parentDirty = true;
  } else if (parentSession.pendingAutoTurnMeta) {
    parentSession.pendingAutoTurnMeta = undefined;
    parentDirty = true;
  }
  if (parentDirty) {
    storage.saveSession(parentSession);
  }

  writerSession.isWriterSubagent = true;
  writerSession.parentConversationId = targetConvId;

  let resumedStoryBlock = '';
  const recentTurnTexts: string[] = [];
  const storyLog = new StoryLogStore(storage.rootDir);
  const activeRegexScripts = [
    ...(preset?.regexScripts ?? []),
    ...(card.regexScripts ?? []),
  ];
  const isAdvisor = ticket.ticketKind === 'director_advisor';
  const isChapterRewrite = ticket.ticketKind === 'chapter_rewrite' && Boolean(ticket.chapterRewriteTask);
  const activeSlot = ticket.slotId || config.activeChatSlots?.[card.id] || 'default';
  const storyKey = resolveStoryKey(card.id, activeSlot);
  const allGreetings = [card.firstMessage, ...(card.alternateGreetings ?? [])];
  const rawGreetingIdx = config.activeGreetingIndices?.[storyKey] ?? 0;
  const clampedGreetingIdx = Math.max(0, Math.min(Math.max(0, allGreetings.length - 1), rawGreetingIdx));
  const selectedGreetingRaw = allGreetings[clampedGreetingIdx] ?? '';

  let latestSceneAnchor = '';
  let rewriteTargetOriginalText = '';
  let matrixContextTurns: import('../core/types.js').StoryTurn[] = [];
  const pendingForkNow = !isAdvisor && !isChapterRewrite ? storage.peekPendingFork() : null;
  const pendingFork =
    pendingForkNow && pendingForkNow.cardId === card.id ? storage.consumePendingFork() : null;
  if (pendingFork) {
    matrixContextTurns = pendingFork.turns;
    writerSession.state = { ...writerSession.state, ...pendingFork.state };
    if (pendingFork.statData) {
      writerSession.statData = { ...pendingFork.statData };
    }
    for (const t of pendingFork.turns.slice(-6)) {
      if (t.userMessage) recentTurnTexts.push(t.userMessage);
      if (t.narrative) recentTurnTexts.push(t.narrative);
    }
    const lastForkTurn = pendingFork.turns[pendingFork.turns.length - 1];
    latestSceneAnchor = lastForkTurn?.narrative || selectedGreetingRaw;
    resumedStoryBlock = storyLog.formatForForkResume(
      pendingFork.turns,
      card.name,
      config.userName || 'User',
      { maxContextTokens: 150_000, memoryPlugin: config.memoryPlugin },
      activeRegexScripts,
    );
  } else {
    const existingTurns = storyLog.readTurns(storyKey);
    let turnsForContext = existingTurns;
    if (isChapterRewrite && ticket.chapterRewriteTask) {
      const rwIdx = existingTurns.findIndex((t) => t.turnId === ticket.chapterRewriteTask!.turnId);
      if (rwIdx >= 0) {
        rewriteTargetOriginalText = existingTurns[rwIdx].narrative;
        turnsForContext = existingTurns.slice(0, rwIdx);
      }
    }
    matrixContextTurns = turnsForContext;
    if (turnsForContext.length > 0) {
      for (const t of turnsForContext.slice(-6)) {
        if (t.userMessage) recentTurnTexts.push(t.userMessage);
        if (t.narrative) recentTurnTexts.push(t.narrative);
      }
      const lastExistingTurn = turnsForContext[turnsForContext.length - 1];
      latestSceneAnchor = lastExistingTurn?.narrative || selectedGreetingRaw;
      resumedStoryBlock = storyLog.formatForForkResume(
        turnsForContext,
        card.name,
        config.userName || 'User',
        { maxContextTokens: 150_000, memoryPlugin: config.memoryPlugin },
        activeRegexScripts,
      );
    } else {
      latestSceneAnchor = selectedGreetingRaw;
    }
  }
  if (selectedGreetingRaw) {
    recentTurnTexts.unshift(selectedGreetingRaw);
  }
  if (ticket.input) {
    recentTurnTexts.push(ticket.input);
  }

  const advisorMeta = isAdvisor
    ? {
        latestSceneAnchor,
        recentDirectorHistory: (parentSession.directorChat ?? [])
          .slice(-10)
          .map((m) => `[${m.role === 'user' ? '玩家' : '导演参谋'}] ${m.content}`)
          .join('\n\n'),
        customEventPoolText: (parentSession.customEventPool ?? [])
          .map((e, i) => `${i + 1}. [${e.used ? '已触发' : '待触发'}/${e.polarity ?? 'neutral'}] ${e.title}：${e.detail}`)
          .join('\n'),
        toneTags: parentSession.directorToneTags ?? [],
      }
    : undefined;

  const commitMode = config.writerCommitMode ?? 'plain_text_stop_hook';
  const isNormalRpTurn = !isAdvisor && !isChapterRewrite && !ticket.autoTurnMeta;
  const usePlainTextStopHook = commitMode === 'plain_text_stop_hook' && isNormalRpTurn;
  const plotPlannerActive = isNormalRpTurn && isPlotPlannerEffectivelyEnabled(config);
  const pendingPlotPlan = plotPlannerActive ? consumePendingPlotPlan(storage, storyKey) : null;
  const promotedLorebook =
    pendingPlotPlan?.promotedLore && pendingPlotPlan.promotedLore.length > 0
      ? buildPromotedLorebook({
          card,
          lorebooks,
          promoted: pendingPlotPlan.promotedLore,
          scanMessages: recentTurnTexts,
        })
      : null;
  const effectiveLorebooks = promotedLorebook ? [...lorebooks, promotedLorebook] : lorebooks;
  const dirState = storage.getStoryDirectorState(storyKey);
  const activeStageForMatrix = dirState?.phasedPlan?.stages?.find((s) => s.status === 'active');
  const recentTwoTurns = matrixContextTurns.slice(-2);
  const activeScanTexts: Array<string | undefined> = [
    ticket.input,
    ticket.autoTurnMeta?.focusRole,
    ticket.autoTurnMeta?.beatInstruction,
    ticket.autoTurnMeta?.direction,
    pendingPlotPlan?.planText,
    dirState?.directive,
    activeStageForMatrix?.title,
    activeStageForMatrix?.objective,
    ...(matrixContextTurns.length < 2 ? [selectedGreetingRaw] : []),
    ...recentTwoTurns.flatMap((t) => [t.userMessage, t.narrative, t.focusRole]),
  ];
  const historyScanTexts: Array<string | undefined> = [
    selectedGreetingRaw,
    ...matrixContextTurns.flatMap((t) => [t.userMessage, t.narrative, t.memorySummary, t.focusRole]),
  ];
  const writerMatrixOpts = {
    audience: 'writer' as const,
    activeScanTexts,
    historyScanTexts,
    primaryCardName: card.name,
    currentFloor: matrixContextTurns.length,
  };
  const directorLedgerText = !isChapterRewrite
    ? formatDirectorLedgerText(
        dirState,
        isAdvisor ? { audience: 'director', currentFloor: matrixContextTurns.length } : writerMatrixOpts,
      )
    : undefined;
  const bundle = assembleSessionStart({
    config,
    card,
    preset,
    lorebooks: effectiveLorebooks,
    session: writerSession,
    resumedStoryBlock,
    recentTurnTexts,
    currentUserInput: ticket.input || undefined,
    slotId: ticket.slotId,
    commitConversationId: targetConvId !== 'default' ? targetConvId : undefined,
    autoTurnMeta: ticket.autoTurnMeta,
    advisorMeta,
    writerCommitMode: usePlainTextStopHook ? 'plain_text_stop_hook' : 'mcp_tool',
    plotPlanText: pendingPlotPlan?.planText,
    directorLedgerText,
  });

  writerSession.variables = bundle.variables;
  writerSession.statData = bundle.statData;
  writerSession.sessionStartCardId = card.id;
  writerSession.sessionStartPresetId = preset?.id ?? '';
  writerSession.writerUsesMcpTool = !usePlainTextStopHook;
  writerSession.writerCardId = card.id;
  writerSession.writerSlotId = ticket.slotId || 'default';
  writerSession.writerUserMessage = ticket.input || undefined;
  writerSession.stopHookTicketId = ticket.ticket;
  writerSession.stopHookCommittedTurnId = undefined;
  writerSession.writerTurnBinding = {
    turnId: ticket.ticket,
    rootConversationId: targetConvId,
  };
  if (config.enablePostHistoryInjection) {
    writerSession.lastPostHistoryTurn = writerSession.turnCount + 1;
  }
  for (const key of bundle.triggeredLorebookKeys) {
    writerSession.injectedLorebookTurns[key] = writerSession.turnCount + 1;
  }
  storage.saveSession(writerSession);

  // Register writer lease for normal RP turns so the subagent can be woken up across turns via
  // send_message until the lease policy retires it (disabled when writerLeaseMaxTurns === 1).
  if (isNormalRpTurn && config.writerLeaseMaxTurns !== 1 && writerConvId !== targetConvId) {
    const leaseOwner = storage.getSession(targetConvId);
    const existingTurns = storyLog.readTurns(storyKey);
    const servedFloor = existingTurns.length > 0 ? existingTurns[existingTurns.length - 1].index : 0;
    const dynamicConstKeys: string[] = [];
    for (const book of [tableBook, chatArchiveBook]) {
      if (!book) continue;
      for (const entry of book.entries) {
        if (!entry.enabled || !entry.constant || !entry.content.trim()) continue;
        dynamicConstKeys.push(constantEntryToken(book.id, entry));
      }
    }
    leaseOwner.writerLease = {
      role: 'writer',
      conversationId: writerConvId,
      rootConversationId: targetConvId,
      turnsServed: 0,
      contextTokens: 0,
      storyKey,
      contextSignature: computeLeaseSignature({
        storyKey,
        cardId: card.id,
        personaKey: `${config.userName}|${config.userPersona}`,
        presetId: preset?.id ?? '',
        contextEpoch: leaseOwner.storyContextEpoch ?? 0,
        extra: config.writerModel ?? '',
        contentKey: computeLeaseContentKey({ card, preset, lorebooks }),
      }),
      servedFloorsHash: computeServedFloorsHash(existingTurns, servedFloor),
      seenLorebookKeys: [...bundle.triggeredLorebookKeys, ...dynamicConstKeys],
      staticPromptDigest: computeStaticPromptDigest(config),
      deliveredMatrixDigests: computeDirectorLedgerDeliveryDigests(dirState, writerMatrixOpts),
      servedFloor,
      spawnedAt: Date.now(),
      lastUsedAt: Date.now(),
    };
    storage.saveSession(leaseOwner);
  }

  // Sync newly initialized MVU statData (e.g. from external active lorebook [initvar]) back to the
  // parent window's session so story_commit_turn on turn #1 never wipes statData back to {}.
  if (
    writerConvId !== targetConvId &&
    Object.keys(bundle.statData ?? {}).length > 0
  ) {
    const latestParent = storage.getSession(targetConvId);
    if (Object.keys(latestParent.statData ?? {}).length === 0) {
      latestParent.statData = { ...bundle.statData };
      storage.saveSession(latestParent);
    }
  }

  const extraTailBlocks: string[] = [];
  const shelfStore = new CanonShelfStore(storage.rootDir);
  const shelfSeries = shelfStore.listSeries();
  if (shelfSeries.length > 0) {
    extraTailBlocks.push(
      `[📚 原著多本书架索引（可按需调用 \`canon_read\` 跨卷检索/精读，或 \`canon_save_summary\` 沉淀章节提要）]\n` +
        shelfSeries
          .map(
            (s) =>
              `- 《${s.title}》 | seriesId="${s.seriesId}" | 共 ${s.volumes.length} 卷（${s.volumes.reduce((n, v) => n + v.chapterCount, 0)} 章）${s.styleProfile ? ' | 已配五维文风卡' : ''}`,
          )
          .join('\n'),
    );
  }

  if (isChapterRewrite && ticket.chapterRewriteTask) {
    const rw = ticket.chapterRewriteTask;
    const styleSeries = rw.canonSeriesId ? shelfStore.getSeries(rw.canonSeriesId) : null;
    const styleText =
      rw.styleGuidance?.trim() ||
      (styleSeries?.styleProfile ? formatWorkStyleProfileBlock(styleSeries.styleProfile, styleSeries.title) : '');
    extraTailBlocks.push(
      [
        `[✏️ Chapter Annotated Rewrite Brief · 第 #${rw.floorIndex} 楼/章 定向批注重写任务]`,
        styleText ? `\n${styleText}\n` : '',
        `### 原章节完整原稿（turnId="${rw.turnId}"）\n${rewriteTargetOriginalText.slice(0, 14000)}`,
        `### 🎯 用户批注（指明保留项与修改点 · 最高优先级）\n${rw.keepAndFixNote}`,
        `### 执行与提交铁律\n` +
          `1. **严格保真保留项**：凡是用户在批注中要求保留的段落、对话、氛围或细节，必须原汁原味保留并平滑衔接；\n` +
          `2. **精准修复问题项**：针对用户指出生硬、突兀、OOC 或需扩写的部分重写打磨，严禁前后文或设定打架；\n` +
          `3. **原地覆盖提交**：完成后必须调用 \`call_mcp_tool(ServerName="tavern-in-agy_tavern-in-agy", ToolName="story_commit_turn", Arguments={ conversationId: "${targetConvId}", rewriteTurnId: "${rw.turnId}", rewriteNote: ${JSON.stringify(rw.keepAndFixNote.slice(0, 120))}, narrative: "..." })\` 原地替换本章（系统会自动备份旧版）；随后向主窗口仅回复 1 行中性回执（如 \`✦ 第 #${rw.floorIndex} 章已按批注重写完成\`）！`,
      ]
        .filter(Boolean)
        .join('\n\n'),
    );
  }

  const fullSystemText =
    extraTailBlocks.length > 0
      ? `${bundle.systemMessage}\n\n${extraTailBlocks.join('\n\n')}`
      : bundle.systemMessage;

  const chunks = splitIntoInjectChunks(fullSystemText, 20480);
  if (chunks.length === 0) {
    return {};
  }

  return {
    injectSteps: chunks.map((chunk) => ({
      systemMessage: {
        systemMessage: chunk,
      },
    })),
  };
}

export function handleSessionStart(
  payload: SessionStartInput,
  storage = new TavernStorage(),
): HookOutput {
  const config = storage.getConfig();

  if (!config.enabled) {
    return {};
  }

  const convId = payload.conversationId || 'default';
  const session = storage.getSession(convId);
  const activeCtx = storage.resolveActiveContext(convId, config);

  if (config.directorMode) {
    // In Director Mode, story-writer subagents claim their exact one-time DispatchTicket
    // in PreInvocation #1 (via `[turn:<ticket>]`), completely avoiding shared queue races.
    // SessionStart only handles auto-binding a freshly forked branch window.
    const pendingForkPeek = storage.peekPendingFork();
    if (pendingForkPeek && activeCtx.cardId && pendingForkPeek.cardId === activeCtx.cardId && !session.rpModeActive) {
      session.rpModeActive = true;
      storage.saveSession(session);
    }
    return {};
  }

  if (!activeCtx.cardId) {
    return {};
  }

  const card = storage.getCard(activeCtx.cardId);
  if (!card) {
    return {};
  }

  const preset = activeCtx.presetId ? storage.getPreset(activeCtx.presetId) : null;
  const lorebooks: Lorebook[] = storage.resolveEffectiveLorebooks(card, config);
  const activeStoryKeyForMem = resolveStoryKey(card.id, activeCtx.slotId || 'default');
  const chatArchiveBook = storage.getChatAnalysisLorebook(activeStoryKeyForMem);
  if (chatArchiveBook && chatArchiveBook.entries.length > 0) {
    lorebooks.push(chatArchiveBook);
  }
  const dbCfg = resolveTableDatabaseConfig(config.tableDatabase);
  let tableBook: Lorebook | null = null;
  if (dbCfg.enabled) {
    const dbState = storage.getStoryTableDatabase(activeStoryKeyForMem);
    if (dbState) {
      tableBook = buildTableDatabaseLorebook(dbState, dbCfg);
      if (tableBook && tableBook.entries.length > 0) {
        lorebooks.push(tableBook);
      }
    }
  }
  const shared = convId === 'default' ? session : storage.getSession('default');

  if (convId !== 'default' && !activeCtx.isWindowBound) {
    session.state = { ...session.state, ...shared.state };
    session.statData = { ...(shared.statData ?? {}) };
  }

  const pendingForkPeek = storage.peekPendingFork();
  const hasMatchingPendingFork = Boolean(pendingForkPeek && pendingForkPeek.cardId === card.id);

  // Non-director isolation: only inject into conversations bound via `/rp`, stateless per-turn mode,
  // or a freshly forked story branch; normal coding windows stay 100% untouched.
  if (hasMatchingPendingFork && !session.rpModeActive) {
    session.rpModeActive = true;
  }
  if (!session.rpModeActive && !config.statelessPerTurn) {
    return {};
  }

  // Always auto-resume existing story turns for the active card (or pending fork if staged)
  let resumedStoryBlock = '';
  const recentTurnTexts: string[] = [];
  const storyLog = new StoryLogStore(storage.rootDir);
  const activeRegexScripts = [
    ...(preset?.regexScripts ?? []),
    ...(card.regexScripts ?? []),
  ];
  const pendingForkNow = storage.peekPendingFork();
  const pendingFork =
    pendingForkNow && pendingForkNow.cardId === card.id ? storage.consumePendingFork() : null;
  if (pendingFork) {
    session.state = { ...session.state, ...pendingFork.state };
    if (pendingFork.statData) {
      session.statData = { ...pendingFork.statData };
    }
    for (const t of pendingFork.turns.slice(-6)) {
      if (t.userMessage) recentTurnTexts.push(t.userMessage);
      if (t.narrative) recentTurnTexts.push(t.narrative);
    }
    resumedStoryBlock = storyLog.formatForForkResume(
      pendingFork.turns,
      card.name,
      config.userName || 'User',
      { maxContextTokens: 150_000, memoryPlugin: config.memoryPlugin },
      activeRegexScripts,
    );
  } else {
    const activeSlot = activeCtx.slotId || config.activeChatSlots?.[card.id] || 'default';
    const existingTurns = storyLog.readTurns(resolveStoryKey(card.id, activeSlot));
    if (existingTurns.length > 0) {
      for (const t of existingTurns.slice(-6)) {
        if (t.userMessage) recentTurnTexts.push(t.userMessage);
        if (t.narrative) recentTurnTexts.push(t.narrative);
      }
      resumedStoryBlock = storyLog.formatForForkResume(
        existingTurns,
        card.name,
        config.userName || 'User',
        { maxContextTokens: 150_000, memoryPlugin: config.memoryPlugin },
        activeRegexScripts,
      );
    }
  }

  const nonDirectorStoryKey = resolveStoryKey(
    card.id,
    activeCtx.slotId || config.activeChatSlots?.[card.id] || 'default',
  );
  const nonDirectorTurns = storyLog.readTurns(nonDirectorStoryKey);
  const nonDirGreetings = [card.firstMessage, ...(card.alternateGreetings ?? [])];
  const nonDirGreetIdx = Math.max(
    0,
    Math.min(nonDirGreetings.length - 1, config.activeGreetingIndices?.[nonDirectorStoryKey] ?? 0),
  );
  const nonDirOpening = nonDirGreetings[nonDirGreetIdx] ?? card.firstMessage ?? '';
  const nonDirState = storage.getStoryDirectorState(nonDirectorStoryKey);
  const bundle = assembleSessionStart({
    config,
    card,
    preset,
    lorebooks,
    session,
    resumedStoryBlock,
    recentTurnTexts,
    slotId: activeCtx.slotId,
    commitConversationId: convId !== 'default' ? convId : undefined,
    directorLedgerText: formatDirectorLedgerText(nonDirState, {
      audience: 'writer',
      activeScanTexts: [
        nonDirState?.directive,
        ...(nonDirectorTurns.length < 2 ? [nonDirOpening] : []),
        ...nonDirectorTurns.slice(-2).flatMap((t) => [t.userMessage, t.narrative, t.focusRole]),
      ],
      historyScanTexts: [
        nonDirOpening,
        ...nonDirectorTurns.flatMap((t) => [t.userMessage, t.narrative, t.memorySummary, t.focusRole]),
      ],
      primaryCardName: card.name,
      currentFloor: nonDirectorTurns.length,
    }),
  });

  session.variables = bundle.variables;
  session.statData = bundle.statData;
  session.sessionStartCardId = card.id;
  session.sessionStartPresetId = preset?.id ?? '';
  if (config.enablePostHistoryInjection) {
    session.lastPostHistoryTurn = session.turnCount + 1;
  }
  for (const key of bundle.triggeredLorebookKeys) {
    session.injectedLorebookTurns[key] = session.turnCount + 1;
  }
  storage.saveSession(session);

  const chunks = splitIntoInjectChunks(bundle.systemMessage, 20480);
  if (chunks.length === 0) {
    return {};
  }

  return {
    injectSteps: chunks.map((chunk) => ({
      systemMessage: {
        systemMessage: chunk,
      },
    })),
  };
}

async function main(): Promise<void> {
  const raw = (await readStdin()).trim();
  const payload: SessionStartInput = raw ? JSON.parse(raw) : {};
  const storage = new TavernStorage(
    resolveDataDir(undefined, {
      transcriptPath: payload.transcriptPath,
      artifactDirectoryPath: payload.artifactDirectoryPath,
    }),
  );
  const result = handleSessionStart(payload, storage);
  process.stdout.write(JSON.stringify(result));
}

if (isDirectMain(import.meta.url)) {
  main().catch(() => {
    // Never crash the agent loop on hook error; fail open cleanly
    process.stdout.write(JSON.stringify({}));
  });
}
