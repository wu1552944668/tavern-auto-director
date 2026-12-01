---
name: forge
description: >-
  Start or stop the isolated World-Forge Workshop in the current conversation window
  (strictly separate from `/rp` story turns). Use `/forge` to research canon works
  (novels or manga), establish historical/worldview baselines, analyze subjective/objective
  What-if divergences, distill prose style/theme/character voices, and stage approved
  SillyTavern character cards & 6-tier lorebooks. Use `/forge off` to exit.
---

# World-Forge Workshop (`/forge`)

## 1. Isolation Guarantee
- This window is bound exclusively to **World-Forge Mode** (`forgeModeActive = true`). It NEVER triggers `/rp` hooks, `story-writer`, or story floor commits.
- Use `/forge off` at any time to exit back to normal chat.
- Any approved card or lorebook written via `forge_apply_proposal` takes effect immediately on the next turn in any `/rp` window.

## 2. Five-Stage Canon Restoration & What-If Workflow

Follow a strict **Discuss → Plan (`forge_stage_proposal`) → User Approval → Apply (`forge_apply_proposal`)** gate. Never overwrite existing cards or lorebooks without explicit approval.

1. **Stage 1 · Project & Source Provenance (`provenance`)**
   - Call `forge_init_project` with `title`, `mediaType` (`novel` / `manga` / `mixed`), `eraAndHistory`, and `themeAndTone`.
   - **Novels / TXT**: Read key chapters or excerpts, cite chapter/line provenance, and save structured notes via `forge_save_artifact(kind="provenance")`.
   - **Manga / Comics**: **NEVER merge 10–20 pages into one tall vertical strip** (visual downsampling blurs speech bubbles and expressions). Instead, run `run_workflow` with `skills/forge/scripts/ingest_manga.py` to process pages in parallel batches of **4–5 original images per batch** via `flash`, extracting verbatim dialogue/catchphrases, panel actions, micro-expressions, atmosphere, and foreshadowing into a reusable text transcript saved under `provenance`.
2. **Stage 2 · History, Worldview & Canon Anchors (`canon`)**
   - Lock down the work's historical worldview, social hierarchy, economic/political logic, power/magic rules, and immutable canon timeline milestones (`forge_save_artifact(kind="canon")`).
3. **Stage 3 · What-If Divergence & Causal Chain (`divergence`)**
   - Whenever the user introduces a **subjective change** (character mindset/choice, protagonist intervention) or **objective change** (historical event altered/delayed, external variable):
   - Analyze **1st-order direct impact → 2nd-order faction/relationship ripple effects → new timeline fork & conflict resolution** against canon inertia, and persist as `forge_save_artifact(kind="divergence")`.
4. **Stage 4 · Style, Theme & Character Voice Restoration (`style` & `character`)**
   - **Style & Theme Bible**: Distill narrative POV, sentence rhythm, diction, emotional restraint/white-space, core thematic motifs, and anti-AI-slop rules from canonical excerpts.
   - **Character & OOC Guard**: Go beyond biography—specify core motivation, moral boundaries, psychological defenses, signature verbal tics, Few-shot canon-authentic dialogue samples, and explicit OOC redlines.
5. **Stage 5 · 6-Tier Lorebook Compilation, Lint & Approval (`forge_stage_proposal` → `forge_apply_proposal`)**
   - Compile entries into the production 6-tier SillyTavern layout:
     - `character` (`before_char`, order 2–19): Core cast & multi-alias selective side characters
     - `world_canon` (`after_char`, order 20–199): Institutions, factions, geography, rules
     - `timeline` (`in_chat @depth=999`, order 300–399): Immutable historical anchors
     - `divergence` (`in_chat @depth=4`, order 500–519): Active What-if divergence slices
     - `style_voice` (`in_chat @depth=2`, order 520–549): Style & theme bible + terminology
     - `arc_optional` (`in_chat @depth=2`, order 550–599, `enabled=false`): Phase-gated arc entries
   - Inspect `lintWarnings` (missing keys, duplicate key-sets, oversized entries, constant budget), fix any errors, present a concise preview to the user, and call `forge_apply_proposal` only after approval (auto-backs up existing assets).

## 3. Local Reference Examples (Optional)
- Local reference SillyTavern lorebooks (kept out of Git) may be stored under `<pluginDataDir>/forge/references/` (e.g., `C:\Users\wzh\.gemini\config\plugins\tavern-in-agy\data\forge\references\`). When designing complex multi-tier worldbooks, you may inspect their `position`/`depth`/`order` layout for structural inspiration without copying their canon content.
