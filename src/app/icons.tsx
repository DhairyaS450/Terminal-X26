// One small icon set, drawn on a 16 px grid with a 1.6 px stroke and square
// caps so every glyph in the shell has the same weight and the same edges.

import type { ReactNode } from "react";

const dot = (cx: number, cy: number, r = 0.9) => <circle cx={cx} cy={cy} r={r} fill="currentColor" stroke="none" />;

const ICONS = {
  // Steps
  plate: (
    <>
      <path d="M2 8.5 8 5.5l6 3-6 3-6-3Z" />
      <path d="M2 8.5v2l6 3 6-3v-2" />
    </>
  ),
  bracket: <path d="M3.5 2.5h3v8h6v3h-9Z" />,
  disc: (
    <>
      <ellipse cx="8" cy="6.5" rx="5.5" ry="2.75" />
      <path d="M2.5 6.5v3c0 1.52 2.46 2.75 5.5 2.75s5.5-1.23 5.5-2.75v-3" />
    </>
  ),
  extrude: (
    <>
      <path d="M3 13.5h10" />
      <path d="M8 10.5v-8" />
      <path d="m5 5.5 3-3 3 3" />
    </>
  ),
  cut: (
    <>
      <path d="M3 2.5h10" />
      <path d="M8 5.5v8" />
      <path d="m5 10.5 3 3 3-3" />
    </>
  ),
  hole: (
    <>
      <circle cx="8" cy="8" r="5.5" />
      <circle cx="8" cy="8" r="2" />
    </>
  ),
  slot: <rect x="2" y="5.25" width="12" height="5.5" rx="2.75" />,
  pocket: (
    <>
      <rect x="2.5" y="2.5" width="11" height="11" rx="1.5" />
      <rect x="5.5" y="5.5" width="5" height="5" rx="0.75" />
    </>
  ),
  pattern: (
    <>
      <circle cx="5" cy="5" r="1.75" />
      <circle cx="11" cy="5" r="1.75" />
      <circle cx="5" cy="11" r="1.75" />
      <circle cx="11" cy="11" r="1.75" />
    </>
  ),
  fillet: <path d="M3 13.5V8.5a5.5 5.5 0 0 1 5.5-5.5h5" />,
  chamfer: <path d="M3 13.5V8.5L8.5 3h5" />,
  grid: (
    <>
      {[4, 8, 12].flatMap((x) => [4, 8, 12].map((y) => <circle key={`${x}-${y}`} cx={x} cy={y} r="1" fill="currentColor" stroke="none" />))}
    </>
  ),

  // Actions
  undo: (
    <>
      <path d="M5.5 3 2.5 6l3 3" />
      <path d="M2.5 6h7a4 4 0 0 1 0 8H7" />
    </>
  ),
  redo: (
    <>
      <path d="m10.5 3 3 3-3 3" />
      <path d="M13.5 6h-7a4 4 0 0 0 0 8H9" />
    </>
  ),
  mic: (
    <>
      <rect x="5.75" y="1.75" width="4.5" height="8" rx="2.25" />
      <path d="M3.5 7.75a4.5 4.5 0 0 0 9 0" />
      <path d="M8 12.25v2" />
    </>
  ),
  settings: (
    <>
      <path d="M2.5 4.75h5M11.5 4.75h2M2.5 11.25h2M8.5 11.25h5" />
      <circle cx="9.5" cy="4.75" r="1.75" />
      <circle cx="6.5" cy="11.25" r="1.75" />
    </>
  ),
  close: <path d="m4 4 8 8M12 4l-8 8" />,
  check: <path d="m3.25 8.5 3 3 6.5-7" />,
  alert: (
    <>
      <circle cx="8" cy="8" r="6" />
      <path d="M8 4.75v3.75" />
      {dot(8, 11, 0.85)}
    </>
  ),
  info: (
    <>
      <circle cx="8" cy="8" r="6" />
      <path d="M8 7.5v3.75" />
      {dot(8, 5, 0.85)}
    </>
  ),
  pin: (
    <>
      <path d="M5.75 2.5h4.5l-.5 4 2 2.25h-7.5l2-2.25Z" />
      <path d="M8 8.75v4.75" />
    </>
  ),
  chevron: <path d="m4.5 6.25 3.5 3.5 3.5-3.5" />,
  enter: (
    <>
      <path d="M12.5 3.5v4a2 2 0 0 1-2 2h-7" />
      <path d="M6 7 3.5 9.5 6 12" />
    </>
  ),
  pointer: <path d="m3.5 2.5 9.5 4.25-4.1 1.35-1.4 4.4Z" />,
  play: <path d="M5.25 3.5v9l7-4.5Z" fill="currentColor" fillOpacity="0.9" />,
  pause: <path d="M5.5 3.75v8.5M10.5 3.75v8.5" strokeWidth="2" />,
  reset: (
    <>
      <path d="M3 8a5 5 0 1 0 1.6-3.65" />
      <path d="M3 2.75v2.5h2.5" />
    </>
  ),

  // View
  shaded: (
    <>
      <path d="M8 1.75 13.5 5v6L8 14.25 2.5 11V5Z" fill="currentColor" fillOpacity="0.22" />
      <path d="M2.5 5 8 8.25 13.5 5M8 8.25v6" />
    </>
  ),
  wireframe: (
    <>
      <path d="M8 1.75 13.5 5v6L8 14.25 2.5 11V5Z" />
      <path d="M2.5 5 8 8.25 13.5 5M8 8.25v6" />
      <path d="M2.5 11 8 7.75 13.5 11M8 1.75v6" strokeOpacity="0.45" />
    </>
  ),
  xray: (
    <>
      <path d="M8 1.75 13.5 5v6L8 14.25 2.5 11V5Z" />
      <path d="M2.5 11 8 7.75 13.5 11M8 1.75v6" strokeDasharray="1.4 1.6" />
    </>
  ),
  dimensions: (
    <>
      <path d="M2.5 4.5v7M13.5 4.5v7M3.5 8h9" />
      <path d="M5.25 6.25 3.5 8l1.75 1.75M10.75 6.25 12.5 8l-1.75 1.75" />
    </>
  ),
  floor: <path d="M2 5.75h12M2 10.25h12M5.75 2v12M10.25 2v12" />,
  section: (
    <>
      <path d="M8 1.75 13.5 5v6L8 14.25 2.5 11V5Z" strokeOpacity="0.45" />
      <path d="M8 1.75v12.5L2.5 11V5Z" fill="currentColor" fillOpacity="0.22" />
    </>
  ),

  // Cards
  file: (
    <>
      <path d="M4 1.75h5l3 3v9.5H4Z" />
      <path d="M9 1.75v3h3" />
    </>
  ),
  chart: <path d="M2.5 13.5h11M4.75 11V8M8 11V4M11.25 11V6.5" />,
  list: (
    <>
      <path d="M6 4h7.5M6 8h7.5M6 12h7.5" />
      {dot(3, 4)}
      {dot(3, 8)}
      {dot(3, 12)}
    </>
  ),
  sparkle: <path d="m8 2 1.45 4.55L14 8l-4.55 1.45L8 14l-1.45-4.55L2 8l4.55-1.45Z" />,
  say: (
    <>
      <path d="M2.5 2.75h11v8H7.5l-3 2.5v-2.5h-2Z" />
      <path d="M5.5 6h5M5.5 8.25h3" />
    </>
  ),
} satisfies Record<string, ReactNode>;

export type IconName = keyof typeof ICONS;

export function isIconName(name: string): name is IconName {
  return Object.prototype.hasOwnProperty.call(ICONS, name);
}

export function Icon({ name, size = 16, className }: { name: IconName; size?: number; className?: string }) {
  return (
    <svg
      className={className ? `icon ${className}` : "icon"}
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="square"
      strokeLinejoin="miter"
      aria-hidden="true"
      focusable="false"
    >
      {ICONS[name]}
    </svg>
  );
}

/** The wordmark glyph: an ink square holding the voice (red circle) and a plate edge (yellow bar). */
export function Mark({ size = 30 }: { size?: number }) {
  return (
    <svg className="mark" width={size} height={size} viewBox="0 0 30 30" aria-hidden="true" focusable="false">
      <rect width="30" height="30" fill="#151515" />
      <circle cx="11" cy="19" r="7" fill="#d42c16" />
      <rect x="19" y="6" width="5" height="18" fill="#ffc21a" />
    </svg>
  );
}
