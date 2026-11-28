// The feature list in plain words. Every number is live: click it, type a
// new one, press Enter, and the change runs as a normal Command.

import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import type { BaseDim, Command, FeatureKind } from "../../core/types";
import { wordsToDigits } from "../../core/numbers";
import { act } from "../boot";
import { getViewport, session } from "../runtime";
import { runInCommandBar } from "./CommandBar";
import { DesignPanel } from "./DesignPanel";
import type { IconName } from "../icons";
import { Icon, isIconName } from "../icons";
import { FIRST_SENTENCE } from "../phrases";
import type { StepView } from "../store";
import { useApp } from "../store";

const NUM = String.raw`(\d+(?:\.\d+)?)`;
const BASE_KINDS: ReadonlySet<FeatureKind> = new Set(["plate", "lbracket", "disc", "stand"]);

interface Rule {
  re: RegExp;
  /** One name per capture group. */
  params: string[];
}

const rule = (source: string, ...params: string[]): Rule => ({ re: new RegExp(source, "d"), params });

// Which numbers in a step's text can be edited, and what each one is called
// in an edit Command. The text itself comes from describeFeature, so these
// only have to find the numbers in it.
const TITLE_RULES: Partial<Record<FeatureKind, Rule[]>> = {
  pattern: [rule(`^Pattern ${NUM} × ${NUM}$`, "columns", "rows")],
  cpattern: [rule(`× ${NUM}$`, "count")],
  fillet: [rule(`^Fillet R${NUM}$`, "radius")],
  chamfer: [rule(`^Chamfer ${NUM}$`, "distance")],
};

const DETAIL_RULES: Partial<Record<FeatureKind, Rule[]>> = {
  plate: [rule(`^${NUM} × ${NUM} × ${NUM}$`, "length", "width", "thickness")],
  lbracket: [rule(`^${NUM} × ${NUM}, ${NUM} wide, ${NUM} thick$`, "length", "height", "width", "thickness")],
  disc: [rule(`^Ø${NUM} × ${NUM}$`, "diameter", "thickness")],
  stand: [rule(`^${NUM} deep, ${NUM} wide, ${NUM} tall at ${NUM}°, ${NUM} thick$`, "length", "width", "height", "angle", "thickness")],
  extrude: [rule(`^${NUM} up from face$`, "distance"), rule(`^${NUM} deep$`, "depth")],
  hole: [rule(`Ø${NUM}`, "diameter"), rule(`${NUM} deep`, "depth"), rule(`, ${NUM} in$`, "inset")],
  slot: [rule(`^${NUM} × ${NUM}`, "length", "width"), rule(`at ${NUM}°`, "angle"), rule(`${NUM} deep`, "depth")],
  pocket: [rule(`^${NUM} × ${NUM}`, "width", "height"), rule(`${NUM} deep`, "depth"), rule(`R${NUM}`, "radius")],
  pattern: [rule(`^${NUM} spacing$`, "spacing")],
  grid: [rule(`^${NUM} pitch`, "pitch"), rule(`Ø${NUM}`, "diameter")],
};

interface Span {
  start: number;
  end: number;
  param: string;
}

function findNumbers(text: string, rules: Rule[] | undefined): Span[] {
  const spans: Span[] = [];
  for (const r of rules ?? []) {
    const m = r.re.exec(text);
    if (!m?.indices) continue;
    r.params.forEach((param, i) => {
      const at = m.indices?.[i + 1];
      if (at) spans.push({ start: at[0], end: at[1], param });
    });
  }
  return spans.sort((a, b) => a.start - b.start).filter((s, i, all) => i === 0 || s.start >= all[i - 1].end);
}

function commandFor(step: StepView, param: string, value: number): Command {
  if (BASE_KINDS.has(step.kind)) return { type: "resize", dim: param as BaseDim, value };
  return { type: "edit", target: { by: "step", step: step.n }, param, value };
}

/** Quiet time after dictated text lands in a number field before it applies. */
const FIELD_QUIET_MS = 450;
/** An open number field with nothing typed into it for this long closes by itself. */
const FIELD_IDLE_MS = 10000;

