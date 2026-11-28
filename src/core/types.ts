// Shared model: the parametric feature list, the structured commands every
// input route (dictation, fast intents, agent tools, hooks, typing) reduces
// to, and the geometry summary the kernel hands back.

export type Vec3 = [number, number, number];

/** A point on a face plus that face's outward normal. */
export interface Anchor {
  p: Vec3;
  n: Vec3;
}

/**
 * A reference to a planar face that survives rebuilds: the outward normal plus
 * a point stored both absolutely and as a fraction of the part's bounding box,
 * so the reference follows the part when an earlier step is resized.
 */
export interface FaceRef {
  p: Vec3;
  n: Vec3;
  rel: Vec3;
}

export interface EdgeRef {
  p: Vec3;
  d: Vec3;
  rel: Vec3;
}

/**
 * Named groups of edges. "vertical" is the outer corners of the outline (what
 * people call "the corners"); "outline" is the outer edges all round: the
 * corners plus the straight top and bottom edges of the outline.
 */
export type EdgeClass = "all" | "vertical" | "top" | "bottom" | "holes" | "outline";

export type EdgeSel = { mode: "class"; cls: EdgeClass } | { mode: "refs"; refs: EdgeRef[] };

export type HoleLayout =
  | { type: "corners"; inset: number; face: FaceRef }
  | { type: "center"; face: FaceRef }
  /** A bolt circle: n holes evenly spaced on a circle of diameter dia, centred on the face unless `at` says where. */
  | { type: "circle"; n: number; dia: number; face: FaceRef; at?: Vec3 };

interface FeatureBase {
  id: string;
}

export interface PlateFeature extends FeatureBase {
  kind: "plate";
  /** X extent ("length"). */
  w: number;
  /** Y extent ("width"). */
  d: number;
  /** Z extent ("thickness"). */
  t: number;
}

export interface BracketFeature extends FeatureBase {
  kind: "lbracket";
  /** Base leg length along X. */
  a: number;
  /** Upright height along Z. */
  b: number;
  /** Width along Y. */
  w: number;
  t: number;
}

export interface DiscFeature extends FeatureBase {
  kind: "disc";
  dia: number;
  t: number;
}

/**
 * A desk stand for a phone or tablet: a base on the desk, a short lip at the
 * front, and a back rest that leans away from it. One side profile, pushed
 * out to the width. The device sits in the gap between the lip and the rest.
 */
export interface StandFeature extends FeatureBase {
  kind: "stand";
  /** Width along Y: a little wider than the device. */
  w: number;
  /** How deep the base is on the desk, along X ("length"). */
  base: number;
  /** Length of the back rest, measured up its slope ("height"). */
  h: number;
  /** How far the rest leans back, in degrees up from the desk: 90 is upright. */
  ang: number;
  /** Height of the front lip above the base. */
  lip: number;
  /** Gap between the lip and the rest: the device's thickness plus its case. */
  gap: number;
  /** Wall thickness of base, lip and rest. */
  t: number;
}

export interface ExtrudeFeature extends FeatureBase {
  kind: "extrude";
  face: FaceRef;
  /** Positive adds material along the face normal, negative cuts into it. */
  dist: number;
}

export interface HoleFeature extends FeatureBase {
  kind: "hole";
  at?: Anchor[];
  layout?: HoleLayout;
  dia: number;
  /** e.g. "M4" when the size came from a screw size. */
  spec?: string;
  fit?: HoleFit;
  /** Undefined means through. */
  depth?: number;
  cbore?: { dia: number; depth: number };
  /** Countersink for a flat-head screw: diameter at the surface and the included angle in degrees. */
  csink?: { dia: number; angle: number };
  /** A short human tag such as "NEMA 17 bolts". */
  tag?: string;
}

export type HoleFit = "clearance" | "close" | "tap";

export interface SlotFeature extends FeatureBase {
  kind: "slot";
  at: Anchor;
  len: number;
  wid: number;
  /** Degrees, measured in the face's own axes. */
  ang: number;
  depth?: number;
}

export interface PocketFeature extends FeatureBase {
  kind: "pocket";
  at: Anchor;
  w: number;
  h: number;
  r: number;
  ang: number;
  depth?: number;
}

export interface PatternFeature extends FeatureBase {
  kind: "pattern";
  src: string;
  nx: number;
  ny: number;
  dx: number;
  dy: number;
  sx: 1 | -1;
  sy: 1 | -1;
  /** Where the copied step sits in the grid, counted from the first column and row (default 0): a centred seed of 3 sits at 1. */
  ox?: number;
  oy?: number;
}

