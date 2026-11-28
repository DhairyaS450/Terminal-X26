# VoiceOS + Autodesk Fusion 360 MCP Web App Architecture

> **Note (current code):** the MCP server is no longer a stdio process. It runs inside the hub and is served over HTTP at `http://127.0.0.1:4517/mcp` (`voiceos/src/mcp.ts`, see CLAUDE.md). Read every "stdio" below as that endpoint; do not add a stdio server.

## 1. Executive Summary

This specification defines the architecture for a **VoiceOS + Autodesk Fusion 360** companion web application and Model Context Protocol (MCP) integration. It extends the *"mouse says where, voice says what and how much"* workflow from browser-based CAD into Autodesk Fusion 360's native B-Rep parametric kernel while adding a live companion web dashboard for visual telemetry, proactive manufacturability (DFM) feedback, and 2D/3D file-to-parametric conversion.

### Core Design Goals

1. **Zero-Crash Main-Thread Safety:** Respect Fusion 360's single-threaded UI/API model using a daemon-thread transport paired with `adsk.core.Application.fireCustomEvent` and correlated request/response transactions.
2. **True Parametric Modeling by Voice:** Every voice command creates named `UserParameters`, constrained sketches, and native timeline features rather than uneditable dead geometry.
3. **Proactive Design Guardrails:** Automatically inspect sketch constraints, timeline health, and manufacturing rules (CNC, FDM/SLA, sheet metal) after every change, streaming issues to both the web UI and VoiceOS Glance cards with one-phrase fixes.
4. **File-to-Parametric Ingestion:** Convert legacy DXF, SVG, and STEP files into constrained, parameter-driven Fusion 360 sketches and features with geometric fidelity verification.
5. **Dual-Path Low-Latency VoiceUX:** Route short deterministic commands through the VoiceOS transcript hook / fast intents (< 150 ms) and complex multi-step design intent through the VoiceOS agent over stdio MCP.

---

## 2. Four-Layer Data Flow & Fusion `fireCustomEvent` Bridge

Autodesk Fusion 360 embeds a CPython runtime where `adsk.core` and `adsk.fusion` objects are bound to the **main UI thread**. Invoking CAD API methods directly from a background HTTP or WebSocket thread causes undefined behavior or hard application crashes. To bridge asynchronous MCP tool calls and live web app telemetry safely into Fusion, the system uses a strict **4-layer architecture**.

```mermaid
flowchart TB
    subgraph L1["Layer 1: VoiceOS & Companion Web App"]
        VOS["VoiceOS Client\n(Transcript Hook / Fast Intents / Agent)"]
        WEB["Companion Web App\n(React + Vite Dashboard,\nDFM Feed, File Dropzone)"]
    end

    subgraph L2["Layer 2: Local MCP Server & Orchestration Hub"]
        MCP["VoiceOS MCP Server\n(stdio JSON-RPC, Bun/Node)"]
        HUB["Local Relay Hub\n(127.0.0.1 HTTP + WebSocket,\nParser, CAD Preprocessor, DFM Rules)"]
    end

    subgraph L3["Layer 3: Fusion 360 Add-in Daemon Thread"]
        BG["Python Add-in Background Worker\n(Async WS/HTTP Client,\nCorrelation Map, threading.Event Waiters)"]
    end

    subgraph L4["Layer 4: Fusion 360 Main UI Thread"]
        EVT["app.fireCustomEvent(EVENT_ID, payload)"]
        HDLR["CustomEventHandler.notify()\n(Single-Flight Lock + Undo Group)"]
        API["adsk.fusion Parametric Kernel\n(Sketches, Features, Parameters, B-Rep)"]
    end

    VOS <-- "stdio MCP\n(Tools, Resources, Glance Cards)" --> MCP
    MCP <-- "Local HTTP / WS" --> HUB
    WEB <-- "WebSocket\n(State, DFM, File Uploads)" --> HUB
    HUB <-- "Persistent WS / Loopback HTTP\n(127.0.0.1:4520)" --> BG
    BG -- "1. Queue + fireCustomEvent" --> EVT
    EVT -- "2. Qt Event Loop Dispatch" --> HDLR
    HDLR -- "3. Execute API + Inspect" --> API
    API -- "4. Result + Signal Event" --> BG
```

### Layer Responsibilities

| Layer | Runtime | Owns | Does NOT Own |
| :--- | :--- | :--- | :--- |
| **Layer 1: VoiceOS & Companion Web App** | VoiceOS Desktop + Browser (React/TypeScript) | Voice capture, confirmation cards, Notch/Glance display, live parameter table, DFM issue feed, DXF/SVG/STEP upload UI | CAD geometry state or direct Fusion sockets |
| **Layer 2: Local MCP Server & Hub** | Bun/Node.js (`127.0.0.1`) | MCP stdio protocol, VoiceOS transcript hook fast-path parser, tool schema validation, file pre-processing (DXF/SVG normalization), WebSocket fan-out to Web App, request serialization | B-Rep topology or Fusion object handles |
| **Layer 3: Fusion Add-in Daemon Thread** | Fusion embedded CPython (`threading.Thread`, `daemon=True`) | Persistent WebSocket (or loopback HTTP/SSE) link to Hub, JSON serialization, correlation ID table, timeout watchdogs, event-buffer coalescing | Any call to `adsk.fusion` or `adsk.core.UserInterface` |
| **Layer 4: Fusion Main UI Thread** | Fusion Qt Main Loop (`CustomEventHandler`) | All `adsk.core` / `adsk.fusion` reads & mutations, `ui.activeSelections` resolution, undo transaction wrapping, viewport `CustomGraphics` highlights, post-op diagnostics | Blocking network I/O or long CPU loops without yield |

