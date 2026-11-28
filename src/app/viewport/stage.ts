// Everything around the part: the backdrop, the ground grid, the contact
// shadow and the small axes triad in the corner.

import {
  CanvasTexture, Color, Group, LinearFilter, Mesh, OrthographicCamera, PlaneGeometry, Scene, ShaderMaterial, Sprite, SpriteMaterial,
  SRGBColorSpace, Vector2, Vector3,
} from "three";
import type { PerspectiveCamera, WebGLRenderer } from "three";
import { LineMaterial } from "three/examples/jsm/lines/LineMaterial.js";
import { LineSegments2 } from "three/examples/jsm/lines/LineSegments2.js";
import { LineSegmentsGeometry } from "three/examples/jsm/lines/LineSegmentsGeometry.js";
import type { Vec3 } from "../../core/types";
import { CSS, HEX } from "./theme";

// ---------------------------------------------------------------- backdrop

const BACKDROP_VERTEX = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = vec4(position.xy, 1.0, 1.0);
  }
`;

// A vertical gradient with a faint lift behind the part and a little dither,
// because eight-bit steps between two near-black colours would band.
const BACKDROP_FRAGMENT = /* glsl */ `
  uniform vec3 uTop;
  uniform vec3 uBottom;
  uniform float uAspect;
  uniform vec2 uCenter;
  varying vec2 vUv;
  float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
  void main() {
    // Flat by design: the two ends are the same colour, and there is no glow.
    vec3 c = mix(uBottom, uTop, smoothstep(0.0, 1.0, vUv.y));
    c += (hash(gl_FragCoord.xy) - 0.5) / 255.0;
    gl_FragColor = vec4(c, 1.0);
  }
`;

export function createBackdrop(): Mesh<PlaneGeometry, ShaderMaterial> {
  // The colours go to the screen untouched, so they are given in display space.
  const srgb = (hex: number) => new Vector3(((hex >> 16) & 255) / 255, ((hex >> 8) & 255) / 255, (hex & 255) / 255);
  const material = new ShaderMaterial({
    vertexShader: BACKDROP_VERTEX,
    fragmentShader: BACKDROP_FRAGMENT,
    uniforms: { uTop: { value: srgb(HEX.bgTop) }, uBottom: { value: srgb(HEX.bgBottom) }, uAspect: { value: 1 }, uCenter: { value: new Vector2(0.5, 0.56) } },
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
  });
  const mesh = new Mesh(new PlaneGeometry(2, 2), material);
  mesh.frustumCulled = false;
  mesh.renderOrder = -100;
  return mesh;
}

// ------------------------------------------------------------------ ground

const GROUND_VERTEX = /* glsl */ `
  varying vec3 vWorld;
  void main() {
    vec4 w = modelMatrix * vec4(position, 1.0);
    vWorld = w.xyz;
    gl_Position = projectionMatrix * viewMatrix * w;
  }
`;

const GRID_FRAGMENT = /* glsl */ `
  uniform float uMinor;
  uniform float uMajor;
  uniform float uMinorAlpha;
  uniform float uOpacity;
  uniform float uFloor;
  uniform float uLines;
  uniform float uRadius;
  uniform vec2 uCenter;
  uniform vec3 uColor;
  uniform vec3 uFloorColor;
  uniform vec3 uAxisX;
  uniform vec3 uAxisY;
  varying vec3 vWorld;

  // 1 on a grid line, antialiased from the screen-space derivative, and faded
  // out where the lines would be closer than a pixel apart.
  float grid(vec2 p, float step) {
    vec2 q = p / step;
    vec2 w = fwidth(q);
    vec2 g = abs(fract(q - 0.5) - 0.5) / max(w, vec2(1e-6));
    float line = 1.0 - min(min(g.x, g.y), 1.0);
    return line * (1.0 - smoothstep(0.25, 0.6, max(w.x, w.y)));
  }

  void main() {
    vec2 p = vWorld.xy;
    float minor = grid(p, uMinor) * uMinorAlpha * 0.34;
    float major = grid(p, uMajor) * 0.62;
    float a = max(minor, major);
    vec3 c = uColor;
    // The two lines through the origin carry a hint of their axis colour.
    vec2 w = fwidth(p);
    float ax = 1.0 - min(abs(p.y) / max(w.y, 1e-6), 1.0);
    float ay = 1.0 - min(abs(p.x) / max(w.x, 1e-6), 1.0);
    c = mix(c, uAxisX, ax * 0.6);
    c = mix(c, uAxisY, ay * (1.0 - ax) * 0.6);
    a = max(a, max(ax, ay) * 0.6);
    float r = length(p - uCenter);
    float fade = 1.0 - smoothstep(uRadius * 0.18, uRadius, r);
    a *= fade * uOpacity * uLines;
    // A faintly lit floor under the part, so its shadow has something to fall on.
    float floorA = uFloor * (1.0 - smoothstep(0.0, uRadius * 0.62, r));
    float outA = a + floorA * (1.0 - a);
    gl_FragColor = vec4((c * a + uFloorColor * floorA * (1.0 - a)) / max(outA, 1e-5), outA);
    #include <colorspace_fragment>
  }
