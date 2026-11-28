# Extending Spoken Parts: Proactive DFM, File-to-Parametric Conversion & Optional Fusion 360 Bridge

## 1. Current Architecture Baseline & Invariants to Preserve

Spoken Parts already has a clean, battle-tested four-part pipeline:

```
VoiceOS --stdio MCP--> voiceos/src/server.ts --HTTP--> server/hub.mjs --WebSocket--> browser tab (src/app/)
```

Before extending the system, four core invariants in the existing codebase should be preserved:

1. **One Execution Funnel (`src/app/exec.ts`):** Typing, VoiceOS dictation (`CommandBar.tsx`), toolbar clicks (`act()` in `src/app/boot.ts`), transcript hooks, fast intents, and agent tool calls all become `ExecRequest` -> `handleExec()` -> `Session.run(commands, ptr)` (`src/core/session.ts`). New DFM fixes, file imports, and parameter edits must enter through this exact `Command` union (`src/core/types.ts`) so undo/redo, command chips (`src/app/chips.ts`), transcript history (`src/app/store.ts`), and dedup (`voiceTwin` / `takeHookRun`) work uniformly.
2. **Single Source of Truth for VoiceOS (`src/core/tools.ts`):** `TOOLS`, `SYNONYMS`, `coerceArg`, `planTool`, `INTENTS`, `ASR_VOCABULARY`, `PREVIEW`, `hookTakes`, and `buildManifest()` all live in `src/core/tools.ts`. `voiceos/src/server.ts` dynamically registers every tool from `TOOLS` with `zodShape(tool)`. Adding capabilities means extending `TOOLS` and `Command`—never hand-editing `voiceos/integration/voiceos.integration.json` separately.
3. **Shared Glance Card Format (`GlanceBlock`):** Both VoiceOS's notch (`voiceos/src/cards.ts` -> `_voiceos_glance.blocks`) and the browser overlay (`src/app/components/ResultCard.tsx`) render the exact same `GlanceBlock` primitives (`header`, `stats`, `keyValue`, `list`, `badges`). DFM alerts and conversion scorecards should emit standard `GlanceBlock[]` so they render identically on screen and in VoiceOS.
4. **Protocol-Versioned Local Hub (`server/hub.mjs` & `src/core/protocol.ts`):** `PROTOCOL` (currently `3`) is shared between `src/core/protocol.ts` and `server/hub.mjs` (verified by `tests/hub.test.mjs`) and checked by `staleHubMessage()` in `voiceos/src/hub.ts`. All wire additions below bump `PROTOCOL` to `4` cleanly.

---

## 2. Proactive Design-Issue Detection (Sketch Gaps, Thin Walls, Kerf & DFM)

Currently, Spoken Parts only checks wall thickness reactively when the user asks `"what is the smallest wall"` (`Command` `{ type: "inspect", q: "wall" }` -> `Session.inspect()` -> `KernelCore.wall()` using `thinnestSection()` in `src/core/geom.ts`, returning a single `WallReport` and emitting `{ ui: "mark" }` in `UiEffect`).

To make design-issue detection **proactive**, **process-aware**, and **one-phrase fixable**, we extend the core types, kernel worker, web UI, and VoiceOS cards/hooks as follows.

### 2.1 Core Types & Protocol Additions (`src/core/types.ts`, `src/core/protocol.ts`)

Add process profiles and structured diagnostics to `src/core/types.ts`:

```ts
export type DfmProfile = "laser" | "cnc" | "fdm" | "sheet_metal";

export interface DfmSettings {
  profile: DfmProfile;
  /** Laser/waterjet beam kerf in mm (default 0.2 for laser, 0.8 for waterjet). */
  kerfMm: number;
  /** Minimum allowable solid web/wall thickness in mm (default 1.5 laser / 1.0 cnc / 1.2 fdm). */
  minWallMm: number;
  /** Minimum internal endmill radius for CNC pocket corners (default 1.5 mm = 3 mm endmill). */
  toolRadiusMm: number;
  /** Minimum hole-edge clearance as a multiple of hole diameter (default 1.25). */
  holeEdgeFactor: number;
  /** Max unsupported overhang angle from vertical for FDM (default 45°). */
  maxOverhangDeg: number;
}

export type IssueRule =
  | "sketch_open_gap"
  | "sketch_overlap"
  | "sketch_self_intersect"
  | "thin_wall"
  | "kerf_narrow_slot"
  | "kerf_thin_bridge"
  | "hole_too_close_edge"
  | "hole_too_close_hole"
  | "cnc_sharp_internal_corner"
  | "blind_depth_breakthrough"
  | "fdm_overhang";

export interface IssueFix {
  label: string;        // Button label in UI, e.g. "Widen to 2.0 mm"
  phrase: string;       // Spoken hint, e.g. "fix the thin wall"
  commands: Command[];  // Executed through handleExec() -> atomic + undoable
}

export interface DesignIssue {
  id: string;           // Deterministic hash of rule + stepId + rounded anchor
  rule: IssueRule;
  severity: "error" | "warn" | "info";
  title: string;        // Short UI / card title ("Thin wall: 0.8 mm")
  say: string;          // One sentence safe to read aloud in VoiceOS
  detail: string;       // Threshold vs. measured value
  stepId?: string;      // Maps to Feature.id in StepsPanel
  at?: Vec3;            // 3D marker anchor (reuses UiEffect "mark" renderer)
  from?: Vec3;
  to?: Vec3;
  faces?: number[];     // Highlighted via ViewportApi.highlightFaces()
  edges?: number[];     // Highlighted via ViewportApi selection/overlay
  fix?: IssueFix;
}
```

