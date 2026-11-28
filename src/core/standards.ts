// Reference data: metric screw holes, material densities, build-system kits.

import type { HoleFit } from "./types";

interface MetricRow {
  /** Normal clearance (ISO 273 medium). */
  clearance: number;
  /** Close fit (ISO 273 fine). */
  close: number;
  /** Tap drill for coarse thread. */
  tap: number;
  /** Counterbore for a socket head cap screw: diameter, depth. */
  cbore: [number, number];
  /**
   * Countersink diameter at the surface for a 90 degree flat-head screw.
   * M3 and up: DIN 74 form F, for socket flat-head screws (ISO 10642).
   * M2 and M2.5: ISO 15065, since ISO 10642 starts at M3.
   */
  csink: number;
}

export const METRIC: Record<string, MetricRow> = {
  M2: { clearance: 2.4, close: 2.2, tap: 1.6, cbore: [4.4, 2.2], csink: 4.4 },
  "M2.5": { clearance: 2.9, close: 2.7, tap: 2.05, cbore: [5.4, 2.7], csink: 5.5 },
  M3: { clearance: 3.4, close: 3.2, tap: 2.5, cbore: [6.5, 3.3], csink: 6.94 },
  M4: { clearance: 4.5, close: 4.3, tap: 3.3, cbore: [8, 4.4], csink: 9.18 },
  M5: { clearance: 5.5, close: 5.3, tap: 4.2, cbore: [10, 5.4], csink: 11.47 },
  M6: { clearance: 6.6, close: 6.4, tap: 5, cbore: [11, 6.5], csink: 13.71 },
  M8: { clearance: 9, close: 8.4, tap: 6.8, cbore: [15, 8.6], csink: 18.25 },
  M10: { clearance: 11, close: 10.5, tap: 8.5, cbore: [18, 10.8], csink: 22.73 },
  M12: { clearance: 13.5, close: 13, tap: 10.2, cbore: [20, 13], csink: 27.21 },
};

export function metricSpec(raw: string): string | null {
  const m = /^m\s*(\d+(?:\.\d+)?)$/i.exec(raw.trim());
  if (!m) return null;
  const key = `M${m[1]}`;
  return METRIC[key] ? key : null;
}

export function holeDiameter(spec: string, fit: HoleFit = "clearance"): number | null {
  const row = METRIC[spec];
  return row ? row[fit] : null;
}

/**
 * The next metric size up (dir 1) or down (dir -1) from a hole: from its own
 * screw size when it has one, else from its diameter against the table at
 * the same fit. Null when there is no size that way.
 */
export function nextMetric(hole: { dia: number; spec?: string; fit?: HoleFit }, dir: 1 | -1): string | null {
  const keys = Object.keys(METRIC);
  if (hole.spec && METRIC[hole.spec]) return keys[keys.indexOf(hole.spec) + dir] ?? null;
  const fit = hole.fit ?? "clearance";
  const sized = keys.map((k) => ({ k, d: METRIC[k][fit] }));
  if (dir > 0) return sized.find((s) => s.d > hole.dia + 0.05)?.k ?? null;
  return [...sized].reverse().find((s) => s.d < hole.dia - 0.05)?.k ?? null;
}

export function counterbore(spec: string): { dia: number; depth: number } | null {
  const row = METRIC[spec];
  return row ? { dia: row.cbore[0], depth: row.cbore[1] } : null;
}

/** The 90 degree countersink for a flat-head screw of this size. */
export function countersink(spec: string): { dia: number; angle: number } | null {
  const row = METRIC[spec];
  return row ? { dia: row.csink, angle: 90 } : null;
}

export interface Material {
  key: string;
  name: string;
  /** g/cm^3 */
  density: number;
  /** Stress it takes before it stays bent or snaps, MPa. Printed plastics: across the layers, the weak way. */
  strength: number;
  /** Stiffness (Young's modulus), MPa. */
  modulus: number;
  aliases: string[];
}

