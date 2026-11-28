// Validates a VoiceOS integration manifest, its preview fixture and glance
// cards against the rules VoiceOS applies at install and at render time.
// Written from the documented behaviour and the app's own validator, with no
// dependency on either, so a mistake here and a mistake in the manifest
// builder are unlikely to be the same mistake.
//
//   node voiceos/validate.mjs [path/to/voiceos.integration.json]

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const isStr = (v) => typeof v === "string";
/** The app's "text" test: a string that is not blank and not over the cap. */
const text = (v, max = 500) => typeof v === "string" && v.trim().length > 0 && v.length <= max;
/** A string whose trimmed length is within [min, max]. */
const trimmed = (v, min, max) => typeof v === "string" && v.trim().length >= min && v.trim().length <= max;
const isUrl = (v) => {
  if (typeof v !== "string") return false;
  try {
    new URL(v);
    return true;
  } catch {
    return false;
  }
};
const posInt = (v) => Number.isInteger(v) && v > 0;
const finite = (v) => typeof v === "number" && Number.isFinite(v);

// ------------------------------------------------------------------ glance cards

export const GLANCE_ICONS = [
  "calendar", "clock", "timer", "bed", "car", "mail", "message", "music", "sun", "moon", "cloud", "rain", "star",
  "folder", "file", "globe", "pin", "phone", "person", "heart", "bolt", "check", "x", "mic", "note", "list",
  "battery", "chart", "dollar", "home", "wifi", "coffee", "plane", "sparkle",
];
const TONES = ["neutral", "good", "bad"];
const CHARTS = ["bars", "line", "splitBar"];
export const GLANCE_MAX_BLOCKS = 3;
export const GLANCE_MAX_CHARS = 32000;
export const GLANCE_MAX_CHARS_WIDGET = 300000;

/** A glance string: non-empty after trimming, with no stray outer whitespace, within the cap. */
function gstr(v, max, path, errors, required) {
  if (v === undefined) {
    if (required) errors.push(`${path}: required`);
    return;
  }
  if (typeof v !== "string") return void errors.push(`${path}: expected a string`);
  if (v.trim().length === 0) return void errors.push(`${path}: must not be empty`);
  if (v !== v.trim()) errors.push(`${path}: must be trimmed`);
  if (v.trim().length > max) errors.push(`${path}: ${v.trim().length} characters, the cap is ${max}`);
}
function gicon(v, path, errors) {
  if (v !== undefined && !GLANCE_ICONS.includes(v)) errors.push(`${path}: unknown icon ${JSON.stringify(v)}`);
}
function gtone(v, path, errors) {
  if (v !== undefined && !TONES.includes(v)) errors.push(`${path}: tone must be neutral, good or bad`);
}
function gbadge(v, path, errors) {
  if (!isObj(v)) return void errors.push(`${path}: expected { text, tone? }`);
  gstr(v.text, 24, `${path}.text`, errors, true);
  gtone(v.tone, `${path}.tone`, errors);
}

function glanceBlockErrors(b, path, inRow = false) {
  const e = [];
  if (!isObj(b) || typeof b.type !== "string") return [`${path}: every block needs a string type`];
  switch (b.type) {
    case "header":
      gicon(b.icon, `${path}.icon`, e);
      gstr(b.appIcon, 40, `${path}.appIcon`, e, false);
      gstr(b.title, 60, `${path}.title`, e, true);
      gstr(b.trailing, 40, `${path}.trailing`, e, false);
      break;
    case "stats":
      if (!Array.isArray(b.items) || b.items.length < 1 || b.items.length > 3) e.push(`${path}.items: expected 1-3 items`);
      else
        b.items.forEach((it, i) => {
          if (!isObj(it)) return void e.push(`${path}.items.${i}: expected object`);
          gstr(it.label, 48, `${path}.items.${i}.label`, e, true);
          gstr(it.value, 20, `${path}.items.${i}.value`, e, true);
          gstr(it.delta, 12, `${path}.items.${i}.delta`, e, false);
          gtone(it.tone, `${path}.items.${i}.tone`, e);
        });
      break;
    case "keyValue":
      if (!Array.isArray(b.pairs) || b.pairs.length < 1 || b.pairs.length > 5) e.push(`${path}.pairs: expected 1-5 pairs`);
      else
        b.pairs.forEach((p, i) => {
          if (!Array.isArray(p) || p.length !== 2) return void e.push(`${path}.pairs.${i}: expected a [label, value] tuple`);
          gstr(p[0], 32, `${path}.pairs.${i}.0`, e, true);
          gstr(p[1], 64, `${path}.pairs.${i}.1`, e, true);
        });
      break;
    case "list":
      gstr(b.header, 60, `${path}.header`, e, false);
      if (!Array.isArray(b.rows) || b.rows.length < 1 || b.rows.length > 6) e.push(`${path}.rows: expected 1-6 rows`);
      else
        b.rows.forEach((r, i) => {
          if (!isObj(r)) return void e.push(`${path}.rows.${i}: expected object`);
          gicon(r.icon, `${path}.rows.${i}.icon`, e);
          gstr(r.appIcon, 40, `${path}.rows.${i}.appIcon`, e, false);
          gstr(r.title, 60, `${path}.rows.${i}.title`, e, true);
          gstr(r.subtitle, 72, `${path}.rows.${i}.subtitle`, e, false);
          gstr(r.trailing, 24, `${path}.rows.${i}.trailing`, e, false);
          if (r.badge !== undefined) gbadge(r.badge, `${path}.rows.${i}.badge`, e);
        });
      break;
    case "badges":
      if (!Array.isArray(b.items) || b.items.length < 1 || b.items.length > 3) e.push(`${path}.items: expected 1-3 items`);
      else b.items.forEach((it, i) => gbadge(it, `${path}.items.${i}`, e));
      break;
    case "progress":
      if (b.style !== undefined && b.style !== "bar" && b.style !== "ring") e.push(`${path}.style: expected bar or ring`);
      if (!finite(b.value) || b.value < 0) e.push(`${path}.value: expected a number >= 0`);
      if (b.max !== undefined && (!finite(b.max) || b.max <= 0)) e.push(`${path}.max: expected a number > 0`);
      gstr(b.label, 60, `${path}.label`, e, false);
      gicon(b.icon, `${path}.icon`, e);
      gtone(b.tone, `${path}.tone`, e);
      break;
    case "divider":
      break;
    case "bars":
      gstr(b.title, 60, `${path}.title`, e, false);
      gstr(b.unit, 8, `${path}.unit`, e, false);
      if (!Array.isArray(b.labels) || b.labels.length < 2 || b.labels.length > 7) e.push(`${path}.labels: expected 2-7 labels`);
      else b.labels.forEach((l, i) => gstr(l, 12, `${path}.labels.${i}`, e, true));
      if (!Array.isArray(b.values) || !Array.isArray(b.labels) || b.values.length !== b.labels.length || !b.values.every((v) => finite(v) && v >= 0)) {
        e.push(`${path}.values: expected one number >= 0 per label`);
      }
      break;
    case "line":
      gstr(b.title, 60, `${path}.title`, e, false);
      gstr(b.start, 16, `${path}.start`, e, false);
      gstr(b.end, 16, `${path}.end`, e, false);
      gstr(b.unit, 8, `${path}.unit`, e, false);
      gtone(b.tone, `${path}.tone`, e);
      if (!Array.isArray(b.points) || b.points.length < 2 || b.points.length > 60 || !b.points.every(finite)) e.push(`${path}.points: expected 2-60 finite numbers`);
      if (b.baseline !== undefined && !finite(b.baseline)) e.push(`${path}.baseline: expected a finite number`);
      break;
    case "splitBar":
      gstr(b.title, 60, `${path}.title`, e, false);
      gstr(b.unit, 8, `${path}.unit`, e, false);
      if (!Array.isArray(b.segments) || b.segments.length < 2 || b.segments.length > 4) e.push(`${path}.segments: expected 2-4 [label, value] tuples`);
      else
        b.segments.forEach((s, i) => {
          if (!Array.isArray(s) || s.length !== 2 || !finite(s[1]) || s[1] < 0) return void e.push(`${path}.segments.${i}: expected [label, value >= 0]`);
          gstr(s[0], 20, `${path}.segments.${i}.0`, e, true);
        });
      break;
    case "clock":
      if (b.tz !== undefined && !text(b.tz, 100)) e.push(`${path}.tz: expected an IANA timezone`);
      gstr(b.label, 60, `${path}.label`, e, false);
      if (b.style !== undefined && b.style !== "analog" && b.style !== "digital") e.push(`${path}.style: expected analog or digital`);
      break;
    case "countdown": {
      const hasUntil = b.until !== undefined;
      const hasSeconds = b.seconds !== undefined;
      if (hasUntil === hasSeconds) e.push(`${path}: exactly one of until or seconds is required`);
      if (hasUntil && (typeof b.until !== "string" || Number.isNaN(Date.parse(b.until)))) e.push(`${path}.until: expected an ISO-8601 time`);
      if (hasSeconds && (!finite(b.seconds) || b.seconds <= 0 || b.seconds > 2592000)) e.push(`${path}.seconds: expected a number in (0, 2592000]`);
      gstr(b.label, 60, `${path}.label`, e, false);
      break;
    }
    case "row":
      if (inRow) {
        e.push(`${path}: rows never nest`);
        break;
      }
      if (!Array.isArray(b.children) || b.children.length < 2 || b.children.length > 3) e.push(`${path}.children: expected 2-3 children`);
      else {
        b.children.forEach((c, i) => {
          if (isObj(c) && c.type === "widget") e.push(`${path}.children.${i}: a widget cannot sit in a row`);
          else e.push(...glanceBlockErrors(c, `${path}.children.${i}`, true));
        });
        if (b.children.filter((c) => isObj(c) && CHARTS.includes(c.type)).length > 1) e.push(`${path}.children: at most one chart per row`);
      }
      break;
    case "widget":
      if (!isStr(b.html) || b.html.length < 1 || b.html.length > 300000) e.push(`${path}.html: expected 1-300000 characters`);
      if (b.height !== undefined && (!finite(b.height) || b.height < 60 || b.height > 420)) e.push(`${path}.height: expected 60-420`);
      if (b.label !== undefined && !trimmed(b.label, 1, 60)) e.push(`${path}.label: expected 1-60 characters`);
      if (b.data !== undefined) {
        let size = Infinity;
        try {
          size = JSON.stringify(b.data)?.length ?? Infinity;
        } catch {
          size = Infinity;
        }
        if (size > 16384) e.push(`${path}.data: must serialise to at most 16384 characters`);
      }
      break;
    default:
      e.push(`${path}: unknown block type ${JSON.stringify(b.type)}`);
  }
  return e;
}

