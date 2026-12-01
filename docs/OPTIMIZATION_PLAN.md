# TavernInAGY 优化改动清单（多窗口独立绑定 & 存档导入导出）

> 制定日期：2026-11-30  
> 目标版本：`v0.8.4`

---

## 一、侧边窗口多开：按会话独立绑定角色卡与存档槽位

### 现状问题
- `src/agy/mcp-server.ts` 中使用全局单例 `DEFAULT_SESSION_ID = 'default'`。
- `config.json` 中的 `activeCardId`、`activeChatSlots`、`activePresetId` 为全局共享；在多个 AGY 对话窗口同时 `/rp` 时，任意窗口切卡或切槽位都会互相覆盖，且 `story-writer` 子智能体会争抢同一个 `default` 会话缓存。

### 改动清单
1. **数据结构扩展 — `src/core/types.ts`**
   - 新增 `WindowBinding` 接口：
     ```ts
     export interface WindowBinding {
       conversationId: string;
       cardId: string | null;
       slotId: string;
       presetId?: string | null;
       updatedAt: string;
     }
     ```
   - `TavernConfig` 新增 `windowBindings?: Record<string, WindowBinding>`（按主窗口 `conversationId` 索引，未绑定时回退到全局 `activeCardId` / `activeChatSlots`，保持 100% 向后兼容）。
2. **持久化与解析 — `src/core/storage.ts`**
   - 新增 `getWindowBinding(conversationId)`、`setWindowBinding(conversationId, patch)`、`removeWindowBinding(conversationId)` 及过期清理方法。
   - 新增辅助函数 `resolveActiveContext(config, conversationId?)`：优先读取该 `conversationId` 的绑定，其次回退全局默认。
3. **生命周期 Hook 透传 — `src/agy/hook-pre-invocation.ts` & `src/agy/hook-session-start.ts`**
   - `/rp` 启动时为当前 `conversationId` 自动建立独立绑定（锁定当前角色卡与槽位）；`/rp off` 时仅解绑当前窗口。
   - 导演模式派发 `story-writer` 子智能体时，将父窗口 `conversationId` 写入子智能体启动上下文，确保子智能体的 `SessionStart` 拼装与 `story_commit_turn` 精准写入父窗口绑定的角色卡、槽位与独立 `SessionRuntime`，多窗口并行零串台。
4. **MCP Server & 侧边栏绑定 — `src/agy/mcp-server.ts` & `src/ui/App.tsx`**
   - `story_open_panel`、`story_commit_turn`、`story_get_state`、`story_update_state` 及侧边栏内部 `story_app_*` 工具支持接收并优先使用 `conversationId`。
   - 侧边栏初始化时记录所属窗口的 `conversationId`，所有切卡、切槽位、发消息请求自动携带该 ID。
   - 侧边栏顶部增加轻量标识（如「已绑定当前窗口 · 角色名 / 存档名」），明确区分当前面板归属。

---

## 二、存档（槽位）导入与导出

### 现状问题
- 目前仅支持导入角色卡（PNG/JSON）、预设（JSON）、世界书（JSON）。
- 剧情存档仅以 `.jsonl` 存放在本地 `data/stories/` 目录，侧边栏无导出/导入入口，无法直接备份迁移或与 SillyTavern `.jsonl` 聊天记录互通。

### 改动清单
1. **导入导出核心引擎 — `src/core/story-log.ts`**
   - **导出完整备份（`.json`）**：`exportSlotBundle(cardId, slotId, meta)`  
     包含格式版本号、角色卡 ID/名称、槽位名、开场白索引 `greetingIndex`、全部 `StoryTurn[]`（含 `memorySummary` 与逐楼 MVU `statData` 快照）。
   - **导出 SillyTavern 兼容格式（`.jsonl`）**：`exportSlotAsSillyTavernJsonl(cardId, slotId, charName, userName)`  
     首行标准 ST 头部（`user_name` / `character_name` / `create_date`），后续逐条输出用户楼与 AI 楼（`is_user` / `name` / `send_date` / `mes`）。
   - **导出纯净阅读稿（`.md`）**：`exportSlotAsMarkdown(cardId, slotId, charName, userName)`  
     自动剥离思考块、`<UpdateVariable>` 与系统标签，适合直接归档或阅读。
   - **统一导入解析**：`parseImportedSlot(rawText, fileName)`  
     自动识别以下 3 种格式并统一转为 `StoryTurn[]`：
     1. TavernInAGY 完整备份 `.json`
     2. TavernInAGY 原生 `stories/*.jsonl`
     3. SillyTavern 标准聊天记录 `.jsonl`
   - **安全落盘策略**：导入始终**创建为新槽位**（绝不覆盖现有存档），自动同步末楼 `statData` 与 `statsSnapshot`，并切入新槽位。
