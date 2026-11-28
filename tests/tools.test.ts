import { describe, expect, it } from "vitest";
import { parse } from "../src/core/parser";
import { MATERIALS, METRIC } from "../src/core/standards";
import {
  ASR_VOCABULARY,
  buildManifest,
  buildPreview,
  coerceArg,
  createsPart,
  describeRequest,
  DICTATION_APPS,
  isClockSentence,
  isGenericRequest,
  matchEnum,
  rewritesHistory,
  sameRequest,
  SYNONYMS,
  fillTemplate,
  frontSite,
  HOOK_TOOLS,
  hookTakes,
  HUB_HOST,
  intentArgs,
  INTENTS,
  isBrowserApp,
  isLocalSite,
  meantForAnotherApp,
  numberFromText,
  parseFormats,
  planTool,
  PREVIEW,
  screwSpec,
  TOOL_NAMES,
  TOOLS,
  toolToCommands,
} from "../src/core/tools";
import type { HookApp, IntentDef, JsonProp } from "../src/core/tools";
import type { Command } from "../src/core/types";
import { contextText, noteCard, resultCard, stateCard, stateData } from "../voiceos/src/cards";
import { clampGlance, GLANCE_ICONS } from "../voiceos/src/glance";
import { checkArgs, GLANCE_ICONS as VALIDATOR_ICONS, validateGlance, validateManifest, validatePreview, validateView } from "../voiceos/validate.mjs";
import type { HubStatus, PartSummary, WireResult } from "../src/core/protocol";

/** Drop undefined keys, as JSON does on the wire, so commands compare by meaning. */
function clean<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

const one = (name: string, args: Record<string, unknown>): Command => {
  const list = toolToCommands(name, args);
  expect(list).toHaveLength(1);
  return list[0];
};

const DECIDED_TOOLS = [
  "create_part", "extrude_face", "add_hole", "add_cutout", "pattern_feature", "round_edges", "add_kit_holes",
  "edit_feature", "history", "set_view", "inspect_part", "export_part", "get_part_state", "run_cad_command",
 "open_app",
];

describe("tool set", () => {
  it("is exactly the decided set", () => {
    expect(TOOL_NAMES).toEqual(DECIDED_TOOLS);
  });

  it("describes every tool as a routing rule and every property", () => {
    for (const t of TOOLS) {
      expect(t.name).toMatch(/^[a-z][a-z0-9_]*$/);
      expect(t.title.length).toBeGreaterThan(2);
      expect(t.description, t.name).toMatch(/\bUse (when|before)\b/);
      expect(t.description, t.name).toMatch(/Spoken Parts/);
      expect(t.inputSchema.type).toBe("object");
      for (const [key, prop] of Object.entries(t.inputSchema.properties)) {
        expect(prop.description.length, `${t.name}.${key}`).toBeGreaterThan(15);
        if (prop.type === "integer") expect(prop.minimum !== undefined && prop.maximum !== undefined, `${t.name}.${key} bounds`).toBe(true);
      }
      for (const r of t.inputSchema.required ?? []) expect(Object.keys(t.inputSchema.properties), t.name).toContain(r);
    }
  });

  it("asks for confirmation only before exporting", () => {
    expect(TOOLS.filter((t) => t.confirmation).map((t) => t.name)).toEqual(["export_part"]);
    const exportTool = TOOLS.find((t) => t.name === "export_part");
    expect(validateView(exportTool?.confirmation, exportTool?.inputSchema.properties)).toEqual([]);
  });

  it("rejects a confirmation that binds an argument the tool does not have", () => {
    const view = { schemaVersion: 1, root: { type: "card", children: [{ type: "textField", bind: "{{nope}}" }], footer: [{ type: "actions", items: [{ label: "No", role: "cancel" }, { label: "Go", role: "confirm" }] }] } };
    expect(validateView(view, { formats: {} }).join(" ")).toMatch(/\{\{nope\}\}/);
  });
});