In `src/core/protocol.ts`:
- Add `issues?: Pick<DesignIssue, "id" | "rule" | "severity" | "title" | "stepId">[]` and `dfmProfile?: DfmProfile` to `PartSummary` (populated by `summarize()`), keeping `TabStatus` well under `MAX_STATUS_BYTES` (512 KB in `server/hub.mjs`).
- Bump `SavedState.version` to `2` (optional `dfm?: DfmSettings`; `Session.load()` keeps full compatibility with `version: 1`).
- Extend `UiEffect` in `src/core/types.ts` with:
  ```ts
  | { ui: "highlightIssue"; issueId: string | null; faces?: number[]; edges?: number[]; at?: Vec3; from?: Vec3; to?: Vec3; label?: string; tone?: "bad" | "warn" }
  ```

### 2.2 Two-Tier Detection Engine (`src/core/dfm.ts`, `src/kernel/core.ts`, `src/kernel/worker.ts`)

Running a full mesh ray-cast synchronously inside `Session.commit()` would inflate the `heard -> built in X ms` latency bar (`TopBar.tsx`) and risk blowing VoiceOS's 430 ms `TRANSCRIPT_ANSWER_BY_MS` hook budget (`voiceos/src/server.ts`). Splitting checks into two tiers keeps voice latency untouched:

1. **Tier 1 — Fast Parametric & Sketch Checks (`src/core/dfm.ts`, synchronous, < 15 ms):**
   Runs immediately inside `Session.adopt()` on `this.features`, `this.steps`, and `this.geometry`:
   - **Sketch Gaps & Contour Hygiene** (for `ProfileFeature` imported from DXF/SVG, see §3): detects open endpoints ($0.001\text{ mm} < d < 1.0\text{ mm}$), duplicate overlapping segments, and self-intersecting loops. Generates `sketch_open_gap` with `fix.commands` to weld/close the gap.
   - **Hole-to-Edge & Hole-to-Hole Clearance:** Uses `FaceMeta` bounds + `HoleFeature` anchors (`holeAnchors()` math) and `PatternFeature`/`GridFeature` spacing (`dx`, `dy`, `pitch`) to flag `hole_too_close_edge` (web `< max(minWallMm, dia * holeEdgeFactor)`) and `hole_too_close_hole` (pitch - dia `< minWallMm`). Fix recipe adjusts `inset` or `spacing` via `{ type: "edit", target: { by: "step", step }, param: "inset" | "spacing", value }`.
   - **Kerf & Cutter Width Checks (`laser` / `cnc`):** Checks `SlotFeature.wid` and `PocketFeature` width/height against `kerfMm * 2` (`kerf_narrow_slot`) and `PocketFeature.r < toolRadiusMm` (`cnc_sharp_internal_corner`, offering a one-phrase fix to set `r = toolRadiusMm + 0.2`).
   - **Blind Depth Breakthrough:** Flags blind `HoleFeature`/`SlotFeature`/`PocketFeature` whose `depth` leaves `< minWallMm` remaining material against base thickness `t` (`blind_depth_breakthrough`).

