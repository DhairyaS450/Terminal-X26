// Top bar: what the part is, undo and redo, the hardware linter's process
// switch and verdict, the demo part, the VoiceOS link, the last round trip,
// settings (material and kit live there) and help.

import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { massText, mm } from "../../core/describe";
import { fromProcess, LINT_PROFILES } from "../../core/linter";
import { KITS, MATERIALS } from "../../core/standards";
import type { Process } from "../../core/types";
import { act, applyPrefs } from "../boot";
import { loadDemoPart } from "../demo";
import { Icon, Mark } from "../icons";
import { AiSummary } from "./AiSettings";
import { toggleRace } from "../race";
import type { SnapMode } from "../store";
import { useApp } from "../store";

/** Close a popover on an outside press or Escape. */
function useDismiss(open: boolean, close: () => void) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (ref.current && e.target instanceof Node && !ref.current.contains(e.target)) close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // A menu open inside this popover closes first; this one waits for the next press.
      const el = ref.current;
      if (el && !el.matches(".picker") && el.querySelector('.picker[data-open="true"]')) return;
      e.stopPropagation();
      close();
    };
    document.addEventListener("pointerdown", onDown, true);
    window.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [open, close]);
  return ref;
}

interface Option {
  key: string;
  label: string;
  hint?: string;
}

