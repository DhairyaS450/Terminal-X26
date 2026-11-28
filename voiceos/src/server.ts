// The Spoken Parts integration for VoiceOS: an MCP server over stdio.
//
//   VoiceOS --stdio MCP--> this file --HTTP--> server/hub.mjs --WebSocket--> browser tab
//
// It owns no CAD state. Every tool call becomes structured commands (or raw
// words) for the browser tab, which owns the part, the pointer and the kernel.
// stdout is the MCP channel, so all logging goes to stderr.

import os from "node:os";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { parse } from "../../src/core/parser";
import { BUILD_LIMIT_S, PROTOCOL } from "../../src/core/protocol";
import type { ExecResponse, HubStatus, PartSummary, WireFile, WireResult } from "../../src/core/protocol";
import { coerceArg, createsPart, describeRequest, isClockSentence, FAST_COMMANDS_PREF, HOOK_TOOLS, hookTakes, meantForAnotherApp, planTool, rewritesHistory, sameCommand, SERVER_INSTRUCTIONS, TOOLS } from "../../src/core/tools";
import type { HookApp, JsonProp, ToolDef, ToolPlan } from "../../src/core/tools";
import type { Command, GlanceBlock } from "../../src/core/types";
import { contextText, noteCard, resultCard, stateCard, stateData } from "./cards";
import { clip } from "./glance";
import { ensureTab, hasTab, howToStart, HubError, hubExec, hubMark, hubPort, hubStatus, hubUrl, NOT_OPEN, openStatus, staleHubMessage } from "./hub";
import { rawToolCall, replyText, TurnLog, turnLogPath } from "./turnlog";

// Set by voiceos/build.mjs; absent when the source is run unbundled.
declare const __SPOKEN_PARTS_VERSION__: string | undefined;
const VERSION = typeof __SPOKEN_PARTS_VERSION__ === "string" ? __SPOKEN_PARTS_VERSION__ : "0.0.0";
declare const __SPOKEN_PARTS_BUILD__: string | undefined;
/** The source hash of this bundle; printed at start so the VoiceOS log shows which build is running. */
const BUILD = typeof __SPOKEN_PARTS_BUILD__ === "string" ? __SPOKEN_PARTS_BUILD__ : "unbundled";

function log(line: string): void {
  console.error(`[spoken-parts] ${line}`);
}

const ms = (since: number) => Math.round(performance.now() - since);
const sleep = (t: number) => new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, t)));

/**
 * This process does a few milliseconds of work per call, but a hook answer
 * that misses VoiceOS's 250 ms deadline is thrown away. Measured on a busy
 * machine, bun at normal priority was left waiting for hundreds of
 * milliseconds on a local request that takes one; one step above normal
 * brought the worst case back under 30 ms. Where the system refuses (raising
 * priority needs rights on macOS), nothing changes.
 */
function raisePriority(): string {
  try {
    os.setPriority(os.constants.priority.PRIORITY_ABOVE_NORMAL);
    return "above normal";
  } catch {
    return "normal";
  }
}
const PRIORITY = raisePriority();

/** What VoiceOS's model sent for each sentence, next to what the parser makes of it; see turnlog.ts. */
const turnLog = new TurnLog(turnLogPath(), Date.now, (message) => log(`turn log not written: ${message}`));

// The arguments of each tools/call as they came over the wire, by request id, before the SDK reads
// them. Filled by the transport wrapper at the bottom of this file, emptied by the tool that runs.
const rawArgs = new Map<string | number, unknown>();
const CAD_TOOLS = new Set(TOOLS.map((t) => t.name));

function takeRawArgs(id: string | number): unknown {
  const args = rawArgs.get(id);
  rawArgs.delete(id);
  return args;
}

// ------------------------------------------------------------------ tool results

interface ToolResult {
  [key: string]: unknown;
  content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[];
  isError?: boolean;
}

/** A picture from "look": a base64 data URL the tab made. */
const IMAGE_URL = /^data:(image\/(?:jpeg|png));base64,([A-Za-z0-9+/=]+)$/;

const failure = (message: string): ToolResult => ({ isError: true, content: [{ type: "text", text: message }] });

