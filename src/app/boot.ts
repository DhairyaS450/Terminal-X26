// Wires the Session to the viewport, the store, storage and the hub.

import { describeFeature } from "../core/describe";
import type { SavedState } from "../core/protocol";
import { summarize } from "../core/protocol";
import type { Command, Feature, PartGeometry } from "../core/types";
import { reportStatus, startBridge } from "./bridge";
import type { ExecOptions } from "./exec";
import { dropPointerMark, enqueue, handleExec } from "./exec";
import { getViewport, kernel, mountViewport, session, snapValue } from "./runtime";
import { setPrefs, syncPart, toast, useApp } from "./store";
import type { Prefs } from "./store";
import type { ViewportApi } from "./viewport-api";

const STORAGE_KEY = "spoken-parts:v1";
/** Where an unreadable saved part is set aside instead of being thrown away. */
const BACKUP_KEY = "spoken-parts:v1:unreadable";
const FRESH_START = "The saved part could not be read, so this is a fresh start. A copy was kept.";
let setAsideNow = false;

let booted = false;
let persistOn = false;
let shownGeometry: PartGeometry | null | undefined;
let hoverLabel: string | null = null;

function persist(): void {
  if (!persistOn) return;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(session.save()));
  } catch {
    // A full or blocked store only costs the restore on the next visit.
  }
}

/** The last verdict shown, so red turning green can pulse once. */
let lastVerdict: { passed: boolean; part: boolean; process: string } | null = null;

/**
 * Show the hardware linter's findings on the solid: failing faces red, sharp corners and tight
 * holes outlined, the finding picked in the HUD stronger. When the part turns from red to green
 * on the same process, the whole part pulses emerald.
 */
export function applyLint(vp: ViewportApi | null = getViewport()): void {
  if (!vp) return;
  const lint = session.lint;
  const g = session.geometry;
  const focus = useApp.getState().lintFocus;
  const faces = new Set<number>();
  const edges = new Set<number>();
  const focused: number[] = [];
  const part = session.features.length > 0 && !!g;
  if (part) {
    for (const i of lint.issues) {
      for (const f of i.faces) faces.add(f);
      for (const e of i.edges) edges.add(e);
      // A hole or a cutout is outlined too; a whole thin part is only tinted, not drawn round.
      if (i.faces.length <= 8) for (const f of i.faces) for (const e of g.faces[f]?.edges ?? []) edges.add(e);
      if (i.id === focus) focused.push(...i.faces);
    }
  }
  try {
    vp.setLint([...faces], [...edges], focused);
    const was = lastVerdict;
    if (part && was?.part && !was.passed && lint.passed && was.process === lint.process) vp.passPulse();
  } catch (e) {
    console.error("viewport:", e);
  }
  lastVerdict = { passed: lint.passed, part, process: lint.process };
}

/** Point at one linter finding: it glows stronger and gets a labelled mark. Null clears the focus. */
export function focusLint(id: string | null): void {
  useApp.setState({ lintFocus: id });
  const vp = getViewport();
  applyLint(vp);
  const issue = id ? session.lint.issues.find((i) => i.id === id) : undefined;
  if (vp && issue?.at) {
    try {
      vp.applyEffect({ ui: "mark", at: issue.at, from: issue.from, to: issue.to, label: issue.message.replace(/\.$/, "") });
    } catch (e) {
      console.error("viewport:", e);
    }
  }
}

function onSessionChange(): void {
  const vp = getViewport();
  // Material and kit changes fire this too; only a new solid goes to the viewport.
  if (session.geometry !== shownGeometry) {
    // A pointer mark names faces and edges of the solid it was taken on.
    dropPointerMark();
    if (vp) {
      shownGeometry = session.geometry;
      try {
        vp.setGeometry(session.geometry);
      } catch (e) {
        console.error("viewport:", e);
      }
    }
  }
  // A focus names a finding of the part as it was; one that is gone is dropped.
  const focus = useApp.getState().lintFocus;
  if (focus && !session.lint.issues.some((i) => i.id === focus)) useApp.setState({ lintFocus: null });
  applyLint(vp);
  // Whatever goes wrong in the panels, the part is still saved and the hub still hears about it.
  try {
    syncPart(session);
    const { prefs, part } = useApp.getState();
    document.title = part.hasPart ? `${part.summary.name} · Spoken Parts` : "Spoken Parts";
    if (vp && prefs.snap === "kit") vp.setOptions({ snap: snapValue(prefs, session.kit) });
  } catch (e) {
    console.error("sync:", e);
  }
  persist();
  reportStatus(true);
}

/** Keeps the raw text of a saved part that could not be read, so it is not lost, only set aside. */
function setAside(raw: string): void {
  setAsideNow = true;
  try {
    localStorage.setItem(BACKUP_KEY, raw);
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Nothing more can be done; the fresh start still goes ahead.
  }
}

