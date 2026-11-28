// Glance cards for the VoiceOS notch. VoiceOS silently drops any block that
// is off-schema or over a length cap, so everything is clamped here before it
// is sent: long strings are shortened, unknown icons removed, extra rows cut.

import type { GlanceBlock } from "../../src/core/types";

export const GLANCE_ICONS = [
  "calendar", "clock", "timer", "bed", "car", "mail", "message", "music", "sun", "moon", "cloud", "rain", "star",
  "folder", "file", "globe", "pin", "phone", "person", "heart", "bolt", "check", "x", "mic", "note", "list",
  "battery", "chart", "dollar", "home", "wifi", "coffee", "plane", "sparkle",
] as const;

export const GLANCE_MAX_BLOCKS = 3;
export const GLANCE_MAX_CHARS = 32000;

const CHARTS = new Set(["bars", "line", "splitBar"]);
const TONES = new Set(["neutral", "good", "bad"]);
const ICONS = new Set<string>(GLANCE_ICONS);

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);

/** A trimmed, non-empty string no longer than `max`, or undefined. Numbers are written out. */
export function clip(v: unknown, max: number): string | undefined {
  const s = typeof v === "number" && Number.isFinite(v) ? String(v) : typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "";
  if (!s) return undefined;
  if (s.length <= max) return s;
  return `${s.slice(0, max - 1).trimEnd()}…`;
}

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const icon = (v: unknown): string | undefined => (typeof v === "string" && ICONS.has(v) ? v : undefined);
const tone = (v: unknown): string | undefined => (typeof v === "string" && TONES.has(v) ? v : undefined);

/** Build an object from the defined entries only. */
function pack(type: string, fields: Obj): GlanceBlock {
  const out: GlanceBlock = { type };
  for (const [k, v] of Object.entries(fields)) if (v !== undefined) out[k] = v;
  return out;
}

function badge(v: unknown): Obj | undefined {
  const src = typeof v === "string" ? { text: v } : v;
  if (!isObj(src)) return undefined;
  const text = clip(src.text, 24);
  if (!text) return undefined;
  const t = tone(src.tone);
  return t ? { text, tone: t } : { text };
}

