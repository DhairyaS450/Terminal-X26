// End-to-end check of the 3D viewport against the standalone demo page.
//
//   node tests/viewport.e2e.mjs
//
// Starts its own Vite server on port 5283, drives the system Chrome through
// playwright-core, asserts what the viewport reports for real mouse input,
// and saves screenshots to tests/out/viewport/.
//
//   VIEWPORT_DEMO_URL=http://localhost:5283/dev/viewport-demo.html   use a server that is already running

import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT = 5283;
const DEMO = process.env.VIEWPORT_DEMO_URL ?? `http://localhost:${PORT}/dev/viewport-demo.html`;
const OUT = path.join(ROOT, "tests", "out", "viewport");
mkdirSync(OUT, { recursive: true });

/**
 * Vite in this process, with its own dependency cache, so it can run next to
 * a dev server someone already has open on the project.
 */
async function startVite() {
  if (process.env.VIEWPORT_DEMO_URL) return null;
  const { createServer } = await import("vite");
  const skip = (msg) => /proxy error|ECONNREFUSED|ws proxy/i.test(String(msg));
  const print = (msg) => {
    if (!skip(msg)) console.error(msg);
  };
  const server = await createServer({
    root: ROOT,
    configFile: path.join(ROOT, "vite.config.ts"),
    cacheDir: path.join(ROOT, "node_modules", ".vite-viewport-e2e"),
    logLevel: "error",
    customLogger: { info() {}, warn: print, warnOnce: print, error: print, clearScreen() {}, hasErrorLogged: () => false, hasWarned: false },
    server: { port: PORT, strictPort: true, host: "localhost", open: false, hmr: false, watch: null },
  });
  await server.listen();
  return server;
}