2. **Tier 2 — Asynchronous B-Rep / Mesh DFM Scan (`src/kernel/core.ts` + `src/kernel/worker.ts`):**
   - Extend `KernelMethod` in `src/kernel/worker.ts` and `KERNEL_LIMITS` in `src/kernel/client.ts` with `"analyzeDfm"` (12 s timeout) and add `analyzeDfm(features: Feature[], settings: DfmSettings): Promise<DesignIssue[]>` to `Kernel` (`src/core/types.ts`).
   - Triggered from `onSessionChange()` in `src/app/boot.ts` after a 250 ms debounce, guarded by a monotonic build-generation counter so stale worker results are dropped if the user speaks again.
   - **Multi-Location Thin Walls:** Generalize `KernelCore.wall()` (`thinnestSection()` in `src/core/geom.ts`) to collect clustered thin-wall regions `< settings.minWallMm`, returning `from`/`to`/`at` and mapping hit triangles back to `PartGeometry.faceGroups` -> `faceStep` (`src/kernel/core.ts`) so each thin wall points to the exact `stepId` that caused it.
   - **Laser/Waterjet Kerf Bridge Check:** Reuses `profileFaces(shape)` from `src/kernel/dxf.ts` to measure minimum 2D clearance between adjacent inner cutouts and outer perimeter loops against `settings.kerfMm + settings.minWallMm` (`kerf_thin_bridge`).
   - **FDM Overhang Check:** Scans `topoOf(shape).infos` (`src/kernel/core.ts`) for downward faces where `dot(f.n, [0, 0, -1]) > cos(maxOverhangDeg)` at `z > min[2] + 0.1`, returning face indices for viewport tinting.

### 2.3 Surfacing Issues in Web App UI (`src/app/`)

| Component / File | Concrete Extension |
| :--- | :--- |
| **`src/app/store.ts`** | Add `dfm: { settings: DfmSettings; issues: DesignIssue[]; checking: boolean; activeIssueId: string | null }` to `AppState`, persisted in `localStorage` alongside `Prefs`. |
| **`src/app/components/TopBar.tsx`** | Add a **DFM status pill** next to `hub-pill` (`DFM ok` / `2 issues`, clicking toggles the Issues drawer in `StepsPanel`). Inside `Settings`, add a `Segmented` **Process** selector (`Laser`, `CNC`, `3D Print`, `Sheet Metal`) plus numeric kerf / min-wall presets. |
| **`src/app/components/StepsPanel.tsx`** | Show an amber/red indicator badge on each `StepRow` that owns a `DesignIssue` (`issue.stepId === step.id`). Add a collapsible **Design checks** section below `steps-list`: hovering/clicking an issue calls `vp.applyEffect({ ui: "highlightIssue", ... })` (reusing `highlightFaces` + 3D caliper line in `src/app/viewport/overlay.ts`), and each fixable row renders a **Fix** button invoking `act(issue.fix.commands)`. |
| **`src/app/components/ResultCard.tsx`** | No breaking changes needed—already supports `badges` (`tone: "warn" | "bad"`) and `list` rows with `badge`. Optionally add an interactive `action` row button so a pinned DFM `ResultCard` can run `act(commands)` on click. |
| **`src/app/exec.ts` & `src/app/bridge.ts`** | When `onSessionChange()` updates Tier 1 or Tier 2 `issues`, call `reportStatus(true)` so `server/hub.mjs` always holds the latest `PartSummary.issues`. |

### 2.4 Surfacing Issues Through VoiceOS & MCP (`src/core/tools.ts`, `voiceos/src/server.ts`, `voiceos/src/cards.ts`)

- **Passive Context Injection (`voiceos/src/cards.ts`):** Update `contextText(status)` (which VoiceOS injects into Agent Mode turns, capped at 2000 chars) to append a 1–3 line `Design issues:` summary whenever `part.issues?.length > 0` (e.g., `1. [warn] Thin wall 0.9 mm (step 3) — fixable`). Update `resultCard()` to append a compact warning badge row whenever a command introduces a *new* `error`/`warn` issue.
- **New `Command` Variants (`src/core/types.ts`):**
  - `{ type: "dfm_check"; profile?: DfmProfile; kerf?: number; minWall?: number; toolRadius?: number }`
  - `{ type: "dfm_profile"; profile: DfmProfile; kerf?: number; minWall?: number }`
  - `{ type: "fix_issue"; issueId?: string; rule?: IssueRule; all?: boolean }`
- **New MCP Tools (`src/core/tools.ts`):**
  - `check_dfm` (`profile?`, `kerf_mm?`, `min_wall_mm?`, `tool_diameter_mm?`) -> returns `DesignIssue[]`, spoken summary, viewport highlight `UiEffect`, and a `GlanceBlock[]` list card.
  - `fix_design_issue` (`issue_id?`, `issue?`: `"thin_wall" | "sketch_gap" | "kerf" | "sharp_corner" | "hole_clearance" | "all"`) -> executes the stored `IssueFix.commands` through `Session`, making every automated fix undoable with `"undo"`.
