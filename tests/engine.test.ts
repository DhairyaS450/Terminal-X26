// End-to-end tests of the modelling engine against the real OpenCascade
// kernel: spoken sentence -> parser -> session -> kernel -> measured solid.

import { beforeAll, describe, expect, it } from "vitest";
import { describeFeature } from "../src/core/describe";
import { dot } from "../src/core/geom";
import { parse } from "../src/core/parser";
import { Session } from "../src/core/session";
import type { PartGeometry, PointerContext, Vec3 } from "../src/core/types";
import { nodeKernel } from "./helpers/kernel";
import type { KernelCore } from "../src/kernel/core";

let kernel: KernelCore;
beforeAll(async () => {
  kernel = await nodeKernel();
});

const fresh = () => new Session(kernel);

function faceIndex(g: PartGeometry, dir: Vec3): number {
  let best = -1;
  let score = -Infinity;
  g.faces.forEach((f, i) => {
    if (f.type !== "plane" || dot(f.n, dir) < 0.98) return;
    const s = dot(f.c, dir);
    if (s > score) {
      score = s;
      best = i;
    }
  });
  return best;
}

/** As if the mouse rested on a face at a point. */
function hover(s: Session, dir: Vec3, point: Vec3): PointerContext {
  return { hover: { kind: "face", face: faceIndex(s.geometry!, dir), point }, selection: { faces: [], edges: [] } };
}

function selectEdges(s: Session, test: (i: number) => boolean): PointerContext {
  const edges = s.geometry!.edges.map((_, i) => i).filter(test);
  return { hover: null, selection: { faces: [], edges } };
}

/** Say a sentence the way a person would, with the mouse where `ptr` says. */
async function say(s: Session, text: string, ptr?: PointerContext) {
  const p = parse(text);
  expect(p.ok, `"${text}" did not parse (normalized "${p.normalized}", hint ${p.hint})`).toBe(true);
  const results = await s.run(p.commands, ptr);
  return results[results.length - 1];
}

const size = (g: PartGeometry): Vec3 => [g.max[0] - g.min[0], g.max[1] - g.min[1], g.max[2] - g.min[2]];
/** Centres of the round holes that open on the top face (anything under 30 mm across). */
const holeCentres = (g: PartGeometry) =>
  g.edges
    .filter((e) => e.type === "circle" && e.closed && e.r! < 15 && Math.abs(e.mid[2] - g.max[2]) < 1e-6)
    .map((e) => [Math.round(e.center![0] * 100) / 100 + 0, Math.round(e.center![1] * 100) / 100 + 0]);
const TOP: Vec3 = [0, 0, 1];
const HOLE_M4 = Math.PI * 2.25 * 2.25 * 3;

describe("the demo script", () => {
  let s: Session;
  beforeAll(() => {
    s = fresh();
  });

  it("start a plate, 96 by 64, 3 thick", async () => {
    const r = await say(s, "Start a plate, 96 by 64, 3 thick.");
    expect(r.ok, r.say).toBe(true);
    expect(size(s.geometry!)).toEqual([96, 64, 3]);
    expect(s.geometry!.volume).toBeCloseTo(96 * 64 * 3, 3);
  });

  it("hole here, M4 (pointing near a corner)", async () => {
    const r = await say(s, "Hole here, M4.", hover(s, TOP, [-24, -16, 3]));
    expect(r.ok, r.say).toBe(true);
    expect(r.say).toMatch(/M4 clearance hole/);
    expect(s.geometry!.volume).toBeCloseTo(96 * 64 * 3 - HOLE_M4, 1);
    expect(holeCentres(s.geometry!)).toEqual([[-24, -16]]);
  });

  it("pattern that 2 by 2 at 48 by 32", async () => {
    const r = await say(s, "pattern that 2 by 2 at 48 by 32");
    expect(r.ok, r.say).toBe(true);
    expect(s.geometry!.volume).toBeCloseTo(96 * 64 * 3 - 4 * HOLE_M4, 1);
    expect(holeCentres(s.geometry!).sort()).toEqual([[-24, -16], [-24, 16], [24, -16], [24, 16]].sort());
  });

  it("fillet these, 4 mil (outer edges selected)", async () => {
    const g = s.geometry!;
    const outerVertical = (i: number) => g.edges[i].type === "line" && Math.abs(g.edges[i].dir[2]) > 0.99 && !g.edges[i].seam;
    const ptr = selectEdges(s, outerVertical);
    expect(ptr.selection.edges.length).toBe(4);
    const r = await say(s, "Fillet these, 4 mil.", ptr);
    expect(r.ok, r.say).toBe(true);
    expect(r.say).toMatch(/4 edges/);
    const expected = 96 * 64 * 3 - 4 * HOLE_M4 - (4 - Math.PI) * 16 * 3;
    expect(s.geometry!.volume).toBeCloseTo(expected, 1);
    // An exact "all four corners" selection is remembered as the group, so it survives resizes.
    const fillet = s.features[s.features.length - 1];
    expect(fillet.kind === "fillet" && fillet.sel.mode).toBe("class");
  });

  it("how much does this weigh in aluminium?", async () => {
    const r = await say(s, "How much does this weigh in aluminium?");
    expect(r.ok).toBe(true);
    const grams = (s.geometry!.volume / 1000) * 2.7;
    expect(r.data?.grams as number).toBeCloseTo(grams, 1);
    expect(r.say).toMatch(/g in aluminium/i);
    expect(r.card?.length).toBeGreaterThanOrEqual(1);
    expect(r.card!.length).toBeLessThanOrEqual(3);
  });

  it("export the STL, the STEP and the DXF", async () => {
    const r = await say(s, "export everything");
    expect(r.ok, r.say).toBe(true);
    expect(r.files!.map((f) => f.name)).toEqual(["plate-96x64x3.stl", "plate-96x64x3.step", "plate-96x64x3.dxf"]);
    const [stl, step, dxf] = r.files!;
    expect(stl.bytes.length).toBeGreaterThan(1000);
    // Binary STL: 80-byte header, then a triangle count that matches the file length.
    const tris = new DataView(stl.bytes.buffer, stl.bytes.byteOffset).getUint32(80, true);
    expect(stl.bytes.length).toBe(84 + tris * 50);
    expect(new TextDecoder().decode(step.bytes.slice(0, 20))).toMatch(/ISO-10303-21/);
    const text = new TextDecoder().decode(dxf.bytes);
    const count = (name: string) => text.split("\n").filter((l) => l === name).length;
    expect(count("CIRCLE")).toBe(4);
    expect(count("ARC")).toBe(4);
    expect(count("LINE")).toBe(4);
  });

  it("the part stays parametric: make it 10 longer", async () => {
    const r = await say(s, "Make it 10 longer.");
    expect(r.ok, r.say).toBe(true);
    expect(size(s.geometry!)).toEqual([106, 64, 3]);
    expect(s.steps.every((x) => x.ok)).toBe(true);
    const expected = 106 * 64 * 3 - 4 * HOLE_M4 - (4 - Math.PI) * 16 * 3;
    expect(s.geometry!.volume).toBeCloseTo(expected, 1);
  });

  it("undo, redo, go back to before the fillet", async () => {
    expect((await say(s, "Undo.")).ok).toBe(true);
    expect(size(s.geometry!)[0]).toBe(96);
    expect((await say(s, "Redo.")).ok).toBe(true);
    expect(size(s.geometry!)[0]).toBe(106);
    const r = await say(s, "Go back to before the fillet.");
    expect(r.ok, r.say).toBe(true);
    expect(s.features.some((f) => f.kind === "fillet")).toBe(false);
    expect((await say(s, "undo")).ok).toBe(true);
    expect(s.features.some((f) => f.kind === "fillet")).toBe(true);
  });
});