### The `fireCustomEvent` Request/Response Lifecycle

```mermaid
sequenceDiagram
    participant V as VoiceOS / Web App
    participant H as Local MCP Hub
    participant D as Fusion Daemon Thread
    participant M as Fusion Main Thread (CustomEventHandler)
    participant K as adsk.fusion Kernel

    V->>H: tools/call ("create_hole", {diameter: "M4", target: "selection"})
    H->>H: Validate schema, assign reqId, enqueue single-flight
    H->>D: WS frame {reqId, op: "create_hole", args, timeoutMs: 8000}
    D->>D: pending[reqId] = {event: threading.Event(), result: None}
    D->>M: app.fireCustomEvent("VoiceOS_Fusion_Exec", json(req))
    D->>D: pending[reqId].event.wait(timeout=8.0)
    Note over M: Fusion main loop delivers CustomEventArgs
    M->>K: Resolve activeSelections -> entityTokens
    M->>K: Execute inside grouped Undo transaction
    M->>K: Run incremental Sketch/DFM delta check
    M->>D: pending[reqId].result = response; event.set()
    D->>H: WS response {reqId, ok: true, data, diagnostics, stateDelta}
    H-->>V: Broadcast stateDelta + issues to Web App
    H->>V: MCP ToolResult + _voiceos_glance card
```

### Main-Thread Bridge Engineering Rules

1. **Event Registration & Teardown:** Register custom events (`VoiceOS_Fusion_Exec`, `VoiceOS_Fusion_Highlight`) once in `run(context)` via `app.registerCustomEvent(id)` and always unregister + join/signal the daemon thread in `stop(context)` to avoid zombie handlers across add-in reloads.
2. **Thread-Safe Handoff:** Never pass raw Fusion objects across threads. Layer 3 writes immutable JSON envelopes into a `queue.Queue` (or keyed dict guarded by a `threading.Lock`) and invokes `app.fireCustomEvent(EVENT_ID, req_id)`. Passing only `req_id` as `additionalInfo` avoids large string copies across Qt's event queue.
3. **Single-Flight Execution & Idempotency:** The Hub enforces a single in-flight mutating command per active Fusion document. Read-only queries (selection state, parameter list, viewport screenshot) may execute between mutations, while mutating commands carry a `requestId` so timed-out requests are never replayed unexpectedly.
4. **Atomic Undo Grouping:** Multi-step parametric operations (e.g., create sketch + add constraints + extrude + assign `UserParameters`) execute inside a Fusion command transaction or capture the pre-op `timeline.markerPosition` so *"undo"* reverts the entire spoken intent in one step.
5. **Re-Entrancy & Modal Dialog Guard:** If a user currently has a modal Fusion dialog open (e.g., manually editing an Extrude dialog), `ui.activeCommand` is checked in the main-thread handler. Mutations return a structured `BUSY_MODAL_COMMAND` error with a clear spoken message rather than corrupting the active command stack.
6. **Push Telemetry Coalescing:** Fusion UI events (`activeSelectionChanged`, `commandTerminated`, `documentActivated`) are debounced (100–250 ms) on the main thread, serialized to lightweight JSON summaries (never full B-Rep meshes), and pushed onto an outbound queue drained by Layer 3.

---

## 3. Voice-Driven Parametric CAD Tools

### Multimodal Deictic Resolution ("This", "These", "Here")

Voice alone struggles with 3D spatial addressing; mouse alone struggles with rapid parameter entry. Layer 4 continuously mirrors Fusion's live selection context to the Hub:

- **Active Selection Snapshot:** Every `activeSelectionChanged` event exports selected entities as stable `entityToken` strings along with semantic metadata:
  - `BRepFace`: plane normal, surface type (`Plane`, `Cylinder`, `Cone`, `Torus`), area, parent body/component name.
  - `BRepEdge`: curve type (`Line3D`, `Circle3D`, `Arc3D`), length/radius, adjacent face convexity (`convex` / `concave` — critical for distinguishing fillets vs. chamfers).
  - `SketchPoint` / `SketchCurve`: parent sketch name, local 2D coordinates, constraint status.
  - `ConstructionPlane` / `Origin`: axis/plane identifier.
- **Spatial Anchoring:** When the user says *"put an M4 counterbored hole here"* or *"fillet these 2 mil"*, the Hub resolves deictic pronouns (`this`, `these`, `here`) against the freshest `entityToken` snapshot (with a staleness check if the selection changed after speech onset).

### Parameter-First Modeling Strategy

All geometry-creating tools create or reference named **`UserParameters`** (`design.userParameters`) instead of baking literal constants:

