// Demo checkpoints: the part as it stands after each step of the demo script.
// Ctrl+Alt+1..6 loads one, so a sentence that goes wrong on stage costs one
// key press instead of the demo. Each checkpoint is built by running the real
// Commands, through the same path as speech.

import type { Command } from "../core/types";
import { chipsFor } from "./chips";
import { handleExec } from "./exec";
import type { TranscriptEntry } from "./store";
import { closeCard, newId, setBar, toast, useApp } from "./store";

export interface DemoStep {
  /** What the presenter says at this step. */
  say: string;
  command: Command;
}

/**
 * The script, one entry per checkpoint. Checkpoint n is every entry up to and
 * including n. To change the demo, change this list.
 */
export const DEMO_STEPS: DemoStep[] = [
  { say: "start a plate, 96 by 64, 3 thick", command: { type: "create", shape: "plate", length: 96, width: 64, thickness: 3 } },
  { say: "hole here, M4", command: { type: "hole", spec: "M4", where: { at: "xy", x: -24, y: -16 } } },
  { say: "pattern it 2 by 2, 48 by 32", command: { type: "pattern", nx: 2, ny: 2, dx: 48, dy: 32 } },
  { say: "fillet the corners, 4", command: { type: "fillet", r: 4, edges: "vertical" } },
  { say: "slot in the centre, 20 by 6", command: { type: "slot", len: 20, wid: 6, where: { at: "center" } } },
  { say: "chamfer the top edges, half a mil", command: { type: "chamfer", d: 0.5, edges: "top" } },
];

/** Back to a plain look: a checkpoint must not inherit an x-ray or a section from the take that went wrong. */
const CLEAN_VIEW: Command[] = [
  { type: "select", what: "clear" },
  { type: "section", on: false },
  { type: "spin", on: false },
  { type: "display", mode: "shaded", on: true },
  { type: "view", view: "iso" },
];

/** The digit of a Ctrl+Alt+digit press that names a checkpoint, or 0. */
export function checkpointKey(e: KeyboardEvent): number {
  if (!e.ctrlKey || !e.altKey || e.metaKey || e.shiftKey || e.getModifierState("AltGraph")) return 0;
  // By physical key: with Ctrl+Alt held, many layouts report another character.
  const m = /^(?:Digit|Numpad)([1-9])$/.exec(e.code);
  const n = m ? Number(m[1]) : 0;
  return n >= 1 && n <= DEMO_STEPS.length ? n : 0;
}

export async function loadCheckpoint(n: number): Promise<boolean> {
  const steps = DEMO_STEPS.slice(0, n);
  if (!steps.length) return false;
  const t0 = performance.now();
  // Silent: this is stage machinery, not a sentence, and does not count for the clock.
  const out = await handleExec({ source: "typed", commands: [...steps.map((s) => s.command), ...CLEAN_VIEW] }, { silent: true, origin: "demo" });
  const failed = out.results.find((r) => !r.ok);
  if (failed) {
    toast(`Checkpoint ${n} did not build. ${failed.say}`, "bad");
    return false;
  }
  // The command bar then reads as it would had these sentences just been
  // spoken: the last one as the answer, the one before it on the line above.
  const ms = Math.round((performance.now() - t0) / steps.length);
  const lines: TranscriptEntry[] = steps.map((s, i) => ({ id: newId(), origin: "demo", text: s.say, chips: chipsFor(s.command), ok: true, say: out.results[i]?.say ?? "", ms }));
  const last = lines[lines.length - 1];
  closeCard();
  useApp.setState({ transcript: lines.slice(-6) });
  setBar({ phase: "done", id: last.id, origin: "demo", text: last.text, chips: last.chips, ok: true, say: last.say, ms: last.ms });
  return true;
}
