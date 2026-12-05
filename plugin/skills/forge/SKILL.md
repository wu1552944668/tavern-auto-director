---
name: forge
description: >-
  Start or stop the isolated World-Forge Workshop in the current conversation window
  (strictly separate from `/rp` story turns). Supports side-pane Forge Console with
  local NSFW-safe reference library mounting, 3-school card/lorebook craft (antigravity-card
  + 明月秋青 + 萧谴), live trigger load simulation, and one-click incremental patches.
  Use `/forge off` to exit.
---

# World-Forge Workshop (`/forge`)

## 1. Strict Isolation & NSFW Zero-Leak Architecture
- This window is bound to **World-Forge Mode** (`forgeModeActive = true`). It NEVER triggers `/rp` story turns.
- **NSFW Reference & Authoring Isolation**: All reference lorebooks/presets (including `antigravity-card/` and `<pluginDataDir>/forge/references/`) and target cards/lorebooks that may contain NSFW entries live in the **Side-Pane「🧪 工坊」Tab**.
- When the user triggers a Forge Console task from the side pane (`[Forge] 执行已就绪的工坊任务`), the backend privately packages the user's instruction, mounted reference files, and target asset into a `DispatchTicket` for the disposable `world-forge` subagent. The main window acts strictly as a zero-prose Gatekeeper and receives only a 1-line neutral receipt.

## 2. Three-School Craft & Incremental Editing Workflow
1. **五问自检 + 反铁路因果（`antigravity-card`）**: Anchor main-plot forces, fun/appeal hooks, vivid character agency, canon fidelity, and distinct world flavor. Keep constant token budget lean and use selective green-light entries with precise keys.
2. **协作起草 + 绝对零度去八股 + 模块化拆条（`明月秋青`）**: Show via actions and verbatim dialogue; split `人设 / 语料 / 缺点与独立人格 / 衣柜 / NSFW档案与语料(绿灯) / 演绎指导`; run `self_check` to strip AI-slop clichés.
3. **确定值 + 增量改开场白 + 抗数据化（`萧谴 4.5.1`）**: Commit to concrete playable details; edit existing greetings incrementally rather than rewriting from scratch; reject robotic or melodramatic clichés.
4. **Live Trigger Simulation & Plan → Approve → Apply**:
   - Run `forge_simulate_lorebook` (or the side-pane `📊 实测触发负载` panel) on real dialogue or opening scenes to inspect exact triggered entries and character count.
   - Stage changes via `forge_commit_reply` / `forge_stage_proposal`, review in the side pane, and apply with automatic backups.
5. **Manga / Novel Provenance**: For manga, run `run_workflow` with `skills/forge/scripts/ingest_manga.py` (4–5 original pages per batch, never stitch 10–20 pages into one tall strip).
