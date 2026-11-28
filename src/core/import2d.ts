// A flat drawing in, a parametric part out. A DXF or SVG is only lines, arcs
// and circles; this reads them as what they were meant to be: a plate or a
// disc, screw holes by size, slots, cutouts and rounded corners, each one a
// step whose numbers can be changed afterwards. Pure text in, features out.

import { mm } from "./describe";
import { METRIC } from "./standards";
import type { Anchor, FaceRef, Feature, HoleFit } from "./types";

type P = [number, number];
interface Line { a: P; b: P; used?: boolean }
interface Arc { c: P; r: number; a0: number; a1: number; used?: boolean }
interface Circle { c: P; r: number; used?: boolean }
interface Shapes { lines: Line[]; arcs: Arc[]; circles: Circle[]; rects?: { min: P; max: P; r: number }[] }

export interface ImportResult {
  features: Feature[];
  /** One sentence for the person: what the drawing was rebuilt as. */
  say: string;
  /** Drawing entities read, and how many of them became part of a step. */
  entities: number;
  understood: number;
  thickness: number;
}

export class ImportError extends Error {}

const TOL = 0.05;
const near = (a: number, b: number, tol = TOL) => Math.abs(a - b) <= tol;
const dist = (a: P, b: P) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const round = (v: number, step = 0.01) => Number((Math.round(v / step) * step).toFixed(6));
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

// ------------------------------------------------------------------ DXF

const UNITS: Record<string, number> = { "1": 25.4, "2": 304.8, "4": 1, "5": 10, "6": 1000 };

function readDxf(text: string): Shapes {
  const rows = text.split(/\r?\n/);
  const pairs: [number, string][] = [];
  for (let i = 0; i + 1 < rows.length; i += 2) {
    const code = Number(rows[i].trim());
    if (!Number.isInteger(code)) throw new ImportError("That DXF is not text I can read. Save it as an ASCII DXF.");
    pairs.push([code, rows[i + 1].trim()]);
  }
  let scale = 1;
  const out: Shapes = { lines: [], arcs: [], circles: [] };
  let section = "";
  let ent: { type: string; g: Map<number, string[]> } | null = null;
  const num = (e: { g: Map<number, string[]> }, code: number, k = 0) => Number(e.g.get(code)?.[k] ?? NaN) * (code >= 50 && code <= 59 ? 1 : code === 42 || code === 70 ? 1 : scale);
  const flush = () => {
    const e = ent;
    ent = null;
    if (!e || section !== "ENTITIES") return;
    if (e.type === "LINE") out.lines.push({ a: [num(e, 10), num(e, 20)], b: [num(e, 11), num(e, 21)] });
    else if (e.type === "CIRCLE") out.circles.push({ c: [num(e, 10), num(e, 20)], r: num(e, 40) });
    else if (e.type === "ARC") out.arcs.push({ c: [num(e, 10), num(e, 20)], r: num(e, 40), a0: num(e, 50), a1: num(e, 51) });
    else if (e.type === "LWPOLYLINE") {
      const xs = e.g.get(10) ?? [];
      const pts: P[] = xs.map((_x, k) => [num(e, 10, k), num(e, 20, k)]);
      const closed = (Number(e.g.get(70)?.[0] ?? 0) & 1) === 1;
      // Bulges are ignored: a polyline with arcs in it is read as its corners.
      for (let k = 0; k + 1 < pts.length; k++) out.lines.push({ a: pts[k], b: pts[k + 1] });
      if (closed && pts.length > 2) out.lines.push({ a: pts[pts.length - 1], b: pts[0] });
    }
  };
  for (let i = 0; i < pairs.length; i++) {
    const [code, value] = pairs[i];
    if (code === 9 && value === "$INSUNITS" && pairs[i + 1]?.[0] === 70) scale = UNITS[pairs[i + 1][1]] ?? 1;
    if (code === 0) {
      flush();
      if (value === "SECTION") section = pairs[i + 1]?.[0] === 2 ? pairs[i + 1][1] : "";
      else if (value === "ENDSEC") section = "";
      else ent = { type: value, g: new Map() };
    } else if (ent) {
      const list = ent.g.get(code);
      if (list) list.push(value);
      else ent.g.set(code, [value]);
    }
  }
  flush();
  return out;
}

