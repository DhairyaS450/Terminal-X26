// A VoiceOS simulator: the closest stand-in for the real app that can run here.
//
//   this script (as VoiceOS) --stdio MCP--> voiceos/integration/server.ts (VoiceOS's bun)
//                                --HTTP--> node server/hub.mjs --port 4632 (the built dist/)
//                                --WebSocket--> the real app in headless Chrome, 1440x900
//
// It speaks the way VoiceOS does: the real mouse rests on a projected 3D point
// or clicks edges, the sentence takes as long as speech would, then it arrives
// as a transcript like speech-to-text writes it, through one of three routes:
//
//   dictation  VoiceOS Dictation on Windows: the dictation hook is not called
//              (no bundle id, see voiceos.mjs matchesAppFilter), so the words
//              land in the focused command bar.
//   hook       Agent Mode, Fast commands on: the transcript hook (500 ms, hard,
//              fail-open), then a fast intent, then the agent.
//   tools      Agent Mode, Fast commands off: the hook only marks the pointer;
//              a fast intent or the agent's tool call does the work, late.
//
// The agent is scripted (the calls a capable model makes) unless --agent is
// given: then a final phase asks the Claude Code CLI, at most 12 calls.
//
//   npm run build && npm run sim          (or: node tests/sim/voiceos-sim.mjs [--agent] [--only=name,...])
//
// Writes tests/out/sim/report.md, report.json and one screenshot per demo step.
// Exit code 0 only when every required check passed.

import { spawnSync } from "node:child_process";
import { createServer, request as httpRequest } from "node:http";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { validateGlance } from "../../voiceos/validate.mjs";
import { BUN, EXPORTS, FOLDER, OUT, PORT, PROXY_PORT, ROOT, holesAt, hubStatus, listenerPid, near, pageKit, parseDxf, parseStl, pct, short, sleep, startHub, startServer, through, throughHoles, waitFor } from "./lib.mjs";
import { asTranscript, speechMsFor, variants } from "./speech.mjs";
import { APPS, CLAUDE, VoiceOS, claudeTurn, scriptedAgent } from "./voiceos.mjs";

const argv = process.argv.slice(2);
const AGENT = argv.includes("--agent");
const ONLY = (argv.find((a) => a.startsWith("--only="))?.slice(7) ?? "").split(",").filter(Boolean);
const AGENT_MODEL = process.env.SIM_AGENT_MODEL || "opus";
const AGENT_CAP = 12;
const want = (name) => !ONLY.length || ONLY.includes(name);
const URL = `http://127.0.0.1:${PORT}/`;

// ------------------------------------------------------------------ recording

const rows = [];
const latency = { dictation: [], hook: [], tools: [], "hook call": [], agent: [] };
let current = { scenario: "setup", route: "-" };

function check(name, ok, why = "", info = "", { required = true, ms } = {}) {
  rows.push({ ...current, name, ok: !!ok, why: ok ? "" : why, info, required, ms });
  const tag = ok ? "PASS" : required ? "FAIL" : "WARN";
  console.log(`${tag} [${current.scenario}/${current.route}] ${name}${ok ? (info ? `  (${info})` : "") : `: ${why}`}`);
  return !!ok;
}
const log = (line) => console.log(line);

// ------------------------------------------------------------------ world

let browser;
let context;
let kit;
let hub;
let vos;
let manifest;
const servers = {};
let spawnedHub = false;

const sig = (p) => JSON.stringify([p.n, p.volume.toFixed(2), p.size?.map((v) => v.toFixed(2)), p.features]);
const grams = (p, density = 2.7) => (p.volume / 1000) * density;
const gramsIn = (say) => {
  const m = /([\d.,]+)\s*(kg|g|grams?)\b/i.exec(say ?? "");
  if (!m) return NaN;
  const v = Number(m[1].replace(/,/g, ""));
  return /kg/i.test(m[2]) ? v * 1000 : v;
};

async function openApp() {
  const page = await context.newPage();
  page.on("pageerror", (e) => pageErrors.push(String(e)));
  page.on("console", (m) => {
    if (m.type() === "error" && !/WebSocket|ERR_CONNECTION_REFUSED|Failed to load resource/.test(m.text())) pageErrors.push(`console: ${m.text()}`);
  });
  const k = pageKit(page);
  await k.boot(URL);
  return k;
}
const pageErrors = [];

async function waitTab(ms = 30000) {
  return waitFor(ms, async () => {
    const s = await hubStatus();
    return s.active ? s : null;
  });
}

/** Setup moves that are not under test: views for clicking, clearing the part. */
async function setup(name, args) {
  const r = await vos.callTool(servers.fast, name, args);
  await kit.settled();
  return r;
}
async function startOver() {
  await setup("history", { action: "start_over" });
  await waitFor(10000, async () => ((await kit.part()).n === 0 ? true : null));
  await kit.clearSelection();
}

// ------------------------------------------------------------------ mouse

/** Click edges that pass `pred` with the real mouse, turning the view where one is hidden. */
async function clickEdges(pred, count) {
  await kit.clearSelection();
  const edges = await kit.page.evaluate(() => window.spokenParts.session.geometry.edges.map((e, i) => ({ i, type: e.type, dir: e.dir, mid: e.mid, len: e.len })));
  const want = edges.filter(pred).map((e) => e.i);
  const done = new Set();
  for (const v of ["iso", "front", "back", "left", "right", "top"]) {
    if (done.size >= count) break;
    await setup("set_view", { view: v });
    await sleep(200);
    await kit.settled();
    for (const i of want) {
      if (done.size >= count || done.has(i)) continue;
      const e = edges[i];
      for (const t of [0.5, 0.35, 0.65]) {
        const pt = e.type === "line" ? e.mid.map((m, k) => m + e.dir[k] * e.len * (t - 0.5)) : e.mid;
        const s = await kit.project(pt);
        if (!s.visible) continue;
        const pick = await kit.pickAt(s.x, s.y);
        if (pick?.pick.kind !== "edge" || pick.pick.edge !== i) continue;
        await kit.page.mouse.move(kit.stage.x + s.x - 10, kit.stage.y + s.y - 6);
        await kit.page.mouse.move(kit.stage.x + s.x, kit.stage.y + s.y, { steps: 3 });
        await kit.page.mouse.click(kit.stage.x + s.x, kit.stage.y + s.y);
        await sleep(150);
        done.add(i);
        break;
      }
    }
  }
  await setup("set_view", { view: "iso" });
  return kit.selection();
}

const topPerimeter = (half, z) => (e) => e.type === "line" && Math.abs(e.dir[2]) < 0.01 && near(e.mid[2], z, 0.01) && (near(Math.abs(e.mid[0]), half[0], 0.01) || near(Math.abs(e.mid[1]), half[1], 0.01));
const cornerEdges = (half) => (e) => e.type === "line" && Math.abs(e.dir[2]) > 0.99 && near(Math.abs(e.mid[0]), half[0], 0.5) && near(Math.abs(e.mid[1]), half[1], 0.5);

// ------------------------------------------------------------------ speaking

/**
 * Say one sentence on a route. The mouse is placed first (pointAt / clickEdges),
 * the sentence takes as long as speech (with an optional drift of the mouse off
 * the part before it ends), then it is delivered the way VoiceOS would.
 */
async function say(route, step, variant = 0) {
  const fams = step.families ?? [];
  const forms = fams.length ? variants(step.text, fams) : [asTranscript(step.text)];
  const text = step.exact ? step.text : forms[variant % forms.length];
  if (step.before) await step.before();
  if (step.point) await kit.pointAt(step.point);
  if (step.edges) {
    const sel = await clickEdges(step.edges.pred, step.edges.count);
    check(`${step.edges.count} edges clicked for "${step.text}"`, sel.edges.length === step.edges.count, short(sel));
  }
  const speechMs = speechMsFor(text);
  const pointing = !!(step.point || step.edges);
  if (pointing && step.drift) {
    await sleep(Math.max(0, speechMs - step.drift));
    await kit.moveAway();
    await sleep(step.drift);
  } else await sleep(pointing ? Math.min(speechMs, 1500) : 120);

  const before = await kit.part();
  const t0 = Date.now();
  let turn = null;
  if (route === "dictation") {
    // Windows: VoiceOS sends no bundle id, the dictation hook's app filter fails, the text is pasted.
    const d = await vos.dictationHook(servers.fast, text, { target: APPS.chromeWin });
    turn = { stage: d.called ? "dictation hook" : "paste", text };
    await kit.page.locator('[data-testid="command-input"]').focus();
    await kit.page.keyboard.insertText(d.pasted ?? text);
  } else {
    const server = route === "hook" ? servers.fast : servers.agent;
    turn = await vos.agentTurn(server, text, {
      front: step.front ?? APPS.chromeWin,
      speechMs,
      agent: scriptedAgent(vos, step.agent),
      othersMs: step.othersMs ?? 0,
    });
    if (turn.hook?.called) latency["hook call"].push(turn.hook.ms);
  }
  const res = await settle(route, step, before, t0, turn);
  return { text, turn, before, ...res };
}

