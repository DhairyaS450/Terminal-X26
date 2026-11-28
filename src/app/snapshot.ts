// A picture of the viewport for an agent to look at: the view the person
// sees, dimension labels included. A copy small enough to travel to the model
// goes back over the wire; the full PNG is saved in the export folder, so its
// path can be handed on ("send a picture of it to the build channel").

import type { WireFile, WireResult } from "../core/protocol";
import { HUB_HEADER } from "../core/protocol";
import { safeExportName } from "./files";
import { getViewport } from "./runtime";
import { useApp } from "./store";

/** Longest side of the copy the model gets. Enough to read the shape and the labels. */
const MODEL_PX = 1024;
/** A camera move asked for with the picture takes this long to settle. */
const VIEW_SETTLE_MS = 750;
const BACKDROP = "#e9e4d8";

const frame = () => new Promise<void>((done) => requestAnimationFrame(() => done()));
const wait = (ms: number) => new Promise<void>((done) => window.setTimeout(done, ms));

function load(url: string): Promise<HTMLImageElement> {
  return new Promise((done, fail) => {
    const img = new Image();
    img.onload = () => done(img);
    img.onerror = () => fail(new Error("picture"));
    img.src = url;
  });
}

function bytesOf(dataUrl: string): Uint8Array {
  const raw = atob(dataUrl.slice(dataUrl.indexOf(",") + 1));
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

async function saveOnHub(name: string, bytes: Uint8Array): Promise<string> {
  try {
    const res = await fetch(`/api/files?name=${encodeURIComponent(name)}`, {
      method: "POST",
      headers: { [HUB_HEADER]: "1", "content-type": "application/octet-stream" },
      body: bytes as Uint8Array<ArrayBuffer>,
    });
    if (!res.ok) return "";
    const body = (await res.json()) as { ok?: boolean; path?: unknown };
    return body.ok && typeof body.path === "string" ? body.path : "";
  } catch {
    return "";
  }
}

export interface Snapshot {
  image: NonNullable<WireResult["image"]>;
  /** The PNG on disk, when the hub is there to save it. */
  file?: WireFile;
}

/**
 * Take the picture. `moved`: the camera was just told to go somewhere, so
 * wait for it to arrive first. Null when there is no viewport to photograph.
 */
export async function takeSnapshot(partName: string, moved: boolean): Promise<Snapshot | null> {
  const vp = getViewport();
  if (!vp) return null;
  try {
    if (moved) await wait(VIEW_SETTLE_MS);
    await frame();
    await frame();
    const png = vp.snapshot();
    if (!png.startsWith("data:image/")) return null;
    const img = await load(png);
    if (!img.width || !img.height) return null;
    const scale = Math.min(1, MODEL_PX / Math.max(img.width, img.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(img.width * scale));
    canvas.height = Math.max(1, Math.round(img.height * scale));
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.fillStyle = BACKDROP;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    const small = canvas.toDataURL("image/jpeg", 0.85);
    const out: Snapshot = { image: { mime: "image/jpeg", data: small.slice(small.indexOf(",") + 1), width: canvas.width, height: canvas.height } };
    if (useApp.getState().hub === "online") {
      const bytes = bytesOf(png);
      // Named like an export of the same part, with the PNG extension the hub accepts.
      const name = `${safeExportName(partName, "stl").replace(/\.stl$/, "")}.png`;
      const path = await saveOnHub(name, bytes);
      if (path) out.file = { name, format: "png", path, size: bytes.byteLength };
    }
    return out;
  } catch (e) {
    console.error("snapshot:", e);
    return null;
  }
}