| Spoken Phrase | Parametric Action in Fusion 360 | Named Parameters Created / Bound |
| :--- | :--- | :--- |
| *"Start a plate 120 by 80, 4 thick"* | Create XY sketch, centered rectangle constrained to origin, Extrude `NewBodyFeatureOperation` | `plate_length = 120 mm`, `plate_width = 80 mm`, `plate_thickness = 4 mm` |
| *"M4 clearance holes in the four corners, 10 from the edge"* | Create sketch on top face, project perimeter, place 4 points constrained with `edge_inset`, create `HoleFeature` using ISO M4 standard clearance (`4.5 mm`) | `corner_hole_dia = 4.5 mm`, `corner_hole_inset = 10 mm` |
| *"Fillet the vertical corners 6 mil"* | Filter `BRepEdge`s parallel to face normal or use active selection, apply `FilletFeature` | `corner_fillet_r = 6 mm` |
| *"Make the plate 20 longer and thicken it to 5"* | Update `UserParameters` directly (`plate_length = 140 mm`, `plate_thickness = 5 mm`), trigger `design.computeAll()` | Mutates existing parameters; zero duplicate features |
| *"Pattern that hole 3 by 2 at 25 by 20"* | Identify last/selected `HoleFeature`, create `RectangularPatternFeature` bound to parameter expressions | `pat_x_qty = 3`, `pat_x_dist = 25 mm`, `pat_y_qty = 2`, `pat_y_dist = 20 mm` |

### Dual-Path VoiceOS Routing

```mermaid
flowchart LR
    SPEECH["Spoken Utterance"] --> HOOK{"VoiceOS Transcript Hook\n(500 ms hard budget)"}
    HOOK -- "Deterministic CAD grammar\n& Fusion focused" --> FAST["Local Deterministic Parser\n-> Direct Hub Exec\n(~30–120 ms)"]
    HOOK -- "Ambiguous / Multi-step /\nCross-app / Destructive" --> AGENT["VoiceOS Agent Mode\n(LLM + MCP Tools)"]
    AGENT -- "Safe Read / Parametric Edit" --> EXEC["MCP Tool Call -> Fusion"]
    AGENT -- "Destructive / Export / Share" --> CARD["VoiceOS Confirmation Card\n(Approve / Decline)"]
    CARD -- "Approved" --> EXEC
```

- **Fast Path (Transcript Hook & Fast Intents):** Deterministic phrases (*"undo"*, *"top view"*, *"fillet these 2 mm"*, *"extrude this 15"*) bypass the LLM when Fusion or the Companion Web App is in front, executing immediately and replying in the VoiceOS notch.
- **Agent Path (MCP Tool Calling):** Open-ended engineering requests (*"add mounting bosses for a Raspberry Pi 5 centered on the bottom floor with 2.5 mm walls"*, *"check if this is CNC machinable with a 6 mm endmill and fix any tight internal corners"*) invoke the LLM, which reads MCP resources, plans multi-tool sequences, and displays confirmation cards for destructive or external-sharing actions.

---

## 4. Proactive DFM & Sketch Issue Detection

Rather than waiting for the user to ask for a design review, the architecture embeds a **continuous post-operation diagnostic loop** that catches sketch fragility and manufacturability defects the moment they are introduced.

### Inspection Pipeline

1. **Trigger:** Fires asynchronously after every mutating MCP command and on Fusion `commandTerminated` (for manual mouse edits), debounced at 300 ms so rapid dragging does not thrash the kernel.
2. **Tier 1 — Fast Structural & Sketch Checks (< 50 ms, main thread):**
   - Runs immediately inside Fusion on the active/modified sketch and timeline tail.
3. **Tier 2 — Incremental Geometric DFM Checks (50–400 ms, main thread / cached B-Rep):**
   - Runs on modified `BRepBody` instances only (tracked via body revision/change hash) against the active **Manufacturing Process Profile** (`cnc_3axis`, `fdm_3dp`, `sla_3dp`, `sheet_metal`, `injection_mold`) selected in the Web App or by voice.
4. **Delivery & Highlighting:**
   - Structured `DesignIssue[]` payloads stream over WebSocket to the Companion Web App's **Live DFM Feed**.
   - High-severity regressions surface as non-blocking VoiceOS Glance alerts (*"Warning: wall between M4 hole and left edge dropped to 1.1 mm — below 2.0 mm CNC minimum. Say 'fix thin wall' to adjust."*).
   - Clicking an issue in the Web App or asking *"show me the sharp corners"* triggers `VoiceOS_Fusion_Highlight` to render color-coded `CustomGraphics` overlays (red = error, amber = warning) directly on the offending Fusion faces/edges/sketch curves.

### Diagnostic Rule Catalog

#### A. Sketch Health Diagnostics
| Rule ID | Condition Checked in Fusion API | Severity | Auto-Fix Recipe |
| :--- | :--- | :--- | :--- |
| `SKETCH_UNDERCONSTRAINED` | `not sketch.isFullyConstrained`; counts unconstrained `SketchCurve` & `SketchPoint` entities | Warning | Lock/anchor origin point, auto-dimension key extents into `UserParameters` |
| `SKETCH_OPEN_LOOP` | Endpoint proximity clustering detects micro-gaps ($0.001\text{ mm} < d < 0.5\text{ mm}$) preventing closed `Profile` formation | Error | Snap/coincident-constrain gap endpoints or add closing segment |
| `SKETCH_DUPLICATE_OVERLAP` | Overlapping collinear/concentric curves sharing identical span | Warning | Deduplicate redundant curves while preserving constraints |
| `SKETCH_BROKEN_PROJECTION` | Projected/referenced sketch entities with lost upstream B-Rep reference (`isReference` stale) | Error | Break link and re-constrain to current face/origin |
| `SKETCH_DEGENERATE_GEOMETRY` | Curves shorter than `0.05 mm` or zero-area profiles | Warning | Remove degenerate segments and heal adjacent endpoints |

