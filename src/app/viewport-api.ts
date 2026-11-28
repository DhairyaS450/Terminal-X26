// Contract between the 3D viewport (src/app/viewport/*) and the app shell.

import type { Pick, PartGeometry, PointerContext, UiEffect, Vec3 } from "../core/types";

export type DisplayMode = "shaded" | "wireframe" | "xray";

export interface ViewportOptions {
  /** Snap increment for the point under the cursor, in mm. 0 turns snapping off. */
  snap: number;
  dimensions: boolean;
  grid: boolean;
  display: DisplayMode;
  /**
   * CSS pixels of the viewport covered by app chrome on each side (top bar, command bar, an open
   * side sheet). Framing (fit, the standard views, the first appearance of a part) keeps the part
   * inside the remaining area. Changing it reframes smoothly.
   */
  padding: { top: number; right: number; bottom: number; left: number };
}

export interface HoverInfo {
  pick: Pick | null;
  /** Cursor position in CSS pixels, relative to the viewport container. */
  screen: { x: number; y: number };
  /** Plain words for the readout chip, e.g. "top face" / "vertical edge, 3 long". */
  label: string;
}

export interface ViewportApi {
  /**
   * Show a new solid. Faces that did not exist before pulse briefly so the
   * person sees exactly what their words changed. The first geometry (and any
   * change from "no part") also frames the camera.
   */
  setGeometry(g: PartGeometry | null): void;
  /** Camera moves, display modes, section, spin, markers, selection changes. */
  applyEffect(e: UiEffect): void;
  /**
   * What the mouse was "saying" over the last `windowMs` milliseconds: the
   * current selection, plus the face or edge the cursor rested on longest
   * (people point first, then finish the sentence). Pass 0 for right now.
   * The hover point is already snapped.
   */
  getPointer(windowMs?: number): PointerContext;
  getSelection(): { faces: number[]; edges: number[] };
  setSelection(sel: { faces: number[]; edges: number[] }): void;
  setOptions(o: Partial<ViewportOptions>): void;
  getOptions(): ViewportOptions;
  /** Fired on every hover change (throttled to animation frames). */
  onHover(cb: (h: HoverInfo) => void): () => void;
  onSelection(cb: (sel: { faces: number[]; edges: number[] }) => void): () => void;
  /** Tint these faces softly (the faces a step hovered in the list made). Pass [] to clear. */
  highlightFaces(faces: number[]): void;
  /**
   * The hardware linter's findings on the solid now shown: these faces glow red (#ef4444) and
   * these edges get a red outline. `focus`: the finding picked in the list glows stronger. [] clears.
   */
  setLint(faces: number[], edges: number[], focus?: number[]): void;
  /** The part just turned manufacturable: an emerald (#10b981) pulse over the whole part. */
  passPulse(): void;
  /** A ripple at a 3D point: "it happened here". */
  flashAt(point: Vec3, label?: string): void;
  /** PNG data URL of the current view. */
  snapshot(): string;
  resize(): void;
  dispose(): void;
}

/** Implemented in src/app/viewport/index.ts */
export type CreateViewport = (container: HTMLElement, options?: Partial<ViewportOptions>) => ViewportApi;
