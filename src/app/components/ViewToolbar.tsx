// View shortcuts and display toggles. Each button runs the same Command the
// matching sentence would, so clicking also teaches what to say.

import type { ViewName } from "../../core/types";
import { act } from "../boot";
import type { IconName } from "../icons";
import { Icon } from "../icons";
import { useApp } from "../store";
import type { DisplayMode } from "../viewport-api";

const VIEWS: { view: ViewName; label: string; say: string }[] = [
  { view: "top", label: "Top", say: "top view" },
  { view: "front", label: "Front", say: "front view" },
  { view: "right", label: "Right", say: "right view" },
  { view: "iso", label: "Iso", say: "iso view" },
  { view: "fit", label: "Fit", say: "zoom to fit" },
];

const MODES: { mode: DisplayMode; icon: IconName; label: string; say: string }[] = [
  { mode: "shaded", icon: "shaded", label: "Shaded", say: "shaded" },
  { mode: "wireframe", icon: "wireframe", label: "Wireframe", say: "wireframe" },
  { mode: "xray", icon: "xray", label: "X-ray", say: "x-ray" },
];

/** The button's name and its sentence; just the sentence when they are the same words. */
function Tip({ label, say }: { label: string; say: string }) {
  return (
    <span className="tip" role="tooltip">
      {label.toLowerCase() !== say.toLowerCase() && label}
      <em>say "{say}"</em>
    </span>
  );
}

export function ViewToolbar() {
  const view = useApp((s) => s.view);
  const hasPart = useApp((s) => s.part.hasPart);

  return (
    <div className="toolbar" role="toolbar" aria-label="View" data-dim={!hasPart}>
      <div className="toolbar-group">
        {VIEWS.map((v) => (
          <button key={v.view} type="button" className="tool tool-text" aria-label={`${v.label} view`} onClick={() => act({ type: "view", view: v.view })}>
            {v.label}
            <Tip label={v.view === "fit" ? "Fit to screen" : `${v.label} view`} say={v.say} />
          </button>
        ))}
      </div>
      <span className="toolbar-rule" />
      <div className="toolbar-group" role="radiogroup" aria-label="Display">
        {MODES.map((m) => (
          <button
            key={m.mode}
            type="button"
            className="tool"
            role="radio"
            aria-checked={view.display === m.mode}
            aria-label={m.label}
            data-active={view.display === m.mode}
            onClick={() => act({ type: "display", mode: m.mode, on: true })}
          >
            <Icon name={m.icon} />
            <Tip label={m.label} say={m.say} />
          </button>
        ))}
      </div>
      <span className="toolbar-rule" />
      <div className="toolbar-group">
        <button type="button" className="tool" aria-pressed={view.dimensions} aria-label="Dimensions" data-active={view.dimensions} onClick={() => act({ type: "display", mode: "dimensions", on: !view.dimensions })}>
          <Icon name="dimensions" />
          <Tip label="Dimensions" say={view.dimensions ? "hide dimensions" : "show dimensions"} />
        </button>
        <button type="button" className="tool" aria-pressed={view.grid} aria-label="Grid" data-active={view.grid} onClick={() => act({ type: "display", mode: "grid", on: !view.grid })}>
          <Icon name="floor" />
          <Tip label="Grid" say={view.grid ? "hide grid" : "show grid"} />
        </button>
        <button type="button" className="tool" aria-pressed={view.section} aria-label="Section" data-active={view.section} onClick={() => act({ type: "section", on: !view.section })}>
          <Icon name="section" />
          <Tip label="Section" say={view.section ? "section off" : "section"} />
        </button>
      </div>
    </div>
  );
}