describe("point and say", () => {
  it("extrude this 20, then cut this 2 deep", async () => {
    const s = fresh();
    await say(s, "start a plate 40 by 30, 5 thick");
    let r = await say(s, "Extrude this 20 millimetres.", hover(s, TOP, [0, 0, 5]));
    expect(r.ok, r.say).toBe(true);
    expect(size(s.geometry!)).toEqual([40, 30, 25]);
    r = await say(s, "cut this 2 deep", hover(s, TOP, [0, 0, 25]));
    expect(r.ok, r.say).toBe(true);
    expect(size(s.geometry!)).toEqual([40, 30, 23]);
  });

  it("extrude with nothing under the mouse falls back to the top face and says so", async () => {
    const s = fresh();
    await say(s, "start a plate 40 by 30, 5 thick");
    const r = await say(s, "extrude this 5");
    expect(r.ok).toBe(true);
    expect(r.say).toMatch(/top face/);
  });

  it("hole here with nothing under the mouse asks the person to point", async () => {
    const s = fresh();
    await say(s, "start a plate 40 by 30, 5 thick");
    const r = await say(s, "hole here M4");
    expect(r.ok).toBe(false);
    expect(r.say).toMatch(/point/i);
    expect(s.features.length).toBe(1);
  });

  it("fillet this: a hovered face means all its edges; a hovered edge means that edge", async () => {
    const s = fresh();
    await say(s, "start a plate 40 by 30, 10 thick");
    const top = hover(s, TOP, [0, 0, 10]);
    let r = await say(s, "fillet this 2", top);
    expect(r.ok, r.say).toBe(true);
    expect(r.say).toMatch(/4 edges/);
    const t = fresh();
    await say(t, "start a plate 40 by 30, 10 thick");
    const g = t.geometry!;
    const edge = g.edges.findIndex((e) => e.type === "line" && Math.abs(e.dir[2]) > 0.99 && !e.seam);
    r = await say(t, "chamfer this 1", { hover: { kind: "edge", edge, point: g.edges[edge].mid }, selection: { faces: [], edges: [] } });
    expect(r.ok, r.say).toBe(true);
    expect(r.say).toMatch(/1 edge\b/);
  });

  it("a fillet that cannot fit says the most that does", async () => {
    const s = fresh();
    await say(s, "start a plate 40 by 30, 3 thick");
    const r = await say(s, "fillet the corners 40");
    expect(r.ok).toBe(false);
    expect(r.say).toMatch(/too big.*most that fits is about 1[45]/i);
    expect(s.features.length).toBe(1);
  });

  it("holes on the side wall of an L-bracket go through the wall", async () => {
    const s = fresh();
    const r = await say(s, "Make me an L-bracket with four M4 holes");
    expect(r.ok, r.say).toBe(true);
    const solid = (40 * 3 + (40 - 3) * 3) * 30;
    expect(s.geometry!.volume).toBeCloseTo(solid - 4 * Math.PI * 2.25 * 2.25 * 3, 1);
    expect(size(s.geometry!)).toEqual([40, 30, 40]);
    // The inner face of the upright, the one that holds the point (not the 3 mm end of the base leg, which faces the same way).
    const inner = s.geometry!.faces.findIndex((f) => f.type === "plane" && f.n[0] > 0.99 && Math.abs(f.c[0] + 17) < 1e-6);
    const wall: PointerContext = { hover: { kind: "face", face: inner, point: [-17, 0, 30] }, selection: { faces: [], edges: [] } };
    const r2 = await say(s, "hole here 5 mil", wall);
    expect(r2.ok, r2.say).toBe(true);
    expect(s.geometry!.volume).toBeCloseTo(solid - 4 * Math.PI * 2.25 * 2.25 * 3 - Math.PI * 2.5 * 2.5 * 3, 1);
  });
});

describe("patterns, kits and rules", () => {
  it("corner holes follow the plate when it is resized", async () => {
    const s = fresh();
    await say(s, "start a plate 96 by 64, 3 thick");
    const r = await say(s, "Put M4 holes in the corners, 8 from the edges");
    expect(r.ok, r.say).toBe(true);
    expect(holeCentres(s.geometry!).sort()).toEqual([[-40, -24], [-40, 24], [40, -24], [40, 24]].sort());
    await say(s, "make it 20 longer");
    expect(holeCentres(s.geometry!).sort()).toEqual([[-50, -24], [-50, 24], [50, -24], [50, 24]].sort());
  });

  it("pattern with no spacing mirrors a corner hole across the plate", async () => {
    const s = fresh();
    await say(s, "start a plate 80 by 60, 3 thick");
    await say(s, "hole here M3", hover(s, TOP, [30, 20, 3]));
    const r = await say(s, "pattern that two by two");
    expect(r.ok, r.say).toBe(true);
    expect(holeCentres(s.geometry!).sort()).toEqual([[-30, -20], [-30, 20], [30, -20], [30, 20]].sort());
  });

  it("pattern 4 by 3 at 8 spacing makes 12 holes", async () => {
    const s = fresh();
    await say(s, "start a plate 96 by 64, 3 thick");
    await say(s, "hole here M4", hover(s, TOP, [-12, -8, 3]));
    const r = await say(s, "Pattern that hole 4 by 3 at 8 mil spacing.");
    expect(r.ok, r.say).toBe(true);
    expect(r.say).toMatch(/12 holes/);
    expect(holeCentres(s.geometry!).length).toBe(12);
    const q = await say(s, "how many holes are there");
    expect(q.data?.holes).toBe(12);
  });

  it("circular pattern, slot, pocket and cutout", async () => {
    const s = fresh();
    await say(s, "start a disc 80 diameter 4 thick");
    await say(s, "hole here M5", hover(s, TOP, [25, 0, 4]));
    let r = await say(s, "pattern it 6 times around the center");
    expect(r.ok, r.say).toBe(true);
    expect(holeCentres(s.geometry!).length).toBe(6);
    const before = s.geometry!.volume;
    r = await say(s, "slot here 20 long 5 wide", hover(s, TOP, [0, 0, 4]));
    expect(r.ok, r.say).toBe(true);
    const slotArea = 15 * 5 + Math.PI * 2.5 * 2.5;
    expect(before - s.geometry!.volume).toBeCloseTo(slotArea * 4, 1);
    const mid = s.geometry!.volume;
    r = await say(s, "cut a 10 by 6 pocket here 2 deep", hover(s, TOP, [0, 20, 4]));
    expect(r.ok, r.say).toBe(true);
    expect(mid - s.geometry!.volume).toBeCloseTo(10 * 6 * 2, 1);
  });

  it("kit hole grid and a NEMA 17 mount", async () => {
    const s = fresh();
    await say(s, "start a plate 64 by 48, 3 thick");
    let r = await say(s, "add the kit hole pattern to this face", hover(s, TOP, [0, 0, 3]));
    expect(r.ok, r.say).toBe(true);
    // goBILDA: 8 mm pitch. 64 x 48 with a margin leaves 7 x 5 holes.
    expect(r.say).toMatch(/35 M4 holes/);
    expect(holeCentres(s.geometry!).length).toBe(35);

    const m = fresh();
    await say(m, "start a plate 60 by 60, 4 thick");
    r = await say(m, "add a nema 17 pattern in the center");
    expect(r.ok, r.say).toBe(true);
    const centres = holeCentres(m.geometry!).sort();
    expect(centres).toEqual([[-15.5, -15.5], [-15.5, 15.5], [0, 0], [15.5, -15.5], [15.5, 15.5]].sort());
  });
});

describe("edits and history", () => {
  it("change step 3 to 25, make the holes M5, move and delete", async () => {
    const s = fresh();
    await say(s, "start a plate 60 by 40, 4 thick");
    await say(s, "hole here M4", hover(s, TOP, [10, 5, 4]));
    await say(s, "extrude the top face 10");
    let r = await say(s, "Change step three to 25.");
    expect(r.ok, r.say).toBe(true);
    expect(size(s.geometry!)[2]).toBe(29);
    r = await say(s, "make the holes M5");
    expect(r.ok, r.say).toBe(true);
    const hole = s.features[1];
    expect(hole.kind === "hole" && hole.dia).toBe(5.5);
    r = await say(s, "move that hole 5 to the left");
    expect(r.ok, r.say).toBe(true);
    expect(s.features[1].kind === "hole" && s.features[1].at![0].p[0]).toBe(5);
    r = await say(s, "delete step 3");
    expect(r.ok, r.say).toBe(true);
    expect(size(s.geometry!)[2]).toBe(4);
    r = await say(s, "Change the thickness to 5.");
    expect(size(s.geometry!)[2]).toBe(5);
  });

  it("an edit that would break a later step is refused and nothing changes", async () => {
    const s = fresh();
    await say(s, "start a plate 40 by 30, 3 thick");
    await say(s, "fillet the corners 10");
    const before = s.geometry!.volume;
    const r = await say(s, "make the plate 12 long");
    expect(r.ok).toBe(false);
    expect(r.say).toMatch(/break step 2/i);
    expect(s.geometry!.volume).toBe(before);
    expect(s.features[0].kind === "plate" && s.features[0].w).toBe(40);
  });

  it("start over can be undone; save and load round-trip", async () => {
    const s = fresh();
    await say(s, "start a plate 40 by 30, 3 thick");
    await say(s, "fillet the corners 3");
    const saved = JSON.parse(JSON.stringify(s.save()));
    await say(s, "start over");
    expect(s.geometry).toBeNull();
    await say(s, "undo");
    expect(s.features.length).toBe(2);
    const t = fresh();
    await t.load(saved);
    expect(t.geometry!.volume).toBeCloseTo(s.geometry!.volume, 6);
    // New steps after a load must not reuse ids.
    await say(t, "chamfer the top edges 0.5");
    expect(new Set(t.features.map((f) => f.id)).size).toBe(t.features.length);
  });
});

describe("asking about the part", () => {
  it("fit, size and the thinnest wall", async () => {
    const s = fresh();
    await say(s, "start a plate 96 by 64, 3 thick");
    let r = await say(s, "Will it fit a 200 millimetre print bed?");
    expect(r.data?.fits).toBe(true);
    r = await say(s, "will it fit on an 80 by 80 bed");
    expect(r.data?.fits).toBe(false);
    r = await say(s, "how big is it");
    expect(r.say).toMatch(/96 by 64 by 3/);
    // A hole 1.5 mm from the edge: the thinnest wall is that web, not the 3 mm plate.
    await say(s, "hole here 5 mil", hover(s, TOP, [44, 0, 3]));
    r = await say(s, "What's the smallest wall?");
    expect(r.ok, r.say).toBe(true);
    expect(r.data?.thinnest_mm as number).toBeGreaterThan(1.4);
    expect(r.data?.thinnest_mm as number).toBeLessThan(1.6);
    expect(r.effects?.[0]).toMatchObject({ ui: "mark" });
  });

  it("commands before any part exist explain how to start", async () => {
    const s = fresh();
    const r = await say(s, "fillet the corners 4");
    expect(r.ok).toBe(false);
    expect(r.say).toMatch(/start a plate/i);
  });
});