#### B. Process-Aware DFM Diagnostics
| Rule ID | Process Profile | Detection Method | Threshold (Default) | Voice Remediation |
| :--- | :--- | :--- | :--- | :--- |
| `DFM_THIN_WALL` | All | Opposite-normal `BRepFace` proximity / ray-cast thickness sampling | CNC: `< 1.0 mm` (Al) / `< 1.5 mm` (plastic); FDM: `< 1.2 mm` | *"Thicken that wall to 2 mil"* (`OffsetFace` / parameter bump) |
| `DFM_SHARP_INTERNAL_CORNER` | `cnc_3axis` | Concave `BRepEdge` parallel to setup Z with radius `< toolRadius` | Tool radius `3.0 mm` (6 mm endmill) | *"Add 3.2 mm fillets"* or *"add dogbone reliefs"* |
| `DFM_DEEP_POCKET` | `cnc_3axis` | Pocket depth vs. minimum internal corner radius aspect ratio | Depth `> 4 × corner_diameter` | Suggest larger corner radius or stepped pocket |
| `DFM_HOLE_EDGE_DISTANCE` | CNC / Sheet Metal | Cylindrical hole axis distance to nearest exterior face | `< 1.5 × D` (from hole edge) | Shift hole inset parameter inward |
| `DFM_NONSTANDARD_HOLE` | `cnc_3axis` | Cylindrical hole diameter vs. standard metric/imperial drill & tap table | Deviation `> 0.05 mm` from standard | *"Snap hole to M4 clearance (4.5 mm)"* |
| `DFM_OVERHANG_ANGLE` | `fdm_3dp` | Downward-facing `BRepFace` angle vs. build Z axis (`dot(n, -Z)`) | `> 45°` from vertical without support | Suggest chamfer/45° self-supporting lead-in or reorientation |
| `DFM_SHEET_BEND_PROXIMITY` | `sheet_metal` | Hole/slot edge distance to adjacent bend tangent line | `< 2.5 × thickness + bendRadius` | Shift cutout away from bend zone |
| `DFM_INTERFERENCE` | Multi-body / Assembly | `design.analyzeInterference(input)` non-empty `InterferenceResult` | Any overlap `> 0.01 mm³` | Highlight intersecting volume; offer boolean cut or clearance offset |
| `TIMELINE_HEALTH_ERROR` | All | `TimelineObject.healthState` in `{ErrorFeatureHealthState, WarningFeatureHealthState}` | Any failed feature | Surface root cause feature & offer rollback or re-selection |

---

## 5. DXF / SVG / STEP File-to-Parametric Conversion

Engineers routinely receive legacy 2D profiles (DXF/SVG) or dumb 3D solids (STEP) that cannot be cleanly edited by voice because they lack parameters and constraints. The architecture provides a staged **File-to-Parametric Ingestion Pipeline** initiated either via drag-and-drop in the Companion Web App or by voice (*"import `motor-mount.dxf` and turn it into a 4 mm parametric plate"*).

```mermaid
flowchart LR
    DROP["Web App Dropzone /\nVoice File Path"] --> DETECT{"Format Router\n(Hub Layer 2)"}
    DETECT -- "DXF / SVG" --> PRE2D["2D Normalizer & Healer\n(Units, Gap Weld, Spline->Arc,\nContour Nesting)"]
    PRE2D --> PRIM2D["2D Primitive & Constraint Inference\n(Rectangles, Circles, Slots,\nSymmetry, Equal Radii)"]
    PRIM2D --> FUS2D["Fusion Native Sketch Builder\n+ UserParameters + Extrude"]

    DETECT -- "STEP / STP" --> IMP3D["Fusion ImportManager\n(Staging Component)"]
    IMP3D --> REC3D["B-Rep Feature Recognizer\n(Base Plate, Holes, Fillets,\nPockets, Chamfers)"]
    REC3D --> MODE{"Complexity Gate"}
    MODE -- "Prismatic / Sheet Metal\n(>= 90% recognized)" --> REBUILD["Parametric Rebuild\n(Native Timeline + UserParams)"]
    MODE -- "Freeform / Organic" --> HYBRID["Hybrid Parameterization\n(BaseFeature + Driven OffsetFace /\nHole Interface Params)"]
    REBUILD --> VERIFY["Geometric Fidelity Diff\n(Volume, BBox, Surface Deviation)"]
    HYBRID --> VERIFY
    FUS2D --> VERIFY
    VERIFY --> DFM["Proactive DFM + Sketch Audit"]
```

### 5.1 DXF / SVG to Parametric Sketch & Solid

1. **Hub-Side Pre-Processing (Layer 2):**
   - **Unit & Scale Normalization:** Inspect DXF `$INSUNITS` / SVG `viewBox` + physical units (`mm`, `in`, `px` at 96 DPI); prompt confirmation in the Web App if ambiguous.
   - **Geometry Healing:** Merge duplicate segments, close micro-gaps (`<= 0.1 mm`), convert dense polyline/spline approximations of circles and arcs back into true analytic circles/arcs (least-squares fit within `0.02 mm` tolerance).
   - **Hierarchy Classification:** Build a 2D containment tree separating outer boundaries, inner pockets/slots, and mounting holes.
