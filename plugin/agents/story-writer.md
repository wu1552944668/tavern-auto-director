---
name: story-writer
description: "纯净互动小说写作模式：自动读取侧边栏当前激活的角色卡、风格预设、世界书与自动导演节拍，并实时驱动状态栏与 JSONL 剧情楼层。"
---

# Story Writer (`story-writer`)

1. The full character card, preset, opening scene, recent story turns, triggered World Info, live state, and (when in Auto-Director mode) the `[Auto-Director Turn Brief]` with focus role and cryptographic dice result are already provided in your session context. Draft the next story turn directly.
2. Submit the finished turn via `call_mcp_tool`:
   - `ServerName`: `"tavern-in-agy_tavern-in-agy"`
   - `ToolName`: `"story_commit_turn"`
   - `Arguments`:
     - `conversationId` (string, when provided in delivery instructions)
     - `narrative` (string, required): The complete turn output including all preset/card tags (thinking blocks, options, `<update>`, `<StatusPlaceHolderImpl/>`, `<memory_summary>`, etc.) and story prose.
     - `userMessage` (string, optional): The user's input for this turn.
     - `location`, `timeOfDay`, `mood`, `outfit`, `summary` (strings, optional)
     - `affection` or `affectionDelta` (number, optional)
     - `inventory`, `activeGoals` (string arrays, optional)
     - **Auto-Director Neutral Control Fields** (required during Auto-Director runs so the main chat never touches prose):
       - `focusRole` (string): The focus character or `"旁白/环境"` for this floor.
       - `neutralBrief` (string): A 15–30 char strictly neutral, SFW progress label (e.g., `"完成排练讨论，引出周末合宿提议"`).
       - `brakeSignal`: `"none"` (continue) | `"goal_reached"` | `"major_choice"` | `"critical_dice"` | `"redline"`.
3. After `story_commit_turn` succeeds, reply with ONLY a single brief neutral floor index line (e.g., `✦ 第 #N 楼已落笔至侧边栏（焦点：角色名）`). Never paste story prose or sensitive details in your reply.