export interface CircularPatternFeature extends FeatureBase {
  kind: "cpattern";
  src: string;
  n: number;
  center: Vec3;
}

export interface FilletFeature extends FeatureBase {
  kind: "fillet";
  sel: EdgeSel;
  r: number;
}

export interface ChamferFeature extends FeatureBase {
  kind: "chamfer";
  sel: EdgeSel;
  d: number;
}

export interface GridFeature extends FeatureBase {
  kind: "grid";
  face: FaceRef;
  pitch: number;
  dia: number;
  margin: number;
  kit: string;
}

/**
 * A step made by code: a replicad script that gets the part so far (`base`,
 * null when it is the first step), its own numbers (`params`) and the spot it
 * was pointed at (`at`). It reruns on every rebuild, so editing a number
 * before it, or one of its params, works as for any other step.
 *
 * With `mode` "add" or "cut" the script returns only its own body, an object,
 * and the kernel fuses it to the part or cuts it away. The kernel then knows
 * the body, so it can place it (`turns`, then `offset`) and copy it (`grid`,
 * `around`, `mirror`) before the boolean: the object moves, turns and
 * repeats without its code changing. With no mode ("replace", the old way)
 * the script returns the whole part and none of that applies.
 */
export interface ScriptFeature extends FeatureBase {
  kind: "script";
  name: string;
  code: string;
  params: Record<string, number>;
  at?: Anchor;
  mode?: ScriptMode;
  /** Turns of the body about its own middle, in order: degrees counterclockwise looking down the axis. */
  turns?: { axis: Axis; ang: number }[];
  /** Where the body is moved to after its turns, in millimetres. */
  offset?: Vec3;
  /** Copies in a grid along X and Y, the original counted, growing toward the middle of the part. */
  grid?: { nx: number; ny: number; dx: number; dy: number };
  /** Copies evenly around the part's vertical centre line, the original counted. */
  around?: number;
  /** Mirrored copies: "x" across the plane X = 0 (left to right), "y" across Y = 0 (front to back). */
  mirror?: ("x" | "y")[];
}

/** How a script step meets the part: "add" fuses its body, "cut" removes it, "replace" returns the whole part. */
export type ScriptMode = "add" | "cut" | "replace";

/**
 * The whole part turned about an axis through the middle of its bounding box,
 * then set back down: centred on X and Y, resting on Z = 0. Every step after it
 * builds on the turned part.
 */
export interface RotateFeature extends FeatureBase {
  kind: "rotate";
  axis: Axis;
  /** Degrees, counterclockwise looking down the axis from its positive end (from above, for Z). */
  ang: number;
}

export type Axis = "x" | "y" | "z";

export type Feature =
  | PlateFeature
  | BracketFeature
  | DiscFeature
  | StandFeature
  | ExtrudeFeature
  | HoleFeature
  | SlotFeature
  | PocketFeature
  | PatternFeature
  | CircularPatternFeature
  | FilletFeature
  | ChamferFeature
  | GridFeature
  | ScriptFeature
  | RotateFeature;

export type FeatureKind = Feature["kind"];

// ---------------------------------------------------------------- commands

/** Which feature a command talks about. */
export type FeatureTarget =
  | { by: "last" }
  | { by: "step"; step: number }
  /** The newest step of a kind, all of them, or the nth one made ("the second hole" is nth 2). */
  | { by: "kind"; kind: FeatureKind; all?: boolean; nth?: number }
  /**
   * "This": the step that made the face or edge under the cursor, or the selection.
   * `kind` is the noun that was said with it ("this hole"); when nothing is pointed at,
   * the newest step of that kind is meant (or all of them, for "these holes").
   */
  | { by: "pointer"; kind?: FeatureKind; all?: boolean };

export type Where =
  | { at: "pointer" }
  | { at: "center" }
  | { at: "corners"; inset?: number }
  | { at: "xy"; x: number; y: number };

export type EdgeTarget = "pointer" | EdgeClass;
export type FaceTarget = "pointer" | "top" | "bottom" | "front" | "back" | "left" | "right";

/**
 * Faces and edges named by their index in the current geometry (as the scene
 * summary lists them), in place of the mouse: `face` stands for the face under
 * the cursor, `edges` for the selected edges. Indices change whenever the part
 * changes, so they only mean something right after a scene summary.
 */
export interface OnIds {
  face?: number;
  edges?: number[];
}

/** How the part turns on screen: left and right about the vertical, up and down toward or away from the viewer. */
export type OrbitDir = "left" | "right" | "up" | "down";