// ---------------------------------------------------------------- helpers for the tests below

const NOTHING_SELECTED = { faces: [], edges: [] };
const onFace = (face: number, point: Vec3): PointerContext => ({ hover: { kind: "face", face, point }, selection: NOTHING_SELECTED });
const onEdge = (edge: number, point: Vec3): PointerContext => ({ hover: { kind: "edge", edge, point }, selection: NOTHING_SELECTED });
/** The wall of a round hole centred at x, y. */
function wallAt(g: PartGeometry, x: number, y: number): number {
  return g.faces.findIndex((f) => f.type === "cylinder" && Math.abs((f.min[0] + f.max[0]) / 2 - x) < 0.05 && Math.abs((f.min[1] + f.max[1]) / 2 - y) < 0.05);
}
/** As if the mouse rested on the wall of the hole at x, y. */
function onHole(s: Session, x: number, y: number): PointerContext {
  const g = s.geometry!;
  const face = wallAt(g, x, y);
  expect(face, `no hole wall at ${x}, ${y}`).toBeGreaterThanOrEqual(0);
  return onFace(face, [x + (g.faces[face].max[0] - g.faces[face].min[0]) / 2, y, (g.min[2] + g.max[2]) / 2]);
}
const kinds = (s: Session) => s.features.map((f) => f.kind);
/** Which step made each face, as step kinds. */
const makers = (s: Session) => s.geometry!.faceStep!.map((i) => s.features[i].kind);

/** Every triangle edge must be shared by exactly two triangles: no cracks, no flaps. */
function openEdges(g: PartGeometry): number {
  const key = (i: number) => `${g.vertices[i * 3].toFixed(4)},${g.vertices[i * 3 + 1].toFixed(4)},${g.vertices[i * 3 + 2].toFixed(4)}`;
  const count = new Map<string, number>();
  for (let t = 0; t < g.triangles.length; t += 3) {
    const k = [key(g.triangles[t]), key(g.triangles[t + 1]), key(g.triangles[t + 2])];
    for (let e = 0; e < 3; e++) {
      const a = k[e];
      const b = k[(e + 1) % 3];
      if (a === b) continue;
      const id = a < b ? `${a}|${b}` : `${b}|${a}`;
      count.set(id, (count.get(id) ?? 0) + 1);
    }
  }
  return [...count.values()].filter((n) => n !== 2).length;
}

/** Surface area of the mesh, and how many triangles face against the normal of the flat face they belong to. */
function meshFacts(g: PartGeometry) {
  let area = 0;
  let flipped = 0;
  const perFace = g.faces.map(() => 0);
  for (const grp of g.faceGroups) {
    for (let t = grp.start; t < grp.start + grp.count; t += 3) {
      const p = [0, 1, 2].map((k) => [0, 1, 2].map((c) => g.vertices[g.triangles[t + k] * 3 + c]));
      const u = [p[1][0] - p[0][0], p[1][1] - p[0][1], p[1][2] - p[0][2]];
      const v = [p[2][0] - p[0][0], p[2][1] - p[0][1], p[2][2] - p[0][2]];
      const n: Vec3 = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
      const a = Math.hypot(...n) / 2;
      area += a;
      perFace[grp.face] += a;
      const f = g.faces[grp.face];
      if (f.type === "plane" && a > 1e-9 && dot(n, f.n) < 0) flipped += 1;
    }
  }
  return { area, flipped, perFace };
}

describe("this: the step under the mouse", () => {
  async function plateWithHoleAndFillet() {
    const s = fresh();
    await say(s, "start a plate 96 by 64, 3 thick");
    await say(s, "hole here M4", hover(s, TOP, [-24, -16, 3]));
    await say(s, "fillet the corners 4");
    return s;
  }

  it("the kernel says which step made each face, and later steps do not change that", async () => {
    const s = await plateWithHoleAndFillet();
    const g = s.geometry!;
    expect(g.faceStep!.length).toBe(g.faces.length);
    expect(makers(s)[wallAt(g, -24, -16)]).toBe("hole");
    // The top face was cut by the hole and trimmed by the fillet, and is still the plate's.
    expect(makers(s)[faceIndex(g, TOP)]).toBe("plate");
    expect(makers(s).filter((k) => k === "fillet").length).toBe(4);
    expect(makers(s).filter((k) => k === "hole").length).toBe(1);
    await say(s, "make it 10 longer");
    await say(s, "chamfer the holes 0.5");
    const after = s.geometry!;
    expect(makers(s)[wallAt(after, -24, -16)]).toBe("hole");
    expect(makers(s).filter((k) => k === "chamfer").length).toBe(2);
    expect(makers(s).filter((k) => k === "fillet").length).toBe(4);
    expect(makers(s)[faceIndex(after, TOP)]).toBe("plate");
  });

  it("delete this: the hole under the mouse goes, the fillet made after it stays", async () => {
    const s = await plateWithHoleAndFillet();
    const r = await say(s, "delete this", onHole(s, -24, -16));
    expect(r.ok, r.say).toBe(true);
    expect(r.say).toMatch(/Removed M4 clearance hole/);
    expect(kinds(s)).toEqual(["plate", "fillet"]);
    expect(holeCentres(s.geometry!)).toEqual([]);
  });

  it("an edge belongs to the newest step it borders: the rim of a hole is the hole", async () => {
    const s = await plateWithHoleAndFillet();
    const g = s.geometry!;
    const rim = g.edges.findIndex((e) => e.type === "circle" && e.closed && !e.seam && Math.abs(e.mid[2] - 3) < 1e-6 && Math.abs(e.r! - 2.25) < 1e-6);
    expect(rim).toBeGreaterThanOrEqual(0);
    const r = await say(s, "remove this", onEdge(rim, g.edges[rim].mid));
    expect(r.ok, r.say).toBe(true);
    expect(kinds(s)).toEqual(["plate", "fillet"]);
  });

  it("make this 6 on a fillet face changes that fillet; on the plate it asks which size", async () => {
    const s = await plateWithHoleAndFillet();
    const g = s.geometry!;
    const face = g.faceStep!.findIndex((i) => s.features[i].kind === "fillet");
    let r = await say(s, "make this 6", onFace(face, g.faces[face].c));
    expect(r.ok, r.say).toBe(true);
    const fillet = s.features[2];
    expect(fillet.kind === "fillet" && fillet.r).toBe(6);
    r = await say(s, "make this 6", hover(s, TOP, [10, 10, 3]));
    expect(r.ok).toBe(false);
    expect(r.say).toMatch(/which size/i);
    expect(size(s.geometry!)).toEqual([96, 64, 3]);
  });

  it("delete this on the plate itself is refused with a way forward", async () => {
    const s = await plateWithHoleAndFillet();
    const r = await say(s, "delete this", hover(s, TOP, [10, 10, 3]));
    expect(r.ok).toBe(false);
    expect(r.say).toMatch(/part itself.*point at/i);
    expect(s.features.length).toBe(3);
  });

  it("this hole means the nearest hole when the mouse is beside it, not on it", async () => {
    const s = fresh();
    await say(s, "start a plate 96 by 64, 3 thick");
    await say(s, "hole here M4", hover(s, TOP, [-24, -16, 3]));
    await say(s, "hole here M4", hover(s, TOP, [24, 16, 3]));
    await say(s, "fillet the corners 4");
    const r = await say(s, "make this hole M5", hover(s, TOP, [-19, -14, 3]));
    expect(r.ok, r.say).toBe(true);
    expect(s.features[1].kind === "hole" && s.features[1].dia).toBe(5.5);
    expect(s.features[2].kind === "hole" && s.features[2].dia).toBe(4.5);
    // With the mouse off the part, "this hole" is the newest hole.
    const r2 = await say(s, "make this hole M3");
    expect(r2.ok, r2.say).toBe(true);
    expect(s.features[2].kind === "hole" && s.features[2].dia).toBe(3.4);
  });

  it("a copy made by a pattern: delete this removes the pattern, make this hole M5 changes its source", async () => {
    const s = fresh();
    await say(s, "start a plate 96 by 64, 3 thick");
    await say(s, "hole here M4", hover(s, TOP, [-24, -16, 3]));
    await say(s, "pattern that 2 by 2 at 48 by 32");
    expect(makers(s)[wallAt(s.geometry!, 24, 16)]).toBe("pattern");
    expect(makers(s)[wallAt(s.geometry!, -24, -16)]).toBe("hole");

    let r = await say(s, "make this hole M5", onHole(s, 24, 16));
    expect(r.ok, r.say).toBe(true);
    expect(s.features[1].kind === "hole" && s.features[1].dia).toBe(5.5);
    expect(s.geometry!.volume).toBeCloseTo(96 * 64 * 3 - 4 * Math.PI * 2.75 * 2.75 * 3, 1);

    r = await say(s, "move this hole 4 left", onHole(s, 24, 16));
    expect(r.ok, r.say).toBe(true);
    expect(holeCentres(s.geometry!).sort()).toEqual([[-28, -16], [-28, 16], [20, -16], [20, 16]].sort());

    // A new spacing for a 48 by 32 pattern keeps its proportion: 30 by 20.
    r = await say(s, "change this to 30", onHole(s, 20, 16));
    expect(r.ok, r.say).toBe(true);
    expect(r.say).toMatch(/spacing is now 30 by 20/);
    expect(holeCentres(s.geometry!).sort()).toEqual([[-28, -16], [-28, 4], [2, -16], [2, 4]].sort());

    r = await say(s, "delete this", onHole(s, 2, 4));
    expect(r.ok, r.say).toBe(true);
    expect(kinds(s)).toEqual(["plate", "hole"]);
    expect(holeCentres(s.geometry!)).toEqual([[-28, -16]]);
  });

  it("pattern this copies the hole under the mouse, not the one made last", async () => {
    const s = fresh();
    await say(s, "start a plate 96 by 64, 3 thick");
    await say(s, "hole here M4", hover(s, TOP, [-40, -24, 3]));
    await say(s, "hole here 6 mil", hover(s, TOP, [30, 20, 3]));
    let r = await say(s, "pattern this 3 by 2 at 8", onHole(s, -40, -24));
    expect(r.ok, r.say).toBe(true);
    const pattern = s.features[3];
    expect(pattern.kind === "pattern" && pattern.src).toBe(s.features[1].id);
    expect(holeCentres(s.geometry!).length).toBe(7);
    // With the mouse resting on the plate it falls back to the newest hole, as "pattern that" does.
    await say(s, "undo");
    r = await say(s, "pattern this 2 by 1 at 10", hover(s, TOP, [0, 0, 3]));
    expect(r.ok, r.say).toBe(true);
    const again = s.features[3];
    expect(again.kind === "pattern" && again.src).toBe(s.features[2].id);
  });

  it("delete this on a pocket floor or a boss; with nothing pointed at it is the last step", async () => {
    const s = fresh();
    await say(s, "start a plate 40 by 30, 5 thick");
    await say(s, "pocket here 10 by 6, 2 deep", hover(s, TOP, [0, 0, 5]));
    const g = s.geometry!;
    const floor = g.faces.findIndex((f) => f.type === "plane" && f.n[2] > 0.99 && Math.abs(f.c[2] - 3) < 1e-6);
    expect(makers(s)[floor]).toBe("pocket");
    let r = await say(s, "delete this", onFace(floor, [0, 0, 3]));
    expect(r.ok, r.say).toBe(true);
    expect(kinds(s)).toEqual(["plate"]);
    await say(s, "extrude the top face 10");
    expect(makers(s)[faceIndex(s.geometry!, TOP)]).toBe("extrude");
    await say(s, "hole here M4", hover(s, TOP, [5, 5, 15]));
    r = await say(s, "delete this");
    expect(r.ok, r.say).toBe(true);
    expect(kinds(s)).toEqual(["plate", "extrude"]);
    r = await say(s, "delete this", hover(s, TOP, [0, 0, 15]));
    expect(r.ok, r.say).toBe(true);
    expect(size(s.geometry!)).toEqual([40, 30, 5]);
  });

  it("the second hole, the first slot: steps by the order they were made", async () => {
    const s = fresh();
    await say(s, "start a plate 96 by 64, 3 thick");
    await say(s, "hole here M4", hover(s, TOP, [-24, -16, 3]));
    await say(s, "hole here M4", hover(s, TOP, [24, 16, 3]));
    await say(s, "slot here 20 long 5 wide", hover(s, TOP, [0, 0, 3]));
    let r = await say(s, "make the second hole M5");
    expect(r.ok, r.say).toBe(true);
    expect(s.features[1].kind === "hole" && s.features[1].dia).toBe(4.5);
    expect(s.features[2].kind === "hole" && s.features[2].dia).toBe(5.5);
    r = await say(s, "move the first hole 4 left");
    expect(r.ok, r.say).toBe(true);
    expect(s.features[1].kind === "hole" && s.features[1].at![0].p[0]).toBe(-28);
    r = await say(s, "change the first slot length to 30");
    expect(r.ok, r.say).toBe(true);
    expect(s.features[3].kind === "slot" && s.features[3].len).toBe(30);
    r = await say(s, "delete the third hole");
    expect(r.ok).toBe(false);
    expect(r.say).toMatch(/no third hole.*2 hole steps/i);
    r = await say(s, "delete the first hole");
    expect(r.ok, r.say).toBe(true);
    expect(holeCentres(s.geometry!)).toEqual([[24, 16]]);
  });
});