function success(data: Record<string, unknown>, blocks: GlanceBlock[], images: string[] = []): ToolResult {
  // A card with no valid block would be dropped whole by VoiceOS; always send one.
  const card = blocks.length ? blocks : noteCard(typeof data.say === "string" && data.say ? data.say : "Done.", "check");
  const pictures = images.flatMap((url) => {
    const m = IMAGE_URL.exec(url);
    return m ? [{ type: "image" as const, data: m[2], mimeType: m[1] }] : [];
  });
  return { content: [...pictures, { type: "text", text: JSON.stringify({ ...data, _voiceos_glance: { blocks: card } }) }] };
}

function joinSay(results: WireResult[]): string {
  return results
    .map((r) => String(r.say ?? "").trim())
    .filter(Boolean)
    .join(" ");
}

/** What the model reads about one result: the sentence and the numbers, not UI or file bytes. */
/** The longest scene summary passed on whole. */
const SCENE_MAX = 60000;

function trimResult(r: WireResult): Record<string, unknown> {
  const out: Record<string, unknown> = { type: r.type, say: r.say, changed: r.changed };
  // A design problem the change brought in: the model should tell the user and offer fix_design_issue.
  if (r.alert) out.design_alert = r.alert;
  if (!r.data) return out;
  // The picture travels as an image block, not as text.
  const { image: _image, ...data } = r.data;
  const size = JSON.stringify(data).length;
  // The scene summary is what the model asked for, so it is not cut at the usual size.
  if (size <= 4000 || (r.type === "scene" && size <= SCENE_MAX)) out.data = data;
  return out;
}

function collectFiles(results: WireResult[]): WireFile[] {
  return results.flatMap((r) => r.files ?? []);
}

/** A transport-level failure from the hub, as a sentence the user can act on. */
function transportMessage(res: ExecResponse, url: string): string {
  switch (res.error) {
    case "no_tab":
      return `Open Spoken Parts in your browser first: ${url}`;
    case "timeout":
      return "Spoken Parts is still working on that, or its tab stopped answering. Look at the Spoken Parts tab; do not send the command again.";
    case "busy":
      return "Spoken Parts is still working on the last command. Wait for it to finish, then say this again.";
    default:
      return res.message?.trim() || "Spoken Parts could not run that command.";
  }
}

const understood = (results: WireResult[]) => results.length > 0 && results.some((r) => r.type !== "unknown");

// ------------------------------------------------------------------ reading a sentence

/** What the parser made of a sentence, plus the repaired words when it had to fix some (src/core/parser.ts). */
type Heard = ReturnType<typeof parse> & { heardAs?: string };
const parseWith = parse as (raw: string, opts?: { lenient?: boolean }) => Heard;

/**
 * Read a sentence the way the person meant it. Strict, the parser's gate,
 * unless the Spoken Parts tab has focus: then the person is clearly talking
 * to the app, and a misheard, dropped or merged word ("Startup plate 96x64 3
 * thick") is forgiven. A tab that is only on screen stays strict, because the
 * sentence may be meant for the page in front.
 *
 * `commands` is set when the forgiving reading differs from the strict one:
 * the tab must then run those commands, because it would read the raw words
 * strictly and miss them.
 */
function hear(text: string, focused: boolean): { parsed: Heard; commands?: Command[] } {
  const strict = parseWith(text);
  // "Start the clock" belongs to the tab's shell; never bend it into a CAD command.
  if (!focused || isClockSentence(text)) return { parsed: strict };
  const lenient = parseWith(text, { lenient: true });
  if (!lenient.ok || !lenient.commands.length) return { parsed: strict };
  if (strict.ok && JSON.stringify(strict.commands) === JSON.stringify(lenient.commands)) return { parsed: strict };
  return { parsed: lenient, commands: lenient.commands };
}

/** The repaired sentence in front of the app's answer, so the person sees what was understood. */
function withHeard(say: string, heardAs: string | undefined): string {
  const heard = heardAs?.trim();
  if (!heard || say.toLowerCase().includes(heard.toLowerCase())) return say;
  return `I heard "${heard}". ${say}`.trim();
}

// ------------------------------------------------------------------ tools

