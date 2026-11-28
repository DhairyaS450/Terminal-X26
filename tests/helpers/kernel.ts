import { createRequire } from "node:module";
import { initOC, KernelCore } from "../../src/kernel/core";
import { Session } from "../../src/core/session";

const require = createRequire(import.meta.url);

/** A real OpenCascade kernel running in Node. */
export async function nodeKernel(): Promise<KernelCore> {
  await initOC(require.resolve("replicad-opencascadejs/wasm"));
  return new KernelCore();
}

export async function nodeSession(): Promise<Session> {
  return new Session(await nodeKernel());
}