describe("named faces, countersinks and bolt circles", () => {
  it("a hole in the centre of the top face needs no pointing", async () => {
    const s = fresh();
    await say(s, "start a plate 60 by 40, 4 thick");
    const r = await say(s, "add an M4 hole in the centre of the top face");
    expect(r.ok, r.say).toBe(true);
    expect(r.say).toMatch(/in the centre of the top face/);
    expect(holeCentres(s.geometry!)).toEqual([[0, 0]]);
    expect(s.geometry!.volume).toBeCloseTo(60 * 40 * 4 - Math.PI * 2.25 * 2.25 * 4, 1);
  });

  it("counterbored holes in the corners of the bottom face open on the bottom", async () => {
    const s = fresh();
    await say(s, "start a plate 60 by 40, 8 thick");
    const r = await say(s, "counterbored M4 holes in the corners of the bottom face, 8 from the edges");
    expect(r.ok, r.say).toBe(true);
    const hole = s.features[1];
    expect(hole.kind === "hole" && hole.layout?.face.n).toEqual([0, 0, -1]);
    const g = s.geometry!;
    const wide = (z: number) => g.edges.filter((e) => e.type === "circle" && e.closed && Math.abs(e.r! - 4) < 1e-6 && Math.abs(e.mid[2] - z) < 1e-6).length;
    expect(wide(0)).toBe(4);
    expect(wide(8)).toBe(0);
    const each = Math.PI * 2.25 * 2.25 * 8 + Math.PI * (16 - 2.25 * 2.25) * 4.4;
    expect(g.volume).toBeCloseTo(60 * 40 * 8 - 4 * each, 1);
    // The named face wins even with the mouse on another one.
    const t = fresh();
    await say(t, "start a plate 60 by 40, 8 thick");
    await say(t, "M4 holes in the corners of the bottom face", hover(t, TOP, [0, 0, 8]));
    const made = t.features[1];
    expect(made.kind === "hole" && made.layout?.face.n).toEqual([0, 0, -1]);
  });

  it("a slot and a pocket on a named face", async () => {
    const s = fresh();
    await say(s, "start a plate 60 by 40, 6 thick");
    let r = await say(s, "cut a 20 by 10 pocket in the centre of the top face 2 deep");
    expect(r.ok, r.say).toBe(true);
    expect(s.geometry!.volume).toBeCloseTo(60 * 40 * 6 - 20 * 10 * 2, 1);
    r = await say(s, "add a slot in the centre of the bottom face, 20 long 4 wide, 1 deep");
    expect(r.ok, r.say).toBe(true);
    const slot = s.features[2];
    expect(slot.kind === "slot" && slot.at.n).toEqual([0, 0, -1]);
    expect(s.geometry!.volume).toBeCloseTo(60 * 40 * 6 - 20 * 10 * 2 - (16 * 4 + Math.PI * 4) * 1, 1);
  });

  it("countersunk M4 hole here: a 90 degree cone to the head diameter", async () => {
    const s = fresh();
    await say(s, "start a plate 60 by 40, 6 thick");
    let r = await say(s, "Countersunk M4 hole here.", hover(s, TOP, [10, 5, 6]));
    expect(r.ok, r.say).toBe(true);
    expect(r.say).toMatch(/Countersunk M4 clearance hole/);
    // A bore of radius b through thickness t, with a cone from radius a at the surface down to the bore.
    const removed = (a: number, b: number, t: number) => Math.PI * b * b * (t - (a - b)) + (Math.PI * (a - b) * (a * a + a * b + b * b)) / 3;
    expect(s.geometry!.volume).toBeCloseTo(60 * 40 * 6 - removed(4.59, 2.25, 6), 1);
    const g = s.geometry!;
    const rims = (z: number) => g.edges.filter((e) => e.type === "circle" && e.closed && !e.seam && Math.abs(e.mid[2] - z) < 1e-6).map((e) => Math.round(e.r! * 1000) / 1000);
    expect(rims(6)).toEqual([4.59]);
    expect(rims(0)).toEqual([2.25]);
    expect(rims(6 - (4.59 - 2.25))).toEqual([2.25]);
    // The cone and the bore both belong to the hole.
    expect(makers(s).filter((k) => k === "hole").length).toBe(2);
    // Changing the screw size takes the countersink with it.
    r = await say(s, "make the hole M5");
    expect(r.ok, r.say).toBe(true);
    const hole = s.features[1];
    expect(hole.kind === "hole" && hole.csink?.dia).toBe(11.47);
    expect(s.geometry!.volume).toBeCloseTo(60 * 40 * 6 - removed(11.47 / 2, 2.75, 6), 1);
    // Without a screw size the countersink is twice the hole.
    r = await say(s, "countersunk hole here 3 mil", hover(s, TOP, [-15, -8, 6]));
    expect(r.ok, r.say).toBe(true);
    const plain = s.features[2];
    expect(plain.kind === "hole" && plain.csink).toEqual({ dia: 6, angle: 90 });
    expect(describeFeature(plain).title).toMatch(/Countersunk Ø3/);
  });

  it("six M4 holes on a 40 mil bolt circle", async () => {
    const s = fresh();
    await say(s, "start a plate 80 by 80, 4 thick");
    let r = await say(s, "6 M4 holes on a 40 mil bolt circle");
    expect(r.ok, r.say).toBe(true);
    expect(r.say).toMatch(/6 M4 clearance holes.*on a 40 circle in the centre/);
    const ring = (radius: number, cx = 0, cy = 0) =>
      [0, 1, 2, 3, 4, 5]
        .map((k) => [Math.round((cx + radius * Math.cos(Math.PI / 2 + (k * Math.PI) / 3)) * 100) / 100 + 0, Math.round((cy + radius * Math.sin(Math.PI / 2 + (k * Math.PI) / 3)) * 100) / 100 + 0])
        .sort();
    expect(holeCentres(s.geometry!).sort()).toEqual(ring(20));
    expect(s.geometry!.volume).toBeCloseTo(80 * 80 * 4 - 6 * Math.PI * 2.25 * 2.25 * 4, 1);
    expect((await say(s, "how many holes are there")).data?.holes).toBe(6);

    r = await say(s, "change the bolt circle to 50");
    expect(r.ok, r.say).toBe(true);
    expect(holeCentres(s.geometry!).sort()).toEqual(ring(25));

    r = await say(s, "move it 5 right");
    expect(r.ok, r.say).toBe(true);
    expect(holeCentres(s.geometry!).sort()).toEqual(ring(25, 5, 0));

    // One step, so "delete this" on any of the six removes them all.
    r = await say(s, "delete this", onHole(s, 5, 25));
    expect(r.ok, r.say).toBe(true);
    expect(holeCentres(s.geometry!)).toEqual([]);

    r = await say(s, "three 5 mil holes on a 30 mil bolt circle here", hover(s, TOP, [10, -5, 4]));
    expect(r.ok, r.say).toBe(true);
    expect(holeCentres(s.geometry!).length).toBe(3);
    const mean = holeCentres(s.geometry!).reduce((a, c) => [a[0] + c[0] / 3, a[1] + c[1] / 3], [0, 0]);
    expect(mean[0]).toBeCloseTo(10, 1);
    expect(mean[1]).toBeCloseTo(-5, 1);
  });

  it("a bolt circle that cannot fit says so", async () => {
    const s = fresh();
    await say(s, "start a plate 80 by 80, 4 thick");
    let r = await say(s, "6 M4 holes on a 200 mil bolt circle");
    expect(r.ok).toBe(false);
    expect(r.say).toMatch(/does not fit/);
    r = await say(s, "12 M8 holes on a 20 mil bolt circle");
    expect(r.ok).toBe(false);
    expect(r.say).toMatch(/do not fit on a 20 circle/);
    expect(s.features.length).toBe(1);
  });
});

