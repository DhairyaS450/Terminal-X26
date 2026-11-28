// Picking without three's generic raycaster: a ray cast through a small
// bounding-volume tree over the part's triangles, and a screen-space search
// over the edge polylines. Both run on every pointer move and on every frame
// the camera moves under a resting cursor, so neither allocates.

import type { PartGeometry } from "../../core/types";

/** Points with nx*x + ny*y + nz*z + c < 0 are cut away. */
export interface SectionPlane {
  nx: number;
  ny: number;
  nz: number;
  c: number;
}

export const HIT_NONE = 0;
export const HIT_FACE = 1;
/** The ray ended on the flat cap of a section cut. */
export const HIT_CAP = 2;

export interface RayResult {
  kind: number;
  t: number;
  /** Index into PartGeometry.faces, or -1. */
  face: number;
  /** Offset of the hit triangle's first index in the index array. */
  tri: number;
}

export interface SolidArrays {
  positions: Float32Array;
  normals: Float32Array;
  index: Uint32Array;
  groups: { start: number; count: number; face: number }[];
}

const MAX_HITS = 256;
const LEAF_SIZE = 6;
const STACK_SIZE = 256;

export class SolidPicker {
  private readonly positions: Float32Array;
  private readonly normals: Float32Array;
  private readonly index: Uint32Array;
  /** Face of each triangle. */
  private readonly triFace: Int32Array;
  /** Triangle ids, reordered so every tree node owns a contiguous run. */
  private readonly order: Uint32Array;
  private readonly nodeBox: Float32Array;
  /** Inner node: index of its first child (the second follows it). Leaf: -1. */
  private readonly nodeChild: Int32Array;
  private readonly nodeStart: Int32Array;
  private readonly nodeCount: Int32Array;
  private nodes = 0;

  private readonly stack = new Int32Array(STACK_SIZE);
  private readonly hitT = new Float64Array(MAX_HITS);
  private readonly hitTri = new Int32Array(MAX_HITS);
  private readonly hitFront = new Uint8Array(MAX_HITS);
  private readonly sorted = new Int32Array(MAX_HITS);
  private hits = 0;

  constructor(solid: SolidArrays) {
    this.positions = solid.positions;
    this.normals = solid.normals;
    this.index = solid.index;
    const triCount = Math.floor(solid.index.length / 3);
    this.triFace = new Int32Array(triCount).fill(-1);
    for (const g of solid.groups) {
      const first = Math.floor(g.start / 3);
      const last = Math.min(triCount, Math.floor((g.start + g.count) / 3));
      for (let t = first; t < last; t++) this.triFace[t] = g.face;
    }
    this.order = new Uint32Array(triCount);
    for (let t = 0; t < triCount; t++) this.order[t] = t;
    const maxNodes = Math.max(1, triCount * 2);
    this.nodeBox = new Float32Array(maxNodes * 6);
    this.nodeChild = new Int32Array(maxNodes).fill(-1);
    this.nodeStart = new Int32Array(maxNodes);
    this.nodeCount = new Int32Array(maxNodes);

    // Centroids decide where a node splits.
    const centroid = new Float32Array(triCount * 3);
    const p = solid.positions;
    for (let t = 0; t < triCount; t++) {
      const a = solid.index[t * 3] * 3, b = solid.index[t * 3 + 1] * 3, c = solid.index[t * 3 + 2] * 3;
      centroid[t * 3] = (p[a] + p[b] + p[c]) / 3;
      centroid[t * 3 + 1] = (p[a + 1] + p[b + 1] + p[c + 1]) / 3;
      centroid[t * 3 + 2] = (p[a + 2] + p[b + 2] + p[c + 2]) / 3;
    }
    this.nodes = 1;
    if (triCount) this.build(0, 0, triCount, centroid, 0);
  }

