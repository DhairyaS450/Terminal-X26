// What the shell shows. The Session stays the source of truth for the part;
// this store holds a snapshot of it plus everything that is only UI.

import { create } from "zustand";
import { describeFeature } from "../core/describe";
import type { PartSummary, Source } from "../core/protocol";
import { summarize } from "../core/protocol";
import type { ParamView } from "../core/params";
import type { LintReport } from "../core/linter";
import type { DesignIssue, Feature, GlanceBlock, Process, StepStatus } from "../core/types";
import type { DisplayMode } from "./viewport-api";

/** Where a command came from, as shown to the person. Clicks and demo checkpoints are ours alone. */
export type Origin = Source | "click" | "demo";

export interface StepView {
  id: string;
  n: number;
  kind: Feature["kind"];
  feature: Feature;
  title: string;
  detail: string;
  icon: string;
  ok: boolean;
  error?: string;
}

export interface PartView {
  summary: PartSummary;
  steps: StepView[];
  hasPart: boolean;
  material: string;
  kit: string;
  canUndo: boolean;
  canRedo: boolean;
  buildMs: number;
  /** What the design checks found, worst first, and how the part will be made. */
  issues: DesignIssue[];
  process: Process;
  /** Every editable number, by name, for the sliders. */
  params: ParamView[];
  /** The hardware linter's report for the chosen process: what glows red, and the Auto-Fix patches. */
  lint: LintReport | null;
}

export interface TranscriptEntry {
  id: number;
  origin: Origin;
  text: string;
  chips: string[];
  ok: boolean;
  say: string;
  ms: number;
}

export interface BarState {
  phase: "idle" | "heard" | "running" | "done";
  id: number;
  origin: Origin;
  text: string;
  chips: string[];
  ok: boolean;
  say: string;
  ms: number | null;
  /** While running: what the bar says is happening ("Measuring", "Building"). */
  working: string;
  /** The words as the app understood them, when it had to repair what was heard. */
  heardAs?: string;
  /** When nothing was understood: things the person could say instead, click to run. */
  suggest?: { text: string; pointer: boolean }[];
}

/** The parts shelf as the shell shows it. index: the open part, 0-based. */
export interface ShelfView {
  index: number;
  items: { name: string; steps: number }[];
}

export interface Toast {
  id: number;
  tone: "ok" | "bad" | "info";
  text: string;
}

export interface CardState {
  id: number;
  blocks: GlanceBlock[];
  pinned: boolean;
}

export type SnapMode = "0.5" | "1" | "2" | "kit";

export interface Prefs {
  snap: SnapMode;
  dimensions: boolean;
  grid: boolean;
}

export interface ViewState {
  display: DisplayMode;
  dimensions: boolean;
  grid: boolean;
  section: boolean;
  spin: boolean;
}

export type HubState = "offline" | "connecting" | "online";

/** The presenter's race clock: how long, and how many sentences, a part took. */
export interface RaceState {
  visible: boolean;
  /** ready: zeroed, and the first sentence starts it. */
  phase: "ready" | "running" | "stopped";
  /** Epoch ms the clock counts from while running. */
  startedAt: number;
  /** The time it shows while stopped. */
  elapsedMs: number;
  sentences: number;
}

interface AppState {
  kernel: "loading" | "ready" | "failed";
  kernelError: string | null;
  restoring: boolean;
  part: PartView;
  newestStep: string | null;
  view: ViewState;
  prefs: Prefs;
  hub: HubState;
  exportDir: string | null;
  lastMs: number | null;
  busy: number;
  bar: BarState;
  transcript: TranscriptEntry[];
  toasts: Toast[];
  card: CardState | null;
  hoverLabel: string | null;
  selection: { faces: number; edges: number };
  cheatOpen: boolean;
  settingsOpen: boolean;
  /** The AI endpoint dialog (Settings -> AI for free wording). */
  aiOpen: boolean;
  race: RaceState;
  shelf: ShelfView;
  /** Bumped when a part was put on the shelf, so the strip can light up. */
  shelfGrew: number;
  /** The linter finding picked in the HUD: it glows stronger on the part. */
  lintFocus: string | null;
}