describe("words that changed", () => {
  it("go back, scratch that and never mind undo", async () => {
    const s = fresh();
    await say(s, "start a plate 40 by 30, 3 thick");
    await say(s, "fillet the corners 3");
    await say(s, "chamfer the top edges 0.5");
    await say(s, "make it 10 longer");
    const left: number[] = [];
    for (const text of ["Go back.", "Scratch that.", "Never mind."]) {
      const r = await say(s, text);
      expect(r.ok, r.say).toBe(true);
      expect(r.type).toBe("undo");
      left.push(s.features.length);
    }
    expect(size(s.geometry!)).toEqual([40, 30, 3]);
    expect(left).toEqual([3, 2, 1]);
    expect(kinds(s)).toEqual(["plate"]);
  });

  it("change the diameter on a disc with no holes means the disc", async () => {
    const s = fresh();
    await say(s, "start a disc 60 diameter 4 thick");
    let r = await say(s, "change the diameter to 80");
    expect(r.ok, r.say).toBe(true);
    expect(r.type).toBe("resize");
    expect(size(s.geometry!)).toEqual([80, 80, 4]);
    r = await say(s, "set diameter to 70");
    expect(size(s.geometry!)).toEqual([70, 70, 4]);
    await say(s, "add an M4 hole in the centre");
    r = await say(s, "change the diameter to 6");
    expect(r.ok, r.say).toBe(true);
    expect(size(s.geometry!)).toEqual([70, 70, 4]);
    expect(s.features[1].kind === "hole" && s.features[1].dia).toBe(6);
    r = await say(s, "change the thickness to be 5");
    expect(size(s.geometry!)[2]).toBe(5);
  });

  it("a display toggle does not claim to know which way it went", async () => {
    const s = fresh();
    let r = await say(s, "toggle the grid");
    expect(r.say).toBe("Grid toggled.");
    expect(r.effects).toEqual([{ ui: "display", mode: "grid" }]);
    r = await say(s, "toggle dimensions");
    expect(r.say).toBe("Dimensions toggled.");
    expect(r.effects).toEqual([{ ui: "display", mode: "dimensions" }]);
    r = await say(s, "hide the dimensions");
    expect(r.say).toBe("Dimensions hidden.");
    expect(r.effects).toEqual([{ ui: "display", mode: "dimensions", on: false }]);
    r = await say(s, "show the grid");
    expect(r.say).toBe("Grid shown.");
    r = (await s.run([{ type: "display", mode: "wireframe", on: false }]))[0];
    expect(r.say).toBe("Shaded view.");
    r = await say(s, "x-ray");
    expect(r.say).toBe("X-ray view.");
  });

  it("a screw size on a step that is not a hole is refused, not ignored", async () => {
    const s = fresh();
    await say(s, "start a plate 40 by 30, 3 thick");
    await say(s, "fillet the corners 3");
    const r = await say(s, "make it M5");
    expect(r.ok).toBe(false);
    expect(r.say).toMatch(/not a hole/);
  });
});

describe("big hole sets", () => {
  it("a 231-hole grid: right volume, a closed mesh, every face and edge drawn", async () => {
    const s = fresh();
    await say(s, "start a plate 176 by 96, 3 thick");
    const r = await say(s, "add the kit hole pattern to this face", hover(s, TOP, [0, 0, 3]));
    expect(r.ok, r.say).toBe(true);
    expect(r.say).toMatch(/231 M4 holes/);
    const g = s.geometry!;
    expect(g.volume).toBeCloseTo(176 * 96 * 3 - 231 * Math.PI * 2.1 * 2.1 * 3, 0);
    expect(holeCentres(g).length).toBe(231);
    expect(g.faces.length).toBe(6 + 231);
    // Every face has triangles and every edge has a line.
    expect(new Set(g.faceGroups.map((x) => x.face)).size).toBe(g.faces.length);
    expect(g.faceGroups.every((x) => x.face >= 0 && x.count > 0)).toBe(true);
    expect(new Set(g.edgeGroups.map((x) => x.edge)).size).toBe(g.edges.length);
    expect(g.faceGroups.reduce((n, x) => n + x.count, 0)).toBe(g.triangles.length);
    expect(g.triangles.reduce((m, i) => Math.max(m, i), 0)).toBeLessThan(g.vertices.length / 3);
    expect(g.normals.length).toBe(g.vertices.length);
    // The two faces with 231 holes each are triangulated outside the kernel; the result must still close up.
    expect(openEdges(g)).toBe(0);
    const facts = meshFacts(g);
    expect(facts.flipped).toBe(0);
    const top = faceIndex(g, TOP);
    const bottom = faceIndex(g, [0, 0, -1]);
    for (const f of [top, bottom]) {
      expect(g.faces[f].edges.length).toBe(4 + 231);
      // Flat faces are exact apart from the circles being polygons.
      expect(facts.perFace[f]).toBeGreaterThan(g.faces[f].area * 0.999);
      expect(facts.perFace[f]).toBeLessThan(g.faces[f].area * 1.002);
    }
    expect(facts.area).toBeGreaterThan(g.area * 0.995);
    expect(facts.area).toBeLessThan(g.area * 1.005);
    expect(makers(s).filter((k) => k === "grid").length).toBe(231);
    expect(makers(s).filter((k) => k === "plate").length).toBe(6);

    // The part still behaves: fillet it, ask about it, delete the grid by pointing.
    const f = await say(s, "fillet the corners 4");
    expect(f.ok, f.say).toBe(true);
    expect(openEdges(s.geometry!)).toBe(0);
    const w = await say(s, "what's the smallest wall");
    expect(w.ok, w.say).toBe(true);
    expect(w.data?.thinnest_mm as number).toBeGreaterThan(2.9);
    expect(w.data?.thinnest_mm as number).toBeLessThan(3.9);
    const d = await say(s, "delete this", onHole(s, 0, 0));
    expect(d.ok, d.say).toBe(true);
    expect(kinds(s)).toEqual(["plate", "fillet"]);
  });

  it("small parts and big ones give the same kind of mesh", async () => {
    const s = fresh();
    await say(s, "start a plate 96 by 64, 3 thick");
    await say(s, "hole here M4", hover(s, TOP, [-24, -16, 3]));
    await say(s, "fillet the corners 4");
    expect(openEdges(s.geometry!)).toBe(0);
    expect(meshFacts(s.geometry!).flipped).toBe(0);
    // Slots in a pocket floor: loops made of several edges, in a face that is not the top.
    const t = fresh();
    await say(t, "start a plate 120 by 80, 6 thick");
    await say(t, "cut a 100 by 60 pocket in the centre of the top face 2 deep");
    const floor = t.geometry!.faces.findIndex((f) => f.type === "plane" && f.n[2] > 0.99 && Math.abs(f.c[2] - 4) < 1e-6);
    await say(t, "slot here 6 long 3 wide", onFace(floor, [-40, -24, 4]));
    const r = await say(t, "pattern that 9 by 5 at 10 by 12");
    expect(r.ok, r.say).toBe(true);
    const g = t.geometry!;
    const slot = 3 * 3 + Math.PI * 1.5 * 1.5;
    expect(g.volume).toBeCloseTo(120 * 80 * 6 - 100 * 60 * 2 - 45 * slot * 4, 0);
    expect(openEdges(g)).toBe(0);
    const facts = meshFacts(g);
    expect(facts.flipped).toBe(0);
    expect(facts.area).toBeGreaterThan(g.area * 0.995);
    expect(facts.area).toBeLessThan(g.area * 1.005);
    expect(new Set(g.faceGroups.map((x) => x.face)).size).toBe(g.faces.length);
  });

  it("an L-bracket with a grid on two faces that share an edge", async () => {
    const s = fresh();
    await say(s, "make an L bracket 60 by 60, 48 wide, 4 thick");
    const g0 = s.geometry!;
    // The top of the base leg and the inner wall of the upright meet along the inside corner.
    const legTop = g0.faces.findIndex((f) => f.type === "plane" && f.n[2] > 0.99 && Math.abs(f.c[2] - 4) < 1e-6);
    let r = await say(s, "add the kit hole pattern to this face", onFace(legTop, g0.faces[legTop].c));
    expect(r.ok, r.say).toBe(true);
    const g1 = s.geometry!;
    const wall = g1.faces.findIndex((f) => f.type === "plane" && f.n[0] > 0.99 && f.max[2] > 50);
    r = await say(s, "add the kit hole pattern to this face", onFace(wall, g1.faces[wall].c));
    expect(r.ok, r.say).toBe(true);
    const g = s.geometry!;
    expect(s.steps.every((x) => x.ok)).toBe(true);
    expect(openEdges(g)).toBe(0);
    const facts = meshFacts(g);
    expect(facts.flipped).toBe(0);
    expect(facts.area).toBeGreaterThan(g.area * 0.995);
    expect(facts.area).toBeLessThan(g.area * 1.005);
    expect(new Set(g.edgeGroups.map((x) => x.edge)).size).toBe(g.edges.length);
  });
});

