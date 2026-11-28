// VoiceOS, as far as an integration can tell: the HookBus (transcript and
// dictation hooks with their hard, shared, fail-open budgets, copied from the
// app's SDK code), the fast-intent selector (an offline matcher over the
// manifest's intents), the confirmation card, and the normal agent (a scripted
// one, or the Claude Code CLI behind --agent).

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { validateGlance } from "../../voiceos/validate.mjs";
import { readTool } from "./lib.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

// From the HookBus in the VoiceOS app (vos-sdk-region.js ~53973).
export const DICTATION_HOOK_BUDGET_MS = 250;
export const TRANSCRIPT_HOOK_BUDGET_MS = 500;
const MIN_CALL_MS = 40;
const CONTEXT_MAX_CHARS_EACH = 2000;
const CONTEXT_MAX_CHARS_TOTAL = 4000;
const RESPONSE_TEXT_MAX_CHARS = 2000;
const UPDATED_TEXT_MAX_CHARS = 8000;

function clipString(value, max) {
  if (typeof value !== "string") return undefined;
  const t = value.trim();
  if (!t) return undefined;
  return t.length > max ? t.slice(0, max) : t;
}

/** parseHookResult from the HookBus: anything unreadable is "no answer". */
export function parseHookResult(raw) {
  if (raw === null || raw === undefined) return null;
  let r;
  try {
    r = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!r || typeof r !== "object" || Array.isArray(r)) return null;
  const decision = r.decision === "block" || r.decision === "handled" ? r.decision : "continue";
  let view;
  if (r.view && typeof r.view === "object" && Array.isArray(r.view.blocks)) view = { blocks: r.view.blocks };
  return {
    decision,
    updatedText: clipString(r.updatedText, UPDATED_TEXT_MAX_CHARS),
    additionalContext: clipString(r.additionalContext, CONTEXT_MAX_CHARS_EACH),
    responseText: clipString(r.responseText, RESPONSE_TEXT_MAX_CHARS),
    view,
    reason: clipString(r.reason, 500),
  };
}

/** matchesAppFilter from the HookBus: an app filter needs a bundle id, which VoiceOS on Windows does not send. */
export function matchesAppFilter(decl, frontmost) {
  if (!decl.apps || decl.apps.length === 0) return true;
  const bundleId = frontmost?.bundleId?.toLowerCase();
  if (!bundleId) return false;
  return decl.apps.some((a) => a.toLowerCase() === bundleId);
}

/**
 * callHookTool from the MCP client manager: a hard timeout, fail-open. An error
 * result or a throw is null; otherwise the raw text content.
 */
async function callHookTool(server, toolName, payloadJson, timeoutMs) {
  if (!server.tools.some((t) => t.name === toolName)) return { raw: null, late: false, error: "not registered" };
  try {
    const result = await server.client.callTool({ name: toolName, arguments: { payload_json: payloadJson } }, undefined, { timeout: Math.max(50, timeoutMs) });
    if (result?.isError) return { raw: null, late: false, error: "error result" };
    const text = Array.isArray(result?.content) ? result.content.find((c) => c?.type === "text" && typeof c.text === "string")?.text : undefined;
    return { raw: text ?? null, late: false };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { raw: null, late: /timed? ?out/i.test(msg), error: msg };
  }
}

// ------------------------------------------------------------------ frontmost apps

/** What getLastExternalActiveWindow gives the HookBus. Windows sends no bundle id. */
export const APPS = {
  chromeWin: { name: "Google Chrome" },
  chromeWinExe: { name: "chrome" },
  chromeMac: { bundleId: "com.google.Chrome", name: "Google Chrome" },
  edgeWin: { name: "Microsoft Edge" },
  siteLocal: { name: "0.1" },
  siteGithub: { name: "github.com" },
  vscodeWin: { name: "Visual Studio Code" },
  vscodeMac: { bundleId: "com.microsoft.VSCode", name: "Code" },
  slackWin: { name: "Slack" },
  explorerWin: { name: "File Explorer" },
};

// ------------------------------------------------------------------ fast intents

const NUM_WORDS = { zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, fifteen: 15, twenty: 20, thirty: 30, forty: 40, fifty: 50 };