- **Fast Intents & ASR (`src/core/tools.ts`):** Add `INTENTS` for `"check DFM"`, `"check for laser cutting"`, `"fix the thin wall"`, `"fix that gap"`, `"fix all issues"`, and add `"kerf"`, `"DFM"`, `"thin wall"`, `"dogbone"`, `"overhang"`, `"sketch gap"` to `ASR_VOCABULARY`.

---

## 3. File-to-Parametric Conversion (DXF / SVG / STEP) & Voice-Guided Co-Building

Today, `src/kernel/dxf.ts` and `KernelCore.write()` only **export** DXF, STEP, and STL, and `server/hub.mjs` `POST /api/files` only **writes** exports to `exportDir`. We can add symmetric **import -> parametric promotion -> voice co-building** cleanly on top of the existing `Feature[]` model.

### 3.1 Extending `Feature[]` & Named Parameters (`src/core/types.ts`, `src/core/session.ts`)

Keep `StepsPanel.tsx`'s inline editing and `Session`'s deterministic replay intact while supporting imported geometry and cross-feature parameters:

```ts
export interface ParamDef {
  name: string;        // e.g. "mount_hole_dia", "plate_thickness"
  value: number;
  unit: "mm" | "deg" | "count";
  spec?: string;       // e.g. "M4"
}

export interface ProfileLoop {
  id: string;
  closed: boolean;
  role: "outer" | "hole" | "slot" | "pocket" | "open";
  /** Normalized 2D primitives in mm, centered on origin. */
  segments: (
    | { k: "line"; a: [number, number]; b: [number, number] }
    | { k: "arc"; c: [number, number]; r: number; a0: number; a1: number; ccw: boolean }
    | { k: "circle"; c: [number, number]; r: number }
  )[];
  gapMm?: number;      // Non-zero triggers Tier 1 `sketch_open_gap` DFM issue
}

export interface ProfileFeature extends FeatureBase {
  kind: "profile";
  sourceName: string;
  sourceFormat: "dxf" | "svg";
  outer: ProfileLoop;
  /** Non-promoted inner loops kept as raw cutouts; promoted ones become Hole/Slot/Pocket steps. */
  inner: ProfileLoop[];
  w: number;           // Editable overall X scale target (driven by `resize`)
  d: number;           // Editable overall Y scale target (driven by `resize`)
  t: number;           // Extrude thickness (driven by `resize` / "make it 5 thick")
}

export interface ImportedSolidFeature extends FeatureBase {
  kind: "imported";
  sourceName: string;
  /** Hub-staged file key in exportDir/.imports so kernel worker can reload STEP on restore. */
  fileKey: string;
  /** Scale/thickness overrides applied as direct offsets if hybrid mode is active. */
  thicknessDelta?: number;
}
```

- Extend `SavedState` (`src/core/protocol.ts`) and `Session` (`src/core/session.ts`) with optional `params?: Record<string, ParamDef>` and optional parameter bindings (`bindings?: Record<string, string>` mapping feature field -> param name, e.g., `f3.dia -> "mount_hole_dia"`). Changing a named parameter (`{ type: "set_param", name, value?, delta?, spec? }`) updates every bound feature in one `Session.commit()`.
- Update `StepsPanel.tsx` (`BASE_KINDS`, `DETAIL_RULES`) and `src/core/describe.ts` so `ProfileFeature` displays editable `w × d × t` numbers (and `ImportedSolidFeature` shows its filename and bounding dimensions).

### 3.2 File Staging & Upload Route (`server/hub.mjs`, `src/app/files.ts`, `src/app/App.tsx`)

Reuse the streaming safety infrastructure already written in `server/hub.mjs` (`receiveFile`, `safeFileName`, `MAX_FILE_BYTES`, `HUB_HEADER`):

1. Expand `FILE_EXTENSIONS` in `server/hub.mjs` from `["stl", "step", "dxf", "png", "json"]` to include `"svg"` and `"stp"`.
2. Add two hub routes in `handleApi()` (`server/hub.mjs`):
   - `POST /api/imports?name=<safeName>`: Streams an uploaded DXF/SVG/STEP file from the browser drag-and-drop handler into `<exportDir>/.imports/<uuid>-<name>`, returning `{ ok: true, fileKey, name, format, size }`.
   - `GET /api/imports/<fileKey>` (and `POST /api/imports/from-path` for local files explicitly named by the user in VoiceOS, restricted to `Documents`, `Downloads`, `Desktop`, or `exportDir`): Returns the raw bytes to the browser tab so the Web Worker can parse/import them without bloating WebSocket JSON frames (`MAX_WS_PAYLOAD = 4 MB`).
