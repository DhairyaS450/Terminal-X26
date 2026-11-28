// Verifies the built integration the way VoiceOS uses it: real MCP over
// stdio to voiceos/integration/server.ts, launched with VoiceOS's own bun and
// with the integration folder as the working directory.
//
//   node voiceos/verify.mjs --mock-hub   a stand-in hub on port 4598; needs no browser
//   node voiceos/verify.mjs              the real hub on SPOKEN_PARTS_PORT (default 4517);
//                                        needs an open Spoken Parts tab, and replaces the part in it
//   --verbose                            also print what each tool and hook returned
//   --lenient-timing                     report hook times over budget as warnings, not failures
//
// Exit code 0 when every check passes, 1 otherwise.

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import http from "node:http";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { build } from "esbuild";
import { validateGlance, validateManifest, validatePreview } from "./validate.mjs";

import { BUILD as HUB_BUILD, PROTOCOL as HUB_PROTOCOL } from "../server/hub.mjs";
import { bundleStamp, sourceHash } from "./stamp.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const FOLDER = join(HERE, "integration");
const MOCK = process.argv.includes("--mock-hub");
const VERBOSE = process.argv.includes("--verbose");
// For runs where the clock means nothing, such as a browser drawing in software on a busy machine.
const LENIENT_TIMING = process.argv.includes("--lenient-timing");
const MOCK_PORT = 4598;
const PORT = MOCK ? MOCK_PORT : Number(process.env.SPOKEN_PARTS_PORT) || 4517;
const TRANSCRIPT_BUDGET_MS = 500;
const DICTATION_BUDGET_MS = 250;
const HOOK_RUNS = 20;

// ------------------------------------------------------------------ reporting

let failures = 0;
let passes = 0;
function pass(name, detail = "") {
  passes += 1;
  console.log(`PASS ${name}${detail ? `  (${detail})` : ""}`);
}
function fail(name, detail) {
  failures += 1;
  console.log(`FAIL ${name}: ${detail}`);
}
function check(name, ok, detail, okDetail = "") {
  if (ok) pass(name, okDetail);
  else fail(name, detail);
  return ok;
}
const note = (line) => console.log(`     ${line}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const short = (v, n = 200) => {
  const s = typeof v === "string" ? v : JSON.stringify(v);
  return s.length > n ? `${s.slice(0, n)}...` : s;
};

function stats(times) {
  const sorted = [...times].sort((a, b) => a - b);
  const at = (q) => sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)];
  return { p50: at(0.5), p95: at(0.95), max: sorted[sorted.length - 1] };
}
const fmt = (s) => `p50 ${s.p50.toFixed(1)} ms, p95 ${s.p95.toFixed(1)} ms, max ${s.max.toFixed(1)} ms`;

// ------------------------------------------------------------------ the stand-in hub

/** Load the project's real parser, so the stand-in hub understands text the way the browser does. */
async function loadParser() {
  const out = await build({ entryPoints: [join(ROOT, "src", "core", "parser.ts")], bundle: true, format: "esm", platform: "neutral", target: "es2022", write: false, logLevel: "silent" });
  return import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString("base64")}`);
}

const TINY_JPEG = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==";
const STEP_TITLES = { extrude: "Extrude", hole: "M4 clearance hole", slot: "Slot", pocket: "Pocket", pattern: "Pattern", cpattern: "Circular pattern", fillet: "Fillet", chamfer: "Chamfer", kit: "Kit holes", rotate: "Rotate", mirror: "Mirror" };

