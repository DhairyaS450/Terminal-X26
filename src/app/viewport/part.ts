// The solid itself: one lit mesh whose faces can be tinted through a tiny
// per-face texture, the B-rep outline, and the section cut with its cap.

import {
  AlwaysStencilFunc, BackSide, BufferAttribute, BufferGeometry, DataTexture, DecrementWrapStencilOp, DoubleSide, FrontSide, Group,
  IncrementWrapStencilOp, Mesh, MeshBasicMaterial, MeshStandardMaterial, NearestFilter, NotEqualStencilFunc, Plane, PlaneGeometry,
  ReplaceStencilOp, RGBAFormat, ShaderMaterial, UnsignedByteType, Vector3, Color,
} from "three";
import type { WebGLRenderer } from "three";
import type { LineMaterial } from "three/examples/jsm/lines/LineMaterial.js";
import { LineSegments2 } from "three/examples/jsm/lines/LineSegments2.js";
import type { FaceMeta, PartGeometry, Vec3 } from "../../core/types";
import type { DisplayMode } from "../viewport-api";
import { FatLines, lineMaterial, staticLines } from "./fatlines";
import type { SectionPlane, SolidArrays } from "./pick";
import { HEX, RGB, SIZES } from "./theme";

const TINT_WIDTH = 64;

// Draw order. The stencil passes and the cap must come before the solid so
// the outline can be depth-tested against both.
const ORDER = { stencil: 1, cap: 1.5, solid: 2, ghostEdges: 3, edges: 4, capOutline: 4.5, selected: 5, hover: 6 };

interface EdgeLook {
  color: number;
  sharp: number;
  smooth: number;
  ghost: number;
}

const EDGE_LOOK: Record<DisplayMode, EdgeLook> = {
  shaded: { color: HEX.edgeDark, sharp: 0.88, smooth: 0.26, ghost: 0 },
  xray: { color: HEX.edgeLight, sharp: 0.95, smooth: 0.3, ghost: 0.3 },
  wireframe: { color: HEX.edgeLight, sharp: 0.95, smooth: 0.34, ghost: 0.24 },
};

/** Give every face its own vertices so a per-vertex face id is unambiguous. */
function solidArrays(g: PartGeometry): { solid: SolidArrays; faceOfVertex: Float32Array } {
  const vertexCount = g.vertices.length / 3;
  const owner = new Int32Array(vertexCount).fill(-1);
  let shared = false;
  outer: for (const group of g.faceGroups) {
    for (let i = group.start; i < group.start + group.count; i++) {
      const v = g.triangles[i];
      if (owner[v] !== -1 && owner[v] !== group.face) {
        shared = true;
        break outer;
      }
      owner[v] = group.face;
    }
  }
  const groups = g.faceGroups.map((x) => ({ start: x.start, count: x.count, face: x.face }));
  if (!shared) {
    const faceOfVertex = new Float32Array(vertexCount);
    // A face the kernel could not identify gets an id past the end, which is never tinted.
    for (let v = 0; v < vertexCount; v++) faceOfVertex[v] = owner[v] >= 0 ? owner[v] : g.faces.length;
    return { solid: { positions: g.vertices, normals: g.normals, index: g.triangles, groups }, faceOfVertex };
  }
  // Rare: the mesher welded vertices across faces. Unweld by expanding the index.
  const n = g.triangles.length;
  const positions = new Float32Array(n * 3);
  const normals = new Float32Array(n * 3);
  const index = new Uint32Array(n);
  const faceOfVertex = new Float32Array(n).fill(g.faces.length);
  for (let i = 0; i < n; i++) {
    const v = g.triangles[i] * 3;
    positions.set(g.vertices.subarray(v, v + 3), i * 3);
    normals.set(g.normals.subarray(v, v + 3), i * 3);
    index[i] = i;
  }
  for (const group of groups) {
    for (let i = group.start; i < group.start + group.count; i++) faceOfVertex[i] = group.face >= 0 ? group.face : g.faces.length;
  }
  return { solid: { positions, normals, index, groups }, faceOfVertex };
}

/**
 * Which edges are smooth joins (a fillet running into a flat) rather than
 * corners. Both faces have a mesh vertex at the edge; if their normals agree
 * there, the surface does not crease.
 */