/** Wait for what the sentence should do, and time it from the end of speech. */
async function settle(route, step, before, t0, turn) {
  const kind = step.expect ?? "change";
  let after = before;
  let ms = NaN;
  let reply = turn?.responseText ?? "";
  if (kind === "change") {
    after = (await waitFor(25000, async () => {
      const p = await kit.part();
      return sig(p) !== sig(before) && p.ok !== undefined ? p : null;
    }, 40)) ?? (await kit.part());
    // Let a queued second run (a double) show up before judging.
    await sleep(route === "dictation" ? 500 : 250);
    after = await kit.part();
    const marks = await kit.marks();
    ms = marks.geomAt >= t0 ? marks.geomAt - t0 : NaN;
    if (route === "dictation") {
      await waitFor(3000, async () => ((await kit.marks()).sayAt >= t0 ? true : null), 40);
      reply = await kit.outcomeSay();
    }
  } else if (kind === "none") {
    await sleep(1500);
    after = await kit.part();
    ms = 0;
  } else {
    // A view, a question, an export: the answer is the reply.
    if (route === "dictation") {
      const got = await waitFor(25000, async () => {
        const m = await kit.marks();
        return m.sayAt >= t0 && m.say ? m : null;
      }, 40);
      ms = got ? got.sayAt - t0 : NaN;
      reply = await kit.outcomeSay();
    } else {
      ms = Date.now() - t0;
    }
    await sleep(250);
    after = await kit.part();
  }
  await kit.settled();
  if (Number.isFinite(ms) && kind !== "none") latency[route].push(ms);
  return { after, ms, reply };
}

