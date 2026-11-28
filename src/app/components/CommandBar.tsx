// The command bar: where spoken words land. VoiceOS dictation types or
// pastes into whatever field has focus, so this field keeps the focus and
// runs a burst of text by itself once it goes quiet.

import { useCallback, useEffect, useRef, useState } from "react";
import type { ChangeEvent, ClipboardEvent, KeyboardEvent } from "react";
import { sayText } from "../boot";
import { handleExec, parseSpoken, runVoice, voiceTwin } from "../exec";
import { Icon } from "../icons";
import { FIRST_SENTENCE } from "../phrases";
import { isClockSentence } from "../race";
import type { Origin, TranscriptEntry } from "../store";
import { useApp } from "../store";

/** Quiet time after a burst before it runs. */
const QUIET_MS = 450;
/** Keystrokes arriving faster than this on average are a machine typing, not a person. */
const FAST_GAP_MS = 35;
/** How many keystrokes that pace has to hold for before it counts as a burst. */
const FAST_RUN = 6;
/** An input event that adds this many characters at once is a paste or an injected phrase. */
const BURST_CHARS = 4;
const HISTORY_KEY = "spoken-parts:history";
/** How long the start of a sentence waits for its missing part ("extrude this" ... "20"). */
const PENDING_MS = 8000;
/** A person typed into the field this recently: a sentence from elsewhere must not wipe it. */
const TYPING_MS = 1500;

let barRunner: ((text: string, startedAt: number) => void) | null = null;

/**
 * Run dictated words as if they had landed in the command bar. For fields
 * that catch dictation meant for the bar, such as an open step number.
 */
export function runInCommandBar(text: string, startedAt = Date.now()): boolean {
  if (!barRunner) return false;
  barRunner(text, startedAt);
  return true;
}

const ORIGIN_LABEL: Record<Origin, string> = {
  typed: "Typed",
  dictation: "Dictation",
  agent: "Agent",
  intent: "Intent",
  hook: "Hook",
  api: "API",
  click: "Click",
  demo: "Demo",
};

function loadHistory(): string[] {
  try {
    const list = JSON.parse(localStorage.getItem(HISTORY_KEY) ?? "[]") as unknown;
    return Array.isArray(list) ? list.filter((x): x is string => typeof x === "string").slice(-50) : [];
  } catch {
    return [];
  }
}

function isTextEntry(el: Element | null): boolean {
  if (!el || !(el instanceof HTMLElement)) return false;
  return el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable;
}

function selectionText(sel: { faces: number; edges: number }): string | null {
  const bits: string[] = [];
  if (sel.edges) bits.push(`${sel.edges} edge${sel.edges === 1 ? "" : "s"}`);
  if (sel.faces) bits.push(`${sel.faces} face${sel.faces === 1 ? "" : "s"}`);
  return bits.length ? bits.join(", ") : null;
}

/**
 * The line above the current answer: the sentence before this one, or, until
 * there is one, what to try next. It is always there once a command has run,
 * so the card keeps its height and the part under it keeps its place.
 */
function Before({ entry, hasPart, steps }: { entry: TranscriptEntry | undefined; hasPart: boolean; steps: number }) {
  if (!entry) {
    return (
      <div className="command-before" data-kind="tip" data-testid="command-before">
        <Icon name="pointer" size={12} />
        {hasPart && steps > 1 ? (
          <span className="before-text">
            Next, say <b>another one here</b>, <b>make it thicker</b> or <b>get rid of that</b>
          </span>
        ) : hasPart ? (
          <span className="before-text">
            Next, point at the part and say <b>hole here, M4</b> or <b>a small hole here</b>
          </span>
        ) : (
          <span className="before-text">
            Start with <b>{FIRST_SENTENCE}</b>
          </span>
        )}
      </div>
    );
  }
  return (
    <div className="command-before" data-kind="line" data-ok={entry.ok} data-testid="command-before">
      <span className="tag" data-origin={entry.origin}>
        {ORIGIN_LABEL[entry.origin]}
      </span>
      <span className="before-text">{entry.text}</span>
      <span className="before-say">
        <Icon name={entry.ok ? "check" : "alert"} size={12} />
        {entry.say}
      </span>
      <span className="before-ms">{entry.ms} ms</span>
    </div>
  );
}