function createMockHub(parser) {
  const exportDir = join(ROOT, "tests", "out", "voiceos", "exports");
  mkdirSync(exportDir, { recursive: true });
  const mock = {
    tab: true,
    focused: true,
    visible: true,
    built: true,
    // Answer everything with HTTP 403, as the hub does to a caller it does not accept.
    forbid: false,
    execDelayMs: 0,
    failNext: false,
    connectOnOpen: false,
    // Hang up on the next N requests without answering, as a hub does to a connection it closed while idle.
    resetNext: 0,
    // Run the next exec, then hang up before the answer leaves.
    resetAfterRun: false,
    opens: 0,
    /** Every exec that was run. A repeat of a requestId is answered from memory and counted in `repeats` instead. */
    requests: [],
    repeats: 0,
    /** Every /api/mark body, in order of arrival. */
    marks: [],
    /** Every request the hub received: "GET /api/status" and so on, in order of arrival. */
    seen: [],
    remembered: new Map(),
    steps: [],
    // What the stand-in says about itself: the current protocol and build, unless a check sets an old one.
    protocol: HUB_PROTOCOL,
    server: null,
  };

  const part = () => ({
    name: mock.steps.length ? "plate-96x64x3" : "part",
    steps: mock.steps.map((s, i) => ({ n: i + 1, title: s.title, detail: s.detail, ok: true })),
    size: mock.steps.length ? [96, 64, 3] : null,
    volume: mock.steps.length ? 18240.5 : 0,
    material: "aluminium",
    kit: "gobilda",
  });

  const status = () => ({
    ok: true,
    version: "mock",
    tabs: mock.tab ? 1 : 0,
    active: mock.tab
      ? { focused: mock.focused, visible: mock.visible, part: part(), pointer: { kind: "face", desc: "top face", point: [12.5, -4, 3], selectedFaces: 0, selectedEdges: 2 }, lastSeenMs: 40 }
      : null,
    exportDir,
    url: `http://127.0.0.1:${MOCK_PORT}`,
    appBuilt: mock.built,
    root: ROOT,
    protocol: mock.protocol,
    build: HUB_BUILD,
  });

  function run(cmd) {
    if (mock.failNext) {
      mock.failNext = false;
      return { ok: false, type: cmd.type, say: "Point at a face or select some edges first.", changed: false };
    }
    const base = { ok: true, type: cmd.type, changed: false };
    switch (cmd.type) {
      case "create":
        mock.steps = [{ title: "Plate", detail: "96 × 64 × 3" }];
        if (cmd.holes) mock.steps.push({ title: "M4 clearance hole × 4", detail: "Ø4.5 · through · corners, 6 in" });
        return { ...base, changed: true, say: "Plate, 96 by 64, 3 thick." };
      case "undo":
        mock.steps.pop();
        return { ...base, changed: true, say: "Undone." };
      case "reset":
        mock.steps = [];
        return { ...base, changed: true, say: "Cleared. Start a new part." };
      case "inspect":
        return {
          ...base,
          say: "About 49 grams in aluminium 6061.",
          data: { grams: 49.2, material: "aluminium" },
          card: [
            { type: "header", icon: "chart", title: "Weight", trailing: "Aluminium 6061" },
            { type: "stats", items: [{ label: "Mass", value: "49.2 g" }, { label: "Volume", value: "18.2 cm³" }] },
          ],
        };
      case "export":
        return {
          ...base,
          say: `Exported ${cmd.formats.map((f) => f.toUpperCase()).join(" and ")}.`,
          files: cmd.formats.map((f) => ({ name: `plate-96x64x3.${f}`, format: f, path: join(exportDir, `plate-96x64x3.${f}`), size: 20484 })),
        };
      case "look":
        // A 1x1 JPEG: enough to see the picture reach the client as an image block.
        return { ...base, say: "Here is the part.", data: { look: true, image: TINY_JPEG } };
      case "scene":
        return {
          ...base,
          say: `part: ${mock.steps.length} steps.`,
          data: {
            name: "plate-96x64x3",
            steps: mock.steps.map((st, i) => ({ n: i + 1, title: st.title, detail: st.detail, ok: true })),
            faces: [{ id: 0, type: "plane", side: "top", center: [0, 0, 3], size: [96, 64, 0], area: 6144 }],
            edges: [{ id: 0, type: "line", mid: [0, -32, 3], len: 96, classes: ["outline", "top"] }],
          },
        };
      case "view":
      case "display":
      case "section":
      case "zoom":
      case "spin":
      case "orbit":
      case "select":
        return { ...base, say: cmd.type === "view" ? `${cmd.view} view.` : "Done." };
      case "resize":
      case "edit":
      case "move":
      case "delete":
      case "redo":
      case "goto":
      case "material":
      case "kitset":
        return { ...base, changed: true, say: "Changed." };
      default:
        mock.steps.push({ title: STEP_TITLES[cmd.type] ?? cmd.type, detail: "mock step" });
        return { ...base, changed: true, say: `${STEP_TITLES[cmd.type] ?? cmd.type} added.` };
    }
  }

  const send = (res, code, body) => {
    const json = JSON.stringify(body);
    res.writeHead(code, { "content-type": "application/json", "content-length": Buffer.byteLength(json) });
    res.end(json);
  };

  mock.server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      const url = new URL(req.url, "http://x");
      mock.seen.push(`${req.method} ${url.pathname}`);
      if (mock.resetNext > 0) {
        mock.resetNext -= 1;
        return void req.socket.destroy();
      }
      if (mock.forbid || req.headers["x-spoken-parts"] !== "1") return send(res, 403, { ok: false, error: "forbidden", message: "Calls to the hub need the x-spoken-parts: 1 header and a local origin." });
      if (req.method === "GET" && url.pathname === "/api/status") return send(res, 200, status());
      if (req.method === "POST" && url.pathname === "/api/open") {
        mock.opens += 1;
        if (mock.connectOnOpen) setTimeout(() => (mock.tab = true), 300);
        return send(res, 200, { ok: true });
      }
      if (req.method === "POST" && url.pathname === "/api/mark") {
        let body = {};
        try {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        } catch {
          return send(res, 400, { ok: false, error: "bad_request", message: "The body is not valid JSON." });
        }
        mock.marks.push(body);
        return send(res, 200, { ok: true, tabs: mock.tab ? 1 : 0 });
      }
      if (req.method === "POST" && url.pathname === "/api/exec") {
        let body;
        try {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
          return send(res, 400, { ok: false, error: "bad_request", message: "The request was not JSON.", results: [], state: null });
        }
        // Like the real hub: the same requestId again gets the first answer and is not run again.
        const known = typeof body.requestId === "string" ? mock.remembered.get(body.requestId) : undefined;
        if (known) {
          mock.repeats += 1;
          return send(res, 200, known);
        }
        const answer = (code, response) => {
          if (typeof body.requestId === "string") mock.remembered.set(body.requestId, response);
          if (mock.resetAfterRun) {
            mock.resetAfterRun = false;
            return void req.socket.destroy();
          }
          return send(res, code, response);
        };
        mock.requests.push(body);
        if (!mock.tab) return send(res, 200, { ok: false, error: "no_tab", message: "No Spoken Parts tab is open.", results: [], state: null });
        const t0 = Date.now();
        if (mock.execDelayMs) await sleep(mock.execDelayMs);
        let commands = body.commands;
        if (!Array.isArray(commands)) {
          const parsed = parser.parse(String(body.text ?? ""));
          if (!parsed.ok) {
            return answer(200, { ok: true, results: [{ ok: false, type: "unknown", say: parsed.hint ?? "I did not catch a CAD command in that.", changed: false }], state: part(), ms: Date.now() - t0 });
          }
          commands = parsed.commands;
        }
        const results = [];
        for (const cmd of commands) {
          const r = run(cmd);
          results.push(r);
          if (!r.ok) break;
        }
        return answer(200, { ok: true, results, state: part(), ms: Date.now() - t0 });
      }
      return send(res, 404, { ok: false, error: "bad_request", message: "not found", results: [], state: null });
    });
  });
  return mock;
}

// ------------------------------------------------------------------ the server under test

const VENDORED_BUN = process.platform === "win32" ? "C:\\Program Files\\VoiceOS\\resources\\bun-runtime\\bun.exe" : "/Applications/VoiceOS.app/Contents/Resources/bun-runtime/bun";

function pickRuntime() {
  const forced = process.env.VERIFY_RUNTIME;
  const bun = process.env.VOICEOS_BUN || VENDORED_BUN;
  if (forced !== "node" && existsSync(bun)) return { command: bun, args: ["server.ts"], label: `VoiceOS's own bun (${bun})`, real: true };
  // Node 24 runs the bundled file directly: it is plain JavaScript in a .ts file.
  return { command: process.execPath, args: ["server.ts"], label: `node ${process.version} (${forced === "node" ? "forced with VERIFY_RUNTIME=node" : `the VoiceOS bun was not found at ${bun}`}; this is NOT the real runtime)`, real: false };
}

async function startServer(runtime, env = {}) {
  const stderr = [];
  const transport = new StdioClientTransport({
    command: runtime.command,
    args: runtime.args,
    cwd: FOLDER,
    // As VoiceOS launches a local server: the MCP SDK's reduced default environment (the transport adds it
    // to what is given here), bun's JIT off, the preference as a variable. Nothing else of this shell leaks in.
    env: { BUN_JSC_useJIT: "false", FAST_COMMANDS: "true", SPOKEN_PARTS_PORT: String(PORT), SPOKEN_PARTS_ROOT: ROOT, SPOKEN_PARTS_TURN_LOG: process.env.SPOKEN_PARTS_TURN_LOG ?? "off", ...env },
    stderr: "pipe",
  });
  transport.stderr?.on("data", (chunk) => stderr.push(String(chunk)));
  const client = new Client({ name: "spoken-parts-verify", version: "1.0.0" });
  await client.connect(transport);
  return { client, stderr, close: () => client.close().catch(() => undefined) };
}

/** Call a hook tool exactly as VoiceOS does and time the whole round trip. */
async function callHook(client, name, payload) {
  const t0 = performance.now();
  const result = await client.callTool({ name, arguments: { payload_json: JSON.stringify(payload) } }, undefined, { timeout: 5000 });
  const elapsed = performance.now() - t0;
  const text = Array.isArray(result.content) ? result.content.find((c) => c && c.type === "text" && typeof c.text === "string")?.text : undefined;
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  const shownKey = name + JSON.stringify(payload);
  if (VERBOSE && !callHook.shown.has(shownKey)) {
    callHook.shown.add(shownKey);
    note(`${name} <- ${short(payload.transcript ?? payload.text ?? "", 80)} -> ${short(text ?? "", 900)}`);
  }
  return { elapsed, isError: !!result.isError, parsed, text };
}

callHook.shown = new Set();