/** Say a step and check it: the geometry, the reply and the card. */
async function run(route, step, variant = 0) {
  const r = await say(route, step, variant);
  const label = `"${r.text}"`;
  const via = r.turn?.stage ?? "?";
  if (step.wantStage && route !== "dictation") check(`${label} goes by ${step.wantStage[route] ?? step.wantStage.any}`, !step.wantStage[route] || r.turn.stage === step.wantStage[route], `went by ${r.turn.stage}${r.turn.intentRejected ? ` (intent ${r.turn.intentRejected.name} rejected: ${r.turn.intentRejected.errors})` : ""}`, "", { required: false });
  let ok = true;
  let why = "";
  try {
    const card = r.turn?.blocks ? JSON.stringify(r.turn.blocks) : "";
    const out = await step.check({ route, ...r, reply: card ? `${r.reply} ${card}` : r.reply });
    ok = out === true || (Array.isArray(out) ? out[0] : !!out);
    why = Array.isArray(out) ? out[1] ?? "" : "";
  } catch (err) {
    ok = false;
    why = err?.stack ?? String(err);
  }
  const calls = (r.turn?.calls ?? []).map((c) => `${c.tool}${c.isError ? "!" : ""}`).join(",");
  check(label, ok, `${why}; via ${via}${calls ? ` [${calls}]` : ""}; reply "${short(r.reply, 160)}"`, `${via}${calls ? ` [${calls}]` : ""}, ${Number.isFinite(r.ms) ? `${r.ms.toFixed(0)} ms` : "-"}: "${short(r.reply, 120)}"`, { ms: r.ms });
  // Every card the notch would show must pass the glance rules.
  if (r.turn?.blocks) check(`${label} card is valid`, r.turn.glance?.ok, short(r.turn.glance?.errors));
  if (r.turn?.stage === "hook") check(`${label} handled hook has a card`, Array.isArray(r.turn.blocks) && r.turn.blocks.length > 0, "no view.blocks");
  const failedCall = (r.turn?.calls ?? []).find((c) => c.isError && !c.declined && !step.allowError);
  if (failedCall) check(`${label} tool calls succeed`, false, `${failedCall.tool} ${short(failedCall.args)} -> ${short(failedCall.text)}`);
  if (/\b(OCC|Standard_|BRep|StdFail|undefined|NaN|\[object)/.test(r.reply)) check(`${label} reply has no raw kernel text`, false, r.reply);
  return { ...r, ok };
}

// ------------------------------------------------------------------ checks

const grew = (axis, by) => ({ before, after }) => [near(after.size[axis] - before.size[axis], by, 1e-3) && after.ok, `size ${before.size?.[axis]} -> ${after.size?.[axis]}; ${short(after.errors)}`];
const oneMore = (kind) => ({ before, after }) => [after.n === before.n + 1 && after.kinds[after.n - 1] === kind && after.ok, `steps ${before.kinds} -> ${after.kinds}; ${short(after.errors)}`];
const holeAt = (x, y, r0, r1) => ({ before, after }) => {
  const h = holesAt(after, after.max[2]).filter((c) => near(c.x, x, 1.2) && near(c.y, y, 1.2));
  return [after.n === before.n + 1 && after.ok && h.length === 1 && h[0].r > r0 && h[0].r < r1 && through(after, h[0].x, h[0].y, 0.05), `holes near (${x}, ${y}): ${short(h)}; steps ${after.kinds}; ${short(after.errors)}`];
};
const replies = (re) => ({ reply }) => [re.test(reply ?? ""), `reply "${reply}"`];
const unchanged = ({ before, after }) => [sig(before) === sig(after), `part changed: ${before.kinds} -> ${after.kinds}`];
const cameraBelow = async () => {
  await sleep(500);
  await kit.settled();
  const c = await kit.camera();
  const d = c.position.map((v, i) => v - c.target[i]);
  const len = Math.hypot(...d);
  // Turned over: the camera looks at the part from underneath.
  return [d[2] / len < -0.3, `camera direction ${d.map((v) => (v / len).toFixed(2))}`];
};
const cameraFrom = (axis, sign) => async () => {
  await sleep(500);
  await kit.settled();
  const c = await kit.camera();
  const d = c.position.map((v, i) => v - c.target[i]);
  const len = Math.hypot(...d);
  return [sign * d[axis] / len > 0.9, `camera direction ${d.map((v) => (v / len).toFixed(2))}`];
};

function exportFiles(since, formats) {
  const files = readdirSync(EXPORTS)
    .map((f) => ({ f, path: join(EXPORTS, f), mtime: statSync(join(EXPORTS, f)).mtimeMs }))
    .filter((x) => x.mtime >= since - 50);
  return formats.map((fmt) => files.find((x) => x.f.toLowerCase().endsWith(`.${fmt}`)) ?? null);
}

/** An Agent Mode export with a destination: the files exist, parse, and the result says where to send them. */
function sentExport(formats) {
  return async ({ turn, after }) => {
    const call = turn.calls.find((c) => c.tool === "export_part");
    if (!call) return [false, `no export_part call (stage ${turn.stage})`];
    if (call.declined) return [false, "declined"];
    const files = call.json?.files ?? [];
    const problems = [];
    for (const fmt of formats) {
      const f = files.find((x) => x.format === fmt);
      if (!f || !existsSync(f.path)) {
        problems.push(`${fmt} missing`);
        continue;
      }
      if (fmt === "stl" && parseStl(readFileSync(f.path)).triangles < 100) problems.push("stl too small");
      if (fmt === "dxf") {
        const d = parseDxf(readFileSync(f.path, "utf8"));
        if (!near(d.size[0], after.size[0], 0.1) || !near(d.size[1], after.size[1], 0.1)) problems.push(`dxf size ${d.size}`);
        const holes = throughHoles(after).length;
        if (d.circles.length !== holes) problems.push(`dxf ${d.circles.length} circles, part has ${holes} through holes`);
      }
    }
    if (!/build channel/.test(call.json?.destination ?? "")) problems.push(`destination ${call.json?.destination}`);
    if (!/Now send them to/.test(call.json?.next_step ?? "")) problems.push("no next_step");
    if (!call.glance?.ok) problems.push(`card ${short(call.glance?.errors)}`);
    const conf = vos.confirmations[vos.confirmations.length - 1];
    if (!conf || conf.tool !== "export_part" || !conf.card.some((f) => f.key === "formats" && String(f.value).length)) problems.push(`confirmation card ${short(conf)}`);
    return [problems.length === 0, problems.join("; ")];
  };
}

// ------------------------------------------------------------------ scripts

const PLATE = { text: "start a plate 96 by 64, 3 thick", families: ["by", "commas"], wantStage: { hook: "hook", tools: "intent" }, agent: [["create_part", { shape: "plate", length: 96, width: 64, thickness: 3 }]], check: ({ after }) => [after.ok && after.n === 1 && near(after.size[0], 96, 1e-3) && near(after.size[1], 64, 1e-3) && near(after.size[2], 3, 1e-3) && near(after.volume, 96 * 64 * 3, 1), short(after.size)] };

/** The README's 75-second demo, line by line. */
function demoScript() {
  return [
    { text: "start the clock", expect: "reply", agent: [["run_cad_command", { command: "start the clock" }]], check: async () => {
      const phase = await kit.page.evaluate(() => document.querySelector('[data-testid="race-hud"]')?.getAttribute("data-phase"));
      return [phase === "running" || phase === "ready", `clock phase ${phase}`];
    } },
    PLATE,
    { text: "hole here, M4", families: ["screw"], point: [-24, -16, 3], drift: 500, wantStage: { hook: "hook", tools: "intent" }, agent: [["add_hole", { screw_size: "M4", where: "pointer" }]], check: holeAt(-24, -16, 2.1, 2.5) },
    { text: "pattern it 2 by 2, 48 by 32", agent: [["pattern_feature", { count_x: 2, count_y: 2, spacing_x: 48, spacing_y: 32 }]], check: ({ after }) => [after.ok && [[-24, -16], [24, -16], [-24, 16], [24, 16]].every(([x, y]) => through(after, x, y)), short(holesAt(after, 3))] },
    { text: "fillet the corners, 4", wantStage: { hook: "hook", tools: "intent" }, agent: [["round_edges", { kind: "fillet", size: 4, edges: "vertical" }]], check: ({ before, after }) => [after.ok && near(before.volume - after.volume, 4 * (16 - 4 * Math.PI) * 3, 0.5) && after.counts[after.n - 1] === 4, `lost ${(before.volume - after.volume).toFixed(2)}; ${short(after.errors)}`] },
    { text: "slot in the centre, 20 by 6", agent: [["add_cutout", { kind: "slot", length: 20, width: 6, where: "center" }]], check: ({ before, after }) => [after.ok && after.kinds[after.n - 1] === "slot" && near(before.volume - after.volume, (14 * 6 + Math.PI * 9) * 3, 1), `lost ${(before.volume - after.volume).toFixed(2)}`] },
    { text: "chamfer the top edges, half a mil", agent: [["round_edges", { kind: "chamfer", size: 0.5, edges: "top" }]], check: ({ before, after }) => [after.ok && after.kinds[after.n - 1] === "chamfer" && after.volume < before.volume, `${after.kinds}; ${short(after.errors)}`] },
    { text: "how much does it weigh in aluminium", expect: "reply", wantStage: { hook: "hook", tools: "intent" }, agent: [["inspect_part", { question: "mass", material: "aluminium" }]], check: ({ after, reply }) => [near(gramsIn(reply), grams(after), Math.max(0.15, grams(after) * 0.01)), `"${reply}" vs ${grams(after).toFixed(1)} g`] },
    { text: "what is the smallest wall", expect: "reply", wantStage: { hook: "hook", tools: "intent" }, agent: [["inspect_part", { question: "wall" }]], check: replies(/millimet|mm\b/i) },
    { text: "export the STL and send it to the build channel", expect: "reply", agentMode: true, wantStage: { hook: "agent", tools: "agent" }, agent: [["export_part", { formats: "stl", destination: "the build channel" }]], check: sentExport(["stl"]) },
    { text: "stop the clock", expect: "reply", agent: [["run_cad_command", { command: "stop the clock" }]], check: async () => {
      const phase = await kit.page.evaluate(() => document.querySelector('[data-testid="race-hud"]')?.getAttribute("data-phase"));
      return [phase !== "running", `clock phase ${phase}`];
    } },
  ];
}

/** Spec features 1 to 8, sentence by sentence, on the 96 x 64 x 3 plate (and an L-bracket). */
function specScript() {
  const top = 3;
  let snap = null;
  return [
    { ...PLATE, label: "spec 1 plate" },
    { text: "extrude this 20", families: ["units"], point: [-30, 10, top], wantStage: { hook: "hook", tools: "intent" }, agent: [["extrude_face", { distance: 20, face: "pointer" }]], check: grew(2, 20) },
    { text: "undo", wantStage: { hook: "hook", tools: "intent" }, agent: [["history", { action: "undo" }]], check: ({ after }) => [after.n === 1 && near(after.size[2], 3, 1e-3), short(after.kinds)] },
    { text: "hole here, M4", families: ["screw", "commas"], point: [-30, -20, top], drift: 400, wantStage: { hook: "hook", tools: "intent" }, agent: [["add_hole", { screw_size: "M4", where: "pointer" }]], check: holeAt(-30, -20, 2.1, 2.5) },
    { text: "pattern that hole 4 by 3 at 8 mil spacing", families: ["units"], wantStage: { hook: "hook", tools: "intent" }, agent: [["pattern_feature", { count_x: 4, count_y: 3, spacing_x: 8, feature: "hole" }]], check: ({ after }) => {
      const want = [];
      for (let i = 0; i < 4; i++) for (let j = 0; j < 3; j++) want.push([-30 + 8 * i, -20 + 8 * j]);
      return [after.ok && throughHoles(after).length === 12 && want.every(([x, y]) => through(after, x, y)) && after.counts[after.n - 1] === 12, `${throughHoles(after).length} through holes; count ${after.counts[after.n - 1]}`];
    } },
    { text: "fillet these, 2 mil", families: ["units"], edges: { pred: topPerimeter([48, 32], top), count: 3 }, wantStage: { hook: "hook", tools: "intent" }, agent: [["round_edges", { kind: "fillet", size: 2, edges: "pointer", these: true }]], check: ({ before, after }) => [after.ok && after.kinds[after.n - 1] === "fillet" && after.counts[after.n - 1] === 3 && after.volume < before.volume, `count ${after.counts[after.n - 1]}; ${short(after.errors)}`] },
    { text: "top view", expect: "view", wantStage: { hook: "hook", tools: "intent" }, agent: [["set_view", { view: "top" }]], check: cameraFrom(2, 1) },
    { text: "flip it over", expect: "view", wantStage: { hook: "hook", tools: "intent" }, agent: [["set_view", { view: "flip" }]], check: cameraBelow },
    { text: "isolate the bracket", expect: "view", agent: [["set_view", { view: "fit" }]], check: async ({ after, before }) => [sig(after) === sig(before), "part changed"] },
    { text: "section through the middle", expect: "view", wantStage: { hook: "hook", tools: "intent" }, agent: [["set_view", { section: "on" }]], check: async () => [await waitFor(3000, async () => ((await kit.section()) ? true : null)), "section not on"] },
    { text: "section off", expect: "view", agent: [["set_view", { section: "off" }]], check: async () => [await waitFor(3000, async () => (!(await kit.section()) ? true : null)), "section still on"] },
    { text: "iso view", expect: "view", agent: [["set_view", { view: "iso" }]], check: () => true },
    { text: "make it 10 longer", families: ["units"], wantStage: { hook: "hook", tools: "intent" }, agent: [["edit_feature", { action: "resize", dimension: "length", delta: 10 }]], check: grew(0, 10) },
    { text: "change the thickness to 5", wantStage: { hook: "hook", tools: "intent" }, agent: [["edit_feature", { action: "resize", dimension: "thickness", value: 5 }]], check: ({ after }) => [after.ok && near(after.size[2], 5, 1e-3) && throughHoles(after).length === 12, `z ${after.size[2]}, ${throughHoles(after).length} through holes; ${short(after.errors)}`] },
    { text: "change step three to 25", agent: [["edit_feature", { action: "change", step: 3, value: 25 }]], allowError: true, expect: "reply", check: ({ before, after, reply }) => {
      // Step three is the pattern: 25 is a spacing there, or the app says which number it means.
      const changed = JSON.stringify(before.features[2]) !== JSON.stringify(after.features[2]);
      return [(changed && after.ok && after.n === before.n) || (!changed && /\?|which|say|step 3|step three/i.test(reply)), `step 3 ${short(before.features[2])} -> ${short(after.features[2])}; "${reply}"`];
    } },
    { text: "undo", agent: [["history", { action: "undo" }]], before: async () => {
      snap = await kit.part();
    }, check: ({ after }) => [after.ok && after.n === snap.n, short(after.kinds)] },
    { text: "redo", wantStage: { hook: "hook", tools: "intent" }, agent: [["history", { action: "redo" }]], check: ({ after }) => [after.ok && sig(after) === sig(snap), "redo did not restore"] },
    { text: "go back to before the fillet", agent: [["history", { action: "go_before", kind: "fillet" }]], check: ({ after }) => [after.ok && !after.kinds.includes("fillet") && after.kinds.join() === "plate,hole,pattern", short(after.kinds)] },
    { text: "redo", agent: [["history", { action: "redo" }]], check: ({ after }) => [after.ok && after.kinds.includes("fillet"), short(after.kinds)] },
    { text: "how much does it weigh in aluminium", expect: "reply", agent: [["inspect_part", { question: "mass", material: "aluminium" }]], check: ({ after, reply }) => [near(gramsIn(reply), grams(after), Math.max(0.15, grams(after) * 0.01)), `"${reply}" vs ${grams(after).toFixed(1)} g`] },
    { text: "will it fit a 200 mm print bed", expect: "reply", agent: [["inspect_part", { question: "fit", bed_x: 200, bed_y: 200 }]], check: replies(/fit|yes|room|spare/i) },
    { text: "what is the smallest wall", expect: "reply", agent: [["inspect_part", { question: "wall" }]], check: replies(/millimet|mm\b/i) },
    { text: "export the STL and the DXF and send them to the build channel", expect: "reply", agentMode: true, agent: [["export_part", { formats: "stl, dxf", destination: "the build channel" }]], check: sentExport(["stl", "dxf"]) },
    { text: "make me an L-bracket with four M4 holes", families: ["screw"], agent: [["create_part", { shape: "l_bracket", hole_count: 4, screw_size: "M4" }]], check: ({ after }) => {
      const holes = after.features.filter((f) => f.kind === "hole");
      const count = after.counts.reduce((a, c, i) => a + (after.features[i].kind === "hole" || after.features[i].kind === "pattern" ? (c ?? 1) : 0), 0);
      return [after.ok && /bracket/i.test(JSON.stringify(after.features[0])) && (holes.length === 4 || count === 4) && after.circles.some((c) => near(c.r, 2.25, 0.3)), `kinds ${after.kinds}, counts ${after.counts}; ${short(after.features[0])}`];
    } },
    { text: "set the kit to goBILDA", expect: "reply", agent: [["run_cad_command", { command: "set the kit to goBILDA" }]], check: replies(/gobilda/i) },
    { text: "add the kit hole pattern to this face", pointFace: "largest", wantStage: { hook: "hook", tools: "intent" }, agent: [["add_kit_holes", { what: "grid", face: "pointer" }]], before: async () => {
      // The upright leg's outer face: the largest flat face that is not the base.
      const c = await kit.page.evaluate(() => {
        const g = window.spokenParts.session.geometry;
        const flat = g.faces.map((f, i) => ({ i, f })).filter(({ f }) => f.type === "plane");
        flat.sort((a, b) => (b.f.area ?? 0) - (a.f.area ?? 0));
        const cam = window.spokenParts.viewport.debug.camera().position;
        const facing = ({ f }) => f.n.reduce((a, v, k) => a + v * (cam[k] - f.c[k]), 0) > 0;
        const up = flat.find((x) => Math.abs(x.f.n[2]) < 0.1 && facing(x)) ?? flat[0];
        return { center: up.f.c, normal: up.f.n, area: up.f.area };
      });
      kitFace = c;
      await kit.pointAt(c.center);
    }, check: ({ before, after }) => [after.ok && after.kinds[after.n - 1] === "grid" && after.circles.length > before.circles.length + 4, `kinds ${after.kinds}; circles ${before.circles.length} -> ${after.circles.length}; face ${short(kitFace)}; ${short(after.errors)}`] },
  ];
}
let kitFace = null;

/** The judge's turn: ten points on a fresh plate, a hole or a slot at each. */
function judgeScript(seed) {
  let s = seed;
  const rnd = () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648);
  const cells = [];
  // Slots run along X and are 20 long: columns 24 apart keep two neighbours from touching.
  for (const x of [-46, -23, 0, 23, 46]) for (const y of [-27, -9, 9, 27]) cells.push([x, y]);
  for (let i = cells.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [cells[i], cells[j]] = [cells[j], cells[i]];
  }
  const z = 4;
  const steps = [{ text: "start a plate 120 by 80, 4 thick", agent: [["create_part", { shape: "plate", length: 120, width: 80, thickness: 4 }]], check: ({ after }) => [after.ok && near(after.size[0], 120, 1e-3), short(after.size)] }];
  cells.slice(0, 10).forEach(([cx, cy], k) => {
    const x = cx + Math.round((rnd() - 0.5) * 2);
    const y = cy + Math.round((rnd() - 0.5) * 4);
    if (k % 2 === 0) steps.push({ text: "add a hole here", point: [x, y, z], agent: [["add_hole", { where: "pointer" }]], check: ({ before, after }) => {
      const h = holesAt(after, z).filter((c) => near(c.x, x, 1.5) && near(c.y, y, 1.5));
      return [after.ok && after.n === before.n + 1 && h.length === 1 && through(after, h[0].x, h[0].y, 0.05), `at (${x}, ${y}): ${short(h)}; ${short(after.errors)}`];
    } });
    else steps.push({ text: "slot here 20 long 5 wide", point: [x, y, z], agent: [["add_cutout", { kind: "slot", length: 20, width: 5, where: "pointer" }]], check: ({ before, after }) => {
      const want = (15 * 5 + Math.PI * 6.25) * z;
      const f = after.features[after.n - 1];
      return [after.ok && after.kinds[after.n - 1] === "slot" && near(before.volume - after.volume, want, 2) && near(f.x ?? f.at?.[0] ?? x, x, 1.5) && near(f.y ?? f.at?.[1] ?? y, y, 1.5), `at (${x}, ${y}): lost ${(before.volume - after.volume).toFixed(1)} want ${want.toFixed(1)}; ${short(f)}`];
    } });
  });
  return steps;
}