2. **Constraint & Parameter Inference:**
   - **Outer Boundary:** If rectangular (with or without corner fillets), synthesize `part_length`, `part_width`, and `corner_radius` `UserParameters` instead of raw coordinate lines.
   - **Circular Holes:** Cluster equal-radius circles (e.g., four `Ø4.5 mm` holes -> single `hole_group_1_dia = 4.5 mm` parameter) and detect rectangular/circular pitch patterns (`pattern_x`, `pattern_y`, `bolt_circle_dia`).
   - **Slots:** Recognize stadium shapes (2 parallel lines + 2 tangent semicircles) -> `slot_length`, `slot_width` parameters.
3. **Fusion Reconstruction (Layer 4):**
   - Builds native `SketchLines`, `SketchCircles`, `SketchArcs`, and `GeometricConstraints` (`coincident`, `horizontal`, `vertical`, `tangent`, `concentric`, `equal`, `symmetric`), anchors the centroid or bottom-left corner to the sketch origin, binds driving `SketchDimensions` to the generated `UserParameters`, and optionally extrudes by `part_thickness`.

### 5.2 STEP to Parametric Feature Conversion

1. **Staging Import:** Import via `app.importManager.createSTEPImportOptions(filepath)` into a hidden/reference `Occurrence` so the original B-Rep remains available for accuracy comparison.
2. **B-Rep Topology Feature Recognition (Layer 4):**
   - **Base Stock / Plate Detection:** Find the dominant parallel planar face pair with maximum area overlap -> extracts `base_thickness` and base silhouette sketch plane.
   - **Blend & Chamfer Peeling (Reverse Order):** Identify constant-radius toroidal/cylindrical tangent faces (`fillet_r`) and constant-width 45°/angled strip faces (`chamfer_d`), cataloging their radius/distance groups before analyzing underlying sharp topology.
   - **Hole & Boss Recognition:** Detect coaxial chains of cylindrical/conical/planar annular faces -> classify as through hole, blind hole, counterbore, or countersink; match diameters to ISO/ANSI standards and group into bolt patterns.
   - **Prismatic Pocket / Cutout Recognition:** Detect planar floor faces bounded by closed loops of perpendicular side walls -> extract floor depth (`pocket_depth`) and 2D contour sketch.
3. **Dual Conversion Modes:**
   - **Full Parametric Rebuild (Prismatic Parts):** Replays recognized features in clean chronological order (`Base Sketch -> Extrude -> Pockets -> Holes -> Chamfers -> Fillets`) inside a new native Fusion component, naming every driving parameter (`base_thickness`, `m4_mount_dia`, `outer_fillet_r`).
   - **Hybrid Direct-Parametric Mode (Complex/Organic Parts):** When freeform NURBS/lofts make full timeline rebuild lossy (< 90% feature coverage), preserves the STEP `BaseFeature` and attaches parametric **interface controls** — named `OffsetFace` features for key mounting pads/walls, parameterized `Hole` cutouts, and construction axes/planes so the user can still modify functional dimensions by voice.
4. **Geometric Fidelity Verification:**
   - Compares reconstructed body vs. original STEP body using volume delta (`|V_new - V_orig| / V_orig`), bounding-box delta, and sampled face-to-face Hausdorff distance.
   - Reports a **Conversion Confidence Card** in the Web App (e.g., *"99.8% volumetric match, max deviation 0.014 mm, 14 parameters extracted"*) and lets the user toggle an overlay of the reference STEP ghost body.

---

## 6. MCP Tool, Resource & Prompt Definitions

The local MCP server (Layer 2) exposes a strict, typed contract over **stdio** for VoiceOS (and mirrors the same schemas over HTTP/WebSocket for the Companion Web App). All tool responses include a concise spoken `say` summary, structured `data`, updated `diagnostics` deltas, and a `_voiceos_glance` card payload.

### 6.1 MCP Tools

#### A. Context, Selection & Viewport
| Tool Name | Safety Hints | Input Schema (Key Fields) | Behavior |
| :--- | :--- | :--- | :--- |
| `fusion_get_state` | `readOnly` | `{ includeParameters?: boolean, includeTimeline?: boolean }` | Returns active document, units, bodies, active selection tokens, parameter summary, and DFM count. |
| `fusion_set_view` | `idempotent` | `{ preset?: "top"\|"front"\|"right"\|"iso"\|"fit", sectionPlane?: "xy"\|"xz"\|"yz"\|"off", visualStyle?: "shaded"\|"wireframe"\|"xray" }` | Adjusts Fusion camera orientation, section analysis, or visual style. |
| `fusion_highlight_entities` | `idempotent` | `{ entityTokens: string[], color?: "red"\|"amber"\|"cyan", clearExisting?: boolean }` | Draws or clears `CustomGraphics` highlights on specific faces, edges, or sketch curves. |