const blockHasChart = (b) => isObj(b) && (CHARTS.includes(b.type) || (b.type === "row" && Array.isArray(b.children) && b.children.some((c) => isObj(c) && CHARTS.includes(c.type))));

/**
 * Strict check of a glance card as it would be sent: VoiceOS drops what
 * fails here without telling anyone, so every miss is an error.
 */
export function validateGlance(blocks) {
  const errors = [];
  if (!Array.isArray(blocks)) return { ok: false, errors: ["blocks: expected an array"], valid: 0 };
  if (blocks.length < 1) errors.push("blocks: a card needs at least one block");
  if (blocks.length > GLANCE_MAX_BLOCKS) errors.push(`blocks: ${blocks.length} blocks, the notch renders at most ${GLANCE_MAX_BLOCKS}`);
  let valid = 0;
  blocks.forEach((b, i) => {
    const e = glanceBlockErrors(b, `blocks.${i}`);
    if (e.length) errors.push(...e);
    else valid += 1;
  });
  if (blocks.filter(blockHasChart).length > 1) errors.push("blocks: at most one chart per card");
  let size = Infinity;
  try {
    size = JSON.stringify({ blocks }).length;
  } catch {
    errors.push("blocks: not JSON-serialisable");
  }
  const cap = blocks.some((b) => isObj(b) && b.type === "widget") ? GLANCE_MAX_CHARS_WIDGET : GLANCE_MAX_CHARS;
  if (size !== Infinity && size > cap) errors.push(`blocks: serialised card is ${size} characters, the limit is ${cap}`);
  return { ok: errors.length === 0, errors, valid };
}

// ------------------------------------------------------------------ tool arguments

/** Check arguments against the small JSON Schema subset the tools use. Returns error strings. */
export function checkArgs(schema, args) {
  const errors = [];
  if (!isObj(args)) return ["arguments: expected an object"];
  const props = isObj(schema?.properties) ? schema.properties : {};
  for (const key of Array.isArray(schema?.required) ? schema.required : []) {
    if (!hasOwn(args, key) || args[key] === undefined) errors.push(`${key}: required`);
  }
  for (const [key, value] of Object.entries(args)) {
    if (value === undefined) continue;
    const prop = props[key];
    if (!isObj(prop)) {
      errors.push(`${key}: not a property of the tool's input schema`);
      continue;
    }
    const type = prop.type;
    const ok =
      type === "string" ? typeof value === "string" : type === "number" ? finite(value) : type === "integer" ? Number.isInteger(value) : type === "boolean" ? typeof value === "boolean" : true;
    if (!ok) {
      errors.push(`${key}: expected ${type}, got ${JSON.stringify(value)}`);
      continue;
    }
    if (Array.isArray(prop.enum) && !prop.enum.includes(value)) errors.push(`${key}: ${JSON.stringify(value)} is not one of ${prop.enum.join(", ")}`);
    if (finite(prop.minimum) && finite(value) && value < prop.minimum) errors.push(`${key}: ${value} is below the minimum ${prop.minimum}`);
    if (finite(prop.maximum) && finite(value) && value > prop.maximum) errors.push(`${key}: ${value} is above the maximum ${prop.maximum}`);
  }
  return errors;
}

// ------------------------------------------------------------------ confirmation views

const COLORS = ["default", "muted", "subtle", "accent", "success", "warning", "danger", "onAccent"];
const SPACES = ["none", "xs", "sm", "md", "lg", "xl"];
const TEXT_VARIANTS = ["title", "subtitle", "body", "caption", "mono"];
const WIDGET_LIMITS = { htmlChars: 300000, dataChars: 16384, minHeight: 60, maxHeight: 420 };

