// The camera: Z-up orbit controls for the hand, tweens for the voice.

import { Box3, MathUtils, PerspectiveCamera, Vector3 } from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import type { ViewName } from "../../core/types";
import { SIZES } from "./theme";

interface Pose {
  tx: number;
  ty: number;
  tz: number;
  /** Angle of the camera around Z, measured from +X. */
  az: number;
  /** Elevation above the XY plane. */
  el: number;
  dist: number;
}

const DEG = Math.PI / 180;
// Looking exactly along Z leaves "which way is up" undefined, so the plan
// views stop a hair short of the pole.
const POLE = 89.96 * DEG;
/** "Flip it over" keeps the tilt it had when that tilt reads well, and uses FLIP_EL otherwise. */
const FLIP_EL = 31 * DEG;
const FLIP_MIN_EL = 20 * DEG;
const FLIP_MAX_EL = 55 * DEG;

const VIEWS: Record<Exclude<ViewName, "flip" | "fit">, { az: number; el: number }> = {
  iso: { az: -52 * DEG, el: 31 * DEG },
  top: { az: -90 * DEG, el: POLE },
  bottom: { az: -90 * DEG, el: -POLE },
  front: { az: -90 * DEG, el: 0 },
  back: { az: 90 * DEG, el: 0 },
  right: { az: 0, el: 0 },
  left: { az: 180 * DEG, el: 0 },
};

const easeInOut = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);

/** CSS px of the view covered on each side by whatever floats over it. */
export interface Inset {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

function wrapAngle(a: number): number {
  let r = a % (2 * Math.PI);
  if (r > Math.PI) r -= 2 * Math.PI;
  if (r <= -Math.PI) r += 2 * Math.PI;
  return r;
}

export class CameraRig {
  readonly camera: PerspectiveCamera;
  readonly controls: OrbitControls;
  /** Called when the person takes hold of the view. */
  onGrab: () => void = () => {};
  /** Called on every frame in which the person's own input (a drag, the wheel, their momentum) moved the camera. */
  onUserMove: () => void = () => {};

  private width = 1;
  private height = 1;
  private tween: { t0: number; dur: number; from: Pose; to: Pose; daz: number } | null = null;
  private readonly from: Pose = { tx: 0, ty: 0, tz: 0, az: 0, el: 0, dist: 1 };
  private readonly to: Pose = { tx: 0, ty: 0, tz: 0, az: 0, el: 0, dist: 1 };
  private readonly v = new Vector3();
  private readonly w = new Vector3();
  private readonly corner = new Vector3();
  private moved = true;
  /** The covered margins as drawn right now, and the ones they are heading for. */
  private readonly pad: Inset = { top: 0, right: 0, bottom: 0, left: 0 };
  private readonly padTo: Inset = { top: 0, right: 0, bottom: 0, left: 0 };
  private padTween: { t0: number; dur: number; from: Inset } | null = null;
  /** True while the controls are being brought in line with a pose this class set itself. */
  private syncing = false;

  /** Let the controls catch up with a camera this class just placed. */
  private syncControls(): void {
    this.syncing = true;
    this.controls.update();
    this.syncing = false;
  }

  constructor(dom: HTMLElement) {
    this.camera = new PerspectiveCamera(SIZES.fov, 1, 1, 4000);
    this.camera.up.set(0, 0, 1);
    this.controls = new OrbitControls(this.camera, dom);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.14;
    this.controls.zoomToCursor = true;
    this.controls.zoomSpeed = 1.1;
    this.controls.rotateSpeed = 0.9;
    this.controls.minDistance = 3;
    this.controls.maxDistance = 8000;
    this.controls.autoRotateSpeed = 1.5;
    // The controls also update themselves from inside their wheel and drag
    // handlers, so "did the person move the view" is asked of their change
    // event, not of the per-frame update.
    this.controls.addEventListener("change", () => {
      if (this.syncing || this.controls.autoRotate) return;
      this.moved = true;
      this.onUserMove();
    });
    this.controls.addEventListener("start", () => {
      this.tween = null;
      this.controls.autoRotate = false;
      this.onGrab();
    });
    this.place({ tx: 0, ty: 0, tz: 0, az: VIEWS.iso.az, el: VIEWS.iso.el, dist: 320 });
  }

  setSize(width: number, height: number): void {
    this.width = Math.max(1, width);
    this.height = Math.max(1, height);
    this.camera.aspect = this.width / this.height;
    this.camera.updateProjectionMatrix();
    this.applyOffset();
    this.moved = true;
  }