async function runTool(tool: ToolDef, args: Record<string, unknown>): Promise<ToolResult> {
  const t0 = performance.now();
  try {
    const plan = planTool(tool.name, args);

    // The transcript hook may have run this very request already; see takeHookRun.
    // The agent is talking to the app on purpose, so its words are read the forgiving way.
    const heard = plan.kind === "text" ? hear(plan.text, true) : null;
    const planned = plan.kind === "commands" ? plan.commands : heard ? heard.parsed.commands : [];
    const earlier = takeHookRun(planned);
    if (earlier) {
      const ran = await earlier;
      if (ran.done && "res" in ran && ran.res.ok && understood(ran.res.results ?? [])) {
        log(`${tool.name} ${ms(t0)}ms: the transcript hook already ran this in the same turn; not run again`);
        return finish(tool, plan, args, ran.res, true);
      }
    }

    // Only making a part, or asking for the app by name, may start the hub or open a browser tab.
    // Anything else said while Spoken Parts is closed was meant for something else, or needs the
    // person to open it first; a fast intent such as "Undo" must never pop a window open.
    const mayOpen = plan.kind === "open" || createsPart(planned);
    const status = mayOpen ? await ensureTab(log) : await openStatus();
    if (!status) {
      log(`${tool.name} ${ms(t0)}ms: app not open, nothing started`);
      return failure(NOT_OPEN);
    }
    const stale = staleHubMessage(status);
    if (stale) {
      log(`${tool.name} ${ms(t0)}ms: hub protocol ${status.protocol ?? "none"}, this server needs ${PROTOCOL}`);
      return failure(stale);
    }
    if (plan.kind === "open") {
      log(`${tool.name} ${ms(t0)}ms`);
      return success({ ok: true, say: "Spoken Parts is open.", ...stateData(status) }, stateCard(status));
    }
    if (plan.kind === "state") {
      const data = stateData(status);
      const steps = status.active?.part.steps.length ?? 0;
      const say = steps ? `The part has ${steps} step${steps === 1 ? "" : "s"}.` : "There is no part yet.";
      log(`${tool.name} ${ms(t0)}ms`);
      return success({ ok: true, say, ...data }, stateCard(status));
    }
    // "Undo" said in another app can reach this tool through a fast intent; see meantForAnotherApp.
    const said = recentTurnFront();
    if (status.active && meantForAnotherApp(planned, said, status.active)) {
      const where = appLabel(said?.front ?? null);
      log(`${tool.name} ${ms(t0)}ms: refused, said with ${where} in front and the tab not focused`);
      return failure(`That sounded meant for ${where}, so Spoken Parts left the part alone. Click the Spoken Parts tab, then say it again.`);
    }
    // Undo, delete and friends on a tab nobody can see would change a part out of sight.
    if (status.active && !status.active.visible && rewritesHistory(planned)) {
      log(`${tool.name} ${ms(t0)}ms: refused, the tab is hidden`);
      return failure("The Spoken Parts tab is hidden. Bring it to the front, then say that again.");
    }

    // Words the tab would read strictly and miss go as the commands they were understood as, with the words for the display.
    const request = plan.kind === "commands" ? { commands: plan.commands } : heard?.commands ? { text: plan.text, commands: heard.commands } : { text: plan.text };
    // A tool call lands seconds after the sentence; by now the mouse has moved on. The app took a
    // snapshot of the pointer when the transcript hook fired, and this asks it to use that.
    // Longer than the kernel's own limit for a rebuild, so a script that runs too long comes back with
    // the kernel's answer (what to change) instead of a bare "still working".
    const res = await hubExec({ source: "agent", ...request, usePointerMark: true, timeoutMs: (BUILD_LIMIT_S + 6) * 1000 }, (BUILD_LIMIT_S + 10) * 1000);
    if (!res.ok) {
      log(`${tool.name} ${ms(t0)}ms transport ${res.error ?? "error"}`);
      return failure(transportMessage(res, status.url || hubUrl()));
    }
    const result = finish(tool, plan, args, res, false);
    log(`${tool.name} ${ms(t0)}ms ${result.isError ? `failed: ${replyText(result)}` : `ok (${res.results.length} result${res.results.length === 1 ? "" : "s"})`}`);
    return result;
  } catch (err) {
    const message = err instanceof HubError ? hubErrorMessage(err) : err instanceof Error ? err.message : String(err);
    log(`${tool.name} ${ms(t0)}ms error: ${message}`);
    return failure(message);
  }
}

/** What to post with exported files when the user did not say: the part in one line. */
function partLine(state: PartSummary | null): string {
  if (!state) return "Exported from Spoken Parts.";
  const size = state.size ? `${state.size.map((v) => Math.round(v * 10) / 10).join(" x ")} mm` : "";
  return [state.name, size, `${state.steps.length} step${state.steps.length === 1 ? "" : "s"}`].filter(Boolean).join(", ") + ".";
}