function uiBlockErrors(b, path, errors) {
  if (!isObj(b) || typeof b.type !== "string") return void errors.push(`${path}: expected a block with a string type`);
  const optStr = (k) => {
    if (b[k] !== undefined && !isStr(b[k])) errors.push(`${path}.${k}: expected string`);
  };
  const reqStr = (k) => {
    if (!isStr(b[k])) errors.push(`${path}.${k}: expected string`);
  };
  const optBool = (k) => {
    if (b[k] !== undefined && typeof b[k] !== "boolean") errors.push(`${path}.${k}: expected boolean`);
  };
  const optEnum = (k, values) => {
    if (b[k] !== undefined && !values.includes(b[k])) errors.push(`${path}.${k}: expected one of ${values.join(", ")}`);
  };
  const children = (k, required) => {
    if (b[k] === undefined && !required) return;
    if (!Array.isArray(b[k])) return void errors.push(`${path}.${k}: expected an array of blocks`);
    b[k].forEach((c, i) => uiBlockErrors(c, `${path}.${k}.${i}`, errors));
  };
  const rows = (check) => {
    if (!Array.isArray(b.rows)) return void errors.push(`${path}.rows: expected an array`);
    b.rows.forEach((r, i) => {
      if (!isObj(r)) return void errors.push(`${path}.rows.${i}: expected object`);
      check(r, `${path}.rows.${i}`);
    });
  };
  const color = (o, p) => {
    if (o.color !== undefined && !COLORS.includes(o.color)) errors.push(`${p}.color: expected one of ${COLORS.join(", ")}`);
  };
  optStr("id");
  optStr("visibleIf");
  switch (b.type) {
    case "stack":
      optEnum("direction", ["vertical", "horizontal"]);
      optEnum("gap", SPACES);
      optEnum("align", ["start", "center", "end", "stretch"]);
      children("children", true);
      break;
    case "card":
      optStr("title");
      optStr("icon");
      children("children", true);
      children("footer", false);
      break;
    case "text":
      reqStr("text");
      optEnum("variant", TEXT_VARIANTS);
      color(b, path);
      if (b.maxLines !== undefined && !posInt(b.maxLines)) errors.push(`${path}.maxLines: expected a positive integer`);
      break;
    case "markdown":
      reqStr("text");
      break;
    case "keyValue":
      rows((r, p) => {
        if (!isStr(r.label)) errors.push(`${p}.label: expected string`);
        if (!isStr(r.value)) errors.push(`${p}.value: expected string`);
        color(r, p);
      });
      break;
    case "listItem":
      reqStr("title");
      optStr("subtitle");
      optStr("icon");
      if (b.accessories !== undefined) {
        if (!Array.isArray(b.accessories)) errors.push(`${path}.accessories: expected an array`);
        else
          b.accessories.forEach((a, i) => {
            if (!isObj(a)) return void errors.push(`${path}.accessories.${i}: expected object`);
            for (const k of ["text", "badge", "icon"]) if (a[k] !== undefined && !isStr(a[k])) errors.push(`${path}.accessories.${i}.${k}: expected string`);
            color(a, `${path}.accessories.${i}`);
          });
      }
      break;
    case "list":
      children("children", true);
      break;
    case "metadata":
      rows((r, p) => {
        if (!isStr(r.label)) errors.push(`${p}.label: expected string`);
        if (r.value !== undefined && !isStr(r.value)) errors.push(`${p}.value: expected string`);
        if (r.link !== undefined && !isUrl(r.link)) errors.push(`${p}.link: expected a URL`);
        if (r.icon !== undefined && !isStr(r.icon)) errors.push(`${p}.icon: expected string`);
        if (r.tags !== undefined && (!Array.isArray(r.tags) || !r.tags.every((t) => isObj(t) && isStr(t.text) && (t.color === undefined || COLORS.includes(t.color))))) {
          errors.push(`${p}.tags: expected an array of { text, color? }`);
        }
        color(r, p);
      });
      break;
    case "image":
      if (!isUrl(b.src)) errors.push(`${path}.src: expected a URL`);
      optStr("alt");
      optStr("ratio");
      break;
    case "badge":
      reqStr("text");
      color(b, path);
      break;
    case "divider":
      break;
    case "progress":
      if (b.value !== undefined && (!finite(b.value) || b.value < 0 || b.value > 1)) errors.push(`${path}.value: expected a number from 0 to 1`);
      optStr("label");
      break;
    case "textField":
      reqStr("bind");
      optStr("label");
      optBool("required");
      optStr("placeholder");
      optBool("multiline");
      break;
    case "passwordField":
    case "chips":
      reqStr("bind");
      optStr("label");
      optBool("required");
      optStr("placeholder");
      break;
    case "select":
      reqStr("bind");
      optStr("label");
      optBool("required");
      if (!Array.isArray(b.options) || !b.options.every((o) => isObj(o) && isStr(o.label) && isStr(o.value))) errors.push(`${path}.options: expected an array of { label, value }`);
      break;
    case "toggle":
      reqStr("bind");
      optStr("label");
      optBool("required");
      break;
    case "button":
      reqStr("label");
      optEnum("role", ["confirm", "cancel", "custom"]);
      optStr("actionId");
      color(b, path);
      optStr("disabledIf");
      break;
    case "actions":
      if (!Array.isArray(b.items)) errors.push(`${path}.items: expected an array`);
      else
        b.items.forEach((it, i) => {
          const p = `${path}.items.${i}`;
          if (!isObj(it)) return void errors.push(`${p}: expected object`);
          if (!isStr(it.label)) errors.push(`${p}.label: expected string`);
          if (it.role !== undefined && !["confirm", "cancel", "copy", "openUrl", "custom"].includes(it.role)) errors.push(`${p}.role: expected confirm, cancel, copy, openUrl or custom`);
          for (const k of ["value", "actionId", "icon"]) if (it[k] !== undefined && !isStr(it[k])) errors.push(`${p}.${k}: expected string`);
          color(it, p);
        });
      break;
    case "widget":
      if (!isStr(b.html) || b.html.length < 1 || b.html.length > WIDGET_LIMITS.htmlChars) errors.push(`${path}.html: expected 1-${WIDGET_LIMITS.htmlChars} characters`);
      if (b.hostDocumentId !== undefined && !(isStr(b.hostDocumentId) && /^[a-f0-9]{32}$/.test(b.hostDocumentId))) errors.push(`${path}.hostDocumentId: expected 32 hex characters`);
      if (b.height !== undefined && (!finite(b.height) || b.height < WIDGET_LIMITS.minHeight || b.height > WIDGET_LIMITS.maxHeight)) errors.push(`${path}.height: expected ${WIDGET_LIMITS.minHeight}-${WIDGET_LIMITS.maxHeight}`);
      for (const k of ["label", "confirmLabel"]) if (b[k] !== undefined && !trimmed(b[k], 1, 60)) errors.push(`${path}.${k}: expected 1-60 characters`);
      break;
    case "canvas":
      if (!isUrl(b.src)) errors.push(`${path}.src: expected a URL`);
      if (!posInt(b.height)) errors.push(`${path}.height: expected a positive integer`);
      if (b.maxHeight !== undefined && !posInt(b.maxHeight)) errors.push(`${path}.maxHeight: expected a positive integer`);
      break;
    default:
      errors.push(`${path}.type: unknown block type ${JSON.stringify(b.type)}`);
  }
}

