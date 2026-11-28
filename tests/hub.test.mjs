// End-to-end checks for server/hub.mjs. No test framework:
//
//   node tests/hub.test.mjs
//
// The script starts the hub on port 4599, plays a browser tab with `ws` and
// the VoiceOS integration with fetch(), prints one PASS/FAIL line per check
// and exits 0 or 1.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import WebSocket from "ws";
import { DEFAULT_PORT, PROTOCOL, parseArgs, probeHub, safeFileName, startHub, validateExec, validateMark } from "../server/hub.mjs";

const PORT = 4599;
const BASE = `http://127.0.0.1:${PORT}`;
const WS_URL = `ws://127.0.0.1:${PORT}/ws`;
const H = { "x-spoken-parts": "1" };
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(ROOT, "tests", "out", "hub");
const DIST = path.join(ROOT, "tests", "out", "hub-dist");
const SECRET = path.join(ROOT, "tests", "out", "hub-secret.txt");
const HUB_SCRIPT = path.join(ROOT, "server", "hub.mjs");
const INTEGRATION = path.join(ROOT, "voiceos", "integration");
// The runtime VoiceOS itself uses for an integration; Node runs the same bundled file when it is not installed.
const VOICEOS_BUN = process.env.VOICEOS_BUN || (process.platform === "win32" ? "C:\\Program Files\\VoiceOS\\resources\\bun-runtime\\bun.exe" : "/Applications/VoiceOS.app/Contents/Resources/bun-runtime/bun");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// -------------------------------------------------------------------- harness

let passed = 0;
let failed = 0;
const cleanups = [];

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`PASS  ${name}`);
  } catch (err) {
    failed++;
    let text = err instanceof Error ? (err.stack ?? err.message) : String(err);
    if (err instanceof Error && err.cause) text += `\ncause: ${err.cause.stack ?? err.cause}`;
    console.log(`FAIL  ${name}\n      ${text.split("\n").join("\n      ")}`);
  } finally {
    while (cleanups.length > 0) {
      const cleanup = cleanups.pop();
      try {
        await cleanup();
      } catch {
        // A failed cleanup must not hide the result of the check.
      }
    }
  }
}

async function waitFor(what, fn, ms = 3000) {
  const end = Date.now() + ms;
  let last;
  for (;;) {
    last = await fn();
    if (last) return last;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(15);
  }
}

// -------------------------------------------------------------------- the VoiceOS side

async function getStatus() {
  const res = await fetch(`${BASE}/api/status`, { headers: H });
  assert.equal(res.status, 200);
  return res.json();
}

async function exec(body, init = {}) {
  const res = await fetch(`${BASE}/api/exec`, {
    method: "POST",
    headers: { ...H, "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
    ...init,
  });
  return { status: res.status, body: await res.json(), headers: res.headers };
}

/** POST /api/mark. `body` may be an object, a raw string, or undefined for no body at all. */
async function mark(body, init = {}) {
  const res = await fetch(`${BASE}/api/mark`, {
    method: "POST",
    headers: body === undefined ? H : { ...H, "content-type": "application/json" },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    ...init,
  });
  return { status: res.status, body: await res.json(), headers: res.headers };
}

async function saveFile(name, bytes) {
  const res = await fetch(`${BASE}/api/files?name=${name}`, { method: "POST", headers: H, body: bytes });
  return { status: res.status, body: await res.json() };
}

/** A request with full control of the path and headers, which fetch() would tidy up. */
function rawRequest({ method = "GET", path: rawPath, headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: PORT, method, path: rawPath, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.setTimeout(5000, () => req.destroy(new Error("raw request timed out")));
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function noCors(headers) {
  const names = typeof headers.keys === "function" ? [...headers.keys()] : Object.keys(headers);
  const cors = names.filter((n) => n.toLowerCase().startsWith("access-control-"));
  assert.deepEqual(cors, [], "the hub must not send CORS headers");
}

// -------------------------------------------------------------------- the browser side

const part = (name) => ({
  name,
  steps: [{ n: 1, title: "Plate", detail: "96 x 64 x 3 mm", ok: true }],
  size: [96, 64, 3],
  volume: 18432,
  material: "aluminium",
  kit: "gobilda",
});
const POINTER = { kind: "face", desc: "top face", point: [10, 5, 3], selectedFaces: 0, selectedEdges: 2 };

class FakeTab {
  constructor(name) {
    this.name = name;
    this.inbox = [];
    this.seen = [];
    this.waiters = [];
    this.closed = false;
  }

  static async open(name, { hello = true, tabId, wsOptions } = {}) {
    const tab = new FakeTab(name);
    tab.ws = new WebSocket(WS_URL, wsOptions);
    tab.ws.on("message", (raw) => tab.push(JSON.parse(raw.toString("utf8"))));
    tab.gone = new Promise((resolve) => {
      tab.ws.on("close", () => {
        tab.closed = true;
        resolve();
      });
    });
    await new Promise((resolve, reject) => {
      tab.ws.once("open", resolve);
      tab.ws.once("error", reject);
    });
    tab.ws.on("error", () => {});
    cleanups.push(() => tab.close());
    tab.hubHello = await tab.next((m) => m.t === "hello");
    if (hello) tab.send({ t: "hello", tabId: tabId ?? `tab-${name}` });
    return tab;
  }

  push(message) {
    this.seen.push(message);
    const i = this.waiters.findIndex((w) => w.match(message));
    if (i >= 0) {
      const [waiter] = this.waiters.splice(i, 1);
      clearTimeout(waiter.timer);
      waiter.resolve(message);
    } else {
      this.inbox.push(message);
    }
  }

  /** The next message that matches, whether it already arrived or not. */
  next(match = () => true, ms = 3000) {
    const i = this.inbox.findIndex(match);
    if (i >= 0) return Promise.resolve(this.inbox.splice(i, 1)[0]);
    return new Promise((resolve, reject) => {
      const waiter = { match, resolve };
      waiter.timer = setTimeout(() => {
        this.waiters.splice(this.waiters.indexOf(waiter), 1);
        reject(new Error(`tab ${this.name}: no matching message within ${ms} ms`));
      }, ms);
      this.waiters.push(waiter);
    });
  }

  nextExec(ms) {
    return this.next((m) => m.t === "exec", ms);
  }

  nextMark(ms) {
    return this.next((m) => m.t === "mark", ms);
  }

  marksSeen() {
    return this.seen.filter((m) => m.t === "mark");
  }

  execsSeen() {
    return this.seen.filter((m) => m.t === "exec");
  }

  send(message) {
    this.ws.send(JSON.stringify(message));
  }

  status({ focused, visible = true, pointer = null, partName = this.name }) {
    this.send({ t: "status", focused, visible, part: part(partName), pointer });
  }

  reply(request, results, state = part(this.name)) {
    this.send({ t: "result", id: request.id, results, state });
  }

  close() {
    if (this.closed) return Promise.resolve();
    this.ws.terminate();
    return this.gone;
  }
}

/** Tries a WebSocket handshake and reports how it went. */
function handshake(url, options) {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, options);
    ws.on("open", () => {
      ws.terminate();
      resolve({ open: true });
    });
    ws.on("unexpected-response", (_req, res) => {
      res.resume();
      resolve({ open: false, status: res.statusCode });
    });
    ws.on("error", (err) => resolve({ open: false, error: String(err?.message ?? err) }));
  });
}

async function activeName() {
  const status = await getStatus();
  return status.active ? status.active.part.name : null;
}

function result(type, say) {
  return { ok: true, type, say, changed: true };
}

// -------------------------------------------------------------------- hub lifecycle

const opened = [];
let logs = [];
let hub = null;

async function start(extra = {}) {
  logs = [];
  hub = await startHub({
    port: PORT,
    exportDir: OUT,
    distDir: DIST,
    opener: (url) => {
      opened.push(url);
      return true;
    },
    log: (line) => logs.push(line),
    maxFileBytes: 1024 * 1024,
    ...extra,
  });
  return hub;
}

async function stop() {
  if (!hub) return;
  await hub.close();
  hub = null;
  // fetch() in this same process still holds keep-alive sockets to the hub
  // that just closed. Give it a moment to notice, or the next request to a
  // restarted hub can be written to a dead socket.
  await sleep(100);
}

function runHubProcess(args, ms = 10000) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [HUB_SCRIPT, ...args], {
      cwd: ROOT,
      env: { ...process.env, SPOKEN_PARTS_NO_OPEN: "1", SPOKEN_PARTS_EXPORT_DIR: OUT },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    const timer = setTimeout(() => {
      child.kill();
      resolve({ code: null, stdout, stderr, timedOut: true });
    }, ms);
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut: false });
    });
  });
}

function prepareFolders() {
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.rmSync(DIST, { recursive: true, force: true });
  fs.mkdirSync(path.join(DIST, "assets"), { recursive: true });
  fs.writeFileSync(path.join(DIST, "index.html"), "<!doctype html><title>Spoken Parts</title><div id=root></div>");
  fs.writeFileSync(path.join(DIST, "assets", "app-3f9a1c.js"), "console.log('app');");
  fs.writeFileSync(path.join(DIST, "assets", "app-3f9a1c.css"), "body{margin:0}");
  fs.writeFileSync(path.join(DIST, "assets", "kernel-77aa01.wasm"), Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]));
  fs.writeFileSync(path.join(DIST, "favicon.svg"), "<svg xmlns='http://www.w3.org/2000/svg'/>");
  fs.writeFileSync(SECRET, "TOP-SECRET-OUTSIDE-DIST");
}