export type ViewName = "top" | "bottom" | "front" | "back" | "left" | "right" | "iso" | "flip" | "fit";
export type InspectQuestion = "mass" | "size" | "fit" | "wall" | "volume" | "holes" | "summary" | "parameters";
export type ExportFormat = "stl" | "step" | "dxf";
export type BaseDim = "length" | "width" | "thickness" | "height" | "diameter" | "angle" | "lip" | "gap";

/** How the part will be made. Each one has its own limits (src/core/dfm.ts). */
export type Process = "fdm" | "laser" | "cnc";

export type IssueRule =
  | "tip_over"
  | "flex"
  | "load"
  | "thin_wall"
  | "hole_edge"
  /** A fastener hole cut to its nominal size: no bolt clearance (printing) or kerf allowance (laser). */
  | "hole_fit"
  | "small_hole"
  | "sharp_corner"
  | "narrow_slot"
  | "overhang"
  | "bed_fit"
  | "flat_only";

/** A one-phrase repair: commands that run through the same path as speech, so undo works. */
export interface IssueFix {
  /** Button text: "Lengthen the base to 115". */
  label: string;
  commands: Command[];
}

/** Something about the design that physics or the workshop will not forgive. */
export interface DesignIssue {
  /** Stable for the same problem on the same step, so the list does not flicker. */
  id: string;
  rule: IssueRule;
  /** error: it will fail. warn: it will probably disappoint. info: worth knowing. */
  severity: "error" | "warn" | "info";
  /** "physics" (it tips, bends, breaks) or "making" (the process cannot do it). */
  group: "physics" | "making";
  /** Short: "Tips over at a light tap". */
  title: string;
  /** One sentence, safe to read aloud: what is wrong and by how much. */
  say: string;
  /** Measured against allowed: "0.4 N to tip · needs 1.5 N". */
  detail: string;
  /** 1-based step that causes it, when one does. */
  step?: number;
  /** Where to point on the part. */
  at?: Vec3;
  from?: Vec3;
  to?: Vec3;
  fix?: IssueFix;
  /** The hardware linter's rule code ("MIN_WALL_THICKNESS"), for findings that came from it. */
  code?: string;
  /** Faces and edges of the current solid the finding is about: they glow red in the viewport. */
  faces?: number[];
  edges?: number[];
  /** Feature id of the step it is about. */
  feature?: string;
}

