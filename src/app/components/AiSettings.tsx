// Settings -> AI: which OpenAI-compatible endpoint reads the sentences the
// parser cannot. The hub keeps the key; this page only ever learns whether
// one is set.

import { useCallback, useEffect, useRef, useState } from "react";
import type { AiConfig, AiConfigPatch, AiMode, AiPreset } from "../../core/ai";
import { AI_PRESETS, buildAiRequest } from "../../core/ai";
import { getAiConfig, interpret, listAiModels, saveAiConfig } from "../ai";
import { Icon } from "../icons";
import { useApp } from "../store";

const TEST_SENTENCE = "make me a plate 100 by 60, 3 thick";

type Status = { tone: "ok" | "bad" | "info"; text: string } | null;

/** One line for the Settings popover: what is set up, and a button to change it. */
export function AiSummary() {
  const open = useApp((s) => s.settingsOpen);
  const aiOpen = useApp((s) => s.aiOpen);
  const [config, setConfig] = useState<AiConfig | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!open || aiOpen) return;
    let live = true;
    void getAiConfig().then((c) => {
      if (!live) return;
      if (c.ok) {
        setConfig(c);
        setError("");
      } else setError(c.message);
    });
    return () => {
      live = false;
    };
  }, [open, aiOpen]);

  const preset = config && AI_PRESETS.find((p) => p.key === config.preset);
  const line = error
    ? error
    : !config
      ? "Checking..."
      : config.disabledByEnv
        ? "Off (SPOKEN_PARTS_AI=off)"
        : !config.enabled
          ? "Off"
          : config.ready
            ? `${preset?.name ?? "Custom"} · ${config.model}`
            : "Not set up. Free wording needs a model.";
  return (
    <div className="field field-row">
      <div className="field-head">
        <span>AI for free wording</span>
        <small data-testid="ai-summary">{line}</small>
      </div>
      <button type="button" className="text-button" data-testid="ai-open" onClick={() => useApp.setState({ aiOpen: true, settingsOpen: false })}>
        {config?.ready ? "Change" : "Set up"}
      </button>
    </div>
  );
}

function presetFor(key: string): AiPreset | undefined {
  return AI_PRESETS.find((p) => p.key === key);
}