// -------------------------------------------------------------------- the checks

async function main() {
  prepareFolders();

  await test("pure helpers: argument parsing, file names, exec validation", async () => {
    assert.deepEqual(parseArgs([], {}), { dev: false, open: false, quiet: false, help: false, port: DEFAULT_PORT, error: null });
    assert.equal(DEFAULT_PORT, 4517);
    assert.equal(parseArgs(["--port", "5000"], { SPOKEN_PARTS_PORT: "6000" }).port, 5000);
    assert.equal(parseArgs(["--port=5001"], {}).port, 5001);
    assert.equal(parseArgs([], { SPOKEN_PARTS_PORT: "6000" }).port, 6000);
    const flags = parseArgs(["--dev", "--open", "--quiet"], {});
    assert.equal(flags.dev && flags.open && flags.quiet, true);
    assert.ok(parseArgs(["--port", "abc"], {}).error);
    assert.ok(parseArgs(["--port", "70000"], {}).error);
    assert.ok(parseArgs(["--port"], {}).error);
    assert.ok(parseArgs([], { SPOKEN_PARTS_PORT: "nope" }).error);
    assert.ok(parseArgs(["--what"], {}).error);

    for (const good of ["bracket.stl", "My Part 2.step", "plate_v1.2.dxf", "shot-01.png", "state.JSON", "-x.stl"]) {
      assert.equal(safeFileName(good), good, good);
    }
    for (const bad of [
      "", "x", ".stl", "x.exe", "x.stl.exe", "../x.stl", "..\\x.stl", "a/b.stl", "a\\b.stl", "C:\\x.stl", "C:x.stl",
      "x.stl ", "x.stl.", " x.stl", "nul.stl", "CON.png", "com1.json", "x\0.stl", "x(1).stl", "é.stl", "a..b.stl",
      "x".repeat(200) + ".stl", null, undefined, 5,
    ]) {
      assert.equal(safeFileName(bad), null, JSON.stringify(bad));
    }

    assert.equal(validateExec({ source: "agent", text: "hi" }).ok, true);
    assert.equal(validateExec({ source: "agent", text: "hi" }).timeoutMs, 15000);
    assert.equal(validateExec({ source: "agent", text: "hi", timeoutMs: 999999 }).timeoutMs, 120000);
    assert.equal(validateExec({ source: "agent", text: "hi", timeoutMs: 250 }).timeoutMs, 250);
    assert.deepEqual(validateExec({ source: "typed", text: "hi", commands: null, speechMs: null, extra: 1 }).request, { source: "typed", text: "hi" });
    for (const bad of [
      null, [], "text", {}, { text: "hi" }, { source: "robot", text: "hi" }, { source: "agent" }, { source: "agent", text: "   " },
      { source: "agent", text: 5 }, { source: "agent", commands: "box" }, { source: "agent", commands: [] }, { source: "agent", commands: [{}] },
      { source: "agent", commands: ["box"] }, { source: "agent", text: "hi", speechMs: "long" }, { source: "agent", text: "hi", speechMs: -1 },
      { source: "agent", text: "hi", timeoutMs: "soon" }, { source: "agent", text: "hi", usePointerMark: "yes" }, { source: "agent", text: "hi", usePointerMark: 1 },
      { source: "agent", text: "hi", requestId: 7 }, { source: "agent", text: "hi", requestId: "short" }, { source: "agent", text: "hi", requestId: "x".repeat(101) },
    ]) {
      assert.equal(validateExec(bad).ok, false, JSON.stringify(bad));
    }
    // The pointer snapshot flag travels only when it is set; a requestId is the hub's business and is not forwarded.
    assert.deepEqual(validateExec({ source: "agent", text: "hi", usePointerMark: true }).request, { source: "agent", text: "hi", usePointerMark: true });
    assert.deepEqual(validateExec({ source: "agent", text: "hi", usePointerMark: false }).request, { source: "agent", text: "hi" });
    assert.deepEqual(validateExec({ source: "agent", text: "hi", usePointerMark: null }).request, { source: "agent", text: "hi" });
    const withId = validateExec({ source: "agent", text: "hi", requestId: "0f8fad5b-d9cb-469f-a165-70867728950e" });
    assert.equal(withId.requestId, "0f8fad5b-d9cb-469f-a165-70867728950e");
    assert.deepEqual(withId.request, { source: "agent", text: "hi" });
    assert.equal(validateExec({ source: "agent", text: "hi" }).requestId, null);

    assert.deepEqual(validateMark(undefined), { ok: true, speechMs: undefined });
    assert.deepEqual(validateMark({}), { ok: true, speechMs: undefined });
    assert.deepEqual(validateMark({ speechMs: null, other: 1 }), { ok: true, speechMs: undefined });
    assert.deepEqual(validateMark({ speechMs: 1800 }), { ok: true, speechMs: 1800 });
    assert.deepEqual(validateMark({ speechMs: 1800.6 }), { ok: true, speechMs: 1801 });
    assert.deepEqual(validateMark({ speechMs: 0 }), { ok: true, speechMs: 0 });
    assert.equal(validateMark({ speechMs: 1e12 }).speechMs, 600000, "an absurd length is capped");
    for (const bad of [[], "text", 5, { speechMs: "long" }, { speechMs: -1 }, { speechMs: Number.NaN }]) assert.equal(validateMark(bad).ok, false, JSON.stringify(bad));
  });

  await start();

  await test("status with no tabs", async () => {
    const res = await fetch(`${BASE}/api/status`, { headers: H });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type"), /^application\/json/);
    noCors(res.headers);
    const status = await res.json();
    assert.equal(status.ok, true);
    assert.equal(typeof status.version, "string");
    assert.equal(status.version, JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version);
    assert.equal(status.tabs, 0);
    assert.equal(status.active, null);
    assert.equal(status.exportDir, OUT);
    assert.equal(status.url, BASE);
    assert.equal(status.appBuilt, true, "the test dist folder holds an index.html");
    assert.equal(status.root, ROOT, "the project folder, for messages that say where to run a command");
    assert.equal(hub.port, PORT);
    assert.equal(hub.url, BASE);
    assert.ok(fs.statSync(OUT).isDirectory(), "the export folder is created at start");
  });

  await test("the header is required on every /api call", async () => {
    for (const [method, route] of [["GET", "/api/status"], ["POST", "/api/exec"], ["POST", "/api/mark"], ["POST", "/api/files?name=a.stl"], ["POST", "/api/open"], ["GET", "/api/nothing"]]) {
      const body = method === "POST" ? JSON.stringify({ source: "api", text: "box" }) : undefined;
      const none = await fetch(BASE + route, { method, body });
      assert.equal(none.status, 403, `${method} ${route} without the header`);
      // The refusal is a JSON body a caller can read, the same on every route.
      assert.match(none.headers.get("content-type"), /^application\/json/, `${method} ${route}`);
      const refusal = await none.json();
      assert.deepEqual(Object.keys(refusal).sort(), ["error", "message", "ok"], `${method} ${route}`);
      assert.equal(refusal.ok, false);
      assert.equal(refusal.error, "forbidden");
      assert.ok(typeof refusal.message === "string" && refusal.message.includes("x-spoken-parts"), refusal.message);
      noCors(none.headers);
      const wrong = await fetch(BASE + route, { method, body, headers: { "x-spoken-parts": "yes" } });
      assert.equal(wrong.status, 403, `${method} ${route} with a wrong header value`);
      await wrong.arrayBuffer();
    }
    assert.equal(opened.length, 0, "a refused /api/open must not open anything");
    assert.equal(fs.existsSync(path.join(OUT, "a.stl")), false, "a refused upload must not be saved");
  });

  await test("origin and host rules on /api", async () => {
    for (const origin of ["http://evil.example", "https://localhost:4599", "http://localhost.evil.example", "http://127.0.0.1.evil.example:4599", "null", "file://", "http://192.168.1.20:4599"]) {
      const res = await fetch(`${BASE}/api/status`, { headers: { ...H, origin } });
      assert.equal(res.status, 403, `origin ${origin}`);
      noCors(res.headers);
      await res.arrayBuffer();
    }
    for (const origin of ["http://localhost:5273", `http://localhost:${PORT}`, `http://127.0.0.1:${PORT}`, "http://127.0.0.1:5273", "http://localhost"]) {
      const res = await fetch(`${BASE}/api/status`, { headers: { ...H, origin } });
      assert.equal(res.status, 200, `origin ${origin}`);
      noCors(res.headers);
      await res.arrayBuffer();
    }
    const evilPost = await exec({ source: "api", text: "box" }, { headers: { ...H, origin: "http://evil.example", "content-type": "application/json" } });
    assert.equal(evilPost.status, 403);

    // A cross-site page first sends a preflight; it must be refused with no CORS grant.
    const preflight = await rawRequest({
      method: "OPTIONS",
      path: "/api/exec",
      headers: { origin: "http://evil.example", "access-control-request-method": "POST", "access-control-request-headers": "x-spoken-parts" },
    });
    assert.equal(preflight.status, 403);
    noCors(preflight.headers);

    // DNS rebinding: the page's own host name points at 127.0.0.1.
    const rebound = await rawRequest({ path: "/api/status", headers: { ...H, host: "evil.example:4599" } });
    assert.equal(rebound.status, 403);
    const viaVite = await rawRequest({ path: "/api/status", headers: { ...H, host: "localhost:5273", origin: "http://localhost:5273" } });
    assert.equal(viaVite.status, 200);
  });

  await test("origin rule on the WebSocket upgrade, and only /ws upgrades", async () => {
    assert.deepEqual(await handshake(WS_URL, { origin: "http://evil.example" }), { open: false, status: 403 });
    assert.deepEqual(await handshake(WS_URL, { origin: "https://localhost:5273" }), { open: false, status: 403 });
    assert.deepEqual(await handshake(WS_URL, { headers: { host: "evil.example:4599" } }), { open: false, status: 403 });
    assert.deepEqual(await handshake(`ws://127.0.0.1:${PORT}/other`), { open: false, status: 404 });
    // Another page on this computer, on any other port, is not the app: it could claim focus and get the commands.
    for (const origin of ["http://localhost:5273", "http://localhost:8080", "http://127.0.0.1:3000", "http://localhost"]) {
      assert.deepEqual(await handshake(WS_URL, { origin }), { open: false, status: 403 }, origin);
    }
    assert.deepEqual(await handshake(WS_URL, { origin: `http://127.0.0.1:${PORT}` }), { open: true });
    assert.deepEqual(await handshake(`ws://localhost:${PORT}/ws`, { origin: `http://localhost:${PORT}` }), { open: true });
    // Through a dev proxy the page's origin and the Host it forwards are the same.
    assert.deepEqual(await handshake(WS_URL, { origin: "http://localhost:5283", headers: { host: "localhost:5283" } }), { open: true });
    assert.deepEqual(await handshake(WS_URL), { open: true });
    await waitFor("handshake sockets to be dropped", async () => (await getStatus()).tabs === 0);
    const plain = await rawRequest({ path: "/ws" });
    assert.equal(plain.status, 426);
  });

  await test("exec with no tab answers no_tab with HTTP 200", async () => {
    const r = await exec({ source: "agent", text: "make a plate 96 by 64" });
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, false);
    assert.equal(r.body.error, "no_tab");
    assert.deepEqual(r.body.results, []);
    assert.equal(r.body.state, null);
    assert.equal(typeof r.body.message, "string");
    noCors(r.headers);
  });

  await test("bad exec bodies answer bad_request and never reach a tab", async () => {
    const tab = await FakeTab.open("strict");
    tab.status({ focused: true });
    await waitFor("status", async () => (await activeName()) === "strict");
    const bodies = [
      "{not json", "", "[]", "null", '"extrude"', "{}",
      JSON.stringify({ text: "box" }),
      JSON.stringify({ source: "robot", text: "box" }),
      JSON.stringify({ source: "agent" }),
      JSON.stringify({ source: "agent", text: "  " }),
      JSON.stringify({ source: "agent", commands: "box" }),
      JSON.stringify({ source: "agent", commands: [] }),
      JSON.stringify({ source: "agent", commands: [{ dist: 20 }] }),
      JSON.stringify({ source: "agent", text: "box", speechMs: "long" }),
      JSON.stringify({ source: "agent", text: "box", timeoutMs: "soon" }),
    ];
    for (const body of bodies) {
      const r = await exec(body);
      assert.equal(r.status, 400, body);
      assert.equal(r.body.ok, false, body);
      assert.equal(r.body.error, "bad_request", body);
      assert.deepEqual(r.body.results, [], body);
      assert.equal(r.body.state, null, body);
      assert.equal(typeof r.body.message, "string", body);
    }
    const wrongMethod = await fetch(`${BASE}/api/exec`, { headers: H });
    assert.equal(wrongMethod.status, 405);
    await wrongMethod.arrayBuffer();
    const unknown = await fetch(`${BASE}/api/unknown`, { method: "POST", headers: H, body: "{}" });
    assert.equal(unknown.status, 404);
    await unknown.arrayBuffer();
    await sleep(100);
    assert.equal(tab.execsSeen().length, 0);
  });

  await test("an oversized JSON body is refused and the hub stays up", async () => {
    const big = JSON.stringify({ source: "agent", text: "x".repeat(2 * 1024 * 1024 + 10) });
    const r = await exec(big);
    assert.equal(r.status, 413);
    assert.equal(r.body.error, "bad_request");
    const justUnder = await exec({ source: "agent", text: "y".repeat(1024 * 1024) });
    assert.equal(justUnder.status, 200, "a 1 MB body is fine");
    assert.equal(justUnder.body.error, "no_tab");
    assert.equal((await getStatus()).ok, true);
  });

  await test("hello and status, then an exec round trip", async () => {
    const tab = await FakeTab.open("bracket");
    assert.equal(tab.hubHello.t, "hello");
    assert.equal(typeof tab.hubHello.version, "string");
    assert.equal(tab.hubHello.exportDir, OUT);

    // Connected, but nothing known about it yet.
    const early = await waitFor("the tab to be counted", async () => {
      const s = await getStatus();
      return s.tabs === 1 ? s : null;
    });
    assert.equal(early.active, null);

    tab.status({ focused: true, visible: true, pointer: POINTER });
    const status = await waitFor("the tab status", async () => {
      const s = await getStatus();
      return s.active ? s : null;
    });
    assert.equal(status.tabs, 1);
    assert.equal(status.active.focused, true);
    assert.equal(status.active.visible, true);
    assert.deepEqual(status.active.part, part("bracket"));
    assert.deepEqual(status.active.pointer, POINTER);
    assert.equal(typeof status.active.lastSeenMs, "number");
    assert.ok(status.active.lastSeenMs >= 0 && status.active.lastSeenMs < 3000, `lastSeenMs ${status.active.lastSeenMs}`);
    // The same moment as a point in time, so a caller can compare it with its own clock.
    assert.equal(typeof status.active.lastSeenAt, "number");
    assert.ok(Math.abs(Date.now() - status.active.lastSeenMs - status.active.lastSeenAt) < 250, `lastSeenAt ${status.active.lastSeenAt}, lastSeenMs ${status.active.lastSeenMs}`);
    assert.deepEqual(Object.keys(status.active).sort(), ["focused", "lastSeenAt", "lastSeenMs", "part", "pointer", "visible"]);

    const commands = [{ type: "extrude", dist: 20, face: { by: "pointer" } }];
    const before = Date.now();
    const pending = exec({ source: "agent", text: "extrude this 20", commands, speechMs: 1800, timeoutMs: 5000 });
    const got = await tab.nextExec();
    assert.equal(got.t, "exec");
    assert.equal(typeof got.id, "string");
    assert.ok(got.id.length > 0);
    assert.equal(typeof got.at, "number");
    assert.ok(got.at >= before - 5 && got.at <= Date.now() + 5, `at ${got.at}`);
    assert.equal(got.source, "agent");
    assert.equal(got.text, "extrude this 20");
    assert.deepEqual(got.commands, commands);
    assert.equal(got.speechMs, 1800);
    assert.deepEqual(Object.keys(got).sort(), ["at", "commands", "deadline", "id", "source", "speechMs", "t", "text"]);
    assert.equal(got.deadline, got.at + 5000);

    const results = [
      { ok: true, type: "extrude", say: "Extruded the top face 20 mm.", changed: true, effects: [{ kind: "flash" }], data: { height: 23 } },
    ];
    const state = { ...part("bracket"), size: [96, 64, 23] };
    await sleep(30);
    tab.reply(got, results, state);
    const r = await pending;
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    assert.equal(r.body.error, undefined);
    assert.deepEqual(r.body.results, results);
    assert.deepEqual(r.body.state, state);
    assert.equal(typeof r.body.ms, "number");
    assert.ok(r.body.ms >= 20 && r.body.ms < 5000, `ms ${r.body.ms}`);
    noCors(r.headers);

    // Words only: the browser does the parsing, so no commands key is sent.
    const second = exec({ source: "dictation", text: "fillet these, 2 mil" });
    const got2 = await tab.nextExec();
    assert.deepEqual(Object.keys(got2).sort(), ["at", "deadline", "id", "source", "t", "text"]);
    assert.equal(got2.source, "dictation");
    assert.notEqual(got2.id, got.id);
    tab.reply(got2, [result("fillet", "Filleted 2 edges.")]);
    assert.equal((await second).body.results[0].say, "Filleted 2 edges.");

    // Commands only.
    const third = exec({ source: "intent", commands: [{ type: "undo" }] });
    const got3 = await tab.nextExec();
    assert.deepEqual(Object.keys(got3).sort(), ["at", "commands", "deadline", "id", "source", "t"]);
    tab.reply(got3, [result("undo", "Undone.")]);
    assert.equal((await third).body.ok, true);

    // An agent tool call asks for the pointer snapshot; the flag reaches the tab, and only when set.
    const fourth = exec({ source: "agent", commands: [{ type: "fillet", r: 2, edges: "pointer" }], usePointerMark: true, requestId: "req-pointer-mark-1" });
    const got4 = await tab.nextExec();
    assert.equal(got4.usePointerMark, true);
    assert.deepEqual(Object.keys(got4).sort(), ["at", "commands", "deadline", "id", "source", "t", "usePointerMark"]);
    tab.reply(got4, [result("fillet", "Filleted 2 edges.")]);
    assert.equal((await fourth).body.ok, true);
    const fifth = exec({ source: "hook", text: "fillet these 2", usePointerMark: false });
    const got5 = await tab.nextExec();
    assert.deepEqual(Object.keys(got5).sort(), ["at", "deadline", "id", "source", "t", "text"]);
    tab.reply(got5, [result("fillet", "Filleted 2 edges.")]);
    await fifth;

    assert.ok(logs.some((l) => /tab .* connected/.test(l)), "logs the connection");
    assert.ok(logs.some((l) => l.includes('exec agent "extrude this 20" -> ok')), "logs the exec");
    assert.ok(logs.some((l) => l.includes("exec intent [undo] -> ok")), "logs a commands-only exec");
  });

  await test("the active tab: focused, then visible, then newest", async () => {
    const first = await FakeTab.open("first", { hello: false });
    await waitFor("first to connect", async () => (await getStatus()).tabs === 1);
    const second = await FakeTab.open("second", { hello: false });
    await waitFor("second to connect", async () => (await getStatus()).tabs === 2);

    // Nothing known about either: the newest connection wins.
    let pending = exec({ source: "api", text: "one" });
    second.reply(await second.nextExec(), [result("box", "second")]);
    assert.equal((await pending).body.results[0].say, "second");
    assert.equal(first.execsSeen().length, 0);

    // A focused tab beats a newer one that is not.
    first.status({ focused: true });
    second.status({ focused: false });
    await waitFor("first to be active", async () => (await activeName()) === "first");
    pending = exec({ source: "api", text: "two" });
    first.reply(await first.nextExec(), [result("box", "first")]);
    assert.equal((await pending).body.results[0].say, "first");
    assert.equal(second.execsSeen().length, 1);

    // Focus moves.
    second.status({ focused: true });
    first.status({ focused: false });
    await waitFor("second to be active", async () => (await activeName()) === "second");
    pending = exec({ source: "api", text: "three" });
    second.reply(await second.nextExec(), [result("box", "second")]);
    assert.equal((await pending).body.results[0].say, "second");
    assert.equal(first.execsSeen().length, 1);

    // The person is talking to VoiceOS, so no tab has focus: the one that had it last stays active.
    second.status({ focused: false });
    await waitFor("second to lose focus", async () => (await getStatus()).active?.focused === false);
    assert.equal(await activeName(), "second");

    // No focus anywhere: a visible tab beats a hidden one.
    second.status({ focused: false, visible: false });
    first.status({ focused: false, visible: true });
    await waitFor("first to be active again", async () => (await activeName()) === "first");
    pending = exec({ source: "api", text: "four" });
    first.reply(await first.nextExec(), [result("box", "first")]);
    assert.equal((await pending).body.results[0].say, "first");

    // When the active tab closes, the other one takes over.
    await first.close();
    await waitFor("second to take over", async () => (await activeName()) === "second");
    pending = exec({ source: "api", text: "five" });
    second.reply(await second.nextExec(), [result("box", "second")]);
    assert.equal((await pending).body.results[0].say, "second");
  });

  await test("two tabs with the same tabId (a duplicated tab) both stay connected", async () => {
    const original = await FakeTab.open("original", { tabId: "same-tab" });
    await waitFor("original to connect", async () => (await getStatus()).tabs === 1);
    const copy = await FakeTab.open("copy", { tabId: "same-tab" });
    await waitFor("copy to connect", async () => (await getStatus()).tabs === 2);
    await sleep(150);
    assert.equal(original.closed, false);
    assert.equal(copy.closed, false);
    assert.equal((await getStatus()).tabs, 2);
    copy.status({ focused: true });
    original.status({ focused: false });
    await waitFor("copy to be active", async () => (await activeName()) === "copy");
    const pending = exec({ source: "api", text: "box" });
    copy.reply(await copy.nextExec(), [result("box", "copy")]);
    assert.equal((await pending).body.results[0].say, "copy");
    assert.equal(original.execsSeen().length, 0);
  });

  await test("two concurrent execs run one at a time, in order", async () => {
    const tab = await FakeTab.open("queue");
    tab.status({ focused: true });
    await waitFor("status", async () => (await activeName()) === "queue");

    const a = exec({ source: "agent", text: "first" });
    const gotA = await tab.nextExec();
    assert.equal(gotA.text, "first");
    const b = exec({ source: "agent", text: "second" });
    await sleep(200);
    assert.equal(tab.execsSeen().length, 1, "the second waits for the first to finish");
    tab.reply(gotA, [result("box", "first done")]);
    const gotB = await tab.nextExec();
    assert.equal(gotB.text, "second");
    tab.reply(gotB, [result("hole", "second done")]);
    const [ra, rb] = await Promise.all([a, b]);
    assert.equal(ra.body.results[0].say, "first done");
    assert.equal(rb.body.results[0].say, "second done");
    assert.ok(rb.body.ms >= 150, "the second answer includes its wait");

    // Now a burst sent at once: each caller must get its own answer, and the
    // tab must never hold two at a time.
    let inFlight = 0;
    let maxInFlight = 0;
    const order = [];
    const serve = async () => {
      for (let i = 0; i < 6; i++) {
        const got = await tab.nextExec();
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        order.push(got.text);
        await sleep(20);
        inFlight--;
        tab.reply(got, [result("box", `echo ${got.text}`)]);
      }
    };
    const serving = serve();
    const burst = [];
    // Six sockets opened at once may reach the hub in any order, so only the
    // pairing of callers and answers is checked here, not the order.
    for (let i = 0; i < 6; i++) burst.push(exec({ source: "agent", text: `burst ${i}` }));
    const answers = await Promise.all(burst);
    await serving;
    answers.forEach((r, i) => assert.equal(r.body.results[0].say, `echo burst ${i}`));
    assert.equal(maxInFlight, 1);
    assert.equal(order.length, 6);
    assert.deepEqual([...order].sort(), ["burst 0", "burst 1", "burst 2", "burst 3", "burst 4", "burst 5"]);
  });

  await test("mark: the active tab is told to remember the pointer, and the caller never waits", async () => {
    // No tab: nothing to tell, and that is not an error.
    const none = await mark({ speechMs: 1200 });
    assert.equal(none.status, 200);
    assert.deepEqual(none.body, { ok: true, tabs: 0 });
    noCors(none.headers);

    const back = await FakeTab.open("background");
    back.status({ focused: false, visible: true });
    const tab = await FakeTab.open("pointing");
    tab.status({ focused: true });
    await waitFor("status", async () => (await activeName()) === "pointing");

    const before = Date.now();
    const t0 = performance.now();
    const r = await mark({ speechMs: 1800 });
    const took = performance.now() - t0;
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { ok: true, tabs: 2 });
    assert.ok(took < 500, `the answer does not wait for the tab (${Math.round(took)} ms)`);
    const got = await tab.nextMark();
    assert.deepEqual(Object.keys(got).sort(), ["at", "speechMs", "t"]);
    assert.equal(got.speechMs, 1800);
    assert.ok(got.at >= before - 5 && got.at <= Date.now() + 5, `at ${got.at}`);

    // No length known: no speechMs key at all, with a body or without one.
    assert.deepEqual((await mark({})).body, { ok: true, tabs: 2 });
    assert.deepEqual(Object.keys(await tab.nextMark()).sort(), ["at", "t"]);
    assert.deepEqual((await mark(undefined)).body, { ok: true, tabs: 2 });
    assert.deepEqual(Object.keys(await tab.nextMark()).sort(), ["at", "t"]);
    assert.equal((await mark({ speechMs: 1499.6 })).status, 200);
    assert.equal((await tab.nextMark()).speechMs, 1500);

    // A mark does not queue behind a command that is still running: it is about this moment.
    const running = exec({ source: "agent", text: "slow command", timeoutMs: 5000 });
    const gotExec = await tab.nextExec();
    assert.deepEqual((await mark({ speechMs: 900 })).body, { ok: true, tabs: 2 });
    assert.equal((await tab.nextMark()).speechMs, 900);
    tab.reply(gotExec, [result("box", "done")]);
    assert.equal((await running).body.ok, true);

    // Bad bodies are refused and nothing is forwarded.
    const seen = tab.marksSeen().length;
    for (const body of ["{not json", "[]", '"soon"', JSON.stringify({ speechMs: "long" }), JSON.stringify({ speechMs: -5 })]) {
      const bad = await mark(body);
      assert.equal(bad.status, 400, body);
      assert.equal(bad.body.ok, false, body);
      assert.equal(bad.body.error, "bad_request", body);
      assert.equal(typeof bad.body.message, "string", body);
    }
    const wrongMethod = await fetch(`${BASE}/api/mark`, { headers: H });
    assert.equal(wrongMethod.status, 405);
    assert.equal(wrongMethod.headers.get("allow"), "POST");
    await wrongMethod.arrayBuffer();
    await sleep(100);
    assert.equal(tab.marksSeen().length, seen);
    assert.equal(back.marksSeen().length, 0, "only the active tab is told");
    assert.ok(logs.some((l) => l.includes("mark -> tab") && l.includes("speech 1800ms")), "logs the mark");

    // The tab that takes the mark is the one that would take the command.
    tab.status({ focused: false, visible: false });
    back.status({ focused: true, visible: true });
    await waitFor("the other tab to become active", async () => (await activeName()) === "background");
    await mark({ speechMs: 700 });
    assert.equal((await back.nextMark()).speechMs, 700);
    await sleep(60);
    assert.equal(tab.marksSeen().length, seen);
  });

  await test("requestId: the same request sent again is answered once and run once", async () => {
    const tab = await FakeTab.open("retry");
    tab.status({ focused: true });
    await waitFor("status", async () => (await activeName()) === "retry");

    // Asked again while the first is still running: both callers get the one answer.
    const id = "req-0f8fad5b-d9cb-469f-a165";
    const first = exec({ source: "agent", text: "extrude this 20", requestId: id, timeoutMs: 5000 });
    const got = await tab.nextExec();
    assert.equal(got.requestId, undefined, "the id is the hub's business, not the tab's");
    const second = exec({ source: "agent", text: "extrude this 20", requestId: id, timeoutMs: 5000 });
    await sleep(150);
    assert.equal(tab.execsSeen().length, 1, "the repeat is not sent to the tab");
    tab.reply(got, [result("extrude", "Extruded 20.")]);
    const [a, b] = await Promise.all([first, second]);
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    assert.deepEqual(a.body, b.body);
    assert.equal(a.body.results[0].say, "Extruded 20.");

    // Asked again after it finished (the answer was lost on the way): answered from memory.
    const third = await exec({ source: "agent", text: "extrude this 20", requestId: id });
    assert.deepEqual(third.body, a.body);
    await sleep(60);
    assert.equal(tab.execsSeen().length, 1);
    assert.ok(logs.some((l) => l.includes("same request again, joined the run in progress")));
    assert.ok(logs.some((l) => l.includes("same request again, answered from memory")));

    // A new id, or no id, is a new command, even with the same words.
    const fresh = exec({ source: "agent", text: "extrude this 20", requestId: "req-another-one-entirely" });
    const gotFresh = await tab.nextExec();
    tab.reply(gotFresh, [result("extrude", "Extruded 20 again.")]);
    assert.equal((await fresh).body.results[0].say, "Extruded 20 again.");
    const plain = exec({ source: "agent", text: "extrude this 20" });
    tab.reply(await tab.nextExec(), [result("extrude", "And again.")]);
    assert.equal((await plain).body.results[0].say, "And again.");
    assert.equal(tab.execsSeen().length, 3);

    // The caller of a running command hangs up; its retry joins the run and gets the answer.
    const lostId = "req-lost-connection-0001";
    const abort = new AbortController();
    const lost = exec({ source: "agent", text: "cut this 2 deep", requestId: lostId, timeoutMs: 5000 }, { signal: abort.signal }).catch((err) => err);
    const gotLost = await tab.nextExec();
    abort.abort();
    assert.ok((await lost) instanceof Error);
    const retry = exec({ source: "agent", text: "cut this 2 deep", requestId: lostId, timeoutMs: 5000 });
    await sleep(100);
    tab.reply(gotLost, [result("extrude", "Cut 2 deep.")]);
    assert.equal((await retry).body.results[0].say, "Cut 2 deep.");
    assert.equal(tab.execsSeen().length, 4, "the retry did not run it a second time");

    // A request dropped while it waited its turn never ran, so its retry is a real run.
    const holder = exec({ source: "agent", text: "holder", timeoutMs: 5000 });
    const gotHolder = await tab.nextExec();
    const queuedId = "req-dropped-in-the-queue";
    const abortQueued = new AbortController();
    const dropped = exec({ source: "agent", text: "queued then dropped", requestId: queuedId }, { signal: abortQueued.signal }).catch((err) => err);
    await sleep(100);
    abortQueued.abort();
    assert.ok((await dropped) instanceof Error);
    await waitFor("the hub to notice", () => logs.some((l) => l.includes('"queued then dropped" -> dropped')));
    tab.reply(gotHolder, [result("box", "held")]);
    await holder;
    const again = exec({ source: "agent", text: "queued then dropped", requestId: queuedId });
    const gotAgain = await tab.nextExec();
    assert.equal(gotAgain.text, "queued then dropped");
    tab.reply(gotAgain, [result("box", "ran on the retry")]);
    assert.equal((await again).body.results[0].say, "ran on the retry");

    // A failure is remembered too: asking again does not turn a timeout into a second attempt.
    const slowId = "req-times-out-once-only";
    const timedOut = await exec({ source: "agent", text: "never answered", requestId: slowId, timeoutMs: 150 });
    assert.equal(timedOut.body.error, "timeout");
    const stale = await tab.nextExec();
    const repeat = await exec({ source: "agent", text: "never answered", requestId: slowId, timeoutMs: 150 });
    assert.deepEqual(repeat.body, timedOut.body);
    tab.reply(stale, [result("box", "too late")]);

    const badId = await exec({ source: "agent", text: "box", requestId: "tiny" });
    assert.equal(badId.status, 400);
    assert.equal(badId.body.error, "bad_request");
  });

  await test("timeout, a late answer, and a queued request that times out", async () => {
    const tab = await FakeTab.open("slow");
    tab.status({ focused: true });
    await waitFor("status", async () => (await activeName()) === "slow");

    const t0 = Date.now();
    const r = await exec({ source: "agent", text: "never answered", timeoutMs: 200 });
    const took = Date.now() - t0;
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, false);
    assert.equal(r.body.error, "timeout");
    assert.deepEqual(r.body.results, []);
    assert.equal(r.body.state, null);
    assert.ok(took >= 180 && took < 1500, `took ${took} ms`);
    assert.ok(r.body.ms >= 180, `ms ${r.body.ms}`);
    const stale = await tab.nextExec();
    assert.equal(stale.text, "never answered");

    assert.equal(typeof stale.deadline, "number");
    assert.equal(stale.deadline, stale.at + 200);

    // The timed-out command is still running in the tab, so nothing is queued behind it to run
    // minutes later: a new command is refused at once as busy, and never reaches the tab.
    const t1 = Date.now();
    const refused = await exec({ source: "agent", text: "while it is still busy" });
    assert.equal(refused.body.ok, false);
    assert.equal(refused.body.error, "busy");
    assert.ok(Date.now() - t1 < 500, "busy answers at once");
    // The late answer to the stale request goes to no one, and frees the tab.
    tab.reply(stale, [result("box", "too late")]);
    await sleep(50);
    const next = exec({ source: "agent", text: "after the timeout" });
    const gotNext = await tab.nextExec();
    tab.reply(gotNext, [result("box", "on time")]);
    assert.equal((await next).body.results[0].say, "on time");
    assert.equal(tab.execsSeen().some((m) => m.text === "while it is still busy"), false);

    // A request that times out while it waits its turn is never sent.
    const holder = exec({ source: "agent", text: "holder", timeoutMs: 5000 });
    const gotHolder = await tab.nextExec();
    const waiting = await exec({ source: "agent", text: "gives up in the queue", timeoutMs: 150 });
    assert.equal(waiting.body.error, "timeout");
    tab.reply(gotHolder, [result("box", "held")]);
    assert.equal((await holder).body.results[0].say, "held");
    const last = exec({ source: "agent", text: "last" });
    const gotLast = await tab.nextExec();
    assert.equal(gotLast.text, "last");
    tab.reply(gotLast, [result("box", "last")]);
    await last;
    assert.equal(tab.execsSeen().some((m) => m.text === "gives up in the queue"), false);
  });

  await test("a caller that hangs up while queued is skipped", async () => {
    const tab = await FakeTab.open("patient");
    tab.status({ focused: true });
    await waitFor("status", async () => (await activeName()) === "patient");

    const holder = exec({ source: "agent", text: "holder" });
    const gotHolder = await tab.nextExec();
    const abort = new AbortController();
    const dropped = exec({ source: "agent", text: "caller left" }, { signal: abort.signal }).catch((err) => err);
    await sleep(100);
    abort.abort();
    assert.ok((await dropped) instanceof Error);
    // This request by name: an earlier check leaves the same kind of line in the log.
    await waitFor("the hub to notice", () => logs.some((l) => l.includes('"caller left" -> dropped, the caller went away')));
    tab.reply(gotHolder, [result("box", "held")]);
    await holder;
    const after = exec({ source: "agent", text: "after" });
    const gotAfter = await tab.nextExec();
    assert.equal(gotAfter.text, "after");
    tab.reply(gotAfter, [result("box", "after")]);
    await after;
    assert.equal(tab.execsSeen().some((m) => m.text === "caller left"), false);
  });

  await test("a tab that disconnects mid-request answers no_tab", async () => {
    const tab = await FakeTab.open("fragile");
    tab.status({ focused: true });
    await waitFor("status", async () => (await activeName()) === "fragile");

    const running = exec({ source: "agent", text: "running when the tab dies", timeoutMs: 10000 });
    await tab.nextExec();
    const queued = exec({ source: "agent", text: "queued when the tab dies", timeoutMs: 10000 });
    await sleep(100);
    const t0 = Date.now();
    await tab.close();
    const [a, b] = await Promise.all([running, queued]);
    assert.ok(Date.now() - t0 < 2000, "the callers are told at once, not at the timeout");
    for (const r of [a, b]) {
      assert.equal(r.status, 200);
      assert.equal(r.body.ok, false);
      assert.equal(r.body.error, "no_tab");
      assert.deepEqual(r.body.results, []);
      assert.equal(r.body.state, null);
    }
    const status = await getStatus();
    assert.equal(status.tabs, 0);
    assert.equal(status.active, null);
    assert.ok(logs.some((l) => /tab .* gone/.test(l)), "logs the disconnect");
  });

  await test("messages the hub does not understand are ignored", async () => {
    const tab = await FakeTab.open("noisy");
    tab.ws.send("not json at all");
    tab.ws.send("[1,2,3]");
    tab.ws.send("null");
    tab.ws.send(JSON.stringify({ t: "result", id: "no-such-request", results: [], state: part("noisy") }));
    tab.ws.send(JSON.stringify({ t: "hello" }));
    tab.ws.send(JSON.stringify({ t: "status", focused: "yes", visible: 1, part: "nope" }));
    tab.ws.send(JSON.stringify({ t: "mystery" }));
    tab.ws.send(Buffer.from([1, 2, 3]), { binary: true });
    tab.status({ focused: true });
    await waitFor("status", async () => (await activeName()) === "noisy");
    const pending = exec({ source: "api", text: "still works" });
    const got = await tab.nextExec();
    // A result without results or state still completes the call.
    tab.send({ t: "result", id: got.id });
    const r = await pending;
    assert.equal(r.body.ok, true);
    assert.deepEqual(r.body.results, []);
    assert.equal(r.body.state, null);
  });

  await test("the built VoiceOS server and this hub agree: mark first, the pointer flag on tool calls", async () => {
    if (!fs.existsSync(path.join(INTEGRATION, "server.ts"))) {
      console.log('      (not checked: voiceos/integration is not built; run "node voiceos/build.mjs")');
      return;
    }
    const tab = await FakeTab.open("voiceos");
    tab.status({ focused: true, visible: true, pointer: POINTER });
    await waitFor("status", async () => (await activeName()) === "voiceos");

    const stderr = [];
    const transport = new StdioClientTransport({
      command: fs.existsSync(VOICEOS_BUN) ? VOICEOS_BUN : process.execPath,
      args: ["server.ts"],
      cwd: INTEGRATION,
      // A project folder that does not exist: whatever happens, this server cannot start a hub of its own.
      env: { ...process.env, SPOKEN_PARTS_PORT: String(PORT), SPOKEN_PARTS_ROOT: path.join(OUT, "no-such-project"), FAST_COMMANDS: "true" },
      stderr: "pipe",
    });
    transport.stderr?.on("data", (c) => stderr.push(String(c)));
    const client = new Client({ name: "spoken-parts-hub-test", version: "1.0.0" });
    await client.connect(transport);
    cleanups.push(() => client.close().catch(() => undefined));
    const answerOf = async (call) => {
      const r = await call;
      const text = r.content?.find((c) => c?.type === "text")?.text ?? "";
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
      return { isError: !!r.isError, text, json };
    };
    const said = (transcript, frontmostApp) => ({
      name: "voiceos_hook_transcript",
      arguments: { payload_json: JSON.stringify({ hookApiVersion: 1, event: "transcript", transcript, source: "voice", detectedLanguage: "en", audioDurationMs: 1400, sessionId: "hub-test", frontmostApp }) },
    });

    try {
      // A CAD sentence: the mark reaches the tab before the command, and carries how long the person spoke.
      let seenFrom = tab.seen.length;
      let pending = answerOf(client.callTool(said("Fillet these, 2 mil.", { name: "chrome" })));
      const got = await tab.nextExec();
      const mark1 = await tab.nextMark();
      assert.deepEqual(Object.keys(mark1).sort(), ["at", "speechMs", "t"]);
      assert.equal(mark1.speechMs, 1400);
      const order = tab.seen.slice(seenFrom).map((m) => m.t);
      assert.deepEqual(order, ["mark", "exec"], "the mark arrives first");
      assert.equal(got.source, "hook");
      assert.equal(got.text, "Fillet these, 2 mil.");
      assert.equal(got.speechMs, 1400);
      assert.equal(got.usePointerMark, undefined, "the hook runs at once and reads the live pointer");
      tab.reply(got, [result("fillet", "Filleted 2 edges.")]);
      let answer = await pending;
      assert.equal(answer.json?.decision, "handled", answer.text);
      assert.equal(answer.json?.responseText, "Filleted 2 edges.");

      // A sentence for the agent: marked, not run, and the agent is told what the pointer is on.
      seenFrom = tab.seen.length;
      answer = await answerOf(client.callTool(said("What is the weather in Paris tomorrow?", { name: "chrome" })));
      assert.equal(answer.json?.decision, undefined, answer.text);
      assert.match(answer.json?.additionalContext ?? "", /top face/);
      assert.equal((await tab.nextMark()).speechMs, 1400);
      await sleep(80);
      assert.deepEqual(tab.seen.slice(seenFrom).map((m) => m.t), ["mark"]);

      // The agent's tool call, seconds later: structured commands, and the request for the snapshot.
      pending = answerOf(client.callTool({ name: "extrude_face", arguments: { distance: 20 } }));
      const fromTool = await tab.nextExec();
      assert.equal(fromTool.source, "agent");
      assert.deepEqual(fromTool.commands, [{ type: "extrude", dist: 20, face: "pointer" }]);
      assert.equal(fromTool.usePointerMark, true);
      assert.equal(fromTool.requestId, undefined);
      assert.deepEqual(Object.keys(fromTool).sort(), ["at", "commands", "deadline", "id", "source", "t", "usePointerMark"]);
      tab.reply(fromTool, [result("extrude", "Extruded the top face 20 mm.")]);
      answer = await pending;
      assert.equal(answer.isError, false, answer.text);
      assert.equal(answer.json?.say, "Extruded the top face 20 mm.");
      assert.ok(Array.isArray(answer.json?._voiceos_glance?.blocks), "the result carries a card");

      // The tab is on screen but the person is in an editor: the sentence is not ours, though it is still marked.
      tab.status({ focused: false, visible: true, pointer: POINTER });
      await waitFor("the status to change", async () => (await getStatus()).active?.focused === false);
      seenFrom = tab.seen.length;
      answer = await answerOf(client.callTool(said("Fillet these, 2 mil.", { name: "Code" })));
      assert.deepEqual(answer.json, {}, answer.text);
      await tab.nextMark();
      await sleep(80);
      assert.deepEqual(tab.seen.slice(seenFrom).map((m) => m.t), ["mark"]);

      // Same tab, a browser in front: ours again.
      pending = answerOf(client.callTool(said("Fillet these, 2 mil.", { bundleId: "com.google.Chrome", name: "Google Chrome" })));
      const again = await tab.nextExec();
      tab.reply(again, [result("fillet", "Filleted 2 edges.")]);
      assert.equal((await pending).json?.decision, "handled");

      // D3: a bare generic word with the tab on screen but not focused may be meant for the page in front. Not taken.
      for (const generic of ["Undo.", "Never mind.", "Top.", "Delete that.", "How big is it?"]) {
        seenFrom = tab.seen.length;
        answer = await answerOf(client.callTool(said(generic, { name: "chrome" })));
        assert.deepEqual(answer.json, {}, `${generic} ${answer.text}`);
        await tab.nextMark();
        await sleep(30);
        assert.deepEqual(tab.seen.slice(seenFrom).map((m) => m.t), ["mark"], generic);
      }
      // Another website named in front: the person is reading that page, even for a CAD sentence.
      seenFrom = tab.seen.length;
      answer = await answerOf(client.callTool(said("Fillet these, 2 mil.", { name: "github.com" })));
      assert.deepEqual(answer.json, {}, answer.text);
      await tab.nextMark();
      await sleep(30);
      assert.deepEqual(tab.seen.slice(seenFrom).map((m) => m.t), ["mark"]);

      // get_part_state reads the hub's status and sends nothing to the tab.
      const execs = tab.execsSeen().length;
      answer = await answerOf(client.callTool({ name: "get_part_state", arguments: {} }));
      assert.equal(answer.isError, false, answer.text);
      assert.equal(answer.json?.part?.name, "voiceos");
      assert.equal(tab.execsSeen().length, execs);
    } catch (err) {
      if (err instanceof Error) err.message += `\nserver stderr: ${stderr.join("").trim().split(/\r?\n/).slice(-8).join(" | ")}`;
      throw err;
    }
  });

  await test("the hub and src/core/protocol.ts agree on the protocol number, and /api/status names the build", async () => {
    const source = fs.readFileSync(path.join(ROOT, "src", "core", "protocol.ts"), "utf8");
    const m = /export const PROTOCOL = (\d+);/.exec(source);
    assert.ok(m, "PROTOCOL in protocol.ts");
    assert.equal(PROTOCOL, Number(m[1]));
    const status = await getStatus();
    assert.equal(status.protocol, PROTOCOL);
    assert.match(status.build, /^[0-9a-f]{12}$/);
    assert.equal(status.pid, process.pid);
  });

  await test("saving exported files", async () => {
    const bytes = Buffer.from("solid bracket\nendsolid bracket\n");
    const saved = await saveFile("bracket.stl", bytes);
    assert.equal(saved.status, 200);
    assert.equal(saved.body.ok, true);
    assert.equal(saved.body.path, path.join(OUT, "bracket.stl"));
    assert.ok(path.isAbsolute(saved.body.path));
    assert.deepEqual(fs.readFileSync(saved.body.path), bytes);

    // Binary content, a name with spaces, an upper-case extension.
    const binary = Buffer.alloc(300000);
    for (let i = 0; i < binary.length; i++) binary[i] = (i * 31 + 7) & 0xff;
    const spaced = await saveFile(encodeURIComponent("My Part 2.STEP"), binary);
    assert.equal(spaced.status, 200);
    assert.equal(spaced.body.path, path.join(OUT, "My Part 2.STEP"));
    assert.ok(fs.readFileSync(spaced.body.path).equals(binary));

    // Saving again replaces the file.
    const again = await saveFile("bracket.stl", Buffer.from("v2"));
    assert.equal(again.body.path, path.join(OUT, "bracket.stl"));
    assert.equal(fs.readFileSync(again.body.path, "utf8"), "v2");

    for (const name of ["plate.dxf", "shot.png", "state.json"]) {
      assert.equal((await saveFile(name, Buffer.from("x"))).status, 200, name);
    }
    assert.ok(logs.some((l) => l.includes("saved bracket.stl")), "logs the save");
  });

  await test("bad file names, traversal attempts, empty and oversized files", async () => {
    const before = fs.readdirSync(OUT).sort();
    const bad = [
      "", "noext", "evil.exe", "page.html", "x.stl.exe", ".stl", "..", "nul.stl", "x(1).stl", "x%00.stl", "x.stl%00.png",
      "..%2Fescaped.stl", "..%5Cescaped.stl", "%2E%2E%2F%2E%2E%2Fescaped.stl", "sub%2Fescaped.stl", "sub%5Cescaped.stl",
      "C%3A%5Cescaped.stl", "%2Ftmp%2Fescaped.stl", "..%252Fescaped.stl", "a..b.stl", "%C3%A9.stl", "x.stl%20",
    ];
    for (const name of bad) {
      const r = await saveFile(name, Buffer.from("should not be saved"));
      assert.equal(r.status, 400, `name ${name}`);
      assert.equal(r.body.ok, false, `name ${name}`);
    }
    const missing = await fetch(`${BASE}/api/files`, { method: "POST", headers: H, body: Buffer.from("x") });
    assert.equal(missing.status, 400);
    await missing.arrayBuffer();

    const empty = await saveFile("empty.stl", Buffer.alloc(0));
    assert.equal(empty.status, 400);

    // The limit is 1 MB in this run (200 MB by default).
    const tooBig = await saveFile("big.stl", Buffer.alloc(1024 * 1024 + 1, 1));
    assert.equal(tooBig.status, 400);
    assert.equal(tooBig.body.ok, false);
    const atLimit = await saveFile("limit.stl", Buffer.alloc(1024 * 1024, 1));
    assert.equal(atLimit.status, 200);
    assert.equal(fs.statSync(atLimit.body.path).size, 1024 * 1024);

    // Oversized without a declared length (chunked upload).
    const chunked = await new Promise((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port: PORT, method: "POST", path: "/api/files?name=chunked.stl", headers: H }, (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode));
      });
      req.on("error", reject);
      for (let i = 0; i < 5; i++) req.write(Buffer.alloc(300 * 1024, 2));
      req.end();
    });
    assert.equal(chunked, 400);

    const after = fs.readdirSync(OUT).sort();
    assert.deepEqual(after, [...before, "limit.stl"].sort(), "nothing else was written, and no temp files are left");
    for (const escaped of [path.join(OUT, "..", "escaped.stl"), path.join(OUT, "..", "..", "escaped.stl"), path.join(ROOT, "escaped.stl")]) {
      assert.equal(fs.existsSync(escaped), false, escaped);
    }
    const wrongMethod = await fetch(`${BASE}/api/files?name=a.stl`, { headers: H });
    assert.equal(wrongMethod.status, 405);
    await wrongMethod.arrayBuffer();
    assert.equal((await getStatus()).ok, true);
  });

  await test("/api/open opens the app URL", async () => {
    opened.length = 0;
    const res = await fetch(`${BASE}/api/open`, { method: "POST", headers: H });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, opened: true, tabs: 0 });
    assert.deepEqual(opened, [BASE]);
    const get = await fetch(`${BASE}/api/open`, { headers: H });
    assert.equal(get.status, 405);
    await get.arrayBuffer();
    assert.equal(opened.length, 1);
  });

  await test("static files: content types, caching, SPA fallback", async () => {
    const index = await fetch(`${BASE}/`);
    assert.equal(index.status, 200);
    assert.match(index.headers.get("content-type"), /^text\/html/);
    assert.equal(index.headers.get("cache-control"), "no-cache");
    noCors(index.headers);
    const html = await index.text();
    assert.match(html, /Spoken Parts/);

    const js = await fetch(`${BASE}/assets/app-3f9a1c.js`);
    assert.equal(js.status, 200);
    assert.equal(js.headers.get("content-type"), "text/javascript");
    assert.equal(js.headers.get("cache-control"), "public, max-age=31536000, immutable");
    assert.equal(await js.text(), "console.log('app');");

    const wasm = await fetch(`${BASE}/assets/kernel-77aa01.wasm`);
    assert.equal(wasm.status, 200);
    assert.equal(wasm.headers.get("content-type"), "application/wasm");
    assert.match(wasm.headers.get("cache-control"), /immutable/);
    assert.equal((await wasm.arrayBuffer()).byteLength, 8);

    const css = await fetch(`${BASE}/assets/app-3f9a1c.css`);
    assert.match(css.headers.get("content-type"), /^text\/css/);
    await css.arrayBuffer();

    const svg = await fetch(`${BASE}/favicon.svg`);
    assert.equal(svg.headers.get("content-type"), "image/svg+xml");
    assert.equal(svg.headers.get("cache-control"), "no-cache");
    await svg.arrayBuffer();

    for (const route of ["/index.html", "/part/42", "/settings?tab=voice"]) {
      const res = await fetch(BASE + route);
      assert.equal(res.status, 200, route);
      assert.equal(await res.text(), html, route);
      assert.equal(res.headers.get("cache-control"), "no-cache", route);
    }
    for (const route of ["/missing.png", "/assets/missing-abc.js", "/assets/kernel.wasm"]) {
      const res = await fetch(BASE + route);
      assert.equal(res.status, 404, route);
      await res.arrayBuffer();
    }
    // No icon in this build: answer quietly instead of putting a 404 in the console.
    const icon = await fetch(`${BASE}/favicon.ico`);
    assert.equal(icon.status, 204);

    const head = await rawRequest({ method: "HEAD", path: "/assets/app-3f9a1c.js" });
    assert.equal(head.status, 200);
    assert.equal(head.headers["content-length"], "19");
    assert.equal(head.text, "");

    const etag = js.headers.get("etag");
    assert.ok(etag);
    const cached = await rawRequest({ path: "/assets/app-3f9a1c.js", headers: { "if-none-match": etag } });
    assert.equal(cached.status, 304);
    assert.equal(cached.text, "");

    const post = await fetch(`${BASE}/`, { method: "POST", body: "x" });
    assert.equal(post.status, 405);
    await post.arrayBuffer();
  });

  await test("static files: no way out of dist", async () => {
    const attempts = [
      "/../hub-secret.txt", "/..%2fhub-secret.txt", "/..%2Fhub-secret.txt", "/%2e%2e/hub-secret.txt", "/%2e%2e%2fhub-secret.txt",
      "/..%5chub-secret.txt", "/assets/..%2f..%2fhub-secret.txt", "/assets/../../hub-secret.txt", "/assets/%2e%2e/%2e%2e/hub-secret.txt",
      "//hub-secret.txt", "/..%252fhub-secret.txt", "/.%2e/hub-secret.txt", "/assets/..%2f..%2f..%2f..%2fpackage.json",
      "/..%2f..%2f..%2fpackage.json", "/../../../package.json", "/..\\..\\..\\package.json", "/%5c..%5c..%5c..%5cpackage.json",
      `/${encodeURIComponent(SECRET)}`, `/${encodeURIComponent(path.join(ROOT, "package.json"))}`, "/C:/Windows/win.ini", "/C%3A%5CWindows%5Cwin.ini",
      "/assets/app-3f9a1c.js%00.png", "/nul", "/assets/nul.js", "/..%2f..%2f..%2fserver%2fhub.mjs",
    ];
    for (const attempt of attempts) {
      const res = await rawRequest({ path: attempt });
      assert.ok(!res.text.includes("TOP-SECRET"), `${attempt} leaked the secret file`);
      assert.ok(!res.text.includes('"spoken-parts"'), `${attempt} leaked package.json`);
      assert.ok(!res.text.includes("startHub"), `${attempt} leaked the hub source`);
      assert.ok(!/\[fonts\]|for 16-bit app support/i.test(res.text), `${attempt} leaked a system file`);
      assert.ok([200, 400, 404].includes(res.status), `${attempt} -> ${res.status}`);
      if (res.status === 200) assert.match(res.text, /^<!doctype html><title>Spoken Parts/, `${attempt} served something other than index.html`);
    }
    assert.equal((await getStatus()).ok, true);
  });

  await test("/api/open does nothing while a tab is connected, so a restart never gives two tabs", async () => {
    const tab = await FakeTab.open("already-here");
    await waitFor("the tab to connect", async () => (await getStatus()).tabs >= 1);
    opened.length = 0;
    const res = await fetch(`${BASE}/api/open`, { method: "POST", headers: H });
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.opened, false);
    assert.ok(body.tabs >= 1);
    assert.deepEqual(opened, []);
    tab.close();
    await waitFor("the tab to go", async () => (await getStatus()).tabs === 0);
  });

  await test("npm start replaces a hub left running from an older build", async () => {
    const OLD_PORT = 4614;
    // A stand-in for a hub from before build stamps: answers /api/status like a hub, has no /api/quit.
    const fake = spawn(process.execPath, ["-e", `
      const http = require("node:http");
      http.createServer((req, res) => {
        res.writeHead(req.url === "/api/status" ? 200 : 404, { "content-type": "application/json" });
        res.end(JSON.stringify(req.url === "/api/status" ? { ok: true, version: "0.1.0", tabs: 1, active: null, exportDir: "x", url: "http://127.0.0.1:${OLD_PORT}" } : { ok: false }));
      }).listen(${OLD_PORT}, "127.0.0.1");`], { stdio: "ignore" });
    cleanups.push(() => fake.kill());
    await waitFor("the old hub to listen", async () => (await probeHub(OLD_PORT, 300)) !== null);
    const fakeGone = new Promise((resolve) => fake.once("exit", resolve));
    const child = spawn(process.execPath, [HUB_SCRIPT, "--port", String(OLD_PORT)], {
      cwd: ROOT,
      env: { ...process.env, SPOKEN_PARTS_NO_OPEN: "1", SPOKEN_PARTS_EXPORT_DIR: OUT },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (c) => (stderr += c));
    cleanups.push(() => child.kill());
    try {
      await waitFor("the new hub to take the port", async () => (await probeHub(OLD_PORT, 300))?.protocol === PROTOCOL, 15000);
      await fakeGone;
      assert.match(stderr, /older hub is running/);
      assert.match(stderr, /replacing it/);
      // Two current hubs: the second leaves the first alone.
      const second = await runHubProcess(["--port", String(OLD_PORT)]);
      assert.equal(second.code, 0, second.stderr);
      assert.match(second.stderr, /already running/);
    } finally {
      const gone = new Promise((resolve) => child.once("exit", resolve));
      child.kill();
      await gone;
    }
  });

  await test("single instance: a second hub on the same port", async () => {
    await assert.rejects(startHub({ port: PORT, exportDir: OUT, quiet: true }), (err) => err.code === "EADDRINUSE");
    const seen = await probeHub(PORT);
    assert.equal(seen?.ok, true);
    assert.equal(seen.url, BASE);

    opened.length = 0;
    const plain = await runHubProcess(["--port", String(PORT)]);
    assert.equal(plain.timedOut, false);
    assert.equal(plain.code, 0, plain.stderr);
    assert.match(plain.stderr, /already running/);
    assert.equal(opened.length, 0, "without --open the running hub is left alone");

    const withOpen = await runHubProcess(["--port", String(PORT), "--open"]);
    assert.equal(withOpen.code, 0, withOpen.stderr);
    assert.match(withOpen.stderr, /already running/);
    assert.deepEqual(opened, [BASE], "--open asks the running hub to open the app");

    const viaEnv = await new Promise((resolve) => {
      const child = spawn(process.execPath, [HUB_SCRIPT], {
        cwd: ROOT,
        env: { ...process.env, SPOKEN_PARTS_PORT: String(PORT), SPOKEN_PARTS_NO_OPEN: "1", SPOKEN_PARTS_EXPORT_DIR: OUT },
        stdio: ["ignore", "ignore", "pipe"],
      });
      let stderr = "";
      child.stderr.on("data", (c) => (stderr += c));
      const timer = setTimeout(() => child.kill(), 10000);
      child.on("exit", (code) => {
        clearTimeout(timer);
        resolve({ code, stderr });
      });
    });
    assert.equal(viaEnv.code, 0, viaEnv.stderr);
    assert.match(viaEnv.stderr, /already running/);

    const badPort = await runHubProcess(["--port", "banana"]);
    assert.equal(badPort.code, 1);
    assert.match(badPort.stderr, /port/i);

    // The first hub is untouched by all of that.
    assert.equal((await getStatus()).ok, true);
  });

  await test("close() stops the hub, drops tabs and frees the port", async () => {
    const tab = await FakeTab.open("closing");
    const pending = exec({ source: "agent", text: "in flight at shutdown", timeoutMs: 10000 }).catch((err) => err);
    await tab.nextExec();
    await stop();
    await tab.gone;
    const r = await pending;
    // Either the no_tab answer got out before the socket closed, or the call failed outright.
    if (!(r instanceof Error)) assert.equal(r.body.error, "no_tab");
    assert.equal(await probeHub(PORT, 500), null);
    await assert.rejects(fetch(`${BASE}/api/status`, { headers: H }));
  });

  await test("a port taken by another program is a clear error, exit 1", async () => {
    const other = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("not a hub");
    });
    await new Promise((resolve) => other.listen(PORT, "127.0.0.1", resolve));
    cleanups.push(() => new Promise((resolve) => other.close(resolve)));
    assert.equal(await probeHub(PORT), null);
    const r = await runHubProcess(["--port", String(PORT), "--open"]);
    assert.equal(r.timedOut, false);
    assert.equal(r.code, 1, r.stderr);
    assert.match(r.stderr, /in use/);
    assert.doesNotMatch(r.stderr, /already running/);
  });

  await test("run directly, the script starts a hub, logs to stderr and keeps stdout clean", async () => {
    const child = spawn(process.execPath, [HUB_SCRIPT, "--port", String(PORT)], {
      // A different working folder: dist and package.json are found from the script, not the cwd.
      cwd: path.join(ROOT, "tests"),
      env: { ...process.env, SPOKEN_PARTS_NO_OPEN: "1", SPOKEN_PARTS_EXPORT_DIR: OUT },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    const exited = new Promise((resolve) => child.on("exit", resolve));
    cleanups.push(async () => {
      child.kill();
      await exited;
      await sleep(100);
    });
    const status = await waitFor("the hub process to answer", () => probeHub(PORT, 300), 8000);
    assert.equal(status.url, BASE);
    assert.equal(status.exportDir, OUT);
    assert.equal(status.version, JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version);
    const tab = await FakeTab.open("cli");
    const pending = exec({ source: "typed", text: "make a plate 96 by 64" });
    tab.reply(await tab.nextExec(), [result("box", "Made a plate.")]);
    assert.equal((await pending).body.results[0].say, "Made a plate.");
    await tab.close();
    await waitFor("the log lines", () => /gone/.test(stderr));
    assert.match(stderr, /listening on http:\/\/127\.0\.0\.1:4599/);
    assert.match(stderr, /tab .* connected/);
    assert.match(stderr, /exec typed "make a plate 96 by 64" -> ok \d+ms/);
    assert.equal(stdout, "");
    for (const line of stderr.trim().split("\n")) assert.match(line, /^\[hub\] /, "one line per event");
  });

  await test("dead sockets are dropped by the ping", async () => {
    await start({ pingMs: 120 });
    cleanups.push(stop);
    const alive = await FakeTab.open("alive");
    const dead = await FakeTab.open("dead", { wsOptions: { autoPong: false } });
    alive.status({ focused: false });
    dead.status({ focused: true });
    await waitFor("both tabs", async () => {
      const s = await getStatus();
      return s.tabs === 2 && s.active?.part.name === "dead";
    });
    await waitFor("the silent tab to be dropped", async () => (await getStatus()).tabs === 1, 3000);
    await dead.gone;
    assert.equal(alive.closed, false);
    assert.equal(await activeName(), "alive");
    await sleep(400);
    assert.equal((await getStatus()).tabs, 1, "a tab that answers pings stays");
    assert.ok(logs.some((l) => l.includes("no pong")));
  });

  await test("--open opens the app only when no tab connects", async () => {
    opened.length = 0;
    await start({ open: true, openDelayMs: 250 });
    await sleep(120);
    assert.equal(opened.length, 0, "not before the delay");
    await waitFor("the app to be opened", () => opened.length === 1, 2000);
    assert.deepEqual(opened, [BASE]);
    await stop();

    opened.length = 0;
    await start({ open: true, openDelayMs: 250 });
    cleanups.push(stop);
    await FakeTab.open("already-open");
    await sleep(500);
    assert.equal(opened.length, 0, "a tab reconnected, so nothing is opened");
  });

  await test("without a build, / says to run npm run build", async () => {
    await start({ distDir: path.join(ROOT, "tests", "out", "hub-no-such-dist") });
    cleanups.push(stop);
    for (const route of ["/", "/part/42"]) {
      const res = await fetch(BASE + route);
      assert.equal(res.status, 503, route);
      assert.match(res.headers.get("content-type"), /^text\/plain/);
      assert.match(await res.text(), /npm run build/);
    }
    // The API does not depend on the build, and says that the build is missing so a caller can tell the person.
    const unbuilt = await getStatus();
    assert.equal(unbuilt.ok, true);
    assert.equal(unbuilt.appBuilt, false);
    assert.equal(unbuilt.root, ROOT);
    const tab = await FakeTab.open("no-build");
    const pending = exec({ source: "api", text: "box" });
    tab.reply(await tab.nextExec(), [result("box", "works")]);
    assert.equal((await pending).body.results[0].say, "works");
  });

  await test("--dev points at the Vite server and serves no static files", async () => {
    await start({ dev: true });
    cleanups.push(stop);
    const status = await getStatus();
    assert.equal(status.url, "http://localhost:5273");
    assert.equal(status.appBuilt, true, "in dev the pages come from Vite, so there is nothing to build");
    assert.equal(hub.url, "http://localhost:5273");
    for (const route of ["/", "/assets/app-3f9a1c.js"]) {
      const res = await fetch(BASE + route, { redirect: "manual" });
      assert.equal(res.status, 302, route);
      assert.equal(res.headers.get("location"), `http://localhost:5273${route}`);
      await res.arrayBuffer();
    }
    opened.length = 0;
    await fetch(`${BASE}/api/open`, { method: "POST", headers: H });
    assert.deepEqual(opened, ["http://localhost:5273"]);
    // Vite proxies the socket with the page's origin.
    assert.deepEqual(await handshake(WS_URL, { origin: "http://localhost:5273", headers: { host: "localhost:5273" } }), { open: true });
  });
}

const watchdog = setTimeout(() => {
  console.log("FAIL  the test run did not finish within 180 s");
  process.exit(1);
}, 180000);

try {
  await main();
} catch (err) {
  failed++;
  console.log(`FAIL  the test run stopped early\n      ${err?.stack ?? err}`);
} finally {
  clearTimeout(watchdog);
  try {
    await stop();
  } catch {
    // Already reported above if it matters.
  }
  fs.rmSync(SECRET, { force: true });
}

console.log(`\n${passed} passed, ${failed} failed`);
// Set the code and let the process end by itself: process.exit() straight
// after fetch() can crash Node on Windows. The timer is only a safety net.
process.exitCode = failed === 0 ? 0 : 1;
setTimeout(() => process.exit(process.exitCode), 5000).unref();
