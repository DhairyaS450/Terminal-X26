// The hub's side of the model fallback (see src/core/ai.ts). One client for
// every provider: anything that speaks the OpenAI chat-completions API
// (OpenAI, Gemini, Claude, OpenRouter, Groq, DeepSeek, Ollama, LM Studio,
// a personal server ...). The browser builds the prompt and the tools; this
// adds the endpoint and the key, which never go back to the page, calls the
// model once and hands back the tool calls. Nothing is fed back to the model.
//
// Settings live in ~/.spoken-parts/ai.json (Settings -> AI in the app writes
// it). Environment variables win over the file:
//   SPOKEN_PARTS_AI=off          turn the fallback off
//   SPOKEN_PARTS_AI_PRESET       a preset key from src/core/ai-presets.json
//   SPOKEN_PARTS_AI_BASE_URL     e.g. https://api.openai.com/v1
//   SPOKEN_PARTS_AI_MODEL        model name as the endpoint knows it
//   SPOKEN_PARTS_AI_KEY          the API key
//   SPOKEN_PARTS_AI_CONFIG       another settings file
// A preset also takes its provider's usual variable (OPENAI_API_KEY, GEMINI_API_KEY ...).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const PRESETS = JSON.parse(fs.readFileSync(new URL("../src/core/ai-presets.json", import.meta.url), "utf8")).presets;
const MODES = new Set(["tools", "json"]);
const TIMEOUT_MS = 25000;
const MODELS_TIMEOUT_MS = 10000;
const MAX_TOOLS = 32;
const MAX_TEXT = 40000;

const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v) => (typeof v === "string" ? v.trim() : "");

// ------------------------------------------------------------------ settings

function configFile(env = process.env) {
  return env.SPOKEN_PARTS_AI_CONFIG ? path.resolve(env.SPOKEN_PARTS_AI_CONFIG) : path.join(os.homedir(), ".spoken-parts", "ai.json");
}

function readSaved(env = process.env) {
  try {
    const raw = JSON.parse(fs.readFileSync(configFile(env), "utf8"));
    return isObject(raw) ? raw : {};
  } catch {
    return {};
  }
}

export function aiDisabled(env = process.env) {
  return /^(?:0|off|false|no)$/i.test(env.SPOKEN_PARTS_AI ?? "");
}

const presetOf = (key) => PRESETS.find((p) => p.key === key);

/** The settings in force: the file, then the environment on top, then the preset's defaults. */
function effective(env = process.env) {
  const saved = readSaved(env);
  const locked = [];
  const pick = (field, envName) => {
    const fromEnv = str(env[envName]);
    if (fromEnv) {
      locked.push(field);
      return fromEnv;
    }
    return str(saved[field]);
  };
  const preset = pick("preset", "SPOKEN_PARTS_AI_PRESET");
  const p = presetOf(preset);
  const baseUrl = pick("baseUrl", "SPOKEN_PARTS_AI_BASE_URL") || p?.baseUrl || "";
  const model = pick("model", "SPOKEN_PARTS_AI_MODEL") || p?.model || "";
  const mode = MODES.has(saved.mode) ? saved.mode : "tools";

  let key = "";
  let keyFrom = null;
  if (str(env.SPOKEN_PARTS_AI_KEY)) {
    key = str(env.SPOKEN_PARTS_AI_KEY);
    keyFrom = "env SPOKEN_PARTS_AI_KEY";
    locked.push("apiKey");
  } else if (str(saved.apiKey)) {
    key = str(saved.apiKey);
    keyFrom = "saved";
  } else {
    for (const name of p?.keyEnv ?? []) {
      if (str(env[name])) {
        key = str(env[name]);
        keyFrom = `env ${name}`;
        break;
      }
    }
  }
  const enabled = !aiDisabled(env) && saved.enabled !== false;
  const needsKey = !p?.noKey;
  const ready = enabled && !!baseUrl && !!model && (!!key || !needsKey || preset === "custom");
  return { enabled, preset, baseUrl, model, mode, key, keyFrom, locked, ready, needsKey };
}

/** What the page may see: everything but the key. */
export function publicConfig(env = process.env) {
  const c = effective(env);
  return {
    ok: true,
    enabled: c.enabled,
    disabledByEnv: aiDisabled(env),
    preset: c.preset,
    baseUrl: c.baseUrl,
    model: c.model,
    mode: c.mode,
    hasKey: !!c.key,
    keyFrom: c.keyFrom,
    locked: c.locked,
    ready: c.ready,
    presets: PRESETS,
  };
}