3. Add drag-and-drop support onto `ViewportHost` (`src/app/App.tsx`) and an **"Import DXF / SVG / STEP"** button in `EmptyState` (`src/app/components/Overlays.tsx`), both routing into `handleExec({ source: "typed", commands: [{ type: "import_file", ... }] })`.

### 3.3 Conversion Pipelines (`src/core/import2d.ts`, `src/kernel/step-import.ts`)

```mermaid
flowchart LR
    IN["DXF / SVG / STEP\n(Web Dropzone or VoiceOS Tool)"] --> HUB["server/hub.mjs\n/api/imports"]
    HUB --> ROUTE{"Format"}
    ROUTE -- "DXF / SVG" --> P2D["src/core/import2d.ts\nParse, Units, Gap Weld,\nCircle/Arc Fit, Nesting"]
    P2D --> PROMO2D["Promote to Feature[]\nPlate/Disc/Profile + Holes +\nSlots + Pockets + Patterns"]
    ROUTE -- "STEP / STP" --> W3D["src/kernel/step-import.ts\n(OpenCascade Worker)\nSTEPControl_Reader + topoOf()"]
    W3D --> PROMO3D{"Prismatic Match\n>= 95% Volume?"}
    PROMO3D -- "Yes" --> REBUILD["Pure Editable Feature[]\n(Plate/LBracket/Disc/Profile +\nHoles + Fillets + Pockets)"]
    PROMO3D -- "No (Freeform)" --> HYBRID["ImportedSolidFeature +\nRecognized Hole/Offset Controls"]
    PROMO2D --> SESS["Session.commit() +\nTier 1/2 DFM Audit"]
    REBUILD --> SESS
    HYBRID --> SESS
```

1. **DXF & SVG -> Editable Parametric `Feature[]` (`src/core/import2d.ts`):**
   - **Normalize & Heal:** Read DXF `$INSUNITS` (mm/in) or SVG `viewBox`/physical units; sample splines into arcs/lines; weld endpoint gaps `<= 0.25 mm`; flag remaining gaps (`0.25–2.0 mm`) as `sketch_open_gap` `DesignIssue`s rather than failing silently.
   - **Promote Primitives:**
     - Outer loop is axis-aligned rectangle (optionally with 4 equal corner arcs) -> emit `PlateFeature` (+ `FilletFeature` on `"vertical"` edges).
     - Outer loop is a single circle -> emit `DiscFeature`.
     - Complex outer contour -> emit `ProfileFeature` (extruded in `src/kernel/core.ts` via `r.draw()` / `BRepBuilderAPI_MakeWire`).
     - Inner closed circles -> group by radius, match closest `METRIC` clearance/tap size (`src/core/standards.ts`) as a suggestion, detect rectangular grids (`PatternFeature`) or bolt circles (`CircularPatternFeature`), and emit real `HoleFeature` steps!
     - Inner stadium loops -> `SlotFeature`; inner rounded rectangles -> `PocketFeature`.
   - Every promoted step immediately gets editable numbers in `StepsPanel.tsx`, face ownership tracking (`faceStep`), and voice editing (`"make all the M4 holes M5"`, `"make it 5 thick"`).

2. **STEP -> Editable Parametric `Feature[]` (`src/kernel/step-import.ts` inside `src/kernel/worker.ts`):**
   - Extend `Kernel` (`src/core/types.ts`) with `importStep(bytes: Uint8Array, mode: "auto" | "parametric" | "hybrid"): Promise<StepImportReport>`.
   - Uses OpenCascade's `STEPControl_Reader` (already available in `replicad-opencascadejs`) to load the B-Rep solid, then reuses `topoOf()` and `faceSigs()` (`src/kernel/core.ts`):
     - Finds the largest parallel planar face pair -> establishes primary plane & `thickness`.
     - Extracts cylindrical hole faces (axis perpendicular to base plane) -> groups coaxial counterbores/countersinks and bolt patterns -> `HoleFeature` + `PatternFeature`/`CircularPatternFeature`.
     - Extracts constant-radius edge fillets/chamfers (`geom === "CYLINDRE" | "TORUS"` tangent blends) -> `FilletFeature` / `ChamferFeature`.
     - Extracts outer silhouette via `profileFaces()` (`src/kernel/dxf.ts`) -> promotes to `PlateFeature`, `DiscFeature`, or `ProfileFeature`.
   - **Fidelity Gate:** Rebuilds the promoted `Feature[]` through `KernelCore.build()` and compares volume & bounding box against the original STEP solid. If `|ΔV| / V <= 0.02`, adopts the pure parametric `Feature[]` list; otherwise falls back to `ImportedSolidFeature` + parametric interface holes/offsets and shows a `ResultCard` / VoiceOS Glance scorecard (`99.4% match · 7 features extracted`).