  /**
   * Tell the camera which margins of the view are covered. The optical centre
   * moves to the middle of what is left, so the orbit target, and with it a
   * framed part, sits in the middle of the free area instead of the element.
   */
  setPadding(p: Inset, now: number, animate: boolean): void {
    this.padTo.top = p.top;
    this.padTo.right = p.right;
    this.padTo.bottom = p.bottom;
    this.padTo.left = p.left;
    if (animate) this.padTween = { t0: now, dur: SIZES.viewTweenMs, from: { ...this.pad } };
    else {
      this.padTween = null;
      Object.assign(this.pad, this.padTo);
      this.applyOffset();
    }
  }

  /** Size of the uncovered area for a set of margins, never less than a quarter of the view. */
  private free(p: Inset): { w: number; h: number } {
    return { w: Math.max(this.width * 0.25, this.width - p.left - p.right), h: Math.max(this.height * 0.25, this.height - p.top - p.bottom) };
  }

  /** Where the optical centre is drawn right now, in CSS px from the top-left corner. */
  centre(): { x: number; y: number } {
    const v = this.camera.view;
    const on = v !== null && v.enabled;
    return { x: this.width / 2 - (on ? v.offsetX : 0), y: this.height / 2 - (on ? v.offsetY : 0) };
  }

  private applyOffset(): void {
    // Clamped so that margins larger than the view cannot push the centre off it.
    const x = MathUtils.clamp((this.pad.right - this.pad.left) / 2, -this.width * 0.375, this.width * 0.375);
    const y = MathUtils.clamp((this.pad.bottom - this.pad.top) / 2, -this.height * 0.375, this.height * 0.375);
    if (Math.abs(x) < 0.01 && Math.abs(y) < 0.01) {
      if (this.camera.view?.enabled) this.camera.clearViewOffset();
    } else this.camera.setViewOffset(this.width, this.height, x, y, this.width, this.height);
    this.moved = true;
  }

  get spinning(): boolean {
    return this.controls.autoRotate;
  }

  setSpin(on: boolean): void {
    if (on) this.tween = null;
    this.controls.autoRotate = on;
    this.moved = true;
  }

  get animating(): boolean {
    return this.tween !== null || this.padTween !== null;
  }

  /** Stop a running tween, e.g. when the wheel takes over. */
  interrupt(): void {
    if (!this.tween) return;
    this.tween = null;
    this.syncControls();
  }

  private pose(out: Pose): Pose {
    const t = this.controls.target;
    const o = this.v.copy(this.camera.position).sub(t);
    const dist = Math.max(1e-6, o.length());
    out.tx = t.x;
    out.ty = t.y;
    out.tz = t.z;
    out.dist = dist;
    out.el = Math.asin(MathUtils.clamp(o.z / dist, -1, 1));
    out.az = Math.atan2(o.y, o.x);
    return out;
  }

  private place(p: Pose): void {
    const ce = Math.cos(p.el);
    this.controls.target.set(p.tx, p.ty, p.tz);
    this.camera.position.set(p.tx + p.dist * ce * Math.cos(p.az), p.ty + p.dist * ce * Math.sin(p.az), p.tz + p.dist * Math.sin(p.el));
    this.camera.lookAt(this.controls.target);
    this.camera.updateMatrixWorld();
    this.moved = true;
  }

