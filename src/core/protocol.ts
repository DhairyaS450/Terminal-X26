// Contracts between the parts of Spoken Parts: the session the UI drives, and
// the messages that travel browser <-> hub <-> VoiceOS integration server.
//
//   VoiceOS --stdio MCP--> voiceos/integration/server.ts --HTTP--> server/hub.mjs --WebSocket--> browser tab
//
// The browser tab owns everything VoiceOS cannot know: the 3D scene, what is
// under the cursor, the feature list and the geometry kernel.

import { describeFeature, partName } from "./describe";
import type { LintReport, ManufacturingProcess } from "./linter";
import type { ParamView } from "./params";
import type { Command, DesignIssue, ExecResult, ExportFormat, Feature, GlanceBlock, PartGeometry, PointerContext, Process, StepStatus, UiEffect, Vec3 } from "./types";

export const DEFAULT_PORT = 4517;

/** What a kernel call that ran past its time limit fails with (src/kernel/client.ts). */
export const KERNEL_TIMEOUT = "That took too long, so I stopped it. The part is as it was. Try a smaller change.";
/** The kernel's time limit for one rebuild, in seconds, as it is told to people and agents. */
export const BUILD_LIMIT_S = 20;
/**
 * Bumped whenever the hub's HTTP or WebSocket contract changes. server/hub.mjs
 * carries the same number (it has no build step); the VoiceOS server compares
 * it with /api/status so a hub left running from an older build is named, and
 * `npm start` replaces such a hub.
 */
export const PROTOCOL = 3;
/** Every HTTP call to the hub must carry this header (blocks cross-site form posts). */
export const HUB_HEADER = "x-spoken-parts";

// ------------------------------------------------------------------ session

export interface SavedState {
  version: 1;
  /** The open part's steps. Always the open part, so a reader that knows nothing of the shelf still gets it. */
  features: Feature[];
  material: string;
  kit: string;
  /** How the part will be made, when the person chose one. Absent: it follows the material. */
  process?: Process;
  /** The parts shelf, every part in order (the open one included). Absent in states saved before the shelf. */
  parts?: { features: Feature[] }[];
  /** 0-based index into `parts` of the open part. */
  open?: number;
}

/** What is on the parts shelf. `index` is the 0-based position of the open part. */
export interface PartsList {
  index: number;
  items: { name: string; steps: number }[];
}

/** The public surface of `Session` (src/core/session.ts). */
export interface SessionApi {
  readonly features: Feature[];
  /** One status per feature, same order. */
  readonly steps: StepStatus[];
  readonly geometry: PartGeometry | null;
  /** Material key from standards.ts, e.g. "aluminium". */
  readonly material: string;
  /** Kit key from standards.ts, e.g. "gobilda". */
  readonly kit: string;
  /** Kernel time of the last rebuild, in milliseconds. */
  readonly buildMs: number;
  /** How the part will be made: chosen, or else what its material is usually made by. */
  readonly process: Process;
  /** What the design checks found on the part as it stands, worst first. */
  readonly issues: DesignIssue[];
  /** The hardware linter's report for the chosen process (src/core/linter.ts). */
  readonly lint: LintReport;
  /** Every editable number of every step, by name. */
  params(): ParamView[];
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  /** Called after every change to features, geometry, material or kit. */
  onChange: (() => void) | null;
  /** Never throws: failures come back as { ok: false, say }. */
  exec(cmd: Command, ptr?: PointerContext): Promise<ExecResult>;
  /** Runs in order and stops at the first failure. */
  run(commands: Command[], ptr?: PointerContext): Promise<ExecResult[]>;
  load(state: SavedState): Promise<void>;
  save(): SavedState;
  /** The parts shelf: one entry per part, in order, and which one is open. */
  parts(): PartsList;
}

// ------------------------------------------------------------------ summaries

