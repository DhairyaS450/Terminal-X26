// The desk stand: its side profile, and the physics of a device leaning on it.
// Pure numbers, shared by the kernel (which builds the solid) and the design
// checks (which ask whether it tips or wobbles).

import { TABLET_WIDTH } from "./describe";
import type { StandFeature } from "./types";

export type StandSizes = Omit<StandFeature, "id" | "kind">;

export const STAND_DEFAULTS: Record<"phone" | "tablet", StandSizes> = {
  phone: { w: 76, base: 120, h: 110, ang: 65, lip: 12, gap: 14, t: 4 },
  tablet: { w: 190, base: 170, h: 170, ang: 65, lip: 16, gap: 14, t: 5 },
};

/** What leans on the stand. A phone or a tablet, by how wide the stand is. */
export interface Device {
  name: "phone" | "tablet";
  grams: number;
  /** Length up the rest, and thickness, in mm. */
  len: number;
  thick: number;
}

export function deviceFor(f: Pick<StandFeature, "w">): Device {
  return f.w >= TABLET_WIDTH ? { name: "tablet", grams: 480, len: 250, thick: 7 } : { name: "phone", grams: 200, len: 150, thick: 8 };
}

const rad = (deg: number) => (deg * Math.PI) / 180;

/** Where the front face of the rest meets the top of the base, along X from the front edge. */
const restFoot = (f: StandSizes) => f.t + f.gap;
/** How much base the rest stands on. */
const restFootprint = (f: StandSizes) => f.t / Math.sin(rad(f.ang));

/** The least base depth that still carries the rest. */
export function minBase(f: StandSizes): number {
  return Math.ceil((restFoot(f) + restFootprint(f)) * 2) / 2;
}

/** Why these sizes make no stand, in words for the person; null when they do. */
export function standProblem(f: StandSizes): string | null {
  if (!(f.ang >= 30 && f.ang <= 90)) return "The rest leans between 30 and 90 degrees. 90 is upright.";
  if (!(f.t > 0 && f.w > 0 && f.h > 0 && f.base > 0 && f.lip >= 0 && f.gap > 0)) return "Every size of the stand has to be more than zero.";
  if (f.h < f.t * 2) return "The back rest is shorter than it is thick. Make it taller.";
  if (f.base < minBase(f) - 1e-6) return `The base is too short to carry the back rest. Make it at least ${minBase(f)} deep.`;
  return null;
}

/**
 * The side profile as [x, z] points, once round. X runs back from the front
 * edge of the base, Z up from the desk.
 */
export function standProfile(f: StandSizes): [number, number][] {
  const a = rad(f.ang);
  const dx = Math.cos(a);
  const dz = Math.sin(a);
  const xb = restFoot(f);
  const xr = xb + restFootprint(f);
  const pts: [number, number][] = [
    [0, 0],
    [f.base, 0],
    [f.base, f.t],
    [xr, f.t],
    [xr + f.h * dx, f.t + f.h * dz],
    [xb + f.h * dx, f.t + f.h * dz],
    [xb, f.t],
  ];
  if (f.lip > 0) pts.push([f.t, f.t], [f.t, f.t + f.lip], [0, f.t + f.lip]);
  else pts.push([0, f.t]);
  return pts;
}

/** Area and centroid of a closed polygon. */
function centroid(pts: [number, number][]): { area: number; x: number; z: number } {
  let a = 0;
  let cx = 0;
  let cz = 0;
  for (let i = 0; i < pts.length; i++) {
    const [x0, z0] = pts[i];
    const [x1, z1] = pts[(i + 1) % pts.length];
    const k = x0 * z1 - x1 * z0;
    a += k;
    cx += (x0 + x1) * k;
    cz += (z0 + z1) * k;
  }
  a /= 2;
  return { area: Math.abs(a), x: cx / (6 * a), z: cz / (6 * a) };
}

/** The push of a firm tap on a screen, in newtons. A light touch is about half of this. */
export const TAP_N = 1.5;
/** How far the top of the rest may spring back under that tap before it feels like it wobbles, mm. */
export const FLEX_MM = 2.5;

export interface StandPhysics {
  device: Device;
  /** Mass of the stand alone, grams. */
  grams: number;
  /** Centre of mass of stand and device together, in profile coordinates. */
  com: [number, number];
  /** Distance from that centre of mass to the back edge of the base: under zero it falls over by itself. */
  margin: number;
  /** The tap at the top of the device that tips it over backward, newtons. Infinity when no tap can. */
  tipForce: number;
  /** Where that tap lands, profile coordinates. */
  tapAt: [number, number];
  /** How far the top of the rest springs back under a firm tap, mm. */
  flex: number;
}

/**
 * The stand with a device on it. `density` in g/cm^3, `modulus` in MPa.
 * The device leans flat against the rest with its lower edge on the base.
 */
export function standPhysics(f: StandSizes, density: number, modulus: number): StandPhysics {
  const a = rad(f.ang);
  const dx = Math.cos(a);
  const dz = Math.sin(a);
  const device = deviceFor(f);
  const body = centroid(standProfile(f));
  const grams = (body.area * f.w * density) / 1000;
  const xb = restFoot(f);
  // The device's own centre: half way up it, half its thickness in front of the rest.
  const dev: [number, number] = [xb + (device.len / 2) * dx - (device.thick / 2) * dz, f.t + (device.len / 2) * dz + (device.thick / 2) * dx];
  const total = grams + device.grams;
  const com: [number, number] = [(body.x * grams + dev[0] * device.grams) / total, (body.z * grams + dev[1] * device.grams) / total];
  const margin = f.base - com[0];
  // A tap lands square on the screen at the top of the device and turns the stand about the back edge of its base.
  const tapAt: [number, number] = [xb + device.len * dx, f.t + device.len * dz];
  const arm = tapAt[1] * dz + (tapAt[0] - f.base) * dx;
  const weight = (total / 1000) * 9.81;
  const tipForce = margin <= 0 ? 0 : arm > 1e-6 ? (weight * margin) / arm : Infinity;
  // The rest as a beam fixed at its foot, pushed at the top: F L^3 / (3 E I).
  const inertia = (f.w * f.t ** 3) / 12;
  const flex = (TAP_N * f.h ** 3) / (3 * modulus * inertia);
  return { device, grams, com, margin, tipForce, tapAt, flex };
}

/** The shortest base, in 5 mm steps, that survives a firm tap with a little to spare. */
export function steadyBase(f: StandSizes, density: number, modulus: number): number | null {
  for (let base = Math.max(minBase(f), Math.ceil(f.base / 5) * 5); base <= 400; base += 5) {
    if (standPhysics({ ...f, base }, density, modulus).tipForce >= TAP_N * 1.1) return base;
  }
  return null;
}

/** The thinnest wall, in half millimetres, that keeps the rest from wobbling. */
export function stiffThickness(f: StandSizes, density: number, modulus: number): number | null {
  for (let t = Math.ceil(f.t * 2) / 2; t <= 12; t += 0.5) {
    if (standPhysics({ ...f, t }, density, modulus).flex <= FLEX_MM * 0.9) return t;
  }
  return null;
}