// ------------------------------------------------------------------ SVG

function readSvg(text: string): Shapes {
  const out: Shapes = { lines: [], arcs: [], circles: [], rects: [] };
  const attr = (tag: string, name: string) => {
    const m = new RegExp(`\\s${name}\\s*=\\s*["']\\s*(-?[\\d.]+(?:e-?\\d+)?)`, "i").exec(tag);
    return m ? Number(m[1]) : 0;
  };
  // SVG's Y runs down the page; a part's runs up.
  for (const m of text.matchAll(/<circle\b[^>]*>/gi)) out.circles.push({ c: [attr(m[0], "cx"), -attr(m[0], "cy")], r: attr(m[0], "r") });
  for (const m of text.matchAll(/<rect\b[^>]*>/gi)) {
    const x = attr(m[0], "x");
    const y = attr(m[0], "y");
    const w = attr(m[0], "width");
    const h = attr(m[0], "height");
    if (w > 0 && h > 0) out.rects!.push({ min: [x, -(y + h)], max: [x + w, -y], r: Math.max(attr(m[0], "rx"), attr(m[0], "ry")) });
  }
  for (const m of text.matchAll(/<line\b[^>]*>/gi)) out.lines.push({ a: [attr(m[0], "x1"), -attr(m[0], "y1")], b: [attr(m[0], "x2"), -attr(m[0], "y2")] });
  return out;
}

// ------------------------------------------------------------------ recognition

function screw(dia: number): { spec?: string; fit?: HoleFit } {
  for (const fit of ["clearance", "close", "tap"] as const) {
    for (const [spec, row] of Object.entries(METRIC)) if (near(row[fit], dia, 0.06)) return fit === "clearance" ? { spec } : { spec, fit };
  }
  return {};
}

const sweep = (a: Arc) => ((a.a1 - a.a0) % 360 + 360) % 360 || 360;

/**
 * Read a DXF or SVG drawing as a part. `thickness` is how thick to make it: a
 * flat drawing does not say. Throws ImportError with a sentence for the person.
 */
