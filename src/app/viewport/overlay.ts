// HTML drawn over the canvas: the readout chip that follows the cursor, the
// dimension numbers, the "it happened here" ripple and the labelled mark.
// Text stays crisp at any zoom this way, and none of it catches the pointer.

import type { Vec3 } from "../../core/types";
import { CSS, SIZES } from "./theme";

const STYLE_ID = "spoken-parts-viewport-style";

const STYLE = `
.spv-root { position: relative; width: 100%; height: 100%; overflow: hidden; }
.spv-canvas { position: absolute; inset: 0; width: 100%; height: 100%; display: block; outline: none; touch-action: none; }
.spv-overlay { position: absolute; inset: 0; overflow: hidden; pointer-events: none; user-select: none; font-family: ${CSS.ui}; }
.spv-chip { position: absolute; left: 0; top: 0; display: flex; align-items: center; gap: 8px; padding: 5px 10px 5px 9px;
  background: color-mix(in srgb, ${CSS.panel} 92%, transparent); border: 1px solid ${CSS.line}; border-radius: 8px;
  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.38); color: ${CSS.text}; font-size: 12px; line-height: 16px; font-weight: 500; white-space: nowrap;
  letter-spacing: 0.01em; opacity: 0; transition: opacity 140ms ease-out; will-change: transform, opacity; }
.spv-chip.spv-on { opacity: 1; }
.spv-chip-dot { width: 6px; height: 6px; border-radius: 50%; background: ${CSS.accent}; box-shadow: 0 0 0 3px color-mix(in srgb, ${CSS.accent} 22%, transparent); flex: none; }
.spv-chip.spv-selected .spv-chip-dot { background: ${CSS.select}; box-shadow: 0 0 0 3px color-mix(in srgb, ${CSS.select} 22%, transparent); }
.spv-chip-coords { font-family: ${CSS.mono}; font-size: 11.5px; font-variant-numeric: tabular-nums; color: ${CSS.muted}; white-space: pre;
  padding-left: 8px; border-left: 1px solid ${CSS.line}; }
.spv-chip-coords:empty { display: none; }
.spv-dim { position: absolute; left: 0; top: 0; padding: 1px 7px; background: color-mix(in srgb, ${CSS.bg} 90%, transparent);
  border: 1px solid ${CSS.line}; border-radius: 6px; color: ${CSS.text}; font-family: ${CSS.mono}; font-size: 11.5px; line-height: 16px;
  font-variant-numeric: tabular-nums; white-space: nowrap; display: none; will-change: transform; }
.spv-flash { position: absolute; left: 0; top: 0; width: 0; height: 0; }
.spv-flash-ring { position: absolute; left: -34px; top: -34px; width: 68px; height: 68px; border-radius: 50%; border: 2px solid ${CSS.accent};
  box-shadow: 0 0 12px color-mix(in srgb, ${CSS.accent} 45%, transparent), inset 0 0 10px color-mix(in srgb, ${CSS.accent} 22%, transparent);
  opacity: 0; animation: spv-ring ${SIZES.flashMs}ms cubic-bezier(0.2, 0.7, 0.3, 1) forwards; }
.spv-flash-ring + .spv-flash-ring { border-width: 1.5px; animation-delay: 130ms; }
.spv-flash-dot { position: absolute; left: -3px; top: -3px; width: 6px; height: 6px; border-radius: 50%; background: ${CSS.accent};
  animation: spv-dot ${SIZES.flashMs}ms ease-out forwards; }
.spv-flash-label { position: absolute; left: 0; top: 40px; transform: translateX(-50%); padding: 2px 8px; border-radius: 6px;
  background: color-mix(in srgb, ${CSS.panel} 92%, transparent); border: 1px solid color-mix(in srgb, ${CSS.accent} 45%, ${CSS.line});
  color: ${CSS.text}; font-size: 11.5px; line-height: 16px; font-weight: 500; white-space: nowrap; opacity: 0;
  animation: spv-label ${SIZES.flashMs}ms ease-out forwards; }
@keyframes spv-ring { 0% { transform: scale(0.1); opacity: 1; } 45% { opacity: 0.85; } 100% { transform: scale(1); opacity: 0; } }
@keyframes spv-dot { 0% { transform: scale(1.6); opacity: 1; } 100% { transform: scale(0.6); opacity: 0; } }
@keyframes spv-label { 0% { opacity: 0; } 18% { opacity: 1; } 70% { opacity: 1; } 100% { opacity: 0; } }
.spv-mark { position: absolute; inset: 0; width: 100%; height: 100%; overflow: visible; opacity: 0; transition: opacity 320ms ease-out; }
.spv-mark.spv-on { opacity: 1; }
.spv-mark line { stroke: ${CSS.accent}; stroke-width: 2; stroke-linecap: round; }
.spv-mark circle { fill: ${CSS.accent}; stroke: ${CSS.bg}; stroke-width: 1.5; }
.spv-mark .spv-mark-tick { stroke-width: 2.4; }
.spv-mark .spv-mark-lead { stroke: ${CSS.accent}; stroke-width: 1.2; stroke-dasharray: 3 3; opacity: 0.85; }
.spv-mark .spv-mark-ring { fill: none; stroke: ${CSS.accent}; stroke-width: 2.2; transform-box: fill-box; transform-origin: center; animation: spv-mark-ring 1400ms ease-in-out infinite; }
@keyframes spv-mark-ring { 0%, 100% { transform: scale(0.82); opacity: 0.95; } 50% { transform: scale(1.12); opacity: 0.45; } }
.spv-mark-label { position: absolute; left: 0; top: 0; padding: 3px 9px; border-radius: 8px; background: color-mix(in srgb, ${CSS.panel} 94%, transparent);
  border: 1px solid color-mix(in srgb, ${CSS.accent} 55%, ${CSS.line}); color: ${CSS.text}; font-size: 12px; line-height: 16px; font-weight: 500;
  white-space: nowrap; box-shadow: 0 6px 20px rgba(0, 0, 0, 0.38); opacity: 0; transition: opacity 320ms ease-out; will-change: transform; }
.spv-mark-label.spv-on { opacity: 1; }
@media (prefers-reduced-motion: reduce) { .spv-flash-ring { animation-duration: 1ms; } }
`;

