// Main-thread side of the kernel worker. Looks like a plain Kernel to the
// Session; calls made while the WASM is still loading simply wait in line.
//
// Every call has a time limit. A build that runs away is not allowed to hang
// the demo: the worker is stopped, a fresh one starts, and the call fails
// with one plain sentence. The kernel is stateless between calls (each takes
// the whole feature list), so nothing is lost but the warm cache.

import type { BuildResult, ExportFormat, Feature, Kernel, WallReport } from "../core/types";
import type { KernelMethod, KernelRequest, KernelResponse } from "./worker";

/** Said when a kernel call trips its time limit. */
export const KERNEL_TIMEOUT = "That took too long, so I stopped it. The part is as it was. Try a smaller change.";
export const START_FAILED = "The geometry kernel could not start.";

/** Time limits per call, in ms. Loading the WASM on a cold machine is the slowest thing it does. */
export const KERNEL_LIMITS: Record<KernelMethod, number> = { init: 90000, build: 20000, wall: 25000, exportFile: 30000 };

interface Waiting {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface WorkerKernelOptions {
  /** Override the time limits (tests). */
  limits?: Partial<Record<KernelMethod, number>>;
  /** Makes the worker; the default loads ./worker.ts as a module worker. */
  spawn?: () => Worker;
  /** Told when a time limit trips and the worker is replaced. */
  onRestart?: (method: KernelMethod) => void;
}

export function createWorkerKernel(opts: WorkerKernelOptions = {}): Kernel & { ready: Promise<void> } {
  const limits = { ...KERNEL_LIMITS, ...opts.limits };
  const spawn = opts.spawn ?? (() => new Worker(new URL("./worker.ts", import.meta.url), { type: "module" }));
  const waiting = new Map<number, Waiting>();
  let nextId = 1;
  let dead: Error | null = null;
  let worker: Worker;
  /** Set once the first worker loaded: a replacement that fails to start is then a new failure, not the first. */
  let everReady = false;

  function settle(id: number): Waiting | undefined {
    const w = waiting.get(id);
    if (!w) return undefined;
    waiting.delete(id);
    clearTimeout(w.timer);
    return w;
  }

  function failAll(err: Error): void {
    for (const id of [...waiting.keys()]) settle(id)?.reject(err);
  }

  function start(): Worker {
    const w = spawn();
    w.onmessage = (ev: MessageEvent<KernelResponse>) => {
      if (w !== worker) return;
      const msg = ev.data;
      const job = settle(msg.id);
      if (!job) return;
      if ("error" in msg) job.reject(new Error(msg.error));
      else job.resolve(msg.result);
    };
    // Fires when the worker script itself cannot load or throws outside a request.
    w.onerror = (ev) => {
      ev.preventDefault();
      if (w !== worker) return;
      dead = new Error(ev.message || START_FAILED);
      failAll(dead);
    };
    w.onmessageerror = () => {
      if (w !== worker) return;
      failAll(new Error("The geometry kernel sent something unreadable."));
    };
    return w;
  }

  function post<T>(method: KernelMethod, args: unknown[]): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        if (!waiting.has(id)) return;
        restart(method);
      }, limits[method]);
      waiting.set(id, { resolve: resolve as (value: unknown) => void, reject, timer });
      worker.postMessage({ id, method, args } satisfies KernelRequest);
    });
  }

  /** A call ran past its limit: stop the worker, fail everything it held, start a fresh one. */
  function restart(method: KernelMethod): void {
    const old = worker;
    worker = start();
    old.terminate();
    failAll(new Error(method === "init" ? START_FAILED : KERNEL_TIMEOUT));
    opts.onRestart?.(method);
    // The fresh worker loads its WASM now, so the next sentence does not pay for it.
    if (everReady) post<boolean>("init", []).catch(() => undefined);
  }

  function call<T>(method: KernelMethod, args: unknown[]): Promise<T> {
    if (dead) return Promise.reject(dead);
    return post<T>(method, args);
  }

  worker = start();
  // Start loading the WASM right away so the first spoken command is fast.
  const ready = call<boolean>("init", []).then(() => {
    everReady = true;
  });
  // Callers decide what to do with a failed start; this only keeps the
  // console free of an unhandled rejection when nobody is listening yet.
  ready.catch(() => undefined);

  return {
    ready,
    build: (features: Feature[]) => call<BuildResult>("build", [features]),
    wall: (features: Feature[]) => call<WallReport | null>("wall", [features]),
    exportFile: (features: Feature[], format: ExportFormat) => call<Uint8Array>("exportFile", [features, format]),
  };
}
