// The stand, the design checks and their one-phrase fixes, the named
// parameters and adopting a part from outside: all against the real kernel.

import { beforeAll, describe, expect, it } from "vitest";
import { checkDesign, findProcess, processFor } from "../src/core/dfm";
import { findParam, listParams } from "../src/core/params";
import type { Session } from "../src/core/session";
import { standPhysics, STAND_DEFAULTS, TAP_N } from "../src/core/stand";
import type { Command } from "../src/core/types";
import { nodeSession } from "./helpers/kernel";

let s: Session;
const run = async (...cmds: Command[]) => {
  const out = await s.run(cmds);
  return out[out.length - 1];
};
const rules = () => s.issues.filter((i) => i.severity !== "info").map((i) => i.rule);

beforeAll(async () => {
  s = await nodeSession();
}, 60000);

describe("the stand", () => {
  it("builds a phone stand that passes its own checks", async () => {
    const r = await run({ type: "reset" } as Command).catch(() => null);
    void r;
    const made = await run({ type: "create", shape: "stand" });
    expect(made.ok).toBe(true);
    expect(made.say).toMatch(/^Phone stand, 120 deep, 76 wide, leaning at 65 degrees\./);
    expect(s.geometry).not.toBeNull();
    expect(s.material).toBe("pla");
    expect(s.process).toBe("fdm");
    expect(rules()).toEqual([]);
    expect(made.alert).toBeUndefined();
    // Sits on the desk, as wide as asked.
    expect(s.geometry!.min[2]).toBeCloseTo(0, 3);
    expect(s.geometry!.max[1] - s.geometry!.min[1]).toBeCloseTo(76, 3);
  });

  it("warns the moment the base gets too short, and fixes it in one undoable step", async () => {
    const short = await run({ type: "resize", dim: "length", value: 60 });
    expect(short.ok).toBe(true);
    expect(short.alert).toMatch(/^Heads up: .*tips it over backward.*Say "fix it"\.$/);
    expect(rules()).toContain("tip_over");
    const issue = s.issues.find((i) => i.rule === "tip_over")!;
    expect(issue.group).toBe("physics");
    expect(issue.fix?.label).toMatch(/^Lengthen the base to \d+$/);

    const fixed = await run({ type: "fix" });
    expect(fixed.ok).toBe(true);
    expect(fixed.changed).toBe(true);
    expect(fixed.say).toMatch(/^Lengthened the base to \d+\. Manufacturable for 3D Print\.$/);
    expect(rules()).toEqual([]);
    const base = (s.features[0] as { base: number }).base;
    expect(base).toBeGreaterThan(60);

    await run({ type: "undo" });
    expect((s.features[0] as { base: number }).base).toBe(60);
    await run({ type: "redo" });
  });

  it("falls over by itself when the base ends under the phone", () => {
    const p = standPhysics({ ...STAND_DEFAULTS.phone, base: 24 }, 1.24, 3000);
    expect(p.margin).toBeLessThan(0);
    expect(p.tipForce).toBe(0);
    const steady = standPhysics(STAND_DEFAULTS.phone, 1.24, 3000);
    expect(steady.tipForce).toBeGreaterThan(TAP_N);
    expect(steady.flex).toBeLessThan(2.5);
  });

  it("catches a rest too thin to hold still, and fix all clears everything", async () => {
    const thin = await run({ type: "resize", dim: "thickness", value: 2 });
    expect(thin.ok).toBe(true);
    expect(rules()).toContain("flex");
    const all = await run({ type: "fix", all: true });
    expect(all.ok).toBe(true);
    expect(rules()).toEqual([]);
  });

  it("refuses sizes that make no stand, in plain words", async () => {
    const r = await run({ type: "resize", dim: "angle", value: 10 });
    expect(r.ok).toBe(false);
    expect(r.say).toMatch(/between 30 and 90 degrees/);
    const tiny = await run({ type: "resize", dim: "length", value: 5 });
    expect(tiny.ok).toBe(false);
    expect(tiny.say).toMatch(/too short to carry the back rest/);
  });

  it("answers a check with a card, a mark and data", async () => {
    await run({ type: "resize", dim: "length", value: 55 });
    const r = await run({ type: "check" });
    expect(r.ok).toBe(true);
    expect(r.say).toMatch(/^1 issue for 3D Print\. Tips over when you tap the screen\. Say "fix it"\.$/);
    expect(r.effects?.[0]).toMatchObject({ ui: "mark" });
    expect((r.data as { passes: boolean }).passes).toBe(false);
    expect(r.card?.[0]).toMatchObject({ type: "header" });
    await run({ type: "fix" });
    const clean = await run({ type: "check" });
    expect(clean.say).toBe("Manufacturable for 3D printing. Ready to export.");
  });

  it("a laser cannot make it, and the fix is to print it", async () => {
    const r = await run({ type: "check", process: "laser" });
    expect(r.say).toMatch(/Not a flat part/);
    expect(s.process).toBe("laser");
    const fixed = await run({ type: "fix" });
    expect(fixed.ok).toBe(true);
    expect(s.process).toBe("fdm");
    expect(rules()).toEqual([]);
  });
});