export function installStyle(doc: Document): void {
  if (doc.getElementById(STYLE_ID)) return;
  const style = doc.createElement("style");
  style.id = STYLE_ID;
  style.textContent = STYLE;
  doc.head.appendChild(style);
}

export interface Projected {
  x: number;
  y: number;
  /** False when the point is behind the camera. */
  visible: boolean;
}

export type Project = (p: Vec3, out: Projected) => Projected;

interface Flash {
  el: HTMLDivElement;
  point: Vec3;
  t0: number;
  placed: boolean;
}

interface Mark {
  at: Vec3;
  from: Vec3 | null;
  to: Vec3 | null;
  label: string;
  t0: number;
  placed: boolean;
}

/** The shortest a marked span is drawn on screen, in CSS px. */
const MARK_SPAN_PX = 30;
const SVG = "http://www.w3.org/2000/svg";

export class Overlay {
  readonly root: HTMLDivElement;
  private readonly chip: HTMLDivElement;
  private readonly chipLabel: HTMLSpanElement;
  private readonly chipCoords: HTMLSpanElement;
  private chipText = "";
  private chipW = 0;
  private chipH = 0;
  private chipOn = false;

  private readonly dims: { el: HTMLDivElement; text: string; x: number; y: number; on: boolean }[] = [];

  private flashes: Flash[] = [];

  private readonly markSvg: SVGSVGElement;
  private readonly markLine: SVGLineElement;
  private readonly markDots: SVGCircleElement[];
  private readonly markLabel: HTMLDivElement;
  private readonly markTicks: SVGLineElement[];
  private readonly markLead: SVGLineElement;
  private readonly markRing: SVGCircleElement;
  private mark: Mark | null = null;
  private markLabelW = 0;
  private readonly markScreen = { ax: 0, ay: 0, bx: 0, by: 0, lx: 0, ly: 0, line: false, shown: false };

  private readonly tmp: Projected = { x: 0, y: 0, visible: false };