export function AiSettings() {
  const open = useApp((s) => s.aiOpen);
  const [config, setConfig] = useState<AiConfig | null>(null);
  const [enabled, setEnabled] = useState(true);
  const [preset, setPreset] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [model, setModel] = useState("");
  const [mode, setMode] = useState<AiMode>("tools");
  const [key, setKey] = useState("");
  const [models, setModels] = useState<string[]>([]);
  const [status, setStatus] = useState<Status>(null);
  const [working, setWorking] = useState("");
  const dialog = useRef<HTMLDivElement>(null);

  const close = useCallback(() => useApp.setState({ aiOpen: false }), []);

  const take = (c: AiConfig) => {
    setConfig(c);
    setEnabled(c.enabled);
    setPreset(c.preset || "");
    setBaseUrl(c.baseUrl);
    setModel(c.model);
    setMode(c.mode);
    setKey("");
  };

  useEffect(() => {
    if (!open) return;
    setStatus(null);
    setModels([]);
    void getAiConfig().then((c) => (c.ok ? take(c) : setStatus({ tone: "bad", text: c.message })));
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      close();
    };
    window.addEventListener("keydown", onKey, true);
    requestAnimationFrame(() => dialog.current?.querySelector<HTMLElement>("select, input")?.focus());
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open, close]);

  if (!open) return null;

  const locked = new Set(config?.locked ?? []);
  const p = presetFor(preset);
  const noKey = !!p?.noKey;

  const pickPreset = (k: string) => {
    setPreset(k);
    const next = presetFor(k);
    if (next && next.key !== "custom") setBaseUrl(next.baseUrl);
    setModel(next?.model ?? "");
    setModels([]);
    setStatus(null);
  };

  const patch = (): AiConfigPatch => {
    const out: AiConfigPatch = { enabled, preset, baseUrl: baseUrl.trim(), model: model.trim(), mode };
    if (key.trim()) out.apiKey = key.trim();
    return out;
  };

  const save = async (): Promise<AiConfig | null> => {
    const saved = await saveAiConfig(patch());
    if (!saved.ok) {
      setStatus({ tone: "bad", text: saved.message });
      return null;
    }
    take(saved);
    return saved;
  };

  const onSave = async () => {
    setWorking("save");
    const saved = await save();
    setWorking("");
    if (saved) setStatus(saved.ready ? { tone: "ok", text: "Saved. Sentences the parser cannot read now go to this model." } : { tone: "info", text: "Saved, but not ready yet: it needs a base URL, a model and a key." });
  };

  const onLoadModels = async () => {
    setWorking("models");
    // The list comes from the endpoint as saved, so save the URL and key first.
    const saved = await save();
    if (!saved) {
      setWorking("");
      return;
    }
    const list = await listAiModels();
    setWorking("");
    if (!list.ok) {
      setStatus({ tone: "bad", text: list.message });
      return;
    }
    setModels(list.models);
    setStatus({ tone: "info", text: list.models.length ? `${list.models.length} models. Pick one from the Model field.` : "The endpoint listed no models. Type the model name." });
  };

  const onTest = async () => {
    setWorking("test");
    const saved = await save();
    if (!saved) {
      setWorking("");
      return;
    }
    if (!saved.ready) {
      setWorking("");
      setStatus({ tone: "bad", text: "Not ready: fill in the base URL, the model and the key first." });
      return;
    }
    const t0 = performance.now();
    const reply = await interpret(buildAiRequest(TEST_SENTENCE, null, null));
    const s = ((performance.now() - t0) / 1000).toFixed(1);
    setWorking("");
    if (!reply.ok) setStatus({ tone: "bad", text: reply.message });
    else if (reply.calls.some((c) => c.name === "create_part")) setStatus({ tone: "ok", text: `Works. Asked "${TEST_SENTENCE}", it called create_part in ${s} s.` });
    else if (reply.calls.length) setStatus({ tone: "info", text: `It answered in ${s} s, but called ${reply.calls.map((c) => c.name).join(", ")} instead of create_part.` });
    else
      setStatus({
        tone: "bad",
        text: `It answered in ${s} s without calling a tool${reply.text ? `: "${reply.text.slice(0, 120)}"` : ""}. ${mode === "tools" ? 'Try Tool calling: "JSON prompt".' : "Try another model."}`,
      });
  };

  const keyHint = noKey
    ? "This local server takes no key."
    : config?.keyFrom === "saved"
      ? "A key is saved. Leave empty to keep it."
      : config?.keyFrom
        ? `Using the key from ${config.keyFrom.replace(/^env /, "the environment variable ")}.`
        : p?.keyEnv.length
          ? `Paste a key, or set ${p.keyEnv[0]} before npm start.`
          : "Paste a key, if the endpoint needs one.";

  return (
    <div className="ai-scrim" onPointerDown={(e) => e.target === e.currentTarget && close()}>
      <div className="ai-dialog" role="dialog" aria-modal="true" aria-label="AI settings" ref={dialog} data-testid="ai-settings">
        <header className="ai-head">
          <div>
            <h2>AI for free wording</h2>
            <p>The fast parser runs first. What it cannot read goes to this model, which picks the right tool. Any OpenAI-compatible endpoint works.</p>
          </div>
          <button type="button" className="icon-button" aria-label="Close" onClick={close}>
            <Icon name="close" />
          </button>
        </header>

        <div className="field field-row">
          <div className="field-head">
            <span>Use the AI</span>
            <small>{config?.disabledByEnv ? "Turned off by SPOKEN_PARTS_AI=off." : "Off: only the parser reads what you say."}</small>
          </div>
          <button
            type="button"
            className="switch"
            role="switch"
            aria-checked={enabled}
            aria-label="Use the AI"
            data-on={enabled}
            disabled={config?.disabledByEnv}
            onClick={() => setEnabled(!enabled)}
          >
            <i />
          </button>
        </div>

        <label className="ai-field">
          <span>Provider</span>
          <select value={preset} disabled={locked.has("preset")} onChange={(e) => pickPreset(e.target.value)} data-testid="ai-preset">
            <option value="">Choose a provider</option>
            {AI_PRESETS.map((o) => (
              <option key={o.key} value={o.key}>
                {o.name}
              </option>
            ))}
          </select>
        </label>

        <label className="ai-field">
          <span>Base URL</span>
          <input
            type="url"
            value={baseUrl}
            placeholder="https://your-server/v1"
            spellCheck={false}
            disabled={locked.has("baseUrl")}
            onChange={(e) => setBaseUrl(e.target.value)}
            data-testid="ai-base-url"
          />
          <small>chat/completions and models are called under it.</small>
        </label>

        <label className="ai-field">
          <span>API key</span>
          <input
            type="password"
            value={key}
            autoComplete="off"
            spellCheck={false}
            placeholder={config?.hasKey ? "•••••••• (set)" : noKey ? "Not needed" : "Paste your key"}
            disabled={locked.has("apiKey") || noKey}
            onChange={(e) => setKey(e.target.value)}
            data-testid="ai-key"
          />
          <small>
            {keyHint}
            {p?.keyUrl && !noKey && (
              <>
                {" "}
                <a href={p.keyUrl} target="_blank" rel="noreferrer">
                  Get a key
                </a>
              </>
            )}
            {config?.keyFrom === "saved" && (
              <>
                {" "}
                <button
                  type="button"
                  className="link-button"
                  onClick={async () => {
                    const saved = await saveAiConfig({ apiKey: "" });
                    if (saved.ok) take(saved);
                    setStatus(saved.ok ? { tone: "info", text: "Saved key removed." } : { tone: "bad", text: saved.message });
                  }}
                >
                  Remove saved key
                </button>
              </>
            )}
          </small>
        </label>

        <label className="ai-field">
          <span>Model</span>
          <div className="ai-inline">
            <input
              type="text"
              value={model}
              list="ai-models"
              placeholder="Model name, or load the list"
              spellCheck={false}
              disabled={locked.has("model")}
              onChange={(e) => setModel(e.target.value)}
              data-testid="ai-model"
            />
            <button type="button" className="text-button" disabled={!!working || !baseUrl.trim()} onClick={onLoadModels}>
              {working === "models" ? "Loading" : "Load models"}
            </button>
          </div>
          <datalist id="ai-models">
            {models.map((m) => (
              <option key={m} value={m} />
            ))}
          </datalist>
        </label>

        <div className="ai-field">
          <span>Tool calling</span>
          <div className="segmented" role="radiogroup" aria-label="Tool calling">
            {(
              [
                ["tools", "Native tools"],
                ["json", "JSON prompt"],
              ] as const
            ).map(([k, label]) => (
              <button key={k} type="button" role="radio" aria-checked={mode === k} data-active={mode === k} onClick={() => setMode(k)}>
                {label}
              </button>
            ))}
          </div>
          <small>Native tools for most models. JSON prompt for small or local models that cannot call tools.</small>
        </div>

        {status && (
          <p className="ai-status" data-tone={status.tone} data-testid="ai-status">
            {status.text}
          </p>
        )}

        <footer className="ai-foot">
          <button type="button" className="text-button" disabled={!!working} onClick={onTest} data-testid="ai-test">
            {working === "test" ? "Testing" : "Test"}
          </button>
          <button type="button" className="primary-button" disabled={!!working} onClick={onSave} data-testid="ai-save">
            {working === "save" ? "Saving" : "Save"}
          </button>
        </footer>
      </div>
    </div>
  );
}
