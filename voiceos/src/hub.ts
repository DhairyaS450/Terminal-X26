// The only way this server reaches the web app: plain HTTP to the local hub,
// which relays to the browser tab over its WebSocket.

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_PORT, HUB_HEADER, PROTOCOL } from "../../src/core/protocol";
import type { ExecRequest, ExecResponse, HubStatus } from "../../src/core/protocol";
import { HUB_HOST } from "../../src/core/tools";

export type HubFailure = "down" | "timeout" | "http" | "bad_json";

export class HubError extends Error {
  constructor(
    public readonly kind: HubFailure,
    message: string,
  ) {
    super(message);
    this.name = "HubError";
  }
}

export function hubPort(): number {
  const p = Number(process.env.SPOKEN_PARTS_PORT);
  return Number.isInteger(p) && p > 0 && p < 65536 ? p : DEFAULT_PORT;
}

export function hubUrl(): string {
  return `http://${HUB_HOST}:${hubPort()}`;
}

/** Written next to an installed copy by voiceos/register.mjs and adopt.mjs: the checkout it came from. */
export const ROOT_FILE = "root.txt";

/**
 * The Spoken Parts checkout, for starting the hub when it is down:
 * SPOKEN_PARTS_ROOT, else the ROOT_FILE beside this server, else the folder two
 * up when it runs from voiceos/integration. Nothing machine-specific is built in.
 */
export function projectRoot(): string {
  const fromEnv = process.env.SPOKEN_PARTS_ROOT?.trim();
  if (fromEnv) return fromEnv;
  let here: string;
  try {
    here = dirname(fileURLToPath(import.meta.url));
  } catch {
    return "";
  }
  try {
    const saved = readFileSync(join(here, ROOT_FILE), "utf8").trim();
    if (saved) return saved;
  } catch {
    // Not an installed copy.
  }
  const up = join(here, "..", "..");
  return existsSync(join(up, "server", "hub.mjs")) ? up : "";
}

/** What to type to get the app running, with the folder to type it in. `root` is the hub's own word for it when it is up. */
export function howToStart(root?: string): string {
  const folder = root?.trim() || projectRoot();
  return `In ${folder || "the Spoken Parts folder"} run: npm run build, then npm start`;
}

// A retry needs at least this long to be worth starting.
const RETRY_MIN_MS = 15;

/**
 * One JSON call to the hub. Connections are kept alive by the runtime, so
 * repeat calls cost about a millisecond.
 *
 * A kept-alive connection that the hub closed while idle fails the first
 * request written to it (ECONNRESET). That says nothing about the hub, so a
 * failed request is sent once more, inside the same time limit, before the
 * hub is called down. Execs carry a requestId, which makes the second send
 * safe: the hub never runs the same request twice.
 *
 * The answer is judged by its JSON body, not the HTTP status: the hub answers
 * every refusal with { ok: false, error, message }.
 */
export async function hubCall<T>(method: "GET" | "POST", path: string, body: unknown, timeoutMs: number): Promise<T> {
  const deadline = performance.now() + Math.max(1, timeoutMs);
  const payload = body === undefined ? undefined : JSON.stringify(body);
  let res: Response | undefined;
  for (let attempt = 0; res === undefined; attempt++) {
    const left = deadline - performance.now();
    try {
      res = await fetch(`${hubUrl()}${path}`, {
        method,
        headers: payload === undefined ? { [HUB_HEADER]: "1" } : { [HUB_HEADER]: "1", "content-type": "application/json" },
        body: payload,
        signal: AbortSignal.timeout(Math.max(1, Math.round(left))),
      });
    } catch (err) {
      const name = err instanceof Error ? err.name : "";
      if (name === "TimeoutError" || name === "AbortError") throw new HubError("timeout", `The Spoken Parts hub did not answer within ${Math.round(timeoutMs)} ms.`);
      if (attempt === 0 && deadline - performance.now() >= RETRY_MIN_MS) continue;
      throw new HubError("down", `The Spoken Parts hub is not running on port ${hubPort()}.`);
    }
  }
  let data: unknown;
  try {
    data = await res.json();
  } catch {
    throw new HubError("bad_json", `The Spoken Parts hub sent an unreadable answer (HTTP ${res.status}).`);
  }
  if (!data || typeof data !== "object" || Array.isArray(data) || typeof (data as { ok?: unknown }).ok !== "boolean") {
    throw new HubError("http", `The Spoken Parts hub sent an answer this app does not understand (HTTP ${res.status}).`);
  }
  return data as T;
}

/** The hub's status. Throws when what answers on the port is not a hub that is willing to talk. */
export async function hubStatus(timeoutMs: number): Promise<HubStatus> {
  const s = await hubCall<Record<string, unknown>>("GET", "/api/status", undefined, timeoutMs);
  if (s.ok !== true || typeof s.tabs !== "number") {
    const why = typeof s.message === "string" && s.message.trim() ? s.message.trim() : "It did not say why.";
    throw new HubError("http", `The Spoken Parts hub on port ${hubPort()} refused the request. ${why}`);
  }
  return s as unknown as HubStatus;
}

export function hubExec(req: ExecRequest & { timeoutMs: number }, httpTimeoutMs: number): Promise<ExecResponse> {
  return hubCall<ExecResponse>("POST", "/api/exec", { ...req, requestId: randomUUID() }, httpTimeoutMs);
}

export function hubOpen(): Promise<{ ok: boolean }> {
  return hubCall<{ ok: boolean }>("POST", "/api/open", {}, 4000);
}

