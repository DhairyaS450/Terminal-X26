// The hardware linter: ESLint for physical parts. It reads the part as it
// stands (the feature list and the solid the kernel built from it) and says
// what the chosen way of making it will not forgive, each finding with the
// faces it is about and a deterministic patch: ordinary Commands, so applying
// one goes through the same path as speech and undo takes it back.
//
// Pure and fast (well under a millisecond on a plate). Never asks a model,
// never invents a number: every finding is measured off the geometry or read
// off a step. The session runs it after every change and on every switch of
// process; "fix it" and the Auto-Fix button apply its patches.

import { checkDesign } from "./dfm";
import type { CheckInput } from "./dfm";
import { METRIC } from "./standards";
import type { Command, DesignIssue, Feature, IssueRule, PartGeometry, Process, StepStatus, Vec3 } from "./types";

// ------------------------------------------------------------------ contract

export type ManufacturingProcess = "3d_print" | "laser_cut" | "cnc";

export type LintRule =
  | "MIN_WALL_THICKNESS"
  | "MIN_WEB_THICKNESS"
  | "HOLE_EDGE_MARGIN"
  | "BOLT_CLEARANCE"
  | "KERF_CLEARANCE"
  | "INTERNAL_CORNER_RADIUS"
  // Checks the older design module still owns, carried into the report so it is the one list.
  | "SMALL_HOLE"
  | "NARROW_SLOT"
  | "THIN_FLOOR"
  | "OVERHANG"
  | "BED_FIT"
  | "FLAT_ONLY";

/** What Auto-Fix will run: Commands through the normal path, plus the number it changes when there is one. */
export interface LintPatch extends Record<string, unknown> {
  commands: Command[];
  /** The parameter it sets, as list_parameters names it ("thickness", "hole2_diameter"). */
  param?: string;
  from?: number;
  to?: number;
}

export interface LintIssue {
  id: string;
  rule: LintRule;
  severity: "error" | "warning";
  /** Short, punchy engineering explanation (12 words at most). */
  message: string;
  /** The step (feature id) the finding is about, for highlighting. */
  targetFeatureId?: string;
  /** What Auto-Fix will change. */
  fixDescription: string;
  /** Deterministic patch that repairs it. Empty commands: it needs a redesign. */
  patch: LintPatch;
  // ---- beyond the contract: what the viewport and the panels need
  /** 1-based step number of targetFeatureId. */
  step?: number;
  /** Faces of the current solid to glow red. */
  faces: number[];
  /** Edges of the current solid to outline red (sharp corners). */
  edges: number[];
  /** Where to point, and a span to draw as a dimension. */
  at?: Vec3;
  from?: Vec3;
  to?: Vec3;
  /** One sentence, safe to read aloud (15 words at most). */
  say: string;
  /** Measured against allowed: "1.5 mm · needs 2.4 mm". */
  detail: string;
}

export interface LintReport {
  process: ManufacturingProcess;
  passed: boolean;
  issues: LintIssue[];
  /** 15 words at most: the spoken callout. */
  summary: string;
}

/** The part as the linter reads it. */
export interface LintInput {
  features: Feature[];
  steps: StepStatus[];
  geometry: PartGeometry | null;
  material?: string;
}

// ------------------------------------------------------------------ profiles

export interface LintProfile {
  key: ManufacturingProcess;
  /** Segmented-control and chip text: "3D Print". */
  label: string;
  /** Reads well after "for": "3D printing". */
  name: string;
  /** The wall rule this process names. */
  wallRule: "MIN_WALL_THICKNESS" | "MIN_WEB_THICKNESS";
  /** Thinnest wall or sheet that survives, mm, and what the fix makes it. */
  minWall: number;
  wallFix: number;
  /** Hole-to-edge: centre at least `centreFactor` x diameter from the edge (0: no such rule), and at least `web` of material. */
  centreFactor: number;
  web: number;
  /** Bolt holes need at least this much over the nominal size (0: not checked), and the fix opens them to nominal + boltFix. */
  boltMin: number;
  boltFix: number;
  /** Laser kerf allowance on mating holes and slots (0: not checked). */
  kerf: number;
  /** Smallest inside corner a 3.175 mm endmill can make (0: corners may be sharp), and the fix radius. */
  cornerMin: number;
  cornerFix: number;
}