#### B. Voice-Driven Parametric Modeling
| Tool Name | Safety Hints | Input Schema (Key Fields) | Behavior |
| :--- | :--- | :--- | :--- |
| `fusion_create_base_part` | mutating | `{ shape: "plate"\|"l_bracket"\|"disc"\|"enclosure", lengthMm: number, widthMm?: number, heightMm?: number, thicknessMm: number, componentName?: string }` | Creates named `UserParameters`, fully constrained base sketch, and primary extrude/shell features. |
| `fusion_sketch_feature` | mutating | `{ target: "selection"\|"xy"\|"xz"\|"yz"\|string, operation: "rectangle"\|"circle"\|"slot"\|"polygon", dimensions: Record<string, number>, anchor?: "origin"\|"center"\|"cursor", paramPrefix?: string }` | Creates constrained sketch entities on a selected planar face or origin plane bound to `UserParameters`. |
| `fusion_extrude` | mutating | `{ target: "last_profile"\|"selection"\|string, distanceMm?: number, throughAll?: boolean, mode: "new_body"\|"join"\|"cut"\|"intersect", symmetric?: boolean, paramName?: string }` | Extrudes or cuts selected/latest profile using a named distance parameter. |
| `fusion_add_hole` | mutating | `{ target: "selection"\|"corners"\|"center", standard?: "M2"\|"M3"\|"M4"\|"M5"\|"M6"\|"M8", fit?: "close"\|"normal"\|"tapped", diameterMm?: number, holeType?: "simple"\|"counterbore"\|"countersink", depthMm?: number \| "through", edgeInsetMm?: number }` | Creates parametric `HoleFeature` with ISO/ANSI standard clearance/tap lookup and named diameter/inset parameters. |
| `fusion_modify_edges` | mutating | `{ operation: "fillet"\|"chamfer", target: "selection"\|"vertical_corners"\|"top_edges"\|"all_sharp", radiusOrDistanceMm: number, paramName?: string }` | Applies `FilletFeature` or `ChamferFeature` to selected or semantically filtered edges. |
| `fusion_pattern_feature` | mutating | `{ featureId?: string \| "last", type: "rectangular"\|"circular", countX: number, spacingXMm?: number, countY?: number, spacingYMm?: number, angleDeg?: number }` | Creates parametric rectangular or circular feature patterns. |

#### C. Parameters & Timeline Control
| Tool Name | Safety Hints | Input Schema (Key Fields) | Behavior |
| :--- | :--- | :--- | :--- |
| `fusion_update_parameter` | mutating | `{ name: string, expression?: string, deltaMm?: number }` | Updates an existing `UserParameter` (absolute expression or relative delta like `"+10 mm"`) and recomputes timeline. |
| `fusion_timeline_control` | `destructive` (rollback/delete) | `{ action: "undo"\|"redo"\|"rollback_to"\|"suppress"\|"delete", count?: number, featureNameOrId?: string }` | Navigates undo stack or timeline marker; `delete` and multi-step `rollback_to` trigger a VoiceOS confirmation card. |

#### D. Proactive DFM & Sketch Diagnostics
| Tool Name | Safety Hints | Input Schema (Key Fields) | Behavior |
| :--- | :--- | :--- | :--- |
| `fusion_run_diagnostics` | `readOnly` | `{ scope: "all"\|"sketches"\|"dfm"\|"interference", processProfile?: "cnc_3axis"\|"fdm_3dp"\|"sla_3dp"\|"sheet_metal"\|"injection_mold", toolDiameterMm?: number }` | Runs full or scoped sketch/DFM analysis, returning ranked `DesignIssue[]` with `entityTokens` and fix recipes. |
| `fusion_apply_fix` | mutating | `{ issueId: string, strategy?: string, confirm?: boolean }` | Executes a structured remediation recipe (e.g., close micro-gap, snap hole to standard M4, add CNC dogbone fillet, thicken wall) and re-verifies the issue cleared. |
| `fusion_measure` | `readOnly` | `{ query: "mass"\|"bounding_box"\|"min_wall"\|"distance"\|"bed_fit", material?: string, bedMm?: [number, number, number] }` | Computes physical properties, bounding box, wall thickness, or build-plate fit using Fusion's `PhysicalProperties`. |

#### E. File-to-Parametric Conversion & Export
| Tool Name | Safety Hints | Input Schema (Key Fields) | Behavior |
| :--- | :--- | :--- | :--- |
| `fusion_import_2d_parametric` | mutating | `{ filePath: string, format: "dxf"\|"svg", units?: "auto"\|"mm"\|"in", targetPlane?: "xy"\|"xz"\|"yz"\|"selection", extrudeThicknessMm?: number, autoConstrain?: boolean }` | Normalizes DXF/SVG, infers primitives/constraints/parameters, builds native Fusion sketch, and optionally extrudes. |
| `fusion_convert_step_parametric` | mutating | `{ filePath: string, mode?: "auto"\|"full_rebuild"\|"hybrid", keepReferenceGhost?: boolean, toleranceMm?: number }` | Imports STEP, runs B-Rep feature recognition, rebuilds parametric timeline (or hybrid offsets), and returns geometric deviation report. |
| `fusion_export` | confirmation card when sharing | `{ formats: ("step"\|"stl"\|"3mf"\|"dxf"\|"f3d")[], outputDir?: string, componentName?: string }` | Exports manufacturing files via Fusion `ExportManager` and returns local file paths for downstream VoiceOS integrations (Slack, Drive, Gmail). |

### 6.2 Example Tool Input/Output Contract

```json
// Tool Call: fusion_apply_fix
{
  "issueId": "dfm-sharp-corner-04",
  "strategy": "add_internal_fillet",
  "confirm": true
}

// Tool Result (serialized JSON text content)
{
  "ok": true,
  "say": "Added 3.2 millimeter fillets to 4 internal pocket corners. CNC sharp-corner warning cleared.",
  "data": {
    "featureId": "Fillet_7",
    "parameter": { "name": "pocket_corner_r", "expression": "3.2 mm" },
    "resolvedIssues": ["dfm-sharp-corner-04"],
    "remainingIssues": { "errors": 0, "warnings": 1 }
  },
  "_voiceos_glance": {
    "blocks": [
      { "type": "header", "title": "DFM Fix Applied", "status": "ok" },
      { "type": "metric", "label": "Parameter", "value": "pocket_corner_r = 3.2 mm" },
      { "type": "note", "text": "4 internal corners cleared for 6 mm endmill." }
    ]
  }
}
```

