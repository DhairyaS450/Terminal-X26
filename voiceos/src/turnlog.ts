// A record of what VoiceOS's own model does with what the user said.
//
// Each line of the log is one JSON object. For every Agent Mode turn that
// reaches Spoken Parts it keeps the sentence as the transcript hook heard it,
// next to every tool call VoiceOS made for that turn (a fast intent or its
// agent): the arguments exactly as the model sent them, the commands they
// became, and whether those agree with what this app's own parser makes of the
// same sentence. Reading it answers one question: does the VoiceOS model turn
// speech into the right CAD commands?
//
// Only turns this app took part in are written: the hook ran the sentence, or
// a Spoken Parts tool was called after it. Everything else said to VoiceOS
// stays in memory until the next sentence replaces it. The file never leaves
// this computer. The "Keep a command log" preference turns it off; the
// SPOKEN_PARTS_TURN_LOG variable it arrives as may also name another file.

import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse } from "../../src/core/parser";
import { planTool, sameCommand, TURN_LOG_PREF } from "../../src/core/tools";
import type { HookApp } from "../../src/core/tools";
import type { Command } from "../../src/core/types";

export const TURN_LOG_ENV = TURN_LOG_PREF;
/** Past this size the log is moved to <name>.1 (replacing an older one) and a new one is started. */
const MAX_BYTES = 5 * 1024 * 1024;
/** A tool call this long after the sentence is not counted as part of its turn. */
const TURN_MS = 30000;

/** Where the log goes, or null when it is switched off. */
export function turnLogPath(env: Record<string, string | undefined> = process.env): string | null {
  const v = env[TURN_LOG_ENV]?.trim();
  if (v && /^(?:0|off|false|no)$/i.test(v)) return null;
  // A boolean preference arrives as "true"; anything else that is not a switch word is a file.
  if (v && !/^(?:1|on|true|yes)$/i.test(v)) return v;
  return path.join(os.homedir(), ".spoken-parts", "voiceos-turns.jsonl");
}

/**
 * How the model's commands compare with the parser's for the same sentence.
 * - same: the same commands, with the same values where both give one
 * - differs: see `unmatched` and `fields`
 * - parser_no: the parser does not understand the sentence, so there is nothing to compare with; read it yourself
 * - no_commands: the tool is not one that runs commands (open the app, read the state)
 * - no_turn: no sentence in the last 30 s, so the call cannot be put next to one
 */
export type Agreement = "same" | "differs" | "parser_no" | "no_commands" | "no_turn";

export interface FieldDiff {
  type: Command["type"];
  key: string;
  parser: unknown;
  model: unknown;
}

export interface Comparison {
  agreement: Agreement;
  /** Commands one side has and the other has not. */
  unmatched?: { parser: Command[]; model: Command[] };
  /** Values the two sides both give for a matched command, and give differently. */
  fields?: FieldDiff[];
}

/** A value with the keys that only restate a default (missing, null, false) taken out, at every depth. */
function settled(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(settled);
  if (!v || typeof v !== "object") return v;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(v).sort()) {
    const x = (v as Record<string, unknown>)[key];
    if (x !== undefined && x !== null && x !== false) out[key] = settled(x);
  }
  return out;
}

const same = (a: unknown, b: unknown) => JSON.stringify(settled(a)) === JSON.stringify(settled(b));

/** The parser's commands for a sentence against the commands a tool call became. */
export function compareCommands(parser: readonly Command[], model: readonly Command[]): Comparison {
  const left = [...parser];
  const extra: Command[] = [];
  const fields: FieldDiff[] = [];
  for (const cmd of model) {
    const i = left.findIndex((c) => sameCommand(c, cmd));
    if (i < 0) {
      extra.push(cmd);
      continue;
    }
    const [mate] = left.splice(i, 1);
    const p = mate as unknown as Record<string, unknown>;
    const m = cmd as unknown as Record<string, unknown>;
    for (const key of Object.keys(p)) {
      if (key === "type" || p[key] == null || m[key] == null) continue;
      if (!same(p[key], m[key])) fields.push({ type: cmd.type, key, parser: p[key], model: m[key] });
    }
  }
  if (!left.length && !extra.length && !fields.length) return { agreement: "same" };
  const out: Comparison = { agreement: "differs" };
  if (left.length || extra.length) out.unmatched = { parser: left, model: extra };
  if (fields.length) out.fields = fields;
  return out;
}