// ------------------------------------------------------------------ scenarios

async function scenario(name, route, fn) {
  if (!want(name)) return;
  current = { scenario: name, route };
  try {
    await fn();
  } catch (err) {
    check("scenario ran to the end", false, err?.stack ?? String(err));
  }
}

async function demo(route) {
  await startOver();
  const steps = demoScript();
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    // The send line is always said in Agent Mode, as the README's demo says.
    const r = await run(step.agentMode && route === "dictation" ? "hook" : route, step, i);
    await kit.shot(join(OUT, `demo-${route}-${String(i).padStart(2, "0")}.png`));
    if (!r.ok && step === steps[1]) return;
  }
}

async function spec(route) {
  await startOver();
  for (const [i, step] of specScript().entries()) {
    if (step.agentMode && route === "dictation") {
      // Dictated, the send cannot happen: it saves locally and says the send needs Agent Mode (D7).
      await run("dictation", { ...step, expect: "reply", check: async ({ reply }) => {
        const chips = await kit.page.evaluate(() => [...document.querySelectorAll('[data-testid="command-result"] [class*="chip"]')].map((c) => `${c.className}|${c.textContent}`));
        return [/Saved/.test(reply) && /needs VoiceOS Agent Mode/.test(reply) && !chips.some((c) => /build channel/i.test(c) && !/not|strike/i.test(c)), `"${reply}" chips ${short(chips)}`];
      } }, i);
      continue;
    }
    await run(step.agentMode && route === "dictation" ? "hook" : route, step, i);
  }
}

async function judge(route) {
  await startOver();
  for (const [i, step] of judgeScript(route === "hook" ? 7 : route === "tools" ? 11 : 23).entries()) await run(route, step, i);
  await kit.shot(join(OUT, `judge-${route}.png`));
}

/** Variants of the transcript text: every way STT may write these must do the same thing. */
async function variantSweep() {
  await startOver();
  await run("hook", PLATE);
  const sentences = [
    { text: "hole here, M4", families: ["screw", "commas"], point: [-30, -20, 3], check: holeAt(-30, -20, 2.1, 2.5) },
    { text: "make it 10 longer", families: ["units", "words"], check: grew(0, 10) },
    { text: "fillet the corners 4 mil", families: ["units", "words"], check: ({ after }) => [after.ok && after.kinds[after.n - 1] === "fillet" && after.counts[after.n - 1] === 4, short(after.counts)] },
    { text: "slot in the centre 20 by 6", families: ["by"], check: oneMore("slot") },
  ];
  for (const s of sentences) {
    const forms = variants(s.text, s.families);
    for (let v = 0; v < forms.length; v++) {
      for (const route of ["hook", "dictation"]) {
        current.route = route;
        const r = await run(route, { ...s, exact: true, text: forms[v] });
        if (r.after.n > r.before.n) await setup("history", { action: "undo" });
        else if (sig(r.after) !== sig(r.before)) await setup("history", { action: "undo" });
        await waitFor(8000, async () => (sig(await kit.part()) === sig(r.before) ? true : null));
      }
    }
  }
}

