// The whole product, end to end, with nothing mocked:
//
//   MCP client --stdio--> voiceos/integration/server.ts (VoiceOS's own bun)
//              --HTTP--> node server/hub.mjs --port 4631 (serving the built dist/)
//              --WebSocket--> the real app in headless Chrome at 1440x900
//
// The demo script runs twice: once through the transcript hook (VoiceOS Agent
// Mode with Fast commands on: the hook runs the sentence), once through the
// agent's tool calls (Fast commands off: the hook only marks the pointer, the
// tool call does the work). "This", "here" and "these" come from the real
// mouse: page.mouse.move to a projected 3D point, real clicks on edges.
// Every assertion reads real geometry from window.spokenParts.session, the
// JSON and glance blocks that come back, or the files written to disk.
//
//   npm run build          (dist/ and voiceos/integration must be current)
//   npm run e2e            (or: node tests/e2e/full.e2e.mjs)
//
// Screenshots and exports land in tests/out/e2e/. Exit code 0 when all passed.
//   FULL_E2E_NO_VERIFY=1   skip the voiceos/verify.mjs run against the real hub and tab

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { chromium } from "playwright-core";
import { validateGlance } from "../../voiceos/validate.mjs";

// Test runs must not write into the real command log in the user folder (voiceos/src/turnlog.ts).
process.env.SPOKEN_PARTS_TURN_LOG ??= "off";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..", "..");
const OUT = join(ROOT, "tests", "out", "e2e");
const EXPORTS = join(OUT, "exports");
const FOLDER = join(ROOT, "voiceos", "integration");
const PORT = 4631;
const BUN = process.env.VOICEOS_BUN || "C:\\Program Files\\VoiceOS\\resources\\bun-runtime\\bun.exe";
const CHROME = { name: "Google Chrome" };
const CODE = { name: "Code" };

let passes = 0;
let failures = 0;
const failed = [];
function check(name, ok, detail = "", okDetail = "") {
  if (ok) {
    passes += 1;
    console.log(`PASS ${name}${okDetail ? `  (${okDetail})` : ""}`);
  } else {
    failures += 1;
    failed.push(name);
    console.log(`FAIL ${name}: ${detail}`);
  }
  return ok;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const short = (v, n = 260) => {
  const s = typeof v === "string" ? v : JSON.stringify(v);
  return s && s.length > n ? `${s.slice(0, n)}...` : s;
};
const near = (a, b, tol) => Math.abs(a - b) <= tol;

// ------------------------------------------------------------------ latency

const latency = { hook: [], "hook handled": [], tool: [], paste: [] };
function pct(list, p) {
  if (!list.length) return NaN;
  const s = [...list].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
}

// ------------------------------------------------------------------ processes

function listenerPid(port) {
  const out = spawnSync("netstat", ["-ano", "-p", "tcp"], { encoding: "utf8", windowsHide: true }).stdout ?? "";
  const line = out.split(/\r?\n/).find((l) => /LISTENING/.test(l) && new RegExp(`:${port}\\s`).test(l));
  const pid = line ? Number(line.trim().split(/\s+/).pop()) : NaN;
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

async function hubStatus() {
  const res = await fetch(`http://127.0.0.1:${PORT}/api/status`, { headers: { "x-spoken-parts": "1" }, signal: AbortSignal.timeout(2000) });
  return res.json();
}

async function waitFor(ms, test, every = 150) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await test().catch(() => null);
    if (v) return v;
    if (Date.now() > end) return null;
    await sleep(every);
  }
}