function collectBlocks(block, match) {
  if (!isObj(block)) return [];
  const hits = match(block) ? [block] : [];
  const kids = [...(Array.isArray(block.children) ? block.children : []), ...(Array.isArray(block.footer) ? block.footer : [])];
  return kids.reduce((acc, kid) => acc.concat(collectBlocks(kid, match)), hits);
}

const containsCanvas = (root) => collectBlocks(root, (b) => b.type === "canvas").length > 0;
const containsCustomAction = (root) =>
  collectBlocks(root, (b) => (b.type === "button" && b.role === "custom") || (b.type === "actions" && Array.isArray(b.items) && b.items.some((it) => isObj(it) && it.role === "custom"))).length > 0;

function widgetViewErrors(root, prefix) {
  const widgets = collectBlocks(root, (b) => b.type === "widget");
  if (!widgets.length) return [];
  const errors = [];
  if (widgets.length > 1) errors.push(`${prefix}: a view may contain at most one widget block`);
  if (collectBlocks(root, (b) => b.type === "button" || b.type === "actions").length > 0) errors.push(`${prefix}: a widget view may not also contain button or actions blocks`);
  for (const w of widgets) {
    if (w.data === undefined) continue;
    let ok = false;
    try {
      const s = JSON.stringify(w.data);
      ok = s !== undefined && s.length <= WIDGET_LIMITS.dataChars;
    } catch {
      ok = false;
    }
    if (!ok) errors.push(`${prefix}: widget data must be JSON-serializable within ${WIDGET_LIMITS.dataChars} chars`);
  }
  return errors;
}

/** Every {{name}} in every string of a view, as top-level argument names. */
function bindingsIn(value, out = new Set()) {
  if (typeof value === "string") {
    for (const m of value.matchAll(/\{\{\s*([^{}]+?)\s*\}\}/g)) out.add(m[1].split(".")[0].trim());
  } else if (Array.isArray(value)) value.forEach((v) => bindingsIn(v, out));
  else if (isObj(value)) for (const [k, v] of Object.entries(value)) if (k !== "html") bindingsIn(v, out);
  return out;
}

/** Validate a confirmation view. `properties` are the tool's input properties, for the binding check. */
export function validateView(view, properties, prefix = "view") {
  const errors = [];
  if (!isObj(view)) return [`${prefix}: expected { schemaVersion, root }`];
  if (!posInt(view.schemaVersion)) errors.push(`${prefix}.schemaVersion: expected a positive integer`);
  uiBlockErrors(view.root, `${prefix}.root`, errors);
  if (isObj(properties)) {
    for (const name of bindingsIn(view.root)) {
      if (!hasOwn(properties, name)) errors.push(`${prefix}: binding {{${name}}} does not name a property of the tool's inputSchema`);
    }
  }
  const isWidget = collectBlocks(view.root, (b) => b.type === "widget").length > 0;
  if (!isWidget) {
    const roles = collectBlocks(view.root, (b) => b.type === "actions" || b.type === "button").flatMap((b) => (b.type === "button" ? [b.role] : Array.isArray(b.items) ? b.items.map((it) => (isObj(it) ? it.role : undefined)) : []));
    const confirms = roles.filter((r) => r === "confirm").length;
    const cancels = roles.filter((r) => r === "cancel").length;
    if (confirms !== 1 || cancels !== 1) errors.push(`${prefix}: a confirmation needs exactly one confirm and one cancel action (found ${confirms} and ${cancels})`);
  }
  return errors;
}

// ------------------------------------------------------------------ intents

const IDENT = /^[a-z][a-z0-9_]{0,63}$/;
const ARG_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const safeKey = (k) => !["__proto__", "prototype", "constructor"].includes(k);
function intentLanguage(language) {
  try {
    return Intl.getCanonicalLocales(language)[0].toLowerCase();
  } catch {
    return "";
  }
}

function intentErrors(input, tools) {
  if (input === undefined) return [];
  if (!Array.isArray(input) || input.length > 30) return ["intents: expected at most 30 intents"];
  const errors = [];
  const names = new Set();
  input.forEach((value, index) => {
    const p = `intents.${index}`;
    if (!isObj(value)) return void errors.push(`${p}: expected object`);
    if (!text(value.name, 64) || !IDENT.test(value.name) || names.has(value.name)) errors.push(`${p}.name: expected unique snake_case name`);
    names.add(String(value.name));
    if (!text(value.description, 1000)) errors.push(`${p}.description: expected 1-1000 characters`);
    const tool = tools.find((t) => isObj(t) && t.name === value.tool);
    if (!tool) errors.push(`${p}.tool: must name a declared tool`);
    else if (tool.execution?.mode === "background") errors.push(`${p}.tool: background tools are excluded from fast intents`);
    const properties = isObj(tool?.inputSchema?.properties) ? tool.inputSchema.properties : {};
    const slots = isObj(value.slots) ? value.slots : {};
    const fixed = isObj(value.fixedArgs) ? value.fixedArgs : {};
    if (value.slots !== undefined && !isObj(value.slots)) errors.push(`${p}.slots: expected object`);
    if (value.fixedArgs !== undefined && !isObj(value.fixedArgs)) errors.push(`${p}.fixedArgs: expected object`);
    for (const key of new Set([...Object.keys(slots), ...Object.keys(fixed)])) {
      if (!safeKey(key) || !ARG_KEY.test(key) || !hasOwn(properties, key)) errors.push(`${p}.${key}: slot/fixed argument must be a tool input property`);
    }
    for (const key of Object.keys(slots)) if (hasOwn(fixed, key)) errors.push(`${p}.${key}: cannot be both a slot and a fixed argument`);
    for (const [key, slot] of Object.entries(slots)) {
      if (!isObj(slot) || !["string", "number", "enum"].includes(String(slot.type))) {
        errors.push(`${p}.slots.${key}: invalid type`);
        continue;
      }
      if (slot.required !== undefined && typeof slot.required !== "boolean") errors.push(`${p}.slots.${key}.required: expected boolean`);
      for (const field of ["values", "examples"]) {
        if (slot[field] !== undefined && (!Array.isArray(slot[field]) || slot[field].length > 30 || !slot[field].every((v) => text(v, 200)))) {
          errors.push(`${p}.slots.${key}.${field}: expected at most 30 nonempty strings`);
        }
      }
      if (slot.type === "enum" && slot.valuesFrom !== "tool" && (!Array.isArray(slot.values) || !slot.values.length)) errors.push(`${p}.slots.${key}: enum requires values`);
      if (slot.valuesFrom !== undefined && (slot.valuesFrom !== "tool" || slot.type !== "enum" || slot.values !== undefined)) errors.push(`${p}.slots.${key}: valuesFrom requires an enum without static values`);
      const prop = properties[key];
      if (isObj(prop) && typeof prop.type === "string" && prop.type !== (slot.type === "enum" ? "string" : slot.type) && !(prop.type === "integer" && slot.type === "number")) {
        errors.push(`${p}.slots.${key}: type differs from tool schema`);
      }
      // Where the tool schema also restricts the values, VoiceOS keeps only the overlap; a choice outside it can never be picked.
      if (isObj(prop) && Array.isArray(prop.enum) && Array.isArray(slot.values)) {
        for (const v of slot.values) if (!prop.enum.includes(v)) errors.push(`${p}.slots.${key}.values: ${JSON.stringify(v)} is not allowed by the tool schema`);
      }
    }
    for (const key of Array.isArray(tool?.inputSchema?.required) ? tool.inputSchema.required : []) {
      if (typeof key === "string" && !hasOwn(fixed, key) && !(isObj(slots[key]) && slots[key].required === true)) errors.push(`${p}.${key}: required tool input must be fixed or a required slot`);
    }
    if (tool) for (const e of checkArgs({ properties }, fixed)) errors.push(`${p}.fixedArgs.${e}`);
    const known = new Set([...Object.keys(slots), ...Object.keys(fixed)]);
    for (const field of ["utterances", "response"]) {
      const langs = value[field];
      if (!isObj(langs) || !Object.keys(langs).length || Object.keys(langs).length > 20) {
        errors.push(`${p}.${field}: expected 1-20 languages`);
        continue;
      }
      for (const [lang, content] of Object.entries(langs)) {
        if (!intentLanguage(lang)) errors.push(`${p}.${field}.${lang}: invalid BCP-47 language`);
        const strings = field === "response" ? [content] : content;
        if (!Array.isArray(strings) || !strings.length || strings.length > 20 || !strings.every((s) => text(s))) {
          errors.push(`${p}.${field}.${lang}: expected nonempty text (max 20 examples, 500 chars each)`);
          continue;
        }
        for (const s of strings) {
          const placeholders = [...s.matchAll(/\{([^{}]+)\}/g)].map((m) => m[1]);
          if (placeholders.some((k) => !known.has(k))) errors.push(`${p}.${field}.${lang}: unknown placeholder in ${JSON.stringify(s)}`);
          if (field === "utterances") {
            for (const [key, slot] of Object.entries(slots)) {
              if (isObj(slot) && slot.required && !hasOwn(fixed, key) && !placeholders.includes(key)) errors.push(`${p}.utterances.${lang}: missing required {${key}} in ${JSON.stringify(s)}`);
            }
          }
        }
      }
    }
    if (value.minConfidence !== undefined && (!finite(value.minConfidence) || value.minConfidence < 0 || value.minConfidence > 1)) errors.push(`${p}.minConfidence: expected 0-1`);
  });
  return errors;
}

