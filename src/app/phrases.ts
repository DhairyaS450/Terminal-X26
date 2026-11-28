// Things to say: the cheat sheet in the app. Keep every phrase one the
// parser understands.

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
      "make me a phone stand",
    ],
  },
  {
    title: "Check and fix",
    note: "The checks run by themselves after every change. These ask out loud.",
    phrases: [
      "check the design",
      "will it tip over",
      "check it for laser cutting",
      "fix it",
      "fix all the issues",
      "lean it back to 50 degrees",
      "set hole 1 diameter to 5",
      "list the parameters",
    ],
  },
  {
    title: "Point and say",
    note: "Point at a face, or click a few edges, then speak.",
    pointer: true,
    phrases: [
      "hole here, M4",
      "another one here",
      "a small hole here",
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
      "make it thicker",
      "change the fillet radius to 6",
      "delete the last one",
      "get rid of that",
    ],
  },
  {
    title: "Parts",
    note: "A new part never replaces the old one: it is kept on the shelf.",
    phrases: ["open part 1"],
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

/** Small words that say nothing about which command was meant. */
const FILLER = new Set(
  "a an the it its this that these those to of in on at and or with by for me my please can you could would i want like make put some one".split(" "),
);

function words(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, " ")
    .split(/\s+/)
    .filter((w) => w && !FILLER.has(w));
}

/** Two words match when they are the same, or nearly ("filet" and "fillet", "hole" and "holes"). */
function near(a: string, b: string): boolean {
  if (a === b) return true;
  if (/^\d/.test(a) || /^\d/.test(b)) return false;
  if (a.length >= 4 && b.length >= 4 && (a.startsWith(b) || b.startsWith(a))) return true;
  if (Math.abs(a.length - b.length) > 1 || Math.min(a.length, b.length) < 4) return false;
  // One letter different, missing or extra.
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  return a.slice(i + (a.length >= b.length ? 1 : 0)) === b.slice(i + (b.length >= a.length ? 1 : 0));
}

export interface Suggestion {
  text: string;
  /** Needs the mouse: running it looks back at what was pointed at. */
  pointer: boolean;
}

/**
 * Up to `max` things the person could say that share the most words with what
 * was heard, from the phrases this app teaches. Empty when nothing is close.
 */
export function closestPhrases(heard: string, max = 2): Suggestion[] {
  const said = words(heard);
  if (!said.length) return [];
  const seen = new Set<string>();
  const pool: Suggestion[] = [
    ...STARTERS.map((s) => ({ text: s.text, pointer: false })),
    ...PHRASES.flatMap((g) => g.phrases.map((text) => ({ text, pointer: !!g.pointer }))),
  ].filter((p) => !seen.has(p.text) && !!seen.add(p.text));
  return pool
    .map((p, order) => {
      const own = words(p.text);
      const hits = said.filter((w) => own.some((o) => near(w, o))).length;
      // Shared words count most; of two phrases that share as many, the shorter is closer.
      return { p, order, hits, score: hits / Math.sqrt(own.length || 1) };
    })
    .filter((x) => x.hits > 0)
    .sort((a, b) => b.score - a.score || a.order - b.order)
    .slice(0, max)
    .map((x) => x.p);
}
