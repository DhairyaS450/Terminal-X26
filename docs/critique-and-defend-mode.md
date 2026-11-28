# Critique & Defend Mode — `terminal-x26` Expansion Spec

## 1. Executive Summary

**Critique & Defend Mode** is a dedicated educational assessment mode built directly into the existing `terminal-x26` VoiceOS + MCP CAD web app.

Instead of asking a student to build a 3D part from a blank canvas—which is slow to demo and trivial to outsource to AI—the app flips the workflow to mirror **Units'** core mastery philosophy (*"build it, defend it, critique mediocre work"*):

1. **AI Sabotage (Load Flawed Part):** With one click, `terminal-x26` loads a realistic, pre-built parametric CAD part containing **2–3 deliberate, realistic engineering flaws** (DFM violations, hardcoded non-parametric dimensions, or clearance errors).
2. **Critique & Voice Fix:** The student inspects the 3D viewport, diagnoses the flaws, and fixes them hands-free using VoiceOS and `terminal-x26`'s existing MCP CAD tools. Real-time DFM checks flip each issue from **Red (Failed)** to **Green (Passed)**.
3. **Live Oral Defense (Uncheatable Verification):** Once the part passes all checks, VoiceOS reads the student's actual parameter diff from `StepsPanel` and asks **one targeted oral question** tied directly to the change they just made. The student defends their reasoning out loud and is graded live.
4. **1-Click "Units Verified Proof Card":** Passing the oral defense unlocks a shareable, judge- and teacher-ready artifact card bundling the fixed 3D snapshot, the Before/After parameter diff, the revision timeline, and the graded defense transcript.

---

## 2. How It Fits Into `terminal-x26`

This feature is designed as a **native mode** inside the existing architecture rather than a separate app:

```text
[ TopBar.tsx: Mode Toggle (Build | Critique & Defend) ]
                         |
                         v
[ src/app/demo.ts ] ---> Loads Flawed Parametric Preset
                         |
                         v
[ src/core/tools.ts ] -> Runs DFM & Parametric Audit -> [ overlay.ts (Red/Green 3D Highlights) ]
                         |
                         v (Student fixes via VoiceOS + MCP)
[ src/core/session.ts ]> Captures Parameter Diff & StepsPanel History
                         |
                         v
[ voiceos/src/server.ts ] -> Oral Defense Prompt + Live Rubric Grading
                         |
                         v
[ ProofCardModal.tsx ] -> 1-Click Shareable "Units Verified Proof Card"
```

---

## 3. Detailed Feature Breakdown

### A. Pre-Baked "Flawed AI Part" Presets
To guarantee a zero-flake demo and instant engagement, ship **two** rock-solid parametric presets:

1. **Preset 1 (Hero Demo): Laser-Cut 3mm Plywood L-Bracket**
   * *Flaw 1 (DFM — Thin Wall):* `wall_t = 1.2mm` (below the `2.5mm` minimum for structural 3mm plywood tabs).
   * *Flaw 2 (Parametric — Hardcoded Clearance):* Mounting hole diameter is hardcoded to `3.0mm` instead of bound to `bolt_dia + clearance` (`3.3mm` for an M3 bolt).
2. **Preset 2 (Backup / Stretch): 3D-Printed Motor Mount**
   * *Flaw 1 (DFM — Thin Flange):* `flange_t = 1.0mm` (below `2.0mm` minimum for PLA load bearing).
   * *Flaw 2 (Geometry — Tight Slot):* Shaft bore has `0.0mm` tolerance instead of `shaft_dia + 0.4mm`.

### B. Real-Time DFM & Parametric Diagnostics
After every MCP tool execution in Critique & Defend mode, run a deterministic rule check against the active model state:
* **Rule 1 (`MIN_WALL_THICKNESS`):** Fails if `wall_t < process_min_wall`.
* **Rule 2 (`PARAMETRIC_CLEARANCE`):** Fails if hole/slot diameter is hardcoded or `< bolt_dia + min_clearance`.
* **Visual Feedback:** Failed rules display as crisp red chips in an **Issue Banner** and trigger a red highlight on the offending geometry via `src/app/viewport/overlay.ts`. Passing rules animate to green.

### C. Live Oral Defense (VoiceOS State Machine)
When all DFM rules pass, the **"Defend Design"** button activates:
1. The client sends the session's **parameter diff** (e.g., `wall_t: 1.2mm -> 3.0mm`, `hole_dia: 3.0mm -> bolt_dia + 0.3mm`) to `voiceos/src/server.ts`.
2. VoiceOS asks **one sharp, specific question** grounded in the diff:
   * *Example:* *"You bound the mounting hole to `bolt_dia + 0.3mm` instead of typing `3.3mm`. Why does that matter if we swap to M4 hardware later?"*
3. The student responds by voice.
4. VoiceOS evaluates the transcript against a 3-point engineering rubric (**Correctness**, **Parametric Reasoning**, **Clarity**) and returns `{ passed: boolean, score: number, feedback: string }`.

### D. 1-Click "Units Verified Proof Card"
A clean modal overlay (printable / shareable) displaying:
* **Status Header:** `MASTERY VERIFIED` badge + Preset Title + Timestamp.
* **3D Snapshot:** Captured directly from the Three.js canvas.
* **Parameter Diff Table:** `Parameter | AI Flawed Value | Student Fixed Value | Status`.
* **Oral Defense Record:** The exact question asked, the student's spoken transcript, and the AI rubric feedback.
* **Audit Summary:** Total edits from `StepsPanel`, time to resolution, and "Ready for OCT Teacher Sign-Off" stamp.

---