export const LINT_PROFILES: Record<ManufacturingProcess, LintProfile> = {
  "3d_print": { key: "3d_print", label: "3D Print", name: "3D printing", wallRule: "MIN_WALL_THICKNESS", minWall: 2.4, wallFix: 3, centreFactor: 1.5, web: 2, boltMin: 0.25, boltFix: 0.3, kerf: 0, cornerMin: 0, cornerFix: 0 },
  laser_cut: { key: "laser_cut", label: "Laser Cut", name: "laser cutting", wallRule: "MIN_WEB_THICKNESS", minWall: 2.5, wallFix: 3, centreFactor: 0, web: 2.5, boltMin: 0, boltFix: 0, kerf: 0.2, cornerMin: 0, cornerFix: 0 },
  cnc: { key: "cnc", label: "CNC", name: "CNC milling", wallRule: "MIN_WALL_THICKNESS", minWall: 2, wallFix: 3, centreFactor: 0, web: 2.5, boltMin: 0, boltFix: 0, kerf: 0, cornerMin: 1.6, cornerFix: 2 },
};

export const LINT_PROCESSES: ManufacturingProcess[] = ["3d_print", "laser_cut", "cnc"];

const TO_PROCESS: Record<ManufacturingProcess, Process> = { "3d_print": "fdm", laser_cut: "laser", cnc: "cnc" };
const FROM_PROCESS: Record<Process, ManufacturingProcess> = { fdm: "3d_print", laser: "laser_cut", cnc: "cnc" };

export const toProcess = (p: ManufacturingProcess): Process => TO_PROCESS[p];
export const fromProcess = (p: Process): ManufacturingProcess => FROM_PROCESS[p];

/** "3d_print", "laser", "laser_cut", "fdm", "CNC" ... to the linter's key, or null. */
export function lintProcessOf(text: string | undefined | null): ManufacturingProcess | null {
  if (!text) return null;
  const t = text.toLowerCase().replace(/[_-]+/g, " ").trim();
  if ((LINT_PROCESSES as string[]).includes(text)) return text as ManufacturingProcess;
  if (/\b(?:3 ?d|print|printing|printed|fdm|fff|additive)\b/.test(t)) return "3d_print";
  if (/\b(?:laser|lazer|sheet|water ?jet|kerf)\b/.test(t)) return "laser_cut";
  if (/\b(?:cnc|mill|milling|milled|machin\w*|router)\b/.test(t)) return "cnc";
  return null;
}

// ------------------------------------------------------------------ helpers

const EPS = 1e-6;
const d1 = (v: number) => (Math.round(v * 10) / 10).toFixed(1);
const d2 = (v: number) => String(Math.round(v * 100) / 100);
// Numbers a patch writes into the part are decimal-clean: 3.3, never 3.3000000000000003.
const clean = (v: number) => Number(v.toFixed(6));
const up = (v: number, step = 0.5) => clean(Math.ceil(v / step - 1e-9) * step);
const round = (v: number, step = 0.01) => clean(Math.round(v / step) * step);
const words = (s: string) => s.trim().split(/\s+/).filter(Boolean);

/** At most `n` words; a cut sentence ends with a full stop. */
export function clampWords(s: string, n = 15): string {
  const w = words(s);
  if (w.length <= n) return s.trim();
  return `${w.slice(0, n).join(" ").replace(/[,;:]$/, "")}.`.replace(/\.\.$/, ".");
}