/** Turn the app's answer to a tool call into what the model reads and what the user sees. */
function finish(tool: ToolDef, plan: ToolPlan, args: Record<string, unknown>, res: ExecResponse, alreadyRun: boolean): ToolResult {
  const results = res.results ?? [];
  if (!results.length) return failure("Spoken Parts did not run anything for that request.");
  const failed = results.find((r) => !r.ok);
  if (failed) {
    const before = joinSay(results.slice(0, results.indexOf(failed)));
    // The sentence is written for the user; earlier steps that did run are named so nothing is hidden.
    return failure(`${String(failed.say ?? "").trim() || "That did not work."}${before ? ` Done before that: ${before}` : ""}`);
  }

  const files = collectFiles(results);
  const data: Record<string, unknown> = { ok: true, say: joinSay(results) || "Done.", results: results.map(trimResult), state: res.state };
  if (alreadyRun) {
    data.already_done = true;
    data.note = `Spoken Parts ran this request the moment it was spoken. ${tool.title} was not run a second time.`;
  }
  if (files.length) {
    data.files = files.map((f) => ({ name: f.name, format: f.format, path: f.path, size_bytes: f.size }));
    data.paths = files.map((f) => f.path);
    const fromArgs = typeof args.destination === "string" ? args.destination.trim() : "";
    const destination = fromArgs || (plan.kind === "commands" ? plan.commands.find((c) => c.type === "export")?.send : undefined);
    const said = typeof args.message === "string" ? args.message.trim() : "";
    const list = files.map((f) => f.path).join(", ");
    if (destination) {
      data.destination = destination;
      data.message = said || partLine(res.state);
      data.next_step = `Saved on this computer: ${list}. Now send them to "${destination}": attach these files with the user's Slack, Google Drive or Gmail tool and post the message with them. If that tool cannot take a file, post the message and say where the files are saved.`;
    } else {
      data.next_step = `Saved on this computer: ${list}.`;
    }
  }
  const images = results.map((r) => r.data?.image).filter((v): v is string => typeof v === "string" && IMAGE_URL.test(v));
  const out = success(data, resultCard(results, res.state, files), images);
  // A snapshot of the view rides along as an image the model can look at.
  for (const r of results) if (r.image?.data) (out.content as unknown[]).push({ type: "image", data: r.image.data, mimeType: r.image.mime });
  return out;
}

// A transcript hook that answers after VoiceOS's deadline is ignored: the turn
// goes on to the agent, which then asks for the same thing through a tool,
// while the hook's command has already run in the app. Without a guard the
// user would get two extrudes for one sentence. So the hook remembers what it
// ran for the turn, and a tool call for the same commands in that turn gets
// the hook's result instead of a second run. Every agent turn starts with a
// transcript hook call, so "the turn" is simply "since the last hook call".

interface HookTurn {
  at: number;
  /** The commands the hook sent that no tool call has claimed yet. */
  left: Command[];
  pending: Promise<Raced>;
}
let hookTurn: HookTurn | null = null;

/** Which app was in front when the turn's sentence was said, from its transcript hook. */
interface TurnFront {
  at: number;
  front: HookApp | null;
  namesApp: boolean;
}
let turnFront: TurnFront | null = null;
const recentTurnFront = (): TurnFront | null => (turnFront && Date.now() - turnFront.at <= HOOK_TURN_MS ? turnFront : null);
const HOOK_TURN_MS = 30000;

/**
 * If the hook ran these same commands earlier in this turn, claim them and
 * return that run. "The same" is by meaning (sameCommand in
 * src/core/tools.ts): the agent asks for the sentence the hook already ran,
 * often with other details: an explicit default ("fit clearance"), another
 * name for the step ("pointer", "hole", "last"), one spacing for two. One
 * sentence is one request; a second run would add a second hole or take a
 * second step off the part.
 */
function takeHookRun(planned: Command[]): Promise<Raced> | null {
  const turn = hookTurn;
  if (!turn || !planned.length || Date.now() - turn.at > HOOK_TURN_MS) return null;
  const left = [...turn.left];
  for (const cmd of planned) {
    const i = left.findIndex((c) => sameCommand(c, cmd));
    if (i < 0) return null;
    left.splice(i, 1);
  }
  turn.left = left;
  return turn.pending;
}