## 4. Breakdown of Steps to Achieve a Level 10 Result (3 People / 4 Hours)

To hit a **10/10** (zero-bug live web app + unforgettable 1-minute demo), divide work cleanly across three parallel tracks with strict hourly checkpoints.

### Team Roles
* **Dev 1 — Core CAD, Presets & DFM Engine** (`src/core/tools.ts`, `src/app/demo.ts`, `src/core/session.ts`)
* **Dev 2 — VoiceOS Defense & Grading** (`voiceos/src/server.ts`, `server/hub.mjs`)
* **Dev 3 — Frontend Mode UI, 3D Highlights & Proof Card** (`src/app/store.ts`, `src/app/components/`, `src/app/viewport/overlay.ts`)

---

### Hour 1: Foundation & Contracts (0:00 – 1:00)
* **All (10 mins):** Lock the shared JSON contracts:
  * `DfmIssue`: `{ id, label, severity, passed, targetEntityId, hint }`
  * `DefenseResult`: `{ question, transcript, passed, feedback }`
* **Dev 1:** Build Preset 1 (*Laser-Cut L-Bracket*) with the 2 baked-in flaws in `src/app/demo.ts`. Write the deterministic `runDfmAudit(state)` function in `src/core/tools.ts`.
* **Dev 2:** Add `defense` mode handling to `voiceos/src/server.ts` with a system prompt that takes a parameter diff and outputs 1 concise spoken question.
* **Dev 3:** Add `mode: 'build' | 'critique'` and `dfmIssues` to `src/app/store.ts`. Add the mode toggle and **"Load Flawed AI Part"** button to `TopBar.tsx`.

**Checkpoint (1:00):** Clicking "Load Flawed AI Part" renders the broken L-Bracket and logs 2 failing `DfmIssue` objects in the console.

---

### Hour 2: Core Loop Wiring (1:00 – 2:00)
* **Dev 1:** Hook `runDfmAudit(state)` to run automatically after every parameter/feature edit in `src/core/session.ts` and track `initialParams` vs. `currentParams` for the diff.
* **Dev 2:** Implement the oral-defense grading endpoint/tool in `voiceos/src/server.ts` so the student's spoken answer returns `{ passed, feedback }` in under 2 seconds.
* **Dev 3:** Build the **DFM Issue Banner** (red/green pills) and wire `src/app/viewport/overlay.ts` to highlight failing faces/holes in red and clear them when fixed.

**Checkpoint (2:00):** Speaking two voice fixes updates the 3D bracket live, clears the red 3D highlights, and flips both DFM pills to green.

---

### Hour 3: Oral Defense & Proof Card (2:00 – 3:00)
* **Dev 1:** Add Preset 2 (*3D-Printed Motor Mount*) and edge-case protection so bad voice values can't crash the geometry kernel.
* **Dev 2:** Fine-tune VoiceOS turn-taking and latency (keep spoken question under 18 words; keep grading feedback under 15 words so the 1-minute demo stays snappy).
* **Dev 3:** Build `ProofCardModal.tsx` with canvas screenshot capture, the Before/After parameter diff table, the defense Q&A transcript, and the **"Mastery Verified"** badge.

**Checkpoint (3:00):** Full end-to-end loop works: Load Flawed Part → Fix by Voice → Pass Oral Defense → Open Proof Card.

---

### Hour 4: Polish, Stress-Test & 1-Minute Demo Recording (3:00 – 4:00)
* **0:00–0:25 (Visual Polish):** Add subtle micro-animations (green checkmarks, pulse on the unlocked "Defend" button, clean typography on the Proof Card).
* **0:25–0:40 (Dry Runs):** Run the full loop 3 times end-to-end. Add a hidden keyboard fallback (e.g., `Ctrl+Shift+D`) to advance states if a live mic glitches during judging.
* **0:40–1:00 (Record the 1-Minute Demo):** Capture a crisp, 60-second screen + voice recording following the script below.

---

## 5. The Level 10 One-Minute Demo Script

* **0:00 – 0:10 (The Hook):**
  > *"AI can generate CAD models in seconds—but it can't defend engineering decisions it didn't make. We added **Critique & Defend Mode** to Terminal X26."*
  * **Action:** Click **Critique Mode** → **Load Flawed AI Part**. The L-Bracket loads with two red DFM highlights.
* **0:10 – 0:30 (Critique & Voice Fix):**
  > *"The AI gave us a bracket with a paper-thin 1.2mm wall and a hardcoded 3mm bolt hole that won't fit an M3 screw. Let's fix it by voice."*
  * **Action:** Speak: *"Set wall thickness to 3 millimeters, and bind the mounting hole to bolt diameter plus 0.3 millimeters."*
  * **Visual:** The 3D part thickens, holes resize, red highlights disappear, and both DFM badges snap to **Green**.
* **0:30 – 0:50 (Live Oral Defense):**
  > *"Now the part passes—but did I actually understand why? Let's defend it."*
  * **Action:** Click **Defend Design**. VoiceOS asks: *"Why did you bind the hole to `bolt_dia + 0.3mm` instead of hardcoding 3.3mm?"*
  * **Action:** Answer out loud: *"So the clearance automatically scales if we switch to M4 bolts later."*
  * **Visual:** VoiceOS replies *"Spot on—mastery verified."* and unlocks the Proof Card.
* **0:50 – 1:00 (The Closer):**
  > *"One click generates a Units-ready Verified Proof Card—complete with the 3D snapshot, parameter diff, and oral defense transcript for instant teacher sign-off."*
  * **Action:** Click **View Proof Card**. Hold on the clean, verified artifact for 3 seconds.