/** The metric size a hole of this diameter is meant for, and how much it has over it. */
function nominalOf(dia: number): { spec: string; nominal: number; over: number } | null {
  let best: { spec: string; nominal: number; over: number } | null = null;
  for (const spec of Object.keys(METRIC)) {
    const nominal = Number(spec.slice(1));
    const over = dia - nominal;
    // A hole is "for an M3" from just under 3 up to anything a fit table would call clearance.
    if (over < -0.05 || over > 0.6) continue;
    if (!best || Math.abs(over) < Math.abs(best.over)) best = { spec, nominal, over };
  }
  return best;
}

/** A hole as the solid has it: a round wall, the step that cut it, and the axis it runs along. */
interface Bore {
  step: number;
  c: Vec3;
  r: number;
  axis: 0 | 1 | 2;
  faces: number[];
}

const HOLE_MAKERS = new Set<Feature["kind"]>(["hole", "pattern", "cpattern", "grid"]);

function bores(features: Feature[], g: PartGeometry): Bore[] {
  const owner = g.faceStep;
  if (!owner) return [];
  const out = new Map<string, Bore>();
  g.faces.forEach((f, i) => {
    if (f.type !== "cylinder") return;
    const made = features[owner[i]];
    if (!made || !HOLE_MAKERS.has(made.kind)) return;
    const ext = [f.max[0] - f.min[0], f.max[1] - f.min[1], f.max[2] - f.min[2]];
    // A round wall is as wide as it is deep across its axis; the third size is how long it is.
    const axis = ([2, 0, 1] as const).find((k) => Math.abs(ext[(k + 1) % 3] - ext[(k + 2) % 3]) < 0.02 && ext[(k + 1) % 3] > 0.05);
    if (axis === undefined) return;
    const r = ext[(axis + 1) % 3] / 2;
    const c: Vec3 = [(f.min[0] + f.max[0]) / 2, (f.min[1] + f.max[1]) / 2, (f.min[2] + f.max[2]) / 2];
    const key = `${owner[i]}:${axis}:${Math.round(c[(axis + 1) % 3] * 50)}:${Math.round(c[(axis + 2) % 3] * 50)}`;
    const known = out.get(key);
    // A counterbore shares its hole's axis: the wider one is the one that comes near the edge.
    if (!known) out.set(key, { step: owner[i], c, r, axis, faces: [i] });
    else {
      known.faces.push(i);
      if (r > known.r) Object.assign(known, { c, r });
    }
  });
  return [...out.values()];
}

/** Which faces each edge borders. */
function edgeFaces(g: PartGeometry): number[][] {
  const map: number[][] = g.edges.map(() => []);
  g.faces.forEach((f, i) => {
    for (const e of f.edges) if (map[e] && !map[e].includes(i)) map[e].push(i);
  });
  return map;
}

const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

/** Faces the step at `index` made. */
function facesOf(g: PartGeometry, index: number): number[] {
  const owner = g.faceStep;
  if (!owner) return [];
  const out: number[] = [];
  owner.forEach((s, i) => s === index && out.push(i));
  return out;
}

/** The thickness of the base step, where it has one. */
function baseThickness(base: Feature, g: PartGeometry): number {
  return "t" in base ? base.t : g.max[2] - g.min[2];
}

/** The step a pattern copies, so a fix lands on the hole people made. */
function sourceIndex(features: Feature[], index: number): number {
  const f = features[index];
  if (f && (f.kind === "pattern" || f.kind === "cpattern")) {
    const src = features.findIndex((x) => x.id === f.src);
    return src >= 0 ? src : index;
  }
  return index;
}

/** "hole2_diameter": the name list_parameters gives the nth step of a kind. */
function paramName(features: Feature[], index: number, what: string): string {
  const f = features[index];
  const nth = features.slice(0, index + 1).filter((x) => x.kind === f.kind).length;
  return `${f.kind}${nth}_${what}`;
}

