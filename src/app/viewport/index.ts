// The 3D viewport. The mouse says WHERE: this module turns the cursor into a
// face, an edge and a snapped point, shows exactly what it understood, and
// keeps a short memory of where the cursor rested so a spoken "here" still
// means the right place a moment later.

import { ACESFilmicToneMapping, Box3, DirectionalLight, HemisphereLight, Matrix4, PMREMGenerator, Scene, Vector3, WebGLRenderer } from "three";
import type { Texture } from "three";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import type { Pick, PartGeometry, PointerContext, UiEffect, Vec3, ViewName } from "../../core/types";
import type { CreateViewport, HoverInfo, ViewportApi, ViewportOptions } from "../viewport-api";
import { Aim } from "./aim";
import { CameraRig } from "./camera";
import type { Inset } from "./camera";
import { edgeLabel, faceFrame, faceLabel, roundPoint, snapOnFace, snapOnLineEdge } from "./describe";
import type { FaceFrame, Guide } from "./describe";
import { Dimensions } from "./dimensions";
import { installStyle, Overlay } from "./overlay";
import type { Projected } from "./overlay";
import { PartView } from "./part";
import { EdgePicker, HIT_FACE, HIT_NONE, SolidPicker } from "./pick";
import type { RayResult } from "./pick";
import { createBackdrop, Ground, Triad } from "./stage";
import { HEX, SIZES } from "./theme";

interface Hover {
  pick: Pick;
  label: string;
  readout: string;
  /** Surface normal at the point (faces only). */
  normal: Vec3;
  guides: Guide[];
}

type Selection = { faces: number[]; edges: number[] };

/**
 * Extra hooks for tests and tooling, reachable as `viewport.debug`. Not part
 * of the ViewportApi contract; the app itself never needs them.
 */
export interface ViewportDebug {
  /** Where a 3D point lands, in CSS px relative to the viewport. */
  project(point: Vec3): { x: number; y: number; visible: boolean };
  /** What a cursor at this position would pick, without moving the real one. */
  pickAt(x: number, y: number): { pick: Pick; label: string; readout: string } | null;
  camera(): { position: Vec3; target: Vec3; distance: number };
  /** True when no camera move, pulse or pending hover update is in flight. */
  settled(): boolean;
}

export type ViewportWithDebug = ViewportApi & { readonly debug: ViewportDebug };

const SAMPLE_CAPACITY = 512;
/** A sample held at least this long counts as the cursor resting there. */
const REST_MS = 120;
const EMPTY_BOX: { min: Vec3; max: Vec3 } = { min: [-48, -32, 0], max: [48, 32, 12] };

const samePoint = (a: Vec3, b: Vec3) => a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
const samePick = (a: Pick | null, b: Pick | null) => {
  if (a === null || b === null) return a === b;
  if (a.kind !== b.kind || !samePoint(a.point, b.point)) return false;
  return a.kind === "face" ? a.face === (b as typeof a).face : a.edge === (b as typeof a).edge;
};
const pickIndex = (p: Pick) => (p.kind === "face" ? p.face : p.edge);
const clonePick = (p: Pick): Pick => {
  if (p.kind === "face") return { kind: "face", face: p.face, point: [...p.point] as Vec3 };
  const e: Pick = { kind: "edge", edge: p.edge, point: [...p.point] as Vec3 };
  if (p.face !== undefined && p.facePoint) {
    e.face = p.face;
    e.facePoint = [...p.facePoint] as Vec3;
  }
  return e;
};
const sameList = (a: number[], b: number[]) => a.length === b.length && a.every((x, i) => x === b[i]);

/** For each new face or edge, the index of the old one it replaces, or -1. */
function matchByShape<T>(olds: T[], news: T[], key: (item: T) => number, same: (a: T, b: T) => boolean): Int32Array {
  const bucket = (x: number) => Math.floor(x * 2);
  const buckets = new Map<number, number[]>();
  olds.forEach((o, i) => {
    const b = bucket(key(o));
    const list = buckets.get(b);
    if (list) list.push(i);
    else buckets.set(b, [i]);
  });
  const used = new Uint8Array(olds.length);
  const out = new Int32Array(news.length).fill(-1);
  news.forEach((n, i) => {
    const b = bucket(key(n));
    for (let k = b - 1; k <= b + 1 && out[i] < 0; k++) {
      for (const j of buckets.get(k) ?? []) {
        if (!used[j] && same(olds[j], n)) {
          used[j] = 1;
          out[i] = j;
          break;
        }
      }
    }
  });
  return out;
}

const close = (a: Vec3, b: Vec3, tol: number) => Math.abs(a[0] - b[0]) <= tol && Math.abs(a[1] - b[1]) <= tol && Math.abs(a[2] - b[2]) <= tol;

/** Whole, non-negative pixels for every side, whatever was passed in. */
function cleanPadding(p: Partial<Inset> | undefined): Inset {
  const px = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.round(v)) : 0);
  return { top: px(p?.top), right: px(p?.right), bottom: px(p?.bottom), left: px(p?.left) };
}

