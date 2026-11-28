// Drawings turned into parts, the sentences for the design checks, and the
// agent's tools for them.

import { beforeAll, describe, expect, it } from "vitest";
import { importDrawing, ImportError } from "../src/core/import2d";
import { parse } from "../src/core/parser";
import type { Session } from "../src/core/session";
import { planTool, TOOL_NAMES } from "../src/core/tools";
import type { Command } from "../src/core/types";
import { nodeSession } from "./helpers/kernel";

let s: Session;
const run = async (...cmds: Command[]) => {
  const out = await s.run(cmds);
  return out[out.length - 1];
};

beforeAll(async () => {
  s = await nodeSession();
}, 60000);

describe("a flat drawing becomes a parametric part", () => {
  it("round trips our own DXF: same steps, same volume", async () => {
    await run({ type: "create", shape: "plate", length: 96, width: 64, thickness: 3, holes: { count: 4, spec: "M4" } });
    await run({ type: "slot", len: 20, wid: 6, where: { at: "center" } }, { type: "fillet", r: 4, edges: "vertical" });
    const volume = s.geometry!.volume;
    const dxf = await run({ type: "export", formats: ["dxf"] });
    const text = new TextDecoder().decode(dxf.files![0].bytes);

    const found = importDrawing(text, "old-mount.dxf");
    expect(found.features.map((f) => f.kind)).toEqual(["plate", "hole", "slot", "fillet"]);
    expect(found.features[0]).toMatchObject({ kind: "plate", w: 96, d: 64, t: 3 });
    expect(found.features[1]).toMatchObject({ kind: "hole", dia: 4.5, spec: "M4", layout: { type: "corners" } });
    expect(found.features[2]).toMatchObject({ kind: "slot", len: 20, wid: 6, ang: 0 });
    expect(found.features[3]).toMatchObject({ kind: "fillet", r: 4 });
    expect(found.understood).toBe(found.entities);
    expect(found.say).toBe("Rebuilt old-mount.dxf as a 96 by 64 plate, 4 M4 holes in the corners, 1 slot and 4 mm rounded corners: 4 editable steps, 3 thick.");

    const r = await run({ type: "adopt", features: found.features, name: "old-mount.dxf", note: found.say });
    expect(r.ok).toBe(true);
    expect(Math.abs(s.geometry!.volume - volume) / volume).toBeLessThan(0.002);
    // And now it is parametric: one sentence changes every hole.
    const m5 = await run({ type: "edit", target: { by: "kind", kind: "hole" }, spec: "M5" });
    expect(m5.ok).toBe(true);
    expect(s.params().map((p) => p.name)).toEqual(["length", "width", "thickness", "hole1_diameter", "hole1_inset", "slot1_length", "slot1_width", "fillet1_radius"]);
  });

  it("reads inches, loose holes and a rectangular window from a hand-written DXF", () => {
    const e = (type: string, ...g: (string | number)[]) => ["0", type, ...g.map(String)];
    const box = (x0: number, y0: number, x1: number, y1: number) => [
      ...e("LINE", 10, x0, 20, y0, 11, x1, 21, y0), ...e("LINE", 10, x1, 20, y0, 11, x1, 21, y1),
      ...e("LINE", 10, x1, 20, y1, 11, x0, 21, y1), ...e("LINE", 10, x0, 20, y1, 11, x0, 21, y0),
    ];
    const dxf = [
      "0", "SECTION", "2", "HEADER", "9", "$INSUNITS", "70", "1", "0", "ENDSEC", "0", "SECTION", "2", "ENTITIES",
      ...box(0, 0, 4, 2), ...box(1, 0.5, 2, 1.5), ...e("CIRCLE", 10, 3, 20, 1, 40, 0.125), ...e("CIRCLE", 10, 3.5, 20, 0.5, 40, 0.125),
      "0", "ENDSEC", "0", "EOF",
    ].join("\n");
    const found = importDrawing(dxf, "inch-plate.dxf", 5);
    expect(found.features[0]).toMatchObject({ kind: "plate", w: 101.6, d: 50.8, t: 5 });
    expect(found.features[1]).toMatchObject({ kind: "hole", dia: 6.35 });
    expect((found.features[1] as { at: unknown[] }).at).toHaveLength(2);
    expect(found.features[2]).toMatchObject({ kind: "pocket", w: 25.4, h: 25.4 });
    expect(found.understood).toBe(10);
  });

  it("reads an SVG with a rounded outline and holes, and refuses what is not a drawing", () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 50"><rect x="0" y="0" width="80" height="50" rx="5"/><circle cx="8" cy="8" r="1.7"/><circle cx="72" cy="8" r="1.7"/>' +
      '<circle cx="8" cy="42" r="1.7"/><circle cx="72" cy="42" r="1.7"/><circle cx="40" cy="25" r="11.25"/></svg>';
    const found = importDrawing(svg, "plate.svg");
    expect(found.features.map((f) => f.kind)).toEqual(["plate", "hole", "hole", "fillet"]);
    expect(found.features[1]).toMatchObject({ spec: "M3", layout: { type: "corners", inset: 8 } });
    expect(found.features[2]).toMatchObject({ dia: 22.5 });
    expect(() => importDrawing("", "x.dxf")).toThrow(ImportError);
    expect(() => importDrawing("hello\nworld\n", "x.dxf")).toThrow(/ASCII DXF/);
    expect(() => importDrawing("0\nSECTION\n2\nENTITIES\n0\nENDSEC\n0\nEOF\n", "x.dxf")).toThrow(/no lines, arcs or circles/);
  });
});

