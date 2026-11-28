// Named parameters, under the steps. Every number of every step is a slider
// here, and dragging one rebuilds the part as it moves (and re-lints it: the
// hardware linter over the viewport turns red or green as the slider goes).

import { useEffect, useRef, useState } from "react";
import type { ChangeEvent } from "react";
import { importDrawing } from "../../core/import2d";
import { paramCommand } from "../../core/params";
import type { ParamView } from "../../core/params";
import type { Command, DesignIssue } from "../../core/types";
import { act } from "../boot";
import { handleExec } from "../exec";
import { getViewport } from "../runtime";
import { toast, useApp } from "../store";

function point(issue: DesignIssue | undefined): void {
  if (!issue?.at) return;
  try {
    getViewport()?.applyEffect({ ui: "mark", at: issue.at, from: issue.from, to: issue.to, label: issue.title });
  } catch (e) {
    console.error("viewport:", e);
  }
}

// ------------------------------------------------------------------ live sliders

/** A drag sends many values; only the newest one waiting is ever built. */
const live: { busy: boolean; next: Command | null } = { busy: false, next: null };

function drive(cmd: Command): void {
  live.next = cmd;
  if (live.busy) return;
  live.busy = true;
  void (async () => {
    try {
      while (live.next) {
        const c = live.next;
        live.next = null;
        await handleExec({ source: "typed", commands: [c] }, { origin: "click", silent: true });
      }
    } finally {
      live.busy = false;
    }
  })();
}

const shown = (p: ParamView, v: number) => `${Math.round(v * 100) / 100}${p.unit === "deg" ? "°" : ""}`;

function ParamRow({ p }: { p: ParamView }) {
  const [drag, setDrag] = useState<number | null>(null);
  // While the thumb is held the slider shows the hand, not the last build, so it never jumps back.
  const value = drag ?? p.value;
  const onInput = (e: ChangeEvent<HTMLInputElement>) => {
    const v = Number(e.target.value);
    if (!Number.isFinite(v)) return;
    setDrag(v);
    if (v !== p.value) drive(paramCommand(p, v));
  };
  return (
    <label className="param" data-testid="param" data-name={p.name}>
      <span className="param-name" title={p.name}>{p.label}</span>
      <input
        type="range"
        min={p.min}
        max={p.max}
        step={p.grain}
        value={value}
        aria-label={p.label}
        onChange={onInput}
        onPointerUp={() => setDrag(null)}
        onBlur={() => setDrag(null)}
        onKeyUp={() => setDrag(null)}
      />
      <span className="param-value">{shown(p, value)}</span>
    </label>
  );
}

// ------------------------------------------------------------------ import

async function importFile(file: File): Promise<void> {
  try {
    if (file.size > 4 * 1024 * 1024) throw new Error("That file is over 4 MB. Export just the outline and holes.");
    const found = importDrawing(await file.text(), file.name);
    act({ type: "adopt", features: found.features, name: file.name, note: found.say });
  } catch (e) {
    toast(e instanceof Error && e.message ? e.message : "That file could not be read as a drawing.", "bad");
  }
}

const DRAWING = /\.(?:dxf|svg)$/i;

/** A drawing dropped anywhere on the window becomes a part with editable steps. */
function useDrop(): boolean {
  const [over, setOver] = useState(false);
  useEffect(() => {
    const hasFile = (e: DragEvent) => !!e.dataTransfer && [...e.dataTransfer.types].includes("Files");
    const onOver = (e: DragEvent) => {
      if (!hasFile(e)) return;
      e.preventDefault();
      setOver(true);
    };
    const onLeave = (e: DragEvent) => {
      if (!e.relatedTarget) setOver(false);
    };
    const onDrop = (e: DragEvent) => {
      if (!hasFile(e)) return;
      e.preventDefault();
      setOver(false);
      const file = [...(e.dataTransfer?.files ?? [])].find((f) => DRAWING.test(f.name));
      if (file) void importFile(file);
      else toast("Drop a DXF or SVG drawing to turn it into an editable part.", "info");
    };
    window.addEventListener("dragover", onOver);
    window.addEventListener("dragleave", onLeave);
    window.addEventListener("drop", onDrop);
    return () => {
      window.removeEventListener("dragover", onOver);
      window.removeEventListener("dragleave", onLeave);
      window.removeEventListener("drop", onDrop);
    };
  }, []);
  return over;
}

// ------------------------------------------------------------------ panel

const GROUP = { physics: "Physics", making: "Making" } as const;

export function DesignPanel() {
  const hasPart = useApp((s) => s.part.hasPart);
  const issues = useApp((s) => s.part.issues);
  const params = useApp((s) => s.part.params);
  const over = useDrop();
  const pick = useRef<HTMLInputElement>(null);
  const real = issues.filter((i) => i.severity !== "info");
  const notes = issues.filter((i) => i.severity === "info");
  const top = real[0]?.id ?? "";

  // A problem that just appeared is pointed at on the part, so nobody has to go looking for it.
  useEffect(() => {
    if (top) point(real[0]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [top]);

  const importer = (
    <>
      <input
        ref={pick}
        type="file"
        accept=".dxf,.svg"
        hidden
        data-testid="import-file"
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (file) void importFile(file);
        }}
      />
      <button type="button" className="design-import" data-testid="import-button" onClick={() => pick.current?.click()} title="Turn a DXF or SVG drawing into a part with editable steps. You can also drop the file anywhere.">
        Import DXF / SVG
      </button>
    </>
  );

  if (!hasPart) {
    return (
      <section className="design design-empty" data-over={over} aria-label="Import">
        {importer}
        <p className="faint">Old drawing? Drop it here and every hole becomes a parameter.</p>
      </section>
    );
  }

  // Findings, the process and Auto-Fix are the hardware linter's, over the viewport (LinterHud).
  // Notes that are not problems (what a bracket holds) stay here, next to the numbers that set them.
  return (
    <section className="design" data-over={over} data-testid="design-panel" aria-label="Parameters">
      {notes.length > 0 && (
        <ul className="design-issues">
          {notes.map((i) => (
            <li key={i.id} className="issue" data-testid="issue" data-rule={i.rule} data-severity={i.severity} onPointerEnter={() => point(i)}>
              <span className="issue-dot" aria-hidden="true" />
              <span className="issue-body">
                <span className="issue-title">{i.title}</span>
                <span className="issue-detail">
                  <em>{GROUP[i.group]}</em> · {i.detail}
                </span>
              </span>
            </li>
          ))}
        </ul>
      )}

      <header className="design-head">
        <h2>Parameters</h2>
        <span className="count">{params.length}</span>
      </header>
      <div className="params">
        {params.map((p) => (
          <ParamRow key={p.name} p={p} />
        ))}
      </div>
      {importer}
    </section>
  );
}
