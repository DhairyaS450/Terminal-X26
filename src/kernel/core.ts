// The geometry kernel: a parametric feature list in, an OpenCascade B-rep
// solid out (through replicad). Runs in a web worker in the app and directly
// in Node for tests. Call initOC() once before using it.

import * as r from "replicad";
import { Earcut } from "three/src/extras/Earcut.js";
import { add, circleFrom3, clean, cross, dist, dot, edgeInClass, faceAxes, fromRel, len, mul, rotateAbout, sub, thinnestSection, unit } from "../core/geom";
import type {
  Anchor, BuildResult, EdgeMeta, EdgeRef, EdgeSel, ExportFormat, FaceMeta, FaceRef, Feature, HoleFeature, Kernel,
  PartGeometry, PocketFeature, RotateFeature, ScriptFeature, SlotFeature, StepStatus, Vec3, WallReport,
} from "../core/types";
import { standProblem, standProfile } from "../core/stand";
import { ProfileError, toDXF } from "./dxf";

type Solid = r.Shape3D;
type OcShape = r.AnyShape["wrapped"];

let ocReady: Promise<void> | null = null;

/** Load the OpenCascade WASM build. `wasmUrl` is a URL in the browser, a file path in Node. */
export function initOC(wasmUrl: string): Promise<void> {
  ocReady ??= (async () => {
    const { default: opencascade } = await import("replicad-opencascadejs");
    const OC = await (opencascade as unknown as (o: object) => Promise<unknown>)({ locateFile: () => wasmUrl });
    r.setOC(OC as never);
  })();
  return ocReady;
}

let fontReady: Promise<boolean> | null = null;

/**
 * Load the font scripts draw text with (drawText, sketchText) as replicad's
 * default. Scripts run synchronously and cannot load one themselves. Resolves
 * false when the font cannot be read: the kernel works on, without text.
 */