// ------------------------------------------------------------------ manifest

const HOOK_TOOL_PREFIX = "voiceos_hook_";
const PERMISSION_KINDS = ["network", "notify", "background", "store", "webhook", "transcript"];
const PREFERENCE_TYPES = ["text", "password", "boolean", "select", "number"];
const TOP_LEVEL_KEYS = [
  "schemaVersion", "id", "version", "name", "summary", "description", "icon", "homepage", "repository", "categories", "supportedPlatforms",
  "publisher", "runtime", "auth", "permissions", "preferences", "setupGuide", "tools", "hooks", "intents", "asr",
];

function appsErrors(decl, path, required, errors) {
  if (!isObj(decl)) return void errors.push(`${path}: expected object`);
  if (decl.apps === undefined) {
    if (required) errors.push(`${path}.apps: a dictation hook must name its apps`);
    return;
  }
  if (!Array.isArray(decl.apps) || decl.apps.length < 1 || !decl.apps.every((a) => isStr(a) && a.length >= 1)) errors.push(`${path}.apps: expected a non-empty array of app ids`);
}

function shapeErrors(m) {
  const e = [];
  if (!isObj(m)) return ["<root>: expected a JSON object"];
  if (m.schemaVersion !== 1) e.push("schemaVersion: must be 1");
  if (!isStr(m.id) || !/^[a-z0-9]+(\.[a-z0-9-]+)+$/.test(m.id)) e.push("id: id must be reverse-DNS, e.g. com.acme.my-tool");
  if (!isStr(m.version) || !/^\d+\.\d+\.\d+/.test(m.version)) e.push("version: version must be semver");
  if (!isStr(m.name) || m.name.length < 1) e.push("name: required");
  if (!isStr(m.summary) || m.summary.length < 1 || m.summary.length > 140) e.push(`summary: expected 1-140 characters${isStr(m.summary) ? ` (is ${m.summary.length})` : ""}`);
  else if (/[\r\n]/.test(m.summary)) e.push("summary: must be one line");
  for (const k of ["description", "icon"]) if (m[k] !== undefined && !isStr(m[k])) e.push(`${k}: expected string`);
  for (const k of ["homepage", "repository"]) if (m[k] !== undefined && !isUrl(m[k])) e.push(`${k}: expected a URL`);
  if (m.categories !== undefined && (!Array.isArray(m.categories) || !m.categories.every(isStr))) e.push("categories: expected an array of strings");
  if (m.supportedPlatforms !== undefined) {
    const sp = m.supportedPlatforms;
    if (!Array.isArray(sp) || sp.length < 1 || sp.length > 2 || !sp.every((p) => p === "darwin" || p === "win32")) e.push("supportedPlatforms: expected 1-2 of darwin, win32");
    else if (new Set(sp).size !== sp.length) e.push("supportedPlatforms: supportedPlatforms must not contain duplicates");
  }

  if (!isObj(m.publisher)) e.push("publisher: required");
  else {
    if (!isStr(m.publisher.id) || m.publisher.id.length < 1) e.push("publisher.id: required");
    if (!isStr(m.publisher.name) || m.publisher.name.length < 1) e.push("publisher.name: required");
    if (m.publisher.url !== undefined && !isUrl(m.publisher.url)) e.push("publisher.url: expected a URL");
    if (m.publisher.verified !== undefined && typeof m.publisher.verified !== "boolean") e.push("publisher.verified: expected boolean");
  }

  const rt = m.runtime;
  if (!isObj(rt)) e.push("runtime: required");
  else if (rt.kind === "local-mcp") {
    if (!isStr(rt.command) || rt.command.length < 1) e.push("runtime.command: required");
    if (rt.args !== undefined && (!Array.isArray(rt.args) || !rt.args.every(isStr))) e.push("runtime.args: expected an array of strings");
  } else if (rt.kind === "remote-mcp") {
    if (!isUrl(rt.url)) e.push("runtime.url: expected a URL");
  } else if (rt.kind === "hosted") {
    if (!isStr(rt.entry) || rt.entry.length < 1) e.push("runtime.entry: required");
  } else e.push("runtime.kind: expected local-mcp, remote-mcp or hosted");

  if (m.auth !== undefined) {
    const a = m.auth;
    if (!isObj(a)) e.push("auth: expected object");
    else if (a.kind === "oauth2") {
      if (!isStr(a.provider) || a.provider.length < 1) e.push("auth.provider: required");
      if (!isUrl(a.authorizationUrl)) e.push("auth.authorizationUrl: expected a URL");
      if (!isUrl(a.tokenUrl)) e.push("auth.tokenUrl: expected a URL");
      if (!Array.isArray(a.scopes) || !a.scopes.every(isStr)) e.push("auth.scopes: expected an array of strings");
      if (a.pkce !== undefined && typeof a.pkce !== "boolean") e.push("auth.pkce: expected boolean");
    } else if (a.kind === "apiKey") {
      if (!Array.isArray(a.fields)) e.push("auth.fields: expected an array");
      else
        a.fields.forEach((f, i) => {
          if (!isObj(f)) return void e.push(`auth.fields.${i}: expected object`);
          if (!isStr(f.key) || f.key.length < 1) e.push(`auth.fields.${i}.key: required`);
          if (!isStr(f.label) || f.label.length < 1) e.push(`auth.fields.${i}.label: required`);
          if (typeof f.secret !== "boolean") e.push(`auth.fields.${i}.secret: expected boolean`);
          if (f.placeholder !== undefined && !isStr(f.placeholder)) e.push(`auth.fields.${i}.placeholder: expected string`);
          if (f.required !== undefined && typeof f.required !== "boolean") e.push(`auth.fields.${i}.required: expected boolean`);
        });
    } else if (a.kind !== "none") e.push("auth.kind: expected none, oauth2 or apiKey");
  }

  if (m.permissions !== undefined) {
    if (!Array.isArray(m.permissions)) e.push("permissions: expected an array");
    else
      m.permissions.forEach((p, i) => {
        if (!isObj(p) || !PERMISSION_KINDS.includes(p.kind)) return void e.push(`permissions.${i}.kind: expected one of ${PERMISSION_KINDS.join(", ")}`);
        if (p.kind === "network" && (!Array.isArray(p.domains) || !p.domains.every((d) => isStr(d) && d.length >= 1))) e.push(`permissions.${i}.domains: expected an array of domains`);
        if (p.kind === "store" && p.quotaKb !== undefined && !posInt(p.quotaKb)) e.push(`permissions.${i}.quotaKb: expected a positive integer`);
        if (p.kind === "transcript" && p.scope !== undefined && !["agent", "dictation", "all"].includes(p.scope)) e.push(`permissions.${i}.scope: expected agent, dictation or all`);
      });
  }

  if (m.preferences !== undefined) {
    if (!Array.isArray(m.preferences)) e.push("preferences: expected an array");
    else
      m.preferences.forEach((p, i) => {
        const at = `preferences.${i}`;
        if (!isObj(p)) return void e.push(`${at}: expected object`);
        if (!isStr(p.name) || !/^[a-zA-Z][a-zA-Z0-9_]*$/.test(p.name)) e.push(`${at}.name: preference name must be an identifier`);
        if (!isStr(p.title) || p.title.length < 1) e.push(`${at}.title: required`);
        if (p.description !== undefined && !isStr(p.description)) e.push(`${at}.description: expected string`);
        if (!PREFERENCE_TYPES.includes(p.type)) e.push(`${at}.type: expected one of ${PREFERENCE_TYPES.join(", ")}`);
        if (p.required !== undefined && typeof p.required !== "boolean") e.push(`${at}.required: expected boolean`);
        if (p.default !== undefined && !["string", "number", "boolean"].includes(typeof p.default)) e.push(`${at}.default: expected string, number or boolean`);
        if (p.placeholder !== undefined && !isStr(p.placeholder)) e.push(`${at}.placeholder: expected string`);
        if (p.options !== undefined && (!Array.isArray(p.options) || !p.options.every((o) => isObj(o) && isStr(o.label) && isStr(o.value)))) e.push(`${at}.options: expected an array of { label, value }`);
      });
  }

  if (m.setupGuide !== undefined) {
    const g = m.setupGuide;
    if (!isObj(g)) e.push("setupGuide: expected object");
    else {
      if (g.title !== undefined && !trimmed(g.title, 1, 100)) e.push("setupGuide.title: expected 1-100 characters");
      if (g.collapsedByDefault !== undefined && typeof g.collapsedByDefault !== "boolean") e.push("setupGuide.collapsedByDefault: expected boolean");
      if (!Array.isArray(g.blocks) || g.blocks.length < 1 || g.blocks.length > 24) e.push("setupGuide.blocks: expected 1-24 blocks");
      else {
        g.blocks.forEach((b, i) => {
          const at = `setupGuide.blocks.${i}`;
          if (!isObj(b)) return void e.push(`${at}: expected object`);
          if (b.type === "heading") {
            if (!trimmed(b.text, 1, 160)) e.push(`${at}.text: expected 1-160 characters`);
          } else if (b.type === "text") {
            if (!trimmed(b.text, 1, 4000)) e.push(`${at}.text: expected 1-4000 characters`);
          } else if (b.type === "image") {
            if (!isStr(b.src) || b.src.length > 2048 || !/^(?:https:\/\/[^\s]+|[a-zA-Z0-9][a-zA-Z0-9._-]*\.(?:png|jpe?g|webp|gif))$/i.test(b.src)) e.push(`${at}.src: image must be an HTTPS URL or bundled image filename`);
            if (!trimmed(b.alt, 1, 200)) e.push(`${at}.alt: expected 1-200 characters`);
            if (b.caption !== undefined && !(isStr(b.caption) && b.caption.trim().length <= 300)) e.push(`${at}.caption: expected at most 300 characters`);
          } else e.push(`${at}.type: expected heading, text or image`);
        });
        if (g.blocks.filter((b) => isObj(b) && b.type === "image").length > 8) e.push("setupGuide.blocks: setup guide supports up to 8 images");
      }
    }
  }

  if (!Array.isArray(m.tools) || m.tools.length < 1) e.push("tools: an integration must declare at least one tool");
  else
    m.tools.forEach((t, i) => {
      const at = `tools.${i}`;
      if (!isObj(t)) return void e.push(`${at}: expected object`);
      if (!isStr(t.name) || !/^[a-z][a-z0-9_]*$/.test(t.name)) e.push(`${at}.name: tool name must be snake_case starting with a letter`);
      if (t.title !== undefined && !isStr(t.title)) e.push(`${at}.title: expected string`);
      if (!isStr(t.description) || t.description.length < 1) e.push(`${at}.description: required`);
      if (!isObj(t.inputSchema)) e.push(`${at}.inputSchema: expected a JSON Schema object`);
      for (const k of ["uiCallable", "disabled", "hidePermissionToggle"]) if (t[k] !== undefined && typeof t[k] !== "boolean") e.push(`${at}.${k}: expected boolean`);
      if (t.disabledReason !== undefined && !trimmed(t.disabledReason, 1, 200)) e.push(`${at}.disabledReason: expected 1-200 characters`);
      if (t.visibility !== undefined && !["user", "agent"].includes(t.visibility)) e.push(`${at}.visibility: expected user or agent`);
      if (t.execution !== undefined) {
        if (!isObj(t.execution) || !["sync", "background"].includes(t.execution.mode)) e.push(`${at}.execution.mode: expected sync or background`);
        else if (t.execution.estimatedDurationMs !== undefined && !posInt(t.execution.estimatedDurationMs)) e.push(`${at}.execution.estimatedDurationMs: expected a positive integer`);
      }
      if (t.confirmation !== undefined) {
        if (!isObj(t.confirmation)) e.push(`${at}.confirmation: expected { schemaVersion, root }`);
        else {
          if (!posInt(t.confirmation.schemaVersion)) e.push(`${at}.confirmation.schemaVersion: expected a positive integer`);
          uiBlockErrors(t.confirmation.root, `${at}.confirmation.root`, e);
        }
      }
    });

  if (m.hooks !== undefined) {
    if (!isObj(m.hooks)) e.push("hooks: expected object");
    else {
      for (const k of Object.keys(m.hooks)) if (!["transcript", "dictation", "preToolUse", "postToolUse", "turnComplete"].includes(k)) e.push(`hooks.${k}: unknown hook`);
      if (m.hooks.transcript !== undefined) appsErrors(m.hooks.transcript, "hooks.transcript", false, e);
      if (m.hooks.dictation !== undefined) appsErrors(m.hooks.dictation, "hooks.dictation", true, e);
      if (m.hooks.turnComplete !== undefined) appsErrors(m.hooks.turnComplete, "hooks.turnComplete", false, e);
      for (const k of ["preToolUse", "postToolUse"]) {
        if (m.hooks[k] === undefined) continue;
        appsErrors(m.hooks[k], `hooks.${k}`, false, e);
        if (isObj(m.hooks[k]) && m.hooks[k].scope !== undefined && m.hooks[k].scope !== "own") e.push(`hooks.${k}.scope: "own" is the only value`);
      }
    }
  }

  if (m.asr !== undefined) {
    if (!isObj(m.asr) || !Array.isArray(m.asr.vocabulary)) e.push("asr.vocabulary: expected an array");
    else {
      if (m.asr.vocabulary.length > 50) e.push(`asr.vocabulary: at most 50 terms (has ${m.asr.vocabulary.length})`);
      m.asr.vocabulary.forEach((term, i) => {
        if (!trimmed(term, 1, 80)) e.push(`asr.vocabulary.${i}: expected 1-80 characters`);
        else if (!/^[^,\u0000-\u001f\u007f]+$/u.test(term.trim())) e.push(`asr.vocabulary.${i}: ASR terms must not contain commas or control characters`);
      });
    }
  }
  return e;
}