export type Command =
  | {
      type: "create";
      shape: "plate" | "lbracket" | "disc" | "stand";
      length?: number;
      width?: number;
      thickness?: number;
      height?: number;
      diameter?: number;
      /** Stand only: lean of the back rest in degrees, lip height, and the gap the device sits in. */
      angle?: number;
      lip?: number;
      gap?: number;
      /** Stand only: what it holds, which sets the default sizes. */
      device?: "phone" | "tablet";
      holes?: { count?: number; spec?: string; dia?: number };
    }
  /** `these`: the sentence said these/those, so a selected face wins over the face under the cursor. */
  | { type: "extrude"; dist: number; face: FaceTarget; these?: boolean; aim?: OnIds }
  | {
      type: "hole";
      spec?: string;
      dia?: number;
      fit?: HoleFit;
      cbore?: boolean;
      /** A 90 degree countersink for a flat-head screw. */
      csink?: boolean;
      depth?: number;
      where: Where;
      /** A named face to put it on, so nothing has to be pointed at. */
      face?: FaceTarget;
      /** A bolt circle: n holes on a circle of this diameter around `where`. */
      circle?: { n: number; dia: number };
      aim?: OnIds;
    }
  | { type: "slot"; len?: number; wid?: number; ang?: number; depth?: number; where: Where; face?: FaceTarget; aim?: OnIds }
  | { type: "pocket"; w?: number; h?: number; depth?: number; r?: number; where: Where; face?: FaceTarget; aim?: OnIds }
  | { type: "pattern"; nx: number; ny: number; dx?: number; dy?: number; target?: FeatureTarget }
  | { type: "cpattern"; n: number; target?: FeatureTarget }
  /** `these: false`: the sentence said this/that, so the edge or face under the cursor wins over a selection. */
  /** `auto`: no size was said ("round off the corners a bit"): the session picks one, or grows the fillet already there. */
  | { type: "fillet"; r: number; edges: EdgeTarget; these?: boolean; auto?: boolean; aim?: OnIds }
  | { type: "chamfer"; d: number; edges: EdgeTarget; these?: boolean; aim?: OnIds }
  | { type: "kit"; what: "grid" | "nema17" | "nema23"; kit?: string; where: Where; face?: FaceTarget; aim?: OnIds }
  /**
   * `dir`: "make that hole bigger" with no number: +1 is bigger, -1 smaller; the session picks the step and says the new size.
   * `big`: "a lot bigger", "much deeper": a clearly bigger step than plain "bigger".
   * `fit`: change a hole to clearance, close or tapped at the same screw size. `csink` / `cbore`: give a hole that head.
   * `scriptParam`: the name of a number in a script step's params.
   */
  | { type: "edit"; target: FeatureTarget; param?: string; value?: number; delta?: number; spec?: string; dir?: 1 | -1; big?: boolean; fit?: HoleFit; csink?: boolean; cbore?: boolean; scriptParam?: string }
  /** `dir`: "make it thicker" with no number: +1 grows, -1 shrinks; the session picks the step and says the new size. */
  /** `big`: "a lot thicker": a clearly bigger step. `times`: "twice as thick", "half as long". */
  | { type: "resize"; dim: BaseDim; value?: number; delta?: number; dir?: 1 | -1; big?: boolean; times?: number }
  /** "Another one here", "one more", "same again": the newest hole, slot, pocket or kit step again, at `where` (default: the pointer). */
  | { type: "repeat"; where?: Where }
  /**
   * The parts shelf. Starting a new part never throws the old one away: it is kept on the shelf.
   * open: part number `n` (1-based); next/prev: step along the shelf; delete: part `n`, or the open one; list: say what is on the shelf.
   */
  | { type: "part"; op: "open" | "next" | "prev" | "delete" | "list"; n?: number; kind?: "plate" | "lbracket" | "disc" | "stand" }
  | { type: "delete"; target: FeatureTarget }
  /**
   * "raise" and "lower" move along Z; only an object made by a script can go up or down.
   * `to`: "move that hole here": to a place instead of by a distance (dir and dist are then unused).
   */
  | { type: "move"; target: FeatureTarget; dir: "left" | "right" | "up" | "down" | "raise" | "lower"; dist: number; to?: Where }
  /** A mirrored copy of an object made by a script, across the middle of the part. */
  | { type: "mirror"; axis: "x" | "y"; target?: FeatureTarget }
  /**
   * Turn the part itself: with no target, the whole part about `axis` (default Z), as a step of its own;
   * with a target, a slot or pocket spun in place on its face. Degrees counterclockwise, see RotateFeature.
   */
  | { type: "rotate"; deg: number; axis?: Axis; target?: FeatureTarget }
  | { type: "undo"; n?: number }
  | { type: "redo"; n?: number }
  | { type: "goto"; step?: number; before?: FeatureKind }
  | { type: "reset" }
  | { type: "view"; view: ViewName }
  | { type: "display"; mode: "wireframe" | "xray" | "shaded" | "dimensions" | "grid"; on?: boolean }
  | { type: "section"; on: boolean; axis?: "x" | "y" | "z" }
  | { type: "zoom"; dir: "in" | "out" }
  | { type: "spin"; on: boolean }
  /** Turn the camera around the part. `dir` is the way the part turns on screen; `deg` defaults to 45. */
  | { type: "orbit"; dir: OrbitDir; deg?: number }
  /**
   * `about` narrows a summary: the material, the kit, the steps, one step (`step`), how many of a `kind`, or the hole meant.
   */
  | { type: "inspect"; q: InspectQuestion; material?: string; bed?: number[]; about?: "material" | "kit" | "steps" | "step" | "count" | "hole"; step?: number; kind?: FeatureKind }
  | { type: "material"; material: string }
  | { type: "kitset"; kit: string }
  | { type: "export"; formats: ExportFormat[]; send?: string }
  | { type: "select"; what: "clear" | EdgeClass }
  /** A picture of the part for whoever asked: the tab renders it, from `view` if given. */
  | { type: "look"; view?: ViewName }
  /** The part in numbers: steps with their values, faces and edges with indices to aim at. */
  | { type: "scene" }
  /** Add a step made by a replicad script (see ScriptFeature). `where` places `at`. */
  | { type: "script"; code: string; name?: string; params?: Record<string, number>; where?: Where; aim?: OnIds; mode?: ScriptMode; step?: number }
  /** Run the design checks (physics and the chosen way of making it) and say what is wrong. */
  | { type: "check"; process?: Process }
  /**
   * Repair what the checks found: one rule, the worst one (default), or everything that has a repair.
   * `process`: switch to that way of making it first ("fix it for laser cutting"); that is Auto-Fix, so it repairs everything.
   */
  | { type: "fix"; rule?: IssueRule; all?: boolean; process?: Process }
  /** Choose how the part will be made; the checks follow. */
  | { type: "process"; process: Process }
  /** Set one named parameter ("angle", "hole1_diameter") to a value, or nudge it. */
  | { type: "param"; name: string; value?: number; delta?: number }
  /**
   * Bring in a part that was worked out somewhere else (a drawing turned into steps).
   * It becomes a new part on the shelf, with every step editable.
   */
  | { type: "adopt"; features: Feature[]; name?: string; note?: string }
  /** Take a picture of the part as it is on screen, after moving the camera to the named view when there is one. */
  | { type: "snapshot"; view?: ViewName };

