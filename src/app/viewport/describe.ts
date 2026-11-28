// Plain words for whatever is under the cursor, plus the snapping rules that
// turn a raw hit into the point a spoken command will use.

import { faceAxes } from "../../core/geom";
import type { EdgeMeta, FaceMeta, PartGeometry, Vec3 } from "../../core/types";

export function fmt(n: number, digits = 2): string {
  const r = Math.round(n * 10 ** digits) / 10 ** digits;
  return String(Object.is(r, -0) ? 0 : r);
}

const near = (a: number, b: number, tol = 1e-3) => Math.abs(a - b) <= tol;

/** Radius and convexity of a cylindrical face, read from its circular edges. */
function cylinderInfo(g: PartGeometry, face: FaceMeta, sample: { p: Vec3; n: Vec3 } | null): { r: number; full: boolean; hole: boolean } | null {
  let circle: EdgeMeta | null = null;
  let full = false;
  for (const ei of face.edges) {
    const e = g.edges[ei];
    if (!e || e.type !== "circle" || e.r === undefined || !e.center) continue;
    circle ??= e;
    if (e.closed) full = true;
  }
  if (!circle || circle.r === undefined || !circle.center) return null;
  let hole = false;
  if (sample) {
    // The surface normal is radial, so its sign against the vector from the
    // circle's centre says whether the wall faces inward (a hole) or outward.
    const d: Vec3 = [sample.p[0] - circle.center[0], sample.p[1] - circle.center[1], sample.p[2] - circle.center[2]];
    hole = d[0] * sample.n[0] + d[1] * sample.n[1] + d[2] * sample.n[2] < 0;
  }
  return { r: circle.r, full, hole };
}

export function faceLabel(g: PartGeometry, index: number, sample: { p: Vec3; n: Vec3 } | null): string {
  const f = g.faces[index];
  if (!f) return "face";
  if (f.type === "plane") {
    const [nx, ny, nz] = f.n;
    if (nz > 0.99) return near(f.max[2], g.max[2]) ? "top face" : "upper face";
    if (nz < -0.99) return near(f.min[2], g.min[2]) ? "bottom face" : "underside";
    if (Math.abs(nz) < 0.01) {
      if (ny < -0.99 && near(f.min[1], g.min[1])) return "front face";
      if (ny > 0.99 && near(f.max[1], g.max[1])) return "back face";
      if (nx < -0.99 && near(f.min[0], g.min[0])) return "left face";
      if (nx > 0.99 && near(f.max[0], g.max[0])) return "right face";
      return "side face";
    }
    return "angled face";
  }
  if (f.type === "cylinder") {
    const info = cylinderInfo(g, f, sample);
    if (!info) return "round face";
    if (info.full) return info.hole ? `hole wall Ø${fmt(info.r * 2)}` : `round face Ø${fmt(info.r * 2)}`;
    return info.hole ? `inside corner R${fmt(info.r)}` : `rounded corner R${fmt(info.r)}`;
  }
  return "curved face";
}

export function edgeLabel(g: PartGeometry, index: number): string {
  const e = g.edges[index];
  if (!e) return "edge";
  if (e.type === "line") {
    const long = `, ${fmt(e.len)} long`;
    if (Math.abs(e.dir[2]) > 0.99) return `vertical edge${long}`;
    if (Math.abs(e.dir[2]) < 0.01) {
      if (near(e.mid[2], g.max[2])) return `top edge${long}`;
      if (near(e.mid[2], g.min[2])) return `bottom edge${long}`;
    }
    return `edge${long}`;
  }
  if (e.type === "circle" && e.r !== undefined) return e.closed ? `circular edge Ø${fmt(e.r * 2)}` : `rounded edge R${fmt(e.r)}`;
  return "curved edge";
}

// ------------------------------------------------------------------ snapping

export interface FaceFrame {
  u: Vec3;
  v: Vec3;
  uMin: number;
  uMax: number;
  vMin: number;
  vMax: number;
  /** Centres of closed circular edges on the face, as u,v pairs. */
  circles: number[];
}

const dot3 = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

/** Same construction as the kernel's faceFrame, so "centre" means the same thing in both. */
export function faceFrame(g: PartGeometry, index: number): FaceFrame | null {
  const f = g.faces[index];
  if (!f || f.type !== "plane") return null;
  const { u, v } = faceAxes(f.n);
  let uMin = Infinity, uMax = -Infinity, vMin = Infinity, vMax = -Infinity;
  for (const x of [f.min[0], f.max[0]]) {
    for (const y of [f.min[1], f.max[1]]) {
      for (const z of [f.min[2], f.max[2]]) {
        const c: Vec3 = [x, y, z];
        const cu = dot3(c, u);
        const cv = dot3(c, v);
        if (cu < uMin) uMin = cu;
        if (cu > uMax) uMax = cu;
        if (cv < vMin) vMin = cv;
        if (cv > vMax) vMax = cv;
      }
    }
  }
  const circles: number[] = [];
  for (const ei of f.edges) {
    const e = g.edges[ei];
    if (e && e.type === "circle" && e.closed && e.center) circles.push(dot3(e.center, u), dot3(e.center, v));
  }
  return { u, v, uMin, uMax, vMin, vMax, circles };
}

export interface Guide {
  from: Vec3;
  to: Vec3;
}

export interface Snapped {
  point: Vec3;
  /** Two short words and numbers for the readout, e.g. "X -24.0  Y 16.0". */
  readout: string;
  guides: Guide[];
}