// The frontmost app as VoiceOS reports it. On macOS it has a bundle id. On Windows (VoiceOS 0.1.43) it has
// none: only the process name. On both, a browser whose address bar VoiceOS can read is named after the site,
// and the hub's own address, 127.0.0.1, comes out of that as "0.1".
const CHROME_MAC = { bundleId: "com.google.Chrome", name: "Google Chrome" };
const CHROME_WINDOWS = { name: "chrome" };
const APP_PAGE = { bundleId: "com.google.Chrome", name: "0.1" };
const APP_PAGE_WINDOWS = { name: "localhost" };
const OTHER_PAGE = { bundleId: "com.google.Chrome", name: "google.com" };
const EDITOR_WINDOWS = { name: "Code" };
const EDITOR_MAC = { bundleId: "com.microsoft.VSCode", name: "Code" };
// A payload with no app in it at all is passed as null.
const transcriptPayload = (transcript, frontmostApp = CHROME_MAC) => ({ hookApiVersion: 1, event: "transcript", transcript, source: "voice", detectedLanguage: "en", audioDurationMs: 1400, sessionId: "verify", frontmostApp: frontmostApp ?? undefined });
const dictationPayload = (text, targetApp = CHROME_MAC) => ({ hookApiVersion: 1, event: "dictation", text, rawTranscript: text.toLowerCase().replace(/[.,]/g, ""), detectedLanguage: "en", targetApp: targetApp ?? undefined });
const decisionOf = (r) => (r.parsed && (r.parsed.decision === "handled" || r.parsed.decision === "block") ? r.parsed.decision : "continue");

async function timeHook(client, label, tool, payload, budget, expect) {
  const times = [];
  const wrong = [];
  let last = null;
  for (let i = 0; i < HOOK_RUNS; i++) {
    const r = await callHook(client, tool, payload);
    times.push(r.elapsed);
    last = r;
    if (r.isError || !r.parsed) wrong.push(`run ${i + 1}: no JSON HookResult (${short(r.text ?? "")})`);
    else if (expect && decisionOf(r) !== expect) wrong.push(`run ${i + 1}: decision ${decisionOf(r)}, expected ${expect}`);
  }
  const s = stats(times);
  let within = s.max < budget;
  if (!within && LENIENT_TIMING) {
    console.log(`WARN hook ${label}: slowest call took ${s.max.toFixed(1)} ms, over the ${budget} ms budget (${fmt(s)}); not counted because of --lenient-timing`);
    within = true;
  }
  check(`hook ${label}`, within && wrong.length === 0, !within ? `slowest call took ${s.max.toFixed(1)} ms, the budget is ${budget} ms (${fmt(s)})` : wrong.slice(0, 3).join("; "), `${HOOK_RUNS} calls, ${fmt(s)}, budget ${budget} ms${expect ? `, all ${expect}` : `, decision ${decisionOf(last)}`}`);
  return last;
}

// ------------------------------------------------------------------ checks

function sameSchema(manifestTool, liveTool) {
  const problems = [];
  const a = manifestTool.inputSchema ?? {};
  const b = liveTool.inputSchema ?? {};
  const pa = a.properties ?? {};
  const pb = b.properties ?? {};
  for (const k of Object.keys(pa)) if (!(k in pb)) problems.push(`${k}: in the manifest, not registered`);
  for (const k of Object.keys(pb)) if (!(k in pa)) problems.push(`${k}: registered, not in the manifest`);
  for (const k of Object.keys(pa)) {
    if (!(k in pb)) continue;
    for (const field of ["type", "description", "minimum", "maximum"]) {
      if (pa[k][field] !== pb[k][field]) problems.push(`${k}.${field}: manifest ${JSON.stringify(pa[k][field])}, server ${JSON.stringify(pb[k][field])}`);
    }
    if (JSON.stringify(pa[k].enum ?? null) !== JSON.stringify(pb[k].enum ?? null)) problems.push(`${k}.enum differs`);
  }
  const ra = [...(a.required ?? [])].sort().join(",");
  const rb = [...(b.required ?? [])].sort().join(",");
  if (ra !== rb) problems.push(`required: manifest [${ra}], server [${rb}]`);
  return problems;
}