2. **MCP App 工具扩展 — `src/agy/mcp-server.ts`**
   - 新增 `story_app_export_slot`：参数 `{ cardId, slotId, format: 'bundle' | 'st_jsonl' | 'markdown', conversationId? }`，返回 `{ filename, mimeType, content }`。
   - 新增 `story_app_import_slot`：参数 `{ cardId, fileName, content, slotLabel?, conversationId? }`，完成解析、建槽、同步状态并返回刷新后的 bootstrap 数据。
   - （顺手补齐）新增 `story_app_rename_slot`：支持给存档槽位起自定义名称（不再只显示 `存档 1 / 存档 2`）。
3. **侧边栏 UI — `src/ui/App.tsx`**
   - 在顶部存档槽位切换区加入：
     - **导出**菜单（完整备份 `.json` / SillyTavern `.jsonl` / 纯净小说稿 `.md`），点击后通过 `Blob` 直接触发本地文件下载。
     - **导入**按钮（支持选择 `.json` / `.jsonl`），导入成功后自动切换到新槽位并提示导入楼层数。
     - 槽位重命名图标按钮。

---

## 三、角色卡世界书锁定（隔离全局影响）

### 现状问题
- 目前全局勾选的外部世界书（`config.activeLorebookIds`）会对所有角色卡无差别生效，切换角色卡时容易把其他卡的外部世界书带入上下文。

### 改动清单
1. **字段扩展 — `src/core/types.ts`**
   - `CharacterCard` 新增 `lockLorebooks?: boolean` 与 `boundLorebookIds?: string[]`。
2. **统一解析 — `src/core/storage.ts`**
   - 新增 `storage.resolveEffectiveLorebooks(card, config)`：
     - 当 `card?.lockLorebooks === true` 时，忽略全局 `config.activeLorebookIds`，仅加载 `card.boundLorebookIds`（加该卡自带内嵌 `embeddedLorebook`）。
     - 未锁定时保持「内嵌世界书 + 全局 `config.activeLorebookIds`」。
   - `hook-session-start.ts`、`hook-pre-invocation.ts`、`mcp-server.ts` 统一改用 `resolveEffectiveLorebooks`。
3. **MCP 工具与侧边栏 UI — `src/agy/mcp-server.ts` & `src/ui/App.tsx`**
   - 新增 `story_app_set_card_lorebook_lock` 工具。
   - 在角色卡卡片上新增「🔒 锁定世界书」开关；开启后可为该卡单独勾选专属外部世界书（不勾选则仅使用该卡内嵌世界书），不受全局世界书开关影响。

---

## 四、测试与验收清单

- [ ] **单测 — 多窗口独立绑定**（`tests/window-binding.test.ts`）
  - 模拟窗口 A（角色卡 1 / 槽位 1）与窗口 B（角色卡 2 / 槽位 2）交错提交，验证 `statData`、楼层记录与 `SessionRuntime` 完全隔离不串台。
  - 验证未绑定窗口回退到全局默认配置，旧数据无缝兼容。
- [ ] **单测 — 存档导入导出**（`tests/story-import-export.test.ts`）
  - 完整备份 `.json` 导出后再导入新槽位，验证楼层数、正文、`memorySummary`、末楼 MVU `statData` 100% 一致。
  - SillyTavern `.jsonl` 导出格式校验 & 外部 ST `.jsonl` 导入还原校验。
  - 异常/损坏文件导入时返回友好错误，不影响现有槽位。
- [ ] **构建与部署**
  - `npm test` 全部通过、`npm run build` 零报错、`npm run install:plugin` 与工作区 `.agents/plugins/tavern-in-agy/dist` 同步更新。
