// The session: one part, its feature list and history, and the meaning of
// every Command. It decides what "this", "here" and "these" refer to from the
// pointer context, turns the command into feature-list changes, and asks the
// kernel to rebuild. A change that breaks the part is rejected, not kept.

import { cap, describeFeature, holeLabel, massText, materialName, mm, partName } from "./describe";
import { add, cross, dist, dot, edgeInClass, faceAxes, mul, relOf, sub } from "./geom";
import { num } from "./numbers";
import type { SavedState, SessionApi } from "./protocol";
import { BUILD_LIMIT_S, KERNEL_TIMEOUT } from "./protocol";
import { counterbore, countersink, findKit, findMaterial, holeDiameter, KITS, MATERIALS, metricSpec, MOTOR_MOUNTS } from "./standards";
import type {
  Anchor, BaseDim, Command, EdgeClass, EdgeSel, EdgeTarget, ExecResult, ExportedFile, FaceMeta, FaceRef, FaceTarget, Feature,
  FeatureKind, FeatureTarget, GlanceBlock, HoleFeature, Kernel, OnIds, PartGeometry, PatternFeature, PocketFeature, PointerContext, ScriptFeature, SlotFeature, StepStatus, UiEffect, Vec3, Where,
} from "./types";
import { NO_POINTER } from "./types";

/** A problem the person can fix by saying something different. */
class Oops extends Error {}

const BASE: FeatureKind[] = ["plate", "lbracket", "disc"];
/** A script step whose body the kernel places and copies: an object that can be moved, turned and repeated. */
const isObject = (f: Feature | undefined): f is ScriptFeature => f?.kind === "script" && (f.mode === "add" || f.mode === "cut");
const REPLACE_HINT = (n: number) => `Step ${n} is a script that returns the whole part, so it cannot be moved, turned or repeated on its own. Rewrite it as an object: run_script with step ${n}, mode "add" and code that returns only the new body.`;
const CUTTABLE: FeatureKind[] = ["hole", "slot", "pocket"];
const FACE_DIR: Record<Exclude<FaceTarget, "pointer">, Vec3> = {
  top: [0, 0, 1], bottom: [0, 0, -1], front: [0, -1, 0], back: [0, 1, 0], left: [-1, 0, 0], right: [1, 0, 0],
};
const START_HINT = 'Start a part first. Say "start a plate, 96 by 64, 3 thick".';

const round = (n: number, step = 0.01) => Math.round(n / step) * step;
const header = (trailing: string, icon = "sparkle"): GlanceBlock => ({ type: "header", icon, title: "Spoken Parts", trailing: cap(trailing, 40) });
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const ORDINAL = ["first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth"];
const KIND_NAME: Record<FeatureKind, string> = {
  plate: "plate", lbracket: "bracket", disc: "disc", extrude: "extrude", hole: "hole", slot: "slot", pocket: "pocket",
  pattern: "pattern", cpattern: "pattern", fillet: "fillet", chamfer: "chamfer", grid: "hole grid", script: "script", rotate: "rotation",
};
/** The longest script a step may hold, in characters. */
const SCRIPT_MAX = 20000;
/** Most faces and edges a scene summary lists; the rest are counted, not listed. */
const SCENE_FACES = 60;
const SCENE_EDGES = 80;
const EDGE_CLASSES: EdgeClass[] = ["outline", "vertical", "top", "bottom", "holes"];
const r2 = (v: number) => Math.round(v * 100) / 100;
const v2 = (v: Vec3): Vec3 => [r2(v[0]), r2(v[1]), r2(v[2])];
const SIDES: [string, Vec3][] = [["top", [0, 0, 1]], ["bottom", [0, 0, -1]], ["front", [0, -1, 0]], ["back", [0, 1, 0]], ["left", [-1, 0, 0]], ["right", [1, 0, 0]]];
/** "top" for a face whose normal points straight up, and so on; null for a slanted or curved one. */
const sideOf = (n: Vec3): string | null => SIDES.find(([, d]) => dot(d, n) > 0.999)?.[0] ?? null;
/** Edits that change the thing a pattern copies, not the pattern: its size, not its spacing. */
const SIZE_PARAMS = new Set(["diameter", "depth", "size", "length", "width", "height", "radius", "angle", "inset"]);

export class Session implements SessionApi {
  features: Feature[] = [];
  steps: StepStatus[] = [];
  geometry: PartGeometry | null = null;
  material = "aluminium";
  kit = "gobilda";
  buildMs = 0;
  onChange: (() => void) | null = null;

  private edgeFacesOf: { g: PartGeometry; map: number[][] } | null = null;
  private undoStack: Feature[][] = [];
  private redoStack: Feature[][] = [];
  private seq = 0;
  /** The hole a sentence with no size means: the newest one still on the part, else M4. */
  private recentHole(): { dia: number; spec?: string } {
    const h = [...this.features].reverse().find((f): f is HoleFeature => f.kind === "hole" && !f.tag);
    return h ? { dia: h.dia, spec: h.spec } : { dia: 4.5, spec: "M4" };
  }

  constructor(private kernel: Kernel) {}

  get canUndo(): boolean {
    return this.undoStack.length > 0;
  }
  get canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  save(): SavedState {
    return { version: 1, features: this.features, material: this.material, kit: this.kit };
  }

  async load(state: SavedState): Promise<void> {
    if (!state || state.version !== 1 || !Array.isArray(state.features)) return;
    if (findMaterial(state.material)) this.material = state.material;
    if (findKit(state.kit)) this.kit = state.kit;
    // A saved part from an older build or a hand-edited file: keep only steps this build knows.
    const known = new Set<string>(Object.keys(KIND_NAME));
    const features = state.features.filter((f): f is Feature => !!f && typeof f === "object" && typeof f.id === "string" && known.has(f.kind));
    for (const f of features) this.seq = Math.max(this.seq, Number(/\d+/.exec(f.id)?.[0] ?? 0));
    const res = await this.kernel.build(features);
    this.undoStack = [];
    this.redoStack = [];
    this.adopt(features, res.steps, res.geometry, res.ms);
  }

  async run(commands: Command[], ptr: PointerContext = NO_POINTER): Promise<ExecResult[]> {
    const out: ExecResult[] = [];
    for (const c of commands) {
      const r = await this.exec(c, ptr);
      out.push(r);
      if (!r.ok) break;
      // After a step changes the part, face and edge numbers under the pointer are stale.
      if (r.changed) ptr = NO_POINTER;
    }
    return out;
  }

  async exec(cmd: Command, ptr: PointerContext = NO_POINTER): Promise<ExecResult> {
    try {
      checkNumbers(cmd);
      const aim = "aim" in cmd ? cmd.aim : undefined;
      return await this.dispatch(cmd, aim ? this.aimed(aim) : (ptr ?? NO_POINTER));
    } catch (e) {
      if (e instanceof Oops) return { ok: false, type: cmd.type, say: e.message, changed: false };
      const message = e instanceof Error ? e.message : String(e);
      if (message === KERNEL_TIMEOUT) {
        // A script is the usual way to run past the limit, and the agent that wrote it can make it faster.
        const say =
          cmd.type === "script"
            ? `The script took more than ${BUILD_LIMIT_S} seconds, so it was stopped and nothing changed. Do not fuse one piece at a time in a loop: push the pieces into an array and return fuseAll(pieces) (cutAll(body, cutters) to cut), or make one piece as an object and repeat it with pattern_feature. Fewer, simpler pieces help too.`
            : KERNEL_TIMEOUT;
        return { ok: false, type: cmd.type, say, changed: false };
      }
      // Program or kernel text is never read to a person, but the agent gets it, to work out what to do.
      return { ok: false, type: cmd.type, say: "That did not work, and nothing changed. Try a smaller size or say it another way.", changed: false, data: { error: message.slice(0, 300) } };
    }
  }

  // ---------------------------------------------------------------- plumbing

  private id(): string {
    this.seq += 1;
    return `f${this.seq}`;
  }

  private adopt(features: Feature[], steps: StepStatus[], geometry: PartGeometry | null, ms: number) {
    this.features = features;
    this.steps = steps;
    this.geometry = geometry;
    this.buildMs = ms;
    this.onChange?.();
  }

  private need(): PartGeometry {
    if (!this.geometry) throw new Oops(START_HINT);
    return this.geometry;
  }

  /** A pointer made of face and edge numbers from a scene summary, standing in for the mouse. */
  private aimed(on: OnIds): PointerContext {
    const g = this.need();
    const again = "Face and edge numbers change whenever the part changes: ask for the part again.";
    if (on.face !== undefined && !(Number.isInteger(on.face) && on.face >= 0 && on.face < g.faces.length)) throw new Oops(`There is no face ${on.face}. ${again}`);
    for (const e of on.edges ?? []) {
      if (!(Number.isInteger(e) && e >= 0 && e < g.edges.length)) throw new Oops(`There is no edge ${e}. ${again}`);
    }
    const face = on.face === undefined ? null : g.faces[on.face];
    return {
      hover: face && on.face !== undefined ? { kind: "face", face: on.face, point: this.faceCentre(face) } : null,
      selection: { faces: [], edges: [...(on.edges ?? [])] },
    };
  }

  /** Rebuild with `next`; keep it only if nothing that worked before is now broken. */
  private async commit(type: Command["type"], next: Feature[], say: (steps: StepStatus[], g: PartGeometry | null) => string, extra: Partial<ExecResult> = {}): Promise<ExecResult> {
    const before = new Map(this.steps.map((s) => [s.id, s.ok]));
    const res = await this.kernel.build(next);
    const bad = res.steps.find((s) => !s.ok && before.get(s.id) !== false);
    if (bad) {
      const i = next.findIndex((f) => f.id === bad.id);
      const fresh = !before.has(bad.id);
      throw new Oops(fresh ? (bad.error ?? "That does not work on this part.") : `That would break step ${i + 1}, ${describeFeature(next[i]).title}. ${bad.error ?? ""}`.trim());
    }
    this.undoStack.push(this.features);
    if (this.undoStack.length > 300) this.undoStack.shift();
    this.redoStack = [];
    this.adopt(next, res.steps, res.geometry, res.ms);
    return { ok: true, type, say: say(res.steps, res.geometry), changed: true, ...extra };
  }

  private statusOf(steps: StepStatus[], id: string): StepStatus | undefined {
    return steps.find((s) => s.id === id);
  }

  private base(): Feature | undefined {
    const b = this.features[0];
    return b && BASE.includes(b.kind) ? b : undefined;
  }

  // ---------------------------------------------------------------- pointer

  /**
   * The face a side's name means: the largest flat face facing that way, the
   * one farthest out when two are about the same size. So "the top" of an
   * L-bracket is its base leg, not the 3 mm end of the upright.
   */
  private faceByDirection(dir: Vec3): number {
    const g = this.need();
    let best = -1;
    g.faces.forEach((f, i) => {
      if (f.type !== "plane" || dot(f.n, dir) < 0.98) return;
      const b = best >= 0 ? g.faces[best] : null;
      if (!b || f.area > b.area * 1.02 || (f.area > b.area * 0.98 && dot(f.c, dir) > dot(b.c, dir))) best = i;
    });
    if (best < 0) throw new Oops("There is no flat face on that side.");
    return best;
  }

  /** The face "the part" means when nothing says otherwise: the largest flat face facing up, a plate's top. */
  private mainFace(): number {
    const g = this.need();
    if (g.faces.some((f) => f.type === "plane" && f.n[2] > 0.98)) return this.faceByDirection(FACE_DIR.top);
    let best = -1;
    g.faces.forEach((f, i) => {
      if (f.type === "plane" && (best < 0 || f.area > g.faces[best].area)) best = i;
    });
    if (best < 0) throw new Oops("This part has no flat face for that.");
    return best;
  }

  /** A face big enough that pointing at it is a choice, not a cursor resting on the 3 mm side of a plate. */
  private meaningful(i: number): boolean {
    const g = this.need();
    const f = g.faces[i];
    if (!f || f.type !== "plane") return false;
    const main = g.faces[this.mainFace()];
    const fr = this.frame(f);
    return i === this.mainFace() || (Math.min(fr.uMax - fr.uMin, fr.vMax - fr.vMin) >= 10 && f.area >= 0.2 * main.area);
  }

  /** The largest flat face beside face or edge `i` (sharing an edge with it). */
  private flatBeside(kind: "face" | "edge", i: number): number {
    const g = this.need();
    const borders = this.edgeFaces(g);
    const edges = kind === "edge" ? [i] : (g.faces[i]?.edges ?? []);
    let best = -1;
    for (const e of edges) {
      for (const f of borders[e] ?? []) {
        if (f === i && kind === "face") continue;
        if (g.faces[f].type === "plane" && (best < 0 || g.faces[f].area > g.faces[best].area)) best = f;
      }
    }
    return best;
  }

  /**
   * The flat face under the cursor, and the point on it. A cursor on an edge or
   * a hole wall counts as the flat face beside it (the viewport says which,
   * when it knows); a cursor just off the part counts as the face it is beside.
   * -1 when nothing like that is under the cursor.
   */
  private hoveredFlat(ptr: PointerContext): { index: number; point: Vec3; exact: boolean; from: "face" | "edge" | "wall" | "near" } | null {
    const g = this.need();
    const h = ptr.hover;
    if (h?.kind === "face") {
      const f = g.faces[h.face];
      if (!f) return null;
      if (f.type === "plane") return { index: h.face, point: h.point, exact: true, from: "face" };
      const beside = this.flatBeside("face", h.face);
      return beside >= 0 ? { index: beside, point: this.onPlane(g.faces[beside], h.point), exact: false, from: "wall" } : null;
    }
    if (h?.kind === "edge") {
      if (h.face !== undefined && g.faces[h.face]?.type === "plane") return { index: h.face, point: h.facePoint ?? h.point, exact: !!h.facePoint, from: "edge" };
      const beside = this.flatBeside("edge", h.edge);
      return beside >= 0 ? { index: beside, point: h.point, exact: false, from: "edge" } : null;
    }
    if (ptr.near && g.faces[ptr.near.face]?.type === "plane") return { index: ptr.near.face, point: this.onPlane(g.faces[ptr.near.face], ptr.near.point), exact: false, from: "near" };
    return null;
  }