  private build(node: number, start: number, count: number, centroid: Float32Array, depth: number): void {
    const p = this.positions;
    const idx = this.index;
    const order = this.order;
    let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
    let cx0 = Infinity, cy0 = Infinity, cz0 = Infinity, cx1 = -Infinity, cy1 = -Infinity, cz1 = -Infinity;
    for (let i = start; i < start + count; i++) {
      const t = order[i];
      for (let k = 0; k < 3; k++) {
        const v = idx[t * 3 + k] * 3;
        const x = p[v], y = p[v + 1], z = p[v + 2];
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
        if (z < z0) z0 = z;
        if (z > z1) z1 = z;
      }
      const cx = centroid[t * 3], cy = centroid[t * 3 + 1], cz = centroid[t * 3 + 2];
      if (cx < cx0) cx0 = cx;
      if (cx > cx1) cx1 = cx;
      if (cy < cy0) cy0 = cy;
      if (cy > cy1) cy1 = cy;
      if (cz < cz0) cz0 = cz;
      if (cz > cz1) cz1 = cz;
    }
    const pad = 1e-4;
    const o = node * 6;
    this.nodeBox[o] = x0 - pad;
    this.nodeBox[o + 1] = y0 - pad;
    this.nodeBox[o + 2] = z0 - pad;
    this.nodeBox[o + 3] = x1 + pad;
    this.nodeBox[o + 4] = y1 + pad;
    this.nodeBox[o + 5] = z1 + pad;
    this.nodeStart[node] = start;
    this.nodeCount[node] = count;
    // The depth guard keeps the traversal stack bounded whatever the mesh looks like.
    if (count <= LEAF_SIZE || depth > 60) return;

    const ex = cx1 - cx0, ey = cy1 - cy0, ez = cz1 - cz0;
    const axis = ex >= ey && ex >= ez ? 0 : ey >= ez ? 1 : 2;
    const mid = axis === 0 ? (cx0 + cx1) / 2 : axis === 1 ? (cy0 + cy1) / 2 : (cz0 + cz1) / 2;
    let i = start;
    let j = start + count - 1;
    while (i <= j) {
      if (centroid[order[i] * 3 + axis] < mid) i += 1;
      else {
        const s = order[i];
        order[i] = order[j];
        order[j] = s;
        j -= 1;
      }
    }
    // Coincident centroids cannot be separated; halve the run instead.
    if (i === start || i === start + count) i = start + (count >> 1);
    const child = this.nodes;
    this.nodes += 2;
    this.nodeChild[node] = child;
    this.build(child, start, i - start, centroid, depth + 1);
    this.build(child + 1, i, start + count - i, centroid, depth + 1);
  }

