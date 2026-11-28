// Standalone page for the 3D viewport: builds a few parts with the real
// kernel in-page and gives every effect a button. Served by Vite at
// /dev/viewport-demo.html. window.vp is the ViewportApi under test.

import wasmUrl from "replicad-opencascadejs/wasm?url";
import { createViewport } from "../src/app/viewport/index";
import type { ViewportApi } from "../src/app/viewport-api";
import type { BuildResult, Feature, PartGeometry, UiEffect, Vec3, ViewName } from "../src/core/types";
import { initOC, KernelCore } from "../src/kernel/core";

const up: Vec3 = [0, 0, 1];

const PARTS: Record<string, { name: string; features: Feature[] }> = {
  plate: {
    name: "Plate",
    features: [
      { id: "p1", kind: "plate", w: 96, d: 64, t: 3 },
      {
        id: "h1",
        kind: "hole",
        dia: 4.5,
        spec: "M4",
        fit: "clearance",
        at: [
          { p: [-38, -22, 3], n: up },
          { p: [38, -22, 3], n: up },
          { p: [-38, 22, 3], n: up },
          { p: [38, 22, 3], n: up },
        ],
      },
      { id: "f1", kind: "fillet", sel: { mode: "class", cls: "vertical" }, r: 6 },
    ],
  },
  bracket: {
    name: "L-bracket",
    features: [
      { id: "b1", kind: "lbracket", a: 60, b: 44, w: 40, t: 4 },
      { id: "h1", kind: "hole", dia: 5.5, spec: "M5", at: [{ p: [8, -10, 4], n: up }, { p: [8, 10, 4], n: up }] },
      { id: "h2", kind: "hole", dia: 4.5, spec: "M4", at: [{ p: [-26, 0, 28], n: [1, 0, 0] }] },
    ],
  },
  grid: {
    name: "Hole grid",
    features: [
      { id: "p1", kind: "plate", w: 116, d: 80, t: 4 },
      { id: "g1", kind: "grid", face: { p: [0, 0, 4], n: up, rel: [0.5, 0.5, 1] }, pitch: 12, dia: 3.4, margin: 12, kit: "M3" },
    ],
  },
  dense: {
    name: "231 holes",
    features: [
      { id: "p1", kind: "plate", w: 220, d: 120, t: 4 },
      { id: "g1", kind: "grid", face: { p: [0, 0, 4], n: up, rel: [0.5, 0.5, 1] }, pitch: 10, dia: 4.2, margin: 10, kit: "M4" },
    ],
  },
  machined: {
    name: "Machined",
    features: [
      { id: "p1", kind: "plate", w: 80, d: 50, t: 8 },
      { id: "k1", kind: "pocket", at: { p: [-14, 0, 8], n: up }, w: 30, h: 26, r: 4, ang: 0, depth: 4 },
      { id: "s1", kind: "slot", at: { p: [24, 0, 8], n: up }, len: 28, wid: 6, ang: 90 },
      { id: "c1", kind: "chamfer", sel: { mode: "class", cls: "vertical" }, d: 3 },
    ],
  },
};

interface Demo {
  ready: boolean;
  part: string;
  geometry: PartGeometry | null;
  result: BuildResult | null;
  errors: string[];
  load(name: string): Promise<BuildResult | null>;
  kernel: KernelCore | null;
  frames: number;
  /** For tests that need a second viewport, e.g. one created before its element has a size. */
  createViewport: typeof createViewport;
}

declare global {
  interface Window {
    vp: ViewportApi;
    demo: Demo;
  }
}

const $ = (id: string) => document.getElementById(id) as HTMLElement;
const status = $("status");
const readout = $("readout");

const vp = createViewport($("viewport"), { snap: 1 });
window.vp = vp;

const demo: Demo = {
  ready: false,
  part: "",
  geometry: null,
  result: null,
  errors: [],
  kernel: null,
  frames: 0,
  createViewport,
  async load(name: string) {
    const spec = PARTS[name];
    if (!spec || !demo.kernel) return null;
    let result: BuildResult;
    try {
      result = await demo.kernel.build(spec.features);
    } catch (e) {
      const message = `${name}: kernel.build threw: ${e instanceof Error ? e.message : String(e)}`;
      demo.errors.push(message);
      status.textContent = message;
      return null;
    }
    for (const step of result.steps) if (!step.ok) demo.errors.push(`${name}: step ${step.id} failed: ${step.error ?? "unknown"}`);
    demo.part = name;
    demo.result = result;
    demo.geometry = result.geometry;
    vp.setGeometry(result.geometry);
    const g = result.geometry;
    const failed = result.steps.filter((s) => !s.ok);
    status.textContent = g
      ? `${spec.name}: ${g.faces.length} faces, ${g.edges.length} edges, ${g.triangles.length / 3} triangles, ${Math.round(result.ms)} ms${failed.length ? `, ${failed.length} step failed` : ""}`
      : `${spec.name}: nothing built`;
    return result;
  },
};
window.demo = demo;

// Frames actually presented, for the performance check in the e2e test.
const countFrame = () => {
  demo.frames += 1;
  requestAnimationFrame(countFrame);
};
requestAnimationFrame(countFrame);