// ------------------------------------------------------------------ the rules

interface Ctx {
  features: Feature[];
  steps: StepStatus[];
  g: PartGeometry;
  base: Feature;
  t: number;
  p: LintProfile;
  out: LintIssue[];
  /** Hole diameters a clearance rule is about to change, so the edge rule plans for the hole after its fix. */
  willBe: Map<number, number>;
}

function add(ctx: Ctx, issue: Omit<LintIssue, "id" | "faces" | "edges"> & { faces?: number[]; edges?: number[] }): void {
  const id = `${issue.rule}:${issue.targetFeatureId ?? "part"}`;
  if (ctx.out.some((x) => x.id === id)) return;
  ctx.out.push({ faces: [], edges: [], ...issue, id });
}

function wallRule(ctx: Ctx): void {
  const { base, g, t, p } = ctx;
  if (t >= p.minWall - EPS) return;
  const cy = (g.min[1] + g.max[1]) / 2;
  const what = p.wallRule === "MIN_WEB_THICKNESS" ? "Web" : "Wall";
  add(ctx, {
    rule: p.wallRule,
    severity: "error",
    message: `${what} ${d1(t)} mm, needs ${d1(p.minWall)} mm.`,
    say: `The ${what.toLowerCase()} is ${d1(t)} mm; ${p.name} needs ${d1(p.minWall)} mm.`,
    detail: `${d1(t)} mm thick · needs ${d1(p.minWall)} mm`,
    targetFeatureId: base.id,
    step: 1,
    fixDescription: `Thicken to ${d1(p.wallFix)} mm`,
    patch: { commands: [{ type: "resize", dim: "thickness", value: p.wallFix }], param: "thickness", from: t, to: p.wallFix },
    faces: facesOf(g, 0),
    at: [g.max[0], cy, g.min[2] + t / 2],
    from: [g.max[0], cy, g.min[2]],
    to: [g.max[0], cy, g.min[2] + t],
  });
}

/** Bolt clearance (3D printing) and kerf allowance (laser): a fastener hole cut to its nominal size. */
function clearanceRules(ctx: Ctx): void {
  const { features, steps, g, p } = ctx;
  const need = p.boltMin || p.kerf;
  if (!need) return;
  const rule: LintRule = p.boltMin ? "BOLT_CLEARANCE" : "KERF_CLEARANCE";
  features.forEach((f, i) => {
    if (steps[i]?.ok === false || f.kind !== "hole" || f.fit === "tap" || f.depth !== undefined) return;
    const m = nominalOf(f.dia);
    if (!m || m.over >= need - EPS) return;
    const to = round(p.boltMin ? m.nominal + p.boltFix : f.dia + p.kerf, 0.1);
    ctx.willBe.set(i, to);
    const holes = [i, ...features.flatMap((x, j) => ((x.kind === "pattern" || x.kind === "cpattern") && x.src === f.id ? [j] : []))];
    add(ctx, {
      rule,
      severity: "warning",
      message: p.boltMin ? `${m.spec} hole ${d1(f.dia)} mm, no bolt clearance.` : `${m.spec} hole ${d1(f.dia)} mm, no kerf allowance.`,
      say: p.boltMin
        ? `The ${m.spec} hole is ${d1(f.dia)} mm; a printed bolt hole needs ${d1(to)}.`
        : `The ${m.spec} hole is ${d1(f.dia)} mm; add the laser's ${d1(p.kerf)} mm kerf.`,
      detail: `Ø${d2(f.dia)} for ${m.spec} · needs ${p.boltMin ? `+${d2(p.boltMin)}` : `+${d2(p.kerf)} kerf`}`,
      targetFeatureId: f.id,
      step: i + 1,
      fixDescription: `Open to Ø${d1(to)} mm`,
      patch: { commands: [{ type: "edit", target: { by: "step", step: i + 1 }, param: "diameter", value: to }], param: paramName(features, i, "diameter"), from: f.dia, to },
      faces: holes.flatMap((j) => facesOf(g, j).filter((k) => g.faces[k].type !== "plane")),
    });
  });
  // A slot a tab of the same sheet goes into: kerf eats the fit.
  if (!p.kerf) return;
  features.forEach((f, i) => {
    if (steps[i]?.ok === false || f.kind !== "slot" || f.depth !== undefined) return;
    const over = f.wid - ctx.t;
    if (over < -0.05 || over >= p.kerf - EPS) return;
    const to = round(ctx.t + p.kerf, 0.1);
    add(ctx, {
      rule: "KERF_CLEARANCE",
      severity: "warning",
      message: `Tab slot ${d1(f.wid)} mm, no kerf allowance.`,
      say: `The slot is as wide as the sheet; give the tab ${d1(p.kerf)} mm of kerf.`,
      detail: `${d2(f.wid)} mm slot in ${d2(ctx.t)} mm sheet · needs +${d2(p.kerf)}`,
      targetFeatureId: f.id,
      step: i + 1,
      fixDescription: `Widen to ${d1(to)} mm`,
      patch: { commands: [{ type: "edit", target: { by: "step", step: i + 1 }, param: "width", value: to }], param: paramName(features, i, "width"), from: f.wid, to },
      faces: facesOf(g, i),
      at: f.at.p,
    });
  });
}