export function initFont(load: () => Promise<ArrayBuffer>): Promise<boolean> {
  fontReady ??= load()
    .then((data) => r.loadFont(data, "default"))
    .then(() => true)
    .catch((e) => {
      console.warn(`The text font did not load, so scripts cannot draw text: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    });
  return fontReady;
}

class StepError extends Error {}

interface MeshOptions {
  tolerance: number;
  angularTolerance: number;
}

const MESH: MeshOptions = { tolerance: 0.03, angularTolerance: 0.25 };
const COARSE: MeshOptions = { tolerance: 0.08, angularTolerance: 0.35 };
const FINE: MeshOptions = { tolerance: 0.01, angularTolerance: 0.1 };
const HASH_MAX = 2147483647;

function tuple(v: r.Vector): Vec3 {
  const t = v.toTuple();
  v.delete();
  return t;
}

function bounds(shape: r.AnyShape): { min: Vec3; max: Vec3 } {
  const [min, max] = shape.boundingBox.bounds;
  return { min: [...min] as Vec3, max: [...max] as Vec3 };
}

// ---------------------------------------------------------------- topology

/**
 * The faces, edges or wires of a shape, each once, in the kernel's own order.
 * replicad's `faces` and `edges` compare every pair to drop repeats, which is
 * quadratic: on a plate with a few hundred holes it costs more than the cut.
 */
function distinct(parent: OcShape, kind: "face" | "edge" | "wire"): OcShape[] {
  const oc = r.getOC();
  const ta = oc.TopAbs_ShapeEnum;
  const explorer = new oc.TopExp_Explorer(parent, kind === "face" ? ta.TopAbs_FACE : kind === "edge" ? ta.TopAbs_EDGE : ta.TopAbs_WIRE, ta.TopAbs_SHAPE);
  const seen = new Map<number, OcShape[]>();
  const out: OcShape[] = [];
  try {
    while (explorer.More()) {
      const item = explorer.Current();
      const hash = oc.ReplicadShapeHasher.HashCode(item, HASH_MAX);
      const bucket = seen.get(hash);
      if (!bucket) {
        seen.set(hash, [item]);
        out.push(item);
      } else if (!bucket.some((s) => s.IsSame(item))) {
        bucket.push(item);
        out.push(item);
      } else item.delete();
      explorer.Next();
    }
  } finally {
    explorer.delete();
  }
  return out;
}

/** Use a list of sub-shapes for one thing and free them: they are copies the kernel made for us. */
function lookAt<T>(items: OcShape[], use: (items: OcShape[]) => T): T {
  try {
    return use(items);
  } finally {
    for (const item of items) item.delete();
  }
}

interface FaceInfo {
  face: r.Face;
  type: FaceMeta["type"];
  /** OpenCascade's own name for the surface: tells a cone from a torus. */
  geom: string;
  /** Outward normal at the middle of the face. */
  n: Vec3;
  /** A point on the face's surface (not its centroid: that costs an integration). */
  p: Vec3;
  min: Vec3;
  max: Vec3;
}

/** Everything about a shape's faces and edges that more than one caller needs. Built once per shape. */
interface Topo {
  faces: r.Face[];
  edges: r.Edge[];
  metas: EdgeMeta[];
  byHash: Map<number, number[]>;
  /** For each face, the indices of its boundary edges. */
  faceEdges: number[][];
  infos: FaceInfo[];
  /** Index of an edge of this shape, or -1. */
  find(edge: OcShape): number;
  /** Distance queries against one face and against its boundary, made on first use. */
  queries: Map<number, { face: r.DistanceQuery; rim: r.DistanceQuery }>;
}

const topoMemo = new WeakMap<object, Topo>();

function edgeMeta(e: r.Edge): EdgeMeta {
  const g = e.geomType;
  const mid = tuple(e.pointAt(0.5));
  const a = tuple(e.startPoint);
  const b = tuple(e.endPoint);
  const closed = e.isClosed;
  if (g === "LINE") return { type: "line", mid, dir: clean(unit(sub(b, a))), len: e.length, closed, seam: false };
  if (g === "CIRCLE") {
    const circ = circleFrom3(tuple(e.pointAt(0.05)), tuple(e.pointAt(0.4)), tuple(e.pointAt(0.75)));
    return { type: "circle", mid, dir: [0, 0, 0], len: e.length, r: circ?.r, center: circ?.center, closed, seam: false };
  }
  return { type: "other", mid, dir: [0, 0, 0], len: e.length, closed, seam: false };
}

function topoOf(shape: Solid): Topo {
  const known = topoMemo.get(shape);
  if (known) return known;
  const oc = r.getOC();
  const hashOf = (s: OcShape) => oc.ReplicadShapeHasher.HashCode(s, HASH_MAX);
  const faces = distinct(shape.wrapped, "face").map((f) => new r.Face(oc.TopoDS.Face(f)));
  const edges = distinct(shape.wrapped, "edge").map((e) => new r.Edge(oc.TopoDS.Edge(e)));
  const metas = edges.map(edgeMeta);
  const byHash = new Map<number, number[]>();
  edges.forEach((e, i) => {
    const h = hashOf(e.wrapped);
    const list = byHash.get(h);
    if (list) list.push(i);
    else byHash.set(h, [i]);
  });
  const find = (edge: OcShape): number => {
    const list = byHash.get(hashOf(edge)) ?? [];
    for (const i of list) if (edges[i].wrapped.IsSame(edge)) return i;
    return list[0] ?? -1;
  };
  const uses = new Array<number>(edges.length).fill(0);
  const faceEdges = faces.map((face) => {
    const own = [...new Set(lookAt(distinct(face.wrapped, "edge"), (list) => list.map(find)).filter((i) => i >= 0))];
    for (const i of own) uses[i] += 1;
    return own;
  });
  // A seam is used by one face only: the stitch line of a cylinder.
  metas.forEach((m, i) => {
    m.seam = uses[i] < 2;
  });
  const infos = faces.map((face): FaceInfo => {
    const geom = face.geomType;
    const b = bounds(face);
    return {
      face,
      geom,
      type: geom === "PLANE" ? "plane" : geom === "CYLINDRE" ? "cylinder" : "other",
      n: clean(unit(tuple(face.normalAt()))),
      p: tuple(face.pointOnSurface(0.5, 0.5)),
      min: b.min,
      max: b.max,
    };
  });
  const topo: Topo = { faces, edges, metas, byHash, faceEdges, infos, find, queries: new Map() };
  topoMemo.set(shape, topo);
  return topo;
}

/** Free what topoOf made for a shape that is no longer used. */
function dropTopo(shape: Solid): void {
  const topo = topoMemo.get(shape);
  if (!topo) return;
  topoMemo.delete(shape);
  for (const q of topo.queries.values()) {
    q.face.delete();
    q.rim.delete();
  }
  for (const f of topo.faces) f.delete();
  for (const e of topo.edges) e.delete();
}

function queriesFor(topo: Topo, i: number) {
  let q = topo.queries.get(i);
  if (!q) {
    // Built by hand: replicad's makeCompound frees the shapes it is given, and these edges are still in use.
    const oc = r.getOC();
    const builder = new oc.TopoDS_Builder();
    const compound = new oc.TopoDS_Compound();
    builder.MakeCompound(compound);
    for (const k of topo.faceEdges[i]) builder.Add(compound, topo.edges[k].wrapped);
    builder.delete();
    const rim = r.cast(compound);
    q = { face: new r.DistanceQuery(topo.faces[i]), rim: new r.DistanceQuery(rim) };
    topo.queries.set(i, q);
  }
  return q;
}

function distanceFrom(query: r.DistanceQuery, p: Vec3): number {
  const v = r.makeVertex(p);
  try {
    return query.distanceTo(v);
  } finally {
    v.delete();
  }
}

/** True when p (already on the face's plane) lies on face i, not in one of its holes or past its outline. */
function onFace(topo: Topo, i: number, p: Vec3): boolean {
  const f = topo.infos[i];
  if (distToBox(p, f.min, f.max) > 1e-3) return false;
  return distanceFrom(queriesFor(topo, i).face, p) < 1e-4;
}

/** How far p is from the nearest boundary of face i: its outline or a hole already in it. */
function roomOnFace(topo: Topo, i: number, p: Vec3): number {
  return distanceFrom(queriesFor(topo, i).rim, p);
}

interface Seat {
  p: Vec3;
  n: Vec3;
  index: number;
}

/**
 * Where an anchor sits on the part as it is now: the flat face facing the same
 * way that holds the point, taken along the normal, the nearest one to where
 * the anchor was made. A plate made thicker moves its top face up; this finds
 * it there, so a blind hole, a counterbore or a pocket starts on the surface
 * and not inside the material. Null when no face holds the point: it is off the part.
 */
function seat(shape: Solid, a: Anchor): Seat | null {
  const topo = topoOf(shape);
  const found: { d: number; p: Vec3; i: number }[] = [];
  topo.infos.forEach((f, i) => {
    if (f.type !== "plane" || dot(f.n, a.n) < 0.98) return;
    const off = dot(sub(f.p, a.p), f.n);
    const p = add(a.p, mul(f.n, off));
    if (distToBox(p, f.min, f.max) > 1e-3) return;
    found.push({ d: Math.abs(off), p, i });
  });
  found.sort((x, y) => x.d - y.d);
  for (const c of found) if (onFace(topo, c.i, c.p)) return { p: c.p, n: topo.infos[c.i].n, index: c.i };
  return null;
}

// ---------------------------------------------------------------- booleans

/**
 * Cut or fuse with one pass of the boolean. replicad's `cut` and `fuse` build
 * twice (once in the constructor, once again by hand), so this is half the time.
 */
function boolean(op: "cut" | "fuse", body: Solid, tools: Solid[], simplify: boolean): Solid {
  const oc = r.getOC();
  const builder = op === "cut" ? new oc.BRepAlgoAPI_Cut() : new oc.BRepAlgoAPI_Fuse();
  const args = new oc.NCollection_List_TopoDS_Shape();
  const list = new oc.NCollection_List_TopoDS_Shape();
  try {
    args.Append(body.wrapped);
    for (const t of tools) list.Append(t.wrapped);
    builder.SetArguments(args);
    builder.SetTools(list);
    builder.Build();
    if (simplify) builder.SimplifyResult(true, true, 1e-3);
    const out = r.cast(builder.Shape()) as Solid;
    if (typeof (out as { fillet?: unknown }).fillet !== "function") throw new Error("The result is not a solid.");
    return out;
  } finally {
    builder.delete();
    args.delete();
    list.delete();
  }
}

interface Cutter {
  shape: Solid;
  p: Vec3;
  radius: number;
  n: Vec3;
  /** The face it lands on, or null when it lands off the part. */
  seat: Seat | null;
  /** A round hole, so its clearance to the face's edges can be checked exactly. */
  round: boolean;
  /** A slot or pocket: points round its outline on the face, to check it stays on the part. */
  outline?: Vec3[];
}

function cylinder(dia: number, depth: number, a: Anchor): Solid {
  // Start a millimetre above the surface so the cut is clean.
  return r.makeCylinder(dia / 2, depth + 1, add(a.p, mul(a.n, 1)), mul(a.n, -1));
}

/** A through cut goes through the whole part along its axis, from beyond one side to beyond the other. */
function throughCylinder(dia: number, a: Anchor, reach: number): Solid {
  return r.makeCylinder(dia / 2, 2 * reach, add(a.p, mul(a.n, reach)), mul(a.n, -1));
}

/**
 * A hole with a countersink, as one solid of revolution: the cone opens to the
 * countersink diameter exactly at the surface and stays that wide above it.
 */
function countersunk(f: HoleFeature, depth: number, a: Anchor): Solid {
  const rr = f.dia / 2;
  const big = Math.max(f.csink!.dia / 2, rr + 1e-3);
  const cone = (big - rr) / Math.tan((f.csink!.angle * Math.PI) / 360);
  const bottom = Math.max(depth, cone + 0.01);
  const { u } = faceAxes(a.n);
  // Sketch plane through the hole axis: x runs outward, y runs up out of the face.
  const plane = new r.Plane(a.p, u, cross(u, a.n));
  const profile = r.draw([0, 1]).lineTo([big, 1]).lineTo([big, 0]).lineTo([rr, -cone]).lineTo([rr, -bottom]).lineTo([0, -bottom]).close();
  return (profile.sketchOnPlane(plane) as r.Sketch).revolve(a.n, { origin: a.p }) as Solid;
}

function stadium(lenAlong: number, wid: number) {
  const hw = wid / 2;
  const hl = Math.max(0, (lenAlong - wid) / 2);
  if (hl < 1e-6) return r.drawCircle(hw);
  return r
    .draw([-hl, -hw])
    .lineTo([hl, -hw])
    .threePointsArcTo([hl, hw], [hl + hw, 0])
    .lineTo([-hl, hw])
    .threePointsArcTo([-hl, -hw], [-hl - hw, 0])
    .close();
}

function sketchPlane(a: Anchor, angDeg: number, lift: number): r.Plane {
  const { u, v } = faceAxes(a.n);
  const t = (angDeg * Math.PI) / 180;
  const x = unit(add(mul(u, Math.cos(t)), mul(v, Math.sin(t))));
  return new r.Plane(add(a.p, mul(a.n, lift)), x, mul(a.n, -1));
}

/** A blind prism starts a millimetre above the surface; a through one (depth undefined) spans the whole part. */
function prism(drawing: r.Drawing, a: Anchor, angDeg: number, depth: number | undefined, reach: number): Solid {
  const lift = depth === undefined ? reach : 1;
  const sketch = drawing.sketchOnPlane(sketchPlane(a, angDeg, lift)) as r.Sketch;
  return sketch.extrude(depth === undefined ? 2 * reach : depth + 1) as Solid;
}

/** Cutting many separate holes leaves no coplanar faces to merge, so the cleanup pass is skipped: it is ~40% of the time. */
function cutMany(shape: Solid, cutters: Cutter[]): Solid {
  const tools = combine(cutters);
  try {
    return boolean("cut", shape, tools, cutters.length <= 8);
  } finally {
    for (const t of tools) t.delete();
    for (const c of cutters) if (!tools.includes(c.shape)) c.shape.delete();
  }
}

function overlapping(cutters: Cutter[]): boolean {
  for (let i = 0; i < cutters.length; i++) {
    for (let j = i + 1; j < cutters.length; j++) {
      if (dist(cutters[i].p, cutters[j].p) < cutters[i].radius + cutters[j].radius + 1e-3) return true;
    }
  }
  return false;
}

/** The tools for one cut: as they are when they are disjoint, fused into one body when they overlap. */
function combine(cutters: Cutter[]): Solid[] {
  if (cutters.length === 1) return [cutters[0].shape];
  if (!overlapping(cutters)) return cutters.map((c) => c.shape);
  let tool = cutters[0].shape;
  for (let i = 1; i < cutters.length; i++) {
    const next = boolean("fuse", tool, [cutters[i].shape], true);
    if (i > 1) tool.delete();
    tool = next;
  }
  return [tool];
}

/**
 * Every cutter must land on the part, and a round hole must clear the edges of
 * its face: a hole half off the plate is a notch nobody asked for. `what` names
 * the thing in the sentence.
 */
function checkLanding(shape: Solid, cutters: Cutter[], what: string): void {
  const topo = topoOf(shape);
  const off = cutters.filter((c) => !c.seat).length;
  if (off) {
    for (const c of cutters) c.shape.delete();
    if (cutters.length === 1) {
      // Inside the part's outline but on no face: there is a hole or a cut there already.
      const b = bounds(shape);
      const { u, v } = faceAxes(cutters[0].n);
      const p = cutters[0].p;
      const span = (w: Vec3) => [dot(b.min, w), dot(b.max, w)].sort((x, y) => x - y);
      const within = [u, v].every((w) => {
        const [lo, hi] = span(w.map(Math.abs) as Vec3);
        const x = dot(p, w.map(Math.abs) as Vec3);
        return x > lo + 1e-3 && x < hi - 1e-3;
      });
      throw new StepError(within ? "There is already a hole or a cut there. Point at solid material and say it again." : "That spot is off the part. Point at the part and say it again.");
    }
    if (off === cutters.length) throw new StepError("Those would all land off the part. Point at the part and say it again.");
    throw new StepError(`${off} of the ${cutters.length} ${what} would land off the part. Use a smaller spacing or fewer.`);
  }
  // A slot or pocket that runs past the edge leaves a notch nobody asked for.
  const over = cutters.map((c) => overshoot(topo, c));
  const past = over.filter((o) => o > 0.05).length;
  if (past) {
    for (const c of cutters) c.shape.delete();
    const noun = what === "copies" ? "copy" : what.replace(/s$/, "");
    const by = Math.max(...over);
    if (cutters.length === 1) throw new StepError(`That ${noun} would run off the edge by ${Math.round(by * 10) / 10}. Point further in or make it smaller.`);
    throw new StepError(`${past} of the ${cutters.length} ${what} would run off the edge. Use a smaller spacing or fewer.`);
  }
  const broken = cutters.filter((c) => c.round && roomOnFace(topo, c.seat!.index, c.seat!.p) < c.radius - 0.05).length;
  if (broken) {
    for (const c of cutters) c.shape.delete();
    if (cutters.length === 1) throw new StepError("That hole would break the edge or run into another hole. Point a little further in.");
    throw new StepError(`${broken} of the ${cutters.length} ${what} would break an edge or run into another hole. Use a smaller spacing or fewer.`);
  }
}

/** Pattern copies: each must land, and round copies must not run into each other (fusing many overlapping tools takes the kernel minutes). */
function checkCopies(shape: Solid, cutters: Cutter[], src: Cuttable): void {
  const what = src.kind === "hole" ? "copies" : `${src.kind}s`;
  checkLanding(shape, cutters, what);
  if (src.kind === "hole" && overlapping(cutters)) {
    for (const c of cutters) c.shape.delete();
    throw new StepError("The copies would run into each other. Space them out or use fewer.");
  }
}

function distToBox(p: Vec3, min: Vec3, max: Vec3): number {
  return Math.hypot(...[0, 1, 2].map((i) => Math.max(min[i] - p[i], 0, p[i] - max[i])));
}

function resolveFace(shape: Solid, ref: FaceRef): FaceInfo {
  const b = bounds(shape);
  const targets = [fromRel(ref.rel, b.min, b.max), ref.p];
  let best: FaceInfo | null = null;
  let bestScore = Infinity;
  for (const f of topoOf(shape).infos) {
    if (f.type !== "plane" || dot(f.n, ref.n) < 0.98) continue;
    const score = Math.min(...targets.map((t) => Math.abs(dot(sub(t, f.p), f.n)) + 0.25 * distToBox(t, f.min, f.max)));
    if (score < bestScore) {
      best = f;
      bestScore = score;
    }
  }
  if (!best) throw new StepError("That face is not on the part any more.");
  return best;
}

/** Centre and half-extents of a planar face in its own u/v axes. */
function faceFrame(f: FaceInfo) {
  const { u, v } = faceAxes(f.n);
  const corners: Vec3[] = [];
  for (const x of [f.min[0], f.max[0]]) for (const y of [f.min[1], f.max[1]]) for (const z of [f.min[2], f.max[2]]) corners.push([x, y, z]);
  const us = corners.map((c) => dot(c, u));
  const vs = corners.map((c) => dot(c, v));
  const uMin = Math.min(...us);
  const uMax = Math.max(...us);
  const vMin = Math.min(...vs);
  const vMax = Math.max(...vs);
  const mid = mul(add(f.min, f.max), 0.5);
  // A point on the face plane under the box centre.
  const origin = add(mid, mul(f.n, dot(sub(f.p, mid), f.n)));
  const at = (uu: number, vv: number): Vec3 => add(origin, add(mul(u, uu - dot(origin, u)), mul(v, vv - dot(origin, v))));
  return { u, v, uMin, uMax, vMin, vMax, at, origin };
}

function holeAnchors(shape: Solid, f: HoleFeature): Anchor[] {
  if (f.layout) {
    const face = resolveFace(shape, f.layout.face);
    const fr = faceFrame(face);
    const centre = fr.at((fr.uMin + fr.uMax) / 2, (fr.vMin + fr.vMax) / 2);
    if (f.layout.type === "center") return [{ p: centre, n: face.n }];
    if (f.layout.type === "circle") {
      const { n, dia, at } = f.layout;
      // A circle placed by pointing keeps its spot; dropped onto the face plane in case the face moved.
      const c = at ? add(at, mul(face.n, dot(sub(face.p, at), face.n))) : centre;
      const out: Anchor[] = [];
      for (let k = 0; k < n; k++) {
        // The first hole sits at the top, the way a bolt circle is drawn.
        const t = Math.PI / 2 + (2 * Math.PI * k) / n;
        out.push({ p: add(c, add(mul(fr.u, (dia / 2) * Math.cos(t)), mul(fr.v, (dia / 2) * Math.sin(t)))), n: face.n });
      }
      return out;
    }
    const i = f.layout.inset;
    if (fr.uMax - fr.uMin <= 2 * i || fr.vMax - fr.vMin <= 2 * i) throw new StepError(`An inset of ${i} does not fit on that face.`);
    return [
      [fr.uMin + i, fr.vMin + i],
      [fr.uMax - i, fr.vMin + i],
      [fr.uMin + i, fr.vMax - i],
      [fr.uMax - i, fr.vMax - i],
    ].map(([uu, vv]) => ({ p: fr.at(uu, vv), n: face.n }));
  }
  return f.at ?? [];
}

type Cuttable = HoleFeature | SlotFeature | PocketFeature;

function cuttersFor(shape: Solid, f: Cuttable, reach: number, shift: (a: Anchor) => Anchor = (a) => a): Cutter[] {
  // Each cut starts from the surface as it is now, not where the surface was when the cut was made.
  const place = (raw: Anchor): { a: Anchor; seat: Seat | null } => {
    const moved = shift(raw);
    const s = seat(shape, moved);
    return { a: s ? { p: s.p, n: s.n } : moved, seat: s };
  };
  if (f.kind === "hole") {
    return holeAnchors(shape, f).map((raw) => {
      const { a, seat: s } = place(raw);
      if (f.csink) return { shape: countersunk(f, f.depth ?? reach, a), p: a.p, n: a.n, radius: Math.max(f.dia, f.csink.dia) / 2, seat: s, round: true };
      let tool: Solid = f.depth === undefined ? throughCylinder(f.dia, a, reach) : cylinder(f.dia, f.depth, a);
      let radius = f.dia / 2;
      if (f.cbore) {
        const head = cylinder(f.cbore.dia, f.cbore.depth, a);
        const both = boolean("fuse", tool, [head], true);
        tool.delete();
        head.delete();
        tool = both;
        radius = Math.max(radius, f.cbore.dia / 2);
      }
      return { shape: tool, p: a.p, n: a.n, radius, seat: s, round: true };
    });
  }
  const { a, seat: s } = place(f.at);
  if (f.kind === "slot") {
    return [{ shape: prism(stadium(f.len, f.wid), a, f.ang, f.depth, reach), p: a.p, n: a.n, radius: Math.max(f.len, f.wid) / 2, seat: s, round: false, outline: outlineOf(a, f.ang, f.len, f.wid, f.wid / 2) }];
  }
  const rr = Math.min(f.r, f.w / 2 - 1e-3, f.h / 2 - 1e-3);
  const drawing = rr > 1e-3 ? r.drawRoundedRectangle(f.w, f.h, rr) : r.drawRoundedRectangle(f.w, f.h);
  return [{ shape: prism(drawing, a, f.ang, f.depth, reach), p: a.p, n: a.n, radius: Math.hypot(f.w, f.h) / 2, seat: s, round: false, outline: outlineOf(a, f.ang, f.w, f.h, Math.max(0, rr)) }];
}

/** Points round a rounded rectangle (a slot is one with fully round ends), on the face, in world space. */
function outlineOf(a: Anchor, angDeg: number, w: number, h: number, rad: number): Vec3[] {
  const { u, v } = faceAxes(a.n);
  const t = (angDeg * Math.PI) / 180;
  const x = add(mul(u, Math.cos(t)), mul(v, Math.sin(t)));
  const y = cross(a.n, x);
  const rr = Math.min(rad, w / 2, h / 2);
  const hx = w / 2 - rr;
  const hy = h / 2 - rr;
  const out: Vec3[] = [];
  for (let k = 0; k < 16; k++) {
    const q = (2 * Math.PI * k) / 16;
    const cx = Math.cos(q) >= 0 ? hx : -hx;
    const cy = Math.sin(q) >= 0 ? hy : -hy;
    out.push(add(a.p, add(mul(x, cx + rr * Math.cos(q)), mul(y, cy + rr * Math.sin(q)))));
  }
  return out;
}

/** How far a slot or pocket runs past the edge of the face it sits on, in mm (0 when it stays on). */
function overshoot(topo: Topo, c: Cutter): number {
  if (!c.outline || !c.seat) return 0;
  const fr = faceFrame(topo.infos[c.seat.index]);
  let worst = 0;
  for (const p of c.outline) {
    const pu = dot(p, fr.u);
    const pv = dot(p, fr.v);
    worst = Math.max(worst, fr.uMin - pu, pu - fr.uMax, fr.vMin - pv, pv - fr.vMax);
  }
  return worst;
}

function seedAnchor(shape: Solid, f: Cuttable): Anchor {
  if (f.kind === "hole") {
    const a = holeAnchors(shape, f)[0];
    if (!a) throw new StepError("Nothing to pattern.");
    return a;
  }
  return f.at;
}

/** The edges a fillet or chamfer means, as indices into the shape's edge list. */
function resolveEdges(shape: Solid, sel: EdgeSel): number[] {
  const { metas } = topoOf(shape);
  const b = bounds(shape);
  const picked = new Set<number>();
  if (sel.mode === "class") {
    metas.forEach((m, i) => {
      if (edgeInClass(m, sel.cls, b.min, b.max)) picked.add(i);
    });
  } else {
    const diag = dist(b.min, b.max);
    for (const ref of sel.refs) {
      const i = matchEdge(metas, ref, b.min, b.max, diag * 0.2);
      if (i >= 0) picked.add(i);
    }
  }
  if (!picked.size) throw new StepError("Those edges are not on the part any more.");
  return [...picked];
}

function matchEdge(metas: EdgeMeta[], ref: EdgeRef, min: Vec3, max: Vec3, tol: number): number {
  const targets = [ref.p, fromRel(ref.rel, min, max)];
  const isLine = len(ref.d) > 0.5;
  let best = -1;
  let bestScore = tol;
  metas.forEach((m, i) => {
    if (m.seam || isLine !== (m.type === "line")) return;
    if (isLine && Math.abs(dot(m.dir, ref.d)) < 0.9) return;
    const score = Math.min(...targets.map((t) => dist(t, m.mid)));
    if (score < bestScore) {
      best = i;
      bestScore = score;
    }
  });
  return best;
}

/** Fillet or chamfer the picked edges. The edges go straight to the kernel: no second walk over every edge of the part. */
function blend(shape: Solid, kind: "fillet" | "chamfer", size: number, picked: number[]): Solid {
  const oc = r.getOC();
  const { edges } = topoOf(shape);
  const builder = kind === "fillet" ? new oc.BRepFilletAPI_MakeFillet(shape.wrapped, oc.ChFi3d_FilletShape.ChFi3d_Rational) : new oc.BRepFilletAPI_MakeChamfer(shape.wrapped);
  try {
    for (const i of picked) builder.Add(size, edges[i].wrapped);
    const out = r.cast(builder.Shape()) as Solid;
    if (typeof (out as { fillet?: unknown }).fillet !== "function") throw new Error("The result is not a solid.");
    return out;
  } finally {
    builder.delete();
  }
}

// ---------------------------------------------------------------- script steps

/**
 * Names a script may not reach. They are shadowed by parameters of the same
 * name, so a script cannot fetch, message the page, start workers or open
 * storage by name. This is not a hard sandbox (eval cannot be shadowed in
 * strict code, and the Function constructor can still be reached through any
 * function's prototype); the code comes from the
 * person's own agent on this computer, and the kernel's time limit stops a
 * script that never ends.
 */
const SCRIPT_BLOCKED = [
  "self", "globalThis", "window", "document", "fetch", "XMLHttpRequest", "WebSocket", "EventSource", "importScripts",
  "postMessage", "close", "indexedDB", "caches", "Worker", "SharedWorker", "BroadcastChannel", "navigator", "location",
  "Function", "setTimeout", "setInterval", "queueMicrotask", "Request", "Response",
];
/** The names a script gets besides replicad's: everything else replicad exports is in scope by its own name. */
const SCRIPT_GIVEN = ["replicad", "base", "params", "at", "fuseAll", "cutAll"];
const SCRIPT_NAMES = Object.keys(r).filter((k) => /^[A-Za-z_$][\w$]*$/.test(k) && !SCRIPT_GIVEN.includes(k) && !SCRIPT_BLOCKED.includes(k));
const compiled = new Map<string, (...args: unknown[]) => unknown>();

/** What a script step needs back: a solid the following steps can drill, cut and round. */
function isSolid(v: unknown): v is Solid {
  const s = v as { fuse?: unknown; cut?: unknown; fillet?: unknown } | null;
  return !!s && typeof s.fuse === "function" && typeof s.cut === "function" && typeof s.fillet === "function";
}

/** The solids in what a script passed: an array, several arguments, or arrays of them. */
function solidsIn(args: unknown[], what: string): Solid[] {
  const list = (args as unknown[]).flat(Infinity);
  for (const s of list) if (!isSolid(s)) throw new StepError(`${what} takes solids, or arrays of solids; got ${s === null ? "null" : typeof s}.`);
  return list as Solid[];
}

/**
 * fuseAll(pieces) for scripts: every piece fused in one pass of the boolean.
 * Fusing one piece at a time in a loop redoes the growing part on every step
 * (a roller coaster's 100 rods took 31 s that way, 9 s like this). Frees the
 * pieces, as replicad's own fuse frees the shape it is called on.
 */
function fuseAll(...args: unknown[]): Solid {
  const pieces = solidsIn(args, "fuseAll");
  if (!pieces.length) throw new StepError("fuseAll was given nothing to fuse.");
  if (pieces.length === 1) return pieces[0];
  try {
    return boolean("fuse", pieces[0], pieces.slice(1), true);
  } finally {
    for (const p of pieces) p.delete();
  }
}

/** cutAll(body, cutters) for scripts: every cutter taken away in one pass. Frees the body and the cutters. */
function cutAll(body: unknown, ...args: unknown[]): Solid {
  if (!isSolid(body)) throw new StepError("cutAll takes the solid to cut first, then the cutters.");
  const cutters = solidsIn(args, "cutAll");
  if (!cutters.length) return body;
  try {
    return boolean("cut", body, cutters, cutters.length <= 8);
  } finally {
    body.delete();
    for (const c of cutters) c.delete();
  }
}

function runScript(shape: Solid | null, f: ScriptFeature): Solid {
  let fn = compiled.get(f.code);
  if (!fn) {
    try {
      fn = new Function(...SCRIPT_GIVEN, ...SCRIPT_BLOCKED, `"use strict";\nconst { ${SCRIPT_NAMES.join(", ")} } = replicad;\n${f.code}\n`) as (...args: unknown[]) => unknown;
    } catch (e) {
      throw new StepError(`The script does not parse: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (compiled.size > 64) compiled.clear();
    compiled.set(f.code, fn);
  }
  // The step before is cached and shared: the script gets a copy it may change or delete.
  const base = shape ? (shape.clone() as Solid) : null;
  const at = f.at ? { point: [...f.at.p], normal: [...f.at.n] } : null;
  const out = fn(r, base, { ...f.params }, at, fuseAll, cutAll, ...SCRIPT_BLOCKED.map(() => undefined));
  if (out && typeof (out as { then?: unknown }).then === "function") throw new StepError("The script returned a promise. Return the shape itself: no async, no await.");
  if (!isSolid(out)) throw new StepError(out === undefined ? "The script returned nothing. End it with return and the solid, for example return base.fuse(rib)." : "The script did not return a solid. Return a 3D shape, for example the result of extrude, fuse or cut.");
  return out;
}

const AXES: Record<RotateFeature["axis"], Vec3> = { x: [1, 0, 0], y: [0, 1, 0], z: [0, 0, 1] };

const middle = (b: { min: Vec3; max: Vec3 }): Vec3 => mul(add(b.min, b.max), 0.5);

/**
 * A script object put in place and copied: its turns about its own middle,
 * its offset, then its grid, its copies around the centre line and its
 * mirror images, all fused into one body. Consumes `body`.
 */
function placeBody(body: Solid, f: ScriptFeature): { shape: Solid; count: number } {
  let s = body;
  for (const t of f.turns ?? []) s = s.rotate(t.ang, middle(bounds(s)), AXES[t.axis]) as Solid;
  if (f.offset) s = s.translate(f.offset[0], f.offset[1], f.offset[2]) as Solid;
  const copies: Solid[] = [s];
  if (f.grid) {
    // Like a pattern of holes, the copies grow from where the object is toward the middle of the part.
    const c = middle(bounds(s));
    const sx = c[0] > 1e-6 ? -1 : 1;
    const sy = c[1] > 1e-6 ? -1 : 1;
    for (let i = 0; i < f.grid.nx; i++) {
      for (let j = 0; j < f.grid.ny; j++) {
        if (i || j) copies.push(s.clone().translate(sx * i * f.grid.dx, sy * j * f.grid.dy, 0) as Solid);
      }
    }
  }
  if (f.around && f.around > 1) {
    const ring = [...copies];
    for (let k = 1; k < f.around; k++) for (const c of ring) copies.push(c.clone().rotate((360 * k) / f.around, [0, 0, 0], [0, 0, 1]) as Solid);
  }
  for (const m of f.mirror ?? []) {
    const half = [...copies];
    for (const c of half) copies.push(c.clone().mirror(m === "x" ? "YZ" : "XZ") as Solid);
  }
  if (copies.length === 1) return { shape: s, count: 1 };
  try {
    return { shape: boolean("fuse", copies[0], copies.slice(1), true), count: copies.length };
  } finally {
    for (const c of copies) c.delete();
  }
}

/** A script step: the whole part it returns, or its object put in place and fused to the part or cut from it. */
function scriptStep(shape: Solid | null, f: ScriptFeature): { shape: Solid; count?: number } {
  const out = runScript(shape, f);
  if (!f.mode || f.mode === "replace") return { shape: out };
  if (f.mode === "cut" && !shape) {
    out.delete();
    throw new StepError('There is no part to cut from yet. Make the part first, or use mode "add".');
  }
  if (shape) {
    // The old way, base.fuse(...), handed back as an object would make the whole part one movable lump.
    const pb = bounds(shape);
    const ob = bounds(out);
    const covers = [0, 1, 2].every((i) => ob.min[i] <= pb.min[i] + 1e-3 && ob.max[i] >= pb.max[i] - 1e-3);
    if (covers && volumeOf(out) >= volumeOf(shape) * 0.999) {
      out.delete();
      throw new StepError(`With mode "${f.mode}" return only the new body (for example return rib), not base.fuse(rib) or base.cut(rib): Spoken Parts ${f.mode === "add" ? "fuses it to" : "cuts it from"} the part itself.`);
    }
  }
  const placed = placeBody(out, f);
  if (!shape) return placed;
  let result: Solid;
  try {
    result = boolean(f.mode === "add" ? "fuse" : "cut", shape, [placed.shape], true);
  } finally {
    placed.shape.delete();
  }
  if (f.mode === "add" && solidCount(result) > solidCount(shape)) {
    result.delete();
    throw new StepError(`The ${f.name} object does not touch the part, so it would float on its own. Move it (or a copy) so it touches or sinks into the part.`);
  }
  return { shape: result, count: placed.count };
}

function applyFeature(shape: Solid | null, f: Feature, byId: Map<string, Feature>): { shape: Solid; count?: number } {
  if (f.kind === "script") return scriptStep(shape, f);
  if (f.kind === "plate") return { shape: r.makeBaseBox(f.w, f.d, f.t) };
  if (f.kind === "disc") return { shape: r.makeCylinder(f.dia / 2, f.t) };
  if (f.kind === "lbracket") {
    if (f.t >= f.a || f.t >= f.b) throw new StepError("The bracket is thicker than its legs.");
    const profile = r.draw([0, 0]).lineTo([f.a, 0]).lineTo([f.a, f.t]).lineTo([f.t, f.t]).lineTo([f.t, f.b]).lineTo([0, f.b]).close();
    const solid = (profile.sketchOnPlane("XZ") as r.Sketch).extrude(f.w) as Solid;
    return { shape: solid.translate(-f.a / 2, f.w / 2, 0) };
  }
  if (f.kind === "stand") {
    const problem = standProblem(f);
    if (problem) throw new StepError(problem);
    // Mirrored, so the lip and the face the device leans on look toward +X, where the default view stands.
    const [first, ...rest] = standProfile(f).map(([x, z]): [number, number] => [f.base - x, z]).reverse();
    let pen = r.draw(first);
    for (const p of rest) pen = pen.lineTo(p);
    const solid = (pen.close().sketchOnPlane("XZ") as r.Sketch).extrude(f.w) as Solid;
    return { shape: solid.translate(-f.base / 2, f.w / 2, 0) };
  }
  if (!shape) throw new StepError("Start a part first.");
  const b = bounds(shape);
  const reach = dist(b.min, b.max) + 2;

  switch (f.kind) {
    case "extrude": {
      const face = resolveFace(shape, f.face);
      const body = r.basicFaceExtrusion(face.face.clone(), new r.Vector(mul(face.n, f.dist)));
      return { shape: boolean(f.dist > 0 ? "fuse" : "cut", shape, [body], true) };
    }
    case "hole":
    case "slot":
    case "pocket": {
      const cutters = cuttersFor(shape, f, reach);
      if (!cutters.length) throw new StepError("Nowhere to put it.");
      checkLanding(shape, cutters, f.kind === "hole" ? "holes" : `${f.kind}s`);
      return { shape: cutMany(shape, cutters), count: cutters.length };
    }
    case "pattern": {
      const src = byId.get(f.src);
      if (!src || (src.kind !== "hole" && src.kind !== "slot" && src.kind !== "pocket")) throw new StepError("The step this pattern copies is gone.");
      const { u, v } = faceAxes(seedAnchor(shape, src).n);
      const cutters: Cutter[] = [];
      const ox = f.ox ?? 0;
      const oy = f.oy ?? 0;
      for (let i = 0; i < f.nx; i++) {
        for (let j = 0; j < f.ny; j++) {
          if (i === ox && j === oy) continue;
          const off = add(mul(u, f.sx * (i - ox) * f.dx), mul(v, f.sy * (j - oy) * f.dy));
          cutters.push(...cuttersFor(shape, src, reach, (a) => ({ p: add(a.p, off), n: a.n })));
        }
      }
      if (!cutters.length) return { shape, count: 1 };
      checkCopies(shape, cutters, src);
      return { shape: cutMany(shape, cutters), count: cutters.length + (src.kind === "hole" ? holeAnchors(shape, src).length : 1) };
    }
    case "cpattern": {
      const src = byId.get(f.src);
      if (!src || (src.kind !== "hole" && src.kind !== "slot" && src.kind !== "pocket")) throw new StepError("The step this pattern copies is gone.");
      const axis = seedAnchor(shape, src).n;
      const cutters: Cutter[] = [];
      for (let k = 1; k < f.n; k++) {
        const ang = (2 * Math.PI * k) / f.n;
        if (src.kind === "hole") {
          cutters.push(...cuttersFor(shape, src, reach, (a) => ({ p: rotateAbout(a.p, f.center, axis, ang), n: a.n })));
        } else {
          const turned = { ...src, at: { p: rotateAbout(src.at.p, f.center, axis, ang), n: src.at.n }, ang: src.ang + (ang * 180) / Math.PI * (axis[2] < -0.5 ? -1 : 1) };
          cutters.push(...cuttersFor(shape, turned, reach));
        }
      }
      if (!cutters.length) return { shape, count: 1 };
      checkCopies(shape, cutters, src);
      return { shape: cutMany(shape, cutters), count: cutters.length + (src.kind === "hole" ? holeAnchors(shape, src).length : 1) };
    }
    case "fillet": {
      const picked = resolveEdges(shape, f.sel);
      return { shape: blend(shape, "fillet", f.r, picked), count: picked.length };
    }
    case "chamfer": {
      const picked = resolveEdges(shape, f.sel);
      return { shape: blend(shape, "chamfer", f.d, picked), count: picked.length };
    }
    case "rotate": {
      // The cached step before is shared, and replicad's transforms free the shape they are called on.
      const centre = mul(add(b.min, b.max), 0.5);
      const turned = shape.clone().rotate(f.ang, centre, AXES[f.axis]) as Solid;
      const nb = bounds(turned);
      // Set back down where every part sits: centred on X and Y, on Z = 0.
      return { shape: turned.translate(-(nb.min[0] + nb.max[0]) / 2, -(nb.min[1] + nb.max[1]) / 2, -nb.min[2]) as Solid };
    }
    case "grid": {
      const face = resolveFace(shape, f.face);
      const fr = faceFrame(face);
      const nu = Math.floor((fr.uMax - fr.uMin - 2 * f.margin) / f.pitch + 1e-9) + 1;
      const nv = Math.floor((fr.vMax - fr.vMin - 2 * f.margin) / f.pitch + 1e-9) + 1;
      if (nu < 1 || nv < 1) throw new StepError("That face is too small for the grid.");
      if (nu * nv > 1200) throw new StepError("That would be more than a thousand holes. Use a bigger pitch.");
      const u0 = (fr.uMin + fr.uMax) / 2 - ((nu - 1) * f.pitch) / 2;
      const v0 = (fr.vMin + fr.vMax) / 2 - ((nv - 1) * f.pitch) / 2;
      const topo = topoOf(shape);
      const index = topo.infos.indexOf(face);
      const cutters: Cutter[] = [];
      for (let i = 0; i < nu; i++) {
        for (let j = 0; j < nv; j++) {
          const p = fr.at(u0 + i * f.pitch, v0 + j * f.pitch);
          // The grid fills the face: a spot past a round edge or on an earlier hole is left out, not cut half.
          if (!onFace(topo, index, p) || roomOnFace(topo, index, p) < f.dia / 2 + 0.5) continue;
          const a = { p, n: face.n };
          cutters.push({ shape: throughCylinder(f.dia, a, reach), p, n: face.n, radius: f.dia / 2, seat: { p, n: face.n, index }, round: true });
        }
      }
      if (!cutters.length) throw new StepError("That face is too small for the grid.");
      return { shape: cutMany(shape, cutters), count: cutters.length };
    }
  }
}

/** How to fix the mistakes scripts make most, from the error they raise. */
function scriptHint(said: string): string | undefined {
  if (/has been deleted/i.test(said)) return "translate, rotate, mirror, fuse, cut, fillet and shell free the shape they are called on: use the shape they return, and call .clone() first on a shape you need again.";
  if (/sketchOnPlane is not a function/.test(said)) return 'Finish the drawing first: draw(...).lineTo(...).close() or .done(), then .sketchOnPlane("XY", z).';
  if (/extrude is not a function|revolve is not a function|loftWith is not a function/.test(said)) return 'A 2D drawing needs a plane first: drawRectangle(w, h).sketchOnPlane("XY", z).extrude(h).';
  const missing = /ReferenceError: (\w+) is not defined/.exec(said);
  if (missing) return `${missing[1]} is not in scope. Only replicad's exports (drawRectangle, drawCircle, draw, makeBox, makeCylinder, ...), base, params and at are.`;
  if (/is not a function/.test(said)) return "That method does not exist on this kind of object in replicad. Drawings: translate, rotate, sketchOnPlane. Sketches: extrude, revolve, loftWith. Solids: fuse, cut, intersect, translate, rotate, mirror, fillet, chamfer, shell.";
  if (/font/i.test(said)) return 'Text uses the loaded default font: drawText("ABC", { fontSize: 8 }), with no font family.';
  return undefined;
}

/** A plain sentence for a step that failed. Kernel messages never reach the person: they mean nothing to them. */
function explain(e: unknown, f: Feature): string {
  if (e instanceof StepError) return e.message;
  switch (f.kind) {
    case "script": {
      // Read by the agent that wrote the code, so it can fix it.
      const said = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
      const hint = scriptHint(said);
      return `The script failed: ${said}${hint ? ` ${hint}` : ""}`;
    }
    case "fillet":
      return `A ${f.r} mm fillet does not fit on those edges.`;
    case "chamfer":
      return `A ${f.d} mm chamfer does not fit on those edges.`;
    case "plate":
    case "lbracket":
    case "disc":
    case "stand":
      return "That size does not make a part. Try other numbers.";
    case "rotate":
      return "The part could not be turned that way.";
    case "extrude":
      return f.dist < 0 ? "That cut does not work there. Try a smaller depth." : "That extrude does not work there. Try a smaller distance.";
    default:
      return "That cut does not work on this part. Try a smaller size or another spot.";
  }
}

const CUTS = new Set<Feature["kind"]>(["hole", "slot", "pocket", "pattern", "cpattern", "grid"]);
const volumeMemo = new WeakMap<object, number>();

function volumeOf(s: Solid): number {
  let v = volumeMemo.get(s);
  if (v === undefined) {
    v = r.measureVolume(s);
    volumeMemo.set(s, v);
  }
  return v;
}

function solidCount(s: Solid): number {
  const oc = r.getOC();
  const ex = new oc.TopExp_Explorer(s.wrapped, oc.TopAbs_ShapeEnum.TopAbs_SOLID, oc.TopAbs_ShapeEnum.TopAbs_SHAPE);
  let n = 0;
  try {
    while (ex.More()) {
      n += 1;
      ex.Next();
    }
  } finally {
    ex.delete();
  }
  return n;
}

/** A cut must remove something and leave one whole part. */
function checkCut(before: Solid, after: Solid, f: Feature): void {
  const isCut = CUTS.has(f.kind) || (f.kind === "extrude" && f.dist < 0) || (f.kind === "script" && f.mode === "cut");
  if (!isCut) return;
  const v = volumeOf(after);
  const solids = solidCount(after);
  if (!solids || !(v > 1e-6)) throw new StepError("That would cut the whole part away. Try a smaller size.");
  if (solids > 1) throw new StepError("That would cut the part in two. Try a smaller size or another spot.");
  if (volumeOf(before) - v < 1e-6) throw new StepError("That misses the part, so nothing would be cut. Point at the part and say it again.");
}

// ---------------------------------------------------------------- which step made which face

/**
 * What a face is, in terms that survive later steps: the surface it lies on
 * and roughly where. A hole cut through the top face leaves a different face
 * on the same plane, and that face still belongs to the step that made the plane.
 */
interface FaceSig {
  key: string;
  exact: boolean;
  min: Vec3;
  max: Vec3;
}

const q = (x: number, step: number) => {
  const v = Math.round(x / step);
  return v === 0 ? 0 : v;
};

function faceSigs(shape: Solid): FaceSig[] {
  const oc = r.getOC();
  return topoOf(shape).infos.map((f): FaceSig => {
    if (f.type === "plane") {
      return { key: `P|${q(f.n[0], 1e-4)},${q(f.n[1], 1e-4)},${q(f.n[2], 1e-4)}|${q(dot(f.n, f.p), 1e-3)}`, exact: true, min: f.min, max: f.max };
    }
    if (f.type === "cylinder") {
      const adaptor = new oc.BRepAdaptor_Surface(f.face.wrapped, false);
      try {
        const cyl = adaptor.Cylinder();
        const axis = cyl.Axis();
        const dir = axis.Direction();
        const loc = axis.Location();
        let d: Vec3 = [dir.X(), dir.Y(), dir.Z()];
        const at: Vec3 = [loc.X(), loc.Y(), loc.Z()];
        const radius = cyl.Radius();
        for (const o of [loc, dir, axis, cyl]) o.delete();
        // The same axis can be stored pointing either way.
        const lead = d.find((x) => Math.abs(x) > 1e-6) ?? 1;
        if (lead < 0) d = mul(d, -1);
        const foot = sub(at, mul(d, dot(at, d)));
        return {
          key: `C|${q(radius, 1e-3)}|${d.map((x) => q(x, 1e-4)).join(",")}|${foot.map((x) => q(x, 1e-3)).join(",")}`,
          exact: true, min: f.min, max: f.max,
        };
      } catch {
        return { key: `O|${f.geom}`, exact: false, min: f.min, max: f.max };
      } finally {
        adaptor.delete();
      }
    }
    return { key: `O|${f.geom}`, exact: false, min: f.min, max: f.max };
  });
}

/** How many axes two boxes share a real stretch of, or -1 when they are apart. */
function sharedAxes(a: FaceSig, b: FaceSig): number {
  let shared = 0;
  for (let i = 0; i < 3; i++) {
    const ext = Math.min(a.max[i], b.max[i]) - Math.max(a.min[i], b.min[i]);
    if (ext < -1e-4) return -1;
    if (ext > 1e-4) shared += 1;
  }
  return shared;
}

function overlapSize(a: FaceSig, b: FaceSig): number {
  let size = 1;
  for (let i = 0; i < 3; i++) size *= Math.max(1e-3, Math.min(a.max[i], b.max[i]) - Math.max(a.min[i], b.min[i]));
  return size;
}

const boxSize = (s: FaceSig) => [0, 1, 2].reduce((acc, i) => acc * Math.max(1e-3, s.max[i] - s.min[i]), 1);
const inside = (a: FaceSig, b: FaceSig) => [0, 1, 2].every((i) => a.min[i] >= b.min[i] - 1e-3 && a.max[i] <= b.max[i] + 1e-3);

/**
 * The step that made each face after step `step`: a face on a surface the part
 * already had, in the same place, keeps its maker; anything else is new.
 */
function inheritOwners(prev: { sigs: FaceSig[]; owner: number[] } | null, sigs: FaceSig[], step: number): number[] {
  if (!prev) return sigs.map(() => step);
  const byKey = new Map<string, number[]>();
  prev.sigs.forEach((s, i) => {
    const list = byKey.get(s.key);
    if (list) list.push(i);
    else byKey.set(s.key, [i]);
  });
  return sigs.map((s) => {
    let best = -1;
    let bestSize = 0;
    for (const j of byKey.get(s.key) ?? []) {
      const old = prev.sigs[j];
      let size: number;
      if (s.exact) {
        // Same plane or same cylinder: it is the same face if the two overlap, not merely touch.
        if (sharedAxes(s, old) < (s.key[0] === "P" ? 2 : 1)) continue;
        size = overlapSize(s, old);
      } else {
        // No surface to compare (a fillet or a cone): it is the same face only if it sits where one like it sat.
        if (!inside(s, old) || boxSize(old) > 8 * boxSize(s)) continue;
        size = 1 / boxSize(old);
      }
      if (size > bestSize) {
        best = j;
        bestSize = size;
      }
    }
    return best >= 0 ? prev.owner[best] : step;
  });
}

// ---------------------------------------------------------------- mesh

interface RawMesh {
  vertices: Float32Array;
  normals: Float32Array;
  triangles: Uint32Array;
  faceGroups: { start: number; count: number; face: number }[];
  lines: Float32Array;
  edgeGroups: { start: number; count: number; edge: number }[];
  /** True when some flat faces were triangulated here instead of by the kernel. */
  mixed: boolean;
}

/** Counts of what the mesher did, for tests and the speed bench. */
export const kernelStats = { flatFaces: 0, fallbacks: 0, copiedWalls: 0 };

/** A flat face with more holes than this is triangulated here instead of by the kernel. */
const MANY_HOLES = 8;

/** The points along one edge, from the segment pairs the kernel hands back. */
function polyline(lines: ArrayLike<number>, start: number, count: number): number[] {
  const out: number[] = [];
  for (let k = 0; k < count; k += 2) out.push(lines[(start + k) * 3], lines[(start + k) * 3 + 1], lines[(start + k) * 3 + 2]);
  const last = (start + count - 1) * 3;
  out.push(lines[last], lines[last + 1], lines[last + 2]);
  return out;
}

function sample(e: r.Edge, meta: EdgeMeta): number[] {
  const n = meta.type === "line" ? 1 : 32;
  const out: number[] = [];
  for (let k = 0; k <= n; k++) out.push(...tuple(e.pointAt(k / n)));
  return out;
}

const near = (a: number[], i: number, b: number[], j: number) => Math.abs(a[i] - b[j]) + Math.abs(a[i + 1] - b[j + 1]) + Math.abs(a[i + 2] - b[j + 2]) < 1e-4;

/** Join the edges of one wire end to end into a closed loop of points (the first point is not repeated). */
function chain(polys: number[][]): number[] | null {
  if (!polys.length) return null;
  const used = polys.map(() => false);
  const loop = [...polys[0]];
  used[0] = true;
  for (let done = 1; done < polys.length; done++) {
    const tail = loop.length - 3;
    let found = false;
    for (let k = 0; k < polys.length && !found; k++) {
      if (used[k]) continue;
      const p = polys[k];
      if (near(loop, tail, p, 0)) {
        for (let i = 3; i < p.length; i++) loop.push(p[i]);
        found = true;
      } else if (near(loop, tail, p, p.length - 3)) {
        for (let i = p.length - 6; i >= 0; i -= 3) loop.push(p[i], p[i + 1], p[i + 2]);
        found = true;
      }
      if (found) used[k] = true;
    }
    if (!found) return null;
  }
  if (loop.length < 12 || !near(loop, 0, loop, loop.length - 3)) return null;
  loop.length -= 3;
  return loop;
}

/**
 * Triangles for a flat face with many holes, from the points already on its
 * edges. The kernel's own mesher slows down sharply with the number of holes
 * in one face (a 231-hole plate spends over two seconds in two faces); ear
 * clipping does the same face in a few milliseconds, and because it only uses
 * the edge points the result meets the neighbouring faces exactly.
 */
/** The last face triangulated: the bottom of a plate is usually the top again, point for point, so its triangles can be reused. */
interface FlatMemo {
  xy: number[];
  holes: number[];
  tris: number[];
}

const same = (a: number[], b: number[]) => a.length === b.length && a.every((x, i) => x === b[i]);

function flatFace(info: FaceInfo, area: number, loops: number[][], memo?: { last: FlatMemo | null }): { points: number[]; triangles: number[] } | null {
  const { u, v } = faceAxes(info.n);
  const flat = (loop: number[]) => {
    const out: number[] = [];
    for (let i = 0; i < loop.length; i += 3) out.push(loop[i] * u[0] + loop[i + 1] * u[1] + loop[i + 2] * u[2], loop[i] * v[0] + loop[i + 1] * v[1] + loop[i + 2] * v[2]);
    return out;
  };
  const signed = (xy: number[]) => {
    let s = 0;
    for (let i = 0, n = xy.length; i < n; i += 2) s += xy[i] * xy[(i + 3) % n] - xy[(i + 2) % n] * xy[i + 1];
    return s / 2;
  };
  const flats = loops.map(flat);
  const sizes = flats.map((xy) => Math.abs(signed(xy)));
  const outer = sizes.indexOf(Math.max(...sizes));
  const order = [outer, ...loops.map((_, i) => i).filter((i) => i !== outer)];
  const xy: number[] = [];
  const points: number[] = [];
  const holes: number[] = [];
  for (const i of order) {
    if (i !== outer) holes.push(xy.length / 2);
    for (const c of flats[i]) xy.push(c);
    for (const c of loops[i]) points.push(c);
  }
  const __e = performance.now();
  const last = memo?.last;
  const tris = last && same(last.holes, holes) && same(last.xy, xy) ? [...last.tris] : Earcut.triangulate(xy, holes, 2);
  if (memo) memo.last = { xy, holes, tris: [...tris] };
  (globalThis as any).__perf?.("    earcut", performance.now() - __e);
  // Front faces wind anticlockwise seen from outside; the face axes are not always right-handed with the normal.
  const hand = dot(cross(u, v), info.n) < 0 ? -1 : 1;
  let covered = 0;
  for (let t = 0; t < tris.length; t += 3) {
    const [a, b, c] = [tris[t], tris[t + 1], tris[t + 2]];
    const twice = (xy[b * 2] - xy[a * 2]) * (xy[c * 2 + 1] - xy[a * 2 + 1]) - (xy[c * 2] - xy[a * 2]) * (xy[b * 2 + 1] - xy[a * 2 + 1]);
    covered += Math.abs(twice) / 2;
    if (twice * hand < 0) {
      tris[t + 1] = c;
      tris[t + 2] = b;
    }
  }
  // The triangles must cover the face: its outline minus its holes, which is also what the kernel measured (to the mesh tolerance).
  const outline = sizes[outer] - sizes.reduce((acc, s, i) => (i === outer ? acc : acc + s), 0);
  if (!tris.length || Math.abs(covered - outline) > 1e-6 * (1 + outline) || Math.abs(outline - area) > 0.02 * area + 0.5) return null;
  return { points, triangles: tris };
}

function wholeMesh(shape: r.AnyShape, topo: Topo, opts: MeshOptions): RawMesh {
  const m = shape.mesh(opts);
  const em = shape.meshEdges(opts);
  const oc = r.getOC();
  const faceIndex = new Map<number, number>();
  topo.faces.forEach((f, i) => faceIndex.set(oc.ReplicadShapeHasher.HashCode(f.wrapped, HASH_MAX), i));
  return {
    vertices: new Float32Array(m.vertices),
    normals: new Float32Array(m.normals),
    triangles: new Uint32Array(m.triangles),
    faceGroups: m.faceGroups.map((g) => ({ start: g.start, count: g.count, face: faceIndex.get(g.faceId) ?? -1 })),
    lines: new Float32Array(em.lines),
    edgeGroups: em.edgeGroups.map((g) => ({ start: g.start, count: g.count, edge: (topo.byHash.get(g.edgeId) ?? [-1])[0] })),
    mixed: false,
  };
}

/** The flat faces with so many holes that the kernel's mesher crawls on them. */
function crowdedFaces(topo: Topo): number[] {
  const out: number[] = [];
  topo.infos.forEach((f, i) => {
    // Each hole brings at least one edge, so few edges means few holes: no need to count wires.
    if (f.type === "plane" && topo.faceEdges[i].length > MANY_HOLES && lookAt(distinct(f.face.wrapped, "wire"), (wires) => wires.length) > MANY_HOLES) out.push(i);
  });
  return out.length === topo.faces.length ? [] : out;
}

/** A hole wall that is the same as another one moved over: mesh one, copy it to the rest. */
interface WallCopy {
  /** The face whose triangles are copied. */
  rep: number;
  off: Vec3;
  /** Each edge of this face and the matching edge of the one copied. */
  edges: [number, number][];
}

const key6 = (x: number) => Math.round(x * 1e6);
const vkey = (v: Vec3) => `${key6(v[0])},${key6(v[1])},${key6(v[2])}`;

/**
 * The round hole walls (or pins) between crowded faces that are exact
 * translated copies of one another. The kernel spends most of a hole grid's
 * meshing time on those walls, one after another, all alike; meshing one of
 * each kind and moving copies into place gives the same triangles. A wall
 * only counts when it is a full ring between two circles, both of whose other
 * sides are crowded faces meshed here, so no face the kernel meshes shares an
 * edge with a copy.
 */
function wallCopies(topo: Topo, isHeavy: Set<number>): Map<number, WallCopy> {
  const out = new Map<number, WallCopy>();
  const edgeFaces = new Map<number, number[]>();
  topo.faceEdges.forEach((list, f) => {
    for (const e of list) {
      const at = edgeFaces.get(e);
      if (at) at.push(f);
      else edgeFaces.set(e, [f]);
    }
  });
  const reps = new Map<string, { face: number; anchor: Vec3; rel: Map<string, number> }>();
  topo.infos.forEach((info, i) => {
    if (info.type !== "cylinder" || isHeavy.has(i)) return;
    const list = topo.faceEdges[i];
    if (list.length !== 3) return;
    const circles = list.filter((e) => topo.metas[e].type === "circle" && topo.metas[e].closed && topo.metas[e].center && topo.metas[e].r);
    const seams = list.filter((e) => topo.metas[e].type === "line" && topo.metas[e].seam);
    if (circles.length !== 2 || seams.length !== 1) return;
    for (const e of circles) {
      const others = (edgeFaces.get(e) ?? []).filter((f) => f !== i);
      if (others.length !== 1 || !isHeavy.has(others[0])) return;
    }
    const [c1, c2] = circles.map((e) => topo.metas[e].center!).sort((a, b) => key6(a[0]) - key6(b[0]) || key6(a[1]) - key6(b[1]) || key6(a[2]) - key6(b[2]));
    const anchor = c1;
    const rel = new Map<string, number>();
    for (const e of list) {
      const m = topo.metas[e];
      rel.set(`${m.type}:${vkey(sub(m.type === "circle" ? m.center! : m.mid, anchor))}:${key6(m.r ?? 0)}`, e);
    }
    if (rel.size !== 3) return;
    const sig = `${info.geom}|${vkey(sub(c2, c1))}|${vkey(info.n)}|${vkey(sub(info.p, anchor))}|${[...rel.keys()].sort().join("|")}`;
    const rep = reps.get(sig);
    if (!rep) {
      reps.set(sig, { face: i, anchor, rel });
      return;
    }
    const edges: [number, number][] = [];
    for (const [k, e] of rel) edges.push([e, rep.rel.get(k)!]);
    out.set(i, { rep: rep.face, off: sub(anchor, rep.anchor), edges });
  });
  return out;
}

function meshOf(shape: Solid, topo: Topo, areaOf: (face: number) => number, opts: MeshOptions): RawMesh {
  const oc = r.getOC();
  const heavy = crowdedFaces(topo);
  if (!heavy.length) return wholeMesh(shape, topo, opts);

  const isHeavy = new Set(heavy);
  const copies = wallCopies(topo, isHeavy);
  const builder = new oc.TopoDS_Builder();
  const compound = new oc.TopoDS_Compound();
  builder.MakeCompound(compound);
  topo.faces.forEach((f, i) => {
    if (!isHeavy.has(i) && !copies.has(i)) builder.Add(compound, f.wrapped);
  });
  builder.delete();
  const __t0 = performance.now();
  const base = wholeMesh(r.cast(compound), topo, opts);
  (globalThis as any).__perf?.("  wholeMesh(rest)", performance.now() - __t0);
  const __t1 = performance.now();

  // Every edge's points, by edge index: from the kernel where a meshed face touches it, sampled where none does.
  const polys = new Map<number, number[]>();
  const lineGroup = new Map<number, { start: number; count: number }>();
  for (const g of base.edgeGroups) {
    if (g.edge < 0 || polys.has(g.edge)) continue;
    polys.set(g.edge, polyline(base.lines, g.start, g.count));
    lineGroup.set(g.edge, g);
  }
  const extraLines: number[] = [];
  const extraGroups: RawMesh["edgeGroups"] = [];

  const vertices: number[] = [];
  const normals: number[] = [];
  const triangles: number[] = [];
  const groups: RawMesh["faceGroups"] = [];
  const offset = base.vertices.length / 3;

  // The copied hole walls: their triangles, and their edges' points, which the crowded faces then use for their hole outlines.
  if (copies.size) {
    const faceGroup = new Map<number, { start: number; count: number }>();
    for (const g of base.faceGroups) if (g.face >= 0 && !faceGroup.has(g.face)) faceGroup.set(g.face, g);
    for (const [i, c] of copies) {
      const g = faceGroup.get(c.rep);
      if (!g || c.edges.some(([, e]) => !polys.has(e) || !lineGroup.has(e))) {
        kernelStats.fallbacks += 1;
        return wholeMesh(shape, topo, opts);
      }
      let lo = Infinity;
      let hi = -1;
      for (let k = g.start; k < g.start + g.count; k++) {
        lo = Math.min(lo, base.triangles[k]);
        hi = Math.max(hi, base.triangles[k]);
      }
      const first = offset + vertices.length / 3;
      for (let v = lo; v <= hi; v++) {
        for (let k = 0; k < 3; k++) {
          vertices.push(base.vertices[v * 3 + k] + c.off[k]);
          normals.push(base.normals[v * 3 + k]);
        }
      }
      groups.push({ start: base.triangles.length + triangles.length, count: g.count, face: i });
      for (let k = g.start; k < g.start + g.count; k++) triangles.push(first + base.triangles[k] - lo);
      for (const [mine, theirs] of c.edges) {
        const src = polys.get(theirs)!;
        polys.set(mine, src.map((x, k) => x + c.off[k % 3]));
        const lg = lineGroup.get(theirs)!;
        const start = base.lines.length / 3 + extraLines.length / 3;
        for (let k = lg.start * 3; k < (lg.start + lg.count) * 3; k++) extraLines.push(base.lines[k] + c.off[k % 3]);
        extraGroups.push({ start, count: lg.count, edge: mine });
      }
      kernelStats.copiedWalls += 1;
    }
  }
  const pointsOf = (edge: number): number[] => {
    let p = polys.get(edge);
    if (!p) {
      p = sample(topo.edges[edge], topo.metas[edge]);
      polys.set(edge, p);
      const start = base.lines.length / 3 + extraLines.length / 3;
      for (let i = 0; i + 3 < p.length; i += 3) extraLines.push(p[i], p[i + 1], p[i + 2], p[i + 3], p[i + 4], p[i + 5]);
      extraGroups.push({ start, count: (p.length / 3 - 1) * 2, edge });
    }
    return p;
  };

  (globalThis as any).__perf?.("  copies", performance.now() - __t1);
  const memo: { last: FlatMemo | null } = { last: null };
  for (const i of heavy) {
    const info = topo.infos[i];
    const loops = lookAt(distinct(info.face.wrapped, "wire"), (wires) =>
      wires.map((wire) => chain(lookAt(distinct(wire, "edge"), (edges) => edges.map((e) => topo.find(e)).map((i) => (i < 0 ? [] : pointsOf(i)))))),
    );
    const flat = loops.every((l): l is number[] => l !== null) ? flatFace(info, areaOf(i), loops, memo) : null;
    // Anything odd about the face and the kernel meshes the whole part its own way, slower but sure.
    if (!flat) {
      kernelStats.fallbacks += 1;
      return wholeMesh(shape, topo, opts);
    }
    kernelStats.flatFaces += 1;
    const first = offset + vertices.length / 3;
    for (let k = 0; k < flat.points.length; k += 3) {
      vertices.push(flat.points[k], flat.points[k + 1], flat.points[k + 2]);
      normals.push(info.n[0], info.n[1], info.n[2]);
    }
    groups.push({ start: base.triangles.length + triangles.length, count: flat.triangles.length, face: i });
    for (const t of flat.triangles) triangles.push(first + t);
  }

  (globalThis as any).__perf?.("  heavy faces", performance.now() - __t1);
  const join = (a: Float32Array, b: number[]) => {
    const out = new Float32Array(a.length + b.length);
    out.set(a);
    out.set(b, a.length);
    return out;
  };
  const tri = new Uint32Array(base.triangles.length + triangles.length);
  tri.set(base.triangles);
  tri.set(triangles, base.triangles.length);
  return {
    vertices: join(base.vertices, vertices),
    normals: join(base.normals, normals),
    triangles: tri,
    faceGroups: [...base.faceGroups, ...groups],
    lines: join(base.lines, extraLines),
    edgeGroups: [...base.edgeGroups, ...extraGroups],
    mixed: true,
  };
}

/** A binary STL from a triangle mesh. */
function stlBytes(m: RawMesh): Uint8Array {
  const count = m.triangles.length / 3;
  const out = new Uint8Array(84 + count * 50);
  out.set(new TextEncoder().encode("Spoken Parts"));
  const view = new DataView(out.buffer);
  view.setUint32(80, count, true);
  const v = m.vertices;
  const tri = m.triangles;
  let o = 84;
  for (let t = 0; t < tri.length; t += 3) {
    const a = tri[t] * 3;
    const b = tri[t + 1] * 3;
    const c = tri[t + 2] * 3;
    const ux = v[b] - v[a], uy = v[b + 1] - v[a + 1], uz = v[b + 2] - v[a + 2];
    const wx = v[c] - v[a], wy = v[c + 1] - v[a + 1], wz = v[c + 2] - v[a + 2];
    const nx = uy * wz - uz * wy, ny = uz * wx - ux * wz, nz = ux * wy - uy * wx;
    const l = Math.hypot(nx, ny, nz);
    const k = l < 1e-12 ? 0 : 1 / l;
    view.setFloat32(o, nx * k, true);
    view.setFloat32(o + 4, ny * k, true);
    view.setFloat32(o + 8, nz * k, true);
    o += 12;
    for (const i of [a, b, c]) {
      view.setFloat32(o, v[i], true);
      view.setFloat32(o + 4, v[i + 1], true);
      view.setFloat32(o + 8, v[i + 2], true);
      o += 12;
    }
    o += 2;
  }
  return out;
}

/** Area and centroid of a face in one integration. */
function faceMass(face: r.Face): { area: number; c: Vec3 } {
  const oc = r.getOC();
  const props = new oc.GProp_GProps();
  try {
    oc.BRepGProp.SurfaceProperties(face.wrapped, props, false, false);
    const centre = props.CentreOfMass();
    const c: Vec3 = [centre.X(), centre.Y(), centre.Z()];
    centre.delete();
    return { area: props.Mass(), c };
  } finally {
    props.delete();
  }
}

function analyze(shape: Solid): PartGeometry {
  const topo = topoOf(shape);
  const masses = topo.faces.map(faceMass);
  const mesh = meshOf(shape, topo, (i) => masses[i].area, MESH);
  const faceMetas: FaceMeta[] = topo.infos.map((f, i) => ({
    type: f.type,
    n: f.n,
    c: masses[i].c,
    area: masses[i].area,
    edges: topo.faceEdges[i],
    min: f.min,
    max: f.max,
  }));
  const b = bounds(shape);
  return {
    vertices: mesh.vertices,
    normals: mesh.normals,
    triangles: mesh.triangles,
    faceGroups: mesh.faceGroups,
    lines: mesh.lines,
    edgeGroups: mesh.edgeGroups,
    faces: faceMetas,
    edges: topo.metas,
    min: b.min,
    max: b.max,
    volume: r.measureVolume(shape),
    area: r.measureArea(shape),
  };
}

interface Cached {
  shape: Solid | null;
  status: StepStatus;
  /** Filled in the first time a build needs to know which step made which face. */
  sigs?: FaceSig[];
  owner?: number[];
}

/** Enough built steps for undo, redo and a few edits to come back instantly; each one holds kernel memory. */
const CACHE_MAX = 120;

export class KernelCore implements Kernel {
  private cache = new Map<string, Cached>();
  private lastKey = "";
  private lastGeometry: PartGeometry | null = null;

  /** Drop the oldest entries, and free a solid once no entry holds it (a failed step shares the one before it). */
  private evict(max: number): void {
    while (this.cache.size > max) {
      const [oldKey, old] = this.cache.entries().next().value as [string, Cached];
      this.cache.delete(oldKey);
      const s = old.shape;
      if (!s) continue;
      let used = false;
      for (const c of this.cache.values()) {
        if (c.shape === s) {
          used = true;
          break;
        }
      }
      if (used) continue;
      dropTopo(s);
      s.delete();
    }
  }

  /** How many built steps are held, for the memory test. */
  get cached(): number {
    return this.cache.size;
  }

  private solve(features: Feature[], owners = false): { shape: Solid | null; steps: StepStatus[]; key: string; owner: number[] | null } {
    const byId = new Map(features.map((f) => [f.id, f]));
    let shape: Solid | null = null;
    let key = "";
    let prev: Cached | null = null;
    const steps: StepStatus[] = [];
    features.forEach((f, i) => {
      // A pattern depends on the step it copies, so that step is part of its identity.
      const dep = f.kind === "pattern" || f.kind === "cpattern" ? JSON.stringify(byId.get(f.src) ?? null) : "";
      key += `|${JSON.stringify(f)}${dep}`;
      let hit = this.cache.get(key);
      if (hit) {
        // Most recently used last, so the oldest entry is the one to let go.
        this.cache.delete(key);
        this.cache.set(key, hit);
      } else {
        try {
          const out = applyFeature(shape, f, byId);
          try {
            if (shape && out.shape !== shape) checkCut(shape, out.shape, f);
          } catch (e) {
            out.shape.delete();
            throw e;
          }
          hit = { shape: out.shape, status: { id: f.id, ok: true, count: out.count } };
        } catch (e) {
          hit = { shape, status: { id: f.id, ok: false, error: explain(e, f) } };
        }
        this.cache.set(key, hit);
        this.evict(Math.max(CACHE_MAX, features.length * 2));
      }
      if (owners && hit.shape && !hit.owner) {
        if (prev?.shape === hit.shape && prev.owner) {
          // The step failed and left the part as it was.
          hit.sigs = prev.sigs;
          hit.owner = prev.owner;
        } else {
          hit.sigs = faceSigs(hit.shape);
          // A turn moves every face but makes none: each keeps its maker. The copy keeps the faces in order.
          const turned = f.kind === "rotate" && hit.status.ok && prev?.owner && prev.owner.length === hit.sigs.length;
          hit.owner = turned ? [...prev!.owner!] : inheritOwners(prev?.sigs && prev.owner ? { sigs: prev.sigs, owner: prev.owner } : null, hit.sigs, i);
        }
      }
      shape = hit.shape;
      prev = hit;
      steps.push(hit.status);
    });
    return { shape, steps, key, owner: (prev as Cached | null)?.owner ?? null };
  }

  async build(features: Feature[]): Promise<BuildResult> {
    const t0 = performance.now();
    const { shape, steps, key, owner } = this.solve(features, true);
    if (key !== this.lastKey || !this.lastGeometry) {
      try {
        this.lastGeometry = shape ? analyze(shape) : null;
      } catch {
        // A solid the kernel cannot measure is no part: the last step that worked is the one to blame.
        const last = [...steps].reverse().find((s) => s.ok);
        const failed = steps.map((s) => (s === last ? { id: s.id, ok: false, error: "That step could not be built. Try a smaller size." } : s));
        return { geometry: null, steps: failed, ms: performance.now() - t0 };
      }
      if (this.lastGeometry && owner) this.lastGeometry.faceStep = owner;
      this.lastKey = key;
    }
    return { geometry: this.lastGeometry, steps, ms: performance.now() - t0 };
  }

  async wall(features: Feature[]): Promise<WallReport | null> {
    const { shape } = this.solve(features);
    if (!shape) return null;
    const topo = topoOf(shape);
    const m = meshOf(shape, topo, (i) => faceMass(topo.faces[i]).area, COARSE);
    const hit = thinnestSection(m.vertices, m.triangles);
    if (!hit) return null;
    return { min: hit.min, from: hit.from, to: hit.to, at: mul(add(hit.from, hit.to), 0.5) };
  }

  async exportFile(features: Feature[], format: ExportFormat): Promise<Uint8Array> {
    const { shape } = this.solve(features);
    if (!shape) throw new Error("There is no part to export.");
    try {
      return await this.write(shape, format);
    } catch (e) {
      if (e instanceof StepError || e instanceof ProfileError) throw new Error(e.message);
      throw new Error(`The ${format.toUpperCase()} file could not be written for this part.`);
    }
  }

  private async write(shape: Solid, format: ExportFormat): Promise<Uint8Array> {
    if (format === "stl") {
      // A plate full of holes takes the kernel's own STL writer many seconds, all of it in two faces.
      const T = (globalThis as any).__perf as ((k: string, ms: number) => void) | undefined;
      let t0 = performance.now();
      const topo = topoOf(shape);
      T?.("topo", performance.now() - t0);
      t0 = performance.now();
      if (crowdedFaces(topo).length) {
        T?.("crowded", performance.now() - t0);
        t0 = performance.now();
        const areas = (i: number) => faceMass(topo.faces[i]).area;
        T?.("areas", performance.now() - t0);
        t0 = performance.now();
        const m = meshOf(shape, topo, areas, FINE);
        T?.("mesh", performance.now() - t0);
        t0 = performance.now();
        const out = stlBytes(m);
        T?.("stlBytes", performance.now() - t0);
        if (m.mixed) return out;
      }
      return new Uint8Array(await shape.blobSTL({ binary: true, tolerance: FINE.tolerance, angularTolerance: FINE.angularTolerance }).arrayBuffer());
    }
    if (format === "step") return new Uint8Array(await shape.blobSTEP().arrayBuffer());
    return new TextEncoder().encode(toDXF(shape));
  }
}

export { cross };
