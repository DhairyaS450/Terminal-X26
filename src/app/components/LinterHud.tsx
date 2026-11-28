// The hardware linter on stage: red or green for the chosen process, each
// finding as a row (click to point at it on the part), and Auto-Fix, the same
// command VoiceOS runs for "fix it for laser cutting". Green offers the export.

import { LINT_PROFILES, fromProcess } from "../../core/linter";
import type { DesignIssue, Process } from "../../core/types";
import { act, focusLint } from "../boot";
import { getViewport } from "../runtime";
import { useApp } from "../store";

/** Auto-Fix for the process chosen now: the button, Alt+F and "fix it for ..." all run this. */
export function runAutoFix(): void {
  const { part } = useApp.getState();
  if (!part.hasPart) return;
  act({ type: "fix", all: true, process: part.process });
}

/** What each process is exported as when it passes. */
const EXPORT: Record<Process, { formats: ("stl" | "dxf" | "step")[]; label: string }> = {
  fdm: { formats: ["stl"], label: "Export STL" },
  laser: { formats: ["dxf"], label: "Export DXF" },
  cnc: { formats: ["step"], label: "Export STEP" },
};

const lintId = (i: DesignIssue) => (i.id.startsWith("lint:") ? i.id.slice(5) : null);

function pointAt(i: DesignIssue): void {
  const id = lintId(i);
  if (id) {
    // Toggle: a second click lets the whole list glow again.
    focusLint(useApp.getState().lintFocus === id ? null : id);
    return;
  }
  if (!i.at) return;
  try {
    getViewport()?.applyEffect({ ui: "mark", at: i.at, from: i.from, to: i.to, label: i.title });
  } catch (e) {
    console.error("viewport:", e);
  }
}

export function LinterHud() {
  const issues = useApp((s) => s.part.issues);
  const process = useApp((s) => s.part.process);
  const focus = useApp((s) => s.lintFocus);
  const busy = useApp((s) => s.busy > 0);
  const real = issues.filter((i) => i.severity !== "info");
  const fixable = real.filter((i) => i.fix).length;
  const profile = LINT_PROFILES[fromProcess(process)];
  const passed = real.length === 0;
  const exp = EXPORT[process];

  return (
    <section className="lint" data-state={passed ? "pass" : "fail"} data-testid="linter-hud" aria-label="Hardware linter" aria-live="polite">
      <header className="lint-head">
        <span className="lint-dot" aria-hidden="true" />
        <span className="lint-verdict" data-testid="lint-verdict">
          {passed ? `Manufacturable for ${profile.label}` : `${real.length} issue${real.length === 1 ? "" : "s"} for ${profile.label}`}
        </span>
        <span className="lint-mark" aria-hidden="true">
          {passed ? "✓" : "✕"}
        </span>
      </header>

      {!passed && (
        <ul className="lint-issues">
          {real.map((i) => (
            <li key={i.id}>
              <button
                type="button"
                className="lint-issue"
                data-testid="lint-issue"
                data-rule={i.code ?? i.rule}
                data-severity={i.severity}
                data-focus={lintId(i) !== null && lintId(i) === focus}
                title={i.fix ? `${i.detail} · Auto-Fix: ${i.fix.label}` : i.detail}
                onClick={() => pointAt(i)}
              >
                <span className="lint-badge" data-severity={i.severity}>
                  {i.severity === "error" ? "Error" : "Warn"}
                </span>
                <span className="lint-body">
                  <span className="lint-title">{i.title}</span>
                  <span className="lint-fix">{i.fix ? `→ ${i.fix.label}` : "Needs a redesign"}</span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}

      {!passed && fixable > 0 && (
        <button type="button" className="lint-autofix" data-testid="auto-fix" disabled={busy} onClick={runAutoFix}>
          Auto-Fix for {profile.label}
          <kbd>Alt F</kbd>
        </button>
      )}
      {passed && (
        <button type="button" className="lint-export" data-testid="lint-export" disabled={busy} onClick={() => act({ type: "export", formats: exp.formats })}>
          {exp.label}
        </button>
      )}
      <p className="lint-hint">
        {passed ? `Say “switch to ${process === "cnc" ? "laser cutting" : "CNC"}” to lint it again.` : `Or say “fix it for ${profile.name}”.`}
      </p>
    </section>
  );
}