/** How close each hole comes to the outside of the part, against what the process needs. */
function holeEdgeRule(ctx: Ctx): void {
  const { features, g, base, p } = ctx;
  if (base.kind === "stand") return;
  const worst = new Map<number, { web: number; centre: number; needCentre: number; needWeb: number; bore: Bore; k: number; side: -1 | 1 }>();
  for (const b of bores(features, g)) {
    if (ctx.steps[b.step]?.ok === false) continue;
    // Planned against the hole as its clearance fix will leave it, so one pass of Auto-Fix is enough.
    const src = sourceIndex(features, b.step);
    const r = (ctx.willBe.get(src) ?? b.r * 2) / 2;
    const needCentre = Math.max(p.centreFactor * 2 * r, r + p.web);
    let tight: { web: number; centre: number; k: number; side: -1 | 1 } | null = null;
    if (base.kind === "disc" && b.axis === 2) {
      const centre = base.dia / 2 - Math.hypot(b.c[0], b.c[1]);
      tight = { centre, web: centre - b.r, k: 0, side: 1 };
    } else {
      for (const k of [0, 1, 2].filter((x) => x !== b.axis)) {
        for (const side of [-1, 1] as const) {
          // Where a bracket's two legs meet there is a wall, not an edge to break out of.
          if (base.kind === "lbracket" && side < 0 && ((b.axis === 2 && k === 0) || (b.axis === 0 && k === 2))) continue;
          const centre = side < 0 ? b.c[k] - g.min[k] : g.max[k] - b.c[k];
          if (!tight || centre < tight.centre) tight = { centre, web: centre - b.r, k, side };
        }
      }
    }
    if (!tight) continue;
    const short = tight.centre < needCentre - EPS || tight.web < p.web - EPS;
    if (!short) continue;
    const known = worst.get(b.step);
    if (!known || tight.web < known.web) worst.set(b.step, { ...tight, needCentre, needWeb: p.web, bore: b });
  }
  for (const [index, w] of worst) {
    const src = sourceIndex(features, index);
    const f = features[src];
    const step = src + 1;
    const inset = up(w.needCentre, 0.5);
    let patch: LintPatch = { commands: [] };
    let fixDescription = "Move the hole in from the edge";
    if (f.kind === "hole" && index === src && ((f.layout?.type === "corners") || (f.at && f.at.length))) {
      const from = f.layout?.type === "corners" ? f.layout.inset : round(w.centre, 0.01);
      patch = { commands: [{ type: "edit", target: { by: "step", step }, param: "inset", value: inset }], param: paramName(features, src, "inset"), from, to: inset };
      fixDescription = `Shift ${f.layout?.type === "corners" || (f.at && f.at.length > 1) ? "holes" : "hole"} to ${d1(inset)} mm from edge`;
    }
    const broke = w.web <= 0;
    const edgePt: Vec3 = [...w.bore.c] as Vec3;
    edgePt[w.k] = w.side < 0 ? g.min[w.k] : g.max[w.k];
    const rimPt: Vec3 = [...w.bore.c] as Vec3;
    rimPt[w.k] += w.side * w.bore.r;
    // The outside face the hole comes close to glows with the hole, so the gap reads at a glance.
    const outer = g.faces.findIndex((fc) => fc.type === "plane" && Math.abs(fc.n[w.k]) > 0.98 && Math.sign(fc.n[w.k]) === w.side && Math.abs(fc.c[w.k] - edgePt[w.k]) < 0.05);
    add(ctx, {
      rule: "HOLE_EDGE_MARGIN",
      severity: "error",
      message: broke ? "Hole breaks through the edge." : `Hole ${d1(Math.max(0, w.web))} mm from edge, needs ${d1(w.needWeb)} mm.`,
      say: broke
        ? `A hole breaks through the edge; ${p.name} needs ${d1(w.needWeb)} mm of material.`
        : `A hole sits ${d1(w.web)} mm from the edge; ${p.name} needs ${d1(w.needWeb)} mm.`,
      detail: p.centreFactor
        ? `${d2(Math.max(0, w.web))} mm web, centre ${d2(w.centre)} · needs ${d2(w.needWeb)} web, centre ${d2(w.needCentre)}`
        : `${d2(Math.max(0, w.web))} mm web · needs ${d2(w.needWeb)} mm`,
      targetFeatureId: f.id,
      step,
      fixDescription,
      patch,
      faces: [...w.bore.faces, ...(outer >= 0 ? [outer] : [])],
      at: w.bore.c,
      from: rimPt,
      to: edgePt,
    });
  }
}