export const MATERIALS: Material[] = [
  { key: "aluminium", name: "Aluminium 6061", density: 2.7, strength: 240, modulus: 69000, aliases: ["aluminium", "aluminum", "6061", "alu", "ali"] },
  { key: "steel", name: "Mild steel", density: 7.85, strength: 250, modulus: 200000, aliases: ["steel", "mild steel"] },
  { key: "stainless", name: "Stainless 304", density: 8.0, strength: 215, modulus: 193000, aliases: ["stainless", "stainless steel", "304"] },
  { key: "brass", name: "Brass", density: 8.5, strength: 200, modulus: 100000, aliases: ["brass"] },
  { key: "titanium", name: "Titanium Gr5", density: 4.43, strength: 880, modulus: 114000, aliases: ["titanium"] },
  { key: "pla", name: "PLA", density: 1.24, strength: 35, modulus: 3000, aliases: ["pla", "p l a", "plastic", "printed plastic"] },
  { key: "petg", name: "PETG", density: 1.27, strength: 32, modulus: 2000, aliases: ["petg", "p e t g"] },
  { key: "abs", name: "ABS", density: 1.04, strength: 28, modulus: 2100, aliases: ["abs", "a b s"] },
  { key: "nylon", name: "Nylon", density: 1.14, strength: 45, modulus: 1700, aliases: ["nylon"] },
  { key: "polycarbonate", name: "Polycarbonate", density: 1.2, strength: 60, modulus: 2300, aliases: ["polycarbonate", "polycarb", "lexan"] },
  { key: "acrylic", name: "Acrylic", density: 1.18, strength: 65, modulus: 3000, aliases: ["acrylic", "plexiglass", "perspex"] },
  { key: "delrin", name: "Delrin (acetal)", density: 1.41, strength: 65, modulus: 2900, aliases: ["delrin", "acetal"] },
  { key: "carbon", name: "Carbon fibre plate", density: 1.55, strength: 500, modulus: 60000, aliases: ["carbon fibre", "carbon fiber", "carbon"] },
  { key: "plywood", name: "Birch plywood", density: 0.68, strength: 40, modulus: 9000, aliases: ["plywood", "wood", "birch"] },
];

export function findMaterial(text: string | undefined): Material | null {
  if (!text) return null;
  const t = text.toLowerCase();
  let best: Material | null = null;
  let bestLen = 0;
  for (const m of MATERIALS) {
    for (const a of m.aliases) {
      if (new RegExp(`\\b${a}\\b`).test(t) && a.length > bestLen) {
        best = m;
        bestLen = a.length;
      }
    }
  }
  return best;
}

export interface Kit {
  key: string;
  name: string;
  pitch: number;
  dia: number;
  spec: string;
  aliases: string[];
}

/** Hole grids of common robotics build systems. */
export const KITS: Kit[] = [
  { key: "gobilda", name: "goBILDA", pitch: 8, dia: 4.2, spec: "M4", aliases: ["gobilda", "go bilda", "go builda", "gobuilda", "go build a"] },
  { key: "rev", name: "REV", pitch: 8, dia: 3.4, spec: "M3", aliases: ["rev", "rev robotics"] },
  { key: "tetrix", name: "TETRIX", pitch: 16, dia: 4.2, spec: "M4", aliases: ["tetrix", "tetris"] },
  { key: "m3grid", name: "M3 grid", pitch: 10, dia: 3.4, spec: "M3", aliases: ["m3 grid"] },
];

export function findKit(text: string | undefined): Kit | null {
  if (!text) return null;
  const t = text.toLowerCase();
  for (const k of KITS) if (k.key === t || k.aliases.some((a) => new RegExp(`\\b${a}\\b`).test(t))) return k;
  return null;
}

export interface MotorMount {
  key: string;
  name: string;
  /** Bolt square side. */
  square: number;
  spec: string;
  boltDia: number;
  bore: number;
}

export const MOTOR_MOUNTS: Record<string, MotorMount> = {
  nema17: { key: "nema17", name: "NEMA 17", square: 31, spec: "M3", boltDia: 3.4, bore: 22.5 },
  nema23: { key: "nema23", name: "NEMA 23", square: 47.14, spec: "M5", boltDia: 5.5, bore: 38.6 },
};