describe("toolToCommands", () => {
  it("create_part", () => {
    expect(one("create_part", { shape: "plate", length: 96, width: 64, thickness: 3 })).toEqual({ type: "create", shape: "plate", length: 96, width: 64, thickness: 3 });
    expect(one("create_part", { shape: "l_bracket", hole_count: 4, screw_size: "m4" })).toEqual({ type: "create", shape: "lbracket", holes: { count: 4, spec: "M4" } });
    expect(one("create_part", { shape: "L-bracket", length: 40, height: 30, width: 20, thickness: 3 })).toEqual({ type: "create", shape: "lbracket", length: 40, height: 30, width: 20, thickness: 3 });
    expect(one("create_part", { shape: "disc", diameter: "60", thickness: "4 mm" })).toEqual({ type: "create", shape: "disc", diameter: 60, thickness: 4 });
    expect(one("create_part", { shape: "plate", length: 80, width: 80, hole_count: 4, hole_diameter: 5 })).toEqual({ type: "create", shape: "plate", length: 80, width: 80, holes: { count: 4, dia: 5 } });
    // A plate has no diameter; a stray one is ignored. Its "height" can only mean the thickness.
    expect(one("create_part", { shape: "plate", length: 50, width: 40, diameter: 99 })).toEqual({ type: "create", shape: "plate", length: 50, width: 40 });
    expect(one("create_part", { shape: "plate", length: 96, width: 64, height: 3 })).toEqual({ type: "create", shape: "plate", length: 96, width: 64, thickness: 3 });
    expect(one("create_part", { shape: "plate", length: 96, width: 64, thickness: 4, height: 3 })).toEqual({ type: "create", shape: "plate", length: 96, width: 64, thickness: 4 });
    expect(one("create_part", { shape: "disc", length: 60, height: 4 })).toEqual({ type: "create", shape: "disc", diameter: 60, thickness: 4 });
    expect(() => toolToCommands("create_part", {})).toThrow(/shape is required/);
    expect(() => toolToCommands("create_part", { shape: "sphere" })).toThrow(/plate, l_bracket, disc/);
    expect(() => toolToCommands("create_part", { shape: "plate", length: -5 })).toThrow(/greater than zero/);
    expect(() => toolToCommands("create_part", { shape: "plate", hole_count: 2.5 })).toThrow(/whole number/);
  });

  it("extrude_face", () => {
    expect(one("extrude_face", { distance: 20 })).toEqual({ type: "extrude", dist: 20, face: "pointer" });
    expect(one("extrude_face", { distance: -2 })).toEqual({ type: "extrude", dist: -2, face: "pointer" });
    expect(one("extrude_face", { distance: 2, mode: "cut" })).toEqual({ type: "extrude", dist: -2, face: "pointer" });
    expect(one("extrude_face", { distance: -5, mode: "extrude", face: "Top" })).toEqual({ type: "extrude", dist: 5, face: "top" });
    expect(one("extrude_face", { distance: "twenty", face: "this" })).toEqual({ type: "extrude", dist: 20, face: "pointer" });
    expect(() => toolToCommands("extrude_face", {})).toThrow(/distance is required/);
    expect(() => toolToCommands("extrude_face", { distance: 0 })).toThrow(/zero/);
    expect(() => toolToCommands("extrude_face", { distance: "far" })).toThrow(/must be a number/);
    expect(() => toolToCommands("extrude_face", { distance: 5, face: "inside" })).toThrow(/face must be one of/);
  });

  it("add_hole", () => {
    expect(one("add_hole", { screw_size: "M4" })).toEqual({ type: "hole", spec: "M4", where: { at: "pointer" } });
    for (const raw of ["M4", "m4", "4", 4, "M 4", "m four"]) expect(one("add_hole", { screw_size: raw }), String(raw)).toEqual({ type: "hole", spec: "M4", where: { at: "pointer" } });
    expect(one("add_hole", { metric_size: 2.5, where: "center" })).toEqual({ type: "hole", spec: "M2.5", where: { at: "center" } });
    expect(one("add_hole", { diameter: 5, where: "pointer" })).toEqual({ type: "hole", dia: 5, where: { at: "pointer" } });
    expect(one("add_hole", { screw_size: "M3", fit: "tapped", depth: 6 })).toEqual({ type: "hole", spec: "M3", fit: "tap", depth: 6, where: { at: "pointer" } });
    expect(one("add_hole", { screw_size: "M5", counterbore: true })).toEqual({ type: "hole", spec: "M5", cbore: true, where: { at: "pointer" } });
    expect(one("add_hole", { screw_size: "M4", counterbore: false })).toEqual({ type: "hole", spec: "M4", where: { at: "pointer" } });
    expect(one("add_hole", { screw_size: "M4", where: "corners", inset: 8 })).toEqual({ type: "hole", spec: "M4", where: { at: "corners", inset: 8 } });
    expect(one("add_hole", { screw_size: "M4", where: "corners" })).toEqual({ type: "hole", spec: "M4", where: { at: "corners" } });
    expect(one("add_hole", { diameter: 6, where: "xy", x: 10, y: -5 })).toEqual({ type: "hole", dia: 6, where: { at: "xy", x: 10, y: -5 } });
    // Coordinates without `where` still mean a position.
    expect(one("add_hole", { diameter: 6, x: 0, y: 12 })).toEqual({ type: "hole", dia: 6, where: { at: "xy", x: 0, y: 12 } });
    // A screw size wins over a diameter given alongside it.
    expect(one("add_hole", { screw_size: "M4", diameter: 9 })).toEqual({ type: "hole", spec: "M4", where: { at: "pointer" } });
    expect(() => toolToCommands("add_hole", { screw_size: "M7" })).toThrow(/Unknown screw size.*M3/);
    expect(() => toolToCommands("add_hole", { diameter: 5, where: "xy", x: 3 })).toThrow(/needs both x and y/);
    expect(() => toolToCommands("add_hole", { diameter: 5, fit: "tap" })).toThrow(/needs a screw size/);
    expect(() => toolToCommands("add_hole", { diameter: 5, counterbore: true })).toThrow(/needs a screw size/);
    expect(() => toolToCommands("add_hole", { diameter: 5, where: "edge" })).toThrow(/where must be one of/);
  });

  it("add_cutout", () => {
    expect(one("add_cutout", { kind: "slot", length: 20, width: 5 })).toEqual({ type: "slot", len: 20, wid: 5, where: { at: "pointer" } });
    expect(one("add_cutout", { kind: "slot", length: 15, width: 4, angle: 90, depth: 2, where: "center" })).toEqual({ type: "slot", len: 15, wid: 4, ang: 90, depth: 2, where: { at: "center" } });
    expect(one("add_cutout", { kind: "pocket", length: 30, width: 12, depth: 2, corner_radius: 3, where: "xy", x: 5, y: 5 })).toEqual({ type: "pocket", w: 30, h: 12, depth: 2, r: 3, where: { at: "xy", x: 5, y: 5 } });
    expect(one("add_cutout", { kind: "pocket", length: 40, width: 20, through: true })).toEqual({ type: "pocket", w: 40, h: 20, depth: 0, where: { at: "pointer" } });
    expect(one("add_cutout", { kind: "window", length: 40, width: 20 })).toEqual({ type: "pocket", w: 40, h: 20, depth: 0, where: { at: "pointer" } });
    expect(one("add_cutout", { kind: "slot", length: 20, width: 5, depth: 2, through: true })).toEqual({ type: "slot", len: 20, wid: 5, where: { at: "pointer" } });
    expect(() => toolToCommands("add_cutout", { length: 5 })).toThrow(/kind is required/);
    expect(() => toolToCommands("add_cutout", { kind: "slot", where: "corners" })).toThrow(/where must be one of/);
  });

  it("pattern_feature", () => {
    expect(one("pattern_feature", { count_x: 4, count_y: 3, spacing_x: 8 })).toEqual({ type: "pattern", nx: 4, ny: 3, dx: 8, dy: 8 });
    expect(one("pattern_feature", { count_x: 4, count_y: 3, spacing_x: 8, spacing_y: 10, feature: "hole" })).toEqual({ type: "pattern", nx: 4, ny: 3, dx: 8, dy: 10, target: { by: "kind", kind: "hole" } });
    expect(one("pattern_feature", { count_x: 5, spacing_x: 10, feature: "last" })).toEqual({ type: "pattern", nx: 5, ny: 1, dx: 10, dy: 10 });
    expect(one("pattern_feature", { count_y: 3, spacing_y: 12, step: 2 })).toEqual({ type: "pattern", nx: 1, ny: 3, dx: 12, dy: 12, target: { by: "step", step: 2 } });
    expect(one("pattern_feature", { circular_count: 6, feature: "slot" })).toEqual({ type: "cpattern", n: 6, target: { by: "kind", kind: "slot" } });
    expect(one("pattern_feature", { circular_count: "6" })).toEqual({ type: "cpattern", n: 6 });
    expect(() => toolToCommands("pattern_feature", {})).toThrow(/at least two copies/);
    expect(() => toolToCommands("pattern_feature", { count_x: 1, count_y: 1 })).toThrow(/at least two copies/);
    expect(() => toolToCommands("pattern_feature", { count_x: 0 })).toThrow(/whole number from 1/);
    expect(() => toolToCommands("pattern_feature", { count_x: 3, spacing_x: -4 })).toThrow(/greater than zero/);
  });

  it("pattern_feature can repeat what the user points at", () => {
    expect(one("pattern_feature", { count_x: 2, count_y: 2, spacing_x: 48, spacing_y: 32, feature: "pointer" })).toEqual({ type: "pattern", nx: 2, ny: 2, dx: 48, dy: 32, target: { by: "pointer" } });
    expect(one("pattern_feature", { circular_count: 6, feature: "this" })).toEqual({ type: "cpattern", n: 6, target: { by: "pointer" } });
    expect(one("pattern_feature", { count_x: 3, spacing_x: 10, feature: "last" })).toEqual({ type: "pattern", nx: 3, ny: 1, dx: 10, dy: 10 });
  });

  it("round_edges", () => {
    expect(one("round_edges", { kind: "fillet", size: 2 })).toEqual({ type: "fillet", r: 2, edges: "pointer" });
    expect(one("round_edges", { kind: "chamfer", size: 0.5, edges: "all" })).toEqual({ type: "chamfer", d: 0.5, edges: "all" });
    expect(one("round_edges", { kind: "fillet", size: "2 mil", edges: "corners" })).toEqual({ type: "fillet", r: 2, edges: "vertical" });
    expect(one("round_edges", { kind: "bevel", size: 1, edges: "these" })).toEqual({ type: "chamfer", d: 1, edges: "pointer" });
    for (const edges of ["pointer", "all", "vertical", "outline", "top", "bottom", "holes"]) expect(one("round_edges", { kind: "fillet", size: 1, edges })).toEqual({ type: "fillet", r: 1, edges });
    // The outer edges all round, as the parser reads "fillet the outer edges 4 mil".
    for (const edges of ["outer edges", "the outer edges", "outside edges", "perimeter"]) expect(one("round_edges", { kind: "fillet", size: 4, edges })).toEqual({ type: "fillet", r: 4, edges: "outline" });
    expect(one("round_edges", { kind: "fillet", size: 4, edges: "outer corners" })).toEqual({ type: "fillet", r: 4, edges: "vertical" });
    expect(parse("fillet the outer edges 4 mil").commands[0]).toMatchObject({ type: "fillet", r: 4, edges: "outline" });
    expect(() => toolToCommands("round_edges", { kind: "fillet" })).toThrow(/size is required/);
    expect(() => toolToCommands("round_edges", { kind: "fillet", size: 0 })).toThrow(/greater than zero/);
    expect(() => toolToCommands("round_edges", { size: 2 })).toThrow(/kind is required/);
    expect(one("round_edges", { kind: "fillet", size: 2, edges: "sides" })).toEqual({ type: "fillet", r: 2, edges: "vertical" });
    expect(() => toolToCommands("round_edges", { kind: "fillet", size: 2, edges: "wobbly" })).toThrow(/edges must be one of/);
  });

  it("add_kit_holes", () => {
    expect(one("add_kit_holes", { what: "grid" })).toEqual({ type: "kit", what: "grid", where: { at: "pointer" }, face: "pointer" });
    expect(one("add_kit_holes", { what: "grid", kit: "goBILDA", face: "top" })).toEqual({ type: "kit", what: "grid", kit: "gobilda", where: { at: "pointer" }, face: "top" });
    expect(one("add_kit_holes", { what: "nema17" })).toEqual({ type: "kit", what: "nema17", where: { at: "pointer" } });
    expect(one("add_kit_holes", { what: "NEMA 23", where: "center" })).toEqual({ type: "kit", what: "nema23", where: { at: "center" } });
    expect(() => toolToCommands("add_kit_holes", { what: "grid", kit: "lego" })).toThrow(/Unknown kit.*gobilda/);
    expect(() => toolToCommands("add_kit_holes", {})).toThrow(/what is required/);
  });

  it("edit_feature", () => {
    expect(one("edit_feature", { action: "resize", dimension: "length", delta: 10 })).toEqual({ type: "resize", dim: "length", delta: 10 });
    expect(one("edit_feature", { action: "resize", dimension: "thickness", value: 5 })).toEqual({ type: "resize", dim: "thickness", value: 5 });
    expect(one("edit_feature", { action: "resize", dimension: "thinner", delta: -1 })).toEqual({ type: "resize", dim: "thickness", delta: -1 });
    expect(one("edit_feature", { action: "change", feature: "hole", screw_size: "M5" })).toEqual({ type: "edit", target: { by: "kind", kind: "hole" }, spec: "M5" });
    expect(one("edit_feature", { action: "change", feature: "fillet", parameter: "radius", value: 3 })).toEqual({ type: "edit", target: { by: "kind", kind: "fillet" }, param: "radius", value: 3 });
    expect(one("edit_feature", { action: "change", step: 2, parameter: "depth", delta: 1 })).toEqual({ type: "edit", target: { by: "step", step: 2 }, param: "depth", delta: 1 });
    expect(one("edit_feature", { action: "change", value: 4 })).toEqual({ type: "edit", target: { by: "last" }, value: 4 });
    expect(one("edit_feature", { action: "delete" })).toEqual({ type: "delete", target: { by: "last" } });
    expect(one("edit_feature", { action: "delete", feature: "hole", all: true })).toEqual({ type: "delete", target: { by: "kind", kind: "hole", all: true } });
    expect(one("edit_feature", { action: "delete", step: 3, feature: "hole" })).toEqual({ type: "delete", target: { by: "step", step: 3 } });
    expect(one("edit_feature", { action: "move", feature: "hole", direction: "left", distance: 5 })).toEqual({ type: "move", target: { by: "kind", kind: "hole" }, dir: "left", dist: 5 });
    expect(one("edit_feature", { action: "move", direction: "up", distance: -3 })).toEqual({ type: "move", target: { by: "last" }, dir: "up", dist: 3 });
    // "This": the step that made what the user points at. The app works out which one.
    expect(one("edit_feature", { action: "delete", feature: "pointer" })).toEqual({ type: "delete", target: { by: "pointer" } });
    expect(one("edit_feature", { action: "change", feature: "pointer", screw_size: "M5" })).toEqual({ type: "edit", target: { by: "pointer" }, spec: "M5" });
    expect(one("edit_feature", { action: "change", feature: "this", value: 6 })).toEqual({ type: "edit", target: { by: "pointer" }, value: 6 });
    expect(one("edit_feature", { action: "move", feature: "pointer", direction: "left", distance: 5 })).toEqual({ type: "move", target: { by: "pointer" }, dir: "left", dist: 5 });
    // A step number is exact, so it wins over a pointer.
    expect(one("edit_feature", { action: "delete", step: 2, feature: "pointer" })).toEqual({ type: "delete", target: { by: "step", step: 2 } });
    expect(() => toolToCommands("edit_feature", {})).toThrow(/action is required/);
    expect(() => toolToCommands("edit_feature", { action: "resize", dimension: "length" })).toThrow(/value.*delta/);
    expect(() => toolToCommands("edit_feature", { action: "resize", delta: 5 })).toThrow(/resize needs "dimension"/);
    expect(() => toolToCommands("edit_feature", { action: "change", feature: "hole" })).toThrow(/value.*delta.*screw_size/);
    expect(() => toolToCommands("edit_feature", { action: "move", direction: "left" })).toThrow(/distance/);
    expect(() => toolToCommands("edit_feature", { action: "move", distance: 4 })).toThrow(/direction is required/);
  });

  it("history", () => {
    expect(one("history", { action: "undo" })).toEqual({ type: "undo", n: 1 });
    expect(one("history", { action: "undo", count: 3 })).toEqual({ type: "undo", n: 3 });
    expect(one("history", { action: "redo", count: "2" })).toEqual({ type: "redo", n: 2 });
    expect(one("history", { action: "go_to_step", step: 3 })).toEqual({ type: "goto", step: 3 });
    expect(one("history", { action: "go_before", kind: "fillet" })).toEqual({ type: "goto", before: "fillet" });
    expect(one("history", { action: "go_before", step: 3 })).toEqual({ type: "goto", step: 2 });
    expect(one("history", { action: "start_over" })).toEqual({ type: "reset" });
    expect(() => toolToCommands("history", { action: "go_to_step" })).toThrow(/step number/);
    expect(() => toolToCommands("history", { action: "go_before" })).toThrow(/kind/);
    expect(() => toolToCommands("history", { action: "rewind" })).toThrow(/action must be one of/);
  });

  it("set_view", () => {
    for (const view of ["top", "bottom", "front", "back", "left", "right", "iso", "flip", "fit"]) expect(one("set_view", { view })).toEqual({ type: "view", view });
    expect(one("set_view", { view: "isometric" })).toEqual({ type: "view", view: "iso" });
    expect(one("set_view", { display: "wireframe" })).toEqual({ type: "display", mode: "wireframe", on: true });
    expect(one("set_view", { display: "x-ray" })).toEqual({ type: "display", mode: "xray", on: true });
    expect(one("set_view", { display: "dimensions", show: false })).toEqual({ type: "display", mode: "dimensions", on: false });
    expect(one("set_view", { section: "on" })).toEqual({ type: "section", on: true, axis: "x" });
    expect(one("set_view", { section: "on", section_axis: "z" })).toEqual({ type: "section", on: true, axis: "z" });
    expect(one("set_view", { section_axis: "y" })).toEqual({ type: "section", on: true, axis: "y" });
    expect(one("set_view", { section: "off" })).toEqual({ type: "section", on: false });
    expect(one("set_view", { zoom: "in" })).toEqual({ type: "zoom", dir: "in" });
    expect(one("set_view", { spin: "on" })).toEqual({ type: "spin", on: true });
    expect(one("set_view", { spin: "off" })).toEqual({ type: "spin", on: false });
    // Several changes in one call come out in a fixed order.
    expect(toolToCommands("set_view", { display: "wireframe", view: "top", zoom: "out" })).toEqual([
      { type: "view", view: "top" },
      { type: "display", mode: "wireframe", on: true },
      { type: "zoom", dir: "out" },
    ]);
    expect(() => toolToCommands("set_view", {})).toThrow(/Nothing to change/);
    expect(() => toolToCommands("set_view", { view: "sideways" })).toThrow(/view must be one of/);
  });

  it("inspect_part", () => {
    expect(one("inspect_part", { question: "mass", material: "aluminum" })).toEqual({ type: "inspect", q: "mass", material: "aluminium" });
    expect(one("inspect_part", { question: "mass", material: "6061" })).toEqual({ type: "inspect", q: "mass", material: "aluminium" });
    expect(one("inspect_part", { question: "weight" })).toEqual({ type: "inspect", q: "mass" });
    expect(one("inspect_part", { question: "fit", bed_x: 220, bed_y: 220 })).toEqual({ type: "inspect", q: "fit", bed: [220, 220] });
    expect(one("inspect_part", { question: "fit", bed_x: 256, bed_y: 256, bed_z: 250 })).toEqual({ type: "inspect", q: "fit", bed: [256, 256, 250] });
    expect(one("inspect_part", { question: "fit", bed_x: 220 })).toEqual({ type: "inspect", q: "fit", bed: [220, 220] });
    for (const q of ["mass", "size", "fit", "wall", "volume", "holes", "summary"]) expect(one("inspect_part", { question: q })).toEqual({ type: "inspect", q });
    expect(() => toolToCommands("inspect_part", {})).toThrow(/question is required/);
    expect(() => toolToCommands("inspect_part", { question: "mass", material: "cheese" })).toThrow(/Unknown material.*aluminium/);
  });

  it("export_part", () => {
    expect(one("export_part", { formats: "stl" })).toEqual({ type: "export", formats: ["stl"] });
    expect(one("export_part", { formats: "stl, dxf" })).toEqual({ type: "export", formats: ["stl", "dxf"] });
    expect(one("export_part", { formats: "STL and STEP", destination: "  the robotics channel on Slack " })).toEqual({ type: "export", formats: ["stl", "step"], send: "the robotics channel on Slack" });
    expect(one("export_part", { formats: "all" })).toEqual({ type: "export", formats: ["stl", "step", "dxf"] });
    expect(one("export_part", { formats: ".stp" })).toEqual({ type: "export", formats: ["step"] });
    expect(one("export_part", { formats: "dxf file", destination: "" })).toEqual({ type: "export", formats: ["dxf"] });
    expect(parseFormats("stl,stl;dxf")).toEqual(["stl", "dxf"]);
    expect(parseFormats(undefined)).toEqual(["stl"]);
    expect(() => toolToCommands("export_part", { formats: "pdf" })).toThrow(/Unknown export format "pdf".*stl, step, dxf/);
  });

  it("get_part_state and run_cad_command carry no commands", () => {
    expect(planTool("get_part_state", {})).toEqual({ kind: "state" });
    expect(planTool("get_part_state", undefined)).toEqual({ kind: "state" });
    expect(toolToCommands("get_part_state", {})).toEqual([]);
    expect(planTool("run_cad_command", { command: "  set the material to steel " })).toEqual({ kind: "text", text: "set the material to steel" });
    expect(toolToCommands("run_cad_command", { command: "undo" })).toEqual([]);
    expect(() => planTool("run_cad_command", {})).toThrow(/command is required/);
    expect(() => planTool("run_cad_command", { command: "x".repeat(601) })).toThrow(/too long/);
  });

  it("every other tool plans structured commands", () => {
    for (const name of TOOL_NAMES) {
      const plan = planTool(name, PREVIEW[name].args);
      if (name === "get_part_state") expect(plan.kind).toBe("state");
      else if (name === "run_cad_command") expect(plan.kind).toBe("text");
      else if (name === "open_app") expect(plan.kind).toBe("open");
      else expect(plan.kind, name).toBe("commands");
    }
  });

  it("refuses unknown tools and arguments that are not an object", () => {
    expect(() => planTool("make_coffee", {})).toThrow(/Unknown Spoken Parts tool/);
    expect(() => planTool("history", "undo")).toThrow(/must be an object/);
    expect(() => planTool("history", ["undo"])).toThrow(/must be an object/);
  });

  it("never leaves undefined keys in a command", () => {
    for (const name of TOOL_NAMES) {
      for (const cmd of toolToCommands(name, PREVIEW[name].args)) expect(cmd).toEqual(clean(cmd));
    }
  });
});