  private onPlane(f: FaceMeta, p: Vec3): Vec3 {
    return add(p, mul(f.n, dot(sub(f.c, p), f.n)));
  }

  /**
   * The planar face a command means, and the point on it. "This" is the face
   * under the cursor now; a selected face wins only when the sentence said
   * "these" or nothing is under the cursor. An edge under the cursor with no
   * face known beside it is not guessed at: the person is asked to point.
   */
  private pickFace(target: FaceTarget, ptr: PointerContext, these = false): { index: number; face: FaceMeta; point: Vec3; assumed: boolean } {
    const g = this.need();
    let index = -1;
    let point: Vec3 | null = null;
    let assumed = false;
    if (target === "pointer") {
      const lastSelected = ptr.selection.faces[ptr.selection.faces.length - 1];
      const hovered = this.hoveredFlat(ptr);
      if (these && lastSelected !== undefined) index = lastSelected;
      else if (hovered && (hovered.from === "face" || hovered.exact)) {
        index = hovered.index;
        point = hovered.point;
      } else if (lastSelected !== undefined) index = lastSelected;
      else if (ptr.hover?.kind === "face") {
        throw new Oops("That is a round face. Point at a flat face, then say it again.");
      } else if (ptr.hover?.kind === "edge") {
        throw new Oops("You are pointing at an edge. Point at the face itself, then say it again.");
      } else if (hovered) {
        index = hovered.index;
        point = hovered.point;
      } else {
        index = this.mainFace();
        assumed = true;
      }
    } else index = this.faceByDirection(FACE_DIR[target]);
    const face = g.faces[index];
    if (!face) throw new Oops("Point at a face first.");
    if (face.type !== "plane") throw new Oops("That works on flat faces. Point at a flat face.");
    return { index, face, point: point ?? this.faceCentre(face), assumed };
  }

  /**
   * The face a placement by rule means: "in the centre", "in the corners", a
   * kit grid, a motor mount. A named face, else the face pointed at if it is a
   * real choice, else the plate's top. A cursor resting on a hole wall or a
   * thin side face does not move the work there.
   */
  private placeFace(named: FaceTarget | undefined, ptr: PointerContext): { index: number; face: FaceMeta; point: Vec3 } {
    const g = this.need();
    if (named && named !== "pointer") return this.pickFace(named, ptr);
    const hovered = this.hoveredFlat(ptr);
    const lastSelected = ptr.selection.faces[ptr.selection.faces.length - 1];
    const choice = hovered && this.meaningful(hovered.index) ? hovered.index : lastSelected !== undefined && this.meaningful(lastSelected) ? lastSelected : this.mainFace();
    const face = g.faces[choice];
    return { index: choice, face, point: hovered?.index === choice ? hovered.point : this.faceCentre(face) };
  }

  private faceCentre(f: FaceMeta): Vec3 {
    const mid = mul(add(f.min, f.max), 0.5);
    return add(mid, mul(f.n, dot(sub(f.c, mid), f.n)));
  }

  private faceRef(f: FaceMeta, point: Vec3): FaceRef {
    const g = this.need();
    return { p: point, n: f.n, rel: relOf(point, g.min, g.max) };
  }

  /**
   * Where a hole, slot, pocket or mount goes. `size` is the new feature's
   * width: a point taken from an edge or a hole wall is moved onto the flat
   * face beside it, far enough in that the new feature clears the edge.
   */
  private anchor(where: Where, ptr: PointerContext, what: string, named?: FaceTarget, size = 0): { anchor: Anchor; face: FaceMeta } {
    const g = this.need();
    let out: { anchor: Anchor; face: FaceMeta };
    if (where.at === "pointer") {
      if (named && named !== "pointer") {
        // A face by name: the pointed spot if the mouse is on that face, its centre otherwise.
        const { index, face } = this.pickFace(named, ptr);
        const on = ptr.hover?.kind === "face" && ptr.hover.face === index;
        out = { anchor: { p: on ? ptr.hover!.point : this.faceCentre(face), n: face.n }, face };
      } else {
        const hit = this.hoveredFlat(ptr);
        if (!hit) throw new Oops(`Point at the spot on the part, then say "${what} here".`);
        const face = g.faces[hit.index];
        const p = hit.exact ? hit.point : this.inward(hit.index, hit.point, size / 2 + 1, ptr);
        out = { anchor: { p, n: face.n }, face };
      }
    } else if (where.at === "xy") {
      out = this.dropOnto(where.x, where.y, named === "bottom" ? FACE_DIR.bottom : FACE_DIR.top);
    } else if (where.at === "center") {
      const { face } = this.placeFace(named, ptr);
      out = { anchor: { p: this.faceCentre(face), n: face.n }, face };
    } else throw new Oops(`Say where: "${what} here" while pointing, or "in the centre".`);
    const fr = this.frame(out.face);
    const room = Math.min(fr.uMax - fr.uMin, fr.vMax - fr.vMin);
    if (size > 0 && room < size + 1) {
      throw new Oops(`That face is only ${mm(room)} across, too small for a ${mm(size)} ${what}. Point at the top face.`);
    }
    return out;
  }

  /**
   * A point beside an edge or a hole rim, moved onto the face far enough to
   * clear it: away from the hole for a rim, toward the middle of the face for
   * a straight edge.
   */
  private inward(faceIndex: number, p: Vec3, clear: number, ptr: PointerContext): Vec3 {
    const g = this.need();
    const face = g.faces[faceIndex];
    const at = this.onPlane(face, p);
    const h = ptr.hover;
    const edge = h?.kind === "edge" ? g.edges[h.edge] : null;
    const wall = h?.kind === "face" ? g.faces[h.face] : null;
    let round = edge?.type === "circle" && edge.center ? { c: edge.center, r: edge.r ?? 0 } : null;
    if (!round && wall && wall.type !== "plane") {
      const rim = wall.edges.map((i) => g.edges[i]).find((e) => e?.type === "circle" && e.center);
      if (rim?.center) round = { c: rim.center, r: rim.r ?? 0 };
    }
    if (round) {
      const c = this.onPlane(face, round.c);
      const away = sub(at, c);
      const d = Math.hypot(...away);
      const dir: Vec3 = d > 1e-6 ? mul(away, 1 / d) : faceAxes(face.n).u;
      return add(c, mul(dir, round.r + clear));
    }
    const centre = this.faceCentre(face);
    if (edge?.type === "line") {
      // Straight in from the edge, square to it.
      const w = cross(face.n, edge.dir);
      const sign = dot(sub(centre, at), w) >= 0 ? 1 : -1;
      return add(at, mul(w, sign * clear));
    }
    // A point just off the part: step toward the middle of the face.
    const toward = sub(centre, at);
    const d = Math.hypot(...toward);
    return d > clear ? add(at, mul(toward, clear / d)) : centre;
  }

  /** A point given by X and Y, dropped onto the highest face facing that way that holds it. */
  private dropOnto(x: number, y: number, dir: Vec3): { anchor: Anchor; face: FaceMeta } {
    const g = this.need();
    let best: FaceMeta | null = null;
    for (const f of g.faces) {
      if (f.type !== "plane" || dot(f.n, dir) < 0.98) continue;
      if (x < f.min[0] - 1e-3 || x > f.max[0] + 1e-3 || y < f.min[1] - 1e-3 || y > f.max[1] + 1e-3) continue;
      if (!best || dot(f.c, dir) > dot(best.c, dir)) best = f;
    }
    best ??= g.faces[this.faceByDirection(dir)];
    return { anchor: { p: [x, y, best.c[2]], n: best.n }, face: best };
  }

  /** How much material there is under a point on a face, straight down its normal to the face opposite. */
  private thicknessUnder(a: Anchor): number {
    const g = this.need();
    let best = Infinity;
    for (const f of g.faces) {
      if (f.type !== "plane" || dot(f.n, a.n) > -0.98) continue;
      const d = dot(sub(a.p, f.c), a.n);
      if (d <= 1e-6) continue;
      const q = sub(a.p, mul(a.n, d));
      if ([0, 1, 2].some((i) => q[i] < f.min[i] - 1e-3 || q[i] > f.max[i] + 1e-3)) continue;
      best = Math.min(best, d);
    }
    return best;
  }

  /** The planar face that holds a point (used to find a pattern's home face). */
  private faceAt(a: Anchor): FaceMeta | null {
    const g = this.need();
    let best: FaceMeta | null = null;
    let bestD = Infinity;
    for (const f of g.faces) {
      if (f.type !== "plane" || dot(f.n, a.n) < 0.98) continue;
      // The anchor may have been made before an earlier step moved this face: compare along the face, then by height.
      const q = this.onPlane(f, a.p);
      const d = Math.hypot(...[0, 1, 2].map((i) => Math.max(f.min[i] - q[i], 0, q[i] - f.max[i]))) * 1000 + Math.abs(dot(sub(a.p, f.c), f.n));
      if (d < bestD) {
        best = f;
        bestD = d;
      }
    }
    return best;
  }

  /** The edges "these" or "this" means. A sentence that said "this" takes the edge or face under the cursor first. */
  private pointerEdges(ptr: PointerContext, these = true): number[] {
    const g = this.need();
    const set = new Set<number>();
    const hovered = () => {
      if (ptr.hover?.kind === "edge") set.add(ptr.hover.edge);
      else if (ptr.hover) for (const e of g.faces[ptr.hover.face]?.edges ?? []) set.add(e);
    };
    if (!these) hovered();
    if (!set.size) {
      for (const e of ptr.selection.edges) set.add(e);
      for (const f of ptr.selection.faces) for (const e of g.faces[f]?.edges ?? []) set.add(e);
    }
    if (!set.size && ptr.hover) {
      if (ptr.hover.kind === "edge") set.add(ptr.hover.edge);
      else for (const e of g.faces[ptr.hover.face]?.edges ?? []) set.add(e);
    }
    const real = [...set].filter((i) => g.edges[i] && !g.edges[i].seam);
    if (!real.length) throw new Oops("Point at an edge or a face, or click a few edges, then say it again.");
    return real;
  }

  private classEdges(cls: EdgeClass): number[] {
    const g = this.need();
    return g.edges.map((e, i) => (edgeInClass(e, cls, g.min, g.max) ? i : -1)).filter((i) => i >= 0);
  }

  /** The edges a fillet or chamfer means, as indices into the part's edges. */
  private pickedEdges(target: EdgeTarget, ptr: PointerContext, these: boolean): number[] {
    if (target === "pointer") return this.pointerEdges(ptr, these);
    const edges = this.classEdges(target);
    if (!edges.length) {
      if (target === "vertical" || target === "outline") throw new Oops(this.base()?.kind === "disc" ? "A disc has no corners. Say fillet the top edges instead." : "This part has no outer corners left to round.");
      throw new Oops("There are no edges like that on this part.");
    }
    return edges;
  }

  /** How a set of edges is stored: as a named group when it is exactly one, so it follows the part through resizes. */
  private selFor(picked: number[], target: EdgeTarget): EdgeSel {
    const g = this.need();
    const set = new Set(picked);
    const groups: EdgeClass[] = target !== "pointer" ? [target] : ["vertical", "outline", "top", "bottom", "all"];
    for (const cls of groups) {
      const all = this.classEdges(cls);
      if (all.length === set.size && all.every((i) => set.has(i))) return { mode: "class", cls };
    }
    return { mode: "refs", refs: picked.map((i) => ({ p: g.edges[i].mid, d: g.edges[i].dir, rel: relOf(g.edges[i].mid, g.min, g.max) })) };
  }

  /**
   * The largest fillet or chamfer each edge can take, from the faces beside it:
   * an edge along a 3 mm side face takes under 3, and under half that when the
   * edge on the far side of that face is rounded too. A quick estimate, so a
   * size that cannot fit is answered at once instead of after a failed build.
   */
  private fitLimits(picked: number[]): number[] {
    const g = this.need();
    const borders = this.edgeFaces(g);
    const chosen = new Set(picked);
    const spanAlong = (f: FaceMeta, w: Vec3) => [0, 1, 2].reduce((s, i) => s + Math.abs(w[i]) * (f.max[i] - f.min[i]), 0);
    return picked.map((ei) => {
      const e = g.edges[ei];
      let limit = Infinity;
      for (const fi of borders[ei] ?? []) {
        const f = g.faces[fi];
        let span: number | null = null;
        let shared = false;
        if (e.type === "line" && f.type === "plane") {
          const across = spanAlong(f, cross(f.n, e.dir));
          span = across;
          shared = f.edges.some((k) => k !== ei && chosen.has(k) && g.edges[k]?.type === "line" && Math.abs(dot(g.edges[k].dir, e.dir)) > 0.99 && dist(g.edges[k].mid, e.mid) > across * 0.9);
        } else if (e.type === "circle" && f.type === "cylinder") {
          const flat = (borders[ei] ?? []).find((k) => k !== fi && g.faces[k].type === "plane");
          if (flat === undefined) continue;
          span = spanAlong(f, g.faces[flat].n);
          shared = f.edges.some((k) => k !== ei && chosen.has(k) && g.edges[k]?.type === "circle");
        }
        if (span !== null && span > 1e-6) limit = Math.min(limit, shared ? span / 2 : span);
      }
      return limit;
    });
  }