/**
 * "The person just finished a sentence": have the tab remember what the
 * pointer was saying while they spoke. Never waited for and never fails; a
 * lost mark only means a later command reads the live pointer.
 */
export function hubMark(speechMs: number | undefined): void {
  void hubCall<{ ok: boolean }>("POST", "/api/mark", speechMs === undefined ? {} : { speechMs }, 1500).catch(() => undefined);
}

export const hasTab = (s: HubStatus | null | undefined): s is HubStatus & { active: NonNullable<HubStatus["active"]> } => !!s && s.tabs > 0 && !!s.active;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function waitMs(envName: string, fallback: number): number {
  const v = Number(process.env[envName]);
  return Number.isFinite(v) && v >= 0 ? v : fallback;
}

/** Start the hub as its own process, so it outlives this server and the VoiceOS turn. */
async function startHub(log: (line: string) => void): Promise<void> {
  const root = projectRoot();
  const script = root ? join(root, "server", "hub.mjs") : "";
  if (!script || !existsSync(script)) {
    throw new Error(`Spoken Parts is not running, and its project was not found at "${root || "(unknown folder)"}". ${howToStart()}.`);
  }
  const launch = (command: string) =>
    new Promise<boolean>((resolve) => {
      try {
        const child = spawn(command, [script, "--open"], { cwd: root, detached: true, windowsHide: true, stdio: "ignore" });
        child.once("error", () => resolve(false));
        child.once("spawn", () => {
          child.unref();
          resolve(true);
        });
      } catch {
        resolve(false);
      }
    });
  // `node` may not be on the PATH VoiceOS gives its child processes; the runtime running this file can run the hub too.
  if (await launch("node")) return void log("started the hub with node");
  if (await launch(process.execPath)) return void log(`started the hub with ${process.execPath}`);
  throw new Error(`Spoken Parts is not running and could not be started from here. ${howToStart()}.`);
}

async function waitFor(ms: number, test: () => Promise<HubStatus | null>): Promise<HubStatus | null> {
  const end = Date.now() + ms;
  for (;;) {
    const s = await test();
    if (s) return s;
    if (Date.now() >= end) return null;
    await sleep(Math.min(250, Math.max(0, end - Date.now())));
  }
}

/** The status, or null when nothing usable answers on the port. A hub that answers but refuses is an error to report, not a reason to start another one. */
const statusOrNull = () =>
  hubStatus(1500).catch((err: unknown) => {
    if (err instanceof HubError && err.kind === "http") throw err;
    return null;
  });
const statusWithTab = async () => {
  const s = await statusOrNull();
  return hasTab(s) ? s : null;
};

/** A hub with nothing to serve can open a browser, but the page in it could only say "run npm run build". */
function needsBuild(status: HubStatus): boolean {
  return status.appBuilt === false && !hasTab(status);
}

/**
 * A hub left running from an older build speaks an older protocol: it would
 * drop marks and run commands the old way without a word. Say so instead.
 */
export function staleHubMessage(status: HubStatus): string | null {
  if (status.protocol === PROTOCOL) return null;
  return `An older Spoken Parts hub is still running on port ${hubPort()}. ${howToStart(status.root).replace("npm run build, then npm start", "npm start")} to replace it.`;
}

export const NOT_OPEN = 'Spoken Parts is not open. Say "open Spoken Parts" or "start a plate 96 by 64" to open it.';

/**
 * The status of an app that is already open, without starting anything.
 * Null when the hub is down or no tab is connected. A tab that is connected
 * but has not sent its first status yet gets a moment.
 */
export async function openStatus(): Promise<(HubStatus & { active: NonNullable<HubStatus["active"]> }) | null> {
  let status = await statusOrNull();
  if (status && !hasTab(status) && status.tabs > 0) status = await waitFor(3000, statusWithTab);
  return hasTab(status) ? status : null;
}

/**
 * Make sure the hub is up and a browser tab is listening, starting either
 * when needed. Returns the status with a live tab or throws an Error whose
 * message tells the user what to do. Only for requests that may open the
 * app: making a part, or "open Spoken Parts".
 */
export async function ensureTab(log: (line: string) => void): Promise<HubStatus> {
  const tabWait = waitMs("SPOKEN_PARTS_TAB_WAIT_MS", 12000);
  let status = await statusOrNull();
  if (!status) {
    await startHub(log);
    status = await waitFor(waitMs("SPOKEN_PARTS_HUB_WAIT_MS", 8000), statusOrNull);
    if (!status) throw new Error(`Spoken Parts did not start on port ${hubPort()}. ${howToStart()}.`);
    if (needsBuild(status)) throw new Error(`The Spoken Parts web app has not been built yet. ${howToStart(status.root)}.`);
    // `--open` makes the hub open the browser itself; give the tab time to load the kernel and connect.
    if (!hasTab(status)) status = (await waitFor(tabWait, statusWithTab)) ?? status;
  } else if (!hasTab(status)) {
    if (needsBuild(status)) throw new Error(`The Spoken Parts web app has not been built yet. ${howToStart(status.root)}.`);
    // A tab that is connected but has not reported yet is on its way; asking for another would open a second one.
    if (status.tabs === 0) {
      log("hub is up but no tab is connected; asking it to open one");
      await hubOpen().catch(() => undefined);
    }
    status = (await waitFor(tabWait, statusWithTab)) ?? status;
  }
  if (!hasTab(status)) throw new Error(`Open Spoken Parts in your browser first: ${status.url || hubUrl()}`);
  return status;
}