const vite = await startVite();

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? "  ok  " : " FAIL "} ${name}${detail ? `  (${detail})` : ""}`);
};
const near = (a, b, tol = 1e-3) => Math.abs(a - b) <= tol;
const nearVec = (a, b, tol = 1e-3) => Array.isArray(a) && a.length === b.length && a.every((x, i) => near(x, b[i], tol));

const browser = await chromium.launch({
  channel: "chrome",
  headless: true,
  args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"],
});
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
const consoleErrors = [];
page.on("console", (m) => {
  if (m.type() === "error") consoleErrors.push(m.text());
});
page.on("pageerror", (e) => consoleErrors.push(`pageerror: ${e.message}`));

await page.goto(DEMO);
await page.waitForFunction(() => window.demo?.ready === true, null, { timeout: 90000 });

// The viewport's top-left corner on the page; mouse positions are relative to it.
const box = await page.evaluate(() => {
  const r = document.getElementById("viewport").getBoundingClientRect();
  return { x: r.left, y: r.top, width: r.width, height: r.height };
});
const clip = { x: box.x, y: box.y, width: box.width, height: box.height };
const shot = (name) => page.screenshot({ path: path.join(OUT, `${name}.png`), clip });
const frames = (n = 2) =>
  page.evaluate((count) => new Promise((resolve) => {
    const step = (left) => (left <= 0 ? resolve(true) : requestAnimationFrame(() => step(left - 1)));
    step(count);
  }), n);
const settle = async () => {
  await frames(2);
  await page.waitForFunction(() => window.vp.debug.settled(), null, { timeout: 15000 });
  await frames(2);
};
const project = (p) => page.evaluate((pt) => window.vp.debug.project(pt), p);
const pointer = (ms = 0) => page.evaluate((w) => window.vp.getPointer(w), ms);
const selection = () => page.evaluate(() => window.vp.getSelection());
const effect = (e) => page.evaluate((fx) => window.vp.applyEffect(fx), e);
const camera = () => page.evaluate(() => window.vp.debug.camera());
const moveTo = async (p3) => {
  const s = await project(p3);
  await page.mouse.move(box.x + s.x, box.y + s.y, { steps: 4 });
  await frames(3);
  return s;
};
const clickAt = async (p3, modifiers = []) => {
  const s = await project(p3);
  for (const m of modifiers) await page.keyboard.down(m);
  await page.mouse.click(box.x + s.x, box.y + s.y);
  for (const m of modifiers) await page.keyboard.up(m);
  await frames(3);
};
const park = async () => {
  // A spot with nothing under it: the top-left corner of the view.
  await page.mouse.move(box.x + 24, box.y + 24, { steps: 3 });
  await frames(3);
};
const loadPart = async (name) => {
  await page.evaluate((n) => window.demo.load(n), name);
  await settle();
};
// Index of the first edge / face matching a predicate written as a function body over (e, g) or (f, g).
const findEdge = (body) => page.evaluate((src) => {
  const g = window.demo.geometry;
  const test = new Function("e", "g", `return (${src});`);
  return g.edges.findIndex((e) => !e.seam && test(e, g));
}, body);
const findFace = (body) => page.evaluate((src) => {
  const g = window.demo.geometry;
  const test = new Function("f", "g", `return (${src});`);
  return g.faces.findIndex((f) => test(f, g));
}, body);

await page.evaluate(() => {
  window.__hover = null;
  window.__hoverCount = 0;
  window.__selectionEvents = [];
  window.vp.onHover((h) => {
    window.__hover = h;
    window.__hoverCount += 1;
  });
  window.vp.onSelection((s) => window.__selectionEvents.push(s));
});
const lastHover = () => page.evaluate(() => window.__hover);
const chipText = () => page.evaluate(() => {
  const chip = document.querySelector(".spv-chip");
  return chip && chip.classList.contains("spv-on") ? chip.textContent : "";
});

// ----------------------------------------------------------------- startup
const kernelErrors = await page.evaluate(() => window.demo.errors);
check("kernel built the plate without errors", kernelErrors.length === 0, kernelErrors.join(" | "));
check("geometry is on screen", await page.evaluate(() => window.demo.geometry !== null && document.querySelector(".spv-canvas") !== null));
await settle();
check("viewport has the size of its container", await page.evaluate(() => {
  const c = document.querySelector(".spv-canvas");
  const host = document.getElementById("viewport");
  return c.clientWidth === host.clientWidth && c.clientHeight === host.clientHeight && c.width === host.clientWidth * Math.min(2, devicePixelRatio);
}));
check("pointer is empty before the mouse arrives", (await pointer()).hover === null);
await park();
await shot("iso");

// -------------------------------------------------------------- face hover
const top = await findFace("f.type === 'plane' && f.n[2] > 0.99");
await moveTo([10, 6.3, 3]);
let p = await pointer();
check("hovering the top face reports that face", p.hover?.kind === "face" && p.hover.face === top, JSON.stringify(p.hover));
check("the face point is snapped to the 1 mm grid", nearVec(p.hover?.point, [10, 6, 3]), JSON.stringify(p.hover?.point));
let h = await lastHover();
check("onHover carries the same pick and plain words", h?.label === "top face" && nearVec(h.pick?.point, [10, 6, 3]), JSON.stringify(h));
check("the chip shows the words and the snapped coordinates", (await chipText()) === "top faceX 10.0  Y 6.0", await chipText());
await shot("hover-face");

await moveTo([0.5, 9.6, 3]);
p = await pointer();
check("the point snaps onto the face's centre line", nearVec(p.hover?.point, [0, 10, 3]), JSON.stringify(p.hover?.point));
await shot("snap-centre-line");
await moveTo([0.4, -0.5, 3]);
p = await pointer();
check("the point snaps to the middle of the face", nearVec(p.hover?.point, [0, 0, 3]), JSON.stringify(p.hover?.point));

await page.evaluate(() => window.vp.setOptions({ snap: 0 }));
await moveTo([37.62, 5.23, 3]);
p = await pointer();
check("with the grid off, the point still lines up with an existing hole", near(p.hover?.point?.[0], 38) && near(p.hover?.point?.[1], 5.23, 0.2), JSON.stringify(p.hover?.point));
await shot("snap-hole-alignment");
await moveTo([20.37, 11.41, 3]);
p = await pointer();
check("snap 0 leaves the point free", near(p.hover?.point?.[0], 20.37, 0.15) && near(p.hover?.point?.[1], 11.41, 0.15) && !near(p.hover?.point?.[0], 20, 0.01), JSON.stringify(p.hover?.point));
await page.evaluate(() => window.vp.setOptions({ snap: 1 }));
check("options round-trip", await page.evaluate(() => window.vp.getOptions().snap === 1 && window.vp.getOptions().display === "shaded"));

// -------------------------------------------------------------- edge hover
const frontTop = await findEdge("e.type === 'line' && Math.abs(e.dir[0]) > 0.99 && Math.abs(e.mid[1] + 32) < 1e-3 && Math.abs(e.mid[2] - 3) < 1e-3");
check("found the front top edge in the geometry", frontTop >= 0);
await moveTo([12.3, -32, 3]);
p = await pointer();
check("hovering an edge reports that edge", p.hover?.kind === "edge" && p.hover.edge === frontTop, JSON.stringify(p.hover));
check("the edge point is snapped along the edge", nearVec(p.hover?.point, [12, -32, 3]), JSON.stringify(p.hover?.point));
h = await lastHover();
check("a straight edge is described with its length", h?.label === "top edge, 84 long", h?.label);
await shot("hover-edge");

await moveTo([0.3, -32, 3]);
p = await pointer();
check("an edge point snaps to the middle of the edge", nearVec(p.hover?.point, [0, -32, 3]), JSON.stringify(p.hover?.point));

const rim = await findEdge("e.type === 'circle' && e.closed && e.center && Math.abs(e.center[0] - 38) < 1e-3 && Math.abs(e.center[1] - 22) < 1e-3 && Math.abs(e.center[2] - 3) < 1e-3");
await moveTo([38, 22 - 2.25, 3]);
p = await pointer();
h = await lastHover();
check("a hole rim is a circular edge with its diameter", p.hover?.kind === "edge" && p.hover.edge === rim && h?.label === "circular edge Ø4.5", `${JSON.stringify(p.hover)} ${h?.label}`);

const corner = await findEdge("e.type === 'line' && Math.abs(e.dir[2]) > 0.99 && Math.abs(e.mid[0] - 48) < 1e-3 && Math.abs(e.mid[1] + 26) < 1e-3");
await moveTo([48, -26, 1.5]);
p = await pointer();
h = await lastHover();
check("a vertical edge is found and named", p.hover?.kind === "edge" && p.hover.edge === corner && h?.label === "vertical edge, 3 long", `${JSON.stringify(p.hover)} ${h?.label}`);

const hiddenBack = await findEdge("e.type === 'line' && Math.abs(e.dir[0]) > 0.99 && Math.abs(e.mid[1] - 32) < 1e-3 && Math.abs(e.mid[2]) < 1e-3");
await moveTo([5, 32, 0]);
p = await pointer();
check("an edge hidden behind the solid is not picked", hiddenBack >= 0 && !(p.hover?.kind === "edge" && p.hover.edge === hiddenBack), JSON.stringify(p.hover));

const seamPicked = await page.evaluate(() => {
  // Sweep the whole view: whatever is picked, it must never be a seam.
  const g = window.demo.geometry;
  const host = document.getElementById("viewport");
  let seams = 0;
  let edges = 0;
  let faces = 0;
  for (let y = 10; y < host.clientHeight; y += 9) {
    for (let x = 10; x < host.clientWidth; x += 9) {
      const hit = window.vp.debug.pickAt(x, y);
      if (!hit) continue;
      if (hit.pick.kind === "edge") {
        edges += 1;
        if (g.edges[hit.pick.edge].seam) seams += 1;
      } else faces += 1;
    }
  }
  return { seams, edges, faces };
});
check("a sweep of the view picks faces and edges but never a seam", seamPicked.seams === 0 && seamPicked.edges > 50 && seamPicked.faces > 500, JSON.stringify(seamPicked));

// ---------------------------------------------------------------- hole wall
// Wheel in on a hole: the zoom follows the cursor, and the wall becomes big enough to point at.
const beforeZoom = await camera();
const holeScreen = await moveTo([38, -22, 3]);
await page.mouse.wheel(0, -900);
await settle();
const afterZoom = await camera();
const holeAfter = await project([38, -22, 3]);
check("the wheel zooms in", afterZoom.distance < beforeZoom.distance * 0.75, `${beforeZoom.distance.toFixed(1)} -> ${afterZoom.distance.toFixed(1)}`);
check("the wheel zooms toward the cursor", Math.hypot(holeAfter.x - holeScreen.x, holeAfter.y - holeScreen.y) < 12, `${Math.hypot(holeAfter.x - holeScreen.x, holeAfter.y - holeScreen.y).toFixed(1)} px drift`);
// The far wall of the hole, seen from the camera's side, halfway down.
const camDir = [afterZoom.position[0] - 38, afterZoom.position[1] + 22];
const camLen = Math.hypot(camDir[0], camDir[1]);
await moveTo([38 - (camDir[0] / camLen) * 2.25, -22 - (camDir[1] / camLen) * 2.25, 2.1]);
p = await pointer();
h = await lastHover();
check("the inside of a hole is a hole wall with its diameter", p.hover?.kind === "face" && h?.label === "hole wall Ø4.5", `${JSON.stringify(p.hover)} ${h?.label}`);
await shot("hover-hole-wall");
await effect({ ui: "view", view: "iso" });
await settle();

// ---------------------------------------------------------------- selection
await page.evaluate(() => (window.__selectionEvents.length = 0));
await clickAt([12.3, -32, 3]);
let s = await selection();
check("a click selects the edge under the cursor", s.edges.length === 1 && s.edges[0] === frontTop && s.faces.length === 0, JSON.stringify(s));
check("onSelection fired with the same selection", await page.evaluate((e) => window.__selectionEvents.length === 1 && window.__selectionEvents[0].edges[0] === e, frontTop));
check("getPointer carries the selection", (await pointer()).selection.edges[0] === frontTop);
await clickAt([12.3, -32, 3]);
s = await selection();
check("a second click toggles it off", s.edges.length === 0, JSON.stringify(s));
await clickAt([12.3, -32, 3]);
await clickAt([48, -26, 1.5]);
s = await selection();
check("clicking another edge adds it", s.edges.length === 2 && s.edges.includes(frontTop) && s.edges.includes(corner), JSON.stringify(s));
await clickAt([12.3, -32, 3], ["Shift"]);
s = await selection();
check("shift-click never removes", s.edges.length === 2, JSON.stringify(s));
await clickAt([-20, 8, 3], ["Control"]);
s = await selection();
check("ctrl-click adds a face to the selection", s.faces.length === 1 && s.faces[0] === top && s.edges.length === 2, JSON.stringify(s));
await moveTo([-20, 8, 3]);
await shot("selected-face-and-edges");
await page.mouse.click(box.x + 24, box.y + 24);
await frames(3);
s = await selection();
check("a click on empty space clears the selection", s.faces.length === 0 && s.edges.length === 0, JSON.stringify(s));

await page.click("button:text-is('select corners')");
await park();
s = await selection();
check("selectEdges selects the eight corner edges", s.edges.length === 8, JSON.stringify(s));
await shot("selected-edges");
await page.keyboard.press("Escape");
await frames(3);
s = await selection();
check("Escape clears the selection", s.edges.length === 0 && s.faces.length === 0, JSON.stringify(s));
await page.evaluate((e) => window.vp.setSelection({ faces: [], edges: [e, e, 99999] }), frontTop);
s = await selection();
check("setSelection drops duplicates and indices that do not exist", s.edges.length === 1 && s.edges[0] === frontTop, JSON.stringify(s));
await effect({ ui: "clearSelection" });
check("clearSelection effect", (await selection()).edges.length === 0);

// -------------------------------------------------------------------- dwell
await moveTo([-22.2, 9.8, 3]);
await page.waitForTimeout(650);
await page.mouse.move(box.x + 24, box.y + 24, { steps: 6 });
await frames(3);
p = await pointer(1500);
check("getPointer(window) returns where the cursor rested, not where it drifted", p.hover?.kind === "face" && p.hover.face === top && nearVec(p.hover.point, [-22, 10, 3]), JSON.stringify(p.hover));
check("getPointer(0) is the present: nothing", (await pointer(0)).hover === null);
await page.waitForTimeout(500);
check("a short window that only saw empty space is null", (await pointer(250)).hover === null);

// The app may hand the viewport the same solid again (or an identical rebuild)
// between the pointing and the asking; the memory has to survive that.
await moveTo([14.2, -9.7, 3]);
await page.waitForTimeout(450);
await park();
await page.evaluate(() => window.vp.setGeometry(window.demo.geometry));
p = await pointer(3000);
check("setting the same geometry again keeps the pointer memory", p.hover?.kind === "face" && nearVec(p.hover.point, [14, -10, 3]), JSON.stringify(p.hover));
const camSame = await camera();
await page.evaluate(() => {
  window.demo.geometry = structuredClone(window.demo.geometry);
  window.vp.setGeometry(window.demo.geometry);
});
await frames(3);
p = await pointer(3000);
check("an identical rebuild keeps the pointer memory too", p.hover?.kind === "face" && p.hover.face === top && nearVec(p.hover.point, [14, -10, 3]), JSON.stringify(p.hover));
check("and does not move the camera", nearVec((await camera()).position, camSame.position, 1e-9));

// -------------------------------------------------------------------- views
const expectDir = {
  top: [0, 0, 1], bottom: [0, 0, -1], front: [0, -1, 0], back: [0, 1, 0], left: [-1, 0, 0], right: [1, 0, 0],
};
const inView = () => page.evaluate(() => {
  const g = window.demo.geometry;
  const host = document.getElementById("viewport");
  let ok = true;
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const x of [g.min[0], g.max[0]]) for (const y of [g.min[1], g.max[1]]) for (const z of [g.min[2], g.max[2]]) {
    const s = window.vp.debug.project([x, y, z]);
    if (!s.visible || s.x < 0 || s.y < 0 || s.x > host.clientWidth || s.y > host.clientHeight) ok = false;
    minX = Math.min(minX, s.x); maxX = Math.max(maxX, s.x); minY = Math.min(minY, s.y); maxY = Math.max(maxY, s.y);
  }
  return { ok, fill: Math.max((maxX - minX) / host.clientWidth, (maxY - minY) / host.clientHeight) };
});
for (const [view, dir] of Object.entries(expectDir)) {
  await effect({ ui: "view", view });
  await settle();
  const c = await camera();
  const d = c.position.map((x, i) => (x - c.target[i]) / c.distance);
  const framed = await inView();
  check(`view ${view} looks from the right side and frames the part`, nearVec(d, dir, 0.01) && framed.ok && framed.fill > 0.5, `${d.map((x) => x.toFixed(3))} fill ${framed.fill.toFixed(2)}`);
  if (view === "top" || view === "front") await shot(view);
}
await effect({ ui: "view", view: "top" });
await settle();
const upOnScreen = await page.evaluate(() => {
  const a = window.vp.debug.project([0, 0, 3]);
  const b = window.vp.debug.project([0, 20, 3]);
  const c = window.vp.debug.project([20, 0, 3]);
  return { yUp: b.y < a.y - 10 && Math.abs(b.x - a.x) < 2, xRight: c.x > a.x + 10 && Math.abs(c.y - a.y) < 2 };
});
check("the top view has X to the right and Y up", upOnScreen.yUp && upOnScreen.xRight, JSON.stringify(upOnScreen));

await effect({ ui: "view", view: "iso" });
await settle();
const iso = await camera();
await effect({ ui: "view", view: "flip" });
await page.waitForTimeout(140);
const midFlip = await camera();
await settle();
const flipped = await camera();
const isoDir = iso.position.map((x, i) => (x - iso.target[i]) / iso.distance);
const flipDir = flipped.position.map((x, i) => (x - flipped.target[i]) / flipped.distance);
check("flip shows the other side", nearVec(flipDir, isoDir.map((x) => -x), 0.01), flipDir.map((x) => x.toFixed(3)).join(","));
check("camera moves are tweened, not jumps", !nearVec(midFlip.position, iso.position, 0.5) && !nearVec(midFlip.position, flipped.position, 0.5));
await park();
await shot("flip");
// From a side view or straight down, flipping lands on a three-quarter view of the underside, not a sliver.
for (const from of ["front", "top"]) {
  await effect({ ui: "view", view: from });
  await settle();
  await effect({ ui: "view", view: "flip" });
  await settle();
  const cam = await camera();
  const dirZ = (cam.position[2] - cam.target[2]) / cam.distance;
  check(`flip from the ${from} view ends below the part, three-quarter on`, dirZ < -0.4 && dirZ > -0.8, dirZ.toFixed(3));
}
await effect({ ui: "view", view: "iso" });
await settle();

const z0 = (await camera()).distance;
await effect({ ui: "zoom", dir: "in" });
await settle();
const z1 = (await camera()).distance;
await effect({ ui: "zoom", dir: "out" });
await settle();
const z2 = (await camera()).distance;
check("zoom in and out move the camera by about 1.5x", near(z0 / z1, 1.5, 0.02) && near(z2 / z1, 1.5, 0.02), `${z0.toFixed(1)} ${z1.toFixed(1)} ${z2.toFixed(1)}`);
await effect({ ui: "view", view: "fit" });
await settle();
check("fit frames the part again", (await inView()).ok);

// ------------------------------------------------------------------ padding
// Where the part's outline is drawn, and the free area it should sit in.
const outline = () => page.evaluate(() => {
  const g = window.demo.geometry;
  const host = document.getElementById("viewport");
  const p = window.vp.getOptions().padding;
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (const x of [g.min[0], g.max[0]]) for (const y of [g.min[1], g.max[1]]) for (const z of [g.min[2], g.max[2]]) {
    const s = window.vp.debug.project([x, y, z]);
    x0 = Math.min(x0, s.x); x1 = Math.max(x1, s.x); y0 = Math.min(y0, s.y); y1 = Math.max(y1, s.y);
  }
  const free = { x0: p.left, y0: p.top, x1: host.clientWidth - p.right, y1: host.clientHeight - p.bottom };
  return {
    box: { x0, y0, x1, y1 },
    free,
    inside: x0 >= free.x0 && y0 >= free.y0 && x1 <= free.x1 && y1 <= free.y1,
    // How far the middle of the outline is from the middle of the free area.
    off: Math.hypot((x0 + x1) / 2 - (free.x0 + free.x1) / 2, (y0 + y1) / 2 - (free.y0 + free.y1) / 2),
    // The smallest gap between the outline and the border of the free area.
    gap: Math.min(x0 - free.x0, y0 - free.y0, free.x1 - x1, free.y1 - y1),
    fill: Math.max((x1 - x0) / (free.x1 - free.x0), (y1 - y0) / (free.y1 - free.y0)),
  };
});
const brief = (o) => `box ${[o.box.x0, o.box.y0, o.box.x1, o.box.y1].map((v) => v.toFixed(0))} free ${[o.free.x0, o.free.y0, o.free.x1, o.free.y1]} off ${o.off.toFixed(1)} gap ${o.gap.toFixed(1)}`;

check("with no padding the framed part is centred in the view", (await outline()).off < 3, brief(await outline()));
const PAD = { top: 60, right: 340, bottom: 170, left: 0 };
const plain = await outline();
await page.evaluate((p) => window.vp.setOptions({ padding: p }), PAD);
await page.waitForTimeout(150);
const gliding = await outline();
await settle();
let padded = await outline();
check("padding round-trips through the options", JSON.stringify(await page.evaluate(() => window.vp.getOptions().padding)) === JSON.stringify(PAD));
check("a framed part moves into the area the padding leaves free", padded.inside && padded.off < 3 && padded.gap >= 40, brief(padded));
check("and still fills that area", padded.fill > 0.6, padded.fill.toFixed(2));
check(
  "the reframe is a glide, not a jump",
  gliding.box.x1 < plain.box.x1 - 4 && gliding.box.x1 > padded.box.x1 + 4,
  `${plain.box.x1.toFixed(0)} -> ${gliding.box.x1.toFixed(0)} -> ${padded.box.x1.toFixed(0)}`,
);
await park();
await shot("padding");
await moveTo([10, 6.3, 3]);
p = await pointer();
check("picking still lines up under padding", p.hover?.kind === "face" && p.hover.face === top && nearVec(p.hover.point, [10, 6, 3]), JSON.stringify(p.hover));
for (const view of ["top", "front", "iso"]) {
  await effect({ ui: "view", view });
  await settle();
  padded = await outline();
  check(`view ${view} frames the part inside the free area`, padded.inside && padded.off < 3, brief(padded));
}
// The wheel still zooms toward the cursor when the optical centre is off the middle of the element.
const padHole = await moveTo([38, -22, 3]);
await page.mouse.wheel(0, -900);
await settle();
const padHoleAfter = await project([38, -22, 3]);
check("under padding the wheel still zooms toward the cursor", Math.hypot(padHoleAfter.x - padHole.x, padHoleAfter.y - padHole.y) < 12, `${Math.hypot(padHoleAfter.x - padHole.x, padHoleAfter.y - padHole.y).toFixed(1)} px drift`);
// A view the person zoomed themselves keeps its zoom when the padding changes; only the centre moves.
const zoomed = await camera();
const zoomedAt = await project(zoomed.target);
await page.evaluate(() => window.vp.setOptions({ padding: { top: 60, right: 0, bottom: 170, left: 0 } }));
await settle();
const rezoomed = await camera();
const rezoomedAt = await project(rezoomed.target);
check("a view the person zoomed keeps its zoom when the padding changes", near(rezoomed.distance, zoomed.distance, 1e-6) && nearVec(rezoomed.target, zoomed.target, 1e-6), `${zoomed.distance.toFixed(2)} -> ${rezoomed.distance.toFixed(2)}`);
check("and its centre moves to the middle of the new free area", near(rezoomedAt.x - zoomedAt.x, 170, 1.5) && near(rezoomedAt.y, zoomedAt.y, 1.5), `${zoomedAt.x.toFixed(1)},${zoomedAt.y.toFixed(1)} -> ${rezoomedAt.x.toFixed(1)},${rezoomedAt.y.toFixed(1)}`);
await effect({ ui: "view", view: "iso" });
await settle();
// A container that shrinks reframes what was framed, padding and all.
await page.setViewportSize({ width: 1100, height: 700 });
await frames(4);
await settle();
padded = await outline();
check("a framed part is reframed when the container shrinks", padded.inside && padded.off < 3 && padded.gap >= 30, brief(padded));
await page.setViewportSize({ width: 1440, height: 900 });
await frames(4);
await settle();
padded = await outline();
check("and again when it grows back", padded.inside && padded.off < 3 && padded.fill > 0.6, brief(padded));
await page.evaluate(() => window.vp.setOptions({ padding: { top: 0, right: 0, bottom: 0, left: 0 } }));
await settle();
check("clearing the padding brings the part back to the middle", (await outline()).off < 3 && near((await outline()).box.x1, plain.box.x1, 2), brief(await outline()));

// ------------------------------------------------------------------ display
await effect({ ui: "display", mode: "wireframe", on: true });
await settle();
check("wireframe mode is set", await page.evaluate(() => window.vp.getOptions().display === "wireframe"));
await shot("wireframe");
await effect({ ui: "display", mode: "xray", on: true });
await settle();
check("x-ray mode is set", await page.evaluate(() => window.vp.getOptions().display === "xray"));
await moveTo([10, 6.3, 3]);
check("picking still works in x-ray", (await pointer()).hover?.kind === "face");
await park();
await shot("xray");
await effect({ ui: "display", mode: "xray", on: false });
check("turning a mode off returns to shaded", await page.evaluate(() => window.vp.getOptions().display === "shaded"));

const dimTexts = () => page.evaluate(() => [...document.querySelectorAll(".spv-dim")].filter((d) => d.style.display === "block").map((d) => d.textContent).sort());
await effect({ ui: "display", mode: "dimensions", on: true });
await settle();
check("dimension labels show length, width and thickness", JSON.stringify(await dimTexts()) === JSON.stringify(["3", "64", "96"]), JSON.stringify(await dimTexts()));
check("dimension labels sit inside the view", await page.evaluate(() => {
  const host = document.getElementById("viewport").getBoundingClientRect();
  return [...document.querySelectorAll(".spv-dim")].filter((d) => d.style.display === "block").every((d) => {
    const r = d.getBoundingClientRect();
    return r.left >= host.left && r.right <= host.right && r.top >= host.top && r.bottom <= host.bottom;
  });
}));
await shot("dimensions");
await effect({ ui: "view", view: "front" });
await settle();
await shot("dimensions-front");
await effect({ ui: "view", view: "top" });
await settle();
check("the thickness is hidden when seen end-on", JSON.stringify(await dimTexts()) === JSON.stringify(["64", "96"]), JSON.stringify(await dimTexts()));
await shot("dimensions-top");
await effect({ ui: "view", view: "iso" });
await settle();
await effect({ ui: "display", mode: "dimensions" });
check("dimensions toggle off", (await dimTexts()).length === 0 && (await page.evaluate(() => window.vp.getOptions().dimensions === false)));
await effect({ ui: "display", mode: "grid", on: false });
await settle();
check("grid can be turned off", await page.evaluate(() => window.vp.getOptions().grid === false));
await shot("grid-off");
await effect({ ui: "display", mode: "grid" });
check("grid toggles back on", await page.evaluate(() => window.vp.getOptions().grid === true));

// ------------------------------------------------------------------ section
await effect({ ui: "section", on: true, axis: "x" });
await settle();
await moveTo([30, 0, 3]);
p = await pointer();
check("the half that was cut away cannot be picked", p.hover === null, JSON.stringify(p.hover));
await moveTo([0, 5, 1.5]);
p = await pointer();
check("the cut face itself is not a face of the part", p.hover === null, JSON.stringify(p.hover));
await moveTo([-30.2, 4.1, 3]);
p = await pointer();
check("the remaining half picks as usual", p.hover?.kind === "face" && p.hover.face === top && nearVec(p.hover.point, [-30, 4, 3]), JSON.stringify(p.hover));
await park();
await shot("section");
await effect({ ui: "section", on: true, axis: "y" });
await settle();
await shot("section-y");
await effect({ ui: "section", on: false, axis: "x" });
await settle();
await moveTo([30, 0, 3]);
check("turning the section off brings the part back", (await pointer()).hover?.kind === "face");
await park();

// --------------------------------------------------------------------- spin
await effect({ ui: "spin", on: true });
const spin0 = await camera();
await page.waitForTimeout(700);
const spin1 = await camera();
await effect({ ui: "spin", on: false });
await settle();
const spin2 = await camera();
await page.waitForTimeout(300);
const spin3 = await camera();
const az = (c) => Math.atan2(c.position[1] - c.target[1], c.position[0] - c.target[0]);
check("spin turns the view around Z at a gentle rate", Math.abs(az(spin1) - az(spin0)) > 0.03 && Math.abs(az(spin1) - az(spin0)) < 0.4 && near(spin1.position[2], spin0.position[2], 0.01), `${(az(spin1) - az(spin0)).toFixed(3)} rad in 0.7 s`);
check("spin stops when turned off", near(az(spin3), az(spin2), 1e-4));
await effect({ ui: "spin", on: true });
await page.waitForTimeout(200);
const g0 = await project([0, 0, 3]);
await page.mouse.move(box.x + g0.x + 200, box.y + g0.y + 150);
await page.mouse.down();
await page.mouse.move(box.x + g0.x + 230, box.y + g0.y + 160, { steps: 4 });
await page.mouse.up();
await settle();
const grab1 = await camera();
await page.waitForTimeout(300);
const grab2 = await camera();
check("grabbing the view stops the spin", near(az(grab2), az(grab1), 1e-4));
check("a drag orbits and does not select", (await selection()).faces.length === 0 && (await selection()).edges.length === 0);
// Right-drag pans: the target moves, the viewing direction does not.
const pan0 = await camera();
await page.mouse.move(box.x + 600, box.y + 450);
await page.mouse.down({ button: "right" });
await page.mouse.move(box.x + 660, box.y + 480, { steps: 5 });
await page.mouse.up({ button: "right" });
await settle();
const pan1 = await camera();
const dirOf = (c) => c.position.map((x, i) => (x - c.target[i]) / c.distance);
check("right-drag pans", !nearVec(pan1.target, pan0.target, 0.5) && nearVec(dirOf(pan1), dirOf(pan0), 1e-3), `${pan1.target.map((x) => x.toFixed(1))}`);
await effect({ ui: "view", view: "iso" });
await settle();

// ------------------------------------------------------------ mark + flash
await page.click("button:text-is('thinnest wall')");
await page.waitForFunction(() => document.querySelector(".spv-mark-label.spv-on") !== null, null, { timeout: 15000 });
await page.waitForTimeout(400);
const markText = await page.evaluate(() => document.querySelector(".spv-mark-label").textContent);
check("mark shows a labelled marker", /^Thinnest wall \d+\.\d\d mm$/.test(markText), markText);
await shot("mark");
await page.evaluate(() => window.vp.flashAt([0, 0, 3], "Hole added"));
await page.waitForTimeout(260);
check("flashAt draws a ripple with its label", await page.evaluate(() => document.querySelectorAll(".spv-flash .spv-flash-ring").length === 2 && document.querySelector(".spv-flash-label")?.textContent === "Hole added"));
await shot("flash");
await page.waitForTimeout(1300);
check("the ripple cleans up after itself", await page.evaluate(() => document.querySelectorAll(".spv-flash").length === 0));
await effect({ ui: "mark", at: [0, 0, 3], label: "Second mark" });
await frames(3);
check("a new mark replaces the old one", await page.evaluate(() => document.querySelectorAll(".spv-mark-label").length === 1 && document.querySelector(".spv-mark-label").textContent === "Second mark"));

// ----------------------------------------------------------------- snapshot
await effect({ ui: "display", mode: "dimensions", on: true });
await settle();
const snap = await page.evaluate(async () => {
  const url = window.vp.snapshot();
  const img = new Image();
  img.src = url;
  await img.decode();
  const c = document.createElement("canvas");
  c.width = img.width;
  c.height = img.height;
  const ctx = c.getContext("2d");
  ctx.drawImage(img, 0, 0);
  const mid = ctx.getImageData(Math.round(img.width / 2), Math.round(img.height / 2), 1, 1).data;
  const cornerPx = ctx.getImageData(4, 4, 1, 1).data;
  const canvas = document.querySelector(".spv-canvas");
  return { prefix: url.slice(0, 22), bytes: url.length, w: img.width, h: img.height, cw: canvas.width, ch: canvas.height, mid: [...mid], corner: [...cornerPx], url };
});
check("snapshot is a PNG of the current frame", snap.prefix === "data:image/png;base64," && snap.w === snap.cw && snap.h === snap.ch && snap.mid[0] > 120 && snap.corner[0] < 40, `${snap.w}x${snap.h} mid ${snap.mid} corner ${snap.corner}`);
writeFileSync(path.join(OUT, "snapshot-api.png"), Buffer.from(snap.url.split(",")[1], "base64"));
await effect({ ui: "display", mode: "dimensions", on: false });

// --------------------------------------------------- rebuilds and no part
await page.waitForTimeout(600);
await effect({ ui: "selectEdges", edges: [frontTop] });
await page.evaluate(async () => {
  // The same plate with a fifth hole: the old edge survives, the new wall is new.
  const up = [0, 0, 1];
  window.__built = await window.demo.kernel.build([
    { id: "p1", kind: "plate", w: 96, d: 64, t: 3 },
    { id: "h1", kind: "hole", dia: 4.5, spec: "M4", fit: "clearance", at: [{ p: [-38, -22, 3], n: up }, { p: [38, -22, 3], n: up }, { p: [-38, 22, 3], n: up }, { p: [38, 22, 3], n: up }] },
    { id: "f1", kind: "fillet", sel: { mode: "class", cls: "vertical" }, r: 6 },
    { id: "h2", kind: "hole", dia: 10, at: [{ p: [0, 0, 3], n: up }] },
  ]);
});
const camBefore = await camera();
await page.evaluate(() => {
  window.demo.geometry = window.__built.geometry;
  window.vp.setGeometry(window.__built.geometry);
});
await page.waitForTimeout(120);
await shot("pulse-new-faces");
await settle();
const camAfter = await camera();
check("a rebuild that stays in view leaves the camera alone", nearVec(camAfter.position, camBefore.position, 1e-6));
s = await selection();
const keptEdge = await findEdge("e.type === 'line' && Math.abs(e.dir[0]) > 0.99 && Math.abs(e.mid[1] + 32) < 1e-3 && Math.abs(e.mid[2] - 3) < 1e-3");
check("the selection follows the same edge across a rebuild", s.edges.length === 1 && s.edges[0] === keptEdge, JSON.stringify(s));
await effect({ ui: "clearSelection" });

await page.evaluate(async () => {
  window.__big = await window.demo.kernel.build([{ id: "p1", kind: "plate", w: 400, d: 260, t: 6 }]);
  window.demo.geometry = window.__big.geometry;
  window.vp.setGeometry(window.__big.geometry);
});
await settle();
check("a part that outgrows the view is framed again", (await inView()).ok);

await page.click("button[data-id='part-empty']");
await settle();
await moveTo([0, 0, 0]);
check("no part: nothing to point at", (await pointer()).hover === null && (await pointer(1000)).hover === null);
await park();
await shot("empty");

// -------------------------------------------------------------- other parts
await loadPart("bracket");
const bracketErrors = await page.evaluate(() => window.demo.errors.slice());
await park();
await shot("bracket");
const upright = await findFace("f.type === 'plane' && f.n[0] > 0.99 && f.max[2] > 30");
if (upright >= 0) {
  await moveTo([-26, -12.3, 20.2]);
  p = await pointer();
  h = await lastHover();
  check("a vertical face snaps in its own axes", p.hover?.kind === "face" && p.hover.face === upright && nearVec(p.hover.point, [-26, -12, 20]), `${JSON.stringify(p.hover)} ${h?.label}`);
  check("its readout names the world axes it spans", (await chipText()).endsWith("Y -12.0  Z 20.0"), await chipText());
  await shot("bracket-hover");
} else check("bracket has an upright face", false);
await park();
await effect({ ui: "display", mode: "dimensions", on: true });
await settle();
await shot("bracket-dimensions");
await effect({ ui: "display", mode: "dimensions", on: false });
await effect({ ui: "section", on: true, axis: "y" });
await settle();
await shot("bracket-section");
await effect({ ui: "section", on: false, axis: "y" });

await loadPart("machined");
await park();
await shot("machined");
await effect({ ui: "section", on: true, axis: "y" });
await settle();
await shot("machined-section");
await effect({ ui: "section", on: false, axis: "y" });

await loadPart("grid");
await park();
await shot("grid-plate");

// -------------------------------------------------------------- performance
await loadPart("dense");
await park();
await shot("dense");
const perf = await page.evaluate(() => {
  const g = window.demo.geometry;
  // Aim at the rims of the holes, where both the edge search and its
  // line-of-sight rays have work to do, and at the flat between them.
  const targets = [];
  for (const e of g.edges) {
    if (e.type !== "circle" || !e.closed || !e.center || Math.abs(e.center[2] - g.max[2]) > 1e-3) continue;
    targets.push(window.vp.debug.project([e.center[0] + e.r, e.center[1], e.center[2]]));
    targets.push(window.vp.debug.project([e.center[0] + 5, e.center[1] + 5, e.center[2]]));
  }
  let edges = 0;
  let faces = 0;
  const t0 = performance.now();
  for (const t of targets) {
    const hit = window.vp.debug.pickAt(t.x, t.y);
    if (hit?.pick.kind === "edge") edges += 1;
    else if (hit) faces += 1;
  }
  return { ms: (performance.now() - t0) / targets.length, n: targets.length, edges, faces, triangles: g.triangles.length / 3, holes: targets.length / 2 };
});
check(
  "picking on a 231-hole plate costs a small fraction of a frame",
  perf.holes === 231 && perf.ms < 1 && perf.edges > perf.n * 0.3 && perf.faces > perf.n * 0.3,
  `${perf.ms.toFixed(3)} ms per pick over ${perf.n} picks (${perf.edges} edges, ${perf.faces} faces), ${perf.triangles} triangles`,
);

// Frame rate needs a real GPU: the browser above rasterises in software.
// Try a second browser on the machine's graphics card and measure there.
let gpuNote = "no hardware WebGL available";
try {
  const gpuBrowser = await chromium.launch({ channel: "chrome", headless: true, args: ["--ignore-gpu-blocklist", "--enable-gpu", "--use-angle=d3d11"] });
  const gpuPage = await gpuBrowser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  await gpuPage.goto(`${DEMO}?part=dense`);
  await gpuPage.waitForFunction(() => window.demo?.ready === true, null, { timeout: 90000 });
  const renderer = await gpuPage.evaluate(() => {
    const gl = document.createElement("canvas").getContext("webgl2");
    const ext = gl?.getExtension("WEBGL_debug_renderer_info");
    return ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)) : "";
  });
  if (renderer && !/swiftshader|llvmpipe|software|basic render/i.test(renderer)) {
    await gpuPage.waitForTimeout(1500);
    // The cursor rests on the part, so every frame of the spin also re-picks.
    await gpuPage.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    const fps = await gpuPage.evaluate(async () => {
      window.vp.applyEffect({ ui: "spin", on: true });
      await new Promise((r) => setTimeout(r, 400));
      const f0 = window.demo.frames;
      const t0 = performance.now();
      await new Promise((r) => setTimeout(r, 2500));
      const out = (window.demo.frames - f0) / ((performance.now() - t0) / 1000);
      window.vp.applyEffect({ ui: "spin", on: false });
      return out;
    });
    const hovering = await gpuPage.evaluate(() => window.vp.getPointer(0).hover !== null);
    check("231 holes spin at 60 fps or better with the cursor resting on the part (hardware GL)", fps >= 58 && hovering, `${fps.toFixed(1)} fps on ${renderer}`);
    gpuNote = "";
  } else gpuNote = `renderer is "${renderer}"`;
  await gpuBrowser.close();
} catch (e) {
  gpuNote = `could not start a hardware-GL browser: ${e instanceof Error ? e.message.split("\n")[0] : e}`;
}
if (gpuNote) console.log(` skip  frame-rate check: ${gpuNote}`);

// ------------------------------------------------------------------- resize
await page.setViewportSize({ width: 1100, height: 720 });
await frames(4);
await settle();
check("the canvas follows its container when the window resizes", await page.evaluate(() => {
  const c = document.querySelector(".spv-canvas");
  const host = document.getElementById("viewport");
  return c.width === host.clientWidth && c.height === host.clientHeight && host.clientWidth === 1100 - 248;
}));
await page.screenshot({ path: path.join(OUT, "resized.png") });
await page.setViewportSize({ width: 760, height: 720 });
await frames(4);
await settle();
check("a part that was in view is framed again when the view gets narrow", (await inView()).ok);
await page.screenshot({ path: path.join(OUT, "resized-narrow.png") });
await page.setViewportSize({ width: 1440, height: 900 });
await frames(4);
await settle();

// ------------------------------------------------- a second, late viewport
const late = await page.evaluate(async () => {
  const nextFrames = (n) => new Promise((resolve) => {
    const step = (left) => (left <= 0 ? resolve(true) : requestAnimationFrame(() => step(left - 1)));
    step(n);
  });
  // Created inside an element with no size, given a part, and only then shown.
  const host = document.createElement("div");
  host.style.cssText = "position:fixed;right:16px;bottom:16px;width:0;height:0";
  document.body.appendChild(host);
  const v = window.demo.createViewport(host, { dimensions: true });
  v.setGeometry(window.demo.geometry);
  v.applyEffect({ ui: "view", view: "top" });
  const emptySnapshot = v.snapshot();
  host.style.width = "420px";
  host.style.height = "300px";
  await nextFrames(6);
  const g = window.demo.geometry;
  let framed = true;
  for (const x of [g.min[0], g.max[0]]) for (const y of [g.min[1], g.max[1]]) {
    const s = v.debug.project([x, y, g.max[2]]);
    if (!s.visible || s.x < 0 || s.y < 0 || s.x > 420 || s.y > 300) framed = false;
  }
  const picked = v.debug.pickAt(210, 150);
  const snapshot = v.snapshot();
  window.__lateSnapshot = snapshot;
  v.dispose();
  v.dispose();
  const left = host.children.length;
  host.remove();
  return { emptySnapshot, framed, picked: picked?.pick.kind ?? null, snapshot: snapshot.length, left };
});
check("a viewport created with no size frames its part once it gets one", late.emptySnapshot === "" && late.framed && late.picked !== null && late.snapshot > 5000, JSON.stringify({ ...late, emptySnapshot: late.emptySnapshot.length }));
check("dispose can be called twice and leaves nothing behind", late.left === 0);
writeFileSync(path.join(OUT, "late-viewport-snapshot.png"), Buffer.from((await page.evaluate(() => window.__lateSnapshot)).split(",")[1], "base64"));

// ------------------------------------------------------------------ dispose
await page.evaluate(() => window.vp.dispose());
await frames(3);
check("dispose removes everything it added", await page.evaluate(() => document.getElementById("viewport").children.length === 0));

const allKernelErrors = await page.evaluate(() => window.demo.errors);
check("no kernel step failed in any demo part", allKernelErrors.length === 0, [...new Set([...bracketErrors, ...allKernelErrors])].join(" | "));
check("no console errors", consoleErrors.length === 0, consoleErrors.join(" | "));

// ------------------------------------------------------- high-density screen
const retina = await browser.newPage({ viewport: { width: 1100, height: 760 }, deviceScaleFactor: 2 });
const retinaErrors = [];
retina.on("console", (m) => {
  if (m.type() === "error") retinaErrors.push(m.text());
});
retina.on("pageerror", (e) => retinaErrors.push(`pageerror: ${e.message}`));
await retina.goto(`${DEMO}?part=bracket`);
await retina.waitForFunction(() => window.demo?.ready === true, null, { timeout: 90000 });
await retina.waitForFunction(() => window.vp.debug.settled(), null, { timeout: 15000 });
const retinaInfo = await retina.evaluate(() => {
  const c = document.querySelector(".spv-canvas");
  const g = window.demo.geometry;
  // The outer vertical edge of the upright that faces the default camera.
  const edge = g.edges.findIndex((e) => !e.seam && e.type === "line" && Math.abs(e.dir[2]) > 0.99 && e.len > 30 && e.mid[1] < 0 && e.mid[0] > g.min[0] + 1);
  window.vp.applyEffect({ ui: "display", mode: "dimensions", on: true });
  window.vp.setSelection({ faces: [], edges: g.edges.map((e, i) => (!e.seam && e.type === "circle" && e.closed ? i : -1)).filter((i) => i >= 0) });
  const r = document.getElementById("viewport").getBoundingClientRect();
  const s = window.vp.debug.project(g.edges[edge].mid);
  return { ratio: c.width / c.clientWidth, x: r.left + s.x, y: r.top + s.y, edge, left: r.left, top: r.top, width: r.width, height: r.height };
});
await retina.mouse.move(retinaInfo.x, retinaInfo.y, { steps: 3 });
await retina.waitForTimeout(250);
const retinaHover = await retina.evaluate(() => window.vp.getPointer(0).hover);
check("on a 2x screen the canvas renders at 2x and picking lines up", retinaInfo.ratio === 2 && retinaHover?.kind === "edge" && retinaHover.edge === retinaInfo.edge, `${retinaInfo.ratio} ${JSON.stringify(retinaHover)}`);
await retina.screenshot({ path: path.join(OUT, "retina-bracket.png"), clip: { x: retinaInfo.left, y: retinaInfo.top, width: retinaInfo.width, height: retinaInfo.height } });
check("no console errors on the 2x page", retinaErrors.length === 0, retinaErrors.join(" | "));

await browser.close();
if (vite) await vite.close();

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed. Screenshots: ${OUT}`);
if (failed.length) {
  for (const f of failed) console.log(`FAILED: ${f.name}${f.detail ? `  (${f.detail})` : ""}`);
  process.exit(1);
}