  // ---------------------------------------------------------------- targets

  /** For each edge, the faces it borders. */
  private edgeFaces(g: PartGeometry): number[][] {
    if (this.edgeFacesOf?.g !== g) {
      const map: number[][] = g.edges.map(() => []);
      g.faces.forEach((f, i) => {
        for (const e of f.edges) map[e]?.push(i);
      });
      this.edgeFacesOf = { g, map };
    }
    return this.edgeFacesOf.map;
  }

  private isKind(f: Feature, kind: FeatureKind): boolean {
    if (f.kind === kind) return true;
    if (kind === "pattern" || kind === "cpattern") return f.kind === "pattern" || f.kind === "cpattern";
    // A copy made by a pattern is still "this hole" to the person pointing at it, and so is a kit hole.
    if (f.kind === "pattern" || f.kind === "cpattern") return this.features.find((x) => x.id === f.src)?.kind === kind;
    return kind === "hole" && f.kind === "grid";
  }

  /**
   * The steps "this" points at: whichever made the selected or hovered faces. An
   * edge belongs to the newest step among the faces it borders (the rim of a hole
   * is the hole's, not the plate's). With a noun ("this hole") and the mouse
   * beside the hole instead of on it, the nearest step of that kind is meant.
   */
  private pointedSteps(ptr: PointerContext, kind?: FeatureKind, these = false): Feature[] {
    const g = this.geometry;
    const owner = g?.faceStep;
    if (!g || !owner) return [];
    // "This" is what is under the mouse now; the selection counts for "these", or when nothing is under the mouse.
    const useHover = !!ptr.hover && !these;
    const faces = useHover ? [] : [...ptr.selection.faces];
    const edges = useHover ? [] : [...ptr.selection.edges];
    if (!faces.length && !edges.length && ptr.hover) (ptr.hover.kind === "face" ? faces : edges).push(ptr.hover.kind === "face" ? ptr.hover.face : ptr.hover.edge);
    const steps = new Set<number>();
    for (const f of faces) if (owner[f] !== undefined) steps.add(owner[f]);
    if (edges.length) {
      const borders = this.edgeFaces(g);
      for (const e of edges) {
        const own = (borders[e] ?? []).map((f) => owner[f]).filter((x) => x !== undefined);
        if (own.length) steps.add(Math.max(...own));
      }
    }
    const found = [...steps].sort((a, b) => a - b).map((i) => this.features[i]).filter((f): f is Feature => !!f);
    if (!kind) return found;
    const right = found.filter((f) => this.isKind(f, kind));
    if (right.length || !ptr.hover) return right;
    const at = ptr.hover.point;
    let best = -1;
    let bestD = Infinity;
    g.faces.forEach((f, i) => {
      const made = this.features[owner[i]];
      if (!made || !this.isKind(made, kind)) return;
      const d = Math.hypot(...[0, 1, 2].map((k) => Math.max(f.min[k] - at[k], 0, at[k] - f.max[k])));
      if (d < bestD) {
        best = owner[i];
        bestD = d;
      }
    });
    return best >= 0 ? [this.features[best]] : [];
  }

  private targets(t: FeatureTarget, ptr: PointerContext = NO_POINTER): Feature[] {
    if (t.by === "pointer") {
      const pointed = this.pointedSteps(ptr, t.kind, !!t.all);
      if (pointed.length) return pointed;
      // Nothing under the mouse: "this hole" is the newest hole, a bare "this" the last step.
      return this.targets(t.kind ? { by: "kind", kind: t.kind, all: t.all } : { by: "last" });
    }
    if (t.by === "step") {
      const f = this.features[t.step - 1];
      if (!f) throw new Oops(`There is no step ${t.step}. The part has ${plural(this.features.length, "step")}.`);
      return [f];
    }
    if (t.by === "last") {
      const f = this.features[this.features.length - 1];
      if (!f) throw new Oops(START_HINT);
      return [f];
    }
    const kinds: FeatureKind[] = t.kind === "pattern" ? ["pattern", "cpattern"] : t.kind === "pocket" ? ["pocket"] : [t.kind];
    let all = this.features.filter((f) => kinds.includes(f.kind));
    // "The bolt circle" is also a ring of holes made in one step.
    if (!all.length && t.kind === "cpattern") all = this.features.filter((f) => f.kind === "hole" && f.layout?.type === "circle");
    const name = KIND_NAME[t.kind];
    if (!all.length) throw new Oops(`There is no ${name} on this part.`);
    if (t.nth !== undefined) {
      const f = all[t.nth - 1];
      if (!f) throw new Oops(`There is no ${ORDINAL[t.nth - 1] ?? `number ${t.nth}`} ${name}. The part has ${plural(all.length, `${name} step`)}.`);
      return [f];
    }
    return t.all ? all : [all[all.length - 1]];
  }

  /** A pattern stands for the step it copies when the command is about that step's own shape. */
  private sourceOf(f: Feature): Feature {
    if (f.kind !== "pattern" && f.kind !== "cpattern") return f;
    return this.features.find((x) => x.id === f.src) ?? f;
  }

  private stepNo(f: Feature): number {
    return this.features.findIndex((x) => x.id === f.id) + 1;
  }

  // ---------------------------------------------------------------- dispatch

  private async dispatch(cmd: Command, ptr: PointerContext): Promise<ExecResult> {
    switch (cmd.type) {
      case "create":
        return this.create(cmd);
      case "extrude": {
        const { face, point, assumed } = this.pickFace(cmd.face, ptr, cmd.these === true);
        if (!cmd.dist) throw new Oops("By how much?");
        const f: Feature = { id: this.id(), kind: "extrude", face: this.faceRef(face, point), dist: cmd.dist };
        const where = assumed ? " on the top face" : "";
        return this.commit("extrude", [...this.features, f], () => (cmd.dist > 0 ? `Extruded ${mm(cmd.dist)}${where}.` : `Cut ${mm(-cmd.dist)} deep${where}.`));
      }
      case "hole":
        return this.hole(cmd, ptr);
      case "slot": {
        const hole = this.recentHole();
        const wid = cmd.wid ?? (cmd.len !== undefined ? Math.min(hole.dia, cmd.len) : hole.dia);
        const len = cmd.len ?? Math.max(20, wid * 3);
        if (len < wid) throw new Oops("A slot is longer than it is wide. Say the length first.");
        const { anchor } = this.anchor(cmd.where.at === "corners" ? { at: "pointer" } : cmd.where, ptr, "slot", cmd.face, wid);
        const f: Feature = { id: this.id(), kind: "slot", at: anchor, len, wid, ang: cmd.ang ?? 0, depth: cmd.depth };
        return this.commit("slot", [...this.features, f], () => `Slot ${mm(len)} by ${mm(wid)}${cmd.depth ? `, ${mm(cmd.depth)} deep` : ""}.`);
      }
      case "pocket": {
        if (!cmd.w || !cmd.h) throw new Oops("How big? Say something like a 20 by 10 pocket.");
        const { anchor } = this.anchor(cmd.where.at === "corners" ? { at: "pointer" } : cmd.where, ptr, "pocket", cmd.face, Math.min(cmd.w, cmd.h));
        const b = this.base();
        const through = cmd.depth === 0;
        const depth = through ? undefined : (cmd.depth ?? round((b && "t" in b ? b.t : 2) / 2));
        const f: Feature = { id: this.id(), kind: "pocket", at: anchor, w: cmd.w, h: cmd.h, r: cmd.r ?? 0, ang: 0, depth };
        return this.commit("pocket", [...this.features, f], () => (depth === undefined ? `Cutout ${mm(cmd.w!)} by ${mm(cmd.h!)}.` : `Pocket ${mm(cmd.w!)} by ${mm(cmd.h!)}, ${mm(depth)} deep.`));
      }
      case "pattern":
        return this.pattern(cmd, ptr);
      case "cpattern":
        return this.circular(cmd, ptr);
      case "fillet":
      case "chamfer":
        return this.blend(cmd, ptr);
      case "kit":
        return this.kitHoles(cmd, ptr);
      case "edit":
        return this.edit(cmd, ptr);
      case "resize":
        return this.resize(cmd.dim, cmd.value, cmd.delta);
      case "delete": {
        const gone = new Set(this.targets(cmd.target, ptr).map((f) => f.id));
        if (this.features[0] && gone.has(this.features[0].id)) {
          throw new Oops(cmd.target.by === "pointer" ? 'That is the part itself. Point at a hole, a fillet or another step, or say "delete the last step".' : 'That is the part itself. Say "start over" to clear it.');
        }
        // Patterns die with the step they copy.
        for (const f of this.features) if ((f.kind === "pattern" || f.kind === "cpattern") && gone.has(f.src)) gone.add(f.id);
        const names = this.features.filter((f) => gone.has(f.id)).map((f) => describeFeature(f).title);
        return this.commit("delete", this.features.filter((f) => !gone.has(f.id)), () => `Removed ${names.join(" and ")}.`);
      }
      case "move":
        return this.move(cmd, ptr);
      case "rotate":
        return this.rotate(cmd, ptr);
      case "mirror":
        return this.mirror(cmd, ptr);
      case "undo":
        return this.undo(Math.max(1, cmd.n ?? 1));
      case "redo":
        return this.redo(Math.max(1, cmd.n ?? 1));
      case "goto": {
        let keep: number;
        if (cmd.before) {
          const kinds: FeatureKind[] = cmd.before === "pattern" ? ["pattern", "cpattern"] : [cmd.before];
          let i = -1;
          this.features.forEach((f, k) => {
            if (kinds.includes(f.kind)) i = k;
          });
          if (i < 0) throw new Oops(`There is no ${cmd.before} to go back before.`);
          keep = i;
        } else keep = cmd.step ?? this.features.length;
        if (keep >= this.features.length) throw new Oops("The part is already there.");
        if (keep < 1) throw new Oops('That would remove the whole part. Say "start over" for that.');
        const dropped = this.features.length - keep;
        const all = this.features;
        const res = await this.commit("goto", this.features.slice(0, keep), () => `Went back ${plural(dropped, "step")}. Say redo to bring ${dropped === 1 ? "it" : "them"} back.`);
        // Going back is a move through history, not a new change: redo brings the dropped steps back in one go.
        this.redoStack = [all];
        return res;
      }
      case "reset":
        if (!this.features.length) throw new Oops("There is nothing to clear.");
        return this.commit("reset", [], () => "Cleared. Say undo to bring it back.");
      case "view":
        return this.ui(cmd.type, { ui: "view", view: cmd.view }, { top: "Top view.", bottom: "Bottom view.", front: "Front view.", back: "Back view.", left: "Left view.", right: "Right view.", iso: "Isometric view.", flip: "Flipped.", fit: "Fitted to the screen." }[cmd.view]);
      case "display": {
        if (cmd.mode === "dimensions" || cmd.mode === "grid") {
          const name = cmd.mode === "grid" ? "Grid" : "Dimensions";
          // No on or off was said: the shell flips whatever it is showing, so the sentence must not claim either.
          if (cmd.on === undefined) return this.ui(cmd.type, { ui: "display", mode: cmd.mode }, `${name} toggled.`);
          return this.ui(cmd.type, { ui: "display", mode: cmd.mode, on: cmd.on }, `${name} ${cmd.on ? "shown" : "hidden"}.`);
        }
        // Turning wireframe or x-ray off means going back to shaded, and the sentence has to say so.
        const mode = cmd.on === false ? "shaded" : cmd.mode;
        return this.ui(cmd.type, { ui: "display", mode: cmd.mode, on: cmd.on }, `${mode === "xray" ? "X-ray" : mode === "wireframe" ? "Wireframe" : "Shaded"} view.`);
      }
      case "section":
        return this.ui(cmd.type, { ui: "section", on: cmd.on, axis: cmd.axis ?? "x" }, cmd.on ? "Section through the middle." : "Section off.");
      case "zoom":
        return this.ui(cmd.type, { ui: "zoom", dir: cmd.dir }, cmd.dir === "in" ? "Zoomed in." : "Zoomed out.");
      case "spin":
        return this.ui(cmd.type, { ui: "spin", on: cmd.on }, cmd.on ? "Spinning." : "Stopped.");
      case "orbit": {
        this.need();
        const deg = cmd.deg ?? ORBIT_DEFAULT;
        return this.ui(cmd.type, { ui: "orbit", dir: cmd.dir, deg }, `Turned the view ${mm(deg)}° ${cmd.dir === "left" || cmd.dir === "right" ? `to the ${cmd.dir}` : cmd.dir}.`);
      }
      case "select": {
        if (cmd.what === "clear") return this.ui(cmd.type, { ui: "clearSelection" }, "Selection cleared.");
        const g = this.need();
        const cls = cmd.what;
        const edges = g.edges.map((e, i) => (edgeInClass(e, cls, g.min, g.max) ? i : -1)).filter((i) => i >= 0);
        if (!edges.length) throw new Oops("There are no edges like that.");
        return this.ui(cmd.type, { ui: "selectEdges", edges }, `Selected ${plural(edges.length, "edge")}.`);
      }
      case "inspect":
        return this.inspect(cmd);
      case "material": {
        const m = findMaterial(cmd.material);
        if (!m) throw new Oops(`I do not know that material. Try ${MATERIALS.slice(0, 4).map((x) => x.key).join(", ")}.`);
        this.material = m.key;
        this.onChange?.();
        return { ok: true, type: cmd.type, say: `Material set to ${m.name}.`, changed: false };
      }
      case "kitset": {
        const k = findKit(cmd.kit);
        if (!k) throw new Oops(`I do not know that kit. Try ${KITS.map((x) => x.name).join(", ")}.`);
        this.kit = k.key;
        this.onChange?.();
        return { ok: true, type: cmd.type, say: `Kit set to ${k.name}: ${mm(k.pitch)} mm grid, ${k.spec} holes.`, changed: false };
      }
      case "export":
        return this.export(cmd.formats, cmd.send);
      case "look": {
        this.need();
        // The tab renders the picture once the camera has arrived.
        return { ok: true, type: "look", say: cmd.view ? `Here is the ${cmd.view === "iso" ? "isometric" : cmd.view} view.` : "Here is the part as it is on screen.", changed: false, effects: cmd.view ? [{ ui: "view", view: cmd.view }] : [], data: { look: true } };
      }
      case "scene": {
        const data = this.scene(ptr);
        const g = this.geometry;
        return { ok: true, type: "scene", say: g ? `${partName(this.features)}: ${plural(this.features.length, "step")}, ${plural(g.faces.length, "face")}, ${plural(g.edges.length, "edge")}.` : "There is no part yet.", changed: false, data };
      }
      case "script":
        return this.script(cmd, ptr);
    }
  }

