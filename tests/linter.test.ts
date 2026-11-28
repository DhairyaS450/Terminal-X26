// The hardware linter against the real kernel: the demo bracket fails each
// process for real, Auto-Fix turns it green, undo brings the flaws back, and
// breaking the part again turns it red again. Nothing here is mocked.

import { beforeAll, describe, expect, it } from "vitest";
import { DEMO_BRACKET } from "../src/core/demo-part";
import { clampWords, LINT_PROCESSES, lintModel, lintProcessOf, toProcess } from "../src/core/linter";
import type { LintReport } from "../src/core/linter";
import { parse } from "../src/core/parser";
import type { Session } from "../src/core/session";
import { planTool } from "../src/core/tools";
import type { Command, HoleFeature, PlateFeature, PocketFeature, Process } from "../src/core/types";
import { nodeSession } from "./helpers/kernel";

let s: Session;
const run = async (...cmds: Command[]) => {
  const out = await s.run(cmds);
  const last = out[out.length - 1];
  expect(last.ok, last.say).toBe(true);
  return last;
};
const rules = (r: LintReport = s.lint) => r.issues.map((i) => i.rule).sort();
const plate = () => s.features[0] as PlateFeature;
const holes = () => s.features.filter((f): f is HoleFeature => f.kind === "hole");
const pocket = () => s.features.find((f): f is PocketFeature => f.kind === "pocket")!;
const wordCount = (t: string) => t.trim().split(/\s+/).length;

async function demo(process: Process): Promise<void> {
  await run(...DEMO_BRACKET, { type: "process", process });
}

beforeAll(async () => {
  s = await nodeSession();
}, 60000);

describe("3D printing", () => {
  it("finds the thin wall, the tight bolt holes and the holes near the edge", async () => {
    await demo("fdm");
    expect(s.lint.process).toBe("3d_print");
    expect(s.lint.passed).toBe(false);
    expect(rules()).toEqual(["BOLT_CLEARANCE", "BOLT_CLEARANCE", "HOLE_EDGE_MARGIN", "HOLE_EDGE_MARGIN", "MIN_WALL_THICKNESS"]);
    const wall = s.lint.issues.find((i) => i.rule === "MIN_WALL_THICKNESS")!;
    expect(wall.severity).toBe("error");
    expect(wall.message).toBe("Wall 1.5 mm, needs 2.4 mm.");
    expect(wall.patch.commands).toEqual([{ type: "resize", dim: "thickness", value: 3 }]);
    expect(wall.targetFeatureId).toBe(s.features[0].id);
    expect(wall.faces.length).toBeGreaterThan(4);
    const bolt = s.lint.issues.find((i) => i.rule === "BOLT_CLEARANCE")!;
    expect(bolt.message).toBe("M3 hole 3.0 mm, no bolt clearance.");
    expect(bolt.patch).toMatchObject({ to: 3.3, commands: [{ type: "edit", param: "diameter", value: 3.3 }] });
    // Planned for the hole after its clearance fix: 1.5 x 3.3 = 4.95 from the edge, rounded up.
    const edge = s.lint.issues.find((i) => i.rule === "HOLE_EDGE_MARGIN")!;
    expect(edge.message).toBe("Hole 1.5 mm from edge, needs 2.0 mm.");
    expect(edge.patch).toMatchObject({ to: 5, commands: [{ type: "edit", param: "inset", value: 5 }] });
    expect(edge.faces.some((f) => s.geometry!.faces[f].type === "cylinder")).toBe(true);
    // Sharp corners are fine for a printer.
    expect(rules()).not.toContain("INTERNAL_CORNER_RADIUS");
  });

  it("speaks it in 15 words or fewer, each finding in 12", () => {
    expect(wordCount(s.lint.summary)).toBeLessThanOrEqual(15);
    expect(s.lint.summary).toBe("5 issues for 3D Print. Wall 1.5 mm, needs 2.4 mm.");
    for (const i of s.lint.issues) expect(wordCount(i.message), i.message).toBeLessThanOrEqual(12);
    for (const i of s.lint.issues) expect(wordCount(i.say), i.say).toBeLessThanOrEqual(15);
  });

  it("Auto-Fix repairs everything in one undoable step and the part is manufacturable", async () => {
    const r = await run({ type: "fix", process: "fdm" });
    expect(r.changed).toBe(true);
    expect(r.say).toBe("Fixed 5 issues. Manufacturable for 3D Print.");
    const data = r.data as { beforeIssues: unknown[]; afterReport: { passed: boolean }; changesApplied: unknown[] };
    expect(data.beforeIssues).toHaveLength(5);
    expect(data.afterReport.passed).toBe(true);
    expect(data.changesApplied).toHaveLength(5);
    expect(s.lint.passed).toBe(true);
    expect(plate().t).toBe(3);
    expect(holes().map((h) => h.dia)).toEqual([3.3, 3.3]);
    expect(holes().map((h) => Math.abs(h.at![0].p[0]))).toEqual([25, 25]);
    // The solid itself: still a through hole 5 mm in from each end.
    const g = s.geometry!;
    expect(g.max[2] - g.min[2]).toBeCloseTo(3, 3);

    await run({ type: "undo" });
    expect(plate().t).toBe(1.5);
    expect(holes().map((h) => h.dia)).toEqual([3, 3]);
    expect(s.lint.passed).toBe(false);
    expect(s.lint.issues).toHaveLength(5);
    await run({ type: "redo" });
    expect(s.lint.passed).toBe(true);
  });

  it("goes red again the moment the part is broken again", async () => {
    const r = await run({ type: "resize", dim: "thickness", value: 1 });
    expect(r.alert).toMatch(/^Heads up: The wall is 1\.0 mm; 3D printing needs 2\.4 mm\./);
    expect(rules()).toEqual(["MIN_WALL_THICKNESS"]);
    await run({ type: "undo" });
    expect(s.lint.passed).toBe(true);
  });
});

