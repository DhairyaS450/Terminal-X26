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
  // Every ray is tested only against the triangles whose boxes it passes
  // through, found with a bounding-volume tree: a plate with a few hundred
  // holes goes from seconds to a few tens of milliseconds, same answer.
  const tree = new TriangleTree(vertices, triangles, triCount);
  const P = tree.points;
  const stride = Math.max(1, Math.ceil(triCount / maxOrigins));
  let best = Infinity;
  let from: Vec3 = [0, 0, 0];
  let to: Vec3 = [0, 0, 0];
  for (let t = 0; t < triCount; t += stride) {
    const a = t * 9;
    const e1x = P[a + 3] - P[a], e1y = P[a + 4] - P[a + 1], e1z = P[a + 5] - P[a + 2];
    const e2x = P[a + 6] - P[a], e2y = P[a + 7] - P[a + 1], e2z = P[a + 8] - P[a + 2];
    const nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
    const l = Math.hypot(nx, ny, nz);
    if (l < 1e-9) continue;
    const ux = nx / l, uy = ny / l, uz = nz / l;
    const ox = (P[a] + P[a + 3] + P[a + 6]) / 3 - ux * 1e-4;
    const oy = (P[a + 1] + P[a + 4] + P[a + 7]) / 3 - uy * 1e-4;
    const oz = (P[a + 2] + P[a + 5] + P[a + 8]) / 3 - uz * 1e-4;
    const nearest = tree.nearest(ox, oy, oz, -ux, -uy, -uz, t);
    if (nearest < best) {
      best = nearest;
      from = [ox, oy, oz];
      to = [ox - ux * nearest, oy - uy * nearest, oz - uz * nearest];
    }
  }
  return Number.isFinite(best) ? { min: best, from, to } : null;
}

/** Triangles per leaf of the tree. */
const LEAF = 4;
/** Boxes are grown by this much so the hit test's own small tolerance never falls outside them. */
const PAD = 1e-6;

/**
 * A bounding-volume tree over a triangle soup, for "first triangle a ray
 * hits". Nodes split the triangles at the median centroid along their box's
 * longest side. The hit test is the same one the brute-force check used, so
 * the nearest hit is the same number.
 */
class TriangleTree {
  /** Triangle corners, 9 numbers each, in the caller's order. */
  readonly points: Float64Array;
  /** Original triangle index of each slot in tree order. */
  private readonly ids: Int32Array;
  /** Per node: min xyz, max xyz. */
  private readonly box: Float64Array;
  /** Per node: first slot and slot count (count 0 for an inner node, whose children are the next node and `right`). */
  private readonly first: Int32Array;
  private readonly count: Int32Array;
  private readonly right: Int32Array;
  private readonly stack: Int32Array;

  constructor(vertices: ArrayLike<number>, triangles: ArrayLike<number>, n: number) {
    const order = new Int32Array(n);
    const cen = new Float64Array(n * 3);
    const raw = new Float64Array(n * 9);
    for (let t = 0; t < n; t++) {
      order[t] = t;
      for (let k = 0; k < 3; k++) {
        const v = triangles[t * 3 + k] * 3;
        raw[t * 9 + k * 3] = vertices[v];
        raw[t * 9 + k * 3 + 1] = vertices[v + 1];
        raw[t * 9 + k * 3 + 2] = vertices[v + 2];
      }
      for (let c = 0; c < 3; c++) cen[t * 3 + c] = (raw[t * 9 + c] + raw[t * 9 + 3 + c] + raw[t * 9 + 6 + c]) / 3;
    }
    // Every split leaves at least two triangles on each side, so there are fewer nodes than triangles; 2n is plenty.
    const maxNodes = 2 * n + 1;
    this.box = new Float64Array(maxNodes * 6);
    this.first = new Int32Array(maxNodes);
    this.count = new Int32Array(maxNodes);
    this.right = new Int32Array(maxNodes);
    let nodes = 0;
    let depth = 0;
    const build = (lo: number, hi: number, level: number): number => {
      const node = nodes++;
      depth = Math.max(depth, level);
      let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
      let cx0 = Infinity, cy0 = Infinity, cz0 = Infinity, cx1 = -Infinity, cy1 = -Infinity, cz1 = -Infinity;
      for (let i = lo; i < hi; i++) {
        const t = order[i];
        for (let k = 0; k < 9; k += 3) {
          const x = raw[t * 9 + k], y = raw[t * 9 + k + 1], z = raw[t * 9 + k + 2];
          if (x < x0) x0 = x;
          if (x > x1) x1 = x;
          if (y < y0) y0 = y;
          if (y > y1) y1 = y;
          if (z < z0) z0 = z;
          if (z > z1) z1 = z;
        }
        const cx = cen[t * 3], cy = cen[t * 3 + 1], cz = cen[t * 3 + 2];
        if (cx < cx0) cx0 = cx;
        if (cx > cx1) cx1 = cx;
        if (cy < cy0) cy0 = cy;
        if (cy > cy1) cy1 = cy;
        if (cz < cz0) cz0 = cz;
        if (cz > cz1) cz1 = cz;
      }
      const b = node * 6;
      this.box[b] = x0 - PAD;
      this.box[b + 1] = y0 - PAD;
      this.box[b + 2] = z0 - PAD;
      this.box[b + 3] = x1 + PAD;
      this.box[b + 4] = y1 + PAD;
      this.box[b + 5] = z1 + PAD;
      const sx = cx1 - cx0, sy = cy1 - cy0, sz = cz1 - cz0;
      if (hi - lo <= LEAF || Math.max(sx, sy, sz) < 1e-12) {
        this.first[node] = lo;
        this.count[node] = hi - lo;
        return node;
      }
      const axis = sx >= sy && sx >= sz ? 0 : sy >= sz ? 1 : 2;
      const mid = (lo + hi) >> 1;
      selectNth(order, lo, hi - 1, mid, (t) => cen[t * 3 + axis]);
      build(lo, mid, level + 1);
      this.right[node] = build(mid, hi, level + 1);
      return node;
    };
    build(0, n, 0);
    this.ids = order;
    this.points = raw;
    this.tree = new Float64Array(n * 9);
    for (let i = 0; i < n; i++) this.tree.set(raw.subarray(order[i] * 9, order[i] * 9 + 9), i * 9);
    this.stack = new Int32Array(depth + 2);
  }