export function CommandBar() {
  const bar = useApp((s) => s.bar);
  const transcript = useApp((s) => s.transcript);
  const working = useApp((s) => s.busy > 0);
  const hoverLabel = useApp((s) => s.hoverLabel);
  const selection = useApp((s) => s.selection);

  const inputRef = useRef<HTMLInputElement>(null);
  const [value, setValue] = useState("");
  const hasPart = useApp((s) => s.part.hasPart);
  const stepCount = useApp((s) => s.part.steps.length);
  const [heard, setHeard] = useState(false);

  const valueRef = useRef("");
  const burst = useRef(false);
  const strokes = useRef<number[]>([]);
  const quietTimer = useRef(0);
  const history = useRef<string[]>(loadHistory());
  const historyAt = useRef(-1);
  const draft = useRef("");
  const pending = useRef<{ text: string; at: number } | null>(null);
  const inFlight = useRef(0);
  const lastInput = useRef(-Infinity);
  const burstAt = useRef(0);
  const cardRef = useRef<HTMLDivElement>(null);

  const write = useCallback((next: string) => {
    valueRef.current = next;
    setValue(next);
  }, []);

  const endBurst = useCallback(() => {
    window.clearTimeout(quietTimer.current);
    quietTimer.current = 0;
    burst.current = false;
    strokes.current = [];
    setHeard(false);
  }, []);

  const remember = useCallback((text: string) => {
    const list = history.current;
    if (list[list.length - 1] !== text) list.push(text);
    if (list.length > 50) list.splice(0, list.length - 50);
    historyAt.current = -1;
    try {
      localStorage.setItem(HISTORY_KEY, JSON.stringify(list));
    } catch {
      // History is a convenience; losing it is fine.
    }
  }, []);

  const run = useCallback(
    (raw: string, source: "typed" | "dictation", startedAt = Date.now()) => {
      const text = raw.trim();
      endBurst();
      // What was heard lives in the answer above; the field is always ready for the next sentence.
      write("");
      if (!text) return;
      // VoiceOS pasted a sentence its hook has already run through the hub:
      // the words are an echo, not a second command.
      if (source === "dictation" && voiceTwin("bar", text, startedAt)) {
        pending.current = null;
        return;
      }
      // "Extrude this", then "20": the rest of a sentence the parser asked for.
      // Only when the new words mean nothing alone, and only for a few seconds.
      let sentence = text;
      const before = pending.current;
      pending.current = null;
      if (before && Date.now() - before.at < PENDING_MS && !isClockSentence(text)) {
        const alone = parseSpoken(text);
        if (!(alone.ok && alone.commands.length)) {
          const joined = `${before.text} ${text}`;
          const both = parseSpoken(joined);
          if (both.ok && both.commands.length) sentence = joined;
        }
      }
      remember(sentence);
      const parsed = parseSpoken(sentence);
      if (!parsed.ok && parsed.hint) pending.current = { text: sentence, at: Date.now() };
      // People point first and finish the sentence later; the paste lands after VoiceOS has tidied it.
      const words = sentence.split(/\s+/).length;
      const pointerWindowMs = source === "dictation" ? Math.min(12000, 350 * words + 1900 + Math.max(0, Date.now() - startedAt)) : undefined;
      inFlight.current += 1;
      const done = () => {
        inFlight.current -= 1;
      };
      const job = source === "dictation" ? runVoice("bar", { source, text: sentence }, { pointerWindowMs }) : handleExec({ source, text: sentence });
      job.then(done, done);
    },
    [endBurst, remember, write],
  );

  // Dictation that lands in another field (an open step number) and is not for it comes here.
  useEffect(() => {
    barRunner = (text, startedAt) => run(text, "dictation", startedAt);
    return () => {
      barRunner = null;
    };
  }, [run]);

  // A sentence that ran by another route (the hub, a click) leaves nothing behind in the field.
  useEffect(
    () =>
      useApp.subscribe((s, prev) => {
        if (s.bar.id === prev.bar.id || inFlight.current > 0) return;
        // The half sentence waiting for its number is stale once something else has run.
        pending.current = null;
        // Words being typed right now are the person's; leave them.
        if (!valueRef.current || performance.now() - lastInput.current < TYPING_MS) return;
        endBurst();
        write("");
      }),
    [endBurst, write],
  );

  const armQuietTimer = useCallback(() => {
    window.clearTimeout(quietTimer.current);
    setHeard(true);
    quietTimer.current = window.setTimeout(() => {
      quietTimer.current = 0;
      run(valueRef.current, "dictation", burstAt.current || Date.now());
    }, QUIET_MS);
  }, [run]);

  const onChange = (e: ChangeEvent<HTMLInputElement>) => {
    const next = e.target.value;
    const native = e.nativeEvent as InputEvent;
    const inputType = native.inputType ?? "";
    // Text injected over a selection can leave the field shorter than before,
    // so count what the event itself inserted as well as the growth.
    const added = Math.max(next.length - valueRef.current.length, typeof native.data === "string" ? native.data.length : 0);
    const now = performance.now();
    if (!valueRef.current) burstAt.current = Date.now();
    lastInput.current = now;
    write(next);
    historyAt.current = -1;

    if (!next.trim()) {
      endBurst();
      return;
    }
    if (inputType === "insertFromPaste" || inputType === "insertFromDrop" || added >= BURST_CHARS) burst.current = true;
    else if (added > 0) {
      // Judged over the last few keystrokes together, so one late event in an
      // injected phrase does not hide it. Nobody types six characters in 210 ms.
      const recent = strokes.current;
      recent.push(now);
      if (recent.length > FAST_RUN) recent.shift();
      if (recent.length === FAST_RUN && now - recent[0] < FAST_GAP_MS * FAST_RUN) burst.current = true;
    }

    if (burst.current) armQuietTimer();
  };

  const onPaste = (_e: ClipboardEvent<HTMLInputElement>) => {
    // The change event that follows carries the text; this only marks it as a burst
    // for browsers that do not report an inputType.
    burst.current = true;
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      e.preventDefault();
      run(valueRef.current, burst.current ? "dictation" : "typed");
      return;
    }
    if (e.key === "Escape" && valueRef.current) {
      e.preventDefault();
      e.stopPropagation();
      endBurst();
      write("");
      return;
    }
    if (e.key === "?" && !valueRef.current) {
      e.preventDefault();
      useApp.setState({ cheatOpen: !useApp.getState().cheatOpen, settingsOpen: false });
      return;
    }
    if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      const list = history.current;
      if (!list.length) return;
      e.preventDefault();
      endBurst();
      if (historyAt.current === -1) {
        if (e.key === "ArrowDown") return;
        draft.current = valueRef.current;
        historyAt.current = list.length - 1;
      } else if (e.key === "ArrowUp") historyAt.current = Math.max(0, historyAt.current - 1);
      else if (historyAt.current >= list.length - 1) {
        historyAt.current = -1;
        write(draft.current);
        return;
      } else historyAt.current += 1;
      const text = list[historyAt.current];
      write(text);
      requestAnimationFrame(() => inputRef.current?.setSelectionRange(text.length, text.length));
    }
  };

  // Keep the field focused so dictated text always has somewhere to land,
  // without ever taking the focus from a field the person chose.
  useEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    const focusBar = () => {
      const active = document.activeElement;
      if (active === input || isTextEntry(active)) return;
      // The AI settings dialog sits over the bar: what is typed there belongs to it.
      if (useApp.getState().aiOpen) return;
      input.focus({ preventScroll: true });
    };
    const soon = () => window.setTimeout(focusBar, 0);
    const onPointerMove = (e: PointerEvent) => {
      if (document.activeElement === input) return;
      if (e.target instanceof Element && e.target.closest(".viewport-host")) focusBar();
    };
    const onFocusOut = () =>
      window.setTimeout(() => {
        const active = document.activeElement;
        if (!active || active === document.body) focusBar();
      }, 0);
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "/" || e.ctrlKey || e.metaKey || e.altKey) return;
      if (isTextEntry(document.activeElement)) return;
      e.preventDefault();
      input.focus({ preventScroll: true });
    };
    focusBar();
    document.addEventListener("pointermove", onPointerMove, { passive: true });
    document.addEventListener("pointerup", soon);
    document.addEventListener("focusout", onFocusOut);
    window.addEventListener("focus", soon);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointermove", onPointerMove);
      document.removeEventListener("pointerup", soon);
      document.removeEventListener("focusout", onFocusOut);
      window.removeEventListener("focus", soon);
      window.removeEventListener("keydown", onKey);
    };
  }, []);

  useEffect(() => () => window.clearTimeout(quietTimer.current), []);

  // A failure has to read from across the room: a short shake on top of the red edge.
  const failedId = bar.phase === "done" && !bar.ok ? bar.id : 0;
  useEffect(() => {
    const card = cardRef.current;
    if (!failedId || !card || typeof card.animate !== "function") return;
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    card.animate(
      [{ transform: "translateX(0)" }, { transform: "translateX(-7px)" }, { transform: "translateX(6px)" }, { transform: "translateX(-4px)" }, { transform: "translateX(2px)" }, { transform: "translateX(0)" }],
      { duration: 380, easing: "ease-out" },
    );
  }, [failedId]);

  const earlier = transcript.filter((t) => t.id !== bar.id);
  const before = earlier[earlier.length - 1];
  const these = selectionText(selection);
  const showResult = bar.phase !== "idle";
  const state = heard ? "heard" : working || bar.phase === "running" ? "running" : "idle";

  return (
    <div className="command">
      <div className="command-card" data-state={state} data-ok={bar.phase === "done" ? bar.ok : undefined} ref={cardRef}>
        {bar.phase === "done" && <span className="command-flash" key={`flash-${bar.id}`} data-ok={bar.ok} aria-hidden="true" />}
        {showResult && <Before entry={before} hasPart={hasPart} steps={stepCount} />}
        {showResult && (
          <div className="command-result" key={bar.id} data-ok={bar.ok} data-phase={bar.phase} data-testid="command-result" aria-live="polite">
            <div className="command-heard">
              <span className="tag" data-origin={bar.origin}>
                {ORIGIN_LABEL[bar.origin]}
              </span>
              {bar.origin !== "click" && bar.text && <span className="heard-text">{bar.text}</span>}
              {bar.origin !== "click" && bar.heardAs && (
                <span className="heard-as" data-testid="heard-as" title="The words were repaired to this">
                  understood as: {bar.heardAs}
                </span>
              )}
              <span className="chips">
                {bar.chips.map((chip, i) => (
                  <span className="chip" key={`${chip}-${i}`} data-tone={chip === "not sent" ? "warn" : undefined} style={{ animationDelay: `${Math.min(i, 6) * 35}ms` }}>
                    {chip}
                  </span>
                ))}
              </span>
            </div>
            <div className="command-outcome">
              {bar.phase === "running" ? (
                <>
                  <span className="spinner" aria-hidden="true" />
                  <span className="outcome-say">{bar.working || "Building"}</span>
                </>
              ) : (
                <>
                  <span className="outcome-icon">
                    <Icon name={bar.ok ? "check" : "alert"} size={14} />
                  </span>
                  <span className="outcome-say" data-testid="outcome-say">
                    {bar.say}
                  </span>
                  {bar.ms !== null && <span className="outcome-ms">{bar.ms} ms</span>}
                </>
              )}
            </div>
            {bar.phase === "done" && !bar.ok && !!bar.suggest?.length && (
              <div className="command-suggest" data-testid="suggestions">
                <span className="suggest-label">Try</span>
                {bar.suggest.map((sg) => (
                  <button
                    type="button"
                    className="suggest-chip"
                    data-testid="suggestion"
                    key={sg.text}
                    // Pointing happened before the click, so a pointed phrase looks back for it.
                    onClick={() => sayText(sg.text, sg.pointer ? { pointerWindowMs: 12000 } : {})}
                  >
                    {sg.text}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        <div className="command-row">
          <span className="command-mic" aria-hidden="true">
            <Icon name="mic" size={22} />
          </span>
          <input
            ref={inputRef}
            id="command-input"
            data-testid="command-input"
            className="command-input"
            type="text"
            value={value}
            onChange={onChange}
            onPaste={onPaste}
            onKeyDown={onKeyDown}
            placeholder="Say it, or type it"
            aria-label="Command"
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            enterKeyHint="go"
          />
          <span className="command-context">
            {hoverLabel && (
              <span className="context-chip" data-kind="this" title="What the mouse is pointing at">
                <i />
                <b>this</b>
                {hoverLabel}
              </span>
            )}
            {these && (
              <span className="context-chip" data-kind="these" title="What is selected">
                <i />
                <b>these</b>
                {these}
              </span>
            )}
            {value && !heard && (
              <kbd className="key-hint">
                <Icon name="enter" size={12} />
              </kbd>
            )}
          </span>
          {heard && <span className="quiet-meter" key={value} style={{ animationDuration: `${QUIET_MS}ms` }} />}
        </div>
      </div>
    </div>
  );
}