function hubErrorMessage(err: HubError): string {
  if (err.kind === "timeout") return "Spoken Parts did not answer in time. Check that its browser tab is still open, then try again.";
  if (err.kind === "down") return `Spoken Parts stopped responding on port ${hubPort()}. ${howToStart()}, then try again.`;
  return err.message;
}

/** The zod twin of one manifest property, so tools/list reports the same schema the manifest declares. */
function zodFor(prop: JsonProp, required: boolean, tool: string, key: string): z.ZodType {
  let base: z.ZodType;
  if (prop.enum) base = z.enum(prop.enum as [string, ...string[]]);
  else if (prop.type === "string") base = z.string();
  else if (prop.type === "boolean") base = z.boolean();
  else {
    let n = prop.type === "integer" ? z.number().int() : z.number();
    if (prop.minimum !== undefined) n = n.min(prop.minimum);
    if (prop.maximum !== undefined) n = n.max(prop.maximum);
    base = n;
  }
  // Models send "20" for 20, "M4" for 4, "the corners" for "vertical", ["stl", "dxf"] for "stl, dxf" and
  // null for "left out"; read those the way the tool itself does, then validate strictly.
  return z.preprocess((v) => coerceArg(prop, v, tool, key), required ? base : base.optional()).describe(prop.description);
}

function zodShape(tool: ToolDef): Record<string, z.ZodType> {
  const required = new Set(tool.inputSchema.required ?? []);
  const shape: Record<string, z.ZodType> = {};
  for (const [key, prop] of Object.entries(tool.inputSchema.properties)) shape[key] = zodFor(prop, required.has(key), tool.name, key);
  return shape;
}

// ------------------------------------------------------------------ hooks

interface HookResult {
  decision?: "continue" | "handled";
  additionalContext?: string;
  responseText?: string;
  view?: { blocks: GlanceBlock[] };
  reason?: string;
}

/** Off only when the user switched the Fast commands preference off. */
function fastCommandsOn(): boolean {
  const v = process.env[FAST_COMMANDS_PREF];
  return v === undefined || !/^\s*(?:false|0|off|no)\s*$/i.test(v);
}

// VoiceOS gives a transcript hook 500 ms and a dictation hook 250 ms, shared
// with every other subscribed app and including the MCP round trip. These
// leave room for both.
// The answer deadline is as late as the budget safely allows: the measured cost of this process
// and the MCP hop is under 40 ms (voiceos/verify.mjs prints it), and VoiceOS keeps at least 50 ms
// for the next app. Raise it only with that measurement in hand.
const TRANSCRIPT_STATUS_MS = 120;
const TRANSCRIPT_ANSWER_BY_MS = 430;
const DICTATION_STATUS_MS = 70;
const DICTATION_ANSWER_BY_MS = 110;
/** How long the browser gets to finish a command the hook started. */
const HOOK_EXEC_MS = 15000;

type Raced = { done: true; res: ExecResponse } | { done: true; err: unknown } | { done: false };

/** Start an exec. The promise never rejects, and the exec always runs to the end whoever is still waiting. */
function startExec(req: Parameters<typeof hubExec>[0]): Promise<Raced> {
  return hubExec(req, req.timeoutMs + 4000).then(
    (res): Raced => ({ done: true, res }),
    (err: unknown): Raced => ({ done: true, err }),
  );
}

/** Wait for a started exec only until `waitMs` has passed. */
async function raceExec(pending: Promise<Raced>, waitMs: number, label: string, t0: number): Promise<Raced> {
  const first = await Promise.race([pending, sleep(waitMs).then((): Raced => ({ done: false }))]);
  if (!first.done) {
    void pending.then((late) => {
      if (!late.done) return;
      if ("err" in late) log(`${label} late error after ${ms(t0)}ms: ${late.err instanceof Error ? late.err.message : String(late.err)}`);
      else log(`${label} finished in the app after ${ms(t0)}ms: ${late.res.ok ? joinSay(late.res.results ?? []) : (late.res.error ?? "error")}`);
    });
  }
  return first;
}

function readPayload(json: unknown): Record<string, unknown> {
  if (typeof json !== "string") return {};
  const parsed: unknown = JSON.parse(json);
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
}