export interface PartSummary {
  name: string;
  /** One line per step, in plain words. */
  steps: { n: number; title: string; detail: string; ok: boolean }[];
  /** Overall size in mm, or null when there is no part. */
  size: Vec3 | null;
  /** mm^3 */
  volume: number;
  material: string;
  kit: string;
  /** How it will be made ("fdm", "laser", "cnc"). Absent from apps older than the design checks. */
  process?: Process;
  /** What the design checks found, worst first: enough to say it and to ask for the repair. */
  issues?: { rule: string; severity: "error" | "warn" | "info"; title: string; say: string; step?: number; fix?: string }[];
  /** The named parameters: what "set the angle to 60" can reach. */
  params?: { name: string; value: number; unit: string }[];
  /** The hardware linter, red or green, for the chosen process. Absent from apps older than the linter. */
  lint?: { process: ManufacturingProcess; passed: boolean; summary: string; issues: number; rules: string[] };
}

export interface PointerSummary {
  kind: "face" | "edge";
  /** e.g. "top face" or "vertical edge". */
  desc: string;
  point: Vec3;
  selectedFaces: number;
  selectedEdges: number;
}

export function summarize(s: Pick<SessionApi, "features" | "steps" | "geometry" | "material" | "kit"> & Partial<Pick<SessionApi, "process" | "issues" | "params" | "lint">>): PartSummary {
  const g = s.geometry;
  const extra: Partial<PartSummary> = {};
  if (s.process) extra.process = s.process;
  if (s.lint && s.features.length) extra.lint = { process: s.lint.process, passed: s.lint.passed, summary: s.lint.summary, issues: s.lint.issues.length, rules: s.lint.issues.map((i) => i.rule) };
  if (s.issues) extra.issues = s.issues.slice(0, 8).map((i) => ({ rule: i.rule, severity: i.severity, title: i.title, say: i.say, ...(i.step ? { step: i.step } : {}), ...(i.fix ? { fix: i.fix.label } : {}) }));
  if (typeof s.params === "function" && s.features.length) extra.params = s.params().slice(0, 40).map((p) => ({ name: p.name, value: p.value, unit: p.unit }));
  return {
    ...extra,
    name: partName(s.features),
    steps: s.features.map((f, i) => {
      const d = describeFeature(f, s.steps[i]);
      return { n: i + 1, title: d.title, detail: d.detail, ok: s.steps[i]?.ok ?? true };
    }),
    size: g ? [g.max[0] - g.min[0], g.max[1] - g.min[1], g.max[2] - g.min[2]] : null,
    volume: g?.volume ?? 0,
    material: s.material,
    kit: s.kit,
  };
}

// ------------------------------------------------------------------ wire

/** Where a command came from. Shown in the UI next to what was heard. */
export type Source = "typed" | "dictation" | "agent" | "intent" | "hook" | "api";

export interface WireFile {
  name: string;
  /** "png": a picture of the view, not an export of the part. */
  format: ExportFormat | "png";
  /** Absolute path on disk once the hub saved it. */
  path: string;
  size: number;
}

/** An ExecResult as it travels over the wire: file bytes replaced by saved paths. */
export interface WireResult {
  ok: boolean;
  /** A CommandType, or "unknown" when the text was not a CAD command. */
  type: string;
  say: string;
  changed: boolean;
  card?: GlanceBlock[];
  effects?: UiEffect[];
  files?: WireFile[];
  data?: Record<string, unknown>;
  /** A design problem this change brought in, in one sentence. */
  alert?: string;
  /** A picture of the view for an agent to look at: base64, no data-URL prefix. */
  image?: { mime: string; data: string; width: number; height: number };
}

export interface ExecRequest {
  source: Source;
  /** Raw words. The browser parses them when `commands` is absent. */
  text?: string;
  /** Already-structured commands (agent tools, fast intents). */
  commands?: Command[];
  /** How long the person spoke, if known. Used to rewind the pointer to when they said "this". */
  speechMs?: number;
  /**
   * Use the pointer snapshot taken by the last "mark" (see HubToBrowser) instead of the live
   * pointer. Agent tool calls arrive seconds after the person stopped talking; by then the mouse
   * has moved on. Ignored when there is no mark from the last 60 seconds.
   */
  usePointerMark?: boolean;
}

