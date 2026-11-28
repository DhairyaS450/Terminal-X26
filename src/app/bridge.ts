// WebSocket link to the local hub, which is how VoiceOS reaches this tab.
// The app is complete without it: when the hub is down this only keeps
// trying quietly in the background.

import type { BrowserToHub, HubToBrowser, PointerSummary, TabStatus } from "../core/protocol";
import type { ExecOutcome } from "./exec";
import { handleExec, markPointer, runVoice, safeSummary, voiceTwin } from "./exec";
import { getHover, getViewport } from "./runtime";
import { toast, useApp } from "./store";

const MIN_GAP_MS = 250;
const HEARTBEAT_MS = 5000;
// The hub is local, so a retry each second costs nothing and a restarted hub finds its old tab at once.
const BACKOFF_MS = [300, 600, 1000];

let socket: WebSocket | null = null;
let attempts = 0;
let retryTimer = 0;
let statusTimer = 0;
let lastSent = 0;
let lastBody = "";
let started = false;
let wasOnline = false;

function tabId(): string {
  const key = "spoken-parts:tab";
  let id = sessionStorage.getItem(key);
  if (!id) {
    id = typeof crypto.randomUUID === "function" ? crypto.randomUUID() : `tab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    sessionStorage.setItem(key, id);
  }
  return id;
}

function send(msg: BrowserToHub): void {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(msg));
}

function pointerSummary(): PointerSummary | null {
  const hover = getHover();
  const vp = getViewport();
  if (!hover?.pick || !vp) return null;
  const sel = vp.getSelection();
  return {
    kind: hover.pick.kind,
    desc: hover.label || hover.pick.kind,
    point: hover.pick.point,
    selectedFaces: sel.faces.length,
    selectedEdges: sel.edges.length,
  };
}

function status(): TabStatus {
  return {
    focused: document.hasFocus(),
    visible: document.visibilityState === "visible",
    part: safeSummary(),
    pointer: pointerSummary(),
  };
}

/**
 * Send the status right away. `force` sends it even when nothing changed
 * since the last one: the heartbeat, and the first word on a new connection.
 */
function sendStatusNow(force = false): void {
  window.clearTimeout(statusTimer);
  statusTimer = 0;
  if (socket?.readyState !== WebSocket.OPEN) return;
  const body = JSON.stringify({ t: "status", ...status() } satisfies BrowserToHub);
  if (!force && body === lastBody) return;
  lastBody = body;
  lastSent = performance.now();
  socket.send(body);
}

/**
 * Tell the hub something changed. A new part goes out at once (`now`); what
 * the mouse points at changes with every move, so that is held to four
 * messages a second however often this is called.
 */
export function reportStatus(now = false): void {
  if (socket?.readyState !== WebSocket.OPEN) return;
  if (now) {
    sendStatusNow();
    return;
  }
  if (statusTimer) return;
  const wait = MIN_GAP_MS - (performance.now() - lastSent);
  if (wait <= 0) sendStatusNow();
  else statusTimer = window.setTimeout(sendStatusNow, wait);
}

/**
 * Focus and visibility decide whether VoiceOS hands a sentence to this tab at
 * all, so those changes never wait for the throttle.
 */
function reportAttention(): void {
  sendStatusNow();
}

function failure(e: unknown): ExecOutcome {
  console.error("exec:", e);
  return {
    results: [{ ok: false, type: "unknown", say: "That did not work, and nothing was changed. Say it again, or say undo.", changed: false }],
    state: safeSummary(),
  };
}

function connect(): void {
  window.clearTimeout(retryTimer);
  const scheme = location.protocol === "https:" ? "wss" : "ws";
  let ws: WebSocket;
  try {
    ws = new WebSocket(`${scheme}://${location.host}/ws`);
  } catch {
    scheduleRetry();
    return;
  }
  socket = ws;

  ws.onopen = () => {
    if (socket !== ws) return;
    send({ t: "hello", tabId: tabId() });
    sendStatusNow(true);
  };

  ws.onmessage = (ev) => {
    if (socket !== ws || typeof ev.data !== "string") return;
    let msg: HubToBrowser;
    try {
      msg = JSON.parse(ev.data) as HubToBrowser;
    } catch {
      return;
    }
    if (msg.t === "hello") {
      attempts = 0;
      useApp.setState({ hub: "online", exportDir: msg.exportDir ?? null });
      if (!wasOnline) toast("VoiceOS linked", "ok");
      wasOnline = true;
      sendStatusNow(true);
    } else if (msg.t === "mark") {
      markPointer(msg.speechMs, msg.at);
    } else if (msg.t === "exec") {
      const { id, at, source, text, commands, speechMs, usePointerMark, deadline } = msg;
      // A message at all means the hub is there, even if its hello was missed.
      if (useApp.getState().hub !== "online") useApp.setState({ hub: "online" });
      const req = { source, text, commands, speechMs, usePointerMark, at };
      // A sentence, as opposed to a tool call: the command bar may be handed the same words.
      const spoken = (source === "dictation" || source === "hook") && !commands?.length && !!text?.trim();
      const twin = spoken ? voiceTwin("hub", text ?? "") : null;
      const run = twin ?? (spoken ? runVoice("hub", req) : handleExec(req, { deadline }));
      run
        .then((out) => out, failure)
        .then((out) => {
          // Answer on whichever socket is live now: the link may have dropped and come back mid-build.
          send({ t: "result", id, results: out.results, state: out.state });
          sendStatusNow();
        });
    }
  };

  const closed = () => {
    if (socket !== ws) return;
    socket = null;
    lastBody = "";
    if (useApp.getState().hub === "online") toast("Hub went offline. Typing still works.", "info");
    wasOnline = false;
    useApp.setState({ hub: "offline" });
    scheduleRetry();
  };
  ws.onclose = closed;
  ws.onerror = () => {
    // A close event always follows; nothing more to do here.
  };
}

function scheduleRetry(): void {
  window.clearTimeout(retryTimer);
  const wait = BACKOFF_MS[Math.min(attempts, BACKOFF_MS.length - 1)];
  attempts += 1;
  retryTimer = window.setTimeout(connect, wait);
}

export function startBridge(): void {
  if (started) return;
  started = true;
  connect();
  window.addEventListener("focus", reportAttention);
  window.addEventListener("blur", reportAttention);
  document.addEventListener("visibilitychange", () => {
    reportAttention();
    // Coming back to the tab: do not wait out a long backoff.
    if (document.visibilityState === "visible" && !socket) {
      attempts = 0;
      connect();
    }
  });
  window.setInterval(() => {
    if (socket?.readyState === WebSocket.OPEN && performance.now() - lastSent >= HEARTBEAT_MS - 50) sendStatusNow(true);
  }, 1000);
  window.addEventListener("pagehide", () => {
    window.clearTimeout(retryTimer);
    const ws = socket;
    socket = null;
    ws?.close();
  });
  // A page brought back from the back/forward cache has no socket any more.
  window.addEventListener("pageshow", (e) => {
    if (!e.persisted || socket) return;
    attempts = 0;
    connect();
  });
}