// ------------------------------------------------------------------ realistic model calls

/**
 * What the MCP server does with a tool call before the handler sees it: each
 * argument goes through coerceArg (with the tool's synonyms), then the strict
 * schema check that zod does. Anything refused here would reach the agent as
 * an input validation error, a full extra round trip in front of an audience.
 */
function viaMcp(tool: string, args: Record<string, unknown>): { refused: string[]; commands: Command[] | string } {
  const def = TOOLS.find((t) => t.name === tool);
  if (!def) throw new Error(tool);
  const coerced: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    const prop = def.inputSchema.properties[key];
    if (!prop) continue; // zod drops unknown keys
    const v = coerceArg(prop, value, tool, key);
    if (v !== undefined) coerced[key] = v;
  }
  const refused = checkArgs(def.inputSchema, coerced);
  if (refused.length) return { refused, commands: [] };
  try {
    return { refused, commands: clean(toolToCommands(tool, coerced)) };
  } catch (err) {
    return { refused, commands: (err as Error).message };
  }
}

// One row per spoken sentence of the spec, with the argument shapes a small model plausibly sends.
const MODEL_CALLS: { said: string; tool: string; args: Record<string, unknown>; want: Command[] | RegExp }[] = [
  { said: "extrude this 20", tool: "extrude_face", args: { distance: 20 }, want: [{ type: "extrude", dist: 20, face: "pointer" }] },
  { said: "extrude this 20", tool: "extrude_face", args: { distance: "20", face: "this" }, want: [{ type: "extrude", dist: 20, face: "pointer" }] },
  { said: "extrude this 20", tool: "extrude_face", args: { distance: "20mm", face: "this face", mode: "add" }, want: [{ type: "extrude", dist: 20, face: "pointer" }] },
  { said: "raise the top 10", tool: "extrude_face", args: { distance: 10, face: "top face" }, want: [{ type: "extrude", dist: 10, face: "top" }] },
  { said: "cut this 2 deep", tool: "extrude_face", args: { distance: 2, mode: "cut", face: "pointer" }, want: [{ type: "extrude", dist: -2, face: "pointer" }] },
  { said: "cut this 2 deep", tool: "extrude_face", args: { distance: "2", mode: "Cut", face: "here" }, want: [{ type: "extrude", dist: -2, face: "pointer" }] },
  { said: "cut this 2 deep", tool: "add_cutout", args: { kind: "pocket", depth: 2 }, want: /use extrude_face with mode "cut"/ },
  { said: "fillet these, 2 mil", tool: "round_edges", args: { kind: "fillet", size: 2, edges: "these" }, want: [{ type: "fillet", r: 2, edges: "pointer" }] },
  { said: "fillet these, 2 mil", tool: "round_edges", args: { kind: "Fillet", size: "2 mil" }, want: [{ type: "fillet", r: 2, edges: "pointer" }] },
  { said: "fillet these, 2 mil", tool: "round_edges", args: { kind: "round", size: 2, edges: "selected" }, want: [{ type: "fillet", r: 2, edges: "pointer" }] },
  { said: "fillet the corners 4", tool: "round_edges", args: { kind: "fillet", size: 4, edges: "corners" }, want: [{ type: "fillet", r: 4, edges: "vertical" }] },
  { said: "fillet the corners 4", tool: "round_edges", args: { kind: "fillet", size: 4, edges: "the corners" }, want: [{ type: "fillet", r: 4, edges: "vertical" }] },
  { said: "fillet the corners 4", tool: "round_edges", args: { kind: "fillet", size: 4, edges: "vertical edges" }, want: [{ type: "fillet", r: 4, edges: "vertical" }] },
  { said: "chamfer all the edges half a mil", tool: "round_edges", args: { kind: "chamfer", size: 0.5, edges: "all edges" }, want: [{ type: "chamfer", d: 0.5, edges: "all" }] },
  { said: "hole here, M4", tool: "add_hole", args: { screw_size: "M4", where: "pointer" }, want: [{ type: "hole", spec: "M4", where: { at: "pointer" } }] },
  { said: "hole here, M4", tool: "add_hole", args: { screw_size: "m4", where: "here" }, want: [{ type: "hole", spec: "M4", where: { at: "pointer" } }] },
  { said: "hole here, M4", tool: "add_hole", args: { metric_size: "M4" }, want: [{ type: "hole", spec: "M4", where: { at: "pointer" } }] },
  { said: "hole here, M4", tool: "add_hole", args: { metric_size: 4, where: "pointer", fit: "clearance" }, want: [{ type: "hole", spec: "M4", where: { at: "pointer" } }] },
  { said: "hole here, M4", tool: "add_hole", args: { screw_size: 4, where: "right here", counterbore: false, depth: null }, want: [{ type: "hole", spec: "M4", where: { at: "pointer" } }] },
  { said: "tapped M3 hole in the center", tool: "add_hole", args: { screw_size: "M3", fit: "tapped", where: "centre" }, want: [{ type: "hole", spec: "M3", fit: "tap", where: { at: "center" } }] },
  { said: "add M3 holes in the corners", tool: "add_hole", args: { screw_size: "M3", where: "in the corners" }, want: [{ type: "hole", spec: "M3", where: { at: "corners" } }] },
  { said: "pattern that 4 by 3 at 8", tool: "pattern_feature", args: { count_x: 4, count_y: 3, spacing_x: 8 }, want: [{ type: "pattern", nx: 4, ny: 3, dx: 8, dy: 8 }] },
  { said: "pattern that 4 by 3 at 8", tool: "pattern_feature", args: { count_x: "4", count_y: "3", spacing_x: "8 mm", feature: "that" }, want: [{ type: "pattern", nx: 4, ny: 3, dx: 8, dy: 8 }] },
  { said: "pattern that 2 by 2 at 48 by 32", tool: "pattern_feature", args: { count_x: 2, count_y: 2, spacing_x: 48, spacing_y: 32 }, want: [{ type: "pattern", nx: 2, ny: 2, dx: 48, dy: 32 }] },
  { said: "pattern that hole 4 by 3 at 8", tool: "pattern_feature", args: { count_x: 4, count_y: 3, spacing_x: 8, feature: "that hole" }, want: [{ type: "pattern", nx: 4, ny: 3, dx: 8, dy: 8, target: { by: "kind", kind: "hole" } }] },
  { said: "pattern this 4 by 3 at 8", tool: "pattern_feature", args: { count_x: 4, count_y: 3, spacing_x: 8, feature: "this" }, want: [{ type: "pattern", nx: 4, ny: 3, dx: 8, dy: 8, target: { by: "pointer" } }] },
  { said: "start a plate 96 by 64, 3 thick", tool: "create_part", args: { shape: "plate", length: 96, width: 64, thickness: 3 }, want: [{ type: "create", shape: "plate", length: 96, width: 64, thickness: 3 }] },
  { said: "start a plate 96 by 64, 3 thick", tool: "create_part", args: { shape: "Plate", length: "96", width: "64", height: "3" }, want: [{ type: "create", shape: "plate", length: 96, width: 64, thickness: 3 }] },
  { said: "make me an L-bracket with four M4 holes", tool: "create_part", args: { shape: "bracket", hole_count: "four", screw_size: "M4" }, want: [{ type: "create", shape: "lbracket", holes: { count: 4, spec: "M4" } }] },
  { said: "make it 10 longer", tool: "edit_feature", args: { action: "resize", dimension: "length", delta: 10 }, want: [{ type: "resize", dim: "length", delta: 10 }] },
  { said: "make it 10 longer", tool: "edit_feature", args: { action: "resize", dimension: "longer", delta: "10" }, want: [{ type: "resize", dim: "length", delta: 10 }] },
  { said: "make it 10 longer", tool: "edit_feature", args: { action: "change", dimension: "length", delta: 10 }, want: [{ type: "resize", dim: "length", delta: 10 }] },
  { said: "make it 10 longer", tool: "edit_feature", args: { dimension: "length", delta: 10 }, want: [{ type: "resize", dim: "length", delta: 10 }] },
  { said: "change the thickness to 5", tool: "edit_feature", args: { action: "change", dimension: "thickness", value: 5 }, want: [{ type: "resize", dim: "thickness", value: 5 }] },
  { said: "change the thickness to 5", tool: "edit_feature", args: { action: "set", parameter: "thickness", value: "5" }, want: [{ type: "resize", dim: "thickness", value: 5 }] },
  { said: "change the thickness to 5", tool: "edit_feature", args: { action: "resize", dimension: "thickness", value: 5 }, want: [{ type: "resize", dim: "thickness", value: 5 }] },
  { said: "change the diameter to 5", tool: "edit_feature", args: { action: "change", dimension: "diameter", value: 5 }, want: /Say which diameter/ },
  { said: "make that hole M5", tool: "edit_feature", args: { action: "change", feature: "hole", screw_size: "M5" }, want: [{ type: "edit", target: { by: "kind", kind: "hole" }, spec: "M5" }] },
  { said: "make that hole M5", tool: "edit_feature", args: { action: "change", feature: "that hole", screw_size: "m5" }, want: [{ type: "edit", target: { by: "kind", kind: "hole" }, spec: "M5" }] },
  { said: "make this hole M5", tool: "edit_feature", args: { action: "change", feature: "this hole", screw_size: "M5" }, want: [{ type: "edit", target: { by: "pointer", kind: "hole" }, spec: "M5" }] },
  { said: "move this hole 5 left", tool: "edit_feature", args: { action: "move", feature: "this hole", direction: "left", distance: 5 }, want: [{ type: "move", target: { by: "pointer", kind: "hole" }, dir: "left", dist: 5 }] },
  { said: "change the fillet radius to 3", tool: "edit_feature", args: { action: "change", feature: "fillet", parameter: "radius", value: 3 }, want: [{ type: "edit", target: { by: "kind", kind: "fillet" }, param: "radius", value: 3 }] },
  { said: "make the slot 30 long", tool: "edit_feature", args: { action: "change", feature: "slot", dimension: "length", value: 30 }, want: [{ type: "edit", target: { by: "kind", kind: "slot" }, param: "length", value: 30 }] },
  { said: "make step 2 deeper by 1", tool: "edit_feature", args: { action: "change", step: "2", parameter: "depth", delta: 1 }, want: [{ type: "edit", target: { by: "step", step: 2 }, param: "depth", delta: 1 }] },
  { said: "delete this", tool: "edit_feature", args: { action: "delete", feature: "this" }, want: [{ type: "delete", target: { by: "pointer" } }] },
  { said: "delete the last one", tool: "edit_feature", args: { action: "remove" }, want: [{ type: "delete", target: { by: "last" } }] },
  { said: "move that hole left 5", tool: "edit_feature", args: { action: "move", feature: "hole", direction: "Left", distance: "5" }, want: [{ type: "move", target: { by: "kind", kind: "hole" }, dir: "left", dist: 5 }] },
  { said: "undo", tool: "history", args: { action: "undo" }, want: [{ type: "undo", n: 1 }] },
  { said: "undo that twice", tool: "history", args: { action: "Undo", count: "2" }, want: [{ type: "undo", n: 2 }] },
  { said: "go back", tool: "history", args: { action: "back" }, want: [{ type: "undo", n: 1 }] },
  { said: "go back to before the fillet", tool: "history", args: { action: "go before", kind: "fillets" }, want: [{ type: "goto", before: "fillet" }] },
  { said: "top view", tool: "set_view", args: { view: "top" }, want: [{ type: "view", view: "top" }] },
  { said: "iso view", tool: "set_view", args: { view: "isometric" }, want: [{ type: "view", view: "iso" }] },
  { said: "x-ray", tool: "set_view", args: { display: "x-ray" }, want: [{ type: "display", mode: "xray", on: true }] },
  { said: "section through the middle", tool: "set_view", args: { section: true }, want: [{ type: "section", on: true, axis: "x" }] },
  { said: "section off", tool: "set_view", args: { section: false }, want: [{ type: "section", on: false }] },
  { said: "spin it", tool: "set_view", args: { spin: "start" }, want: [{ type: "spin", on: true }] },
  { said: "how much does it weigh in aluminium", tool: "inspect_part", args: { question: "mass", material: "aluminium" }, want: [{ type: "inspect", q: "mass", material: "aluminium" }] },
  { said: "how much does it weigh in aluminium", tool: "inspect_part", args: { question: "weight", material: "Aluminum" }, want: [{ type: "inspect", q: "mass", material: "aluminium" }] },
  { said: "what is the smallest wall", tool: "inspect_part", args: { question: "smallest wall" }, want: [{ type: "inspect", q: "wall" }] },
  { said: "will it fit on a 220 by 220 bed", tool: "inspect_part", args: { question: "fits", bed_x: "220", bed_y: "220 mm" }, want: [{ type: "inspect", q: "fit", bed: [220, 220] }] },
  { said: "add the kit hole pattern to this face", tool: "add_kit_holes", args: { what: "grid", face: "this face" }, want: [{ type: "kit", what: "grid", where: { at: "pointer" }, face: "pointer" }] },
  { said: "add the kit hole pattern to this face", tool: "add_kit_holes", args: { what: "kit holes", kit: "gobilda" }, want: [{ type: "kit", what: "grid", kit: "gobilda", where: { at: "pointer" }, face: "pointer" }] },
  { said: "NEMA 17 mount here", tool: "add_kit_holes", args: { what: "NEMA 17", where: "here" }, want: [{ type: "kit", what: "nema17", where: { at: "pointer" } }] },
  { said: "slot here 20 by 5", tool: "add_cutout", args: { kind: "slot", length: "20", width: "5", where: "here" }, want: [{ type: "slot", len: 20, wid: 5, where: { at: "pointer" } }] },
  { said: "cut a window 40 by 20 here", tool: "add_cutout", args: { kind: "window", length: 40, width: 20 }, want: [{ type: "pocket", w: 40, h: 20, depth: 0, where: { at: "pointer" } }] },
  { said: "export the STL", tool: "export_part", args: { formats: "STL" }, want: [{ type: "export", formats: ["stl"] }] },
  { said: "export the STL and the DXF", tool: "export_part", args: { formats: ["stl", "dxf"] }, want: [{ type: "export", formats: ["stl", "dxf"] }] },
  { said: "export the STL and send it to the build channel", tool: "export_part", args: { formats: "stl", destination: "the build channel on Slack" }, want: [{ type: "export", formats: ["stl"], send: "the build channel on Slack" }] },
];

