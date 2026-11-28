// Small vector toolkit plus the geometric conventions shared by the kernel
// (which builds) and the session (which decides what a command means).

import type { EdgeClass, EdgeMeta, Vec3 } from "./types";

export const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const mul = (a: Vec3, k: number): Vec3 => [a[0] * k, a[1] * k, a[2] * k];
export const dot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
export const len = (a: Vec3): number => Math.hypot(a[0], a[1], a[2]);
export const dist = (a: Vec3, b: Vec3): number => len(sub(a, b));
export const unit = (a: Vec3): Vec3 => {
  const l = len(a);
  return l < 1e-12 ? [0, 0, 0] : [a[0] / l, a[1] / l, a[2] / l];
};
export const clean = (a: Vec3): Vec3 => a.map((x) => (Math.abs(x) < 1e-9 ? 0 : Math.round(x * 1e6) / 1e6)) as Vec3;

/**
 * In-plane axes of a face. Horizontal faces use world X/Y so "left", "right"
 * and pattern directions mean the same thing from above and below. Other faces
 * get a horizontal u and an upward v.
 */
export function faceAxes(n: Vec3): { u: Vec3; v: Vec3 } {
  if (Math.abs(n[2]) > 0.9) return { u: [1, 0, 0], v: [0, 1, 0] };
  const u = unit(cross([0, 0, 1], n));
  return { u, v: unit(cross(n, u)) };
}

export function rotateAbout(p: Vec3, center: Vec3, axis: Vec3, angle: number): Vec3 {
  const k = unit(axis);
  const v = sub(p, center);
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const r = add(add(mul(v, c), mul(cross(k, v), s)), mul(k, dot(k, v) * (1 - c)));
  return add(center, r);
}

/** Position of p as a fraction of the bounding box. */
export function relOf(p: Vec3, min: Vec3, max: Vec3): Vec3 {
  return [0, 1, 2].map((i) => {
    const span = max[i] - min[i];
    return span < 1e-9 ? 0.5 : (p[i] - min[i]) / span;
  }) as Vec3;
}

export function fromRel(rel: Vec3, min: Vec3, max: Vec3): Vec3 {
  return [0, 1, 2].map((i) => min[i] + rel[i] * (max[i] - min[i])) as Vec3;
}

const onSide = (x: number, lo: number, hi: number) => Math.abs(x - lo) < 1e-3 || Math.abs(x - hi) < 1e-3;

export function edgeInClass(e: EdgeMeta, cls: EdgeClass, min: Vec3, max: Vec3): boolean {
  if (e.seam) return false;
  switch (cls) {
    case "all":
      return true;
    case "vertical":
      // The outer corners only: an upright edge at a corner of the footprint, not the inside corners of a cutout or a bracket.
      return e.type === "line" && Math.abs(e.dir[2]) > 0.99 && onSide(e.mid[0], min[0], max[0]) && onSide(e.mid[1], min[1], max[1]);
    case "outline":
      if (edgeInClass(e, "vertical", min, max)) return true;
      return e.type === "line" && Math.abs(e.dir[2]) < 0.01 && onSide(e.mid[2], min[2], max[2]) && (onSide(e.mid[0], min[0], max[0]) || onSide(e.mid[1], min[1], max[1]));
    case "top":
      return Math.abs(e.mid[2] - max[2]) < 1e-3 && !(e.type === "line" && Math.abs(e.dir[2]) > 0.5);
    case "bottom":
      return Math.abs(e.mid[2] - min[2]) < 1e-3 && !(e.type === "line" && Math.abs(e.dir[2]) > 0.5);
    case "holes":
      return e.type === "circle" && e.closed;
  }
}

/** Circle through three points in 3D. */
export function circleFrom3(a: Vec3, b: Vec3, c: Vec3): { center: Vec3; r: number } | null {
  const ab = sub(b, a);
  const ac = sub(c, a);
  const n = cross(ab, ac);
  const n2 = dot(n, n);
  if (n2 < 1e-12) return null;
  const toCenter = mul(add(mul(cross(n, ab), dot(ac, ac)), mul(cross(ac, n), dot(ab, ab))), 1 / (2 * n2));
  return { center: add(a, toCenter), r: len(toCenter) };
}

/**
 * Thinnest section of a closed triangle mesh: from each sampled surface
 * triangle, shoot a ray into the material and measure how far it travels
 * before leaving. The shortest trip is the thinnest wall.
 */
export function thinnestSection(
  vertices: ArrayLike<number>,
  triangles: ArrayLike<number>,
  maxOrigins = 1800,
): { min: number; from: Vec3; to: Vec3 } | null {
  const triCount = Math.floor(triangles.length / 3);
  if (!triCount) return null;
  const V = (i: number): Vec3 => [vertices[i * 3], vertices[i * 3 + 1], vertices[i * 3 + 2]];
  const stride = Math.max(1, Math.ceil(triCount / maxOrigins));
  let best = Infinity;
  let from: Vec3 = [0, 0, 0];
  let to: Vec3 = [0, 0, 0];
  for (let t = 0; t < triCount; t += stride) {
    const a = V(triangles[t * 3]);
    const b = V(triangles[t * 3 + 1]);
    const c = V(triangles[t * 3 + 2]);
    const nRaw = cross(sub(b, a), sub(c, a));
    if (len(nRaw) < 1e-9) continue;
    const n = unit(nRaw);
    const o = add(mul(add(add(a, b), c), 1 / 3), mul(n, -1e-4));
    const d = mul(n, -1);
    let nearest = Infinity;
    for (let k = 0; k < triCount; k++) {
      if (k === t) continue;
      const hit = rayTriangle(o, d, V(triangles[k * 3]), V(triangles[k * 3 + 1]), V(triangles[k * 3 + 2]));
      if (hit !== null && hit > 1e-5 && hit < nearest) nearest = hit;
    }
    if (nearest < best) {
      best = nearest;
      from = o;
      to = add(o, mul(d, nearest));
    }
  }
  return Number.isFinite(best) ? { min: best, from, to } : null;
}

function rayTriangle(o: Vec3, d: Vec3, a: Vec3, b: Vec3, c: Vec3): number | null {
  const e1 = sub(b, a);
  const e2 = sub(c, a);
  const p = cross(d, e2);
  const det = dot(e1, p);
  if (Math.abs(det) < 1e-12) return null;
  const inv = 1 / det;
  const s = sub(o, a);
  const u = dot(s, p) * inv;
  if (u < -1e-9 || u > 1 + 1e-9) return null;
  const q = cross(s, e1);
  const v = dot(d, q) * inv;
  if (v < -1e-9 || u + v > 1 + 1e-9) return null;
  const t = dot(e2, q) * inv;
  return t > 0 ? t : null;
}