const PREFS_KEY = "spoken-parts:ui";
const DEFAULT_PREFS: Prefs = { snap: "1", dimensions: true, grid: true };

export function loadPrefs(): Prefs {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (!raw) return DEFAULT_PREFS;
    const p = JSON.parse(raw) as Partial<Prefs>;
    return {
      snap: p.snap === "0.5" || p.snap === "1" || p.snap === "2" || p.snap === "kit" ? p.snap : DEFAULT_PREFS.snap,
      dimensions: typeof p.dimensions === "boolean" ? p.dimensions : DEFAULT_PREFS.dimensions,
      grid: typeof p.grid === "boolean" ? p.grid : DEFAULT_PREFS.grid,
    };
  } catch {
    return DEFAULT_PREFS;
  }
}

function savePrefs(p: Prefs): void {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(p));
  } catch {
    // Storage can be full or blocked; the prefs then last for this visit only.
  }
}

const EMPTY_PART: PartView = {
  summary: { name: "part", steps: [], size: null, volume: 0, material: "aluminium", kit: "gobilda" },
  steps: [],
  hasPart: false,
  material: "aluminium",
  kit: "gobilda",
  canUndo: false,
  canRedo: false,
  buildMs: 0,
  issues: [],
  process: "cnc",
  params: [],
  lint: null,
};

const IDLE_BAR: BarState = { phase: "idle", id: 0, origin: "typed", text: "", chips: [], ok: true, say: "", ms: null, working: "" };

const initialPrefs = loadPrefs();

export const useApp = create<AppState>(() => ({
  kernel: "loading",
  kernelError: null,
  restoring: false,
  part: EMPTY_PART,
  newestStep: null,
  view: { display: "shaded", dimensions: initialPrefs.dimensions, grid: initialPrefs.grid, section: false, spin: false },
  prefs: initialPrefs,
  hub: "connecting",
  exportDir: null,
  lastMs: null,
  busy: 0,
  bar: IDLE_BAR,
  transcript: [],
  toasts: [],
  card: null,
  hoverLabel: null,
  selection: { faces: 0, edges: 0 },
  cheatOpen: false,
  settingsOpen: false,
  aiOpen: false,
  race: { visible: false, phase: "ready", startedAt: 0, elapsedMs: 0, sentences: 0 },
  shelf: { index: 0, items: [] },
  shelfGrew: 0,
  lintFocus: null,
}));

const set = useApp.setState;
const get = useApp.getState;

let nextId = 1;
export const newId = () => nextId++;

type SessionLike = {
  features: Feature[];
  steps: StepStatus[];
  geometry: Parameters<typeof summarize>[0]["geometry"];
  material: string;
  kit: string;
  canUndo: boolean;
  canRedo: boolean;
  buildMs: number;
  /** The parts shelf; optional so an older session still drives the shell. */
  parts?: () => ShelfView;
  /** The design checks and named parameters; optional for the same reason. */
  issues?: DesignIssue[];
  process?: Process;
  params?: () => ParamView[];
  lint?: LintReport;
};

/** The named parameters as the session reports them, or none when it cannot. */
function readParams(s: SessionLike): ParamView[] {
  try {
    return typeof s.params === "function" ? s.params() : [];
  } catch (e) {
    console.error("params:", e);
    return [];
  }
}

