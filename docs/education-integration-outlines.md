# Units & CANtutor Integration Outlines for `terminal-x26`

This document outlines four ways to integrate **Units** (Ontario online high school) and **CANtutor** (1-on-1 AI tutoring) into the existing `terminal-x26` VoiceOS + MCP CAD web app (`src/app/`, `src/core/tools.ts`, `server/hub.mjs`, `voiceos/src/server.ts`).

---

## 1. Units "Create–Defend–Critique" CAD Mode

### Concept
Mirror Units' signature three-layer OSSD assessment model directly inside the CAD workspace so students don't just generate geometry—they prove mastery of it.

### Workflow Outline
1. **Create Phase:**
   * Student builds a parametric part by voice using existing MCP modeling tools (`src/core/tools.ts`).
   * The app enforces parametric-first authoring (named variables and expressions instead of raw magic numbers).
2. **Defend Phase (Oral Assessment):**
   * Once the model is complete, VoiceOS transitions into **Defense Mode**.
   * The agent inspects live model state (parameters, timeline steps, feature tree) and asks 2–3 targeted spoken questions (e.g., *"Why is `rib_thickness` bound to `wall_t * 0.6` instead of a fixed 2mm?"*).
   * Responses are transcribed, evaluated against actual model geometry, and logged to the session.