describe("exporting a part full of holes", () => {
  /** Triangles of a binary STL, with the volume they enclose and how many of their edges are not shared by exactly two. */
  function readStl(bytes: Uint8Array) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const count = view.getUint32(80, true);
    expect(bytes.length).toBe(84 + count * 50);
    const key = (p: number[]) => p.map((x) => x.toFixed(4)).join(",");
    const edges = new Map<string, number>();
    let volume = 0;
    let badNormals = 0;
    for (let t = 0; t < count; t++) {
      const at = 84 + t * 50;
      const f = (i: number) => view.getFloat32(at + i * 4, true);
      const n = [f(0), f(1), f(2)];
      const p = [0, 1, 2].map((k) => [f(3 + k * 3), f(4 + k * 3), f(5 + k * 3)]);
      const [a, b, c] = p;
      volume += (a[0] * (b[1] * c[2] - b[2] * c[1]) - a[1] * (b[0] * c[2] - b[2] * c[0]) + a[2] * (b[0] * c[1] - b[1] * c[0])) / 6;
      const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
      const v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
      const g = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
      if (Math.hypot(...g) > 1e-9 && g[0] * n[0] + g[1] * n[1] + g[2] * n[2] <= 0) badNormals += 1;
      const k = p.map(key);
      for (let e = 0; e < 3; e++) {
        if (k[e] === k[(e + 1) % 3]) continue;
        const id = k[e] < k[(e + 1) % 3] ? `${k[e]}|${k[(e + 1) % 3]}` : `${k[(e + 1) % 3]}|${k[e]}`;
        edges.set(id, (edges.get(id) ?? 0) + 1);
      }
    }
    return { count, volume, badNormals, open: [...edges.values()].filter((x) => x !== 2).length };
  }

  it("the STL of a 91-hole plate is a closed solid of the right volume", async () => {
    const s = fresh();
    await say(s, "start a plate 106 by 64, 3 thick");
    await say(s, "add the kit hole pattern to this face", hover(s, TOP, [0, 0, 3]));
    await say(s, "fillet the corners 4");
    const r = await say(s, "export the STL");
    expect(r.ok, r.say).toBe(true);
    const stl = readStl(r.files![0].bytes);
    expect(stl.count).toBeGreaterThan(5000);
    expect(stl.open).toBe(0);
    expect(stl.badNormals).toBe(0);
    const exact = s.geometry!.volume;
    expect(exact).toBeCloseTo(106 * 64 * 3 - (4 - Math.PI) * 16 * 3 - 91 * Math.PI * 2.1 * 2.1 * 3, 0);
    // The circles are polygons in an STL, so the holes come out a touch small and the solid a touch big.
    expect(stl.volume).toBeGreaterThan(exact);
    expect(stl.volume).toBeLessThan(exact * 1.002);
  });

  it("the STL of an ordinary part is closed too", async () => {
    const s = fresh();
    await say(s, "start a plate 96 by 64, 3 thick");
    await say(s, "hole here M4", hover(s, TOP, [-24, -16, 3]));
    await say(s, "pattern that 2 by 2 at 48 by 32");
    await say(s, "fillet the corners 4");
    const r = await say(s, "export the STL");
    const stl = readStl(r.files![0].bytes);
    expect(stl.open).toBe(0);
    expect(stl.badNormals).toBe(0);
    expect(stl.volume).toBeGreaterThan(s.geometry!.volume * 0.999);
    expect(stl.volume).toBeLessThan(s.geometry!.volume * 1.002);
  });
});

// ---------------------------------------------------------------- review round: features stay put, demo step 4, refusals

/** Circles of round holes (under 15 mm radius) at a height. */
const circlesAt = (g: PartGeometry, z: number) => g.edges.filter((e) => e.type === "circle" && e.closed && e.r! < 15 && Math.abs(e.mid[2] - z) < 1e-6).length;
const CORNER_LOSS = (r: number, t: number) => 4 * (4 - Math.PI) * r * r * t / 4;

async function demoPart() {
  const s = fresh();
  await say(s, "Start a plate, 96 by 64, 3 thick.");
  await say(s, "Hole here, M4.", hover(s, TOP, [-24, -16, 3]));
  await say(s, "pattern it 2 by 2, 48 by 32");
  return s;
}

async function timed<T>(run: () => Promise<T>): Promise<{ out: T; ms: number }> {
  const t0 = performance.now();
  const out = await run();
  return { out, ms: performance.now() - t0 };
}

describe("features stay attached when the part changes (D8a)", () => {
  it("change the thickness to 5, then make it 2 thicker: every hole and the slot still open on top", async () => {
    const s = await demoPart();
    await say(s, "fillet the corners 4");
    expect((await say(s, "slot in the centre, 20 by 6")).ok).toBe(true);
    for (const [text, t] of [["Change the thickness to 5.", 5], ["make it 2 thicker", 7]] as const) {
      const r = await say(s, text);
      expect(r.ok, r.say).toBe(true);
      expect(size(s.geometry!)[2]).toBe(t);
      expect(circlesAt(s.geometry!, t)).toBe(4);
      expect(circlesAt(s.geometry!, 0)).toBe(4);
      const slot = (20 - 6) * 6 + Math.PI * 9;
      const expected = 96 * 64 * t - 4 * Math.PI * 2.25 * 2.25 * t - CORNER_LOSS(4, t) - slot * t;
      expect(s.geometry!.volume).toBeCloseTo(expected, 0);
    }
  });

  it("a blind hole and a counterbore start on the surface after it moves", async () => {
    const s = fresh();
    await say(s, "start a plate 40 by 30, 6 thick");
    expect((await say(s, "hole here 5 mil, 2 deep", hover(s, TOP, [-10, 0, 6]))).ok).toBe(true);
    expect((await say(s, "counterbored M4 hole in the centre")).ok).toBe(true);
    const r = await say(s, "change the thickness to 9");
    expect(r.ok, r.say).toBe(true);
    // The blind hole and the counterbore both open on the new top face.
    const top = s.geometry!.edges.filter((e) => e.type === "circle" && e.closed && Math.abs(e.mid[2] - 9) < 1e-6).map((e) => Math.round(e.r! * 100) / 100).sort();
    expect(top).toEqual([2.5, 4]);
    const cbore = Math.PI * 4 * 4 * 4.4 + Math.PI * 2.25 * 2.25 * (9 - 4.4);
    expect(s.geometry!.volume).toBeCloseTo(40 * 30 * 9 - Math.PI * 2.5 * 2.5 * 2 - cbore, 0);
  });

  it("a hole on top of an extrude follows it when the extrude is edited", async () => {
    const s = fresh();
    await say(s, "start a plate 40 by 30, 5 thick");
    await say(s, "extrude this 20", hover(s, TOP, [0, 0, 5]));
    expect((await say(s, "hole here 5 mil", hover(s, TOP, [0, 0, 25]))).ok).toBe(true);
    const r = await say(s, "change step 2 to 30");
    expect(r.ok, r.say).toBe(true);
    expect(size(s.geometry!)[2]).toBe(35);
    expect(circlesAt(s.geometry!, 35)).toBe(1);
    expect(s.geometry!.volume).toBeCloseTo(40 * 30 * 35 - Math.PI * 2.5 * 2.5 * 35, 0);
  });

  it("L-bracket holes stay through when the bracket gets thicker", async () => {
    const s = fresh();
    await say(s, "Make me an L-bracket with four M4 holes");
    const r = await say(s, "change the thickness to 5");
    expect(r.ok, r.say).toBe(true);
    const solid = (40 * 5 + (40 - 5) * 5) * 30;
    expect(s.geometry!.volume).toBeCloseTo(solid - 4 * Math.PI * 2.25 * 2.25 * 5, 0);
  });
});