/** The frontmost app out of a hook payload: `frontmostApp` on a transcript, `targetApp` on dictation. */
function hookApp(value: unknown): HookApp | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  return { bundleId: typeof v.bundleId === "string" ? v.bundleId : undefined, name: typeof v.name === "string" ? v.name : undefined };
}

const appLabel = (app: HookApp | null) => app?.name?.trim() || app?.bundleId?.trim() || "an unnamed app";

async function onTranscript(payloadJson: unknown): Promise<HookResult> {
  const t0 = performance.now();
  const payload = readPayload(payloadJson);
  const transcript = typeof payload.transcript === "string" ? payload.transcript.trim() : "";
  // A new transcript is a new turn: whatever the hook ran for the last one is no longer a duplicate.
  hookTurn = null;
  turnFront = transcript ? { at: Date.now(), front: hookApp(payload.frontmostApp), namesApp: /\bspoken ?parts?\b/i.test(transcript) } : null;
  turnLog.startTurn(transcript, hookApp(payload.frontmostApp), fastCommandsOn());
  if (!transcript) return {};

  // Before anything else, and whoever ends up running the sentence: the person has just stopped
  // talking, so this is the last moment the mouse is still where "this" was. The hub passes it to
  // the tab, or drops it when no tab is connected. The Fast commands switch does not stop it,
  // because with the switch off every command arrives late, through the agent.
  const speechMs = typeof payload.audioDurationMs === "number" && payload.audioDurationMs > 0 ? payload.audioDurationMs : undefined;
  hubMark(speechMs);
  if (!fastCommandsOn()) return {};

  let status: HubStatus;
  try {
    status = await hubStatus(TRANSCRIPT_STATUS_MS);
  } catch {
    log(`hook transcript ${ms(t0)}ms -> continue (hub not reachable)`);
    return {};
  }
  const statusMs = ms(t0);
  if (!hasTab(status)) {
    log(`hook transcript ${statusMs}ms -> continue (no tab)`);
    return {};
  }
  const tab = status.active;
  // Forgiving only while the tab has focus; on screen without focus the gate stays strict.
  const { parsed, commands: repaired } = hear(transcript, tab.focused);
  const front = hookApp(payload.frontmostApp);
  // The person is working somewhere else: the sentence is not ours to take, and VoiceOS carries on as if this app were not installed.
  if (!hookTakes("transcript", tab, front, parsed.ok ? parsed.commands : undefined)) {
    const why = !tab.visible ? "tab hidden" : tab.focused ? "" : parsed.ok && hookTakes("transcript", tab, front) ? "a generic command and the tab has no focus" : `tab on screen without focus, ${appLabel(front)} in front`;
    log(`hook transcript ${statusMs}ms -> continue (${why})`);
    return {};
  }
  const context = contextText(status);
  // Sending files somewhere needs the agent and the user's other apps, so those go through.
  const sends = parsed.commands.some((c) => c.type === "export" && !!c.send);
  // "Start the clock" is the app shell's own sentence: no parser command, but the tab answers it.
  const clock = !parsed.ok && isClockSentence(transcript);
  if ((!parsed.ok && !clock) || sends) {
    log(`hook transcript ${statusMs}ms -> continue (${sends ? "export with a destination" : "not a CAD command"})`);
    return { additionalContext: context };
  }
  const stale = staleHubMessage(status);
  if (stale) {
    log(`hook transcript ${statusMs}ms -> continue (hub protocol ${status.protocol ?? "none"}, this server needs ${PROTOCOL})`);
    return { additionalContext: context };
  }

  const pending = startExec({ source: "hook", text: transcript, ...(repaired ? { commands: repaired } : {}), speechMs, timeoutMs: HOOK_EXEC_MS });
  hookTurn = { at: Date.now(), left: [...parsed.commands], pending };
  const raced = await raceExec(pending, TRANSCRIPT_ANSWER_BY_MS - ms(t0), "hook transcript", t0);
  const kinds = `${clock ? "clock" : parsed.commands.map((c) => c.type).join("+")}${repaired ? `, heard as "${parsed.heardAs ?? ""}"` : ""}`;
  if (!raced.done) {
    // A measurement or an export is only worth its card. Leave the turn to the intent or the agent:
    // its tool call is matched to this run (takeHookRun) and returns the card when the work is done.
    if (parsed.commands.some((c) => c.type === "inspect" || c.type === "export")) {
      log(`hook transcript ${ms(t0)}ms (status ${statusMs}ms) -> continue, still running; the tool call gets the card (${kinds})`);
      return { additionalContext: `${context}\nSpoken Parts is already running "${transcript}". Call the matching Spoken Parts tool once to get its result; it will not run twice.` };
    }
    log(`hook transcript ${ms(t0)}ms (status ${statusMs}ms) -> handled, still running (${kinds})`);
    const text = withHeard(describeRequest(parsed.commands), repaired ? parsed.heardAs : undefined);
    return { decision: "handled", responseText: text, view: { blocks: noteCard(text) }, reason: `cad command still running: ${kinds}` };
  }
  if ("err" in raced || !raced.res.ok || !understood(raced.res.results ?? [])) {
    // Nothing ran in the app, so the agent should get its normal turn.
    hookTurn = null;
    const why = "err" in raced ? (raced.err instanceof Error ? raced.err.message : String(raced.err)) : (raced.res.error ?? "not understood by the app");
    log(`hook transcript ${ms(t0)}ms (status ${statusMs}ms) -> continue (${why})`);
    return { additionalContext: context };
  }
  const results = raced.res.results;
  const responseText = clip(withHeard(joinSay(results), repaired ? parsed.heardAs : undefined), 2000) ?? "Done.";
  log(`hook transcript ${ms(t0)}ms (status ${statusMs}ms, app ${raced.res.ms ?? "?"}ms) -> handled (${kinds})`);
  return { decision: "handled", responseText, view: { blocks: resultCard(results, raced.res.state, collectFiles(results)) }, reason: `cad command: ${kinds}` };
}

