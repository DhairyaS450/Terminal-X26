// Colours and sizes shared by every viewport module. They mirror the app's CSS
// custom properties so the 3D scene and the shell read as one product.

export const HEX = {
  /** The stage is one flat colour: both ends of the backdrop are the same bone. */
  bgTop: 0xe9e4d8,
  bgBottom: 0xe9e4d8,
  part: 0xdcd6ca,
  edgeDark: 0x151515,
  /** Edges in x-ray and wireframe: dark, because the stage behind them is light. */
  edgeLight: 0x3a3732,
  accent: 0xffc21a,
  /** The dark casing drawn under a yellow highlight, so it reads on a light stage. */
  accentCasing: 0x151515,
  select: 0x2b4bdb,
  selectCasing: 0x0b1a4a,
  step: 0x8fa3f0,
  muted: 0x5a5650,
  line: 0x151515,
  grid: 0xb8af9e,
  floor: 0xdfd9cc,
  axisX: 0xd42c16,
  axisY: 0x2b4bdb,
  axisZ: 0x151515,
} as const;

/** sRGB bytes, used for the per-face tint texture. */
export const RGB = {
  accent: [255, 194, 26] as const,
  select: [43, 75, 219] as const,
  /** Faces of a step hovered in the list: a light periwinkle, lighter than the cobalt selection and apart from hover yellow. */
  step: [143, 163, 240] as const,
};

export const CSS = {
  bg: "var(--bg, #e9e4d8)",
  panel: "var(--panel, #f7f4ed)",
  panel2: "var(--panel-2, #efeae0)",
  line: "var(--line, #151515)",
  text: "var(--text, #151515)",
  muted: "var(--muted, #5a5650)",
  faint: "var(--faint, #8f887b)",
  accent: "var(--accent, #ffc21a)",
  select: "var(--select, #2b4bdb)",
  ui: 'Inter, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif',
  display: '"Space Grotesk", Inter, system-ui, "Segoe UI", sans-serif',
  mono: '"JetBrains Mono", ui-monospace, "Cascadia Mono", "SF Mono", Menlo, Consolas, monospace',
};

export const SIZES = {
  fov: 35,
  /** An edge wins the hover when the cursor is this close to it, in CSS px. */
  edgePickPx: 7,
  /** Movement below this between press and release still counts as a click. */
  clickSlopPx: 4,
  edgeWidth: 1.3,
  hoverEdgeWidth: 3.6,
  hoverOutlineWidth: 2.4,
  selectedEdgeWidth: 3.2,
  viewTweenMs: 450,
  zoomTweenMs: 280,
  pulseMs: 700,
  flashMs: 900,
  markMs: 8000,
};
