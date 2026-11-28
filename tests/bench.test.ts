// Kernel latency for the demo steps (Node; the browser worker runs the same WASM).
import * as r from "replicad";
import { expect, it } from "vitest";
import { circleFrom3 } from "../src/core/geom";
import { parse } from "../src/core/parser";
import { Session } from "../src/core/session";
import type { Feature, PointerContext, Vec3 } from "../src/core/types";
import { KernelCore, kernelStats } from "../src/kernel/core";
import { nodeKernel } from "./helpers/kernel";

it("demo steps rebuild fast enough to feel instant", async () => {
  const s = new Session(await nodeKernel());
  const top = (x: number, y: number, z: number): PointerContext => ({
    hover: { kind: "face", face: s.geometry!.faces.findIndex((f) => f.type === "plane" && f.n[2] > 0.99), point: [x, y, z] },
    selection: { faces: [], edges: [] },
  });
  const steps: [string, (() => PointerContext) | undefined][] = [
    ["start a plate, 96 by 64, 3 thick", undefined],
    ["hole here, M4", () => top(-24, -16, 3)],
    ["pattern that 2 by 2 at 48 by 32", undefined],
    ["fillet the corners 4", undefined],
    ["make it 10 longer", undefined],
    ["add the kit hole pattern to this face", () => top(0, 0, 3)],
    ["undo", undefined],
    ["how much does this weigh in aluminium", undefined],
    ["what's the smallest wall", undefined],
    ["export the stl", undefined],
  ];
  const rows: string[] = [];
  let worst = 0;
  for (const [text, ptr] of steps) {
    const t0 = performance.now();
    const p = parse(text);
    const parseMs = performance.now() - t0;
    const r = await s.run(p.commands, ptr?.());
    const ms = performance.now() - t0;
    expect(r[r.length - 1].ok, r[r.length - 1].say).toBe(true);
    if (!/wall|export|kit/.test(text)) worst = Math.max(worst, ms);
    rows.push(`${ms.toFixed(0).padStart(5)} ms  (parse ${parseMs.toFixed(2)})  ${text}`);
  }
  console.log(`\n${rows.join("\n")}\n`);
  expect(worst).toBeLessThan(600);
});

it("demo step 4, fillet these 4 mil, answers in well under a second whatever outer edges were clicked", async () => {
  const kernel = await nodeKernel();
  const rows: string[] = [];
  const picks: [string, (s: Session) => PointerContext][] = [
    ["four corner edges", (s) => ({ hover: null, selection: { faces: [], edges: s.geometry!.edges.map((e, i) => (e.type === "line" && Math.abs(e.dir[2]) > 0.99 ? i : -1)).filter((i) => i >= 0) } })],
    ["four long top edges", (s) => ({ hover: null, selection: { faces: [], edges: s.geometry!.edges.map((e, i) => (e.type === "line" && Math.abs(e.dir[2]) < 0.01 && Math.abs(e.mid[2] - 3) < 1e-6 ? i : -1)).filter((i) => i >= 0) } })],
    ["the whole top face", (s) => ({ hover: null, selection: { faces: [s.geometry!.faces.findIndex((f) => f.type === "plane" && f.n[2] > 0.99)], edges: [] } })],
    ["every outer edge", (s) => ({ hover: null, selection: { faces: [], edges: s.geometry!.edges.map((e, i) => (e.type === "line" && !e.seam ? i : -1)).filter((i) => i >= 0) } })],
  ];
  for (const [name, pick] of picks) {
    const s = new Session(kernel);
    await s.run(parse("start a plate, 96 by 64, 3 thick").commands);
    const face = s.geometry!.faces.findIndex((f) => f.type === "plane" && f.n[2] > 0.99);
    await s.run(parse("hole here, M4").commands, { hover: { kind: "face", face, point: [-24, -16, 3] }, selection: { faces: [], edges: [] } });
    await s.run(parse("pattern it 2 by 2, 48 by 32").commands);
    const t0 = performance.now();
    const [r] = await s.run(parse("Fillet these, 4 mil.").commands, pick(s));
    const ms = performance.now() - t0;
    rows.push(`${ms.toFixed(0).padStart(5)} ms  ${name.padEnd(20)} ${r.ok ? "ok " : "no "} ${r.say}`);
    expect(ms).toBeLessThan(1000);
  }
  console.log(`\n${rows.join("\n")}\n`);
});

// ---------------------------------------------------------------- big hole sets, before and after

const MESH = { tolerance: 0.03, angularTolerance: 0.25 };
const tuple = (v: r.Vector): Vec3 => {
  const t = v.toTuple();
  v.delete();
  return t;
};

/**
 * The way the kernel built and measured a plate with a hole grid before the
 * speed work, kept here as the yardstick: replicad's own cut (which runs the
 * boolean twice), its mesher on every face, and its pairwise face and edge
 * lists. Same solid, same numbers out; only the route differs.
 */
