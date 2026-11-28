// The geometry kernel in a module web worker, so a heavy rebuild never blocks
// the pointer or the command bar. One KernelCore lives here for the whole page.

import wasmUrl from "replicad-opencascadejs/wasm?url";
import fontUrl from "./fonts/B612-Regular.ttf?url";
import type { ExportFormat, Feature, PartGeometry } from "../core/types";
import { initFont, initOC, KernelCore } from "./core";

export type KernelMethod = "init" | "build" | "wall" | "exportFile";

export interface KernelRequest {
  id: number;
  method: KernelMethod;
  args: unknown[];
}

export type KernelResponse = { id: number; result: unknown } | { id: number; error: string };

const ctx = self as unknown as DedicatedWorkerGlobalScope;

let core: KernelCore | null = null;

/** Loads the WASM on first use; every later call shares the same promise. */
async function kernel(): Promise<KernelCore> {
  await initOC(wasmUrl);
  // B612 (SIL Open Font License, see fonts/B612-OFL.txt), for text in scripts.
  await initFont(() => fetch(fontUrl).then((res) => (res.ok ? res.arrayBuffer() : Promise.reject(new Error(`HTTP ${res.status}`)))));
  core ??= new KernelCore();
  return core;
}

/**
 * KernelCore keeps the last geometry and hands the same arrays back when
 * nothing changed, so the originals must stay intact here: copy, then
 * transfer the copies.
 */
function detachable(g: PartGeometry): { geometry: PartGeometry; transfer: Transferable[] } {
  const geometry: PartGeometry = {
    ...g,
    vertices: g.vertices.slice(),
    normals: g.normals.slice(),
    triangles: g.triangles.slice(),
    lines: g.lines.slice(),
  };
  return {
    geometry,
    transfer: [geometry.vertices.buffer, geometry.normals.buffer, geometry.triangles.buffer, geometry.lines.buffer],
  };
}

function message(e: unknown): string {
  if (e instanceof Error && e.message) return e.message;
  return typeof e === "string" && e ? e : "The geometry kernel failed.";
}

async function handle(req: KernelRequest): Promise<{ result: unknown; transfer: Transferable[] }> {
  const k = await kernel();
  switch (req.method) {
    case "init":
      return { result: true, transfer: [] };
    case "build": {
      const out = await k.build(req.args[0] as Feature[]);
      if (!out.geometry) return { result: out, transfer: [] };
      const { geometry, transfer } = detachable(out.geometry);
      return { result: { ...out, geometry }, transfer };
    }
    case "wall":
      return { result: await k.wall(req.args[0] as Feature[]), transfer: [] };
    case "exportFile": {
      const bytes = await k.exportFile(req.args[0] as Feature[], req.args[1] as ExportFormat);
      // Only a view that owns its whole buffer can be handed over as is.
      const whole = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength && bytes.buffer instanceof ArrayBuffer;
      const out = whole ? bytes : bytes.slice();
      return { result: out, transfer: [out.buffer as ArrayBuffer] };
    }
  }
}

// Requests run strictly one after another: the kernel is single threaded and
// an export awaits in the middle of its work.
let chain: Promise<void> = Promise.resolve();

ctx.onmessage = (ev: MessageEvent<KernelRequest>) => {
  const req = ev.data;
  chain = chain.then(async () => {
    try {
      const { result, transfer } = await handle(req);
      ctx.postMessage({ id: req.id, result } satisfies KernelResponse, transfer);
    } catch (e) {
      ctx.postMessage({ id: req.id, error: message(e) } satisfies KernelResponse);
    }
  });
};