  // ---------------------------------------------------------------- scripts

  private async script(cmd: Extract<Command, { type: "script" }>, ptr: PointerContext): Promise<ExecResult> {
    const code = cmd.code.trim();
    if (!code) throw new Oops("The script is empty. Send replicad code that returns a solid.");
    if (code.length > SCRIPT_MAX) throw new Oops(`The script is ${code.length} characters long; keep it under ${SCRIPT_MAX}.`);
    const name = (cmd.name ?? "").trim().slice(0, 40) || "script";
    const params: Record<string, number> = {};
    for (const [k, v] of Object.entries(cmd.params ?? {})) {
      if (!/^[A-Za-z_][A-Za-z0-9_]{0,31}$/.test(k)) throw new Oops(`"${k}" is not a usable param name: letters, digits and underscores, starting with a letter.`);
      params[k] = v;
    }
    let at: Anchor | undefined;
    if (cmd.where) at = this.anchor(cmd.where.at === "corners" ? { at: "pointer" } : cmd.where, ptr, "script", undefined, 0).anchor;
    const sizeOf = (g: PartGeometry | null) => (g ? ` The part is now ${mm(g.max[0] - g.min[0])} × ${mm(g.max[1] - g.min[1])} × ${mm(g.max[2] - g.min[2])} mm.` : "");
    if (cmd.step !== undefined) {
      // New code for a script step that is already there: its place, copies and later steps stay.
      const old = this.features[cmd.step - 1];
      if (!old) throw new Oops(`There is no step ${cmd.step}. The part has ${plural(this.features.length, "step")}.`);
      if (old.kind !== "script") throw new Oops(`Step ${cmd.step} is a ${describeFeature(old).title.toLowerCase()}, not a script. Leave out step to add a new script step.`);
      const mode = cmd.mode ?? old.mode;
      const next: ScriptFeature = {
        ...old,
        code,
        name: cmd.name?.trim() ? name : old.name,
        params: cmd.params ? params : old.params,
        ...(at ? { at } : {}),
        ...(mode && mode !== "replace" ? { mode } : { mode: undefined }),
      };
      // Placing and copying only mean something for an object.
      if (!isObject(next)) for (const k of ["turns", "offset", "grid", "around", "mirror"] as const) delete next[k];
      return this.commit("script", this.features.map((x) => (x.id === old.id ? next : x)), (_steps, g) => `Step ${cmd.step}, the ${next.name} script, has new code.${sizeOf(g)}`);
    }
    const mode = cmd.mode ?? "replace";
    const f: Feature = { id: this.id(), kind: "script", name, code, params, ...(at ? { at } : {}), ...(mode !== "replace" ? { mode } : {}) };
    return this.commit("script", [...this.features, f], (_steps, g) => {
      const what = mode === "add" ? `the ${name} object` : mode === "cut" ? `the ${name} cut` : `the ${name} script`;
      return `Added ${what} as step ${this.features.length}.${sizeOf(g)}`;
    });
  }

  // ---------------------------------------------------------------- scene summary