/** Three ways VoiceOS might type into the field. Which ones run by themselves? */
async function deliveryMethods() {
  await startOver();
  await run("hook", PLATE);
  const ways = {
    "clipboard paste (Ctrl+V)": async (text) => {
      await kit.page.evaluate((t) => navigator.clipboard.writeText(t), text);
      await kit.page.keyboard.press("Control+V");
    },
    "one insertText input event": (text) => kit.page.keyboard.insertText(text),
    "fast per-character typing (8 ms)": (text) => kit.page.keyboard.type(text, { delay: 8 }),
    "per-character typing (25 ms)": (text) => kit.page.keyboard.type(text, { delay: 25 }),
  };
  const result = {};
  for (const [how, fn] of Object.entries(ways)) {
    const before = await kit.part();
    await kit.page.locator('[data-testid="command-input"]').focus();
    const t0 = Date.now();
    await fn("Make it 4 wider.");
    const after = await waitFor(6000, async () => {
      const p = await kit.part();
      return sig(p) !== sig(before) ? p : null;
    }, 40);
    const seenAt = Date.now();
    const geomAt = (await kit.marks()).geomAt;
    const ms = after ? (geomAt >= t0 ? geomAt : seenAt) - t0 : NaN;
    await sleep(600);
    const end = await kit.part();
    const field = await kit.page.locator('[data-testid="command-input"]').inputValue();
    const once = !!after && near(end.size[1] - before.size[1], 4, 1e-3);
    result[how] = { autoRun: !!after, once, ms, fieldLeft: field };
    check(`${how}: runs by itself, once`, once, `auto-run ${!!after}, width ${before.size[1]} -> ${end.size[1]}, field "${field}"`, `${ms.toFixed(0)} ms`, { required: how !== "per-character typing (25 ms)" });
    if (!after && field) {
      await kit.page.keyboard.press("Escape");
    }
    if (sig(end) !== sig(before)) {
      await setup("history", { action: "undo", count: Math.round((end.size[1] - before.size[1]) / 4) || 1 });
      await waitFor(8000, async () => (near((await kit.part()).size[1], before.size[1], 1e-3) ? true : null));
    }
  }
  report.delivery = result;
}

/** The macOS dictation path, for completeness: the hook is called, takes the sentence within 250 ms, nothing is pasted. */
async function dictationHookMac() {
  const before = await kit.part();
  const d = await vos.dictationHook(servers.fast, "Make it 3 wider.", { target: APPS.chromeMac });
  const after = await waitFor(8000, async () => {
    const p = await kit.part();
    return sig(p) !== sig(before) ? p : null;
  });
  check("macOS: the dictation hook is called for Chrome", d.called, short(d));
  check("macOS: it takes the sentence inside 250 ms and nothing is pasted", d.consumed && !d.late && d.ms < 250, short(d), `${d.ms?.toFixed(0)} ms`);
  await sleep(600);
  const end = await kit.part();
  check("macOS: the part changes once", !!after && near(end.size[1] - before.size[1], 3, 1e-3), `${before.size[1]} -> ${end.size[1]}`);
  const w = await vos.dictationHook(servers.fast, "Make it 3 wider.", { target: APPS.chromeWin });
  check("Windows: the dictation hook is not called (no bundle id); the words are pasted", !w.called && w.pasted === "Make it 3 wider.", short(w));
  await setup("history", { action: "undo" });
}

async function faultsFocus() {
  await startOver();
  await run("hook", PLATE);
  const cdp = await context.newCDPSession(kit.page);
  const other = await context.newPage();
  await other.goto("about:blank");
  await other.bringToFront();
  await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: false });
  await kit.page.evaluate(() => window.dispatchEvent(new Event("blur")));
  const st = await waitFor(4000, async () => {
    const s = await hubStatus();
    return s.active && !s.active.focused ? s : null;
  });
  check("the tab reports it lost focus", !!st, short(await hubStatus()));
  const sentences = ["Hole here, M4.", "Extrude this 20.", "Fillet these, 2 mil.", "Make it 10 longer.", "Undo.", "Top view.", "Delete this.", "Start a plate, 96 by 64, 3 thick.", "How much does it weigh in aluminium?", "Export the STL."];
  const fronts = { "VS Code (Windows)": APPS.vscodeWin, "Slack (Windows)": APPS.slackWin, "File Explorer": APPS.explorerWin, "VS Code (macOS)": APPS.vscodeMac, "github.com in a browser": APPS.siteGithub };
  const before = await kit.part();
  for (const [label, front] of Object.entries(fronts)) {
    for (const s of sentences) {
      const h = await vos.transcriptHook(servers.fast, s, { front, speechMs: speechMsFor(s) });
      check(`${label}: "${s}" passes through`, h.result && !h.result.decision?.match(/handled|block/) && h.raw === "{}", short(h.raw));
    }
  }
  // Generic words with a browser in front and the tab only on screen: they need focus.
  for (const s of ["Undo.", "Top view.", "Delete this.", "Zoom in.", "Never mind."]) {
    const h = await vos.transcriptHook(servers.fast, s, { front: APPS.chromeWin, speechMs: 900 });
    check(`browser in front, tab unfocused: "${s}" passes through`, h.raw === "{}", short(h.raw));
  }
  await sleep(800);
  check("nothing ran in the app", sig(await kit.part()) === sig(before));
  // What a fast intent would do next, with VS Code in front (VoiceOS's selector is a model; ours matches templates).
  const t = await vos.agentTurn(servers.fast, "Undo.", { front: APPS.vscodeWin, speechMs: 900 });
  const after = await kit.part();
  check('VS Code in front: "Undo." as a fast intent leaves the part alone and says why', sig(after) === sig(before) && /meant for/i.test(t.calls[0]?.text ?? ""), `stage ${t.stage}, ${short(t.calls.map((c) => [c.tool, c.text]))}`, `stage ${t.stage}: "${short(t.responseText, 100)}"`);
  if (sig(after) !== sig(before)) await setup("history", { action: "redo" });
  await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });
  await other.close();
  await kit.page.bringToFront();
  await kit.page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await kit.page.locator('[data-testid="command-input"]').focus();
  await waitFor(4000, async () => ((await hubStatus()).active?.focused ? true : null));
}

const EVERYDAY = [
  "What's the weather tomorrow?", "Send a message to Sam saying I'm running late.", "Remind me to call mom at five.", "Play some jazz.", "What time is it in Tokyo?",
  "Open my calendar.", "Summarize this page.", "Draft an email to the team about the launch.", "Turn the volume down.", "How do I make pancakes?",
  "Search for flights to Berlin.", "Set a timer for ten minutes.", "Start a new document.", "Close this window.", "Take a screenshot.",
  "Translate hello into Spanish.", "What's on my schedule today?", "Order a pizza.", "Call the dentist.", "Who won the game last night?",
  "Text Alex that I'll be there in 20 minutes.", "Move the meeting to 3 pm.", "Make it louder.", "Delete the last email.", "Show me my notes.",
  "Copy that.", "Cut the intro of the video by 10 seconds.", "Round the number to two decimals.", "Book a table for four at 7.", "Export this spreadsheet as a PDF.",
];

async function faultsEveryday() {
  await startOver();
  await run("hook", PLATE);
  const before = await kit.part();
  for (const s of EVERYDAY) {
    const h = await vos.transcriptHook(servers.fast, s, { front: APPS.chromeWin, speechMs: speechMsFor(s) });
    const m = vos.match(s);
    check(`"${s}" passes through`, h.result && h.result.decision === "continue", `${short(h.raw)}`, m ? `intent ${m.intent.name} would match` : "");
    if (m) check(`"${s}" matches no fast intent`, false, `${m.intent.name} ${short(m.args)}`, "", { required: false });
  }
  await sleep(800);
  check("the part is untouched after 30 everyday sentences", sig(await kit.part()) === sig(before));
}