describe("realistic model calls through the MCP argument check", () => {
  for (const row of MODEL_CALLS) {
    it(`"${row.said}" as ${row.tool} ${JSON.stringify(row.args)}`, () => {
      const got = viaMcp(row.tool, row.args);
      expect(got.refused, "refused before the handler").toEqual([]);
      if (row.want instanceof RegExp) expect(got.commands).toMatch(row.want);
      else expect(got.commands).toEqual(row.want);
    });
  }

  it("never refuses a synonym at the door that the tool itself accepts", () => {
    for (const [where, table] of Object.entries(SYNONYMS)) {
      const [tool, key] = where.split(".");
      const prop = TOOLS.find((t) => t.name === tool)?.inputSchema.properties[key];
      expect(prop, where).toBeDefined();
      // A free-text property (edit_feature.feature) is read whole by its tool; there is nothing to refuse at the door.
      if (!prop?.enum) continue;
      for (const [word, to] of Object.entries(table)) {
        expect(prop?.enum, where).toContain(to);
        expect(coerceArg(prop as JsonProp, word, tool, key), `${where}: "${word}"`).toBe(to);
      }
    }
  });

  it("reads this and these as the pointer, and that as the named kind", () => {
    expect(matchEnum("this hole", ["last", "pointer", "hole"])).toBe("pointer");
    expect(matchEnum("that hole", ["last", "pointer", "hole"])).toBe("hole");
    expect(matchEnum("the top face", ["pointer", "top", "bottom"])).toBe("top");
    expect(matchEnum("sideways", ["pointer", "top"])).toBe(null);
  });
});

describe("what a request means", () => {
  it("knows generic, part-making and history-changing requests", () => {
    expect(isGenericRequest(parse("undo").commands)).toBe(true);
    expect(isGenericRequest(parse("extrude this 20").commands)).toBe(false);
    expect(isGenericRequest([])).toBe(false);
    expect(createsPart(parse("start a plate 96 by 64, 3 thick").commands)).toBe(true);
    expect(createsPart(parse("undo").commands)).toBe(false);
    expect(rewritesHistory(parse("delete that").commands)).toBe(true);
    expect(rewritesHistory(parse("top view").commands)).toBe(false);
  });

  // The double-run guard: the agent's tool call for the sentence the hook already ran must be
  // recognised even when its details differ from the parser's reading.
  it("matches the agent's call to the hook's run by meaning, not bytes", () => {
    const same: [string, string, Record<string, unknown>][] = [
      ["hole here, M4", "add_hole", { screw_size: "M4", where: "pointer", fit: "clearance" }],
      ["pattern that 2 by 2 at 48 by 32", "pattern_feature", { count_x: 2, count_y: 2, spacing_x: 48 }],
      ["pattern that 2 by 2 at 48 by 32", "pattern_feature", { count_x: 2, count_y: 2, spacing_x: 48, spacing_y: 32, feature: "hole" }],
      ["pattern that hole 4 by 3 at 8", "pattern_feature", { count_x: 4, count_y: 3, spacing_x: 8 }],
      ["make that hole M5", "edit_feature", { action: "change", feature: "hole", screw_size: "M5" }],
      ["add the kit hole pattern to this face", "add_kit_holes", { what: "grid", kit: "gobilda" }],
      ["delete this", "edit_feature", { action: "delete" }],
      ["fillet these, 2 mil", "round_edges", { kind: "fillet", size: 2 }],
      ["change the thickness to 5", "edit_feature", { action: "change", dimension: "thickness", value: 5 }],
    ];
    for (const [said, tool, args] of same) {
      const hook = parse(said);
      expect(hook.ok, said).toBe(true);
      expect(sameRequest(hook.commands, toolToCommands(tool, args)), `${said} vs ${tool} ${JSON.stringify(args)}`).toBe(true);
    }
    expect(sameRequest(parse("hole here, M4").commands, toolToCommands("round_edges", { kind: "fillet", size: 2 }))).toBe(false);
    // The same kind with another number is another request.
    expect(sameRequest(parse("extrude this 20").commands, toolToCommands("extrude_face", { distance: 5 }))).toBe(false);
    expect(sameRequest(parse("hole here, M4").commands, toolToCommands("add_hole", { screw_size: "M5" }))).toBe(false);
    expect(sameRequest([], [])).toBe(false);
  });

  it("knows the presenter's clock sentences, which the parser leaves alone", () => {
    for (const said of ["Start the clock.", "stop the timer", "Reset the clock please", "show me the clock", "hide the stopwatch"]) {
      expect(isClockSentence(said), said).toBe(true);
      expect(parse(said).ok, said).toBe(false);
    }
    for (const said of ["stop", "start a plate 96 by 64", "what time is it", "clock"]) expect(isClockSentence(said), said).toBe(false);
  });

  it("says what is being done before the app answers, never that it worked", () => {
    expect(describeRequest(parse("fillet the corners 4").commands)).toBe("Working on a 4 mm fillet. Watch the Spoken Parts tab.");
    expect(describeRequest(parse("start a plate 96 by 64, 3 thick").commands)).toBe("Working on a new plate 96 by 64. Watch the Spoken Parts tab.");
    expect(describeRequest(parse("hole here, M4").commands)).toBe("Working on an M4 hole. Watch the Spoken Parts tab.");
    for (const said of ["extrude this 20", "add the kit hole pattern to this face", "pattern that 4 by 3 at 8", "make it 10 longer"]) {
      expect(describeRequest(parse(said).commands), said).toMatch(/^Working on .+\. Watch the Spoken Parts tab\.$/);
      expect(describeRequest(parse(said).commands), said).not.toMatch(/done|added|made|ed\b/i);
    }
  });
});