interface AxisSnap {
  value: number;
  kind: "grid" | "centre" | "align" | "free";
  /** Index of the circle the value lined up with. */
  circle: number;
}

function snapAxis(raw: number, lo: number, hi: number, centre: number, circles: number[], offset: 0 | 1, other: number, snap: number, magnet: number): AxisSnap {
  if (Math.abs(raw - centre) <= magnet) return { value: centre, kind: "centre", circle: -1 };
  let best = -1;
  let bestGap = magnet * 0.8;
  let bestAcross = Infinity;
  for (let i = 0; i < circles.length; i += 2) {
    const gap = Math.abs(circles[i + offset] - raw);
    if (gap > magnet * 0.8) continue;
    // Among holes on the same line, guide from the one nearest the cursor.
    const across = Math.abs(circles[i + 1 - offset] - other);
    if (gap < bestGap - 1e-6 || (Math.abs(gap - bestGap) <= 1e-6 && across < bestAcross)) {
      best = i;
      bestGap = gap;
      bestAcross = across;
    }
  }
  if (best >= 0) return { value: circles[best + offset], kind: "align", circle: best };
  if (snap > 0) {
    const value = Math.min(hi, Math.max(lo, Math.round(raw / snap) * snap));
    return { value, kind: "grid", circle: -1 };
  }
  return { value: raw, kind: "free", circle: -1 };
}

function axisLetter(a: Vec3): 0 | 1 | 2 | -1 {
  for (const i of [0, 1, 2] as const) if (Math.abs(a[i]) > 0.999) return i;
  return -1;
}

const round4 = (x: number) => {
  const r = Math.round(x * 1e4) / 1e4;
  return Object.is(r, -0) ? 0 : r;
};

function coord(value: number, snap: number): string {
  // One decimal reads best ("-24.0"); fall back to two when the value needs it.
  const fine = snap > 0 && Math.abs(snap * 10 - Math.round(snap * 10)) > 1e-6;
  const oneDecimal = Math.abs(value * 10 - Math.round(value * 10)) < 1e-6;
  return value.toFixed(fine || snap <= 0 || !oneDecimal ? 2 : 1).replace(/^-0\.0+$/, (m) => m.slice(1));
}

/**
 * Snap a raw hit on a planar face: magnetically to the face's centre lines and
 * to the centres of holes already on it, otherwise to the grid.
 */
export function snapOnFace(frame: FaceFrame, hit: Vec3, snap: number, magnet: number): Snapped {
  const { u, v } = frame;
  const hu = dot3(hit, u);
  const hv = dot3(hit, v);
  const su = snapAxis(hu, frame.uMin, frame.uMax, (frame.uMin + frame.uMax) / 2, frame.circles, 0, hv, snap, magnet);
  const sv = snapAxis(hv, frame.vMin, frame.vMax, (frame.vMin + frame.vMax) / 2, frame.circles, 1, hu, snap, magnet);
  const du = su.value - hu;
  const dv = sv.value - hv;
  const point: Vec3 = [
    round4(hit[0] + u[0] * du + v[0] * dv),
    round4(hit[1] + u[1] * du + v[1] * dv),
    round4(hit[2] + u[2] * du + v[2] * dv),
  ];
  // A point on the face plane with the given u,v.
  const at = (uu: number, vv: number): Vec3 => [
    hit[0] + u[0] * (uu - hu) + v[0] * (vv - hv),
    hit[1] + u[1] * (uu - hu) + v[1] * (vv - hv),
    hit[2] + u[2] * (uu - hu) + v[2] * (vv - hv),
  ];
  const guides: Guide[] = [];
  if (su.kind === "centre") guides.push({ from: at(su.value, frame.vMin), to: at(su.value, frame.vMax) });
  if (sv.kind === "centre") guides.push({ from: at(frame.uMin, sv.value), to: at(frame.uMax, sv.value) });
  if (su.kind === "align") guides.push({ from: at(su.value, frame.circles[su.circle + 1]), to: at(su.value, sv.value) });
  if (sv.kind === "align") guides.push({ from: at(frame.circles[sv.circle], sv.value), to: at(su.value, sv.value) });

  const lu = axisLetter(u);
  const lv = axisLetter(v);
  const names = ["X", "Y", "Z"];
  const readout =
    lu !== -1 && lv !== -1
      ? `${names[lu]} ${coord(point[lu], snap)}  ${names[lv]} ${coord(point[lv], snap)}`
      : `U ${coord(su.value - (frame.uMin + frame.uMax) / 2, snap)}  V ${coord(sv.value - (frame.vMin + frame.vMax) / 2, snap)}`;
  return { point, readout, guides };
}

/** Snap a point on a straight edge: to its middle when close, otherwise to the grid measured from the middle. */
export function snapOnLineEdge(e: EdgeMeta, along: number, snap: number, magnet: number): Vec3 {
  const half = e.len / 2;
  let s = along;
  if (Math.abs(s) <= magnet) s = 0;
  else if (snap > 0) s = Math.round(s / snap) * snap;
  s = Math.min(half, Math.max(-half, s));
  return [round4(e.mid[0] + e.dir[0] * s), round4(e.mid[1] + e.dir[1] * s), round4(e.mid[2] + e.dir[2] * s)];
}

export const roundPoint = (p: Vec3): Vec3 => [round4(p[0]), round4(p[1]), round4(p[2])];
