// Overall length, width and height as thin dimension lines. Each one is placed
// on whichever side of the part faces the camera, and flips out of the ground
// plane when that plane is seen edge-on, so the numbers stay readable from
// any angle.

import type { PerspectiveCamera } from "three";
import type { Vec3 } from "../../core/types";
import { num as fmt } from "../../core/numbers";
import { FatLines } from "./fatlines";
import type { Overlay, Project, Projected } from "./overlay";
import { HEX } from "./theme";

const OFFSET_PX = 30;
const GAP_PX = 6;
const OVERSHOOT_PX = 7;
const TICK_PX = 4;
const MIN_SCREEN_PX = 8;
/** A dimension pointing this directly at the eye is only a dot; leave it out. */
const END_ON = 0.92;

export class Dimensions {
  readonly lines = new FatLines({ color: HEX.muted, width: 1, opacity: 0.95, depthTest: false, renderOrder: 20 }, 16);
  private readonly a: Projected = { x: 0, y: 0, visible: false };
  private readonly b: Projected = { x: 0, y: 0, visible: false };
  private readonly c: Projected = { x: 0, y: 0, visible: false };
  private readonly pm: Vec3 = [0, 0, 0];
  private readonly p0: Vec3 = [0, 0, 0];
  private readonly p1: Vec3 = [0, 0, 0];
  // Remembered choices, so a placement does not flicker near its switching angle.
  private xOnGround = true;
  private yOnGround = true;
  private zAlongX = true;

  hide(overlay: Overlay): void {
    this.lines.clear();
    for (let i = 0; i < 3; i++) overlay.setDim(i, false);
  }

  /**
   * One dimension: the line between two points, its two extension lines back
   * toward the part and a tick at each end.
   */
  private draw(
    index: number, axis: 0 | 1 | 2, lo: number, hi: number, towardEye: number,
    // A point on the part where the first extension line starts (with `axis` set to lo).
    bx: number, by: number, bz: number,
    // Unit offset direction away from the part.
    ox: number, oy: number, oz: number,
    px: number, text: string, project: Project, overlay: Overlay,
  ): void {
    const off = OFFSET_PX * px;
    const p0 = this.p0;
    const p1 = this.p1;
    p0[0] = bx + ox * off;
    p0[1] = by + oy * off;
    p0[2] = bz + oz * off;
    p1[0] = p0[0];
    p1[1] = p0[1];
    p1[2] = p0[2];
    p0[axis] = lo;
    p1[axis] = hi;
    const a = project(p0, this.a);
    const b = project(p1, this.b);
    if (towardEye > END_ON || !a.visible || !b.visible || Math.hypot(a.x - b.x, a.y - b.y) < MIN_SCREEN_PX) {
      overlay.setDim(index, false);
      return;
    }
    const l = this.lines;
    l.segment(p0[0], p0[1], p0[2], p1[0], p1[1], p1[2]);
    const gap = GAP_PX * px;
    const reach = off + OVERSHOOT_PX * px;
    const tick = TICK_PX * px;
    const ax = axis === 0 ? 1 : 0, ay = axis === 1 ? 1 : 0, az = axis === 2 ? 1 : 0;
    for (let end = 0; end < 2; end++) {
      const p = end === 0 ? p0 : p1;
      const ex = p[0] - ox * off, ey = p[1] - oy * off, ez = p[2] - oz * off;
      l.segment(ex + ox * gap, ey + oy * gap, ez + oz * gap, ex + ox * reach, ey + oy * reach, ez + oz * reach);
      const tx = (ax + ox) * tick, ty = (ay + oy) * tick, tz = (az + oz) * tick;
      l.segment(p[0] - tx, p[1] - ty, p[2] - tz, p[0] + tx, p[1] + ty, p[2] + tz);
    }
    let lx = (a.x + b.x) / 2;
    let ly = (a.y + b.y) / 2;
    if (Math.hypot(a.x - b.x, a.y - b.y) < 32 + text.length * 8) {
      // Too short to carry its number: set the number beside it, away from the part.
      const pm = this.pm;
      pm[0] = (p0[0] + p1[0]) / 2 - ox * off;
      pm[1] = (p0[1] + p1[1]) / 2 - oy * off;
      pm[2] = (p0[2] + p1[2]) / 2 - oz * off;
      const inner = project(pm, this.c);
      const dx = lx - inner.x, dy = ly - inner.y;
      const d = Math.hypot(dx, dy);
      if (inner.visible && d > 1e-3) {
        const push = 12 + text.length * 3.6;
        lx += (dx / d) * push;
        ly += (dy / d) * push;
      }
    }
    overlay.setDim(index, true, lx, ly, text);
  }

  update(min: Vec3, max: Vec3, camera: PerspectiveCamera, px: number, project: Project, overlay: Overlay): void {
    const e = camera.matrixWorld.elements;
    // The camera looks down its own -Z axis.
    const wx = -e[8], wy = -e[9], wz = -e[10];
    const ex = Math.abs(wx), ey = Math.abs(wy), ez = Math.abs(wz);
    const cx = (min[0] + max[0]) / 2, cy = (min[1] + max[1]) / 2, cz = (min[2] + max[2]) / 2;
    const sx = camera.position.x >= cx ? 1 : -1;
    const sy = camera.position.y >= cy ? 1 : -1;
    // Above the part the numbers hang below it, and the other way round.
    const sz = camera.position.z >= cz ? -1 : 1;
    const nearX = sx > 0 ? max[0] : min[0];
    const nearY = sy > 0 ? max[1] : min[1];
    const farX = sx > 0 ? min[0] : max[0];
    const farY = sy > 0 ? min[1] : max[1];
    const baseZ = sz < 0 ? min[2] : max[2];
    // How much of an offset along Y (or X) survives projection to the screen.
    const visY = Math.sqrt(Math.max(0, 1 - wy * wy));
    const visX = Math.sqrt(Math.max(0, 1 - wx * wx));
    this.xOnGround = this.xOnGround ? visY > 0.3 : visY > 0.42;
    this.yOnGround = this.yOnGround ? visX > 0.3 : visX > 0.42;
    this.zAlongX = this.zAlongX ? visX > visY - 0.12 : visX > visY + 0.12;

    this.lines.begin();
    const lenX = fmt(max[0] - min[0]);
    const lenY = fmt(max[1] - min[1]);
    const lenZ = fmt(max[2] - min[2]);
    if (this.xOnGround) this.draw(0, 0, min[0], max[0], ex, 0, nearY, min[2], 0, sy, 0, px, lenX, project, overlay);
    else this.draw(0, 0, min[0], max[0], ex, 0, nearY, baseZ, 0, 0, sz, px, lenX, project, overlay);
    if (this.yOnGround) this.draw(1, 1, min[1], max[1], ey, nearX, 0, min[2], sx, 0, 0, px, lenY, project, overlay);
    else this.draw(1, 1, min[1], max[1], ey, nearX, 0, baseZ, 0, 0, sz, px, lenY, project, overlay);
    if (this.zAlongX) this.draw(2, 2, min[2], max[2], ez, farX, nearY, 0, -sx, 0, 0, px, lenZ, project, overlay);
    else this.draw(2, 2, min[2], max[2], ez, nearX, farY, 0, 0, -sy, 0, px, lenZ, project, overlay);
    this.lines.end();
  }

  dispose(): void {
    this.lines.dispose();
  }
}
