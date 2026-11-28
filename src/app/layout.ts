// Tells the viewport how much of it the app chrome covers, measured from the
// real elements, so a framed part always sits in the space that is free.

import { getViewport } from "./runtime";
import type { ViewportOptions } from "./viewport-api";

type Padding = ViewportOptions["padding"];

/** Elements that can lie over the viewport, and the side each one hugs. */
type Side = keyof Padding | "corner";

/**
 * Elements that can lie over the viewport, and the side each one hugs. A
 * corner panel (the answer card, the race clock) counts against whichever of
 * its two sides costs the part less room.
 */
const CHROME: { selector: string; side: Side }[] = [
  { selector: ".topbar", side: "top" },
  { selector: ".toolbar", side: "top" },
  { selector: ".steps", side: "left" },
  { selector: ".command-card", side: "bottom" },
  { selector: ".sheet", side: "right" },
  { selector: ".hud", side: "corner" },
  { selector: ".lint", side: "corner" },
  { selector: ".result-card", side: "corner" },
];

/**
 * The command card grows by a line when an answer wraps. Following every such
 * change would make the part breathe after each sentence, so the bottom margin
 * only moves when it is off by more than this.
 */
const BOTTOM_SLACK = 28;

let applied: Padding | null = null;

function overlap(host: DOMRect, el: HTMLElement, side: keyof Padding): number {
  const r = el.getBoundingClientRect();
  if (r.width === 0 || r.height === 0) return 0;
  switch (side) {
    case "top":
      return r.bottom - host.top;
    case "bottom":
      return host.bottom - r.top;
    case "left":
      return r.right - host.left;
    case "right":
      // A sheet docked to the right edge slides in; while it does, its painted
      // box is still short of where it will rest, so its laid-out width counts.
      return r.right >= host.right - 1 ? el.offsetWidth : host.right - r.left;
  }
}

export function measurePadding(host: HTMLElement): Padding {
  const box = host.getBoundingClientRect();
  const out: Padding = { top: 0, right: 0, bottom: 0, left: 0 };
  const corners: HTMLElement[] = [];
  for (const { selector, side } of CHROME) {
    for (const el of document.querySelectorAll<HTMLElement>(selector)) {
      if (side === "corner") {
        corners.push(el);
        continue;
      }
      const limit = side === "top" || side === "bottom" ? box.height : box.width;
      out[side] = Math.max(out[side], Math.min(limit, Math.round(overlap(box, el, side))));
    }
  }
  // Corner panels after the edges, so a panel that already sits inside an edge's band costs nothing.
  for (const el of corners) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) continue;
    const vertical: keyof Padding = r.top + r.height / 2 < box.top + box.height / 2 ? "top" : "bottom";
    const horizontal: keyof Padding = r.left + r.width / 2 < box.left + box.width / 2 ? "left" : "right";
    const v = Math.round(Math.min(box.height, overlap(box, el, vertical)));
    const h = Math.round(Math.min(box.width, overlap(box, el, horizontal)));
    if (v <= out[vertical] || h <= out[horizontal]) continue;
    // Grow the side that leaves the larger share of the free area.
    const freeW = box.width - out.left - out.right;
    const freeH = box.height - out.top - out.bottom;
    const keepIfV = (freeH - (v - out[vertical])) / Math.max(1, freeH);
    const keepIfH = (freeW - (h - out[horizontal])) / Math.max(1, freeW);
    if (keepIfV >= keepIfH) out[vertical] = v;
    else out[horizontal] = h;
  }
  return out;
}

/** Measure now and hand the result to the viewport if it changed. */
export function syncPadding(host: HTMLElement): void {
  const viewport = getViewport();
  if (!viewport) return;
  const next = measurePadding(host);
  if (applied) {
    const drift = next.bottom - applied.bottom;
    if (Math.abs(drift) <= BOTTOM_SLACK) next.bottom = applied.bottom;
    if (next.top === applied.top && next.right === applied.right && next.bottom === applied.bottom && next.left === applied.left) return;
  }
  applied = next;
  viewport.setOptions({ padding: next });
}

/**
 * Keep the viewport's padding in step with the chrome around `host`. Returns
 * a function that stops watching.
 */
export function watchPadding(host: HTMLElement): () => void {
  const run = () => syncPadding(host);
  const sizes = new ResizeObserver(run);
  const observed = new Set<Element>();
  const observe = () => {
    for (const { selector } of CHROME) {
      for (const el of document.querySelectorAll(selector)) {
        if (observed.has(el)) continue;
        observed.add(el);
        sizes.observe(el);
      }
    }
    for (const el of observed) {
      if (el.isConnected) continue;
      observed.delete(el);
      sizes.unobserve(el);
    }
  };
  sizes.observe(host);
  // The cheat sheet comes and goes; pick it up as it is added or removed.
  const tree = new MutationObserver(() => {
    observe();
    run();
  });
  const stage = host.parentElement ?? host;
  tree.observe(stage, { childList: true });
  observe();
  run();
  return () => {
    sizes.disconnect();
    tree.disconnect();
  };
}