describe("demo step 4: fillet these, 4 mil, whatever outer edges were clicked", () => {
  const corner = (s: Session) => (i: number) => { const e = s.geometry!.edges[i]; return e.type === "line" && Math.abs(e.dir[2]) > 0.99 && !e.seam; };
  const topOutline = (s: Session) => (i: number) => { const e = s.geometry!.edges[i]; return e.type === "line" && Math.abs(e.dir[2]) < 0.01 && Math.abs(e.mid[2] - 3) < 1e-6; };
  const outline = (s: Session) => (i: number) => { const e = s.geometry!.edges[i]; return e.type === "line" && !e.seam; };
  const rounded = 96 * 64 * 3 - 4 * HOLE_M4 - CORNER_LOSS(4, 3);

  it("the four corner edges: rounded, fast", async () => {
    const s = await demoPart();
    const { out: r, ms } = await timed(() => say(s, "Fillet these, 4 mil.", selectEdges(s, corner(s))));
    expect(r.ok, r.say).toBe(true);
    expect(s.geometry!.volume).toBeCloseTo(rounded, 1);
    expect(ms).toBeLessThan(1000);
  });

  it("every outer edge of the outline: the corners are rounded, the thin edges stay sharp", async () => {
    const s = await demoPart();
    const ptr = selectEdges(s, outline(s));
    expect(ptr.selection.edges.length).toBe(12);
    const { out: r, ms } = await timed(() => say(s, "Fillet these, 4 mil.", ptr));
    expect(r.ok, r.say).toBe(true);
    expect(r.say).toMatch(/4 corners/);
    expect(s.geometry!.volume).toBeCloseTo(rounded, 1);
    expect(ms).toBeLessThan(1000);
  });

  it("the four long top edges or the whole top face: an answer at once with the size that fits", async () => {
    for (const pick of ["edges", "face"]) {
      const s = await demoPart();
      const ptr: PointerContext = pick === "edges" ? selectEdges(s, topOutline(s)) : { hover: null, selection: { faces: [faceIndex(s.geometry!, TOP)], edges: [] } };
      const { out: r, ms } = await timed(() => say(s, "Fillet these, 4 mil.", ptr));
      expect(r.ok).toBe(false);
      expect(r.say).toMatch(/4 is too big.*most that fits is about 2\.\d/);
      expect(r.say).toMatch(/fillet the corners 4/);
      expect(s.features.length).toBe(3);
      expect(ms).toBeLessThan(1000);
    }
  });

  it("select the outer edges, then fillet these 4; and fillet the outer edges 4 in one go", async () => {
    let s = await demoPart();
    const sel = await say(s, "select the outer edges");
    expect(sel.ok, sel.say).toBe(true);
    const edges = (sel.effects?.[0] as { edges: number[] }).edges;
    expect(edges.length).toBe(12);
    let r = await say(s, "Fillet these, 4 mil.", { hover: null, selection: { faces: [], edges } });
    expect(r.ok, r.say).toBe(true);
    expect(s.geometry!.volume).toBeCloseTo(rounded, 1);
    s = await demoPart();
    r = await say(s, "fillet the outer edges 4 mil");
    expect(r.ok, r.say).toBe(true);
    expect(s.geometry!.volume).toBeCloseTo(rounded, 1);
  });

  it("fillet the corners means the outer corners only: a cutout's corners and a bracket's inside wall are left alone", async () => {
    const s = fresh();
    await say(s, "start a plate 96 by 64, 3 thick");
    await say(s, "cutout here 20 by 10", hover(s, TOP, [0, 0, 3]));
    const before = s.geometry!.volume;
    let r = await say(s, "fillet the corners 4");
    expect(r.ok, r.say).toBe(true);
    expect(r.say).toMatch(/4 edges/);
    expect(before - s.geometry!.volume).toBeCloseTo(CORNER_LOSS(4, 3), 1);
    const b = fresh();
    await say(b, "make an L-bracket");
    r = await say(b, "fillet the corners 2");
    expect(r.ok, r.say).toBe(true);
  });
});

describe("which face: rules, pointing and near-misses (D8b, D8c)", () => {
  const wallOf = (s: Session) => s.geometry!.faces.findIndex((f) => f.type === "cylinder");
  const onWall = (s: Session): PointerContext => ({ hover: { kind: "face", face: wallOf(s), point: [-24, -13.75, 1.5] }, selection: { faces: [], edges: [] } });
  const onFront = (s: Session) => hover(s, [0, -1, 0], [0, -32, 1.5]);
  const SLOT = ((20 - 6) * 6 + Math.PI * 9) * 3;

  it("in the centre, in the corners and the kit grid use the plate top when the mouse rests on a hole wall or a side face", async () => {
    for (const ptr of [onWall, onFront]) {
      const s = await demoPart();
      const v0 = s.geometry!.volume;
      let r = await say(s, "slot in the centre, 20 by 6", ptr(s));
      expect(r.ok, r.say).toBe(true);
      expect(v0 - s.geometry!.volume).toBeCloseTo(SLOT, 1);
      await say(s, "undo");
      r = await say(s, "four M4 holes in the corners", ptr(s));
      expect(r.ok, r.say).toBe(true);
      expect(circlesAt(s.geometry!, 3)).toBe(8);
      await say(s, "undo");
      r = await say(s, "add the kit hole pattern", ptr(s));
      expect(r.ok, r.say).toBe(true);
      expect(r.say).toMatch(/\d+ M4 holes/);
    }
  });

  it("an L-bracket top with nothing pointed at is the base leg", async () => {
    const s = fresh();
    await say(s, "make an L-bracket");
    const v0 = s.geometry!.volume;
    const r = await say(s, "hole in the centre, M4");
    expect(r.ok, r.say).toBe(true);
    expect(v0 - s.geometry!.volume).toBeCloseTo(HOLE_M4, 1);
  });

  it("this is the face under the mouse, not a face selected earlier; these is the selection", async () => {
    let s = fresh();
    await say(s, "start a plate 96 by 64, 3 thick");
    const front = faceIndex(s.geometry!, [0, -1, 0]);
    const ptr: PointerContext = { hover: { kind: "face", face: faceIndex(s.geometry!, TOP), point: [0, 0, 3] }, selection: { faces: [front], edges: [] } };
    let r = await say(s, "extrude this 20", ptr);
    expect(r.ok, r.say).toBe(true);
    expect(size(s.geometry!)).toEqual([96, 64, 23]);
    s = fresh();
    await say(s, "start a plate 96 by 64, 3 thick");
    r = await say(s, "extrude these 20", { ...ptr, selection: { faces: [faceIndex(s.geometry!, [0, -1, 0])], edges: [] } });
    expect(r.ok, r.say).toBe(true);
    expect(size(s.geometry!)).toEqual([96, 84, 3]);
  });

  it("hole here near an edge or on a hole wall lands on the flat face beside it, clear of the edge", async () => {
    const s = await demoPart();
    const g = s.geometry!;
    const front = g.edges.findIndex((e) => e.type === "line" && Math.abs(e.dir[0]) > 0.99 && Math.abs(e.mid[2] - 3) < 1e-6 && e.mid[1] < 0);
    let r = await say(s, "hole here, M4", { hover: { kind: "edge", edge: front, point: [10, -32, 3] }, selection: { faces: [], edges: [] } });
    expect(r.ok, r.say).toBe(true);
    expect(circlesAt(s.geometry!, 3)).toBe(5);
    await say(s, "undo");
    r = await say(s, "hole here, M4", onWall(s));
    expect(r.ok, r.say).toBe(true);
    expect(circlesAt(s.geometry!, 3)).toBe(5);
    await say(s, "undo");
    // An edge is never taken as the face for extrude: the person is asked to point.
    r = await say(s, "extrude this 20", { hover: { kind: "edge", edge: front, point: [10, -32, 3] }, selection: { faces: [], edges: [] } });
    expect(r.ok).toBe(false);
    expect(r.say).toMatch(/edge.*point/i);
  });

  it("a hole or slot on a 3 mm side face is refused with a way forward, and the plate stays whole", async () => {
    const s = await demoPart();
    for (const text of ["hole here, M4", "add a slot here"]) {
      const r = await say(s, text, onFront(s));
      expect(r.ok).toBe(false);
      expect(r.say).toMatch(/only 3 across.*top face/);
    }
    expect(s.features.length).toBe(3);
  });
});

