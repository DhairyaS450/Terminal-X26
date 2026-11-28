// Screen-space "fat" line segments whose buffer can be rewritten in place.
// LineSegmentsGeometry.setPositions allocates a new GPU buffer every call, which
// is fine for the static part outline but not for things redrawn while the
// camera moves (dimension lines, guides, the hovered edge).

import { DynamicDrawUsage, InstancedInterleavedBuffer, InterleavedBufferAttribute } from "three";
import { LineMaterial } from "three/examples/jsm/lines/LineMaterial.js";
import { LineSegments2 } from "three/examples/jsm/lines/LineSegments2.js";
import { LineSegmentsGeometry } from "three/examples/jsm/lines/LineSegmentsGeometry.js";

export interface FatLineStyle {
  color: number;
  width: number;
  opacity?: number;
  depthTest?: boolean;
  renderOrder?: number;
  /**
   * Draw slightly nearer than the surface the line lies on. A wide stroke
   * otherwise dips into the faces either side of its edge and comes out ragged.
   */
  lift?: boolean;
}

export function lineMaterial(style: FatLineStyle): LineMaterial {
  const opacity = style.opacity ?? 1;
  return new LineMaterial({
    color: style.color,
    linewidth: style.width,
    transparent: true,
    opacity,
    depthTest: style.depthTest ?? true,
    depthWrite: false,
    polygonOffset: style.lift === true,
    polygonOffsetFactor: style.lift ? -2 : 0,
    polygonOffsetUnits: style.lift ? -6 : 0,
  });
}

/** A static set of segments (xyz xyz per segment). */
export function staticLines(positions: Float32Array, material: LineMaterial, renderOrder = 0): LineSegments2 {
  const geometry = new LineSegmentsGeometry();
  geometry.setPositions(positions);
  const lines = new LineSegments2(geometry, material);
  lines.renderOrder = renderOrder;
  return lines;
}

export class FatLines {
  readonly object: LineSegments2;
  readonly material: LineMaterial;
  private geometry: LineSegmentsGeometry;
  private data: Float32Array;
  private buffer: InstancedInterleavedBuffer;
  private capacity: number;
  private cursor = 0;

  constructor(style: FatLineStyle, capacity = 32) {
    this.capacity = capacity;
    this.material = lineMaterial(style);
    this.data = new Float32Array(capacity * 6);
    this.geometry = new LineSegmentsGeometry();
    this.buffer = this.attach(this.geometry, this.data);
    this.geometry.instanceCount = 0;
    this.object = new LineSegments2(this.geometry, this.material);
    // The contents change every frame, so stale bounds would cull it wrongly.
    this.object.frustumCulled = false;
    this.object.renderOrder = style.renderOrder ?? 0;
    this.object.visible = false;
  }

  private attach(geometry: LineSegmentsGeometry, data: Float32Array): InstancedInterleavedBuffer {
    const buffer = new InstancedInterleavedBuffer(data, 6, 1);
    buffer.setUsage(DynamicDrawUsage);
    geometry.setAttribute("instanceStart", new InterleavedBufferAttribute(buffer, 3, 0));
    geometry.setAttribute("instanceEnd", new InterleavedBufferAttribute(buffer, 3, 3));
    return buffer;
  }

  private grow(min: number): void {
    let capacity = this.capacity;
    while (capacity < min) capacity *= 2;
    const data = new Float32Array(capacity * 6);
    data.set(this.data.subarray(0, this.cursor * 6));
    const geometry = new LineSegmentsGeometry();
    this.buffer = this.attach(geometry, data);
    this.geometry.dispose();
    this.geometry = geometry;
    this.object.geometry = geometry;
    this.data = data;
    this.capacity = capacity;
  }

  /** Start rewriting from the first segment. */
  begin(): this {
    this.cursor = 0;
    return this;
  }

  segment(ax: number, ay: number, az: number, bx: number, by: number, bz: number): this {
    if (this.cursor >= this.capacity) this.grow(this.cursor + 1);
    const o = this.cursor * 6;
    const d = this.data;
    d[o] = ax;
    d[o + 1] = ay;
    d[o + 2] = az;
    d[o + 3] = bx;
    d[o + 4] = by;
    d[o + 5] = bz;
    this.cursor += 1;
    return this;
  }

  /** Copy `points` points (2 per segment) from a packed xyz array. */
  copy(source: Float32Array, startPoint: number, points: number): this {
    const segments = points >> 1;
    if (this.cursor + segments > this.capacity) this.grow(this.cursor + segments);
    this.data.set(source.subarray(startPoint * 3, (startPoint + segments * 2) * 3), this.cursor * 6);
    this.cursor += segments;
    return this;
  }

  end(): void {
    this.geometry.instanceCount = this.cursor;
    this.buffer.needsUpdate = true;
    this.object.visible = this.cursor > 0;
  }

  clear(): void {
    this.begin().end();
  }

  get count(): number {
    return this.cursor;
  }

  dispose(): void {
    this.geometry.dispose();
    this.material.dispose();
  }
}