`;

// The part sits on the ground, so its shadow is its footprint with a soft edge.
const SHADOW_FRAGMENT = /* glsl */ `
  uniform vec2 uMin;
  uniform vec2 uMax;
  uniform float uSoft;
  uniform float uOpacity;
  varying vec3 vWorld;
  void main() {
    vec2 c = (uMin + uMax) * 0.5;
    vec2 h = (uMax - uMin) * 0.5;
    vec2 d = abs(vWorld.xy - c) - h;
    float outside = length(max(d, 0.0));
    float a = exp(-(outside * outside) / (uSoft * uSoft));
    gl_FragColor = vec4(0.0, 0.0, 0.0, a * uOpacity);
  }
`;

const GRID_STEPS = [1, 5, 10, 50, 100, 500, 1000, 5000];

/** On a light stage a soft black shadow at full strength reads as a stain; this keeps it a footprint. */
const SHADOW_OPACITY = 0.26;

export class Ground {
  readonly group = new Group();
  private readonly grid: Mesh<PlaneGeometry, ShaderMaterial>;
  private readonly shadow: Mesh<PlaneGeometry, ShaderMaterial>;
  private radius = 140;
  private hasPart = false;
  private gridOn = true;

  constructor() {
    const plane = new PlaneGeometry(1, 1);
    this.grid = new Mesh(
      plane,
      new ShaderMaterial({
        vertexShader: GROUND_VERTEX,
        fragmentShader: GRID_FRAGMENT,
        uniforms: {
          uMinor: { value: 5 },
          uMajor: { value: 10 },
          uMinorAlpha: { value: 1 },
          uOpacity: { value: 1 },
          uFloor: { value: 0.5 },
          uLines: { value: 1 },
          uFloorColor: { value: new Color(HEX.floor) },
          uRadius: { value: this.radius },
          uCenter: { value: new Vector2() },
          uColor: { value: new Color(HEX.grid) },
          uAxisX: { value: new Color(HEX.axisX) },
          uAxisY: { value: new Color(HEX.axisY) },
        },
        transparent: true,
        depthWrite: false,
        toneMapped: false,
      }),
    );
    this.grid.position.z = -0.04;
    this.grid.renderOrder = -11;
    this.shadow = new Mesh(
      plane,
      new ShaderMaterial({
        vertexShader: GROUND_VERTEX,
        fragmentShader: SHADOW_FRAGMENT,
        uniforms: {
          uMin: { value: new Vector2() },
          uMax: { value: new Vector2() },
          uSoft: { value: 4 },
          uOpacity: { value: SHADOW_OPACITY },
        },
        transparent: true,
        depthWrite: false,
        toneMapped: false,
      }),
    );
    this.shadow.position.z = -0.02;
    this.shadow.renderOrder = -10;
    this.shadow.visible = false;
    this.group.add(this.shadow, this.grid);
    this.fit(null, null);
  }

  /** The grid lines can be switched off; the lit floor under the part stays. */
  setGridVisible(on: boolean): void {
    this.gridOn = on;
    this.grid.material.uniforms.uLines.value = on ? 1 : 0;
  }

  /** The shadow follows the footprint of whatever is standing (less than the whole part while it is cut). */
  setShadow(min: Vec3, max: Vec3): void {
    const span = Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]);
    const u = this.shadow.material.uniforms;
    u.uMin.value.set(min[0], min[1]);
    u.uMax.value.set(max[0], max[1]);
    const soft = Math.min(9, Math.max(1.6, span * 0.05));
    u.uSoft.value = soft;
    // A part lifted off the ground casts a weaker shadow.
    u.uOpacity.value = SHADOW_OPACITY * Math.exp(-Math.max(0, min[2]) / 25);
    this.shadow.scale.set(max[0] - min[0] + soft * 8, max[1] - min[1] + soft * 8, 1);
    this.shadow.position.set((min[0] + max[0]) / 2, (min[1] + max[1]) / 2, -0.02);
  }

  /** Size the grid and shadow to the part. */
  fit(min: Vec3 | null, max: Vec3 | null): void {
    this.hasPart = min !== null && max !== null;
    let cx = 0;
    let cy = 0;
    let span = 60;
    if (min && max) {
      cx = (min[0] + max[0]) / 2;
      cy = (min[1] + max[1]) / 2;
      span = Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]);
      this.setShadow(min, max);
    }
    // Rounded up in steps so small edits do not make the grid breathe.
    this.setRadius(Math.max(140, Math.ceil((span * 1.7) / 20) * 20), cx, cy);
  }

  private setRadius(radius: number, cx: number, cy: number): void {
    this.radius = radius;
    this.grid.scale.set(radius * 2, radius * 2, 1);
    this.grid.position.set(cx, cy, -0.04);
    const g = this.grid.material.uniforms;
    g.uRadius.value = radius;
    g.uCenter.value.set(cx, cy);
  }

  /** Called when the camera moves: choose grid spacing for this zoom and hide what would look wrong from below. */
  update(camera: PerspectiveCamera, pixelSize: number): void {
    const below = camera.position.z < 0;
    this.shadow.visible = this.hasPart && !below;
    if (!this.hasPart) {
      // With nothing to size it to, the empty grid fills the view at any zoom.
      const radius = Math.max(140, Math.ceil((pixelSize * 620) / 20) * 20);
      if (radius !== this.radius) this.setRadius(radius, 0, 0);
    }
    const u = this.grid.material.uniforms;
    u.uOpacity.value = below ? 0.3 : 1;
    // Seen from underneath, a floor would sit between the eye and the part.
    u.uFloor.value = below ? 0 : 0.5;
    if (!this.gridOn) return;
    // The finest spacing that is still at least a few pixels wide becomes the
    // minor grid, fading in as it opens up; the next step is the major grid.
    let i = 0;
    while (i < GRID_STEPS.length - 2 && GRID_STEPS[i] / pixelSize < 7) i += 1;
    const px = GRID_STEPS[i] / pixelSize;
    u.uMinor.value = GRID_STEPS[i];
    u.uMajor.value = GRID_STEPS[i + 1];
    u.uMinorAlpha.value = Math.min(1, Math.max(0, (px - 7) / 12));
  }

  dispose(): void {
    this.grid.geometry.dispose();
    this.grid.material.dispose();
    this.shadow.material.dispose();
  }
}

// ------------------------------------------------------------------- triad

function letterSprite(letter: string, color: string): Sprite {
  const size = 64;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (ctx) {
    ctx.font = `700 40px ${CSS.display}`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillStyle = color;
    ctx.fillText(letter, size / 2, size / 2 + 2);
  }
  const texture = new CanvasTexture(canvas);
  texture.colorSpace = SRGBColorSpace;
  texture.minFilter = LinearFilter;
  texture.generateMipmaps = false;
  const sprite = new Sprite(new SpriteMaterial({ map: texture, depthTest: false, transparent: true, toneMapped: false }));
  sprite.scale.set(0.5, 0.5, 1);
  return sprite;
}

/** A small X/Y/Z triad in the bottom-left corner that turns with the view. */
export class Triad {
  private readonly scene = new Scene();
  private readonly camera = new OrthographicCamera(-1.55, 1.55, 1.55, -1.55, 0.1, 10);
  private readonly lines: LineSegments2[] = [];
  private readonly sprites: Sprite[] = [];
  private readonly dir = new Vector3();
  /** Size and inset of the triad, in CSS px. */
  static readonly SIZE = 96;
  static readonly INSET = 12;

  constructor() {
    const axes: [number, string, string, Vec3][] = [
      [HEX.axisX, "#d42c16", "X", [1, 0, 0]],
      [HEX.axisY, "#2b4bdb", "Y", [0, 1, 0]],
      [HEX.axisZ, "#151515", "Z", [0, 0, 1]],
    ];
    for (const [hex, css, letter, d] of axes) {
      const geometry = new LineSegmentsGeometry();
      geometry.setPositions([0, 0, 0, d[0], d[1], d[2]]);
      const line = new LineSegments2(geometry, new LineMaterial({ color: hex, linewidth: 2, depthTest: false, transparent: true }));
      const sprite = letterSprite(letter, css);
      sprite.position.set(d[0] * 1.3, d[1] * 1.3, d[2] * 1.3);
      this.lines.push(line);
      this.sprites.push(sprite);
      this.scene.add(line, sprite);
    }
    this.camera.up.set(0, 0, 1);
  }

  render(renderer: WebGLRenderer, main: PerspectiveCamera, width: number, height: number): void {
    // Look at the triad from the same direction the main camera looks at the part.
    main.getWorldDirection(this.dir);
    this.camera.position.copy(this.dir).multiplyScalar(-5);
    this.camera.quaternion.copy(main.quaternion);
    this.camera.updateMatrixWorld();
    const s = Triad.SIZE;
    const autoClear = renderer.autoClear;
    renderer.autoClear = false;
    renderer.clearDepth();
    renderer.setViewport(Triad.INSET, Triad.INSET, s, s);
    renderer.render(this.scene, this.camera);
    renderer.setViewport(0, 0, width, height);
    renderer.autoClear = autoClear;
  }

  dispose(): void {
    for (const l of this.lines) {
      l.geometry.dispose();
      l.material.dispose();
    }
    for (const sp of this.sprites) {
      sp.material.map?.dispose();
      sp.material.dispose();
    }
  }
}