describe("CNC milling", () => {
  it("after the print fixes, only the sharp inside corners of the cutout are left", async () => {
    const r = await run({ type: "process", process: "cnc" });
    expect(r.say).toBe('1 issue for CNC. Sharp inside corners, cutter needs R1.6. Say "fix it".');
    expect(rules()).toEqual(["INTERNAL_CORNER_RADIUS"]);
    const corner = s.lint.issues[0];
    // Found on the solid: the four vertical edges where the cutout's walls meet.
    expect(corner.edges).toHaveLength(4);
    expect(corner.faces).toHaveLength(4);
    expect(corner.targetFeatureId).toBe(pocket().id);
    expect(corner.patch.commands).toEqual([{ type: "edit", target: { by: "step", step: 4 }, param: "radius", value: 2 }]);
  });

  it("Auto-Fix rounds them to R2 and the part passes", async () => {
    const r = await run({ type: "fix", process: "cnc" });
    expect(r.say).toBe("Fixed 1 issue. Manufacturable for CNC.");
    expect(pocket().r).toBe(2);
    expect(s.lint.passed).toBe(true);
    expect(s.lint.summary).toBe("Manufacturable for CNC milling. Ready to export.");
    const files = await run({ type: "export", formats: ["stl", "dxf"] });
    expect(files.files?.map((f) => f.format)).toEqual(["stl", "dxf"]);
  });

  it("flags corners rounded tighter than the cutter", async () => {
    await run({ type: "edit", target: { by: "kind", kind: "pocket" }, param: "radius", value: 1 });
    expect(s.lint.issues.map((i) => i.message)).toEqual(["Inside corners R1.0, cutter needs R1.6."]);
    await run({ type: "undo" });
  });

  it("a thin wall and holes near the edge, for a mill", async () => {
    await demo("cnc");
    expect(rules()).toEqual(["HOLE_EDGE_MARGIN", "HOLE_EDGE_MARGIN", "INTERNAL_CORNER_RADIUS", "MIN_WALL_THICKNESS"]);
    await run({ type: "fix", all: true });
    expect(s.lint.passed).toBe(true);
    expect(plate().t).toBe(3);
    // No clearance rule for a mill: the holes keep their size, and come in to 1.5 + 2.5 = 4.
    expect(holes().map((h) => h.dia)).toEqual([3, 3]);
    expect(holes().map((h) => Math.abs(h.at![0].p[0]))).toEqual([26, 26]);
  });
});

describe("laser cutting", () => {
  it("finds the thin web, the missing kerf and the holes near the edge, and fixes them", async () => {
    await demo("laser");
    expect(s.lint.process).toBe("laser_cut");
    expect(rules()).toEqual(["HOLE_EDGE_MARGIN", "HOLE_EDGE_MARGIN", "KERF_CLEARANCE", "KERF_CLEARANCE", "MIN_WEB_THICKNESS"]);
    expect(s.lint.issues.find((i) => i.rule === "KERF_CLEARANCE")?.patch.to).toBe(3.2);
    const r = await run({ type: "fix", process: "laser" });
    expect(r.say).toBe("Fixed 5 issues. Manufacturable for Laser Cut.");
    expect(plate().t).toBe(3);
    expect(holes().map((h) => h.dia)).toEqual([3.2, 3.2]);
    expect(s.lint.passed).toBe(true);
  });

  it("wants kerf on a slot a tab of the same sheet goes into", async () => {
    await run({ type: "slot", len: 12, wid: 3, where: { at: "xy", x: 0, y: 12 } });
    const kerf = s.lint.issues.find((i) => i.rule === "KERF_CLEARANCE");
    expect(kerf?.message).toBe("Tab slot 3.0 mm, no kerf allowance.");
    await run({ type: "fix", all: true });
    expect(s.lint.passed).toBe(true);
  });
});

