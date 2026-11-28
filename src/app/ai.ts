// The page's side of the model fallback: talks to the hub, which holds the
// endpoint and the key (server/ai.mjs). See src/core/ai.ts for the prompt.

import type { AiConfig, AiConfigPatch, AiReply, AiRequest } from "../core/ai";
import { HUB_HEADER } from "../core/protocol";

/** A little longer than the hub's own wait on the endpoint, so the hub's message wins. */
const INTERPRET_TIMEOUT_MS = 30000;

async function call<T>(path: string, init: RequestInit = {}, timeoutMs = 15000): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: { [HUB_HEADER]: "1", ...(init.body ? { "content-type": "application/json" } : {}), ...init.headers },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body = (await res.json().catch(() => null)) as T | null;
  if (!body) throw new Error(`The hub answered ${res.status} without JSON.`);
  return body;
}

function failed(e: unknown): string {
  if (e instanceof DOMException && e.name === "TimeoutError") return "The AI took too long to answer.";
  return "The Spoken Parts hub is not reachable, so the AI cannot be asked. Run npm start.";
}

export async function interpret(request: AiRequest): Promise<AiReply> {
  try {
    return await call<AiReply>("/api/interpret", { method: "POST", body: JSON.stringify(request) }, INTERPRET_TIMEOUT_MS);
  } catch (e) {
    return { ok: false, error: "unavailable", message: failed(e) };
  }
}

export type HubAnswer<T> = T | { ok: false; message: string };

export async function getAiConfig(): Promise<HubAnswer<AiConfig>> {
  try {
    return await call<HubAnswer<AiConfig>>("/api/ai");
  } catch (e) {
    return { ok: false, message: failed(e) };
  }
}

export async function saveAiConfig(patch: AiConfigPatch): Promise<HubAnswer<AiConfig>> {
  try {
    return await call<HubAnswer<AiConfig>>("/api/ai", { method: "POST", body: JSON.stringify(patch) });
  } catch (e) {
    return { ok: false, message: failed(e) };
  }
}

export async function listAiModels(): Promise<HubAnswer<{ ok: true; models: string[] }>> {
  try {
    return await call<HubAnswer<{ ok: true; models: string[] }>>("/api/ai/models", {}, 12000);
  } catch (e) {
    return { ok: false, message: failed(e) };
  }
}