  /** What one step holds, in numbers: its sizes, where it sits, and a script's params. */
  private values(f: Feature): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(f)) {
      if (k === "id" || k === "kind" || k === "code") continue;
      if (typeof v === "number") out[k] = r2(v);
      else if (typeof v === "string") out[k] = v;
      else if (k === "at") {
        const list = (Array.isArray(v) ? v : [v]) as Anchor[];
        out.at = list.slice(0, 12).map((a) => v2(a.p));
        if (list.length > 12) out.more_spots = list.length - 12;
      } else if (k === "params" || k === "turns" || k === "grid" || k === "mirror") out[k] = v;
      else if (k === "offset") out.offset = v2(v as Vec3);
      else if (k === "face" && v && typeof v === "object") out.face = sideOf((v as FaceRef).n) ?? v2((v as FaceRef).n);
      else if (k === "sel" && v && typeof v === "object") out.edges = (v as EdgeSel).mode === "class" ? (v as { cls: string }).cls : `${(v as { refs: unknown[] }).refs.length} picked`;
      else if (k === "layout" && v && typeof v === "object") out.layout = (v as { type: string }).type;
    }
    return out;
  }

  /**
   * The part in numbers for an agent: every step with its values, the faces
   * and edges with the indices the tools accept (face_id, edge_ids), and what
   * the mouse is on. Indices are only good until the part changes.
   */
  private scene(ptr: PointerContext): Record<string, unknown> {
    const g = this.geometry;
    const steps = this.features.map((f, i) => {
      const d = describeFeature(f, this.steps[i]);
      const s = this.steps[i];
      return { n: i + 1, kind: f.kind, title: d.title, detail: d.detail, ok: s?.ok ?? true, ...(s?.error ? { error: s.error } : {}), values: this.values(f) };
    });
    if (!g) return { name: partName(this.features), steps, faces: [], edges: [], note: "There is no part yet." };

    const facesByArea = g.faces.map((f, i) => ({ f, i })).sort((a, b) => b.f.area - a.f.area);
    const faces = facesByArea.slice(0, SCENE_FACES).sort((a, b) => a.i - b.i).map(({ f, i }) => {
      const side = f.type === "plane" ? sideOf(f.n) : null;
      return {
        id: i,
        type: f.type,
        ...(side ? { side } : f.type === "plane" ? { normal: v2(f.n) } : {}),
        center: v2(f.type === "plane" ? this.faceCentre(f) : f.c),
        size: v2(sub(f.max, f.min)),
        area: r2(f.area),
        ...(g.faceStep?.[i] !== undefined ? { step: g.faceStep[i] + 1 } : {}),
      };
    });

    const classesOf = (i: number) => EDGE_CLASSES.filter((cls) => edgeInClass(g.edges[i], cls, g.min, g.max));
    const counts = Object.fromEntries(EDGE_CLASSES.map((cls) => [cls, g.edges.filter((e) => edgeInClass(e, cls, g.min, g.max)).length]));
    // The outer edges first: they are the ones people round. Hole edges come after, then the rest.
    const rank = (i: number) => {
      const c = classesOf(i);
      return c.includes("outline") || c.includes("vertical") ? 0 : c.includes("top") || c.includes("bottom") ? 1 : c.includes("holes") ? 2 : 3;
    };
    const real = g.edges.map((_, i) => i).filter((i) => !g.edges[i].seam);
    const listed = [...real].sort((a, b) => rank(a) - rank(b) || a - b).slice(0, SCENE_EDGES).sort((a, b) => a - b);
    const edges = listed.map((i) => {
      const e = g.edges[i];
      return {
        id: i,
        type: e.type,
        mid: v2(e.mid),
        len: r2(e.len),
        ...(e.type === "line" ? { dir: v2(e.dir) } : {}),
        ...(e.r !== undefined ? { r: r2(e.r) } : {}),
        classes: classesOf(i),
      };
    });

    // Objects made by scripts, with where their faces are: what "this" picks and what move, rotate_part and pattern_feature change.
    const objects = this.features.flatMap((f, i) => {
      if (!isObject(f)) return [];
      const own = g.faces.filter((_, k) => g.faceStep?.[k] === i);
      const lo = own.length ? ([0, 1, 2].map((a) => Math.min(...own.map((x) => x.min[a]))) as Vec3) : null;
      const hi = own.length ? ([0, 1, 2].map((a) => Math.max(...own.map((x) => x.max[a]))) as Vec3) : null;
      return [{ step: i + 1, name: f.name, mode: f.mode, params: f.params, ...(lo && hi ? { min: v2(lo), max: v2(hi) } : {}), faces: own.length, copies: this.steps[i]?.count ?? 1 }];
    });

    const hover = ptr.hover;
    return {
      name: partName(this.features),
      units: "mm",
      size: v2(sub(g.max, g.min)),
      min: v2(g.min),
      max: v2(g.max),
      volume: r2(g.volume),
      material: this.material,
      kit: this.kit,
      steps,
      ...(objects.length ? { objects } : {}),
      faces,
      ...(g.faces.length > faces.length ? { faces_not_listed: g.faces.length - faces.length } : {}),
      edges,
      ...(real.length > edges.length ? { edges_not_listed: real.length - edges.length } : {}),
      edge_counts: counts,
      pointer: {
        on: hover ? (hover.kind === "face" ? { face: hover.face } : { edge: hover.edge }) : null,
        selected: ptr.selection,
      },
      note: "face and edge ids are indices into this part as it is now; they change after any change to the part, so read the part again before using them.",
    };
  }

  private ui(type: Command["type"], effect: UiEffect, say: string): ExecResult {
    return { ok: true, type, say, changed: false, effects: [effect] };
  }

  // ---------------------------------------------------------------- create

  private async create(cmd: Extract<Command, { type: "create" }>): Promise<ExecResult> {
    const feats: Feature[] = [];
    const pos = (v: number | undefined, fallback: number, name: string) => {
      const x = v ?? fallback;
      if (!(x > 0)) throw new Oops(`The ${name} has to be more than zero.`);
      return x;
    };
    const holeSpec = cmd.holes ? this.holeSize(cmd.holes.spec, cmd.holes.dia, undefined) : null;
    let say: string;
    if (cmd.shape === "plate") {
      const w = pos(cmd.length, 100, "length");
      const d = pos(cmd.width, cmd.length !== undefined && cmd.width === undefined ? w : 60, "width");
      const t = pos(cmd.thickness, 3, "thickness");
      feats.push({ id: this.id(), kind: "plate", w, d, t });
      say = `Plate, ${mm(w)} by ${mm(d)}, ${mm(t)} thick.`;
      if (holeSpec) {
        const face: FaceRef = { p: [0, 0, t], n: [0, 0, 1], rel: [0.5, 0.5, 1] };
        const n = cmd.holes?.count ?? 4;
        if (n === 1) feats.push({ id: this.id(), kind: "hole", layout: { type: "center", face }, ...holeSpec });
        else if (n === 2) {
          const x = round(w / 2 - this.inset(holeSpec.dia, w, d), 0.5);
          feats.push({ id: this.id(), kind: "hole", at: [-x, x].map((px) => ({ p: [px, 0, t] as Vec3, n: [0, 0, 1] as Vec3 })), ...holeSpec });
        } else feats.push({ id: this.id(), kind: "hole", layout: { type: "corners", inset: this.inset(holeSpec.dia, w, d), face }, ...holeSpec });
        say = `Plate, ${mm(w)} by ${mm(d)}, ${mm(t)} thick, with ${n === 1 ? "a" : n === 2 ? "two" : "four"} ${holeLabel({ ...holeSpec, id: "", kind: "hole" })} hole${n === 1 ? "" : "s"}.`;
      }
    } else if (cmd.shape === "disc") {
      const dia = pos(cmd.diameter, 60, "diameter");
      const t = pos(cmd.thickness, 3, "thickness");
      feats.push({ id: this.id(), kind: "disc", dia, t });
      say = `Disc, ${mm(dia)} across, ${mm(t)} thick.`;
      if (holeSpec) {
        feats.push({ id: this.id(), kind: "hole", layout: { type: "center", face: { p: [0, 0, t], n: [0, 0, 1], rel: [0.5, 0.5, 1] } }, ...holeSpec });
        say = `Disc, ${mm(dia)} across, ${mm(t)} thick, with a centre hole.`;
      }
    } else {
      const a = pos(cmd.length, 40, "length");
      const b = pos(cmd.height, cmd.length ?? 40, "height");
      const w = pos(cmd.width, 30, "width");
      const t = pos(cmd.thickness, 3, "thickness");
      if (t >= a || t >= b) throw new Oops("The bracket is thicker than its legs. Use a smaller thickness.");
      feats.push({ id: this.id(), kind: "lbracket", a, b, w, t });
      say = `L-bracket, ${mm(a)} by ${mm(b)}, ${mm(w)} wide, ${mm(t)} thick.`;
      if (holeSpec) {
        const n = cmd.holes?.count ?? 4;
        const ys = n >= 4 ? [-w / 4, w / 4] : [0];
        // Base leg: holes through the flat. Upright: holes through the wall.
        const baseX = (-a / 2 + t + a / 2) / 2;
        const upZ = (t + b) / 2;
        const at: Anchor[] = [
          ...ys.map((y) => ({ p: [round(baseX, 0.5), y, t] as Vec3, n: [0, 0, 1] as Vec3 })),
          ...(n >= 2 ? ys.map((y) => ({ p: [-a / 2 + t, y, round(upZ, 0.5)] as Vec3, n: [1, 0, 0] as Vec3 })) : []),
        ];
        feats.push({ id: this.id(), kind: "hole", at, ...holeSpec });
        say = `L-bracket, ${mm(a)} by ${mm(b)}, ${mm(w)} wide, with ${plural(at.length, `${holeLabel({ ...holeSpec, id: "", kind: "hole" })} hole`)}.`;
      }
    }
    return this.commit("create", feats, () => say);
  }

  private inset(dia: number, w: number, d: number): number {
    const wanted = Math.max(dia * 1.5, 6);
    return Math.max(dia / 2 + 1, round(Math.min(wanted, Math.min(w, d) / 4), 0.5));
  }

  private holeSize(spec: string | undefined, dia: number | undefined, fit: HoleFeature["fit"]): Pick<HoleFeature, "dia" | "spec" | "fit"> {
    if (spec) {
      const key = metricSpec(spec);
      const d = key ? holeDiameter(key, fit ?? "clearance") : null;
      if (!key || !d) throw new Oops(`I do not have a hole size for ${spec}. Try M2 to M12, or say a diameter.`);
      return { dia: d, spec: key, fit: fit ?? "clearance" };
    }
    if (dia !== undefined) {
      if (!(dia > 0)) throw new Oops("The hole diameter has to be more than zero.");
      return { dia };
    }
    const last = this.recentHole();
    return last.spec ? { dia: holeDiameter(last.spec, fit ?? "clearance") ?? last.dia, spec: last.spec, fit: fit ?? "clearance" } : { dia: last.dia };
  }

  // ---------------------------------------------------------------- holes

  private async hole(cmd: Extract<Command, { type: "hole" }>, ptr: PointerContext): Promise<ExecResult> {
    const g = this.need();
    const size = this.holeSize(cmd.spec, cmd.dia, cmd.fit);
    const f: HoleFeature = { id: this.id(), kind: "hole", ...size, depth: cmd.depth };
    if (cmd.cbore && cmd.csink) throw new Oops("Counterbored or countersunk: pick one.");
    if (cmd.cbore) {
      f.cbore = (size.spec ? counterbore(size.spec) : null) ?? { dia: round(size.dia * 1.8, 0.1), depth: round(size.dia, 0.1) };
      if (f.depth !== undefined && f.depth <= f.cbore.depth) f.depth = undefined;
    }
    if (cmd.csink) {
      f.csink = this.sink(size);
      // A blind hole shallower than its own countersink is just the countersink: let it go through instead.
      if (f.depth !== undefined && f.depth <= (f.csink.dia - f.dia) / 2) f.depth = undefined;
    }
    const named = cmd.face && cmd.face !== "pointer" ? ` of the ${cmd.face} face` : "";
    let where = "";
    if (cmd.circle) {
      const n = Math.round(cmd.circle.n);
      const dia = cmd.circle.dia;
      if (!(n >= 2 && n <= 60)) throw new Oops("A bolt circle takes between 2 and 60 holes.");
      if (!(dia > 0)) throw new Oops("How big is the bolt circle? Say something like 6 holes on a 40 mil circle.");
      if (dia * Math.sin(Math.PI / n) <= size.dia + 0.2) throw new Oops(`${n} holes of ${mm(size.dia)} do not fit on a ${mm(dia)} circle. Use a bigger circle or fewer holes.`);
      let centre: Vec3;
      let face: FaceMeta;
      if (cmd.where.at === "pointer" || cmd.where.at === "xy") {
        const hit = this.anchor(cmd.where, ptr, "bolt circle", cmd.face);
        face = hit.face;
        centre = hit.anchor.p;
        f.layout = { type: "circle", n, dia, face: this.faceRef(face, centre), at: centre };
        where = `on a ${mm(dia)} circle ${Math.abs(face.n[2]) > 0.9 ? `around X ${mm(centre[0])}, Y ${mm(centre[1])}` : "where you pointed"}`;
      } else {
        const picked = this.placeFace(cmd.face, ptr);
        face = picked.face;
        centre = this.faceCentre(face);
        f.layout = { type: "circle", n, dia, face: this.faceRef(face, picked.point) };
        where = `on a ${mm(dia)} circle in the centre${named}`;
      }
      const fr = this.frame(face);
      const { u, v } = faceAxes(face.n);
      const reach = dia / 2 + size.dia / 2;
      if (dot(centre, u) - reach < fr.uMin || dot(centre, u) + reach > fr.uMax || dot(centre, v) - reach < fr.vMin || dot(centre, v) + reach > fr.vMax) {
        throw new Oops(`A ${mm(dia)} bolt circle does not fit on that face there.`);
      }
    } else if (cmd.where.at === "corners") {
      const { face, point } = this.placeFace(cmd.face, ptr);
      if (this.base()?.kind === "disc" && Math.abs(face.n[2]) > 0.9) throw new Oops("A disc has no corners. Try 4 holes on a 50 mil bolt circle.");
      const fr = this.frame(face);
      const inset = cmd.where.inset ?? this.inset(size.dia, fr.uMax - fr.uMin, fr.vMax - fr.vMin);
      f.layout = { type: "corners", inset, face: this.faceRef(face, point) };
      where = `in the corners${named}, ${mm(inset)} in from the edges`;
    } else if (cmd.where.at === "center") {
      const { face, point } = this.placeFace(cmd.face, ptr);
      f.layout = { type: "center", face: this.faceRef(face, point) };
      where = `in the centre${named}`;
    } else {
      const head = f.cbore?.dia ?? f.csink?.dia ?? f.dia;
      const { anchor } = this.anchor(cmd.where, ptr, "hole", cmd.face, head);
      f.at = [anchor];
      const { u, v } = faceAxes(anchor.n);
      where = Math.abs(anchor.n[2]) > 0.9 ? `at X ${mm(anchor.p[0])}, Y ${mm(anchor.p[1])}` : `at ${mm(dot(anchor.p, u))} across, ${mm(dot(anchor.p, v))} up`;
    }
    void g;
    if (f.cbore) {
      const at = f.at?.[0] ?? (f.layout ? { p: f.layout.face.p, n: f.layout.face.n } : null);
      const thick = at ? this.thicknessUnder(at) : Infinity;
      if (f.cbore.depth > thick - 0.5) {
        throw new Oops(`${f.spec ? `An ${f.spec}` : "That"} counterbore is ${mm(f.cbore.depth)} deep and the part is only ${mm(thick)} thick there. Make the part thicker or use a plain hole.`);
      }
    }
    const res = await this.commit("hole", [...this.features, f], (steps) => {
      const n = this.statusOf(steps, f.id)?.count ?? 1;
      const label = `${holeLabel(f)} hole${n > 1 ? "s" : ""}`;
      return `${n > 1 ? `${n} ` : ""}${label}, ${mm(f.dia)} across, ${where}${f.depth !== undefined ? `, ${mm(f.depth)} deep` : ""}.`;
    });
    return res;
  }

  /** The countersink that goes with a hole: the standard one for a screw size, twice the hole otherwise. */
  private sink(size: { dia: number; spec?: string }): { dia: number; angle: number } {
    const std = size.spec ? countersink(size.spec) : null;
    return std && std.dia > size.dia ? std : { dia: round(size.dia * 2, 0.1), angle: 90 };
  }

  private frame(f: FaceMeta) {
    const { u, v } = faceAxes(f.n);
    const corners: Vec3[] = [];
    for (const x of [f.min[0], f.max[0]]) for (const y of [f.min[1], f.max[1]]) for (const z of [f.min[2], f.max[2]]) corners.push([x, y, z]);
    const us = corners.map((c) => dot(c, u));
    const vs = corners.map((c) => dot(c, v));
    return { u, v, uMin: Math.min(...us), uMax: Math.max(...us), vMin: Math.min(...vs), vMax: Math.max(...vs) };
  }

  /** The flat face a stored reference lies on, as the part is now. */
  private faceOfRef(ref: FaceRef): FaceMeta | undefined {
    return this.need().faces.find((f) => f.type === "plane" && dot(f.n, ref.n) > 0.98 && Math.abs(dot(sub(ref.p, f.c), f.n)) < 1e-2);
  }

  /** The feature a pattern should copy, and a representative anchor on it. */
  private patternSource(target: FeatureTarget | undefined, ptr: PointerContext): { src: HoleFeature | SlotFeature | PocketFeature; seed: Anchor } {
    const g = this.need();
    const newest = () => [...this.features].reverse().find((f) => CUTTABLE.includes(f.kind));
    let src: Feature | undefined;
    if (target?.by === "pointer") {
      // "Pattern this": the hole under the mouse (a copy stands for its original). With the
      // mouse on the plate or off the part, it is the hole, slot or pocket made last.
      src = this.pointedSteps(ptr, target.kind).map((f) => this.sourceOf(f)).find((f) => CUTTABLE.includes(f.kind));
      src ??= target.kind ? this.targets({ by: "kind", kind: target.kind }).find((f) => CUTTABLE.includes(f.kind)) : newest();
    } else if (target) src = this.targets(target).find((f) => CUTTABLE.includes(f.kind));
    else src = newest();
    if (!src) throw new Oops("Add a hole, slot or pocket first, then pattern it.");
    if (src.kind === "hole") {
      if (src.layout?.type === "corners") throw new Oops("Those holes already sit in the four corners. Pattern a single hole instead.");
      if (src.layout) {
        const face = this.faceOfRef(src.layout.face);
        if (!face) throw new Oops("I lost track of that hole's face.");
        if (src.layout.type === "circle" && src.layout.at) return { src, seed: { p: src.layout.at, n: face.n } };
        return { src, seed: { p: this.faceCentre(face), n: face.n } };
      }
      if (!src.at?.length) throw new Oops("That hole has no position to pattern from.");
      return { src, seed: src.at[0] };
    }
    if (src.kind === "slot" || src.kind === "pocket") return { src, seed: src.at };
    throw new Oops("Only holes, slots and pockets can be patterned.");
  }

  private async pattern(cmd: Extract<Command, { type: "pattern" }>, ptr: PointerContext): Promise<ExecResult> {
    const nx = Math.round(cmd.nx);
    const ny = Math.round(cmd.ny);
    if (nx < 1 || ny < 1 || nx * ny < 2) throw new Oops("A pattern needs at least two copies. Say something like 4 by 3.");
    if (nx * ny > PATTERN_MAX) throw new Oops(`That is more than ${PATTERN_MAX} copies. Try fewer.`);
    const obj = this.objectFor(cmd.target, ptr);
    if (obj) {
      // An object's copies are part of the object: they move, turn and change with it.
      const dx = nx > 1 ? cmd.dx ?? cmd.dy : 0;
      const dy = ny > 1 ? cmd.dy ?? cmd.dx : 0;
      if ((nx > 1 && !(dx! > 0)) || (ny > 1 && !(dy! > 0))) throw new Oops("Say the spacing for copies of an object, like pattern it 3 by 1 at 20.");
      const next: ScriptFeature = { ...obj, grid: { nx, ny, dx: dx ?? 0, dy: dy ?? 0 } };
      return this.commit("pattern", this.features.map((x) => (x.id === obj.id ? next : x)), (steps) => {
        const n = this.statusOf(steps, obj.id)?.count ?? nx * ny;
        return `The ${obj.name} object is now ${nx} by ${ny}: ${`${n} ${n === 1 ? "copy" : "copies"}`}.`;
      });
    }
    const { src, seed } = this.patternSource(cmd.target, ptr);
    const face = this.faceAt(seed);
    const fr = face ? this.frame(face) : null;
    const { u, v } = faceAxes(seed.n);
    const su = dot(seed.p, u);
    const sv = dot(seed.p, v);
    const cu = fr ? (fr.uMin + fr.uMax) / 2 : su;
    const cv = fr ? (fr.vMin + fr.vMax) / 2 : sv;
    const size = src.kind === "hole" ? src.dia : src.kind === "slot" ? src.len : Math.max(src.w, src.h);
    const margin = size / 2 + 2;
    const centred = (s: number, c: number) => !cmd.dx && Math.abs(s - c) < size / 2;
    // No spacing given. A seed off-centre is mirrored across the face centre, so one corner hole becomes a
    // symmetric set. A seed on the centre line spreads both ways around itself when the count is odd, and
    // otherwise grows into the side with room; either way the pitch shrinks to keep every copy on the face.
    const auto = (n: number, s: number, c: number, lo: number, hi: number) => {
      if (n < 2) return 0;
      if (centred(s, c)) {
        const room = n % 2 ? (hi - lo - 2 * margin) / (n - 1) : (Math.max(hi - s, s - lo) - margin) / (n - 1);
        return Math.max(size + 0.5, Math.min(round(size * 3, 0.5), Math.floor(room * 2) / 2));
      }
      const span = 2 * Math.abs(s - c);
      return span / (n - 1) > size + 0.5 ? round(span / (n - 1), 0.001) : round(size * 3, 0.5);
    };
    const dx = nx > 1 ? (cmd.dx ?? auto(nx, su, cu, fr?.uMin ?? su, fr?.uMax ?? su)) : 0;
    const dy = ny > 1 ? (cmd.dy ?? cmd.dx ?? auto(ny, sv, cv, fr?.vMin ?? sv, fr?.vMax ?? sv)) : 0;
    if ((nx > 1 && !(dx > 0)) || (ny > 1 && !(dy > 0))) throw new Oops("The spacing has to be more than zero.");
    // Grow toward the middle of the face: that is where the room is.
    const f: PatternFeature = { id: this.id(), kind: "pattern", src: src.id, nx, ny, dx, dy, sx: su > cu + 1e-6 ? -1 : 1, sy: sv > cv + 1e-6 ? -1 : 1 };
    if (nx > 1 && nx % 2 && centred(su, cu)) f.ox = (nx - 1) / 2;
    if (ny > 1 && ny % 2 && !cmd.dy && centred(sv, cv)) f.oy = (ny - 1) / 2;
    const what = src.kind === "hole" ? "hole" : src.kind;
    return this.commit("pattern", [...this.features, f], (steps) => {
      const n = this.statusOf(steps, f.id)?.count ?? nx * ny;
      const spacing = nx > 1 && ny > 1 ? (dx === dy ? `${mm(dx)} apart` : `${mm(dx)} by ${mm(dy)} apart`) : `${mm(nx > 1 ? dx : dy)} apart`;
      return `Pattern ${nx} by ${ny}, ${spacing}: ${plural(n, what)}.`;
    });
  }

  private async circular(cmd: Extract<Command, { type: "cpattern" }>, ptr: PointerContext): Promise<ExecResult> {
    const n = Math.round(cmd.n);
    if (n < 2) throw new Oops("A circular pattern needs at least two copies.");
    if (n > CIRCLE_MAX) throw new Oops(`That is more than ${CIRCLE_MAX} copies around. Try fewer.`);
    const obj = this.objectFor(cmd.target, ptr);
    if (obj) return this.commit("cpattern", this.features.map((x) => (x.id === obj.id ? { ...obj, around: n } : x)), () => `The ${obj.name} object now repeats ${n} times around the centre.`);
    const { src, seed } = this.patternSource(cmd.target, ptr);
    const face = this.faceAt(seed);
    const center = face ? this.faceCentre(face) : seed.p;
    if (dist(center, seed.p) < 0.5) throw new Oops("That sits on the centre, so copies would land on top of it. Pattern something off-centre.");
    const f: Feature = { id: this.id(), kind: "cpattern", src: src.id, n, center };
    return this.commit("cpattern", [...this.features, f], () => `${n} around the centre, on a ${mm(2 * dist(center, seed.p))} circle.`);
  }

  // ---------------------------------------------------------------- fillet / chamfer

  private async blend(cmd: Extract<Command, { type: "fillet" | "chamfer" }>, ptr: PointerContext): Promise<ExecResult> {
    this.need();
    const size = cmd.type === "fillet" ? cmd.r : cmd.d;
    if (!(size > 0)) throw new Oops("The size has to be more than zero.");
    const word = cmd.type === "fillet" ? "Fillet" : "Chamfer";
    const picked = this.pickedEdges(cmd.edges, ptr, cmd.these !== false);
    const limits = this.fitLimits(picked);
    const corners = new Set(this.classEdges("vertical"));
    const fitting = picked.filter((_, i) => size < limits[i] * 0.98);
    let use = picked;
    let note = "";
    if (fitting.length < picked.length) {
      // "Fillet these, 4" on a 3 mm plate's outer edges: the corners can take it, the thin edges cannot.
      // Only for a hand-picked set or "the outer edges": "all edges" or "the top edges" mean exactly those.
      const roundable = cmd.edges === "pointer" || cmd.edges === "outline" ? fitting.filter((e) => corners.has(e)) : [];
      const tight = Math.min(...limits.filter((_, i) => !fitting.includes(picked[i])));
      if (!roundable.length) {
        const sel = this.selFor(picked, cmd.edges);
        const best = await this.largestFit(cmd.type, sel, Math.min(size, tight), picked.length);
        const tip = picked.some((e) => corners.has(e)) || !corners.size || this.fitLimits([...corners]).some((l) => size >= l * 0.98) ? "" : ` To round the corners instead, say ${word.toLowerCase()} the corners ${mm(size)}.`;
        throw new Oops(best ? `${mm(size)} is too big for those edges. The most that fits is about ${num(best, 1)}.${tip}` : `A ${word.toLowerCase()} that size does not fit on those edges.${tip}`);
      }
      use = roundable;
      const left = picked.length - use.length;
      note = ` The other ${plural(left, "edge")} take at most about ${num(Math.floor(tight * 0.97 * 10) / 10, 1)}, so they stay sharp.`;
    }
    const sel = this.selFor(use, use === picked ? cmd.edges : "pointer");
    const id = this.id();
    const make = (s: number): Feature => (cmd.type === "fillet" ? { id, kind: "fillet", sel, r: s } : { id, kind: "chamfer", sel, d: s });
    try {
      return await this.commit(cmd.type, [...this.features, make(size)], (steps) => {
        const n = this.statusOf(steps, id)?.count ?? use.length;
        return `${word} ${mm(size)} on ${use !== picked ? `the ${plural(n, "corner")}` : plural(n, "edge")}.${note}`;
      }, { effects: [{ ui: "clearSelection" }] });
    } catch (e) {
      if (!(e instanceof Oops) || !/does not fit/.test(e.message)) throw e;
      const est = Math.min(size, ...this.fitLimits(use));
      const best = await this.largestFit(cmd.type, sel, est, use.length);
      throw new Oops(best ? `${mm(size)} is too big for those edges. The most that fits is about ${num(best, 1)}.` : `A ${word.toLowerCase()} that size does not fit on those edges.`);
    }
  }

  /**
   * The largest size that fits, found with at most three quick builds below
   * an estimate. A part with many edges is not probed (each try there takes
   * seconds): the estimate is said as it is.
   */
  private async largestFit(kind: "fillet" | "chamfer", sel: EdgeSel, estimate: number, edges: number): Promise<number | null> {
    const floor = (x: number) => Math.floor(x * 10) / 10;
    const first = floor(Math.min(estimate * 0.97, estimate - 0.05));
    if (!(first >= 0.1)) return null;
    if (edges > 24) return first;
    for (const s of [first, floor(first * 0.6), floor(first * 0.3)]) {
      if (!(s >= 0.1)) break;
      const probe: Feature = kind === "fillet" ? { id: "probe", kind: "fillet", sel, r: s } : { id: "probe", kind: "chamfer", sel, d: s };
      const res = await this.kernel.build([...this.features, probe]);
      if (res.steps[res.steps.length - 1]?.ok) return s;
    }
    return null;
  }

  // ---------------------------------------------------------------- kits

  private async kitHoles(cmd: Extract<Command, { type: "kit" }>, ptr: PointerContext): Promise<ExecResult> {
    if (cmd.what === "grid") {
      const kit = findKit(cmd.kit ?? this.kit) ?? KITS[0];
      const { face, point } = this.placeFace(cmd.face, ptr);
      const f: Feature = { id: this.id(), kind: "grid", face: this.faceRef(face, point), pitch: kit.pitch, dia: kit.dia, margin: round(kit.dia / 2 + 2, 0.1), kit: kit.name };
      return this.commit("kit", [...this.features, f], (steps) => `${kit.name} grid: ${mm(kit.pitch)} pitch, ${plural(this.statusOf(steps, f.id)?.count ?? 0, `${kit.spec} hole`)}.`);
    }
    const m = MOTOR_MOUNTS[cmd.what];
    const { anchor } = this.anchor(cmd.where.at === "corners" ? { at: "center" } : cmd.where, ptr, `${m.name} mount`, cmd.face, m.square + m.boltDia);
    const { u, v } = faceAxes(anchor.n);
    const h = m.square / 2;
    const at: Anchor[] = [[-h, -h], [h, -h], [-h, h], [h, h]].map(([a, b]) => ({ p: add(anchor.p, add(mul(u, a), mul(v, b))), n: anchor.n }));
    const bolts: Feature = { id: this.id(), kind: "hole", at, dia: m.boltDia, spec: m.spec, fit: "clearance", tag: `${m.name} bolts` };
    const bore: Feature = { id: this.id(), kind: "hole", at: [anchor], dia: m.bore, tag: `${m.name} pilot` };
    return this.commit("kit", [...this.features, bolts, bore], () => `${m.name} mount: four ${m.spec} holes on a ${mm(m.square)} square and a ${mm(m.bore)} centre bore.`);
  }

  // ---------------------------------------------------------------- edits

  private async resize(dim: BaseDim, value?: number, delta?: number): Promise<ExecResult> {
    const b = this.base();
    if (!b) throw new Oops(START_HINT);
    const key: Record<string, Partial<Record<BaseDim, string>>> = {
      plate: { length: "w", width: "d", thickness: "t", height: "t" },
      lbracket: { length: "a", height: "b", width: "w", thickness: "t" },
      disc: { diameter: "dia", length: "dia", width: "dia", thickness: "t", height: "t" },
    };
    const k = key[b.kind][dim];
    if (!k) throw new Oops(`A ${describeFeature(b).title.toLowerCase()} has no ${dim}.`);
    const rec = b as unknown as Record<string, number>;
    const next = value ?? rec[k] + (delta ?? 0);
    if (!(next > 0.05)) throw new Oops(`That would make the ${dim} ${mm(next)}. It has to stay above zero.`);
    const nb = { ...b, [k]: round(next, 0.001) } as Feature;
    const label = b.kind === "disc" && k === "dia" ? "diameter" : dim;
    return this.commit("resize", [nb, ...this.features.slice(1)], () => `${label[0].toUpperCase()}${label.slice(1)} is now ${mm(next)}.`);
  }

  private async edit(cmd: Extract<Command, { type: "edit" }>, ptr: PointerContext): Promise<ExecResult> {
    let targets: Feature[];
    try {
      targets = this.targets(cmd.target, ptr);
    } catch (e) {
      // "Change the diameter to 50" on a disc with no holes can only mean the disc.
      const named = cmd.target.by === "kind" && cmd.target.kind === "hole" && cmd.param === "diameter" && !cmd.spec;
      if (e instanceof Oops && named && this.base()?.kind === "disc") return this.resize("diameter", cmd.value, cmd.delta);
      throw e;
    }
    if (cmd.target.by === "pointer") {
      // "Make this hole M5" on a copy changes the hole the pattern copies; "change this to 6" changes the pattern.
      const noun = cmd.target.kind;
      const sized = !!cmd.spec || (cmd.param !== undefined && SIZE_PARAMS.has(cmd.param)) || (noun !== undefined && noun !== "pattern" && noun !== "cpattern");
      if (sized) targets = targets.map((f) => this.sourceOf(f));
      // Pointing at the plate and saying "make this 6" does not say which of its sizes.
      if (!cmd.param && !cmd.spec && targets.some((f) => BASE.includes(f.kind))) {
        throw new Oops('Say which size, like "make it 6 thick", or point at a hole or a fillet first.');
      }
    }
    const viaCircle = cmd.target.by === "kind" && (cmd.target.kind === "cpattern" || cmd.target.kind === "pattern");
    const ids = new Set(targets.map((f) => f.id));
    let said = "";
    const change = (f: Feature): Feature => {
      const set = (cur: number, min = 0.01): number => {
        const next = cmd.value !== undefined ? cmd.value : cur + (cmd.delta ?? 0);
        if (!(next >= min)) throw new Oops(`${mm(next)} is too small for that.`);
        return round(next, 0.001);
      };
      const p = cmd.param;
      const step = `Step ${this.stepNo(f)}`;
      if (cmd.spec && f.kind !== "hole" && f.kind !== "grid" && f.kind !== "slot") {
        throw new Oops(`${step} is a ${describeFeature(f).title.toLowerCase()}, not a hole. Point at a hole, or say "make the holes ${cmd.spec}".`);
      }
      switch (f.kind) {
        case "plate":
        case "lbracket":
        case "disc": {
          const map: Record<string, BaseDim> = { length: "length", width: "width", height: "height", thickness: "thickness", diameter: "diameter", size: "length", depth: "width" };
          throw new ResizeInstead(map[p ?? "thickness"] ?? "thickness");
        }
        case "extrude": {
          const mag = set(Math.abs(f.dist));
          said = `${step}: ${f.dist < 0 ? "cut" : "extrude"} is now ${mm(mag)}.`;
          return { ...f, dist: f.dist < 0 ? -mag : mag };
        }
        case "hole": {
          if (cmd.spec) {
            const size = this.holeSize(cmd.spec, undefined, f.fit);
            said = `${ids.size > 1 ? "Holes are" : `${step} is`} now ${size.spec} ${size.fit}, ${mm(size.dia)} across.`;
            return { ...f, ...size, cbore: f.cbore ? (counterbore(size.spec!) ?? f.cbore) : undefined, csink: f.csink ? this.sink(size) : undefined };
          }
          if (f.layout?.type === "circle" && (viaCircle || p === "spacing" || p === "pitch")) {
            const across = set(f.layout.dia);
            said = `${step}: the bolt circle is now ${mm(across)} across.`;
            return { ...f, layout: { ...f.layout, dia: across } };
          }
          if (f.layout?.type === "circle" && p === "count") {
            const n = Math.round(set(f.layout.n, 2));
            said = `${step}: now ${n} holes on the circle.`;
            return { ...f, layout: { ...f.layout, n } };
          }
          if (p === "depth") {
            const d = set(f.depth ?? 0);
            said = `${step}: ${mm(d)} deep.`;
            return { ...f, depth: d };
          }
          if (p === "inset" && f.layout?.type === "corners") {
            const inset = set(f.layout.inset);
            said = `${step}: ${mm(inset)} in from the edges.`;
            return { ...f, layout: { ...f.layout, inset } };
          }
          const dia = set(f.dia);
          said = `${ids.size > 1 ? "Holes are" : `${step} is`} now ${mm(dia)} across.`;
          // A countersink narrower than its hole is no countersink: size it to the new hole.
          return { ...f, dia, spec: undefined, fit: undefined, csink: f.csink ? (f.csink.dia > dia + 0.2 ? f.csink : this.sink({ dia })) : undefined };
        }
        case "slot": {
          if (cmd.spec) {
            const size = this.holeSize(cmd.spec, undefined, "clearance");
            said = `${step}: slot is now ${mm(size.dia)} wide, for ${size.spec}.`;
            return { ...f, wid: size.dia, len: Math.max(f.len, size.dia) };
          }
          const k = p === "width" ? "wid" : p === "depth" ? "depth" : p === "angle" ? "ang" : "len";
          const val = set((f[k] as number | undefined) ?? 0, k === "ang" ? -360 : 0.01);
          said = `${step}: slot ${k === "wid" ? "width" : k === "ang" ? "angle" : k === "depth" ? "depth" : "length"} is now ${mm(val)}.`;
          return { ...f, [k]: val };
        }
        case "pocket": {
          const k = p === "height" || p === "length" ? "h" : p === "depth" ? "depth" : p === "radius" ? "r" : "w";
          const val = set((f[k] as number | undefined) ?? 0, k === "r" ? 0 : 0.01);
          said = `${step}: pocket ${p ?? "width"} is now ${mm(val)}.`;
          return { ...f, [k]: val };
        }
        case "pattern": {
          if (p === "count" || p === "columns" || p === "rows") {
            const k = p === "rows" ? "ny" : "nx";
            const val = Math.round(set(f[k], 1));
            const nx = k === "nx" ? val : f.nx;
            const ny = k === "ny" ? val : f.ny;
            if (nx * ny < 2) throw new Oops("A pattern needs at least two copies.");
            if (nx * ny > PATTERN_MAX) throw new Oops(`That is more than ${PATTERN_MAX} copies. Try fewer.`);
            said = `${step}: now ${nx} by ${ny}.`;
            // A direction that grows from one copy takes the other direction's spacing.
            const dx = nx > 1 ? f.dx || f.dy : 0;
            const dy = ny > 1 ? f.dy || f.dx : 0;
            return { ...f, nx, ny, dx, dy, ox: f.ox !== undefined && f.ox < nx ? f.ox : undefined, oy: f.oy !== undefined && f.oy < ny ? f.oy : undefined };
          }
          // One spacing said for two directions: a change by some amount moves both; a new value keeps their proportion.
          const big = Math.max(f.dx, f.dy);
          const d = set(big);
          const scale = cmd.value !== undefined ? d / big : 1;
          const move = cmd.value !== undefined ? 0 : (cmd.delta ?? 0);
          const dx = f.nx > 1 ? round(f.dx * scale + move, 0.001) : 0;
          const dy = f.ny > 1 ? round(f.dy * scale + move, 0.001) : 0;
          if ((f.nx > 1 && !(dx > 0)) || (f.ny > 1 && !(dy > 0))) throw new Oops("The spacing has to stay above zero.");
          said = `${step}: spacing is now ${f.nx > 1 && f.ny > 1 && dx !== dy ? `${mm(dx)} by ${mm(dy)}` : mm(Math.max(dx, dy))}.`;
          return { ...f, dx, dy };
        }
        case "cpattern": {
          const n = Math.round(set(f.n, 2));
          if (n > CIRCLE_MAX) throw new Oops(`That is more than ${CIRCLE_MAX} copies around. Try fewer.`);
          said = `${step}: now ${n} around.`;
          return { ...f, n };
        }
        case "fillet": {
          const r = set(f.r);
          said = `${step}: fillet is now ${mm(r)}.`;
          return { ...f, r };
        }
        case "chamfer": {
          const d = set(f.d);
          said = `${step}: chamfer is now ${mm(d)}.`;
          return { ...f, d };
        }
        case "grid": {
          if (cmd.spec) {
            const size = this.holeSize(cmd.spec, undefined, "clearance");
            said = `${step}: grid holes are now ${size.spec}, ${mm(size.dia)} across.`;
            return { ...f, dia: size.dia };
          }
          const k = p === "diameter" || p === "size" ? "dia" : "pitch";
          const val = set(f[k]);
          said = `${step}: grid ${k === "dia" ? "hole size" : "pitch"} is now ${mm(val)}.`;
          return { ...f, [k]: val };
        }
        case "rotate": {
          const ang = turnOf(cmd.value !== undefined ? cmd.value : f.ang + (cmd.delta ?? 0));
          if (ang === 0) throw new Oops(`That turns step ${this.stepNo(f)} all the way back. Say "delete step ${this.stepNo(f)}" to take the turn out.`);
          said = `${step}: the part is now turned ${mm(ang)}° about ${f.axis.toUpperCase()}.`;
          return { ...f, ang };
        }
        case "script": {
          const names = Object.keys(f.params);
          if (!names.length) throw new Oops(`${step}, the ${f.name} script, has no params to change. Add a new script step instead.`);
          // Its own name for the number, else the only number it has.
          const key = cmd.scriptParam ?? (p && names.includes(p) ? p : names.length === 1 ? names[0] : undefined);
          if (!key || !names.includes(key)) throw new Oops(`Say which param of the ${f.name} script to change: ${names.join(", ")}.`);
          const next = cmd.value !== undefined ? cmd.value : f.params[key] + (cmd.delta ?? 0);
          said = `${step}: ${key} is now ${mm(round(next, 0.001))}.`;
          return { ...f, params: { ...f.params, [key]: round(next, 0.001) } };
        }
      }
    };
    if (cmd.value === undefined && cmd.delta === undefined && !cmd.spec) throw new Oops("Change it to what?");
    let next: Feature[];
    try {
      next = this.features.map((f) => (ids.has(f.id) ? change(f) : f));
    } catch (e) {
      if (e instanceof ResizeInstead) return this.resize(e.dim, cmd.value, cmd.delta);
      throw e;
    }
    return this.commit("edit", next, () => said);
  }

  /**
   * The script object a command is about, when it is about one: the step named, pointed at or made
   * last. Undefined when it is about something else (a hole, a slot). A script that returns the
   * whole part is refused with how to make it an object.
   */
  private objectFor(target: FeatureTarget | undefined, ptr: PointerContext): ScriptFeature | undefined {
    const last = this.features[this.features.length - 1];
    let f: Feature | undefined;
    // Only a script that was named or pointed at is refused; one that is merely the newest step is passed over.
    let named = true;
    if (!target || target.by === "last") {
      f = last;
      named = false;
    } else if (target.by === "step") f = this.targets(target)[0];
    else if (target.by === "kind") f = target.kind === "script" ? this.targets(target)[0] : undefined;
    else {
      const pointed = this.pointedSteps(ptr, target.kind, false).map((x) => this.sourceOf(x));
      f = pointed.find((x) => x.kind === "script");
      if (!f && !pointed.length && !target.kind) {
        f = last;
        named = false;
      }
    }
    if (f?.kind !== "script") return undefined;
    if (!isObject(f)) {
      if (!named) return undefined;
      throw new Oops(REPLACE_HINT(this.stepNo(f)));
    }
    return f;
  }

  private async move(cmd: Extract<Command, { type: "move" }>, ptr: PointerContext): Promise<ExecResult> {
    const obj = this.objectFor(cmd.target, ptr);
    if (obj) {
      const step: Vec3 = { left: [-1, 0, 0], right: [1, 0, 0], up: [0, 1, 0], down: [0, -1, 0], raise: [0, 0, 1], lower: [0, 0, -1] }[cmd.dir] as Vec3;
      const offset = add(obj.offset ?? [0, 0, 0], mul(step, cmd.dist)).map((v) => round(v, 0.001)) as Vec3;
      const word = cmd.dir === "raise" ? "up" : cmd.dir === "lower" ? "down" : cmd.dir === "up" ? "back" : cmd.dir === "down" ? "forward" : cmd.dir;
      return this.commit("move", this.features.map((x) => (x.id === obj.id ? { ...obj, offset } : x)), () => `Moved the ${obj.name} object ${mm(cmd.dist)} ${word}.`);
    }
    if (cmd.dir === "raise" || cmd.dir === "lower") throw new Oops("Only an object made with a script moves up or down. Holes, slots and pockets move across their face.");
    const dir = cmd.dir;
    // Moving a copy moves the original, and the pattern follows.
    const f = this.targets(cmd.target, ptr).map((x) => this.sourceOf(x)).find((x) => CUTTABLE.includes(x.kind)) ?? [...this.features].reverse().find((x) => CUTTABLE.includes(x.kind));
    if (!f) throw new Oops("There is no hole, slot, pocket or object to move.");
    const shift = (a: Anchor): Anchor => {
      const { u, v } = faceAxes(a.n);
      const d = dir === "left" ? mul(u, -cmd.dist) : dir === "right" ? mul(u, cmd.dist) : dir === "up" ? mul(v, cmd.dist) : mul(v, -cmd.dist);
      return { p: add(a.p, d), n: a.n };
    };
    let moved: Feature;
    if (f.kind === "hole") {
      if (f.layout?.type === "circle") {
        // A bolt circle moves as one: from the centre of its face if it had no spot of its own.
        const face = this.faceOfRef(f.layout.face);
        const from = f.layout.at ?? (face ? this.faceCentre(face) : f.layout.face.p);
        moved = { ...f, layout: { ...f.layout, at: shift({ p: from, n: f.layout.face.n }).p } };
      } else if (!f.at) throw new Oops("Those holes are placed by rule. Change the inset instead, or delete them and point where you want one.");
      else moved = { ...f, at: f.at.map(shift) };
    } else if (f.kind === "slot" || f.kind === "pocket") moved = { ...f, at: shift(f.at) };
    else throw new Oops("That step cannot be moved.");
    return this.commit("move", this.features.map((x) => (x.id === f.id ? moved : x)), () => `Moved ${mm(cmd.dist)} ${cmd.dir}.`);
  }

  /**
   * "Rotate the part 90 about X": a step of its own, so it reruns when an earlier step changes and undoes
   * like any other. Two turns about the same axis in a row become one. "Rotate the slot 30" spins a slot
   * or pocket in place instead.
   */
  private async rotate(cmd: Extract<Command, { type: "rotate" }>, ptr: PointerContext): Promise<ExecResult> {
    if (!this.features.length) throw new Oops(START_HINT);
    if (cmd.target) {
      const obj = this.objectFor(cmd.target, ptr);
      if (obj) {
        const axis = cmd.axis ?? "z";
        const turns = [...(obj.turns ?? [])];
        const lastTurn = turns[turns.length - 1];
        // Two turns about the same axis in a row are one turn.
        if (lastTurn?.axis === axis) {
          const ang = turnOf(lastTurn.ang + cmd.deg);
          if (ang) turns[turns.length - 1] = { axis, ang };
          else turns.pop();
        } else if (turnOf(cmd.deg)) turns.push({ axis, ang: turnOf(cmd.deg) });
        const next: ScriptFeature = { ...obj, turns };
        if (!turns.length) delete next.turns;
        return this.commit("rotate", this.features.map((x) => (x.id === obj.id ? next : x)), () => `Turned the ${obj.name} object ${mm(Math.abs(cmd.deg))}° ${cmd.deg > 0 ? "counterclockwise" : "clockwise"} about ${axis.toUpperCase()}.`);
      }
      if (cmd.axis && cmd.axis !== "z") throw new Oops("A slot or pocket only turns in place on its face. Leave out the axis.");
      const picked = this.targets(cmd.target, ptr).map((x) => this.sourceOf(x));
      const f = picked.find((x): x is SlotFeature | PocketFeature => x.kind === "slot" || x.kind === "pocket");
      if (!f) throw new Oops('Only a slot, a pocket or an object made with a script turns on its own. Say "rotate the part 90" to turn the whole part.');
      const ang = turnOf(f.ang + cmd.deg);
      const name = f.kind === "slot" ? "slot" : f.depth === undefined ? "cutout" : "pocket";
      return this.commit("rotate", this.features.map((x) => (x.id === f.id ? { ...f, ang } : x)), () => `Step ${this.stepNo(f)}: the ${name} is now at ${mm(ang)}°.`);
    }
    const axis = cmd.axis ?? "z";
    const deg = turnOf(cmd.deg);
    if (deg === 0) throw new Oops("A full turn leaves the part where it is. Say how many degrees, like rotate it 90.");
    const last = this.features[this.features.length - 1];
    let next: Feature[];
    let total = deg;
    if (last.kind === "rotate" && last.axis === axis) {
      total = turnOf(last.ang + deg);
      next = total === 0 ? this.features.slice(0, -1) : [...this.features.slice(0, -1), { ...last, ang: total }];
    } else next = [...this.features, { id: this.id(), kind: "rotate", axis, ang: deg }];
    return this.commit("rotate", next, (_steps, g) => {
      if (total === 0) return "Turned back the way it was.";
      const size = g ? ` It is now ${mm(g.max[0] - g.min[0])} × ${mm(g.max[1] - g.min[1])} × ${mm(g.max[2] - g.min[2])} mm.` : "";
      return `Turned the part ${mm(Math.abs(deg))}° ${deg > 0 ? "counterclockwise" : "clockwise"} about ${axis.toUpperCase()}.${size}`;
    });
  }

  /** A mirrored copy of a script object across the middle of the part; saying it again takes the copy away. */
  private async mirror(cmd: Extract<Command, { type: "mirror" }>, ptr: PointerContext): Promise<ExecResult> {
    const obj = this.objectFor(cmd.target, ptr) ?? [...this.features].reverse().find(isObject);
    if (!obj) throw new Oops("Only an object made with a script can be mirrored. Make one with run_script in mode add first.");
    const has = obj.mirror ?? [];
    const mirror = has.includes(cmd.axis) ? has.filter((m) => m !== cmd.axis) : [...has, cmd.axis];
    const next: ScriptFeature = { ...obj, mirror };
    if (!mirror.length) delete next.mirror;
    const across = cmd.axis === "x" ? "left to right" : "front to back";
    return this.commit("mirror", this.features.map((x) => (x.id === obj.id ? next : x)), (steps) => {
      const n = this.statusOf(steps, obj.id)?.count;
      return has.includes(cmd.axis) ? `Took away the mirrored copy of the ${obj.name} object.` : `Mirrored the ${obj.name} object ${across}${n ? `: ${`${n} ${n === 1 ? "copy" : "copies"}`} in all` : ""}.`;
    });
  }

  // ---------------------------------------------------------------- history

  private async undo(n: number): Promise<ExecResult> {
    if (!this.undoStack.length) throw new Oops("Nothing to undo.");
    let features = this.features;
    let done = 0;
    while (done < n && this.undoStack.length) {
      this.redoStack.push(features);
      features = this.undoStack.pop()!;
      done += 1;
    }
    const res = await this.kernel.build(features);
    this.adopt(features, res.steps, res.geometry, res.ms);
    return { ok: true, type: "undo", say: done === 1 ? "Undone." : `Undid ${done} steps.`, changed: true };
  }

  private async redo(n: number): Promise<ExecResult> {
    if (!this.redoStack.length) throw new Oops("Nothing to redo.");
    let features = this.features;
    let done = 0;
    while (done < n && this.redoStack.length) {
      this.undoStack.push(features);
      features = this.redoStack.pop()!;
      done += 1;
    }
    const res = await this.kernel.build(features);
    this.adopt(features, res.steps, res.geometry, res.ms);
    return { ok: true, type: "redo", say: done === 1 ? "Redone." : `Redid ${done} steps.`, changed: true };
  }

  // ---------------------------------------------------------------- inspect

  private holeCount(): number {
    let n = 0;
    const counts = new Map<string, number>();
    this.features.forEach((f, i) => {
      const c = this.steps[i]?.count ?? 0;
      if (f.kind === "hole") {
        const k = c || f.at?.length || 1;
        counts.set(f.id, k);
        n += k;
      } else if (f.kind === "grid") n += c;
      else if (f.kind === "pattern" && counts.has(f.src)) n += (f.nx * f.ny - 1) * counts.get(f.src)!;
      else if (f.kind === "cpattern" && counts.has(f.src)) n += (f.n - 1) * counts.get(f.src)!;
    });
    return n;
  }

  private async inspect(cmd: Extract<Command, { type: "inspect" }>): Promise<ExecResult> {
    const g = this.need();
    const size: Vec3 = [g.max[0] - g.min[0], g.max[1] - g.min[1], g.max[2] - g.min[2]];
    const sizeText = `${mm(size[0])} × ${mm(size[1])} × ${mm(size[2])} mm`;
    const asked = cmd.material ? findMaterial(cmd.material) : null;
    if (asked && asked.key !== this.material) {
      this.material = asked.key;
      this.onChange?.();
    }
    const mat = findMaterial(this.material) ?? MATERIALS[0];
    const grams = (g.volume / 1000) * mat.density;
    const cm3 = g.volume / 1000;
    const base = { ok: true, type: "inspect" as const, changed: false };
    switch (cmd.q) {
      case "mass":
        return {
          ...base,
          say: `${massText(grams)} in ${mat.name.toLowerCase().replace(/\b(pla|petg|abs)\b/g, (m) => m.toUpperCase())}.`,
          data: { grams: round(grams, 0.01), material: mat.key, volume_mm3: round(g.volume, 0.01) },
          card: [
            header(mat.name, "chart"),
            { type: "stats", items: [{ label: "Mass", value: massText(grams) }, { label: "Volume", value: `${num(cm3, 2)} cm³` }] },
            { type: "keyValue", pairs: [["Size", sizeText], ["Density", `${num(mat.density, 2)} g/cm³`]] },
          ],
        };
      case "volume":
        return {
          ...base,
          say: `${num(cm3, 2)} cubic centimetres.`,
          data: { volume_mm3: round(g.volume, 0.01) },
          card: [header("Volume", "chart"), { type: "stats", items: [{ label: "Volume", value: `${num(cm3, 2)} cm³` }, { label: "Surface", value: `${num(g.area / 100, 1)} cm²` }] }],
        };
      case "size":
        return {
          ...base,
          say: `${mm(size[0])} by ${mm(size[1])} by ${mm(size[2])} millimetres.`,
          data: { size },
          card: [header("Size", "chart"), { type: "stats", items: [{ label: "Length", value: `${mm(size[0])} mm` }, { label: "Width", value: `${mm(size[1])} mm` }, { label: "Height", value: `${mm(size[2])} mm` }] }],
        };
      case "holes": {
        const n = this.holeCount();
        return { ...base, say: n ? `${plural(n, "hole")}.` : "No holes yet.", data: { holes: n }, card: [header("Holes", "list"), { type: "stats", items: [{ label: "Holes", value: String(n) }] }] };
      }
      case "fit": {
        const bed = cmd.bed?.length ? cmd.bed : [220, 220, 250];
        const bx = bed[0];
        const by = bed[1] ?? bed[0];
        const bz = bed[2] ?? Infinity;
        const [a, b] = [Math.max(size[0], size[1]), Math.min(size[0], size[1])];
        const [ba, bb] = [Math.max(bx, by), Math.min(bx, by)];
        const fits = a <= ba && b <= bb && size[2] <= bz;
        const bedText = `${mm(bx)} × ${mm(by)}${Number.isFinite(bz) ? ` × ${mm(bz)}` : ""} mm`;
        const say = fits
          ? `Yes. It is ${mm(a)} by ${mm(b)}, so it fits a ${mm(bx)} by ${mm(by)} bed with ${mm(ba - a)} and ${mm(bb - b)} to spare.`
          : `No. It is ${mm(a)} by ${mm(b)} by ${mm(size[2])}, and the bed is ${mm(bx)} by ${mm(by)}${Number.isFinite(bz) ? ` by ${mm(bz)}` : ""}.`;
        return {
          ...base, say, data: { fits, size, bed: [bx, by, Number.isFinite(bz) ? bz : null] },
          card: [
            header(fits ? "Fits" : "Too big", fits ? "check" : "x"),
            { type: "keyValue", pairs: [["Part", sizeText], ["Bed", bedText], ["Spare", fits ? `${mm(ba - a)} × ${mm(bb - b)} mm` : "none"]] },
            { type: "badges", items: [{ text: fits ? "Fits the bed" : "Does not fit", tone: fits ? "good" : "bad" }] },
          ],
        };
      }
      case "wall": {
        const w = await this.kernel.wall(this.features);
        if (!w) throw new Oops("I could not measure the walls on this part.");
        const thin = round(w.min, 0.01);
        const flat = Math.abs(w.from[2] - w.to[2]) > Math.abs(w.from[0] - w.to[0]) + Math.abs(w.from[1] - w.to[1]);
        const what = flat ? "through the thickness" : "between features";
        const tone = thin < 1 ? "bad" : thin < 2 ? "neutral" : "good";
        return {
          ...base,
          say: `The thinnest section is ${mm(thin)} ${thin === 1 ? "millimetre" : "millimetres"}, ${what}, near X ${num(w.at[0], 1)}, Y ${num(w.at[1], 1)}.`,
          data: { thinnest_mm: thin, at: w.at },
          effects: [{ ui: "mark", at: w.at, from: w.from, to: w.to, label: `${mm(thin)} mm` }],
          card: [
            header("Thinnest section", "chart"),
            { type: "stats", items: [{ label: "Thinnest", value: `${mm(thin)} mm`, tone }] },
            { type: "keyValue", pairs: [["Where", `X ${num(w.at[0], 1)}, Y ${num(w.at[1], 1)}, Z ${num(w.at[2], 1)}`], ["Direction", what]] },
          ],
        };
      }
      case "summary": {
        const rows = this.features.slice(0, 6).map((f, i) => {
          const d = describeFeature(f, this.steps[i]);
          return { title: cap(`${i + 1}. ${d.title}`, 60), subtitle: cap(d.detail, 72) };
        });
        const more = this.features.length - rows.length;
        if (more > 0) rows[5] = { title: `+ ${more + 1} more steps`, subtitle: "Ask for the feature list in the app" };
        return {
          ...base,
          say: `${describeFeature(this.features[0]).title} with ${plural(this.features.length - 1, "more step")}: ${sizeText}, ${massText(grams)} in ${mat.name}.`,
          data: { steps: this.features.length, size, grams: round(grams, 0.01), holes: this.holeCount() },
          card: [header(cap(partName(this.features), 40), "list"), { type: "stats", items: [{ label: "Size", value: cap(`${mm(size[0])}×${mm(size[1])}×${mm(size[2])}`, 20) }, { label: "Mass", value: massText(grams) }] }, { type: "list", rows }],
        };
      }
    }
  }

  // ---------------------------------------------------------------- export

  private async export(formats: Extract<Command, { type: "export" }>["formats"], send?: string): Promise<ExecResult> {
    this.need();
    const name = partName(this.features);
    const files: ExportedFile[] = [];
    for (const format of [...new Set(formats)]) {
      try {
        files.push({ name: `${name}.${format}`, format, bytes: await this.kernel.exportFile(this.features, format) });
      } catch (e) {
        throw new Oops(e instanceof Error ? e.message : `The ${format.toUpperCase()} export failed.`);
      }
    }
    if (!files.length) throw new Oops("Which format? STL, STEP or DXF.");
    const kb = (n: number) => (n > 1024 * 1024 ? `${num(n / 1024 / 1024, 1)} MB` : `${num(n / 1024, 0) === "0" ? "1" : num(n / 1024, 0)} KB`);
    return {
      ok: true, type: "export", changed: false,
      say: `Exported ${files.map((f) => f.name).join(" and ")}.`,
      files,
      data: { send: send ?? null, files: files.map((f) => f.name) },
      card: [header("Exported", "file"), { type: "list", rows: files.map((f) => ({ icon: "file", title: cap(f.name, 60), trailing: kb(f.bytes.length) })) }],
    };
  }
}