describe("named parameters", () => {
  it("lists every number of the stand by name", () => {
    expect(listParams(s.features).map((p) => p.name)).toEqual(["length", "width", "height", "angle", "thickness", "lip", "gap"]);
  });

  it("sets one by name, by an everyday word, or by a nudge", async () => {
    const a = await run({ type: "param", name: "angle", value: 70 });
    expect(a.ok).toBe(true);
    expect(a.say).toBe("Lean is now 70 degrees.");
    const b = await run({ type: "param", name: "lean", delta: -5 });
    expect(b.ok).toBe(true);
    expect((s.features[0] as { ang: number }).ang).toBe(65);
    const none = await run({ type: "param", name: "wheelbase", value: 3 });
    expect(none.ok).toBe(false);
    expect(none.say).toMatch(/There is no wheelbase on this part\. It has length, width/);
  });

  it("reaches later steps: hole1_diameter, and the inspect question lists them", async () => {
    await run({ type: "create", shape: "plate", length: 96, width: 64, thickness: 3, holes: { count: 4, spec: "M4" } });
    expect(findParam(s.features, "hole1_diameter")?.value).toBe(4.5);
    expect(findParam(s.features, "hole diameter")?.name).toBe("hole1_diameter");
    const r = await run({ type: "param", name: "hole1_inset", value: 10 });
    expect(r.ok).toBe(true);
    const q = await run({ type: "inspect", q: "parameters" });
    expect(q.say).toMatch(/^5 parameters: length 96, width 64, thickness 3, hole1 diameter 4.5, hole1 inset 10\.$/);
  });
});

describe("making checks on a plate", () => {
  it("finds corner holes too close to the edge and moves them in", async () => {
    const r = await run({ type: "param", name: "hole1_inset", value: 3 });
    expect(r.ok).toBe(true);
    expect(rules()).toEqual(["hole_edge"]);
    // Printed by now (the stand's laser fix switched to 3D printing): 1.5 x 4.5 from the edge, 2 mm of web.
    expect(r.alert).toMatch(/A hole sits 0\.8 mm from the edge; 3D printing needs 2\.0 mm/);
    const fixed = await run({ type: "fix" });
    expect(fixed.ok).toBe(true);
    expect(rules()).toEqual([]);
  });

  it("finds a pointed hole near the edge and moves just that one", async () => {
    await run({ type: "hole", spec: "M4", where: { at: "xy", x: 44, y: 0 } });
    const issue = s.issues.find((i) => i.rule === "hole_edge");
    expect(issue?.fix?.commands).toEqual([{ type: "edit", target: { by: "step", step: 3 }, param: "inset", value: 7 }]);
    await run({ type: "fix", rule: "hole_edge" });
    expect(rules()).toEqual([]);
    // 7 in from the right-hand edge of the 96 mm plate; the corner holes did not move.
    expect((s.features[2] as { at: { p: number[] }[] }).at[0].p[0]).toBe(41);
  });

  it("knows what each process cannot do", async () => {
    await run({ type: "pocket", w: 20, h: 10, depth: 1.5, where: { at: "center" } });
    await run({ type: "process", process: "cnc" });
    expect(rules()).toContain("sharp_corner");
    await run({ type: "fix", all: true });
    expect(rules()).toEqual([]);
    // A laser takes the 3 mm sheet and these clearance holes as they are, but cannot cut a blind pocket.
    await run({ type: "process", process: "laser" });
    expect(rules()).toEqual(["flat_only"]);
    const stuck = await run({ type: "fix" });
    expect(stuck.ok).toBe(false);
    expect(stuck.say).toMatch(/no one-step fix/);
  });

  it("rates a bracket's load and names the process by material", async () => {
    await run({ type: "material", material: "aluminium" }, { type: "create", shape: "lbracket", length: 40, height: 40, width: 30, thickness: 3 });
    const load = s.issues.find((i) => i.rule === "load");
    expect(load?.severity).toBe("info");
    expect(load?.title).toMatch(/^Holds about \d+ kg at the tip$/);
    expect(processFor("pla")).toBe("fdm");
    expect(processFor("acrylic")).toBe("laser");
    expect(processFor("steel")).toBe("cnc");
    expect(findProcess("check it for 3D printing")).toBe("fdm");
    expect(findProcess("for the laser cutter")).toBe("laser");
    expect(findProcess("can I machine this")).toBe("cnc");
  });

  it("never throws on a part it cannot read", () => {
    expect(checkDesign({ features: [], steps: [], geometry: null, material: "pla", process: "fdm" })).toEqual([]);
  });
});

describe("adopting a part worked out elsewhere", () => {
  it("puts it on the shelf with its own ids, every step editable", async () => {
    const before = s.parts().items.length;
    const r = await run({
      type: "adopt",
      name: "mount.dxf",
      features: [
        { id: "a", kind: "plate", w: 80, d: 50, t: 3 },
        { id: "b", kind: "hole", dia: 4.5, spec: "M4", layout: { type: "corners", inset: 8, face: { p: [0, 0, 3], n: [0, 0, 1], rel: [0.5, 0.5, 1] } } },
      ],
    });
    expect(r.ok).toBe(true);
    expect(r.say).toMatch(/^Brought in mount\.dxf as 2 editable steps\./);
    expect(s.parts().items.length).toBe(before + 1);
    expect(s.features.map((f) => f.id)).not.toContain("a");
    const edit = await run({ type: "edit", target: { by: "kind", kind: "hole" }, spec: "M5" });
    expect(edit.ok).toBe(true);
  });
});