export function Picker({ label, value, options, onPick, align = "left" }: { label: string; value: string; options: Option[]; onPick: (key: string) => void; align?: "left" | "right" }) {
  const [open, setOpen] = useState(false);
  const ref = useDismiss(open, () => setOpen(false));
  const current = options.find((o) => o.key === value);
  return (
    <div className="picker" ref={ref} data-open={open}>
      <button type="button" className="picker-button" aria-haspopup="listbox" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="picker-label">{label}</span>
        <span className="picker-value">{current?.label ?? value}</span>
        <Icon name="chevron" size={12} />
      </button>
      {open && (
        <ul className="menu" role="listbox" aria-label={label} data-align={align}>
          {options.map((o) => (
            <li key={o.key} role="option" aria-selected={o.key === value}>
              <button
                type="button"
                className="menu-item"
                data-active={o.key === value}
                onClick={() => {
                  setOpen(false);
                  if (o.key !== value) onPick(o.key);
                }}
              >
                <span className="menu-check">{o.key === value && <Icon name="check" size={12} />}</span>
                <span className="menu-label">{o.label}</span>
                {o.hint && <span className="menu-hint">{o.hint}</span>}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

const MATERIAL_OPTIONS: Option[] = MATERIALS.map((m) => ({ key: m.key, label: m.name, hint: `${m.density.toFixed(2)} g/cm³` }));
/** The order of the process control and of Alt+1/2/3. */
const LINT_ORDER: Process[] = ["fdm", "laser", "cnc"];

function Segmented<T extends string>({ value, options, onPick, label }: { value: T; options: { key: T; label: ReactNode }[]; onPick: (key: T) => void; label: string }) {
  return (
    <div className="segmented" role="radiogroup" aria-label={label}>
      {options.map((o) => (
        <button key={o.key} type="button" role="radio" aria-checked={o.key === value} data-active={o.key === value} onClick={() => onPick(o.key)}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

function Settings() {
  const open = useApp((s) => s.settingsOpen);
  const prefs = useApp((s) => s.prefs);
  const material = useApp((s) => s.part.material);
  const kit = useApp((s) => s.part.kit);
  const dimensions = useApp((s) => s.view.dimensions);
  const clock = useApp((s) => s.race.visible);
  const ref = useDismiss(open, () => useApp.setState({ settingsOpen: false }));
  const pitch = KITS.find((k) => k.key === kit)?.pitch ?? 8;

  return (
    <div className="settings-anchor" ref={ref}>
      <button
        type="button"
        className="icon-button"
        data-active={open}
        title="Settings"
        aria-label="Settings"
        aria-expanded={open}
        data-testid="settings-button"
        onClick={() => useApp.setState({ settingsOpen: !open, cheatOpen: false })}
      >
        <Icon name="settings" size={18} />
      </button>
      {open && (
        <div className="popover settings" role="dialog" aria-label="Settings" data-testid="settings">
          <h3>Settings</h3>

          <div className="field">
            <div className="field-head">
              <span>Snap</span>
              <small>The point under the cursor lands on this step, in mm.</small>
            </div>
            <Segmented<SnapMode>
              label="Snap increment"
              value={prefs.snap}
              onPick={(snap) => applyPrefs({ snap })}
              options={[
                { key: "0.5", label: "0.5" },
                { key: "1", label: "1" },
                { key: "2", label: "2" },
                { key: "kit", label: `Kit pitch · ${pitch}` },
              ]}
            />
          </div>

          <div className="field">
            <div className="field-head">
              <span>Kit</span>
              <small>Sets the hole grid for "hole grid" and kit snapping.</small>
            </div>
            <Segmented label="Kit" value={kit} onPick={(key) => act({ type: "kitset", kit: key })} options={KITS.map((k) => ({ key: k.key, label: k.name }))} />
          </div>

          <div className="field field-row">
            <div className="field-head">
              <span>Default material</span>
              <small>Used for weight.</small>
            </div>
            <Picker label="Material" value={material} options={MATERIAL_OPTIONS} onPick={(key) => act({ type: "material", material: key })} align="right" />
          </div>

          <div className="field field-row">
            <div className="field-head">
              <span>Dimension labels</span>
              <small>Overall sizes drawn on the part.</small>
            </div>
            <button
              type="button"
              className="switch"
              role="switch"
              aria-checked={dimensions}
              aria-label="Dimension labels"
              data-on={dimensions}
              onClick={() => act({ type: "display", mode: "dimensions", on: !dimensions })}
            >
              <i />
            </button>
          </div>

          <div className="field field-row">
            <div className="field-head">
              <span>Race clock</span>
              <small>Times a run and counts its sentences. Ctrl+Alt+T</small>
            </div>
            <button type="button" className="switch" role="switch" aria-checked={clock} aria-label="Race clock" data-on={clock} data-testid="clock-switch" onClick={toggleRace}>
              <i />
            </button>
          </div>

          <AiSummary />
        </div>
      )}
    </div>
  );
}

/** 3D Print | Laser Cut | CNC: the process the hardware linter checks against. Alt+1, 2, 3. */
function ProcessSwitch() {
  const process = useApp((s) => s.part.process);
  const hasPart = useApp((s) => s.part.hasPart);
  return (
    <div className="process-switch" role="radiogroup" aria-label="Manufacturing process" data-testid="process-switch">
      {LINT_ORDER.map((key, i) => {
        const on = key === process && hasPart;
        return (
          <button
            key={key}
            type="button"
            role="radio"
            aria-checked={on}
            data-active={on}
            data-testid={`process-${key}`}
            title={`Lint for ${LINT_PROFILES[fromProcess(key)].name} (Alt+${i + 1})`}
            onClick={() => (hasPart ? key !== process && act({ type: "process", process: key }) : void loadDemoPart(key))}
          >
            {LINT_PROFILES[fromProcess(key)].label}
          </button>
        );
      })}
    </div>
  );
}

/** Red "2 issues" or green "Manufacturable ✓": the linter's verdict at a glance. */
function LintPill() {
  const hasPart = useApp((s) => s.part.hasPart);
  const issues = useApp((s) => s.part.issues);
  const real = issues.filter((i) => i.severity !== "info").length;
  const state = !hasPart ? "none" : real ? "bad" : "ok";
  return (
    <span className="lint-pill" data-state={state} data-testid="lint-pill" title="What the hardware linter finds for the chosen process">
      <i />
      {!hasPart ? "No part" : real ? `${real} issue${real === 1 ? "" : "s"}` : "Manufacturable ✓"}
    </span>
  );
}

export function TopBar() {
  const part = useApp((s) => s.part);
  const lastMs = useApp((s) => s.lastMs);
  const cheatOpen = useApp((s) => s.cheatOpen);
  const kernel = useApp((s) => s.kernel);

  const { size, volume } = part.summary;
  const density = MATERIALS.find((m) => m.key === part.material)?.density ?? 2.7;

  return (
    <header className="topbar">
      <div className="brand">
        <Mark />
        <span className="wordmark">Spoken Parts</span>
      </div>

      <div className="part" data-empty={!part.hasPart}>
        <span className="part-name" data-testid="part-name">
          {part.hasPart ? part.summary.name : "No part yet"}
        </span>
        {size && (
          <span className="part-facts">
            {mm(size[0])} × {mm(size[1])} × {mm(size[2])} mm
            <i />
            {massText((volume / 1000) * density)}
          </span>
        )}
      </div>

      <div className="history">
        <button type="button" className="icon-button" title="Undo (Ctrl+Z)" aria-label="Undo" disabled={!part.canUndo} onClick={() => act({ type: "undo" })}>
          <Icon name="undo" size={18} />
        </button>
        <button type="button" className="icon-button" title="Redo (Ctrl+Shift+Z)" aria-label="Redo" disabled={!part.canRedo} onClick={() => act({ type: "redo" })}>
          <Icon name="redo" size={18} />
        </button>
      </div>

      <div className="topbar-space" />

      <ProcessSwitch />
      <LintPill />
      <button type="button" className="demo-button" data-testid="load-demo" title="Load a 60 × 40 bracket with real flaws for every process (Alt+0)" onClick={() => void loadDemoPart()}>
        Load demo part
      </button>

      <div className="topbar-space" />

      <span className="latency" title="Time from hearing the command to the rebuilt part" data-testid="latency">
        {kernel === "loading" ? (
          <>
            <span className="spinner" aria-hidden="true" />
            <span className="latency-words">loading kernel</span>
          </>
        ) : lastMs === null ? null : (
          <>
            <span className="latency-words">heard → built in </span>
            <b>{lastMs}</b> ms
          </>
        )}
      </span>

      <Settings />
      <button
        type="button"
        className="icon-button help-button"
        data-active={cheatOpen}
        title="Things to say (?)"
        aria-label="Things to say"
        aria-expanded={cheatOpen}
        data-testid="help-button"
        onClick={() => useApp.setState({ cheatOpen: !cheatOpen, settingsOpen: false })}
      >
        <Icon name="say" size={18} />
        <span className="help-label">Things to say</span>
      </button>
    </header>
  );
}
