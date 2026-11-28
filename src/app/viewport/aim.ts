// The aim marker: a ring and crosshair lying in the hovered face at the
// snapped point, with guide lines when the point locks onto a centre line or
// lines up with an existing hole. It shows exactly where "here" is.

import { Group, Matrix4 } from "three";
import { LineSegments2 } from "three/examples/jsm/lines/LineSegments2.js";
import { LineSegmentsGeometry } from "three/examples/jsm/lines/LineSegmentsGeometry.js";
import { faceAxes } from "../../core/geom";
import type { Vec3 } from "../../core/types";
import type { Guide } from "./describe";
import { FatLines, lineMaterial } from "./fatlines";
import { HEX } from "./theme";

const RING_PX = 11;
const TICK_FROM_PX = 15;
const TICK_TO_PX = 27;

function markerPositions(): number[] {
  const out: number[] = [];
  const steps = 40;
  for (let i = 0; i < steps; i++) {
    const a0 = (i / steps) * Math.PI * 2;
    const a1 = ((i + 1) / steps) * Math.PI * 2;
    out.push(Math.cos(a0) * RING_PX, Math.sin(a0) * RING_PX, 0, Math.cos(a1) * RING_PX, Math.sin(a1) * RING_PX, 0);
  }
  for (const [x, y] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) out.push(x * TICK_FROM_PX, y * TICK_FROM_PX, 0, x * TICK_TO_PX, y * TICK_TO_PX, 0);
  // A dot in the middle: two tiny crossed strokes read as a point at this size.
  out.push(-1.6, 0, 0, 1.6, 0, 0, 0, -1.6, 0, 0, 1.6, 0);
  return out;
}

export class Aim {
  readonly group = new Group();
  private readonly marker: LineSegments2;
  private readonly halo: LineSegments2;
  // Guides get the same dark under-stroke as the marker, or they vanish on the tinted face.
  private readonly guideCasing = new FatLines({ color: HEX.accentCasing, width: 3.4, opacity: 0.6, depthTest: false, renderOrder: 30 }, 8);
  private readonly guides = new FatLines({ color: HEX.accent, width: 1.4, opacity: 1, depthTest: false, renderOrder: 31 }, 8);
  private readonly matrix = new Matrix4();
  private readonly point: Vec3 = [0, 0, 0];
  private u: Vec3 = [1, 0, 0];
  private v: Vec3 = [0, 1, 0];
  private n: Vec3 = [0, 0, 1];
  private shown = false;

  constructor() {
    const geometry = new LineSegmentsGeometry();
    geometry.setPositions(markerPositions());
    // An ink under-stroke keeps the yellow readable on the yellow-tinted face and the light stage.
    this.halo = new LineSegments2(geometry, lineMaterial({ color: HEX.accentCasing, width: 5, opacity: 0.85, depthTest: false }));
    this.halo.renderOrder = 32;
    this.marker = new LineSegments2(geometry, lineMaterial({ color: HEX.accent, width: 2.4, depthTest: false }));
    this.marker.renderOrder = 33;
    for (const o of [this.halo, this.marker]) {
      o.matrixAutoUpdate = false;
      o.frustumCulled = false;
      o.visible = false;
    }
    this.group.add(this.guideCasing.object, this.guides.object, this.halo, this.marker);
  }

  /** Put the marker at `point` on a surface with normal `n`. `px` is the world size of one CSS pixel there. */
  show(point: Vec3, n: Vec3, guides: Guide[], px: number): void {
    const axes = faceAxes(n);
    this.u = axes.u;
    this.v = axes.v;
    this.n = n;
    this.point[0] = point[0];
    this.point[1] = point[1];
    this.point[2] = point[2];
    this.shown = true;
    this.marker.visible = true;
    this.halo.visible = true;
    this.rescale(px);
    for (const pass of [this.guideCasing, this.guides]) {
      pass.begin();
      for (const line of guides) pass.segment(line.from[0], line.from[1], line.from[2], line.to[0], line.to[1], line.to[2]);
      pass.end();
    }
  }

  /** Keep the marker a constant size on screen as the camera moves. */
  rescale(px: number): void {
    if (!this.shown) return;
    const { u, v, n, point } = this;
    this.matrix.set(
      u[0] * px, v[0] * px, n[0] * px, point[0],
      u[1] * px, v[1] * px, n[1] * px, point[1],
      u[2] * px, v[2] * px, n[2] * px, point[2],
      0, 0, 0, 1,
    );
    for (const o of [this.marker, this.halo]) {
      o.matrix.copy(this.matrix);
      o.matrixWorldNeedsUpdate = true;
    }
  }

  get position(): Vec3 {
    return this.point;
  }

  get visible(): boolean {
    return this.shown;
  }

  hide(): void {
    if (!this.shown) return;
    this.shown = false;
    this.marker.visible = false;
    this.halo.visible = false;
    this.guides.clear();
    this.guideCasing.clear();
  }

  dispose(): void {
    this.marker.geometry.dispose();
    this.marker.material.dispose();
    this.halo.material.dispose();
    this.guides.dispose();
    this.guideCasing.dispose();
  }
}