const TOO_BIG = 5000;
/** Copies a pattern may make: more than this takes the kernel well over the time a spoken command may take. */
const PATTERN_MAX = 400;
const CIRCLE_MAX = 120;
/** Degrees the view turns when no amount is said. */
const ORBIT_DEFAULT = 45;

/** An angle in degrees as it is kept: in (-180, 180], so a quarter turn back is -90 and a full turn is 0. */
function turnOf(deg: number): number {
  let a = deg % 360;
  if (a > 180) a -= 360;
  if (a <= -180) a += 360;
  return round(a, 0.001) || 0;
}

/** Numbers can come from any route, typed JSON included: refuse the ones no part can use before anything is built. */
function checkNumbers(cmd: Command): void {
  const walk = (v: unknown, key: string): void => {
    if (typeof v === "number") {
      if (!Number.isFinite(v)) throw new Oops("I did not get a usable number there. Say it again with the size.");
      // Counts and angles have their own limits below; sizes in millimetres stop at a few metres.
      if (Math.abs(v) > TOO_BIG && !/^(n|nx|ny|count|step|ang|deg)$/.test(key)) throw new Oops(`${num(v, 0)} is more than 5 metres. Spoken Parts makes plates and brackets; use a size under ${TOO_BIG}.`);
    } else if (Array.isArray(v)) v.forEach((x) => walk(x, key));
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, k);
  };
  walk(cmd, "");
  const positive = (v: number | undefined, what: string) => {
    if (v !== undefined && !(v > 0)) throw new Oops(`The ${what} has to be more than zero.`);
  };
  switch (cmd.type) {
    case "create":
      if (cmd.holes?.count !== undefined && !(Number.isInteger(cmd.holes.count) && cmd.holes.count >= 1)) throw new Oops("Say how many holes: one, two or four.");
      return;
    case "hole":
      positive(cmd.depth, "depth");
      if (cmd.where.at === "corners") positive(cmd.where.inset, "distance from the edges");
      return;
    case "slot":
      positive(cmd.len, "slot length");
      positive(cmd.wid, "slot width");
      positive(cmd.depth, "depth");
      return;
    case "pocket":
      positive(cmd.w, "pocket size");
      positive(cmd.h, "pocket size");
      if (cmd.depth !== undefined && cmd.depth < 0) throw new Oops("The depth has to be more than zero.");
      if (cmd.r !== undefined && cmd.r < 0) throw new Oops("The corner radius cannot be below zero.");
      return;
    case "pattern":
      positive(cmd.dx, "spacing");
      positive(cmd.dy, "spacing");
      return;
    case "move":
      positive(cmd.dist, "distance");
      return;
    case "rotate":
      if (!cmd.deg) throw new Oops("By how many degrees? Say something like rotate it 90.");
      if (Math.abs(cmd.deg) > 3600) throw new Oops("That is more than ten full turns. Say an angle under 360 degrees.");
      return;
    case "orbit":
      if (cmd.deg !== undefined && !(cmd.deg > 0 && cmd.deg <= 360)) throw new Oops("Turn the view by an angle from 1 to 360 degrees.");
      return;
    case "undo":
    case "redo":
      if (cmd.n !== undefined && !(cmd.n >= 1)) throw new Oops(`Say how many steps to ${cmd.type}.`);
      return;
    case "goto":
      if (cmd.step !== undefined && !(Number.isInteger(cmd.step) && cmd.step >= 0)) throw new Oops('Say a whole step number, like "go back to step 3".');
      return;
    case "inspect":
      for (const b of cmd.bed ?? []) positive(b, "bed size");
      return;
    default:
      return;
  }
}

class ResizeInstead extends Error {
  constructor(public dim: BaseDim) {
    super("resize");
  }
}
