import { useEffect, useRef } from "react";
import { act, attachViewport } from "./boot";
import { AiSettings } from "./components/AiSettings";
import { CommandBar } from "./components/CommandBar";
import { CheatSheet, EmptyState, Toasts } from "./components/Overlays";
import { RaceHud } from "./components/RaceHud";
import { ResultCard } from "./components/ResultCard";
import { StepsPanel } from "./components/StepsPanel";
import { TopBar } from "./components/TopBar";
import { ViewToolbar } from "./components/ViewToolbar";
import { LinterHud, runAutoFix } from "./components/LinterHud";
import { checkpointKey, loadCheckpoint, loadDemoPart } from "./demo";
import type { Process } from "../core/types";

/** Alt+1, Alt+2, Alt+3: the order of the process control in the top bar. */
const PROCESS_BY_KEY: Process[] = ["fdm", "laser", "cnc"];
import { handleExec } from "./exec";
import { watchPadding } from "./layout";
import { toggleRace } from "./race";
import { closeCard, useApp } from "./store";

function ViewportHost() {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const host = ref.current;
    if (!host) return;
    const viewport = attachViewport(host);
    const observer = new ResizeObserver(() => viewport.resize());
    observer.observe(host);
    // The toolbar, the command bar and an open sheet lie over the viewport;
    // it frames the part in what they leave free.
    const unwatch = watchPadding(host);
    return () => {
      observer.disconnect();
      unwatch();
    };
  }, []);
  return <div className="viewport-host" ref={ref} data-testid="viewport" />;
}

function isOtherTextEntry(el: Element | null): boolean {
  if (!(el instanceof HTMLElement) || el.id === "command-input") return false;
  return el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable;
}

function useShortcuts() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const active = document.activeElement;
      const bar = document.getElementById("command-input") as HTMLInputElement | null;
      const mod = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();

      // Stage keys for the presenter. Matched by physical key, and before
      // anything else, so they work wherever the focus happens to be. AltGr
      // also reports Ctrl+Alt, and on many layouts AltGr+digit types a
      // character: that is writing, not a stage key.
      if (e.ctrlKey && e.altKey && !e.metaKey && !e.getModifierState("AltGraph")) {
        const checkpoint = checkpointKey(e);
        if (checkpoint) {
          e.preventDefault();
          if (!e.repeat) void loadCheckpoint(checkpoint);
          return;
        }
        if (e.code === "KeyT" && !e.shiftKey) {
          e.preventDefault();
          if (!e.repeat) toggleRace();
          return;
        }
      }

      // The linter's stage keys, for when the microphone fails mid-demo: Alt+1/2/3 picks the
      // process, Alt+F runs Auto-Fix, Alt+0 loads the demo part. By physical key, Alt alone.
      if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.getModifierState("AltGraph")) {
        const digit = /^(?:Digit|Numpad)([0-3])$/.exec(e.code)?.[1];
        const stage = digit !== undefined ? Number(digit) : e.code === "KeyF" ? -1 : null;
        if (stage !== null) {
          e.preventDefault();
          if (e.repeat) return;
          if (stage === 0) void loadDemoPart();
          else if (stage === -1) runAutoFix();
          else act({ type: "process", process: PROCESS_BY_KEY[stage - 1] });
          return;
        }
      }

      if (mod && !e.altKey && (key === "z" || key === "y")) {
        // Inside a field with text, Ctrl+Z belongs to the text.
        if (isOtherTextEntry(active) || (active === bar && bar?.value)) return;
        e.preventDefault();
        act({ type: key === "y" || e.shiftKey ? "redo" : "undo" });
        return;
      }
      if (e.key === "Escape") {
        if (isOtherTextEntry(active)) return;
        const s = useApp.getState();
        if (s.cheatOpen) useApp.setState({ cheatOpen: false });
        else if (s.card?.pinned) closeCard();
        else void handleExec({ source: "typed", commands: [{ type: "select", what: "clear" }] }, { silent: true });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
}

export function App() {
  const hasPart = useApp((s) => s.part.hasPart);
  const restoring = useApp((s) => s.restoring);
  const cheatOpen = useApp((s) => s.cheatOpen);
  const hud = useApp((s) => s.race.visible);
  useShortcuts();

  return (
    <div className="app" data-sheet={cheatOpen} data-hud={hud}>
      <TopBar />
      <StepsPanel />
      <main className="stage">
        <ViewportHost />
        <ViewToolbar />
        {hasPart && <LinterHud />}
        {/* The presenter's race clock: off unless switched on in Settings or with Ctrl+Alt+T. */}
        {hud && <RaceHud />}
        {!hasPart && !restoring && <EmptyState />}
        {!hasPart && restoring && (
          <div className="restoring" data-testid="restoring">
            <span className="spinner" aria-hidden="true" />
            Restoring your part
          </div>
        )}
        <ResultCard />
        <CommandBar />
        <CheatSheet />
      </main>
      <Toasts />
      <AiSettings />
    </div>
  );
}