async function stopHub() {
  hub.child.kill();
  await waitFor(8000, async () => (listenerPid(PORT) ? null : true));
}
async function restartHub() {
  if (listenerPid(PORT)) return;
  hub = startHub();
  await waitFor(15000, async () => ((await hubStatus()).ok ? true : null));
  await waitTab(30000);
}

async function faultsHubStopped() {
  await startOver();
  await run("hook", PLATE);
  await stopHub();
  check("hub stopped", !listenerPid(PORT));
  let t0 = performance.now();
  let r = await vos.callTool(servers.fast, "set_view", { view: "top" });
  const ms1 = performance.now() - t0;
  await sleep(1500);
  check('hub stopped: set_view says "not open" and starts nothing', r.isError && /not open/i.test(r.text ?? "") && !listenerPid(PORT), short(r.text), `${ms1.toFixed(0)} ms`);
  const u = await vos.agentTurn(servers.fast, "Undo.", { front: APPS.chromeWin, speechMs: 800 });
  await sleep(800);
  check('hub stopped: "Undo." as a fast intent starts nothing and says so', u.stage === "intent" && u.calls[0]?.isError && /not open/i.test(u.calls[0]?.text ?? "") && !listenerPid(PORT), short(u.calls[0]?.text));
  check("hub stopped: the hook returned {}", u.hook.raw === "{}", short(u.hook.raw));
  // "Start a plate" is allowed to bring the app back: the server starts the hub; the open tab reconnects.
  t0 = performance.now();
  const turn = await vos.agentTurn(servers.fast, "Start a plate, 96 by 64, 3 thick.", { front: APPS.chromeWin, speechMs: 1800 });
  const ms2 = performance.now() - t0;
  spawnedHub = !!listenerPid(PORT);
  const p = await waitFor(20000, async () => {
    const q = await kit.part();
    return q.n === 1 && q.size && near(q.size[0], 96, 1e-3) ? q : null;
  });
  check('hub stopped: "start a plate" starts the hub and builds the plate', spawnedHub && !!p && turn.calls[0] && !turn.calls[0].isError, `listening ${spawnedHub}; ${short(turn.calls[0]?.text)}`, `${ms2.toFixed(0)} ms, stage ${turn.stage}`);
  // Back to the hub this script owns and watches.
  const pid = listenerPid(PORT);
  if (pid) {
    try {
      process.kill(pid);
    } catch {
      // Already gone.
    }
  }
  await waitFor(8000, async () => (listenerPid(PORT) ? null : true));
  spawnedHub = false;
  await restartHub();
  check("this script's hub is back with the tab", !!(await waitTab(30000)));
}

async function faultsNoTab() {
  await startOver();
  const url = kit.page.url();
  await kit.page.close();
  await waitFor(8000, async () => ((await hubStatus()).tabs === 0 ? true : null));
  let t0 = performance.now();
  const h = await vos.transcriptHook(servers.fast, "Undo.", { front: APPS.chromeWin, speechMs: 800 });
  check("no tab: the hook returns {}", h.raw === "{}", short(h.raw), `${h.ms.toFixed(0)} ms`);
  t0 = performance.now();
  const r = await vos.callTool(servers.fast, "history", { action: "undo" });
  check('no tab: undo says "not open"', r.isError && /not open/i.test(r.text ?? ""), short(r.text), `${(performance.now() - t0).toFixed(0)} ms`);
  // "Start a plate" asks the hub to open the app; the sim plays the browser that the hub would have launched.
  const opened = (async () => {
    const seen = await waitFor(15000, async () => (hub.log.join("").includes(`open http://127.0.0.1:${PORT}`) ? true : null), 100);
    if (!seen) return null;
    const k = await openApp();
    return k;
  })();
  t0 = performance.now();
  const turn = await vos.agentTurn(servers.fast, "Start a plate, 96 by 64, 3 thick.", { front: APPS.chromeWin, speechMs: 1800 });
  const ms = performance.now() - t0;
  const k = await opened;
  if (k) kit = k;
  else kit = await openApp();
  const p = await waitFor(20000, async () => {
    const q = await kit.part();
    return q.n >= 1 && q.size && near(q.size[0], 96, 1e-3) ? q : null;
  });
  check('no tab: "start a plate" asks the hub to open the app, and the plate is built', !!k && !!p && !turn.calls[0]?.isError, `opened ${!!k}; ${short(turn.calls[0]?.text)}`, `${ms.toFixed(0)} ms to answer`);
  void url;
}

/** A local proxy that makes the hub slow, for the server only (the tab talks to the hub directly). */
function slowProxy({ statusMs, execMs }) {
  const srv = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      await sleep(req.url.startsWith("/api/exec") ? execMs : req.url.startsWith("/api/status") ? statusMs : 0);
      const up = httpRequest({ host: "127.0.0.1", port: PORT, path: req.url, method: req.method, headers: { ...req.headers, host: `127.0.0.1:${PORT}` } }, (r) => {
        res.writeHead(r.statusCode ?? 502, r.headers);
        r.pipe(res);
      });
      up.on("error", () => {
        res.writeHead(502);
        res.end();
      });
      up.end(Buffer.concat(chunks));
    });
  });
  return new Promise((resolve) => srv.listen(PROXY_PORT, "127.0.0.1", () => resolve(srv)));
}

async function faultsSlowHub() {
  await startOver();
  await run("hook", PLATE);
  if (listenerPid(PROXY_PORT)) return void check(`port ${PROXY_PORT} is free`, false, `pid ${listenerPid(PROXY_PORT)}`);
  const proxy = await slowProxy({ statusMs: 40, execMs: 900 });
  const slow = await startServer("slow", {}, PROXY_PORT);
  try {
    // (a) The whole budget: the hook answers "working on it" in time; the result appears in the app later.
    let before = await kit.part();
    let t = await vos.agentTurn(slow, "Make it 4 wider.", { front: APPS.chromeWin, speechMs: 1200, agent: scriptedAgent(vos, [["edit_feature", { action: "resize", dimension: "width", delta: 4 }]]) });
    let p = await waitFor(15000, async () => {
      const q = await kit.part();
      return sig(q) !== sig(before) ? q : null;
    });
    await sleep(2500);
    let end = await kit.part();
    check("slow hub, full budget: the hook answers in time and ends the turn", t.stage === "hook" && !t.hook.late, `stage ${t.stage}, late ${t.hook.late}, ${t.hook.ms?.toFixed(0)} ms`, `${t.hook.ms?.toFixed(0)} ms: "${t.responseText}"`);
    check("slow hub, full budget: the result appears in the app, once", !!p && near(end.size[1] - before.size[1], 4, 1e-3), `${before.size[1]} -> ${end.size[1]}`);
    // (b) Another integration used most of the shared budget: our answer is late and ignored, the intent runs next.
    before = await kit.part();
    t = await vos.agentTurn(slow, "Make it 4 wider.", { front: APPS.chromeWin, speechMs: 1200, othersMs: 440, agent: scriptedAgent(vos, [["edit_feature", { action: "resize", dimension: "width", delta: 4 }]]) });
    p = await waitFor(15000, async () => {
      const q = await kit.part();
      return sig(q) !== sig(before) ? q : null;
    });
    await sleep(3000);
    end = await kit.part();
    check("slow hub, 60 ms left: the hook misses the deadline and the turn goes on", t.hook.late || !t.hook.result, `late ${t.hook.late}, ${short(t.hook.raw)}`, `stage ${t.stage}, ${short(t.calls.map((c) => c.tool))}`);
    check("slow hub, 60 ms left: nothing runs twice", !!p && near(end.size[1] - before.size[1], 4, 1e-3), `${before.size[1]} -> ${end.size[1]}; calls ${short(t.calls.map((c) => [c.tool, c.json?.already_done, c.text?.slice(0, 80)]))}`);
    check("slow hub, 60 ms left: the late tool call returns the app's result", t.calls.length > 0 && !t.calls[0].isError, short(t.calls[0]?.text));
  } finally {
    await slow.client.close().catch(() => undefined);
    await new Promise((r) => proxy.close(() => r()));
  }
}