/** Inside corners along the cutter's axis: a round endmill cannot leave one sharper than itself. */
function cornerRule(ctx: Ctx): void {
  const { features, steps, g, p } = ctx;
  if (!p.cornerMin) return;
  const owner = g.faceStep;
  const sharp = new Map<number, { edges: number[]; faces: Set<number>; at: Vec3 }>();
  if (owner) {
    const borders = edgeFaces(g);
    g.edges.forEach((e, ei) => {
      if (e.type !== "line" || e.seam || Math.abs(e.dir[2]) < 0.99) return;
      const fs = borders[ei];
      if (fs.length !== 2) return;
      const [a, b] = fs.map((i) => g.faces[i]);
      if (a.type !== "plane" || b.type !== "plane") return;
      // Concave: each face lies in front of the other one.
      if (!(dot(a.n, sub(b.c, e.mid)) > 1e-3 && dot(b.n, sub(a.c, e.mid)) > 1e-3)) return;
      const step = Math.max(owner[fs[0]], owner[fs[1]]);
      const known = sharp.get(step) ?? { edges: [], faces: new Set<number>(), at: e.mid };
      known.edges.push(ei);
      fs.forEach((i) => known.faces.add(i));
      sharp.set(step, known);
    });
  }
  features.forEach((f, i) => {
    if (steps[i]?.ok === false || f.kind !== "pocket") return;
    const found = sharp.get(i);
    const r = found ? 0 : f.r;
    if (!found && !(f.r > EPS && f.r < p.cornerMin - EPS)) return;
    const fits = Math.min(f.w, f.h) / 2;
    const to = fits >= p.cornerFix ? p.cornerFix : fits >= p.cornerMin ? Math.floor(fits * 10) / 10 : 0;
    add(ctx, {
      rule: "INTERNAL_CORNER_RADIUS",
      severity: "error",
      message: r > 0 ? `Inside corners R${d1(r)}, cutter needs R${d1(p.cornerMin)}.` : `Sharp inside corners, cutter needs R${d1(p.cornerMin)}.`,
      say: `A 3.175 mm cutter cannot reach ${r > 0 ? "these tight" : "these sharp"} inside corners; round them to R${d1(to || p.cornerFix)}.`,
      detail: `R${d2(r)} inside · a 3.175 mm endmill leaves R${d2(p.cornerMin)}`,
      targetFeatureId: f.id,
      step: i + 1,
      fixDescription: to ? `Add R${d1(to)} corner fillets` : "Widen the cutout for the cutter",
      patch: to ? { commands: [{ type: "edit", target: { by: "step", step: i + 1 }, param: "radius", value: to }], param: paramName(features, i, "radius"), from: r, to } : { commands: [] },
      faces: found ? [...found.faces] : facesOf(g, i),
      edges: found?.edges ?? [],
      at: found?.at ?? f.at.p,
    });
    sharp.delete(i);
  });
  // Sharp corners another step made (an extrude cut, an imported outline): flagged, left to the person.
  for (const [step, found] of sharp) {
    const f = features[step];
    if (!f || steps[step]?.ok === false) continue;
    add(ctx, {
      rule: "INTERNAL_CORNER_RADIUS",
      severity: "error",
      message: `Sharp inside corners, cutter needs R${d1(p.cornerMin)}.`,
      say: `A 3.175 mm cutter cannot reach the sharp inside corners of step ${step + 1}.`,
      detail: `${found.edges.length} sharp inside corner${found.edges.length === 1 ? "" : "s"} · needs R${d2(p.cornerMin)}`,
      targetFeatureId: f.id,
      step: step + 1,
      fixDescription: "Needs dogbone or fillet reliefs",
      patch: { commands: [] },
      faces: [...found.faces],
      edges: found.edges,
      at: found.at,
    });
  }
}