function startHub() {
  const log = [];
  const child = spawn(process.execPath, [join(ROOT, "server", "hub.mjs"), "--port", String(PORT)], {
    cwd: ROOT,
    // The model fallback is off: the e2e checks what the parser alone makes of each sentence.
    env: { ...process.env, SPOKEN_PARTS_EXPORT_DIR: EXPORTS, SPOKEN_PARTS_NO_OPEN: "1", SPOKEN_PARTS_AI: "off" },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  child.stdout.on("data", (c) => log.push(String(c)));
  child.stderr.on("data", (c) => log.push(String(c)));
  return { child, log };
}

async function startServer(env = {}) {
  const stderr = [];
  const transport = new StdioClientTransport({
    command: BUN,
    args: ["server.ts"],
    cwd: FOLDER,
    env: { ...process.env, SPOKEN_PARTS_PORT: String(PORT), SPOKEN_PARTS_ROOT: ROOT, SPOKEN_PARTS_NO_OPEN: "1", ...env },
    stderr: "pipe",
  });
  transport.stderr?.on("data", (c) => stderr.push(String(c)));
  const client = new Client({ name: "spoken-parts-full-e2e", version: "1.0.0" });
  await client.connect(transport);
  return { client, stderr };
}

const readTool = (result) => {
  const text = Array.isArray(result.content) ? result.content.find((c) => c?.type === "text")?.text : undefined;
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  const images = Array.isArray(result.content) ? result.content.filter((c) => c?.type === "image" && typeof c.data === "string") : [];
  return { text, json, isError: !!result.isError, images };
};

/** An agent tool call, timed. */
async function tool(server, name, args = {}) {
  const t0 = performance.now();
  const r = readTool(await server.client.callTool({ name, arguments: args }, undefined, { timeout: 60000 }));
  const ms = performance.now() - t0;
  latency.tool.push(ms);
  return { ...r, ms };
}

/** A transcript hook call with the payload exactly as VoiceOS's HookBus builds it (Windows: no bundle id). */
async function hook(server, transcript, { front = CHROME, audioMs = 1400 } = {}) {
  const payload = { hookApiVersion: 1, event: "transcript", transcript, source: "voice", detectedLanguage: "en", audioDurationMs: audioMs, sessionId: "full-e2e", frontmostApp: front ?? undefined };
  const t0 = performance.now();
  const r = readTool(await server.client.callTool({ name: "voiceos_hook_transcript", arguments: { payload_json: JSON.stringify(payload) } }, undefined, { timeout: 5000 }));
  const ms = performance.now() - t0;
  latency.hook.push(ms);
  if (r.json?.decision === "handled") latency["hook handled"].push(ms);
  return { ...r, ms };
}

// ------------------------------------------------------------------ the page

let page;
let stage;

/** The part as the app's session holds it: steps, box, volume and the holes the kernel really cut. */
const part = () =>
  page.evaluate(() => {
    const s = window.spokenParts.session;
    const g = s.geometry;
    const circles = g ? g.edges.filter((e) => e.type === "circle" && e.closed && e.center && e.r).map((e) => ({ x: e.center[0], y: e.center[1], z: e.center[2], r: e.r })) : [];
    return {
      n: s.features.length,
      kinds: s.features.map((f) => f.kind),
      ok: s.steps.length === s.features.length && s.steps.every((x) => x.ok),
      errors: s.steps.filter((x) => !x.ok).map((x) => x.error),
      counts: s.steps.map((x) => x.count ?? null),
      min: g ? [...g.min] : null,
      max: g ? [...g.max] : null,
      volume: g ? g.volume : 0,
      circles,
    };
  });

/** Wait until the session holds `n` built steps. */
async function steps(n, timeout = 30000) {
  const p = await waitFor(timeout, async () => {
    const q = await part();
    return q.n === n && q.min ? q : null;
  });
  await settled();
  return p ?? (await part());
}

async function settled() {
  await sleep(60);
  await page.waitForFunction(() => window.spokenParts.viewport?.debug.settled(), null, { timeout: 15000 }).catch(() => undefined);
  await sleep(60);
}

/** Holes (closed circles) at the given height, rounded, as "x,y" keys. */
function holesAt(p, z) {
  return p.circles.filter((c) => near(c.z, z, 0.02)).map((c) => ({ x: Math.round(c.x * 100) / 100, y: Math.round(c.y * 100) / 100, r: c.r }));
}
/** A hole at (x, y) opens on both the top and the bottom face. */
function through(p, x, y, tol = 0.6) {
  const top = holesAt(p, p.max[2]).some((h) => near(h.x, x, tol) && near(h.y, y, tol));
  const bottom = holesAt(p, p.min[2]).some((h) => near(h.x, x, tol) && near(h.y, y, tol));
  return top && bottom;
}

const project = (pt) => page.evaluate((q) => window.spokenParts.viewport.debug.project(q), pt);
const pickAt = (x, y) => page.evaluate(([a, b]) => window.spokenParts.viewport.debug.pickAt(a, b), [x, y]);

/** Move the real mouse onto a 3D point and let it rest there. */
async function pointAt(pt, restMs = 650) {
  const s = await project(pt);
  await page.mouse.move(stage.x + s.x - 30, stage.y + s.y - 14);
  await page.mouse.move(stage.x + s.x, stage.y + s.y, { steps: 6 });
  await sleep(restMs);
  return s;
}

const hovered = () => page.evaluate(() => window.spokenParts.viewport.getPointer(0).hover);

async function shot(name) {
  await settled();
  await page.screenshot({ path: join(OUT, name) });
}

/** Text that arrives all at once in the focused command bar, the way VoiceOS dictation pastes it on Windows. */
async function dictate(text) {
  await page.locator('[data-testid="command-input"]').focus();
  await page.keyboard.insertText(text);
}
const outcomeSay = () => page.evaluate(() => document.querySelector('[data-testid="outcome-say"]')?.textContent ?? "");

async function view(server, v) {
  await tool(server, "set_view", { view: v });
  await sleep(250);
  await settled();
}

/**
 * Click the four outer corner edges of the plate with the real mouse, turning
 * the view where a corner is hidden, the way a person would.
 */
async function clickCorners(server, halfX, halfY, zMid) {
  const corners = [
    [-halfX, -halfY],
    [halfX, -halfY],
    [halfX, halfY],
    [-halfX, halfY],
  ];
  const done = new Set();
  for (const v of ["iso", "back", "front", "left", "right"]) {
    if (done.size === corners.length) break;
    await view(server, v);
    for (let i = 0; i < corners.length; i++) {
      if (done.has(i)) continue;
      const [x, y] = corners[i];
      // A little inside the corner so the edge, not the plate's outline around it, is nearest.
      const s = await project([x, y, zMid]);
      if (!s.visible) continue;
      const pick = await pickAt(s.x, s.y);
      if (pick?.pick.kind !== "edge") continue;
      const e = await page.evaluate((k) => window.spokenParts.session.geometry.edges[k], pick.pick.edge);
      if (!(e.type === "line" && Math.abs(e.dir[2]) > 0.99 && near(e.mid[0], x, 0.5) && near(e.mid[1], y, 0.5))) continue;
      await page.mouse.move(stage.x + s.x - 10, stage.y + s.y - 6);
      await page.mouse.move(stage.x + s.x, stage.y + s.y, { steps: 3 });
      await page.mouse.click(stage.x + s.x, stage.y + s.y);
      await sleep(150);
      done.add(i);
    }
  }
  return page.evaluate(() => window.spokenParts.viewport.getSelection());
}

async function clearSelection() {
  await page.evaluate(() => window.spokenParts.viewport.setSelection({ faces: [], edges: [] }));
}

// ------------------------------------------------------------------ files

function parseStl(buf) {
  if (buf.length >= 84) {
    const n = buf.readUInt32LE(80);
    if (84 + n * 50 === buf.length) return { kind: "binary", triangles: n, header: buf.subarray(0, 80).toString("latin1").replace(/\0+$/, "").trim() };
  }
  const text = buf.toString("latin1");
  if (/^\s*solid/.test(text)) return { kind: "ascii", triangles: (text.match(/\bfacet normal\b/g) ?? []).length, header: text.split(/\r?\n/)[0] };
  return { kind: "unknown", triangles: 0, header: "" };
}

/** Entities of a DXF file, with the extents of its points and the circles it holds. */
function parseDxf(text) {
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  const pairs = [];
  for (let i = 0; i + 1 < lines.length; i += 2) pairs.push([Number(lines[i]), lines[i + 1]]);
  const ents = [];
  let inEntities = false;
  let cur = null;
  for (let i = 0; i < pairs.length; i++) {
    const [code, value] = pairs[i];
    if (code === 2 && value === "ENTITIES" && pairs[i - 1]?.[1] === "SECTION") inEntities = true;
    if (!inEntities) continue;
    if (code === 0) {
      if (cur) ents.push(cur);
      if (value === "ENDSEC") {
        cur = null;
        inEntities = false;
        continue;
      }
      cur = { type: value, xs: [], ys: [], r: null };
    } else if (cur) {
      if (code === 10 || code === 11) cur.xs.push(Number(value));
      if (code === 20 || code === 21) cur.ys.push(Number(value));
      if (code === 40) cur.r = Number(value);
    }
  }
  if (cur) ents.push(cur);
  const xs = [];
  const ys = [];
  for (const e of ents) {
    if (e.type === "CIRCLE" || e.type === "ARC") {
      xs.push(e.xs[0] - e.r, e.xs[0] + e.r);
      ys.push(e.ys[0] - e.r, e.ys[0] + e.r);
    } else {
      xs.push(...e.xs);
      ys.push(...e.ys);
    }
  }
  return {
    entities: ents,
    circles: ents.filter((e) => e.type === "CIRCLE").map((e) => ({ x: e.xs[0], y: e.ys[0], r: e.r })),
    size: xs.length ? [Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)] : [0, 0],
  };
}

const gramsIn = (say) => {
  const m = /([\d.,]+)\s*(kg|g|grams?)\b/i.exec(say ?? "");
  if (!m) return NaN;
  const v = Number(m[1].replace(/,/g, ""));
  return /kg/i.test(m[2]) ? v * 1000 : v;
};
const ALU = 2.7;

// ------------------------------------------------------------------ the demo script

/**
 * The demo, sentence by sentence. `route` is "hook" (the transcript hook runs
 * the sentence) or "tool" (the hook only marks the pointer; the agent's tool
 * call does the work, arriving late).
 */
async function demo(route, fast, agent) {
  const tag = route === "hook" ? "A" : "B";
  const pre = `[${route}]`;
  const viaHook = route === "hook";

  // Sentence 1: a plate.
  let h = await hook(viaHook ? fast : agent, "Start a plate, 96 by 64, 3 thick.");
  let r;
  if (viaHook) check(`${pre} "start a plate, 96 by 64, 3 thick" is handled by the hook`, h.json?.decision === "handled", short(h.text), `${h.ms.toFixed(0)} ms: "${h.json?.responseText}"`);
  else {
    check(`${pre} with Fast commands off the hook runs nothing`, h.json?.decision === undefined, short(h.text));
    r = await tool(agent, "create_part", { shape: "plate", length: 96, width: 64, thickness: 3 });
    check(`${pre} create_part`, !r.isError && r.json?.ok === true, short(r.text), `${r.ms.toFixed(0)} ms`);
    checkGlance(`${pre} create_part`, r.json?._voiceos_glance?.blocks);
  }
  let p = await steps(1);
  check(`${pre} the plate is 96 x 64 x 3 with the right volume`, p.ok && near(p.max[0] - p.min[0], 96, 1e-3) && near(p.max[1] - p.min[1], 64, 1e-3) && near(p.max[2] - p.min[2], 3, 1e-3) && near(p.volume, 96 * 64 * 3, 1), short(p), `volume ${p.volume.toFixed(1)} mm3`);
  await shot(`${tag}1-plate.png`);

  // Sentence 2: point near a corner and drill.
  await view(fast, "iso");
  const z = p.max[2];
  await pointAt([-24, -16, z]);
  const hv = await hovered();
  check(`${pre} the mouse rests on the top face at (-24, -16)`, hv?.kind === "face" && near(hv.point[0], -24, 0.6) && near(hv.point[1], -16, 0.6), short(hv));
  if (viaHook) {
    h = await hook(fast, "Hole here, M4.");
    check(`${pre} "hole here, M4" is handled by the hook`, h.json?.decision === "handled", short(h.text), `${h.ms.toFixed(0)} ms: "${h.json?.responseText}"`);
  } else {
    // D1: the sentence ends (the hook marks the pointer), the mouse wanders off the part and stays
    // away longer than the app's own 8 s look-back, then the agent's call arrives.
    h = await hook(agent, "Hole here, M4.");
    await sleep(120);
    await page.mouse.move(stage.x + 8, stage.y + 8, { steps: 8 });
    await sleep(9200);
    const away = await hovered();
    r = await tool(agent, "add_hole", { screw_size: "M4", where: "pointer" });
    check(`${pre} D1: add_hole arrives 9 s late with the mouse off the part`, !r.isError && away === null, `hover now ${short(away)}; ${short(r.text)}`, `${r.ms.toFixed(0)} ms: "${r.json?.say}"`);
    checkGlance(`${pre} add_hole`, r.json?._voiceos_glance?.blocks);
  }
  p = await steps(2);
  const first = holesAt(p, z);
  check(`${pre} ${viaHook ? "" : "D1: "}the M4 hole is where the mouse was, and goes through`, p.ok && first.length === 1 && near(first[0].x, -24, 0.6) && near(first[0].y, -16, 0.6) && first[0].r > 2 && first[0].r < 2.5 && through(p, -24, -16), short(p.circles), first[0] ? `at (${first[0].x}, ${first[0].y}), r ${first[0].r.toFixed(2)}` : "");
  await shot(`${tag}2-hole-here.png`);

  // Sentence 3: pattern it.
  if (viaHook) {
    h = await hook(fast, "Pattern that 2 by 2 at 48 by 32.");
    check(`${pre} "pattern that 2 by 2 at 48 by 32" is handled by the hook`, h.json?.decision === "handled", short(h.text), `${h.ms.toFixed(0)} ms: "${h.json?.responseText}"`);
  } else {
    await hook(agent, "Pattern that 2 by 2 at 48 by 32.");
    r = await tool(agent, "pattern_feature", { count_x: 2, count_y: 2, spacing_x: 48, spacing_y: 32, feature: "last" });
    check(`${pre} pattern_feature`, !r.isError, short(r.text), `${r.ms.toFixed(0)} ms: "${r.json?.say}"`);
  }
  p = await steps(3);
  const grid = [
    [-24, -16],
    [24, -16],
    [-24, 16],
    [24, 16],
  ];
  check(`${pre} four real holes at (+-24, +-16), all through`, p.ok && holesAt(p, z).length === 4 && grid.every(([x, y]) => through(p, x, y)), short(holesAt(p, z)), `count reported ${p.counts[2]}`);
  await shot(`${tag}3-pattern.png`);

  // Sentence 4: click the outer corner edges, "fillet these, 4 mil".
  await clearSelection();
  const sel = await clickCorners(fast, 48, 32, z / 2);
  check(`${pre} four corner edges selected with real clicks`, sel.edges.length === 4, short(sel));
  await view(fast, "iso");
  await shot(`${tag}4-corners-selected.png`);
  const before = p.volume;
  if (viaHook) {
    h = await hook(fast, "Fillet these, 4 mil.");
    check(`${pre} "fillet these, 4 mil" is handled by the hook`, h.json?.decision === "handled", short(h.text), `${h.ms.toFixed(0)} ms: "${h.json?.responseText}"`);
  } else {
    await hook(agent, "Fillet these, 4 mil.");
    r = await tool(agent, "round_edges", { kind: "fillet", size: 4, edges: "pointer", these: true });
    check(`${pre} round_edges`, !r.isError, short(r.text), `${r.ms.toFixed(0)} ms: "${r.json?.say}"`);
  }
  p = await steps(4);
  const cornerLoss = 4 * (16 - Math.PI * 4) * z;
  check(`${pre} the four corners are rounded R4 (volume drops by 4 x (16 - 4 pi) x 3)`, p.ok && near(before - p.volume, cornerLoss, 0.5) && p.counts[3] === 4, `lost ${(before - p.volume).toFixed(2)}, want ${cornerLoss.toFixed(2)}; ${short(p.errors)}`, `lost ${(before - p.volume).toFixed(2)} mm3, 4 edges`);
  await shot(`${tag}5-fillet-these.png`);

  // A judge's turn: point somewhere, a slot and another hole.
  await clearSelection();
  await pointAt([0, 0, z]);
  const v4 = p.volume;
  if (viaHook) {
    h = await hook(fast, "Add a slot here 20 long 5 wide.");
    check(`${pre} "add a slot here 20 long 5 wide" is handled by the hook`, h.json?.decision === "handled", short(h.text), `${h.ms.toFixed(0)} ms: "${h.json?.responseText}"`);
  } else {
    await hook(agent, "Add a slot here 20 long 5 wide.");
    r = await tool(agent, "add_cutout", { kind: "slot", length: 20, width: 5, where: "pointer" });
    check(`${pre} add_cutout slot`, !r.isError, short(r.text), `${r.ms.toFixed(0)} ms: "${r.json?.say}"`);
  }
  p = await steps(5);
  // A 20 long, 5 wide slot through 3 mm: 20 x 5 less the two corners the round ends leave out.
  const slotLoss = (15 * 5 + Math.PI * 2.5 * 2.5) * z;
  check(`${pre} the slot is cut through where the mouse was`, p.ok && p.kinds[4] === "slot" && near(v4 - p.volume, slotLoss, 1), `lost ${(v4 - p.volume).toFixed(2)}, want ${slotLoss.toFixed(2)}; ${short(p.errors)}`, `lost ${(v4 - p.volume).toFixed(1)} mm3`);

  await pointAt([34, 0, z]);
  if (viaHook) {
    h = await hook(fast, "Hole here 5 mil.");
    check(`${pre} "hole here 5 mil" is handled by the hook`, h.json?.decision === "handled", short(h.text), `${h.ms.toFixed(0)} ms: "${h.json?.responseText}"`);
  } else {
    await hook(agent, "Hole here 5 mil.");
    r = await tool(agent, "add_hole", { diameter: 5, where: "pointer" });
    check(`${pre} add_hole 5 mm`, !r.isError, short(r.text), `${r.ms.toFixed(0)} ms: "${r.json?.say}"`);
  }
  p = await steps(6);
  const five = holesAt(p, z).find((c) => near(c.x, 34, 0.6) && near(c.y, 0, 0.6));
  check(`${pre} a 5 mm hole through at (34, 0)`, p.ok && !!five && near(five.r, 2.5, 0.05) && through(p, 34, 0), short(holesAt(p, z)));
  await shot(`${tag}6-judge.png`);

  // How much does it weigh?
  const grams = (p.volume / 1000) * ALU;
  if (viaHook) {
    h = await hook(fast, "How much does this weigh in aluminium?");
    const said = h.json?.responseText ?? "";
    check(`${pre} the weight comes back in the notch and is the real mass`, h.json?.decision === "handled" && near(gramsIn(said), grams, Math.max(0.15, grams * 0.01)), short(h.text), `${h.ms.toFixed(0)} ms: "${said}" (volume says ${grams.toFixed(1)} g)`);
    checkGlance(`${pre} weight card`, h.json?.view?.blocks);
  } else {
    await hook(agent, "How much does this weigh in aluminium?");
    r = await tool(agent, "inspect_part", { question: "mass", material: "aluminium" });
    check(`${pre} inspect_part mass is the real mass`, !r.isError && near(gramsIn(r.json?.say), grams, Math.max(0.15, grams * 0.01)), short(r.text), `${r.ms.toFixed(0)} ms: "${r.json?.say}" (volume says ${grams.toFixed(1)} g)`);
    checkGlance(`${pre} inspect_part`, r.json?._voiceos_glance?.blocks);
  }
  await shot(`${tag}7-weight.png`);

  // Export the STL and send it to the build channel.
  const server = viaHook ? fast : agent;
  h = await hook(server, "Export the STL and send it to the build channel.");
  check(`${pre} the export-and-send sentence is left to the agent, with the part as context`, h.json?.decision === undefined && (viaHook ? /Spoken Parts|steps?|plate/i.test(h.json?.additionalContext ?? "") : true), short(h.text));
  r = await tool(server, "export_part", { formats: "stl", destination: "the build channel", message: "New bracket plate, 96 by 64." });
  const f = r.json?.files?.[0];
  const okFile = !!f && isAbsolute(f.path) && existsSync(f.path) && f.path.startsWith(EXPORTS);
  const stl = okFile ? parseStl(readFileSync(f.path)) : null;
  check(`${pre} export_part writes a real STL in the export folder`, !r.isError && okFile && stl.triangles > 100 && statSync(f.path).size === f.size_bytes, short(r.text), okFile ? `${f.name}, ${stl.kind} STL, ${stl.triangles} triangles, ${f.size_bytes} B` : "");
  check(`${pre} the result tells the agent where to send what`, r.json?.destination === "the build channel" && Array.isArray(r.json?.paths) && /Now send them to/.test(r.json?.next_step ?? "") && !!r.json?.message, short(r.json));
  checkGlance(`${pre} export_part`, r.json?._voiceos_glance?.blocks);
  await shot(`${tag}8-export.png`);
  return p;
}

function checkGlance(name, blocks) {
  const g = validateGlance(blocks);
  return check(`${name}: glance blocks are valid`, Array.isArray(blocks) && blocks.length >= 1 && blocks.length <= 3 && g.ok, `${short(g.errors)} ${short(blocks)}`);
}

// ------------------------------------------------------------------ main

async function main() {
  mkdirSync(OUT, { recursive: true });
  rmSync(EXPORTS, { recursive: true, force: true });
  mkdirSync(EXPORTS, { recursive: true });
  for (const f of readdirSync(OUT)) if (f.endsWith(".png")) rmSync(join(OUT, f), { force: true });
  if (!check("dist/ is built", existsSync(join(ROOT, "dist", "index.html")), 'run "npm run build" first')) return;
  if (!check("the VoiceOS integration is built", existsSync(join(FOLDER, "server.ts")), 'run "npm run build" first')) return;
  if (!check("VoiceOS's bun is installed", existsSync(BUN), BUN)) return;
  if (!check(`port ${PORT} is free`, !listenerPid(PORT), `pid ${listenerPid(PORT)} is listening on ${PORT}`)) return;

  const hub = startHub();
  const browser = await chromium.launch({ channel: "chrome", headless: true, args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"] });
  const servers = [];
  try {
    const up = await waitFor(15000, async () => ((await hubStatus()).ok ? true : null));
    if (!check("the real hub starts on 4631", !!up, short(hub.log.join(""), 600))) return;

    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
    page = await context.newPage();
    const pageErrors = [];
    page.on("pageerror", (e) => pageErrors.push(String(e)));
    page.on("console", (m) => {
      if (m.type() === "error") pageErrors.push(`console: ${m.text()}`);
    });
    await page.goto(`http://127.0.0.1:${PORT}/`);
    await page.waitForFunction(() => !!window.spokenParts?.viewport, null, { timeout: 60000 });
    await page.waitForFunction(() => !document.querySelector('[data-testid="latency"] .spinner'), null, { timeout: 120000 });
    const tab = await waitFor(30000, async () => {
      const s = await hubStatus();
      return s.active ? s : null;
    });
    if (!check("the app connects to the hub", !!tab, short(hub.log.join(""), 600), tab ? `protocol ${tab.protocol}, build ${tab.build}, focused ${tab.active.focused}, visible ${tab.active.visible}` : "")) return;
    stage = await page.locator('[data-testid="viewport"]').boundingBox();
    await page.mouse.click(stage.x + 6, stage.y + stage.height - 6);
    await shot("00-empty.png");

    const fast = await startServer();
    servers.push(fast);
    const agent = await startServer({ FAST_COMMANDS: "false" });
    servers.push(agent);

    // FULL_E2E_ONLY=reports skips the demo and spec checks (only the start-up checks run).
    demoAndSpec: {
    if (process.env.FULL_E2E_ONLY === "reports") break demoAndSpec;
    // ---- Route A: the demo through the transcript hook.
    const a = await demo("hook", fast, agent);

    // ---- D7: typed or dictated "export ... and send it" saves locally and says the send needs Agent Mode.
    const stlPath = join(EXPORTS, "plate-96x64x3.stl");
    const stamp = () => (existsSync(stlPath) ? statSync(stlPath).mtimeMs : 0);
    const before7 = stamp();
    await sleep(50);
    await dictate("export the STL and send it to the build channel");
    const d7 = await waitFor(20000, async () => {
      const s = await outcomeSay();
      return /Saved/.test(s) ? s : null;
    });
    const chips = await page.evaluate(() => [...document.querySelectorAll('[data-testid="command-result"] .chip, [data-testid="command-result"] [class*="chip"]')].map((c) => `${c.className}|${c.textContent}`));
    check('D7: dictated "export the STL and send it to the build channel" saves and says the send needs Agent Mode', !!d7 && /Saved .*STL.* to /i.test(d7) && /needs VoiceOS Agent Mode/.test(d7) && stamp() > before7, `say "${await outcomeSay()}", file written ${before7} -> ${stamp()}`, d7 ?? "");
    check("D7: no success chip for the send", !chips.some((c) => /to build channel/i.test(c) && !/not sent|strike|not-sent/i.test(c)), short(chips));
    await shot("A9-d7-dictated-send.png");

    // ---- Route B: start over, the same demo through the agent's tool calls.
    let r = await tool(agent, "history", { action: "start_over" });
    check("history start_over empties the part", !r.isError && (await part()).n === 0, short(r.text));
    const b = await demo("tool", fast, agent);
    check("the hook route and the tool route build the same part", near(a.volume, b.volume, 0.01) && JSON.stringify(a.kinds) === JSON.stringify(b.kinds), `A ${a.volume.toFixed(2)} ${a.kinds}, B ${b.volume.toFixed(2)} ${b.kinds}`, `${b.volume.toFixed(2)} mm3, ${b.kinds.join(", ")}`);

    // ---- D5: "delete this" on the hovered 5 mm hole.
    await view(fast, "iso");
    let p = await part();
    const z = p.max[2];
    // The rim of the hole on the side facing the camera.
    const cam = await page.evaluate(() => window.spokenParts.viewport.debug.camera());
    const toward = [cam.position[0] - 34, cam.position[1]];
    const len = Math.hypot(...toward);
    const rim = [34 + (2.5 * toward[0]) / len, (2.5 * toward[1]) / len, z];
    await pointAt(rim);
    let hv = await hovered();
    const owner = await page.evaluate((h) => {
      const s = window.spokenParts.session;
      const g = s.geometry;
      if (!h) return null;
      if (h.kind === "face") return s.features[g.faceStep[h.face]]?.kind;
      const owners = g.faces.map((f, i) => (f.edges.includes(h.edge) ? g.faceStep[i] : -1)).filter((i) => i >= 0);
      return s.features[Math.max(...owners)]?.kind;
    }, hv);
    check("D5: the mouse is on the 5 mm hole", owner === "hole", `hover ${short(hv)}, owner ${owner}`, `${hv?.kind} owned by a ${owner} step`);
    let st = await hubStatus();
    let h;
    if (st.active.focused) {
      h = await hook(fast, "Delete this.");
      check('D5: "delete this" is handled by the hook (tab focused)', h.json?.decision === "handled", short(h.text), `${h.ms.toFixed(0)} ms: "${h.json?.responseText}"`);
    } else {
      r = await tool(fast, "edit_feature", { action: "delete", feature: "this hole" });
      check("D5: edit_feature delete this hole", !r.isError, short(r.text));
    }
    p = await steps(5);
    check("D5: the 5 mm hole step is gone and the others stay", p.ok && p.kinds.join() === "plate,hole,pattern,fillet,slot" && !holesAt(p, z).some((c) => near(c.x, 34, 0.6)), short(p.kinds));
    await shot("C1-d5-delete-this.png");
    r = await tool(agent, "history", { action: "undo" });
    p = await steps(6);
    check("undo brings the hole back", p.ok && through(p, 34, 0), short(r.text));

    // ---- D8a: "change the thickness to 5" keeps every hole and the slot through.
    const holeXY = [...grid(), [34, 0]];
    h = await hook(fast, "Change the thickness to 5.");
    check('D8a: "change the thickness to 5" is handled', h.json?.decision === "handled", short(h.text), `${h.ms.toFixed(0)} ms: "${h.json?.responseText}"`);
    p = await waitFor(20000, async () => {
      const q = await part();
      return q.max && near(q.max[2] - q.min[2], 5, 1e-3) ? q : null;
    });
    await settled();
    p = p ?? (await part());
    const slotLoss = (15 * 5 + Math.PI * 6.25) * 5;
    check("D8a: every hole still goes through the 5 mm plate", p.ok && holeXY.every(([x, y]) => through(p, x, y)), short(holesAt(p, p.max[2])));
    const holesVol = 4 * Math.PI * holesAt(p, p.max[2]).filter((c) => !near(c.x, 34, 0.6))[0]?.r ** 2 * 5 + Math.PI * 6.25 * 5;
    const want = 96 * 64 * 5 - 4 * (16 - Math.PI * 4) * 5 - slotLoss - holesVol;
    check("D8a: the volume is the 5 mm part with every cut through", near(p.volume, want, 2), `volume ${p.volume.toFixed(1)}, want ${want.toFixed(1)}`, `${p.volume.toFixed(1)} mm3`);
    await shot("C2-d8a-thickness-5.png");
    r = await tool(agent, "history", { action: "undo" });
    p = await waitFor(20000, async () => {
      const q = await part();
      return q.max && near(q.max[2] - q.min[2], 3, 1e-3) ? q : null;
    });
    check("undo puts the thickness back to 3", !!p, short(r.text));
    await settled();

    // ---- Spec: point at a face and extrude it.
    p = await part();
    const vBefore = p.volume;
    await pointAt([-36, 0, 3]);
    h = await hook(fast, "Extrude this 5.");
    check('spec 2: "extrude this 5" on the hovered top face is handled', h.json?.decision === "handled", short(h.text), `${h.ms.toFixed(0)} ms: "${h.json?.responseText}"`);
    p = await steps(7);
    check("spec 2: the part is 8 tall and the holes still go through", p.ok && near(p.max[2] - p.min[2], 8, 1e-3) && p.volume > vBefore && grid().every(([x, y]) => through(p, x, y)), `${short(p.max)} ${short(p.errors)}`);
    await shot("C3-extrude-this.png");
    await tool(agent, "history", { action: "undo" });
    p = await steps(6);

    // ---- Spec: history. Go back to before the fillet, then redo.
    r = await tool(agent, "history", { action: "go_before", kind: "fillet" });
    p = await steps(3);
    check('spec 6: "go back to before the fillet" leaves plate, hole, pattern', !r.isError && p.kinds.join() === "plate,hole,pattern", `${short(r.text)} ${short(p.kinds)}`, r.json?.say ?? "");
    r = await tool(agent, "history", { action: "redo" });
    p = await steps(6);
    check("spec 6: redo brings the dropped steps back in one go", !r.isError && p.n === 6 && p.ok, `${short(r.text)} ${short(p.kinds)}`, r.json?.say ?? "");

    // ---- Spec: edit by voice. "Make this hole M5" while pointing at a pattern hole.
    await view(fast, "iso");
    await pointAt([-24 + 3.5, -16, 3]);
    h = await hook(fast, "Make the holes M5.");
    p = await waitFor(20000, async () => {
      const q = await part();
      const hs = holesAt(q, q.max[2]).filter((c) => !near(c.x, 34, 0.6));
      return hs.length === 4 && hs.every((c) => c.r > 2.6) ? q : null;
    });
    check('spec 5: "make the holes M5" resizes the pattern holes', h.json?.decision === "handled" && !!p, short(h.text), `${h.ms.toFixed(0)} ms: "${h.json?.responseText}"`);
    await tool(agent, "history", { action: "undo" });
    await settled();

    // ---- Spec: questions.
    r = await tool(agent, "inspect_part", { question: "wall" });
    check("spec 7: inspect_part wall answers with a thickness", !r.isError && /millimetre/.test(r.json?.say ?? ""), short(r.text), `${r.ms.toFixed(0)} ms: "${r.json?.say}"`);
    checkGlance("inspect_part wall", r.json?._voiceos_glance?.blocks);
    r = await tool(agent, "inspect_part", { question: "holes" });
    check("spec 7: inspect_part holes counts the real holes", !r.isError && /\b5\b|five/i.test(r.json?.say ?? ""), short(r.text), r.json?.say ?? "");

    // ---- Spec 8: every format, parsed.
    r = await tool(agent, "export_part", { formats: "stl, dxf, step" });
    const files = r.json?.files ?? [];
    const byFormat = Object.fromEntries(files.map((f) => [f.format, f]));
    const dxfFile = byFormat.dxf?.path && existsSync(byFormat.dxf.path) ? parseDxf(readFileSync(byFormat.dxf.path, "utf8")) : null;
    const stepText = byFormat.step?.path && existsSync(byFormat.step.path) ? readFileSync(byFormat.step.path, "latin1") : "";
    const stl = byFormat.stl?.path && existsSync(byFormat.stl.path) ? parseStl(readFileSync(byFormat.stl.path)) : null;
    check("spec 8: three files written", !r.isError && files.length === 3, short(r.text), files.map((f) => `${f.name} ${f.size_bytes} B`).join(", "));
    check("spec 8: the STL is a closed mesh of real size", !!stl && stl.triangles > 100, short(stl), stl ? `${stl.kind}, ${stl.triangles} triangles` : "");
    check("spec 8: the DXF outline is 96 x 64 with 5 holes", !!dxfFile && near(dxfFile.size[0], 96, 0.05) && near(dxfFile.size[1], 64, 0.05) && dxfFile.circles.length === 5, short(dxfFile && { size: dxfFile.size, circles: dxfFile.circles, types: dxfFile.entities.map((e) => e.type) }), dxfFile ? `${dxfFile.size.map((v) => v.toFixed(2)).join(" x ")}, ${dxfFile.circles.length} circles, ${dxfFile.entities.length} entities` : "");
    check("spec 8: the STEP file is ISO 10303-21", /^ISO-10303-21;/.test(stepText) && /MANIFOLD_SOLID_BREP|ADVANCED_BREP/.test(stepText), stepText.slice(0, 80));

    // ---- D2: no double runs between a paste and a hook sentence, but a deliberate repeat runs.
    p = await part();
    const n0 = p.n;
    const len0 = p.max[0] - p.min[0];
    h = await hook(fast, "Make it 10 longer.");
    await dictate("Make it 10 longer.");
    await sleep(2500);
    p = await steps(n0 + 1);
    const len1 = p.max[0] - p.min[0];
    check("D2: a hook sentence and the same words pasted a moment later run once", h.json?.decision === "handled" && near(len1 - len0, 10, 1e-3), `length ${len0} -> ${len1}`, `length ${len0} -> ${len1}`);
    await sleep(1200);
    await dictate("Make it 10 longer.");
    p = await waitFor(20000, async () => {
      const q = await part();
      return q.max && near(q.max[0] - q.min[0], len0 + 20, 1e-3) ? q : null;
    });
    check("D2: the same sentence said again after the first was shown runs again", !!p, `length now ${short((await part()).max)}`);
    await settled();
    await dictate("Make it 5 wider.");
    await sleep(150);
    h = await hook(fast, "Make it 5 wider.");
    await sleep(2500);
    p = await part();
    check("D2: a pasted sentence and the same words through the hook run once", near(p.max[1] - p.min[1], 69, 1e-3), `width ${p.max[1] - p.min[1]}, hook ${short(h.text)}`);
    await tool(agent, "history", { action: "undo", count: 3 });
    p = await waitFor(20000, async () => {
      const q = await part();
      return q.max && near(q.max[0] - q.min[0], 96, 1e-3) && near(q.max[1] - q.min[1], 64, 1e-3) ? q : null;
    });
    check("undo 3 brings the part back to 96 x 64", !!p, short((await part()).max));
    await settled();

    // ---- Paste latency: dictation pasted into the command bar, to the step being built.
    for (const [sentence, n] of [
      ["fillet the top edges half a mil", 7],
      ["undo", 6],
      ["chamfer the top edges half a mil", 7],
      ["undo", 6],
    ]) {
      const t0 = performance.now();
      await dictate(sentence);
      await waitFor(20000, async () => ((await part()).n === n ? true : null), 40);
      latency.paste.push(performance.now() - t0);
      await settled();
    }

    // ---- D3: an unfocused tab with another app in front takes no sentence; generic words need focus.
    // Playwright pretends every page has focus; with that emulation off, a page behind another reports
    // document.hasFocus() false while it stays visible: the tab on screen with another app in front.
    const other = await context.newPage();
    await other.goto("about:blank");
    await other.bringToFront();
    const cdp = await context.newCDPSession(page);
    await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: false });
    // Headless Chrome sends no blur event for this, so nudge the app to report its attention now.
    await page.evaluate(() => window.dispatchEvent(new Event("blur")));
    st = await waitFor(4000, async () => {
      const s = await hubStatus();
      return s.active && !s.active.focused ? s : null;
    });
    if (check("D3: the tab reports it has lost focus", !!st, short(await hubStatus()), st ? `focused ${st.active.focused}, visible ${st.active.visible}` : "")) {
      const nBefore = (await part()).n;
      h = await hook(fast, "Hole here, M4.", { front: CODE });
      check("D3: unfocused tab, VS Code in front: the hook returns {}", h.text === "{}", short(h.text));
      h = await hook(fast, "Undo.", { front: CHROME });
      check('D3: unfocused tab, a browser in front: bare "undo" returns {}', h.text === "{}", short(h.text));
      h = await hook(fast, "Top view.", { front: CHROME });
      check('D3: unfocused tab, a browser in front: bare "top view" returns {}', h.text === "{}", short(h.text));
      await sleep(800);
      check("D3: nothing ran in the app", (await part()).n === nBefore);
      if (st.active.visible) {
        h = await hook(fast, "Make it 2 longer.", { front: CHROME });
        const grew = await waitFor(15000, async () => {
          const q = await part();
          return q.max && near(q.max[0] - q.min[0], 98, 1e-3) ? q : null;
        });
        check("D3: on screen behind a browser, a CAD sentence is still taken", h.json?.decision === "handled" && !!grew, short(h.text), `${h.ms.toFixed(0)} ms: "${h.json?.responseText}"`);
        h = await hook(fast, "Make it 2 longer.", { front: CODE });
        check("D3: on screen with VS Code in front, the same sentence returns {}", h.text === "{}", short(h.text));
        await tool(agent, "history", { action: "undo" });
        await waitFor(15000, async () => {
          const q = await part();
          return q.max && near(q.max[0] - q.min[0], 96, 1e-3) ? true : null;
        });
      }
    }
    await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });
    await other.close();
    await page.bringToFront();
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await page.locator('[data-testid="command-input"]').focus();
    await settled();

    // ---- The agent's own tools: the scene in numbers, aiming by id, a script step, and a look.
    await agentTools(agent);

    // ---- The standard verifier, in real mode against this hub and tab.
    if (process.env.FULL_E2E_NO_VERIFY !== "1") {
      const out = spawnSync(process.execPath, [join(ROOT, "voiceos", "verify.mjs")], { cwd: ROOT, env: { ...process.env, SPOKEN_PARTS_PORT: String(PORT) }, encoding: "utf8", windowsHide: true, timeout: 300000 });
      const text = `${out.stdout ?? ""}${out.stderr ?? ""}`.trim();
      for (const line of text.split(/\r?\n/)) if (/^(FAIL|verify:)|p50/.test(line)) console.log(`  | ${line}`);
      check("voiceos/verify.mjs passes in real mode against this hub and tab", out.status === 0, text.split(/\r?\n/).filter((l) => /^FAIL/.test(l)).join(" | ").slice(0, 1500), (/verify: (?:PASS|FAIL).*/.exec(text) ?? [""])[0]);
    }

    await shot("Z-final.png");
    check("no page errors in the app", pageErrors.length === 0, short(pageErrors, 900));
    }

    // ---- The user's own reports from real dictation (also runs alone with FULL_E2E_ONLY=reports).
    await userReports(agent);
    check("no page errors during the user's reports", pageErrors.length === 0, short(pageErrors, 900));

    await page.close();
    await context.close();
  } finally {
    for (const s of servers) await s.client.close().catch(() => undefined);
    await browser.close().catch(() => undefined);
    hub.child.kill();
    await waitFor(5000, async () => (listenerPid(PORT) ? null : true));
    if (failures) {
      console.log("---- hub log (last lines) ----");
      for (const line of hub.log.join("").trim().split(/\r?\n/).slice(-20)) console.log(line);
      for (const s of servers) {
        console.log("---- server stderr (last lines) ----");
        for (const line of s.stderr.join("").trim().split(/\r?\n/).slice(-15)) console.log(line);
      }
    }
  }

  // ---- D3: with no app open, a generic tool call opens nothing and says so.
  if (listenerPid(PORT)) return void check("the hub stopped", false, `pid ${listenerPid(PORT)} still on ${PORT}`);
  const lone = await startServer();
  try {
    const t0 = performance.now();
    const r = await tool(lone, "set_view", { view: "top" });
    await sleep(1500);
    check("D3: with no app open, set_view starts nothing and says Spoken Parts is not open", r.isError && /not open/i.test(r.text ?? "") && !listenerPid(PORT), short(r.text), `${(performance.now() - t0).toFixed(0)} ms: "${short(r.text, 120)}"`);
    const u = await tool(lone, "history", { action: "undo" });
    await sleep(800);
    check("D3: with no app open, undo starts nothing either", u.isError && /not open/i.test(u.text ?? "") && !listenerPid(PORT), short(u.text));
    const hk = await hook(lone, "Undo.");
    check("D3: with no app open, the hook returns {}", hk.text === "{}" && !listenerPid(PORT), short(hk.text));
  } finally {
    await lone.client.close().catch(() => undefined);
    const stray = listenerPid(PORT);
    if (stray) {
      check("nothing was left listening on 4631", false, `pid ${stray}`);
      try {
        process.kill(stray);
      } catch {
        // Already gone.
      }
    }
  }
}