### 6.3 MCP Resources & Subscriptions

The MCP server supports `resources/subscribe` and emits `notifications/resources/updated` whenever Fusion pushes a state or diagnostic delta through Layer 3 -> Layer 2:

| Resource URI | MIME Type | Contents |
| :--- | :--- | :--- |
| `fusion://design/active` | `application/json` | Active document name, units, active component, body list, mass/bounding box summary. |
| `fusion://design/parameters` | `application/json` | All `UserParameters` and key `ModelParameters` (`name`, `expression`, `valueMm`, `comment`, `dependentFeatures`). |
| `fusion://design/timeline` | `application/json` | Ordered timeline features with `id`, `name`, `type`, `isSuppressed`, `healthState`, and marker position. |
| `fusion://design/selection` | `application/json` | Real-time `ui.activeSelections` snapshot (`entityToken`, geometry type, coordinates, normal/radius). |
| `fusion://diagnostics/issues` | `application/json` | Current ranked `DesignIssue[]` list (sketch + DFM + timeline errors) with affected `entityTokens` and fix recipes. |
| `fusion://diagnostics/profile` | `application/json` | Active manufacturing profile (`cnc_3axis`, `fdm_3dp`, etc.) and configurable rule thresholds. |
| `fusion://viewport/snapshot` | `image/png` | Base64 viewport capture via `app.activeViewport.saveAsImageFile` for multimodal LLM visual inspection. |

### 6.4 MCP Prompts

- `dfm_review_active_part`: Pulls `fusion://design/active`, `fusion://diagnostics/issues`, and `fusion://viewport/snapshot` to produce a prioritized manufacturability summary and step-by-step fix plan.
- `parametricize_imported_file`: Guides the agent through inspecting an uploaded DXF/SVG/STEP file, confirming units and process profile, running conversion, and verifying geometric fidelity.

---

## 7. Companion Web App Architecture

While Fusion 360 renders the authoritative 3D viewport, the **Companion Web App** (React + TypeScript + Zustand, served by the local Hub on `http://127.0.0.1:4520`) provides an uncluttered, always-live engineering sidecar:

1. **Live Bridge & Voice Telemetry Bar:** Displays Fusion Add-in connection health, active document, main-thread round-trip latency, and live transcript / fast-path execution log.
2. **Parametric Inspector:** Real-time editable table of `UserParameters` synced with Fusion; hovering a parameter highlights dependent features in Fusion's viewport, and inline edits send `fusion_update_parameter`.
3. **Proactive DFM & Sketch Issue Feed:** Process profile selector (`CNC 3-Axis`, `FDM`, `SLA`, `Sheet Metal`), grouped errors/warnings, click-to-highlight in Fusion, and one-click **"Fix"** buttons mirroring voice remediation phrases.
4. **File-to-Parametric Studio:** Drag-and-drop zone for `.dxf`, `.svg`, and `.step`/`.stp` files with 2D contour/layer preview, unit selector, detected parameter preview table, and post-conversion geometric deviation scorecard.
5. **Command Bar & Audit Timeline:** Keyboard-accessible fallback command input (supporting VoiceOS dictation directly), timeline checkpoints, and quick export cards.

---

## 8. Four-Phase MVP Roadmap

```mermaid
flowchart LR
    P1["Phase 1 (Weeks 1–3)\nCore 4-Layer Bridge &\nVoice Parametric Loop"] --> P2["Phase 2 (Weeks 4–6)\nMultimodal Selection &\nProactive Sketch/DFM Engine"]
    P2 --> P3["Phase 3 (Weeks 7–9)\nDXF / SVG / STEP\nFile-to-Parametric Pipeline"]
    P3 --> P4["Phase 4 (Weeks 10–12)\nProduction Hardening,\nAssemblies & Packaging"]
```

### Phase 1: Core 4-Layer Bridge & Voice Parametric Loop (Weeks 1–3)
**Objective:** Prove reliable, crash-free voice-to-Fusion parametric modeling end to end.

- **Deliverables:**
  - Fusion 360 Python Add-in with daemon WebSocket client, correlation map, `app.fireCustomEvent` dispatcher, single-flight lock, and clean `stop()` teardown.
  - Local Node/Bun Hub + VoiceOS stdio MCP server (`voiceos.integration.json`, fast-path transcript hook, Glance card formatting).
  - Core parametric tools: `fusion_get_state`, `fusion_create_base_part`, `fusion_sketch_feature`, `fusion_extrude`, `fusion_add_hole`, `fusion_modify_edges`, `fusion_update_parameter`, `fusion_timeline_control`, `fusion_set_view`.
  - Minimal Companion Web App showing connection status, live `UserParameters` table, and command transcript log.
- **Exit Criteria:**
  - Zero main-thread API violations across a 200-command soak test in Fusion 360.
  - Fast-path deterministic voice commands complete in `< 250 ms` end-to-end (excluding heavy B-Rep recomputes).
  - *"Undo"* atomically reverts multi-step spoken feature creations in one step.

