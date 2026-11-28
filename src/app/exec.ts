// The one execution path. Typing, dictation, toolbar clicks, VoiceOS agent
// tools, fast intents and hooks all arrive here as an ExecRequest and leave
// as the same results, so nothing can behave differently by route.

import { buildAiRequest, commandsFromAi } from "../core/ai";
import { parse } from "../core/parser";
import type { ParseResult } from "../core/parser";
import type { ExecRequest, PartSummary, WireFile, WireResult } from "../core/protocol";
import { summarize } from "../core/protocol";
import type { Command, ExecResult, PointerContext, UiEffect } from "../core/types";
import { NO_POINTER } from "../core/types";
import { chipsFor, flashLabel, usesPointer } from "./chips";
import { deliver } from "./files";
import { takeSnapshot } from "./snapshot";
import { KERNEL_TIMEOUT, START_FAILED } from "../kernel/client";
import { closestPhrases, FIRST_SENTENCE } from "./phrases";
import type { Suggestion } from "./phrases";
import { clockCommand, countSentence, stopRace } from "./race";
import { interpret } from "./ai";
import { getViewport, pointerSummary, session } from "./runtime";
import { SIZES } from "./viewport/theme";
import type { Origin } from "./store";
import type { ViewportApi } from "./viewport-api";
import { busy, closeCard, newId, pushTranscript, setBar, setView, showCard, toast, useApp } from "./store";

export interface ExecOptions {
  /** How the UI labels it. Defaults to the request's source. */
  origin?: Origin;
  /** Run without touching the command bar, transcript or toasts (keyboard shortcuts). */
  silent?: boolean;
  /** Look this far back for what the mouse pointed at, instead of the default for the source. */
  pointerWindowMs?: number;
  /** Epoch ms after which the caller has given up: the request is answered without running. */
  deadline?: number;
}

export interface ExecOutcome {
  results: WireResult[];
  state: PartSummary;
}

const NOT_A_COMMAND = "I did not catch a CAD command in that. Say help to see what you can say.";
/** Only the VoiceOS agent can hand a file on to a channel or a person. */
const CAN_SEND: ReadonlySet<string> = new Set(["agent"]);
const HELP = /^(?:help|help me|what can i say|what do i say|what can you do|show (?:me )?what i can say|(?:show|open) (?:the )?(?:help|list|cheat sheet|commands))$/;
const HIDE_HELP = /^(?:(?:hide|close) (?:the )?(?:help|list|cheat sheet|commands))$/;
const QUIET_TYPES: ReadonlySet<string> = new Set(["view", "display", "section", "zoom", "spin", "orbit", "select"]);
/** Answers the linter HUD shows by itself: their cards go to VoiceOS only. */
const HUD_TYPES: ReadonlySet<string> = new Set(["check", "process"]);
/**
 * Where a sentence the parser cannot read is handed to the AI: words typed or
 * dictated into the command bar. The VoiceOS agent already is a model, and the
 * hook must leave sentences meant for other apps alone.
 */
const AI_SOURCES: ReadonlySet<string> = new Set(["typed", "dictation"]);

/**
 * Agent tools and fast intents arrive after a model has thought about the
 * sentence, with no word of how long it took to say. Without a pointer mark
 * they look back this far for where the mouse rested.
 */
const LATE_WINDOW_MS = 8000;
/** A pointer mark older than this no longer describes the sentence being run. */
const MARK_TTL_MS = 60000;
/** Pause between the last word and the mark reaching this tab, on top of the speech itself. */
const MARK_LEAD_MS = 1200;
const MARK_DEFAULT_SPEECH_MS = 2500;

/**
 * Parse words the person said or typed to this app: into its command bar, or
 * sent to its tab by the hub. They are clearly meant for the app, so the
 * parser forgives misheard, dropped and extra words ("startup plate" for
 * "start a plate") and says, in heardAs, what it understood.
 */
export function parseSpoken(text: string): ParseResult & { heardAs?: string } {
  const lenient = parse as (raw: string, opts?: { lenient?: boolean }) => ParseResult & { heardAs?: string };
  return lenient(text, { lenient: true });
}

/** What to offer when nothing was understood: the closest phrases, or a way to start. */
export function suggestionsFor(text: string): Suggestion[] {
  const close = closestPhrases(text, 2);
  if (close.length) return close;
  const hasPart = useApp.getState().part.hasPart;
  return [{ text: hasPart ? "hole here, M4" : FIRST_SENTENCE, pointer: hasPart }, { text: "what can I say", pointer: false }];
}

