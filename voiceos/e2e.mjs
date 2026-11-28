// End-to-end check of the whole chain with nothing faked:
//
//   MCP client --stdio--> voiceos/integration/server.ts (VoiceOS's bun) --HTTP--> real hub --WebSocket--> the real app in headless Chrome
//
// It builds the web app into tests/out/voiceos/dist, starts the real hub on
// its own port with its own export folder, opens the app in headless Chrome,
// runs voiceos/verify.mjs against it, then drives the pointer: the mouse is
// put on the part and "this" and "here" are spoken through the hooks.
//
// Hook times are printed but not judged here: headless Chrome draws in
// software and starves the machine, so the clock says nothing about a real
// desktop. The budgets are enforced by "node voiceos/verify.mjs --mock-hub".
//
//   node voiceos/e2e.mjs            (port 4598, or E2E_PORT)
//
// Screenshots land in tests/out/voiceos/. Exit code 0 when everything passed.

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { chromium } from "playwright-core";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const OUT = join(ROOT, "tests", "out", "voiceos");
const DIST = join(OUT, "dist");
const EXPORTS = join(OUT, "exports-e2e");
const FOLDER = join(HERE, "integration");
const PORT = Number(process.env.E2E_PORT) || 4598;
const BUN = process.env.VOICEOS_BUN || (process.platform === "win32" ? "C:\\Program Files\\VoiceOS\\resources\\bun-runtime\\bun.exe" : "/Applications/VoiceOS.app/Contents/Resources/bun-runtime/bun");

let failures = 0;
let passes = 0;
const check = (name, ok, detail = "", okDetail = "") => {
  if (ok) {
    passes += 1;
    console.log(`PASS ${name}${okDetail ? `  (${okDetail})` : ""}`);
  } else {
    failures += 1;
    console.log(`FAIL ${name}: ${detail}`);
  }
  return ok;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const short = (v, n = 220) => {
  const s = typeof v === "string" ? v : JSON.stringify(v);
  return s.length > n ? `${s.slice(0, n)}...` : s;
};

async function hubStatus() {
  const res = await fetch(`http://127.0.0.1:${PORT}/api/status`, { headers: { "x-spoken-parts": "1" }, signal: AbortSignal.timeout(2000) });
  return res.json();
}

async function waitFor(ms, test) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await test().catch(() => null);
    if (v) return v;
    if (Date.now() > end) return null;
    await sleep(200);
  }
}