describe("what you can say", () => {
  const one = (text: string) => {
    const r = parse(text);
    return r.ok && r.commands.length === 1 ? r.commands[0] : null;
  };

  it("makes a stand", () => {
    expect(one("Make me a phone stand.")).toEqual({ type: "create", shape: "stand" });
    expect(one("Start a phone stand, 80 wide, leaning at 60 degrees.")).toEqual({ type: "create", shape: "stand", width: 80, angle: 60 });
    expect(one("make a stand for my iPad")).toEqual({ type: "create", shape: "stand", device: "tablet" });
  });

  it("checks and fixes", () => {
    expect(one("Check the design.")).toEqual({ type: "check" });
    expect(one("Will it tip over?")).toEqual({ type: "check" });
    expect(one("Check it for 3D printing")).toEqual({ type: "check", process: "fdm" });
    expect(one("check it for laser cutting")).toEqual({ type: "check", process: "laser" });
    expect(one("Fix it.")).toEqual({ type: "fix" });
    expect(one("fix all the issues")).toEqual({ type: "fix", all: true });
    expect(one("fix the thin wall")).toEqual({ type: "fix", rule: "thin_wall" });
    expect(one("set the process to laser cutting")).toEqual({ type: "process", process: "laser" });
  });

  it("changes parameters by name", () => {
    expect(one("Lean it back to 50 degrees.")).toEqual({ type: "resize", dim: "angle", value: 50 });
    expect(one("make the base 60")).toEqual({ type: "resize", dim: "length", value: 60 });
    expect(one("make the lip 20")).toEqual({ type: "resize", dim: "lip", value: 20 });
    expect(one("set hole 1 diameter to 5")).toEqual({ type: "param", name: "hole1_diameter", value: 5 });
    expect(one("list the parameters")).toEqual({ type: "inspect", q: "parameters" });
  });

  it("asks for a picture", () => {
    expect(one("take a screenshot")).toEqual({ type: "snapshot" });
    expect(one("Take a picture of it.")).toEqual({ type: "snapshot" });
    expect(one("take a picture from the top")).toEqual({ type: "snapshot", view: "top" });
    expect(parse("take a picture of my dog").ok).toBe(false);
  });

  it("leaves everyday sentences alone", () => {
    for (const text of ["check my email", "fix my bike", "fix the typo in my email", "check the weather", "can you check the calendar", "fix dinner"]) expect(parse(text).ok, text).toBe(false);
  });
});

describe("the agent's tools", () => {
  it("offers the new tools", () => {
    for (const name of ["check_design", "set_parameter", "fix_design_issue", "list_parameters", "look_at_part"]) expect(TOOL_NAMES).toContain(name);
  });

  it("describes the picture it is about to take, and moves the camera first when a side is named", async () => {
    const r = await run({ type: "snapshot", view: "front" });
    expect(r).toMatchObject({ ok: true, type: "snapshot", changed: false, effects: [{ ui: "view", view: "front" }] });
    expect((r.data as { steps: number }).steps).toBeGreaterThan(0);
  });

  it("maps them to the same commands speech makes", () => {
    expect(planTool("create_part", { shape: "phone_stand", width: 80, angle: 60 })).toEqual({ kind: "commands", commands: [{ type: "create", shape: "stand", width: 80, angle: 60 }] });
    expect(planTool("create_part", { shape: "phone stand" })).toEqual({ kind: "commands", commands: [{ type: "create", shape: "stand" }] });
    expect(planTool("check_design", {})).toEqual({ kind: "commands", commands: [{ type: "check" }] });
    expect(planTool("check_design", { process: "3d_print" })).toEqual({ kind: "commands", commands: [{ type: "check", process: "fdm" }] });
    expect(planTool("fix_design_issue", {})).toEqual({ kind: "commands", commands: [{ type: "fix" }] });
    expect(planTool("fix_design_issue", { issue: "all" })).toEqual({ kind: "commands", commands: [{ type: "fix", all: true }] });
    expect(planTool("fix_design_issue", { issue: "tipping" })).toEqual({ kind: "commands", commands: [{ type: "fix", rule: "tip_over" }] });
    expect(planTool("set_parameter", { name: "angle", value: 60 })).toEqual({ kind: "commands", commands: [{ type: "param", name: "angle", value: 60 }] });
    expect(planTool("set_parameter", { name: "hole1_inset", delta: 2 })).toEqual({ kind: "commands", commands: [{ type: "param", name: "hole1_inset", delta: 2 }] });
    expect(planTool("list_parameters", {})).toEqual({ kind: "commands", commands: [{ type: "inspect", q: "parameters" }] });
    expect(planTool("look_at_part", {})).toEqual({ kind: "commands", commands: [{ type: "snapshot" }] });
    expect(planTool("look_at_part", { view: "front" })).toEqual({ kind: "commands", commands: [{ type: "snapshot", view: "front" }] });
    expect(() => planTool("set_parameter", { name: "angle" })).toThrow(/value/);
    expect(() => planTool("check_design", { process: "casting" })).toThrow(/Unknown process/);
  });
});