let chain: Promise<unknown> = Promise.resolve();

/** Run jobs strictly one after another so two commands never interleave. */
export function enqueue<T>(job: () => Promise<T>): Promise<T> {
  const run = chain.then(job, job);
  chain = run.catch(() => undefined);
  return run;
}

export function handleExec(req: ExecRequest & { at?: number }, opts: ExecOptions = {}): Promise<ExecOutcome> {
  return enqueue(() => {
    // The caller was already told this failed; running it now would surprise the person.
    if (opts.deadline && Date.now() > opts.deadline) {
      return Promise.resolve({
        results: [{ ok: false, type: "unknown", say: "That came in too late, so it was not run. Say it again if you still want it.", changed: false }],
        state: safeSummary(),
      });
    }
    return execNow(req, opts);
  });
}

/** A drawing hiccup must never turn a command that worked into one that failed. */
function onViewport(run: (vp: ViewportApi) => void): void {
  const vp = getViewport();
  if (!vp) return;
  try {
    run(vp);
  } catch (e) {
    console.error("viewport:", e);
  }
}

function pointerNow(windowMs: number): PointerContext {
  const vp = getViewport();
  if (!vp) return NO_POINTER;
  try {
    return vp.getPointer(windowMs);
  } catch (e) {
    console.error("viewport:", e);
    return NO_POINTER;
  }
}

// ------------------------------------------------------------- pointer mark

let pointerMark: { ptr: PointerContext; at: number } | null = null;

/**
 * "The person just finished a sentence." Remember what the mouse was saying
 * while they spoke, because the tool call that acts on it lands seconds
 * later, when the mouse has long moved on.
 */
export function markPointer(speechMs?: number, sentAt?: number): void {
  const spoke = typeof speechMs === "number" && Number.isFinite(speechMs) && speechMs > 0 ? speechMs : MARK_DEFAULT_SPEECH_MS;
  // The hub stamps the mark; whatever it took to get here is more looking back.
  const travel = typeof sentAt === "number" ? Math.min(3000, Math.max(0, Date.now() - sentAt)) : 0;
  pointerMark = { ptr: pointerNow(Math.min(30000, spoke) + MARK_LEAD_MS + travel), at: Date.now() };
}

/** Face and edge numbers in a mark belong to the solid it was taken on. */
export function dropPointerMark(): void {
  pointerMark = null;
}

function pointerFor(req: ExecRequest, text: string, opts: ExecOptions): PointerContext {
  if (opts.pointerWindowMs !== undefined) return pointerNow(opts.pointerWindowMs);
  if (req.usePointerMark && pointerMark && Date.now() - pointerMark.at < MARK_TTL_MS) {
    const marked = pointerMark.ptr;
    const selected = marked.selection.faces.length + marked.selection.edges.length > 0;
    if (marked.hover && selected) return marked;
    // Where the mark is silent (nothing was pointed at, or nothing selected,
    // while the person spoke) the mouse as it is now is the best there is.
    const live = pointerNow(LATE_WINDOW_MS);
    return { hover: marked.hover ?? live.hover, selection: selected ? marked.selection : live.selection };
  }
  switch (req.source) {
    case "agent":
    case "intent":
      return pointerNow(LATE_WINDOW_MS);
    case "dictation":
    case "hook": {
      // People point first and then finish the sentence, so look back over the
      // time it took to say it, plus the pause before the words arrived.
      const words = text ? text.split(/\s+/).length : 0;
      const spoken = req.speechMs ?? 350 * words;
      return pointerNow(Math.min(12000, Math.max(0, spoken + MARK_LEAD_MS)));
    }
    default:
      return pointerNow(req.usePointerMark ? LATE_WINDOW_MS : 0);
  }
}

// ---------------------------------------------------- one sentence, two routes

/**
 * When the dictation hook answers late, VoiceOS also pastes the sentence into
 * the command bar. The same words then arrive twice, once through the hub and
 * once through the field, and must run once.
 */
export type VoiceRoute = "bar" | "hub";

interface VoiceRun {
  route: VoiceRoute;
  key: string;
  /** When it started, then when it finished. */
  at: number;
  done: boolean;
  used: boolean;
  outcome: Promise<ExecOutcome>;
}