describe("the rules themselves", () => {
  it("corner holes placed by rule are moved in by their inset", async () => {
    await run({ type: "create", shape: "plate", length: 96, width: 64, thickness: 3, holes: { count: 4, spec: "M4" } }, { type: "process", process: "cnc" });
    expect(s.lint.passed).toBe(true);
    await run({ type: "param", name: "hole1_inset", value: 3 });
    const edge = s.lint.issues.find((i) => i.rule === "HOLE_EDGE_MARGIN")!;
    expect(edge.message).toBe("Hole 0.8 mm from edge, needs 2.5 mm.");
    // M4 clearance is 4.5: 2.25 + 2.5 = 4.75, rounded up to 5.
    expect(edge.patch).toMatchObject({ from: 3, to: 5 });
    await run({ type: "fix" });
    expect(s.lint.passed).toBe(true);
  });

  it("a proper clearance hole passes the bolt rule; a tapped one is never asked for clearance", async () => {
    await run({ type: "create", shape: "plate", length: 80, width: 60, thickness: 4 }, { type: "process", process: "fdm" });
    await run({ type: "hole", spec: "M3", where: { at: "center" } });
    expect(s.lint.passed).toBe(true);
    await run({ type: "hole", spec: "M3", fit: "tap", where: { at: "xy", x: 20, y: 0 } });
    expect(s.lint.passed).toBe(true);
    await run({ type: "hole", dia: 4, where: { at: "xy", x: -20, y: 0 } });
    expect(s.lint.issues.map((i) => i.message)).toEqual(["M4 hole 4.0 mm, no bolt clearance."]);
  });

  it("lints without a part, and never throws", () => {
    for (const p of LINT_PROCESSES) {
      const r = lintModel({ features: [], steps: [], geometry: null }, p);
      expect(r.passed).toBe(true);
      expect(r.issues).toEqual([]);
      expect(toProcess(p)).toMatch(/^(?:fdm|laser|cnc)$/);
    }
  });

  it("reads a process however it is said", () => {
    expect(lintProcessOf("3d_print")).toBe("3d_print");
    expect(lintProcessOf("3D printing")).toBe("3d_print");
    expect(lintProcessOf("laser")).toBe("laser_cut");
    expect(lintProcessOf("laser_cut")).toBe("laser_cut");
    expect(lintProcessOf("CNC milling")).toBe("cnc");
    expect(lintProcessOf("injection molding")).toBeNull();
  });

  it("hears the linter's phrases", () => {
    const one = (text: string) => {
      const r = parse(text);
      expect(r.ok, text).toBe(true);
      return r.commands[0];
    };
    expect(one("check this for 3D printing")).toEqual({ type: "check", process: "fdm" });
    expect(one("lint it for CNC")).toEqual({ type: "check", process: "cnc" });
    expect(one("switch to CNC")).toEqual({ type: "process", process: "cnc" });
    expect(one("switch to laser cutting")).toEqual({ type: "process", process: "laser" });
    expect(one("go to 3D printing")).toEqual({ type: "process", process: "fdm" });
    expect(one("fix it for laser cutting")).toEqual({ type: "fix", all: true, process: "laser" });
    expect(one("fix it for 3D printing")).toEqual({ type: "fix", all: true, process: "fdm" });
    expect(one("auto-fix")).toEqual({ type: "fix", all: true });
    expect(one("auto fix it for CNC")).toEqual({ type: "fix", all: true, process: "cnc" });
    expect(one("make it printable")).toEqual({ type: "fix", all: true, process: "fdm" });
    expect(one("fix the bolt clearance")).toEqual({ type: "fix", rule: "hole_fit" });
    expect(one("fix it")).toEqual({ type: "fix" });
  });

  it("maps the two tools to the same commands", () => {
    expect(planTool("lint_for_process", { process: "laser_cut" })).toEqual({ kind: "commands", commands: [{ type: "process", process: "laser" }] });
    expect(planTool("lint_for_process", { process: "laser cutting" })).toEqual({ kind: "commands", commands: [{ type: "process", process: "laser" }] });
    expect(planTool("auto_fix_for_process", { process: "3d_print" })).toEqual({ kind: "commands", commands: [{ type: "fix", all: true, process: "fdm" }] });
    expect(planTool("auto_fix_for_process", {})).toEqual({ kind: "commands", commands: [{ type: "fix", all: true }] });
    expect(() => planTool("lint_for_process", {})).toThrow(/process is required/);
  });

  it("keeps a callout to 15 words", () => {
    expect(clampWords("one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen")).toBe(
      "one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen.",
    );
  });
});
