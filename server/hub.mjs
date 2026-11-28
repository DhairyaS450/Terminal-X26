#!/usr/bin/env node
// The Spoken Parts hub: a small local relay between MCP clients (VoiceOS,
// Claude, ...) and the browser tab that owns the part (WebSocket).
//
//   MCP client --HTTP POST /mcp--> this file (server/mcp.bundle.mjs, built from voiceos/src/mcp.ts)
//              --/api/*--> this file --WebSocket--> browser tab
//
// The wire format is defined in src/core/protocol.ts. This file is plain Node
// ESM with no build step so `node server/hub.mjs` (or `bun server/hub.mjs`)
// just works.

import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { WebSocketServer } from "ws";
import { interpret, listModels, publicConfig, saveConfig, validateInterpret } from "./ai.mjs";

export const DEFAULT_PORT = 4517;
export const HUB_HEADER = "x-spoken-parts";
export const DEV_URL = "http://localhost:5273";
/** Same number as PROTOCOL in src/core/protocol.ts (voiceos/verify.mjs checks they agree). */
export const PROTOCOL = 3;

const HOST = "127.0.0.1";
const HERE = path.dirname(fileURLToPath(import.meta.url));
/** The MCP server, bundled by voiceos/build.mjs from voiceos/src/mcp.ts. */
export const MCP_BUNDLE = path.join(HERE, "mcp.bundle.mjs");
const PROJECT = path.resolve(HERE, "..");

const MAX_JSON_BYTES = 2 * 1024 * 1024;
const MAX_FILE_BYTES = 200 * 1024 * 1024;
// How much of an oversized body we are willing to read and throw away so the
// caller still gets a clean answer instead of a reset connection.
const DRAIN_EXTRA_BYTES = 64 * 1024 * 1024;
// The tab sends statuses and results, never file bytes (those go to /api/files).
const MAX_WS_PAYLOAD = 4 * 1024 * 1024;
const MAX_STATUS_BYTES = 512 * 1024;
const DEFAULT_TIMEOUT_MS = 15000;
const MAX_TIMEOUT_MS = 120000;
const MIN_TIMEOUT_MS = 50;
const MAX_QUEUE = 64;
const MAX_COMMANDS = 500;
const PING_MS = 15000;
const OPEN_DELAY_MS = 1500;
// A tab that was connected to the previous hub on this port retries for up to about 9 s
// (src/app/bridge.ts backs off up to 8 s); opening a new one before then gives two tabs.
const REOPEN_DELAY_MS = 10000;
const RECENT_TAB_MS = 5 * 60 * 1000;
// A tab that never answers a timed-out command is released after this long.
const STUCK_RELEASE_MS = 120000;
// How long a finished exec is remembered by its requestId, so a caller that
// lost its connection and asks again gets the first answer, not a second run.
const REQUEST_MEMORY_MS = 60000;
const MAX_REMEMBERED = 256;
const MAX_SPEECH_MS = 10 * 60 * 1000;

const SOURCES = new Set(["typed", "dictation", "agent", "intent", "hook", "api"]);
const FILE_EXTENSIONS = new Set(["stl", "step", "dxf", "png", "json"]);
const WINDOWS_DEVICE = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;
const LOCAL_ORIGIN = /^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?$/;
const DEV_ORIGINS = new Set([DEV_URL, "http://127.0.0.1:5273"]);
const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?$/i;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".hdr": "image/vnd.radiance",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".txt": "text/plain; charset=utf-8",
  ".glb": "model/gltf-binary",
  ".gltf": "model/gltf+json",
  ".stl": "model/stl",
  ".step": "model/step",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
};

function readVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT, "package.json"), "utf8"));
    if (typeof pkg.version === "string") return pkg.version;
  } catch {
    // Fall through: the hub still works without a readable package.json.
  }
  return "0.0.0";
}

/**
 * A short hash of this file and the MCP bundle it serves, so a hub left
 * running from an older build (of either) can be told apart and replaced.
 */
export const BUILD = (() => {
  try {
    const hash = createHash("sha1").update(fs.readFileSync(fileURLToPath(import.meta.url)));
    if (fs.existsSync(MCP_BUNDLE)) hash.update(fs.readFileSync(MCP_BUNDLE));
    return hash.digest("hex").slice(0, 12);
  } catch {
    return "unknown";
  }
})();

/**
 * The Documents folder Explorer shows. Windows 11 often moves it into
 * OneDrive, and then <home>/Documents is a different, plain folder nobody opens.
 */
export function documentsDir() {
  if (process.platform === "win32") {
    try {
      const out = execFileSync("reg", ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders", "/v", "Personal"], {
        encoding: "utf8",
        timeout: 3000,
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
      });
      const m = /Personal\s+REG_(?:EXPAND_)?SZ\s+(.+)/i.exec(out);
      if (m) {
        const expanded = m[1].trim().replace(/%([^%]+)%/g, (whole, name) => process.env[name] ?? whole);
        if (!expanded.includes("%") && path.isAbsolute(expanded)) return expanded;
      }
    } catch {
      // Fall back to the plain folder below.
    }
  }
  return path.join(os.homedir(), "Documents");
}

export function defaultExportDir() {
  return process.env.SPOKEN_PARTS_EXPORT_DIR ? path.resolve(process.env.SPOKEN_PARTS_EXPORT_DIR) : path.join(documentsDir(), "Spoken Parts");
}

/** Where a hub remembers that a tab was connected, so the next hub on the port waits for it to come back. */
function tabMemoryFile(port) {
  return path.join(os.tmpdir(), `spoken-parts-hub-${port}.json`);
}

export function tabSeenRecently(port, now = Date.now()) {
  try {
    const { lastTabAt } = JSON.parse(fs.readFileSync(tabMemoryFile(port), "utf8"));
    return typeof lastTabAt === "number" && now - lastTabAt >= 0 && now - lastTabAt < RECENT_TAB_MS;
  } catch {
    return false;
  }
}

