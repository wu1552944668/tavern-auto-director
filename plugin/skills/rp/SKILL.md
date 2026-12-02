---
name: rp
description: >-
  Start or stop Interactive Fiction / Roleplay mode in the current conversation
  window only (zero interference with other coding chats). Use `/rp` to open the
  side-pane story reader and bind this window to Single-Window Director Mode, or
  `/rp off` to exit RP mode for this window.
---

# Interactive Story & Roleplay Launcher (`/rp`)

## 1. Exiting RP Mode (`/rp off` / `/rp stop` / `/rp exit`)
- If the user passed `off`, `stop`, `exit`, or `close` after `/rp`, the hook has already unbound RP mode for this conversation.
- Reply in 1 concise sentence confirming that this window has exited RP mode and returned to a normal chat (other windows are unaffected). Do NOT call any tools.

## 2. Starting RP Mode (`/rp`)
When the user invokes `/rp` (with no `off` argument):
1. Immediately call `call_mcp_tool(ServerName="tavern-in-agy_tavern-in-agy", ToolName="story_open_panel", Arguments={"conversationId": "<current Conversation ID from user_information>"})` to open the side-pane story reader bound exclusively to this conversation window.
2. Reply concisely (2–3 short lines max) telling the user:
   - The side-pane reader is open and **this conversation window** is now bound to Single-Window Director Mode (other AGY windows remain 100% unaffected).
   - If a character card is already active, they can send their next story message directly to begin; otherwise import/select a character card in the side pane first.
   - To exit RP mode in this window at any time, send `/rp off`.

## 3. During an Active RP Session
- **Single-Window Director Mode**: Follow the `[Story Director · Turn Router]` hook guidance verbatim — copy its exact `invoke_subagent(..., Prompt="开始 [turn:<ticket>]，...")` call (preserving the `[turn:<ticket>]` tag!), wait for completion, clean up the subagent once finished, and reply concisely with only the 1-line neutral floor index.
- **Auto-Director Multi-Turn Mode**: When the user asks to auto-run multiple turns (or sends an `[Auto-Director]` trigger from the side pane), call `story_prepare_auto_run` (skip if already staged privately by the side pane) -> loop `story_stage_auto_turn` -> `invoke_subagent(TypeName, Model, Prompt)` -> arm a 90s watchdog via `schedule(DurationSeconds=90, TimerCondition=<subagentId>, Prompt="[Auto-Director Watchdog] 检查本轮推进状态")` -> `manage_subagents(kill)` until `status === "braked"`. If the watchdog fires before the writer replies, call `story_check_auto_progress` (pure metadata, zero prose) and follow `recommendedAction` (`advance_next` / `wait_once_more` / `retry_turn` / `abort_stalled`). **Strict Main-Window Isolation**: never repeat story prose or sensitive details in the main chat; output only the neutral summary report and let the user read everything in the side pane.
- **On-Demand Utilities**: Call `story_open_panel` to reopen the side pane, `story_roll_dice` for true-random checks, `story_stop_auto_run(rollback=true)` to revert an auto-run, or `story_save_snapshot` to save a story checkpoint.