describe("argument reading", () => {
  it("reads numbers the way models and people write them", () => {
    expect(numberFromText("20")).toBe(20);
    expect(numberFromText(" 2.5 mm ")).toBe(2.5);
    expect(numberFromText("2mm")).toBe(2);
    expect(numberFromText("2 mil")).toBe(2);
    expect(numberFromText("3 millimeters")).toBe(3);
    expect(numberFromText("twenty")).toBe(20);
    expect(numberFromText("twenty-five")).toBe(25);
    expect(numberFromText("two point five")).toBe(2.5);
    expect(numberFromText("-3")).toBe(-3);
    expect(numberFromText("minus 3")).toBe(-3);
    expect(numberFromText("2 cm")).toBe(20);
    expect(numberFromText("1 inch")).toBe(25.4);
    expect(numberFromText("90 degrees")).toBe(90);
    expect(numberFromText("a lot")).toBeNull();
    expect(numberFromText("4 by 3")).toBeNull();
  });

  it("knows every screw size in the standards table and no other", () => {
    for (const key of Object.keys(METRIC)) {
      expect(screwSpec(key)).toBe(key);
      expect(screwSpec(key.toLowerCase())).toBe(key);
      expect(screwSpec(key.slice(1))).toBe(key);
      expect(screwSpec(Number(key.slice(1)))).toBe(key);
    }
    expect(screwSpec("M4 screw")).toBe("M4");
    expect(() => screwSpec("M7")).toThrow(/Unknown screw size/);
    expect(() => screwSpec("big")).toThrow(/Unknown screw size/);
    expect(() => screwSpec(undefined)).toThrow(/Unknown screw size/);
  });

  it("coerces raw arguments toward the schema before strict validation", () => {
    const n = { type: "number", description: "d" } as const;
    const b = { type: "boolean", description: "d" } as const;
    const e: JsonProp = { type: "string", description: "d", enum: ["pointer", "l_bracket", "top"] };
    const s = { type: "string", description: "d" } as const;
    expect(coerceArg(n, "20")).toBe(20);
    expect(coerceArg(n, "20 mm")).toBe(20);
    expect(coerceArg(n, 7)).toBe(7);
    expect(coerceArg(n, "soon")).toBe("soon");
    expect(coerceArg(n, null)).toBeUndefined();
    expect(coerceArg(n, "  ")).toBeUndefined();
    expect(coerceArg(b, "true")).toBe(true);
    expect(coerceArg(b, "No")).toBe(false);
    expect(coerceArg(b, false)).toBe(false);
    expect(coerceArg(e, " Top ")).toBe("top");
    expect(coerceArg(e, "L-Bracket")).toBe("l_bracket");
    expect(coerceArg(e, "sideways")).toBe("sideways");
    expect(coerceArg(s, 4)).toBe("4");
    expect(coerceArg(s, "M4")).toBe("M4");
  });
});

// ------------------------------------------------------------------ manifest

const manifest = buildManifest({ version: "1.2.3" }) as {
  summary: string;
  version: string;
  tools: { name: string; inputSchema: { properties: Record<string, { type: string; enum?: string[] }>; required?: string[] }; confirmation?: unknown }[];
  intents: IntentDef[];
  hooks: { transcript: object; dictation: { apps: string[] } };
  description: string;
  permissions: { kind: string; scope?: string; domains?: string[] }[];
  preferences: { name: string; type: string; default: unknown }[];
  asr: { vocabulary: string[] };
  runtime: { kind: string; command: string; args: string[] };
};

