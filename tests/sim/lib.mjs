// Shared plumbing for the VoiceOS simulator: processes, the page, geometry reads.
// Adapted from tests/e2e/full.e2e.mjs so both tests read the part the same way.

import { spawn, spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const HERE = dirname(fileURLToPath(import.meta.url));
export const ROOT = resolve(HERE, "..", "..");
export const OUT = join(ROOT, "tests", "out", "sim");
export const EXPORTS = join(OUT, "exports");
export const FOLDER = join(ROOT, "voiceos", "integration");
export const PORT = 4632;
export const PROXY_PORT = 5296;
export const BUN = process.env.VOICEOS_BUN || "C:\\Program Files\\VoiceOS\\resources\\bun-runtime\\bun.exe";

export const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));
export const near = (a, b, tol) => Math.abs(a - b) <= tol;
export const short = (v, n = 260) => {
  const s = typeof v === "string" ? v : JSON.stringify(v);
  return s && s.length > n ? `${s.slice(0, n)}...` : s;
};

export function pct(list, p) {
  if (!list.length) return NaN;
  const s = [...list].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
}

export async function waitFor(ms, test, every = 120) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await test().catch(() => null);
    if (v) return v;
    if (Date.now() > end) return null;
    await sleep(every);
  }
}

// ------------------------------------------------------------------ processes