function smoothEdges(g: PartGeometry, solid: SolidArrays): Uint8Array {
  const smooth = new Uint8Array(g.edges.length);
  const p = solid.positions;
  const count = p.length / 3;
  if (!count) return smooth;
  let size = 1;
  while (size < count * 2) size <<= 1;
  const heads = new Int32Array(size).fill(-1);
  const next = new Int32Array(count);
  const q = (x: number) => Math.round(x * 1000);
  const hash = (x: number, y: number, z: number) => ((Math.imul(q(x), 73856093) ^ Math.imul(q(y), 19349663) ^ Math.imul(q(z), 83492791)) >>> 0) & (size - 1);
  for (let v = 0; v < count; v++) {
    const h = hash(p[v * 3], p[v * 3 + 1], p[v * 3 + 2]);
    next[v] = heads[h];
    heads[h] = v;
  }
  const n = solid.normals;
  for (const eg of g.edgeGroups) {
    if (eg.edge < 0 || eg.edge >= g.edges.length || eg.count < 2) continue;
    // A point in the middle of the polyline, away from the corners at its ends.
    const i = (eg.start + ((eg.count >> 2) << 1) + 1) * 3;
    const x = g.lines[i], y = g.lines[i + 1], z = g.lines[i + 2];
    let found = 0;
    let nx = 0, ny = 0, nz = 0;
    let agree = true;
    for (let v = heads[hash(x, y, z)]; v !== -1; v = next[v]) {
      if (Math.abs(p[v * 3] - x) > 2e-3 || Math.abs(p[v * 3 + 1] - y) > 2e-3 || Math.abs(p[v * 3 + 2] - z) > 2e-3) continue;
      if (found === 0) {
        nx = n[v * 3];
        ny = n[v * 3 + 1];
        nz = n[v * 3 + 2];
      } else if (nx * n[v * 3] + ny * n[v * 3 + 1] + nz * n[v * 3 + 2] < 0.99) {
        agree = false;
        break;
      }
      found += 1;
    }
    if (agree && found >= 2) smooth[eg.edge] = 1;
  }
  return smooth;
}

function edgePositions(g: PartGeometry, keep: (edge: number) => boolean): Float32Array {
  let points = 0;
  for (const eg of g.edgeGroups) if (eg.edge >= 0 && keep(eg.edge)) points += eg.count & ~1;
  const out = new Float32Array(points * 3);
  let o = 0;
  for (const eg of g.edgeGroups) {
    if (eg.edge < 0 || !keep(eg.edge)) continue;
    const len = (eg.count & ~1) * 3;
    out.set(g.lines.subarray(eg.start * 3, eg.start * 3 + len), o);
    o += len;
  }
  return out;
}

/**
 * A thick coloured redraw of some edges. Three passes: a faint one that shows
 * through the solid so hidden picks are still accounted for, a dark casing so
 * the colour holds against bright metal, and the colour itself.
 */
/** The colour a pocket floor is shaded towards. */
const DEPTH_SHADE = [28, 32, 40] as const;

class EdgeHighlight {
  private readonly ghost: FatLines;
  private readonly casing: FatLines;
  private readonly core: FatLines;

  constructor(color: number, casing: number, width: number, order: number) {
    this.ghost = new FatLines({ color, width, opacity: 0.24, depthTest: false, renderOrder: order }, 64);
    this.casing = new FatLines({ color: casing, width: width + 3, opacity: 0.6, renderOrder: order + 0.1, lift: true }, 64);
    this.core = new FatLines({ color, width, renderOrder: order + 0.2, lift: true }, 64);
  }

  get objects(): LineSegments2[] {
    return [this.ghost.object, this.casing.object, this.core.object];
  }

  get materials(): LineMaterial[] {
    return [this.ghost.material, this.casing.material, this.core.material];
  }

  set(g: PartGeometry | null, edges: number[]): void {
    const passes = [this.ghost, this.casing, this.core];
    for (const pass of passes) pass.begin();
    if (g && edges.length) {
      const wanted = new Set(edges);
      for (const eg of g.edgeGroups) {
        if (!wanted.has(eg.edge)) continue;
        for (const pass of passes) pass.copy(g.lines, eg.start, eg.count);
      }
    }
    for (const pass of passes) pass.end();
  }

