// The hero demo part: a 60 x 40 mounting bracket drawn wrong on purpose, so
// the hardware linter has real findings for every process in one click.
//
//   - 1.5 mm thick: too thin to print (2.4), to laser as a web (2.5) or to mill (2.0)
//   - two 3.0 mm M3 holes 3 mm from the short edges: no bolt clearance, no kerf, too close to the edge
//   - a 20 x 10 cutout with sharp inside corners: a 3.175 mm endmill cannot make them
//
// Built from ordinary Commands, through the same path as speech, so undo,
// export and every check treat it as any other part.

import type { Command } from "./types";

export const DEMO_BRACKET: Command[] = [
  { type: "create", shape: "plate", length: 60, width: 40, thickness: 1.5 },
  { type: "hole", dia: 3, where: { at: "xy", x: -27, y: 0 } },
  { type: "hole", dia: 3, where: { at: "xy", x: 27, y: 0 } },
  { type: "pocket", w: 20, h: 10, r: 0, depth: 0, where: { at: "center" } },
];