export const createViewport: CreateViewport = (container, initial) => {
  const doc = container.ownerDocument;
  installStyle(doc);

  const options: ViewportOptions = { snap: 1, dimensions: false, grid: true, display: "shaded", ...initial, padding: cleanPadding(initial?.padding) };

  // Our own wrapper, so nothing here depends on how the host styled its element.
  const root = doc.createElement("div");
  root.className = "spv-root";
  container.appendChild(root);

  const renderer = new WebGLRenderer({ antialias: true, stencil: true, powerPreference: "high-performance" });
  renderer.toneMapping = ACESFilmicToneMapping;
  renderer.toneMappingExposure = 0.92;
  renderer.localClippingEnabled = true;
  renderer.setClearColor(HEX.bgBottom, 1);
  const canvas = renderer.domElement;
  canvas.className = "spv-canvas";
  canvas.tabIndex = -1;
  root.appendChild(canvas);

  const scene = new Scene();
  const pmrem = new PMREMGenerator(renderer);
  const room = new RoomEnvironment();
  const environment: Texture = pmrem.fromScene(room, 0.035).texture;
  room.dispose();
  scene.environment = environment;
  // The studio room is built Y-up; the part lives in a Z-up world.
  scene.environmentRotation.set(Math.PI / 2, 0, 0);
  scene.environmentIntensity = 0.5;

  // A key light gives flat faces at different angles clearly different tones.
  const key = new DirectionalLight(0xffffff, 1.0);
  key.position.set(-0.45, -0.55, 1.3);
  // Warm sky, warm ground: the bounce matches the bone stage the part stands on.
  const fill = new HemisphereLight(0xf4efe4, 0x7d7566, 0.5);
  fill.position.set(0, 0, 1);
  scene.add(key, fill);

  const backdrop = createBackdrop();
  const ground = new Ground();
  const part = new PartView();
  const dims = new Dimensions();
  const aim = new Aim();
  const triad = new Triad();
  scene.add(backdrop, ground.group, part.group, dims.lines.object, aim.group);

  const overlay = new Overlay(root);
  const rig = new CameraRig(canvas);
  rig.setPadding(options.padding, performance.now(), false);

  let width = 0;
  let height = 0;
  let disposed = false;
  let dirty = true;
  let raf = 0;
  let lastFrame = performance.now();

  let geometry: PartGeometry | null = null;
  let solidPicker: SolidPicker | null = null;
  let edgePicker: EdgePicker | null = null;
  let edgesProjected = false;
  const frames = new Map<number, FaceFrame | null>();
  const box = new Box3();
  let sceneRadius = 100;
  let pendingFit = false;
  /** True while the camera is where a fit or a named view put it, and the person has not moved it since. */
  let framed = false;

  let hover: Hover | null = null;
  let selection: Selection = { faces: [], edges: [] };
  const pointer = { x: 0, y: 0, inside: false, down: false, dragging: false, downX: 0, downY: 0, button: 0 };
  let pickDirty = false;
  let pulsing = false;
  let cameraMoving = false;

  const sampleTime = new Float64Array(SAMPLE_CAPACITY);
  const samplePick: (Pick | null)[] = new Array<Pick | null>(SAMPLE_CAPACITY).fill(null);
  let sampleHead = 0;
  let sampleCount = 0;

  const hoverListeners = new Set<(h: HoverInfo) => void>();
  const selectionListeners = new Set<(s: Selection) => void>();

  // Scratch objects, reused so pointer moves and frames do not allocate.
  const viewProjection = new Matrix4();
  const origin = new Vector3();
  const dir = new Vector3();
  const rayA: RayResult = { kind: HIT_NONE, t: 0, face: -1, tri: -1 };
  const rayB: RayResult = { kind: HIT_NONE, t: 0, face: -1, tri: -1 };
  const normal = { x: 0, y: 0, z: 1 };

  // ---------------------------------------------------------------- helpers

  const project = (p: Vec3, out: Projected): Projected => {
    const m = viewProjection.elements;
    const w = m[3] * p[0] + m[7] * p[1] + m[11] * p[2] + m[15];
    out.visible = w > 1e-6;
    const k = out.visible ? 1 / w : 0;
    out.x = ((m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12]) * k * 0.5 + 0.5) * width;
    out.y = (0.5 - (m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13]) * k * 0.5) * height;
    return out;
  };

  /** Breathing room around a framed part, inside the area the app chrome leaves free. */
  const fitPadding = () => {
    const p = options.padding;
    const free = Math.min(Math.max(width * 0.25, width - p.left - p.right), Math.max(height * 0.25, height - p.top - p.bottom));
    // Dimension lines hang outside the part and need the wider margin. On a
    // short screen every pixel of margin is a pixel of part lost, so it shrinks.
    if (height < 800) return Math.min(options.dimensions ? 44 : 32, free * 0.1);
    return Math.min(options.dimensions ? 80 : 56, free * 0.2);
  };

  const currentBox = (): Box3 => {
    const b = geometry ?? EMPTY_BOX;
    box.min.set(b.min[0], b.min[1], b.min[2]);
    box.max.set(b.max[0], b.max[1], b.max[2]);
    return box;
  };

  const pixelAt = (p: Vec3) => rig.pixelSize(p[0], p[1], p[2]);

  /** Glide (or jump) to a named view of the part, and remember that the framing is ours. */
  const frameView = (view: ViewName, animate: boolean): void => {
    rig.view(view, currentBox(), fitPadding(), performance.now(), animate);
    framed = true;
  };

  const shadowMin: Vec3 = [0, 0, 0];
  const shadowMax: Vec3 = [0, 0, 0];
  const syncShadow = (): void => {
    if (!part.geometry) return;
    part.keptBox(shadowMin, shadowMax);
    ground.setShadow(shadowMin, shadowMax);
  };

  const frameOf = (face: number): FaceFrame | null => {
    let f = frames.get(face);
    if (f === undefined) {
      f = geometry ? faceFrame(geometry, face) : null;
      frames.set(face, f);
    }
    return f;
  };

  // ---------------------------------------------------------------- picking

  /** Unit ray from the eye through a point of the view, in `origin` and `dir`. */
  const cursorRay = (x: number, y: number): void => {
    origin.copy(rig.camera.position);
    dir.set((x / width) * 2 - 1, 1 - (y / height) * 2, 0.5).unproject(rig.camera).sub(origin).normalize();
  };

  /** Is a point on the surface in plain sight, or behind material / cut away? */
  const inSight = (px: number, py: number, pz: number): boolean => {
    if (!solidPicker) return false;
    const s = part.section;
    if (s && s.nx * px + s.ny * py + s.nz * pz + s.c < -1e-3) return false;
    const cam = rig.camera.position;
    const dx = px - cam.x, dy = py - cam.y, dz = pz - cam.z;
    const dist = Math.hypot(dx, dy, dz);
    if (dist < 1e-6) return true;
    solidPicker.ray(cam.x, cam.y, cam.z, dx / dist, dy / dist, dz / dist, s, rayB);
    // An edge lies on the surface, so the ray toward it stops at about the
    // same distance; anything clearly nearer is in the way.
    return rayB.kind === HIT_NONE || rayB.t >= dist - (0.05 + dist * 0.0015);
  };

  const pickEdge = (x: number, y: number): Hover | null => {
    const g = geometry;
    if (!g || !edgePicker) return null;
    if (!edgesProjected) {
      edgePicker.project(viewProjection.elements, width, height);
      edgesProjected = true;
    }
    const n = edgePicker.near(x, y, SIZES.edgePickPx);
    const l = g.lines;
    for (let i = 0; i < n; i++) {
      const c = edgePicker.candidates[i];
      // Closest point of the 3D segment to the cursor ray.
      const a = c.segment * 3;
      const ax = l[a], ay = l[a + 1], az = l[a + 2];
      const sx = l[a + 3] - ax, sy = l[a + 4] - ay, sz = l[a + 5] - az;
      const wx = ax - origin.x, wy = ay - origin.y, wz = az - origin.z;
      const ss = sx * sx + sy * sy + sz * sz;
      const sd = sx * dir.x + sy * dir.y + sz * dir.z;
      const sw = sx * wx + sy * wy + sz * wz;
      const dw = dir.x * wx + dir.y * wy + dir.z * wz;
      const den = ss - sd * sd;
      let t = den > 1e-12 ? (sd * dw - sw) / den : 0;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const px = ax + sx * t, py = ay + sy * t, pz = az + sz * t;
      if (!inSight(px, py, pz)) continue;
      const e = g.edges[c.edge];
      const magnet = Math.min(1.2, Math.max(0.35, rig.pixelSize(px, py, pz) * 6));
      const point: Vec3 =
        e.type === "line"
          ? snapOnLineEdge(e, (px - e.mid[0]) * e.dir[0] + (py - e.mid[1]) * e.dir[1] + (pz - e.mid[2]) * e.dir[2], options.snap, magnet)
          : roundPoint([px, py, pz]);
      return { pick: { kind: "edge", edge: c.edge, point }, label: edgeLabel(g, c.edge), readout: "", normal: [0, 0, 1], guides: [] };
    }
    return null;
  };

  const pickAt = (x: number, y: number): Hover | null => {
    const g = geometry;
    if (!g || !solidPicker || !width || !height) return null;
    cursorRay(x, y);
    const edge = pickEdge(x, y);
    solidPicker.ray(origin.x, origin.y, origin.z, dir.x, dir.y, dir.z, part.section, rayA);
    if (edge) {
      // The face the cursor is actually over beside the edge, so "hole here" on an edge lands on that face.
      if (edge.pick.kind === "edge" && rayA.kind === HIT_FACE && rayA.face >= 0 && rayA.face < g.faces.length && g.faces[rayA.face].type === "plane") {
        edge.pick.face = rayA.face;
        edge.pick.facePoint = roundPoint([origin.x + dir.x * rayA.t, origin.y + dir.y * rayA.t, origin.z + dir.z * rayA.t]);
      }
      return edge;
    }
    if (rayA.kind !== HIT_FACE || rayA.face < 0 || rayA.face >= g.faces.length) return null;
    const hit: Vec3 = [origin.x + dir.x * rayA.t, origin.y + dir.y * rayA.t, origin.z + dir.z * rayA.t];
    solidPicker.normalAt(rayA.tri, normal);
    const n: Vec3 = [normal.x, normal.y, normal.z];
    const face = g.faces[rayA.face];
    const frame = frameOf(rayA.face);
    if (face.type === "plane" && frame) {
      const magnet = Math.min(1.2, Math.max(0.35, pixelAt(hit) * 6));
      const snapped = snapOnFace(frame, hit, options.snap, magnet);
      return { pick: { kind: "face", face: rayA.face, point: snapped.point }, label: faceLabel(g, rayA.face, null), readout: snapped.readout, normal: face.n, guides: snapped.guides };
    }
    return { pick: { kind: "face", face: rayA.face, point: roundPoint(hit) }, label: faceLabel(g, rayA.face, { p: hit, n }), readout: "", normal: n, guides: [] };
  };

  // ------------------------------------------------------------------ hover

  const pushSample = (pick: Pick | null): void => {
    const last = sampleCount ? samplePick[(sampleHead + SAMPLE_CAPACITY - 1) % SAMPLE_CAPACITY] : undefined;
    if (last !== undefined && samePick(last, pick)) return;
    sampleTime[sampleHead] = performance.now();
    samplePick[sampleHead] = pick;
    sampleHead = (sampleHead + 1) % SAMPLE_CAPACITY;
    if (sampleCount < SAMPLE_CAPACITY) sampleCount += 1;
  };

  const emitHover = (): void => {
    if (!hoverListeners.size) return;
    const info: HoverInfo = { pick: hover ? clonePick(hover.pick) : null, screen: { x: pointer.x, y: pointer.y }, label: hover ? hover.label : "" };
    for (const cb of hoverListeners) cb(info);
  };

  const isSelected = (pick: Pick) => (pick.kind === "face" ? selection.faces.includes(pick.face) : selection.edges.includes(pick.edge));

  const setHover = (next: Hover | null): void => {
    const prev = hover;
    const targetChanged = (prev?.pick.kind ?? "") !== (next?.pick.kind ?? "") || (prev ? pickIndex(prev.pick) : -1) !== (next ? pickIndex(next.pick) : -1);
    const moved = targetChanged || !prev || !next || !samePoint(prev.pick.point, next.pick.point);
    hover = next;
    if (targetChanged) {
      part.setHoverFace(next && next.pick.kind === "face" ? next.pick.face : -1);
      part.setHoverEdge(next && next.pick.kind === "edge" ? next.pick.edge : -1);
      dirty = true;
    }
    if (moved) {
      if (next && next.pick.kind === "face") aim.show(next.pick.point, next.normal, next.guides, pixelAt(next.pick.point));
      else aim.hide();
      dirty = true;
    }
    if (next) overlay.showChip(pointer.x, pointer.y, next.label, next.readout, isSelected(next.pick));
    else overlay.hideChip();
    pushSample(next ? next.pick : null);
    emitHover();
  };

  const refreshHover = (): void => {
    if (!pointer.inside || pointer.dragging) {
      if (hover) setHover(null);
      else overlay.hideChip();
      return;
    }
    setHover(pickAt(pointer.x, pointer.y));
  };

  // -------------------------------------------------------------- selection

  const applySelection = (next: Selection, notify = true): void => {
    const g = geometry;
    const faces = [...new Set(next.faces)].filter((f) => Number.isInteger(f) && g !== null && f >= 0 && f < g.faces.length);
    const edges = [...new Set(next.edges)].filter((e) => Number.isInteger(e) && g !== null && e >= 0 && e < g.edges.length && !g.edges[e].seam);
    const changed = !sameList(faces, selection.faces) || !sameList(edges, selection.edges);
    selection = { faces, edges };
    part.setSelectedFaces(faces);
    part.setSelectedEdges(edges);
    dirty = true;
    if (hover) overlay.showChip(pointer.x, pointer.y, hover.label, hover.readout, isSelected(hover.pick));
    if (changed && notify) {
      const copy = { faces: [...faces], edges: [...edges] };
      for (const cb of selectionListeners) cb(copy);
    }
  };

  const click = (x: number, y: number, additive: boolean): void => {
    const target = pickAt(x, y);
    if (!target) {
      applySelection({ faces: [], edges: [] });
      return;
    }
    const list = target.pick.kind === "face" ? selection.faces : selection.edges;
    const index = pickIndex(target.pick);
    const has = list.includes(index);
    // A plain click toggles; with shift or ctrl it only ever adds.
    const nextList = has ? (additive ? list : list.filter((i) => i !== index)) : [...list, index];
    applySelection(target.pick.kind === "face" ? { faces: nextList, edges: selection.edges } : { faces: selection.faces, edges: nextList });
  };

  // ------------------------------------------------------------- rendering

  const onCameraMoved = (): void => {
    const cam = rig.camera;
    viewProjection.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
    edgesProjected = false;
    const t = rig.controls.target;
    ground.update(cam, rig.pixelSize(t.x, t.y, t.z));
    if (width && height) {
      // The faint lift in the backdrop stays behind the part.
      const c = rig.centre();
      backdrop.material.uniforms.uCenter.value.set(c.x / width, 1.06 - c.y / height);
    }
    if (options.dimensions && geometry) {
      const { min, max } = geometry;
      dims.update(min, max, cam, rig.pixelSize((min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2), project, overlay);
    }
    if (aim.visible) aim.rescale(pixelAt(aim.position));
    if (pointer.inside) pickDirty = true;
    dirty = true;
  };

  const refreshDimensions = (): void => {
    if (options.dimensions && geometry) onCameraMoved();
    else dims.hide(overlay);
    dirty = true;
  };

  const render = (): void => {
    renderer.render(scene, rig.camera);
    triad.render(renderer, rig.camera, width, height);
  };

  const frame = (now: number): void => {
    if (disposed) return;
    raf = requestAnimationFrame(frame);
    if (!width || !height) return;
    const dt = Math.min(100, Math.max(0, now - lastFrame));
    lastFrame = now;
    const moved = rig.update(now, dt, sceneRadius);
    cameraMoving = moved;
    if (moved) onCameraMoved();
    pulsing = part.update(now);
    if (pulsing) dirty = true;
    if (pickDirty) {
      pickDirty = false;
      refreshHover();
    }
    if (moved || overlay.busy) overlay.update(project, now, moved);
    if (dirty) {
      dirty = false;
      render();
    }
  };

  const resize = (): void => {
    const w = root.clientWidth;
    const h = root.clientHeight;
    if (w === width && h === height) return;
    // A part that was fully in view should still be after the view changes shape.
    const hadView = geometry !== null && width > 0 && height > 0;
    const wasInside = hadView && !rig.overflows(currentBox());
    width = w;
    height = h;
    if (!w || !h) return;
    const ratio = Math.min(2, doc.defaultView?.devicePixelRatio || 1);
    renderer.setPixelRatio(ratio);
    renderer.setSize(w, h, false);
    part.setPixelRatio(ratio);
    backdrop.material.uniforms.uAspect.value = w / h;
    rig.setSize(w, h);
    if (pendingFit) {
      // The part arrived before the element had a size; frame it now.
      pendingFit = false;
      frameView("fit", false);
    } else if (hadView && (framed || (wasInside && rig.overflows(currentBox())))) {
      // At once, not as a glide: the layout itself just jumped, and a window
      // being dragged narrower sends a new size every frame.
      rig.refit(currentBox(), fitPadding(), performance.now(), false);
    }
    dirty = true;
  };

  // ----------------------------------------------------------------- input

  const local = (e: PointerEvent | MouseEvent): { x: number; y: number } => {
    const r = canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };

  const onPointerMove = (e: PointerEvent): void => {
    const p = local(e);
    pointer.x = p.x;
    pointer.y = p.y;
    pointer.inside = true;
    if (pointer.down && !pointer.dragging && Math.hypot(p.x - pointer.downX, p.y - pointer.downY) > SIZES.clickSlopPx) {
      pointer.dragging = true;
      canvas.style.cursor = "grabbing";
    }
    pickDirty = true;
  };

  const onPointerDown = (e: PointerEvent): void => {
    const p = local(e);
    pointer.x = pointer.downX = p.x;
    pointer.y = pointer.downY = p.y;
    pointer.inside = true;
    pointer.down = true;
    pointer.dragging = false;
    pointer.button = e.button;
  };

  const onPointerUp = (e: PointerEvent): void => {
    if (!pointer.down) return;
    const wasDrag = pointer.dragging;
    pointer.down = false;
    pointer.dragging = false;
    canvas.style.cursor = "";
    const p = local(e);
    pointer.x = p.x;
    pointer.y = p.y;
    if (!wasDrag && pointer.button === 0) click(p.x, p.y, e.shiftKey || e.ctrlKey || e.metaKey);
    pickDirty = true;
  };

  const onPointerLeave = (): void => {
    if (pointer.down) return;
    pointer.inside = false;
    pickDirty = true;
  };

  const onPointerCancel = (): void => {
    pointer.down = false;
    pointer.dragging = false;
    pointer.inside = false;
    canvas.style.cursor = "";
    pickDirty = true;
  };

  const onKeyDown = (e: KeyboardEvent): void => {
    if (e.key !== "Escape" || (!selection.faces.length && !selection.edges.length)) return;
    const el = e.target as HTMLElement | null;
    if (el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName))) return;
    applySelection({ faces: [], edges: [] });
  };

  // A tween must give way the moment the wheel or a button takes the view.
  const onWheel = (): void => rig.interrupt();

  canvas.addEventListener("pointermove", onPointerMove);
  canvas.addEventListener("pointerdown", onPointerDown);
  canvas.addEventListener("pointerup", onPointerUp);
  canvas.addEventListener("pointerleave", onPointerLeave);
  canvas.addEventListener("pointercancel", onPointerCancel);
  canvas.addEventListener("wheel", onWheel, { passive: true, capture: true });
  // Three rebuilds its GPU state after a lost context; all that is left to do
  // is allow the restore and draw again.
  const onContextLost = (e: Event): void => e.preventDefault();
  const onContextRestored = (): void => {
    dirty = true;
  };
  canvas.addEventListener("webglcontextlost", onContextLost);
  canvas.addEventListener("webglcontextrestored", onContextRestored);
  doc.addEventListener("keydown", onKeyDown);

  const observer = new ResizeObserver(() => resize());
  observer.observe(root);

  // ------------------------------------------------------------- geometry

  const setGeometry = (g: PartGeometry | null): void => {
    const now = performance.now();
    const old = geometry;
    const next = g && g.triangles.length ? g : null;
    // The very same solid again changes nothing; keep the pointer's memory intact.
    if (next === old) return;

    let faceFrom: Int32Array | null = null;
    let edgeFrom: Int32Array | null = null;
    if (old && next) {
      faceFrom = matchByShape(old.faces, next.faces, (f) => f.c[0], (a, b) =>
        a.type === b.type && close(a.n, b.n, 1e-3) && close(a.c, b.c, 1e-3) && Math.abs(a.area - b.area) <= 1e-3 * Math.max(1, a.area));
      edgeFrom = matchByShape(old.edges, next.edges, (e) => e.mid[0], (a, b) =>
        a.type === b.type && a.seam === b.seam && close(a.mid, b.mid, 1e-3) && Math.abs(a.len - b.len) <= 1e-3 * Math.max(1, a.len));
    }

    geometry = next;
    frames.clear();
    part.setGeometry(next);
    solidPicker = part.solid ? new SolidPicker(part.solid) : null;
    edgePicker = next ? new EdgePicker(next) : null;
    edgesProjected = false;
    ground.fit(next ? next.min : null, next ? next.max : null);
    syncShadow();
    // A mark points at the part as it was.
    overlay.clearMark();
    const b = next ?? EMPTY_BOX;
    sceneRadius = Math.hypot(b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]) / 2;

    if (next) {
      // New faces pulse strongly. A flat face that merely changed outline
      // (the top of a plate that just got a hole) pulses faintly, so the eye
      // goes to what was actually added.
      const pulse = new Map<number, number>();
      const oldPlanes = old ? old.faces.filter((f) => f.type === "plane") : [];
      next.faces.forEach((f, i) => {
        if (faceFrom && faceFrom[i] >= 0) return;
        const reshaped = f.type === "plane" && oldPlanes.some((o) => close(o.n, f.n, 1e-3) && Math.abs((o.c[0] - f.c[0]) * f.n[0] + (o.c[1] - f.c[1]) * f.n[1] + (o.c[2] - f.c[2]) * f.n[2]) < 1e-3);
        pulse.set(i, reshaped ? 0.12 : old ? 0.62 : 0.4);
      });
      part.startPulse(pulse, now);
    }

    // Carry the selection, and the memory of where the cursor rested, across
    // the rebuild wherever the same face or edge still exists.
    const keep: Selection = { faces: [], edges: [] };
    if (faceFrom && edgeFrom) {
      const faceTo = new Map<number, number>();
      faceFrom.forEach((o, i) => o >= 0 && faceTo.set(o, i));
      const edgeTo = new Map<number, number>();
      edgeFrom.forEach((o, i) => o >= 0 && edgeTo.set(o, i));
      for (const f of selection.faces) if (faceTo.has(f)) keep.faces.push(faceTo.get(f) as number);
      for (const e of selection.edges) if (edgeTo.has(e)) keep.edges.push(edgeTo.get(e) as number);
      for (let i = 0; i < SAMPLE_CAPACITY; i++) {
        const s = samplePick[i];
        if (!s) continue;
        const to = s.kind === "face" ? faceTo.get(s.face) : edgeTo.get(s.edge);
        samplePick[i] = to === undefined ? null : s.kind === "face" ? { kind: "face", face: to, point: s.point } : { kind: "edge", edge: to, point: s.point };
      }
    } else {
      sampleCount = 0;
      sampleHead = 0;
    }
    const before = selection;
    selection = { faces: [], edges: [] };
    applySelection(keep, false);
    if (!sameList(before.faces, selection.faces) || !sameList(before.edges, selection.edges)) {
      const copy = { faces: [...selection.faces], edges: [...selection.edges] };
      for (const cb of selectionListeners) cb(copy);
    }

    // The old hover pointed into the old part; look again under the cursor.
    hover = null;
    aim.hide();
    pickDirty = true;

    if (next) {
      if (!width || !height) pendingFit = true;
      else if (!old) frameView("fit", true);
      else {
        // While the framing is ours it follows the part: a plate made longer
        // or a face pulled up stays in the middle, at a size that fits. A view
        // the person set is left alone unless the part no longer fits in it.
        const resized = !samePoint(old.min, next.min) || !samePoint(old.max, next.max);
        if ((framed && resized) || rig.overflows(currentBox())) {
          rig.refit(currentBox(), fitPadding(), now, true);
          framed = true;
        }
      }
    }
    refreshDimensions();
    onCameraMoved();
  };

  // ---------------------------------------------------------------- effects

  const setPadding = (raw: Partial<Inset>): void => {
    const next = cleanPadding(raw);
    const cur = options.padding;
    if (next.top === cur.top && next.right === cur.right && next.bottom === cur.bottom && next.left === cur.left) return;
    const sized = width > 0 && height > 0;
    const hadView = geometry !== null && sized;
    const wasInside = hadView && !rig.overflows(currentBox());
    options.padding = next;
    const now = performance.now();
    rig.setPadding(next, now, sized);
    // The centre always glides to the middle of the new free area. The zoom
    // follows only when the framing was ours, or when a part that was in full
    // view would now be partly covered: a view the person zoomed themselves stays theirs.
    if (hadView && (framed || (wasInside && rig.overflows(currentBox())))) rig.refit(currentBox(), fitPadding(), now, true);
    dirty = true;
  };

  const setOptions = (o: Partial<ViewportOptions>): void => {
    if (o.padding !== undefined) setPadding(o.padding);
    if (o.snap !== undefined && Number.isFinite(o.snap)) options.snap = Math.max(0, o.snap);
    if (o.grid !== undefined) options.grid = o.grid;
    if (o.display !== undefined) options.display = o.display;
    if (o.dimensions !== undefined) options.dimensions = o.dimensions;
    ground.setGridVisible(options.grid);
    part.setDisplay(options.display);
    refreshDimensions();
    pickDirty = pointer.inside;
    dirty = true;
  };

  const applyEffect = (e: UiEffect): void => {
    const now = performance.now();
    switch (e.ui) {
      case "view":
        frameView(e.view as ViewName, width > 0 && height > 0);
        break;
      case "display":
        if (e.mode === "dimensions") setOptions({ dimensions: e.on ?? !options.dimensions });
        else if (e.mode === "grid") setOptions({ grid: e.on ?? !options.grid });
        else setOptions({ display: e.on === false ? "shaded" : e.mode });
        break;
      case "section":
        part.setSection(e.on ? e.axis ?? "x" : null, rig.camera.position);
        syncShadow();
        pickDirty = pointer.inside;
        break;
      case "zoom":
        rig.zoom(e.dir, now);
        framed = false;
        break;
      case "spin":
        rig.setSpin(e.on);
        break;
      case "orbit": {
        // The part turns the way that was said: "left" moves the camera to the right, around it.
        const rad = (e.deg * Math.PI) / 180;
        const turn = e.dir === "left" ? rad : e.dir === "right" ? -rad : 0;
        // "Up" tips the near side up, so more of the underside shows: the camera goes down.
        const tilt = e.dir === "down" ? rad : e.dir === "up" ? -rad : 0;
        // A view the app framed stays framed from the new side; a view the person zoomed stays theirs.
        rig.orbit(turn, tilt, framed && width > 0 && height > 0 ? currentBox() : null, fitPadding(), now);
        break;
      }
      case "mark":
        overlay.setMark(e.at, e.from, e.to, e.label, now);
        overlay.update(project, now, true);
        break;
      case "clearSelection":
        applySelection({ faces: [], edges: [] });
        break;
      case "selectEdges":
        applySelection({ faces: selection.faces, edges: e.edges });
        break;
    }
    dirty = true;
  };

  const getPointer = (windowMs?: number): PointerContext => {
    const sel = { faces: [...selection.faces], edges: [...selection.edges] };
    const g = geometry;
    const valid = (p: Pick | null): p is Pick => p !== null && g !== null && (p.kind === "face" ? p.face < g.faces.length : p.edge < g.edges.length);
    if (!windowMs || windowMs <= 0) return { hover: hover && valid(hover.pick) ? clonePick(hover.pick) : null, selection: sel };

    const now = performance.now();
    const start = now - windowMs;
    // Dwell is time, weighted so that recent time counts for more: within one
    // window the place pointed at for this sentence must beat a longer rest
    // left over from the sentence before. Each target collects its weighted
    // time, and remembers which of its samples to report.
    const tau = windowMs / 2;
    const dwell = new Map<string, { total: number; pick: Pick; weight: number; rested: boolean }>();
    for (let i = 0; i < sampleCount; i++) {
      const at = (sampleHead + SAMPLE_CAPACITY - sampleCount + i) % SAMPLE_CAPACITY;
      const from = Math.max(sampleTime[at], start);
      const until = i + 1 < sampleCount ? sampleTime[(at + 1) % SAMPLE_CAPACITY] : now;
      const held = until - from;
      const pick = samplePick[at];
      if (held <= 0 || !valid(pick)) continue;
      const weight = tau * (Math.exp(-(now - until) / tau) - Math.exp(-(now - from) / tau));
      const rested = held >= REST_MS;
      const k = `${pick.kind}:${pickIndex(pick)}`;
      const entry = dwell.get(k);
      if (!entry) dwell.set(k, { total: weight, pick, weight, rested });
      else {
        entry.total += weight;
        // Where the cursor rested wins; if it never rested, the latest point does.
        if (rested ? !entry.rested || weight >= entry.weight : !entry.rested) {
          entry.pick = pick;
          entry.weight = weight;
          entry.rested = rested;
        }
      }
    }
    let best: { total: number; pick: Pick } | null = null;
    for (const entry of dwell.values()) if (!best || entry.total > best.total) best = entry;
    return { hover: best ? clonePick(best.pick) : null, selection: sel };
  };

  const snapshot = (): string => {
    if (!width || !height) return "";
    rig.camera.updateMatrixWorld();
    render();
    // Read back in the same task as the render: the drawing buffer is not kept.
    const out = doc.createElement("canvas");
    out.width = canvas.width;
    out.height = canvas.height;
    const ctx = out.getContext("2d");
    if (!ctx) return canvas.toDataURL("image/png");
    ctx.drawImage(canvas, 0, 0);
    overlay.paint(ctx, canvas.width / width);
    return out.toDataURL("image/png");
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    cancelAnimationFrame(raf);
    observer.disconnect();
    canvas.removeEventListener("pointermove", onPointerMove);
    canvas.removeEventListener("pointerdown", onPointerDown);
    canvas.removeEventListener("pointerup", onPointerUp);
    canvas.removeEventListener("pointerleave", onPointerLeave);
    canvas.removeEventListener("pointercancel", onPointerCancel);
    canvas.removeEventListener("wheel", onWheel, { capture: true });
    canvas.removeEventListener("webglcontextlost", onContextLost);
    canvas.removeEventListener("webglcontextrestored", onContextRestored);
    doc.removeEventListener("keydown", onKeyDown);
    hoverListeners.clear();
    selectionListeners.clear();
    rig.dispose();
    part.dispose();
    ground.dispose();
    dims.dispose();
    aim.dispose();
    triad.dispose();
    overlay.dispose();
    backdrop.geometry.dispose();
    backdrop.material.dispose();
    environment.dispose();
    pmrem.dispose();
    renderer.dispose();
    renderer.forceContextLoss();
    root.remove();
  };

  rig.onGrab = () => {
    dirty = true;
  };
  rig.onUserMove = () => {
    framed = false;
  };
  ground.setGridVisible(options.grid);
  part.setDisplay(options.display);
  resize();
  onCameraMoved();
  raf = requestAnimationFrame(frame);

  const api: ViewportApi = {
    setGeometry,
    applyEffect,
    getPointer,
    getSelection: () => ({ faces: [...selection.faces], edges: [...selection.edges] }),
    setSelection: (sel) => applySelection({ faces: sel.faces ?? [], edges: sel.edges ?? [] }),
    setOptions,
    getOptions: () => ({ ...options, padding: { ...options.padding } }),
    onHover: (cb) => {
      hoverListeners.add(cb);
      return () => {
        hoverListeners.delete(cb);
      };
    },
    onSelection: (cb) => {
      selectionListeners.add(cb);
      return () => {
        selectionListeners.delete(cb);
      };
    },
    flashAt: (point, label) => {
      const now = performance.now();
      overlay.flash(point, label, now);
      // Placed at once, so the ripple never shows for a frame in the corner.
      overlay.update(project, now, true);
    },
    highlightFaces: (faces) => {
      const g = geometry;
      part.setStepFaces(g ? faces.filter((f) => Number.isInteger(f) && f >= 0 && f < g.faces.length) : []);
      dirty = true;
    },
    setLint: (faces, edges, focus) => {
      part.setLint(faces ?? [], edges ?? [], focus ?? []);
      dirty = true;
    },
    passPulse: () => {
      part.passPulse(performance.now());
      dirty = true;
    },
    snapshot,
    resize,
    dispose,
  };
  const debug: ViewportDebug = {
    project: (point) => {
      const out = project(point, { x: 0, y: 0, visible: false });
      return { x: out.x, y: out.y, visible: out.visible };
    },
    pickAt: (x, y) => {
      const h = pickAt(x, y);
      return h ? { pick: clonePick(h.pick), label: h.label, readout: h.readout } : null;
    },
    camera: () => {
      const c = rig.camera.position;
      const t = rig.controls.target;
      return { position: [c.x, c.y, c.z], target: [t.x, t.y, t.z], distance: rig.distance };
    },
    settled: () => !rig.animating && !rig.spinning && !cameraMoving && !pulsing && !pickDirty && !dirty,
  };
  Object.defineProperty(api, "debug", { value: debug, enumerable: false });
  return api;
};

export default createViewport;
