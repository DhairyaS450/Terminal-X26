// The race clock: a stopwatch for "how long does this part take by voice".
// It answers to buttons, to Ctrl+Alt+T, and to a few sentences that the shell
// takes for itself before the CAD parser sees them.

import { useApp } from "./store";
import type { RaceState } from "./store";

const get = (): RaceState => useApp.getState().race;
const set = (patch: Partial<RaceState>): void => useApp.setState({ race: { ...get(), ...patch } });

export function raceElapsed(race: RaceState, now = Date.now()): number {
  return race.phase === "running" ? Math.max(0, now - race.startedAt) : race.elapsedMs;
}

/** 0:07.4 for the display. */
export function clockText(ms: number): string {
  const tenths = Math.floor(ms / 100);
  const minutes = Math.floor(tenths / 600);
  const seconds = Math.floor((tenths % 600) / 10);
  return `${minutes}:${String(seconds).padStart(2, "0")}.${tenths % 10}`;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

function spoken(ms: number): string {
  const s = Math.round(ms / 100) / 10;
  return s >= 60 ? `${Math.floor(s / 60)} min ${(s % 60).toFixed(1)} s` : `${s.toFixed(1)} seconds`;
}

export function startRace(at = Date.now()): string {
  const race = get();
  if (race.phase === "running") {
    set({ visible: true });
    return "The clock is already running.";
  }
  // Starting a stopped clock carries on from the time it shows.
  set({ visible: true, phase: "running", startedAt: at - race.elapsedMs });
  return race.elapsedMs > 0 ? "Clock running again." : "Clock started.";
}

export function stopRace(at = Date.now()): string {
  const race = get();
  if (race.phase !== "running") return race.phase === "stopped" ? `The clock is stopped at ${spoken(race.elapsedMs)}.` : "The clock is not running.";
  const elapsedMs = Math.max(0, at - race.startedAt);
  set({ phase: "stopped", elapsedMs });
  return `Stopped at ${spoken(elapsedMs)}, ${plural(race.sentences, "sentence")}.`;
}

export function resetRace(): string {
  set({ visible: true, phase: "ready", startedAt: 0, elapsedMs: 0, sentences: 0 });
  return "Clock reset. It starts with your next sentence.";
}

export function showRace(visible: boolean): string {
  set({ visible });
  return visible ? "Clock shown." : "Clock hidden.";
}

export function toggleRace(): void {
  set({ visible: !get().visible });
}

/**
 * One sentence was heard. A clock that is on screen and ready starts with it,
 * at the moment it was heard rather than when its build finished.
 */
export function countSentence(heardAt = Date.now()): void {
  const race = get();
  if (race.phase === "running") set({ sentences: race.sentences + 1 });
  else if (race.phase === "ready" && race.visible) set({ phase: "running", startedAt: Math.min(heardAt, Date.now()), sentences: 1 });
}

const NOUN = "(?:clock|timer|stopwatch|stop watch|race)";
const CLOCK: { re: RegExp; run: (at: number) => string }[] = [
  { re: new RegExp(`^(?:start|begin|run|resume)(?: the)? ${NOUN}$`), run: (at) => startRace(at) },
  { re: new RegExp(`^(?:stop|pause|halt|end)(?: the)? ${NOUN}$`), run: (at) => stopRace(at) },
  { re: new RegExp(`^(?:reset|restart|clear|zero)(?: the)? ${NOUN}$`), run: () => resetRace() },
  { re: new RegExp(`^(?:show)(?: me)?(?: the)? ${NOUN}$`), run: () => showRace(true) },
  { re: new RegExp(`^(?:hide)(?: the)? ${NOUN}$`), run: () => showRace(false) },
];

function clockRule(text: string): (typeof CLOCK)[number] | null {
  const plain = text
    .toLowerCase()
    .replace(/\bplease\b/g, " ")
    .replace(/[^a-z ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return plain ? (CLOCK.find((c) => c.re.test(plain)) ?? null) : null;
}

/** True when a sentence is about the clock, and so not for the CAD parser. */
export function isClockSentence(text: string): boolean {
  return clockRule(text) !== null;
}

/**
 * Runs a sentence if it is about the clock and returns what to say back, or
 * null when the sentence is for the CAD parser.
 */
export function clockCommand(text: string, heardAt = Date.now()): string | null {
  return clockRule(text)?.run(heardAt) ?? null;
}
