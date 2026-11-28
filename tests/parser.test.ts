import { describe, expect, it } from "vitest";
import { normalize, parse } from "../src/core/parser";

type Case = [string, object | object[] | null];

// Each phrase is what a person would say, in the shape VoiceOS hands over:
// capitalised, punctuated, numbers sometimes as words, sometimes misheard.
const CASES: Case[] = [
  // --- create
  ["Start a plate, 96 by 64, 3 thick.", { type: "create", shape: "plate", length: 96, width: 64, thickness: 3 }],
  ["start a plate ninety six by sixty four three thick", { type: "create", shape: "plate", length: 96, width: 64, thickness: 3 }],
  ["Make me a plate 100 x 50 x 5", { type: "create", shape: "plate", length: 100, width: 50, thickness: 5 }],
  ["New plate, 120 millimeters long, 40 wide, 6 mil thick", { type: "create", shape: "plate", length: 120, width: 40, thickness: 6 }],
  ["Plate 96 by 64", { type: "create", shape: "plate", length: 96, width: 64 }],
  ["create a 4 inch by 2 inch plate, quarter inch thick", { type: "create", shape: "plate", length: 101.6, width: 50.8, thickness: 6.35 }],
  ["Start a plate 80 by 80, 3 thick with four M4 holes", { type: "create", shape: "plate", length: 80, width: 80, thickness: 3, holes: { count: 4, spec: "M4" } }],
  ["Make me an L-bracket with four M4 holes", { type: "create", shape: "lbracket", holes: { count: 4, spec: "M4" } }],
  ["make an L bracket 40 by 30, 20 wide, 3 thick", { type: "create", shape: "lbracket", length: 40, height: 30, width: 20, thickness: 3 }],
  ["Start a disc 60 diameter 4 thick", { type: "create", shape: "disc", diameter: 60, thickness: 4 }],
  ["start a 50 mm square plate 3 thick", { type: "create", shape: "plate", length: 50, width: 50, thickness: 3 }],

  // --- extrude
  ["Extrude this 20 millimetres.", { type: "extrude", dist: 20, face: "pointer" }],
  ["extrude this twenty", { type: "extrude", dist: 20, face: "pointer" }],
  ["Pull this up 5", { type: "extrude", dist: 5, face: "pointer" }],
  ["push this in 2", { type: "extrude", dist: -2 }],
  ["cut this 1.5 deep", { type: "extrude", dist: -1.5 }],
  ["extrude the top face 10", { type: "extrude", dist: 10, face: "top" }],
  ["Extrude this down 3 mil", { type: "extrude", dist: -3 }],

  // --- holes
  ["Hole here, M4.", { type: "hole", spec: "M4", where: { at: "pointer" } }],
  ["whole here m four", { type: "hole", spec: "M4", where: { at: "pointer" } }],
  ["hole here M for", { type: "hole", spec: "M4" }],
  ["Add an M3 hole here", { type: "hole", spec: "M3", where: { at: "pointer" } }],
  ["drill a 5 mm hole here", { type: "hole", dia: 5, where: { at: "pointer" } }],
  ["hole here, 6 and a half diameter", { type: "hole", dia: 6.5 }],
  ["tapped M3 hole here", { type: "hole", spec: "M3", fit: "tap" }],
  ["counterbored M5 hole here", { type: "hole", spec: "M5", cbore: true }],
  ["Put M4 holes in the corners, 8 from the edges", { type: "hole", spec: "M4", where: { at: "corners", inset: 8 } }],
  ["M4 holes in each corner 6 mil in from the edge", { type: "hole", spec: "M4", where: { at: "corners", inset: 6 } }],
  ["add a 10 mil hole in the center", { type: "hole", dia: 10, where: { at: "center" } }],
  ["add four M3 holes", { type: "hole", spec: "M3", where: { at: "corners" } }],
  ["M4 hole at 10, 20", { type: "hole", spec: "M4", where: { at: "xy", x: 10, y: 20 } }],
  ["hole here M4 5 deep", { type: "hole", spec: "M4", depth: 5 }],

  // --- slots and pockets
  ["Slot here, 20 long, 5 wide", { type: "slot", len: 20, wid: 5, ang: 0 }],
  ["add a slot here 30 by 6", { type: "slot", len: 30, wid: 6 }],
  ["vertical slot here 15 long 4 wide", { type: "slot", len: 15, wid: 4, ang: 90 }],
  ["cut a 20 by 10 pocket here 2 deep", { type: "pocket", w: 20, h: 10, depth: 2 }],
  ["cut a 30 by 15 window here", { type: "pocket", w: 30, h: 15, depth: 0 }],

  // --- patterns
  ["Pattern that hole 4 by 3 at 8 mil spacing.", { type: "pattern", nx: 4, ny: 3, dx: 8, dy: 8 }],
  ["pattern that 2 by 2 at 48 by 32", { type: "pattern", nx: 2, ny: 2, dx: 48, dy: 32 }],
  ["pattern that two by two", { type: "pattern", nx: 2, ny: 2 }],
  ["repeat that 5 times at 10 spacing", { type: "pattern", nx: 5, ny: 1, dx: 10 }],
  ["pattern it 6 times around the center", { type: "cpattern", n: 6 }],

  // --- fillets / chamfers
  ["Fillet these, 2 mil.", { type: "fillet", r: 2, edges: "pointer" }],
  ["fill it these two mil", { type: "fillet", r: 2, edges: "pointer" }],
  ["Fillet these 4 millimeters", { type: "fillet", r: 4, edges: "pointer" }],
  ["fillet the corners 4", { type: "fillet", r: 4, edges: "vertical" }],
  ["round off the corners, 6 mil", { type: "fillet", r: 6, edges: "vertical" }],
  ["fillet all the edges half a mil", { type: "fillet", r: 0.5, edges: "all" }],
  ["chamfer these 1 mil", { type: "chamfer", d: 1, edges: "pointer" }],
  ["chamber the top edges 0.5", { type: "chamfer", d: 0.5, edges: "top" }],
  ["chamfer the holes point five", { type: "chamfer", d: 0.5, edges: "holes" }],

  // --- kits
  ["add the kit hole pattern to this face", { type: "kit", what: "grid" }],
  ["add a goBILDA hole grid to the top", { type: "kit", what: "grid", kit: "gobilda", face: "top" }],
  ["NEMA 17 mount here", { type: "kit", what: "nema17", where: { at: "pointer" } }],
  ["add a nema 23 pattern in the center", { type: "kit", what: "nema23", where: { at: "center" } }],
  ["set the kit to REV", { type: "kitset", kit: "rev" }],

  // --- edits
  ["Make it 10 longer.", { type: "resize", dim: "length", delta: 10 }],
  ["make it ten mil shorter", { type: "resize", dim: "length", delta: -10 }],
  ["make it 5 wider", { type: "resize", dim: "width", delta: 5 }],
  ["Change the thickness to 5.", { type: "resize", dim: "thickness", value: 5 }],
  ["make it 6 thick", { type: "resize", dim: "thickness", value: 6 }],
  ["make the plate 120 long", { type: "resize", dim: "length", value: 120 }],
  ["Change step three to 25.", { type: "edit", target: { by: "step", step: 3 }, value: 25 }],
  ["set step 2 radius to 6", { type: "edit", target: { by: "step", step: 2 }, param: "radius", value: 6 }],
  ["make the holes M5", { type: "edit", target: { by: "kind", kind: "hole" }, spec: "M5" }],
  ["change the fillet to 6", { type: "edit", target: { by: "kind", kind: "fillet" }, value: 6 }],
  ["make that 30", { type: "edit", target: { by: "last" }, value: 30 }],
  ["make the holes 1 bigger", { type: "edit", target: { by: "kind", kind: "hole" }, delta: 1 }],
  ["change the spacing to 10", { type: "edit", param: "spacing", value: 10 }],
  ["delete that", { type: "delete", target: { by: "last" } }],
  ["remove the fillet", { type: "delete", target: { by: "kind", kind: "fillet" } }],
  ["delete step 4", { type: "delete", target: { by: "step", step: 4 } }],
  ["move that hole 5 to the left", { type: "move", dir: "left", dist: 5 }],
  ["nudge it up 2.5", { type: "move", dir: "up", dist: 2.5 }],

  // --- history
  ["Undo.", { type: "undo", n: 1 }],
  ["undo that", { type: "undo", n: 1 }],
  ["oops", { type: "undo" }],
  ["undo 3 times", { type: "undo", n: 3 }],
  ["Redo", { type: "redo" }],
  ["Go back to before the fillet.", { type: "goto", before: "fillet" }],
  ["go back to step 2", { type: "goto", step: 2 }],
  ["start over", { type: "reset" }],

  // --- view
  ["Top view.", { type: "view", view: "top" }],
  ["front view", { type: "view", view: "front" }],
  ["show me the bottom", { type: "view", view: "bottom" }],
  ["isometric", { type: "view", view: "iso" }],
  ["Flip it over.", { type: "view", view: "flip" }],
  ["zoom to fit", { type: "view", view: "fit" }],
  ["Isolate the bracket.", { type: "view", view: "fit" }],
  ["Section through the middle.", { type: "section", on: true }],
  ["cut it in half", { type: "section", on: true }],
  ["section off", { type: "section", on: false }],
  ["wireframe", { type: "display", mode: "wireframe" }],
  ["x-ray", { type: "display", mode: "xray" }],
  ["shaded", { type: "display", mode: "shaded" }],
  ["hide the dimensions", { type: "display", mode: "dimensions", on: false }],
  ["spin it around", { type: "spin", on: true }],
  ["stop", { type: "spin", on: false }],
  ["zoom in", { type: "zoom", dir: "in" }],

  // --- inspect
  ["How much does this weigh in aluminium?", { type: "inspect", q: "mass", material: "aluminium" }],
  ["how much does it weigh in aluminum", { type: "inspect", q: "mass", material: "aluminium" }],
  ["what's the weight in PLA", { type: "inspect", q: "mass", material: "pla" }],
  ["Will it fit a 200 millimetre print bed?", { type: "inspect", q: "fit", bed: [200] }],
  ["will it fit on a 220 by 220 bed", { type: "inspect", q: "fit", bed: [220, 220] }],
  ["What's the smallest wall?", { type: "inspect", q: "wall" }],
  ["how big is it", { type: "inspect", q: "size" }],
  ["how many holes are there", { type: "inspect", q: "holes" }],
  ["set the material to steel", { type: "material", material: "steel" }],
  ["make it out of polycarbonate", { type: "material", material: "polycarbonate" }],

  // --- export
  ["Export the STL.", { type: "export", formats: ["stl"] }],
  ["export the STL and the DXF", { type: "export", formats: ["stl", "dxf"] }],
  ["export everything", { type: "export", formats: ["stl", "step", "dxf"] }],
  ["save it for the laser", { type: "export", formats: ["dxf"] }],
  ["Export the STL and send it to the build channel.", { type: "export", formats: ["stl"], send: "build channel" }],
  ["Export the STL and the DXF, save them to the team Drive and send them to the build channel.", { type: "export", formats: ["stl", "dxf"] }],
  ["download the step file", { type: "export", formats: ["step"] }],

  // --- selection
  ["clear selection", { type: "select", what: "clear" }],
  ["select all the vertical edges", { type: "select", what: "vertical" }],

  // --- compound
  [
    "Start a plate 96 by 64, 3 thick, then fillet the corners 4",
    [{ type: "create", shape: "plate", length: 96, width: 64, thickness: 3 }, { type: "fillet", r: 4, edges: "vertical" }],
  ],
  [
    "hole here M4 and pattern that 2 by 2 at 48 by 32",
    [{ type: "hole", spec: "M4" }, { type: "pattern", nx: 2, ny: 2, dx: 48, dy: 32 }],
  ],
  [
    "fillet these 2 and top view",
    [{ type: "fillet", r: 2 }, { type: "view", view: "top" }],
  ],

  // --- review round: outer edges, this versus these, edits by size word, corrections
  ["select the outer edges", { type: "select", what: "outline" }],
  ["Fillet the outer edges, 4 mil.", { type: "fillet", r: 4, edges: "outline" }],
  ["fillet the outside corners 3", { type: "fillet", r: 3, edges: "vertical" }],
  ["Fillet these, 4 mil.", { type: "fillet", r: 4, edges: "pointer", these: true }],
  ["fillet this 2", { type: "fillet", r: 2, edges: "pointer", these: false }],
  ["extrude these 20", { type: "extrude", dist: 20, face: "pointer", these: true }],
  ["make the slot 30 long", { type: "edit", target: { by: "kind", kind: "slot" }, param: "length", value: 30 }],
  ["make that slot 8 wide", { type: "edit", target: { by: "kind", kind: "slot" }, param: "width", value: 8 }],
  ["make the pocket 30 wide", { type: "edit", target: { by: "kind", kind: "pocket" }, param: "width", value: 30 }],
  ["No, 5.", { type: "edit", target: { by: "last" }, value: 5 }],
  ["I meant 5 mil", { type: "edit", target: { by: "last" }, value: 5 }],
  ["extrude this 20, no, 25", { type: "extrude", dist: 25, face: "pointer" }],
  ["add a hole over here", { type: "hole", where: { at: "pointer" } }],
  ["cut a hole here, M4", { type: "hole", spec: "M4", where: { at: "pointer" } }],

  // --- not CAD: must not parse
  ["what's the weather like in Toronto", null],
  ["send an email to Sam about lunch", null],
  ["remind me to call mom at five", null],
  ["hello there", null],
  ["play some music", null],
  ["open my calendar", null],
];