/** "25", "25 mm", "twenty five.", "4,5": the number in dictated words, or null when they are more than a number. */
export function dictatedNumber(raw: string): number | null {
  const words = wordsToDigits(raw.toLowerCase().replace(/[.!?]+$/, "").trim())
    .replace(/(\d),(\d)/g, "$1.$2")
    .replace(/\s*(?:mm|millimet(?:er|re)s?|mils?)$/, "")
    .trim();
  if (!/^-?\d+(?:\.\d+)?$/.test(words)) return null;
  const value = Number(words);
  return Number.isFinite(value) ? value : null;
}

function NumberField({ text, label, onApply }: { text: string; label: string; onApply: (value: number) => void }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(text);
  const ref = useRef<HTMLInputElement>(null);
  const draftRef = useRef(text);
  const quiet = useRef(0);
  const idle = useRef(0);
  const burstAt = useRef(0);

  const clearTimers = () => {
    window.clearTimeout(quiet.current);
    window.clearTimeout(idle.current);
    quiet.current = 0;
    idle.current = 0;
  };
  const close = () => {
    clearTimers();
    setEditing(false);
  };
  const armIdle = () => {
    window.clearTimeout(idle.current);
    idle.current = window.setTimeout(close, FIELD_IDLE_MS);
  };

  useEffect(() => {
    if (editing) {
      ref.current?.select();
      armIdle();
    }
    return clearTimers;
  }, [editing]);

  if (!editing) {
    return (
      <button
        type="button"
        className="num"
        title={`Change the ${label}`}
        aria-label={`${label} ${text}, click to change`}
        onClick={() => {
          setDraft(text);
          draftRef.current = text;
          setEditing(true);
        }}
      >
        {text}
      </button>
    );
  }
  const apply = (raw = draftRef.current) => {
    const value = dictatedNumber(raw);
    close();
    if (value !== null && String(value) !== text) onApply(value);
  };
  // Dictation lands in whatever field has focus. A number applies by itself; anything
  // else was a sentence for the command bar, so it goes there and this field closes.
  const settle = () => {
    quiet.current = 0;
    const raw = draftRef.current.trim();
    if (dictatedNumber(raw) !== null) {
      apply(raw);
      return;
    }
    close();
    if (raw) runInCommandBar(raw, burstAt.current || Date.now());
  };
  return (
    <input
      ref={ref}
      className="num-input"
      type="text"
      inputMode="decimal"
      value={draft}
      aria-label={label}
      data-testid="num-input"
      style={{ width: `${Math.min(14, Math.max(2, draft.length)) + 1.5}ch` }}
      onChange={(e) => {
        const next = e.target.value;
        const native = e.nativeEvent as InputEvent;
        const added = Math.max(next.length - draftRef.current.length, typeof native.data === "string" ? native.data.length : 0);
        if (!quiet.current) burstAt.current = Date.now();
        draftRef.current = next;
        setDraft(next);
        armIdle();
        // A person types a number one key at a time; dictation drops it in whole.
        if (native.inputType === "insertFromPaste" || native.inputType === "insertFromDrop" || added >= 2 || quiet.current) {
          window.clearTimeout(quiet.current);
          quiet.current = window.setTimeout(settle, FIELD_QUIET_MS);
        }
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          if (dictatedNumber(draftRef.current) === null && draftRef.current.trim()) settle();
          else apply();
        } else if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          close();
        }
      }}
      onBlur={() => {
        // A burst still settling belongs to someone; let it land rather than lose it.
        if (quiet.current) {
          window.clearTimeout(quiet.current);
          settle();
        } else close();
      }}
    />
  );
}

function LiveText({ step, text, rules }: { step: StepView; text: string; rules: Rule[] | undefined }) {
  const spans = step.ok ? findNumbers(text, rules) : [];
  if (!spans.length) return <>{text}</>;
  const out: ReactNode[] = [];
  let at = 0;
  for (const s of spans) {
    if (s.start > at) out.push(text.slice(at, s.start));
    out.push(
      <NumberField
        key={`${s.param}-${s.start}`}
        text={text.slice(s.start, s.end)}
        label={s.param}
        onApply={(value) => act(commandFor(step, s.param, value))}
      />,
    );
    at = s.end;
  }
  if (at < text.length) out.push(text.slice(at));
  return <>{out}</>;
}