  /** Every crossing of the ray with the surface, front and back, sorted by distance. */
  private cast(ox: number, oy: number, oz: number, dx: number, dy: number, dz: number): void {
    const p = this.positions;
    const n = this.normals;
    const idx = this.index;
    const box = this.nodeBox;
    const child = this.nodeChild;
    const order = this.order;
    const stack = this.stack;
    const hitT = this.hitT;
    const flatX = Math.abs(dx) < 1e-12, flatY = Math.abs(dy) < 1e-12, flatZ = Math.abs(dz) < 1e-12;
    const ix = flatX ? 0 : 1 / dx, iy = flatY ? 0 : 1 / dy, iz = flatZ ? 0 : 1 / dz;
    let hits = 0;
    let sp = 0;
    if (this.order.length) stack[sp++] = 0;
    while (sp > 0) {
      const node = stack[--sp];
      const b = node * 6;
      // Slab test against the node's box.
      let tmin = 0;
      let tmax = Infinity;
      if (flatX) {
        if (ox < box[b] || ox > box[b + 3]) continue;
      } else {
        const t1 = (box[b] - ox) * ix, t2 = (box[b + 3] - ox) * ix;
        if (t1 < t2) {
          if (t1 > tmin) tmin = t1;
          if (t2 < tmax) tmax = t2;
        } else {
          if (t2 > tmin) tmin = t2;
          if (t1 < tmax) tmax = t1;
        }
      }
      if (flatY) {
        if (oy < box[b + 1] || oy > box[b + 4]) continue;
      } else {
        const t1 = (box[b + 1] - oy) * iy, t2 = (box[b + 4] - oy) * iy;
        if (t1 < t2) {
          if (t1 > tmin) tmin = t1;
          if (t2 < tmax) tmax = t2;
        } else {
          if (t2 > tmin) tmin = t2;
          if (t1 < tmax) tmax = t1;
        }
      }
      if (flatZ) {
        if (oz < box[b + 2] || oz > box[b + 5]) continue;
      } else {
        const t1 = (box[b + 2] - oz) * iz, t2 = (box[b + 5] - oz) * iz;
        if (t1 < t2) {
          if (t1 > tmin) tmin = t1;
          if (t2 < tmax) tmax = t2;
        } else {
          if (t2 > tmin) tmin = t2;
          if (t1 < tmax) tmax = t1;
        }
      }
      if (tmin > tmax) continue;

      const c = child[node];
      if (c >= 0) {
        if (sp + 2 <= STACK_SIZE) {
          stack[sp++] = c;
          stack[sp++] = c + 1;
        }
        continue;
      }
      const start = this.nodeStart[node];
      const end = start + this.nodeCount[node];
      for (let k = start; k < end; k++) {
        const i = order[k] * 3;
        const a = idx[i] * 3;
        const bb = idx[i + 1] * 3;
        const cc = idx[i + 2] * 3;
        const ax = p[a], ay = p[a + 1], az = p[a + 2];
        const e1x = p[bb] - ax, e1y = p[bb + 1] - ay, e1z = p[bb + 2] - az;
        const e2x = p[cc] - ax, e2y = p[cc + 1] - ay, e2z = p[cc + 2] - az;
        const px = dy * e2z - dz * e2y;
        const py = dz * e2x - dx * e2z;
        const pz = dx * e2y - dy * e2x;
        const det = e1x * px + e1y * py + e1z * pz;
        if (det > -1e-12 && det < 1e-12) continue;
        const inv = 1 / det;
        const sx = ox - ax, sy = oy - ay, sz = oz - az;
        const u = (sx * px + sy * py + sz * pz) * inv;
        if (u < -1e-7 || u > 1 + 1e-7) continue;
        const qx = sy * e1z - sz * e1y;
        const qy = sz * e1x - sx * e1z;
        const qz = sx * e1y - sy * e1x;
        const v = (dx * qx + dy * qy + dz * qz) * inv;
        if (v < -1e-7 || u + v > 1 + 1e-7) continue;
        const t = (e2x * qx + e2y * qy + e2z * qz) * inv;
        if (t <= 1e-7 || hits >= MAX_HITS) continue;
        hitT[hits] = t;
        this.hitTri[hits] = i;
        // The shading normal decides which way the surface faces, so a face
        // meshed with the opposite winding still picks correctly.
        this.hitFront[hits] = n[a] * dx + n[a + 1] * dy + n[a + 2] * dz < 0 ? 1 : 0;
        hits += 1;
      }
    }
    this.hits = hits;
    const sorted = this.sorted;
    for (let i = 0; i < hits; i++) sorted[i] = i;
    for (let i = 1; i < hits; i++) {
      const k = sorted[i];
      let j = i - 1;
      while (j >= 0 && hitT[sorted[j]] > hitT[k]) {
        sorted[j + 1] = sorted[j];
        j -= 1;
      }
      sorted[j + 1] = k;
    }
  }