/** Opens a URL in the default browser. Detached, and never throws. */
export function openInBrowser(url) {
  try {
    let command;
    let args;
    if (process.platform === "win32") {
      // `start` treats its first quoted argument as a window title, hence the empty one.
      command = "cmd";
      args = ["/c", "start", "", url];
    } else if (process.platform === "darwin") {
      command = "open";
      args = [url];
    } else {
      command = "xdg-open";
      args = [url];
    }
    const child = spawn(command, args, { detached: true, stdio: "ignore", windowsHide: true });
    child.on("error", () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

/**
 * A safe export file name, or null. The name must already be a bare file name:
 * anything with a path in it is refused rather than trimmed, so a caller never
 * ends up with a file somewhere other than where it asked.
 */
export function safeFileName(raw) {
  if (typeof raw !== "string") return null;
  if (raw.length === 0 || raw.length > 120) return null;
  if (!/^[A-Za-z0-9._ -]+$/.test(raw)) return null;
  if (raw.startsWith(".") || raw.startsWith(" ")) return null;
  if (raw.endsWith(".") || raw.endsWith(" ")) return null;
  if (raw.includes("..")) return null;
  const dot = raw.lastIndexOf(".");
  if (dot <= 0) return null;
  const stem = raw.slice(0, dot);
  const ext = raw.slice(dot + 1).toLowerCase();
  if (!FILE_EXTENSIONS.has(ext)) return null;
  // Windows resolves "nul.stl" and friends to devices, whatever the extension.
  if (WINDOWS_DEVICE.test(stem.split(".")[0].trim())) return null;
  return raw;
}

function isPlainObject(v) {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Checks an /api/exec body. Returns { ok, request, timeoutMs, requestId } or { ok: false, message }. */
export function validateExec(body) {
  if (!isPlainObject(body)) return { ok: false, message: "The body must be a JSON object." };
  if (typeof body.source !== "string" || !SOURCES.has(body.source)) {
    return { ok: false, message: `"source" is required and must be one of: ${[...SOURCES].join(", ")}.` };
  }
  const request = { source: body.source };

  if (body.text !== undefined && body.text !== null) {
    if (typeof body.text !== "string") return { ok: false, message: '"text" must be a string.' };
    if (body.text.trim().length > 0) request.text = body.text;
  }
  if (body.commands !== undefined && body.commands !== null) {
    if (!Array.isArray(body.commands)) return { ok: false, message: '"commands" must be an array.' };
    if (body.commands.length > MAX_COMMANDS) return { ok: false, message: `"commands" holds more than ${MAX_COMMANDS} commands.` };
    for (const c of body.commands) {
      if (!isPlainObject(c) || typeof c.type !== "string" || c.type.length === 0) {
        return { ok: false, message: 'Every command must be an object with a "type".' };
      }
    }
    if (body.commands.length > 0) request.commands = body.commands;
  }
  if (request.text === undefined && request.commands === undefined) {
    return { ok: false, message: 'Send "text" or "commands".' };
  }
  if (body.speechMs !== undefined && body.speechMs !== null) {
    if (typeof body.speechMs !== "number" || !Number.isFinite(body.speechMs) || body.speechMs < 0) {
      return { ok: false, message: '"speechMs" must be a number of milliseconds.' };
    }
    request.speechMs = body.speechMs;
  }
  if (body.usePointerMark !== undefined && body.usePointerMark !== null) {
    if (typeof body.usePointerMark !== "boolean") return { ok: false, message: '"usePointerMark" must be true or false.' };
    if (body.usePointerMark) request.usePointerMark = true;
  }
  let requestId = null;
  if (body.requestId !== undefined && body.requestId !== null) {
    if (typeof body.requestId !== "string" || body.requestId.length < 8 || body.requestId.length > 100) {
      return { ok: false, message: '"requestId" must be a string of 8 to 100 characters.' };
    }
    requestId = body.requestId;
  }
  let timeoutMs = DEFAULT_TIMEOUT_MS;
  if (body.timeoutMs !== undefined && body.timeoutMs !== null) {
    if (typeof body.timeoutMs !== "number" || !Number.isFinite(body.timeoutMs)) {
      return { ok: false, message: '"timeoutMs" must be a number of milliseconds.' };
    }
    timeoutMs = Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.round(body.timeoutMs)));
  }
  return { ok: true, request, timeoutMs, requestId };
}

/** Checks an /api/mark body, which may be absent. Returns { ok, speechMs } or { ok: false, message }. */
export function validateMark(body) {
  if (body === undefined || body === null) return { ok: true, speechMs: undefined };
  if (!isPlainObject(body)) return { ok: false, message: "The body must be a JSON object, or empty." };
  if (body.speechMs === undefined || body.speechMs === null) return { ok: true, speechMs: undefined };
  if (typeof body.speechMs !== "number" || !Number.isFinite(body.speechMs) || body.speechMs < 0) {
    return { ok: false, message: '"speechMs" must be a number of milliseconds.' };
  }
  return { ok: true, speechMs: Math.min(MAX_SPEECH_MS, Math.round(body.speechMs)) };
}

/**
 * Reads a whole request body, up to `limit` bytes. An oversized body is read
 * to its end and thrown away (within reason) so the answer still arrives.
 * Resolves { ok: true, body } or { ok: false, reason: "too_large" | "aborted", hangUp }.
 */
function readBody(req, limit, drainExtra = DRAIN_EXTRA_BYTES) {
  return new Promise((resolve) => {
    const declared = Number(req.headers["content-length"]);
    let over = Number.isFinite(declared) && declared > limit;
    let size = 0;
    let done = false;
    const chunks = [];
    const finish = (value) => {
      if (done) return;
      done = true;
      resolve(value);
    };
    req.on("data", (chunk) => {
      size += chunk.length;
      if (!over && size > limit) {
        over = true;
        chunks.length = 0;
      }
      if (over) {
        if (size > limit + drainExtra) {
          req.pause();
          finish({ ok: false, reason: "too_large", hangUp: true });
        }
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (over) finish({ ok: false, reason: "too_large", hangUp: false });
      else finish({ ok: true, body: Buffer.concat(chunks) });
    });
    req.on("error", () => finish({ ok: false, reason: "aborted", hangUp: true }));
    req.on("close", () => finish({ ok: false, reason: "aborted", hangUp: true }));
  });
}

/**
 * Streams a request body into a new file. Same oversize handling as readBody.
 * Resolves { ok: true, size } or { ok: false, reason: "too_large" | "empty" | "aborted" | "io", hangUp, error }.
 */
function receiveFile(req, target, limit) {
  return new Promise((resolve) => {
    const declared = Number(req.headers["content-length"]);
    let over = Number.isFinite(declared) && declared > limit;
    let size = 0;
    let done = false;
    let ioError = null;
    let out = null;

    const finish = (value) => {
      if (done) return;
      done = true;
      resolve(value);
    };
    const drop = () => {
      if (out) {
        out.destroy();
        out = null;
      }
    };

    req.on("data", (chunk) => {
      size += chunk.length;
      if (!over && size > limit) {
        over = true;
        drop();
      }
      if (over || ioError) {
        if (size > limit + DRAIN_EXTRA_BYTES) {
          req.pause();
          finish({ ok: false, reason: over ? "too_large" : "io", hangUp: true, error: ioError });
        }
        return;
      }
      if (!out) {
        out = fs.createWriteStream(target, { flags: "wx" });
        const stream = out;
        stream.on("error", (err) => {
          ioError = err;
          if (out === stream) out = null;
          // Keep reading so the caller gets an answer rather than a reset.
          req.resume();
        });
        stream.on("drain", () => req.resume());
      }
      if (!out.write(chunk)) req.pause();
    });
    req.on("end", () => {
      if (over) return finish({ ok: false, reason: "too_large", hangUp: false });
      if (ioError) return finish({ ok: false, reason: "io", hangUp: false, error: ioError });
      if (!out) return finish({ ok: false, reason: "empty", hangUp: false });
      const stream = out;
      stream.end(() => {
        if (ioError) finish({ ok: false, reason: "io", hangUp: false, error: ioError });
        else finish({ ok: true, size });
      });
    });
    const aborted = () => {
      if (done) return;
      drop();
      finish({ ok: false, reason: "aborted", hangUp: true });
    };
    req.on("error", aborted);
    req.on("close", () => {
      if (!req.complete) aborted();
    });
  });
}

async function removeQuietly(file) {
  try {
    // Windows can still hold the handle for a moment after the stream is destroyed.
    await fs.promises.rm(file, { force: true, maxRetries: 5, retryDelay: 40 });
  } catch {
    // Nothing useful to do about a temp file we cannot remove.
  }
}

/**
 * Moves a finished upload into place. If the target is locked (a slicer or CAD
 * viewer still has the last export open on Windows) it falls back to
 * "name (2).ext" and so on, so an export never fails for that reason.
 */
async function placeFile(tmp, dir, name) {
  const dot = name.lastIndexOf(".");
  const stem = name.slice(0, dot);
  const ext = name.slice(dot);
  const locked = (err) => err && (err.code === "EPERM" || err.code === "EBUSY" || err.code === "EACCES");
  let lastError = null;
  // A virus scanner often holds a brand-new file for a moment; give the plain
  // name a few tries before settling for a numbered one.
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const target = path.join(dir, name);
      await fs.promises.rename(tmp, target);
      return target;
    } catch (err) {
      lastError = err;
      if (!locked(err)) throw err;
      await new Promise((r) => setTimeout(r, 80));
    }
  }
  for (let n = 2; n <= 20; n++) {
    const target = path.join(dir, `${stem} (${n})${ext}`);
    try {
      await fs.promises.rename(tmp, target);
      return target;
    } catch (err) {
      lastError = err;
      if (!locked(err)) throw err;
    }
  }
  throw lastError ?? new Error("could not save the file");
}

function summariseExec(request) {
  if (typeof request.text === "string") {
    const flat = request.text.replace(/\s+/g, " ").trim();
    return JSON.stringify(flat.length > 60 ? `${flat.slice(0, 60)}...` : flat);
  }
  const types = (request.commands ?? []).map((c) => c.type).join(", ");
  return `[${types.length > 60 ? `${types.slice(0, 60)}...` : types}]`;
}

/**
 * Starts the hub.
 *
 * Options: port, dev, open, quiet, exportDir, distDir, plus knobs used by the
 * tests: opener(url), log(line), pingMs, openDelayMs, maxFileBytes, maxJsonBytes.
 *
 * Resolves { port, url, exportDir, close() }. Rejects with the bind error
 * (err.code === "EADDRINUSE" when the port is taken).
 */
export function startHub(options = {}) {
  const dev = Boolean(options.dev);
  const quiet = Boolean(options.quiet);
  const wantedPort = options.port ?? DEFAULT_PORT;
  const exportDir = path.resolve(options.exportDir ?? defaultExportDir());
  const distDir = path.resolve(options.distDir ?? path.join(PROJECT, "dist"));
  const pingMs = options.pingMs ?? PING_MS;
  const openDelayMs = options.openDelayMs ?? OPEN_DELAY_MS;
  const maxFileBytes = options.maxFileBytes ?? MAX_FILE_BYTES;
  const maxJsonBytes = options.maxJsonBytes ?? MAX_JSON_BYTES;
  const rememberTabs = Boolean(options.rememberTabs);
  const stuckReleaseMs = options.stuckReleaseMs ?? STUCK_RELEASE_MS;
  let lastMemoryWrite = 0;
  let boundPort = wantedPort;
  /** Note that a tab is (or just was) connected. Cheap: at most one small write every few seconds. */
  function rememberTab(force = false) {
    if (!rememberTabs) return;
    const now = Date.now();
    if (!force && now - lastMemoryWrite < 5000) return;
    lastMemoryWrite = now;
    fs.promises.writeFile(tabMemoryFile(boundPort), JSON.stringify({ lastTabAt: now })).catch(() => {});
  }
  const version = readVersion();
  const writeLog = typeof options.log === "function" ? options.log : (line) => process.stderr.write(`${line}\n`);
  const log = (line) => {
    if (!quiet) writeLog(`[hub] ${line}`);
  };
  const opener =
    typeof options.opener === "function"
      ? options.opener
      : (url) => {
          if (process.env.SPOKEN_PARTS_NO_OPEN === "1") return false;
          return openInBrowser(url);
        };

  let appUrl = dev ? DEV_URL : `http://${HOST}:${wantedPort}`;
  let closed = false;
  let tick = 0;
  let tabCounter = 0;
  let pingTimer = null;
  let openTimer = null;

  /** Every connected browser tab. */
  const tabs = new Set();
  /** requestId -> the exec job it started, while it runs and for a minute after. */
  const remembered = new Map();

  // ---------------------------------------------------------------- tabs

  function tabKey(tab) {
    // Focused now, then visible now, then whoever had focus last, then
    // whoever was visible last, then whoever connected last.
    return [tab.status?.focused ? 1 : 0, tab.status?.visible ? 1 : 0, tab.focusTick, tab.visibleTick, tab.connectTick];
  }

  function activeTab() {
    let best = null;
    let bestKey = null;
    for (const tab of tabs) {
      const key = tabKey(tab);
      if (best === null) {
        best = tab;
        bestKey = key;
        continue;
      }
      for (let i = 0; i < key.length; i++) {
        if (key[i] === bestKey[i]) continue;
        if (key[i] > bestKey[i]) {
          best = tab;
          bestKey = key;
        }
        break;
      }
    }
    return best;
  }

  /** A timed-out command the tab has not answered yet. Nothing else is sent to that tab meanwhile. */
  function stuckJob(tab) {
    const job = tab.current;
    if (!job || !job.done) return null;
    if (Date.now() - job.doneAt > stuckReleaseMs) {
      log(`tab ${tab.label} never answered a command that timed out; sending again`);
      tab.current = null;
      return null;
    }
    return job;
  }

  function pump(tab) {
    while (tab.current === null && tab.queue.length > 0) {
      const job = tab.queue.shift();
      if (job.done) continue;
      tab.current = job;
      const message = { t: "exec", id: job.id, at: job.at, deadline: job.at + job.timeoutMs, ...job.request };
      try {
        tab.ws.send(JSON.stringify(message), (err) => {
          if (err) job.settle({ ok: false, error: "no_tab", message: "The app tab went away.", results: [], state: null });
        });
      } catch {
        job.settle({ ok: false, error: "no_tab", message: "The app tab went away.", results: [], state: null });
      }
    }
  }

  function dropTab(tab, why) {
    if (!tabs.has(tab)) return;
    tabs.delete(tab);
    rememberTab(true);
    const waiting = [tab.current, ...tab.queue].filter((job) => job && !job.done);
    tab.queue.length = 0;
    for (const job of waiting) {
      job.settle({ ok: false, error: "no_tab", message: "The app tab closed before it answered.", results: [], state: null });
    }
    log(`tab ${tab.label} gone (${why}), ${tabs.size} open`);
  }

  function onTabMessage(tab, raw) {
    tab.lastSeen = Date.now();
    let msg;
    try {
      msg = JSON.parse(raw.toString("utf8"));
    } catch {
      return;
    }
    if (!isPlainObject(msg) || typeof msg.t !== "string") return;

    if (msg.t === "hello") {
      if (typeof msg.tabId !== "string" || msg.tabId.length === 0) return;
      tab.tabId = msg.tabId.slice(0, 80);
      // The id is only a label. Two connections may share one (a duplicated
      // browser tab copies its session storage); kicking the older one out
      // would make the pair fight over the connection for ever.
      tab.label = `#${tab.n} ${tab.tabId.slice(0, 8)}`;
      return;
    }

    if (msg.t === "status") {
      // A status is a few kilobytes; anything far bigger is not from the app, and it would be kept and replayed to every caller.
      if (raw.length > MAX_STATUS_BYTES) return;
      rememberTab();
      const focused = msg.focused === true;
      const visible = msg.visible === true;
      tab.status = {
        focused,
        visible,
        part: isPlainObject(msg.part) ? msg.part : null,
        pointer: isPlainObject(msg.pointer) ? msg.pointer : null,
      };
      if (focused) tab.focusTick = ++tick;
      if (visible) tab.visibleTick = ++tick;
      return;
    }

    if (msg.t === "result") {
      const job = tab.current;
      if (!job || job.id !== msg.id) return;
      if (job.done) {
        // The answer to a command that timed out: the caller was told it failed, so it is only logged.
        // Now the tab is free again for new commands.
        log(`tab ${tab.label} answered a command ${Math.round((Date.now() - job.doneAt) / 1000)} s after it timed out`);
        tab.current = null;
        pump(tab);
        return;
      }
      job.settle({
        ok: true,
        results: Array.isArray(msg.results) ? msg.results : [],
        state: isPlainObject(msg.state) ? msg.state : null,
      });
    }
  }

  function onTabConnected(ws) {
    const tab = {
      n: ++tabCounter,
      ws,
      tabId: null,
      label: `#${tabCounter}`,
      status: null,
      connectTick: ++tick,
      focusTick: 0,
      visibleTick: 0,
      lastSeen: Date.now(),
      alive: true,
      queue: [],
      current: null,
    };
    tabs.add(tab);
    rememberTab(true);
    if (openTimer) {
      clearTimeout(openTimer);
      openTimer = null;
    }
    log(`tab ${tab.label} connected, ${tabs.size} open`);

    ws.on("message", (raw, isBinary) => {
      if (isBinary) return;
      try {
        onTabMessage(tab, raw);
      } catch (err) {
        log(`tab ${tab.label} sent a message the hub could not handle: ${err?.message ?? err}`);
      }
    });
    ws.on("pong", () => {
      tab.alive = true;
      tab.lastSeen = Date.now();
    });
    ws.on("close", () => dropTab(tab, "closed"));
    ws.on("error", () => {
      dropTab(tab, "error");
      ws.terminate();
    });

    try {
      ws.send(JSON.stringify({ t: "hello", version, exportDir }));
    } catch {
      // The close handler cleans up.
    }
  }

  function heartbeat() {
    for (const tab of [...tabs]) {
      if (!tab.alive) {
        dropTab(tab, "no pong");
        tab.ws.terminate();
        continue;
      }
      tab.alive = false;
      try {
        tab.ws.ping();
      } catch {
        dropTab(tab, "error");
        tab.ws.terminate();
      }
    }
  }

  // ---------------------------------------------------------------- http helpers

  function sendJson(res, status, body, extra = {}) {
    if (res.headersSent || res.destroyed) return;
    const payload = Buffer.from(JSON.stringify(body));
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": payload.length,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...extra,
    });
    res.end(payload);
  }

  function sendText(res, status, text, extra = {}) {
    if (res.headersSent || res.destroyed) return;
    const payload = Buffer.from(text);
    res.writeHead(status, {
      "Content-Type": "text/plain; charset=utf-8",
      "Content-Length": payload.length,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...extra,
    });
    res.end(payload);
  }

  /** After an answer to a body we refused to finish reading, the connection cannot be reused. */
  function hangUpAfter(req, res) {
    res.on("finish", () => req.socket.destroy());
  }

  /**
   * Answers a request the hub will not act on. The body is read and thrown
   * away first: closing a socket with unread data resets the connection, and
   * the caller would see a network error instead of the status.
   */
  async function refuse(req, res, status, body, extra = {}) {
    const read = await readBody(req, 0, 1024 * 1024);
    if (!read.ok && read.reason === "aborted") return;
    const hangUp = !read.ok && read.hangUp;
    if (hangUp) hangUpAfter(req, res);
    const headers = hangUp ? { ...extra, Connection: "close" } : extra;
    if (typeof body === "string") sendText(res, status, body, headers);
    else sendJson(res, status, body, headers);
  }

  function localRequest(req) {
    const origin = req.headers.origin;
    if (origin !== undefined && !LOCAL_ORIGIN.test(origin)) return false;
    // A page on another site can point its own host name at 127.0.0.1; the
    // Host header gives that away.
    const host = req.headers.host;
    if (host !== undefined && !LOCAL_HOST.test(host)) return false;
    return true;
  }

  /**
   * A browser socket is only taken from the app's own page: the page always
   * connects to the host it was served from (directly, or through the Vite
   * proxy), so its Origin names that same host. Another page on this computer
   * (any localhost port) could otherwise connect, claim focus and receive the
   * person's commands.
   */
  function appSocket(req) {
    if (!localRequest(req)) return false;
    const origin = req.headers.origin;
    if (origin === undefined) return true;
    if (dev && DEV_ORIGINS.has(origin)) return true;
    const host = String(req.headers.host ?? "").toLowerCase();
    return origin.toLowerCase() === `http://${host}`;
  }

  function badRequest(res, message, status = 400, extra = {}) {
    sendJson(res, status, { ok: false, error: "bad_request", message, results: [], state: null }, extra);
  }

  // ---------------------------------------------------------------- api

  function statusBody() {
    const tab = activeTab();
    const now = Date.now();
    return {
      ok: true,
      version,
      tabs: tabs.size,
      active:
        tab && tab.status && tab.status.part
          ? {
              focused: tab.status.focused,
              visible: tab.status.visible,
              part: tab.status.part,
              pointer: tab.status.pointer,
              lastSeenMs: Math.max(0, now - tab.lastSeen),
              lastSeenAt: tab.lastSeen,
            }
          : null,
      exportDir,
      url: appUrl,
      appBuilt: dev || fs.existsSync(path.join(distDir, "index.html")),
      ai: publicConfig().ready,
      root: PROJECT,
      protocol: PROTOCOL,
      build: BUILD,
      pid: process.pid,
    };
  }

  function remember(requestId, job) {
    if (remembered.size >= MAX_REMEMBERED) {
      const now = Date.now();
      for (const [key, old] of remembered) if (old.done && now - old.doneAt > REQUEST_MEMORY_MS) remembered.delete(key);
      // Still full: forget the oldest rather than grow without bound.
      if (remembered.size >= MAX_REMEMBERED) remembered.delete(remembered.keys().next().value);
    }
    remembered.set(requestId, job);
  }

  function recall(requestId) {
    const job = remembered.get(requestId);
    if (!job) return null;
    if (job.done && Date.now() - job.doneAt > REQUEST_MEMORY_MS) {
      remembered.delete(requestId);
      return null;
    }
    return job;
  }

  async function handleExec(req, res) {
    const at = Date.now();
    const started = performance.now();
    const read = await readBody(req, maxJsonBytes);
    if (!read.ok) {
      if (read.reason === "aborted") return;
      if (read.hangUp) hangUpAfter(req, res);
      badRequest(res, `The request is larger than ${Math.round(maxJsonBytes / 1024 / 1024)} MB.`, 413, read.hangUp ? { Connection: "close" } : {});
      return;
    }
    let body;
    try {
      body = JSON.parse(read.body.toString("utf8"));
    } catch {
      badRequest(res, "The body is not valid JSON.");
      return;
    }
    const checked = validateExec(body);
    if (!checked.ok) {
      badRequest(res, checked.message);
      return;
    }
    const { request, timeoutMs, requestId } = checked;
    const what = `exec ${request.source} ${summariseExec(request)}`;
    const elapsed = () => Math.round(performance.now() - started);

    // The same request again: the caller lost its connection and retried. It
    // gets the answer of the first run; the command is never run twice.
    const earlier = requestId ? recall(requestId) : null;
    if (earlier) {
      log(`${what} -> same request again, ${earlier.done ? "answered from memory" : "joined the run in progress"}`);
      if (earlier.done) sendJson(res, 200, earlier.response);
      else earlier.answers.push(res);
      return;
    }

    const tab = activeTab();
    if (!tab) {
      log(`${what} -> no_tab ${elapsed()}ms`);
      sendJson(res, 200, { ok: false, error: "no_tab", message: "The Spoken Parts app is not open in a browser tab.", results: [], state: null, ms: elapsed() });
      return;
    }
    const stuck = stuckJob(tab);
    if (stuck) {
      log(`${what} -> busy, the tab has not finished a command that timed out ${elapsed()}ms`);
      sendJson(res, 200, {
        ok: false,
        error: "busy",
        message: "Spoken Parts is still working on an earlier command. Wait for it to finish, then say this again.",
        results: [],
        state: null,
        ms: elapsed(),
      });
      return;
    }
    if (tab.queue.length >= MAX_QUEUE) {
      log(`${what} -> busy ${elapsed()}ms`);
      sendJson(res, 200, { ok: false, error: "busy", message: "Too many commands are waiting. Try again in a moment.", results: [], state: null, ms: elapsed() });
      return;
    }

    const job = {
      id: randomUUID(),
      at,
      timeoutMs,
      request,
      done: false,
      doneAt: 0,
      response: null,
      answers: [res],
      timer: null,
      settle(response) {
        if (job.done) return;
        job.done = true;
        job.doneAt = Date.now();
        clearTimeout(job.timer);
        const ms = elapsed();
        log(`${what} -> ${response.ok ? "ok" : response.error} ${ms}ms`);
        job.response = { ...response, ms };
        for (const answer of job.answers) sendJson(answer, 200, job.response);
        job.answers.length = 0;
        // A command already sent that timed out is still running in the tab. It keeps the tab
        // until the tab answers, so the next command is refused as busy instead of piling up
        // behind it and running minutes later.
        if (tab.current === job && response.error !== "timeout") {
          tab.current = null;
          pump(tab);
        }
      },
    };
    // The clock starts when the request arrives, not when its turn comes: the
    // caller was promised an answer within timeoutMs.
    job.timer = setTimeout(() => {
      job.settle({ ok: false, error: "timeout", message: `The app did not answer within ${timeoutMs} ms.`, results: [], state: null });
    }, timeoutMs);
    // A caller that hung up while its command was still waiting no longer
    // wants it run. One already sent to the tab runs to the end.
    res.on("close", () => {
      if (job.done || res.writableFinished) return;
      if (tab.current === job) return;
      // The same request was asked again and that caller is still waiting.
      if (job.answers.some((answer) => answer !== res && !answer.destroyed)) return;
      job.done = true;
      clearTimeout(job.timer);
      if (requestId && remembered.get(requestId) === job) remembered.delete(requestId);
      log(`${what} -> dropped, the caller went away`);
    });
    if (requestId) remember(requestId, job);

    tab.queue.push(job);
    pump(tab);
  }

  /**
   * "The person just finished a sentence": tell the active tab to remember
   * what the pointer was saying. Answers at once; the tab sends nothing back.
   */
  async function handleMark(req, res) {
    const at = Date.now();
    const read = await readBody(req, 64 * 1024, 1024 * 1024);
    if (!read.ok) {
      if (read.reason === "aborted") return;
      if (read.hangUp) hangUpAfter(req, res);
      sendJson(res, 413, { ok: false, error: "bad_request", message: "The request is too large." }, read.hangUp ? { Connection: "close" } : {});
      return;
    }
    let body;
    if (read.body.length > 0) {
      try {
        body = JSON.parse(read.body.toString("utf8"));
      } catch {
        sendJson(res, 400, { ok: false, error: "bad_request", message: "The body is not valid JSON." });
        return;
      }
    }
    const checked = validateMark(body);
    if (!checked.ok) {
      sendJson(res, 400, { ok: false, error: "bad_request", message: checked.message });
      return;
    }
    const tab = activeTab();
    if (tab) {
      const message = checked.speechMs === undefined ? { t: "mark", at } : { t: "mark", at, speechMs: checked.speechMs };
      try {
        tab.ws.send(JSON.stringify(message), () => {});
      } catch {
        // The close handler cleans up; a lost mark only means the live pointer is used.
      }
      log(`mark -> tab ${tab.label}${checked.speechMs === undefined ? "" : ` (speech ${checked.speechMs}ms)`}`);
    }
    sendJson(res, 200, { ok: true, tabs: tabs.size });
  }

  async function handleFile(req, res, url) {
    const name = safeFileName(url.searchParams.get("name"));
    if (!name) {
      await refuse(req, res, 400, {
        ok: false,
        error: "bad_request",
        message: "The file name must be a plain name made of letters, digits, spaces, dots, dashes or underscores, ending in .stl, .step, .dxf, .png or .json.",
      });
      return;
    }
    const tooBigOrEmpty = (message, hangUp) => {
      if (hangUp) hangUpAfter(req, res);
      sendJson(res, 400, { ok: false, error: "bad_request", message }, hangUp ? { Connection: "close" } : {});
    };

    try {
      await fs.promises.mkdir(exportDir, { recursive: true });
    } catch (err) {
      await refuse(req, res, 500, { ok: false, error: "io", message: `Could not create ${exportDir}: ${err?.message ?? err}` });
      return;
    }

    const tmp = path.join(exportDir, `.upload-${randomUUID()}.part`);
    const got = await receiveFile(req, tmp, maxFileBytes);
    if (!got.ok) {
      await removeQuietly(tmp);
      if (got.reason === "aborted") return;
      if (got.reason === "too_large") {
        tooBigOrEmpty(`The file is larger than ${Math.round(maxFileBytes / 1024 / 1024)} MB.`, got.hangUp);
      } else if (got.reason === "empty") {
        tooBigOrEmpty("The file is empty.", false);
      } else {
        if (got.hangUp) hangUpAfter(req, res);
        sendJson(res, 500, { ok: false, error: "io", message: `Could not write the file: ${got.error?.message ?? "unknown error"}` }, got.hangUp ? { Connection: "close" } : {});
      }
      return;
    }

    try {
      const saved = await placeFile(tmp, exportDir, name);
      log(`saved ${path.basename(saved)} (${got.size} bytes) to ${exportDir}`);
      sendJson(res, 200, { ok: true, path: saved });
    } catch (err) {
      await removeQuietly(tmp);
      sendJson(res, 500, { ok: false, error: "io", message: `Could not save ${name}: ${err?.message ?? err}` });
    }
  }

  /** Reads a small JSON body. Answers the request itself and resolves undefined when the body is no good. */
  async function readJson(req, res) {
    const read = await readBody(req, 256 * 1024, 1024 * 1024);
    if (!read.ok) {
      if (read.reason === "aborted") return undefined;
      if (read.hangUp) hangUpAfter(req, res);
      sendJson(res, 413, { ok: false, error: "bad_request", message: "The request is too large." }, read.hangUp ? { Connection: "close" } : {});
      return undefined;
    }
    try {
      return JSON.parse(read.body.toString("utf8"));
    } catch {
      sendJson(res, 400, { ok: false, error: "bad_request", message: "The body is not valid JSON." });
      return undefined;
    }
  }

  /**
   * The model fallback: the tab sends a sentence its parser could not read, as
   * a ready prompt (src/core/ai.ts); this asks the configured endpoint and
   * returns the tool calls.
   */
  async function handleInterpret(req, res) {
    const body = await readJson(req, res);
    if (body === undefined) return;
    const checked = validateInterpret(body);
    if (!checked.ok) {
      sendJson(res, 400, { ok: false, error: "bad_request", message: checked.message });
      return;
    }
    const t0 = Date.now();
    const { status, reply } = await interpret(checked);
    log(`interpret -> ${reply.ok ? reply.calls.map((c) => c.name).join(", ") || "no tool" : `${reply.error}: ${reply.message}`} (${Date.now() - t0}ms)`);
    sendJson(res, status, reply);
  }

  async function handleApi(req, res, url) {
    if (req.headers[HUB_HEADER] !== "1" || !localRequest(req)) {
      await refuse(req, res, 403, { ok: false, error: "forbidden", message: `Calls to the hub need the ${HUB_HEADER}: 1 header and a local origin.` });
      return;
    }
    const route = url.pathname;
    const wrongMethod = (method) => refuse(req, res, 405, { ok: false, error: "bad_request", message: `Use ${method} for ${route}.` }, { Allow: method });

    if (route === "/api/status") {
      if (req.method !== "GET") return wrongMethod("GET");
      sendJson(res, 200, statusBody());
      return;
    }
    if (route === "/api/exec") {
      if (req.method !== "POST") return wrongMethod("POST");
      await handleExec(req, res);
      return;
    }
    if (route === "/api/mark") {
      if (req.method !== "POST") return wrongMethod("POST");
      await handleMark(req, res);
      return;
    }
    if (route === "/api/interpret") {
      if (req.method !== "POST") return wrongMethod("POST");
      await handleInterpret(req, res);
      return;
    }
    if (route === "/api/ai") {
      if (req.method === "GET") {
        sendJson(res, 200, publicConfig());
        return;
      }
      if (req.method !== "POST") return wrongMethod("GET, POST");
      const body = await readJson(req, res);
      if (body === undefined) return;
      const saved = saveConfig(body);
      if (saved.ok) log(`ai settings saved (${saved.config.ready ? `${saved.config.model} at ${saved.config.baseUrl}` : "not ready"})`);
      sendJson(res, saved.ok ? 200 : 400, saved.ok ? saved.config : { ok: false, error: "bad_request", message: saved.message });
      return;
    }
    if (route === "/api/ai/models") {
      if (req.method !== "GET") return wrongMethod("GET");
      const { status, reply } = await listModels();
      sendJson(res, status, reply);
      return;
    }
    if (route === "/api/files") {
      if (req.method !== "POST") return wrongMethod("POST");
      await handleFile(req, res, url);
      return;
    }
    if (route === "/api/open") {
      if (req.method !== "POST") return wrongMethod("POST");
      const read = await readBody(req, 64 * 1024, 1024 * 1024);
      if (!read.ok && read.reason === "aborted") return;
      if (!read.ok && read.hangUp) hangUpAfter(req, res);
      // A tab is already connected (maybe still loading): a second one would split the session.
      if (tabs.size > 0) {
        log(`open ${appUrl} (not needed, ${tabs.size} tab${tabs.size === 1 ? "" : "s"} connected)`);
        sendJson(res, 200, { ok: true, opened: false, tabs: tabs.size });
        return;
      }
      let opened = false;
      try {
        opened = opener(appUrl) !== false;
      } catch {
        opened = false;
      }
      log(`open ${appUrl}${opened ? "" : " (skipped)"}`);
      sendJson(res, 200, { ok: true, opened, tabs: 0 });
      return;
    }
    if (route === "/api/quit") {
      if (req.method !== "POST") return wrongMethod("POST");
      const read = await readBody(req, 64 * 1024, 1024 * 1024);
      if (!read.ok && read.reason === "aborted") return;
      log("asked to stop (a newer hub is replacing this one)");
      sendJson(res, 200, { ok: true });
      res.on("finish", () => {
        if (typeof options.onQuit === "function") options.onQuit();
        else close();
      });
      return;
    }
    await refuse(req, res, 404, { ok: false, error: "bad_request", message: `There is no ${route}.` });
  }

  // ---------------------------------------------------------------- static

  let distReal = null;
  function distRoot() {
    if (distReal) return distReal;
    try {
      distReal = fs.realpathSync(distDir);
    } catch {
      distReal = null;
    }
    return distReal;
  }

  /** The real path of a file inside dist, or null. Never resolves outside dist. */
  async function resolveStatic(pathname) {
    const root = distRoot();
    if (!root) return null;
    let decoded;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      return null;
    }
    if (decoded.includes("\0") || decoded.includes("\\") || decoded.includes(":")) return null;
    const parts = decoded.split("/").filter((p) => p.length > 0);
    for (const part of parts) {
      if (part === "." || part === "..") return null;
      if (WINDOWS_DEVICE.test(part.split(".")[0].trim())) return null;
    }
    const candidate = path.join(root, ...parts);
    if (candidate !== root && !candidate.startsWith(root + path.sep)) return null;
    try {
      const real = await fs.promises.realpath(candidate);
      if (real !== root && !real.startsWith(root + path.sep)) return null;
      const stat = await fs.promises.stat(real);
      if (!stat.isFile()) return null;
      return { file: real, stat };
    } catch {
      return null;
    }
  }

  function sendFile(req, res, found, cacheControl) {
    const { file, stat } = found;
    const etag = `W/"${stat.size.toString(16)}-${Math.round(stat.mtimeMs).toString(16)}"`;
    const headers = {
      "Content-Type": MIME[path.extname(file).toLowerCase()] ?? "application/octet-stream",
      "Cache-Control": cacheControl,
      ETag: etag,
      "Last-Modified": stat.mtime.toUTCString(),
      "X-Content-Type-Options": "nosniff",
    };
    if (req.headers["if-none-match"] === etag) {
      res.writeHead(304, headers);
      res.end();
      return;
    }
    headers["Content-Length"] = stat.size;
    res.writeHead(200, headers);
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    const stream = fs.createReadStream(file);
    stream.on("error", () => res.destroy());
    res.on("close", () => stream.destroy());
    stream.pipe(res);
  }

  async function handleStatic(req, res, url) {
    if (req.method !== "GET" && req.method !== "HEAD") {
      await refuse(req, res, 405, "Method not allowed.\n", { Allow: "GET, HEAD" });
      return;
    }
    if (dev) {
      // In dev the Vite server owns the pages; this port only answers /api and /ws.
      res.writeHead(302, { Location: `${DEV_URL}${url.pathname}${url.search}`, "Cache-Control": "no-store", "Content-Length": 0 });
      res.end();
      return;
    }

    const pathname = url.pathname;
    if (pathname !== "/" && pathname !== "/index.html") {
      const found = await resolveStatic(pathname);
      if (found) {
        const hashed = pathname.startsWith("/assets/");
        sendFile(req, res, found, hashed ? "public, max-age=31536000, immutable" : "no-cache");
        return;
      }
      // Browsers ask for this on their own; a 404 would show up as an error
      // in the console of an app that ships no icon.
      if (pathname === "/favicon.ico") {
        res.writeHead(204, { "Cache-Control": "no-cache" });
        res.end();
        return;
      }
      // A missing file with an extension is a real 404; anything else is a
      // route inside the single-page app.
      if (path.extname(pathname) !== "") {
        sendText(res, 404, "Not found.\n");
        return;
      }
    }
    const index = await resolveStatic("/index.html");
    if (index) {
      sendFile(req, res, index, "no-cache");
      return;
    }
    sendText(
      res,
      503,
      `The Spoken Parts hub is running, but the web app has not been built yet.\n\nRun this in ${PROJECT} and reload the page:\n\n    npm run build\n`,
    );
  }

  // ---------------------------------------------------------------- mcp

  let mcpHandler = null;
  let mcpLoading = null;

  /** The MCP handler, imported on first use. Null when the bundle was never built. */
  function loadMcp() {
    if (mcpHandler) return Promise.resolve(mcpHandler);
    const file = options.mcpBundle ?? MCP_BUNDLE;
    if (!fs.existsSync(file)) return Promise.resolve(null);
    mcpLoading ??= import(pathToFileURL(file).href)
      .then((mod) => {
        mcpHandler = mod.createMcpHandler({ hubUrl: `http://${HOST}:${boundPort}`, log: (line) => log(`mcp ${line}`), env: options.env ?? process.env });
        return mcpHandler;
      })
      .finally(() => {
        mcpLoading = null;
      });
    return mcpLoading;
  }

  /**
   * MCP clients are programs, not web pages, so they send no Origin. A page
   * may only call /mcp from this hub's own origin: another site, or another
   * page on this computer, must not drive the part.
   */
  function mcpRequest(req) {
    if (!localRequest(req)) return false;
    const origin = req.headers.origin;
    return origin === undefined || origin.toLowerCase() === `http://${String(req.headers.host ?? "").toLowerCase()}`;
  }

  const rpcError = (res, status, code, message, extra = {}) => sendJson(res, status, { jsonrpc: "2.0", error: { code, message }, id: null }, extra);

  async function handleMcp(req, res) {
    if (!mcpRequest(req)) {
      await refuse(req, res, 403, { jsonrpc: "2.0", error: { code: -32000, message: "MCP calls to the hub must come from this computer." }, id: null });
      return;
    }
    // A plain GET (a browser, curl) is a health check. An MCP client's GET asks for an SSE stream
    // (Accept: text/event-stream); stateless and answered as JSON, this server has none to give.
    const wantsStream = String(req.headers.accept ?? "").includes("text/event-stream");
    if ((req.method === "GET" || req.method === "HEAD") && !wantsStream) {
      let handler = null;
      try {
        handler = await loadMcp();
      } catch {
        handler = null;
      }
      const body = handler
        ? { status: "healthy", mcp: `http://${HOST}:${boundPort}/mcp`, transport: "streamable-http", tabs: tabs.size }
        : { status: "unhealthy", message: "The MCP server is not built or could not be loaded. Run npm run build, then npm start." };
      if (req.method === "HEAD") {
        res.writeHead(handler ? 200 : 503, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }).end();
        return;
      }
      sendJson(res, handler ? 200 : 503, body, { "Cache-Control": "no-store" });
      return;
    }
    // No SSE stream to open (GET with text/event-stream) and no session to end (DELETE).
    if (req.method !== "POST") {
      await refuse(req, res, 405, { jsonrpc: "2.0", error: { code: -32000, message: "Use POST for /mcp." }, id: null }, { Allow: "POST" });
      return;
    }
    const read = await readBody(req, maxJsonBytes);
    if (!read.ok) {
      if (read.reason === "aborted") return;
      if (read.hangUp) hangUpAfter(req, res);
      rpcError(res, 413, -32600, "The request is too large.");
      return;
    }
    let body;
    try {
      body = JSON.parse(read.body.toString("utf8"));
    } catch {
      rpcError(res, 400, -32700, "The request body is not JSON.");
      return;
    }
    let handler;
    try {
      handler = await loadMcp();
    } catch (err) {
      log(`mcp could not be loaded: ${err?.stack ?? err}`);
      rpcError(res, 500, -32603, "The Spoken Parts MCP server could not be loaded. Run npm run build, then npm start.");
      return;
    }
    if (!handler) {
      rpcError(res, 503, -32603, "The Spoken Parts MCP server is not built. Run npm run build, then npm start.");
      return;
    }
    await handler(req, res, body);
  }

  // ---------------------------------------------------------------- server

  async function route(req, res) {
    let url;
    try {
      url = new URL(req.url ?? "/", "http://hub.local");
    } catch {
      await refuse(req, res, 400, "Bad request.\n");
      return;
    }
    if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
      await handleApi(req, res, url);
    } else if (url.pathname === "/mcp") {
      await handleMcp(req, res);
    } else if (url.pathname === "/ws") {
      await refuse(req, res, 426, "This path speaks WebSocket.\n", { Upgrade: "websocket" });
    } else {
      await handleStatic(req, res, url);
    }
  }

  const server = http.createServer((req, res) => {
    route(req, res).catch((err) => {
      log(`request failed: ${req.method} ${req.url}: ${err?.stack ?? err}`);
      if (res.headersSent) res.destroy();
      else sendJson(res, 500, { ok: false, error: "internal", message: "The hub hit an error." });
    });
  });
  server.on("clientError", (_err, socket) => {
    if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
    else socket.destroy();
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_PAYLOAD, perMessageDeflate: false });
  wss.on("connection", onTabConnected);
  wss.on("error", () => {});

  server.on("upgrade", (req, socket, head) => {
    const refuse = (status, reason) => {
      socket.on("error", () => {});
      socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    };
    let pathname;
    try {
      pathname = new URL(req.url ?? "/", "http://hub.local").pathname;
    } catch {
      refuse(400, "Bad Request");
      return;
    }
    if (pathname !== "/ws") {
      refuse(404, "Not Found");
      return;
    }
    if (closed || !appSocket(req)) {
      refuse(403, "Forbidden");
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  });

  function close() {
    if (closed) return Promise.resolve();
    closed = true;
    clearInterval(pingTimer);
    clearTimeout(openTimer);
    remembered.clear();
    for (const tab of [...tabs]) {
      dropTab(tab, "hub stopping");
      tab.ws.terminate();
    }
    return new Promise((resolve) => {
      wss.close(() => {});
      server.close(() => resolve());
      if (typeof server.closeAllConnections === "function") server.closeAllConnections();
    });
  }

  return new Promise((resolve, reject) => {
    const onError = (err) => {
      closed = true;
      wss.close(() => {});
      reject(err);
    };
    server.once("error", onError);
    server.listen(wantedPort, HOST, () => {
      server.off("error", onError);
      server.on("error", (err) => log(`server error: ${err?.message ?? err}`));
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : wantedPort;
      boundPort = port;
      if (!dev) appUrl = `http://${HOST}:${port}`;

      try {
        fs.mkdirSync(exportDir, { recursive: true });
      } catch (err) {
        log(`could not create the export folder ${exportDir}: ${err?.message ?? err}`);
      }
      {
        const ai = publicConfig();
        log(
          ai.disabledByEnv
            ? "AI fallback: off (SPOKEN_PARTS_AI=off)"
            : ai.ready
              ? `AI fallback: ${ai.model} at ${ai.baseUrl}, for sentences the parser cannot read`
              : "AI fallback: not set up (Settings -> AI in the app)",
        );
      }

      pingTimer = setInterval(heartbeat, pingMs);
      pingTimer.unref?.();

      if (options.open) {
        // A tab left open from an earlier run reconnects by itself; only open
        // a new one when nothing shows up.
        openTimer = setTimeout(() => {
          openTimer = null;
          if (closed || tabs.size > 0) return;
          let opened = false;
          try {
            opened = opener(appUrl) !== false;
          } catch {
            opened = false;
          }
          log(`open ${appUrl}${opened ? "" : " (skipped)"}`);
        }, openDelayMs);
      }

      log(`listening on http://${HOST}:${port}${dev ? " (dev, app at " + DEV_URL + ")" : ""}, exports go to ${exportDir}`);
      // Load the MCP server now, so the first hook call is as fast as the rest.
      loadMcp().then(
        (handler) => log(handler ? `MCP server at http://${HOST}:${port}/mcp` : `no MCP server: ${options.mcpBundle ?? MCP_BUNDLE} is missing. Run npm run build.`),
        (err) => log(`MCP server could not be loaded: ${err?.stack ?? err}`),
      );
      resolve({ port, url: appUrl, exportDir, close });
    });
  });
}