/**
 * Light up, on the part, the faces the step at `index` made. Needs the kernel to
 * report which step made each face; without that it quietly does nothing.
 */
function showStepFaces(index: number): void {
  const vp = getViewport();
  if (!vp) return;
  try {
    const owner = session.geometry?.faceStep;
    const faces: number[] = [];
    if (owner && index >= 0) owner.forEach((made, face) => made === index && faces.push(face));
    vp.highlightFaces(faces);
  } catch (e) {
    console.error("viewport:", e);
  }
}

function StepRow({ step, isNew, isBase, queued }: { step: StepView; isNew: boolean; isBase: boolean; queued: boolean }) {
  const ref = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (isNew || queued) ref.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [isNew, queued]);
  const icon: IconName = isIconName(step.icon) ? step.icon : "plate";
  return (
    <li
      ref={ref}
      onPointerEnter={() => showStepFaces(step.n - 1)}
      onPointerLeave={() => showStepFaces(-1)}
      className="step"
      data-testid="step" data-kind={step.kind} data-new={isNew} data-ok={step.ok} data-base={isBase}>
      <span className="step-n">{String(step.n).padStart(2, "0")}</span>
      <span className="step-icon">
        <Icon name={icon} />
      </span>
      <span className="step-body">
        <span className="step-title">
          <LiveText step={step} text={step.title} rules={TITLE_RULES[step.kind]} />
        </span>
        <span className="step-detail">
          <LiveText step={step} text={step.detail} rules={DETAIL_RULES[step.kind]} />
        </span>
        {!step.ok && <span className="step-error">{step.error ?? "This step could not be built."}</span>}
      </span>
      {!isBase && (
        <button
          type="button"
          className="step-delete"
          title={`Delete step ${step.n}`}
          aria-label={`Delete step ${step.n}, ${step.title}`}
          onClick={() => act({ type: "delete", target: { by: "step", step: step.n } })}
        >
          <Icon name="close" size={12} />
        </button>
      )}
    </li>
  );
}

/** Gap between steps that land together, so each one gets its own moment. */
const REVEAL_GAP_MS = 500;

/**
 * When each step shows in the list. The part itself is always live; only the
 * list paces itself. A step that lands with nothing queued shows at once; one
 * that lands while others are still waiting shows REVEAL_GAP_MS after the last.
 */
function useStaggeredReveal(steps: StepView[], restoring: boolean): { shown: (id: string) => boolean; queued: (id: string) => boolean } {
  const revealAt = useRef<Map<string, number> | null>(null);
  const lastSlot = useRef(0);
  const [, tick] = useState(0);
  const now = Date.now();

  if (!revealAt.current) {
    // What is already there when the panel first draws is not news.
    revealAt.current = new Map(steps.map((s) => [s.id, 0]));
  }
  const map = revealAt.current;
  const reduced = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
  for (const s of steps) {
    if (map.has(s.id)) continue;
    const at = restoring || reduced ? 0 : Math.max(now, lastSlot.current + REVEAL_GAP_MS);
    if (at) lastSlot.current = at;
    map.set(s.id, at);
  }
  const live = new Set(steps.map((s) => s.id));
  for (const id of map.keys()) if (!live.has(id)) map.delete(id);

  const next = Math.min(...[...map.values()].filter((at) => at > now));
  useEffect(() => {
    if (!Number.isFinite(next)) return;
    const t = window.setTimeout(() => tick((n) => n + 1), next - Date.now());
    return () => window.clearTimeout(t);
  }, [next]);

  return { shown: (id) => (map.get(id) ?? 0) <= now, queued: (id) => (map.get(id) ?? 0) > 0 };
}

/** How long the strip stays lit after a part was put on the shelf. */
const SHELF_LIT_MS = 2200;