### 3.4 Voice-Guided Parametric Co-Building

Extend the existing multi-turn UX primitives instead of inventing a separate chat sidebar:

- **Co-Build Prompt Queue (`src/app/store.ts` + `src/app/components/CommandBar.tsx`):** After an import (or when the user says *"help me build a motor bracket"*), `Session` can return a `followUp` prompt inside `ExecResult.data` (e.g., `["Extrude thickness? (default 3 mm)", "Snap four Ø4.4 mm holes to M4 clearance (4.5 mm)?", "Close 1 sketch gap (0.18 mm)?"]`).
- **`CommandBar.tsx` Continuation:** Reuse `CommandBar.tsx`'s `pending` ref (currently handling half-sentences like `"extrude this"` -> `"20"`) so short spoken answers (*"make it 4 mil and snap them to M4"*, *"yes, close the gap"*) resolve directly against the active co-build step.
- **VoiceOS Agent Co-Building (`voiceos/src/cards.ts` + `src/core/tools.ts`):** Include the active `coBuild` question in `contextText(status)` and expose:
  - `import_file` (`path`, `format?`, `thickness?`, `units?`, `mode?`: `"auto" | "parametric" | "hybrid"`)
  - `set_parameter` (`name`, `value?`, `delta?`, `screw_size?`)
  - Add `"import"`, `"SVG"`, `"parametric"`, `"convert"`, `"snap to M4"` to `ASR_VOCABULARY` and `INTENTS`.

---

## 4. Optional Fusion 360 Integration Bridged Through Our Existing Hub & MCP

Rather than running a second MCP server for Fusion 360 (which would duplicate tools, split `"undo"` / `"fillet"` fast intents in VoiceOS, and require managing two ports), **Fusion 360 connects as an optional backend peer on our existing `server/hub.mjs` (port `4517`) and shares `voiceos/src/server.ts` + `src/core/tools.ts`**.

### 4.1 Unified Topology (Single Hub, Single MCP Server)

```mermaid
flowchart TB
    VOS["VoiceOS\n(Agent Mode, Fast Intents, Hooks)"]
    MCP["voiceos/src/server.ts\n(Single stdio MCP Server,\nSingle src/core/tools.ts)"]
    HUB["server/hub.mjs (127.0.0.1:4517)\nPROTOCOL = 4\nRoutes /api/exec by Target"]

    subgraph WEB["Default Target: Browser Tab (/ws)"]
        APP["Spoken Parts Web App\n(OpenCascade WASM + Three.js +\nStepsPanel + DFM Feed)"]
    end

    subgraph FUS["Optional Target: Fusion 360 (/ws/fusion)"]
        BG["Python Add-in Daemon Thread\n(Outbound WS Client -> :4517/ws/fusion)"]
        MAIN["Fusion Main UI Thread\napp.fireCustomEvent('SpokenParts_Exec')\nCustomEventHandler + adsk.fusion"]
    end

    VOS <-- "stdio MCP" --> MCP
    MCP <-- "HTTP /api/*\n(x-spoken-parts: 1)" --> HUB
    HUB <-- "WS /ws" --> APP
    HUB <-- "WS /ws/fusion\n(x-spoken-parts: 1)" --> BG
    BG -- "Queue + fireCustomEvent" --> MAIN
    MAIN -- "Result + Event Signal" --> BG
```

### 4.2 Extending `server/hub.mjs` & `src/core/protocol.ts` (`PROTOCOL = 4`)

Minimal, surgical additions to `server/hub.mjs`:

1. **Second WebSocket Endpoint (`/ws/fusion`):**
   - In `server.on("upgrade")` (`server/hub.mjs`), allow `pathname === "/ws/fusion"` in addition to `pathname === "/ws"`.
   - Gate `/ws/fusion` with `localRequest(req) && req.headers[HUB_HEADER] === "1"` (a Python add-in sends `x-spoken-parts: 1` with no `Origin` header, matching the existing security posture of `/api/*`).
   - Hold a single `fusion` peer record using the **exact same** `queue`, `current`, `stuckJob()`, `pump()`, `heartbeat()`, and `remembered` (`requestId`) machinery that `tabs` already uses!