function oldWay(w: number, d: number, t: number, pitch: number, dia: number, margin: number) {
  const nu = Math.floor((w - 2 * margin) / pitch + 1e-9) + 1;
  const nv = Math.floor((d - 2 * margin) / pitch + 1e-9) + 1;
  const tools: r.AnyShape[] = [];
  for (let i = 0; i < nu; i++) for (let j = 0; j < nv; j++) tools.push(r.makeCylinder(dia / 2, t + 20, [(i - (nu - 1) / 2) * pitch, (j - (nv - 1) / 2) * pitch, t + 1], [0, 0, -1]));
  const shape = r.makeBaseBox(w, d, t).cut(r.makeCompound(tools) as r.Shape3D, { simplify: false });
  const m = shape.mesh(MESH);
  const em = shape.meshEdges(MESH);
  const faces = shape.faces;
  const edges = shape.edges;
  const metas = edges.map((e) => {
    const g = e.geomType;
    const out = { mid: tuple(e.pointAt(0.5)), a: tuple(e.startPoint), b: tuple(e.endPoint), closed: e.isClosed, len: e.length, circ: null as unknown };
    if (g === "CIRCLE") out.circ = circleFrom3(tuple(e.pointAt(0.05)), tuple(e.pointAt(0.4)), tuple(e.pointAt(0.75)));
    return out;
  });
  const byHash = new Map<number, number[]>();
  edges.forEach((e, i) => byHash.set(e.hashCode, [...(byHash.get(e.hashCode) ?? []), i]));
  const faceEdges = faces.map((face) => face.edges.map((e) => (byHash.get(e.hashCode) ?? []).find((i) => edges[i].isSame(e)) ?? -1));
  const faceMetas = faces.map((face) => ({ g: face.geomType, n: tuple(face.normalAt()), c: tuple(face.center), area: r.measureArea(face), b: face.boundingBox.bounds }));
  return { holes: nu * nv, triangles: m.triangles.length / 3, lines: em.lines.length, faces: faceMetas.length, edges: metas.length, used: faceEdges.length, volume: r.measureVolume(shape), area: r.measureArea(shape) };
}

function clock<T>(run: () => T): { out: T; ms: number; cpu: number } {
  const c0 = process.cpuUsage();
  const t0 = performance.now();
  const out = run();
  const c = process.cpuUsage(c0);
  return { out, ms: performance.now() - t0, cpu: (c.user + c.system) / 1000 };
}

it("big hole grids build several times faster than the plain route", async () => {
  await nodeKernel();
  const face = { p: [0, 0, 3] as Vec3, n: [0, 0, 1] as Vec3, rel: [0.5, 0.5, 1] as Vec3 };
  const rows: string[] = [];
  const ratios: number[] = [];
  // 106 x 64 is the demo plate after "make it 10 longer": 84 holes. 176 x 96 gives 231.
  for (const [w, d] of [[106, 64], [176, 96]] as const) {
    const feats: Feature[] = [
      { id: "f1", kind: "plate", w, d, t: 3 },
      { id: "f2", kind: "grid", face, pitch: 8, dia: 4.2, margin: 4.1, kit: "goBILDA" },
    ];
    // Best of three each, taking turns, so a busy machine cannot favour one side.
    let before = { ms: Infinity, cpu: Infinity };
    let after = { ms: Infinity, cpu: Infinity };
    let old: ReturnType<typeof oldWay> | null = null;
    let now: Awaited<ReturnType<KernelCore["build"]>> | null = null;
    for (let round = 0; round < 3; round++) {
      const a = clock(() => oldWay(w, d, 3, 8, 4.2, 4.1));
      old = a.out;
      if (a.cpu < before.cpu) before = a;
      const kernel = new KernelCore();
      const flat = kernelStats.flatFaces;
      const c0 = process.cpuUsage();
      const t0 = performance.now();
      now = await kernel.build(feats);
      const c = process.cpuUsage(c0);
      const b = { ms: performance.now() - t0, cpu: (c.user + c.system) / 1000 };
      if (b.cpu < after.cpu) after = b;
      // Both faces with the holes in them went the fast way.
      expect(kernelStats.flatFaces - flat).toBe(2);
    }
    const g = now!.geometry!;
    expect(now!.steps.every((x) => x.ok)).toBe(true);
    expect(now!.steps[1].count).toBe(old!.holes);
    expect(g.volume).toBeCloseTo(old!.volume, 6);
    expect(g.area).toBeCloseTo(old!.area, 6);
    expect(g.faces.length).toBe(old!.faces);
    expect(g.edges.length).toBe(old!.edges);
    ratios.push(before.cpu / after.cpu);
    rows.push(
      `${String(old!.holes).padStart(4)} holes   before ${before.ms.toFixed(0).padStart(5)} ms (cpu ${before.cpu.toFixed(0).padStart(5)})   after ${after.ms.toFixed(0).padStart(5)} ms (cpu ${after.cpu.toFixed(0).padStart(5)})   ` +
        `${(before.ms / after.ms).toFixed(1)}x   triangles ${old!.triangles} -> ${g.triangles.length / 3}`,
    );
  }
  expect(kernelStats.fallbacks).toBe(0);
  console.log(`\n${rows.join("\n")}\n`);
  // The measured gain is 3x to 5x. Half of that still has to be there on a loaded machine.
  for (const ratio of ratios) expect(ratio).toBeGreaterThan(1.5);
});
