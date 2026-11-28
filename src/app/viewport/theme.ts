// Colours and sizes shared by every viewport module. They mirror the app's CSS
// custom properties so the 3D scene and the shell read as one product.

export const HEX = {
  bgTop: 0x12151a,
  bgBottom: 0x0b0d10,
  part: 0xc8cdd5,
  edgeDark: 0x14171c,
  edgeLight: 0xd6dce7,
  accent: 0xffb020,
  select: 0x4cc2ff,
  step: 0x6e8cff,
  muted: 0x8a93a3,
  line: 0x252a33,
  axisX: 0xff6b6b,
  axisY: 0x3ddc97,
  axisZ: 0x5aa2ff,
} as const;

/** sRGB bytes, used for the per-face tint texture. */
export const RGB = {
  accent: [255, 176, 32] as const,
  select: [76, 194, 255] as const,
  /** Faces of a step hovered in the list: periwinkle, apart from hover amber and selection cyan. */
  step: [110, 140, 255] as const,
};

export const CSS = {
  bg: "var(--bg, #0d0f12)",
  panel: "var(--panel, #14171c)",
  panel2: "var(--panel-2, #1a1e25)",
  line: "var(--line, #252a33)",
  text: "var(--text, #e9ecf1)",
  muted: "var(--muted, #8a93a3)",
  faint: "var(--faint, #5b6372)",
  accent: "var(--accent, #ffb020)",
  select: "var(--select, #4cc2ff)",
  ui: 'Inter, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif',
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