/** "Plate, 96 by 64, 3 thick" as the strip shows it: "Plate 96 × 64 × 3", so the numbers fit. */
function shortName(name: string): string {
  return name
    .replace(/,? (\d+(?:\.\d+)?) thick\b/g, " × $1")
    .replace(/ by /g, " × ")
    .replace(/,? (\d+(?:\.\d+)?) wide\b/g, " × $1")
    .replace(/,? (\d+(?:\.\d+)?) across\b/g, " Ø$1")
    .replace(/,/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** The kind of part ("Plate") and its size ("96 × 64 × 3"), for the two lines of a strip entry. */
function splitName(name: string): { kind: string; dims: string } {
  const short = shortName(name);
  const at = short.search(/\s(?=[Ø\d])/);
  return at < 0 ? { kind: short, dims: "" } : { kind: short.slice(0, at), dims: short.slice(at + 1) };
}

/**
 * The parts shelf: every part made this visit, the open one marked. Only shown
 * once there are two, so a new part visibly kept the old one.
 */
function PartsStrip() {
  const shelf = useApp((s) => s.shelf);
  const grew = useApp((s) => s.shelfGrew);
  const [lit, setLit] = useState(false);
  const openRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!grew) return;
    setLit(true);
    const t = window.setTimeout(() => setLit(false), SHELF_LIT_MS);
    return () => window.clearTimeout(t);
  }, [grew]);
  useEffect(() => {
    openRef.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [shelf.index, shelf.items.length]);
  if (shelf.items.length < 2) return null;
  return (
    <nav className="parts-strip" aria-label="Parts" data-testid="parts-strip" data-lit={lit}>
      <span className="parts-label">Parts</span>
      <ol className="parts-list">
        {shelf.items.map((item, i) => {
          const open = i === shelf.index;
          return (
            <li key={`${i}-${item.name}`}>
              <button
                type="button"
                ref={open ? openRef : undefined}
                className="part-tab"
                data-testid="part-tab"
                data-open={open}
                aria-current={open ? "true" : undefined}
                title={open ? `Part ${i + 1}, ${item.name}, is open` : `Open part ${i + 1}, ${item.name}`}
                onClick={() => {
                  if (!open) act({ type: "part", op: "open", n: i + 1 });
                }}
              >
                <span className="part-n">{i + 1}</span>
                <span className="shelf-line">
                  <span className="shelf-name">{splitName(item.name).kind}</span>
                  <span className="part-steps">
                    {item.steps} step{item.steps === 1 ? "" : "s"}
                  </span>
                </span>
                <span className="shelf-dims">{splitName(item.name).dims}</span>
              </button>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

export function StepsPanel() {
  const steps = useApp((s) => s.part.steps);
  const newest = useApp((s) => s.newestStep);
  const restoring = useApp((s) => s.restoring);
  const { shown, queued } = useStaggeredReveal(steps, restoring);
  const visible = steps.filter((s) => shown(s.id));

  return (
    <aside className="steps" aria-label="Steps">
      <PartsStrip />
      <header className="steps-head">
        <h2>Steps</h2>
        {visible.length > 0 && <span className="count">{visible.length}</span>}
      </header>
      {steps.length ? (
        <>
          <ol className="steps-list">
            {visible.map((step) => (
              <StepRow key={step.id} step={step} isNew={step.id === newest} isBase={step.n === 1} queued={queued(step.id)} />
            ))}
          </ol>
          <p className="steps-foot">
            <span className="steps-foot-icon" aria-hidden="true">
              <Icon name="pointer" size={14} />
            </span>
            <span>
              Click any number to change it. Or point and say <b>make this hole M5</b>.
            </span>
          </p>
        </>
      ) : (
        <div className="steps-empty">
          {restoring ? (
            <p>Bringing back your last part.</p>
          ) : (
            <>
              <p>Everything you say becomes a step here, in plain words.</p>
              <p>Start with one sentence:</p>
              <blockquote>{FIRST_SENTENCE}</blockquote>
              <p className="faint">Click any number in a step to change it later.</p>
            </>
          )}
        </div>
      )}
      <DesignPanel />
    </aside>
  );
}