2. **Target Resolution (`target: "web" | "fusion" | "auto"`):**
   - Extend `ExecRequest` (`src/core/protocol.ts` & `validateExec()` in `server/hub.mjs`) with optional `target?: "web" | "fusion" | "auto"`.
   - Maintain `activeTarget: "web" | "fusion"` in the hub (defaults to `"web"`).
   - When `target === "auto"` (or omitted), the hub routes to `"fusion"` if Fusion is connected and either `activeTarget === "fusion"` or Fusion is currently focused; otherwise routes to `activeTab()` (the browser tab), preserving 100% existing behavior when Fusion isn't running.
   - Expose `POST /api/target` (`{ target: "web" | "fusion" }`) and `POST /api/fusion/sync` (pushes current browser `SavedState.features` + `params` to Fusion as a batch of native parametric commands!).
3. **Extended `HubStatus` (`src/core/protocol.ts`):**
   ```ts
   export interface FusionStatus {
     connected: boolean;
     focused: boolean;
     document: string | null;
     activeCommand: string | null;
     part: PartSummary | null;
     pointer: PointerSummary | null;
   }
   ```
   Add `fusion: FusionStatus | null` and `target: "web" | "fusion"` to `HubStatus`. Whenever Fusion sends a `status` frame over `/ws/fusion`, the hub broadcasts a lightweight `{ t: "fusion_status", fusion }` frame to open browser tabs so `TopBar.tsx` can display a live `Fusion linked` badge and mirror Fusion's steps/DFM issues in the web app.

### 4.3 Fusion 360 Add-in Wire Adapter (`fusion-addin/`)