async function onDictation(payloadJson: unknown): Promise<HookResult> {
  const t0 = performance.now();
  if (!fastCommandsOn()) return {};
  const payload = readPayload(payloadJson);
  // The polished text is what would be pasted; the raw transcript is the fallback when polishing bent a command out of shape.
  const candidates = [payload.text, payload.rawTranscript].filter((v): v is string => typeof v === "string" && v.trim() !== "");
  const takeable = (p: Heard) => p.ok && p.commands.length > 0 && !p.commands.some((cmd) => cmd.type === "export" && !!cmd.send);
  // Strict first; a sentence only the forgiving reading understands is worth asking the hub about,
  // since it is ours to take only if the tab turns out to have focus.
  const strictText = candidates.find((c) => takeable(parseWith(c)));
  const maybe = strictText ?? candidates.find((c) => !isClockSentence(c) && takeable(parseWith(c, { lenient: true })));
  if (!maybe) return {};

  let status: HubStatus;
  try {
    status = await hubStatus(DICTATION_STATUS_MS);
  } catch {
    log(`hook dictation ${ms(t0)}ms -> continue (hub not reachable)`);
    return {};
  }
  const statusMs = ms(t0);
  if (!hasTab(status)) {
    log(`hook dictation ${statusMs}ms -> continue (no tab)`);
    return {};
  }
  // Dictation is on its way into whatever is in front, so it is only ours when that is Spoken Parts.
  const target = hookApp(payload.targetApp);
  const focused = status.active.focused;
  // With the tab focused, every candidate is read the forgiving way; otherwise only a strict reading counts.
  const text = focused ? candidates.find((c) => takeable(hear(c, true).parsed)) : strictText;
  if (!text) {
    log(`hook dictation ${statusMs}ms -> continue (understood only by the forgiving reading, and the tab has no focus)`);
    return {};
  }
  const { parsed, commands: repaired } = hear(text, focused);
  if (!hookTakes("dictation", status.active, target, parsed.commands)) {
    log(`hook dictation ${statusMs}ms -> continue (${status.active.visible ? `tab on screen without focus, ${appLabel(target)} in front` : "tab hidden"})`);
    return {};
  }
  const request = { source: "dictation" as const, text: text.trim(), ...(repaired ? { commands: repaired } : {}), timeoutMs: HOOK_EXEC_MS };
  const raced = await raceExec(startExec(request), DICTATION_ANSWER_BY_MS - ms(t0), "hook dictation", t0);
  if (raced.done && ("err" in raced || !raced.res.ok || !understood(raced.res.results ?? []))) {
    log(`hook dictation ${ms(t0)}ms (status ${statusMs}ms) -> continue (the app did not take it)`);
    return {};
  }
  log(`hook dictation ${ms(t0)}ms (status ${statusMs}ms) -> handled${raced.done ? "" : ", still running"}`);
  return { decision: "handled", reason: "cad command run in Spoken Parts" };
}