function crossFieldErrors(m) {
  const errors = intentErrors(m.intents, m.tools);
  const perms = Array.isArray(m.permissions) ? m.permissions : [];
  const hasBackground = perms.some((p) => p.kind === "background");
  for (const t of m.tools) {
    if (t.execution?.mode === "background" && !hasBackground) errors.push(`tools.${t.name}: declares background execution but the manifest is missing the "background" permission`);
  }
  if (m.hooks) {
    const transcriptPerm = perms.find((p) => p.kind === "transcript");
    const scope = transcriptPerm ? (transcriptPerm.scope ?? "agent") : "agent";
    const agentSide = ["transcript", "preToolUse", "postToolUse", "turnComplete"].filter((k) => m.hooks[k]);
    if (agentSide.length > 0 || m.hooks.dictation) {
      if (!transcriptPerm) errors.push('hooks: declaring hooks requires the "transcript" permission');
      else {
        if (agentSide.length > 0 && scope === "dictation") errors.push(`hooks.${agentSide[0]}: requires transcript permission scope "agent" or "all" (declared: "${scope}")`);
        if (m.hooks.dictation && scope === "agent") errors.push(`hooks.dictation: requires transcript permission scope "dictation" or "all" (declared: "${scope}")`);
      }
    }
  }
  for (const pref of m.preferences ?? []) {
    if (pref.type === "select" && (!pref.options || pref.options.length === 0)) errors.push(`preferences.${pref.name}: type "select" requires a non-empty options list`);
  }
  const seen = new Map();
  const setup = [...(m.auth?.kind === "apiKey" ? m.auth.fields.map((f) => [f.key, "auth.fields"]) : []), ...(m.preferences ?? []).map((p) => [p.name, "preferences"])];
  for (const [name, where] of setup) {
    const prior = seen.get(name);
    if (prior) errors.push(`${where}.${name}: duplicate setup field name (already declared in ${prior})`);
    else seen.set(name, where);
  }
  const usesCanvas = m.tools.some((t) => containsCanvas(t.confirmation?.root));
  if (usesCanvas) errors.push("confirmation: canvas blocks are not available in schemaVersion 1");
  if (usesCanvas && !perms.some((p) => p.kind === "network")) errors.push('permissions: a tool uses a canvas UI, which requires a "network" permission');
  const names = new Set();
  for (const t of m.tools) {
    if (names.has(t.name)) errors.push(`tools.${t.name}: duplicate tool name`);
    names.add(t.name);
    if (String(t.name).startsWith(HOOK_TOOL_PREFIX)) errors.push(`tools.${t.name}: ${HOOK_TOOL_PREFIX}* names are reserved for hooks and must not be declared as tools`);
    if (containsCustomAction(t.confirmation?.root)) errors.push(`tools.${t.name}: custom confirmation actions are not available yet`);
    if (t.confirmation) {
      errors.push(...widgetViewErrors(t.confirmation.root, `tools.${t.name}.confirmation`));
      const props = isObj(t.inputSchema.properties) ? t.inputSchema.properties : {};
      for (const name of bindingsIn(t.confirmation.root)) {
        if (!hasOwn(props, name)) errors.push(`tools.${t.name}.confirmation: binding {{${name}}} does not name a property of the tool's inputSchema`);
      }
    }
  }
  return errors;
}