/** The commands a tool call becomes, as runTool plans them; [] for a tool that runs none. */
export function plannedCommands(tool: string, args: unknown): Command[] | { error: string } {
  try {
    const plan = planTool(tool, args);
    if (plan.kind === "commands") return plan.commands;
    if (plan.kind === "text") return parse(plan.text).commands;
    return [];
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

interface Turn {
  id: string;
  at: number;
  transcript: string;
  front: HookApp | null;
  fastCommands: boolean;
  parser: { ok: boolean; commands: Command[] };
  hook?: { decision: string; reason?: string };
  written: boolean;
  calls: number;
}

export interface ToolCallRecord {
  tool: string;
  /** The arguments as they arrived on the wire, before this server read them. */
  rawArgs: unknown;
  /** The arguments after this server read them (numbers from "20", "M4" to 4, and so on). */
  args: unknown;
  ok: boolean;
  /** What the user was told: the result's sentence or the error. */
  reply: string;
  ms: number;
}

export class TurnLog {
  private turn: Turn | null = null;
  private seq = 0;

  constructor(
    readonly file: string | null,
    private readonly now: () => number = Date.now,
    private readonly onError: (message: string) => void = () => {},
  ) {}

  /** A new sentence from the transcript hook. Kept in memory only, until this app takes part in the turn. */
  startTurn(transcript: string, front: HookApp | null, fastCommands: boolean): void {
    if (!this.file) return;
    const text = transcript.trim();
    if (!text) {
      this.turn = null;
      return;
    }
    const parsed = parse(text);
    this.seq += 1;
    this.turn = {
      id: `${this.now().toString(36)}-${this.seq}`,
      at: this.now(),
      transcript: text,
      front,
      fastCommands,
      parser: { ok: parsed.ok, commands: parsed.commands },
      written: false,
      calls: 0,
    };
  }

  /** What the transcript hook answered. A sentence the hook ran is written; one it passed on waits for a tool call. */
  hookOutcome(decision: string, reason?: string): void {
    const turn = this.turn;
    if (!turn) return;
    turn.hook = reason ? { decision, reason } : { decision };
    if (decision === "handled") this.writeTurn(turn);
  }

  /** A Spoken Parts tool call, put next to the sentence of its turn. */
  toolCall(call: ToolCallRecord): void {
    if (!this.file) return;
    const at = this.now();
    const turn = this.turn && at - this.turn.at <= TURN_MS ? this.turn : null;
    if (turn) {
      this.writeTurn(turn);
      turn.calls += 1;
    }
    const planned = plannedCommands(call.tool, call.args);
    let comparison: Comparison;
    if (!turn) comparison = { agreement: "no_turn" };
    else if (!Array.isArray(planned) || !planned.length) comparison = { agreement: "no_commands" };
    else if (!turn.parser.ok) comparison = { agreement: "parser_no" };
    else comparison = compareCommands(turn.parser.commands, planned);
    this.write({
      kind: "tool",
      at: new Date(at).toISOString(),
      turn: turn?.id ?? null,
      transcript: turn?.transcript ?? null,
      after_ms: turn ? at - turn.at : null,
      // The hook already ran a sentence it answered "handled"; a call after that is the agent asking again.
      hook: turn?.hook ?? null,
      call: turn ? turn.calls : null,
      tool: call.tool,
      raw_args: call.rawArgs,
      args: call.args,
      commands: planned,
      ...comparison,
      ok: call.ok,
      reply: call.reply,
      ms: call.ms,
    });
  }

  private writeTurn(turn: Turn): void {
    if (turn.written) return;
    turn.written = true;
    this.write({
      kind: "turn",
      at: new Date(turn.at).toISOString(),
      turn: turn.id,
      transcript: turn.transcript,
      front: turn.front,
      fast_commands: turn.fastCommands,
      parser: turn.parser,
      hook: turn.hook ?? null,
    });
  }

  private write(entry: Record<string, unknown>): void {
    const file = this.file;
    if (!file) return;
    try {
      mkdirSync(path.dirname(file), { recursive: true });
      try {
        if (statSync(file).size > MAX_BYTES) renameSync(file, `${file}.1`);
      } catch {
        // No file yet.
      }
      appendFileSync(file, `${JSON.stringify(entry)}\n`);
    } catch (err) {
      // The log is for reading later; it must never get in the way of a command.
      this.onError(err instanceof Error ? err.message : String(err));
    }
  }
}

/** The text the user saw for a tool result: its `say`, or the error. */
export function replyText(result: { content: { type: string; text?: string }[]; isError?: boolean }): string {
  // A picture from "look" comes first; the words are the text block.
  const text = result.content.find((c) => c.type === "text")?.text ?? "";
  if (result.isError) return text;
  try {
    const data: unknown = JSON.parse(text);
    if (data && typeof data === "object" && typeof (data as { say?: unknown }).say === "string") return (data as { say: string }).say;
  } catch {
    // Not JSON: fall through.
  }
  return text.slice(0, 500);
}

/** The id and arguments of a tools/call request, from a raw JSON-RPC message; null for anything else. */
export function rawToolCall(message: unknown): { id: string | number; name: string; args: unknown } | null {
  if (!message || typeof message !== "object") return null;
  const m = message as { method?: unknown; id?: unknown; params?: { name?: unknown; arguments?: unknown } };
  if (m.method !== "tools/call" || (typeof m.id !== "string" && typeof m.id !== "number")) return null;
  if (typeof m.params?.name !== "string") return null;
  return { id: m.id, name: m.params.name, args: m.params.arguments ?? {} };
}