  /** The first thing a ray sees, honouring the section cut. `d` must be unit length. */
  ray(ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, section: SectionPlane | null, out: RayResult): RayResult {
    this.cast(ox, oy, oz, dx, dy, dz);
    out.kind = HIT_NONE;
    out.t = Infinity;
    out.face = -1;
    out.tri = -1;
    const s0 = section ? section.nx * ox + section.ny * oy + section.nz * oz + section.c : 1;
    const k = section ? section.nx * dx + section.ny * dy + section.nz * dz : 0;
    let crossings = 0;
    let prevT = -1;
    let prevFront = -1;
    for (let i = 0; i < this.hits; i++) {
      const h = this.sorted[i];
      const t = this.hitT[h];
      const front = this.hitFront[h];
      // Two triangles sharing an edge both report a ray through that edge.
      if (front === prevFront && t - prevT <= 1e-6 * Math.max(1, t)) continue;
      prevT = t;
      prevFront = front;
      if (section && s0 + k * t < -1e-6) {
        crossings += 1;
        continue;
      }
      if (section && s0 < 0 && crossings % 2 === 1) {
        // The ray was inside the material when it crossed the cut plane.
        out.kind = HIT_CAP;
        out.t = -s0 / k;
        return out;
      }
      if (!front) continue;
      out.kind = HIT_FACE;
      out.t = t;
      out.tri = this.hitTri[h];
      out.face = this.triFace[out.tri / 3];
      return out;
    }
    if (section && s0 < 0 && k > 1e-12 && crossings % 2 === 1) {
      out.kind = HIT_CAP;
      out.t = -s0 / k;
    }
    return out;
  }

  /** Shading normal at a hit triangle (its first vertex). */
  normalAt(tri: number, out: { x: number; y: number; z: number }): void {
    const a = this.index[tri] * 3;
    out.x = this.normals[a];
    out.y = this.normals[a + 1];
    out.z = this.normals[a + 2];
  }
}

export interface EdgeCandidate {
  /** Index into PartGeometry.edges. */
  edge: number;
  /** Distance from the cursor in CSS px. */
  dist: number;
  /** First point of the nearest polyline segment, as a point offset into `lines`. */
  segment: number;
}

const MAX_CANDIDATES = 8;

export class EdgePicker {
  private readonly lines: Float32Array;
  private readonly groups: { start: number; count: number; edge: number }[];
  /** World-space box of each edge. */
  private readonly boxes: Float32Array;
  /** Screen-space box of each edge for the current camera, in CSS px. */
  private readonly bounds: Float32Array;
  private readonly m = new Float64Array(16);
  private width = 1;
  private height = 1;
  readonly candidates: EdgeCandidate[] = [];
  candidateCount = 0;

  constructor(g: PartGeometry) {
    this.lines = g.lines;
    // Seams are the stitch line of a cylinder, not a corner anyone can point at.
    this.groups = g.edgeGroups.filter((eg) => eg.edge >= 0 && eg.edge < g.edges.length && !g.edges[eg.edge].seam && eg.count >= 2);
    this.boxes = new Float32Array(this.groups.length * 6);
    this.bounds = new Float32Array(this.groups.length * 4);
    const l = g.lines;
    this.groups.forEach((eg, gi) => {
      let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
      for (let i = eg.start; i < eg.start + eg.count; i++) {
        const x = l[i * 3], y = l[i * 3 + 1], z = l[i * 3 + 2];
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
        if (z < z0) z0 = z;
        if (z > z1) z1 = z;
      }
      const o = gi * 6;
      this.boxes[o] = x0;
      this.boxes[o + 1] = y0;
      this.boxes[o + 2] = z0;
      this.boxes[o + 3] = x1;
      this.boxes[o + 4] = y1;
      this.boxes[o + 5] = z1;
    });
    for (let i = 0; i < MAX_CANDIDATES; i++) this.candidates.push({ edge: -1, dist: 0, segment: 0 });
  }

  /**
   * Take a new camera. Only each edge's box is projected here; the polylines
   * themselves are projected on demand for the few edges near the cursor.
   * `matrix` is projection * view, column-major.
   */
  project(matrix: ArrayLike<number>, width: number, height: number): void {
    const m = this.m;
    for (let i = 0; i < 16; i++) m[i] = matrix[i];
    this.width = width;
    this.height = height;
    const boxes = this.boxes;
    const bounds = this.bounds;
    const count = this.groups.length;
    for (let gi = 0; gi < count; gi++) {
      const b = gi * 6;
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (let corner = 0; corner < 8; corner++) {
        const x = boxes[b + (corner & 1 ? 3 : 0)];
        const y = boxes[b + (corner & 2 ? 4 : 1)];
        const z = boxes[b + (corner & 4 ? 5 : 2)];
        const w = m[3] * x + m[7] * y + m[11] * z + m[15];
        if (w <= 1e-6) {
          // Partly behind the eye: no usable screen box, so always look closer.
          x0 = y0 = -Infinity;
          x1 = y1 = Infinity;
          break;
        }
        const px = ((m[0] * x + m[4] * y + m[8] * z + m[12]) / w * 0.5 + 0.5) * width;
        const py = (0.5 - (m[1] * x + m[5] * y + m[9] * z + m[13]) / w * 0.5) * height;
        if (px < x0) x0 = px;
        if (px > x1) x1 = px;
        if (py < y0) y0 = py;
        if (py > y1) y1 = py;
      }
      const o = gi * 4;
      bounds[o] = x0;
      bounds[o + 1] = y0;
      bounds[o + 2] = x1;
      bounds[o + 3] = y1;
    }
  }