  constructor(private readonly container: HTMLElement) {
    const doc = container.ownerDocument;
    this.root = doc.createElement("div");
    this.root.className = "spv-overlay";

    for (let i = 0; i < 3; i++) {
      const el = doc.createElement("div");
      el.className = "spv-dim";
      this.root.appendChild(el);
      this.dims.push({ el, text: "", x: 0, y: 0, on: false });
    }

    this.markSvg = doc.createElementNS(SVG, "svg");
    this.markSvg.setAttribute("class", "spv-mark");
    this.markLine = doc.createElementNS(SVG, "line");
    this.markDots = [doc.createElementNS(SVG, "circle"), doc.createElementNS(SVG, "circle")];
    for (const d of this.markDots) d.setAttribute("r", "3.5");
    this.markTicks = [doc.createElementNS(SVG, "line"), doc.createElementNS(SVG, "line")];
    for (const t of this.markTicks) t.setAttribute("class", "spv-mark-tick");
    this.markLead = doc.createElementNS(SVG, "line");
    this.markLead.setAttribute("class", "spv-mark-lead");
    this.markRing = doc.createElementNS(SVG, "circle");
    this.markRing.setAttribute("class", "spv-mark-ring");
    this.markRing.setAttribute("r", "18");
    this.markSvg.append(this.markRing, this.markLead, this.markLine, ...this.markTicks, ...this.markDots);
    this.markLabel = doc.createElement("div");
    this.markLabel.className = "spv-mark-label";
    this.root.append(this.markSvg, this.markLabel);

    this.chip = doc.createElement("div");
    this.chip.className = "spv-chip";
    const dot = doc.createElement("span");
    dot.className = "spv-chip-dot";
    this.chipLabel = doc.createElement("span");
    this.chipCoords = doc.createElement("span");
    this.chipCoords.className = "spv-chip-coords";
    this.chip.append(dot, this.chipLabel, this.chipCoords);
    this.root.appendChild(this.chip);

    container.appendChild(this.root);
  }

  // ------------------------------------------------------------------ chip

  showChip(x: number, y: number, label: string, coords: string, selected: boolean): void {
    const text = `${label}\n${coords}`;
    if (text !== this.chipText) {
      this.chipText = text;
      this.chipLabel.textContent = label;
      this.chipCoords.textContent = coords;
      // Measured only when the words change, so following the cursor never forces layout.
      this.chipW = this.chip.offsetWidth;
      this.chipH = this.chip.offsetHeight;
    }
    this.chip.classList.toggle("spv-selected", selected);
    const w = this.container.clientWidth;
    const h = this.container.clientHeight;
    let cx = x + 16;
    let cy = y + 18;
    if (cx + this.chipW > w - 8) cx = x - this.chipW - 14;
    if (cy + this.chipH > h - 8) cy = y - this.chipH - 14;
    this.chip.style.transform = `translate3d(${Math.round(Math.max(8, cx))}px, ${Math.round(Math.max(8, cy))}px, 0)`;
    if (!this.chipOn) {
      this.chipOn = true;
      this.chip.classList.add("spv-on");
    }
  }

  hideChip(): void {
    if (!this.chipOn) return;
    this.chipOn = false;
    this.chip.classList.remove("spv-on");
  }

  // ------------------------------------------------------------ dimensions

  setDim(i: number, on: boolean, x = 0, y = 0, text = ""): void {
    const d = this.dims[i];
    if (!on) {
      if (d.on) {
        d.on = false;
        d.el.style.display = "none";
      }
      return;
    }
    if (text !== d.text) {
      d.text = text;
      d.el.textContent = text;
    }
    if (!d.on) {
      d.on = true;
      d.el.style.display = "block";
    }
    d.x = x;
    d.y = y;
    d.el.style.transform = `translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, 0) translate(-50%, -50%)`;
  }

  // ----------------------------------------------------------------- flash

  flash(point: Vec3, label: string | undefined, now: number): void {
    const doc = this.container.ownerDocument;
    const el = doc.createElement("div");
    el.className = "spv-flash";
    const ring = () => {
      const r = doc.createElement("div");
      r.className = "spv-flash-ring";
      return r;
    };
    const dot = doc.createElement("div");
    dot.className = "spv-flash-dot";
    el.append(ring(), ring(), dot);
    if (label) {
      const l = doc.createElement("div");
      l.className = "spv-flash-label";
      l.textContent = label;
      el.appendChild(l);
    }
    this.root.appendChild(el);
    this.flashes.push({ el, point: [point[0], point[1], point[2]], t0: now, placed: false });
  }

  // ------------------------------------------------------------------ mark

