// Named parameters: every number of every step, under a name a person or an
// agent can say ("angle", "hole1_diameter"). They are read off the steps, not
// stored beside them, so they can never disagree with the part; setting one
// runs the same resize or edit command a spoken sentence would.

import type { BaseDim, Command, Feature } from "./types";

export interface ParamView {
  /** "thickness", "hole1_diameter": lower case, underscores. */
  name: string;
  /** "Thickness", "Hole 1 diameter". */
  label: string;
  value: number;
  unit: "mm" | "deg" | "count";
  /** 1-based step it belongs to. */
  step: number;
  /** Slider range and grain. */
  min: number;
  max: number;
  grain: number;
  /** A script step's own name for this number, as its code spells it. */
  scriptParam?: string;
}

type Range = [min: number, max: number, grain: number];
const RANGE: Record<string, Range> = {
  length: [10, 300, 1], width: [5, 300, 1], height: [5, 300, 1], diameter: [1, 300, 0.5], thickness: [0.5, 20, 0.5],
  angle: [30, 90, 1], lip: [0, 40, 1], gap: [4, 40, 1], inset: [2, 60, 0.5], depth: [0.2, 50, 0.1], radius: [0.2, 30, 0.1],
  distance: [0.2, 30, 0.1], spacing: [2, 200, 0.5], columns: [1, 20, 1], rows: [1, 20, 1], count: [2, 36, 1], pitch: [4, 40, 1],
};
const HOLE_DIA: Range = [1, 30, 0.1];

interface Raw {
  param: string;
  value: number;
  unit?: ParamView["unit"];
  range?: Range;
  scriptParam?: string;
}

function own(f: Feature): Raw[] {
  switch (f.kind) {
    case "plate":
      return [{ param: "length", value: f.w }, { param: "width", value: f.d }, { param: "thickness", value: f.t }];
    case "lbracket":
      return [{ param: "length", value: f.a }, { param: "height", value: f.b }, { param: "width", value: f.w }, { param: "thickness", value: f.t }];
    case "disc":
      return [{ param: "diameter", value: f.dia }, { param: "thickness", value: f.t }];
    case "stand":
      return [
        { param: "length", value: f.base }, { param: "width", value: f.w }, { param: "height", value: f.h }, { param: "angle", value: f.ang, unit: "deg" },
        { param: "thickness", value: f.t }, { param: "lip", value: f.lip }, { param: "gap", value: f.gap },
      ];
    case "extrude":
      return [f.dist >= 0 ? { param: "distance", value: f.dist, range: [0.5, 200, 0.5] } : { param: "depth", value: -f.dist }];
    case "hole":
      return [
        { param: "diameter", value: f.dia, range: HOLE_DIA },
        ...(f.layout?.type === "corners" ? [{ param: "inset", value: f.layout.inset }] : []),
        ...(f.depth !== undefined ? [{ param: "depth", value: f.depth }] : []),
      ];
    case "slot":
      return [{ param: "length", value: f.len, range: [2, 200, 0.5] }, { param: "width", value: f.wid, range: [0.5, 60, 0.1] }, ...(f.depth !== undefined ? [{ param: "depth", value: f.depth }] : [])];
    case "pocket":
      return [
        { param: "width", value: f.w, range: [1, 200, 0.5] }, { param: "height", value: f.h, range: [1, 200, 0.5] },
        ...(f.depth !== undefined ? [{ param: "depth", value: f.depth }] : []), { param: "radius", value: f.r, range: [0, 30, 0.1] },
      ];
    case "pattern":
      return [{ param: "columns", value: f.nx, unit: "count" }, { param: "rows", value: f.ny, unit: "count" }, ...(f.dx === f.dy || f.ny === 1 ? [{ param: "spacing", value: f.dx }] : [])];
    case "cpattern":
      return [{ param: "count", value: f.n, unit: "count" }];
    case "fillet":
      return [{ param: "radius", value: f.r }];
    case "chamfer":
      return [{ param: "distance", value: f.d }];
    case "grid":
      return [{ param: "pitch", value: f.pitch }];
    case "rotate":
      return [{ param: "angle", value: f.ang, unit: "deg", range: [-180, 180, 1] }];
    case "script":
      // A script's numbers keep their own names; the edit needs the name as written.
      return Object.entries(f.params).map(([k, v]) => ({ param: k.toLowerCase().replace(/[^a-z0-9]+/g, "_"), value: v, scriptParam: k }));
  }
}

const WORD: Partial<Record<Feature["kind"], string>> = { cpattern: "ring", extrude: "extrude", grid: "grid" };

/** Every editable number on the part, in step order. */
export function listParams(features: readonly Feature[]): ParamView[] {
  const out: ParamView[] = [];
  const seen = new Map<string, number>();
  features.forEach((f, i) => {
    const word = WORD[f.kind] ?? f.kind;
    const k = (seen.get(word) ?? 0) + 1;
    seen.set(word, k);
    for (const raw of own(f)) {
      const [min, max, grain] = raw.range ?? RANGE[raw.param] ?? [0, 300, 0.5];
      const base = i === 0;
      out.push({
        name: base ? raw.param : `${word}${k}_${raw.param}`,
        label: base ? raw.param.charAt(0).toUpperCase() + raw.param.slice(1) : `${word.charAt(0).toUpperCase()}${word.slice(1)} ${k} ${raw.param}`,
        value: raw.value,
        unit: raw.unit ?? "mm",
        step: i + 1,
        min: Math.min(min, raw.value),
        max: Math.max(max, raw.value),
        grain,
        ...(raw.scriptParam ? { scriptParam: raw.scriptParam } : {}),
      });
    }
  });
  return out;
}

const flat = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "");
const ALIAS: Record<string, string> = {
  depth: "length", base: "length", basedepth: "length", baselength: "length", long: "length", tall: "height", high: "height",
  wide: "width", thick: "thickness", wall: "thickness", wallthickness: "thickness", lean: "angle", tilt: "angle", slope: "angle",
  lipheight: "lip", slot: "gap", opening: "gap", dia: "diameter", size: "diameter",
};

/**
 * The parameter a spoken or typed name means: its exact name, then the name
 * without its number when there is only one of that kind ("hole diameter"),
 * then everyday words for the base sizes ("lean", "wall").
 */
export function findParam(features: readonly Feature[], name: string): ParamView | null {
  const all = listParams(features);
  const want = flat(name);
  if (!want) return null;
  const exact = all.find((p) => flat(p.name) === want || flat(p.label) === want);
  if (exact) return exact;
  const loose = all.filter((p) => flat(p.name.replace(/\d+_/, "_")) === want);
  if (loose.length === 1) return loose[0];
  const alias = ALIAS[want];
  if (alias) {
    const hit = all.find((p) => p.step === 1 && p.name === alias);
    if (hit) return hit;
  }
  // "hole diameter" with several holes: the newest one, as "that hole" would mean.
  return loose.length ? loose[loose.length - 1] : null;
}

/** The command that sets a parameter: a resize for the base, an edit for any later step. */
export function paramCommand(p: ParamView, value: number): Command {
  if (p.step === 1) return { type: "resize", dim: p.name as BaseDim, value };
  return { type: "edit", target: { by: "step", step: p.step }, param: p.name.replace(/^[a-z]+\d+_/, ""), value, ...(p.scriptParam ? { scriptParam: p.scriptParam } : {}) };
}