As detailed in [fusion360-mcp-architecture.md](file:///C:/Users/iains/terminal-x26/docs/fusion360-mcp-architecture.md), the Fusion 360 Python add-in runs a daemon thread that connects outbound to `ws://127.0.0.1:4517/ws/fusion` and dispatches every incoming `{ t: "exec", id, commands, text, deadline }` onto Fusion's UI thread via `app.fireCustomEvent("SpokenParts_Exec", req_id)`.

Because the hub already delivers our normalized `Command[]` union (`src/core/types.ts`), the Fusion add-in only implements a **Command-to-`adsk.fusion` translator**:

| Spoken Parts `Command` (`src/core/types.ts`) | Native Fusion 360 Execution (Main Thread) |
| :--- | :--- |
| `{ type: "create", shape: "plate" \| "lbracket" \| "disc", ... }` | Create `UserParameters` (`plate_length`, `plate_width`, `plate_thickness`), constrained XY/XZ sketch, `ExtrudeFeature` |
| `{ type: "extrude", dist, face }` | Resolve `ui.activeSelections` (for `"pointer"`) or directional planar `BRepFace`, create `ExtrudeFeature` bound to parameter |
| `{ type: "hole", spec, dia, fit, cbore, csink, depth, where }` | Create sketch points on selected/top face, create `HoleFeature` using `METRIC` clearance/tap dimensions + `UserParameters` |
| `{ type: "fillet" \| "chamfer", r \| d, edges }` | Resolve selected `BRepEdge`s (or class filter `"vertical"`, `"top"`, `"outline"`), create `FilletFeature` / `ChamferFeature` |
| `{ type: "edit" \| "resize" \| "set_param" }` | Mutate `design.userParameters.itemByName(...).expression` and call `design.computeAll()` |
| `{ type: "dfm_check" \| "fix_issue" }` | Run Fusion sketch/B-Rep checks (`isFullyConstrained`, wall/corner/interference checks) + highlight via `CustomGraphics` |
| `{ type: "import_file", fileKey, format }` | Fetch bytes from `GET http://127.0.0.1:4517/api/imports/<fileKey>`, run `ImportManager` / native sketch rebuild |
| `{ type: "export", formats }` | Run Fusion `ExportManager` directly into `exportDir` and return `WireFile[]` paths for VoiceOS Slack/Drive handoff |

### 4.4 VoiceOS Hook Gate & Tool Integration (`src/core/tools.ts`, `voiceos/src/server.ts`)

- **Fusion Focus Detection (`src/core/tools.ts`):** Add `isFusionApp(app: HookApp | null | undefined)` (matching `fusion360`, `autodesk fusion`, `com.autodesk.mas.fusion360`) and add Fusion's bundle/process names to `DICTATION_APPS`.
- **Update `hookTakes()` & `meantForAnotherApp()` (`src/core/tools.ts`):** When `status.fusion?.connected` is true and `isFusionApp(front)` matches, treat Fusion as an active Spoken Parts surface just like a focused browser tab—routing `onTranscript` in `voiceos/src/server.ts` with `target: "fusion"`!
- **One New Tool (`src/core/tools.ts`):** Add `cad_target` (`action: "status" | "use_web" | "use_fusion" | "sync_to_fusion"`) so the user can say:
  - *"Send this part to Fusion"* -> replays `session.features` into Fusion 360 as native parametric features.
  - *"Switch to Fusion"* / *"Switch back to Spoken Parts"* -> flips `activeTarget` in `server/hub.mjs` without restarting VoiceOS or the hub.
- **`voiceos/src/hub.ts` Fallback:** Update `hasTab()` / `openStatus()` to recognize a connected Fusion session (`hasTarget(status) = hasTab(status) || !!status?.fusion?.connected`), so VoiceOS commands work even if the user closed the browser tab and is only running Fusion 360 + the hub!

---

## 5. File-by-File Implementation Map & Phased Rollout

### File Change Matrix

| Layer | Existing Files to Extend | New Files to Add |
| :--- | :--- | :--- |
| **Core Model & Tools** | `src/core/types.ts`, `src/core/protocol.ts` (`PROTOCOL = 4`), `src/core/session.ts`, `src/core/tools.ts`, `src/core/parser.ts`, `src/core/describe.ts` | `src/core/dfm.ts`, `src/core/import2d.ts` |
| **Geometry Kernel** | `src/kernel/core.ts`, `src/kernel/worker.ts`, `src/kernel/client.ts`, `src/kernel/dxf.ts` | `src/kernel/step-import.ts` |
| **Local Hub** | `server/hub.mjs` (`/ws/fusion`, `/api/imports`, `/api/target`, `PROTOCOL = 4`) | — |
| **VoiceOS MCP Server** | `voiceos/src/server.ts`, `voiceos/src/cards.ts`, `voiceos/src/hub.ts` | — |
| **Web App UI** | `src/app/store.ts`, `src/app/boot.ts`, `src/app/exec.ts`, `src/app/bridge.ts`, `src/app/chips.ts`, `src/app/files.ts`, `src/app/App.tsx`, `src/app/components/TopBar.tsx`, `src/app/components/StepsPanel.tsx`, `src/app/components/CommandBar.tsx`, `src/app/components/Overlays.tsx`, `src/app/viewport/overlay.ts` | `src/app/components/IssuesPanel.tsx` (or section inside `StepsPanel.tsx`) |
| **Optional Fusion Add-in** | — | `fusion-addin/SpokenPartsBridge/` (`SpokenPartsBridge.py`, `ws_client.py`, `commands.py`, `dfm.py`) |

### Phased Rollout & Verification Gates

1. **Stage 1 — Proactive DFM & Sketch Diagnostics (Web + VoiceOS):**
   - Implement `DesignIssue`, `DfmSettings`, Tier 1 checks (`src/core/dfm.ts`), Tier 2 worker `analyzeDfm`, `StepsPanel`/`TopBar` UI, and `check_dfm` + `fix_design_issue` in `src/core/tools.ts`.
   - **Verify:** `npx vitest run` (unit tests for kerf/thin-wall/gap rules + `tests/tools.test.ts`), `node voiceos/build.mjs && node voiceos/validate.mjs`, `node voiceos/verify.mjs --mock-hub`.
2. **Stage 2 — DXF / SVG / STEP File-to-Parametric & Co-Building:**
   - Implement `/api/imports` in `server/hub.mjs`, `src/core/import2d.ts`, `src/kernel/step-import.ts`, `ProfileFeature` + `ImportedSolidFeature` + named `params`, drag-and-drop UI, `CommandBar` co-build continuation, and `import_file` + `set_parameter` tools.
   - **Verify:** Fixture tests converting sample DXF/SVG/STEP plates & brackets into editable `Feature[]` with `< 2%` volume delta; `node tests/hub.test.mjs` for upload size/name/path security; `npm run e2e`.
3. **Stage 3 — Optional Fusion 360 Bridge on Existing Hub:**
   - Bump `PROTOCOL = 4`, add `/ws/fusion` + target routing + `sync_to_fusion` in `server/hub.mjs`, update `isFusionApp` / `hookTakes` / `cad_target` in `src/core/tools.ts`, and add the outbound Python `fireCustomEvent` add-in in `fusion-addin/`.
   - **Verify:** Mock Fusion WebSocket peer test in `tests/hub.test.mjs` (verifying `/ws/fusion` auth, single-flight queue, `requestId` dedup, fallback to web tab when Fusion disconnects), `npm run sim` regression run, and live Fusion 360 smoke test for voice create -> DFM check -> `"send this part to Fusion"`.