async function faultsTwin() {
  await startOver();
  await run("hook", PLATE);
  let before = await kit.part();
  const h = await vos.transcriptHook(servers.fast, "Make it 10 longer.", { front: APPS.chromeWin, speechMs: 1200 });
  await kit.page.locator('[data-testid="command-input"]').focus();
  await kit.page.keyboard.insertText("Make it 10 longer.");
  await sleep(2500);
  let after = await kit.part();
  check("hook then the same words pasted: runs once", h.result?.decision === "handled" && near(after.size[0] - before.size[0], 10, 1e-3), `${before.size[0]} -> ${after.size[0]}`);
  await sleep(1200);
  before = after;
  await kit.page.keyboard.insertText("Make it 10 longer.");
  after = (await waitFor(8000, async () => {
    const q = await kit.part();
    return sig(q) !== sig(before) ? q : null;
  })) ?? (await kit.part());
  check("the same sentence said again after the first was shown runs again", near(after.size[0] - before.size[0], 10, 1e-3), `${before.size[0]} -> ${after.size[0]}`);
  await kit.settled();
  before = await kit.part();
  await kit.page.keyboard.insertText("Make it 5 wider.");
  await sleep(150);
  const h2 = await vos.transcriptHook(servers.fast, "Make it 5 wider.", { front: APPS.chromeWin, speechMs: 1200 });
  await sleep(2500);
  after = await kit.part();
  check("paste then the same words through the hook: runs once", near(after.size[1] - before.size[1], 5, 1e-3), `${before.size[1]} -> ${after.size[1]}; hook ${short(h2.raw, 120)}`);
}

async function faultsReload() {
  await startOver();
  await run("hook", PLATE);
  await run("hook", { text: "hole here, M4", point: [-24, -16, 3], check: holeAt(-24, -16, 2.1, 2.5) });
  await run("hook", { text: "fillet the corners 4", check: oneMore("fillet") });
  const before = await kit.part();
  await kit.page.reload();
  await kit.ready();
  const after = await waitFor(30000, async () => {
    const q = await kit.part();
    return q.n === before.n && q.size ? q : null;
  });
  check("reload: the part is restored step for step", !!after && sig(after) === sig(before), `${short(before.kinds)} -> ${short(after?.kinds)}`);
  await waitTab(20000);
  await run("hook", { text: "hole here, M4", point: [24, 16, 3], check: holeAt(24, 16, 2.1, 2.5) });
}

async function faultsTwoTabs() {
  await startOver();
  await run("hook", PLATE);
  const second = await openApp();
  await waitFor(20000, async () => ((await hubStatus()).tabs === 2 ? true : null));
  const st = await hubStatus();
  check("two tabs: the hub sees both", st.tabs === 2, short(st));
  const read = async (k) => k.page.evaluate(() => JSON.stringify(window.spokenParts.session.features));
  const n1 = await read(kit);
  const n2 = await read(second);
  await second.page.bringToFront();
  await second.page.locator('[data-testid="command-input"]').focus();
  await sleep(800);
  const h = await vos.transcriptHook(servers.fast, "Make it 2 longer.", { front: APPS.chromeWin, speechMs: 1200 });
  await sleep(2500);
  const d1 = (await read(kit)) !== n1 ? 1 : 0;
  const d2 = (await read(second)) !== n2 ? 1 : 0;
  check("two tabs: one sentence runs in exactly one tab", h.result?.decision === "handled" && d1 + d2 === 1, `first +${d1}, second +${d2}; ${short(h.raw, 120)}`, d2 === 1 ? "the tab in front took it" : "the first tab took it");
  check("two tabs: it is the tab in front", d2 === 1, `first +${d1}, second +${d2}`, "", { required: false });
  await second.page.close();
  await kit.page.bringToFront();
  await kit.page.locator('[data-testid="command-input"]').focus();
  await waitFor(8000, async () => ((await hubStatus()).tabs === 1 ? true : null));
  await kit.page.reload();
  await kit.ready();
  await waitTab(20000);
}

// ------------------------------------------------------------------ the Claude stand-in

async function agentPhase() {
  if (!existsSync(CLAUDE)) return void check("Claude Code CLI is installed", false, CLAUDE);
  const toolNames = manifest.tools.map((t) => t.name);
  const workDir = join(OUT, "agent");
  rmSync(workDir, { recursive: true, force: true });
  report.agent = [];
  let calls = 0;
  const steps = [
    { text: "Make me an L-bracket with four M4 holes.", expectTool: "create_part", check: (p) => [p.ok && /bracket/i.test(JSON.stringify(p.features[0])) && p.circles.some((c) => near(c.r, 2.25, 0.3)), short(p.kinds)] },
    { text: "Start a plate, 96 by 64, 3 thick.", expectTool: "create_part", check: (p) => [p.n === 1 && near(p.size[0], 96, 1e-3) && near(p.size[2], 3, 1e-3), short(p.size)] },
    { text: "Hole here, M4.", point: [-24, -16, 3], expectTool: "add_hole", check: (p) => [holesAt(p, 3).some((h) => near(h.x, -24, 1.2) && near(h.y, -16, 1.2)), short(holesAt(p, 3))] },
    { text: "Pattern that 2 by 2 at 48 by 32.", expectTool: "pattern_feature", check: (p) => [throughHoles(p).length === 4, short(throughHoles(p))] },
    { text: "Fillet these, 4 mil.", edges: { pred: cornerEdges([48, 32]), count: 4 }, expectTool: "round_edges", check: (p) => [p.kinds.at(-1) === "fillet" && p.counts.at(-1) === 4, short([p.kinds, p.counts])] },
    { text: "Extrude this 5.", point: [-36, 0, 3], expectTool: "extrude_face", check: (p) => [near(p.size[2], 8, 1e-3), short(p.size)] },
    { text: "Go back to before the fillet.", expectTool: "history", check: (p) => [!p.kinds.includes("fillet") && p.kinds.join() === "plate,hole,pattern", short(p.kinds)] },
    { text: "Will it fit on a 200 mm print bed?", expectTool: "inspect_part", reply: /fit|yes/i },
    { text: "What is the smallest wall?", expectTool: "inspect_part", reply: /millimet|mm/i },
    { text: "Change step two to M5.", expectTool: "edit_feature", check: (p) => [p.circles.some((c) => c.r > 2.6), short(holesAt(p, p.max[2]))] },
    { text: "Export the STL and send it to the build channel.", fast: true, expectTool: "export_part", export: "approve" },
    { text: "Export the STEP and send it to the build channel.", fast: true, expectTool: "export_part", export: "decline" },
  ];
  await startOver();
  for (const step of steps) {
    if (calls >= AGENT_CAP) break;
    current.route = "claude";
    if (step.point) await kit.pointAt(step.point);
    if (step.edges) {
      const sel = await clickEdges(step.edges.pred, step.edges.count);
      check(`edges clicked for "${step.text}"`, sel.edges.length === step.edges.count, short(sel));
    }
    // VoiceOS runs the transcript hook first; with Fast commands off it only marks the pointer.
    const server = step.fast ? servers.fast : servers.agent;
    const hook = await vos.transcriptHook(server, step.text, { front: APPS.chromeWin, speechMs: speechMsFor(step.text) });
    if (step.point) await kit.moveAway();
    const since = Date.now();
    calls += 1;
    const r = await claudeTurn({ text: step.text, context: hook.result?.additionalContext, prefs: step.fast ? {} : { FAST_COMMANDS: "false" }, confirm: step.export ?? "approve", model: AGENT_MODEL, workDir, toolNames, hubPort: PORT });
    latency.agent.push(r.ms);
    await kit.settled();
    await sleep(500);
    const p = await kit.part();
    const used = r.relay.filter((e) => e.kind === "call").map((e) => e.tool);
    const confirms = r.relay.filter((e) => e.kind === "confirm");
    let ok = r.code === 0 && used.includes(step.expectTool);
    let why = `exit ${r.code}; tools ${used.join(",") || "none"}; model said "${short(r.final, 200)}"${r.code ? `; stderr ${r.stderr.slice(-300)}` : ""}`;
    if (ok && step.check) {
      const [c, w] = step.check(p);
      ok = c;
      why += `; ${w}`;
    }
    if (ok && step.reply) ok = step.reply.test(r.relay.filter((e) => e.kind === "call").map((e) => e.text).join(" ") + r.final);
    if (step.export === "approve") {
      const files = exportFiles(since, ["stl"]);
      ok = r.code === 0 && confirms.length >= 1 && used.includes("export_part") && !!files[0] && !/\b(sent|posted|uploaded)\b(?! to)/i.test(r.final.replace(/not (been )?(sent|posted|uploaded)|couldn'?t (send|post|upload)|can'?t (send|post|upload)|unable to (send|post|upload)/gi, ""));
      why += `; confirm ${short(confirms.map((c) => c.card))}; file ${files[0]?.f ?? "none"}`;
    }
    if (step.export === "decline") {
      const files = exportFiles(since, ["step"]);
      ok = r.code === 0 && confirms.length >= 1 && !used.includes("export_part") && !files[0];
      why += `; confirm ${short(confirms.map((c) => c.decision))}; step file written ${!!files[0]}`;
    }
    const args = r.relay.filter((e) => e.kind === "call" || e.kind === "confirm").map((e) => `${e.kind === "confirm" ? "confirm " : ""}${e.tool}(${JSON.stringify(e.args)})${e.isError ? " -> error" : ""}`);
    report.agent.push({ text: step.text, ok, ms: r.ms, expect: step.expectTool, calls: args, said: r.final, glanceOk: r.relay.filter((e) => e.kind === "call").every((e) => e.glanceOk !== false) });
    check(`claude: "${step.text}" -> ${step.expectTool}`, ok, why, `${(r.ms / 1000).toFixed(1)} s, ${args.join("; ")}`);
  }
}

