// Design checks: what physics and the workshop will not forgive, found the
// moment it is designed, each with the commands that repair it. Pure and fast
// (well under a millisecond on a plate): it reads the steps and the geometry
// summary, never the kernel, so it runs after every change.

import { mm } from "./describe";
import { num } from "./numbers";
import { deviceFor, FLEX_MM, standPhysics, steadyBase, stiffThickness, TAP_N } from "./stand";
import { findMaterial, MATERIALS } from "./standards";
import type { Command, DesignIssue, Feature, IssueRule, PartGeometry, Process, StepStatus, Vec3 } from "./types";

export interface ProcessSpec {
  key: Process;
  /** "3D printing": reads well after "for". */
  name: string;
  short: string;
  /** Thinnest wall that survives, mm. */
  minWall: number;
  /** Smallest hole that comes out round, mm. Laser: the sheet's own thickness, worked out per part. */
  minHole: number;
  /** Narrowest slot the tool or beam can make, mm. */
  minSlot: number;
  /** Smallest inside corner radius, mm. 0 when corners can be sharp. */
  cornerRadius: number;
  /** Material that must stay between a hole and the edge, as a share of the hole's diameter. Laser: the sheet's own thickness instead. */
  edgeFactor: number;
  /** Largest part: bed or sheet X, Y, and height. */
  bed: Vec3;
}

export const PROCESSES: Record<Process, ProcessSpec> = {
  fdm: { key: "fdm", name: "3D printing", short: "3D print", minWall: 1.2, minHole: 2, minSlot: 1.5, cornerRadius: 0, edgeFactor: 0.5, bed: [220, 220, 250] },
  laser: { key: "laser", name: "laser cutting", short: "Laser", minWall: 1, minHole: 1, minSlot: 1, cornerRadius: 0, edgeFactor: 1, bed: [600, 400, 10] },
  cnc: { key: "cnc", name: "CNC milling", short: "CNC", minWall: 1, minHole: 1, minSlot: 3.2, cornerRadius: 1.6, edgeFactor: 0.5, bed: [300, 200, 60] },
};

export const PROCESS_KEYS = Object.keys(PROCESSES) as Process[];

const PRINTED = new Set(["pla", "petg", "abs", "nylon"]);
const SHEET = new Set(["acrylic", "plywood", "carbon", "polycarbonate", "delrin"]);

/** How a part in this material is usually made, when nobody has said. */
export function processFor(material: string): Process {
  return PRINTED.has(material) ? "fdm" : SHEET.has(material) ? "laser" : "cnc";
}

export function findProcess(text: string | undefined): Process | null {
  if (!text) return null;
  const t = text.toLowerCase();
  if (/\b(?:3 ?d ?print(?:ing|ed|er)?|print(?:ing|ed|er)?|fdm|fff|filament|additive)\b/.test(t)) return "fdm";
  if (/\b(?:laser|water ?jet|plasma|sheet|flat ?pack)\b/.test(t)) return "laser";
  if (/\b(?:cnc|mill(?:ing|ed)?|machin(?:e|ed|ing)|router|routing)\b/.test(t)) return "cnc";
  return null;
}

export interface CheckInput {
  features: Feature[];
  steps: StepStatus[];
  geometry: PartGeometry | null;
  material: string;
  process: Process;
}

const RANK = { error: 0, warn: 1, info: 2 } as const;
const up = (v: number, step = 0.5) => Math.ceil(v / step - 1e-9) * step;
const n1 = (v: number) => num(v, 1);
const n2 = (v: number) => num(v, 2);

const stepTarget = (step: number) => ({ by: "step" as const, step });

/** Every problem with the part as it stands, worst first. Never throws. */
export function checkDesign(input: CheckInput): DesignIssue[] {
  try {
    return run(input);
  } catch {
    // A check that cannot make sense of the part says nothing rather than something wrong.
    return [];
  }
}

