// The long-lived objects of the page: one kernel worker, one Session, one
// viewport. Everything else reaches them through this module.

import type { PointerSummary, SessionApi } from "../core/protocol";
import { Session } from "../core/session";
import { KITS } from "../core/standards";
import { createWorkerKernel } from "../kernel/client";
import type { Prefs } from "./store";
import { createViewport } from "./viewport";
import type { HoverInfo, ViewportApi } from "./viewport-api";

export const kernel = createWorkerKernel();
export const session: SessionApi = new Session(kernel);

let viewport: ViewportApi | null = null;
let stage: HTMLDivElement | null = null;
let lastHover: HoverInfo | null = null;

export function getViewport(): ViewportApi | null {
  return viewport;
}

/** The latest hover, kept outside React because it changes every frame. */
export function getHover(): HoverInfo | null {
  return lastHover;
}

/** What the mouse is on right now, in words, for the hub and the AI. */
export function pointerSummary(): PointerSummary | null {
  const hover = lastHover;
  if (!hover?.pick || !viewport) return null;
  const sel = viewport.getSelection();
  return {
    kind: hover.pick.kind,
    desc: hover.label || hover.pick.kind,
    point: hover.pick.point,
    selectedFaces: sel.faces.length,
    selectedEdges: sel.edges.length,
  };
}

export function snapValue(prefs: Prefs, kit: string): number {
  if (prefs.snap === "kit") return KITS.find((k) => k.key === kit)?.pitch ?? 8;
  return Number(prefs.snap);
}

/**
 * Put the viewport into `host`. The viewport is created once and its element
 * is moved if React remounts the host, so a remount never rebuilds the scene.
 */
export function mountViewport(host: HTMLElement, prefs: Prefs, onReady: (v: ViewportApi) => void): ViewportApi {
  if (!stage) {
    stage = document.createElement("div");
    stage.className = "viewport-stage";
  }
  if (stage.parentElement !== host) host.appendChild(stage);
  if (viewport) {
    viewport.resize();
    return viewport;
  }
  const created: ViewportApi = createViewport(stage, {
    snap: snapValue(prefs, session.kit),
    dimensions: prefs.dimensions,
    grid: prefs.grid,
    display: "shaded",
  });
  viewport = created;
  created.onHover((h) => {
    lastHover = h;
  });
  created.setGeometry(session.geometry);
  onReady(created);
  return created;
}