/** Both the transcript and the templates are compared in one plain form. */
function norm(text) {
  let t = ` ${String(text).toLowerCase().replace(/[\u2019']/g, "'")} `;
  t = t.replace(/[,!?;:"]/g, " ").replace(/\.(?!\d)|(?<!\d)\./g, " ");
  t = t.replace(/\bhalf an? (?:mil|mm|millimet(?:er|re)s?)\b/g, "0.5 mil").replace(/\ba half\b/g, "0.5");
  t = t.replace(/\b(zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|thirty|forty|fifty)\b/g, (w) => String(NUM_WORDS[w]));
  t = t.replace(/\b(\d+(?:\.\d+)?) ?(?:mm|millimet(?:er|re)s?|mils?)\b/g, "$1 mil");
  t = t.replace(/\b(?:m|em)[ -]?(\d+(?:\.\d+)?)\b/g, "m$1").replace(/\bm ?\{/g, "m{");
  t = t.replace(/(\d) ?x ?(\d)/g, "$1 by $2").replace(/\bx-ray\b|\bx ray\b/g, "xray");
  return t.replace(/\s+/g, " ").trim();
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function compileIntent(intent, tool) {
  const slots = intent.slots ?? {};
  return (intent.utterances?.en ?? []).map((u) => {
    const tpl = norm(u);
    const keys = [];
    let literal = 0;
    const parts = tpl.split(/(\{[A-Za-z_][A-Za-z0-9_]*\})/);
    const src = parts
      .map((p) => {
        const m = /^\{(.+)\}$/.exec(p);
        if (!m) {
          literal += p.replace(/\s/g, "").length;
          return escapeRe(p).replace(/ /g, "\\s*");
        }
        keys.push(m[1]);
        const slot = slots[m[1]] ?? { type: "string" };
        if (slot.type === "number") return "(-?\\d+(?:\\.\\d+)?)(?:\\s*mil)?";
        if (slot.type === "enum") return `(${slot.values.map(escapeRe).join("|")})`;
        return "(.+?)";
      })
      .join("");
    return { intent, tool, keys, literal, re: new RegExp(`^${src}(?:\\s*mil)?$`) };
  });
}

/** Validate final arguments against the tool's input schema, as VoiceOS does before tools/call. */
export function schemaErrors(schema, args) {
  const errors = [];
  const props = schema.properties ?? {};
  for (const req of schema.required ?? []) if (args[req] === undefined) errors.push(`${req} is required`);
  for (const [k, v] of Object.entries(args)) {
    const p = props[k];
    if (!p) {
      errors.push(`${k} is not a property`);
      continue;
    }
    if (p.type === "number" && (typeof v !== "number" || !Number.isFinite(v))) errors.push(`${k} must be a number`);
    if (p.type === "integer" && !Number.isInteger(v)) errors.push(`${k} must be an integer`);
    if (p.type === "string" && typeof v !== "string") errors.push(`${k} must be a string`);
    if (p.type === "boolean" && typeof v !== "boolean") errors.push(`${k} must be a boolean`);
    if (p.enum && !p.enum.includes(v)) errors.push(`${k} must be one of ${p.enum.join(", ")}`);
    if (typeof v === "number" && p.minimum !== undefined && v < p.minimum) errors.push(`${k} below ${p.minimum}`);
    if (typeof v === "number" && p.maximum !== undefined && v > p.maximum) errors.push(`${k} above ${p.maximum}`);
  }
  return errors;
}

export function intentResponse(intent, args) {
  const template = intent.response?.en;
  if (!template) return undefined;
  let missing = false;
  const out = template.replace(/\{([^{}]+)\}/g, (_, k) => {
    if (!Object.prototype.hasOwnProperty.call(args, k)) {
      missing = true;
      return "";
    }
    return String(args[k]);
  });
  return missing ? undefined : out;
}

export function intentMatcher(manifest) {
  const compiled = (manifest.intents ?? []).flatMap((i) => compileIntent(i, manifest.tools.find((t) => t.name === i.tool)));
  return (text) => {
    const said = norm(text);
    let best = null;
    for (const c of compiled) {
      const m = c.re.exec(said);
      if (!m) continue;
      if (best && best.c.literal >= c.literal) continue;
      best = { c, m };
    }
    if (!best) return null;
    const { c, m } = best;
    const args = { ...(c.intent.fixedArgs ?? {}) };
    c.keys.forEach((k, i) => {
      const slot = c.intent.slots?.[k] ?? { type: "string" };
      const prop = c.tool.inputSchema.properties[k];
      const raw = m[i + 1];
      args[k] = slot.type === "number" ? (prop?.type === "integer" ? Math.round(Number(raw)) : Number(raw)) : raw;
    });
    const errors = schemaErrors(c.tool.inputSchema, args);
    return { intent: c.intent, tool: c.tool, args, errors, normalized: said };
  };
}

// ------------------------------------------------------------------ confirmation

/** The bound fields of a manifest confirmation card, as the notch would show them filled in. */
export function boundArgs(confirmation, args) {
  const out = [];
  const walk = (node) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) return node.forEach(walk);
    if (typeof node.bind === "string") {
      const key = /^\{\{(.+)\}\}$/.exec(node.bind)?.[1];
      if (key) out.push({ label: node.label ?? key, key, value: args[key] ?? "" });
    }
    for (const v of Object.values(node)) if (v && typeof v === "object") walk(v);
  };
  walk(confirmation.root);
  return out;
}

// ------------------------------------------------------------------ the host

export class VoiceOS {
  constructor({ manifest, log = () => {} }) {
    this.manifest = manifest;
    this.match = intentMatcher(manifest);
    this.log = log;
    /** What the user answers on the next confirmation card. */
    this.confirm = "approve";
    this.confirmations = [];
  }

  /**
   * runTranscriptHooks. `othersMs` is time another subscribed integration used
   * first: the budget is shared, so ours gets what is left.
   */
  async transcriptHook(server, text, { front, speechMs, sessionId = "sim", othersMs = 0 } = {}) {
    const decl = this.manifest.hooks?.transcript;
    if (!decl || !matchesAppFilter(decl, front)) return { called: false, result: null };
    const remaining = TRANSCRIPT_HOOK_BUDGET_MS - othersMs;
    if (remaining < MIN_CALL_MS) return { called: false, result: null };
    const payload = { hookApiVersion: 1, event: "transcript", transcript: text, source: "voice", detectedLanguage: "en", audioDurationMs: speechMs, sessionId, frontmostApp: front ?? undefined };
    const t0 = performance.now();
    const r = await callHookTool(server, "voiceos_hook_transcript", JSON.stringify(payload), remaining);
    const ms = performance.now() - t0;
    const result = parseHookResult(r.raw);
    return { called: true, ms, late: r.late, error: r.error, raw: r.raw, result, budgetMs: remaining };
  }

  /** runDictationHooks: returns whether the text was consumed, and what would be pasted. */
  async dictationHook(server, text, { target, rawTranscript } = {}) {
    const decl = this.manifest.hooks?.dictation;
    if (!decl || !matchesAppFilter(decl, target)) return { called: false, consumed: false, pasted: text };
    const payload = { hookApiVersion: 1, event: "dictation", text, rawTranscript: rawTranscript ?? text, detectedLanguage: "en", targetApp: target ?? undefined };
    const t0 = performance.now();
    const r = await callHookTool(server, "voiceos_hook_dictation", JSON.stringify(payload), DICTATION_HOOK_BUDGET_MS);
    const ms = performance.now() - t0;
    const result = parseHookResult(r.raw);
    if (result && (result.decision === "handled" || result.decision === "block")) return { called: true, ms, late: r.late, consumed: true, pasted: null, result };
    return { called: true, ms, late: r.late, consumed: false, pasted: result?.updatedText ?? text, result };
  }

  /** Call a tool the way the host does after the agent or an intent picked it: confirmation first, if the tool has one. */
  async callTool(server, name, args) {
    const def = this.manifest.tools.find((t) => t.name === name);
    if (def?.confirmation) {
      const card = boundArgs(def.confirmation, args);
      const decision = this.confirm;
      this.confirm = "approve";
      this.confirmations.push({ tool: name, card, decision });
      this.log(`    confirm ${name}: ${card.map((f) => `${f.label}=${JSON.stringify(f.value)}`).join(", ")} -> ${decision}`);
      if (decision === "decline") return { declined: true, ms: 0, isError: true, text: "Declined in the confirmation card.", json: null, blocks: null };
    }
    const t0 = performance.now();
    const raw = await server.client.callTool({ name, arguments: args }, undefined, { timeout: 60000 });
    const ms = performance.now() - t0;
    const r = readTool(raw);
    const blocks = r.json?._voiceos_glance?.blocks ?? null;
    return { ...r, ms, blocks, glance: blocks ? validateGlance(blocks) : null };
  }

  /**
   * One Agent Mode turn: the transcript hook, then a fast intent, then the
   * agent. `agent` is a function (server, text, context) => tool calls made,
   * standing in for the model.
   */
  async agentTurn(server, text, { front, speechMs, othersMs = 0, agent } = {}) {
    const turn = { text, stage: "none", hook: null, intent: null, calls: [], responseText: "", blocks: null, glance: null, context: undefined };
    const hook = await this.transcriptHook(server, text, { front, speechMs, othersMs });
    turn.hook = hook;
    const res = hook.result;
    if (res && (res.decision === "handled" || res.decision === "block")) {
      turn.stage = "hook";
      turn.responseText = res.responseText ?? "";
      turn.blocks = res.view?.blocks ?? null;
      turn.glance = turn.blocks ? validateGlance(turn.blocks) : null;
      return turn;
    }
    turn.context = res?.additionalContext ? res.additionalContext.slice(0, CONTEXT_MAX_CHARS_TOTAL) : undefined;
    const said = res?.updatedText ?? text;
    const m = this.match(said);
    if (m && !m.errors.length) {
      turn.stage = "intent";
      turn.intent = { name: m.intent.name, tool: m.tool.name, args: m.args };
      const r = await this.callTool(server, m.tool.name, m.args);
      turn.calls.push({ tool: m.tool.name, args: m.args, ...r });
      turn.responseText = !r.isError ? (intentResponse(m.intent, m.args) ?? r.json?.say ?? "") : (r.text ?? "");
      turn.blocks = r.blocks;
      turn.glance = r.glance;
      return turn;
    }
    if (m && m.errors.length) turn.intentRejected = { name: m.intent.name, errors: m.errors };
    if (!agent) return turn;
    turn.stage = "agent";
    const calls = await agent(server, said, turn.context);
    turn.calls.push(...calls);
    const last = calls[calls.length - 1];
    turn.responseText = last?.json?.say ?? last?.text ?? "";
    turn.blocks = last?.blocks ?? null;
    turn.glance = last?.glance ?? null;
    return turn;
  }
}

/** A scripted stand-in for the model: the tool calls a capable agent makes for this sentence. */
export function scriptedAgent(vos, plan) {
  return async (server) => {
    const out = [];
    for (const [name, args] of plan ?? []) out.push({ tool: name, args, ...(await vos.callTool(server, name, args)) });
    return out;
  };
}

// ------------------------------------------------------------------ the Claude stand-in

export const CLAUDE = process.env.SIM_CLAUDE || join(homedir(), ".local", "bin", process.platform === "win32" ? "claude.exe" : "claude");

const SYSTEM = [
  "You are VoiceOS, a desktop voice assistant. The user speaks; you act through the tools you have and answer in one or two short spoken sentences.",
  "The user is working in Spoken Parts, a voice CAD app open in their browser. They point with the mouse while they talk: keep \"this\", \"here\" and \"these\" as pointer references; the app knows what is under the cursor.",
  "Call the tools needed to do what was asked, once each. Do not ask follow-up questions when the request is clear. Never claim something was sent or done unless a tool result says so.",
].join(" ");

/**
 * One agent turn by the Claude Code CLI: print mode, a small MCP config with
 * only the relay (which launches the real integration server with VoiceOS's
 * bun), only this server's non-hook tools allowed.
 */
export async function claudeTurn({ text, context, prefs, confirm = "approve", model, workDir, toolNames, hubPort, timeoutMs = 180000 }) {
  mkdirSync(workDir, { recursive: true });
  const logFile = join(workDir, `relay-${Date.now()}.jsonl`);
  rmSync(logFile, { force: true });
  const config = join(workDir, "mcp.json");
  writeFileSync(
    config,
    JSON.stringify({
      mcpServers: {
        "spoken-parts": {
          command: process.execPath,
          args: [join(HERE, "relay.mjs")],
          env: { SIM_RELAY_LOG: logFile, SIM_CONFIRM: confirm, SIM_PREFS: JSON.stringify(prefs ?? {}), SIM_HUB_PORT: String(hubPort ?? "") },
        },
      },
    }),
  );
  const prompt = context ? `${text}\n\n<context source="Spoken Parts">\n${context}\n</context>` : text;
  const allowed = toolNames.map((n) => `mcp__spoken-parts__${n}`);
  const args = [
    "-p",
    prompt,
    "--model",
    model,
    "--strict-mcp-config",
    "--mcp-config",
    config,
    "--allowedTools",
    allowed.join(","),
    "--tools",
    "",
    "--system-prompt",
    SYSTEM,
    "--output-format",
    "stream-json",
    "--verbose",
    "--no-session-persistence",
  ];
  const t0 = performance.now();
  const out = await new Promise((resolve) => {
    const child = spawn(CLAUDE, args, { cwd: workDir, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: String(err) });
    });
  });
  const ms = performance.now() - t0;
  const events = out.stdout
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
  const toolUses = [];
  let final = "";
  for (const e of events) {
    if (e.type === "assistant") for (const c of e.message?.content ?? []) if (c.type === "tool_use") toolUses.push({ name: String(c.name).replace(/^mcp__spoken-parts__/, ""), input: c.input });
    if (e.type === "result") final = e.result ?? "";
  }
  const relay = existsSync(logFile)
    ? readFileSync(logFile, "utf8")
        .split(/\r?\n/)
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : [];
  return { ms, code: out.code, final, toolUses, relay, stderr: out.stderr.slice(-1500), rawTail: out.stdout.slice(-1500) };
}