function cleanLeaf(b: Obj): GlanceBlock | null {
  switch (b.type) {
    case "header": {
      const title = clip(b.title, 60);
      if (!title) return null;
      return pack("header", { icon: icon(b.icon), appIcon: clip(b.appIcon, 40), title, trailing: clip(b.trailing, 40) });
    }
    case "stats": {
      if (!Array.isArray(b.items)) return null;
      const items: Obj[] = [];
      for (const it of b.items) {
        if (!isObj(it)) continue;
        const label = clip(it.label, 48);
        const value = clip(it.value, 20);
        if (!label || !value) continue;
        const item: Obj = { label, value };
        const delta = clip(it.delta, 12);
        if (delta) item.delta = delta;
        const t = tone(it.tone);
        if (t) item.tone = t;
        items.push(item);
      }
      return items.length ? pack("stats", { items: items.slice(0, 3) }) : null;
    }
    case "keyValue": {
      if (!Array.isArray(b.pairs)) return null;
      const pairs: [string, string][] = [];
      for (const p of b.pairs) {
        // Accept both the documented tuple and a { label, value } object.
        const label = clip(Array.isArray(p) ? p[0] : isObj(p) ? p.label : undefined, 32);
        const value = clip(Array.isArray(p) ? p[1] : isObj(p) ? p.value : undefined, 64);
        if (label && value) pairs.push([label, value]);
      }
      return pairs.length ? pack("keyValue", { pairs: pairs.slice(0, 5) }) : null;
    }
    case "list": {
      if (!Array.isArray(b.rows)) return null;
      const rows: Obj[] = [];
      for (const r of b.rows) {
        if (!isObj(r)) continue;
        const title = clip(r.title, 60);
        if (!title) continue;
        const row: Obj = { title };
        const ic = icon(r.icon);
        if (ic) row.icon = ic;
        const appIcon = clip(r.appIcon, 40);
        if (appIcon) row.appIcon = appIcon;
        const subtitle = clip(r.subtitle, 72);
        if (subtitle) row.subtitle = subtitle;
        const trailing = clip(r.trailing, 24);
        if (trailing) row.trailing = trailing;
        const bd = badge(r.badge);
        if (bd) row.badge = bd;
        rows.push(row);
      }
      return rows.length ? pack("list", { header: clip(b.header, 60), rows: rows.slice(0, 6) }) : null;
    }
    case "badges": {
      if (!Array.isArray(b.items)) return null;
      const items = b.items.map(badge).filter((x): x is Obj => !!x);
      return items.length ? pack("badges", { items: items.slice(0, 3) }) : null;
    }
    case "progress": {
      if (!finite(b.value) || b.value < 0) return null;
      const max = finite(b.max) && b.max > 0 ? b.max : undefined;
      const style = b.style === "ring" || b.style === "bar" ? b.style : undefined;
      return pack("progress", { style, value: b.value, max, label: clip(b.label, 60), icon: icon(b.icon), tone: tone(b.tone) });
    }
    case "divider":
      return { type: "divider" };
    case "bars": {
      if (!Array.isArray(b.labels) || !Array.isArray(b.values)) return null;
      const labels: string[] = [];
      const values: number[] = [];
      for (let i = 0; i < Math.min(b.labels.length, b.values.length) && labels.length < 7; i++) {
        const label = clip(b.labels[i], 12);
        const value = b.values[i];
        if (label && finite(value) && value >= 0) {
          labels.push(label);
          values.push(value);
        }
      }
      return labels.length >= 2 ? pack("bars", { title: clip(b.title, 60), labels, values, unit: clip(b.unit, 8) }) : null;
    }
    case "line": {
      if (!Array.isArray(b.points)) return null;
      const points = b.points.filter(finite).slice(-60);
      if (points.length < 2) return null;
      return pack("line", { title: clip(b.title, 60), points, start: clip(b.start, 16), end: clip(b.end, 16), unit: clip(b.unit, 8), tone: tone(b.tone), baseline: finite(b.baseline) ? b.baseline : undefined });
    }
    case "splitBar": {
      if (!Array.isArray(b.segments)) return null;
      const segments: [string, number][] = [];
      for (const s of b.segments) {
        if (!Array.isArray(s)) continue;
        const label = clip(s[0], 20);
        const value = s[1];
        if (label && finite(value) && value >= 0) segments.push([label, value]);
      }
      return segments.length >= 2 ? pack("splitBar", { title: clip(b.title, 60), unit: clip(b.unit, 8), segments: segments.slice(0, 4) }) : null;
    }
    case "clock": {
      const style = b.style === "analog" || b.style === "digital" ? b.style : undefined;
      return pack("clock", { tz: clip(b.tz, 64), label: clip(b.label, 60), style });
    }
    case "countdown": {
      const until = typeof b.until === "string" && !Number.isNaN(Date.parse(b.until)) ? b.until : undefined;
      const seconds = finite(b.seconds) && b.seconds > 0 && b.seconds <= 2592000 ? b.seconds : undefined;
      if (!until && seconds === undefined) return null;
      // Exactly one of the two may be sent; an absolute time survives re-renders.
      return pack("countdown", until ? { until, label: clip(b.label, 60) } : { seconds, label: clip(b.label, 60) });
    }
    default:
      return null;
  }
}

function cleanBlock(raw: unknown): GlanceBlock | null {
  if (!isObj(raw) || typeof raw.type !== "string") return null;
  if (raw.type !== "row") return cleanLeaf(raw);
  if (!Array.isArray(raw.children)) return null;
  const children: GlanceBlock[] = [];
  let chart = false;
  for (const c of raw.children) {
    if (!isObj(c) || c.type === "row" || c.type === "widget") continue;
    const leaf = cleanLeaf(c);
    if (!leaf) continue;
    if (CHARTS.has(leaf.type)) {
      if (chart) continue;
      chart = true;
    }
    children.push(leaf);
    if (children.length === 3) break;
  }
  // A row needs two children; one survivor is still worth showing on its own.
  if (children.length >= 2) return { type: "row", children };
  return children[0] ?? null;
}

function hasChart(b: GlanceBlock): boolean {
  if (CHARTS.has(b.type)) return true;
  return b.type === "row" && Array.isArray(b.children) && (b.children as GlanceBlock[]).some((c) => CHARTS.has(c.type));
}

/**
 * Make any list of would-be glance blocks safe to send: every block valid,
 * at most three, at most one chart, and the whole card within the size cap.
 * May return an empty list; the caller decides what to show instead.
 */
export function clampGlance(blocks: unknown): GlanceBlock[] {
  if (!Array.isArray(blocks)) return [];
  const out: GlanceBlock[] = [];
  let chart = false;
  for (const raw of blocks) {
    const b = cleanBlock(raw);
    if (!b) continue;
    if (hasChart(b)) {
      if (chart) continue;
      chart = true;
    }
    out.push(b);
    if (out.length === GLANCE_MAX_BLOCKS) break;
  }
  while (out.length && JSON.stringify({ blocks: out }).length > GLANCE_MAX_CHARS) out.pop();
  return out;
}
