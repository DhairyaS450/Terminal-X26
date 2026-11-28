// Plain-word descriptions of steps, for the feature list and for speech.

import { num } from "./numbers";
import { MATERIALS } from "./standards";
import type { EdgeSel, Feature, HoleFeature, StepStatus } from "./types";

export const mm = (n: number) => num(n, 2);

/** A stand this wide or wider is for a tablet; narrower, a phone. */
export const TABLET_WIDTH = 140;

export function edgeSelLabel(sel: EdgeSel, count?: number): string {
  if (sel.mode === "class") {
    const label = { all: "all edges", vertical: "corners", top: "top edges", bottom: "bottom edges", holes: "hole edges", outline: "outer edges" }[sel.cls];
    return count ? `${label} (${count})` : label;
  }
  const n = count ?? sel.refs.length;
  return `${n} edge${n === 1 ? "" : "s"}`;
}

export function holeLabel(f: HoleFeature): string {
  const size = f.spec ? `${f.spec} ${f.fit === "tap" ? "tapped" : f.fit === "close" ? "close-fit" : "clearance"}` : `Ø${mm(f.dia)}`;
  return `${f.cbore ? "Counterbored " : f.csink ? "Countersunk " : ""}${size}`;
}

export interface StepText {
  /** Short name of the operation. */
  title: string;
  /** The numbers. */
  detail: string;
  icon: string;
}

export function describeFeature(f: Feature, status?: StepStatus): StepText {
  switch (f.kind) {
    case "plate":
      return { title: "Plate", detail: `${mm(f.w)} × ${mm(f.d)} × ${mm(f.t)}`, icon: "plate" };
    case "lbracket":
      return { title: "L-bracket", detail: `${mm(f.a)} × ${mm(f.b)}, ${mm(f.w)} wide, ${mm(f.t)} thick`, icon: "bracket" };
    case "disc":
      return { title: "Disc", detail: `Ø${mm(f.dia)} × ${mm(f.t)}`, icon: "disc" };
    case "stand":
      return { title: f.w >= TABLET_WIDTH ? "Tablet stand" : "Phone stand", detail: `${mm(f.base)} deep, ${mm(f.w)} wide, ${mm(f.h)} tall at ${mm(f.ang)}°, ${mm(f.t)} thick`, icon: "bracket" };
    case "extrude":
      return f.dist >= 0
        ? { title: "Extrude", detail: `${mm(f.dist)} out from the face`, icon: "extrude" }
        : { title: "Cut", detail: `${mm(-f.dist)} deep`, icon: "cut" };
    case "hole": {
      const count = status?.count ?? (f.layout?.type === "corners" ? 4 : f.layout?.type === "circle" ? f.layout.n : (f.at?.length ?? 1));
      const where =
        f.layout?.type === "corners" ? `corners, ${mm(f.layout.inset)} in`
        : f.layout?.type === "center" ? "centre"
        : f.layout?.type === "circle" ? `on a Ø${mm(f.layout.dia)} circle`
        : f.tag;
      const bits = [`Ø${mm(f.dia)}`, f.depth !== undefined ? `${mm(f.depth)} deep` : "through", where].filter(Boolean);
      return { title: `${holeLabel(f)} hole${count > 1 ? ` × ${count}` : ""}`, detail: bits.join(" · "), icon: "hole" };
    }
    case "slot":
      return { title: "Slot", detail: `${mm(f.len)} × ${mm(f.wid)}${f.ang ? ` at ${mm(f.ang)}°` : ""}${f.depth !== undefined ? ` · ${mm(f.depth)} deep` : ""}`, icon: "slot" };
    case "pocket":
      return { title: f.depth === undefined ? "Cutout" : "Pocket", detail: `${mm(f.w)} × ${mm(f.h)}${f.depth !== undefined ? ` · ${mm(f.depth)} deep` : ""}${f.r ? ` · R${mm(f.r)}` : ""}`, icon: "pocket" };
    case "pattern":
      return { title: `Pattern ${f.nx} × ${f.ny}`, detail: f.dx === f.dy || f.ny === 1 ? `${mm(f.dx)} spacing` : f.nx === 1 ? `${mm(f.dy)} spacing` : `${mm(f.dx)} × ${mm(f.dy)} spacing`, icon: "pattern" };
    case "cpattern":
      return { title: `Circular pattern × ${f.n}`, detail: "around the centre", icon: "pattern" };
    case "fillet":
      return { title: `Fillet R${mm(f.r)}`, detail: edgeSelLabel(f.sel, status?.count), icon: "fillet" };
    case "chamfer":
      return { title: `Chamfer ${mm(f.d)}`, detail: edgeSelLabel(f.sel, status?.count), icon: "chamfer" };
    case "grid":
      return { title: `${f.kit} hole grid`, detail: `${mm(f.pitch)} pitch · Ø${mm(f.dia)}${status?.count ? ` · ${status.count} holes` : ""}`, icon: "grid" };
    case "script": {
      const bits = Object.entries(f.params).map(([k, v]) => `${k} ${mm(v)}`);
      if (f.offset) bits.push(`moved ${f.offset.map((v) => mm(v)).join(", ")}`);
      if (f.turns?.length) bits.push(`turned ${f.turns.map((t) => `${mm(t.ang)}° ${t.axis.toUpperCase()}`).join(", ")}`);
      const copies = status?.count;
      if (copies && copies > 1) bits.push(`× ${copies}`);
      const title = f.mode === "add" ? `Object: ${f.name}` : f.mode === "cut" ? `Cut: ${f.name}` : `Script: ${f.name}`;
      return { title, detail: bits.length ? bits.join(" · ") : "code", icon: f.mode === "cut" ? "cut" : "extrude" };
    }
    case "rotate":
      return { title: `Rotate ${mm(Math.abs(f.ang))}°`, detail: `about ${f.axis.toUpperCase()}, ${f.ang > 0 ? "counterclockwise" : "clockwise"}`, icon: "redo" };
  }
}