// -------------------------------------------------------------------- cli

/** Asks whatever listens on the port whether it is a hub. Resolves its status, or null. */
export async function probeHub(port, timeoutMs = 1500) {
  try {
    const res = await fetch(`http://${HOST}:${port}/api/status`, {
      headers: { [HUB_HEADER]: "1" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const body = await res.json();
    if (isPlainObject(body) && body.ok === true && typeof body.version === "string" && typeof body.tabs === "number" && typeof body.url === "string") {
      return body;
    }
  } catch {
    // Not a hub, or not answering.
  }
  return null;
}

export function parseArgs(argv, env = process.env) {
  const out = { dev: false, open: false, quiet: false, help: false, port: undefined, error: null };
  const readPort = (text, from) => {
    const n = Number(text);
    if (!/^\d+$/.test(String(text ?? "").trim()) || !Number.isInteger(n) || n < 1 || n > 65535) {
      out.error = `${from} must be a port number between 1 and 65535, got "${text ?? ""}".`;
      return;
    }
    out.port = n;
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dev") out.dev = true;
    else if (arg === "--open") out.open = true;
    else if (arg === "--quiet") out.quiet = true;
    else if (arg === "--help" || arg === "-h") out.help = true;
    else if (arg === "--port") readPort(argv[++i], "--port");
    else if (arg.startsWith("--port=")) readPort(arg.slice("--port=".length), "--port");
    else out.error = `Unknown option ${arg}.`;
    if (out.error) return out;
  }
  if (out.port === undefined && env.SPOKEN_PARTS_PORT !== undefined && env.SPOKEN_PARTS_PORT !== "") {
    readPort(env.SPOKEN_PARTS_PORT, "SPOKEN_PARTS_PORT");
  }
  if (out.port === undefined) out.port = DEFAULT_PORT;
  return out;
}

/** The pid listening on 127.0.0.1:port, from netstat on Windows. Null when it cannot be told. */
function listeningPid(port) {
  if (process.platform !== "win32") return null;
  try {
    const out = execFileSync("netstat", ["-ano", "-p", "TCP"], { encoding: "utf8", timeout: 5000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
    for (const line of out.split(/\r?\n/)) {
      const cols = line.trim().split(/\s+/);
      if (cols.length >= 5 && cols[1] === `${HOST}:${port}` && cols[3] === "LISTENING") {
        const pid = Number(cols[4]);
        if (Number.isInteger(pid) && pid > 0) return pid;
      }
    }
  } catch {
    // No netstat: the caller prints what to do instead.
  }
  return null;
}

/**
 * Stops a hub that answered as a hub but is an older build: politely through
 * /api/quit, or, for hubs from before that route existed, by its pid. Only
 * ever called after probeHub confirmed the port speaks the hub protocol.
 */
async function stopOldHub(port, status) {
  const freed = async () => {
    for (let i = 0; i < 40; i++) {
      if (!(await probeHub(port, 300))) return true;
      await new Promise((r) => setTimeout(r, 100));
    }
    return false;
  };
  try {
    const res = await fetch(`http://${HOST}:${port}/api/quit`, { method: "POST", headers: { [HUB_HEADER]: "1" }, signal: AbortSignal.timeout(2000) });
    if (res.ok && (await freed())) return true;
  } catch {
    // An old hub has no /api/quit; try the pid.
  }
  const pid = typeof status.pid === "number" ? status.pid : listeningPid(port);
  if (!pid || pid === process.pid) return false;
  try {
    process.kill(pid);
  } catch {
    return false;
  }
  return freed();
}

const USAGE = `Spoken Parts hub

  node server/hub.mjs [--port N] [--dev] [--open] [--quiet]

  --port N   Port to listen on (default: SPOKEN_PARTS_PORT, else ${DEFAULT_PORT}).
  --dev      The app is served by Vite at ${DEV_URL}; do not serve dist.
  --open     Open the app in the browser if no tab connects.
  --quiet    Do not log events.
`;

async function main() {
  const say = (line) => process.stderr.write(`[hub] ${line}\n`);
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (args.error) {
    say(args.error);
    return 1;
  }

  let hub;
  const launch = (hadTabs = false) =>
    startHub({
      port: args.port,
      dev: args.dev,
      open: args.open,
      quiet: args.quiet,
      rememberTabs: true,
      // A tab from the hub that ran here a moment ago reconnects by itself; give it the time to.
      openDelayMs: hadTabs || tabSeenRecently(args.port) ? REOPEN_DELAY_MS : OPEN_DELAY_MS,
      onQuit: () => {
        say("stopping: a newer hub is taking over");
        setTimeout(() => process.exit(0), 1500).unref();
        hub?.close();
      },
    });
  try {
    hub = await launch();
  } catch (err) {
    if (err && err.code === "EADDRINUSE") {
      let other = await probeHub(args.port);
      if (other && (other.protocol !== PROTOCOL || other.build !== BUILD)) {
        say(`an older hub is running on port ${args.port} (${other.build ? `build ${other.build}` : "from before build stamps"}${other.pid ? `, pid ${other.pid}` : ""}); replacing it`);
        const stopped = await stopOldHub(args.port, other);
        if (stopped) {
          try {
            hub = await launch(other.tabs > 0);
            other = null;
          } catch (again) {
            say(`could not start after stopping the old hub: ${again?.message ?? again}`);
            return 1;
          }
        } else {
          const pid = other.pid ?? listeningPid(args.port);
          say(`could not stop it. Stop it yourself${pid ? ` (taskkill /PID ${pid} /F)` : ""}, then run npm start again.`);
          return 1;
        }
      }
      if (other) {
        if (args.open) {
          try {
            await fetch(`http://${HOST}:${args.port}/api/open`, {
              method: "POST",
              headers: { [HUB_HEADER]: "1" },
              signal: AbortSignal.timeout(3000),
            });
          } catch {
            // The other hub is the one that matters; it is up either way.
          }
        }
        say(`already running on port ${args.port} (${other.url})`);
        return 0;
      }
      if (!hub) {
        say(`port ${args.port} is in use by another program. Close it, or pick another port with --port.`);
        return 1;
      }
    } else {
      say(`could not start on port ${args.port}: ${err?.message ?? err}`);
      return 1;
    }
  }

  // The hub is the one piece that has to stay up through a live demo: log
  // anything unexpected and keep serving rather than taking the session down.
  process.on("uncaughtException", (err) => say(`unexpected error: ${err?.stack ?? err}`));
  process.on("unhandledRejection", (err) => say(`unexpected rejection: ${err?.stack ?? err}`));

  let stopping = false;
  const stop = (signal) => {
    if (stopping) process.exit(0);
    stopping = true;
    if (!args.quiet) say(`${signal}, stopping`);
    process.exitCode = 0;
    // Once everything is closed the process ends by itself; this is only for
    // a socket that refuses to go away.
    setTimeout(() => process.exit(0), 1500).unref();
    hub.close();
  };
  process.on("SIGINT", () => stop("SIGINT"));
  process.on("SIGTERM", () => stop("SIGTERM"));
  return null;
}

function isEntryScript() {
  if (typeof import.meta.main === "boolean") return import.meta.main;
  if (!process.argv[1]) return false;
  try {
    const a = fs.realpathSync(process.argv[1]);
    const b = fs.realpathSync(fileURLToPath(import.meta.url));
    return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch {
    return false;
  }
}

if (isEntryScript()) {
  // The exit code is set and the process left to end by itself: calling
  // process.exit() right after a fetch() crashes Node on Windows while the
  // connection is still being torn down.
  main().then(
    (code) => {
      if (code !== null) process.exitCode = code;
    },
    (err) => {
      process.stderr.write(`[hub] ${err?.stack ?? err}\n`);
      process.exitCode = 1;
    },
  );
}