function readToolResult(result) {
  const text = Array.isArray(result.content) ? result.content.find((c) => c && c.type === "text" && typeof c.text === "string")?.text : undefined;
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  const images = Array.isArray(result.content) ? result.content.filter((c) => c && c.type === "image" && typeof c.data === "string" && /^image\//.test(c.mimeType ?? "")) : [];
  return { text, json, isError: !!result.isError, images };
}

async function hubGet(path) {
  const res = await fetch(`http://127.0.0.1:${PORT}${path}`, { headers: { "x-spoken-parts": "1" }, signal: AbortSignal.timeout(2000) });
  return res.json();
}

async function main() {
  console.log(`Spoken Parts integration verify: ${MOCK ? `stand-in hub on port ${MOCK_PORT}` : `real hub on port ${PORT}`}`);

  // --- the folder
  const manifestFile = join(FOLDER, "voiceos.integration.json");
  const previewFile = join(FOLDER, "voiceos.integration.preview.json");
  if (!existsSync(manifestFile) || !existsSync(join(FOLDER, "server.ts")) || !existsSync(previewFile)) {
    fail("integration folder", `${FOLDER} is not built. Run "node voiceos/build.mjs" first.`);
    return;
  }
  const stamp = bundleStamp(join(FOLDER, "server.ts"));
  const current = stamp ? sourceHash(stamp.files) : null;
  check(
    "the integration folder is built from the current sources",
    !!stamp && stamp.hash === current,
    stamp ? `server.ts was built from sources ${stamp.hash}, they are now ${current}. Run "node voiceos/build.mjs", then press Reload on the Spoken Parts page in VoiceOS.` : 'server.ts carries no source stamp. Run "node voiceos/build.mjs".',
    `source hash ${current}, ${stamp?.files.length} files`,
  );
  const manifest = JSON.parse(readFileSync(manifestFile, "utf8"));
  const preview = JSON.parse(readFileSync(previewFile, "utf8"));
  check("manifest and preview are schemaVersion 1", manifest.schemaVersion === 1 && preview.schemaVersion === 1, `manifest ${manifest.schemaVersion}, preview ${preview.schemaVersion}`);
  const mv = validateManifest(manifest);
  check("manifest passes validation", mv.ok, mv.errors.slice(0, 5).join("; "));
  const pv = validatePreview(preview, manifest);
  check("preview fixture has safe args for every tool", pv.length === 0, pv.slice(0, 5).join("; "));
  const runtimeDecl = manifest.runtime ?? {};
  check("manifest runtime is bun server.ts", runtimeDecl.kind === "local-mcp" && runtimeDecl.command === "bun" && JSON.stringify(runtimeDecl.args) === '["server.ts"]', short(runtimeDecl));

  const runtime = pickRuntime();
  if (runtime.real) pass("runtime", runtime.label);
  else console.log(`WARN runtime: ${runtime.label}`);

  // --- the hub
  let mock = null;
  if (MOCK) {
    mock = createMockHub(await loadParser());
    await new Promise((res, rej) => mock.server.once("error", rej).listen(MOCK_PORT, "127.0.0.1", res));
  } else {
    let status = null;
    try {
      status = await hubGet("/api/status");
    } catch {
      status = null;
    }
    if (!status || !status.active) {
      fail("real hub", status ? `the hub is up but no Spoken Parts tab is connected. Open ${status.url} and run this again, or use --mock-hub.` : `no hub on port ${PORT}. Run "npm start" and wait for the tab, or use --mock-hub.`);
      return;
    }
    pass("real hub", `${status.tabs} tab(s), focused ${status.active.focused}, visible ${status.active.visible}`);
    note("This run replaces the part in the open tab with a small sample part.");
  }

  // --- handshake
  let server;
  try {
    server = await startServer(runtime, MOCK ? { SPOKEN_PARTS_TAB_WAIT_MS: "1200", SPOKEN_PARTS_HUB_WAIT_MS: "1200", FAST_COMMANDS: "true" } : {});
  } catch (err) {
    fail("MCP initialize handshake", `${err.message}`);
    mock?.server.close();
    return;
  }
  const { client } = server;
  try {
    const info = client.getServerVersion();
    check("MCP initialize handshake", !!info && info.name === "spoken-parts", short(info), `${info?.name} v${info?.version}`);
    const instructions = client.getInstructions() ?? "";
    check("the server instructions are sent", /millimetres/.test(instructions) && /pointer/.test(instructions), short(instructions), `${instructions.split(/\r?\n/).length} lines`);

    // --- tools/list
    const listed = (await client.listTools()).tools;
    const hookTools = listed.filter((t) => t.name.startsWith("voiceos_hook_"));
    const liveTools = listed.filter((t) => !t.name.startsWith("voiceos_hook_"));
    const liveNames = liveTools.map((t) => t.name);
    const manifestNames = manifest.tools.map((t) => t.name);
    const missing = manifestNames.filter((n) => !liveNames.includes(n));
    const extra = liveNames.filter((n) => !manifestNames.includes(n));
    check("tools/list matches the manifest in both directions", missing.length === 0 && extra.length === 0, `in the manifest but not registered: [${missing.join(", ")}]; registered but not in the manifest: [${extra.join(", ")}]`, `${liveNames.length} tools`);

    const HOOK_NAMES = { transcript: "voiceos_hook_transcript", dictation: "voiceos_hook_dictation", preToolUse: "voiceos_hook_pre_tool_use", postToolUse: "voiceos_hook_post_tool_use", turnComplete: "voiceos_hook_turn_complete" };
    const declared = Object.keys(manifest.hooks ?? {});
    const hookMissing = declared.filter((h) => !hookTools.some((t) => t.name === HOOK_NAMES[h]));
    const hookUndeclared = hookTools.filter((t) => !declared.some((h) => HOOK_NAMES[h] === t.name)).map((t) => t.name);
    check("every declared hook has its reserved tool, and no others", hookMissing.length === 0 && hookUndeclared.length === 0, `declared without a tool: [${hookMissing.join(", ")}]; tools without a declaration: [${hookUndeclared.join(", ")}]`, hookTools.map((t) => t.name).join(", "));
    check("hook tools are not listed in the manifest", !manifestNames.some((n) => n.startsWith("voiceos_hook_")), "the manifest lists a voiceos_hook_* tool");
    check("hook tools take payload_json", hookTools.every((t) => t.inputSchema?.properties?.payload_json?.type === "string"), "a hook tool does not declare a string payload_json");

    const drift = [];
    for (const mt of manifest.tools) {
      const lt = liveTools.find((t) => t.name === mt.name);
      if (!lt) continue;
      for (const p of sameSchema(mt, lt)) drift.push(`${mt.name}.${p}`);
      if (lt.description !== mt.description) drift.push(`${mt.name}: description differs`);
    }
    check("registered input schemas and descriptions equal the manifest", drift.length === 0, drift.slice(0, 6).join("; "));

    const weak = liveTools.filter((t) => typeof t.description !== "string" || t.description.length < 60 || !/\bUse (?:when|before|after|for)\b/.test(t.description)).map((t) => t.name);
    check("every tool has a description worth routing on", weak.length === 0, `too thin: ${weak.join(", ")}`);

    // --- every tool with its preview args
    for (const mt of manifest.tools) {
      const fixture = preview.tools[mt.name];
      if (!fixture) continue;
      const before = mock ? mock.requests.length : 0;
      let r;
      try {
        r = readToolResult(await client.callTool({ name: mt.name, arguments: fixture.args }, undefined, { timeout: 60000 }));
      } catch (err) {
        fail(`tool ${mt.name}`, `the call threw: ${err.message}`);
        continue;
      }
      if (r.isError) {
        fail(`tool ${mt.name}`, `returned an error: ${short(r.text ?? "")}`);
        continue;
      }
      if (!r.json) {
        fail(`tool ${mt.name}`, `the result text is not JSON: ${short(r.text ?? "(no text)")}`);
        continue;
      }
      const blocks = r.json._voiceos_glance?.blocks;
      const g = validateGlance(blocks);
      const problems = [];
      if (!Array.isArray(blocks) || blocks.length < 1 || blocks.length > 3) problems.push(`expected 1-3 glance blocks, got ${Array.isArray(blocks) ? blocks.length : "none"}`);
      if (!g.ok) problems.push(...g.errors.slice(0, 3));
      if (typeof r.json.say !== "string" || !r.json.say.trim()) problems.push("no `say` sentence for the model to narrate");
      if (r.json.ok !== true) problems.push("`ok` is not true");
      if (mt.name === "export_part") {
        const files = r.json.files;
        if (!Array.isArray(files) || !files.length) problems.push("no files in the export result");
        else if (!files.every((f) => typeof f.path === "string" && isAbsolute(f.path))) problems.push("export file paths are not absolute");
        if (typeof r.json.next_step !== "string" || !r.json.next_step.includes(files?.[0]?.path ?? "\0")) problems.push("next_step does not name the saved file");
      }
      if (mt.name === "get_part_state" && (!Array.isArray(r.json.results?.[0]?.data?.faces) || !Array.isArray(r.json.results?.[0]?.data?.steps))) problems.push("no faces or steps in the scene summary");
      if (mt.name === "look" && !r.images.length) problems.push("no image block in the look result");
      if (mt.name === "look" && JSON.stringify(r.json).includes("base64")) problems.push("the picture also travels as text");
      if (mock) {
        const sent = mock.requests.slice(before);
        if (mt.name === "open_app") {
          if (sent.length) problems.push("a read-only tool sent an exec to the hub");
        } else if (sent.length !== 1 || sent[0].source !== "agent") problems.push(`expected one exec with source "agent", saw ${short(sent.map((s) => s.source))}`);
        else if (mt.name === "run_cad_command" ? typeof sent[0].text !== "string" || sent[0].commands !== undefined : !Array.isArray(sent[0].commands) || sent[0].text !== undefined) {
          problems.push(`wrong exec shape: ${short(sent[0])}`);
        } else if (sent[0].usePointerMark !== true) problems.push("the exec does not ask for the pointer snapshot (usePointerMark)");
        else if (typeof sent[0].requestId !== "string" || sent[0].requestId.length < 8) problems.push("the exec carries no requestId, so a retry could run it twice");
        // The stand-in hub sends its own card only for inspect; everywhere else the server builds one of the expected size.
        // list_parameters is an inspect too (q "parameters"), so it also gets the stand-in hub's own card.
        const inspects = mt.name === "inspect_part" || mt.name === "list_parameters";
        if (!inspects && Array.isArray(blocks) && blocks.length !== fixture.expectedGlanceBlocks) problems.push(`built ${blocks.length} glance blocks, the fixture expects ${fixture.expectedGlanceBlocks}`);
        if (inspects && Array.isArray(blocks) && blocks[1]?.type !== "stats") problems.push("the app's own card was not passed through");
      } else if (Array.isArray(blocks) && blocks.length !== fixture.expectedGlanceBlocks) {
        note(`${mt.name}: ${blocks.length} glance blocks (the fixture expects ${fixture.expectedGlanceBlocks} when the server builds the card itself)`);
      }
      check(`tool ${mt.name}`, problems.length === 0, problems.join("; "), `${Array.isArray(blocks) ? blocks.length : 0} blocks: ${short(r.json.say ?? "", 60)}`);
      if (VERBOSE) note(short(r.text ?? "", 1400));
    }

    // --- honesty and forgiveness (stand-in hub only: these need a hub that misbehaves on demand)
    if (mock) {
      mock.failNext = true;
      let r = readToolResult(await client.callTool({ name: "round_edges", arguments: { kind: "fillet", size: 2 } }));
      check("a failed command comes back as an error with the app's sentence", r.isError && /Point at a face/.test(r.text ?? ""), `isError ${r.isError}, text ${short(r.text ?? "")}`);

      let before = mock.requests.length;
      r = readToolResult(await client.callTool({ name: "extrude_face", arguments: { distance: "20 mm" } }));
      const sent = mock.requests[before];
      check('numbers sent as text are read ("20 mm" is 20)', !r.isError && sent?.commands?.[0]?.dist === 20 && sent.commands[0].face === "pointer", `isError ${r.isError}, sent ${short(sent ?? null)}`);

      before = mock.requests.length;
      r = readToolResult(await client.callTool({ name: "add_hole", arguments: { screw_size: "M7", where: "pointer" } }));
      check("an unknown screw size is refused with the valid sizes", r.isError && /M3/.test(r.text ?? "") && mock.requests.length === before, `isError ${r.isError}, text ${short(r.text ?? "")}`);

      r = readToolResult(await client.callTool({ name: "run_cad_command", arguments: { command: "what is the weather in Paris" } }));
      check("words the app cannot parse come back as an error", r.isError, `isError ${r.isError}, text ${short(r.text ?? "")}`);

      // Argument shapes a small model sends: synonyms, strings for numbers, "M4" for 4, lists for a comma list.
      // Every one used to be refused by the schema check before the tool ever saw it.
      const shapes = [
        ["round_edges", { kind: "fillet", size: 4, edges: "corners" }, (c) => c[0]?.edges === "vertical"],
        ["round_edges", { kind: "round", size: "2 mil", edges: "these" }, (c) => c[0]?.type === "fillet" && c[0].edges === "pointer"],
        ["extrude_face", { distance: "20", face: "this" }, (c) => c[0]?.dist === 20 && c[0].face === "pointer"],
        ["extrude_face", { distance: 10, face: "top face" }, (c) => c[0]?.face === "top"],
        ["add_hole", { screw_size: "M3", where: "here", fit: "tapped" }, (c) => c[0]?.fit === "tap" && c[0].where.at === "pointer"],
        ["add_hole", { metric_size: "M4", where: "centre" }, (c) => c[0]?.spec === "M4" && c[0].where.at === "center"],
        ["create_part", { shape: "bracket", hole_count: "four", screw_size: "m4" }, (c) => c[0]?.shape === "lbracket" && c[0].holes?.count === 4],
        ["create_part", { shape: "plate", length: 96, width: 64, height: 3 }, (c) => c[0]?.thickness === 3],
        ["add_cutout", { kind: "window", length: 40, width: 20 }, (c) => c[0]?.type === "pocket" && c[0].depth === 0],
        ["set_view", { view: "isometric" }, (c) => c[0]?.view === "iso"],
        ["set_view", { section: true }, (c) => c[0]?.type === "section" && c[0].on === true],
        ["inspect_part", { question: "weight", material: "Aluminum" }, (c) => c[0]?.q === "mass"],
        ["edit_feature", { dimension: "longer", delta: 10 }, (c) => c[0]?.type === "resize" && c[0].dim === "length"],
        ["edit_feature", { action: "change", dimension: "thickness", value: 5 }, (c) => c[0]?.type === "resize" && c[0].dim === "thickness"],
        ["edit_feature", { action: "change", feature: "that hole", screw_size: "M5" }, (c) => c[0]?.type === "edit" && c[0].target?.kind === "hole"],
        ["history", { action: "back" }, (c) => c[0]?.type === "undo"],
        ["pattern_feature", { feature: "that", count_x: "2", count_y: 2, spacing_x: 48, spacing_y: "32 mm" }, (c) => c[0]?.dx === 48 && c[0].dy === 32],
        ["export_part", { formats: ["stl", "dxf"] }, (c) => c[0]?.formats?.join() === "stl,dxf"],
      ];
      const refusedShapes = [];
      for (const [name, args, ok] of shapes) {
        const at = mock.requests.length;
        const got = readToolResult(await client.callTool({ name, arguments: args }));
        const cmds = mock.requests[at]?.commands ?? [];
        if (got.isError || !ok(cmds)) refusedShapes.push(`${name} ${short(args, 80)}: ${got.isError ? short(got.text ?? "", 120) : short(cmds, 120)}`);
      }
      check("loose argument shapes from a small model are read, not refused", refusedShapes.length === 0, refusedShapes.slice(0, 4).join(" | "), `${shapes.length} shapes`);

      // A hub that hangs up once (a kept-alive connection it closed while idle) is asked again, not called down.
      before = mock.requests.length;
      mock.resetNext = 1;
      r = readToolResult(await client.callTool({ name: "set_view", arguments: { view: "front" } }));
      check("one dropped connection is retried, not reported", !r.isError && mock.requests.length === before + 1 && mock.resetNext === 0, `isError ${r.isError}, execs ${mock.requests.length - before}, text ${short(r.text ?? "")}`);

      // The worst moment to lose the connection: the command ran, the answer did not arrive.
      before = mock.requests.length;
      const repeats = mock.repeats;
      mock.resetAfterRun = true;
      r = readToolResult(await client.callTool({ name: "extrude_face", arguments: { distance: 7, face: "top" } }));
      check(
        "a command whose answer was lost is asked for again and still runs once",
        !r.isError && mock.requests.length === before + 1 && mock.repeats === repeats + 1 && /Extrude/.test(r.json?.say ?? ""),
        `isError ${r.isError}, runs ${mock.requests.length - before}, repeats ${mock.repeats - repeats}, text ${short(r.text ?? "")}`,
        `1 run, 1 repeat answered from memory: "${r.json?.say}"`,
      );

      // A hub that refuses the caller says so in a JSON body with HTTP 403; the sentence must reach the user.
      mock.forbid = true;
      r = readToolResult(await client.callTool({ name: "set_view", arguments: { view: "top" } }));
      mock.forbid = false;
      check("a refusal from the hub is passed on, not mistaken for a hub that is down", r.isError && /refused the request/.test(r.text ?? "") && /x-spoken-parts/.test(r.text ?? ""), `isError ${r.isError}, text ${short(r.text ?? "")}`, short(r.text ?? "", 130));

      // D3: with the app closed, only making a part or asking for the app may open it. A fast intent such as
      // "Top view" or "Undo" said in another app must not pop a browser window open.
      mock.tab = false;
      let opens = mock.opens;
      let t0 = performance.now();
      before = mock.requests.length;
      for (const [name, args] of [["set_view", { view: "top" }], ["history", { action: "undo" }], ["round_edges", { kind: "fillet", size: 2 }], ["get_part_state", {}]]) {
        r = readToolResult(await client.callTool({ name, arguments: args }));
        check(`with the app closed, ${name} opens nothing and says so`, r.isError && /Spoken Parts is not open/.test(r.text ?? "") && mock.opens === opens && mock.requests.length === before, `isError ${r.isError}, opens ${mock.opens - opens}, text ${short(r.text ?? "")}`);
      }
      check("and answers at once", performance.now() - t0 < 1500, `${Math.round(performance.now() - t0)} ms for four calls`);

      // The hub is up but the web app was never built: opening a browser would only show a page that says so.
      mock.built = false;
      opens = mock.opens;
      t0 = performance.now();
      r = readToolResult(await client.callTool({ name: "create_part", arguments: { shape: "plate", length: 96, width: 64 } }));
      check(
        "with no build the tool says exactly what to run, and where",
        r.isError && (r.text ?? "").includes(`In ${ROOT} run: npm run build, then npm start`) && mock.opens === opens && performance.now() - t0 < 1000,
        `isError ${r.isError}, opens ${mock.opens - opens}, ${Math.round(performance.now() - t0)} ms, text ${short(r.text ?? "")}`,
        short(r.text ?? "", 120),
      );
      mock.built = true;

      // No tab: making a part asks the hub to open one, waits, then says what to do.
      opens = mock.opens;
      t0 = performance.now();
      r = readToolResult(await client.callTool({ name: "create_part", arguments: { shape: "plate", length: 96, width: 64 } }));
      check("with no tab, making a part opens the app, then says what to do", r.isError && /Open Spoken Parts in your browser first: http/.test(r.text ?? "") && mock.opens === opens + 1, `isError ${r.isError}, opens ${mock.opens - opens}, text ${short(r.text ?? "")}`, `after ${Math.round(performance.now() - t0)} ms: ${short(r.text ?? "", 80)}`);

      mock.connectOnOpen = true;
      t0 = performance.now();
      r = readToolResult(await client.callTool({ name: "create_part", arguments: { shape: "plate", length: 96, width: 64, thickness: 3 } }));
      check("a tab that connects after the hub opens it is used", !r.isError && mock.tab === true, `isError ${r.isError}, text ${short(r.text ?? "")}`, `after ${Math.round(performance.now() - t0)} ms`);
      mock.tab = false;
      opens = mock.opens;
      r = readToolResult(await client.callTool({ name: "open_app", arguments: {} }));
      check('"open Spoken Parts" opens the app', !r.isError && mock.tab === true && mock.opens === opens + 1, `isError ${r.isError}, opens ${mock.opens - opens}, text ${short(r.text ?? "")}`);
      mock.connectOnOpen = false;

      // Undo on a tab nobody can see would change the part out of sight.
      mock.visible = false;
      before = mock.requests.length;
      r = readToolResult(await client.callTool({ name: "history", arguments: { action: "undo" } }));
      check("undo on a hidden tab is refused with what to do", r.isError && /hidden/.test(r.text ?? "") && mock.requests.length === before, `isError ${r.isError}, execs ${mock.requests.length - before}, text ${short(r.text ?? "")}`);
      mock.visible = true;

      // A hub left running from an older build is named, not used.
      mock.protocol = 2;
      before = mock.requests.length;
      r = readToolResult(await client.callTool({ name: "set_view", arguments: { view: "top" } }));
      check("an older hub is named with the fix", r.isError && /older Spoken Parts hub/.test(r.text ?? "") && /npm start/.test(r.text ?? "") && mock.requests.length === before, `isError ${r.isError}, text ${short(r.text ?? "")}`, short(r.text ?? "", 120));
      mock.protocol = HUB_PROTOCOL;
    }

    // --- hooks
    const T = "voiceos_hook_transcript";
    const D = "voiceos_hook_dictation";
    const cadSentence = MOCK ? "Fillet these, 2 mil." : "Top view.";
    const dictated = MOCK ? "Chamfer these, 1 mil." : "Front view.";
    const chatter = "What is the weather in Paris tomorrow?";

    if (mock) {
      mock.tab = true;
      mock.focused = true;
      mock.visible = true;
    }
    /** One hook call against the stand-in hub: what was decided, and how many commands it ran. */
    const hookOnce = async (tool, payload) => {
      const ran = mock.requests.length;
      const r = await callHook(client, tool, payload);
      return { decision: decisionOf(r), execs: mock.requests.length - ran, parsed: r.parsed };
    };
    /** Run one sentence past the hook with each frontmost app in turn; returns what did not come out as expected. */
    const gateMisses = async (tool, makePayload, cases) => {
      const misses = [];
      for (const [label, app, expected] of cases) {
        const got = await hookOnce(tool, makePayload(app));
        const untouched = Object.keys(got.parsed ?? {}).length === 0;
        if (got.decision !== expected || got.execs !== (expected === "handled" ? 1 : 0) || (expected === "continue" && !untouched)) misses.push(`${label}: ${got.decision}, ${got.execs} execs, answered ${short(got.parsed ?? {}, 80)}`);
      }
      return misses;
    };

    let before = mock ? mock.requests.length : 0;
    let marked = mock ? mock.marks.length : 0;
    let seenFrom = mock ? mock.seen.length : 0;
    let last = await timeHook(client, "transcript, a CAD sentence", T, transcriptPayload(cadSentence), TRANSCRIPT_BUDGET_MS, MOCK ? "handled" : undefined);
    if (mock) {
      const sent = mock.requests.slice(before);
      const g = validateGlance(last.parsed?.view?.blocks);
      check(
        "transcript hook runs the sentence in the app and answers the turn",
        sent.length === HOOK_RUNS && sent.every((s) => s.source === "hook" && s.text === cadSentence && s.speechMs === 1400 && s.usePointerMark === undefined) && typeof last.parsed.responseText === "string" && last.parsed.responseText.length > 0 && g.ok,
        `execs ${sent.length}, last ${short(sent[sent.length - 1] ?? null)}, responseText ${short(last.parsed?.responseText ?? "")}, view ${g.errors.slice(0, 2).join("; ")}`,
        `"${last.parsed.responseText}", ${last.parsed.view.blocks.length} blocks`,
      );

      // The pointer snapshot: asked for at the start of every transcript, before the sentence can run.
      const marks = mock.marks.slice(marked);
      let marksSoFar = 0;
      let execsSoFar = 0;
      let late = 0;
      for (const line of mock.seen.slice(seenFrom)) {
        if (line === "POST /api/mark") marksSoFar += 1;
        else if (line === "POST /api/exec" && ++execsSoFar > marksSoFar) late += 1;
      }
      check(
        "every transcript asks the tab to remember the pointer, before its command runs",
        marks.length === HOOK_RUNS && marks.every((m) => m.speechMs === 1400) && late === 0,
        `${marks.length} marks for ${HOOK_RUNS} transcripts, last ${short(marks[marks.length - 1] ?? null)}, ${late} commands reached the hub before their mark`,
        `${marks.length} marks, speechMs 1400`,
      );
    } else note(`transcript hook answered ${short(last.parsed ?? {}, 160)}`);

    before = mock ? mock.requests.length : 0;
    marked = mock ? mock.marks.length : 0;
    last = await timeHook(client, "transcript, not a CAD sentence", T, transcriptPayload(chatter), TRANSCRIPT_BUDGET_MS, "continue");
    if (mock) {
      const ctx = last.parsed?.additionalContext;
      check("a focused tab gives the agent the part and the pointer as context", typeof ctx === "string" && ctx.length <= 2000 && /pointer/.test(ctx) && /top face/.test(ctx) && mock.requests.length === before, `context ${short(ctx ?? "(none)")}, execs ${mock.requests.length - before}`, `${ctx?.length} characters`);
      await sleep(60);
      check("a sentence left to the agent is marked too, for the tool call that follows", mock.marks.length === marked + HOOK_RUNS, `${mock.marks.length - marked} marks for ${HOOK_RUNS} transcripts`);

      before = mock.requests.length;
      let r = await callHook(client, T, transcriptPayload("Export the STL and send it to the robotics channel on Slack."));
      check("an export with a destination is left to the agent", decisionOf(r) === "continue" && mock.requests.length === before, `decision ${decisionOf(r)}, execs ${mock.requests.length - before}`);

      // The gate: a sentence is ours only while the person is working in Spoken Parts.
      const frontmost = [
        ["a browser with a bundle id (macOS)", CHROME_MAC, "handled"],
        ["a browser known by its process name alone (Windows)", CHROME_WINDOWS, "handled"],
        ["Microsoft Edge on Windows", { name: "msedge" }, "handled"],
        ["the Spoken Parts page, named by its address", APP_PAGE, "handled"],
        ["the same on Windows", APP_PAGE_WINDOWS, "handled"],
        ["another page in the browser", OTHER_PAGE, "continue"],
        ["another page in the browser (Windows)", { name: "github.com" }, "continue"],
        ["an editor (Windows)", EDITOR_WINDOWS, "continue"],
        ["an editor (macOS)", EDITOR_MAC, "continue"],
        ["no app in the payload", null, "continue"],
      ];
      mock.focused = false;
      let misses = await gateMisses(T, (app) => transcriptPayload(cadSentence, app), frontmost);
      check("tab on screen without focus: a transcript is taken only while a web browser, and no other website, is in front", misses.length === 0, misses.join("; "), `${frontmost.length} frontmost apps`);
      // D3: bare generic words need the tab focused; with it only on screen they belong to whatever is in front.
      const generic = ["Undo.", "Never mind.", "Top.", "Zoom in.", "Delete that.", "How big is it?"];
      misses = [];
      for (const words of generic) {
        const got = await hookOnce(T, transcriptPayload(words, CHROME_WINDOWS));
        if (got.decision !== "continue" || got.execs !== 0) misses.push(`${words}: ${got.decision}, ${got.execs} execs`);
      }
      check("tab on screen without focus: generic words are left alone", misses.length === 0, misses.join("; "), generic.join(" "));
      r = await callHook(client, T, transcriptPayload(chatter));
      check("the agent gets the part as context whenever the gate passes, focused or not", decisionOf(r) === "continue" && /top face/.test(r.parsed?.additionalContext ?? ""), short(r.parsed ?? {}));

      mock.visible = false;
      misses = await gateMisses(T, (app) => transcriptPayload(cadSentence, app), frontmost.map(([label, app]) => [label, app, "continue"]));
      check("a hidden tab leaves everything to the agent, whatever is in front", misses.length === 0, misses.join("; "));

      mock.focused = true;
      mock.visible = true;
      misses = await gateMisses(T, (app) => transcriptPayload(cadSentence, app), frontmost.map(([label, app]) => [label, app, "handled"]));
      check("a focused tab takes CAD sentences whatever VoiceOS names as the app in front", misses.length === 0, misses.join("; "));
      misses = [];
      for (const words of ["Undo.", "Top."]) {
        const got = await hookOnce(T, transcriptPayload(words, CHROME_WINDOWS));
        if (got.decision !== "handled" || got.execs !== 1) misses.push(`${words}: ${got.decision}, ${got.execs} execs`);
      }
      check("a focused tab takes generic words too", misses.length === 0, misses.join("; "));

      mock.execDelayMs = 700;
      r = await callHook(client, T, transcriptPayload(cadSentence));
      check("a slow app still gets an answer inside the budget that says what is being done", r.elapsed < TRANSCRIPT_BUDGET_MS && decisionOf(r) === "handled" && /^Working on a 2 mm fillet\./.test(r.parsed?.responseText ?? ""), `${r.elapsed.toFixed(0)} ms, ${short(r.parsed ?? {})}`, `${r.elapsed.toFixed(0)} ms: "${r.parsed?.responseText}"`);
      await sleep(800);

      // VoiceOS ignores a hook answer that arrives after its deadline and lets the agent run,
      // which then asks for the same thing through a tool. The command must still run only once.
      mock.execDelayMs = 650;
      before = mock.requests.length;
      await callHook(client, T, transcriptPayload("Extrude this 20."));
      const dup = readToolResult(await client.callTool({ name: "extrude_face", arguments: { distance: 20 } }));
      check("a tool call for what the hook ran in the same turn is not run twice", !dup.isError && dup.json?.already_done === true && /Extrude/.test(dup.json?.say ?? "") && mock.requests.length === before + 1, `already_done ${dup.json?.already_done}, execs ${mock.requests.length - before}, ${short(dup.text ?? "")}`, `"${dup.json?.say}" ${dup.json?.note}`);
      const again = readToolResult(await client.callTool({ name: "extrude_face", arguments: { distance: 20 } }));
      check("asking for it once more does run it", !again.isError && again.json?.already_done === undefined && mock.requests.length === before + 2, `already_done ${again.json?.already_done}, execs ${mock.requests.length - before}`);
      mock.execDelayMs = 0;

      before = mock.requests.length;
      await callHook(client, T, transcriptPayload("Extrude this 20."));
      await callHook(client, T, transcriptPayload(chatter));
      const fresh = readToolResult(await client.callTool({ name: "extrude_face", arguments: { distance: 20 } }));
      check("a tool call in a later turn is never mistaken for a duplicate", !fresh.isError && fresh.json?.already_done === undefined && mock.requests.length === before + 2, `already_done ${fresh.json?.already_done}, execs ${mock.requests.length - before}`);

      before = mock.requests.length;
      await callHook(client, T, transcriptPayload("Extrude this 20."));
      const other = readToolResult(await client.callTool({ name: "extrude_face", arguments: { distance: 5 } }));
      check("a different command in the same turn runs normally", !other.isError && other.json?.already_done === undefined && mock.requests.length === before + 2, `already_done ${other.json?.already_done}, execs ${mock.requests.length - before}`);

      // The agent names the step its own way ("hole") where the parser read "the last one".
      // It is still the one deletion the sentence asked for; a second run would remove a second step.
      mock.execDelayMs = 650;
      before = mock.requests.length;
      await callHook(client, T, transcriptPayload("Delete the last one."));
      const once = readToolResult(await client.callTool({ name: "edit_feature", arguments: { action: "delete", feature: "hole" } }));
      check("a deletion the hook already made is not made again when the agent names the step differently", !once.isError && once.json?.already_done === true && mock.requests.length === before + 1, `already_done ${once.json?.already_done}, execs ${mock.requests.length - before}, ${short(once.text ?? "")}`);

      // The same wish in the agent's own words: an explicit default, one spacing for two, the step named another way.
      const sameMeaning = [
        ["Hole here, M4.", "add_hole", { screw_size: "M4", where: "pointer", fit: "clearance" }],
        ["Pattern that 2 by 2 at 48 by 32.", "pattern_feature", { count_x: 2, count_y: 2, spacing_x: 48 }],
        ["Pattern that hole 4 by 3 at 8.", "pattern_feature", { count_x: 4, count_y: 3, spacing_x: 8 }],
        ["Make that hole M5.", "edit_feature", { action: "change", feature: "hole", screw_size: "M5" }],
        ["Add the kit hole pattern to this face.", "add_kit_holes", { what: "grid", kit: "gobilda" }],
      ];
      misses = [];
      for (const [said, name, args] of sameMeaning) {
        const at = mock.requests.length;
        await callHook(client, T, transcriptPayload(said));
        const got = readToolResult(await client.callTool({ name, arguments: args }));
        if (got.isError || got.json?.already_done !== true || mock.requests.length !== at + 1) misses.push(`${said} / ${name}: already_done ${got.json?.already_done}, execs ${mock.requests.length - at}`);
      }
      check("the agent's call for the sentence the hook ran is matched by meaning, so it runs once", misses.length === 0, misses.join("; "), `${sameMeaning.length} sentences`);

      // A late measurement leaves the turn to the tool call, which returns the app's card once the work is done.
      before = mock.requests.length;
      r = await callHook(client, T, transcriptPayload("How much does it weigh in aluminium?"));
      const weighed = readToolResult(await client.callTool({ name: "inspect_part", arguments: { question: "mass", material: "aluminium" } }));
      check(
        "a measurement that is late for the notch reaches it through the tool call, run once",
        decisionOf(r) === "continue" && /already running/.test(r.parsed?.additionalContext ?? "") && weighed.json?.already_done === true && weighed.json?._voiceos_glance?.blocks?.[1]?.type === "stats" && mock.requests.length === before + 1,
        `hook ${decisionOf(r)}, already_done ${weighed.json?.already_done}, execs ${mock.requests.length - before}`,
      );
      mock.execDelayMs = 0;
    }

    before = mock ? mock.requests.length : 0;
    marked = mock ? mock.marks.length : 0;
    last = await timeHook(client, "dictation, a CAD sentence (macOS only: VoiceOS 0.1.43 on Windows never calls this hook)", D, dictationPayload(dictated), DICTATION_BUDGET_MS, MOCK ? "handled" : undefined);
    if (mock) {
      const sent = mock.requests.slice(before);
      check("dictation hook (macOS) runs the sentence in the focused tab and consumes it", sent.length === HOOK_RUNS && sent.every((s) => s.source === "dictation" && s.text === dictated && s.usePointerMark === undefined) && mock.marks.length === marked, `execs ${sent.length}, marks ${mock.marks.length - marked}, last ${short(sent[sent.length - 1] ?? null)}`);
      mock.execDelayMs = 700;
      const slow = await callHook(client, D, dictationPayload(dictated));
      check("dictation with a slow app is consumed inside the budget", slow.elapsed < DICTATION_BUDGET_MS && decisionOf(slow) === "handled", `${slow.elapsed.toFixed(0)} ms, ${short(slow.parsed ?? {})}`, `${slow.elapsed.toFixed(0)} ms`);
      await sleep(800);
      mock.execDelayMs = 0;
    } else note(`dictation hook answered ${short(last.parsed ?? {}, 160)} (it takes text while the tab has focus, or is on screen with a browser in front)`);

    before = mock ? mock.requests.length : 0;
    await timeHook(client, "dictation, not a CAD sentence", D, dictationPayload("Thanks, see you at the meeting on Friday."), DICTATION_BUDGET_MS, "continue");
    if (mock) {
      check("ordinary dictation is never sent to the app", mock.requests.length === before, `${mock.requests.length - before} execs`);

      // Dictation is on its way into the page in front, so another website named there rules it out.
      const target = [
        ["a browser with a bundle id (macOS)", CHROME_MAC, "handled"],
        ["a browser known by its process name alone (Windows)", CHROME_WINDOWS, "handled"],
        ["the Spoken Parts page, named by its address", APP_PAGE, "handled"],
        ["the same on Windows", APP_PAGE_WINDOWS, "handled"],
        ["another page in the browser", OTHER_PAGE, "continue"],
        ["an editor (macOS)", EDITOR_MAC, "continue"],
        ["no app in the payload", null, "continue"],
      ];
      mock.focused = false;
      let misses = await gateMisses(D, (app) => dictationPayload(dictated, app), target);
      check("tab on screen without focus: dictation is taken only while a browser, and no other website, is in front", misses.length === 0, misses.join("; "), `${target.length} frontmost apps`);
      mock.visible = false;
      misses = await gateMisses(D, (app) => dictationPayload(dictated, app), target.map(([label, app]) => [label, app, "continue"]));
      check("dictation is left alone while the tab is hidden", misses.length === 0, misses.join("; "));
      mock.focused = true;
      mock.visible = true;

      mock.tab = false;
      before = mock.requests.length;
      await timeHook(client, "transcript, no tab connected", T, transcriptPayload(cadSentence), TRANSCRIPT_BUDGET_MS, "continue");
      await timeHook(client, "dictation, no tab connected", D, dictationPayload(dictated), DICTATION_BUDGET_MS, "continue");
      check("with no tab the hooks send nothing", mock.requests.length === before, `${mock.requests.length - before} execs`);
      mock.tab = true;

      // The Fast commands preference arrives as an environment variable.
      const off = await startServer(runtime, { FAST_COMMANDS: "false" });
      try {
        before = mock.requests.length;
        marked = mock.marks.length;
        const a = await callHook(off.client, T, transcriptPayload(cadSentence));
        const b = await callHook(off.client, D, dictationPayload(dictated));
        check("Fast commands off: both hooks pass everything through", decisionOf(a) === "continue" && decisionOf(b) === "continue" && mock.requests.length === before, `transcript ${decisionOf(a)}, dictation ${decisionOf(b)}, execs ${mock.requests.length - before}`);
        await sleep(60);
        // With the switch off every command comes late, through the agent, which is when the snapshot matters most.
        check("Fast commands off: the pointer is still remembered for the agent", mock.marks.length === marked + 1 && mock.marks[marked]?.speechMs === 1400, `${mock.marks.length - marked} marks`);
      } finally {
        await off.close();
      }

      // Hub gone: hooks must fail open, and fast.
      await new Promise((res) => {
        mock.server.close(() => res());
        mock.server.closeAllConnections();
      });
      mock.server = null;
      await timeHook(client, "transcript, hub not running", T, transcriptPayload(cadSentence), TRANSCRIPT_BUDGET_MS, "continue");
      await timeHook(client, "dictation, hub not running", D, dictationPayload(dictated), DICTATION_BUDGET_MS, "continue");

      // Nothing running and nothing to start it from: the tool must say what to type, and where.
      // (A folder that does not exist, so this check can never start a real hub or open a browser.)
      const nowhere = join(ROOT, "tests", "out", "voiceos", "no-such-project");
      const lost = await startServer(runtime, { SPOKEN_PARTS_ROOT: nowhere, SPOKEN_PARTS_HUB_WAIT_MS: "300", SPOKEN_PARTS_TAB_WAIT_MS: "300" });
      try {
        const r = readToolResult(await lost.client.callTool({ name: "create_part", arguments: { shape: "plate", length: 96, width: 64 } }, undefined, { timeout: 20000 }));
        check("with nothing running and no way to start it, the tool says what to run and where", r.isError && (r.text ?? "").includes(`In ${nowhere} run: npm run build, then npm start`), `isError ${r.isError}, text ${short(r.text ?? "")}`, short(r.text ?? "", 150));
      } finally {
        await lost.close();
      }
    } else {
      note("No-tab, hidden-tab, slow-app and hub-down cases need the stand-in hub: run with --mock-hub.");
    }
  } finally {
    await server.close();
    if (mock?.server) {
      await new Promise((res) => {
        mock.server.close(() => res());
        mock.server.closeAllConnections();
      });
    }
    if (failures) {
      const tail = server.stderr.join("").trim().split(/\r?\n/).slice(-25);
      if (tail.length && tail[0]) {
        console.log("---- server stderr (last lines) ----");
        for (const line of tail) console.log(line);
      }
    }
  }
}

try {
  await main();
} catch (err) {
  fail("verify", err?.stack ?? String(err));
}
console.log(`verify: ${failures ? "FAIL" : "PASS"} (${passes} passed, ${failures} failed)`);
process.exit(failures ? 1 : 0);