function validUrl(raw) {
  try {
    const u = new URL(raw);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Saves the settings the page sent. `apiKey`: a string sets it, "" or null
 * clears it, absent keeps the saved one. Returns { ok, config } or { ok: false, message }.
 */
export function saveConfig(body, env = process.env) {
  if (!isObject(body)) return { ok: false, message: "The body must be a JSON object." };
  const saved = readSaved(env);
  const next = { ...saved };
  if ("enabled" in body) {
    if (typeof body.enabled !== "boolean") return { ok: false, message: "enabled must be true or false." };
    next.enabled = body.enabled;
  }
  if ("preset" in body) {
    const preset = str(body.preset);
    if (preset && !presetOf(preset)) return { ok: false, message: `Unknown preset "${preset}".` };
    next.preset = preset;
  }
  if ("baseUrl" in body) {
    const baseUrl = str(body.baseUrl).replace(/\/+$/, "");
    if (baseUrl && (!validUrl(baseUrl) || baseUrl.length > 500)) return { ok: false, message: "The base URL must be an http or https address." };
    next.baseUrl = baseUrl;
  }
  if ("model" in body) {
    const model = str(body.model);
    if (model.length > 200) return { ok: false, message: "The model name is too long." };
    next.model = model;
  }
  if ("mode" in body) {
    if (!MODES.has(body.mode)) return { ok: false, message: 'mode must be "tools" or "json".' };
    next.mode = body.mode;
  }
  if ("apiKey" in body) {
    if (body.apiKey === null || body.apiKey === "") delete next.apiKey;
    else if (typeof body.apiKey !== "string" || body.apiKey.length > 2000 || /\s/.test(body.apiKey.trim())) return { ok: false, message: "The API key does not look like a key." };
    else next.apiKey = body.apiKey.trim();
  }
  const file = configFile(env);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // The file holds a key: readable by this user only (ignored on Windows, where the home folder is already private).
    fs.writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  } catch (err) {
    return { ok: false, message: `Could not save ${file}: ${err?.message ?? err}` };
  }
  return { ok: true, config: publicConfig(env) };
}

// ------------------------------------------------------------------ calls

function endpoint(base, route) {
  return `${base.replace(/\/+$/, "")}/${route}`;
}

function headers(key) {
  const h = { "content-type": "application/json", accept: "application/json" };
  if (key) h.authorization = `Bearer ${key}`;
  return h;
}

/** The endpoint's own error text, which is usually the most useful thing to show. */
async function errorText(res) {
  const raw = await res.text().catch(() => "");
  try {
    const body = JSON.parse(raw);
    const e = Array.isArray(body) ? body[0]?.error : body.error;
    const msg = typeof e === "string" ? e : e?.message ?? body.message;
    if (typeof msg === "string" && msg) return msg.slice(0, 300);
  } catch {
    // Not JSON.
  }
  return raw.replace(/\s+/g, " ").trim().slice(0, 300);
}

function failure(status, error, message) {
  return { status, reply: { ok: false, error, message } };
}

async function post(c, route, body, timeoutMs) {
  let res;
  try {
    res = await fetch(endpoint(c.baseUrl, route), { method: "POST", headers: headers(c.key), body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    if (err?.name === "TimeoutError") return { error: failure(504, "unavailable", `The AI endpoint did not answer within ${Math.round(timeoutMs / 1000)} s.`) };
    return { error: failure(502, "unavailable", `Could not reach ${c.baseUrl}: ${err?.cause?.code ?? err?.message ?? err}`) };
  }
  if (!res.ok) {
    const text = await errorText(res);
    const detail = text ? `: ${text}` : "";
    if (res.status === 401 || res.status === 403) return { error: failure(503, "not_configured", `The endpoint refused the API key (${res.status})${detail}`) };
    if (res.status === 404) return { error: failure(502, "bad_config", `Not found (404). Check the base URL and the model name${detail}`) };
    if (res.status === 429) return { error: failure(429, "unavailable", `The AI endpoint is rate limiting (429)${detail}`) };
    return { error: failure(502, res.status === 400 ? "bad_request" : "unavailable", `The AI endpoint answered ${res.status}${detail}`) };
  }
  try {
    return { data: await res.json() };
  } catch {
    return { error: failure(502, "bad_reply", "The AI endpoint did not answer with JSON.") };
  }
}

/** Message content as text: a string, or (some servers) a list of parts. */
function contentText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((p) => (typeof p === "string" ? p : typeof p?.text === "string" ? p.text : "")).join("");
  return "";
}

function parseArgs(raw) {
  if (isObject(raw)) return raw;
  if (typeof raw !== "string" || !raw.trim()) return {};
  return JSON.parse(raw);
}

/** For models without tool calling: the tools go into the prompt and the answer comes back as JSON. */
function jsonModePrompt(system, tools) {
  const list = tools.map((t) => `- ${t.name}: ${t.description}\n  arguments (JSON Schema): ${JSON.stringify(t.parameters)}`).join("\n");
  return [
    system,
    "",
    "You cannot call tools directly. Answer with one JSON object and nothing else, in this shape:",
    '{"calls": [{"tool": "<tool name>", "arguments": {...}}], "reply": "<one short sentence, or empty>"}',
    'Use "calls": [] when no tool fits. The tools:',
    list,
  ].join("\n");
}

function parseJsonAnswer(text) {
  const from = text.indexOf("{");
  const to = text.lastIndexOf("}");
  if (from < 0 || to < from) return null;
  try {
    const body = JSON.parse(text.slice(from, to + 1));
    if (!isObject(body)) return null;
    const calls = (Array.isArray(body.calls) ? body.calls : [])
      .filter((c) => isObject(c) && typeof (c.tool ?? c.name) === "string")
      .map((c) => ({ name: c.tool ?? c.name, input: isObject(c.arguments) ? c.arguments : isObject(c.args) ? c.args : {} }));
    return { calls, text: typeof body.reply === "string" ? body.reply : "" };
  } catch {
    return null;
  }
}

/** Checks an /api/interpret body (an AiRequest). Returns { ok, system, tools, user } or { ok: false, message }. */
export function validateInterpret(body) {
  if (!isObject(body)) return { ok: false, message: "The body must be a JSON object." };
  const { system, tools, user } = body;
  if (typeof system !== "string" || !system || system.length > MAX_TEXT) return { ok: false, message: "system must be a non-empty string." };
  if (typeof user !== "string" || !user.trim() || user.length > MAX_TEXT) return { ok: false, message: "user must be a non-empty string." };
  if (!Array.isArray(tools) || !tools.length || tools.length > MAX_TOOLS) return { ok: false, message: `tools must be 1 to ${MAX_TOOLS} tools.` };
  for (const t of tools) {
    if (!isObject(t) || typeof t.name !== "string" || typeof t.description !== "string" || !isObject(t.parameters)) {
      return { ok: false, message: "Each tool needs a name, a description and parameters." };
    }
  }
  return { ok: true, system, user, tools: tools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters })) };
}