const TWIN_MS = 4000;
/**
 * An echo lands while its twin is still running or just after. The same words
 * arriving once the first run has finished and been on screen longer than this
 * were said again on purpose.
 */
const ECHO_AFTER_DONE_MS = 1500;
const voiceRuns: VoiceRun[] = [];

/**
 * What makes two arrivals the same sentence. The hook is handed the raw
 * transcript and the paste may be the tidied one ("two mil" and "2 mm"), so
 * sentences that parse are compared by what they mean, the rest by their words.
 */
function sentenceKey(text: string): string {
  const words = text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
  if (!words) return "";
  try {
    const parsed = parseSpoken(text);
    if (parsed.ok && parsed.commands.length) return `means ${JSON.stringify(parsed.commands)}`;
  } catch {
    // The words alone will do.
  }
  return `says ${words}`;
}

/**
 * The same sentence run by the other route a moment ago, if any. `arrivedAt`
 * is when this copy of the words first showed up: for a paste, the first
 * keystroke of the burst rather than the end of the quiet time.
 */
export function voiceTwin(route: VoiceRoute, text: string, arrivedAt = Date.now()): Promise<ExecOutcome> | null {
  const key = sentenceKey(text);
  if (!key) return null;
  const now = Date.now();
  for (let i = voiceRuns.length - 1; i >= 0; i--) {
    const run = voiceRuns[i];
    if (run.done && now - run.at > TWIN_MS) voiceRuns.splice(i, 1);
  }
  // One echo per sentence: saying the same thing again on purpose still works.
  const twin = voiceRuns.find((run) => run.route !== route && run.key === key && !run.used && (!run.done || arrivedAt - run.at < ECHO_AFTER_DONE_MS));
  if (!twin) return null;
  twin.used = true;
  return twin.outcome;
}

/** Run a spoken sentence and remember it, so its echo on the other route can be recognised. */
export function runVoice(route: VoiceRoute, req: ExecRequest & { at?: number }, opts: ExecOptions = {}): Promise<ExecOutcome> {
  const outcome = handleExec(req, opts);
  const key = sentenceKey(req.text ?? "");
  if (key) {
    const run: VoiceRun = { route, key, at: Date.now(), done: false, used: false, outcome };
    voiceRuns.push(run);
    const finish = () => {
      run.done = true;
      run.at = Date.now();
    };
    outcome.then(finish, finish);
  }
  return outcome;
}

// ------------------------------------------------------------------ effects

function applyEffect(e: UiEffect): void {
  onViewport((vp) => vp.applyEffect(e));
  const view = useApp.getState().view;
  switch (e.ui) {
    case "display": {
      if (e.mode === "dimensions" || e.mode === "grid") {
        const on = e.on ?? !view[e.mode];
        // Stated outright as well, so the toolbar and the viewport cannot drift apart on a toggle.
        const mode = e.mode;
        onViewport((vp) => vp.setOptions({ [mode]: on }));
        setView({ [mode]: on });
      } else {
        const mode = e.on === false ? "shaded" : e.mode;
        onViewport((vp) => vp.setOptions({ display: mode }));
        setView({ display: mode });
      }
      break;
    }
    case "section":
      setView({ section: e.on });
      break;
    case "spin":
      setView({ spin: e.on });
      break;
    default:
      break;
  }
}

/** The longest side of a picture sent back for "look", in pixels: enough to judge a part, small enough to travel. */
const LOOK_MAX_PX = 1024;

/**
 * The view as a JPEG data URL, for an agent that asked to look. Waits for a
 * camera move to finish first. Empty when there is nothing to draw (no
 * viewport, or a tab with no size).
 */
async function lookPicture(moved: boolean): Promise<string> {
  if (moved) await new Promise((r) => setTimeout(r, SIZES.viewTweenMs + 150));
  const vp = getViewport();
  if (!vp) return "";
  let png = "";
  try {
    png = vp.snapshot();
  } catch (e) {
    console.error("look:", e);
    return "";
  }
  if (!png) return "";
  const img = new Image();
  img.src = png;
  try {
    await img.decode();
  } catch {
    return "";
  }
  const scale = Math.min(1, LOOK_MAX_PX / Math.max(img.naturalWidth, img.naturalHeight));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
  const ctx = canvas.getContext("2d");
  if (!ctx) return "";
  // JPEG has no transparency: the app's own background, so the picture looks like the screen.
  ctx.fillStyle = getComputedStyle(document.body).backgroundColor || "#0d0f12";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL("image/jpeg", 0.85);
}