  /**
   * Where to look, and from how far, so that the whole box seen from (az, el)
   * sits in the middle of the uncovered area with `pad` CSS px to spare on
   * every side. Writes the target and distance into `out`.
   *
   * In perspective the near half of a box draws larger than the far half, so
   * looking at its centre leaves it low in the frame. The target is nudged
   * within the view plane until the outline itself is centred, which also
   * lets the part be drawn as large as the space allows.
   */
  private fitPose(box: Box3, az: number, el: number, pad: number, out: Pose): Pose {
    const tanV = Math.tan((this.camera.fov * DEG) / 2);
    const tanH = tanV * this.camera.aspect;
    const free = this.free(this.padTo);
    const fillH = Math.max(0.4 * free.w, free.w - 2 * pad) / this.width;
    const fillV = Math.max(0.4 * free.h, free.h - 2 * pad) / this.height;
    const ce = Math.cos(el);
    // d points from the target to the camera; r and u span the screen.
    const dx = ce * Math.cos(az), dy = ce * Math.sin(az), dz = Math.sin(el);
    const rx = -Math.sin(az), ry = Math.cos(az);
    const ux = dy * 0 - dz * ry, uy = dz * rx - dx * 0, uz = dx * ry - dy * rx;
    const cx = (box.min.x + box.max.x) / 2, cy = (box.min.y + box.max.y) / 2, cz = (box.min.z + box.max.z) / 2;
    let ox = 0;
    let oy = 0;
    let dist = 1;
    for (let pass = 0; pass < 4; pass++) {
      dist = 1;
      for (let i = 0; i < 8; i++) {
        const x = (i & 1 ? box.max.x : box.min.x) - cx, y = (i & 2 ? box.max.y : box.min.y) - cy, z = (i & 4 ? box.max.z : box.min.z) - cz;
        const sx = Math.abs(x * rx + y * ry - ox);
        const sy = Math.abs(x * ux + y * uy + z * uz - oy);
        const depth = x * dx + y * dy + z * dz;
        dist = Math.max(dist, depth + sx / (tanH * fillH), depth + sy / (tanV * fillV));
      }
      if (pass === 3) break;
      // The outline as drawn from there, in units of distance; move the target to its middle.
      let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
      for (let i = 0; i < 8; i++) {
        const x = (i & 1 ? box.max.x : box.min.x) - cx, y = (i & 2 ? box.max.y : box.min.y) - cy, z = (i & 4 ? box.max.z : box.min.z) - cz;
        const k = 1 / Math.max(1e-6, dist - (x * dx + y * dy + z * dz));
        const px = (x * rx + y * ry - ox) * k;
        const py = (x * ux + y * uy + z * uz - oy) * k;
        x0 = Math.min(x0, px);
        x1 = Math.max(x1, px);
        y0 = Math.min(y0, py);
        y1 = Math.max(y1, py);
      }
      ox += ((x0 + x1) / 2) * dist;
      oy += ((y0 + y1) / 2) * dist;
    }
    out.tx = cx + rx * ox + ux * oy;
    out.ty = cy + ry * ox + uy * oy;
    out.tz = cz + uz * oy;
    out.az = az;
    out.el = el;
    out.dist = MathUtils.clamp(dist, this.controls.minDistance, this.controls.maxDistance);
    return out;
  }

  private start(to: Pose, ms: number, now: number, turn?: number): void {
    this.pose(this.from);
    this.tween = { t0: now, dur: ms, from: { ...this.from }, to: { ...to }, daz: turn ?? wrapAngle(to.az - this.from.az) };
    this.controls.autoRotate = false;
  }

  /** Jump or glide to a named view, framing `box`. */
  view(name: ViewName, box: Box3, pad: number, now: number, animate = true): void {
    const cur = this.pose(this.to);
    let az = cur.az;
    let el = cur.el;
    let turn: number | undefined;
    if (name === "flip") {
      // The opposite side of everything: half a turn around, and above becomes
      // below. From a side view or straight down that would be a sliver or a
      // flat slab, so it always lands on a readable three-quarter view.
      az = cur.az + Math.PI;
      const tilt = Math.abs(cur.el);
      const lean = tilt >= FLIP_MIN_EL && tilt <= FLIP_MAX_EL ? tilt : FLIP_EL;
      el = cur.el > 0.02 ? -lean : lean;
      if (Math.abs(cur.el) <= 0.02) el = -lean;
      turn = Math.PI;
    } else if (name !== "fit") {
      az = VIEWS[name].az;
      el = VIEWS[name].el;
    }
    const target = this.fitPose(box, az, el, pad, { tx: 0, ty: 0, tz: 0, az, el, dist: 1 });
    if (animate) this.start(target, SIZES.viewTweenMs, now, turn);
    else {
      this.tween = null;
      this.place(target);
      this.syncControls();
    }
  }

  /**
   * Frame `box` again from wherever the camera is looking, or is on its way to
   * look: a glide that is already running keeps its direction and simply lands
   * on the new framing.
   */
  refit(box: Box3, pad: number, now: number, animate: boolean): void {
    const tw = this.tween;
    if (!tw) {
      this.view("fit", box, pad, now, animate);
      return;
    }
    this.fitPose(box, tw.to.az, tw.to.el, pad, tw.to);
  }

  /**
   * Glide around the part: `turn` radians about the vertical (positive moves
   * the camera counterclockwise seen from above, that is to its own right, so
   * the part seems to turn left), `tilt` radians up (positive) or down,
   * stopping short of the poles. A glide
   * already running is carried on from where it was heading. With a box the
   * new angle is framed again; without one the distance and target stay as
   * the person left them.
   */
  orbit(turn: number, tilt: number, box: Box3 | null, pad: number, now: number): void {
    const cur = this.pose(this.to);
    const goal = this.tween ? { ...this.tween.to } : { ...cur };
    const az = goal.az + turn;
    const el = MathUtils.clamp(goal.el + tilt, -POLE, POLE);
    const to: Pose = box ? this.fitPose(box, az, el, Math.max(0, pad), { ...goal }) : { ...goal, az, el };
    // The way round is the one asked for, even for half a turn or more.
    this.start(to, SIZES.viewTweenMs, now, wrapAngle(goal.az - cur.az) + turn);
  }