function run(command, args, env = {}) {
  return new Promise((done) => {
    const child = spawn(command, args, { cwd: ROOT, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let out = "";
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (out += c));
    child.on("close", (code) => done({ code, out }));
    child.on("error", (err) => done({ code: 1, out: String(err) }));
  });
}

const readTool = (result) => {
  const text = Array.isArray(result.content) ? result.content.find((c) => c?.type === "text")?.text : undefined;
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { text, json, isError: !!result.isError };
};

async function main() {
  mkdirSync(OUT, { recursive: true });
  if (!existsSync(join(FOLDER, "server.ts"))) return void check("integration folder", false, 'not built; run "node voiceos/build.mjs" first');

  // --- the web app
  const vite = join(ROOT, "node_modules", "vite", "bin", "vite.js");
  const built = spawnSync(process.execPath, [vite, "build", "--outDir", DIST, "--logLevel", "error"], { cwd: ROOT, encoding: "utf8", windowsHide: true });
  if (!check("web app builds", built.status === 0 && existsSync(join(DIST, "index.html")), short(`${built.stdout}${built.stderr}`, 1500))) return;

  // --- the real hub, on its own port and export folder
  rmSync(EXPORTS, { recursive: true, force: true });
  const hubLog = [];
  const { startHub } = await import("../server/hub.mjs");
  let hub;
  try {
    hub = await startHub({ port: PORT, distDir: DIST, exportDir: EXPORTS, log: (line) => hubLog.push(line) });
  } catch (err) {
    return void check("real hub starts", false, `${err.code ?? ""} ${err.message}`);
  }
  check("real hub starts", true, "", `port ${hub.port}`);

  const browser = await chromium.launch({ channel: "chrome", headless: true, args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"] });
  let server = null;
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const pageErrors = [];
    page.on("pageerror", (e) => pageErrors.push(String(e)));
    await page.goto(`http://127.0.0.1:${PORT}/`);
    const ready = await waitFor(60000, async () => {
      const s = await hubStatus();
      return s.active ? s : null;
    });
    if (!check("the app connects to the hub as a tab", !!ready, `no tab after 60 s; page errors: ${short(pageErrors)}; hub log: ${short(hubLog.slice(-5))}`, ready ? `focused ${ready.active.focused}, visible ${ready.active.visible}` : "")) return;

    // --- the standard verifier, against the real thing
    const verify = await run(process.execPath, [join(HERE, "verify.mjs"), "--lenient-timing"], { SPOKEN_PARTS_PORT: String(PORT) });
    for (const line of verify.out.trim().split(/\r?\n/)) console.log(`  | ${line}`);
    check("verify.mjs passes against the real hub and app", verify.code === 0, "see the lines above");
    await page.screenshot({ path: join(OUT, "e2e-after-verify.png") });

    // --- pointer: the mouse says where, the hook says what
    const transport = new StdioClientTransport({ command: existsSync(BUN) ? BUN : process.execPath, args: ["server.ts"], cwd: FOLDER, env: { ...process.env, SPOKEN_PARTS_PORT: String(PORT), SPOKEN_PARTS_ROOT: ROOT }, stderr: "pipe" });
    const stderr = [];
    transport.stderr?.on("data", (c) => stderr.push(String(c)));
    const client = new Client({ name: "spoken-parts-e2e", version: "1.0.0" });
    await client.connect(transport);
    server = { client, stderr };
    const tool = async (name, args) => readTool(await client.callTool({ name, arguments: args }, undefined, { timeout: 60000 }));
    const hook = async (name, payload) => {
      const t0 = performance.now();
      const r = readTool(await client.callTool({ name, arguments: { payload_json: JSON.stringify(payload) } }, undefined, { timeout: 5000 }));
      return { ...r, ms: performance.now() - t0 };
    };
    const said = (transcript) => ({ hookApiVersion: 1, event: "transcript", transcript, source: "voice", detectedLanguage: "en", audioDurationMs: 900, sessionId: "e2e", frontmostApp: { bundleId: "chrome.exe", name: "Google Chrome" } });

    let r = await tool("history", { action: "start_over" });
    r = await tool("create_part", { shape: "plate", length: 96, width: 64, thickness: 3 });
    check("create_part draws a plate in the real app", !r.isError && r.json?.state?.steps?.length === 1 && JSON.stringify(r.json.state.size) === "[96,64,3]", short(r.text ?? ""), short(r.json?.say ?? ""));
    r = await tool("set_view", { view: "top" });
    check("set_view top", !r.isError, short(r.text ?? ""));
    await sleep(900);

    // Looking straight down, the middle of the 3D view is the top face.
    const canvas = await page.$("canvas");
    const box = canvas ? await canvas.boundingBox() : null;
    if (!check("the app has a 3D canvas", !!box, "no canvas element on the page")) return;
    const cx = box.x + box.width / 2;
    const cy = box.y + box.height / 2;
    await page.mouse.move(cx - 40, cy - 30);
    await page.mouse.move(cx, cy, { steps: 6 });
    await sleep(500);
    r = await tool("get_part_state", {});
    check("get_part_state reports what the mouse is on", !r.isError && r.json?.pointer && /top/i.test(r.json.pointer.description ?? ""), `pointer ${short(r.json?.pointer ?? null)}`, r.json?.pointer?.description ?? "");

    let h = await hook("voiceos_hook_transcript", said("Extrude this 5."));
    check("hook: 'extrude this 5' on the hovered face is run and answered", h.json?.decision === "handled", `${h.ms.toFixed(0)} ms, ${short(h.text ?? "")}`, `${h.ms.toFixed(0)} ms: "${h.json?.responseText}"`);
    await sleep(1500);
    r = await tool("get_part_state", {});
    const steps = r.json?.part?.steps ?? [];
    check("the extrude is a real step with real geometry", steps.length === 2 && /extrude/i.test(steps[1]?.title ?? "") && steps[1]?.ok === true && r.json.part.size_mm?.[2] === 8, `steps ${short(steps)}, size ${short(r.json?.part?.size_mm ?? null)}`, `${steps[1]?.title}: ${steps[1]?.detail}; size ${r.json?.part?.size_mm?.join(" x ")}`);

    await page.mouse.move(cx + 20, cy + 10, { steps: 4 });
    await sleep(400);
    h = await hook("voiceos_hook_transcript", said("Hole here, M4."));
    check("hook: 'hole here, M4' drills where the mouse is", h.json?.decision === "handled", `${h.ms.toFixed(0)} ms, ${short(h.text ?? "")}`, `${h.ms.toFixed(0)} ms: "${h.json?.responseText}"`);
    await sleep(1500);
    r = await tool("get_part_state", {});
    const afterHole = r.json?.part?.steps ?? [];
    check("the hole is a real step", afterHole.length === 3 && /hole/i.test(afterHole[2]?.title ?? "") && afterHole[2]?.ok === true, short(afterHole), `${afterHole[2]?.title}: ${afterHole[2]?.detail}`);

    h = await hook("voiceos_hook_transcript", said("What is the weather in Paris tomorrow?"));
    const st = await hubStatus();
    check("hook: other requests pass through, with the part as context", h.json?.decision === undefined && /pointer/.test(h.json?.additionalContext ?? ""), short(h.text ?? ""), `${h.json?.additionalContext?.length} characters of context, tab focused ${st.active.focused}`);

    // How long the real app takes to answer inside the hook, and how often the notch gets the real
    // sentence rather than the "Working on ..." line. Undo after each change keeps the part as it was.
    const timing = [];
    for (let i = 0; i < 3; i++) {
      for (const sentence of ["Fillet the corners 2.", "Undo.", "Top view.", "How much does it weigh in aluminium?", "Make it 10 longer.", "Undo.", "Iso view."]) {
        const t = await hook("voiceos_hook_transcript", said(sentence));
        const answer = t.json?.decision === "handled" ? (/^Working on /.test(t.json.responseText ?? "") ? "placeholder" : "real") : t.json?.additionalContext ? "left to the tool" : "not taken";
        timing.push({ sentence, ms: t.ms, answer });
        await sleep(400);
      }
    }
    const real = timing.filter((t) => t.answer === "real").length;
    const worst = Math.max(...timing.map((t) => t.ms));
    for (const sentence of [...new Set(timing.map((t) => t.sentence))]) {
      const rows = timing.filter((t) => t.sentence === sentence);
      console.log(`     ${sentence.padEnd(40)} ${rows.map((t) => `${t.ms.toFixed(0)} ms ${t.answer}`).join(", ")}`);
    }
    check("hook round trips stay inside the 500 ms budget with the real app", worst < 500, `slowest ${worst.toFixed(0)} ms`, `${real} of ${timing.length} answered with the real sentence, slowest ${worst.toFixed(0)} ms`);
    await sleep(1500);

    // A tab that is on screen takes dictation while a browser is in front; one with focus takes it whatever is named.
    const dictation = (targetApp) => ({ hookApiVersion: 1, event: "dictation", text: "Fillet the corners, 3 mil.", rawTranscript: "fillet the corners 3 mil", detectedLanguage: "en", targetApp });
    if (!st.active.focused) {
      h = await hook("voiceos_hook_dictation", dictation({ name: "Code" }));
      check("hook: dictation is left alone while another app is in front", h.json?.decision === undefined, `${h.ms.toFixed(0)} ms, ${short(h.text ?? "")}`);
    }
    h = await hook("voiceos_hook_dictation", dictation({ bundleId: "chrome.exe", name: "Google Chrome" }));
    const mine = st.active.focused || st.active.visible;
    check("hook: dictation is taken by a tab with focus, or on screen behind a browser", mine ? h.json?.decision === "handled" : h.json?.decision === undefined, `${h.ms.toFixed(0)} ms, focused ${st.active.focused}, visible ${st.active.visible}, ${short(h.text ?? "")}`, `${h.ms.toFixed(0)} ms, focused ${st.active.focused}, visible ${st.active.visible}, decision ${h.json?.decision ?? "continue"}`);
    await sleep(1500);

    // --- the pointer snapshot: the sentence ends, the mouse wanders off, the agent's tool call lands late
    await pointerMark(page, { cx, cy }, tool);

    r = await tool("round_edges", { kind: "fillet", size: 500, edges: "vertical" });
    check("an impossible fillet comes back as an honest error", r.isError && typeof r.text === "string" && r.text.length > 10, short(r.text ?? ""), short(r.text ?? "", 120));

    r = await tool("inspect_part", { question: "mass", material: "aluminium" });
    check("inspect_part weighs the part", !r.isError && /g\b|gram|kg/i.test(r.json?.say ?? ""), short(r.text ?? ""), r.json?.say ?? "");

    r = await tool("export_part", { formats: "stl, dxf, step" });
    const files = r.json?.files ?? [];
    const onDisk = files.filter((f) => typeof f.path === "string" && isAbsolute(f.path) && existsSync(f.path) && statSync(f.path).size > 100);
    check("export_part writes real files and returns their absolute paths", !r.isError && files.length === 3 && onDisk.length === 3, `files ${short(files)}; on disk ${onDisk.length}; ${short(r.text ?? "")}`, files.map((f) => `${f.name} ${f.size_bytes} B`).join(", "));

    r = await tool("set_view", { view: "iso" });
    await sleep(1200);
    await page.screenshot({ path: join(OUT, "e2e-final.png") });
    check("no page errors in the app", pageErrors.length === 0, short(pageErrors, 600));
    console.log(`     screenshots: ${join(OUT, "e2e-after-verify.png")}, ${join(OUT, "e2e-final.png")}`);
  } finally {
    if (server) {
      await server.client.close().catch(() => undefined);
      if (failures) {
        console.log("---- server stderr (last lines) ----");
        for (const line of server.stderr.join("").trim().split(/\r?\n/).slice(-25)) console.log(line);
      }
    }
    await browser.close().catch(() => undefined);
    await hub.close().catch(() => undefined);
    if (failures) {
      console.log("---- hub log (last lines) ----");
      for (const line of hubLog.slice(-25)) console.log(line);
    }
  }
}

/**
 * "Extrude this 4", said with the mouse on the top face and left to the agent
 * (Fast commands off, so the hook runs nothing). The hook still marks the
 * moment. The mouse then leaves the part, and seconds later the tool call
 * arrives saying "pointer": it must act on the face that was under the mouse
 * when the person spoke, not on the empty space it is over now.
 */
async function pointerMark(page, { cx, cy }, tool) {
  const transport = new StdioClientTransport({ command: existsSync(BUN) ? BUN : process.execPath, args: ["server.ts"], cwd: FOLDER, env: { ...process.env, SPOKEN_PARTS_PORT: String(PORT), SPOKEN_PARTS_ROOT: ROOT, FAST_COMMANDS: "false" }, stderr: "pipe" });
  const slow = new Client({ name: "spoken-parts-e2e-mark", version: "1.0.0" });
  await slow.connect(transport);
  try {
    let r = await tool("set_view", { view: "top" });
    await sleep(900);
    const before = (await tool("get_part_state", {})).json?.part;
    await page.mouse.move(cx - 60, cy - 20);
    await page.mouse.move(cx - 30, cy - 12, { steps: 6 });
    await sleep(700);
    const hooked = readTool(
      await slow.callTool({ name: "voiceos_hook_transcript", arguments: { payload_json: JSON.stringify({ hookApiVersion: 1, event: "transcript", transcript: "Extrude this 4.", source: "voice", detectedLanguage: "en", audioDurationMs: 1100, sessionId: "e2e-mark", frontmostApp: { name: "chrome" } }) } }, undefined, { timeout: 5000 }),
    );
    check("Fast commands off: the hook runs nothing itself", hooked.json?.decision === undefined, short(hooked.text ?? ""));
    await sleep(150);
    // Off the part, to the corner of the view, and stay there for longer than the app looks back on
    // its own (8 s), so that only the snapshot taken at the mark can still know about the face.
    await page.mouse.move(8, 8, { steps: 8 });
    await sleep(9500);
    const away = (await tool("get_part_state", {})).json?.pointer;
    r = readTool(await slow.callTool({ name: "extrude_face", arguments: { distance: 4 } }, undefined, { timeout: 60000 }));
    await sleep(1200);
    const after = (await tool("get_part_state", {})).json?.part;
    const grew = Number(after?.size_mm?.[2]) - Number(before?.size_mm?.[2]);
    check(
      "a late tool call acts on what the mouse was on when the sentence ended",
      !r.isError && after?.steps?.length === (before?.steps?.length ?? 0) + 1 && Math.abs(grew - 4) < 1e-6,
      `isError ${r.isError}, pointer when the call arrived ${short(away ?? null)}, steps ${before?.steps?.length} -> ${after?.steps?.length}, height +${grew}, ${short(r.text ?? "")}`,
      `the mouse was ${away ? `on ${away.description}` : "off the part"} when the call arrived; height +${grew} mm: "${r.json?.say}"`,
    );
  } finally {
    await slow.close().catch(() => undefined);
  }
}

/** The process listening on the port, or null. Only used to stop the hub this script made the server start. */
function listenerPid(port) {
  if (process.platform === "win32") {
    const out = spawnSync("netstat", ["-ano", "-p", "tcp"], { encoding: "utf8", windowsHide: true }).stdout ?? "";
    const line = out.split(/\r?\n/).find((l) => /LISTENING/.test(l) && new RegExp(`127\\.0\\.0\\.1:${port}\\s`).test(l));
    const pid = line ? Number(line.trim().split(/\s+/).pop()) : NaN;
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  }
  const out = spawnSync("lsof", ["-ti", `tcp:${port}`, "-sTCP:LISTEN"], { encoding: "utf8" }).stdout ?? "";
  const pid = Number(out.trim().split(/\s+/)[0]);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

/**
 * With no hub running, the first tool call must start one from this checkout
 * and then, when no tab shows up, say what to do. The hub is told not to open
 * a browser window, so the "no tab" answer is the expected one here.
 */
async function autostart() {
  if (listenerPid(PORT)) return void check("port is free for the autostart check", false, `something is still listening on ${PORT}`);
  const transport = new StdioClientTransport({
    command: existsSync(BUN) ? BUN : process.execPath,
    args: ["server.ts"],
    cwd: FOLDER,
    env: { ...process.env, SPOKEN_PARTS_PORT: String(PORT), SPOKEN_PARTS_ROOT: ROOT, SPOKEN_PARTS_NO_OPEN: "1", SPOKEN_PARTS_TAB_WAIT_MS: "2500", SPOKEN_PARTS_EXPORT_DIR: EXPORTS },
    stderr: "pipe",
  });
  const stderr = [];
  transport.stderr?.on("data", (c) => stderr.push(String(c)));
  const client = new Client({ name: "spoken-parts-e2e-autostart", version: "1.0.0" });
  await client.connect(transport);
  let pid = null;
  try {
    const t0 = performance.now();
    // Only making a part may start the app (D3); a view change with nothing running must not.
    const generic = readTool(await client.callTool({ name: "set_view", arguments: { view: "top" } }, undefined, { timeout: 60000 }));
    check("with no hub running, a generic tool call starts nothing", generic.isError && /not open/.test(generic.text ?? "") && !listenerPid(PORT), short(generic.text ?? ""));
    const r = readTool(await client.callTool({ name: "create_part", arguments: { shape: "plate", length: 96, width: 64, thickness: 3 } }, undefined, { timeout: 60000 }));
    const took = Math.round(performance.now() - t0);
    const status = await hubStatus().catch(() => null);
    pid = listenerPid(PORT);
    check("with no hub running, the first tool call starts one", !!status?.ok && !!pid && /started the hub/.test(stderr.join("")), `status ${short(status)}, pid ${pid}, stderr ${short(stderr.join(""), 400)}`, `hub v${status?.version} up, pid ${pid}`);
    check("and with no tab it says how to open the app", r.isError && /Open Spoken Parts in your browser first: http/.test(r.text ?? ""), short(r.text ?? ""), `after ${took} ms: ${short(r.text ?? "", 90)}`);
  } finally {
    await client.close().catch(() => undefined);
    await sleep(300);
    pid = pid ?? listenerPid(PORT);
    const outlived = !!(await hubStatus().catch(() => null));
    check("the hub outlives the server that started it", outlived, "the hub died with the server");
    // Stop only the hub this check started: the process listening on this script's own port.
    if (pid) {
      try {
        process.kill(pid);
      } catch {
        // Already gone.
      }
    }
    await sleep(500);
    check("the started hub is stopped again", !listenerPid(PORT), `pid ${pid} is still listening on ${PORT}`);
  }
}

try {
  await main();
  if (!failures) await autostart();
} catch (err) {
  check("e2e", false, err?.stack ?? String(err));
}
console.log(`e2e: ${failures ? "FAIL" : "PASS"} (${passes} passed, ${failures} failed)`);
process.exit(failures ? 1 : 0);