  setMark(at: Vec3, from: Vec3 | undefined, to: Vec3 | undefined, label: string, now: number): void {
    this.mark = { at: [...at] as Vec3, from: from ? ([...from] as Vec3) : null, to: to ? ([...to] as Vec3) : null, label, t0: now, placed: false };
    this.markLabel.textContent = label;
    this.markLabelW = this.markLabel.offsetWidth;
    this.markScreen.shown = false;
    this.markSvg.classList.remove("spv-on");
    this.markLabel.classList.remove("spv-on");
  }

  clearMark(): void {
    this.mark = null;
    this.markSvg.classList.remove("spv-on");
    this.markLabel.classList.remove("spv-on");
    this.markScreen.shown = false;
  }

  get hasMark(): boolean {
    return this.mark !== null;
  }

  // ---------------------------------------------------------------- update

  /** True while something here is still animating and wants another frame. */
  get busy(): boolean {
    return this.flashes.length > 0 || this.mark !== null;
  }

  /**
   * Re-place everything anchored to a 3D point. Call while `busy`; `moved`
   * says the camera changed, so a still view only ages things and writes
   * nothing to the page.
   */
  update(project: Project, now: number, moved: boolean): void {
    if (this.flashes.length) {
      let live = 0;
      for (const f of this.flashes) {
        if (now - f.t0 > SIZES.flashMs + 160) {
          f.el.remove();
          continue;
        }
        if (moved || !f.placed) {
          const p = project(f.point, this.tmp);
          f.el.style.display = p.visible ? "block" : "none";
          f.el.style.transform = `translate3d(${p.x.toFixed(1)}px, ${p.y.toFixed(1)}px, 0)`;
          f.placed = true;
        }
        this.flashes[live++] = f;
      }
      this.flashes.length = live;
    }
    const m = this.mark;
    if (!m) return;
    const age = now - m.t0;
    if (age > SIZES.markMs) {
      this.clearMark();
      return;
    }
    const s = this.markScreen;
    const fading = age > SIZES.markMs - 500;
    if (!moved && m.placed) {
      if (fading && s.shown) {
        s.shown = false;
        this.markSvg.classList.remove("spv-on");
        this.markLabel.classList.remove("spv-on");
      }
      return;
    }
    m.placed = true;
    const at = project(m.at, this.tmp);
    const visible = at.visible && !fading;
    s.lx = at.x;
    s.ly = at.y;
    s.line = false;
    if (m.from && m.to) {
      const a = project(m.from, this.tmp);
      s.ax = a.x;
      s.ay = a.y;
      const aOk = a.visible;
      const b = project(m.to, this.tmp);
      s.bx = b.x;
      s.by = b.y;
      s.line = aOk && b.visible;
    }
    // Where the mark points, on screen: the middle of the measured span, or the point itself.
    let mx = s.line ? (s.ax + s.bx) / 2 : s.lx;
    let my = s.line ? (s.ay + s.by) / 2 : s.ly;
    if (s.line) {
      // A thin wall seen from afar projects to one pixel. Draw it as a dimension a room can read:
      // at least MARK_SPAN_PX long across the wall, with end ticks.
      const dx = s.bx - s.ax;
      const dy = s.by - s.ay;
      const len = Math.hypot(dx, dy);
      const ux = len > 0.5 ? dx / len : 0;
      const uy = len > 0.5 ? dy / len : 1;
      const half = Math.max(len, MARK_SPAN_PX) / 2;
      s.ax = mx - ux * half;
      s.ay = my - uy * half;
      s.bx = mx + ux * half;
      s.by = my + uy * half;
      [[s.ax, s.ay], [s.bx, s.by]].forEach(([x, y], i) => {
        const t = this.markTicks[i];
        t.setAttribute("x1", (x - uy * 7).toFixed(1));
        t.setAttribute("y1", (y + ux * 7).toFixed(1));
        t.setAttribute("x2", (x + uy * 7).toFixed(1));
        t.setAttribute("y2", (y - ux * 7).toFixed(1));
      });
    }
    for (const t of this.markTicks) t.style.display = s.line ? "" : "none";
    this.markRing.setAttribute("cx", mx.toFixed(1));
    this.markRing.setAttribute("cy", my.toFixed(1));
    s.lx = mx;
    s.ly = my;
    this.markLine.style.display = s.line ? "" : "none";
    if (s.line) {
      this.markLine.setAttribute("x1", s.ax.toFixed(1));
      this.markLine.setAttribute("y1", s.ay.toFixed(1));
      this.markLine.setAttribute("x2", s.bx.toFixed(1));
      this.markLine.setAttribute("y2", s.by.toFixed(1));
      this.markDots[0].setAttribute("cx", s.ax.toFixed(1));
      this.markDots[0].setAttribute("cy", s.ay.toFixed(1));
      this.markDots[1].setAttribute("cx", s.bx.toFixed(1));
      this.markDots[1].setAttribute("cy", s.by.toFixed(1));
      this.markDots[1].style.display = "";
    } else {
      // No line: a single dot on the marked point.
      s.ax = s.lx;
      s.ay = s.ly;
      this.markDots[0].setAttribute("cx", s.ax.toFixed(1));
      this.markDots[0].setAttribute("cy", s.ay.toFixed(1));
      this.markDots[1].style.display = "none";
    }
    // The label sits above the marked point, kept inside the view.
    const w = this.container.clientWidth;
    const lw = this.markLabelW;
    // Up and to the right of the mark, on a leader, so the label never sits on what it names.
    const lx = Math.min(Math.max(8, mx + 30), Math.max(8, w - lw - 8));
    const ly = Math.max(8, my - 62);
    this.markLead.setAttribute("x1", mx.toFixed(1));
    this.markLead.setAttribute("y1", my.toFixed(1));
    this.markLead.setAttribute("x2", (lx + Math.min(18, lw / 2)).toFixed(1));
    this.markLead.setAttribute("y2", (ly + 22).toFixed(1));
    this.markLabel.style.transform = `translate3d(${lx.toFixed(1)}px, ${ly.toFixed(1)}px, 0)`;
    s.lx = lx;
    s.ly = ly;
    if (visible !== s.shown) {
      s.shown = visible;
      this.markSvg.classList.toggle("spv-on", visible);
      this.markLabel.classList.toggle("spv-on", visible);
    }
  }