function button(parent: string, label: string, onClick: () => void, id?: string): void {
  const b = document.createElement("button");
  b.type = "button";
  b.textContent = label;
  if (id) b.dataset.id = id;
  b.addEventListener("click", onClick);
  $(parent).appendChild(b);
}

const effect = (e: UiEffect) => () => vp.applyEffect(e);

for (const [key, spec] of Object.entries(PARTS)) button("parts", spec.name, () => void demo.load(key), `part-${key}`);
button("parts", "Empty", () => {
  demo.geometry = null;
  demo.part = "";
  vp.setGeometry(null);
  status.textContent = "No part";
}, "part-empty");

for (const view of ["iso", "top", "bottom", "front", "back", "left", "right", "flip", "fit"] as ViewName[]) {
  button("views", view, effect({ ui: "view", view }), `view-${view}`);
}

button("display", "shaded", effect({ ui: "display", mode: "shaded", on: true }));
button("display", "wireframe", effect({ ui: "display", mode: "wireframe", on: true }));
button("display", "x-ray", effect({ ui: "display", mode: "xray", on: true }));
button("display", "dimensions", effect({ ui: "display", mode: "dimensions" }));
button("display", "grid", effect({ ui: "display", mode: "grid" }));
for (const snap of [0, 0.5, 1, 5]) button("display", `snap ${snap}`, () => vp.setOptions({ snap }));
// What the app shell covers: nothing, its command bar, the command bar plus an open sheet.
button("display", "pad off", () => vp.setOptions({ padding: { top: 0, right: 0, bottom: 0, left: 0 } }));
button("display", "pad bar", () => vp.setOptions({ padding: { top: 52, right: 0, bottom: 190, left: 0 } }));
button("display", "pad sheet", () => vp.setOptions({ padding: { top: 52, right: 340, bottom: 190, left: 0 } }));

for (const axis of ["x", "y", "z"] as const) button("section", `cut ${axis}`, effect({ ui: "section", on: true, axis }));
button("section", "off", effect({ ui: "section", on: false, axis: "x" }));

button("effects", "zoom in", effect({ ui: "zoom", dir: "in" }));
button("effects", "zoom out", effect({ ui: "zoom", dir: "out" }));
button("effects", "spin", effect({ ui: "spin", on: true }));
button("effects", "stop", effect({ ui: "spin", on: false }));
button("effects", "flash", () => {
  const g = demo.geometry;
  if (g) vp.flashAt([(g.min[0] + g.max[0]) / 2, (g.min[1] + g.max[1]) / 2, g.max[2]], "Here");
});
button("effects", "thinnest wall", async () => {
  const spec = PARTS[demo.part];
  if (!spec || !demo.kernel) return;
  const wall = await demo.kernel.wall(spec.features);
  if (wall) vp.applyEffect({ ui: "mark", at: wall.at, from: wall.from, to: wall.to, label: `Thinnest wall ${wall.min.toFixed(2)} mm` });
});
button("effects", "select corners", () => {
  const g = demo.geometry;
  if (!g) return;
  // Every upright straight edge: the demo checks the selection drawing, not the engine's edge classes.
  const edges = g.edges.map((e, i) => (!e.seam && e.type === "line" && Math.abs(e.dir[2]) > 0.99 ? i : -1)).filter((i) => i >= 0);
  vp.applyEffect({ ui: "selectEdges", edges });
});
button("effects", "clear selection", effect({ ui: "clearSelection" }));
button("effects", "snapshot", () => {
  const url = vp.snapshot();
  const img = new Image();
  img.src = url;
  img.style.cssText = "width:100%;margin-top:10px;border:1px solid var(--line);border-radius:8px;display:block";
  img.id = "snapshot";
  document.getElementById("snapshot")?.remove();
  readout.after(img);
});

let lastHover = "";
let lastSelection = "faces 0   edges 0";
const show = () => {
  readout.textContent = `${lastHover || "nothing under the cursor"}\n\n${lastSelection}`;
};
vp.onHover((h) => {
  if (!h.pick) lastHover = "";
  else {
    const [x, y, z] = h.pick.point;
    const index = h.pick.kind === "face" ? h.pick.face : h.pick.edge;
    lastHover = `${h.label}\n${h.pick.kind} #${index}\n${x.toFixed(2)}  ${y.toFixed(2)}  ${z.toFixed(2)}`;
  }
  show();
});
vp.onSelection((s) => {
  lastSelection = `faces ${s.faces.length}   edges ${s.edges.length}`;
  show();
});
show();

async function start(): Promise<void> {
  try {
    await initOC(wasmUrl);
    demo.kernel = new KernelCore();
    const wanted = new URLSearchParams(location.search).get("part") ?? "plate";
    await demo.load(PARTS[wanted] ? wanted : "plate");
  } catch (e) {
    const message = `Kernel failed to start: ${e instanceof Error ? e.message : String(e)}`;
    demo.errors.push(message);
    status.textContent = message;
  }
  demo.ready = true;
}

void start();