/** Rules VoiceOS does not enforce by machine but reviews for, plus this project's own bar. */
function lintErrors(m) {
  const errors = [];
  const warnings = [];
  for (const k of Object.keys(m)) if (!TOP_LEVEL_KEYS.includes(k)) warnings.push(`${k}: unknown top-level field, VoiceOS ignores it`);
  for (const t of m.tools) {
    const at = `tools.${t.name}`;
    if (t.description.length < 60 || !/\bUse (?:when|before|after|for)\b/.test(t.description)) errors.push(`${at}.description: must say what the tool does and then "Use when ..." with phrasings people say`);
    const schema = t.inputSchema;
    if (schema.type !== "object") errors.push(`${at}.inputSchema.type: must be "object"`);
    if (!isObj(schema.properties)) errors.push(`${at}.inputSchema.properties: required (use {} for a tool with no arguments)`);
    else {
      for (const [key, prop] of Object.entries(schema.properties)) {
        if (!isObj(prop)) {
          errors.push(`${at}.inputSchema.properties.${key}: expected a schema object`);
          continue;
        }
        if (!["string", "number", "integer", "boolean"].includes(prop.type)) errors.push(`${at}.inputSchema.properties.${key}.type: expected string, number, integer or boolean`);
        if (!text(prop.description, 1000)) errors.push(`${at}.inputSchema.properties.${key}.description: describe every property`);
        if (prop.enum !== undefined && (!Array.isArray(prop.enum) || !prop.enum.length || !prop.enum.every(isStr) || prop.type !== "string")) errors.push(`${at}.inputSchema.properties.${key}.enum: expected a non-empty list of strings on a string property`);
      }
      for (const key of Array.isArray(schema.required) ? schema.required : []) {
        if (!hasOwn(schema.properties, key)) errors.push(`${at}.inputSchema.required: ${JSON.stringify(key)} is not a declared property`);
      }
    }
    if (t.confirmation) {
      const roles = collectBlocks(t.confirmation.root, (b) => b.type === "actions" || b.type === "button").flatMap((b) => (b.type === "button" ? [b.role] : Array.isArray(b.items) ? b.items.map((it) => (isObj(it) ? it.role : undefined)) : []));
      const widget = collectBlocks(t.confirmation.root, (b) => b.type === "widget").length > 0;
      if (!widget && (roles.filter((r) => r === "confirm").length !== 1 || roles.filter((r) => r === "cancel").length !== 1)) errors.push(`${at}.confirmation: needs exactly one confirm and one cancel action`);
    }
  }
  if (m.hooks && Object.keys(m.hooks).length > 0 && !/\b(?:listen|hear)/i.test(m.summary)) {
    errors.push("summary: an app that declares hooks hears the user, so its summary must say that it listens");
  }
  if (m.hooks?.dictation && Array.isArray(m.hooks.dictation.apps)) {
    const lower = m.hooks.dictation.apps.map((a) => String(a).toLowerCase());
    if (new Set(lower).size !== lower.length) warnings.push("hooks.dictation.apps: duplicate app ids (compared lower-cased)");
  }
  for (const intent of Array.isArray(m.intents) ? m.intents : []) {
    if (!isObj(intent)) continue;
    for (const [lang, list] of Object.entries(isObj(intent.utterances) ? intent.utterances : {})) {
      if (!Array.isArray(list)) continue;
      if (list.length < 3 || list.length > 8) warnings.push(`intents.${intent.name}.utterances.${lang}: ${list.length} examples; 3-8 natural variants work best`);
      const lower = list.map((s) => String(s).toLowerCase());
      if (new Set(lower).size !== lower.length) errors.push(`intents.${intent.name}.utterances.${lang}: duplicate examples`);
    }
  }
  if (isObj(m.asr) && Array.isArray(m.asr.vocabulary)) {
    const lower = m.asr.vocabulary.map((s) => String(s).trim().toLowerCase());
    if (new Set(lower).size !== lower.length) errors.push("asr.vocabulary: duplicate terms waste the 10-term host budget");
  }
  return { errors, warnings };
}