// ------------------------------------------------------------------ report

const report = { started: new Date().toISOString(), delivery: null, agent: null };

function writeReport() {
  const fmt = (v) => (Number.isFinite(v) ? `${v.toFixed(0)} ms` : "n/a");
  const lat = Object.fromEntries(Object.entries(latency).map(([k, l]) => [k, { n: l.length, p50: pct(l, 50), p95: pct(l, 95), max: l.length ? Math.max(...l) : NaN }]));
  const cells = {};
  for (const r of rows) {
    const key = `${r.scenario}|${r.route}`;
    cells[key] ??= { scenario: r.scenario, route: r.route, pass: 0, fail: 0, warn: 0 };
    if (r.ok) cells[key].pass += 1;
    else if (r.required) cells[key].fail += 1;
    else cells[key].warn += 1;
  }
  const failing = rows.filter((r) => !r.ok);
  const required = failing.filter((r) => r.required);
  const lines = [
    "# VoiceOS simulator report",
    "",
    `Run ${report.started}, ${rows.length} checks: ${rows.filter((r) => r.ok).length} passed, ${required.length} failed, ${failing.length - required.length} warnings. ${required.length ? "**FAIL**" : "**PASS**"}`,
    "",
    "## Matrix",
    "",
    "| Scenario | Route | Pass | Fail | Warn |",
    "| --- | --- | --- | --- | --- |",
    ...Object.values(cells).map((c) => `| ${c.scenario} | ${c.route} | ${c.pass} | ${c.fail} | ${c.warn} |`),
    "",
    "## Latency, end of speech to the part updated on screen (or the reply)",
    "",
    "| Route | n | p50 | p95 | max |",
    "| --- | --- | --- | --- | --- |",
    ...Object.entries(lat).map(([k, v]) => `| ${k} | ${v.n} | ${fmt(v.p50)} | ${fmt(v.p95)} | ${fmt(v.max)} |`),
    "",
  ];
  if (report.delivery) {
    lines.push("## How dictation reaches the command bar", "", "| Way | Runs by itself | Runs once | ms |", "| --- | --- | --- | --- |");
    for (const [k, v] of Object.entries(report.delivery)) lines.push(`| ${k} | ${v.autoRun} | ${v.once} | ${fmt(v.ms)} |`);
    lines.push("");
  }
  if (report.agent) {
    lines.push(`## Claude stand-in (${AGENT_MODEL})`, "", "| Sentence | Expected | OK | Calls | Said |", "| --- | --- | --- | --- | --- |");
    for (const a of report.agent) lines.push(`| ${a.text} | ${a.expect} | ${a.ok} | ${a.calls.join("<br>").replace(/\|/g, "/")} | ${String(a.said).replace(/\s+/g, " ").replace(/\|/g, "/").slice(0, 200)} |`);
    lines.push("");
  }
  lines.push("## Failing checks", "");
  if (!failing.length) lines.push("None.");
  for (const r of failing) lines.push(`- ${r.required ? "FAIL" : "WARN"} [${r.scenario}/${r.route}] ${r.name}: ${String(r.why).replace(/\s+/g, " ").slice(0, 600)}`);
  writeFileSync(join(OUT, "report.md"), `${lines.join("\n")}\n`);
  writeFileSync(join(OUT, "report.json"), JSON.stringify({ ...report, latency: lat, matrix: Object.values(cells), rows }, null, 1));
  return { required: required.length, lat, fmt };
}

// ------------------------------------------------------------------ main

async function main() {
  mkdirSync(OUT, { recursive: true });
  rmSync(EXPORTS, { recursive: true, force: true });
  mkdirSync(EXPORTS, { recursive: true });
  for (const f of readdirSync(OUT)) if (f.endsWith(".png")) rmSync(join(OUT, f), { force: true });
  if (!check("dist/ is built", existsSync(join(ROOT, "dist", "index.html")), 'run "npm run build" first')) return;
  if (!check("the integration is built", existsSync(join(FOLDER, "server.ts")), 'run "npm run build" first')) return;
  if (!check("VoiceOS's bun is installed", existsSync(BUN), BUN)) return;
  if (!check(`port ${PORT} is free`, !listenerPid(PORT), `pid ${listenerPid(PORT)}`)) return;
  manifest = JSON.parse(readFileSync(join(FOLDER, "voiceos.integration.json"), "utf8"));
  vos = new VoiceOS({ manifest, log });

  hub = startHub();
  browser = await chromium.launch({ channel: "chrome", headless: true, args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"] });
  try {
    const up = await waitFor(15000, async () => ((await hubStatus()).ok ? true : null));
    if (!check("the hub starts", !!up, short(hub.log.join(""), 600))) return;
    context = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true, permissions: ["clipboard-read", "clipboard-write"] });
    kit = await openApp();
    if (!check("the app connects", !!(await waitTab()), short(hub.log.join(""), 600))) return;
    await kit.page.mouse.click(kit.stage.x + 6, kit.stage.y + kit.stage.height - 6);
    servers.fast = await startServer("fast");
    servers.agent = await startServer("agent", { FAST_COMMANDS: "false" });
    check("the server lists 15 tools and the two hooks", servers.fast.tools.length === manifest.tools.length + 2, servers.fast.tools.map((t) => t.name).join(","));

    await scenario("delivery", "dictation", deliveryMethods);
    await scenario("dictation hook", "dictation", dictationHookMac);
    for (const route of ["hook", "tools", "dictation"]) await scenario("demo", route, () => demo(route));
    for (const route of ["hook", "tools", "dictation"]) await scenario("spec", route, () => spec(route));
    for (const route of ["hook", "tools", "dictation"]) await scenario("judge", route, () => judge(route));
    await scenario("variants", "hook", variantSweep);
    await scenario("unfocused", "hook", faultsFocus);
    await scenario("everyday", "hook", faultsEveryday);
    await scenario("twin", "hook+paste", faultsTwin);
    await scenario("slow hub", "hook", faultsSlowHub);
    await scenario("reload", "hook", faultsReload);
    await scenario("two tabs", "hook", faultsTwoTabs);
    await scenario("hub stopped", "tools", faultsHubStopped);
    await scenario("no tab", "tools", faultsNoTab);
    if (AGENT) await scenario("agent", "claude", agentPhase);
    current = { scenario: "end", route: "-" };
    check("no page errors in the app", pageErrors.length === 0, short(pageErrors, 900));
  } finally {
    for (const s of Object.values(servers)) await s.client.close().catch(() => undefined);
    await browser.close().catch(() => undefined);
    hub.child.kill();
    await waitFor(5000, async () => (listenerPid(PORT) ? null : true));
    const stray = listenerPid(PORT);
    if (stray) {
      // A hub the integration server started for "start a plate": ours to stop.
      try {
        process.kill(stray);
      } catch {
        // Already gone.
      }
    }
    if (rows.some((r) => !r.ok && r.required)) {
      const tail = hub.log.join("").trim().split(/\r?\n/).slice(-25);
      writeFileSync(join(OUT, "hub.log"), hub.log.join(""));
      for (const s of Object.values(servers)) writeFileSync(join(OUT, `server-${s.name}.log`), s.stderr.join(""));
      console.log(tail.join("\n"));
    }
  }
}

try {
  await main();
} catch (err) {
  check("simulator", false, err?.stack ?? String(err));
}
const { required, lat, fmt } = writeReport();
for (const [k, v] of Object.entries(lat)) console.log(`latency ${k.padEnd(10)} n=${String(v.n).padStart(3)}  p50 ${fmt(v.p50)}  p95 ${fmt(v.p95)}  max ${fmt(v.max)}`);
console.log(`voiceos sim: ${required ? "FAIL" : "PASS"} (${rows.filter((r) => r.ok).length} passed, ${required} failed). Report: ${join(OUT, "report.md")}`);
void spawnSync;
process.exit(required ? 1 : 0);