/** A step from storage that this build can read: right shape, and describable in words. */
function readable(f: unknown): f is Feature {
  if (!f || typeof f !== "object") return false;
  const feature = f as Feature;
  if (typeof feature.id !== "string" || typeof feature.kind !== "string") return false;
  try {
    describeFeature(feature);
    return true;
  } catch {
    return false;
  }
}

function readSaved(): { state: SavedState; raw: string; cut: boolean } | null {
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const state = JSON.parse(raw) as SavedState;
    if (!state || state.version !== 1 || !Array.isArray(state.features)) {
      setAside(raw);
      return null;
    }
    // Keep the steps that can be read, up to the first that cannot: later steps lean on earlier ones.
    const bad = state.features.findIndex((f) => !readable(f));
    const features = bad < 0 ? state.features : state.features.slice(0, bad);
    return { state: { ...state, features }, raw, cut: bad >= 0 };
  } catch {
    if (raw) setAside(raw);
    return null;
  }
}

/** True when everything the shell shows can be drawn from the session as it stands. */
function describable(): boolean {
  try {
    summarize(session);
    session.features.forEach((f, i) => describeFeature(f, session.steps[i]));
    return true;
  } catch (e) {
    console.error("restore:", e);
    return false;
  }
}

async function restore(): Promise<void> {
  const saved = readSaved();
  if (!saved) {
    persistOn = true;
    if (setAsideNow) toast(FRESH_START, "info");
    return;
  }
  useApp.setState({ restoring: saved.state.features.length > 0 });
  let note: string | null = null;
  try {
    // Through the same queue as commands, so nothing spoken early lands on a half-restored part.
    await enqueue(async () => {
      try {
        await session.load(saved.state);
        if (!describable()) throw new Error("unreadable");
        if (saved.cut) {
          setAside(saved.raw);
          note = "Some of the saved steps could not be read, so the part starts from the ones that could.";
        }
      } catch (e) {
        console.error("restore:", e);
        setAside(saved.raw);
        await session.load({ version: 1, features: [], material: saved.state.material, kit: saved.state.kit });
        note = FRESH_START;
      }
    });
  } catch (e) {
    console.error("restore:", e);
    note = FRESH_START;
  } finally {
    useApp.setState({ restoring: false });
    persistOn = true;
    onSessionChange();
    if (note) toast(note, "info");
  }
}

/** Called once the 3D viewport exists. */
export function attachViewport(host: HTMLElement): ViewportApi {
  return mountViewport(host, useApp.getState().prefs, (vp) => {
    shownGeometry = session.geometry;
    applyLint(vp);
    const o = vp.getOptions();
    useApp.setState({ view: { ...useApp.getState().view, display: o.display, dimensions: o.dimensions, grid: o.grid } });
    vp.onHover((h) => {
      const label = h.pick ? h.label || (h.pick.kind === "face" ? "face" : "edge") : null;
      if (label !== hoverLabel) {
        hoverLabel = label;
        useApp.setState({ hoverLabel: label });
      }
      reportStatus();
    });
    vp.onSelection((sel) => {
      useApp.setState({ selection: { faces: sel.faces.length, edges: sel.edges.length } });
      reportStatus();
    });
  });
}

export function applyPrefs(patch: Partial<Prefs>): void {
  setPrefs(patch);
  const { prefs } = useApp.getState();
  getViewport()?.setOptions({ snap: snapValue(prefs, session.kit) });
}

/** Run structured commands from a button or a shortcut: same path as speech. */
export function act(commands: Command | Command[], opts: ExecOptions = {}): void {
  void handleExec({ source: "typed", commands: Array.isArray(commands) ? commands : [commands] }, { origin: "click", ...opts });
}

/** Run a sentence as if it had been typed. */
export function sayText(text: string, opts: ExecOptions = {}): void {
  void handleExec({ source: "typed", text }, opts);
}

declare global {
  interface Window {
    spokenParts?: { session: typeof session; viewport: ViewportApi | null; exec: typeof handleExec };
  }
}

export function boot(): void {
  if (booted) return;
  booted = true;
  session.onChange = onSessionChange;
  kernel.ready.then(
    () => useApp.setState({ kernel: "ready" }),
    (e: unknown) => {
      const message = e instanceof Error ? e.message : "The geometry kernel could not start.";
      useApp.setState({ kernel: "failed", kernelError: message });
      toast("The geometry kernel could not start. Reload the page.", "bad");
    },
  );
  void restore();
  startBridge();
  window.spokenParts = {
    session,
    get viewport() {
      return getViewport();
    },
    exec: handleExec,
  };
}