export function importDrawing(text: string, fileName = "drawing", thickness = 3): ImportResult {
  if (typeof text !== "string" || !text.trim()) throw new ImportError("That file is empty.");
  const svg = /\.svg$/i.test(fileName) || /^\s*(?:<\?xml[^>]*>\s*)?(?:<!--[\s\S]*?-->\s*)*<svg\b/i.test(text);
  const s = svg ? readSvg(text) : readDxf(text);
  const ok = (v: number) => Number.isFinite(v);
  s.lines = s.lines.filter((l) => [...l.a, ...l.b].every(ok) && dist(l.a, l.b) > 1e-6);
  s.circles = s.circles.filter((c) => [...c.c, c.r].every(ok) && c.r > 0);
  s.arcs = s.arcs.filter((a) => [...a.c, a.r, a.a0, a.a1].every(ok) && a.r > 0);
  const rects = s.rects ?? [];
  const entities = s.lines.length + s.circles.length + s.arcs.length + rects.length;
  if (!entities) throw new ImportError("I found no lines, arcs or circles in that file. Export the outline and the holes as plain geometry.");
  if (entities > 5000) throw new ImportError("That drawing has more than 5000 entities. Export just the part's outline and holes.");

  const t = thickness;
  const feats: Feature[] = [];
  let seq = 0;
  const id = () => `i${++seq}`;
  const top: FaceRef = { p: [0, 0, t], n: [0, 0, 1], rel: [0.5, 0.5, 1] };
  let understood = 0;
  const words: string[] = [];

  // ---- the outline: the biggest rectangle, the box round the lines and arcs, or the biggest circle
  let min: P | null = null;
  let max: P | null = null;
  let cornerR = 0;
  const outer = rects.length ? rects.reduce((a, b) => ((b.max[0] - b.min[0]) * (b.max[1] - b.min[1]) > (a.max[0] - a.min[0]) * (a.max[1] - a.min[1]) ? b : a)) : null;
  if (outer) {
    min = outer.min;
    max = outer.max;
    cornerR = outer.r;
    understood += 1;
  } else if (s.lines.length || s.arcs.length) {
    const pts: P[] = [...s.lines.flatMap((l) => [l.a, l.b]), ...s.arcs.flatMap((a) => [a.a0, a.a1].map((deg): P => [a.c[0] + a.r * Math.cos((deg * Math.PI) / 180), a.c[1] + a.r * Math.sin((deg * Math.PI) / 180)]))];
    min = [Math.min(...pts.map((p) => p[0])), Math.min(...pts.map((p) => p[1]))];
    max = [Math.max(...pts.map((p) => p[0])), Math.max(...pts.map((p) => p[1]))];
  }

  let centre: P;
  let size: P;
  if (min && max) {
    size = [round(max[0] - min[0]), round(max[1] - min[1])];
    if (!(size[0] > 0.5 && size[1] > 0.5)) throw new ImportError("The outline in that drawing has no size.");
    centre = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2];
    feats.push({ id: id(), kind: "plate", w: size[0], d: size[1], t });
    words.push(`a ${mm(size[0])} by ${mm(size[1])} plate`);
    // Lines along the box are the outline; quarter arcs tucked into its corners are rounded corners.
    for (const l of s.lines) {
      const onX = (near(l.a[0], min[0]) && near(l.b[0], min[0])) || (near(l.a[0], max[0]) && near(l.b[0], max[0]));
      const onY = (near(l.a[1], min[1]) && near(l.b[1], min[1])) || (near(l.a[1], max[1]) && near(l.b[1], max[1]));
      if (onX || onY) {
        l.used = true;
        understood += 1;
      }
    }
    const corners = s.arcs.filter((a) => near(sweep(a), 90, 1) && (near(a.c[0], min![0] + a.r) || near(a.c[0], max![0] - a.r)) && (near(a.c[1], min![1] + a.r) || near(a.c[1], max![1] - a.r)));
    if (corners.length === 4 && corners.every((a) => near(a.r, corners[0].r))) {
      cornerR = corners[0].r;
      for (const a of corners) a.used = true;
      understood += 4;
    }
  } else {
    const big = s.circles.reduce((a, b) => (b.r > a.r ? b : a));
    big.used = true;
    understood += 1;
    centre = big.c;
    size = [round(big.r * 2), round(big.r * 2)];
    feats.push({ id: id(), kind: "disc", dia: size[0], t });
    words.push(`a ${mm(size[0])} disc`);
  }
  const local = (p: P): Anchor => ({ p: [round(p[0] - centre[0], 0.001), round(p[1] - centre[1], 0.001), t], n: [0, 0, 1] });

  // ---- holes, by size
  const groups = new Map<number, Circle[]>();
  for (const c of s.circles.filter((x) => !x.used)) {
    const key = [...groups.keys()].find((k) => near(k, c.r, 0.011)) ?? c.r;
    groups.set(key, [...(groups.get(key) ?? []), c]);
  }
  for (const [r, list] of [...groups.entries()].sort((a, b) => b[1].length - a[1].length)) {
    const dia = round(r * 2);
    const { spec, fit } = screw(dia);
    const base = { id: id(), kind: "hole" as const, dia, ...(spec ? { spec } : {}), ...(fit ? { fit } : {}) };
    const at = list.map((c) => local(c.c));
    // Four holes the same distance in from every edge are "holes in the corners": one number moves them all.
    const inset = size[0] / 2 - Math.abs(at[0].p[0]);
    const cornered = feats[0].kind === "plate" && at.length === 4 && inset > r && at.every((a) => near(Math.abs(a.p[0]), size[0] / 2 - inset, 0.02) && near(Math.abs(a.p[1]), size[1] / 2 - inset, 0.02)) && new Set(at.map((a) => `${Math.sign(a.p[0])},${Math.sign(a.p[1])}`)).size === 4;
    feats.push(cornered ? { ...base, layout: { type: "corners", inset: round(inset), face: top } } : { ...base, at });
    understood += list.length;
    words.push(`${plural(list.length, `${spec ?? `Ø${mm(dia)}`} hole`)}${cornered ? " in the corners" : ""}`);
  }

  // ---- slots: two half circles of one size, facing each other
  const halves = s.arcs.filter((a) => !a.used && near(sweep(a), 180, 1));
  let slots = 0;
  for (const a of halves) {
    if (a.used) continue;
    const mate = halves.filter((b) => b !== a && !b.used && near(b.r, a.r) && dist(a.c, b.c) > 1e-3).sort((p, q) => dist(a.c, p.c) - dist(a.c, q.c))[0];
    if (!mate) continue;
    a.used = mate.used = true;
    understood += 2;
    for (const l of s.lines) {
      if (l.used) continue;
      const ends = [l.a, l.b].every((p) => near(dist(p, a.c), a.r, 0.06) || near(dist(p, mate.c), a.r, 0.06));
      if (ends) {
        l.used = true;
        understood += 1;
      }
    }
    const ang = ((Math.atan2(mate.c[1] - a.c[1], mate.c[0] - a.c[0]) * 180) / Math.PI + 360) % 180;
    feats.push({ id: id(), kind: "slot", at: local([(a.c[0] + mate.c[0]) / 2, (a.c[1] + mate.c[1]) / 2]), len: round(dist(a.c, mate.c) + 2 * a.r), wid: round(2 * a.r), ang: near(ang, 180, 0.01) ? 0 : round(ang) });
    slots += 1;
  }
  if (slots) words.push(plural(slots, "slot"));

  // ---- rectangular cutouts: four straight lines that close on themselves, square to the axes
  const windows: { min: P; max: P; r: number }[] = rects.filter((r) => r !== outer);
  const left = s.lines.filter((l) => !l.used && (near(l.a[0], l.b[0]) || near(l.a[1], l.b[1])));
  for (const l of left) {
    if (l.used || !near(l.a[1], l.b[1])) continue;
    // A bottom or top edge: look for the three lines that finish its rectangle.
    const x0 = Math.min(l.a[0], l.b[0]);
    const x1 = Math.max(l.a[0], l.b[0]);
    const twin = left.find((o) => o !== l && !o.used && near(o.a[1], o.b[1]) && near(Math.min(o.a[0], o.b[0]), x0) && near(Math.max(o.a[0], o.b[0]), x1) && !near(o.a[1], l.a[1]));
    if (!twin) continue;
    const y0 = Math.min(l.a[1], twin.a[1]);
    const y1 = Math.max(l.a[1], twin.a[1]);
    const side = (x: number) => left.find((o) => !o.used && near(o.a[0], x) && near(o.b[0], x) && near(Math.min(o.a[1], o.b[1]), y0) && near(Math.max(o.a[1], o.b[1]), y1));
    const a = side(x0);
    const b = side(x1);
    if (!a || !b) continue;
    for (const used of [l, twin, a, b]) used.used = true;
    understood += 4;
    windows.push({ min: [x0, y0], max: [x1, y1], r: 0 });
  }
  for (const w of windows) {
    feats.push({ id: id(), kind: "pocket", at: local([(w.min[0] + w.max[0]) / 2, (w.min[1] + w.max[1]) / 2]), w: round(w.max[0] - w.min[0]), h: round(w.max[1] - w.min[1]), r: round(w.r), ang: 0 });
  }
  understood += rects.filter((r) => r !== outer).length;
  if (windows.length) words.push(plural(windows.length, "cutout"));

  if (cornerR > 0.01) {
    feats.push({ id: id(), kind: "fillet", sel: { mode: "class", cls: "vertical" }, r: round(cornerR) });
    words.push(`${mm(round(cornerR))} mm rounded corners`);
  }

  const missed = entities - understood;
  const list = words.length > 2 ? `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}` : words.join(" with ");
  const say = `Rebuilt ${fileName} as ${list}: ${plural(feats.length, "editable step")}, ${mm(t)} thick.${missed > 0 ? ` ${plural(missed, "line")} in the drawing did not fit a step and ${missed === 1 ? "was" : "were"} left out.` : ""}`;
  return { features: feats, say, entities, understood: Math.min(understood, entities), thickness: t };
}