  dispose(): void {
    this.ghost.dispose();
    this.casing.dispose();
    this.core.dispose();
  }
}

const CAP_VERTEX = /* glsl */ `
  void main() {
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

// A warm, flat cut face with a fine drafting hatch, drawn in screen space so
// it stays even at any zoom.
const CAP_FRAGMENT = /* glsl */ `
  uniform vec3 uColor;
  uniform vec3 uHatch;
  uniform float uPixelRatio;
  void main() {
    float d = (gl_FragCoord.x + gl_FragCoord.y) / uPixelRatio;
    float line = 1.0 - smoothstep(0.55, 1.15, abs(mod(d, 7.0) - 3.5));
    gl_FragColor = vec4(mix(uColor, uHatch, line * 0.55), 1.0);
    #include <colorspace_fragment>
  }
`;

export class PartView {
  readonly group = new Group();
  geometry: PartGeometry | null = null;
  solid: SolidArrays | null = null;
  /** The live cut, in the form the picker understands. Null when off. */
  section: SectionPlane | null = null;

  private mesh: Mesh<BufferGeometry, MeshStandardMaterial> | null = null;
  private readonly material: MeshStandardMaterial;
  private tintData = new Uint8Array(TINT_WIDTH * 4);
  private tint: DataTexture;
  private readonly tintUniform: { value: DataTexture };

  private sharp: LineSegments2 | null = null;
  private smooth: LineSegments2 | null = null;
  private sharpGhost: LineSegments2 | null = null;
  private readonly sharpMaterial: LineMaterial;
  private readonly smoothMaterial: LineMaterial;
  private readonly ghostMaterial: LineMaterial;
  private readonly hoverEdge = new EdgeHighlight(HEX.accent, HEX.accentCasing, SIZES.hoverEdgeWidth, ORDER.hover);
  /** The boundary of the face under the cursor: hover is an outline, so an amber flood can only mean "this just changed". */
  private readonly hoverOutline = new EdgeHighlight(HEX.accent, HEX.accentCasing, SIZES.hoverOutlineWidth, ORDER.hover - 0.5);
  /** The edges of the faces a step hovered in the list made. */
  private readonly stepOutline = new EdgeHighlight(HEX.step, HEX.selectCasing, SIZES.hoverOutlineWidth, ORDER.selected - 0.5);
  private readonly selectedEdges = new EdgeHighlight(HEX.select, HEX.selectCasing, SIZES.selectedEdgeWidth, ORDER.selected);
  /** The outline of what the hardware linter fails: sharp corners, tight holes. Signal red over a dark casing. */
  private readonly lintEdges = new EdgeHighlight(HEX.lintBad, HEX.lintBadCasing, SIZES.selectedEdgeWidth, ORDER.selected - 0.25);

  private readonly plane = new Plane(new Vector3(-1, 0, 0), 0);
  private readonly clip: Plane[];
  private readonly stencilBack: MeshBasicMaterial;
  private readonly stencilFront: MeshBasicMaterial;
  private readonly capMaterial: ShaderMaterial;
  private stencilMeshes: Mesh[] = [];
  private readonly cap: Mesh<PlaneGeometry, ShaderMaterial>;
  private readonly capOutline: FatLines;
  private sectionAxis: "x" | "y" | "z" | null = null;
  private sectionSign = 1;

  private display: DisplayMode = "shaded";
  private hoverFace = -1;
  private selectedFaces = new Set<number>();
  private stepFaces = new Set<number>();
  private pulse: { faces: Map<number, number>; t0: number; rgb: readonly [number, number, number]; ms: number } | null = null;
  /** Faces the hardware linter fails, and the ones of the finding in focus (glow stronger). */
  private lintFaces = new Set<number>();
  private lintFocus = new Set<number>();

  constructor() {
    this.clip = [this.plane];
    this.tint = this.makeTint(this.tintData, 1);
    this.tintUniform = { value: this.tint };
    this.material = new MeshStandardMaterial({
      color: HEX.part,
      // Mostly diffuse: a mirror-like metal shows one patch of the studio per flat face,
      // so brightness would follow the camera instead of the shape.
      metalness: 0.35,
      roughness: 0.55,
      envMapIntensity: 0.6,
      polygonOffset: true,
      polygonOffsetFactor: 1.5,
      polygonOffsetUnits: 1.5,
    });
    const tintUniform = this.tintUniform;
    this.material.onBeforeCompile = (shader) => {
      shader.uniforms.uTint = tintUniform;
      shader.vertexShader = shader.vertexShader
        .replace("#include <common>", "#include <common>\nattribute float aFace;\nuniform highp sampler2D uTint;\nvarying vec4 vTint;")
        .replace(
          "#include <begin_vertex>",
          "#include <begin_vertex>\n{ int fi = int(aFace + 0.5); int tw = textureSize(uTint, 0).x; vTint = texelFetch(uTint, ivec2(fi % tw, fi / tw), 0); }",
        );
      // Mixed in after tone mapping so hover yellow and selection cobalt are the
      // exact interface colours whatever the lighting does.
      shader.fragmentShader = shader.fragmentShader
        .replace("#include <common>", "#include <common>\nvarying vec4 vTint;")
        .replace(
          "#include <colorspace_fragment>",
          "#include <colorspace_fragment>\ngl_FragColor.rgb = mix(gl_FragColor.rgb, vTint.rgb, vTint.a);\ngl_FragColor.a = max(gl_FragColor.a, vTint.a * 0.9);",
        );
    };

    this.sharpMaterial = lineMaterial({ color: HEX.edgeDark, width: SIZES.edgeWidth, opacity: 0.88 });
    this.smoothMaterial = lineMaterial({ color: HEX.edgeDark, width: 1, opacity: 0.26 });
    this.ghostMaterial = lineMaterial({ color: HEX.edgeLight, width: 1, opacity: 0.25, depthTest: false });
    for (const m of [this.sharpMaterial, this.smoothMaterial, this.ghostMaterial]) m.clippingPlanes = null;

    const stencil = (side: typeof BackSide | typeof FrontSide, op: typeof IncrementWrapStencilOp | typeof DecrementWrapStencilOp) =>
      new MeshBasicMaterial({
        side,
        depthWrite: false,
        depthTest: false,
        colorWrite: false,
        stencilWrite: true,
        stencilFunc: AlwaysStencilFunc,
        stencilFail: op,
        stencilZFail: op,
        stencilZPass: op,
        clippingPlanes: this.clip,
      });
    this.stencilBack = stencil(BackSide, IncrementWrapStencilOp);
    this.stencilFront = stencil(FrontSide, DecrementWrapStencilOp);

    this.capMaterial = new ShaderMaterial({
      vertexShader: CAP_VERTEX,
      fragmentShader: CAP_FRAGMENT,
      uniforms: {
        // The cut face is signal red with a darker hatch, like a section on a drawing.
        uColor: { value: new Color(0xd42c16) },
        uHatch: { value: new Color(0x7a170a) },
        uPixelRatio: { value: 1 },
      },
      side: DoubleSide,
      stencilWrite: true,
      stencilRef: 0,
      stencilFunc: NotEqualStencilFunc,
      stencilFail: ReplaceStencilOp,
      stencilZFail: ReplaceStencilOp,
      stencilZPass: ReplaceStencilOp,
      polygonOffset: true,
      polygonOffsetFactor: 1,
      polygonOffsetUnits: 1,
    });
    this.cap = new Mesh(new PlaneGeometry(1, 1), this.capMaterial);
    this.cap.renderOrder = ORDER.cap;
    this.cap.visible = false;
    // Leave the stencil clean for the next frame.
    this.cap.onAfterRender = (renderer: WebGLRenderer) => renderer.clearStencil();
    this.capOutline = new FatLines({ color: HEX.edgeDark, width: 1.6, opacity: 0.95, renderOrder: ORDER.capOutline }, 256);

    this.group.add(this.cap, this.capOutline.object, ...this.lintEdges.objects, ...this.selectedEdges.objects, ...this.hoverOutline.objects, ...this.stepOutline.objects, ...this.hoverEdge.objects);
  }

  private makeTint(data: Uint8Array, rows: number): DataTexture {
    const tex = new DataTexture(data, TINT_WIDTH, rows, RGBAFormat, UnsignedByteType);
    tex.magFilter = NearestFilter;
    tex.minFilter = NearestFilter;
    tex.generateMipmaps = false;
    tex.needsUpdate = true;
    return tex;
  }

  setPixelRatio(ratio: number): void {
    this.capMaterial.uniforms.uPixelRatio.value = ratio;
  }

  setEnvironmentIntensity(value: number): void {
    this.material.envMapIntensity = value;
  }

  // ------------------------------------------------------------- geometry

  setGeometry(g: PartGeometry | null): void {
    this.disposeGeometry();
    this.geometry = g;
    this.solid = null;
    this.hoverFace = -1;
    this.selectedFaces.clear();
    this.pulse = null;
    this.hoverEdge.set(null, []);
    this.hoverOutline.set(null, []);
    this.stepOutline.set(null, []);
    this.stepFaces.clear();
    this.selectedEdges.set(null, []);
    // Face numbers belong to the solid they were found on; the shell sends the new solid's findings next.
    this.lintFaces.clear();
    this.lintFocus.clear();
    this.lintEdges.set(null, []);
    if (!g || g.triangles.length === 0) {
      this.geometry = null;
      this.applySection();
      return;
    }

    const { solid, faceOfVertex } = solidArrays(g);
    this.solid = solid;
    const buffer = new BufferGeometry();
    buffer.setAttribute("position", new BufferAttribute(solid.positions, 3));
    buffer.setAttribute("normal", new BufferAttribute(solid.normals, 3));
    buffer.setAttribute("aFace", new BufferAttribute(faceOfVertex, 1));
    buffer.setIndex(new BufferAttribute(solid.index, 1));
    buffer.computeBoundingSphere();
    buffer.computeBoundingBox();

    const rows = Math.max(1, Math.ceil((g.faces.length + 1) / TINT_WIDTH));
    if (rows * TINT_WIDTH * 4 !== this.tintData.length) {
      this.tint.dispose();
      this.tintData = new Uint8Array(rows * TINT_WIDTH * 4);
      this.tint = this.makeTint(this.tintData, rows);
      this.tintUniform.value = this.tint;
    } else {
      this.tintData.fill(0);
      this.tint.needsUpdate = true;
    }

    this.mesh = new Mesh(buffer, this.material);
    this.mesh.renderOrder = ORDER.solid;
    this.group.add(this.mesh);

    const back = new Mesh(buffer, this.stencilBack);
    const front = new Mesh(buffer, this.stencilFront);
    back.renderOrder = front.renderOrder = ORDER.stencil;
    this.stencilMeshes = [back, front];
    this.group.add(back, front);

    const smooth = smoothEdges(g, solid);
    const visible = (e: number) => e < g.edges.length && !g.edges[e].seam;
    const sharpPositions = edgePositions(g, (e) => visible(e) && !smooth[e]);
    const smoothPositions = edgePositions(g, (e) => visible(e) && smooth[e] === 1);
    if (sharpPositions.length) {
      this.sharp = staticLines(sharpPositions, this.sharpMaterial, ORDER.edges);
      // The see-through pass draws the same buffer again without a depth test.
      this.sharpGhost = new LineSegments2(this.sharp.geometry, this.ghostMaterial);
      this.sharpGhost.renderOrder = ORDER.ghostEdges;
      this.group.add(this.sharpGhost, this.sharp);
    }
    if (smoothPositions.length) {
      this.smooth = staticLines(smoothPositions, this.smoothMaterial, ORDER.edges);
      this.group.add(this.smooth);
    }
    this.applyDisplay();
    this.applySection();
  }

  private disposeGeometry(): void {
    if (this.mesh) {
      this.group.remove(this.mesh, ...this.stencilMeshes);
      this.mesh.geometry.dispose();
      this.mesh = null;
      this.stencilMeshes = [];
    }
    for (const lines of [this.sharp, this.smooth, this.sharpGhost]) {
      if (!lines) continue;
      this.group.remove(lines);
      // The ghost pass shares the sharp outline's geometry.
      if (lines !== this.sharpGhost) lines.geometry.dispose();
    }
    this.sharp = this.smooth = this.sharpGhost = null;
  }

  // -------------------------------------------------------------- display

  setDisplay(mode: DisplayMode): void {
    this.display = mode;
    this.applyDisplay();
    this.writeTint();
  }

  private applyDisplay(): void {
    const mode = this.display;
    const m = this.material;
    const look = EDGE_LOOK[mode];
    const solid = mode === "shaded";
    if (m.transparent === solid) m.needsUpdate = true;
    m.transparent = !solid;
    m.opacity = mode === "shaded" ? 1 : mode === "xray" ? 0.34 : 0.05;
    // Still writing depth keeps the nearer outline crisp over the ghosted far side.
    m.depthWrite = true;
    this.sharpMaterial.color.setHex(look.color);
    this.sharpMaterial.opacity = look.sharp;
    this.smoothMaterial.color.setHex(look.color);
    this.smoothMaterial.opacity = look.smooth;
    this.ghostMaterial.opacity = look.ghost;
    if (this.sharpGhost) this.sharpGhost.visible = look.ghost > 0;
  }

  // -------------------------------------------------------------- section

  /**
   * Cut the part through the middle of its bounding box. The half nearer the
   * camera is removed, so the cut face always opens toward the viewer.
   */
  setSection(axis: "x" | "y" | "z" | null, cameraPosition?: Vector3): void {
    if (axis && this.geometry && cameraPosition) {
      const i = axis === "x" ? 0 : axis === "y" ? 1 : 2;
      const mid = (this.geometry.min[i] + this.geometry.max[i]) / 2;
      this.sectionSign = cameraPosition.getComponent(i) >= mid ? 1 : -1;
    } else if (axis && axis !== this.sectionAxis) {
      this.sectionSign = axis === "y" ? -1 : 1;
    }
    this.sectionAxis = axis;
    this.applySection();
  }

  get sectionOn(): boolean {
    return this.sectionAxis !== null;
  }

  /** The box around what is left standing, for the ground shadow. */
  keptBox(min: Vec3, max: Vec3): void {
    const g = this.geometry;
    if (!g) return;
    for (let i = 0; i < 3; i++) {
      min[i] = g.min[i];
      max[i] = g.max[i];
    }
    if (!this.section || this.sectionAxis === null) return;
    const i = this.sectionAxis === "x" ? 0 : this.sectionAxis === "y" ? 1 : 2;
    const mid = (g.min[i] + g.max[i]) / 2;
    if (this.sectionSign > 0) max[i] = mid;
    else min[i] = mid;
  }

  private applySection(): void {
    const g = this.geometry;
    const on = this.sectionAxis !== null && g !== null && this.solid !== null;
    const planes = on ? this.clip : null;
    const mats = [this.material, this.sharpMaterial, this.smoothMaterial, this.ghostMaterial, ...this.hoverEdge.materials, ...this.hoverOutline.materials, ...this.stepOutline.materials, ...this.selectedEdges.materials, ...this.lintEdges.materials];
    for (const m of mats) {
      if ((m.clippingPlanes === null) !== (planes === null)) m.needsUpdate = true;
      m.clippingPlanes = planes;
    }
    for (const s of this.stencilMeshes) s.visible = on;
    this.cap.visible = on;
    if (!on || !g || !this.solid) {
      this.section = null;
      this.capOutline.clear();
      return;
    }
    const i = this.sectionAxis === "x" ? 0 : this.sectionAxis === "y" ? 1 : 2;
    const mid = (g.min[i] + g.max[i]) / 2;
    const s = this.sectionSign;
    // Keep the half away from the viewer: n . p + c >= 0 survives.
    this.plane.normal.set(i === 0 ? -s : 0, i === 1 ? -s : 0, i === 2 ? -s : 0);
    this.plane.constant = s * mid;
    this.section = { nx: this.plane.normal.x, ny: this.plane.normal.y, nz: this.plane.normal.z, c: this.plane.constant };

    const cx = (g.min[0] + g.max[0]) / 2, cy = (g.min[1] + g.max[1]) / 2, cz = (g.min[2] + g.max[2]) / 2;
    const size = Math.hypot(g.max[0] - g.min[0], g.max[1] - g.min[1], g.max[2] - g.min[2]) * 2 + 10;
    this.cap.position.set(i === 0 ? mid : cx, i === 1 ? mid : cy, i === 2 ? mid : cz);
    this.cap.scale.set(size, size, 1);
    if (i === 0) this.cap.rotation.set(0, Math.PI / 2, 0);
    else if (i === 1) this.cap.rotation.set(Math.PI / 2, 0, 0);
    else this.cap.rotation.set(0, 0, 0);
    this.buildCapOutline(i, mid);
  }

  /** The outline of the cut: every triangle the plane passes through contributes one segment. */
  private buildCapOutline(axis: number, at: number): void {
    const solid = this.solid;
    if (!solid) return;
    const p = solid.positions;
    const idx = solid.index;
    const lines = this.capOutline.begin();
    const pts = [0, 0, 0, 0, 0, 0];
    for (let t = 0; t < idx.length; t += 3) {
      const a = idx[t] * 3, b = idx[t + 1] * 3, c = idx[t + 2] * 3;
      const da = p[a + axis] - at, db = p[b + axis] - at, dc = p[c + axis] - at;
      if ((da > 0 && db > 0 && dc > 0) || (da < 0 && db < 0 && dc < 0)) continue;
      let n = 0;
      for (let e = 0; e < 3 && n < 2; e++) {
        const i0 = e === 0 ? a : e === 1 ? b : c;
        const i1 = e === 0 ? b : e === 1 ? c : a;
        const d0 = e === 0 ? da : e === 1 ? db : dc;
        const d1 = e === 0 ? db : e === 1 ? dc : da;
        if ((d0 > 0) === (d1 > 0)) continue;
        const k = d0 / (d0 - d1);
        pts[n * 3] = p[i0] + (p[i1] - p[i0]) * k;
        pts[n * 3 + 1] = p[i0 + 1] + (p[i1 + 1] - p[i0 + 1]) * k;
        pts[n * 3 + 2] = p[i0 + 2] + (p[i1 + 2] - p[i0 + 2]) * k;
        n += 1;
      }
      if (n === 2) lines.segment(pts[0], pts[1], pts[2], pts[3], pts[4], pts[5]);
    }
    lines.end();
  }

  // ------------------------------------------------------- hover + select

  private writeTint(): void {
    const g = this.geometry;
    if (!g) return;
    const d = this.tintData;
    d.fill(0);
    const put = (face: number, rgb: readonly [number, number, number], alpha: number) => {
      if (face < 0 || face >= g.faces.length || alpha <= 0) return;
      const o = face * 4;
      // "Over" compositing of this layer on what the face already carries.
      const a0 = d[o + 3] / 255;
      const a = alpha + a0 * (1 - alpha);
      for (let k = 0; k < 3; k++) d[o + k] = Math.round((rgb[k] * alpha + d[o + k] * a0 * (1 - alpha)) / a);
      d[o + 3] = Math.round(a * 255);
    };
    // Floors below the top read as depth: the deeper, the darker.
    if (this.display === "shaded") {
      const span = Math.max(1, g.max[2] - g.min[2]);
      const flat = g.faces.filter((f) => f.type === "plane" && Math.abs(f.n[2]) >= 0.9);
      const outer = flat.filter((f) => (f.n[2] > 0 ? g.max[2] - f.c[2] : f.c[2] - g.min[2]) <= 0.05);
      const within = (a: FaceMeta, b: FaceMeta) => a.min[0] >= b.min[0] - 0.01 && a.max[0] <= b.max[0] + 0.01 && a.min[1] >= b.min[1] - 0.01 && a.max[1] <= b.max[1] + 0.01;
      g.faces.forEach((f, i) => {
        if (f.type !== "plane" || Math.abs(f.n[2]) < 0.9) return;
        // Up-facing floors below the top, and down-facing ceilings of a pocket cut from underneath,
        // but only inside the outline of the outer face: the foot of an L-bracket is not a pocket.
        const inset = f.n[2] > 0 ? g.max[2] - f.c[2] : f.c[2] - g.min[2];
        if (inset <= 0.05 || !outer.some((o) => Math.sign(o.n[2]) === Math.sign(f.n[2]) && within(f, o))) return;
        put(i, DEPTH_SHADE, 0.14 + 0.22 * Math.min(1, inset / span));
      });
    }
    // What the hardware linter fails glows red under hover and selection, so pointing at it still reads.
    for (const f of this.lintFaces) put(f, RGB.lintBad, this.lintFocus.size ? (this.lintFocus.has(f) ? 0.72 : 0.3) : 0.55);
    if (this.pulse) for (const [f, strength] of this.pulse.faces) put(f, this.pulse.rgb, strength * this.pulseLevel);
    for (const f of this.stepFaces) put(f, RGB.step, 0.5);
    if (!this.selectedFaces.has(this.hoverFace)) put(this.hoverFace, RGB.accent, 0.13);
    // Cyan and amber mix to a muddy green, so a selected face stays cyan under
    // the cursor and only brightens.
    for (const f of this.selectedFaces) put(f, RGB.select, f === this.hoverFace ? 0.56 : 0.44);
    this.tint.needsUpdate = true;
  }

  private pulseLevel = 0;

  setHoverFace(face: number): void {
    if (face === this.hoverFace) return;
    this.hoverFace = face;
    const g = this.geometry;
    this.hoverOutline.set(g, g && face >= 0 ? (g.faces[face]?.edges ?? []) : []);
    this.writeTint();
  }

  /** Tint the faces a step made, while that step is hovered in the list. */
  setStepFaces(faces: number[]): void {
    this.stepFaces = new Set(faces);
    const g = this.geometry;
    this.stepOutline.set(g, g ? [...new Set(faces.flatMap((f) => g.faces[f]?.edges ?? []))] : []);
    this.writeTint();
  }

  setSelectedFaces(faces: number[]): void {
    this.selectedFaces = new Set(faces);
    this.writeTint();
  }

  setHoverEdge(edge: number): void {
    this.hoverEdge.set(this.geometry, edge >= 0 ? [edge] : []);
  }

  setSelectedEdges(edges: number[]): void {
    this.selectedEdges.set(this.geometry, edges);
  }

  /** Flash faces amber (or `rgb`), fading back to metal. `faces` maps a face to its strength (0..1). */
  startPulse(faces: Map<number, number>, now: number, rgb: readonly [number, number, number] = RGB.accent, ms: number = SIZES.pulseMs): void {
    this.pulse = faces.size ? { faces, t0: now, rgb, ms } : null;
    this.pulseLevel = 1;
    this.writeTint();
  }

  /**
   * The hardware linter's findings on this solid: faces glow red, edges get a red outline. `focus`
   * is the finding picked in the list: its faces glow stronger and the rest dim. Pass [] to clear.
   */
  setLint(faces: number[], edges: number[], focus: number[] = []): void {
    const g = this.geometry;
    const ok = (f: number) => !!g && Number.isInteger(f) && f >= 0 && f < g.faces.length;
    this.lintFaces = new Set(faces.filter(ok));
    this.lintFocus = new Set(focus.filter(ok));
    this.lintEdges.set(g, g ? edges.filter((e) => Number.isInteger(e) && e >= 0 && e < g.edges.length) : []);
    this.writeTint();
  }

  /** The part just became manufacturable: every face pulses emerald, then fades back to metal. */
  passPulse(now: number): void {
    const g = this.geometry;
    if (!g) return;
    this.startPulse(new Map(g.faces.map((_, i) => [i, 0.62])), now, RGB.lintGood, SIZES.passPulseMs);
  }

  /** Returns true while a pulse is still fading. */
  update(now: number): boolean {
    if (!this.pulse) return false;
    const k = (now - this.pulse.t0) / this.pulse.ms;
    if (k >= 1) {
      this.pulse = null;
      this.pulseLevel = 0;
      this.writeTint();
      return true;
    }
    // Hold for a beat, then ease out.
    const fade = k < 0.15 ? 1 : 1 - ((k - 0.15) / 0.85) ** 2;
    this.pulseLevel = fade;
    this.writeTint();
    return true;
  }

  dispose(): void {
    this.disposeGeometry();
    this.material.dispose();
    this.tint.dispose();
    this.sharpMaterial.dispose();
    this.smoothMaterial.dispose();
    this.ghostMaterial.dispose();
    this.stencilBack.dispose();
    this.stencilFront.dispose();
    this.capMaterial.dispose();
    this.cap.geometry.dispose();
    for (const l of [this.hoverEdge, this.hoverOutline, this.stepOutline, this.selectedEdges, this.lintEdges, this.capOutline]) l.dispose();
  }
}