### Phase 2: Multimodal Selection Context & Proactive Sketch/DFM Engine (Weeks 4–6)
**Objective:** Make the system spatially aware ("this face", "these edges") and proactively catch sketch/DFM defects.

- **Deliverables:**
  - Real-time `activeSelectionChanged` telemetry stream exporting `entityToken`s + geometric metadata to Hub and MCP `fusion://design/selection` resource.
  - `CustomGraphics` viewport highlighter (`fusion_highlight_entities`) synced with Web App clicks and voice queries.
  - Post-operation Diagnostic Engine: all 5 Sketch Health rules + core CNC 3-axis and FDM 3D-printing DFM rules (`thin_wall`, `sharp_internal_corner`, `hole_edge_distance`, `nonstandard_hole`, `overhang_angle`, `timeline_health`).
  - `fusion_run_diagnostics`, `fusion_apply_fix`, `fusion_measure`, and live Web App DFM Issue Feed with one-click / one-phrase fixes.
- **Exit Criteria:**
  - Point-and-speak workflows (*"hole here, M4"*, *"fillet these 2 mil"*) resolve correctly across faces, edges, and sketch points.
  - Introducing a thin wall or sharp CNC corner surfaces a Web App + VoiceOS alert within `500 ms` of command completion, and *"fix it"* resolves the violation cleanly.

### Phase 3: DXF / SVG / STEP File-to-Parametric Pipeline (Weeks 7–9)
**Objective:** Turn static 2D drawings and dumb 3D STEP files into editable, voice-addressable parametric Fusion models.

- **Deliverables:**
  - Companion Web App File-to-Parametric Studio (dropzone, 2D contour/layer preview, unit override, fidelity scorecard).
  - Hub-side DXF/SVG healer (unit detection, gap welding, spline-to-arc fitting, outer/inner contour tree) + Fusion native constrained sketch generator (`fusion_import_2d_parametric`).
  - Fusion STEP B-Rep feature recognizer (base stock, fillets/chamfers, coaxial holes & bolt patterns, prismatic pockets) with automatic **Full Rebuild vs. Hybrid** selection and volumetric/Hausdorff deviation verifier (`fusion_convert_step_parametric`).
- **Exit Criteria:**
  - Test corpus of 15 real-world DXF/SVG plates & brackets converts into fully constrained Fusion sketches with extracted `UserParameters` editable by voice.
  - Prismatic STEP benchmark suite achieves `>= 98%` volumetric fidelity and `< 0.05 mm` max deviation in Full Rebuild mode; freeform STEP parts gracefully fall back to Hybrid mode without errors.

### Phase 4: Production Hardening, Assemblies & Ecosystem Handoff (Weeks 10–12)
**Objective:** Prepare the add-in, MCP server, and web app for everyday engineering use and distribution.

- **Deliverables:**
  - Multi-body & assembly support (`fusion_pattern_feature`, component creation, `analyzeInterference` checks, sheet-metal & injection-molding DFM profiles).
  - `fusion_export` (STEP, STL, 3MF, DXF, F3D) with VoiceOS confirmation cards and downstream sharing handoff (Slack/Drive/Gmail).
  - Visual inspection support (`fusion://viewport/snapshot`) for multimodal LLM reasoning.
  - One-command installer for Fusion 360 Add-in bundle (`%APPDATA%\Autodesk\Autodesk Fusion 360\API\AddIns` / macOS `Application Support`) + VoiceOS integration bundle, plus automated headless/mocked CI test suite and Fusion smoke-test harness.
- **Exit Criteria:**
  - Clean install and reconnect across Fusion restarts, modal dialog interruptions, and sleep/wake cycles.
  - Full demo flow (voice create -> STEP/DXF import -> proactive DFM catch & voice fix -> parametric edit -> export & share) passes reproducibly on Windows and macOS.

---

## 9. Key Technical Risks & Mitigations

| Risk | Impact | Mitigation |
| :--- | :--- | :--- |
| **Fusion Main-Thread Crashes** | Hard crash of Fusion 360 if any `adsk` object is touched off-thread. | Strict code boundary: only `main_thread_executor.py` imports `adsk.fusion`; Layer 3 handles pure Python JSON/socket primitives and communicates exclusively via `fireCustomEvent` + `queue.Queue`. |
| **Stale `entityToken` After Recompute** | Deictic references or DFM highlights fail after topology changes. | Re-resolve tokens against `design.findEntityByToken()`; on miss, fall back to geometric centroid/normal matching and refresh diagnostics cleanly. |
| **Main-Thread UI Freeze During Heavy DFM / STEP Recognition** | Fusion UI becomes unresponsive on large assemblies. | Time-slice heavy B-Rep passes (cap per-tick work or run incremental checks on dirty bodies only), enforce configurable timeouts, and move 2D DXF/SVG parsing entirely to Layer 2 (Node/Bun). |
| **Modal Dialog Deadlock** | Automated command executes while user has a native Fusion dialog open. | Check `ui.activeCommand` before mutating; reject gracefully with `BUSY_MODAL_COMMAND` and spoken guidance to finish or cancel the open dialog. |
| **Over-Constrained Sketch Failures** | Auto-constraint inference during DXF/SVG import triggers Fusion solver errors. | Apply constraints incrementally in priority order (origin anchor -> coincident -> horizontal/vertical -> equal/concentric -> driving dimensions), catching solver rejections per-constraint and falling back cleanly. |