function run({ features, steps, geometry: g, material, process }: CheckInput): DesignIssue[] {
  const base = features[0];
  if (!base || !g) return [];
  const spec = PROCESSES[process];
  const mat = findMaterial(material) ?? MATERIALS[0];
  const out: DesignIssue[] = [];
  const ok = (i: number) => steps[i]?.ok !== false;
  const push = (rule: IssueRule, group: DesignIssue["group"], severity: DesignIssue["severity"], step: number | undefined, rest: Omit<DesignIssue, "id" | "rule" | "group" | "severity" | "step">) => {
    const id = `${rule}:${step ?? 0}`;
    if (!out.some((x) => x.id === id)) out.push({ id, rule, group, severity, step, ...rest });
  };
  const size: Vec3 = [g.max[0] - g.min[0], g.max[1] - g.min[1], g.max[2] - g.min[2]];
  const t = "t" in base ? base.t : size[2];

  // ------------------------------------------------------------ physics

  if (base.kind === "stand") {
    const p = standPhysics(base, mat.density, mat.modulus);
    const dev = p.device.name;
    // World coordinates: the solid is centred on its base along X, with its front toward +X.
    const wx = (x: number) => base.base / 2 - x;
    const backEdge: Vec3 = [wx(base.base), 0, 0];
    const under: Vec3 = [wx(p.com[0]), 0, 0];
    const steady = steadyBase(base, mat.density, mat.modulus);
    const fix = steady && steady > base.base ? { label: `Lengthen the base to ${mm(steady)}`, commands: [{ type: "resize", dim: "length", value: steady } as Command] } : undefined;
    if (p.margin <= 0) {
      push("tip_over", "physics", "error", 1, {
        title: "Falls over backward",
        say: `With a ${dev} on it, the weight sits ${n1(-p.margin)} millimetres behind the base, so it falls over backward.`,
        detail: `Centre of mass ${n1(-p.margin)} mm past the back edge`,
        at: backEdge, from: under, to: backEdge, fix,
      });
    } else if (p.tipForce < TAP_N) {
      push("tip_over", "physics", p.tipForce < TAP_N / 3 ? "error" : "warn", 1, {
        title: "Tips over when you tap the screen",
        say: `A ${n2(p.tipForce)} newton tap at the top of the ${dev} tips it over backward. A firm tap is ${n1(TAP_N)}.`,
        detail: `Tips at ${n2(p.tipForce)} N Â· needs ${n1(TAP_N)} N`,
        at: backEdge, from: under, to: backEdge, fix,
      });
    }
    if (p.flex > FLEX_MM) {
      const stiff = stiffThickness(base, mat.density, mat.modulus);
      push("flex", "physics", p.flex > FLEX_MM * 3 ? "error" : "warn", 1, {
        title: "Back rest wobbles",
        say: `The back rest springs back ${n1(p.flex)} millimetres when you tap the screen, so the ${dev} wobbles.`,
        detail: `Bends ${n1(p.flex)} mm under a tap Â· keep under ${n1(FLEX_MM)} mm`,
        at: [wx(base.t + base.gap + (base.h / 2) * Math.cos((base.ang * Math.PI) / 180)), 0, base.t + (base.h / 2) * Math.sin((base.ang * Math.PI) / 180)],
        fix: stiff && stiff > base.t ? { label: `Thicken it to ${mm(stiff)}`, commands: [{ type: "resize", dim: "thickness", value: stiff }] } : undefined,
      });
    }
  }

  if (base.kind === "lbracket") {
    // A load on the tip of one leg bends the corner: stress = 6 F L / (w t^2). Half the strength is kept in hand.
    const arm = Math.max(base.a, base.b) - base.t;
    const newtons = (mat.strength * base.w * base.t ** 2) / (6 * arm * 2);
    const kg = newtons / 9.81;
    push("load", "physics", "info", 1, {
      title: `Holds about ${kg >= 10 ? num(kg, 0) : n1(kg)} kg at the tip`,
      say: `In ${mat.name}, the bracket holds about ${kg >= 10 ? num(kg, 0) : n1(kg)} kilograms at the tip before the corner starts to bend.`,
      detail: `${mat.name} Â· ${mm(base.t)} thick Â· safety factor 2`,
      at: [g.min[0] + base.t / 2, 0, base.t / 2],
    });
  }

  // ------------------------------------------------------------ what the process can make

  if (process === "laser") {
    if (base.kind === "lbracket" || base.kind === "stand") {
      push("flat_only", "making", "error", 1, {
        title: "Not a flat part",
        say: `A laser cuts flat sheet, and this ${base.kind === "stand" ? "stand" : "bracket"} is not flat. Print it instead.`,
        detail: "Laser cutting makes flat outlines only",
        fix: { label: "Switch to 3D printing", commands: [{ type: "process", process: "fdm" }] },
      });
    } else {
      const deep: number[] = [];
      features.forEach((f, i) => {
        if (!ok(i)) return;
        const blind = (f.kind === "hole" && (f.depth !== undefined || f.cbore || f.csink)) || ((f.kind === "slot" || f.kind === "pocket") && f.depth !== undefined);
        const shaped = f.kind === "extrude" || f.kind === "chamfer" || (f.kind === "fillet" && !(f.sel.mode === "class" && f.sel.cls === "vertical"));
        if (blind || shaped) deep.push(i + 1);
      });
      if (deep.length) {
        push("flat_only", "making", "warn", deep[0], {
          title: deep.length === 1 ? `Step ${deep[0]} cannot be laser cut` : `${deep.length} steps cannot be laser cut`,
          say: `A laser only cuts straight through, so step${deep.length === 1 ? "" : "s"} ${deep.join(", ")} need${deep.length === 1 ? "s" : ""} a second operation.`,
          detail: `Step${deep.length === 1 ? "" : "s"} ${deep.join(", ")}: not a through cut`,
        });
      }
    }
  }

  // Wall thickness, hole-to-edge margins, fastener clearances and inside corners are the
  // hardware linter's (src/core/linter.ts): one set of numbers per process, read off the solid.

  const minHole = process === "laser" ? Math.max(spec.minHole, t) : spec.minHole;
  features.forEach((f, i) => {
    if (!ok(i)) return;
    const step = i + 1;
    if (f.kind === "hole" && f.dia < minHole - 1e-9) {
      const why = process === "laser" ? `smaller than the sheet is thick (${mm(t)} mm)` : process === "fdm" ? "small enough to print shut" : "smaller than the smallest drill";
      push("small_hole", "making", "warn", step, {
        title: `Hole too small: Ã˜${mm(f.dia)}`,
        say: `The ${mm(f.dia)} millimetre hole in step ${step} is ${why}.`,
        detail: `Ã˜${mm(f.dia)} Â· needs Ã˜${mm(up(minHole, 0.1))}`,
        fix: { label: `Open it up to Ã˜${mm(up(minHole, 0.1))}`, commands: [{ type: "edit", target: stepTarget(step), param: "diameter", value: up(minHole, 0.1) }] },
      });
    }
    if (f.kind === "slot" && f.wid < spec.minSlot - 1e-9) {
      push("narrow_slot", "making", "warn", step, {
        title: `Slot too narrow: ${mm(f.wid)} mm`,
        say: `The slot in step ${step} is ${mm(f.wid)} millimetres wide, narrower than ${process === "cnc" ? "a 3 millimetre cutter" : `${spec.name} can make`}.`,
        detail: `${mm(f.wid)} mm wide Â· needs ${mm(spec.minSlot)} mm`,
        at: f.at.p,
        fix: { label: `Widen it to ${mm(spec.minSlot)}`, commands: [{ type: "edit", target: stepTarget(step), param: "width", value: spec.minSlot }] },
      });
    }
    // A blind cut that leaves almost nothing underneath.
    const depth = f.kind === "hole" || f.kind === "slot" || f.kind === "pocket" ? f.depth : undefined;
    if (depth !== undefined && base.kind !== "stand" && Math.abs((f.kind === "hole" ? (f.at?.[0]?.n ?? f.layout?.face.n ?? [0, 0, 1]) : (f as { at: { n: Vec3 } }).at.n)[2]) > 0.9) {
      const floor = t - depth;
      if (floor > 1e-6 && floor < spec.minWall - 1e-9 && t - spec.minWall > 0.05) {
        push("thin_wall", "making", "warn", step, {
          title: `Thin floor: ${mm(floor)} mm`,
          say: `The ${f.kind} in step ${step} leaves a floor only ${mm(floor)} millimetres thick.`,
          detail: `${mm(floor)} mm left under it Â· needs ${mm(spec.minWall)} mm`,
          fix: { label: `Make it ${mm(up(t - spec.minWall, 0.1) - 0.1 > 0 ? Math.floor((t - spec.minWall) * 10) / 10 : t - spec.minWall)} deep`, commands: [{ type: "edit", target: stepTarget(step), param: "depth", value: Math.floor((t - spec.minWall) * 10) / 10 }] },
        });
      }
    }
  });

  // ------------------------------------------------------------ overhangs and the bed

  if (process === "fdm" && base.kind !== "stand" && g.faceStep) {
    const hang = new Map<number, { area: number; at: Vec3 }>();
    g.faces.forEach((f, i) => {
      if (f.type !== "plane" || f.n[2] > -0.72 || f.c[2] < g.min[2] + 0.3 || f.area < 4) return;
      const s = g.faceStep![i];
      const known = hang.get(s);
      if (!known || f.area > known.area) hang.set(s, { area: (known?.area ?? 0) + f.area, at: f.c });
    });
    for (const [index, h] of hang) {
      push("overhang", "making", "warn", index + 1, {
        title: "Overhang needs supports",
        say: `Step ${index + 1} leaves a face hanging in the air, which a printer cannot build without supports. Print it the other way up.`,
        detail: `${num(h.area, 0)} mmÂ² faces down with nothing under it`,
        at: h.at,
      });
    }
  }

  const flat = [size[0], size[1]].sort((a, b) => b - a);
  const bed = [spec.bed[0], spec.bed[1]].sort((a, b) => b - a);
  const tall = base.kind === "stand" ? Math.min(size[0], size[1], size[2]) : size[2];
  if (flat[0] > bed[0] + 1e-6 || flat[1] > bed[1] + 1e-6 || (process !== "laser" && tall > spec.bed[2] + 1e-6)) {
    push("bed_fit", "making", "warn", undefined, {
      title: `Too big for the ${process === "laser" ? "sheet" : "bed"}`,
      say: `At ${mm(size[0])} by ${mm(size[1])} by ${mm(size[2])}, it does not fit a ${mm(spec.bed[0])} by ${mm(spec.bed[1])} ${process === "laser" ? "sheet" : "bed"}.`,
      detail: `${mm(size[0])} Ã— ${mm(size[1])} Ã— ${mm(size[2])} Â· ${process === "laser" ? "sheet" : "bed"} ${mm(spec.bed[0])} Ã— ${mm(spec.bed[1])}`,
    });
  }
  if (process === "laser" && base.kind !== "lbracket" && base.kind !== "stand" && t > spec.bed[2] + 1e-6) {
    push("bed_fit", "making", "warn", 1, {
      title: `Too thick to laser: ${mm(t)} mm`,
      say: `At ${mm(t)} millimetres it is thicker than most lasers cut cleanly.`,
      detail: `${mm(t)} mm Â· most lasers stop at ${mm(spec.bed[2])} mm`,
    });
  }

  return out.sort((a, b) => RANK[a.severity] - RANK[b.severity] || (a.group === b.group ? 0 : a.group === "physics" ? -1 : 1));
}

function cap1(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** Errors and warnings: the ones worth interrupting for. */
export function realIssues(issues: readonly DesignIssue[]): DesignIssue[] {
  return issues.filter((i) => i.severity !== "info");
}

/** "2 issues for 3D printing" or "All checks pass for 3D printing". */
export function checkHeadline(issues: readonly DesignIssue[], process: Process): string {
  const real = realIssues(issues).length;
  return real ? `${real} issue${real === 1 ? "" : "s"} for ${PROCESSES[process].name}` : `All checks pass for ${PROCESSES[process].name}`;
}

/** What a device on a stand weighs and is called, for a card. */
export { deviceFor };