/** One model call. Resolves { status, reply } with an AiReply (src/core/ai.ts); never throws. */
export async function interpret(request, env = process.env) {
  const c = effective(env);
  if (!c.enabled) return failure(503, "not_configured", aiDisabled(env) ? "The AI fallback is turned off (SPOKEN_PARTS_AI=off)." : "The AI fallback is turned off in Settings.");
  if (!c.ready) return failure(503, "not_configured", "No AI endpoint is set up. Open Settings and fill in the AI section.");

  const json = c.mode === "json";
  const body = {
    model: c.model,
    messages: [
      { role: "system", content: json ? jsonModePrompt(request.system, request.tools) : request.system },
      { role: "user", content: request.user },
    ],
  };
  if (!json) {
    body.tools = request.tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } }));
    body.tool_choice = "auto";
  }

  const { data, error } = await post(c, "chat/completions", body, TIMEOUT_MS);
  if (error) {
    if (!json && error.reply.error === "bad_request" && /tool|function/i.test(error.reply.message)) {
      error.reply.message += ' This model may not support tool calling: set Tool calling to "JSON prompt" in Settings.';
    }
    return error;
  }
  const choice = Array.isArray(data?.choices) ? data.choices[0] : null;
  const message = choice?.message;
  if (!isObject(message)) return failure(502, "bad_reply", "The AI endpoint answered without a message.");
  // A cut-off answer may hold a half-written call: run nothing from it.
  if (choice.finish_reason === "length") return failure(502, "bad_reply", "The AI's answer was cut off. Try a shorter request.");
  if (choice.finish_reason === "content_filter") return failure(200, "refused", "The AI declined that request.");

  const text = contentText(message.content).trim();
  if (json) {
    const parsed = parseJsonAnswer(text);
    if (!parsed) return failure(502, "bad_reply", "The AI did not answer with the JSON it was asked for.");
    return { status: 200, reply: { ok: true, calls: parsed.calls, text: parsed.text.trim(), model: data.model ?? c.model } };
  }
  const calls = [];
  for (const call of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
    const fn = call?.function;
    if (!isObject(fn) || typeof fn.name !== "string") continue;
    try {
      calls.push({ name: fn.name, input: parseArgs(fn.arguments) });
    } catch {
      return failure(502, "bad_reply", `The AI sent arguments for ${fn.name} that are not valid JSON.`);
    }
  }
  return { status: 200, reply: { ok: true, calls, text, model: data.model ?? c.model } };
}

/** The models the endpoint offers (GET /models), for the settings picker. */
export async function listModels(env = process.env) {
  const c = effective(env);
  if (!c.baseUrl) return failure(400, "bad_config", "Set a base URL first.");
  let res;
  try {
    res = await fetch(endpoint(c.baseUrl, "models"), { headers: headers(c.key), signal: AbortSignal.timeout(MODELS_TIMEOUT_MS) });
  } catch (err) {
    return failure(502, "unavailable", `Could not reach ${c.baseUrl}: ${err?.cause?.code ?? err?.message ?? err}`);
  }
  if (!res.ok) {
    const text = await errorText(res);
    return failure(502, res.status === 401 || res.status === 403 ? "not_configured" : "unavailable", `Listing models failed (${res.status})${text ? `: ${text}` : ""}`);
  }
  let data;
  try {
    data = await res.json();
  } catch {
    return failure(502, "bad_reply", "The model list is not JSON.");
  }
  const rows = Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : [];
  // Gemini names its models "models/gemini-..."; its chat endpoint takes the bare name.
  const models = [...new Set(rows.map((m) => (typeof m === "string" ? m : str(m?.id ?? m?.name))).filter(Boolean).map((id) => id.replace(/^models\//, "")))].sort();
  return { status: 200, reply: { ok: true, models } };
}