/**
 * get_part_state, round_edges by edge_ids, run_script (add, edit a param,
 * a broken script) and look, on a fresh plate, through the agent's server.
 * Runs after the demo: the verifier that follows replaces the part anyway.
 */
async function agentTools(agent) {
  let r = await tool(agent, "create_part", { shape: "plate", length: 80, width: 50, thickness: 4 });
  let p = await steps(1);
  check("tools: a fresh 80 x 50 x 4 plate", !r.isError && p.max && near(p.max[0] - p.min[0], 80, 1e-3), short(r.text));

  // The scene summary: every face and edge with an id, and the steps with their values.
  r = await tool(agent, "get_part_state", {});
  const scene = r.json?.results?.[0]?.data;
  const top = scene?.faces?.find((f) => f.side === "top");
  check("get_part_state lists faces with sides and ids", !r.isError && Array.isArray(scene?.faces) && scene.faces.length === 6 && !!top && near(top.center[2], 4, 1e-3), short(scene ?? r.text, 400), `${scene?.faces?.length} faces, ${scene?.edges?.length} edges`);
  check("get_part_state lists the steps with their values", scene?.steps?.[0]?.values?.w === 80 && scene?.steps?.[0]?.values?.t === 4, short(scene?.steps));
  const corners = (scene?.edges ?? []).filter((e) => e.classes?.includes("vertical")).map((e) => e.id);
  check("get_part_state names the four corner edges", corners.length === 4, short(scene?.edges, 400));

  // Aim by id: fillet two of the corners, chosen by number, not by the mouse.
  r = await tool(agent, "round_edges", { kind: "fillet", size: 5, edge_ids: corners.slice(0, 2).join(", ") });
  p = await steps(2);
  check("round_edges with edge_ids fillets exactly those edges", !r.isError && p.ok && p.counts[1] === 2, short(r.text), short(p.counts));

  // A face by id: a hole at the centre of the top face. The fillet renumbered the faces, so read them again.
  const again = (await tool(agent, "get_part_state", {})).json?.results?.[0]?.data;
  const topNow = again?.faces?.find((f) => f.side === "top");
  r = await tool(agent, "add_hole", { diameter: 6, face_id: topNow?.id });
  p = await steps(3);
  const centre = holesAt(p, 4).find((h) => near(h.x, 0, 0.05) && near(h.y, 0, 0.05));
  check("add_hole with face_id drills at that face's centre", !r.isError && p.ok && !!centre && near(centre.r, 3, 0.01), short(r.text), short(holesAt(p, 4)));

  // A script step: a round boss on the top face, its sizes in params.
  const code = "return makeCylinder(params.r, params.h, [params.x, 0, 4]);";
  r = await tool(agent, "run_script", { name: "boss", code, params: { r: 6, h: 10, x: 25 } });
  p = await steps(4);
  check("run_script adds a step and the part grows by the boss", !r.isError && p.ok && p.kinds[3] === "script" && near(p.max[2], 14, 1e-3), short(r.text), `max z ${p.max?.[2]}`);
  const z = p.max[2];

  // Its param changes like any other number, and the step reruns.
  r = await tool(agent, "edit_feature", { action: "change", step: 4, script_param: "h", value: 16 });
  p = await waitFor(20000, async () => {
    const q = await part();
    return q.max && near(q.max[2], 20, 1e-3) ? q : null;
  });
  check("edit_feature changes a script param and the script reruns", !r.isError && !!p && p.n === 4, short(r.text), `max z ${p?.max?.[2]} (was ${z})`);

  // A broken script fails with the reason, and nothing changes.
  r = await tool(agent, "run_script", { name: "broken", code: "return drawNothing(3);" });
  p = await part();
  check("a broken script fails with the reason and changes nothing", r.isError && /script failed/i.test(r.text ?? "") && /drawNothing/.test(r.text ?? "") && p.n === 4, short(r.text));
  r = await tool(agent, "run_script", { name: "empty", code: "const a = 1;" });
  check("a script that returns no solid says so", r.isError && /returned nothing/i.test(r.text ?? ""), short(r.text));
  r = await tool(agent, "run_script", { name: "reuse", code: "const b = makeBox([-30, -5, 4], [-20, 5, 8]); const moved = b.translate(0, 10, 0); return b;" });
  check("a script that reuses a freed shape is told to clone it", r.isError && /\.clone\(\)/.test(r.text ?? ""), short(r.text));

  // Text: the kernel loads a font, so a script can engrave letters into the top.
  const solid = (await part()).volume;
  r = await tool(agent, "run_script", { name: "label", mode: "cut", code: 'return drawText("V2", { fontSize: 10 }).translate(-28, -4).sketchOnPlane("XY", 4).extrude(-1);' });
  p = await steps(5);
  check("run_script engraves text into the top face", !r.isError && p.ok && p.volume < solid - 5 && near(p.max[2], 20, 1e-3), short(r.text), `volume ${solid.toFixed(0)} -> ${p.volume.toFixed(0)}`);
  await tool(agent, "history", { action: "undo" });
  p = await steps(4);

  // Look: a picture of the part, as an image block, from the iso view.
  r = await tool(agent, "look", { view: "iso" });
  const img = r.images?.[0];
  const bytes = img ? Buffer.from(img.data, "base64") : Buffer.alloc(0);
  check("look returns a JPEG picture of the part", !r.isError && img?.mimeType === "image/jpeg" && bytes.length > 2000 && bytes[0] === 0xff && bytes[1] === 0xd8, short(r.text), `${bytes.length} bytes`);
  check("look sends the picture only as an image block", !(r.text ?? "").includes("base64"), short(r.text));
  await shot("T-agent-tools.png");

  // Turning the view: the camera goes a quarter turn around the part, and the part stays as it was.
  const camera = () => page.evaluate(() => window.spokenParts.viewport.debug.camera());
  const azimuth = (c) => (Math.atan2(c.position[1] - c.target[1], c.position[0] - c.target[0]) * 180) / Math.PI;
  const before = await camera();
  r = await tool(agent, "set_view", { rotate: "left", degrees: 90 });
  await settled();
  const after = await camera();
  const turned = ((azimuth(after) - azimuth(before) + 540) % 360) - 180;
  p = await part();
  check("set_view rotate turns the camera 90 degrees around the part", !r.isError && near(turned, 90, 1) && p.n === 4, short(r.text), `turned ${turned.toFixed(1)}°`);

  // Turning the part: a quarter turn about X stands the 80 x 50 x 20 part on its side, set back down, as a step.
  r = await tool(agent, "rotate_part", { degrees: 90, axis: "x" });
  p = await steps(5);
  const size = (q) => q.max.map((v, i) => v - q.min[i]);
  let sz = size(p);
  check(
    "rotate_part turns the part about X and sets it back down",
    !r.isError && p.ok && p.kinds[4] === "rotate" && near(sz[0], 80, 0.01) && near(sz[1], 20, 0.01) && near(sz[2], 50, 0.01) && near(p.min[2], 0, 1e-3) && near(p.min[1] + p.max[1], 0, 1e-3),
    short(r.text),
    `size ${sz.map((v) => v.toFixed(2)).join(" × ")}`,
  );
  const owners = await page.evaluate(() => window.spokenParts.session.geometry.faceStep);
  check("after a turn every face still belongs to the step that made it", owners.includes(0) && owners.includes(2) && owners.includes(3) && !owners.includes(4), short(owners, 300));

  // The same turn said in words joins the one before: one step, half a turn, lying flat again.
  r = await tool(agent, "run_cad_command", { command: "rotate it 90 degrees about x" });
  p = await waitFor(20000, async () => {
    const q = await part();
    return q.max && near(q.max[2] - q.min[2], 20, 0.01) ? q : null;
  });
  sz = p ? size(p) : [];
  check("a second turn about the same axis joins the first", !r.isError && !!p && p.n === 5 && near(sz[1], 50, 0.01), short(r.text), `size ${sz.map((v) => v.toFixed(2)).join(" × ")}`);

  // A slot spins in place.
  await tool(agent, "history", { action: "undo", count: 2 });
  p = await steps(4);
  r = await tool(agent, "add_cutout", { kind: "slot", length: 16, width: 5, where: "xy", x: -22, y: 0 });
  p = await steps(5);
  r = await tool(agent, "rotate_part", { degrees: 90, feature: "slot" });
  p = await waitFor(20000, async () => {
    const q = await page.evaluate(() => window.spokenParts.session.features.at(-1));
    return q?.kind === "slot" && q.ang === 90 ? q : null;
  });
  const built = await part();
  check("rotate_part spins a slot in place", !r.isError && !!p && built.ok && built.n === 5, short(r.text), short(p));

  // Objects: the boss made by run_script (step 4) is its own thing, so it can be changed after it is made.
  await tool(agent, "history", { action: "undo" });
  await tool(agent, "history", { action: "undo" });
  p = await steps(4);
  const objectOf = async () => (await tool(agent, "get_part_state", {})).json?.results?.[0]?.data?.objects?.[0];
  let o = await objectOf();
  check("get_part_state lists the boss as an object", o?.step === 4 && o?.name === "boss" && o?.mode === "add", short(o));
  const mid = (q, i) => (q.min[i] + q.max[i]) / 2;
  const ext = (q, i) => q.max[i] - q.min[i];

  r = await tool(agent, "edit_feature", { action: "move", step: 4, direction: "left", distance: 10 });
  await settled();
  o = await objectOf();
  check("edit_feature moves an object", !r.isError && !!o?.min && near(mid(o, 0), 15, 0.05) && (await part()).n === 4, short(r.text), short(o));

  r = await tool(agent, "edit_feature", { action: "move", step: 4, direction: "lower", distance: 2 });
  p = await waitFor(20000, async () => {
    const q = await part();
    return q.max && near(q.max[2], 18, 1e-3) ? q : null;
  });
  check("edit_feature lowers an object into the part", !r.isError && !!p, short(r.text), `max z ${p?.max?.[2]}`);
  r = await tool(agent, "edit_feature", { action: "move", step: 4, direction: "raise", distance: 30 });
  p = await part();
  check("an object moved off the part is refused, and says why", r.isError && /does not touch/i.test(r.text ?? "") && near(p.max[2], 18, 1e-3), short(r.text));

  r = await tool(agent, "run_script", { step: 4, code: "return makeBox([params.x - 5, -5, 4], [params.x + 5, 5, 4 + params.h]);" });
  await settled();
  o = await objectOf();
  p = await part();
  check("run_script with step replaces an object's code in place, keeping its move", !r.isError && p.n === 4 && p.ok && near(ext(o, 0), 10, 0.05) && near(mid(o, 0), 15, 0.05) && near(p.max[2], 18, 1e-3), short(r.text), short(o));

  r = await tool(agent, "rotate_part", { degrees: 45, feature: "object" });
  await settled();
  o = await objectOf();
  check("rotate_part turns an object about its own middle", !r.isError && near(ext(o, 0), 10 * Math.SQRT2, 0.05) && near(mid(o, 0), 15, 0.05), short(r.text), short(o));

  r = await tool(agent, "pattern_feature", { count_x: 1, count_y: 2, spacing_y: 15, feature: "object" });
  await settled();
  o = await objectOf();
  p = await part();
  check("pattern_feature repeats an object, as part of the object", !r.isError && p.n === 4 && p.counts[3] === 2 && near(ext(o, 1), 10 * Math.SQRT2 + 15, 0.05), short(r.text), short(o));

  r = await tool(agent, "pattern_feature", { mirror: "x", feature: "object" });
  await settled();
  o = await objectOf();
  p = await part();
  check("pattern_feature mirrors an object to the other side", !r.isError && p.ok && p.counts[3] === 4 && near(o.min[0], -15 - 5 * Math.SQRT2, 0.05), short(r.text), short(o));
  await shot("T-objects.png");

  // Many pieces in one pass, and a script that runs past the limit is told how to be faster.
  let prior = await part();
  r = await tool(agent, "run_script", { name: "posts", code: "const ps = []; for (const x of [-30, -20, -10]) ps.push(makeCylinder(2, 6, [x, -18, 4])); return fuseAll(ps);" });
  p = await steps(prior.n + 1);
  check("run_script fuses many pieces at once with fuseAll", !r.isError && p.ok && p.volume > prior.volume + 200, short(r.text), `volume ${prior.volume.toFixed(0)} -> ${p.volume.toFixed(0)}`);
  prior = p;
  r = await tool(agent, "run_script", { name: "forever", code: "while (true) {} return base;" });
  p = await part();
  check("a script past the time limit is stopped and told to use fuseAll", r.isError && /fuseAll/.test(r.text ?? "") && p.n === prior.n, short(r.text), `${(r.ms / 1000).toFixed(1)} s`);

}