describe("refusals in plain words, real counts, checked numbers (D8d-f)", () => {
  const plain = (said: string) => {
    expect(said).not.toMatch(/WebAssembly|Exception|Something went wrong|null|deleted|wire|undefined|NaN|Infinity/);
  };

  it("cuts that take the whole part, miss it, land on a hole or do not fit are refused", async () => {
    const s = await demoPart();
    const cases: [string, RegExp, PointerContext?][] = [
      ["cut this 5 deep", /whole part away/, hover(s, TOP, [0, 0, 3])],
      ["hole at x 500 y 0, M4", /off the part/],
      ["hole at x -24 y -16, M4", /already a hole/],
      ["pattern that 4 by 3 at 40", /8 of the 11 copies.*off the part/],
      ["hole here, 200 mil", /too small/, hover(s, TOP, [0, 0, 3])],
      ["counterbored M4 hole in the centre", /4\.4 deep.*only 3 thick/],
    ];
    for (const [text, want, ptr] of cases) {
      const r = await say(s, text, ptr);
      expect(r.ok, text).toBe(false);
      expect(r.say, text).toMatch(want);
      plain(r.say);
    }
    expect(s.features.length).toBe(3);
    const r = await say(s, "how many holes");
    expect(r.say).toBe("4 holes.");
  });

  it("a cutout bigger than the plate, a slot wider than it and a hole bigger than it are refused", async () => {
    const s = fresh();
    await say(s, "start a plate 40 by 30, 3 thick");
    for (const cmd of [
      { type: "pocket", w: 60, h: 50, depth: 0, where: { at: "center" } },
      { type: "slot", len: 80, wid: 40, where: { at: "center" } },
      { type: "hole", dia: 50, where: { at: "center" } },
    ] as const) {
      const r = await s.exec(cmd);
      expect(r.ok, JSON.stringify(cmd)).toBe(false);
      plain(r.say);
    }
    expect(s.geometry!.volume).toBeCloseTo(40 * 30 * 3, 3);
  });

  it("NaN, infinite, zero, negative and absurd numbers never become steps", async () => {
    const s = await demoPart();
    const bad = [
      { type: "move", target: { by: "last" }, dir: "left", dist: NaN },
      { type: "pattern", nx: NaN, ny: 2 },
      { type: "hole", dia: 4, depth: -5, where: { at: "center" } },
      { type: "hole", dia: 4, where: { at: "corners", inset: 0 } },
      { type: "slot", len: -5, wid: -10, where: { at: "center" } },
      { type: "pocket", w: 10, h: 5, depth: -2, where: { at: "center" } },
      { type: "goto", step: NaN },
      { type: "goto", step: 2.5 },
      { type: "resize", dim: "length", value: 1e12 },
      { type: "extrude", dist: Infinity, face: "top" },
      { type: "create", shape: "plate", length: Infinity },
      { type: "create", shape: "plate", holes: { count: -1 } },
    ];
    for (const cmd of bad) {
      const r = await s.exec(cmd as never);
      expect(r.ok, JSON.stringify(cmd)).toBe(false);
      plain(r.say);
    }
    expect(s.features.length).toBe(3);
  });

  it("a centred hole patterned with no spacing spreads round it and stays on the plate", async () => {
    const s = fresh();
    await say(s, "start a plate 40 by 30, 3 thick");
    await say(s, "hole in the centre, M4");
    const r = await say(s, "pattern it 3 by 3");
    expect(r.ok, r.say).toBe(true);
    const c = holeCentres(s.geometry!);
    expect(c.length).toBe(9);
    expect(c.some(([x, y]) => x === 0 && y === 0)).toBe(true);
    expect(s.geometry!.volume).toBeCloseTo(40 * 30 * 3 - 9 * HOLE_M4, 1);
    expect((await say(s, "how many holes")).say).toBe("9 holes.");
  });

  it("editing a pattern keeps its limits and both spacings", async () => {
    const s = await demoPart();
    const r = await s.exec({ type: "edit", target: { by: "kind", kind: "pattern" }, param: "spacing", delta: 2 });
    expect(r.ok, r.say).toBe(true);
    const p = s.features[2];
    expect(p.kind === "pattern" && [p.dx, p.dy]).toEqual([50, 34]);
    const big = await s.exec({ type: "edit", target: { by: "kind", kind: "pattern" }, param: "count", value: 600 });
    expect(big.ok).toBe(false);
  });
});

describe("history words that bring steps back", () => {
  it("go back to before the fillet, then redo; go back to step 2, then redo", async () => {
    const s = await demoPart();
    await say(s, "fillet the corners 4");
    let r = await say(s, "Go back to before the fillet.");
    expect(r.ok, r.say).toBe(true);
    expect(r.say).toMatch(/Say redo/);
    expect(s.features.some((f) => f.kind === "fillet")).toBe(false);
    r = await say(s, "Redo.");
    expect(r.ok, r.say).toBe(true);
    expect(s.features.map((f) => f.kind)).toEqual(["plate", "hole", "pattern", "fillet"]);
    r = await say(s, "go back to step 2");
    expect(r.ok, r.say).toBe(true);
    expect(s.features.length).toBe(2);
    r = await say(s, "redo");
    expect(r.ok, r.say).toBe(true);
    expect(s.features.length).toBe(4);
  });
});

describe("DXF profile and kernel memory", () => {
  const dxfOf = async (s: Session) => {
    const r = await say(s, "export the dxf");
    expect(r.ok, r.say).toBe(true);
    const lines = new TextDecoder().decode(r.files![0].bytes).split("\n");
    const xs: number[] = [];
    const ys: number[] = [];
    const circles: number[] = [];
    for (let i = 0; i < lines.length; i++) {
      if (lines[i] === "10") xs.push(Number(lines[i + 1]));
      if (lines[i] === "20") ys.push(Number(lines[i + 1]));
      if (lines[i] === "11") xs.push(Number(lines[i + 1]));
      if (lines[i] === "21") ys.push(Number(lines[i + 1]));
      if (lines[i] === "CIRCLE") {
        const k = lines.indexOf("40", i);
        circles.push(Number(lines[k + 1]));
      }
    }
    return { w: Math.max(...xs) - Math.min(...xs), d: Math.max(...ys) - Math.min(...ys), circles };
  };

  it("a chamfered bottom does not shrink the outline; a blind pocket from below is not cut through", async () => {
    const s = fresh();
    await say(s, "start a plate 40 by 30, 6 thick");
    await say(s, "chamfer the bottom edges 1");
    await say(s, "hole in the centre, M4");
    const p = await dxfOf(s);
    expect(p.w).toBeCloseTo(40, 3);
    expect(p.d).toBeCloseTo(30, 3);
    expect(p.circles.map((x) => Math.round(x * 100) / 100)).toEqual([2.25]);
  });

  it("the cache stays bounded over many edits and undo still works after old shapes are freed", async () => {
    const k = await nodeKernel();
    const s = new Session(k);
    await say(s, "start a plate 96 by 64, 3 thick");
    await say(s, "four M4 holes in the corners");
    for (let i = 0; i < 80; i++) {
      const r = await s.exec({ type: "resize", dim: "thickness", value: 3 + (i % 40) * 0.05 + 0.01 });
      expect(r.ok, r.say).toBe(true);
    }
    expect(k.cached).toBeLessThanOrEqual(120);
    const r = await s.exec({ type: "undo", n: 80 });
    expect(r.ok, r.say).toBe(true);
    expect(s.geometry!.volume).toBeCloseTo(96 * 64 * 3 - 4 * HOLE_M4, 1);
    expect(circlesAt(s.geometry!, 3)).toBe(4);
  });
});

describe("sentences a judge says", () => {
  it("make the slot 30 long edits the slot; no, 5 changes the last step", async () => {
    const s = fresh();
    await say(s, "start a plate 96 by 64, 3 thick");
    await say(s, "slot in the centre, 20 by 6");
    let r = await say(s, "make the slot 30 long");
    expect(r.ok, r.say).toBe(true);
    expect(s.features.length).toBe(2);
    expect(s.features[1].kind === "slot" && s.features[1].len).toBe(30);
    r = await say(s, "extrude this 20", hover(s, TOP, [30, 20, 3]));
    expect(r.ok, r.say).toBe(true);
    r = await say(s, "No, 5.");
    expect(r.ok, r.say).toBe(true);
    expect(size(s.geometry!)[2]).toBe(8);
  });

  it("a saved part with broken steps loads what it can", async () => {
    const s = fresh();
    await s.load({ version: 1, features: [null, { id: "f1", kind: "plate", w: 40, d: 30, t: 3 }, { id: "f2", kind: "spline" }] as never, material: "aluminium", kit: "gobilda" });
    expect(s.features.map((f) => f.kind)).toEqual(["plate"]);
    expect(s.geometry!.volume).toBeCloseTo(3600, 3);
  });
});