  /** Fill `candidates` with the edges nearest the cursor, closest first. */
  near(px: number, py: number, maxDist: number): number {
    const m = this.m;
    const m0 = m[0], m1 = m[1], m3 = m[3], m4 = m[4], m5 = m[5], m7 = m[7], m8 = m[8], m9 = m[9], m11 = m[11], m12 = m[12], m13 = m[13], m15 = m[15];
    const halfW = this.width / 2, halfH = this.height / 2;
    const l = this.lines;
    const bounds = this.bounds;
    const c = this.candidates;
    const groups = this.groups;
    let count = 0;
    for (let gi = 0; gi < groups.length; gi++) {
      const o = gi * 4;
      if (px < bounds[o] - maxDist || px > bounds[o + 2] + maxDist || py < bounds[o + 1] - maxDist || py > bounds[o + 3] + maxDist) continue;
      const g = groups[gi];
      let best = maxDist * maxDist;
      let bestSeg = -1;
      const end = g.start + g.count - 1;
      for (let i = g.start; i < end; i += 2) {
        const a = i * 3;
        const ax3 = l[a], ay3 = l[a + 1], az3 = l[a + 2];
        const bx3 = l[a + 3], by3 = l[a + 4], bz3 = l[a + 5];
        const wa = m3 * ax3 + m7 * ay3 + m11 * az3 + m15;
        const wb = m3 * bx3 + m7 * by3 + m11 * bz3 + m15;
        if (wa <= 1e-6 || wb <= 1e-6) continue;
        const ax = ((m0 * ax3 + m4 * ay3 + m8 * az3 + m12) / wa + 1) * halfW;
        const ay = (1 - (m1 * ax3 + m5 * ay3 + m9 * az3 + m13) / wa) * halfH;
        const bx = ((m0 * bx3 + m4 * by3 + m8 * bz3 + m12) / wb + 1) * halfW - ax;
        const by = (1 - (m1 * bx3 + m5 * by3 + m9 * bz3 + m13) / wb) * halfH - ay;
        const len2 = bx * bx + by * by;
        let t = len2 > 1e-9 ? ((px - ax) * bx + (py - ay) * by) / len2 : 0;
        t = t < 0 ? 0 : t > 1 ? 1 : t;
        const ex = ax + bx * t - px;
        const ey = ay + by * t - py;
        const d2 = ex * ex + ey * ey;
        if (d2 <= best) {
          best = d2;
          bestSeg = i;
        }
      }
      if (bestSeg < 0) continue;
      const dist = Math.sqrt(best);
      // Insertion into the short sorted list.
      let slot = count < MAX_CANDIDATES ? count : MAX_CANDIDATES - 1;
      if (count >= MAX_CANDIDATES && dist >= c[slot].dist) continue;
      while (slot > 0 && c[slot - 1].dist > dist) {
        c[slot].edge = c[slot - 1].edge;
        c[slot].dist = c[slot - 1].dist;
        c[slot].segment = c[slot - 1].segment;
        slot -= 1;
      }
      c[slot].edge = g.edge;
      c[slot].dist = dist;
      c[slot].segment = bestSeg;
      if (count < MAX_CANDIDATES) count += 1;
    }
    this.candidateCount = count;
    return count;
  }
}