const plainWords = (s) => (s ?? "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/**
 * One sentence into the focused command bar, the way dictation arrives: all at once
 * (`burst: false`, a paste) or as a fast burst of keys (`burst: true`, 8 ms a key).
 * Waits for the bar to show the answer to these words, and times it.
 */
async function bar(text, { burst = false, timeout = 40000 } = {}) {
  const t0 = performance.now();
  if (burst) {
    await page.locator('[data-testid="command-input"]').focus();
    await page.keyboard.type(text, { delay: 8 });
  } else await dictate(text);
  const want = plainWords(text);
  const done = await waitFor(
    timeout,
    () =>
      page.evaluate((w) => {
        const r = document.querySelector('[data-testid="command-result"]');
        if (!r || r.getAttribute("data-phase") !== "done") return null;
        const heard = (r.querySelector(".heard-text")?.textContent ?? "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
        if (heard !== w) return null;
        return { say: document.querySelector('[data-testid="outcome-say"]')?.textContent ?? "", ok: r.getAttribute("data-ok") === "true", heardAs: r.querySelector('[data-testid="heard-as"]')?.textContent ?? "" };
      }, want),
    40,
  );
  const ms = performance.now() - t0;
  return done ? { ...done, ms } : { say: await outcomeSay(), ok: false, heardAs: "", ms, timedOut: true };
}

const shelf = () => page.evaluate(() => window.spokenParts.session.parts());
const tabs = () => page.evaluate(() => [...document.querySelectorAll('[data-testid="part-tab"]')].map((b) => ({ open: b.getAttribute("data-open") === "true", text: b.textContent })));
const sizeOf = (q) => (q.max ? q.max.map((v, i) => Math.round((v - q.min[i]) * 1000) / 1000) : []);

/**
 * The user's reports from real VoiceOS dictation on demo day, typed into the
 * command bar the way dictation arrives, on a clean shelf.
 */
async function userReports(agent) {
  // A clean shelf: one empty part.
  for (let i = 0; i < 20 && (await shelf()).items.length > 1; i++) await tool(agent, "run_cad_command", { command: "delete part 1" });
  if ((await part()).n) await tool(agent, "history", { action: "start_over" });
  check("reports: the shelf starts with one empty part", (await shelf()).items.length === 1 && (await part()).n === 0, short(await shelf()));
  await page.mouse.click(stage.x + 6, stage.y + stage.height - 6);
  await settled();

  // 1. One misheard word must not break a command.
  let r = await bar("Startup plate 96x64 3 thick", { burst: true });
  let p = await steps(1);
  check('reports: misheard "Startup plate 96x64 3 thick" makes a 96 x 64 x 3 plate', r.ok && p.ok && sizeOf(p).join() === "96,64,3", `${short(r)} size ${sizeOf(p)}`, `${r.ms.toFixed(0)} ms: "${r.say}"`);
  check("reports: the bar shows what the words were understood as", /understood as/i.test(r.heardAs) && /start a plate/i.test(r.heardAs) && /96/.test(r.heardAs), short(r.heardAs), r.heardAs);
  await shot("R1-misheard-startup-plate.png");

  // Steps on part 1, so opening it later has something to bring back.
  await view(agent, "top");
  await pointAt([-30, -20, 3]);
  r = await bar("hole here M4");
  p = await steps(2);
  check("reports: part 1 gets an M4 hole", r.ok && p.ok, short(r));

  // 2. A new part never throws the old one away.
  r = await bar("start a plate 50 by 50 2 thick");
  p = await waitFor(20000, async () => {
    const q = await part();
    return q.max && sizeOf(q).join() === "50,50,2" ? q : null;
  });
  await settled();
  let s = await shelf();
  check("reports: a second plate opens as part 2", r.ok && !!p && s.items.length === 2 && s.index === 1, `${short(r)} shelf ${short(s)}`, `"${r.say}"`);
  check("reports: the first plate is kept on the shelf with its steps", /96 by 64/.test(s.items[0]?.name ?? "") && s.items[0]?.steps === 2 && /part 1 is kept/i.test(r.say), short(s));
  const strip = await tabs();
  check("reports: the parts strip shows two parts, the new one open", strip.length === 2 && strip[1].open && !strip[0].open, short(strip), strip.map((t) => t.text).join(" | "));
  await shot("R2-two-parts.png");
  r = await bar("open part 1");
  p = await waitFor(20000, async () => {
    const q = await part();
    return q.max && sizeOf(q).join() === "96,64,3" && q.n === 2 ? q : null;
  });
  await settled();
  s = await shelf();
  check('reports: "open part 1" brings back 96 x 64 x 3 with its hole', r.ok && !!p && s.index === 0 && through(p, -30, -20), `${short(r)} ${short(sizeOf(await part()))}`, `"${r.say}"`);
  await shot("R3-open-part-1.png");

  // 3. The gaps a judge will hit.
  r = await bar("make it thicker");
  p = await waitFor(20000, async () => {
    const q = await part();
    return q.max && sizeOf(q)[2] > 3 + 1e-3 ? q : null;
  });
  await settled();
  const t = p ? sizeOf(p)[2] : NaN;
  check('reports: "make it thicker" with no number thickens the plate and says the new size', r.ok && !!p && new RegExp(`\\b${String(t).replace(".", "\\.")}\\b`).test(r.say), `${short(r)} thickness ${t}`, `3 -> ${t} mm: "${r.say}"`);
  check('reports: after "make it thicker" the hole still goes through', !!p && p.ok && through(p, -30, -20), short(p && holesAt(p, p.max[2])));
  let z = p?.max[2] ?? 3;
  let n = (await part()).n;

  await pointAt([30, -20, z]);
  r = await bar("hole here M4");
  p = await steps(n + 1);
  check("reports: a second M4 hole where the mouse is", r.ok && through(p, 30, -20), short(r));
  await pointAt([30, 20, z]);
  r = await bar("another one here");
  p = await steps(n + 2);
  const m4 = holesAt(p, z).find((c) => near(c.x, -30, 0.6) && near(c.y, -20, 0.6));
  const again = holesAt(p, z).find((c) => near(c.x, 30, 0.6) && near(c.y, 20, 0.6));
  check('reports: "another one here" with the mouse moved makes the same hole there', r.ok && through(p, 30, 20) && !!m4 && !!again && near(again.r, m4.r, 0.01), `${short(r)} ${short(holesAt(p, z))}`, `"${r.say}"`);
  await shot("R4-another-one-here.png");

  r = await bar("get rid of that");
  p = await steps(n + 1);
  check('reports: "get rid of that" removes the newest hole and keeps the rest', r.ok && !holesAt(p, z).some((c) => near(c.x, 30, 0.6) && near(c.y, 20, 0.6)) && through(p, 30, -20) && through(p, -30, -20), `${short(r)} ${short(holesAt(p, z))}`, `"${r.say}"`);

  await pointAt([0, 15, z]);
  r = await bar("a small hole here");
  p = await steps(n + 2);
  const small = holesAt(p, z).find((c) => near(c.x, 0, 0.6) && near(c.y, 15, 0.6));
  check('reports: "a small hole here" drills a small hole (M3 or less) where the mouse is', r.ok && !!small && small.r < (m4?.r ?? 2.2) && through(p, 0, 15), `${short(r)} ${short(small)}`, small ? `r ${small.r.toFixed(2)}: "${r.say}"` : "");

  await pointAt([-30, 20, z]);
  r = await bar("put a hole on the top");
  p = await steps(n + 3);
  const top = holesAt(p, p.max[2]).find((c) => near(c.x, -30, 0.6) && near(c.y, 20, 0.6));
  check('reports: "put a hole on the top" drills into the top face', r.ok && p.ok && !!top, `${short(r)} ${short(holesAt(p, p.max[2]))}`, `"${r.say}"`);
  await shot("R5-gaps.png");

  // 4. A kit hole grid on a 160 by 120 plate, then the slow questions, timed.
  r = await bar("start a plate 160 by 120 3 thick");
  p = await waitFor(20000, async () => {
    const q = await part();
    return q.max && sizeOf(q).join() === "160,120,3" ? q : null;
  });
  await settled();
  s = await shelf();
  check("reports: a 160 x 120 plate opens as part 3, the other two kept", r.ok && !!p && s.items.length === 3 && s.index === 2, `${short(r)} ${short(s)}`);
  await view(agent, "top");
  await pointAt([0, 0, 3]);
  r = await bar("add the kit hole pattern to this face");
  p = await steps(2, 60000);
  const kitHoles = holesAt(p, 3).length;
  check("reports: the kit hole grid goes on the 160 x 120 plate", r.ok && p.ok && kitHoles >= 20, `${short(r)} ${kitHoles} holes`, `${kitHoles} holes in ${r.ms.toFixed(0)} ms: "${r.say}"`);
  await shot("R6-kit-grid.png");
  r = await bar("what is the smallest wall", { timeout: 60000 });
  check('reports: "what is the smallest wall" on the kit grid answers in millimetres', r.ok && /\d/.test(r.say) && /millimet|mm/i.test(r.say), short(r), `${r.ms.toFixed(0)} ms: "${r.say}"`);
  const wallMs = r.ms;
  r = await bar("export the STL", { timeout: 60000 });
  const stlPath = join(EXPORTS, "plate-160x120x3.stl");
  const stl = existsSync(stlPath) ? parseStl(readFileSync(stlPath)) : null;
  check('reports: "export the STL" of the kit grid writes a real STL', r.ok && /saved|exported/i.test(r.say) && /\.stl\b/i.test(r.say) && !!stl && stl.triangles > 100, `${short(r)} ${short(stl)} ${stlPath}`, `${r.ms.toFixed(0)} ms, ${stl?.triangles} triangles: "${r.say}"`);
  const stlMs = r.ms;
  console.log(`timing kit grid: smallest wall ${wallMs.toFixed(0)} ms, STL export ${stlMs.toFixed(0)} ms`);
  await shot("R7-kit-export.png");

  // The stage fallback keys refill the open part in place: pressing one again and again never fills the shelf.
  const before = (await shelf()).items.length;
  for (let i = 0; i < 3; i++) {
    await page.keyboard.press("Control+Alt+Digit2");
    await waitFor(20000, async () => {
      const q = await part();
      return q.kinds.join() === "plate,hole" && q.max && sizeOf(q).join() === "96,64,3" ? q : null;
    });
    await settled();
    await sleep(300);
  }
  p = await part();
  s = await shelf();
  check("reports: Ctrl+Alt+2 three times refills the open part, the shelf stays the same", s.items.length === before && p.kinds.join() === "plate,hole" && sizeOf(p).join() === "96,64,3", `${short(s)} ${short(p.kinds)} ${sizeOf(p)}`, `${s.items.length} parts`);
}

function grid() {
  return [
    [-24, -16],
    [24, -16],
    [-24, 16],
    [24, 16],
  ];
}

try {
  await main();
} catch (err) {
  check("full e2e", false, err?.stack ?? String(err));
}
const fmt = (v) => (Number.isFinite(v) ? `${v.toFixed(0)} ms` : "n/a");
for (const [route, list] of Object.entries(latency)) console.log(`latency ${route.padEnd(12)} n=${String(list.length).padStart(3)}  p50 ${fmt(pct(list, 50))}  p95 ${fmt(pct(list, 95))}  max ${fmt(Math.max(...list))}`);
if (failed.length) console.log(`failed: ${failed.join(" | ")}`);
console.log(`full e2e: ${failures ? "FAIL" : "PASS"} (${passes} passed, ${failures} failed). Screenshots: ${OUT}`);
process.exit(failures ? 1 : 0);