/**
 * Validate a manifest object. `ok` is true only when it passes the shape
 * rules, the cross-field rules and the review rules.
 */
export function validateManifest(manifest) {
  const shape = shapeErrors(manifest);
  if (shape.length) return { ok: false, errors: shape, warnings: [] };
  const cross = crossFieldErrors(manifest);
  const lint = lintErrors(manifest);
  const errors = [...cross, ...lint.errors];
  return { ok: errors.length === 0, errors, warnings: lint.warnings };
}

/** Validate the preview fixture file against the manifest it sits beside. */
export function validatePreview(preview, manifest) {
  const errors = [];
  if (!isObj(preview)) return ["preview: expected a JSON object"];
  if (preview.schemaVersion !== 1) errors.push("preview.schemaVersion: must be 1");
  if (!isObj(preview.tools)) return [...errors, "preview.tools: expected an object keyed by tool name"];
  const tools = Array.isArray(manifest?.tools) ? manifest.tools : [];
  for (const t of tools) {
    const fx = preview.tools[t.name];
    if (!isObj(fx)) {
      errors.push(`preview.tools.${t.name}: every tool needs sample args`);
      continue;
    }
    for (const e of checkArgs(t.inputSchema, fx.args)) errors.push(`preview.tools.${t.name}.args.${e}`);
    if (!Number.isInteger(fx.expectedGlanceBlocks) || fx.expectedGlanceBlocks < 1 || fx.expectedGlanceBlocks > GLANCE_MAX_BLOCKS) errors.push(`preview.tools.${t.name}.expectedGlanceBlocks: expected 1-${GLANCE_MAX_BLOCKS}`);
  }
  for (const name of Object.keys(preview.tools)) if (!tools.some((t) => t.name === name)) errors.push(`preview.tools.${name}: not a tool in the manifest`);
  return errors;
}

// ------------------------------------------------------------------ command line

const HERE = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_MANIFEST = join(HERE, "integration", "voiceos.integration.json");

/** Validate the manifest file at `path` and the files beside it. Returns { ok, lines }. */
export function validateFolder(path = DEFAULT_MANIFEST) {
  const lines = [];
  let ok = true;
  const failWith = (label, list) => {
    ok = false;
    lines.push(`FAIL ${label}`);
    for (const e of list) lines.push(`     ${e}`);
  };
  const file = resolve(path);
  if (!existsSync(file)) return { ok: false, lines: [`FAIL manifest: ${file} does not exist. Run "node voiceos/build.mjs" first.`] };
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    return { ok: false, lines: [`FAIL manifest: ${file} is not valid JSON (${err.message})`] };
  }
  const result = validateManifest(manifest);
  if (!result.ok) failWith(`manifest ${file}`, result.errors);
  else {
    const hooks = Object.keys(manifest.hooks ?? {});
    lines.push(`PASS manifest: ${manifest.id} v${manifest.version}, ${manifest.tools.length} tools, ${(manifest.intents ?? []).length} intents, hooks [${hooks.join(", ")}], ${(manifest.asr?.vocabulary ?? []).length} speech terms, summary ${manifest.summary.length}/140`);
  }
  for (const w of result.warnings) lines.push(`WARN ${w}`);

  const folder = dirname(file);
  const previewFile = join(folder, "voiceos.integration.preview.json");
  if (!existsSync(previewFile)) failWith("preview", [`${previewFile} is missing`]);
  else {
    try {
      const errors = validatePreview(JSON.parse(readFileSync(previewFile, "utf8")), manifest);
      if (errors.length) failWith("preview", errors);
      else lines.push("PASS preview: sample args for every tool match its input schema");
    } catch (err) {
      failWith("preview", [`not valid JSON (${err.message})`]);
    }
  }
  if (isObj(manifest) && isStr(manifest.icon)) {
    if (existsSync(join(folder, manifest.icon))) lines.push(`PASS icon: ${manifest.icon}`);
    else failWith("icon", [`${join(folder, manifest.icon)} is missing`]);
  }
  if (isObj(manifest?.runtime) && manifest.runtime.kind === "local-mcp") {
    const entry = (manifest.runtime.args ?? []).find((a) => /\.(?:ts|js|mjs)$/.test(a));
    if (entry && !existsSync(join(folder, entry))) failWith("runtime", [`${join(folder, entry)} is missing`]);
    else if (entry) lines.push(`PASS runtime: ${manifest.runtime.command} ${manifest.runtime.args.join(" ")}`);
  } else if (isObj(manifest?.runtime) && manifest.runtime.kind === "remote-mcp" && isUrl(manifest.runtime.url)) {
    lines.push(`PASS runtime: remote-mcp ${manifest.runtime.url}`);
  }
  return { ok, lines };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { ok, lines } = validateFolder(process.argv[2] ?? DEFAULT_MANIFEST);
  for (const line of lines) console.log(line);
  console.log(ok ? "validate: PASS" : "validate: FAIL");
  process.exit(ok ? 0 : 1);
}