/** The shelf as the session reports it, or none when it cannot. */
function readShelf(s: SessionLike): ShelfView {
  try {
    const shelf = typeof s.parts === "function" ? s.parts() : null;
    if (!shelf || !Array.isArray(shelf.items)) return { index: 0, items: [] };
    const items = shelf.items.map((x) => ({ name: String(x?.name ?? "part"), steps: Number(x?.steps) || 0 }));
    const index = Number.isInteger(shelf.index) && shelf.index >= 0 && shelf.index < items.length ? shelf.index : 0;
    return { index, items };
  } catch (e) {
    console.error("shelf:", e);
    return { index: 0, items: [] };
  }
}

/** Copy the session's current state into the store. */
export function syncPart(s: SessionLike): void {
  const before = get().part.steps;
  const known = new Set(before.map((x) => x.id));
  const steps: StepView[] = s.features.map((f, i) => {
    const status = s.steps[i];
    const d = describeFeature(f, status);
    return { id: f.id, n: i + 1, kind: f.kind, feature: f, title: d.title, detail: d.detail, icon: d.icon, ok: status?.ok ?? true, error: status?.error };
  });
  // The step to draw attention to: the last one that was not there a moment ago.
  let newest: string | null = null;
  if (before.length || !get().restoring) {
    for (let i = steps.length - 1; i >= 0; i--) {
      if (!known.has(steps[i].id)) {
        newest = steps[i].id;
        break;
      }
    }
  }
  const shelf = readShelf(s);
  const was = get().shelf;
  // A part went onto the shelf: there are more parts than a moment ago. Not on the restore.
  const grew = shelf.items.length > was.items.length && was.items.length > 0 && !get().restoring;
  set({
    shelf,
    shelfGrew: grew ? get().shelfGrew + 1 : get().shelfGrew,
    part: {
      summary: summarize(s),
      steps,
      hasPart: s.features.length > 0,
      material: s.material,
      kit: s.kit,
      canUndo: s.canUndo,
      canRedo: s.canRedo,
      buildMs: s.buildMs,
      issues: Array.isArray(s.issues) ? s.issues : [],
      process: s.process ?? "cnc",
      params: readParams(s),
      lint: s.lint && s.features.length ? s.lint : null,
    },
    newestStep: newest ?? get().newestStep,
  });
}

export function setPrefs(patch: Partial<Prefs>): void {
  const prefs = { ...get().prefs, ...patch };
  savePrefs(prefs);
  set({ prefs });
}

export function setView(patch: Partial<ViewState>): void {
  const view = { ...get().view, ...patch };
  set({ view });
  // Dimension labels and the grid are remembered between visits.
  const { prefs } = get();
  if (view.dimensions !== prefs.dimensions || view.grid !== prefs.grid) setPrefs({ dimensions: view.dimensions, grid: view.grid });
}

const toastTimers = new Map<number, number>();

export function toast(text: string, tone: Toast["tone"] = "info"): void {
  const id = newId();
  // Three at most: older ones give way so the corner never turns into a log.
  const toasts = [...get().toasts, { id, tone, text }].slice(-3);
  set({ toasts });
  toastTimers.set(id, window.setTimeout(() => dismissToast(id), tone === "bad" ? 6000 : 3600));
}

export function dismissToast(id: number): void {
  window.clearTimeout(toastTimers.get(id));
  toastTimers.delete(id);
  set({ toasts: get().toasts.filter((t) => t.id !== id) });
}

export function showCard(blocks: GlanceBlock[]): void {
  set({ card: { id: newId(), blocks, pinned: false } });
}

export function pinCard(pinned: boolean): void {
  const card = get().card;
  if (card) set({ card: { ...card, pinned } });
}

export function closeCard(id?: number): void {
  const card = get().card;
  if (card && (id === undefined || card.id === id)) set({ card: null });
}

export function pushTranscript(entry: TranscriptEntry): void {
  set({ transcript: [...get().transcript, entry].slice(-6) });
}

export function setBar(patch: Partial<BarState>): void {
  set({ bar: { ...get().bar, ...patch } });
}

export function busy(delta: 1 | -1): void {
  set({ busy: Math.max(0, get().busy + delta) });
}