describe("manifest", () => {
  it("passes every VoiceOS validation rule", () => {
    const result = validateManifest(manifest);
    expect(result.errors).toEqual([]);
    expect(result.warnings).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it("survives a JSON round trip unchanged", () => {
    expect(JSON.parse(JSON.stringify(manifest))).toEqual(manifest);
  });

  it("declares the runtime VoiceOS expects and the given version", () => {
    expect(manifest.runtime).toEqual({ kind: "local-mcp", command: "bun", args: ["server.ts"] });
    expect(manifest.version).toBe("1.2.3");
  });

  it("says plainly that it listens, within the summary cap", () => {
    expect(manifest.summary.length).toBeLessThanOrEqual(140);
    expect(manifest.summary).toMatch(/listens/i);
  });

  it("declares hooks with the transcript permission and never lists hook tools", () => {
    expect(manifest.permissions).toContainEqual({ kind: "transcript", scope: "all" });
    expect(Object.keys(manifest.hooks)).toEqual(["transcript", "dictation"]);
    expect(manifest.hooks.dictation.apps).toEqual(DICTATION_APPS);
    expect(DICTATION_APPS.length).toBeGreaterThan(8);
    expect(new Set(DICTATION_APPS.map((a) => a.toLowerCase())).size).toBe(DICTATION_APPS.length);
    for (const app of ["com.google.chrome", "chrome.exe", "msedge.exe", "com.apple.safari"]) expect(DICTATION_APPS).toContain(app);
    // VoiceOS matches these against the bundle id, lower-cased, so they must be lower case, and every one must be a browser to the gate.
    for (const app of DICTATION_APPS) {
      expect(app, app).toBe(app.toLowerCase());
      expect(isBrowserApp({ bundleId: app }), app).toBe(true);
    }
    for (const app of ["com.microsoft.edgemac", "company.thebrowser.browser", "org.mozilla.firefox", "com.brave.browser", "com.operasoftware.opera", "com.vivaldi.vivaldi"]) expect(DICTATION_APPS).toContain(app);
    const names = manifest.tools.map((t) => t.name);
    expect(names).toEqual(DECIDED_TOOLS);
    expect(names).not.toContain(HOOK_TOOLS.transcript);
    expect(names).not.toContain(HOOK_TOOLS.dictation);
  });

  it("asks for exactly the permissions it uses", () => {
    // Hooks need the transcript grant, for both Agent Mode and dictation. The server makes HTTP calls to
    // one host, the hub on this computer, and the network grant names that host and no other.
    expect(manifest.permissions).toEqual([
      { kind: "transcript", scope: "all" },
      { kind: "network", domains: ["127.0.0.1"] },
    ]);
    expect(HUB_HOST).toBe("127.0.0.1");
    expect(manifest.description).toContain(HUB_HOST);
    expect(manifest.description).toMatch(/What it hears/);
  });

  it("offers the Fast commands switch, on by default", () => {
    expect(manifest.preferences).toContainEqual(expect.objectContaining({ name: "FAST_COMMANDS", type: "boolean", default: true }));
  });

  it("orders the speech vocabulary by value", () => {
    // VoiceOS shares about ten terms across apps round-robin by position: the demo's words come first.
    expect(ASR_VOCABULARY.slice(0, 10)).toEqual(["fillet", "M4", "STL", "chamfer", "extrude", "goBILDA", "DXF", "M3", "M5", "counterbore"]);
    expect(ASR_VOCABULARY.length).toBeLessThanOrEqual(50);
    expect(new Set(ASR_VOCABULARY.map((t) => t.toLowerCase())).size).toBe(ASR_VOCABULARY.length);
    for (const term of ASR_VOCABULARY) expect(term).toMatch(/^[^,]{1,80}$/);
    expect(manifest.asr.vocabulary).toEqual(ASR_VOCABULARY);
  });

  it("is caught by the validator when a rule is broken", () => {
    const broken = (change: (m: Record<string, unknown>) => void): string => {
      const copy = JSON.parse(JSON.stringify(manifest)) as Record<string, unknown>;
      change(copy);
      const r = validateManifest(copy);
      expect(r.ok).toBe(false);
      return r.errors.join("\n");
    };
    type Loose = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(broken((m) => (m.summary = "x".repeat(141)))).toMatch(/summary/);
    expect(broken((m) => (m.summary = "Voice CAD for plates and brackets."))).toMatch(/listens/);
    expect(broken((m) => (m.id = "SpokenParts"))).toMatch(/reverse-DNS/);
    expect(broken((m) => (m.permissions = [{ kind: "network", domains: ["127.0.0.1"] }]))).toMatch(/requires the "transcript" permission/);
    expect(broken((m) => (m.permissions = [{ kind: "transcript", scope: "agent" }]))).toMatch(/hooks\.dictation: requires transcript permission scope/);
    expect(broken((m) => delete (m as Loose).hooks.dictation.apps)).toMatch(/dictation hook must name its apps/);
    expect(broken((m) => (m as Loose).tools.push({ name: "voiceos_hook_transcript", description: "Hook. Use when VoiceOS calls it with a transcript payload for this app.", inputSchema: { type: "object", properties: {} } }))).toMatch(/reserved for hooks/);
    expect(broken((m) => ((m as Loose).tools[0].name = "CreatePart"))).toMatch(/snake_case/);
    expect(broken((m) => ((m as Loose).tools[1].description = "Extrudes."))).toMatch(/Use when/);
    expect(broken((m) => delete (m as Loose).tools[1].inputSchema.properties.distance.description)).toMatch(/describe every property/);
    expect(broken((m) => ((m as Loose).tools.find((t: Loose) => t.name === "export_part").confirmation.root.children[1].bind = "{{format}}"))).toMatch(/binding \{\{format\}\}/);
    expect(broken((m) => ((m as Loose).intents[0].tool = "nope"))).toMatch(/must name a declared tool/);
    expect(broken((m) => ((m as Loose).intents[0].utterances.en[0] = "Extrude this"))).toMatch(/missing required \{distance\}/);
    expect(broken((m) => ((m as Loose).intents[0].utterances.en[0] = "Extrude {thing} {distance}"))).toMatch(/unknown placeholder/);
    expect(broken((m) => ((m as Loose).intents[0].slots.distance.type = "string"))).toMatch(/type differs from tool schema/);
    expect(broken((m) => ((m as Loose).intents[0].fixedArgs.face = "inside"))).toMatch(/fixedArgs\.face/);
    expect(broken((m) => ((m as Loose).intents[0].fixedArgs.speed = "fast"))).toMatch(/must be a tool input property/);
    expect(broken((m) => ((m as Loose).intents[1].name = (m as Loose).intents[0].name))).toMatch(/unique snake_case name/);
    expect(broken((m) => delete (m as Loose).intents.find((i: Loose) => i.name === "new_plate").fixedArgs.shape)).toMatch(/shape: required tool input must be fixed or a required slot/);
    expect(broken((m) => (m as Loose).intents.find((i: Loose) => i.name === "standard_view").slots.view.values.push("sideways"))).toMatch(/not allowed by the tool schema/);
    expect(broken((m) => ((m as Loose).intents = Array.from({ length: 31 }, () => (m as Loose).intents[0])))).toMatch(/at most 30 intents/);
    expect(broken((m) => (m as Loose).asr.vocabulary.push("a, b"))).toMatch(/commas/);
    expect(broken((m) => ((m as Loose).asr.vocabulary = Array.from({ length: 51 }, (_, i) => `term ${i}`)))).toMatch(/at most 50/);
    expect(broken((m) => ((m as Loose).tools[0].execution = { mode: "background" }))).toMatch(/background/);
  });
});

// What VoiceOS puts in a hook payload as the frontmost app. Checked against VoiceOS 0.1.43:
// macOS gives a bundle id and the app's name. Windows gives no bundle id, only the process name
// ("chrome", "msedge", "Code"). On both, when VoiceOS can read a browser's address bar it replaces the
// name with the site's registrable domain, and that turns the hub's own 127.0.0.1 into "0.1".
describe("hook gate", () => {
  const browsers: [string, HookApp][] = [
    ["Chrome, macOS", { bundleId: "com.google.Chrome", name: "Google Chrome" }],
    ["Chrome, Windows, as the task brief shapes it", { bundleId: "chrome.exe", name: "Google Chrome" }],
    ["Chrome, Windows, as VoiceOS 0.1.43 sends it", { name: "chrome" }],
    ["Chrome, bundle id only", { bundleId: "com.google.Chrome" }],
    ["Chrome, name only", { bundleId: undefined, name: "Google Chrome" }],
    ["Chrome Canary", { bundleId: "com.google.Chrome.canary", name: "Google Chrome Canary" }],
    ["Chromium", { bundleId: "org.chromium.Chromium", name: "Chromium" }],
    ["Edge, macOS", { bundleId: "com.microsoft.edgemac", name: "Microsoft Edge" }],
    ["Edge, Windows", { bundleId: "msedge.exe", name: "Microsoft Edge" }],
    ["Edge, Windows process name", { name: "msedge" }],
    ["Edge, name only", { name: "Microsoft Edge" }],
    ["Firefox, macOS", { bundleId: "org.mozilla.firefox", name: "Firefox" }],
    ["Firefox, Windows process name", { name: "firefox" }],
    ["Firefox Developer Edition", { bundleId: "org.mozilla.firefoxdeveloperedition", name: "Firefox Developer Edition" }],
    ["Brave, macOS", { bundleId: "com.brave.Browser", name: "Brave Browser" }],
    ["Brave, Windows process name", { name: "brave" }],
    ["Arc, macOS", { bundleId: "company.thebrowser.Browser", name: "Arc" }],
    ["Arc, name only", { name: "Arc" }],
    ["Arc, Windows", { bundleId: "arc.exe", name: "Arc" }],
    ["Safari", { bundleId: "com.apple.Safari", name: "Safari" }],
    ["Safari Technology Preview", { bundleId: "com.apple.SafariTechnologyPreview", name: "Safari Technology Preview" }],
    ["Opera, macOS", { bundleId: "com.operasoftware.Opera", name: "Opera" }],
    ["Opera GX, Windows process name", { name: "opera" }],
    ["Vivaldi, macOS", { bundleId: "com.vivaldi.Vivaldi", name: "Vivaldi" }],
    ["Vivaldi, Windows process name", { name: "vivaldi" }],
    ["a browser named after the site in front", { bundleId: "com.google.Chrome", name: "github.com" }],
    ["the same on Windows, where the name is all there is", { name: "github.com" }],
    ["the Spoken Parts page on 127.0.0.1, as VoiceOS shortens it", { name: "0.1" }],
    ["the Spoken Parts page on localhost", { name: "localhost" }],
  ];
  const others: [string, HookApp | null | undefined][] = [
    ["nothing", undefined],
    ["null", null],
    ["an empty object", {}],
    ["empty strings", { bundleId: "", name: "" }],
    ["null fields", { bundleId: null, name: null }],
    ["VS Code, macOS", { bundleId: "com.microsoft.VSCode", name: "Code" }],
    ["VS Code, Windows", { name: "Code" }],
    ["Slack", { bundleId: "com.tinyspeck.slackmacgap", name: "Slack" }],
    ["Finder", { bundleId: "com.apple.finder", name: "Finder" }],
    ["File Explorer", { name: "explorer" }],
    ["a terminal", { name: "WindowsTerminal" }],
    ["Claude", { name: "claude" }],
    ["VoiceOS itself", { bundleId: "com.voiceos.app", name: "VoiceOS" }],
    // Words that only contain a browser's name.
    ["ArcGIS", { name: "ArcGIS Pro" }],
    ["Search", { name: "SearchHost" }],
    ["a knowledge app", { bundleId: "com.acme.knowledge", name: "Knowledge" }],
    ["Operator", { name: "Operator" }],
    ["Chromecast", { name: "Chromecast" }],
    ["the Edge WebView runtime", { name: "msedgewebview2" }],
    // Names with a dot in them that are not websites.
    ["Paint.NET", { name: "Paint.NET" }],
    ["a process name that kept its extension", { name: "notepad.exe" }],
    ["a version number in a name", { name: "python3.12" }],
    ["a name with a space", { name: "my app.com helper" }],
  ];

  it("knows a web browser by bundle id or by name, on macOS and on Windows", () => {
    for (const [label, app] of browsers) expect(isBrowserApp(app), label).toBe(true);
    for (const [label, app] of others) expect(isBrowserApp(app), label).toBe(false);
    // Not an object at all: a payload field of the wrong type must not throw.
    for (const junk of ["chrome", 5, true, []]) expect(isBrowserApp(junk as unknown as HookApp), String(junk)).toBe(false);
  });

  it("reads the site in front out of the app name, and knows its own", () => {
    expect(frontSite({ name: "github.com" })).toBe("github.com");
    expect(frontSite({ name: "mail.google.com" })).toBe("mail.google.com");
    expect(frontSite({ name: "0.1" })).toBe("0.1");
    expect(frontSite({ name: "127.0.0.1" })).toBe("127.0.0.1");
    expect(frontSite({ name: "localhost" })).toBe("localhost");
    expect(frontSite({ name: "[::1]" })).toBe("[::1]");
    for (const name of ["Google Chrome", "chrome", "Code", "Paint.NET", "notepad.exe", "Safari.app", "python3.12", "", " "]) expect(frontSite({ name }), name).toBeNull();
    expect(frontSite(null)).toBeNull();
    expect(frontSite({ bundleId: "github.com" })).toBeNull();

    for (const site of ["localhost", "127.0.0.1", "127.1.2.3", "0.1", "[::1]", "::1"]) expect(isLocalSite(site), site).toBe(true);
    for (const site of ["github.com", "google.com", "192.168.1.20", "1.1", "0.1.com", "localhost.evil.example", "example.localhost.io"]) expect(isLocalSite(site), site).toBe(false);
  });

  const focused = { focused: true, visible: true };
  const onScreen = { focused: false, visible: true };
  const hidden = { focused: false, visible: false };
  const chromeMac: HookApp = { bundleId: "com.google.Chrome", name: "Google Chrome" };
  const chromeWindows: HookApp = { name: "chrome" };
  const editor: HookApp = { bundleId: "com.microsoft.VSCode", name: "Code" };

  it("takes a sentence when the tab has focus, whatever is named as the app in front", () => {
    for (const event of ["transcript", "dictation"] as const) {
      for (const app of [chromeMac, chromeWindows, editor, { name: "google.com" }, null, undefined, {}]) expect(hookTakes(event, focused, app), `${event} ${JSON.stringify(app)}`).toBe(true);
    }
  });

  it("takes a sentence when the tab is on screen and a web browser is in front", () => {
    for (const event of ["transcript", "dictation"] as const) {
      for (const [label, app] of browsers.filter(([, a]) => frontSite(a) === null)) expect(hookTakes(event, onScreen, app), `${event}: ${label}`).toBe(true);
      for (const [label, app] of others) expect(hookTakes(event, onScreen, app), `${event}: ${label}`).toBe(false);
      for (const site of ["0.1", "localhost", "127.0.0.1"]) expect(hookTakes(event, onScreen, { bundleId: "com.google.Chrome", name: site }), `${event}: ${site}`).toBe(true);
    }
  });

  it("takes nothing while the tab is hidden", () => {
    for (const event of ["transcript", "dictation"] as const) {
      for (const [label, app] of browsers) expect(hookTakes(event, hidden, app), `${event}: ${label}`).toBe(false);
      for (const [label, app] of others) expect(hookTakes(event, hidden, app), `${event}: ${label}`).toBe(false);
    }
    // Focus without visibility cannot happen in a browser, but focus is the stronger word if it does.
    expect(hookTakes("transcript", { focused: true, visible: false }, editor)).toBe(true);
  });

  // With the tab merely on screen, another website named as the page in front means the person is
  // working in that page: dictation is headed into it, and a sentence to the agent is about it.
  it("leaves a sentence to another website that VoiceOS names as the page in front", () => {
    for (const site of ["google.com", "mail.google.com", "github.com", "192.168.1.20"]) {
      const app: HookApp = { bundleId: "com.google.Chrome", name: site };
      for (const event of ["transcript", "dictation"] as const) {
        expect(hookTakes(event, onScreen, app), `${event} ${site}`).toBe(false);
        expect(hookTakes(event, onScreen, { name: site }), `${event} ${site}, Windows`).toBe(false);
        expect(hookTakes(event, focused, app), `${event} ${site}, tab focused`).toBe(true);
      }
    }
  });

  // D3: bare generic words are as likely to be meant for something else. They need the tab focused.
  it("takes generic commands only when the tab has focus", () => {
    const generic = ["undo", "redo", "never mind", "scratch that", "go back", "stop", "top", "front", "fit", "zoom in", "delete that", "reset", "how big is it", "start over"];
    for (const words of generic) {
      const parsed = parse(words);
      expect(parsed.ok, words).toBe(true);
      expect(isGenericRequest(parsed.commands), words).toBe(true);
      for (const event of ["transcript", "dictation"] as const) {
        expect(hookTakes(event, onScreen, chromeWindows, parsed.commands), `${event} "${words}" on screen`).toBe(false);
        expect(hookTakes(event, focused, chromeWindows, parsed.commands), `${event} "${words}" focused`).toBe(true);
      }
    }
    for (const words of ["extrude this 20", "hole here, M4", "fillet these 2", "pattern that 2 by 2 at 48 by 32", "start a plate 96 by 64, 3 thick", "make it 10 longer", "export the stl"]) {
      const parsed = parse(words);
      expect(isGenericRequest(parsed.commands), words).toBe(false);
      expect(hookTakes("transcript", onScreen, chromeWindows, parsed.commands), words).toBe(true);
    }
  });
});

describe("preview fixtures", () => {
  it("cover every tool with arguments that satisfy its schema", () => {
    expect(Object.keys(PREVIEW)).toEqual(TOOL_NAMES);
    expect(validatePreview(buildPreview(), manifest)).toEqual([]);
  });

  it("need no pointer, so they run without a hand on the mouse", () => {
    for (const name of TOOL_NAMES) expect(JSON.stringify(toolToCommands(name, PREVIEW[name].args)), name).not.toContain("pointer");
  });
});

// ------------------------------------------------------------------ fast intents

interface Filled {
  intent: IntentDef;
  template: string;
  phrase: string;
  slotValues: Record<string, string>;
}

/** Every utterance of every intent, with its slots filled from each example (enum slots from each value). */
function filledUtterances(): Filled[] {
  const out: Filled[] = [];
  for (const intent of INTENTS) {
    const slots = Object.entries(intent.slots ?? {});
    const choices = slots.map(([, slot]) => (slot.type === "enum" ? (slot.values ?? []) : (slot.examples ?? [])));
    // Two slots or fewer: try every combination. More: step through the examples together.
    const combos: string[][] = [];
    if (choices.length <= 2 && choices.reduce((n, c) => n * c.length, 1) <= 24) {
      const walk = (k: number, picked: string[]) => {
        if (k === choices.length) return void combos.push(picked);
        for (const c of choices[k]) walk(k + 1, [...picked, c]);
      };
      walk(0, []);
    } else {
      const rounds = Math.max(1, ...choices.map((c) => c.length));
      for (let i = 0; i < rounds; i++) combos.push(choices.map((c) => c[i % c.length]));
    }
    for (const template of intent.utterances.en) {
      for (const combo of combos) {
        const slotValues: Record<string, string> = {};
        // VoiceOS fills only the slots the matched utterance names.
        slots.forEach(([key], k) => {
          if (template.includes(`{${key}}`)) slotValues[key] = combo[k];
        });
        out.push({ intent, template, phrase: fillTemplate(template, slotValues), slotValues });
      }
    }
  }
  return out;
}

describe("fast intents", () => {
  const filled = filledUtterances();

  it("stay within the 30 intent limit and name real tools", () => {
    expect(INTENTS.length).toBeLessThanOrEqual(30);
    expect(new Set(INTENTS.map((i) => i.name)).size).toBe(INTENTS.length);
    for (const i of INTENTS) expect(TOOL_NAMES, i.name).toContain(i.tool);
  });

  it("give 3 to 8 utterances each, with examples for every number slot", () => {
    for (const i of INTENTS) {
      expect(i.utterances.en.length, i.name).toBeGreaterThanOrEqual(3);
      expect(i.utterances.en.length, i.name).toBeLessThanOrEqual(8);
      expect(i.response.en.length, i.name).toBeGreaterThan(3);
      for (const [key, slot] of Object.entries(i.slots ?? {})) {
        // An optional slot must still be said somewhere, or it can never be filled.
        if (slot.required !== true) expect(i.utterances.en.some((u) => u.includes(`{${key}}`)), `${i.name}.${key}`).toBe(true);
        if (slot.type === "enum") expect(slot.values?.length, `${i.name}.${key}`).toBeGreaterThan(0);
        else expect(slot.examples?.length, `${i.name}.${key}`).toBeGreaterThan(0);
      }
    }
  });

  it("cover the commands that must feel instant", () => {
    const phrases = filled.map((f) => f.phrase.toLowerCase());
    for (const must of [
      "extrude this 20", "cut this 2 deep", "fillet these 2", "chamfer these 1", "hole here, m4", "hole here, 5 mil", "pattern that 4 by 3 at 8",
      "top view", "front view", "undo", "redo", "start a plate 96 by 64, 3 thick", "make it 10 longer", "make it 10 wider", "make it 1 thicker",
      "change the thickness to 5", "how much does it weigh in aluminium", "what is the smallest wall", "flip it over", "section through the middle",
      "zoom to fit", "pattern that 2 by 2 at 48 by 32", "add the kit hole pattern to this face", "open spoken parts",
    ]) {
      expect(phrases, must).toContain(must);
    }
  });

  it("leave no placeholder unfilled", () => {
    for (const f of filled) expect(f.phrase, f.template).not.toMatch(/[{}]/);
    for (const i of INTENTS) {
      const sample: Record<string, string> = {};
      for (const [key, slot] of Object.entries(i.slots ?? {})) sample[key] = (slot.type === "enum" ? slot.values : slot.examples)?.[0] ?? "";
      expect(fillTemplate(i.response.en, { ...i.fixedArgs, ...sample }), i.name).not.toMatch(/[{}]/);
    }
  });

  it("produce arguments that satisfy the tool schema and map to commands", () => {
    for (const f of filled) {
      const tool = TOOLS.find((t) => t.name === f.intent.tool);
      const args = intentArgs(f.intent, f.slotValues);
      expect(checkArgs(tool?.inputSchema, args), `${f.intent.name}: "${f.phrase}"`).toEqual([]);
      if (f.intent.tool === "open_app") continue;
      const commands = toolToCommands(f.intent.tool, args);
      expect(commands.length, `${f.intent.name}: "${f.phrase}"`).toBeGreaterThan(0);
    }
  });

  // The transcript hook runs sentences through the parser with no model in
  // the loop; the fast intents run them through the tools. Both must land on
  // the same command, or the same words would do different things depending
  // on which path won.
  it("agree with the deterministic parser on every filled utterance", () => {
    const disagreements: string[] = [];
    for (const f of filled) {
      if (f.intent.tool === "open_app") continue; // not a CAD command: the parser has nothing to say about it
      const viaIntent = clean(toolToCommands(f.intent.tool, intentArgs(f.intent, f.slotValues)));
      const parsed = parse(f.phrase);
      const viaParser = clean(parsed.commands);
      if (!parsed.ok) disagreements.push(`${f.intent.name}: "${f.phrase}" is not understood by the parser${parsed.hint ? ` (${parsed.hint})` : ""}`);
      else if (JSON.stringify(viaParser) !== JSON.stringify(viaIntent)) {
        // Key order is not meaning: compare structurally before calling it a difference.
        try {
          expect(viaParser).toEqual(viaIntent);
        } catch {
          disagreements.push(`${f.intent.name}: "${f.phrase}" parser ${JSON.stringify(viaParser)} vs intent ${JSON.stringify(viaIntent)}`);
        }
      }
    }
    expect(disagreements).toEqual([]);
  });

  it("name every required slot in every utterance, with the type the tool expects", () => {
    for (const i of INTENTS) {
      const tool = TOOLS.find((t) => t.name === i.tool);
      const props = tool?.inputSchema.properties ?? {};
      for (const [key, slot] of Object.entries(i.slots ?? {})) {
        expect(props[key], `${i.name}.${key} is a tool input`).toBeDefined();
        // VoiceOS accepts a number slot for a number or an integer input, and an enum or string slot for a string input.
        const wanted = slot.type === "number" ? ["number", "integer"] : ["string"];
        expect(wanted, `${i.name}.${key}: slot ${slot.type}, tool ${props[key].type}`).toContain(props[key].type);
        if (slot.type === "enum" && props[key].enum) for (const v of slot.values ?? []) expect(props[key].enum, `${i.name}.${key}`).toContain(v);
        expect(Object.keys(i.fixedArgs ?? {}), `${i.name}.${key} is both a slot and fixed`).not.toContain(key);
        if (slot.required) for (const u of i.utterances.en) expect(u, `${i.name}: "${u}" has no {${key}}`).toContain(`{${key}}`);
      }
      const given = new Set([...Object.keys(i.slots ?? {}), ...Object.keys(i.fixedArgs ?? {})]);
      for (const required of tool?.inputSchema.required ?? []) expect([...given], `${i.name} must give ${required}`).toContain(required);
      for (const u of [...i.utterances.en, i.response.en]) for (const m of u.matchAll(/\{([^{}]+)\}/g)) expect([...given], `${i.name}: "${u}"`).toContain(m[1]);
    }
  });

  // A fast intent is matched on what is said in Agent Mode anywhere, with no check of what is on
  // screen; only the hooks have that gate. So the loose ways to say undo, which the parser accepts
  // behind the gate, must never be intents: "never mind" said to the agent about an email would
  // take a step off the part.
  it("keep the undo intent to words that can only mean undo", () => {
    const undo = INTENTS.find((i) => i.name === "undo") as IntentDef;
    const said = undo.utterances.en.map((u) => u.toLowerCase());
    for (const loose of ["go back", "scratch that", "never mind", "nevermind", "oops", "cancel", "cancel that", "no", "stop"]) expect(said, loose).not.toContain(loose);
    for (const u of said) expect(u, u).toMatch(/\bundo\b|\btake that back\b|\bgo back one step\b/);
    for (const i of INTENTS) for (const u of i.utterances.en) expect(u.trim().split(/\s+/).length > 1 || /^(undo|redo)$/i.test(u), `${i.name}: "${u}" is a single common word`).toBe(true);
  });

  // An intent cannot see the pointer. "This" as a face, an edge or a spot is passed on as "pointer"
  // and resolved by the app; "this" as a step ("pattern this", "make this longer" over a slot) would
  // be answered with the last step or the whole part, which is a different thing from what was meant.
  it("never use this or these for a step", () => {
    for (const i of INTENTS.filter((x) => x.tool === "pattern_feature" || x.tool === "edit_feature" || x.tool === "history")) {
      for (const u of i.utterances.en) expect(u, `${i.name}: "${u}"`).not.toMatch(/(?:this|these|here)/i);
      expect(JSON.stringify(i.fixedArgs ?? {}), i.name).not.toContain("pointer");
    }
    // Where an intent does say "this", "these" or "here", the tool call must carry "pointer" for the app to resolve.
    for (const i of INTENTS) {
      if (!i.utterances.en.some((u) => /(?:this|these|here)/i.test(u))) continue;
      if (i.tool === "export_part" || i.tool === "inspect_part") continue; // "this part", "export this": the whole part
      expect(Object.values(i.fixedArgs ?? {}), i.name).toContain("pointer");
    }
  });

  it("refuse to build arguments when a required slot is missing or not a number", () => {
    const extrude = INTENTS.find((i) => i.name === "extrude_this") as IntentDef;
    expect(intentArgs(extrude, { distance: "20" })).toEqual({ mode: "extrude", face: "pointer", distance: 20 });
    expect(() => intentArgs(extrude, {})).toThrow(/needs a value for \{distance\}/);
    expect(() => intentArgs(extrude, { distance: "lots" })).toThrow(/must be a number/);
  });

  it("offer every material the app knows for the weight question", () => {
    const weight = INTENTS.find((i) => i.name === "weight_in_material");
    expect(weight?.slots?.material.values).toEqual(MATERIALS.map((m) => m.key));
  });
});

// ------------------------------------------------------------------ glance cards

const part: PartSummary = {
  name: "plate-96x64x3",
  steps: [
    { n: 1, title: "Plate", detail: "96 × 64 × 3", ok: true },
    { n: 2, title: "M4 clearance hole × 4", detail: "Ø4.5 · through · corners, 6 in", ok: true },
    { n: 3, title: "Fillet R2", detail: "corners (4)", ok: false },
  ],
  size: [96, 64, 3],
  volume: 18240.51,
  material: "aluminium",
  kit: "gobilda",
};

const status = (over: Partial<NonNullable<HubStatus["active"]>> = {}, tabs = 1): HubStatus => ({
  ok: true,
  version: "test",
  tabs,
  active: tabs ? { focused: true, visible: true, part, pointer: { kind: "face", desc: "top face", point: [12.5, -4, 3], selectedFaces: 0, selectedEdges: 2 }, lastSeenMs: 20, ...over } : null,
  exportDir: "C:\\exports",
  url: "http://127.0.0.1:4517",
});

const ok = (say: string, extra: Partial<WireResult> = {}): WireResult => ({ ok: true, type: "fillet", say, changed: true, ...extra });

describe("glance cards", () => {
  it("uses the same icon list as the validator", () => {
    expect([...GLANCE_ICONS]).toEqual(VALIDATOR_ICONS);
    expect(GLANCE_ICONS).toHaveLength(34);
  });

  it("builds a valid three block card for an ordinary result", () => {
    const blocks = resultCard([ok("Filleted 4 corners, radius 2.")], part);
    expect(validateGlance(blocks)).toEqual({ ok: true, errors: [], valid: 3 });
    expect(blocks.map((b) => b.type)).toEqual(["header", "list", "keyValue"]);
    expect(blocks[0]).toEqual({ type: "header", icon: "check", title: "Spoken Parts", trailing: "plate-96x64x3" });
    expect(blocks[1]).toEqual({ type: "list", rows: [{ title: "Filleted 4 corners, radius 2." }] });
    expect(blocks[2]).toEqual({ type: "keyValue", pairs: [["Size", "96 × 64 × 3 mm"], ["Steps", "3"], ["Material", "Aluminium 6061"]] });
  });

  it("passes the app's own card through when it is valid", () => {
    const own = [{ type: "header", icon: "chart", title: "Weight" }, { type: "stats", items: [{ label: "Mass", value: "49.2 g" }] }];
    expect(resultCard([ok("About 49 grams.", { card: own })], part)).toEqual(own);
  });

  it("falls back to its own card when the app's card is all off-schema", () => {
    const blocks = resultCard([ok("Done.", { card: [{ type: "hologram", title: "?" }, { type: "header" }] })], part);
    expect(blocks.map((b) => b.type)).toEqual(["header", "list", "keyValue"]);
    expect(validateGlance(blocks).ok).toBe(true);
  });

  it("lists exported files with the end of their path", () => {
    const long = `C:\\Users\\someone\\Documents\\Projects\\spoken-parts\\exports\\2026-11-27\\plate-96x64x3.stl`;
    const blocks = resultCard([ok("Exported STL.", { type: "export", changed: false, files: [{ name: "plate-96x64x3.stl", format: "stl", path: long, size: 20484 }] })], part, [{ name: "plate-96x64x3.stl", format: "stl", path: long, size: 20484 }]);
    expect(validateGlance(blocks).ok).toBe(true);
    const rows = (blocks[1] as unknown as { rows: { title: string; subtitle: string; trailing: string }[] }).rows;
    expect(rows[0].title).toBe("plate-96x64x3.stl");
    expect(rows[0].subtitle.length).toBeLessThanOrEqual(72);
    expect(rows[0].subtitle.endsWith("plate-96x64x3.stl")).toBe(true);
    expect(rows[0].trailing).toBe("20 KB");
  });

  it("moves a long sentence to the subtitle and marks failures", () => {
    const long = "The fillet is too big for these edges, so nothing changed. Try a radius under 1.5 millimetres instead.";
    const blocks = resultCard([{ ok: false, type: "fillet", say: long, changed: false }], part);
    expect(validateGlance(blocks).ok).toBe(true);
    expect(blocks[0].icon).toBe("x");
    const row = (blocks[1] as unknown as { rows: Record<string, unknown>[] }).rows[0];
    expect(row.title).toBe("Fillet");
    expect(String(row.subtitle).length).toBeLessThanOrEqual(72);
    expect(row.badge).toEqual({ text: "Failed", tone: "bad" });
  });

  it("still makes a card with no part and no results", () => {
    expect(validateGlance(resultCard([], null)).ok).toBe(true);
    expect(validateGlance(noteCard("Working on it. Watch the Spoken Parts tab.")).ok).toBe(true);
    expect(validateGlance(noteCard("x".repeat(300), "x")).ok).toBe(true);
  });

  it("shows the steps and the pointer for get_part_state", () => {
    const blocks = stateCard(status());
    expect(validateGlance(blocks)).toEqual({ ok: true, errors: [], valid: 3 });
    const rows = (blocks[1] as unknown as { rows: Record<string, unknown>[] }).rows;
    expect(rows.map((r) => r.title)).toEqual(["1. Plate", "2. M4 clearance hole × 4", "3. Fillet R2"]);
    expect(rows[2].badge).toEqual({ text: "Failed", tone: "bad" });
    expect((blocks[2] as unknown as { pairs: string[][] }).pairs).toContainEqual(["Pointing at", "top face; 2 edges selected"]);
    const data = stateData(status()) as { part: { steps: unknown[]; size_mm: number[] }; pointer: { description: string; selected_edges: number } };
    expect(data.part.steps).toHaveLength(3);
    expect(data.part.size_mm).toEqual([96, 64, 3]);
    expect(data.pointer).toMatchObject({ description: "top face", selected_edges: 2 });
  });

  it("shows only the last six of many steps, and an empty part honestly", () => {
    const many = { ...part, steps: Array.from({ length: 14 }, (_, i) => ({ n: i + 1, title: `Hole ${i + 1}`, detail: "Ø4.5", ok: true })) };
    const blocks = stateCard(status({ part: many }));
    expect(validateGlance(blocks).ok).toBe(true);
    const list = blocks[1] as unknown as { header: string; rows: { title: string }[] };
    expect(list.header).toBe("Last 6 of 14 steps");
    expect(list.rows.map((r) => r.title)).toEqual(["9. Hole 9", "10. Hole 10", "11. Hole 11", "12. Hole 12", "13. Hole 13", "14. Hole 14"]);
    const empty = stateCard(status({ part: { ...part, name: "part", steps: [], size: null, volume: 0 }, pointer: null }));
    expect(validateGlance(empty).ok).toBe(true);
    expect((empty[1] as unknown as { rows: { title: string }[] }).rows[0].title).toBe("No part yet");
    expect(stateData(status({}, 0))).toMatchObject({ part: null, pointer: null, tab: null });
  });

  it("gives the agent a compact context that explains the pointer", () => {
    const text = contextText(status());
    expect(text.length).toBeLessThanOrEqual(2000);
    expect(text).toContain("plate-96x64x3");
    expect(text).toContain("96 × 64 × 3 mm");
    expect(text).toContain("3. Fillet R2: corners (4) (failed)");
    expect(text).toContain("top face at (12.5, -4, 3) mm");
    expect(text).toContain('"pointer"');
    const many = { ...part, steps: Array.from({ length: 200 }, (_, i) => ({ n: i + 1, title: "Pocket", detail: "x".repeat(400), ok: true })) };
    const big = contextText(status({ part: many }));
    expect(big.length).toBeLessThanOrEqual(2000);
    expect(big).toContain('"pointer"');
    expect(contextText(status({}, 0))).toBe("");
  });
});

describe("clampGlance", () => {
  it("keeps valid blocks exactly as they are", () => {
    const blocks = [
      { type: "header", icon: "sparkle", title: "Spoken Parts", trailing: "96 × 64 × 3 mm" },
      { type: "stats", items: [{ label: "Mass", value: "49.2 g", delta: "+3%", tone: "good" }] },
      { type: "keyValue", pairs: [["Material", "Aluminium 6061"]] },
    ];
    expect(clampGlance(blocks)).toEqual(blocks);
    expect(validateGlance(clampGlance(blocks)).ok).toBe(true);
  });

  it("shortens over-cap strings instead of losing the block", () => {
    const out = clampGlance([
      { type: "header", title: "T".repeat(90), trailing: "x".repeat(70), icon: "rocket" },
      { type: "list", header: "H".repeat(80), rows: Array.from({ length: 9 }, (_, i) => ({ title: `row ${i} ${"t".repeat(80)}`, subtitle: "s".repeat(100), trailing: "r".repeat(40), badge: { text: "b".repeat(40), tone: "purple" }, icon: "nope" })) },
      { type: "keyValue", pairs: [["l".repeat(50), "v".repeat(100)], { label: "Object form", value: 12 }, ["", "dropped"], ["a", "b"], ["c", "d"], ["e", "f"], ["g", "h"]] },
    ]);
    expect(validateGlance(out)).toEqual({ ok: true, errors: [], valid: 3 });
    const [header, list, kv] = out as unknown as [Record<string, string>, { header: string; rows: Record<string, unknown>[] }, { pairs: string[][] }];
    expect(header.title).toHaveLength(60);
    expect(header.title.endsWith("…")).toBe(true);
    expect(header.icon).toBeUndefined();
    expect(list.rows).toHaveLength(6);
    expect(list.rows[0].icon).toBeUndefined();
    expect(list.rows[0].badge).toEqual({ text: `${"b".repeat(23)}…` });
    expect(kv.pairs).toHaveLength(5);
    expect(kv.pairs[1]).toEqual(["Object form", "12"]);
  });

  it("drops what cannot be repaired, keeps at most three blocks and one chart", () => {
    const out = clampGlance([
      { type: "widget", html: "<b>no</b>" },
      { type: "header" },
      { type: "stats", items: [] },
      "nonsense",
      null,
      { type: "bars", labels: ["Mon", "Tue", "Wed"], values: [1, 2, 3] },
      { type: "line", points: [1, 2, 3] },
      { type: "splitBar", segments: [["a", 1], ["b", 2]] },
      { type: "divider" },
      { type: "badges", items: [{ text: "ok", tone: "good" }, "plain"] },
      { type: "progress", value: 40, max: 0, style: "spiral" },
    ]);
    expect(out.map((b) => b.type)).toEqual(["bars", "divider", "badges"]);
    expect(validateGlance(out).ok).toBe(true);
    expect(clampGlance("not a list")).toEqual([]);
    expect(clampGlance([])).toEqual([]);
  });

  it("repairs rows and charts", () => {
    const out = clampGlance([
      { type: "row", children: [{ type: "progress", style: "ring", value: 51, icon: "car", tone: "good" }, { type: "stats", items: [{ label: "911 Carrera", value: "51% · 189 mi" }] }, { type: "row", children: [] }] },
      { type: "row", children: [{ type: "badges", items: [{ text: "alone" }] }, { type: "header" }] },
      { type: "line", points: Array.from({ length: 80 }, (_, i) => i), baseline: Number.NaN, start: "a long start label here", tone: "good" },
    ]);
    expect(validateGlance(out)).toEqual({ ok: true, errors: [], valid: 3 });
    expect(out[0].type).toBe("row");
    expect((out[0] as unknown as { children: unknown[] }).children).toHaveLength(2);
    // A row left with one child is shown as that child.
    expect(out[1]).toEqual({ type: "badges", items: [{ text: "alone" }] });
    expect((out[2] as unknown as { points: number[] }).points).toHaveLength(60);
    expect(out[2].baseline).toBeUndefined();
  });

  it("keeps the whole card under the size limit", () => {
    const fat = { type: "bars", labels: ["a", "b"], values: [1, 2] };
    const rows = Array.from({ length: 6 }, () => ({ title: "t".repeat(60), subtitle: "s".repeat(72) }));
    const out = clampGlance([{ type: "list", rows }, fat, { type: "list", rows }]);
    expect(JSON.stringify({ blocks: out }).length).toBeLessThanOrEqual(32000);
    expect(validateGlance(out).ok).toBe(true);
  });
});

describe("validateGlance", () => {
  it("accepts the documented example cards", () => {
    expect(validateGlance([
      { type: "header", icon: "globe", title: "Hacker News", trailing: "Front page" },
      { type: "list", rows: [{ title: "Show HN: I built a tiny ASR rig", subtitle: "jdoe · 128 comments", trailing: "412▲" }] },
    ]).ok).toBe(true);
    expect(validateGlance([
      { type: "header", icon: "bed", title: "Sleep", trailing: "7 h 58 min" },
      { type: "splitBar", unit: "m", segments: [["Deep", 29], ["Core", 235], ["REM", 92], ["Awake", 62]] },
    ]).ok).toBe(true);
    expect(validateGlance([{ type: "row", children: [{ type: "progress", style: "ring", value: 51, icon: "car", tone: "good" }, { type: "stats", items: [{ label: "911 Carrera", value: "51% · 189 mi" }] }] }]).ok).toBe(true);
  });

  it("rejects what VoiceOS would silently drop", () => {
    const bad = (blocks: unknown) => {
      const r = validateGlance(blocks);
      expect(r.ok).toBe(false);
      return r.errors.join("\n");
    };
    expect(bad([])).toMatch(/at least one block/);
    expect(bad([{ type: "divider" }, { type: "divider" }, { type: "divider" }, { type: "divider" }])).toMatch(/at most 3/);
    expect(bad([{ type: "header", title: "x".repeat(61) }])).toMatch(/cap is 60/);
    expect(bad([{ type: "header", title: " padded " }])).toMatch(/trimmed/);
    expect(bad([{ type: "header", title: "ok", icon: "rocket" }])).toMatch(/unknown icon/);
    expect(bad([{ type: "stats", items: [{ label: "a", value: "v".repeat(21) }] }])).toMatch(/cap is 20/);
    expect(bad([{ type: "stats", items: [{ label: "a", value: "1", tone: "great" }] }])).toMatch(/tone/);
    expect(bad([{ type: "keyValue", pairs: [{ label: "a", value: "b" }] }])).toMatch(/tuple/);
    expect(bad([{ type: "keyValue", pairs: Array.from({ length: 6 }, () => ["a", "b"]) }])).toMatch(/1-5 pairs/);
    expect(bad([{ type: "list", rows: Array.from({ length: 7 }, () => ({ title: "a" })) }])).toMatch(/1-6 rows/);
    expect(bad([{ type: "list", rows: [{ title: "a", subtitle: "s".repeat(73) }] }])).toMatch(/cap is 72/);
    expect(bad([{ type: "bars", labels: ["a", "b"], values: [1, 2] }, { type: "line", points: [1, 2] }])).toMatch(/one chart/);
    expect(bad([{ type: "row", children: [{ type: "divider" }, { type: "row", children: [] }] }])).toMatch(/never nest/);
    expect(bad([{ type: "countdown", until: "2030-01-01T00:00:00Z", seconds: 5 }])).toMatch(/exactly one/);
    expect(bad([{ type: "mystery" }])).toMatch(/unknown block type/);
    expect(bad([{ type: "list", rows: Array.from({ length: 6 }, () => ({ title: "t" })) }, { type: "widget", html: "x".repeat(300001) }])).toMatch(/html/);
  });
});

describe("meantForAnotherApp", () => {
  const cmds = (text: string) => {
    const p = parse(text);
    if (!p.ok) throw new Error(text);
    return p.commands;
  };
  const vscode = { front: { name: "Visual Studio Code" }, namesApp: false };
  it("leaves a generic change said in another app alone while the tab has no focus", () => {
    expect(meantForAnotherApp(cmds("undo"), vscode, { focused: false })).toBe(true);
    expect(meantForAnotherApp(cmds("top view"), { front: { bundleId: "com.tinyspeck.slackmacgap", name: "Slack" }, namesApp: false }, { focused: false })).toBe(true);
  });
  it("lets the call through when the tab has focus, a browser was in front, or the sentence names the app", () => {
    expect(meantForAnotherApp(cmds("undo"), vscode, { focused: true })).toBe(false);
    expect(meantForAnotherApp(cmds("undo"), { front: { name: "Google Chrome" }, namesApp: false }, { focused: false })).toBe(false);
    expect(meantForAnotherApp(cmds("undo"), { ...vscode, namesApp: true }, { focused: false })).toBe(false);
    expect(meantForAnotherApp(cmds("undo"), null, { focused: false })).toBe(false);
    expect(meantForAnotherApp(cmds("undo"), { front: null, namesApp: false }, { focused: false })).toBe(false);
  });
  it("never blocks CAD work or questions", () => {
    expect(meantForAnotherApp(cmds("extrude this 20"), vscode, { focused: false })).toBe(false);
    expect(meantForAnotherApp(cmds("how much does it weigh"), vscode, { focused: false })).toBe(false);
  });
});