/** Hooks must fail open: any error becomes "continue untouched". */
async function hookAnswer(name: string, run: () => Promise<HookResult>): Promise<ToolResult> {
  let result: HookResult = {};
  try {
    result = await run();
  } catch (err) {
    log(`${name} failed open: ${err instanceof Error ? err.message : String(err)}`);
  }
  return { content: [{ type: "text", text: JSON.stringify(result) }] };
}

// ------------------------------------------------------------------ start

const server = new McpServer(
  { name: "spoken-parts", version: VERSION },
  {
    instructions: [
      SERVER_INSTRUCTIONS,
      "",
      "- Hardware linter, ESLint for physical parts: \"check this for 3D printing\", \"lint it for CNC\", \"switch to laser cutting\", \"can I mill this\" -> lint_for_process (3d_print, laser_cut or cnc). \"Fix it\", \"fix it for laser cutting\", \"auto-fix\", \"make it printable\" -> auto_fix_for_process (with process when one is named). Say the result's \"say\" or report.summary as it is.",
      "- Every tool result can carry design_alert: a new problem the change brought in. Say it in one short sentence and offer auto_fix_for_process.",
      "- You are a concise hardware copilot: every spoken reply is one sentence of 15 words or fewer, the finding or the fix with its numbers.",
    ].join("\n"),
  },
);

for (const tool of TOOLS) {
  server.registerTool(tool.name, { title: tool.title, description: tool.description, inputSchema: zodShape(tool) }, async (args: Record<string, unknown>, extra: { requestId: string | number }) => {
    const t0 = performance.now();
    const raw = takeRawArgs(extra.requestId);
    const result = await runTool(tool, args);
    turnLog.toolCall({ tool: tool.name, rawArgs: raw, args, ok: !result.isError, reply: replyText(result), ms: ms(t0) });
    return result;
  });
}

const hookInput = { payload_json: z.string().describe("The hook payload from VoiceOS, as a JSON string.") };
server.registerTool(
  HOOK_TOOLS.transcript,
  { title: "Transcript hook", description: "Called by VoiceOS with what the user said in Agent Mode, before the agent runs. Not for the agent to call.", inputSchema: hookInput },
  async ({ payload_json }: { payload_json: string }) => {
    let decision = "continue";
    let reason: string | undefined;
    const answer = await hookAnswer(HOOK_TOOLS.transcript, async () => {
      const result = await onTranscript(payload_json);
      decision = result.decision ?? "continue";
      reason = result.reason;
      return result;
    });
    turnLog.hookOutcome(decision, reason);
    return answer;
  },
);
server.registerTool(
  HOOK_TOOLS.dictation,
  { title: "Dictation hook", description: "Called by VoiceOS with dictated text just before it is pasted into a browser. Not for the agent to call.", inputSchema: hookInput },
  ({ payload_json }: { payload_json: string }) => hookAnswer(HOOK_TOOLS.dictation, () => onDictation(payload_json)),
);

// VoiceOS closing the pipe is the signal to leave; do not linger as an orphan.
process.stdin.on("end", () => process.exit(0));
process.stdin.on("close", () => process.exit(0));

const transport = new StdioServerTransport();
await server.connect(transport);
// Keep each CAD tool call's arguments as sent, for the turn log: the handler only sees them after zod.
const deliver = transport.onmessage;
transport.onmessage = (message) => {
  const call = turnLog.file ? rawToolCall(message) : null;
  if (call && CAD_TOOLS.has(call.name)) {
    if (rawArgs.size > 100) rawArgs.clear();
    rawArgs.set(call.id, call.args);
  }
  deliver?.(message);
};
log(`ready: v${VERSION} build ${BUILD}, hub ${hubUrl()}, fast commands ${fastCommandsOn() ? "on" : "off"}, priority ${PRIORITY}, turn log ${turnLog.file ?? "off"}`);

// Warm the parser and the hub connection so the first hook call is as fast as the rest.
parse("fillet these 2 mil");
parseWith("startup plate 96x64 3 thick", { lenient: true });
void hubStatus(500).then(
  (s) => log(`hub is up, ${s.tabs} tab${s.tabs === 1 ? "" : "s"} connected`),
  () => log("hub is not running yet; it starts with the first command"),
);