export function partName(features: Feature[]): string {
  const b = features[0];
  if (!b) return "part";
  if (b.kind === "plate") return `plate-${mm(b.w)}x${mm(b.d)}x${mm(b.t)}`;
  if (b.kind === "lbracket") return `l-bracket-${mm(b.a)}x${mm(b.b)}x${mm(b.w)}`;
  if (b.kind === "disc") return `disc-${mm(b.dia)}x${mm(b.t)}`;
  if (b.kind === "stand") return `${b.w >= TABLET_WIDTH ? "tablet" : "phone"}-stand-${mm(b.base)}x${mm(b.w)}x${mm(b.h)}`;
  return "part";
}

/** A part in plain spoken words, for the parts shelf: "plate, 96 by 64, 3 thick". */
export function partWords(features: Feature[]): string {
  const b = features[0];
  if (!b) return "empty part";
  if (b.kind === "plate") return `plate, ${mm(b.w)} by ${mm(b.d)}, ${mm(b.t)} thick`;
  if (b.kind === "lbracket") return `L-bracket, ${mm(b.a)} by ${mm(b.b)}, ${mm(b.w)} wide, ${mm(b.t)} thick`;
  if (b.kind === "disc") return `disc, ${mm(b.dia)} across, ${mm(b.t)} thick`;
  if (b.kind === "stand") return `${b.w >= TABLET_WIDTH ? "tablet" : "phone"} stand, ${mm(b.base)} deep, ${mm(b.w)} wide, leaning at ${mm(b.ang)} degrees`;
  return "part";
}

export function massText(grams: number): string {
  if (grams >= 1000) return `${num(grams / 1000, 2)} kg`;
  if (grams >= 100) return `${num(grams, 0)} g`;
  return `${num(grams, 1)} g`;
}

export function materialName(key: string): string {
  return MATERIALS.find((m) => m.key === key)?.name ?? key;
}

/** Clamp a string to a card field's length cap. */
export function cap(s: string, max: number): string {
  const t = s.trim();
  return t.length <= max ? t : `${t.slice(0, max - 1).trimEnd()}…`;
}