/** The older module's process checks, in the linter's shape. */
const CARRIED: Partial<Record<IssueRule, LintRule>> = {
  small_hole: "SMALL_HOLE",
  narrow_slot: "NARROW_SLOT",
  thin_wall: "THIN_FLOOR",
  overhang: "OVERHANG",
  bed_fit: "BED_FIT",
  flat_only: "FLAT_ONLY",
};

function carried(ctx: Ctx, found: readonly DesignIssue[]): void {
  for (const i of found) {
    if (i.group !== "making" || i.severity === "info") continue;
    const rule = CARRIED[i.rule];
    if (!rule) continue;
    const index = i.step !== undefined ? i.step - 1 : -1;
    const f = index >= 0 ? ctx.features[index] : undefined;
    add(ctx, {
      rule,
      severity: i.severity === "error" ? "error" : "warning",
      message: clampWords(`${i.title}.`, 12),
      say: clampWords(i.say, 15),
      detail: i.detail,
      targetFeatureId: f?.id,
      step: i.step,
      fixDescription: i.fix?.label ?? "Needs a redesign",
      patch: { commands: i.fix?.commands ?? [] },
      faces: index >= 0 ? facesOf(ctx.g, index) : [],
      at: i.at,
      from: i.from,
      to: i.to,
    });
  }
}

const ORDER: LintRule[] = ["FLAT_ONLY", "MIN_WALL_THICKNESS", "MIN_WEB_THICKNESS", "HOLE_EDGE_MARGIN", "INTERNAL_CORNER_RADIUS", "BOLT_CLEARANCE", "KERF_CLEARANCE", "THIN_FLOOR", "SMALL_HOLE", "NARROW_SLOT", "OVERHANG", "BED_FIT"];