describe("voice command parser", () => {
  for (const [text, expected] of CASES) {
    it(text, () => {
      const r = parse(text);
      if (expected === null) {
        expect(r.ok, `should not parse, got ${JSON.stringify(r.commands)}`).toBe(false);
        return;
      }
      expect(r.ok, `normalized: "${r.normalized}" hint: ${r.hint}`).toBe(true);
      const list = Array.isArray(expected) ? expected : [expected];
      expect(r.commands.length, JSON.stringify(r.commands)).toBe(list.length);
      list.forEach((e, i) => expect(r.commands[i]).toMatchObject(e));
    });
  }

  it("asks for what is missing", () => {
    expect(parse("fillet these").hint).toMatch(/radius/i);
    expect(parse("extrude this").hint).toMatch(/how much/i);
    // "two" heard as "too": the radius is what is missing.
    expect(parse("Fillet these too.").hint).toMatch(/radius/i);
    // Two sizes in one breath: say which, instead of "not a CAD command".
    expect(parse("fillet these 2, actually 3").hint).toMatch(/two sizes, 2 and 3/);
  });

  it("normalizes units to millimetres", () => {
    expect(normalize("2 inches")).toBe("50.8");
    expect(normalize("1.5 cm")).toBe("15");
    expect(normalize("Two and a half mil")).toBe("2.5");
  });
});