function toWire(r: ExecResult, files: WireFile[] | undefined): WireResult {
  const out: WireResult = { ok: r.ok, type: r.type, say: r.say, changed: r.changed };
  if (r.card) out.card = r.card;
  if (r.effects) out.effects = r.effects;
  if (files) out.files = files;
  if (r.data) out.data = r.data;
  if (r.alert) out.alert = r.alert;
  return out;
}

function savedToast(files: WireFile[]): string {
  const saved = files.filter((f) => f.path);
  const what = files.length === 1 ? files[0].name : `${files.length} files`;
  return saved.length ? `Saved ${what} to ${folderOf(saved[0].path)}` : `Downloaded ${what}`;
}

async function execNow(req: ExecRequest & { at?: number }, opts: ExecOptions): Promise<ExecOutcome> {
  const t0 = performance.now();
  const origin: Origin = opts.origin ?? req.source;
  const text = (req.text ?? "").trim();
  const id = newId();
  const show = !opts.silent;
  const heardAt = typeof req.at === "number" && Math.abs(Date.now() - req.at) < 120000 ? req.at : Date.now();

  const elapsed = (): number => {
    // Requests from the hub carry the moment the hub heard them: that is the honest start of the round trip.
    if (typeof req.at === "number") {
      const viaHub = Date.now() - req.at;
      if (viaHub >= 0 && viaHub < 120000) return Math.round(viaHub);
    }
    return Math.round(performance.now() - t0);
  };

  let commands: Command[] | undefined = req.commands?.length ? req.commands : undefined;
  /** Set when the words had to be repaired: the bar shows what they were taken to mean. */
  let heardAs: string | undefined;

  /** An answer the shell gives itself, without the parser or the kernel. */
  const shellAnswer = (type: string, chip: string, say: string, ok = true): ExecOutcome => {
    const ms = elapsed();
    if (show) {
      setBar({ phase: "done", id, origin, text, chips: [chip], ok, say, ms, working: "", heardAs: undefined, suggest: undefined });
      pushTranscript({ id, origin, text, chips: [chip], ok, say, ms });
    }
    return { results: [{ ok, type, say, changed: false }], state: safeSummary() };
  };

  if (!commands && text) {
    // The presenter's clock and the list of things to say are the shell's own business, never the parser's.
    const clock = clockCommand(text, heardAt);
    if (clock !== null) return shellAnswer("clock", "clock", clock);
    const plain = plainWords(text);
    // "Stop!" while the clock runs and nothing spins means the clock: answering "Stopped." and counting on would be a lie.
    if (BARE_STOP.test(plain) && useApp.getState().race.phase === "running" && !useApp.getState().view.spin) {
      return shellAnswer("clock", "clock", stopRace(heardAt));
    }
    if (HELP.test(plain)) {
      useApp.setState({ cheatOpen: true, settingsOpen: false });
      return shellAnswer("help", "help", "Here is what you can say. Say hide the list to close it.");
    }
    if (HIDE_HELP.test(plain)) {
      useApp.setState({ cheatOpen: false });
      return shellAnswer("help", "help", "List closed.");
    }
  }
  if (show && origin !== "click" && (text || commands)) countSentence(heardAt);

  let ptr: PointerContext | undefined;
  let viaAi = false;
  if (!commands) {
    let parsed: ReturnType<typeof parseSpoken>;
    try {
      parsed = parseSpoken(text);
    } catch (e) {
      console.error("parse:", e);
      parsed = { ok: false, commands: [], normalized: text };
    }
    let say = parsed.hint ?? (text ? NOT_A_COMMAND : "Say or type a command.");
    if (parsed.ok && parsed.commands.length) {
      commands = parsed.commands;
      const repaired = parsed.heardAs?.trim();
      if (repaired && repaired.toLowerCase() !== plainWords(text)) heardAs = repaired;
    } else if (text && AI_SOURCES.has(req.source)) {
      // The pointer and the part as they were when the words came in: the model takes a second or two.
      ptr = pointerFor(req, text, opts);
      const request = buildAiRequest(text, safeSummary(), pointerSummary());
      if (show) setBar({ phase: "running", id, origin, text, chips: ["AI"], ok: true, say: "", ms: null, working: "Asking the AI" });
      const reply = await interpret(request);
      if (reply.ok) {
        const out = commandsFromAi(reply);
        if (out.ok) {
          commands = out.commands;
          viaAi = true;
        } else say = out.say;
      } else if (reply.error !== "not_configured") {
        // No AI set up: the parser's own answer stands. Anything else is worth saying.
        say = reply.message;
      }
    }
    if (!commands) {
      const ms = elapsed();
      // A sentence that asked for its missing number is help enough; words that meant nothing get a way forward.
      const suggest = text && !parsed.hint ? suggestionsFor(text) : undefined;
      if (show) {
        setBar({ phase: "done", id, origin, text, chips: [], ok: false, say, ms, working: "", heardAs: undefined, suggest });
        if (text && origin !== "click") pushTranscript({ id, origin, text, chips: [], ok: false, say, ms });
      }
      return { results: [{ ok: false, type: "unknown", say, changed: false }], state: safeSummary() };
    }
  }

  let chips = commands.flatMap(chipsFor);
  // Shown, so the person knows a model read their words and not the parser.
  if (viaAi) chips = ["AI", ...chips];
  const shown = text || chips.join(" ");
  // The last answer's card stays until the new one replaces it: closing it first would move the part twice.
  if (show) setBar({ phase: "running", id, origin, text: shown, chips, ok: true, say: "", ms: null, working: workingWord(commands), heardAs, suggest: undefined });
  busy(1);

  const wire: WireResult[] = [];
  let results: ExecResult[] = [];
  let card: ExecResult["card"];
  try {
    ptr ??= pointerFor(req, text, opts);
    try {
      results = await session.run(commands, ptr);
    } catch (e) {
      // The session promises not to throw; this is the net under that promise.
      console.error("session:", e);
      results = [{ ok: false, type: commands[0].type, say: NOTHING_CHANGED, changed: false }];
    }
    const hover = ptr.hover;
    for (let i = 0; i < results.length; i++) {
      const r = plainResult(results[i]);
      results[i] = r;
      const cmd = commands[i];
      for (const e of r.effects ?? []) applyEffect(e);
      if (r.ok && r.type === "look") {
        const image = await lookPicture(!!r.effects?.length);
        results[i] = { ...r, data: { ...r.data, image }, ...(image ? {} : { say: "The view could not be captured: the Spoken Parts tab has no size. Bring it to the front and try again." }) };
      }
      if (r.ok && r.changed && cmd && usesPointer(cmd) && hover) onViewport((vp) => vp.flashAt(hover.point, flashLabel(cmd)));
      let files: WireFile[] | undefined;
      if (r.files?.length) {
        try {
          files = await deliver(r.files);
        } catch (e) {
          console.error("deliver:", e);
          files = [];
        }
        const dest = cmd?.type === "export" ? cmd.send : undefined;
        if (dest && !CAN_SEND.has(req.source)) {
          // Only the agent can hand the file on. Say so plainly, and do not show the send as done.
          const say = `${savedToast(files)}. Sending it to ${destName(dest)} needs VoiceOS Agent Mode.`;
          results[i] = { ...r, say };
          chips = chips.map((c) => (c === `to ${dest}` ? "not sent" : c));
          if (show) toast(say, "info");
        } else if (show) toast(savedToast(files), "ok");
      }
      // A picture is taken here, where the screen is: the session only knows the part.
      let image: WireResult["image"];
      if (r.ok && r.type === "snapshot") {
        const shot = await takeSnapshot(safeSummary().name, cmd?.type === "snapshot" && !!cmd.view);
        if (shot) {
          image = shot.image;
          if (shot.file) files = [shot.file];
          results[i] = { ...r, say: shot.file ? `Picture saved to ${folderOf(shot.file.path)}.` : r.say };
        } else results[i] = { ...r, ok: false, say: "I could not take a picture of the view. Bring the Spoken Parts tab to the front and say it again." };
      }
      // A lint's card is for the VoiceOS notch; in the app the linter HUD already shows it, so it is not shown twice.
      if (results[i].card?.length && !HUD_TYPES.has(results[i].type)) card = results[i].card;
      wire.push(toWire(results[i], files));
      if (image) wire[wire.length - 1].image = image;
    }
  } catch (e) {
    // Whatever broke after the session ran, the bar must not stay on "working".
    console.error("exec:", e);
    if (!results.length) results = [{ ok: false, type: commands[0].type, say: NOTHING_CHANGED, changed: false }];
    while (wire.length < results.length) wire.push(toWire(results[wire.length], undefined));
  } finally {
    busy(-1);
  }

  const ms = elapsed();
  const failed = results.find((r) => !r.ok);
  const last = failed ?? results[results.length - 1];
  const ok = !failed;
  const say = last?.say ?? "";
  try {
    // The top bar shows how fast the part was rebuilt. A question or a view move is
    // not a rebuild, and a long wait is not worth advertising.
    if (results.some((r) => r.changed)) useApp.setState({ lastMs: ms <= SHOW_MS_UNDER ? ms : null });
    if (card) showCard(card);
    // An answer about the part as it was is stale once the part changes. A pinned card is the person's to close.
    else if (results.some((r) => r.changed) && !useApp.getState().card?.pinned) closeCard();
    if (show) {
      setBar({ phase: "done", id, origin, text: shown, chips, ok, say, ms, working: "", heardAs, suggest: undefined });
      if (origin !== "click") pushTranscript({ id, origin, text: shown, chips, ok, say, ms });
      // The command bar already answers what was said or typed into it. A toast
      // is for what could be missed: a change, or a failure, caused by a click
      // somewhere else on the screen.
      const quiet = results.every((r) => QUIET_TYPES.has(r.type));
      if (origin === "click" && !ok) toast(say, "bad");
      else if (origin === "click" && !quiet && !results.some((r) => r.files?.length)) toast(say, "ok");
      // A change that brought in a design problem says so at once, whatever route it came by.
      const alert = [...results].reverse().find((r) => r.ok && r.alert)?.alert;
      if (alert) toast(alert, "bad");
    }
  } catch (e) {
    console.error("exec:", e);
    setBar({ phase: "done", id, origin, text: shown, chips, ok, say, ms, working: "", heardAs, suggest: undefined });
  }
  return { results: wire, state: safeSummary() };
}

