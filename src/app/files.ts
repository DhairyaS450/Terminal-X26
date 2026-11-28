// Exported files leave the page two ways: a normal browser download, and,
// when the hub is running, a copy on disk whose path VoiceOS can hand on.

import type { WireFile } from "../core/protocol";
import { HUB_HEADER } from "../core/protocol";
import type { ExportedFile } from "../core/types";
import { useApp } from "./store";

const MIME: Record<ExportedFile["format"], string> = {
  stl: "model/stl",
  step: "model/step",
  dxf: "image/vnd.dxf",
};

const MAX_NAME = 120;
/** Windows opens these as devices whatever the extension. */
const DEVICE = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;

/**
 * A file name the hub accepts and every file system can hold: letters,
 * digits, spaces, dots, dashes and underscores, ending in the format's own
 * extension. The hub refuses anything else rather than guess, so the name is
 * made safe here, before the upload.
 */
export function safeExportName(raw: string, format: ExportedFile["format"]): string {
  const ext = `.${format}`;
  let stem = String(raw ?? "").trim();
  if (stem.toLowerCase().endsWith(ext)) stem = stem.slice(0, -ext.length);
  stem = stem
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[×✕✖]/g, "x")
    .replace(/[øØ⌀]/g, "d")
    .replace(/[\\/:|]+/g, "-")
    .replace(/[^A-Za-z0-9._ -]+/g, "")
    .replace(/\.{2,}/g, ".")
    .replace(/\s+/g, " ")
    .replace(/^[. -]+|[. -]+$/g, "");
  if (stem.length > MAX_NAME - ext.length) stem = stem.slice(0, MAX_NAME - ext.length).replace(/[. -]+$/g, "");
  if (!stem) stem = "part";
  if (DEVICE.test(stem.split(".")[0].trim())) stem = `part-${stem}`;
  return `${stem}${ext}`;
}

function save(bytes: Uint8Array, name: string, type: string): void {
  const blob = new Blob([bytes as Uint8Array<ArrayBuffer>], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.rel = "noopener";
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  a.remove();
  // The browser needs the URL for a moment after the click.
  window.setTimeout(() => URL.revokeObjectURL(url), 15000);
}

// ---------------------------------------------------------------------- zip

let crcTable: Uint32Array | null = null;

function crc32(bytes: Uint8Array): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) crc = crcTable[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * A plain ZIP archive, files stored as they are. Several exports then reach
 * the Downloads folder as one file: a page that starts a second download by
 * itself makes the browser stop and ask for permission.
 */
export function zip(files: { name: string; bytes: Uint8Array }[], when = new Date()): Uint8Array {
  const encoder = new TextEncoder();
  const time = (when.getHours() << 11) | (when.getMinutes() << 5) | (when.getSeconds() >> 1);
  const date = ((Math.max(1980, when.getFullYear()) - 1980) << 9) | ((when.getMonth() + 1) << 5) | when.getDate();
  const entries = files.map((f) => ({ name: encoder.encode(f.name), bytes: f.bytes, crc: crc32(f.bytes), offset: 0 }));
  const total = entries.reduce((n, e) => n + 30 + e.name.length + e.bytes.length + 46 + e.name.length, 22);
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  let at = 0;

  for (const e of entries) {
    e.offset = at;
    view.setUint32(at, 0x04034b50, true);
    view.setUint16(at + 4, 20, true);
    // Bit 11: the name is UTF-8.
    view.setUint16(at + 6, 0x0800, true);
    view.setUint16(at + 8, 0, true);
    view.setUint16(at + 10, time, true);
    view.setUint16(at + 12, date, true);
    view.setUint32(at + 14, e.crc, true);
    view.setUint32(at + 18, e.bytes.length, true);
    view.setUint32(at + 22, e.bytes.length, true);
    view.setUint16(at + 26, e.name.length, true);
    view.setUint16(at + 28, 0, true);
    out.set(e.name, at + 30);
    out.set(e.bytes, at + 30 + e.name.length);
    at += 30 + e.name.length + e.bytes.length;
  }

  const directory = at;
  for (const e of entries) {
    view.setUint32(at, 0x02014b50, true);
    view.setUint16(at + 4, 20, true);
    view.setUint16(at + 6, 20, true);
    view.setUint16(at + 8, 0x0800, true);
    view.setUint16(at + 10, 0, true);
    view.setUint16(at + 12, time, true);
    view.setUint16(at + 14, date, true);
    view.setUint32(at + 16, e.crc, true);
    view.setUint32(at + 20, e.bytes.length, true);
    view.setUint32(at + 24, e.bytes.length, true);
    view.setUint16(at + 28, e.name.length, true);
    // Extra, comment, disk, internal and external attributes stay zero.
    view.setUint32(at + 42, e.offset, true);
    out.set(e.name, at + 46);
    at += 46 + e.name.length;
  }

  view.setUint32(at, 0x06054b50, true);
  view.setUint16(at + 8, entries.length, true);
  view.setUint16(at + 10, entries.length, true);
  view.setUint32(at + 12, at - directory, true);
  view.setUint32(at + 16, directory, true);
  return out;
}

/** One download whatever the number of files. */
function download(files: { name: string; format: ExportedFile["format"]; bytes: Uint8Array }[]): void {
  if (files.length === 1) {
    save(files[0].bytes, files[0].name, MIME[files[0].format]);
    return;
  }
  const stems = new Set(files.map((f) => f.name.slice(0, f.name.lastIndexOf("."))));
  const stem = stems.size === 1 ? [...stems][0] : "spoken-parts-export";
  save(zip(files), `${stem}.zip`, "application/zip");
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

export async function deliver(files: ExportedFile[]): Promise<WireFile[]> {
  const online = useApp.getState().hub === "online";
  const named = files.map((f) => ({ name: safeExportName(f.name, f.format), format: f.format, bytes: f.bytes }));
  // Two formats of one part never share a name; anything else that collides gets a number.
  const taken = new Set<string>();
  for (const f of named) {
    const dot = f.name.lastIndexOf(".");
    let name = f.name;
    for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${f.name.slice(0, dot)}-${n}${f.name.slice(dot)}`;
    taken.add(name.toLowerCase());
    f.name = name;
  }
  if (named.length) download(named);
  const out: WireFile[] = [];
  for (const f of named) {
    const path = online ? await saveOnHub(f.name, f.bytes) : "";
    out.push({ name: f.name, format: f.format, path, size: f.bytes.byteLength });
  }
  return out;
}