3. **Critique Phase (Spot the AI's Mistake):**
   * The app intentionally generates a flawed parametric part by injecting 1–3 subtle issues (e.g., an unclosed sketch loop, a thin wall below laser/3D-print limits, a missing kerf offset, or a broken formula dependency).
   * The student must diagnose and fix the AI's mistakes by voice using the DFM/diagnostics tools.

### Integration Touchpoints
* **UI (`src/app/components/`):** Mode toggle (`Build` | `Defend` | `Critique`) in `TopBar.tsx`; oral-defense prompt cards in `ResultCard.tsx`.
* **VoiceOS (`voiceos/src/server.ts`):** System prompt state machine for Defense & Critique rubrics.
* **Core/MCP (`src/core/tools.ts`):** Add `inject_design_flaw(flaw_type)` and `evaluate_defense_answer(question_id, transcript)`.

---

## 2. Ontario Math & Physics Parametric Labs (MCR3U / MHF4U / MCV4U / SPH3U)

### Concept
Connect `terminal-x26`'s parametric expression engine to Ontario high school STEM curriculum units, turning abstract equations into physical, exportable 3D/2D artifacts.

### Lab Outlines
* **MCV4U (Grade 12 Calculus & Vectors) — 3D Optimization:**
  * *Prompt:* Maximize the volume of an open-top sheet-metal box or enclosure given a fixed surface area constraint.
  * *CAD Flow:* Student defines constraint equations as parametric variables, sweeps dimensions in the viewport, and verifies the critical point visually and numerically.
* **MCR3U / MHF4U (Grade 11/12 Functions) — Equations to Geometry:**
  * *Prompt:* Generate parabolic reflectors, cam profiles, or wave-patterned brackets driven directly by algebraic or trigonometric functions.
  * *CAD Flow:* Sketch curves update live as students adjust amplitude, period, or vertex parameters by voice.
* **SPH3U / SPH4U (Grade 11/12 Physics) — Structural & Mechanical Labs:**
  * *Prompt:* Design a bridge truss, lever arm, or catapult bracket under load/angle constraints.
  * *CAD Flow:* Combine parametric geometry with simple rule-of-thumb DFM/structural checks (minimum cross-section, center-of-mass bounding check).

### Integration Touchpoints
* **Templates (`src/app/demo.ts` or new `src/app/labs.ts`):** Pre-configured starter labs tagged by OSSD course code (`MCR3U`, `MCV4U`, `SPH3U`).
* **Expression Engine (`src/core/`):** Support standard math functions (`sin`, `cos`, `sqrt`, `pow`, `pi`) in parametric variable evaluation.
* **Viewport (`src/app/viewport/`):** Live visual annotations for volume, surface area, and bounding-box dimensions (`dimensions.ts`).

---

## 3. Socratic 1-on-1 Tutor Mode (CANtutor Style)

### Concept
Add a **Tutor Toggle** that prevents VoiceOS from blindly one-shotting complex parts. Instead, the agent acts like a patient 1-on-1 engineering tutor guiding the student step by step.

### Workflow Outline
1. **Goal Decomposition:**
   * When a student says *"Build me a phone stand"*, VoiceOS replies with a scaffolded plan: *"Let's break this into 3 steps: first, define our base angle and phone thickness as parameters. What viewing angle do you want?"*
2. **Guided Parameter & Constraint Authoring:**
   * The agent nudges the student to name variables cleanly and relate dependent dimensions before executing any extrude or cut.
3. **Socratic DFM Debugging:**
   * When the geometry checker flags an issue (e.g., an unsupported 60° overhang or a wall thinner than 1.5mm), Tutor Mode highlights the region in the viewport and asks *"What happens if we try to 3D print this angle without supports?"* before offering the fix.
4. **Mastery & Hint Tracking:**
   * Track independent steps vs. hint-assisted steps inside `StepsPanel.tsx` so students (and teachers) can see where conceptual gaps occurred.

### Integration Touchpoints
* **VoiceOS (`voiceos/src/server.ts`):** Toggleable `tutor_mode` flag that enforces Socratic questioning and gates multi-step tool calls behind student confirmation.
* **UI (`src/app/components/StepsPanel.tsx`):** Badge each timeline step as `Independent`, `Guided`, or `AI-Assisted`.
* **Session State (`src/core/session.ts`):** Store hint counts and concept tags per session.

---

## 4. Units-Ready Portfolio & Audit Trail Export

### Concept
Units requires every course submission to include a **publishable portfolio artifact** backed by a **full audit trail** (revision history, AI interaction logs, and proof of authorship) for OSSD credit review.

### Export Bundle Contents ("Export Units Packet")
1. **Fabrication & CAD Files:**
   * Exported `.dxf` / `.stl` / `.step` geometry from `src/kernel/dxf.ts` and `src/kernel/core.ts`.
   * High-resolution viewport snapshot (`.png`) or embeddable 3D preview.
2. **Parametric Specification:**
   * Clean Markdown/JSON table of all `UserParameters`, formulas, units, and constraints.
3. **Revision & Authorship Audit Trail:**
   * Chronological log from `StepsPanel` showing every edit, rollback, and DFM issue resolved.
   * Full VoiceOS transcript (including **Defend** and **Critique** Q&A exchanges).
   * Summary metrics: total active build time, independent vs. hint-assisted steps, and DFM checks passed.

### Integration Touchpoints
* **Export Pipeline (`src/app/files.ts`):** Add a single-click `Export Units Packet (.zip / .md)` action alongside existing file exports.
* **Hub (`server/hub.mjs`):** Optional endpoint to persist or share a read-only portfolio link for teachers and hackathon judges.

---

## Recommended Hackathon Pitch Priority (Terminal X26)

| Priority | Feature | Why It Wins on Stage |
| :--- | :--- | :--- |
| **1 (Core Demo)** | **Create–Defend–Critique Mode** | Directly mirrors Units' flagship assessment model and showcases VoiceOS + DFM checks in a 90-second live demo. |
| **2 (Core Demo)** | **Units Portfolio Packet Export** | Produces a tangible, judge-ready artifact proving student authorship and OSSD credit readiness. |
| **3 (Stretch)** | **Socratic Tutor Toggle** | Cleanly demonstrates CANtutor's 1-on-1 coaching philosophy with minimal extra UI. |
| **4 (Stretch)** | **MCV4U Optimization Lab** | Great visual "aha!" moment showing live calculus-driven 3D geometry. |