const NOTHING_CHANGED = "That did not work, and nothing was changed. Say it again, or say undo.";
const BARE_STOP = /^(?:stop|stop it|stop there|done|time)$/;

/** Round trips longer than this are not shown in the top bar. */
const SHOW_MS_UNDER = 1500;

/** What the bar says while a command runs: calm, and about what is happening. */
function workingWord(commands: Command[]): string {
  if (commands.every((c) => c.type === "inspect")) return "Measuring";
  if (commands.some((c) => c.type === "export")) return "Saving the file";
  if (commands.some((c) => c.type === "fillet" || c.type === "chamfer")) return "Rounding the edges";
  if (commands.every((c) => QUIET_TYPES.has(c.type))) return "Moving";
  return "Building";
}

function plainWords(text: string): string {
  return text
    .toLowerCase()
    .replace(/\bplease\b/g, " ")
    .replace(/[^a-z0-9 ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function destName(dest: string): string {
  const d = dest.trim();
  return /^slack$/i.test(d) ? "Slack" : /^(?:the|my|your) /i.test(d) ? d : `the ${d}`;
}

/** No kernel text reaches the person: a stopped build is told in plain words. */
function plainResult(r: ExecResult): ExecResult {
  if (r.ok) return r;
  if (r.say.includes(KERNEL_TIMEOUT)) return { ...r, say: KERNEL_TIMEOUT };
  if (r.say.includes(START_FAILED)) return { ...r, say: "The geometry kernel did not start. Reload the page." };
  // The session's last-resort sentence carries an internal message; it is logged, not read out.
  if (/^Something went wrong:/.test(r.say)) {
    console.warn("session said:", r.say);
    return { ...r, say: NOTHING_CHANGED };
  }
  return r;
}

/** The part as the hub sees it; a part that cannot be described is reported as none. */
export function safeSummary(): PartSummary {
  try {
    return summarize(session);
  } catch (e) {
    console.error("summary:", e);
    return { name: "part", steps: [], size: null, volume: 0, material: session.material, kit: session.kit };
  }
}

function folderOf(path: string): string {
  const cut = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return cut > 0 ? path.slice(0, cut) : path;
}
