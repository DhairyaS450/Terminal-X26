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
export type InspectQuestion = "mass" | "size" | "fit" | "wall" | "volume" | "holes" | "summary";
export type ExportFormat = "stl" | "step" | "dxf";
export type BaseDim = "length" | "width" | "thickness" | "height" | "diameter";

export type Command =
  | {
      type: "create";
      shape: "plate" | "lbracket" | "disc";
      length?: number;
      width?: number;
      thickness?: number;
      height?: number;
      diameter?: number;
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
  | { type: "fillet"; r: number; edges: EdgeTarget; these?: boolean; aim?: OnIds }
  | { type: "chamfer"; d: number; edges: EdgeTarget; these?: boolean; aim?: OnIds }
  | { type: "kit"; what: "grid" | "nema17" | "nema23"; kit?: string; where: Where; face?: FaceTarget; aim?: OnIds }
  /** `scriptParam`: the name of a number in a script step's params. */
  | { type: "edit"; target: FeatureTarget; param?: string; value?: number; delta?: number; spec?: string; scriptParam?: string }
  | { type: "resize"; dim: BaseDim; value?: number; delta?: number }
  | { type: "delete"; target: FeatureTarget }
  /** "raise" and "lower" move along Z; only an object made by a script can go up or down. */
  | { type: "move"; target: FeatureTarget; dir: "left" | "right" | "up" | "down" | "raise" | "lower"; dist: number }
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
  | { type: "inspect"; q: InspectQuestion; material?: string; bed?: number[] }
  | { type: "material"; material: string }
  | { type: "kitset"; kit: string }
  | { type: "export"; formats: ExportFormat[]; send?: string }
  | { type: "select"; what: "clear" | EdgeClass }
  /** A picture of the part for whoever asked: the tab renders it, from `view` if given. */
  | { type: "look"; view?: ViewName }
  /** The part in numbers: steps with their values, faces and edges with indices to aim at. */
  | { type: "scene" }
  /** Add a step made by a replicad script (see ScriptFeature). `where` places `at`. */
  | { type: "script"; code: string; name?: string; params?: Record<string, number>; where?: Where; aim?: OnIds; mode?: ScriptMode; step?: number };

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
}