  // -------------------------------------------------------------- snapshot

  /** Paint the labels a still image should keep (dimensions, the mark) onto a 2D canvas. */
  paint(ctx: CanvasRenderingContext2D, scale: number): void {
    const view = this.container.ownerDocument.defaultView;
    const css = view ? view.getComputedStyle(this.root) : null;
    const read = (name: string, fallback: string) => css?.getPropertyValue(name).trim() || fallback;
    const colors = {
      bg: read("--bg", "#0d0f12"),
      panel: read("--panel", "#14171c"),
      line: read("--line", "#252a33"),
      text: read("--text", "#e9ecf1"),
      accent: read("--accent", "#ffb020"),
    };
    ctx.save();
    ctx.scale(scale, scale);
    ctx.textBaseline = "middle";
    const pill = (cx: number, cy: number, text: string, font: string, fill: string, stroke: string, padX: number, height: number) => {
      ctx.font = font;
      const w = ctx.measureText(text).width + padX * 2;
      ctx.beginPath();
      ctx.roundRect(cx - w / 2, cy - height / 2, w, height, 6);
      ctx.fillStyle = fill;
      ctx.fill();
      ctx.strokeStyle = stroke;
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.fillStyle = colors.text;
      ctx.textAlign = "center";
      ctx.fillText(text, cx, cy + 0.5);
    };
    for (const d of this.dims) if (d.on) pill(d.x, d.y, d.text, `11.5px ${CSS.mono}`, colors.bg, colors.line, 7, 18);
    const m = this.mark;
    const s = this.markScreen;
    if (m && s.shown) {
      ctx.fillStyle = colors.accent;
      ctx.strokeStyle = colors.accent;
      if (s.line) {
        ctx.lineWidth = 2;
        ctx.lineCap = "round";
        ctx.beginPath();
        ctx.moveTo(s.ax, s.ay);
        ctx.lineTo(s.bx, s.by);
        ctx.stroke();
      }
      ctx.beginPath();
      ctx.arc(s.ax, s.ay, 3.5, 0, Math.PI * 2);
      if (s.line) {
        ctx.moveTo(s.bx + 3.5, s.by);
        ctx.arc(s.bx, s.by, 3.5, 0, Math.PI * 2);
      }
      ctx.fill();
      const lw = this.markLabelW;
      pill(s.lx + lw / 2, s.ly + 11, m.label, `500 12px ${CSS.ui}`, colors.panel, colors.accent, 9, 22);
    }
    ctx.restore();
  }

  dispose(): void {
    this.root.remove();
    this.flashes = [];
    this.mark = null;
  }
}