  zoom(dir: "in" | "out", now: number): void {
    const cur = this.pose(this.to);
    const factor = dir === "in" ? 1 / 1.5 : 1.5;
    const goal = this.tween ? this.tween.to : cur;
    const to: Pose = { ...goal, dist: MathUtils.clamp(goal.dist * factor, this.controls.minDistance, this.controls.maxDistance) };
    this.start(to, SIZES.zoomTweenMs, now, this.tween ? wrapAngle(to.az - cur.az) : 0);
  }

  /**
   * How much of the uncovered area the box takes up: 1 when a corner touches
   * its border, more when it pokes out, Infinity when a corner is behind the
   * eye. Measured against the margins the view is heading for, with the
   * optical centre already in the middle of them.
   */
  coverage(box: Box3): number {
    this.camera.updateMatrixWorld();
    const tanV = Math.tan((this.camera.fov * DEG) / 2);
    const tanH = tanV * this.camera.aspect;
    const free = this.free(this.padTo);
    const halfW = free.w / this.width;
    const halfH = free.h / this.height;
    let most = 0;
    for (let i = 0; i < 8; i++) {
      const c = this.corner.set(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z);
      this.w.copy(c).applyMatrix4(this.camera.matrixWorldInverse);
      if (this.w.z > -this.camera.near) return Infinity;
      const depth = -this.w.z;
      most = Math.max(most, Math.abs(this.w.x / depth / tanH) / halfW, Math.abs(this.w.y / depth / tanV) / halfH);
    }
    return most;
  }

  /** True when any corner of the box falls outside the uncovered area. */
  overflows(box: Box3): boolean {
    return this.coverage(box) > 0.97;
  }

  /** World millimetres covered by one CSS pixel at a point. */
  pixelSize(x: number, y: number, z: number): number {
    const e = this.camera.matrixWorldInverse.elements;
    const depth = -(e[2] * x + e[6] * y + e[10] * z + e[14]);
    return (2 * Math.tan((this.camera.fov * DEG) / 2) * Math.max(depth, this.camera.near)) / this.height;
  }

  get distance(): number {
    return this.camera.position.distanceTo(this.controls.target);
  }

  /** Advance tweens and controls. Returns true when the camera moved. */
  update(now: number, dt: number, sceneRadius: number): boolean {
    if (this.padTween) {
      const pt = this.padTween;
      const e = easeInOut(Math.min(1, Math.max(0, (now - pt.t0) / pt.dur)));
      this.pad.top = pt.from.top + (this.padTo.top - pt.from.top) * e;
      this.pad.right = pt.from.right + (this.padTo.right - pt.from.right) * e;
      this.pad.bottom = pt.from.bottom + (this.padTo.bottom - pt.from.bottom) * e;
      this.pad.left = pt.from.left + (this.padTo.left - pt.from.left) * e;
      if (now - pt.t0 >= pt.dur) this.padTween = null;
      this.applyOffset();
    }
    let moved = this.moved;
    this.moved = false;
    if (this.tween) {
      const tw = this.tween;
      const k = Math.min(1, (now - tw.t0) / tw.dur);
      const e = easeInOut(k);
      const p = this.to;
      p.tx = tw.from.tx + (tw.to.tx - tw.from.tx) * e;
      p.ty = tw.from.ty + (tw.to.ty - tw.from.ty) * e;
      p.tz = tw.from.tz + (tw.to.tz - tw.from.tz) * e;
      p.az = tw.from.az + tw.daz * e;
      p.el = tw.from.el + (tw.to.el - tw.from.el) * e;
      // Interpolating the distance in log space keeps the zoom rate even.
      p.dist = tw.from.dist * (tw.to.dist / tw.from.dist) ** e;
      this.place(p);
      this.moved = false;
      moved = true;
      if (k >= 1) {
        this.tween = null;
        this.syncControls();
      }
    } else if (this.controls.update(dt / 1000)) {
      moved = true;
    }
    if (moved) {
      const d = this.distance;
      const near = Math.max(0.05, d / 200);
      const far = Math.max(d * 8, d + sceneRadius * 6, 500);
      if (Math.abs(near - this.camera.near) > 1e-6 || Math.abs(far - this.camera.far) > 1e-3) {
        this.camera.near = near;
        this.camera.far = far;
        this.camera.updateProjectionMatrix();
      }
      this.camera.updateMatrixWorld();
    }
    return moved;
  }

  dispose(): void {
    this.controls.dispose();
  }
}
