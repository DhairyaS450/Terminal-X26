# Claude Opus 5.5 Execution Prompt — Hardware Linter & Voice Auto-Fix (`terminal-x26`)

> **How to use:** Pull this file from GitHub, open `agy` (or your Claude Opus 5.5 agent) in the root of `terminal-x26`, and paste everything below the horizontal rule as your master prompt.

---

## Role & Mission

You are a Principal Full-Stack CAD & Voice-AI Engineer working on `terminal-x26`.
Your mission is to **refocus the entire application** around a single, high-impact hero feature:

> **"ESLint + `--fix` for Physical Parts"** — a real-time, deterministic **Hardware Linter & Voice Auto-Fix** engine built directly into `terminal-x26`.

When a user builds or loads a 3D part and toggles a manufacturing process (`3D Print` | `Laser Cut` | `CNC`), the app must **deterministically inspect the live geometry/parameters**, **highlight failing zones in glowing red on the 3D viewport**, have **VoiceOS call out the exact failure in one sharp sentence (≤ 15 words)**, and allow the user to say **"Fix it for [process]"** (or click **Auto-Fix**) to watch the 3D part **morph live from Red → Green** and become ready to export.

You must also **refine and declutter existing UI, tools, and prompts** so the entire app feels cohesive around this new primary focus, without breaking existing core CAD functionality or tests.

---

## 1. Codebase Orientation (Inspect First)

Before editing, inspect the following files to match existing types, state patterns, and conventions:
- **Core CAD & Tools:** `src/core/types.ts`, `src/core/standards.ts`, `src/core/tools.ts`, `src/core/session.ts`
- **Kernel:** `src/kernel/core.ts`, `src/kernel/dxf.ts`
- **App State & Demos:** `src/app/store.ts`, `src/app/demo.ts`, `src/app/exec.ts`
- **3D Viewport & Highlights:** `src/app/viewport/overlay.ts`, `src/app/viewport/index.ts`, `src/app/viewport/part.ts`
- **UI Components:** `src/app/components/TopBar.tsx`, `CommandBar.tsx`, `ResultCard.tsx`, `StepsPanel.tsx`, `RaceHud.tsx`, `Overlays.tsx`
- **VoiceOS & Hub:** `voiceos/src/server.ts`, `voiceos/src/cards.ts`, `server/hub.mjs`

---

## 2. Core Feature Requirements

### A. Deterministic Hardware Linter (`src/core/linter.ts` + `src/core/tools.ts`)
Create a pure, deterministic linter module (`src/core/linter.ts`) that inspects the **actual live model state / computed parameters & features** (never hardcoded fake strings or LLM guesses).

Support three manufacturing process profiles:
1. **`3d_print` (FDM 3D Printing):**
   - `MIN_WALL_THICKNESS`: Fails if wall/thickness `< 2.4 mm` (suggested fix: `3.0 mm`).
   - `HOLE_EDGE_MARGIN`: Fails if any hole center-to-edge distance `< 1.5 * hole_dia` or edge clearance `< 2.0 mm` (suggested fix: shift hole inward to safe margin).
   - `BOLT_CLEARANCE`: Fails if a fastener hole matches nominal bolt size with `< 0.25 mm` clearance (e.g., `3.0 mm` for M3 → suggested fix: `3.3 mm`).
2. **`laser_cut` (3mm Sheet / Plywood Laser):**
   - `MIN_WEB_THICKNESS`: Fails if thin web/wall `< 2.5 mm` (suggested fix: `3.0 mm`).
   - `KERF_CLEARANCE`: Fails if mating slot/hole lacks kerf compensation (suggested fix: apply `+0.2 mm` clearance).
   - `HOLE_EDGE_MARGIN`: Fails if hole is too close to outer perimeter (`< 2.5 mm` web).