export function listenerPid(port) {
  const out = spawnSync("netstat", ["-ano", "-p", "tcp"], { encoding: "utf8", windowsHide: true }).stdout ?? "";
  const line = out.split(/\r?\n/).find((l) => /LISTENING/.test(l) && new RegExp(`:${port}\\s`).test(l));
  const pid = line ? Number(line.trim().split(/\s+/).pop()) : NaN;
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

export async function hubStatus(port = PORT) {
  const res = await fetch(`http://127.0.0.1:${port}/api/status`, { headers: { "x-spoken-parts": "1" }, signal: AbortSignal.timeout(2000) });
  return res.json();
}

export function startHub() {
  const log = [];
  const child = spawn(process.execPath, [join(ROOT, "server", "hub.mjs"), "--port", String(PORT)], {
    cwd: ROOT,
    env: { ...process.env, SPOKEN_PARTS_EXPORT_DIR: EXPORTS, SPOKEN_PARTS_NO_OPEN: "1" },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  child.stdout.on("data", (c) => log.push(String(c)));
  child.stderr.on("data", (c) => log.push(String(c)));
  return { child, log };
}

/** The environment VoiceOS gives the integration: its own, plus each preference as an env var. */
export function serverEnv(prefs = {}, port = PORT) {
  return {
    ...process.env,
    SPOKEN_PARTS_PORT: String(port),
    SPOKEN_PARTS_ROOT: ROOT,
    SPOKEN_PARTS_NO_OPEN: "1",
    SPOKEN_PARTS_EXPORT_DIR: EXPORTS,
    ...prefs,
  };
}

/** The integration server launched as VoiceOS launches it: its bun, "server.ts", cwd = the integration folder. */
export async function startServer(name, prefs = {}, port = PORT) {
  const stderr = [];
  const transport = new StdioClientTransport({ command: BUN, args: ["server.ts"], cwd: FOLDER, env: serverEnv(prefs, port), stderr: "pipe" });
  transport.stderr?.on("data", (c) => stderr.push(String(c)));
  const client = new Client({ name: "voiceos-sim", version: "1.0.0" });
  await client.connect(transport);
  const { tools } = await client.listTools();
  return { name, client, stderr, tools, prefs };
}

export const readTool = (result) => {
  const text = Array.isArray(result?.content) ? result.content.find((c) => c?.type === "text")?.text : undefined;
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { text, json, isError: !!result?.isError };
};

// ------------------------------------------------------------------ the page

/** Everything that reads or drives one browser tab of the app. */
export function pageKit(page) {
  const kit = {
    page,
    stage: null,
    async boot(url) {
      await page.goto(url);
      await kit.ready();
    },
    async ready() {
      await page.waitForFunction(() => !!window.spokenParts?.viewport, null, { timeout: 60000 });
      await page.waitForFunction(() => !document.querySelector('[data-testid="latency"] .spinner'), null, { timeout: 120000 });
      kit.stage = await page.locator('[data-testid="viewport"]').boundingBox();
      // Records the moment the part on screen changes, so latency is measured to the frame, not to the next poll.
      await page.evaluate(() => {
        if (window.__sim) return;
        window.__sim = { geomAt: 0, geom: null, sayAt: 0, say: "" };
        const loop = () => {
          const g = window.spokenParts?.session?.geometry ?? null;
          if (g !== window.__sim.geom) {
            window.__sim.geom = g;
            window.__sim.geomAt = Date.now();
          }
          const say = document.querySelector('[data-testid="outcome-say"]')?.textContent ?? "";
          if (say !== window.__sim.say) {
            window.__sim.say = say;
            window.__sim.sayAt = Date.now();
          }
          requestAnimationFrame(loop);
        };
        loop();
      });
    },
    part: () =>
      page.evaluate(() => {
        const s = window.spokenParts.session;
        const g = s.geometry;
        const circles = g ? g.edges.filter((e) => e.type === "circle" && e.closed && e.center && e.r).map((e) => ({ x: e.center[0], y: e.center[1], z: e.center[2], r: e.r })) : [];
        return {
          n: s.features.length,
          kinds: s.features.map((f) => f.kind),
          features: JSON.parse(JSON.stringify(s.features)),
          ok: s.steps.length === s.features.length && s.steps.every((x) => x.ok),
          errors: s.steps.filter((x) => !x.ok).map((x) => x.error),
          counts: s.steps.map((x) => x.count ?? null),
          min: g ? [...g.min] : null,
          max: g ? [...g.max] : null,
          size: g ? [g.max[0] - g.min[0], g.max[1] - g.min[1], g.max[2] - g.min[2]] : null,
          volume: g ? g.volume : 0,
          circles,
        };
      }),
    marks: () => page.evaluate(() => ({ geomAt: window.__sim?.geomAt ?? 0, sayAt: window.__sim?.sayAt ?? 0, say: window.__sim?.say ?? "" })),
    async settled() {
      await sleep(50);
      await page.waitForFunction(() => window.spokenParts.viewport?.debug.settled(), null, { timeout: 15000 }).catch(() => undefined);
      await sleep(50);
    },
    project: (pt) => page.evaluate((q) => window.spokenParts.viewport.debug.project(q), pt),
    pickAt: (x, y) => page.evaluate(([a, b]) => window.spokenParts.viewport.debug.pickAt(a, b), [x, y]),
    camera: () => page.evaluate(() => window.spokenParts.viewport.debug.camera()),
    hovered: () => page.evaluate(() => window.spokenParts.viewport.getPointer(0).hover),
    selection: () => page.evaluate(() => window.spokenParts.viewport.getSelection()),
    clearSelection: () => page.evaluate(() => window.spokenParts.viewport.setSelection({ faces: [], edges: [] })),
    display: () => page.evaluate(() => window.spokenParts.viewport.getOptions().display),
    section: () => page.evaluate(() => document.querySelector('button[aria-label="Section"]')?.getAttribute("aria-pressed") === "true"),
    outcomeSay: () => page.evaluate(() => document.querySelector('[data-testid="outcome-say"]')?.textContent ?? ""),
    async pointAt(pt, restMs = 600) {
      await kit.settled();
      const s = await kit.project(pt);
      await page.mouse.move(kit.stage.x + s.x - 30, kit.stage.y + s.y - 14);
      await page.mouse.move(kit.stage.x + s.x, kit.stage.y + s.y, { steps: 6 });
      await sleep(restMs);
      return s;
    },
    /** Off the part: the empty corner of the viewport. */
    async moveAway() {
      await page.mouse.move(kit.stage.x + 12, kit.stage.y + kit.stage.height - 90, { steps: 6 });
    },
    async shot(path) {
      await kit.settled();
      await page.screenshot({ path });
    },
  };
  return kit;
}

// ------------------------------------------------------------------ files

export function parseStl(buf) {
  if (buf.length >= 84) {
    const n = buf.readUInt32LE(80);
    if (84 + n * 50 === buf.length) return { kind: "binary", triangles: n };
  }
  const text = buf.toString("latin1");
  if (/^\s*solid/.test(text)) return { kind: "ascii", triangles: (text.match(/\bfacet normal\b/g) ?? []).length };
  return { kind: "unknown", triangles: 0 };
}

export function parseDxf(text) {
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  const ents = [];
  let inEntities = false;
  let cur = null;
  for (let i = 0; i + 1 < lines.length; i += 2) {
    const code = Number(lines[i]);
    const value = lines[i + 1];
    if (code === 2 && value === "ENTITIES") inEntities = true;
    if (!inEntities) continue;
    if (code === 0) {
      if (cur) ents.push(cur);
      cur = value === "ENDSEC" ? null : { type: value, xs: [], ys: [], r: null };
      if (value === "ENDSEC") inEntities = false;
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
  return { entities: ents, circles: ents.filter((e) => e.type === "CIRCLE"), size: xs.length ? [Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)] : [0, 0] };
}

// ------------------------------------------------------------------ geometry helpers

export function holesAt(p, z) {
  return p.circles.filter((c) => near(c.z, z, 0.02)).map((c) => ({ x: Math.round(c.x * 100) / 100, y: Math.round(c.y * 100) / 100, r: c.r }));
}
export function through(p, x, y, tol = 0.6) {
  if (!p.max) return false;
  const top = holesAt(p, p.max[2]).some((h) => near(h.x, x, tol) && near(h.y, y, tol));
  const bottom = holesAt(p, p.min[2]).some((h) => near(h.x, x, tol) && near(h.y, y, tol));
  return top && bottom;
}
/** Distinct through holes (open top and bottom), by centre. */
export function throughHoles(p) {
  if (!p.max) return [];
  const top = holesAt(p, p.max[2]);
  return top.filter((h) => holesAt(p, p.min[2]).some((b) => near(b.x, h.x, 0.05) && near(b.y, h.y, 0.05)));
}