export type CommandType = Command["type"];

// ---------------------------------------------------------------- geometry

export interface FaceMeta {
  type: "plane" | "cylinder" | "other";
  /** Outward normal at the face centre (planar faces: everywhere). */
  n: Vec3;
  c: Vec3;
  area: number;
  /** Indices into PartGeometry.edges of this face's boundary. */
  edges: number[];
  /** Axis-aligned extent of the face. */
  min: Vec3;
  max: Vec3;
}

export interface EdgeMeta {
  type: "line" | "circle" | "other";
  mid: Vec3;
  /** Unit direction for lines; the circle's axis is not needed, so [0,0,0] otherwise. */
  dir: Vec3;
  len: number;
  /** For circles. */
  r?: number;
  center?: Vec3;
  closed: boolean;
  /** A seam: both sides are the same face (the stitch line of a cylinder). Never a real corner. */
  seam: boolean;
}

export interface PartGeometry {
  vertices: Float32Array;
  normals: Float32Array;
  triangles: Uint32Array;
  /** start/count index into `triangles`; `face` indexes `faces`. */
  faceGroups: { start: number; count: number; face: number }[];
  lines: Float32Array;
  /** start/count in points (not floats) into `lines`; `edge` indexes `edges`. */
  edgeGroups: { start: number; count: number; edge: number }[];
  faces: FaceMeta[];
  edges: EdgeMeta[];
  /** For each face, the index into the feature list of the step that made it. */
  faceStep?: number[];
  min: Vec3;
  max: Vec3;
  volume: number;
  area: number;
}

export interface StepStatus {
  id: string;
  ok: boolean;
  error?: string;
  /** How many discrete instances the step produced (holes in a pattern, edges in a fillet). */
  count?: number;
}

export interface BuildResult {
  geometry: PartGeometry | null;
  steps: StepStatus[];
  ms: number;
}

export interface WallReport {
  min: number;
  at: Vec3;
  from: Vec3;
  to: Vec3;
}

export interface ExportedFile {
  name: string;
  format: ExportFormat;
  bytes: Uint8Array;
}

export interface Kernel {
  build(features: Feature[]): Promise<BuildResult>;
  wall(features: Feature[]): Promise<WallReport | null>;
  exportFile(features: Feature[], format: ExportFormat): Promise<Uint8Array>;
}

// ---------------------------------------------------------------- pointer

export type Pick =
  | { kind: "face"; face: number; point: Vec3 }
  /** `face`/`facePoint`, when the viewport knows them: the face and point under the cursor beside the edge. */
  | { kind: "edge"; edge: number; point: Vec3; face?: number; facePoint?: Vec3 };

/** What the mouse is "saying" at the moment a command is spoken. */
export interface PointerContext {
  hover: Pick | null;
  selection: { faces: number[]; edges: number[] };
  /** Nothing is under the cursor, but this face is within a few pixels: the cursor is just off the part. */
  near?: { face: number; point: Vec3 };
}

export const NO_POINTER: PointerContext = { hover: null, selection: { faces: [], edges: [] } };

// ---------------------------------------------------------------- results

export type GlanceBlock = Record<string, unknown> & { type: string };

export type UiEffect =
  | { ui: "view"; view: ViewName }
  | { ui: "display"; mode: "wireframe" | "xray" | "shaded" | "dimensions" | "grid"; on?: boolean }
  | { ui: "section"; on: boolean; axis: "x" | "y" | "z" }
  | { ui: "zoom"; dir: "in" | "out" }
  | { ui: "spin"; on: boolean }
  | { ui: "orbit"; dir: OrbitDir; deg: number }
  | { ui: "mark"; at: Vec3; from?: Vec3; to?: Vec3; label: string }
  | { ui: "clearSelection" }
  | { ui: "selectEdges"; edges: number[] };

export interface ExecResult {
  ok: boolean;
  type: CommandType;
  /** One short sentence, safe to read aloud. */
  say: string;
  /** True when the feature list changed. */
  changed: boolean;
  card?: GlanceBlock[];
  effects?: UiEffect[];
  files?: ExportedFile[];
  data?: Record<string, unknown>;
  /** A design problem this change brought in, in one sentence ("Heads up: ..."). */
  alert?: string;
}