export interface ExecResponse {
  ok: boolean;
  /** Present when ok is false at the transport level. */
  error?: "no_tab" | "timeout" | "bad_request" | "busy" | "forbidden";
  message?: string;
  results: WireResult[];
  state: PartSummary | null;
  /** Round trip inside the hub, milliseconds. */
  ms?: number;
}

export interface TabStatus {
  focused: boolean;
  visible: boolean;
  part: PartSummary;
  pointer: PointerSummary | null;
}

export interface HubStatus {
  ok: true;
  version: string;
  tabs: number;
  /**
   * The tab that will receive commands: the most recently focused one. Null until that tab has
   * sent its first status (use `tabs` to know whether the app is open at all).
   * lastSeenMs: milliseconds since the hub last heard from it. lastSeenAt: the same moment, epoch ms.
   */
  active: (TabStatus & { lastSeenMs: number; lastSeenAt?: number }) | null;
  exportDir: string;
  /** URL of the web app. */
  url: string;
  /** False when the hub serves dist/ and there is no build in it yet: the page can only say "run npm run build". */
  appBuilt?: boolean;
  /** The project folder the hub runs from, so a message can say where to run a command. */
  root?: string;
  /** PROTOCOL of the running hub. Absent on hubs older than protocol 3. */
  protocol?: number;
  /** A hash of the hub's own source: changes with every edit of server/hub.mjs. */
  build?: string;
  /** Process id of the hub, so `npm start` can replace an older one. */
  pid?: number;
  /** True when an AI endpoint is set up and switched on for sentences the parser cannot read. */
  ai?: boolean;
}

// WebSocket, path /ws. JSON text frames.
export type BrowserToHub =
  | { t: "hello"; tabId: string }
  | ({ t: "status" } & TabStatus)
  | { t: "result"; id: string; results: WireResult[]; state: PartSummary };

export type HubToBrowser =
  | { t: "hello"; version: string; exportDir: string }
  /**
   * deadline (epoch ms, protocol 3): the caller stops waiting then and has been told it failed.
   * A tab that reaches a request after its deadline should answer it without running it.
   */
  | ({ t: "exec"; id: string; at: number; deadline?: number } & ExecRequest)
  /**
   * "The person just finished a sentence": remember what the pointer was saying while they spoke
   * (the last speechMs + ~1.2 s). Sent at the start of every VoiceOS agent turn, before any model
   * runs, so a tool call that lands seconds later still knows what "this" meant.
   */
  | { t: "mark"; at: number; speechMs?: number };

// HTTP, all under /api, all JSON unless noted, all require the HUB_HEADER header set to "1".
//   GET  /api/status                      -> HubStatus
//   POST /api/exec    body ExecRequest & { timeoutMs?: number; requestId?: string }   -> ExecResponse
//                     requestId (8-100 characters, the caller's own): the same id sent again within a minute gets the
//                     answer of the first run and is never run twice, so a caller may retry after a lost connection.
//   POST /api/files?name=<file name>      body: raw bytes          -> { ok: true, path: string }   (the browser saves an export)
//   POST /api/open                        -> { ok: true, opened }  (opens the web app in the default browser; does nothing while a tab is connected)
//   POST /api/quit                        -> { ok: true }          (stops the hub; `npm start` uses it to replace an older hub)
// A command that timed out is never run later: while the tab has not answered it, new execs get
// { ok: false, error: "busy" } at once, and requests still queued behind it are dropped.
//   POST /api/interpret body AiRequest (src/core/ai.ts)           -> AiReply   (the model fallback: asks the AI endpoint which tools a sentence means)
//   GET  /api/ai                          -> AiConfig   (the AI endpoint settings, never the key)
//   POST /api/ai      body AiConfigPatch                          -> AiConfig   (saves them to ~/.spoken-parts/ai.json)
//   GET  /api/ai/models                   -> { ok: true, models: string[] }   (what the endpoint offers, from its GET /models)
//   POST /api/mark    body { speechMs?: number }                   -> { ok: true, tabs: number }   (forwards a "mark" to the active tab; never waits)
// A missing header or a foreign Origin/Host answers HTTP 403 { ok: false, error: "forbidden", message }.
