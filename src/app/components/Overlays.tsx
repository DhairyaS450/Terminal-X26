// Things that float over the workspace: toasts, the empty state and the
// cheat sheet.

import { act, sayText } from "../boot";
import { loadDemoPart } from "../demo";
import { Icon } from "../icons";
import { FIRST_SENTENCE, PHRASES, STARTERS } from "../phrases";
import { dismissToast, useApp } from "../store";

export function Toasts() {
  const toasts = useApp((s) => s.toasts);
  return (
    <div className="toasts" role="status" aria-live="polite">
      {toasts.map((t) => (
        <button type="button" className="toast" key={t.id} data-tone={t.tone} data-testid="toast" onClick={() => dismissToast(t.id)} title="Dismiss">
          <span className="toast-icon">
            <Icon name={t.tone === "ok" ? "check" : t.tone === "bad" ? "alert" : "info"} size={14} />
          </span>
          <span className="toast-text">{t.text}</span>
        </button>
      ))}
    </div>
  );
}

export function EmptyState() {
  const kernel = useApp((s) => s.kernel);
  return (
    <div className="empty" data-testid="empty-state">
      <div className="empty-mic" aria-hidden="true">
        <span />
        <span />
        <Icon name="mic" size={44} />
      </div>
      <p className="empty-say">
        <span>Say</span> “{FIRST_SENTENCE}”
      </p>
      <p className="empty-sub">The mouse says where. Your voice says what, and how much.</p>
      <button type="button" className="empty-demo" data-testid="empty-demo" onClick={() => void loadDemoPart()}>
        <span className="empty-demo-dot" aria-hidden="true" />
        <span>
          <b>Load the demo bracket</b>
          <small>Lint it for 3D print, laser or CNC, then say “fix it”. Alt+0</small>
        </span>
      </button>
      <div className="starters">
        {STARTERS.map((s) => (
          <button type="button" className="starter" key={s.label} data-testid="starter" onClick={() => sayText(s.text)}>
            <span className="starter-icon">
              <Icon name={s.icon} size={28} />
            </span>
            <span className="starter-text">
              <b>{s.label}</b>
              <small>{s.detail}</small>
            </span>
          </button>
        ))}
      </div>
      <p className="empty-status" data-state={kernel}>
        {kernel === "loading" && (
          <>
            <span className="spinner" aria-hidden="true" />
            Loading the geometry kernel. You can already speak.
          </>
        )}
        {kernel === "failed" && "The geometry kernel could not start. Reload the page."}
        {kernel === "ready" && (
          <span>
            Or type it below. Say <b>help</b> for more things to say.
          </span>
        )}
      </p>
    </div>
  );
}

export function CheatSheet() {
  const open = useApp((s) => s.cheatOpen);
  const hoverLabel = useApp((s) => s.hoverLabel);
  if (!open) return null;
  return (
    <aside className="sheet" aria-label="Things to say" data-testid="cheat-sheet">
      <header className="sheet-head">
        <div>
          <h2>Things to say</h2>
          <p>Click one to run it, or say it your own way.</p>
        </div>
        <button type="button" className="icon-button" aria-label="Close" onClick={() => useApp.setState({ cheatOpen: false })}>
          <Icon name="close" />
        </button>
      </header>
      <div className="sheet-body">
        {PHRASES.map((group) => (
          <section className="sheet-group" key={group.title}>
            <h3>
              {group.title}
              {group.pointer && (
                <span className="sheet-pointer" data-live={!!hoverLabel}>
                  <Icon name="pointer" size={12} />
                  {hoverLabel ? `this = ${hoverLabel}` : "point first"}
                </span>
              )}
            </h3>
            {group.note && <p className="sheet-note">{group.note}</p>}
            <ul>
              {group.phrases.map((phrase) => (
                <li key={phrase}>
                  <button
                    type="button"
                    className="phrase"
                    data-testid="phrase"
                    // Pointing happened before the click on this list, so look back for it.
                    onClick={() => sayText(phrase, group.pointer ? { pointerWindowMs: 12000 } : {})}
                  >
                    {phrase}
                  </button>
                </li>
              ))}
            </ul>
          </section>
        ))}
        <section className="sheet-group sheet-keys">
          <h3>Keys</h3>
          <dl>
            <div>
              <dt>
                <kbd>/</kbd>
              </dt>
              <dd>Focus the command bar</dd>
            </div>
            <div>
              <dt>
                <kbd>↑</kbd> <kbd>↓</kbd>
              </dt>
              <dd>Recall what you said</dd>
            </div>
            <div>
              <dt>
                <kbd>Ctrl</kbd> <kbd>Z</kbd>
              </dt>
              <dd>Undo, with Shift to redo</dd>
            </div>
            <div>
              <dt>
                <kbd>Shift</kbd> click
              </dt>
              <dd>Add to "these"</dd>
            </div>
            <div>
              <dt>
                <kbd>Esc</kbd>
              </dt>
              <dd>Clear the selection</dd>
            </div>
            <div>
              <dt>
                <kbd>Ctrl</kbd> <kbd>Alt</kbd> <kbd>T</kbd>
              </dt>
              <dd>Race clock, or say "start the clock"</dd>
            </div>
            <div>
              <dt>
                <kbd>Ctrl</kbd> <kbd>Alt</kbd> <kbd>1-6</kbd>
              </dt>
              <dd>Jump to a step of the demo part</dd>
            </div>
          </dl>
          <button type="button" className="sheet-reset" onClick={() => act({ type: "reset" })}>
            Start over
          </button>
        </section>
      </div>
    </aside>
  );
}
