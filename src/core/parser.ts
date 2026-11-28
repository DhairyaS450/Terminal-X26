// Deterministic voice-command parser. Turns what a person says (as VoiceOS
// transcribes it, mishearings included) into structured Commands with no
// language model in the loop, so short commands run the instant speech ends.
//
// parse() is also the gate that decides whether a sentence is about the part
// at all. A sentence that is not ("save this page as a PDF") must come back
// ok:false, because a hook that swallowed it would eat the user's request.
// Three things keep it honest:
//   1. Every rule family has a closed vocabulary. One word outside it and the
//      family does not claim the sentence, however well the keywords match.
//   2. Questions ("how do I add a hole?") are only ever answered, never run.
//   3. Requests the Command types cannot express ("the top left corner",
//      "mirror it") are refused rather than approximated.

import { num, wordsToDigits } from "./numbers";
import { findKit, findMaterial, KITS, MATERIALS, METRIC } from "./standards";
import type {
  BaseDim,
  Command,
  EdgeTarget,
  ExportFormat,
  FaceTarget,
  FeatureKind,
  FeatureTarget,
  HoleFit,
  ViewName,
  Where,
} from "./types";

export interface ParseResult {
  ok: boolean;
  commands: Command[];
  normalized: string;
  /** When ok is false: what was missing, phrased as a prompt. */
  hint?: string;
}

/** A number that is not the tail of a word such as "m4" or "nema17". */
const N = String.raw`(?<![a-z\d.])(-?\d+(?:\.\d+)?)(?![a-z\d])`;
/** Marks a clause boundary (comma, full stop) until the sentence has been split. */
const BREAK = "|";
/** No spoken command is longer than this; anything longer is prose. */
const MAX_LENGTH = 600;

function round(n: number): number {
  return Math.round(n * 1000) / 1000;
}

// ---------------------------------------------------------------- normalisation

type Fix = [RegExp, string | ((...m: string[]) => string)];

const ORDINALS = ["first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth"];

/** Word-level repairs, applied before number words become digits. */
const WORD_FIXES: Fix[] = [
  // units
  [/\bmil+imet(?:er|re)s?\b|\bmils?\b|\bmills?\b|\bem em\b/g, "mm"],
  [/(\d)mm\b/g, "$1 mm"],
  [/\bcentimet(?:er|re)s?\b/g, "cm"],
  [/(\d)cm\b/g, "$1 cm"],
  [/\binch(?:es)?\b/g, "inch"],
  [/\bdegrees?\b|°/g, " deg "],
  // fillet: "fill it", "filet", "Phillip"
  [/\bfill(?:ed)? (?:it|at|et)\b|\bfillit\b|\bfilet(?:ed)?\b|\bfillet(?:ed|ing)\b|\bphillet\b|\bfilette\b/g, "fillet"],
  [/\bfilets\b/g, "fillets"],
  [/\b(?:phill?ips?|filip|feel it|fill a)\b(?= (?:these|this|those|that|the|all|every|it|them)\b)/g, "fillet"],
  // chamfer: "chamber", "bevel"
  [/\b(?:chamfer(?:ed|ing)|chamber(?:ed)?|shamfer|champfer|champher|champer|bevel(?:ed)?)\b/g, "chamfer"],
  [/\b(?:chambers|bevels)\b/g, "chamfers"],
  // hole: "whole", "hold here", "hole hear"
  [/\bwhole(s?)\b(?! (?:part|thing|plate|bracket|model|lot|way)\b)/g, "hole$1"],
  [/\bhold (?=(?:right )?(?:here|there)\b)/g, "hole "],
  [/(?<=\b(?:hole|holes|slot|pocket|cutout|window|mount|pattern|grid|right|fillet|chamfer) )hear\b/g, "here"],
  [/\bslotted holes?\b/g, "slot"],
  [/\bcounter ?bor(?:e|ed|es|ing)\b|\bc ?bor(?:e|ed)\b|\bcounter ?board\b/g, "counterbore"],
  [/\bcounter ?s[aiu]nk(?:s|ed|ing)?\b|\bc ?sink\b|\bcsk\b|\bflat ?head\b/g, "countersink"],
  [/\btaped\b/g, "tapped"],
  // "add one hole here" counts the hole; "one mil hole" sizes it.
  [/\bone (?!mm\b|cm\b|inch\b|point\b|and\b|hundred\b|thousand\b)(?=(?:\w+ ){0,3}hole\b)/g, "a "],
  // extrude: "ex trude", "extra this", "exclude this"
  [/\bextrud(?:es|ed|ing)\b|\bextrusions?\b|\bex ?trudes?\b|\b(?:exclude|protrude|intrude)\b/g, "extrude"],
  [/\bextra (?=(?:this|that|these|it|here|the)\b)/g, "extrude "],
  // plate, bracket
  [/\b(?:plait|played|plaid|pleat)\b/g, "plate"],
  [/\b(?:el|l|elle|ell|angle|corner|right angle) brackets?\b|\bl shaped? brackets?\b|\blbrackets?\b/g, "lbracket"],
  // "this phase" for "this face", "topview"
  [/\b(this|that|the|top|bottom|front|back|left|right) phase\b/g, "$1 face"],
  [/\b(top|bottom|front|back|side|left|right)view\b/g, "$1 view"],
  // file formats and display words
  [/\bs ?[td] ?l\b/g, "stl"],
  [/\bd ?x ?f\b/g, "dxf"],
  [/\bstep files?\b|\bstp\b/g, "step"],
  [/\bx ?rays?\b/g, "xray"],
  [/\biso metric\b/g, "isometric"],
  [/\bcentre/g, "center"],
  [/\balumin(?:i)?um\b/g, "aluminium"],
  [/\bgo ?b(?:u)?ild(?:a|er)\b|\bgo build a\b/g, "gobilda"],
  // counts
  [/\btwice\b/g, "2 times"],
  [/\bonce\b/g, "1 times"],
  [/\bthrice\b/g, "3 times"],
  // history and questions
  [/\bundue\b|\bun do\b/g, "undo"],
  [/(?<=\b(?:does|would|will|should|might) (?:it|this|that|the (?:part|plate|bracket|disc|model)) )way\b/g, "weigh"],
  // "the third step" -> "step 3". Done here so "eighth" is not read as a fraction.
  [new RegExp(String.raw`\b(?:the )?(${ORDINALS.join("|")}) (step|feature|operation)\b`, "g"), (_m, ord) => `step ${ORDINALS.indexOf(ord) + 1}`],
  [/\b(step|feature) number\b/g, "$1"],
  // "the second hole" -> "the hole nth 2": the second one made, counted by step.
  [new RegExp(String.raw`\b(${ORDINALS.join("|")}) (hole|slot|pocket|cutout|fillet|chamfer|pattern|extrude)\b`, "g"), (_m, ord, noun) => `${noun} nth ${ORDINALS.indexOf(ord) + 1}`],
  // Step numbers the recogniser heard as words: "step tree", "step for", "change step to to 25".
  [/\bstep (?:tree|free)\b/g, "step 3"],
  [/\bstep (?:for|fore)\b/g, "step 4"],
  [/\bstep (?:to|too)\b(?= (?:to|should|is)\b)/g, "step 2"],
  // Judges' phrasings: "a hole over here", "cut a hole here".
  [/\bover (here|there)\b/g, "$1"],
  [/\bcut (an?|another|one|some) (holes?)\b/g, "drill $1 $2"],
];

const SIZE_WORD = "thick|long|wide|deep|tall|times|longer|shorter|wider|narrower|thicker|thinner|taller|bigger|smaller|deeper";

/** Repairs that need digits in place: "m for" -> "m4", "96 buy 64" -> "96 by 64". */
const NUMBER_FIXES: Fix[] = [
  [/(?<=\d )(?:buy|bye|bi)\b|\b(?:buy|bye|bi)(?= \d)/g, "by"],
  [/\b(?:em|m) (\d+(?:\.\d+)?)\b/g, "m$1"],
  [/\b(?:em|m) (?:for|fore)\b/g, "m4"],
  [/\b(?:em|m) (?:to|too)\b/g, "m2"],
  [/\b(?:em|m) (?:tree|free)\b/g, "m3"],
  [/\b(?:em|m) ate\b/g, "m8"],
  [/\bby (?:for|fore)\b/g, "by 4"],
  [/\bby (?:to|too)\b/g, "by 2"],
  [new RegExp(String.raw`\b(?:for|fore) (?=mm\b|by \d|(?:${SIZE_WORD})\b)`, "g"), "4 "],
  [new RegExp(String.raw`\b(?:to|too) (?=mm\b|by \d|(?:${SIZE_WORD})\b)`, "g"), "2 "],
  [/\bate (?=mm\b)/g, "8 "],
  [/\b(with|add|and|plus|drill|put|make) (?:for|fore) (?=m\d+(?:\.\d+)? (?:\w+ )?holes?\b|holes\b)/g, "$1 4 "],
  // "hole here, M4" heard as "hole here and four".
  [/\b(holes? (?:right )?(?:here|there)) (?:\| )?(?:and|am|im) (?:(\d+)|for|fore)(?= \||$)/g, (m, lead, n) => (METRIC[`M${n ?? 4}`] ? `${lead} m${n ?? 4}` : m)],
  [/\b(?:minus|negative) (\d)/g, "-$1"],
  [/\b(?:nema|nima|neema|nemo) ?(\d+)\b/g, "nema$1"],
];

/** Nouns that "my" and "our" may own without the sentence leaving the workshop. */
const OWNED = "3d printer|printer|print bed|bed|cursor|mouse|pointer|kit|team kit|build system|selection|part|bracket|model|laser|slicer|router";

/** Words that carry no meaning anywhere in a command. */
// ("actually" is not here: in "fillet these 2, actually 3" it is a correction, and guessing which number won is not our call.)
const FILLER = /\b(?:right now|please|pls|um+|uh+|erm?|hmm+|okay|ok|alright|hey|kindly|thank you|thanks|cheers|just|now|instead|for me|real quick|i guess|i think|you know)\b/g;
/** Ways of asking, which only count at the start of a clause. */
const ASKING =
  "so|well|and|oh|ah|yeah|yes|yep|also|actually|basically|can you|could you|would you|will you|can we|could we|shall we|can i|could i|do(?= an? )|" +
  "i want to|i want you to|i need to|i need you to|we need to|we should|we want to|i would like to|id like to|i wanna|" +
  "lets|let us|let me|go ahead and|go and|try to|how about we|how about|why dont we|do me a favou?r and";
const ASKING_LEAD = new RegExp(String.raw`(^|\| |\b(?:then|and) )(?:(?:${ASKING}|right(?= \|)) (?:\| )?)+`, "g");
const ASKING_TAIL = /(?: (?:would|will|can|could) you| if you (?:can|could|would)| if possible| for now| quickly)+(?= \||$)/g;

function applyFixes(s: string, fixes: Fix[]): string {
  for (const [re, to] of fixes) s = typeof to === "string" ? s.replace(re, to) : s.replace(re, to);
  return s;
}