  /** Triangle corners in tree order, so a leaf's triangles sit side by side. */
  private readonly tree: Float64Array;

  /** Distance to the nearest triangle (other than `skip`) the ray hits beyond 1e-5, or Infinity. */
  nearest(ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, skip: number): number {
    const box = this.box;
    const T = this.tree;
    const ix = 1 / dx, iy = 1 / dy, iz = 1 / dz;
    const stack = this.stack;
    let top = 0;
    let node = 0;
    let best = Infinity;
    for (;;) {
      const b = node * 6;
      // Slab test against the box, clipped to the nearest hit so far. A ray parallel to a slab is inside it or misses.
      let t0 = 0;
      let t1 = best;
      if (dx === 0) {
        if (ox < box[b] || ox > box[b + 3]) t0 = Infinity;
      } else {
        const a = (box[b] - ox) * ix, c = (box[b + 3] - ox) * ix;
        t0 = Math.max(t0, Math.min(a, c));
        t1 = Math.min(t1, Math.max(a, c));
      }
      if (dy === 0) {
        if (oy < box[b + 1] || oy > box[b + 4]) t0 = Infinity;
      } else {
        const a = (box[b + 1] - oy) * iy, c = (box[b + 4] - oy) * iy;
        t0 = Math.max(t0, Math.min(a, c));
        t1 = Math.min(t1, Math.max(a, c));
      }
      if (dz === 0) {
        if (oz < box[b + 2] || oz > box[b + 5]) t0 = Infinity;
      } else {
        const a = (box[b + 2] - oz) * iz, c = (box[b + 5] - oz) * iz;
        t0 = Math.max(t0, Math.min(a, c));
        t1 = Math.min(t1, Math.max(a, c));
      }
      if (t0 <= t1) {
        const n = this.count[node];
        if (n === 0) {
          stack[top++] = this.right[node];
          node = node + 1;
          continue;
        }
        for (let i = this.first[node], end = i + n; i < end; i++) {
          if (this.ids[i] === skip) continue;
          const hit = rayHit(ox, oy, oz, dx, dy, dz, T, i * 9);
          if (hit > 1e-5 && hit < best) best = hit;
        }
      }
      if (!top) return best;
      node = stack[--top];
    }
  }
}

/** Reorder `a[lo..hi]` so that `a[k]` holds the element of rank k by `key`, smaller ones before it and larger after. */
function selectNth(a: Int32Array, lo: number, hi: number, k: number, key: (t: number) => number): void {
  while (hi > lo) {
    const pivot = key(a[(lo + hi) >> 1]);
    let i = lo;
    let j = hi;
    while (i <= j) {
      while (key(a[i]) < pivot) i++;
      while (key(a[j]) > pivot) j--;
      if (i <= j) {
        const s = a[i];
        a[i] = a[j];
        a[j] = s;
        i++;
        j--;
      }
    }
    if (k <= j) hi = j;
    else if (k >= i) lo = i;
    else return;
  }
}

/** Möller-Trumbore with the same tolerances the check has always used; -1 for a miss. */
function rayHit(ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, P: Float64Array, a: number): number {
  const ax = P[a], ay = P[a + 1], az = P[a + 2];
  const e1x = P[a + 3] - ax, e1y = P[a + 4] - ay, e1z = P[a + 5] - az;
  const e2x = P[a + 6] - ax, e2y = P[a + 7] - ay, e2z = P[a + 8] - az;
  const px = dy * e2z - dz * e2y, py = dz * e2x - dx * e2z, pz = dx * e2y - dy * e2x;
  const det = e1x * px + e1y * py + e1z * pz;
  if (Math.abs(det) < 1e-12) return -1;
  const inv = 1 / det;
  const sx = ox - ax, sy = oy - ay, sz = oz - az;
  const u = (sx * px + sy * py + sz * pz) * inv;
  if (u < -1e-9 || u > 1 + 1e-9) return -1;
  const qx = sy * e1z - sz * e1y, qy = sz * e1x - sx * e1z, qz = sx * e1y - sy * e1x;
  const v = (dx * qx + dy * qy + dz * qz) * inv;
  if (v < -1e-9 || u + v > 1 + 1e-9) return -1;
  const t = (e2x * qx + e2y * qy + e2z * qz) * inv;
  return t > 0 ? t : -1;
}
