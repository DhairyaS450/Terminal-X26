// End-to-end check of the web app shell in the system Chrome.
//
//   node tests/shell.e2e.mjs
//
// Starts its own Vite server on port 5283 with /api and /ws proxied to port
// 4613, and drives the app the way a person and VoiceOS would. The first half
// runs with no hub at all (the app has to cope); the second half starts the
// real hub (server/hub.mjs) on 4613 and talks to it over HTTP exactly as the
// VoiceOS server does. Screenshots go to tests/out/shell/, exports to
// tests/out/ui/exports/.
//
//   SHELL_E2E_URL=http://localhost:5283   use a dev server that is already running
//                                         (it must proxy /api and /ws to 4613)

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(ROOT, "tests", "out", "shell");
const EXPORTS = path.join(ROOT, "tests", "out", "ui", "exports");
const PORT = 5283;
const HUB_PORT = 4613;
const HUB = `http://127.0.0.1:${HUB_PORT}`;
const URL = process.env.SHELL_E2E_URL ?? `http://localhost:${PORT}`;

fs.mkdirSync(OUT, { recursive: true });
// A clean folder, so every export keeps its plain name instead of "name (2)".
fs.rmSync(EXPORTS, { recursive: true, force: true });
fs.mkdirSync(EXPORTS, { recursive: true });

let passed = 0;
const failures = [];

function check(name, ok, detail = "") {
  if (ok) {
    passed += 1;
    console.log(`  ok    ${name}`);
  } else {
    failures.push(name);
    console.log(`  FAIL  ${name}${detail ? `  (${detail})` : ""}`);
  }
}

/**
 * Starts Vite in this process, with the project's own config. It keeps its
 * dependency cache apart, so it can run next to a dev server someone already
 * has open on the project without the two rewriting each other's cache.
 */
async function startVite() {
  if (process.env.SHELL_E2E_URL) return null;
  const { createServer } = await import("vite");
  const server = await createServer({
    root: ROOT,
    configFile: path.join(ROOT, "vite.config.ts"),
    cacheDir: path.join(ROOT, "node_modules", ".vite-shell-e2e"),
    logLevel: "error",
    // For half of this test the hub is not running; its absence is part of what is tested.
    customLogger: quietProxyLogger(),
    // No file watching: an edit elsewhere in the project must not reload the page mid-test.
    server: {
      port: PORT,
      strictPort: true,
      host: "localhost",
      open: false,
      hmr: false,
      watch: null,
      proxy: { "/api": { target: HUB, changeOrigin: false }, "/ws": { target: HUB, ws: true, changeOrigin: false } },
    },
  });
  await server.listen();
  return server;
}

// ------------------------------------------------------------------ real hub

let hubProcess = null;