/** Lower-cased, repaired, in bare millimetres, with BREAK marking clause boundaries. */
function tidy(raw: string): string {
  let s = ` ${raw.toLowerCase()} `;
  // Control and zero-width characters, and our own marker, are just gaps.
  s = s.replace(/[|\p{Cc}\p{Cf}]/gu, " ");
  s = s.replace(/½/g, " 1/2 ").replace(/¼/g, " 1/4 ").replace(/¾/g, " 3/4 ");
  // "step three's radius": the possessive would hide the number.
  s = s.replace(/\b(\d+|one|two|three|four|five|six|seven|eight|nine|ten)['’]s\b/g, "$1");
  s = s.replace(/(\d)\s*["”″]/g, "$1 inch ").replace(/[“”"'‘’`″′]/g, "");
  s = s.replace(/[×✕*]/g, " by ");
  s = s.replace(/(\d)\s*x\s*(?=\d)/g, "$1 by ");
  s = s.replace(/(\d),(?=\d{3}\b)/g, "$1");
  // "2 1/2" and "1/4" become decimals; "s.t.l." loses its dots; ".5" gains its zero.
  s = s.replace(/(\d+) +(\d+)\/(\d+)/g, (m, a, b, c) => (Number(c) ? String(round(Number(a) + Number(b) / Number(c))) : m));
  s = s.replace(/(\d+)\/(\d+)/g, (m, b, c) => (Number(c) ? String(round(Number(b) / Number(c))) : m));
  s = s.replace(/\b(?:[a-z]\.){2,}/g, (m) => `${m.replace(/\./g, "")} `);
  s = s.replace(/(^|[^\d])\.(?=\d)/g, "$1 0.");
  // Punctuation that ends a clause is kept as a marker so "top view, zoom in" can be split.
  s = s.replace(/[,;:!?]|\.(?!\d)/g, ` ${BREAK} `);
  s = s.replace(/(^|\s)-(?=\d)/g, "$1minus ");
  s = s.replace(/&/g, " and ");
  s = s.replace(/[-–—_/\\()[\]{}<>#@~^=+$%]/g, " ");
  s = s.replace(/\s+/g, " ").trim();

  s = applyFixes(s, WORD_FIXES);
  s = wordsToDigits(s);
  s = applyFixes(s, NUMBER_FIXES);

  // Units: everything becomes bare millimetres.
  s = s.replace(new RegExp(`${N} cm\\b`, "g"), (_, a) => String(round(Number(a) * 10)));
  s = s.replace(new RegExp(`${N} inch\\b`, "g"), (_, a) => String(round(Number(a) * 25.4)));
  s = s.replace(/(\d) mm\b/g, "$1");
  s = s.replace(/\bmm\b/g, " ").replace(/\s+/g, " ");
  // "150mm x 75mm" only shows its "x" as a "by" once the units are gone.
  s = s.replace(/(\d) x (?=\d)/g, "$1 by ");

  s = s.replace(new RegExp(String.raw`\b(?:my|our) (?=(?:${OWNED})\b)`, "g"), "the ");
  s = s.replace(FILLER, " ").replace(/\s+/g, " ").trim();
  s = s.replace(/\b(?:can|could|may) (?:i|we) (?:get|have)\b|\blets (?:get|have)\b|\bi(?: woul)?d like\b(?! to\b)/g, "give me");
  s = `${s} `.replace(ASKING_LEAD, "$1").trim().replace(ASKING_TAIL, "");
  // "oops, undo" is one thought, not two.
  s = s.replace(/^((?:(?:oops|whoops|no|wait) (?:\| )?)+)(?=undo\b)/, (m) => m.replace(/\| /g, ""));
  // Collapse runs of markers and drop the ones at either end.
  return s.replace(/\s+/g, " ").replace(/(?:\| ?)+/g, "| ").replace(/^\| /, "").replace(/ ?\| ?$/, "").trim();
}

function unmark(s: string): string {
  return s.replace(/\|/g, " ").replace(/\s+/g, " ").trim();
}

export function normalize(raw: string): string {
  if (typeof raw !== "string" || raw.length > MAX_LENGTH) return "";
  return unmark(tidy(raw));
}

// ---------------------------------------------------------------- scanning helpers

class Scan {
  constructor(public s: string) {}
  has(re: RegExp): boolean {
    return re.test(this.s);
  }
  /** Match and remove. */
  cut(re: RegExp): RegExpExecArray | null {
    const m = re.exec(this.s);
    if (m) this.s = `${this.s.slice(0, m.index)} ${this.s.slice(m.index + m[0].length)}`.replace(/\s+/g, " ").trim();
    return m;
  }
  /** "N name" or "name (of|to|at) N". */
  named(names: string): number | undefined {
    let m = this.cut(new RegExp(`${N} (?:${names})\\b`));
    if (m) return Number(m[1]);
    m = this.cut(new RegExp(`\\b(?:${names}) (?:of |to be |to |at |is |as |by |be )?${N}`));
    if (m) return Number(m[1]);
    return undefined;
  }
  dims(): number[] | undefined {
    const m = this.cut(new RegExp(`${N} by ${N}(?: by ${N})?`));
    if (!m) return undefined;
    const out = [Number(m[1]), Number(m[2])];
    if (m[3] !== undefined) out.push(Number(m[3]));
    return out;
  }
  nums(): number[] {
    return [...this.s.matchAll(new RegExp(N, "g"))].map((m) => Number(m[1]));
  }
  /** A metric screw size. `unknown` is set when the size is not one we have a hole for. */
  spec(): { key?: string; unknown?: string } {
    const m = this.cut(/\bm(\d+(?:\.\d+)?)\b/);
    if (!m) return {};
    const key = `M${m[1]}`;
    return METRIC[key] ? { key } : { unknown: key };
  }
}

const KIND_WORDS: [RegExp, FeatureKind][] = [
  [/\bkit (?:holes?|pattern|grid)\b|\bhole grid\b|\bmounting grid\b|\bgrid\b/, "grid"],
  [/\bfillets?\b|\bround(?:ing)?\b/, "fillet"],
  [/\bchamfers?\b/, "chamfer"],
  [/\bslots?\b/, "slot"],
  [/\bpockets?\b|\bcutouts?\b|\bwindows?\b|\bnotch\b/, "pocket"],
  [/\bcircular pattern\b|\bbolt circle\b/, "cpattern"],
  [/\bpatterns?\b|\barrays?\b/, "pattern"],
  [/\bholes?\b/, "hole"],
  [/\bextrude\b|\bboss\b|\bcut\b/, "extrude"],
];

function kindIn(s: string): FeatureKind | undefined {
  for (const [re, k] of KIND_WORDS) if (re.test(s)) return k;
  return undefined;
}

/** "the hole nth 2": which one of a kind, counted in the order they were made. */
function nthIn(sc: Scan): number | undefined {
  const m = sc.cut(/\bnth (\d+)\b/);
  return m ? Number(m[1]) : undefined;
}

/**
 * Which step a sentence is about. "This" and "these" mean whatever the mouse
 * is on; "that", "it" and "the last one" mean the step made last.
 */
function targetIn(sc: Scan): FeatureTarget | undefined {
  const step = sc.cut(new RegExp(`\\b(?:step|feature|number|operation) ${N}`));
  if (step) return { by: "step", step: Number(step[1]) };
  if (sc.has(/\b(?:the )?(?:last|latest|previous|most recent) (?:one|step|feature|thing|operation)\b|\bthat one\b/)) return { by: "last" };
  const nth = nthIn(sc);
  const kind = kindIn(sc.s);
  const all = /\b(?:holes|slots|pockets|fillets|chamfers|patterns|all|every)\b/.test(sc.s);
  if (kind && nth !== undefined) return { by: "kind", kind, nth };
  const pointed = sc.has(/\b(?:this|these)\b/);
  if (kind) return pointed ? (all ? { by: "pointer", kind, all } : { by: "pointer", kind }) : { by: "kind", kind, all };
  if (pointed) return { by: "pointer" };
  if (sc.has(/\b(?:that|it)\b/)) return { by: "last" };
  return undefined;
}

/** A bare "this": no noun says what kind of step is meant. */
function vague(t: FeatureTarget): boolean {
  return t.by === "last" || (t.by === "pointer" && !t.kind);
}

const INSET = new RegExp(`${N} (?:in |inset |away |back |in from |inward )?from (?:the |each |every |all |all the )?(?:edges?|sides?|corners?)\\b`);

function insetIn(sc: Scan): number | undefined {
  const m = sc.cut(INSET) ?? sc.cut(new RegExp(`\\binset (?:of |by )?${N}`)) ?? sc.cut(new RegExp(`${N} (?:inset|in)\\b`));
  return m ? Number(m[1]) : undefined;
}

function whereIn(sc: Scan): { where: Where; explicit: boolean } {
  if (sc.cut(/\b(?:in|at|on|to|near) (?:each of |all of |all |each |every )?(?:the )?(?:4 )?corners?\b|\b(?:each|every|all 4|4|all) corners?\b|\bcorner holes?\b/)) {
    return { where: { at: "corners", inset: insetIn(sc) }, explicit: true };
  }
  if (sc.cut(/(?:\b(?:in|at|on|through) the (?:very |dead |exact )?(?:center|middle)\b|\bcentered\b|\bdead center\b|\bin center\b)(?: of (?:the |this )?(?:part|plate|bracket|disc|face))?/)) {
    return { where: { at: "center" }, explicit: true };
  }
  const xy = sc.cut(new RegExp(`\\bat (?:x )?(?:equals )?${N} (?:and |by )?(?:y )?(?:equals )?${N}`));
  if (xy) return { where: { at: "xy", x: Number(xy[1]), y: Number(xy[2]) }, explicit: true };
  const explicit = !!sc.cut(/\b(?:right )?(?:here|there)\b|\b(?:on|in|at|to|into|through) (?:this|that)(?: face| spot| point| side| surface)?\b|\bwhere (?:im|i am) pointing\b|\bunder the (?:cursor|mouse|pointer)\b/);
  return { where: { at: "pointer" }, explicit };
}

/** A face by name. "the top" or "top face", but not a bare "back": in "push that back 3" it is a direction. */
function faceIn(sc: Scan): FaceTarget {
  const name = "top|bottom|front|back|rear|left|right";
  const m = sc.cut(new RegExp(`\\bthe (${name})(?: face| side| surface)?\\b|\\b(${name}) (?:face|side|surface)\\b`));
  if (!m) return "pointer";
  const face = m[1] ?? m[2];
  return (face === "rear" ? "back" : face) as FaceTarget;
}

/**
 * A face named as the place for a hole, slot or pocket: "of the top face",
 * "on the bottom", "in the left side". Top and bottom stand alone; the others
 * need "face" or "side", because "a hole on the left" is about where on the top.
 * Not when a corner or an edge follows: "in the top left corner" is beyond us.
 */
function placedOn(sc: Scan): FaceTarget | undefined {
  const lead = "(?:of|on|in|into|through|from|to|at)";
  const m =
    sc.cut(new RegExp(`\\b${lead} the (top|bottom|underside)(?: face| side| surface)?\\b(?! (?:left|right|front|back|rear|corner|corners|edge|edges|half|view)\\b)`)) ??
    sc.cut(new RegExp(`\\b${lead} the (front|back|rear|left|right) (?:face|side|surface)\\b`));
  if (!m) return undefined;
  return (m[1] === "rear" ? "back" : m[1] === "underside" ? "bottom" : m[1]) as FaceTarget;
}

// ---------------------------------------------------------------- vocabulary

function words(...lists: string[]): Set<string> {
  return new Set(lists.join(" ").split(/\s+/).filter(Boolean));
}

/** Words any command may contain: they say nothing about the topic. */
const BASE = words(
  "a an the this that these those it its them one thing i me we",
  "to of in on at by with for from and as so here there all each every both some about around roughly approximately exactly again another",
);

const KIND_VOCAB = "fillet fillets round rounding chamfer chamfers hole holes slot slots pocket pockets cutout cutouts window windows notch circular bolt circle pattern patterns array arrays extrude boss cut grid kit mounting";
const TARGET_VOCAB = `${KIND_VOCAB} step feature number operation last latest previous most recent nth`;
const WHERE_VOCAB = "right near into through spot point side face surface center middle centered dead very exact corner corners edge edges sides inset away back inward x y equals where im am pointing under cursor mouse pointer part plate bracket disc";
const FACE_VOCAB = "top bottom front back rear left right face side surface";
const PART_VOCAB = "part plate bracket disc model";
const ADD_VOCAB = "add put place drop make give need want";
const MATERIAL_VOCAB = MATERIALS.flatMap((m) => m.aliases).join(" ");
const KIT_VOCAB = KITS.flatMap((k) => [k.key, ...k.aliases]).join(" ");
/** Marker: this family reads screw sizes such as "m4". */
const SPEC = "m#";
/** Marker: this family reads motor frame sizes such as "nema17". */
const NEMA = "nema#";

const NUMBER_TOKEN = /^-?\d+(?:\.\d+)?$/;

/** True when every word of the sentence belongs to the family. */
function known(s: string, family: Set<string>): boolean {
  for (const w of s.split(" ")) {
    if (!w || BASE.has(w) || family.has(w) || NUMBER_TOKEN.test(w)) continue;
    if (family.has(SPEC) && /^m\d+(?:\.\d+)?$/.test(w)) continue;
    if (family.has(NEMA) && /^nema\d+$/.test(w)) continue;
    return false;
  }
  return true;
}

// ---------------------------------------------------------------- rules

interface Hint {
  hint: string;
}
type Outcome = Command | Command[] | Hint | null;

interface Rule {
  name: string;
  /** The family's closed vocabulary, on top of BASE. */
  words: Set<string>;
  /** May run on a sentence phrased as a question. */
  answers?: boolean;
  /** The rule checks its own vocabulary (export, whose destination is free text). */
  selfChecked?: boolean;
  run(s: string): Outcome;
}

const CREATE_VERB = /\b(?:start|make|create|new|build|draw|begin|give me|(?:i|we) (?:need|want)|generate|design|model|sketch)\b/;
const EDIT_LEAD = /^(?:make|set|change|update|edit|adjust|increase|decrease|reduce|bump up|bump) (?:it|this|that|those|these|them|the|step|all|radius|diameter|depth|spacing|pitch|inset)\b/;
const SHRINK_VERB = /^(?:decrease|reduce)\b/;
const VIEW_NAMES = "top|bottom|front|back|rear|left|right|side|iso|isometric|home|3d|perspective|default|plan|birds eye|underside|above|below";
/** View names that are safe as a whole utterance. "back", "left", "right" and "home" are everyday navigation words. */
const BARE_VIEW = new Set(["top", "bottom", "front", "rear", "iso", "isometric", "3d", "underside", "birds eye"]);
const VIEW_OF: Record<string, ViewName> = {
  top: "top", plan: "top", "birds eye": "top", above: "top", bottom: "bottom", underside: "bottom", below: "bottom",
  front: "front", back: "back", rear: "back", left: "left", right: "right", side: "right",
  iso: "iso", isometric: "iso", home: "iso", "3d": "iso", perspective: "iso", default: "iso",
};
const PART_NOUN = "part|plate|bracket|disc|model";
const FORMAT = "stl|step|dxf";
const TRANSFER = "send|post|share|email|upload|save|put|drop|export|download";
const COMPARE = "longer|shorter|wider|narrower|thicker|thinner|taller|higher|lower";
const DIRECTION = "left|right|up|down|forward|forwards|back|backward|backwards|north|south|east|west";

function dimOf(word: string): BaseDim {
  if (/long|length|short/.test(word)) return "length";
  if (/wide|width|wider|narrow/.test(word)) return "width";
  if (/thick|thin/.test(word)) return "thickness";
  if (/across|diameter/.test(word)) return "diameter";
  return "height";
}

const rules: Rule[] = [
  // ------------------------------------------------------------ history
  {
    name: "history",
    words: words("undo redo re do oops whoops no wait revert take back go roll jump rewind before right added adding step steps times start over scratch fresh clear everything part model new reset delete scrap wipe put bring last feature operation never mind nevermind", KIND_VOCAB),
    run(s) {
      if (/^(?:start over|start again|start from scratch|start fresh|clear everything|clear the (?:part|model)|new part|reset(?: everything| the (?:part|model))?|delete everything|scrap everything|scrap the part|wipe everything)$/.test(s)) {
        return { type: "reset" };
      }
      const back = "(?:(?:go|roll|jump|rewind|take (?:it|me)) (?:back )?to|back to)";
      const before = /^(?:(?:go|roll|jump|rewind|take (?:it|me))(?: back)?(?: to)?|back(?: to)?) (?:right )?before (.+)$/.exec(s);
      if (before) {
        const step = new RegExp(`\\bstep ${N}`).exec(before[1]);
        if (step) return { type: "goto", step: Math.max(0, Math.round(Number(step[1])) - 1) };
        const kind = kindIn(before[1]);
        if (kind) return { type: "goto", before: kind };
        return { hint: "Go back to before which step?" };
      }
      const toStep = new RegExp(`^${back} (?:the )?step ${N}$`).exec(s);
      if (toStep && Number(toStep[1]) >= 0) return { type: "goto", step: Math.round(Number(toStep[1])) };

      // "Go back", "scratch that" and "never mind" are everyday phrases too. They are taken here
      // because a sentence only reaches this parser while the person is working in the app.
      const undo = new RegExp(
        `^(?:(?:oops|whoops|no|wait) )*(undo(?: undo)*|oops|whoops|take that back|go back|step back|revert|scratch that|never ?mind)(?: that| it| this)?(?: step| one)?(?: (?:the |that )?last(?: one| step| thing| feature| operation)?)?(?: (?:the last )?${N}(?: times| steps| step)?|( a step))?$`,
      ).exec(s);
      if (undo) {
        const n = undo[2] !== undefined ? Number(undo[2]) : undo[1].split(" ").filter((w) => w === "undo").length || 1;
        return Number.isInteger(n) && n >= 1 ? { type: "undo", n } : null;
      }
      const redo = new RegExp(`^(redo|re do)((?: redo)*)(?: that| it)?(?: (?:the |that )?last(?: one| step| thing)?)?(?: ${N}(?: times| steps| step)?)?$`).exec(s);
      if (redo) {
        const n = redo[3] !== undefined ? Number(redo[3]) : 1 + redo[2].split(" ").filter(Boolean).length;
        return Number.isInteger(n) && n >= 1 ? { type: "redo", n } : null;
      }
      if (/^(?:put|bring) (?:it|that) back$|^undo the undo$/.test(s)) return { type: "redo", n: 1 };
      return null;
    },
  },

  // ------------------------------------------------------------ selection
  {
    name: "selection",
    words: words("clear drop cancel reset selection deselect unselect select nothing everything vertical corner corners top bottom hole edge edges outer outside outline perimeter"),
    run(s) {
      if (/^(?:clear|drop|cancel|reset)(?: the)? selection$|^deselect(?: all| everything)?$|^select nothing$|^unselect(?: all| everything)?$/.test(s)) {
        return { type: "select", what: "clear" };
      }
      // "select all" alone is a text-editing command; it has to name edges or corners.
      const m = /^select (?:all |every |each )?(?:of )?(?:the )?(vertical|corner|top|bottom|hole|outer|outside)? ?(edges?|corners?)$/.exec(s) ?? /^select (?:the )?(outline|perimeter)()$/.exec(s);
      if (!m) return null;
      const outer = m[1] === "outer" || m[1] === "outside" || m[1] === "outline" || m[1] === "perimeter";
      const cls = m[1] === "corner" || m[1] === "vertical" ? "vertical" : m[1] === "top" ? "top" : m[1] === "bottom" ? "bottom" : m[1] === "hole" ? "holes" : /corner/.test(m[2]) ? "vertical" : outer ? "outline" : "all";
      return { type: "select", what: cls };
    },
  },

  // ------------------------------------------------------------ section
  {
    name: "section",
    words: words("section sectioning sectioned cross slice cut cutaway see inside half through middle center view show make take turn on off remove hide close exit clear no more stop end unsection along x y z widthwise front back across horizontal horizontally thickness", PART_VOCAB),
    run(s) {
      if (!/\b(?:section|sectioning|sectioned|slice|cutaway|unsection)\b|\bcut (?:it|this|the (?:part|plate|bracket|model)) in (?:half|0\.5|2)\b|\bsee inside\b/.test(s)) return null;
      // "section 3" is a place in a document. The only numbers here are the ones in "cut it in half".
      if (/\d/.test(s.replace(/\bin (?:0\.5|2)\b/, ""))) return null;
      if (/\boff\b|\bremove\b|\bhide\b|\bclose\b|\bexit\b|\bclear\b|\bno (?:more )?section\b|\bstop\b|\bend\b|\bunsection\b/.test(s)) return { type: "section", on: false };
      const axis = /\b(?:along y|widthwise|front to back|across)\b/.test(s) ? "y" : /\bhorizontal(?:ly)?\b|\bthrough the thickness\b|\balong z\b/.test(s) ? "z" : "x";
      return { type: "section", on: true, axis };
    },
  },

  // ------------------------------------------------------------ display modes
  {
    name: "display",
    words: words("show turn on off switch go make display wireframe wire frame mode view xray see through transparent ghost shaded solid normal opaque back toggle hide dimensions dims measurements sizes grid exit leave no more"),
    run(s) {
      const wire = "(?:wireframe|wire frame)";
      const ghost = "(?:xray|see through|transparent|ghost)";
      const lead = "(?:show |turn on |switch to |go to |go |make it |display )?(?:the )?";
      const tail = "(?: mode| view)?";
      if (new RegExp(`^${lead}${wire}${tail}(?: on)?$|^turn (?:the )?${wire} on$`).test(s)) return { type: "display", mode: "wireframe", on: true };
      if (new RegExp(`^${lead}${ghost}${tail}(?: on)?$|^turn (?:the )?${ghost} on$`).test(s)) return { type: "display", mode: "xray", on: true };
      const special = `(?:${wire}|${ghost})`;
      if (
        new RegExp(`^(?:show |switch to |back to |go back to |make it )?(?:the )?(?:shaded|solid|normal|opaque)${tail}$`).test(s) ||
        new RegExp(`^${special}${tail} off$|^turn off (?:the )?${special}${tail}$|^turn (?:the )?${special} off$|^(?:exit|leave|no more) ${special}${tail}$`).test(s)
      ) {
        return { type: "display", mode: "shaded", on: true };
      }
      const overlay = "dimensions|dims|measurements|sizes|grid";
      const m =
        new RegExp(`^(show|hide|turn on|turn off|toggle|display)(?: me)?(?: the)? (${overlay})$`).exec(s) ??
        new RegExp(`^(turn)(?: the)? (${overlay}) (on|off)$`).exec(s) ??
        new RegExp(`^()(${overlay}) (on|off)$`).exec(s);
      if (!m) return null;
      const verb = m[3] ?? m[1];
      const on = verb === "toggle" ? undefined : /show|on|display/.test(verb);
      return { type: "display", mode: m[2] === "grid" ? "grid" : "dimensions", on };
    },
  },

  // ------------------------------------------------------------ rotate: the view by an angle, or the part itself
  {
    name: "rotate",
    words: words(
      "rotate turn orbit swing tilt view camera deg around about on along axis x y z clockwise counterclockwise anticlockwise counter anti ccw cw",
      "left right up down by more further lay stand down side end its flat",
      "slot slots pocket pockets cutout cutouts window windows hole holes step feature number last latest previous",
      PART_VOCAB,
    ),
    run(s) {
      const it = `(?:it|this|that|the (?:${PART_NOUN}))`;
      // "Lay it on its side", "stand it up on end": a quarter turn of the part.
      if (new RegExp(`^lay ${it}(?: down)? on (?:its|the) side$`).test(s)) return { type: "rotate", deg: 90, axis: "x" };
      if (new RegExp(`^stand ${it} up(?: on (?:its )?end)?$`).test(s)) return { type: "rotate", deg: 90, axis: "y" };
      const verb = /^(rotate|turn|orbit|swing|tilt)\b/.exec(s);
      if (!verb) return null;
      const sc = new Scan(s.slice(verb[0].length));
      const camera = sc.cut(/\b(?:the )?(?:view|camera)\b/) !== null || verb[1] === "orbit" || verb[1] === "tilt";
      const way = sc.cut(/\b(?:to the |towards the |to )?(left|right|up|down)\b/);
      const amount = sc.cut(new RegExp(`(?:by )?${N}(?: deg)?(?: more| further)?`));
      const deg = amount ? Number(amount[1]) : undefined;
      const sense = sc.cut(/\b(?:counter ?clockwise|anti ?clockwise|ccw)\b/) ? 1 : sc.cut(/\b(?:clockwise|cw)\b/) ? -1 : 0;
      const about = sc.cut(/\b(?:around|about|on|along) (?:the )?([xyz])(?: axis)?\b|\b([xyz]) axis\b/);
      // Only the view turns left, right, up or down; the part turns by an angle about an axis.
      if (camera || (way && !about && !sense)) {
        if (about || sense) return null;
        if (!way) return camera && deg !== undefined ? { hint: "Turn the view which way? Left, right, up or down." } : null;
        // "Turn it up" is said to a speaker: a bare turn of the view has to say "rotate", "orbit" or "tilt", or how far.
        if (!camera && verb[1] !== "rotate" && deg === undefined) return null;
        if (deg !== undefined && !(Math.abs(deg) > 0 && Math.abs(deg) <= 360)) return { hint: "Turn the view by an angle from 1 to 360 degrees." };
        const back = { left: "right", right: "left", up: "down", down: "up" } as const;
        const dir = way[1] as keyof typeof back;
        return deg === undefined ? { type: "orbit", dir } : { type: "orbit", dir: deg < 0 ? back[dir] : dir, deg: Math.abs(deg) };
      }
      // "Rotate it", "turn it around": the camera rule's turntable and flip.
      if (deg === undefined) return null;
      if (!deg) return { hint: "By how many degrees? Say something like rotate it 90." };
      const signed = sense === -1 ? -Math.abs(deg) : sense === 1 ? Math.abs(deg) : deg;
      // "Rotate the slot 30": a slot or pocket spins in place.
      const kind = kindIn(sc.s);
      if (kind === "slot" || kind === "pocket") {
        const target = targetIn(sc);
        if (about) return { hint: "A slot or pocket only turns in place on its face. Say rotate the slot 30." };
        return target ? { type: "rotate", deg: signed, target } : null;
      }
      if (kind) return { hint: 'Only a slot or a pocket turns in place. Say "rotate the part 90" to turn the whole part.' };
      const axis = (about?.[1] ?? about?.[2]) as "x" | "y" | "z" | undefined;
      return axis ? { type: "rotate", deg: signed, axis } : { type: "rotate", deg: signed };
    },
  },

  // ------------------------------------------------------------ camera: spin, zoom, fit, flip, named views
  {
    name: "camera",
    words: words(
      "start begin spin spinning turntable rotate rotating show off give orbit stop hold still freeze zoom way out bit little lot more closer get further away fit screen view extents center recenter everything whole frame isolate reset camera",
      "flip over turn upside down other underneath iso isometric home 3d perspective default plan birds eye underside above below look see go switch",
      FACE_VOCAB,
      PART_VOCAB,
    ),
    run(s) {
      const part = `(?:${PART_NOUN})`;
      if (new RegExp(`^(?:start |begin )?(?:spin|spinning|turntable|rotate it|rotate the ${part}|show it off|spin it|spin the ${part}|give it a spin|orbit)(?: around)?$`).test(s)) return { type: "spin", on: true };
      if (/^(?:stop|stop spinning|stop rotating|hold still|freeze|stop it|stop the (?:spin|turntable))$/.test(s)) return { type: "spin", on: false };
      const amount = "(?: a (?:bit|little|little bit|lot)| more| a bit more)?";
      if (new RegExp(`^zoom (?:way )?in${amount}$|^(?:zoom |zoom in |get |a bit |a little )?closer$`).test(s)) return { type: "zoom", dir: "in" };
      if (new RegExp(`^zoom (?:way )?out${amount}$|^further(?: away| out)?$|^back off$`).test(s)) return { type: "zoom", dir: "out" };
      if (
        new RegExp(
          `^(?:zoom (?:to )?(?:fit|all|extents)|zoom to the ${part}|fit(?: it| to screen| the view| view| all| everything)?|center (?:it|the view|the ${part})|recenter(?: the view| it)?` +
            `|show (?:me )?everything|show (?:me )?the whole (?:${PART_NOUN}|thing)|frame it|isolate(?: it| this| that| the ${part})?|reset (?:the )?(?:view|camera))$`,
        ).test(s)
      ) {
        return { type: "view", view: "fit" };
      }
      if (new RegExp(`^(?:flip|flip it|flip it over|flip over|flip it around|flip the ${part}(?: over| around)?|turn it over|turn it around|turn the ${part} (?:over|around)|turn it upside down|other side|show (?:me )?the other side|underneath)$`).test(s)) {
        return { type: "view", view: "flip" };
      }
      const v = new RegExp(`^(show me |show |look at it from |look at |look from |view it from |view from |view |see it from |see |from |go to |switch to |give me )?(?:the |a )?(${VIEW_NAMES})( down)?( side)?( view| face)?$`).exec(s);
      if (!v) return null;
      const [, lead, name, down, side, noun] = v;
      const suffixed = !!(down || side || noun);
      // "go to the top" is how people scroll a page; with the weak leads the word "view" has to be there.
      if (lead && /^(?:go to|switch to|give me) $/.test(lead) && !noun) return null;
      if (!lead && !suffixed && !BARE_VIEW.has(name)) return null;
      return { type: "view", view: VIEW_OF[name] };
    },
  },

  // ------------------------------------------------------------ export
  {
    name: "export",
    selfChecked: true,
    words: words(
      "export download save send share output post email upload put drop them everything file files format formats 3d print printing printer laser cutter cutting water jet waterjet plasma router cnc machining machine machined slicer",
      "then me give get need want grab my our over into onto",
      FORMAT.replace(/\|/g, " "),
      PART_VOCAB,
    ),
    run(s) {
      const asksForFile = new RegExp(`^(?:give me|get me|grab|i need|i want) (?:the |a |an )?(?:${FORMAT})\\b`).test(s);
      if (!asksForFile && !/\b(?:export|download|save|send|share|output|post|email|upload|3d print)\b/.test(s)) return null;

      // Lift out where the files should go. That part is free text ("the build channel", "Sam").
      const object = `(?:it|them|that|this|both|everything|all of them|(?:the |a |an )?(?:${FORMAT}|${PART_NOUN}|file|files)(?: and (?:the )?(?:${FORMAT}))*)`;
      const nextClause = `(?= and (?:then )?(?:${TRANSFER})\\b| then (?:${TRANSFER})\\b| (?:${TRANSFER}) (?:it|them|that|this)\\b|$)`;
      const destination = new RegExp(`\\b((?:${TRANSFER})(?: ${object})? (?:over )?(?:to|in|into|with|on|onto) (?:the |my |our )?)(.+?)${nextClause}`, "g");
      const places: string[] = [];
      const head = s.replace(destination, (whole, lead: string, place: string) => {
        // "export to STL", "save it in step format": a format, not a place.
        if (new RegExp(`^(?:an? )?(?:${FORMAT})\\b`).test(place)) return whole;
        places.push(place.trim());
        return lead;
      });

      const formats: ExportFormat[] = [];
      if (/\bstl\b|\b3d print|\bto print\b|\bfor print(?:ing)?\b|\bprinter\b|\bslicer\b/.test(head)) formats.push("stl");
      if (/\bstep\b|\bcnc\b|\bmachin/.test(head)) formats.push("step");
      if (/\bdxf\b|\blaser\b|\bwater ?jet\b|\bplasma\b|\brouter\b/.test(head)) formats.push("dxf");
      if (/\b(?:everything|all (?:the )?(?:formats|files|3)|all of them|every format)\b/.test(head)) formats.splice(0, formats.length, "stl", "step", "dxf");

      // "save it" and "send it to Sam" could be about anything on screen. Without a file
      // format, the part by name, or the word "export", it is not ours to take.
      const namesPart = new RegExp(`\\b(?:${PART_NOUN})\\b`).test(head);
      if (!formats.length && !namesPart && !(places.length === 0 && /\bexport\b/.test(head))) return null;
      if (!known(unmark(head), this.words)) return null;
      if (!formats.length) formats.push("stl");
      return { type: "export", formats, send: places.length ? places.join(" and ") : undefined };
    },
  },

  // ------------------------------------------------------------ inspect
  {
    name: "inspect",
    answers: true,
    words: words(
      "how much does do did would will can what whats where wheres is are be tell check give show find measure count number many have has there if were made out",
      "weigh weighs weight mass heavy grams gram kilograms kilos kg fit fits bed printer print build sheet stock too big large long wide tall thick",
      "thinnest smallest minimum min narrowest weakest thin wall walls section web spot point thickness bit weak holes volume bounding box overall size dimensions outer length width height",
      "describe summary summarize summarise info stats far",
      PART_VOCAB,
      MATERIAL_VOCAB,
    ),
    run(s) {
      const question = QUESTION.test(s) || /^(?:tell|check|give me|show me|measure|find)\b/.test(s);
      const material = findMaterial(s)?.key;
      const part = `(?:${PART_NOUN})`;
      if (/\b(?:weigh|weighs|weight|mass|heavy)\b/.test(s)) return { type: "inspect", q: "mass", material };
      if ((/\bfits?\b/.test(s) && (question || /\b(?:bed|printer|build plate|sheet|stock)\b/.test(s))) || /\btoo (?:big|large|long|wide|tall) for\b/.test(s) || /^print (?:it|this|that|the part) on\b/.test(s)) {
        const sc = new Scan(s);
        const nums = sc.dims() ?? sc.nums();
        return { type: "inspect", q: "fit", bed: nums.length ? nums.slice(0, 3) : undefined };
      }
      if (/\b(?:thinnest|smallest|minimum|min|narrowest|weakest|thin) (?:wall|section|web|part|spot|point|thickness|bit)\b|\bwall thickness\b|\bhow thin\b|\bweak (?:spot|point)\b/.test(s)) return { type: "inspect", q: "wall" };
      if (/\bhow many holes\b|\bcount (?:the )?holes\b|\bnumber of holes\b/.test(s)) return { type: "inspect", q: "holes" };
      // "what's the volume on this thing" is about a speaker, so the sentence has to end on the volume or the part.
      if (question && new RegExp(`\\bvolume(?: of (?:it|this|that|the ${part}))?$`).test(s)) return { type: "inspect", q: "volume", material };
      // "how long?" on its own asks about time; it has to be asked of the part.
      const it = `(?:it|this|that|the ${part})`;
      if (
        new RegExp(`\\bhow (?:big|large|long|wide|tall|thick) (?:is|are) ${it}\\b|\\bwhat size is ${it}\\b`).test(s) ||
        /\bbounding box\b|\boverall (?:size|dimensions)\b|\bouter dimensions\b|\bwhat are the dimensions\b|\bdimensions of\b|\bwhat(?:s| is) the (?:size|length|width|thickness|height)\b/.test(s)
      ) {
        return { type: "inspect", q: "size" };
      }
      // "summarize this" and "describe this" are what people say about a web page; these have to name the part.
      if (
        /^what do (?:i|we) have(?: so far| here)?$/.test(s) ||
        new RegExp(`\\b(?:describe|tell me about) (?:the|this) ${part}\\b|\\b(?:summary|summari[sz]e)\\b.*\\b${part}\\b|\\bpart (?:summary|info|stats)\\b|\\bwhat(?:s| is) (?:this|in this) part\\b`).test(s)
      ) {
        return { type: "inspect", q: "summary", material };
      }
      return null;
    },
  },

  // ------------------------------------------------------------ material / kit
  {
    name: "material and kit",
    words: words("set change make use uses switch try material out made build print should is be kit system team were using im am", MATERIAL_VOCAB, KIT_VOCAB),
    run(s) {
      const m =
        /^(?:set |change |make |use |switch )?(?:the )?material (?:to |is |as |be |should be )?(.+)$/.exec(s) ??
        /^(?:make it|its|it is|use|made|build it|print it) (?:made out of |made of |made from |out of |from |of |in )(.+)$/.exec(s);
      if (m) {
        const mat = findMaterial(m[1]);
        return mat ? { type: "material", material: mat.key } : { hint: "Which material?" };
      }
      // "make it brass", "switch to nylon": only when the rest is exactly a material name.
      const bare = /^(?:make it|use|switch to|change to|try) (.+)$/.exec(s);
      if (bare && MATERIALS.some((mat) => mat.aliases.includes(bare[1]))) return { type: "material", material: findMaterial(bare[1])!.key };

      const k =
        /^(?:set |use |change |switch )(?:the )?(?:kit|build system|team kit|system) (?:to |is |as )?(.+)$/.exec(s) ??
        /^(?:we use|were using|we are using|i use|im using|i am using|the team uses|the kit is|kit is) (.+)$/.exec(s) ??
        /^(?:use|switch to|set) (?:the )?(.+) kit$/.exec(s);
      if (k) {
        const kit = findKit(k[1]);
        return kit ? { type: "kitset", kit: kit.key } : { hint: "Which kit? goBILDA, REV or TETRIX." };
      }
      // "use goBILDA": only when the rest is exactly a kit name.
      if (bare && KITS.some((kit) => kit.key === bare[1] || kit.aliases.includes(bare[1]))) return { type: "kitset", kit: findKit(bare[1])!.key };
      return null;
    },
  },

  // ------------------------------------------------------------ delete
  {
    name: "delete",
    words: words("delete remove drop get rid kill erase lose take out away ditch", TARGET_VOCAB),
    run(s) {
      const del = /^(delete|remove|erase|drop|get rid of|kill|lose|take out|take away|ditch) (.+)$/.exec(s);
      // "drop it here" places something; it does not remove it.
      if (!del || /\b(?:here|there)\b/.test(s)) return null;
      // No prompt when nothing of ours is named: "delete all" is said to every program.
      const t = targetIn(new Scan(del[2]));
      if (!t) return null;
      // "drop it" and "lose it" are figures of speech. The casual verbs have to name what goes.
      if (vague(t) && !/^(?:delete|remove|erase)$/.test(del[1]) && !/\b(?:last|latest|previous|recent)\b/.test(del[2])) return null;
      return { type: "delete", target: t };
    },
  },

  // ------------------------------------------------------------ move
  {
    name: "move",
    words: words("move shift nudge slide bump scoot over towards toward", DIRECTION.replace(/\|/g, " "), TARGET_VOCAB),
    run(s) {
      const mv = /^(?:move|shift|nudge|slide|bump|scoot) (.+)$/.exec(s);
      if (!mv) return null;
      const sc = new Scan(mv[1]);
      const named = targetIn(sc);
      const target = named ?? { by: "last" };
      const toward = "(?:over )?(?:to the |towards? the )?";
      const steps: Command[] = [];
      for (;;) {
        const a = sc.cut(new RegExp(`${N} ${toward}(${DIRECTION})\\b`));
        const b = a ? null : sc.cut(new RegExp(`\\b${toward}(${DIRECTION}) (?:by )?${N}`));
        if (!a && !b) break;
        const w = a ? a[2] : b![1];
        const dist = Math.abs(Number(a ? a[1] : b![2]));
        const dir = /left|west/.test(w) ? "left" : /right|east/.test(w) ? "right" : /up|forward|north/.test(w) ? "up" : "down";
        steps.push({ type: "move", target, dir, dist });
      }
      if (steps.length) return steps;
      // "move it up" could be about a list item; only prompt when a feature was named.
      if (!named || vague(named)) return null;
      return { hint: sc.has(new RegExp(`\\b(?:${DIRECTION})\\b`)) ? "Move it how far?" : "Move it which way?" };
    },
  },

  // ------------------------------------------------------------ resize the base
  {
    name: "resize",
    words: words(
      "make set change resize stretch adjust increase decrease reduce raise lower bump up add take off lengthen shorten widen narrow thicken thin down base whole more less should be is",
      "long wide thick tall high across diameter length width thickness height",
      COMPARE.replace(/\|/g, " "),
      PART_VOCAB,
    ),
    run(s) {
      // Anything that names a feature is an edit of that feature, not of the base.
      if (/\b(?:holes?|fillets?|chamfers?|slots?|pockets?|cutouts?|windows?|patterns?|spacing|pitch|radius|inset|angle|step \d+|grid|extrude)\b/.test(s)) return null;
      const base = `(?:it|this|that|its|the (?:${PART_NOUN}|base|whole thing))`;
      const dimName = "length|width|thickness|height";
      const out: Command[] = [];
      const sc = new Scan(s);

      // Relative: "10 longer", "longer by 10", "lengthen it by 10", "add 10 to the length".
      for (;;) {
        const a = sc.cut(new RegExp(`${N}(?: more| less)? (${COMPARE})\\b`));
        const b = a ? null : sc.cut(new RegExp(`\\b(${COMPARE}) by ${N}`));
        if (!a && !b) break;
        const word = a ? a[2] : b![1];
        const sign = /shorter|narrower|thinner|lower/.test(word) ? -1 : 1;
        out.push({ type: "resize", dim: dimOf(word), delta: sign * Math.abs(Number(a ? a[1] : b![2])) });
      }
      if (out.length) return out;
      const verb = new RegExp(`^(lengthen|shorten|widen|narrow|thicken|thin)(?: ${base})?(?: out| down)? (?:by )?${N}$`).exec(s);
      if (verb) {
        const dim: BaseDim = /lengthen|shorten/.test(verb[1]) ? "length" : /widen|narrow/.test(verb[1]) ? "width" : "thickness";
        return { type: "resize", dim, delta: (/shorten|narrow|thin$/.test(verb[1]) ? -1 : 1) * Math.abs(Number(verb[2])) };
      }
      const by = new RegExp(`^(increase|decrease|reduce|raise|lower|bump up|bump) (?:the |its )?(${dimName})(?: of the (?:${PART_NOUN}))? by ${N}$`).exec(s);
      if (by) return { type: "resize", dim: dimOf(by[2]), delta: (/decrease|reduce|lower/.test(by[1]) ? -1 : 1) * Math.abs(Number(by[3])) };
      const add = new RegExp(`^add ${N} to (?:the |its )?(${dimName})$`).exec(s);
      if (add) return { type: "resize", dim: dimOf(add[2]), delta: Math.abs(Number(add[1])) };
      const off = new RegExp(`^take ${N} off (?:the |its )?(${dimName})$`).exec(s);
      if (off) return { type: "resize", dim: dimOf(off[2]), delta: -Math.abs(Number(off[1])) };

      // Absolute: "make it 120 long", "change the thickness to 5", "5 thick".
      const lead = new RegExp(`^(?:make|set|change|resize|stretch|adjust|increase|decrease|reduce) ${base}`).test(s);
      const namesDim = new RegExp(`^(?:make|set|change|increase|decrease|reduce) (?:the |its )?(?:${dimName})\\b`).test(s);
      const justThickness = new RegExp(`^${N} thick$`).test(s);
      const states = new RegExp(`^(?:the )?(?:${dimName}) (?:should be |to be |to )?${N}$`).test(s);
      if (!lead && !namesDim && !justThickness && !states) return null;
      for (;;) {
        const a = sc.cut(new RegExp(`${N} (long|wide|thick|tall|high|across|in diameter)\\b`));
        const b = a ? null : sc.cut(new RegExp(`\\b(${dimName}|diameter)(?: of the \\w+)? (?:should be |to be |to |at |as |be |is )?${N}`));
        if (!a && !b) break;
        out.push({ type: "resize", dim: dimOf(a ? a[2] : b![1]), value: Number(a ? a[1] : b![2]) });
      }
      // "make the plate 100 by 60": only with the base named, since "make it 20 by 10" could mean the pocket.
      const named = new RegExp(`^(?:make|set|change|resize) the (${PART_NOUN}|base) `).exec(s);
      const d = !out.length && named ? sc.dims() : undefined;
      if (d) {
        const second: BaseDim = named![1] === "bracket" ? "height" : "width";
        const third: BaseDim = named![1] === "bracket" ? "width" : "thickness";
        out.push({ type: "resize", dim: "length", value: d[0] }, { type: "resize", dim: second, value: d[1] });
        if (d[2] !== undefined) out.push({ type: "resize", dim: third, value: d[2] });
      }
      return out.length ? out : null;
    },
  },

  // ------------------------------------------------------------ edit a step
  {
    name: "edit",
    words: words(
      "make set change update edit adjust increase decrease reduce bump up should be is corner",
      "radius diameter depth distance length width spacing pitch count size height inset angle rows columns",
      "bigger larger smaller wider narrower longer shorter deeper shallower tighter looser taller thicker thinner higher lower more less deep long wide tall across",
      TARGET_VOCAB,
      SPEC,
    ),
    run(s) {
      if (!EDIT_LEAD.test(s) && !/^(?:step|feature) \d+ (?:to|should be|is)\b/.test(s)) return null;
      // One value per edit: "change the pattern to 5 by 4" needs two.
      if (/\d by -?\d/.test(s)) return null;
      const sc = new Scan(s);
      const spec = sc.spec();
      if (spec.unknown) return { hint: unknownSize(spec.unknown) };
      const compare = "bigger|larger|smaller|wider|narrower|longer|shorter|deeper|shallower|tighter|looser|taller|thicker|thinner|higher|lower|more|less";
      const cmp = sc.cut(new RegExp(`${N}(?: more| less)? (${compare})\\b`));
      const by = cmp ? null : sc.cut(new RegExp(`\\b(?:(${compare}) )?by ${N}`));
      const deep = sc.cut(new RegExp(`${N} deep\\b`));
      // "Make the slot 30 long": a size word after the number names the size being changed.
      const sized = sc.cut(new RegExp(`${N} (long|wide|tall|across)\\b`));
      let param = sc.cut(/\b(radius|diameter|depth|distance|length|width|spacing|pitch|count|size|height|inset|angle|rows|columns)\b/)?.[1];
      if (sized && !param) param = { long: "length", wide: "width", tall: "height", across: "diameter" }[sized[2] as "long"];
      if (sized) sc.s = `${sc.s} ${sized[1]}`;
      let target = targetIn(sc);
      if (!target && param) {
        target =
          /spacing|pitch|rows|columns|count/.test(param) ? { by: "kind", kind: "pattern" }
          : param === "radius" ? { by: "kind", kind: "fillet" }
          : param === "diameter" || param === "inset" ? { by: "kind", kind: "hole" }
          : { by: "last" };
      }
      if (!target) return null;
      if (spec.key) return { type: "edit", target, param, spec: spec.key };
      const word = cmp?.[2] ?? by?.[1];
      if (cmp || by) {
        const shrink = word ? /smaller|narrower|shorter|shallower|tighter|thinner|lower|less/.test(word) : SHRINK_VERB.test(s);
        param ??= word && /wider|narrower/.test(word) ? "width" : word && /longer|shorter/.test(word) ? "length" : word && /deeper|shallower/.test(word) ? "depth" : undefined;
        return { type: "edit", target, param, delta: (shrink ? -1 : 1) * Math.abs(Number(cmp ? cmp[1] : by![2])) };
      }
      if (deep) return { type: "edit", target, param: param ?? "depth", value: Number(deep[1]) };
      const nums = sc.nums();
      // "make it shorter" may be about an email; only prompt when a feature or one of its numbers was named.
      if (!nums.length) return vague(target) && !param ? null : { hint: "Change it to what?" };
      return { type: "edit", target, param, value: nums[nums.length - 1] };
    },
  },

  // ------------------------------------------------------------ create
  {
    name: "create",
    words: words(
      "start make create new build draw begin give need want generate design model sketch is thats which",
      "plate sheet panel blank base baseplate rectangle slab block bar disc disk circular round circle lbracket bracket square",
      "long wide thick tall high length width thickness height thk diameter dia across radius plus having has clearance mounting bolt screw corner corners holes hole rounded filleted radiused",
      "edge edges side sides inset away back inward",
      SPEC,
    ),
    run(s) {
      const shape =
        /\blbracket\b|\bbrackets?\b/.test(s) ? "lbracket"
        : /\b(?:disc|disk|circular plate|round plate|circle plate)\b/.test(s) ? "disc"
        : /\b(?:plate|sheet|panel|blank|base ?plate|rectangle|slab|block|bar)\b/.test(s) ? "plate"
        : null;
      if (!shape) return null;
      const leadsWithShape = /^(?:a |an |new |another |\d[\d. by]*)?(?:lbracket|bracket|plate|sheet|panel|disc|disk|base ?plate|round plate|circular plate|blank|slab|block|bar)\b/.test(s);
      // The noun alone ("plate") is not a request: it needs a verb or a size.
      if (!CREATE_VERB.test(s) && !(leadsWithShape && /\d/.test(s))) return null;
      const sc = new Scan(s);

      // "with 5 mil rounded corners" is a second step: a fillet on the vertical edges.
      const rounded = sc.cut(new RegExp(`\\b(?:with|and|plus) (?:${N} )?(?:radius )?(?:rounded|filleted|radiused) corners(?: (?:of |at |radius )?${N})?`));
      const r = rounded ? Number(rounded[1] ?? rounded[2]) : undefined;
      if (rounded && !(r! > 0)) return { hint: "What radius for the corners?" };

      let holes: { count?: number; spec?: string; dia?: number } | undefined;
      const hm = sc.cut(new RegExp(`\\b(?:with|and|plus|having|that has) (?:a |an |some )?(?:${N} )?(?:m(\\d+(?:\\.\\d+)?) )?(?:${N} (?:diameter )?)?(?:clearance |mounting |bolt |screw |corner )*holes?(?: in (?:the |each )?corners?)?`));
      // "..., 8 from the edges" places the holes, which the create command cannot carry: they become their own step.
      let cornerHoles: Command | undefined;
      if (hm) {
        if (hm[2] && !METRIC[`M${hm[2]}`]) return { hint: unknownSize(`M${hm[2]}`) };
        holes = { count: hm[1] ? Number(hm[1]) : undefined, spec: hm[2] ? `M${hm[2]}` : undefined, dia: hm[3] ? Number(hm[3]) : undefined };
        const inset = insetIn(sc);
        if (inset !== undefined) {
          cornerHoles = { type: "hole", spec: holes.spec, dia: holes.dia, where: { at: "corners", inset } };
          holes = undefined;
        }
      }
      const thickness = sc.named("thick|thickness|thk");
      const done = (base: Command): Outcome => {
        const steps: Command[] = [base];
        if (cornerHoles) steps.push(cornerHoles);
        if (r !== undefined) steps.push({ type: "fillet", r, edges: "vertical" });
        return steps.length > 1 ? steps : base;
      };
      // Numbers with no name attached are handed out in order. Any left over at the
      // end mean the sentence was not understood, and a guess would build the wrong part.
      if (shape === "disc") {
        const radius = sc.named("radius");
        const named = sc.named("diameter|dia|across|wide|round") ?? (radius !== undefined ? radius * 2 : undefined);
        const rest = sc.nums();
        const diameter = named ?? rest.shift();
        const t = thickness ?? rest.shift();
        return rest.length ? null : done({ type: "create", shape, diameter, thickness: t, holes });
      }
      const length = sc.named("long|length|in length");
      const width = sc.named("wide|width|in width");
      const height = sc.named("tall|high|height");
      const square = sc.cut(new RegExp(`${N} square\\b|\\bsquare ${N}`));
      const d = square ? [Number(square[1] ?? square[2]), Number(square[1] ?? square[2])] : sc.dims();
      const rest = sc.nums();
      if (shape === "lbracket") {
        const w = width ?? d?.[2] ?? (d ? undefined : rest.shift());
        const t = thickness ?? (d && d.length < 3 ? rest.shift() : undefined);
        return rest.length ? null : done({ type: "create", shape, length: length ?? d?.[0], height: height ?? d?.[1], width: w, thickness: t, holes });
      }
      let l = length ?? d?.[0];
      let w = width ?? d?.[1];
      if (!d && l === undefined && w === undefined && rest.length >= 2) {
        // "plate 96 64 3": the recogniser dropped the "by"s.
        l = rest.shift();
        w = rest.shift();
      } else if (l === undefined && w !== undefined) l = rest.shift();
      const t = thickness ?? d?.[2] ?? rest.shift();
      return rest.length ? null : done({ type: "create", shape, length: l, width: w, thickness: t, holes });
    },
  },

  // ------------------------------------------------------------ pattern
  {
    name: "pattern",
    words: words(
      "pattern array repeat duplicate copy replicate make linear circular circle radial polar ring bolt around center times copies instances places across row rows column columns down up vertical vertically horizontal horizontally x y along tall wide",
      "spacing pitch apart centers spaced gap grid",
      TARGET_VOCAB,
    ),
    run(s) {
      const verb = /^(pattern|array|repeat|duplicate|copy|replicate|make a pattern|make an array|make a bolt circle|linear pattern|circular pattern|radial pattern|polar pattern|polar array|bolt circle)\b/.exec(s);
      // "a 4 by 3 pattern of that hole": the noun, with counts, and not a kit or motor pattern.
      const noun = /\b(?:pattern|array)\b/.test(s) && /\d by \d|\d (?:times|copies)\b/.test(s) && !/\b(?:kit|gobilda|rev|tetrix|nema\d*|hole pattern|hole grid|mounting grid|bolt pattern)\b/.test(s);
      if (!verb && !noun) return null;
      // "copy that" and "repeat that" are everyday phrases; only the CAD words earn a prompt.
      const prompts = !verb || !/^(?:repeat|duplicate|copy|replicate)$/.test(verb[1]);
      const sc = new Scan(s);
      const step = sc.cut(new RegExp(`\\b(?:step|feature) ${N}`));
      const nth = nthIn(sc);
      const kind = /\bslots?\b/.test(s) ? "slot" : /\bpockets?\b|\bcutouts?\b/.test(s) ? "pocket" : /\bholes?\b/.test(s) ? "hole" : undefined;
      // "pattern this": the hole under the mouse. "pattern that" or no word at all: the one made last.
      const pointed = /\b(?:this|these)\b/.test(s);
      const target: FeatureTarget | undefined =
        step ? { by: "step", step: Number(step[1]) }
        : kind && nth !== undefined ? { by: "kind", kind, nth }
        : pointed ? (kind ? { by: "pointer", kind } : { by: "pointer" })
        : kind ? { by: "kind", kind }
        : undefined;
      const sane = (n: number) => Number.isInteger(n) && n >= 1 && n <= 200;

      if (/\b(?:around|circular|circle|radial|polar|ring)\b/.test(s)) {
        const counted = sc.named("times|copies|holes|instances|places");
        const n = counted ?? sc.nums()[0];
        if (n === undefined) return prompts ? { hint: "How many around the circle?" } : null;
        // A second number would be the circle's size, which a circular pattern cannot carry.
        if (!sane(n) || n < 2 || sc.nums().length > (counted === undefined ? 1 : 0)) return null;
        return { type: "cpattern", n, target };
      }

      let nx: number;
      let ny: number;
      const grid =
        sc.cut(new RegExp(`${N} across (?:and |by )?${N} down`)) ??
        sc.cut(new RegExp(`${N} columns? (?:and |by )?${N} rows?`));
      const rows = grid ? null : (sc.cut(new RegExp(`${N} rows? (?:and |by |of )?${N}(?: columns?)?`)) ?? sc.cut(new RegExp(`${N} down (?:and |by )?${N} across`)));
      const counts = grid || rows ? undefined : sc.dims();
      if (grid) [nx, ny] = [Number(grid[1]), Number(grid[2])];
      else if (rows) [nx, ny] = [Number(rows[2]), Number(rows[1])];
      else if (counts) [nx, ny] = counts;
      else {
        const c = sc.named("times|copies|across|in a row|instances|wide");
        if (c === undefined) return prompts ? { hint: "How many? Say something like 4 by 3 at 8 spacing." } : null;
        const vertical = /\b(?:down|vertical|vertically|in y|along y|up|tall)\b/.test(s);
        nx = vertical ? 1 : c;
        ny = vertical ? c : 1;
      }
      if (!sane(nx) || !sane(ny) || nx * ny < 2) return null;
      const perAxis = sc.cut(new RegExp(`${N} (?:in |along )?x (?:and |by )?${N} (?:in |along )?y\\b`));
      const spacing2 = perAxis ? [Number(perAxis[1]), Number(perAxis[2])] : sc.dims();
      const spacing = sc.named("spacing|pitch|apart|centers|on center|spaced|gap|every") ?? sc.nums()[0];
      return { type: "pattern", nx, ny, dx: spacing2?.[0] ?? spacing, dy: spacing2?.[1] ?? spacing, target };
    },
  },

  // ------------------------------------------------------------ kit grids and motor mounts
  {
    name: "kit",
    words: words("kit drop fill hole holes pattern grid mount mounting motor stepper bolt bolts", ADD_VOCAB, KIT_VOCAB, WHERE_VOCAB, FACE_VOCAB, NEMA),
    run(s) {
      const nema = /\bnema(\d+)\b/.exec(s);
      if (nema) {
        if (nema[1] !== "17" && nema[1] !== "23") return { hint: `I have NEMA 17 and NEMA 23 mounts, not NEMA ${nema[1]}.` };
        const { where, explicit } = whereIn(new Scan(s.replace(/\bnema\d+\b/, " ")));
        // The frame size alone is a noun, not a request.
        if (!explicit && !asksToAdd(s) && !/\b(?:mount|pattern|holes?|bolts?)\b/.test(s)) return null;
        return { type: "kit", what: nema[1] === "17" ? "nema17" : "nema23", where };
      }
      if (/\b(?:kit|gobilda|rev|tetrix|tetris)\b.*\b(?:pattern|grid|holes)\b|\bhole (?:grid|pattern)\b|\bgrid of holes\b|\bmounting grid\b/.test(s)) {
        return { type: "kit", what: "grid", kit: findKit(s)?.key, where: { at: "pointer" }, face: faceIn(new Scan(s)) };
      }
      return null;
    },
  },

  // ------------------------------------------------------------ slot
  {
    name: "slot",
    selfChecked: true,
    words: words("cut drill slot slots long length wide width deep depth deg rotated angled vertical vertically upright horizontal horizontally up down north south lengthwise along", ADD_VOCAB, WHERE_VOCAB, SPEC),
    run(s) {
      if (!/\bslots?\b/.test(s)) return null;
      const sc = new Scan(s);
      const face = placedOn(sc);
      if (!known(sc.s, this.words)) return null;
      const spec = sc.spec();
      if (spec.unknown) return { hint: unknownSize(spec.unknown) };
      const { where, explicit } = whereIn(sc);
      const depth = sc.named("deep|depth");
      const angM = sc.cut(new RegExp(`(?:at |rotated |angled (?:at )?)?${N} deg\\b`));
      const ang = angM ? Number(angM[1]) : /\b(?:vertical|vertically|upright|up and down|north south|along y)\b/.test(s) ? 90 : 0;
      const len = sc.named("long|length");
      // "M4 slot": wide enough for the screw to slide.
      const wid = sc.named("wide|width") ?? (spec.key ? METRIC[spec.key].clearance : undefined);
      const d = sc.dims();
      const rest = sc.nums();
      if (!explicit && !d && !rest.length && len === undefined && wid === undefined && !asksToAdd(s)) return null;
      const slot: Command = { type: "slot", len: len ?? d?.[0] ?? rest[0], wid: wid ?? d?.[1] ?? (len === undefined ? rest[1] : rest[0]), ang, depth, where };
      return face ? { ...slot, face } : slot;
    },
  },

  // ------------------------------------------------------------ pocket / cutout
  {
    name: "pocket",
    selfChecked: true,
    words: words("cut out pocket pockets cutout window recess rectangular rectangle opening notch square deep depth radius way wide width long length tall high height hole", ADD_VOCAB, WHERE_VOCAB),
    run(s) {
      const through = /\b(?:cutout|cut out|window|through|opening|rectangular hole)\b/.test(s);
      const named = /\b(?:pockets?|cutout|cut out|window|rectangular (?:hole|cut|opening)|opening|notch)\b/.test(s);
      // "recess this 2" pushes a face in; "a recess here, 20 by 10" is a pocket.
      const recess = /\ba recess\b|^recess (?:right )?(?:here|there)\b/.test(s) || (/\brecess\b/.test(s) && /\d by \d/.test(s));
      if (!named && !recess) return null;
      const sc = new Scan(s);
      const face = placedOn(sc);
      if (!known(sc.s, this.words)) return null;
      const { where, explicit } = whereIn(sc);
      const depth = sc.named("deep|depth");
      const r = sc.named("corner radius|radius corners|radius");
      const w = sc.named("wide|width|long|length");
      const h = sc.named("tall|high|height");
      const sq = sc.cut(new RegExp(`${N} square\\b|\\bsquare ${N}`));
      const d = sq ? [Number(sq[1] ?? sq[2]), Number(sq[1] ?? sq[2])] : sc.dims();
      const rest = sc.nums();
      if (!explicit && !d && !rest.length && w === undefined && !asksToAdd(s)) return null;
      const pocket: Command = {
        type: "pocket",
        w: w ?? d?.[0] ?? rest[0],
        h: h ?? d?.[1] ?? rest[1] ?? rest[0] ?? w,
        depth: depth ?? d?.[2] ?? (through ? 0 : undefined),
        r, where,
      };
      return face ? { ...pocket, face } : pocket;
    },
  },

  // ------------------------------------------------------------ fillet / chamfer
  {
    name: "fillet and chamfer",
    words: words("fillet fillets round off over out radius rad chamfer chamfers break deburr edge edges corner corners vertical upright top bottom hole holes everything everywhere whole part entire selected selection deg outer outside outline perimeter too", ADD_VOCAB),
    run(s) {
      const isFillet = /\bfillets?\b|\bround (?:off |over |out )?(?:these|this|the|all|those|that|it|every|them)\b|\bradius (?:these|this|the|all|those)\b/.test(s);
      const breaks = /\bbreak (?:these |this |the |all |all the |those |every )?edges?\b|\bdeburr\b/.test(s);
      const isChamfer = /\bchamfers?\b/.test(s) || breaks;
      if (!isFillet && !isChamfer) return null;
      const sc = new Scan(s);
      // A named class of edges wins over "all": "fillet all four corners" means the corners.
      const edges: EdgeTarget =
        /\b(?:outer|outside) corners?\b/.test(s) ? "vertical"
        : /\b(?:outer|outside|outline|perimeter)\b/.test(s) ? "outline"
        : /\bcorners?\b|\bvertical\b|\bupright\b/.test(s) ? "vertical"
        : /\btop\b/.test(s) ? "top"
        : /\bbottom\b/.test(s) ? "bottom"
        : /\bholes?\b/.test(s) ? "holes"
        : /\b(?:all|every|everything|everywhere|whole part|entire)\b/.test(s) || (breaks && !/\b(?:these|this|those|that)\b/.test(s)) ? "all"
        : "pointer";
      sc.cut(/\b4 (?:corners|edges)\b/);
      sc.cut(/\b45 deg\b/);
      const named = sc.named("radius|rad");
      const loose = sc.nums();
      // Two different sizes ("2, actually 3") is a correction we should not guess at.
      const sizes = [...new Set(named === undefined ? loose : [named, ...loose])];
      if (sizes.length > 1) return { hint: `I heard two sizes, ${num(sizes[0], 2)} and ${num(sizes[1], 2)}. Say it again with one.` };
      const v = named ?? loose[0];
      if (v === undefined) {
        return isFillet ? { hint: "What radius? Say fillet these, 2 mil." } : { type: "chamfer", d: 0.5, edges };
      }
      if (!(Math.abs(v) > 0)) return null;
      // "These" is the selection; "this" is whatever is under the mouse, even with a selection left over.
      const these = edges !== "pointer" ? undefined : /\b(?:these|those|selected|selection)\b/.test(s) ? true : /\b(?:this|that)\b/.test(s) ? false : undefined;
      const out: Command = isFillet ? { type: "fillet", r: Math.abs(v), edges } : { type: "chamfer", d: Math.abs(v), edges };
      return these === undefined ? out : { ...out, these };
    },
  },

  // ------------------------------------------------------------ hole
  {
    name: "hole",
    selfChecked: true,
    words: words("drill bore poke punch get hole holes counterbore countersink tap tapped tapping threaded thread close fit tight snug clearance mounting bolt screw screws blind deep depth diameter dia wide across size circle pitch pcd", ADD_VOCAB, WHERE_VOCAB, SPEC),
    run(s) {
      if (!/\bholes?\b|\bdrill\b|\bbore\b|\bcounterbore\b|\bcountersink\b/.test(s)) return null;
      const sc = new Scan(s);
      const face = placedOn(sc);
      if (!known(sc.s, this.words)) return null;
      const spec = sc.spec();
      if (spec.unknown) return { hint: unknownSize(spec.unknown) };
      const fit: HoleFit | undefined = /\btapp?(?:ed|ing)?\b|\bthreaded\b|\bthread\b/.test(s) ? "tap" : /\bclose fit\b|\btight\b|\bsnug\b/.test(s) ? "close" : undefined;
      const cbore = /\bcounterbore\b/.test(s) || undefined;
      const csink = /\bcountersink\b/.test(s) || undefined;
      // The count comes off first, so "a bolt circle of 6 holes, 40 across" reads 40 as the circle.
      const count = sc.cut(new RegExp(`${N} (?:${N} (?:diameter |dia )?)?(?:clearance |mounting |bolt |screw |tapped |counterbore |countersink )*holes\\b`));
      // "four 5 mil holes": the second number is the size of each.
      const each = count?.[2] !== undefined ? Number(count[2]) : undefined;
      // "6 M4 holes on a 40 mil bolt circle": the circle's size, wherever the sentence puts it.
      const ring = "(?:bolt |pitch )?circle|pcd";
      const strictRing = "(?:bolt|pitch) circle|pcd";
      const ringM =
        sc.cut(new RegExp(`\\b(?:on|around|in) an? ${N} (?:diameter |dia |wide )?(?:${ring})\\b`)) ??
        sc.cut(new RegExp(`\\b(?:on|around|in) an? (?:${ring}) (?:of |with a diameter of |diameter |dia )?${N}(?: diameter| dia| across| wide)?`)) ??
        sc.cut(new RegExp(`${N} (?:diameter |dia |wide )?(?:${strictRing})\\b`)) ??
        sc.cut(new RegExp(`\\b(?:${strictRing}) (?:of |with a diameter of |diameter |dia )?${N}(?: diameter| dia| across| wide)?`));
      const { where, explicit } = whereIn(sc);
      if (ringM || /\bcircle\b|\bpcd\b/.test(sc.s)) {
        const ringDia = ringM ? Number(ringM[1]) : undefined;
        sc.cut(/\b(?:(?:on|around|in) an? )?(?:bolt |pitch )?circle(?: of)?\b|\bpcd\b/);
        const n = count ? Number(count[1]) : undefined;
        if (ringDia === undefined || !(ringDia > 0)) return { hint: "How big is the bolt circle? Say 6 holes on a 40 mil bolt circle." };
        if (n === undefined) return { hint: "How many holes on the circle? Say 6 holes on a 40 mil bolt circle." };
        if (!Number.isInteger(n) || n < 2 || n > 60 || where.at === "corners") return null;
        const ringDepth = sc.named("deep|depth");
        let ringHole = each ?? sc.named("diameter|dia|wide|across|bore|drill");
        const left = sc.nums();
        if (left.length > (ringHole === undefined && !spec.key ? 1 : 0)) return null;
        if (ringHole === undefined && !spec.key) ringHole = left[0];
        // A bolt circle with no place named goes round the middle of the face.
        const ringCmd: Command = { type: "hole", spec: spec.key, dia: ringHole, fit, cbore, csink, depth: ringDepth, where: explicit ? where : { at: "center" }, circle: { n, dia: ringDia } };
        return face ? { ...ringCmd, face } : ringCmd;
      }
      // A hole command makes one hole, or the four corner holes. "four M4 holes" with no
      // place named means the corners; "two holes", "four holes here" and plain "M4 holes"
      // have no home in it.
      if (count && Number(count[1]) !== 4) return null;
      const corners = !explicit && !!count;
      if (/\bholes\b/.test(s) && !corners && where.at !== "corners") return null;
      const w: Where = corners ? { at: "corners", inset: insetIn(sc) } : where;
      const depth = sc.named("deep|depth");
      let dia = each ?? sc.named("diameter|dia|wide|across|bore|drill");
      // Whatever numbers are left can only be the diameter, and only one of them.
      const loose = sc.nums();
      if (loose.length > (dia === undefined && !spec.key ? 1 : 0)) return null;
      if (dia === undefined && !spec.key) dia = loose[0];
      // A bare "hole" or "hole in one" says nothing we can act on: it needs a place, a size or a verb.
      const sized = new RegExp(`^(?:a |an )?${N} (?:diameter )?holes?\\b`).test(s);
      if (!explicit && !face && !corners && !spec.key && !sized && !asksToAdd(s) && !/^(?:drill|bore|tap|counterbore|countersink|poke|punch) .*\bholes?\b/.test(s)) return null;
      const hole: Command = { type: "hole", spec: spec.key, dia, fit, cbore, csink, depth, where: w };
      return face ? { ...hole, face } : hole;
    },
  },

  // ------------------------------------------------------------ extrude / cut
  {
    name: "extrude",
    words: words("extrude pull raise grow extend lift push cut lower sink recess press carve shave trim pad boss up down out inward inwards into more deep depth", FACE_VOCAB),
    run(s) {
      const m = /\b(extrude|pull|raise|grow|extend|lift|push|cut|lower|sink|recess|press|carve|shave|trim|pad|boss)\b/.exec(s);
      if (!m) return null;
      const sc = new Scan(s);
      const face = faceIn(sc);
      // Everyday verbs ("cut", "push", "raise") need something to act on; "extrude" does not.
      if (m[1] !== "extrude" && face === "pointer" && !/\b(?:this|that|it|here|there)\b/.test(s)) return null;
      const deep = sc.named("deep|depth");
      const loose = sc.nums();
      const v = deep ?? loose[0];
      if (v === undefined) return { hint: "By how much? Say extrude this 20." };
      // One distance only: "20, no, 25" is a correction we should not guess at.
      if (v === 0) return null;
      if (loose.length > (deep === undefined ? 1 : 0)) {
        const heard = [...new Set(deep === undefined ? loose : [deep, ...loose])];
        return heard.length > 1 ? { hint: `I heard two distances, ${num(heard[0], 2)} and ${num(heard[1], 2)}. Say it again with one.` } : null;
      }
      const negative = v < 0 || deep !== undefined || /\b(?:push|cut|lower|sink|recess|press|carve|shave|trim)\b/.test(s) || /\b(?:down|inward|inwards|into|in)\b/.test(sc.s);
      const out: Command = { type: "extrude", dist: negative ? -Math.abs(v) : Math.abs(v), face };
      // "Extrude these": a selected face wins over the face under the mouse.
      return face === "pointer" && /\b(?:these|those|selected)\b/.test(s) ? { ...out, these: true } : out;
    },
  },
];

/** Sentences phrased as questions. Only the inspect rule may take them. */
const QUESTION = /^(?:how|what|whats|why|when|whens|who|whos|where|wheres|which|is|isnt|are|arent|does|doesnt|did|will|would|should|shall|can|could|do (?:i|we|you|they|it|this|that|these|the))\b/;

function asksToAdd(s: string): boolean {
  return /^(?:add|put|place|drop|make|cut|give me|i need|i want|we need|we want)\b/.test(s);
}

function unknownSize(size: string): string {
  return `I do not have a hole size for ${size}. Try ${Object.keys(METRIC).slice(0, -1).join(", ")} or ${Object.keys(METRIC).at(-1)}.`;
}

function parseSegment(s: string): Command[] | Hint | null {
  const question = QUESTION.test(s);
  for (const rule of rules) {
    if (question && !rule.answers) continue;
    const r = rule.run(s);
    if (!r) continue;
    // A keyword match is not enough: every word has to belong to this family.
    if (!rule.selfChecked && !known(s, rule.words)) continue;
    if (Array.isArray(r)) return r;
    return "hint" in r ? r : [r];
  }
  return null;
}

function parseOk(s: string): boolean {
  const r = parseSegment(s);
  return !!r && !("hint" in r);
}

// ---------------------------------------------------------------- compound sentences

const HARD_SPLIT = /\b(?:and then|then|after that|and after that|next|followed by|and also|also)\b/;
/** First words a clause can start with. Deliberately not numbers: "and 3 thick" continues the clause before it. */
const CLAUSE_START = words(
  "start make create new build begin give add put place drill bore fillet chamfer round radius break deburr extrude pull push raise lower cut sink extend",
  "pattern array repeat duplicate copy export save download send share show hide toggle turn display undo redo revert oops delete remove erase move shift nudge slide",
  "change set update edit adjust increase decrease reduce lengthen shorten widen thicken top bottom front back rear left right side iso isometric flip zoom spin stop section slice rotate orbit tilt lay stand",
  "slot hole holes pocket cutout notch how what whats will does is where wheres select deselect clear go use switch reset isolate fit center wireframe xray shaded look view from plate disc lbracket bracket i we",
);
/** More soft boundaries than this is not a spoken command, and not worth the search. */
const MAX_CLAUSES = 12;

// A screw size does not start a clause: in "hole here, M4, counterbored" it finishes the one before.
function startsClause(s: string): boolean {
  const first = s.replace(/^(?:a|an|the|another) /, "").split(" ")[0];
  return CLAUSE_START.has(first) || /^nema\d/.test(first);
}

/**
 * Split "start a plate ... then fillet the corners 4" into separate commands.
 * "then" always splits. "and" and a comma split only where every piece stands
 * as a command on its own, so "25 long and 6 wide" and "hole here, M4" stay whole.
 */
function segments(marked: string): string[] {
  const out: string[] = [];
  for (const part of marked.split(HARD_SPLIT)) {
    const pieces = part.split(/\s*(\band\b|\|)\s*/);
    // pieces alternates text, separator, text, ...
    const bits: string[] = [];
    const joins: string[] = [];
    for (let i = 0; i < pieces.length; i += 2) {
      const text = pieces[i].trim();
      if (!text) continue;
      if (bits.length) joins.push(pieces[i - 1] === "and" ? " and " : " ");
      bits.push(text);
    }
    if (!bits.length) continue;
    const glue = (from: number, to: number) => bits.slice(from + 1, to).reduce((acc, b, k) => acc + joins[from + k] + b, bits[from]);
    if (bits.length > MAX_CLAUSES) {
      out.push(glue(0, bits.length));
      continue;
    }
    // Earliest split first: can bits[from..] be cut into commands?
    const memo = new Map<number, string[] | null>();
    const cutFrom = (from: number): string[] | null => {
      if (from === bits.length) return [];
      const seen = memo.get(from);
      if (seen !== undefined) return seen;
      let found: string[] | null = null;
      for (let to = from + 1; to <= bits.length && !found; to++) {
        if (to < bits.length && !startsClause(bits[to])) continue;
        const clause = glue(from, to);
        if (!parseOk(clause)) continue;
        const rest = cutFrom(to);
        if (rest) found = [clause, ...rest];
      }
      memo.set(from, found);
      return found;
    };
    out.push(...(cutFrom(0) ?? [glue(0, bits.length)]));
  }
  return out;
}

const NOTHING = (normalized: string, hint?: string): ParseResult => (hint ? { ok: false, commands: [], normalized, hint } : { ok: false, commands: [], normalized });

/** "Extrude this 20, no, 25": a number taken back and said again. */
const CORRECTION = new RegExp(`^(.*\\d.*?) (?:no|nope|sorry|wait|i mean|i meant)(?: (?:no|sorry|i mean|i meant))* ${N}(?: mil| mm| millimetres| millimeters)?$`);
/** "No, 5" or "I meant 5" on its own: the last step, with that number. */
const BARE_CORRECTION = new RegExp(`^(?:no|nope|sorry|actually|wait|i mean|i meant|make that|no make that|no make it)(?: (?:no|sorry|actually|i mean|i meant|make that|make it))* ${N}(?: mil| mm| millimetres| millimeters)?$`);

export function parse(raw: string): ParseResult {
  if (typeof raw !== "string" || raw.length > MAX_LENGTH) return NOTHING("");
  const marked = tidy(raw);
  const normalized = unmark(marked);
  if (!normalized) return NOTHING(normalized);

  const bare = BARE_CORRECTION.exec(normalized);
  if (bare) return { ok: true, commands: [{ type: "edit", target: { by: "last" }, value: Number(bare[1]) }], normalized };
  const fix = CORRECTION.exec(normalized);
  if (fix) {
    // Said again with the new number in place of the last one before the correction.
    const head = fix[1];
    const at = [...head.matchAll(new RegExp(N, "g"))].at(-1);
    if (at && at.index !== undefined) {
      const again = `${head.slice(0, at.index)}${at[0].replace(at[1], fix[2])}${head.slice(at.index + at[0].length)}`;
      const r = parse(again);
      if (r.ok) return { ...r, normalized };
    }
  }

  const commands: Command[] = [];
  let hint: string | undefined;
  let clean = true;
  const parts = segments(marked);
  for (const p of parts) {
    const r = parseSegment(p);
    if (r && !("hint" in r)) commands.push(...r);
    else {
      clean = false;
      hint ??= r?.hint;
    }
  }
  if (clean && commands.length) return { ok: true, commands, normalized };
  // The split was wrong or one clause is not a command: try the sentence as a whole.
  // ("export the STL, then send it to the build channel" only makes sense in one piece.)
  const whole = parts.length === 1 && parts[0] === normalized ? null : parseSegment(normalized);
  if (whole && !("hint" in whole)) return { ok: true, commands: whole, normalized };
  return NOTHING(normalized, hint ?? whole?.hint);
}