3. **`cnc` (3-Axis CNC Milling, 3.175 mm / 1/8" Endmill):**
   - `INTERNAL_CORNER_RADIUS`: Fails if sharp internal 90° corners exist with radius `< 1.6 mm` (suggested fix: add corner fillets or dogbone reliefs of `r = 2.0 mm`).
   - `MIN_WALL_THICKNESS`: Fails if wall `< 2.0 mm` (suggested fix: `3.0 mm`).
   - `HOLE_EDGE_MARGIN`: Fails if hole-to-edge margin `< 2.5 mm`.

**Required Types:**
```ts
export type ManufacturingProcess = '3d_print' | 'laser_cut' | 'cnc';

export interface LintIssue {
  id: string;
  rule: string;
  severity: 'error' | 'warning';
  message: string;          // Short, punchy engineering explanation (≤ 12 words)
  targetFeatureId?: string; // Feature/entity ID for 3D red highlighting
  fixDescription: string;   // What Auto-Fix will change
  patch: Record<string, unknown>; // Deterministic parameter/tool patch to fix it
}

export interface LintReport {
  process: ManufacturingProcess;
  passed: boolean;
  issues: LintIssue[];
  summary: string;          // ≤ 15 words for VoiceOS spoken callout
}
```

### B. Deterministic Auto-Fix Tool (`src/core/tools.ts` + `src/core/session.ts`)
- Run `lintModel(sessionState, activeProcess)` automatically after **every** geometry mutation and whenever the user switches `activeProcess`.
- Add two new core tools exposed to both the UI and VoiceOS/MCP:
  1. `lint_for_process({ process })` → switches active process, runs linter, returns `LintReport`.
  2. `auto_fix_for_process({ process? })` → applies all deterministic patches from the current `LintReport` to the live session/kernel, recomputes the 3D geometry, re-runs the linter, and returns `{ beforeIssues, afterReport, changesApplied }`.
- Ensure **Undo** cleanly reverts an Auto-Fix back to the flawed state so users can compare Before/After or re-run the demo effortlessly.

### C. Hero Demo Preset (`src/app/demo.ts`)
- Add a 1-click **"Load Demo Bracket"** preset (e.g., an L-bracket or mounting plate, `60 x 40 mm`, `1.5 mm` thin wall, two `3.0 mm` M3 holes placed too close to the edge, with sharp internal corners) that **intentionally triggers real linter errors** across `3D Print`, `Laser Cut`, and `CNC` so the demo works reliably in 1 click.

### D. 3D Viewport Red/Green X-Ray Feedback (`src/app/viewport/overlay.ts`)
- When `LintReport.issues.length > 0`, highlight the offending features/zones (thin walls, tight holes, sharp corners) in **glowing red** (`#ef4444` / high-contrast emissive overlay) on the 3D mesh.
- When `auto_fix_for_process` resolves all issues and `passed === true`, clear the red overlays and trigger a brief **emerald green pass pulse** (`#10b981`) on the part.

### E. Streamlined UI & Decluttering (`src/app/components/`)
Align the entire interface around the Hardware Linter workflow:
1. **`TopBar.tsx`:**
   - Add a prominent, crisp segmented control: **`3D Print` | `Laser Cut` | `CNC`**.
   - Add a 1-click **"Load Demo Part"** button for instant testing/demoing.
   - Add a compact **Linter Status Pill** (`2 Issues` in Red → `Manufacturable ✓` in Green).
2. **Compact Linter HUD (overlay or docked inside existing layout):**
   - Displays the active `LintIssue` list with clear Red/Green badges and a prominent **"Auto-Fix for [Process]"** button (which executes the exact same tool VoiceOS calls).
   - Clicking an issue focuses/highlights that feature in the 3D viewport.
3. **Declutter Non-Essential UI:**
   - Hide or deprioritize `RaceHud.tsx` and any secondary/distracting chrome by default so the 3D viewport, Process Toggle, Linter HUD, and Voice/Command bar are the unmistakable stars of the screen.

### F. VoiceOS Integration (`voiceos/src/server.ts` & `voiceos/src/cards.ts`)
- Register `lint_for_process` and `auto_fix_for_process` in the VoiceOS server tool registry.
- Update VoiceOS system instructions so the agent acts as a **concise, high-signal hardware copilot**:
  - Spoken issue callouts and fix confirmations **must be ≤ 15 words** (zero rambling, low latency).
  - Natural phrases like *"check this for 3D printing"*, *"switch to CNC"*, *"fix it for laser cutting"*, or *"auto-fix"* must reliably map to the new tools.
- Update VoiceOS glance/result cards (`voiceos/src/cards.ts`) to show the live Red/Green lint status and applied parameter fixes.

---

## 3. Execution Constraints & Quality Bar

1. **Zero Faked Logic:** Every red highlight and every green pass must come from `src/core/linter.ts` evaluating real session/kernel geometry. If the user manually breaks the part again (e.g., *"set thickness to 1mm"*), it must immediately turn red again.
2. **Keyboard Fallback for Live Demos:** Wire a clean shortcut (e.g., `Alt+1/2/3` to switch `3D Print / Laser / CNC`, `Alt+F` to run Auto-Fix) in case a live microphone glitches during a presentation.
3. **Preserve Existing Functionality:** Keep core CAD modeling, DXF/STL export, and existing tests intact.
4. **Type-Safe & Clean:** Zero TypeScript errors, zero console errors during the full loop.

---

## 4. Step-by-Step Execution & Verification Checklist

Execute in this order and verify each step before moving on:

1. **Build `src/core/linter.ts`** with unit tests in `tests/linter.test.ts` verifying all 3 processes (`3d_print`, `laser_cut`, `cnc`) catch flaws and pass after applying patches.
2. **Wire `lint_for_process` & `auto_fix_for_process`** into `src/core/tools.ts`, `src/core/session.ts`, and `src/app/demo.ts`.
3. **Wire 3D Red/Green highlights** in `src/app/viewport/overlay.ts` and state in `src/app/store.ts`.
4. **Update UI (`TopBar.tsx`, Linter HUD, hide `RaceHud` by default)** so the workflow is clean and obvious within 2 seconds of loading the page.
5. **Update `voiceos/src/server.ts`** with the new tools and the strict ≤ 15-word voice response style.
6. **Run Verification:**
   - Run `npm run build` (or `tsc --noEmit`) and fix any type errors.
   - Run the unit test suite (`npm test` / `vitest`) including the new `tests/linter.test.ts`.
   - Verify the end-to-end demo flow: *Load Demo Part → Red highlights appear for `3D Print` → Auto-Fix morphs geometry to Green → Switch to `CNC` → Red corner highlight appears → Auto-Fix morphs to Green → Export works.*
7. **Summarize** all modified/created files and any remaining manual steps.