// Things to say. Every phrase here is checked against the parser by
// tests/shell.e2e.mjs, so the cheat sheet can never teach a sentence that
// does not work.

export interface PhraseGroup {
  title: string;
  note?: string;
  /** Needs the mouse to say where: clicking one looks back at what was pointed at last. */
  pointer?: boolean;
  phrases: string[];
}

export const STARTERS: { label: string; detail: string; icon: "plate" | "bracket" | "disc"; text: string }[] = [
  { label: "Plate", detail: "96 × 64 × 3", icon: "plate", text: "start a plate, 96 by 64, 3 thick" },
  { label: "L-bracket", detail: "four M4 holes", icon: "bracket", text: "make an L bracket 60 by 40, 30 wide, 3 thick, with four M4 holes" },
  { label: "Disc", detail: "Ø80 × 4", icon: "disc", text: "make a disc 80 across, 4 thick" },
];

export const FIRST_SENTENCE = STARTERS[0].text;

export const PHRASES: PhraseGroup[] = [
  {
    title: "Start",
    phrases: [
      "start a plate, 96 by 64, 3 thick",
      "make an L bracket 60 by 40, 30 wide, 3 thick",
      "make a disc 80 across, 4 thick",
      "plate 120 by 80 with four M4 holes",
    ],
  },
  {
    title: "Point and say",
    note: "Point at a face, or click a few edges, then speak.",
    pointer: true,
    phrases: [
      "hole here, M4",
      "extrude this 20",
      "fillet these, 2 mil",
      "chamfer these 1",
      "slot here, 20 by 5",
      "pocket here, 20 by 10, 2 deep",
      "counterbored M5 hole here",
    ],
  },
  {
    title: "Patterns",
    phrases: [
      "four M4 holes in the corners",
      "pattern that 4 by 3 at 8 spacing",
      "pattern it 6 times around the centre",
      "goBILDA hole grid on the top face",
      "NEMA 17 mount in the centre",
    ],
  },
  {
    title: "Edit",
    phrases: [
      "fillet the corners 4",
      "make the holes M5",
      "make it 10 longer",
      "change the fillet radius to 6",
      "delete the last one",
    ],
  },
  {
    title: "History",
    phrases: ["undo", "redo", "go back to before the fillet", "start over"],
  },
  {
    title: "View",
    phrases: ["top view", "flip it over", "x-ray", "section", "show dimensions", "spin it", "zoom to fit"],
  },
  {
    title: "Ask",
    phrases: [
      "how much does this weigh in aluminium",
      "will it fit a 220 by 220 bed",
      "what's the thinnest wall",
      "how many holes",
      "how big is it",
    ],
  },
  {
    title: "Export",
    phrases: ["export STL", "export STEP and DXF", "export for laser cutting", "save everything"],
  },
];