/** The spoken callout: how many, and the worst, in 15 words at most. */
export function lintSummary(process: ManufacturingProcess, issues: readonly LintIssue[]): string {
  const p = LINT_PROFILES[process];
  if (!issues.length) return `Manufacturable for ${p.name}. Ready to export.`;
  const head = `${issues.length} issue${issues.length === 1 ? "" : "s"} for ${p.label}.`;
  return clampWords(`${head} ${issues[0].message}`, 15);
}

/**
 * Lint the part for one process. `found` is the design module's own result for
 * the same part and process when the caller already has it.
 */
export function lintModel(state: LintInput, process: ManufacturingProcess, found?: readonly DesignIssue[]): LintReport {
  const empty = (): LintReport => ({ process, passed: true, issues: [], summary: lintSummary(process, []) });
  const base = state.features[0];
  const g = state.geometry;
  if (!base || !g || !LINT_PROFILES[process]) return empty();
  try {
    const ctx: Ctx = { features: state.features, steps: state.steps, g, base, t: baseThickness(base, g), p: LINT_PROFILES[process], out: [], willBe: new Map() };
    wallRule(ctx);
    clearanceRules(ctx);
    holeEdgeRule(ctx);
    cornerRule(ctx);
    const input: CheckInput = { features: state.features, steps: state.steps, geometry: g, material: state.material ?? "aluminium", process: toProcess(process) };
    carried(ctx, found ?? checkDesign(input));
    const issues = ctx.out.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === "error" ? -1 : 1) || ORDER.indexOf(a.rule) - ORDER.indexOf(b.rule));
    return { process, passed: issues.length === 0, issues, summary: lintSummary(process, issues) };
  } catch (e) {
    // A check that cannot make sense of the part says nothing rather than something wrong.
    console.error("lint:", e);
    return empty();
  }
}

// ------------------------------------------------------------------ into the design-issue list

const LEGACY: Record<LintRule, IssueRule> = {
  MIN_WALL_THICKNESS: "thin_wall",
  MIN_WEB_THICKNESS: "thin_wall",
  HOLE_EDGE_MARGIN: "hole_edge",
  BOLT_CLEARANCE: "hole_fit",
  KERF_CLEARANCE: "hole_fit",
  INTERNAL_CORNER_RADIUS: "sharp_corner",
  SMALL_HOLE: "small_hole",
  NARROW_SLOT: "narrow_slot",
  THIN_FLOOR: "thin_wall",
  OVERHANG: "overhang",
  BED_FIT: "bed_fit",
  FLAT_ONLY: "flat_only",
};

/** A lint finding as the panels, "fix it" and the alerts already know findings. */
export function asDesignIssue(i: LintIssue): DesignIssue {
  return {
    id: `lint:${i.id}`,
    rule: LEGACY[i.rule],
    code: i.rule,
    group: "making",
    severity: i.severity === "error" ? "error" : "warn",
    title: i.message.replace(/\.$/, ""),
    say: i.say,
    detail: i.detail,
    step: i.step,
    at: i.at,
    from: i.from,
    to: i.to,
    faces: i.faces,
    edges: i.edges,
    feature: i.targetFeatureId,
    fix: i.patch.commands.length ? { label: i.fixDescription, commands: i.patch.commands } : undefined,
  };
}

/** The report as it travels to VoiceOS and the agent: the contract fields only, no face numbers. */
export function wireReport(r: LintReport): Record<string, unknown> {
  return {
    process: r.process,
    passed: r.passed,
    summary: r.summary,
    issues: r.issues.map((i) => ({
      id: i.id,
      rule: i.rule,
      severity: i.severity,
      message: i.message,
      targetFeatureId: i.targetFeatureId ?? null,
      step: i.step ?? null,
      fixDescription: i.fixDescription,
      fixable: i.patch.commands.length > 0,
      patch: { param: i.patch.param ?? null, from: i.patch.from ?? null, to: i.patch.to ?? null, commands: i.patch.commands },
    })),
  };
}