/** One call to the hub's HTTP API, the way the VoiceOS server makes it. */
async function hub(method, route, body) {
  const res = await fetch(`${HUB}${route}`, {
    method,
    headers: { "x-spoken-parts": "1", ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return res.json();
}

async function hubUp() {
  try {
    return (await hub("GET", "/api/status")).ok === true;
  } catch {
    return false;
  }
}

async function startHub() {
  if (await hubUp()) throw new Error(`Something is already listening on port ${HUB_PORT}.`);
  const child = spawn(process.execPath, [path.join(ROOT, "server", "hub.mjs"), "--port", String(HUB_PORT)], {
    cwd: ROOT,
    env: { ...process.env, SPOKEN_PARTS_EXPORT_DIR: EXPORTS, SPOKEN_PARTS_NO_OPEN: "1" },
    stdio: ["ignore", "ignore", "pipe"],
    windowsHide: true,
  });
  let log = "";
  child.stderr.on("data", (d) => {
    log = (log + String(d)).slice(-4000);
  });
  hubProcess = child;
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) throw new Error(`The hub exited at once:\n${log}`);
    if (await hubUp()) return child;
    await sleep(100);
  }
  throw new Error(`The hub did not come up on port ${HUB_PORT}:\n${log}`);
}

async function stopHub() {
  const child = hubProcess;
  hubProcess = null;
  if (!child || child.exitCode !== null) return;
  const gone = new Promise((resolve) => child.once("exit", resolve));
  child.kill();
  await gone;
}

/** Names of the files in a ZIP archive, read from its central directory. */
function zipNames(buf) {
  let end = buf.length - 22;
  while (end >= 0 && buf.readUInt32LE(end) !== 0x06054b50) end -= 1;
  if (end < 0) return null;
  const names = [];
  let at = buf.readUInt32LE(end + 16);
  for (let i = 0; i < buf.readUInt16LE(end + 10); i++) {
    if (buf.readUInt32LE(at) !== 0x02014b50) return null;
    const n = buf.readUInt16LE(at + 28);
    names.push({ name: buf.toString("utf8", at + 46, at + 46 + n), size: buf.readUInt32LE(at + 24), offset: buf.readUInt32LE(at + 42) });
    at += 46 + n + buf.readUInt16LE(at + 30) + buf.readUInt16LE(at + 32);
  }
  return names;
}

function quietProxyLogger() {
  const skip = (msg) => /proxy error|ECONNREFUSED|ws proxy/i.test(String(msg));
  const print = (msg) => {
    if (!skip(msg)) console.error(msg);
  };
  return { info() {}, warn: print, warnOnce: print, error: print, clearScreen() {}, hasErrorLogged: () => false, hasWarned: false };
}

const shot = (page, name) => page.screenshot({ path: path.join(OUT, name) });
const steps = (page) => page.locator('[data-testid="step"]');
const input = (page) => page.locator('[data-testid="command-input"]');
const say = (page) => page.locator('[data-testid="outcome-say"]');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Wait until the last command's sentence matches. */
async function outcome(page, pattern, timeout = 30000) {
  await page.waitForFunction(
    (src) => {
      const el = document.querySelector('[data-testid="outcome-say"]');
      return !!el && new RegExp(src, "i").test(el.textContent ?? "");
    },
    pattern.source,
    { timeout },
  );
  return (await say(page).textContent()) ?? "";
}

async function typeAndEnter(page, text) {
  await input(page).focus();
  await page.keyboard.type(text, { delay: 45 });
  await page.keyboard.press("Enter");
}

/** Text that arrives all at once, the way dictation injects it. */
async function dictate(page, text) {
  await input(page).focus();
  await page.keyboard.insertText(text);
}

async function waitReady(page) {
  await page.waitForFunction(() => !!window.spokenParts?.viewport, null, { timeout: 60000 });
  await page.waitForFunction(() => !document.querySelector('[data-testid="latency"] .spinner'), null, { timeout: 120000 });
}

/** Wait until the camera has come to rest. */
async function settled(page) {
  await sleep(60);
  await page.waitForFunction(() => window.spokenParts.viewport.debug.settled(), null, { timeout: 15000 });
  await sleep(60);
}

const stepCount = (page, n, timeout = 30000) => page.waitForFunction((want) => document.querySelectorAll('[data-testid="step"]').length === want, n, { timeout });

/** Where the part's outline is drawn, against the area the app chrome leaves free. */
const framing = (page) =>
  page.evaluate(() => {
    const vp = window.spokenParts.viewport;
    const g = window.spokenParts.session.geometry;
    const host = document.querySelector('[data-testid="viewport"]');
    const p = vp.getOptions().padding;
    const free = { x0: p.left, y0: p.top, x1: host.clientWidth - p.right, y1: host.clientHeight - p.bottom };
    if (!g) return { padding: p, free, inside: false, off: Infinity };
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (const x of [g.min[0], g.max[0]]) for (const y of [g.min[1], g.max[1]]) for (const z of [g.min[2], g.max[2]]) {
      const s = vp.debug.project([x, y, z]);
      x0 = Math.min(x0, s.x); x1 = Math.max(x1, s.x); y0 = Math.min(y0, s.y); y1 = Math.max(y1, s.y);
    }
    return {
      padding: p,
      free,
      box: [x0, y0, x1, y1].map((v) => Math.round(v)),
      inside: x0 >= free.x0 && y0 >= free.y0 && x1 <= free.x1 && y1 <= free.y1,
      off: Math.round(Math.hypot((x0 + x1) / 2 - (free.x0 + free.x1) / 2, (y0 + y1) / 2 - (free.y0 + free.y1) / 2) * 10) / 10,
    };
  });

/** Move the mouse onto a point of the part and let it rest there. */
async function pointAt(page, point, restMs = 700) {
  const box = await page.locator('[data-testid="viewport"]').boundingBox();
  const s = await page.evaluate((p) => window.spokenParts.viewport.debug.project(p), point);
  await page.mouse.move(box.x + s.x - 24, box.y + s.y - 12);
  await page.mouse.move(box.x + s.x, box.y + s.y, { steps: 5 });
  await sleep(restMs);
}

const hudText = (page, id) => page.locator(`[data-testid="${id}"]`).textContent();
const hudPhase = (page) => page.locator('[data-testid="race-hud"]').getAttribute("data-phase");

async function main() {
  const vite = await startVite();
  const browser = await chromium.launch({
    channel: "chrome",
    headless: true,
    args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"],
  });
  const problems = [];
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, acceptDownloads: true });
    await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: URL });
    const page = await context.newPage();
    page.on("pageerror", (e) => problems.push(`pageerror: ${e.message}`));
    page.on("console", (m) => {
      if (m.type() !== "error") return;
      const text = m.text();
      // With no hub the socket and the proxy fail by design.
      if (/WebSocket|\/ws|ERR_CONNECTION|Failed to load resource/.test(text)) return;
      problems.push(`console: ${text}`);
    });

    console.log("load");
    await page.goto(URL, { waitUntil: "domcontentloaded" });
    await waitReady(page);
    check("empty state is shown", await page.locator('[data-testid="empty-state"]').isVisible());
    check("command bar has focus on load", await page.evaluate(() => document.activeElement?.id === "command-input"));
    check("hub pill says offline", /Hub offline/.test((await page.locator('[data-testid="hub-pill"]').textContent()) ?? ""));
    check("window.spokenParts exposes session, viewport, exec", await page.evaluate(() => !!window.spokenParts && typeof window.spokenParts.exec === "function" && !!window.spokenParts.session && !!window.spokenParts.viewport));
    const emptyPadding = await page.evaluate(() => window.spokenParts.viewport.getOptions().padding);
    check(
      "the viewport knows what the toolbar and the command bar cover",
      emptyPadding.top >= 40 && emptyPadding.top <= 70 && emptyPadding.bottom >= 70 && emptyPadding.bottom <= 100 && emptyPadding.left === 0 && emptyPadding.right === 0,
      JSON.stringify(emptyPadding),
    );
    await sleep(600);
    await shot(page, "01-empty.png");

    console.log("phrases");
    // Source modules are only served by the dev server; against a built app this check is skipped.
    const unparsed = await page.evaluate(async () => {
      let parse, phrases;
      try {
        ({ parse } = await import("/src/core/parser.ts"));
        phrases = await import("/src/app/phrases.ts");
      } catch {
        return null;
      }
      const extra = ["top view", "front view", "right view", "iso view", "zoom to fit", "shaded", "wireframe", "x-ray", "show dimensions", "hide dimensions", "show grid", "hide grid", "section", "section off"];
      const all = [...phrases.STARTERS.map((s) => s.text), ...phrases.PHRASES.flatMap((g) => g.phrases), ...extra];
      return all.filter((t) => !parse(t).ok);
    });
    if (unparsed === null) console.log("  skip  every phrase the UI teaches parses (built app, no source modules)");
    else check("every phrase the UI teaches parses", unparsed.length === 0, unparsed.join(" | "));

    console.log("typed");
    await input(page).focus();
    await page.keyboard.type("start a plate, 96 by 64, 3 thick", { delay: 45 });
    await sleep(900);
    check("hand typing does not run by itself", (await steps(page).count()) === 0);
    await page.keyboard.press("Enter");
    await steps(page).first().waitFor({ timeout: 60000 });
    const first = (await steps(page).first().textContent()) ?? "";
    check("typed command adds a step", /Plate/.test(first) && /96 × 64 × 3/.test(first), first);
    check("typed command is tagged Typed", /Typed/i.test((await page.locator('[data-testid="command-result"] .tag').textContent()) ?? ""));
    check("field is cleared after a typed command", (await input(page).inputValue()) === "");
    check("part name updates", /plate-96x64x3/.test((await page.locator('[data-testid="part-name"]').textContent()) ?? ""));
    check("geometry reached the session", await page.evaluate(() => (window.spokenParts.session.geometry?.triangles.length ?? 0) > 0));
    await settled(page);
    const plateFrame = await framing(page);
    check(
      "the part is framed in the space the toolbar and the command bar leave free",
      plateFrame.inside && plateFrame.off < 4 && plateFrame.padding.top >= 40 && plateFrame.padding.bottom >= 120,
      JSON.stringify(plateFrame),
    );
    await sleep(700);
    await shot(page, "02-plate.png");

    console.log("dictation");
    await dictate(page, "fillet the corners 4");
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="step"]').length === 2, null, { timeout: 30000 });
    check("a burst of text runs without Enter", /Fillet R4/.test((await steps(page).nth(1).textContent()) ?? ""));
    check("burst is tagged Dictation", /Dictation/i.test((await page.locator('[data-testid="command-result"] .tag').textContent()) ?? ""));
    check("field is cleared after dictation", (await input(page).inputValue()) === "");
    const chips = await page.locator('[data-testid="command-result"] .chip').allTextContents();
    check("interpretation chips are shown", chips.join("|") === "fillet|R4|corners", chips.join("|"));

    console.log("paste and card");
    await page.evaluate(() => navigator.clipboard.writeText("How much does this weigh in aluminium?"));
    await input(page).focus();
    await page.keyboard.press("Control+V");
    const card = page.locator('[data-testid="result-card"]');
    await card.waitFor({ timeout: 30000 });
    const cardText = (await card.textContent()) ?? "";
    check("a pasted question runs and renders a card", /Mass/.test(cardText) && /Volume/.test(cardText) && /Aluminium 6061/.test(cardText), cardText);
    await sleep(500);
    await shot(page, "03-card.png");
    await card.click();
    check("clicking the card pins it", (await card.getAttribute("data-pinned")) === "true");

    console.log("fast keystrokes");
    await input(page).focus();
    // Keystrokes are produced inside the page so their pace does not depend on the test driver.
    await page.evaluate(async (text) => {
      const el = document.getElementById("command-input");
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
      for (const ch of text) {
        setValue.call(el, el.value + ch);
        el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: ch }));
        await new Promise((r) => setTimeout(r, 8));
      }
    }, "top view");
    const top = await outcome(page, /top view/);
    check("fast keystrokes run as dictation", /Top view/.test(top) && /Dictation/i.test((await page.locator('[data-testid="command-result"] .tag').textContent()) ?? ""), top);

    console.log("the command bar never keeps old words");
    const heard = async (p) => ((await p.locator('[data-testid="command-result"] .heard-text').textContent()) ?? "").trim();
    const cardOk = (p) => p.locator(".command-card").getAttribute("data-ok");
    await dictate(page, "banana sandwich");
    const banana = await outcome(page, /did not catch/);
    check("an unparsed burst leaves the field empty", (await input(page).inputValue()) === "", `"${await input(page).inputValue()}"`);
    check("and what was heard is shown in the answer", (await heard(page)) === "banana sandwich", await heard(page));
    check("a failure marks the whole command card", (await cardOk(page)) === "false", String(await cardOk(page)));
    check("the not-understood sentence says what to say, not which key to press", /Say help/.test(banana) && !/Press/.test(banana), banana);
    await sleep(120);
    await shot(page, "03b-failure.png");
    await dictate(page, "fillet the corners");
    const hint = await outcome(page, /radius/);
    check("a half sentence shows the parser's hint with an empty field", /radius/i.test(hint) && (await input(page).inputValue()) === "", `${hint} / "${await input(page).inputValue()}"`);
    // Something that means a command by itself is not glued onto the half sentence.
    await dictate(page, "top view");
    await outcome(page, /top view/);
    check("a full sentence after a hint runs by itself", (await heard(page)) === "top view" && (await steps(page).count()) === 2, await heard(page));
    check("success marks the command card", (await cardOk(page)) === "true", String(await cardOk(page)));
    // The missing number after the hint completes it.
    await dictate(page, "fillet the top edges");
    await outcome(page, /radius/);
    await dictate(page, "1");
    // A single digit by hand waits for Enter; dictation brings punctuation and a pause.
    await page.keyboard.press("Enter");
    await page
      .waitForFunction(() => {
        const r = document.querySelector('[data-testid="command-result"]');
        return r?.getAttribute("data-phase") === "done" && (r.querySelector(".heard-text")?.textContent ?? "").trim() !== "fillet the top edges";
      }, null, { timeout: 30000 })
      .catch(() => {});
    const completed = (await say(page).textContent()) ?? "";
    check(
      "the missing number after a hint completes that sentence",
      (await heard(page)) === "fillet the top edges 1" && (await cardOk(page)) === "true" && /Fillet R1/.test((await steps(page).allTextContents()).join(" ")),
      `${await heard(page)} / ${completed} / ${(await steps(page).allTextContents()).join(" | ")}`,
    );
    check("and leaves the field empty", (await input(page).inputValue()) === "");
    await page.keyboard.press("Control+z");
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="step"]').length === 2 && /Fillet R4/.test(document.querySelectorAll('[data-testid="step"]')[1]?.textContent ?? ""), null, { timeout: 30000 });
    await page.keyboard.type("abc", { delay: 60 });
    await page.keyboard.press("Escape");
    check("Escape clears the field", (await input(page).inputValue()) === "");

    console.log("help by voice");
    await dictate(page, "What can I say?");
    await page.locator(".sheet").waitFor({ timeout: 5000 }).catch(() => {});
    check("what can I say opens the list of things to say", await page.locator(".sheet").isVisible(), await say(page).textContent());
    await dictate(page, "hide the list");
    await page.locator(".sheet").waitFor({ state: "detached", timeout: 5000 }).catch(() => {});
    check("hide the list closes it", !(await page.locator(".sheet").isVisible()));

    console.log("history");
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("ArrowUp");
    check("Up recalls earlier sentences", (await input(page).inputValue()) === "what can i say?" || (await input(page).inputValue()) === "What can I say?", await input(page).inputValue());
    await page.keyboard.press("ArrowUp");
    check("Up again goes further back", (await input(page).inputValue()) === "fillet the top edges 1", await input(page).inputValue());
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    check("Down returns to the empty draft", (await input(page).inputValue()) === "");

    console.log("inline edit");
    await steps(page).nth(1).locator("button.num").first().click();
    const edit = steps(page).nth(1).locator("input.num-input");
    await edit.waitFor();
    check("the command bar does not steal focus from a step field", await page.evaluate(() => document.activeElement?.classList.contains("num-input")));
    await edit.fill("6");
    await edit.press("Enter");
    await page.waitForFunction(() => /Fillet R6/.test(document.querySelectorAll('[data-testid="step"]')[1]?.textContent ?? ""), null, { timeout: 30000 });
    check("editing a number applies through a command", true);
    await steps(page).first().locator("button.num").first().click();
    await steps(page).first().locator("input.num-input").fill("120");
    await steps(page).first().locator("input.num-input").press("Enter");
    await page.waitForFunction(() => /120 × 64 × 3/.test(document.querySelector('[data-testid="step"]')?.textContent ?? ""), null, { timeout: 30000 });
    check("editing the base resizes it", /plate-120x64x3/.test((await page.locator('[data-testid="part-name"]').textContent()) ?? ""));
    await sleep(50);
    check("focus returns to the command bar", await page.evaluate(() => document.activeElement?.id === "command-input"));

    console.log("undo and redo");
    await page.keyboard.press("Control+z");
    await page.waitForFunction(() => /96 × 64 × 3/.test(document.querySelector('[data-testid="step"]')?.textContent ?? ""), null, { timeout: 30000 });
    await page.keyboard.press("Control+z");
    await page.waitForFunction(() => /Fillet R4/.test(document.querySelectorAll('[data-testid="step"]')[1]?.textContent ?? ""), null, { timeout: 30000 });
    check("Ctrl+Z undoes", true);
    await page.keyboard.press("Control+Shift+Z");
    await page.waitForFunction(() => /Fillet R6/.test(document.querySelectorAll('[data-testid="step"]')[1]?.textContent ?? ""), null, { timeout: 30000 });
    check("Ctrl+Shift+Z redoes", true);
    await page.locator('button[aria-label="Undo"]').click();
    await page.waitForFunction(() => /Fillet R4/.test(document.querySelectorAll('[data-testid="step"]')[1]?.textContent ?? ""), null, { timeout: 30000 });
    check("the undo button undoes", true);

    console.log("delete");
    await steps(page).nth(1).hover();
    await steps(page).nth(1).locator(".step-delete").click();
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="step"]').length === 1, null, { timeout: 30000 });
    check("the x deletes a step", true);
    await page.keyboard.press("Control+z");
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="step"]').length === 2, null, { timeout: 30000 });

    console.log("dictation into an open step number");
    await steps(page).nth(1).locator("button.num").first().click();
    await steps(page).nth(1).locator("input.num-input").waitFor();
    // VoiceOS types the number in one go, with its punctuation.
    await page.keyboard.insertText("5.");
    await page.waitForFunction(() => /Fillet R5/.test(document.querySelectorAll('[data-testid="step"]')[1]?.textContent ?? ""), null, { timeout: 30000 }).catch(() => {});
    check("a dictated number in an open step field applies without Enter", /Fillet R5/.test((await steps(page).nth(1).textContent()) ?? ""), (await steps(page).nth(1).textContent()) ?? "");
    await sleep(80);
    check("and the focus goes back to the command bar", await page.evaluate(() => document.activeElement?.id === "command-input"));
    await page.keyboard.press("Control+z");
    await page.waitForFunction(() => /Fillet R4/.test(document.querySelectorAll('[data-testid="step"]')[1]?.textContent ?? ""), null, { timeout: 30000 });
    await steps(page).first().locator("button.num").first().click();
    await steps(page).first().locator("input.num-input").waitFor();
    await page.keyboard.insertText("Front view.");
    const swallowed = await outcome(page, /front view/, 10000).catch(() => "");
    check(
      "a sentence dictated into an open step field goes to the command path",
      /Front view/i.test(swallowed) && /96 × 64 × 3/.test((await steps(page).first().textContent()) ?? "") && (await page.locator("input.num-input").count()) === 0,
      `${swallowed} / ${await steps(page).first().textContent()}`,
    );
    check("and leaves the command bar empty", (await input(page).inputValue()) === "");

    console.log("toolbar");
    await page.locator('.toolbar button[aria-label="X-ray"]').click();
    await page.waitForFunction(() => window.spokenParts.viewport.getOptions().display === "xray", null, { timeout: 10000 });
    check("x-ray button drives the viewport", (await page.locator('.toolbar button[aria-label="X-ray"]').getAttribute("data-active")) === "true");
    await page.locator('.toolbar button[aria-label="Shaded"]').click();
    await page.waitForFunction(() => window.spokenParts.viewport.getOptions().display === "shaded", null, { timeout: 10000 });
    const gridBefore = await page.evaluate(() => window.spokenParts.viewport.getOptions().grid);
    await page.locator('.toolbar button[aria-label="Grid"]').click();
    await page.waitForFunction((b) => window.spokenParts.viewport.getOptions().grid === !b, gridBefore, { timeout: 10000 });
    check("grid toggle drives the viewport", true);
    await page.locator('.toolbar button[aria-label="Grid"]').click();
    await page.waitForFunction((b) => window.spokenParts.viewport.getOptions().grid === b, gridBefore, { timeout: 10000 });
    await page.locator('.toolbar button[aria-label="Iso view"]').click();
    await outcome(page, /isometric/);
    check("view buttons run view commands", true);

    console.log("race clock");
    await page.keyboard.press("Control+Alt+t");
    const hud = page.locator('[data-testid="race-hud"]');
    await hud.waitFor({ timeout: 5000 });
    check("Ctrl+Alt+T shows the clock, ready at zero", (await hudPhase(page)) === "ready" && (await hudText(page, "race-time")) === "0:00.0" && /^0 sentences$/.test(((await hudText(page, "race-count")) ?? "").trim()), `${await hudPhase(page)} ${await hudText(page, "race-time")} ${await hudText(page, "race-count")}`);
    await sleep(400);
    check("a ready clock waits", (await hudText(page, "race-time")) === "0:00.0");
    await typeAndEnter(page, "top view");
    await outcome(page, /top view/);
    check("the first sentence starts the clock", (await hudPhase(page)) === "running" && /^1 sentence$/.test(((await hudText(page, "race-count")) ?? "").trim()), `${await hudPhase(page)} ${await hudText(page, "race-count")}`);
    await sleep(500);
    await dictate(page, "iso view");
    await outcome(page, /isometric/);
    check("every sentence after that is counted", /^2 sentences$/.test(((await hudText(page, "race-count")) ?? "").trim()), (await hudText(page, "race-count")) ?? "");
    await page.keyboard.press("Control+z");
    await stepCount(page, 1);
    await page.keyboard.press("Control+Shift+Z");
    await stepCount(page, 2);
    check("clicks and shortcuts are not sentences", /^2 sentences$/.test(((await hudText(page, "race-count")) ?? "").trim()), (await hudText(page, "race-count")) ?? "");
    await sleep(300);
    await shot(page, "03b-clock-running.png");
    await dictate(page, "Stop the clock.");
    const stopped = await outcome(page, /Stopped at/);
    check("stop the clock is answered by the shell, not the parser", (await hudPhase(page)) === "stopped" && /Stopped at \d+\.\d seconds, 2 sentences\./.test(stopped) && (await steps(page).count()) === 2 && (await input(page).inputValue()) === "", stopped);
    const frozen = await hudText(page, "race-time");
    await sleep(350);
    check("a stopped clock stands still, above zero", (await hudText(page, "race-time")) === frozen && frozen !== "0:00.0", frozen ?? "");
    await typeAndEnter(page, "start the clock");
    await outcome(page, /running again/);
    await sleep(250);
    check("start the clock carries on from where it stopped", (await hudPhase(page)) === "running" && (await hudText(page, "race-time")) !== frozen && (await input(page).inputValue()) === "");
    await typeAndEnter(page, "reset the clock");
    await outcome(page, /Clock reset/);
    check("reset the clock zeroes it", (await hudPhase(page)) === "ready" && (await hudText(page, "race-time")) === "0:00.0" && /^0 sentences$/.test(((await hudText(page, "race-count")) ?? "").trim()));
    await hud.locator('button[aria-label="Start the clock"]').click();
    await sleep(250);
    check("the start button starts it at once", (await hudPhase(page)) === "running" && (await hudText(page, "race-time")) !== "0:00.0");
    await hud.locator('button[aria-label="Reset the clock"]').click();
    await page.locator('[data-testid="settings-button"]').click();
    await page.locator('[data-testid="clock-switch"]').click();
    await hud.waitFor({ state: "detached", timeout: 5000 });
    check("the switch in settings hides the clock", (await page.locator('[data-testid="clock-switch"]').getAttribute("aria-checked")) === "false");
    await page.keyboard.press("Escape");
    await page.locator('[data-testid="settings"]').waitFor({ state: "detached" });
    await typeAndEnter(page, "iso view");
    await outcome(page, /isometric/);
    await page.keyboard.press("Control+Alt+t");
    await hud.waitFor({ timeout: 5000 });
    check("a hidden clock does not start by itself", (await hudPhase(page)) === "ready" && (await hudText(page, "race-time")) === "0:00.0");
    await page.keyboard.press("Control+Alt+t");
    await hud.waitFor({ state: "detached", timeout: 5000 });

    console.log("cheat sheet");
    await page.keyboard.press("Escape");
    await settled(page);
    const beforeSheet = await framing(page);
    await page.locator('[data-testid="help-button"]').click();
    const sheet = page.locator('[data-testid="cheat-sheet"]');
    await sheet.waitFor();
    await settled(page);
    const withSheet = await framing(page);
    check(
      "opening the cheat sheet reframes the part beside it",
      withSheet.padding.right === 340 && withSheet.inside && withSheet.off < 4 && withSheet.box[2] < beforeSheet.box[2] - 100,
      `${JSON.stringify(beforeSheet.box)} -> ${JSON.stringify(withSheet)}`,
    );
    await sleep(400);
    await shot(page, "04-cheatsheet.png");
    await sheet.locator('[data-testid="phrase"]', { hasText: "how big is it" }).click();
    await outcome(page, /millimetres/);
    check("a cheat sheet phrase runs when clicked", /Length/.test((await card.textContent()) ?? ""));
    await sleep(350);
    await shot(page, "04b-cheatsheet-card.png");
    await page.keyboard.press("Escape");
    await sheet.waitFor({ state: "detached" });
    check("Escape closes the cheat sheet", true);
    await settled(page);
    const withCard = await framing(page);
    const cardBox = await card.boundingBox();
    const hostBox = await page.locator('[data-testid="viewport"]').boundingBox();
    check(
      "the answer card counts as chrome: the part is framed clear of it",
      withCard.inside && withCard.padding.right === 0 && withCard.padding.top >= Math.round(cardBox.y + cardBox.height - hostBox.y) - 1,
      `${JSON.stringify(withCard)} card bottom ${Math.round(cardBox.y + cardBox.height - hostBox.y)}`,
    );
    await card.click();
    await page.keyboard.press("Escape");
    await card.waitFor({ state: "detached" });
    await settled(page);
    const afterSheet = await framing(page);
    check("closing it gives the part the whole stage back", afterSheet.padding.right === 0 && afterSheet.inside && afterSheet.off < 4 && Math.abs(afterSheet.box[2] - beforeSheet.box[2]) <= 2, JSON.stringify(afterSheet));

    console.log("settings");
    await page.locator('[data-testid="settings-button"]').click();
    const settings = page.locator('[data-testid="settings"]');
    await settings.waitFor();
    await sleep(300);
    await shot(page, "05-settings.png");
    await settings.locator('[aria-label="Snap increment"] button', { hasText: /^2$/ }).click();
    check("snap setting reaches the viewport", await page.evaluate(() => window.spokenParts.viewport.getOptions().snap === 2));
    await settings.locator('[aria-label="Kit"] button', { hasText: "TETRIX" }).click();
    await page.waitForFunction(() => window.spokenParts.session.kit === "tetrix", null, { timeout: 10000 });
    check("kit setting runs a kitset command", true);
    await settings.locator('[aria-label="Snap increment"] button', { hasText: /Kit pitch/ }).click();
    check("kit pitch snapping follows the kit", await page.evaluate(() => window.spokenParts.viewport.getOptions().snap === 16));
    const dimsBefore = await page.evaluate(() => window.spokenParts.viewport.getOptions().dimensions);
    await settings.locator('[aria-label="Dimension labels"]').click();
    await page.waitForFunction((b) => window.spokenParts.viewport.getOptions().dimensions === !b, dimsBefore, { timeout: 10000 });
    check("dimension labels switch drives the viewport", true);
    await settings.locator('[aria-label="Dimension labels"]').click();
    await settings.locator(".picker-button").click();
    await settings.locator(".menu-item", { hasText: "PETG" }).click();
    await page.waitForFunction(() => window.spokenParts.session.material === "petg", null, { timeout: 10000 });
    check("default material runs a material command", true);
    await settings.locator('[aria-label="Kit"] button', { hasText: "goBILDA" }).click();
    await settings.locator('[aria-label="Snap increment"] button', { hasText: /^1$/ }).click();
    await page.keyboard.press("Escape");
    await settings.waitFor({ state: "detached" });

    console.log("export");
    const [download] = await Promise.all([page.waitForEvent("download", { timeout: 60000 }), typeAndEnter(page, "export STL")]);
    check("export triggers a browser download", download.suggestedFilename() === "plate-96x64x3.stl", download.suggestedFilename());
    const seenDownloads = [];
    const countDownload = (d) => seenDownloads.push(d.suggestedFilename());
    page.on("download", countDownload);
    const [bundle] = await Promise.all([page.waitForEvent("download", { timeout: 60000 }).catch(() => null), typeAndEnter(page, "export everything")]);
    await outcome(page, /Exported plate-96x64x3\.stl and/);
    await sleep(900);
    page.off("download", countDownload);
    const bundlePath = seenDownloads.length === 1 && bundle ? await bundle.path() : null;
    const inZip = bundlePath ? zipNames(fs.readFileSync(bundlePath)) : null;
    check(
      "three formats leave the page as one download",
      seenDownloads.join() === "plate-96x64x3.zip" && !!inZip && inZip.map((f) => f.name).join() === "plate-96x64x3.stl,plate-96x64x3.step,plate-96x64x3.dxf" && inZip.every((f) => f.size > 100),
      `${seenDownloads.join()} ${JSON.stringify(inZip)}`,
    );
    if (bundlePath && inZip) {
      // Stored, not compressed: each file can be read straight out of the archive.
      const raw = fs.readFileSync(bundlePath);
      const step = inZip[1];
      const dataAt = step.offset + 30 + raw.readUInt16LE(step.offset + 26) + raw.readUInt16LE(step.offset + 28);
      check("the files inside the archive are intact", raw.toString("latin1", dataAt, dataAt + 12) === "ISO-10303-21", raw.toString("latin1", dataAt, dataAt + 12));
    }
    const safeNames = await page.evaluate(async () => {
      try {
        const { safeExportName } = await import("/src/app/files.ts");
        return [
          safeExportName("plate-96×64×3", "stl"),
          safeExportName("../../evil\\name?.step", "step"),
          safeExportName("nul", "dxf"),
          safeExportName("  ..  ", "stl"),
          safeExportName("Ø80 disc.STL", "stl"),
          safeExportName("l-bracket-60x40x30.step", "step"),
          safeExportName("x".repeat(300), "stl"),
        ];
      } catch {
        return null;
      }
    });
    if (safeNames === null) console.log("  skip  export names are made safe for the hub (built app, no source modules)");
    else {
      const { safeFileName } = await import("../server/hub.mjs");
      check(
        "export names are made safe before upload, and the hub accepts every one",
        safeNames.slice(0, 6).join("|") === "plate-96x64x3.stl|evil-name.step|part-nul.dxf|part.stl|d80 disc.stl|l-bracket-60x40x30.step" && safeNames[6].length === 120 && safeNames.every((n) => safeFileName(n) === n),
        safeNames.map((n) => (n.length > 40 ? `${n.slice(0, 12)}…(${n.length})` : n)).join(" | "),
      );
    }
    const exported = await page.evaluate(() => window.spokenParts.exec({ source: "api", text: "export dxf" }));
    check("offline exports report an empty path", exported.results[0]?.ok === true && exported.results[0]?.files?.[0]?.path === "" && exported.results[0]?.files?.[0]?.size > 0, JSON.stringify(exported.results[0]?.files));

    console.log("exec api");
    const api = await page.evaluate(() => window.spokenParts.exec({ source: "api", commands: [{ type: "inspect", q: "holes" }] }));
    check("exec returns wire results and state", api.results[0]?.ok === true && api.state?.steps?.length === 2 && api.state.name === "plate-96x64x3", JSON.stringify(api.state));
    const nonsense = await page.evaluate(() => window.spokenParts.exec({ source: "api", text: "sing me a song" }));
    check("unparsed text returns one unknown result", nonsense.results.length === 1 && nonsense.results[0].type === "unknown" && nonsense.results[0].ok === false);
    const racing = await page.evaluate(async () => {
      const a = window.spokenParts.exec({ source: "api", text: "hole in the centre, M4" });
      const b = window.spokenParts.exec({ source: "api", text: "undo" });
      const [ra, rb] = await Promise.all([a, b]);
      return { a: ra.results[0]?.ok, b: rb.results[0]?.ok, steps: window.spokenParts.session.features.length };
    });
    check("two commands at once run one after the other", racing.a === true && racing.b === true && racing.steps === 2, JSON.stringify(racing));

    console.log("restore");
    await page.reload({ waitUntil: "domcontentloaded" });
    await waitReady(page);
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="step"]').length === 2, null, { timeout: 60000 });
    check("the part is restored after a reload", /plate-96x64x3/.test((await page.locator('[data-testid="part-name"]').textContent()) ?? ""));
    check("material is restored after a reload", await page.evaluate(() => window.spokenParts.session.material === "petg"));
    await sleep(900);
    await shot(page, "06-restored.png");

    console.log("point and say");
    const stage = await page.locator('[data-testid="viewport"]').boundingBox();
    await page.mouse.move(stage.x + stage.width / 2 - 40, stage.y + stage.height / 2 - 60);
    await page.mouse.move(stage.x + stage.width / 2, stage.y + stage.height / 2 - 50, { steps: 6 });
    const thisChip = page.locator('.context-chip[data-kind="this"]');
    await thisChip.waitFor({ timeout: 10000 });
    check("the command bar shows what the mouse points at", /face/.test((await thisChip.textContent()) ?? ""), (await thisChip.textContent()) ?? "");
    check("pointing at the part keeps the command bar focused", await page.evaluate(() => document.activeElement?.id === "command-input"));
    await sleep(400);
    await shot(page, "06b-pointing.png");
    await dictate(page, "Hole here, M4.");
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="step"]').length === 3, null, { timeout: 30000 });
    const holeStep = (await steps(page).nth(2).textContent()) ?? "";
    check("pointing and saying hole here adds the hole", /M4 clearance hole/.test(holeStep), holeStep);
    const at = await page.evaluate(() => window.spokenParts.session.features[2].at?.[0]?.p);
    check("the hole lands on the top face under the cursor", Array.isArray(at) && at[2] === 3 && Math.abs(at[0]) < 48 && Math.abs(at[1]) < 32, JSON.stringify(at));
    await shot(page, "06c-hole-here.png");
    await page.evaluate(() => window.spokenParts.exec({ source: "api", text: "select the top edges" }));
    const theseChip = page.locator('.context-chip[data-kind="these"]');
    await theseChip.waitFor({ timeout: 10000 });
    check("the command bar shows the selection as these", /edges/.test((await theseChip.textContent()) ?? ""), (await theseChip.textContent()) ?? "");
    await sleep(300);
    await shot(page, "06d-these.png");
    await dictate(page, "chamfer these, half a mil");
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="step"]').length === 4, null, { timeout: 30000 });
    check("these edges are chamfered", /Chamfer 0\.5/.test((await steps(page).nth(3).textContent()) ?? ""), (await steps(page).nth(3).textContent()) ?? "");
    await sleep(500);
    await shot(page, "06e-chamfered.png");
    await page.mouse.click(stage.x + stage.width / 2 + 120, stage.y + stage.height / 2 - 60);
    await theseChip.waitFor({ timeout: 10000 });
    check("clicking a face selects it", /1 face/.test((await theseChip.textContent()) ?? ""), (await theseChip.textContent()) ?? "");
    await sleep(60);
    check("clicking in the viewport gives the focus back to the command bar", await page.evaluate(() => document.activeElement?.id === "command-input"));
    await page.keyboard.press("Escape");
    await theseChip.waitFor({ state: "detached", timeout: 10000 });
    check("Escape clears the selection", await page.evaluate(() => window.spokenParts.viewport.getSelection().faces.length === 0));
    await page.mouse.move(stage.x + 30, stage.y + stage.height - 200);
    await page.keyboard.press("Control+z");
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="step"]').length === 3, null, { timeout: 30000 });
    await page.keyboard.press("Control+z");
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="step"]').length === 2, null, { timeout: 30000 });

    console.log("sizes");
    await page.setViewportSize({ width: 1366, height: 768 });
    await typeAndEnter(page, "will it fit a 220 by 220 bed");
    await card.waitFor();
    await sleep(700);
    await shot(page, "07-1366x768.png");
    await page.setViewportSize({ width: 1100, height: 700 });
    await sleep(500);
    await shot(page, "08-1100x700.png");
    const overflow = await page.evaluate(() => {
      const bar = document.querySelector(".topbar");
      return bar.scrollWidth - bar.clientWidth;
    });
    check("top bar fits at 1100 px", overflow <= 0, `overflow ${overflow}px`);
    await settled(page);
    const narrow = await framing(page);
    check("the part is still framed in the free area at 1100 by 700", narrow.inside && narrow.off < 4, JSON.stringify(narrow));

    console.log("demo checkpoints");
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.keyboard.press("Escape");
    await input(page).focus();
    await page.keyboard.press("Control+Alt+3");
    await stepCount(page, 3, 60000);
    const cp3 = await page.evaluate(() => {
      const s = window.spokenParts.session;
      return { kinds: s.features.map((f) => f.kind).join(), ok: s.steps.every((x) => x.ok), at: s.features[1].at?.[0]?.p, pattern: [s.features[2].nx, s.features[2].ny, s.features[2].dx, s.features[2].dy], name: document.querySelector('[data-testid="part-name"]').textContent };
    });
    check(
      "Ctrl+Alt+3 loads the demo part after its third sentence",
      cp3.kinds === "plate,hole,pattern" && cp3.ok && JSON.stringify(cp3.at) === "[-24,-16,3]" && cp3.pattern.join() === "2,2,48,32" && cp3.name === "plate-96x64x3",
      JSON.stringify(cp3),
    );
    const cpBar = await page.evaluate(() => ({
      tag: document.querySelector('[data-testid="command-result"] .tag')?.textContent ?? "",
      heard: document.querySelector('[data-testid="command-result"] .heard-text')?.textContent ?? "",
      say: document.querySelector('[data-testid="outcome-say"]')?.textContent ?? "",
      before: document.querySelector('[data-testid="command-before"]')?.textContent ?? "",
      field: document.getElementById("command-input").value,
      card: !!document.querySelector('[data-testid="result-card"]'),
    }));
    check(
      "the command bar reads as if the third sentence had just been said",
      /Demo/i.test(cpBar.tag) && cpBar.heard === "pattern it 2 by 2, 48 by 32" && /Pattern 2 by 2, 48 by 32 apart: 4 holes/.test(cpBar.say) && /hole here, M4/.test(cpBar.before) && cpBar.field === "" && !cpBar.card,
      JSON.stringify(cpBar),
    );
    await settled(page);
    const cpFrame = await framing(page);
    check("a checkpoint is framed like a part that was spoken", cpFrame.inside && cpFrame.off < 4, JSON.stringify(cpFrame));
    await page.keyboard.press("Control+Alt+6");
    await stepCount(page, 6, 60000);
    const cp6 = await page.evaluate(() => ({ kinds: window.spokenParts.session.features.map((f) => f.kind).join(), ok: window.spokenParts.session.steps.every((x) => x.ok), undo: window.spokenParts.session.canUndo }));
    check("Ctrl+Alt+6 loads the finished demo part, every step built", cp6.kinds === "plate,hole,pattern,fillet,slot,chamfer" && cp6.ok && cp6.undo, JSON.stringify(cp6));
    await sleep(900);
    await shot(page, "08b-checkpoint-6.png");
    await page.keyboard.press("Control+Alt+4");
    await stepCount(page, 4, 60000);
    check("Ctrl+Alt+4 goes back to the fourth", await page.evaluate(() => window.spokenParts.session.features.map((f) => f.kind).join() === "plate,hole,pattern,fillet" && window.spokenParts.session.steps.every((x) => x.ok)));
    await pointAt(page, [0, 0, 3], 400);
    await dictate(page, "slot here, 20 by 6");
    await stepCount(page, 5);
    check("the demo carries on by voice from a checkpoint", /Slot/.test((await steps(page).nth(4).textContent()) ?? ""), (await steps(page).nth(4).textContent()) ?? "");
    await page.keyboard.press("Control+Alt+1");
    await stepCount(page, 1, 60000);
    check("Ctrl+Alt+1 is the bare plate", await page.evaluate(() => window.spokenParts.session.features.length === 1 && window.spokenParts.session.features[0].kind === "plate"));
    await page.keyboard.press("Control+Alt+2");
    await stepCount(page, 2, 60000);
    await sleep(300);
    await page.close();

    console.log("hub link (hub simulated inside the browser)");
    const linked = await context.newPage();
    linked.on("pageerror", (e) => problems.push(`pageerror: ${e.message}`));
    const fromTab = [];
    let hubSocket = null;
    await linked.routeWebSocket(/\/ws$/, (ws) => {
      hubSocket = ws;
      ws.onMessage((raw) => fromTab.push(JSON.parse(String(raw))));
      ws.send(JSON.stringify({ t: "hello", version: "test", exportDir: "C:\\Exports" }));
    });
    const posted = [];
    await linked.route("**/api/files**", async (route) => {
      const req = route.request();
      posted.push({ url: req.url(), header: req.headers()["x-spoken-parts"], bytes: req.postDataBuffer()?.length ?? 0 });
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, path: "C:\\Exports\\plate-96x64x3.step" }) });
    });
    await linked.setViewportSize({ width: 1440, height: 900 });
    await linked.goto(URL, { waitUntil: "domcontentloaded" });
    await waitReady(linked);
    await linked.waitForFunction(() => /VoiceOS linked/.test(document.querySelector('[data-testid="hub-pill"]')?.textContent ?? ""), null, { timeout: 15000 });
    check("pill turns to VoiceOS linked when the hub says hello", true);
    await linked.waitForFunction(() => document.querySelectorAll('[data-testid="step"]').length === 2, null, { timeout: 60000 });
    await sleep(700);
    check("tab says hello with a tab id", fromTab.some((m) => m.t === "hello" && typeof m.tabId === "string" && m.tabId.length > 0));
    check("its status follows the hello at once", fromTab[0]?.t === "hello" && fromTab[1]?.t === "status", fromTab.slice(0, 3).map((m) => m.t).join());
    const status = [...fromTab].reverse().find((m) => m.t === "status");
    check("tab reports status with the part summary", !!status && typeof status.focused === "boolean" && typeof status.visible === "boolean" && status.part?.steps?.length === 2 && "pointer" in status, JSON.stringify(status)?.slice(0, 200));

    const before = fromTab.length;
    hubSocket.send(JSON.stringify({ t: "exec", id: "job-1", at: Date.now(), source: "agent", commands: [{ type: "hole", spec: "M5", where: { at: "center" } }] }));
    await linked.waitForFunction(() => document.querySelectorAll('[data-testid="step"]').length === 3, null, { timeout: 30000 });
    await sleep(400);
    const result = fromTab.slice(before).find((m) => m.t === "result");
    check("an exec from the hub runs and is answered", result?.id === "job-1" && result.results?.[0]?.ok === true && result.results[0].changed === true && result.state?.steps?.length === 3, JSON.stringify(result)?.slice(0, 240));
    check("agent commands are tagged Agent", /Agent/i.test((await linked.locator('[data-testid="command-result"] .tag').textContent()) ?? ""));
    check("round trip is shown", /\d+\s*ms/.test((await linked.locator('[data-testid="latency"]').textContent()) ?? ""));

    hubSocket.send(JSON.stringify({ t: "exec", id: "job-2", at: Date.now(), source: "intent", text: "export step", speechMs: 900 }));
    await linked.waitForFunction(() => /Exported/.test(document.querySelector('[data-testid="outcome-say"]')?.textContent ?? ""), null, { timeout: 60000 });
    await sleep(500);
    const exportResult = fromTab.find((m) => m.t === "result" && m.id === "job-2");
    const file = exportResult?.results?.[0]?.files?.[0];
    check("exports are posted to the hub with the header", posted.length === 1 && posted[0].header === "1" && /name=plate-96x64x3\.step/.test(posted[0].url) && posted[0].bytes > 100, JSON.stringify(posted));
    check("the wire result carries the saved path, not the bytes", file?.path === "C:\\Exports\\plate-96x64x3.step" && file.size > 100 && !("bytes" in file), JSON.stringify(file));
    const statusTimes = fromTab.filter((m) => m.t === "status").length;
    check("status messages keep flowing", statusTimes >= 2, String(statusTimes));
    await sleep(600);
    await shot(linked, "09-linked.png");

    hubSocket.send(JSON.stringify({ t: "exec", id: "job-3", at: Date.now(), source: "hook", text: "undo" }));
    await linked.waitForFunction(() => document.querySelectorAll('[data-testid="step"]').length === 2, null, { timeout: 30000 });
    await hubSocket.close();
    await linked.waitForFunction(() => /Hub offline/.test(document.querySelector('[data-testid="hub-pill"]')?.textContent ?? ""), null, { timeout: 15000 });
    check("pill falls back to Hub offline when the hub goes away", true);
    await linked.close();

    // ---------------------------------------------------------------- real hub
    console.log(`real hub on port ${HUB_PORT}`);
    await startHub();
    const fresh = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, acceptDownloads: true });
    const live = await fresh.newPage();
    live.on("pageerror", (e) => problems.push(`pageerror: ${e.message}`));
    const liveDownloads = [];
    live.on("download", (d) => liveDownloads.push(d.suggestedFilename()));
    const pill = (pattern, timeout) =>
      live.waitForFunction((src) => new RegExp(src).test(document.querySelector('[data-testid="hub-pill"]')?.textContent ?? ""), pattern.source, { timeout });
    const liveSteps = () => live.evaluate(() => window.spokenParts.session.features.length);
    /** The hub's view of the tab, once it reflects what `ready` asks for. */
    const hubSees = async (ready, timeout = 3000) => {
      let status = null;
      for (const t0 = Date.now(); Date.now() - t0 < timeout; ) {
        status = await hub("GET", "/api/status");
        if (ready(status)) return status;
        await sleep(50);
      }
      return status;
    };

    await live.goto(URL, { waitUntil: "domcontentloaded" });
    await waitReady(live);
    await pill(/VoiceOS linked/, 20000);
    check("the bridge connects to the real hub: VoiceOS linked", true);
    let seen = await hubSees((s) => s.tabs === 1 && s.active !== null);
    check("the hub knows the tab and its empty part", seen.tabs === 1 && seen.active?.visible === true && seen.active.part?.steps?.length === 0 && seen.exportDir === EXPORTS, JSON.stringify(seen).slice(0, 300));

    let res = await hub("POST", "/api/exec", { source: "api", text: "start a plate, 96 by 64, 3 thick" });
    check(
      "POST /api/exec with text runs in the page and returns the results",
      res.ok === true && res.results?.length === 1 && res.results[0].ok === true && res.results[0].type === "create" && res.results[0].changed === true && res.state?.name === "plate-96x64x3" && res.state.steps.length === 1,
      JSON.stringify(res).slice(0, 300),
    );
    await stepCount(live, 1);
    check("and the part is on screen", /Plate/.test((await steps(live).first().textContent()) ?? "") && /API/i.test((await live.locator('[data-testid="command-result"] .tag').textContent()) ?? ""));
    seen = await hubSees((s) => s.active?.part?.steps?.length === 1);
    check("the hub hears about the new part without being asked", seen.active?.part?.steps?.length === 1 && seen.active.part.name === "plate-96x64x3", JSON.stringify(seen.active?.part).slice(0, 200));
    res = await hub("POST", "/api/exec", { source: "hook", text: "tell me a joke" });
    check("words that are not a command come back as one unknown result", res.ok === true && res.results?.length === 1 && res.results[0].type === "unknown" && res.results[0].ok === false, JSON.stringify(res).slice(0, 200));

    console.log("pointer mark");
    await settled(live);
    await pointAt(live, [-24, -16, 3], 900);
    seen = await hubSees((s) => s.active?.pointer?.kind === "face");
    check("the hub hears what the mouse points at", seen.active?.pointer?.kind === "face" && /top face/.test(seen.active.pointer.desc) && Math.abs(seen.active.pointer.point[0] + 24) < 0.01 && Math.abs(seen.active.pointer.point[1] + 16) < 0.01, JSON.stringify(seen.active?.pointer));
    const marked = await hub("POST", "/api/mark", { speechMs: 1400 });
    check("POST /api/mark reaches the tab", marked.ok === true && marked.tabs === 1, JSON.stringify(marked));
    // The person has stopped talking; while the agent thinks, the mouse wanders off and rests somewhere else.
    await sleep(200);
    await pointAt(live, [30, 18, 3], 1500);
    await live.mouse.move(40, 400, { steps: 4 });
    await sleep(700);
    res = await hub("POST", "/api/exec", { source: "agent", text: "hole here, M4", usePointerMark: true });
    const markedHole = await live.evaluate(() => window.spokenParts.session.features[1]?.at?.[0]?.p);
    check(
      "hole here lands where the mouse WAS at the mark, not where it went",
      res.ok === true && res.results?.[0]?.ok === true && JSON.stringify(markedHole) === "[-24,-16,3]",
      `${res.results?.[0]?.say} ${JSON.stringify(markedHole)}`,
    );
    await sleep(500);
    await shot(live, "09b-real-hub-mark.png");
    // That command changed the part, so the mark is spent: the next one reads the live pointer.
    await pointAt(live, [30, 18, 3], 900);
    res = await hub("POST", "/api/exec", { source: "agent", text: "hole here, M4", usePointerMark: true });
    const liveHole = await live.evaluate(() => window.spokenParts.session.features[2]?.at?.[0]?.p);
    check("a mark is dropped once the part changes", res.results?.[0]?.ok === true && JSON.stringify(liveHole) === "[30,18,3]", `${res.results?.[0]?.say} ${JSON.stringify(liveHole)}`);
    // No mark at all: a late tool call looks back over the last eight seconds.
    await pointAt(live, [-30, 20, 3], 1200);
    await live.mouse.move(40, 400, { steps: 4 });
    await sleep(1500);
    res = await hub("POST", "/api/exec", { source: "agent", commands: [{ type: "hole", spec: "M3", where: { at: "pointer" } }] });
    const lateHole = await live.evaluate(() => window.spokenParts.session.features[3]?.at?.[0]?.p);
    check("without a mark, an agent command looks back for where the mouse rested", res.results?.[0]?.ok === true && JSON.stringify(lateHole) === "[-30,20,3]", `${res.results?.[0]?.say} ${JSON.stringify(lateHole)}`);
    check("the part now has the three holes", (await liveSteps()) === 4);

    console.log("export through the hub");
    res = await hub("POST", "/api/exec", { source: "hook", text: "export the STL" });
    const stl = res.results?.[0]?.files?.[0];
    const stlPath = path.join(EXPORTS, "plate-96x64x3.stl");
    check(
      "an export lands in the export folder, with its path in the response",
      res.ok === true && res.results?.[0]?.ok === true && stl?.path === stlPath && fs.existsSync(stlPath) && fs.statSync(stlPath).size === stl.size && stl.size > 1000 && !("bytes" in stl),
      JSON.stringify(res.results?.[0]?.files),
    );
    await sleep(600);
    check("and is downloaded in the browser as well", liveDownloads.join() === "plate-96x64x3.stl", liveDownloads.join());
    res = await hub("POST", "/api/exec", { source: "agent", commands: [{ type: "export", formats: ["step", "dxf"] }] });
    const pair = res.results?.[0]?.files ?? [];
    await sleep(600);
    check(
      "two formats are two files on disk and one download",
      pair.length === 2 && pair.every((f) => f.path === path.join(EXPORTS, f.name) && fs.existsSync(f.path) && fs.statSync(f.path).size === f.size) && pair.map((f) => f.name).join() === "plate-96x64x3.step,plate-96x64x3.dxf" && liveDownloads.slice(1).join() === "plate-96x64x3.zip",
      `${JSON.stringify(pair)} ${liveDownloads.join()}`,
    );

    console.log("send destinations outside Agent Mode");
    res = await hub("POST", "/api/exec", { source: "hook", text: "Export the STL and send it to the build channel." });
    const sent = res.results?.[0];
    await sleep(300);
    const sentChips = await live.locator('[data-testid="command-result"] .chip').allTextContents();
    check(
      "a send the route cannot do is said plainly, with the file saved",
      sent?.ok === true && /^Saved plate-96x64x3.*\.stl to .+\. Sending it to the build channel needs VoiceOS Agent Mode\.$/.test(sent.say) && fs.existsSync(sent.files?.[0]?.path ?? ""),
      sent?.say,
    );
    check("and shows no success chip for the send", sentChips.includes("not sent") && !sentChips.some((c) => /to build channel/.test(c)), sentChips.join("|"));
    await shot(live, "09e-send-not-agent.png");

    console.log("sentences through the hub leave the bar clean");
    await input(live).focus();
    await live.keyboard.type("hol", { delay: 80 });
    await sleep(1700);
    res = await hub("POST", "/api/exec", { source: "hook", text: "top view" });
    await sleep(150);
    check("a sentence through the hub clears words left in the bar", res.results?.[0]?.ok === true && (await input(live).inputValue()) === "", `"${await input(live).inputValue()}"`);
    await dictate(live, "fillet the corners");
    await outcome(live, /radius/);
    res = await hub("POST", "/api/exec", { source: "hook", text: "iso view" });
    await dictate(live, "4");
    await live.keyboard.press("Enter");
    await outcome(live, /did not catch/);
    check("and a half sentence is not completed after another sentence ran", (await heard(live)) === "4", await heard(live));

    console.log("one sentence, two routes");
    await live.mouse.move(40, 400);
    let had = await liveSteps();
    res = await hub("POST", "/api/exec", { source: "hook", text: "Fillet the corners, 4." });
    check("the hook runs a sentence", res.results?.[0]?.ok === true && (await liveSteps()) === had + 1, res.results?.[0]?.say);
    // The hook answered late, so VoiceOS pastes the same sentence into the command bar.
    // The paste is the tidied transcript: other words, same meaning.
    await dictate(live, "fillet the corners four mil");
    await sleep(1400);
    check(
      "the pasted echo of a sentence the hook already ran is ignored",
      (await liveSteps()) === had + 1 && (await input(live).inputValue()) === "" && /Hook/i.test((await live.locator('[data-testid="command-result"] .tag').textContent()) ?? "") && (await live.locator('[data-testid="command-result"]').getAttribute("data-ok")) === "true",
      `${await liveSteps()} steps, field "${await input(live).inputValue()}"`,
    );
    // The other way round: the paste runs first, then the hook's request arrives.
    had = await liveSteps();
    await dictate(live, "Undo.");
    await live.waitForFunction((n) => window.spokenParts.session.features.length === n, had - 1, { timeout: 30000 });
    res = await hub("POST", "/api/exec", { source: "dictation", text: "undo" });
    check(
      "a hook request for a sentence the command bar already ran is answered, not run again",
      res.ok === true && res.results?.[0]?.ok === true && res.results[0].type === "undo" && (await liveSteps()) === had - 1,
      `${JSON.stringify(res.results?.[0])} ${await liveSteps()} steps`,
    );
    // Saying it again on purpose is a new sentence.
    await dictate(live, "undo");
    await live.waitForFunction((n) => window.spokenParts.session.features.length === n, had - 2, { timeout: 30000 }).catch(() => {});
    check("the same sentence said again on purpose still runs", (await liveSteps()) === had - 2, `${await liveSteps()} steps`);
    had = await liveSteps();
    res = await hub("POST", "/api/exec", { source: "hook", text: "redo" });
    await sleep(4400);
    await dictate(live, "redo");
    await live.waitForFunction((n) => window.spokenParts.session.features.length === n, had + 2, { timeout: 30000 }).catch(() => {});
    check("the same words a few seconds later are a new sentence, not an echo", res.results?.[0]?.ok === true && (await liveSteps()) === had + 2, `${await liveSteps()} steps`);

    console.log("hub restart");
    await stopHub();
    await pill(/Hub offline/, 20000);
    check("the pill goes offline when the hub stops", true);
    const typedOffline = await live.evaluate(() => window.spokenParts.exec({ source: "typed", text: "how big is it" }));
    check("the app keeps working while the hub is gone", typedOffline.results[0]?.ok === true);
    await sleep(400);
    await shot(live, "09c-real-hub-offline.png");
    await startHub();
    await pill(/VoiceOS linked/, 30000);
    check("and recovers by itself when the hub is back", true);
    seen = await hubSees((s) => s.tabs === 1 && s.active?.part?.steps?.length > 0, 5000);
    check("the new hub is told about the part straight away", seen.tabs === 1 && seen.active?.part?.steps?.length === (await liveSteps()), JSON.stringify(seen.active?.part?.steps?.length));
    res = await hub("POST", "/api/exec", { source: "intent", text: "how many holes" });
    check("commands flow again after the restart", res.ok === true && res.results?.[0]?.ok === true && /3 holes/.test(res.results[0].say), JSON.stringify(res.results?.[0]));
    await sleep(500);
    await shot(live, "09d-real-hub-linked.png");
    await fresh.close();
    await stopHub();

    console.log("safety nets");
    {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      // A saved part from another build: the second step has lost a field this build needs.
      await ctx.addInitScript(() => {
        if (sessionStorage.getItem("seeded")) return;
        sessionStorage.setItem("seeded", "1");
        localStorage.setItem(
          "spoken-parts:v1",
          JSON.stringify({
            version: 1,
            material: "aluminium",
            kit: "gobilda",
            features: [
              { id: "f1", kind: "plate", w: 96, d: 64, t: 3 },
              { id: "f2", kind: "fillet", r: 4 },
            ],
          }),
        );
      });
      const pg = await ctx.newPage();
      const errs = [];
      pg.on("pageerror", (e) => errs.push(e.message));
      await pg.goto(URL, { waitUntil: "domcontentloaded" });
      await waitReady(pg);
      await pg.waitForFunction(() => !document.querySelector('[data-testid="restoring"]'), null, { timeout: 60000 });
      await sleep(300);
      const after = await pg.evaluate(() => ({
        kinds: window.spokenParts.session.features.map((f) => f.kind).join(),
        shown: document.querySelectorAll('[data-testid="step"]').length,
        backup: !!localStorage.getItem("spoken-parts:v1:unreadable"),
        toast: [...document.querySelectorAll(".toast")].map((t) => t.textContent).join(" | "),
      }));
      check("a saved part with an unreadable step does not brick the page", errs.length === 0 && after.kinds === "plate" && after.shown === 1, `${JSON.stringify(after)} ${errs.join(" | ")}`);
      check("the unreadable state is kept aside and the person is told", after.backup && /could not be read/.test(after.toast), JSON.stringify(after));
      await pg.locator('[data-testid="command-input"]').focus();
      await pg.keyboard.type("hole in the centre, M5", { delay: 15 });
      await pg.keyboard.press("Enter");
      const holeSay = await outcome(pg, /hole/i, 30000).catch(() => "");
      check("commands work on the restored part", /hole/i.test(holeSay) && !/went wrong/i.test(holeSay), holeSay);

      // The panels crash: the boundary shows a way back and the part survives.
      await pg.evaluate(async () => {
        const store = await import("/src/app/store.ts");
        store.useApp.setState({ card: { id: 999, blocks: [null], pinned: true } });
      });
      const crashed = await pg.locator('[data-testid="crash"]').waitFor({ timeout: 5000 }).then(() => true, () => false);
      check("a render error shows a way back instead of a blank page", crashed);
      await pg.evaluate(async () => {
        const store = await import("/src/app/store.ts");
        store.useApp.setState({ card: null });
      });
      await pg.getByRole("button", { name: "Show the part again" }).click().catch(() => {});
      await pg.locator('[data-testid="step"]').first().waitFor({ timeout: 10000 }).catch(() => {});
      check("and the part comes back", (await pg.locator('[data-testid="step"]').count()) === 2 && !(await pg.locator('[data-testid="crash"]').count()), String(await pg.locator('[data-testid="step"]').count()));
      await shot(pg, "11-recovered.png");

      // A kernel call that never answers trips its time limit, fails in words, and gets a fresh worker.
      const limit = await pg.evaluate(async () => {
        const { createWorkerKernel, KERNEL_TIMEOUT } = await import("/src/kernel/client.ts");
        const src = "onmessage = (e) => { if (e.data.method === 'init') postMessage({ id: e.data.id, result: true }); };";
        const url = URL.createObjectURL(new Blob([src], { type: "text/javascript" }));
        let spawned = 0;
        let restarts = 0;
        const k = createWorkerKernel({ limits: { build: 300 }, spawn: () => (spawned++, new Worker(url)), onRestart: () => restarts++ });
        await k.ready;
        const t0 = performance.now();
        const said = await k.build([]).then(() => "answered", (e) => e.message);
        const ms = performance.now() - t0;
        const again = await k.build([]).then(() => "answered", (e) => e.message);
        return { said, ms, again, spawned, restarts, plain: said === KERNEL_TIMEOUT };
      });
      check("a kernel call past its time limit fails with a plain sentence", limit.plain && limit.ms < 2000 && /took too long/.test(limit.again), JSON.stringify(limit));
      check("and the worker is replaced", limit.spawned === 3 && limit.restarts === 2, JSON.stringify(limit));
      await ctx.close();
    }

    console.log("kernel that cannot load");
    const broken = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const brokenPage = await broken.newPage();
    await brokenPage.route(/\.wasm(\?.*)?$/, (route) => route.abort());
    await brokenPage.goto(URL, { waitUntil: "domcontentloaded" });
    const failed = await brokenPage
      .waitForSelector('.empty-status[data-state="failed"]', { timeout: 45000 })
      .then(() => true, () => false);
    check("a kernel that cannot load is reported, not left spinning", failed);
    if (failed) {
      await brokenPage.locator('[data-testid="command-input"]').focus();
      await brokenPage.keyboard.type("start a plate, 96 by 64, 3 thick", { delay: 20 });
      await brokenPage.keyboard.press("Enter");
      const told = await brokenPage
        .waitForFunction(() => document.querySelector('[data-testid="command-result"]')?.getAttribute("data-ok") === "false", null, { timeout: 15000 })
        .then(() => true, () => false);
      check("commands answer with a failure when the kernel is down", told);
      await sleep(300);
      await shot(brokenPage, "10-kernel-failed.png");
    }
    await broken.close();

    check("no page errors", problems.length === 0, problems.join(" || "));
  } finally {
    await browser.close();
    await stopHub();
    if (vite) await vite.close();
  }

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    for (const f of failures) console.log(`  - ${f}`);
    process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
