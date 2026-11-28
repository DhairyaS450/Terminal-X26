// The model fallback. The parser runs first and answers in milliseconds; a
// sentence it cannot read ("could you round off the sharp bits a little",
// "在中间打一个M4的孔") goes to Claude instead, which answers by calling the
// same tools the VoiceOS agent uses. Those tool calls become the same
// Commands as everything else, so the session never knows which route ran.
//
// Any OpenAI-compatible endpoint will do (presets in ai-presets.json). Pure
// TypeScript: the browser builds the request, the hub (server/ai.mjs) adds
// the endpoint and the key and calls it, the browser maps the reply back.

import presetFile from "./ai-presets.json";
import { parse } from "./parser";
import type { PartSummary, PointerSummary } from "./protocol";
import { planTool, TOOLS } from "./tools";
import type { Command } from "./types";

/** Tools the model may call. Reading the part and opening the app make no sense from inside the app. */
const SKIP = new Set(["open_app", "get_part_state"]);

/** A tool as the hub hands it on: `parameters` is plain JSON Schema, the shape every OpenAI-compatible endpoint takes. */
export interface AiTool {
  name: string;
  description: string;
  parameters: (typeof TOOLS)[number]["inputSchema"];
}

export const AI_TOOLS: AiTool[] = TOOLS.filter((t) => !SKIP.has(t.name)).map((t) => ({
  name: t.name,
  description: t.description,
  parameters: t.inputSchema,
}));

/** Fixed, so the hub can cache it with the tools. Anything about this part goes in the user message. */
export const AI_SYSTEM = [
  "You turn what a person types or says into actions in Spoken Parts, a small CAD app for flat plates, L-brackets and discs.",
  "The person's words reached you because the app's fast rule-based parser could not read them. They may be vague, wordy, misheard by speech recognition, or in another language.",
  "",
  "How to answer:",
  "- When the request is about the part, call the tools that do it. Several steps are several tool calls, in the order they should run.",
  '- All sizes are millimetres. Convert inches (25.4) and centimetres (10) first. "Half a mil" is 0.5.',
  '- "This", "here", "these" and "that" mean what the person is pointing at or has selected: pass "pointer" and the app resolves it. Never ask for coordinates.',
  '- Use the numbers the person gave. If a request needs a number they did not give and there is no common default (a hole needs a screw size or diameter, an extrude needs a distance), do not guess: call no tool and ask for it in one short question.',
  '- A vague size such as "a bit longer" or "round the corners slightly" may use a small sensible value (5 mm longer, a 2 mm fillet); say the value you chose.',
  "- If the request is not about the part at all, call no tool and say in one short sentence that you only work on the part.",
  "- Prefer the specific tools. Use run_cad_command only for what they cannot express (material, kit, selection), written in the app's short English form, for example \"set the material to steel\".",
  "- Any text you write is shown to the person as the app's reply: one short sentence, in the language they used, no markdown.",
].join("\n");

export interface AiRequest {
  system: string;
  tools: AiTool[];
  /** The part, the pointer and the words: everything that changes per request. */
  user: string;
}

function partLines(part: PartSummary | null, pointer: PointerSummary | null): string[] {
  const lines: string[] = [];
  if (!part || !part.steps.length) lines.push("Part: none yet (the first command has to create one).");
  else {
    const size = part.size ? part.size.map((v) => Math.round(v * 10) / 10).join(" x ") : "unknown";
    lines.push(`Part: ${part.name}, overall ${size} mm, material ${part.material}, kit ${part.kit}.`);
    lines.push("Steps:");
    for (const s of part.steps) lines.push(`  ${s.n}. ${s.title}${s.detail ? ` (${s.detail})` : ""}${s.ok ? "" : " [failed]"}`);
  }
  if (pointer) lines.push(`Pointing at: ${pointer.desc}. Selected: ${pointer.selectedFaces} faces, ${pointer.selectedEdges} edges.`);
  else lines.push("Pointing at: nothing.");
  return lines;
}

/** The request the hub sends on. The person's words go last, after the part they are about. */
export function buildAiRequest(text: string, part: PartSummary | null, pointer: PointerSummary | null): AiRequest {
  const user = [...partLines(part, pointer), "", "The person said:", text.trim()].join("\n");
  return { system: AI_SYSTEM, tools: AI_TOOLS, user };
}

export interface AiToolCall {
  name: string;
  input: unknown;
}

/** What /api/interpret answers with. */
export type AiReply =
  | { ok: true; calls: AiToolCall[]; text: string; model?: string }
  | { ok: false; error: "not_configured" | "unavailable" | "bad_request" | "bad_config" | "bad_reply" | "refused"; message: string };

export type AiOutcome =
  /** `said`: what the model wrote alongside the tool calls (the value it picked for "a bit", say). */
  | { ok: true; commands: Command[]; said: string }
  | { ok: false; say: string };

const NOTHING = "I could not work out a CAD command from that. Say help to see what you can say.";

/** Turn the model's tool calls into Commands. Any call the app refuses stops the whole request. */
export function commandsFromAi(reply: Extract<AiReply, { ok: true }>): AiOutcome {
  const said = reply.text.trim();
  const commands: Command[] = [];
  for (const call of reply.calls) {
    let plan;
    try {
      plan = planTool(call.name, call.input);
    } catch (e) {
      // planTool's messages are written to be read: "screw_size M7 is not a size I have a hole for".
      return { ok: false, say: e instanceof Error && e.message ? e.message : NOTHING };
    }
    if (plan.kind === "commands") commands.push(...plan.commands);
    else if (plan.kind === "text") {
      const parsed = parse(plan.text);
      if (!parsed.ok || !parsed.commands.length) return { ok: false, say: parsed.hint ?? NOTHING };
      commands.push(...parsed.commands);
    }
    // "state" and "open" carry no command.
  }
  if (commands.length) return { ok: true, commands, said };
  return { ok: false, say: said || NOTHING };
}

// ------------------------------------------------------------------ endpoint settings

export interface AiPreset {
  key: string;
  name: string;
  /** OpenAI-compatible base URL: chat/completions and models hang off it. Empty for "custom". */
  baseUrl: string;
  /** Environment variables the hub reads the key from when none is saved. */
  keyEnv: string[];
  /** A model to start with, when the provider has an obvious one. */
  model?: string;
  /** A local server that takes no key. */
  noKey?: boolean;
  /** Where to get a key. */
  keyUrl?: string;
}

export const AI_PRESETS: AiPreset[] = presetFile.presets;

/** "tools": native tool calling. "json": the tools go into the prompt, for models without tool calling. */
export type AiMode = "tools" | "json";

/** GET /api/ai: the settings in force. The key itself never leaves the hub. */
export interface AiConfig {
  ok: true;
  enabled: boolean;
  disabledByEnv: boolean;
  preset: string;
  baseUrl: string;
  model: string;
  mode: AiMode;
  hasKey: boolean;
  /** "saved", or "env OPENAI_API_KEY" and the like. */
  keyFrom: string | null;
  /** Fields an environment variable sets, which the settings cannot change. */
  locked: string[];
  ready: boolean;
  presets: AiPreset[];
}

/** POST /api/ai. `apiKey`: a string sets it, "" clears it, absent keeps it. */
export interface AiConfigPatch {
  enabled?: boolean;
  preset?: string;
  baseUrl?: string;
  model?: string;
  mode?: AiMode;
  apiKey?: string;
}
