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
import { findProcess } from "./dfm";
import { findKit, findMaterial, KITS, MATERIALS, METRIC } from "./standards";
import type {
  BaseDim,
  IssueRule,
  Command,
  EdgeTarget,
  ExportFormat,
  FaceTarget,
  FeatureKind,
  FeatureTarget,
  HoleFit,
  Process,
  ViewName,
  Where,
} from "./types";

export interface ParseResult {
  ok: boolean;
  commands: Command[];
  normalized: string;
  /** When ok is false: what was missing, phrased as a prompt. */
  hint?: string;
  /**
   * Lenient mode only: the sentence as it was understood, in plain words, when the
   * words had to be repaired first ("startup plate" heard for "start a plate").
   * Unset when the words were taken as said.
   */
  heardAs?: string;
}

export interface ParseOptions {
  /**
   * The person is clearly talking to the app (typing or dictating into its command
   * bar, or the tab has focus): forgive misheard, dropped, merged and extra words,
   * and take short phrases ("again", "make it bigger") that could mean anything elsewhere.
   * Strict (the default) is the gate for sentences that may not be meant for the app.
   */
  lenient?: boolean;
}

/** Set for the length of one lenient parse. parse() is synchronous, so a module flag is enough. */
let LENIENT = false;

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
  // "go build a plate" is a request to build one, not the goBILDA kit.
  [/\bgo ?b(?:u)?ild(?:a|er)\b(?! (?:new )?(?:plate|lbracket|bracket|disc|disk|sheet|panel)\b)|\bgo build a\b(?! (?:new )?(?:plate|lbracket|bracket|disc|disk|sheet|panel|hole|slot|pocket)\b)/g, "gobilda"],
  // "one more hole here" is another hole; "one more" alone is the repeat command.
  [/\bone more (?=(?:holes?|slots?|pockets?|cutouts?|windows?)\b)/g, "another "],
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
  // "change the thickness two 5": "two" is the homophone of "to", said before the number meant.
  [/\b(thickness|length|width|height|depth|diameter|radius|spacing|pitch) (?:too|two) (?=-?\d|(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty)\b)/g, "$1 to "],
  // Greetings in front of a command say nothing about it.
  [/^ ?(?:good (?:morning|afternoon|evening)|hello|hi there|hey there|hiya|howdy)\b/g, " "],
  // "nah, get rid of it": a spoken shrug.
  [/^ ?(?:nah|naw|meh)\b/g, " "],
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
  [/\b(holes? (?:right )?(?:here|there)) (?:\| )?(?:and|am|im|an|in|em) (?:(\d+)|for|fore)(?=(?: (?:please|pls|thanks|thank you|now))* \||(?: (?:please|pls|thanks|thank you|now))*$)/g, (m, lead, n) => (METRIC[`M${n ?? 4}`] ? `${lead} m${n ?? 4}` : m)],
  // "put an M4 hole here" heard as "put an and four hole here".
  [/\b(an?|the|one) (?:and|am|em|an|in) (\d+(?:\.\d+)?)(?= (?:(?:clearance|tapped|counterbored?|countersunk|countersink|counterbore|mounting|bolt|screw) )*holes?\b)/g, (m, lead, n) => (METRIC[`M${n}`] ? `${lead} m${n}` : m)],  [/\b(?:minus|negative) (\d)/g, "-$1"],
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
  "i would like you to|id like you to|would you mind|you can|you could|im going to|i am going to|im gonna|were going to|we are going to|" +
  "lets|let us|let me|go ahead and|go on and|go and|go(?= (?:build|make|create|start|draw|add|put|drill|fillet|chamfer|extrude|pattern)\\b)|" +
  "try to|how about we|how about|why dont we|do me a favou?r and";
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
  // "a plate 96 times 64", "96 into 64" (said for "by"): only about a size, never a pattern count.
  if (/\b(?:plate|sheet|panel|lbracket|bracket|disc|disk|slot|pocket|cutout|window|recess)\b/.test(s) && !/\b(?:pattern|array|repeat|around|copies|circle)\b/.test(s)) {
    s = s.replace(/(\d) (?:times|into|cross|multiplied by) (?=-?\d)/g, "$1 by ");
  }

  // Units: everything becomes bare millimetres.
  s = s.replace(new RegExp(`${N} cm\\b`, "g"), (_, a) => String(round(Number(a) * 10)));
  s = s.replace(new RegExp(`${N} inch\\b`, "g"), (_, a) => String(round(Number(a) * 25.4)));
  s = s.replace(/(\d) mm\b/g, "$1");
  s = s.replace(/\bmm\b/g, " ").replace(/\s+/g, " ");
  // "150mm x 75mm" only shows its "x" as a "by" once the units are gone.
  s = s.replace(/(\d) x (?=\d)/g, "$1 by ");

  s = s.replace(new RegExp(String.raw`\b(?:my|our) (?=(?:${OWNED})\b)`, "g"), "the ");
  // "Is it ok?" asks for the checks; the "ok" is the question, not a filler.
  s = s.replace(/^(?:\| )?((?:is|are) (?:it|this|that|the (?:part|plate|bracket|disc|design|model))) (?:ok|okay|alright|all right|fine)(?= \||$)/, "$1 good");
  s = s.replace(FILLER, " ").replace(/\s+/g, " ").trim();
  s = s.replace(/\b(?:can|could|may) (?:i|we) (?:get|have)\b|\blets (?:get|have)\b|\bi(?: woul)?d like\b(?! to\b)/g, "give me");
  s = `${s} `.replace(ASKING_LEAD, "$1").trim().replace(ASKING_TAIL, "");
  // "No, make it 70 long": a correction, said as a new command.
  s = s.replace(/^(?:no|nope) (?:\| )?(?=(?:make|change|set|resize)\b)/, "");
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
  // "A hole near the corner here": one corner, and "here" says which. The pointer wins.
  if (/\b(?:here|there)\b/.test(sc.s) && /\b(?:near|by|at|in|close to|next to) (?:the |a |this |that |one )?corner\b/.test(sc.s) && !/\b(?:each|every|all|4) corners?\b|\bcorners\b/.test(sc.s)) {
    sc.cut(/\b(?:near|by|at|in|close to|next to) (?:the |a |this |that |one )?corner\b/);
  }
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
    sc.cut(new RegExp(`\\b${lead} (?:the )?(top|bottom|underside)(?: face| side| surface)?\\b(?! (?:left|right|front|back|rear|corner|corners|edge|edges|half|view)\\b)`)) ??
    sc.cut(new RegExp(`\\b${lead} (?:the )?(front|back|rear|left|right) (?:face|side|surface)\\b`));
  if (!m) return undefined;
  return (m[1] === "rear" ? "back" : m[1] === "underside" ? "bottom" : m[1]) as FaceTarget;
}

type SizeName = "tiny" | "small" | "medium" | "big" | "huge";

/**
 * What a size word means on a new feature when no number was said ("a small hole
 * here", "a big slot"). One table, so a small hole and a small slot fit the same screw.
 * Holes are screw sizes; slots are length by width; pockets are width by height.
 */
export const SIZE_WORDS: Record<SizeName, { hole: string; slot: [number, number]; pocket: [number, number] }> = {
  tiny: { hole: "M2", slot: [8, 2.4], pocket: [6, 6] },
  small: { hole: "M3", slot: [12, 3.4], pocket: [10, 10] },
  medium: { hole: "M4", slot: [20, 4.5], pocket: [20, 15] },
  big: { hole: "M6", slot: [30, 6.6], pocket: [30, 20] },
  huge: { hole: "M10", slot: [40, 11], pocket: [50, 30] },
};

const SIZE_ALIAS: Record<string, SizeName> = {
  tiny: "tiny", teeny: "tiny", wee: "tiny", miniature: "tiny", mini: "tiny",
  small: "small", little: "small", smallish: "small",
  medium: "medium", normal: "medium", regular: "medium", standard: "medium", average: "medium", mid: "medium",
  big: "big", large: "big", biggish: "big", bigger: "big", larger: "big",
  huge: "huge", massive: "huge", giant: "huge", enormous: "huge",
};
const SIZE_NAME = new RegExp(`\\b(${Object.keys(SIZE_ALIAS).filter((w) => w !== "bigger" && w !== "larger").join("|")}|(?:a )?(?:bigger|larger) (?=(?:\\w+ )?(?:holes?|slots?|pockets?|cutouts?|windows?)\\b))(?: sized?)?\\b`);

/** Cut a size word ("a small hole") off the sentence: which size it names. */
function sizeIn(sc: Scan): SizeName | undefined {
  const m = sc.cut(SIZE_NAME);
  return m ? SIZE_ALIAS[m[1].replace(/^a /, "").trim()] : undefined;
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
/** "A bit", "slightly": how much, when no number is said. The session picks the step either way. */
const DEGREE = "(?:(?:a )?(?:little |tiny )?(?:bit|touch|tad|smidge|smidgen|hair)|a little|slightly|somewhat|a lot|lots|much|way|quite a bit|a fair bit|a good bit)";
/** The amounts that ask for a clearly bigger step than "a bit". */
const BIG_DEGREE = /\b(?:a lot|lots|much|way|quite a bit|a fair bit|a good bit)\b/;
const DEGREE_VOCAB ="little tiny bit touch tad smidge smidgen hair slightly somewhat lot lots much way quite fair good even more";
const EDIT_DIR = "bigger|larger|smaller|wider|narrower|longer|shorter|deeper|shallower|tighter|looser|taller|thicker|thinner|higher|lower";

function dimOf(word: string): BaseDim {
  if (/long|length|short/.test(word)) return "length";
  if (/wide|width|wider|narrow/.test(word)) return "width";
  if (/thick|thin/.test(word)) return "thickness";
  if (/across|diameter/.test(word)) return "diameter";
  return "height";
}

const STAND_NOUN = "(?:stand|dock|holder|cradle|rest)";
const DEVICE = "(?:phone|iphone|mobile|cell ?phone|smartphone|tablet|ipad|device|desk)";
const PARAM_KIND = "hole|slot|pocket|pattern|fillet|chamfer|ring|extrude|grid";
const PARAM_WORD = "diameter|radius|inset|spacing|length|width|height|depth|distance|columns|rows|count|pitch";
/** Which problem a "fix the ..." sentence names. */
const FIX_RULES: [RegExp, IssueRule][] = [
  [/\b(?:tip|tips|tipping|tippy|fall|falls|falling|stability|unstable|balance)\b/, "tip_over"],
  [/\b(?:wobble|wobbles|wobbly|flex|flexes|flexing|bendy|bending|springy)\b/, "flex"],
  [/\bholes?\b.*\b(?:edge|edges|close)\b|\bedge\b/, "hole_edge"],
  [/\b(?:clearance|kerf|tight holes?|bolt holes?)\b/, "hole_fit"],
  [/\b(?:small|tiny) holes?\b/, "small_hole"],
  [/\b(?:thin|wall|walls|floor)\b/, "thin_wall"],
  [/\bcorners?\b/, "sharp_corner"],
  [/\bslots?\b/, "narrow_slot"],
];

const rules: Rule[] = [
  // ------------------------------------------------------------ a stand for a phone or tablet
  {
    name: "stand",
    words: words(
      "start make create new build draw begin give need want generate design model sketch print",
      "phone iphone mobile cell cellphone smartphone tablet ipad device desk stand dock holder cradle rest my our your",
      "wide deep long tall high thick width depth length height thickness deg degrees degree angle angled leaning lean leans tilted tilt back that which fits fit holds hold",
    ),
    run(s) {
      if (!new RegExp(`\\b${DEVICE} ${STAND_NOUN}\\b|\\b${STAND_NOUN} for (?:a |an |my |our |your |the )?${DEVICE}\\b`).test(s)) return null;
      const leads = new RegExp(`^(?:a |an |new |another )?${DEVICE} ${STAND_NOUN}\\b`).test(s);
      if (!CREATE_VERB.test(s) && !/^print\b/.test(s) && !leads) return null;
      const sc = new Scan(s);
      const angle = sc.named("deg|degrees|degree");
      const out: Command = { type: "create", shape: "stand" };
      if (/\b(?:tablet|ipad)\b/.test(s)) out.device = "tablet";
      const width = sc.named("wide|width");
      const length = sc.named("deep|long|depth|length");
      const height = sc.named("tall|high|height");
      const thickness = sc.named("thick|thickness");
      if (sc.nums().length) return null;
      if (width !== undefined) out.width = width;
      if (length !== undefined) out.length = length;
      if (height !== undefined) out.height = height;
      if (thickness !== undefined) out.thickness = thickness;
      if (angle !== undefined) out.angle = angle;
      return out;
    },
  },

  // ------------------------------------------------------------ design checks and their fixes
  {
    name: "check",
    answers: true,
    words: words(
      "check checks checking run do verify validate review audit test analyze analyse design dfm manufacturing manufacturability physics lint relint",
      "my part model stand plate bracket disc for with issues issue problems problem errors flaws mistakes wrong anything something any there",
      "is are can could will would does do should i we you be print printed printing printable printer 3d laser cut cutting cutter cnc mill milled milling machine machined machining",
      "make made manufacture manufactured manufacturable makeable tip tips over fall falls stable sturdy strong enough hold up work ok okay good ready what whats now please",
    ),
    run(s) {
      const part = "(?:it|this|that|the (?:part|design|model|stand|plate|bracket|disc)|my (?:part|design|model|stand))";
      const asked =
        // The hardware linter: "lint it", "lint this for CNC", "lint for laser cutting".
        new RegExp(`^(?:please )?(?:lint|re ?lint)(?: ${part})?(?: for\\b.*)?$`).test(s) ||
        new RegExp(`^(?:please )?(?:check|verify|validate|review|audit|test|analy[sz]e) ${part}\\b`).test(s) ||
        /^(?:please )?(?:run|do) (?:a |the )?(?:design |dfm |manufacturing |physics )?(?:check|checks|review|audit)\b/.test(s) ||
        /^(?:design|dfm|manufacturing|manufacturability|physics) (?:check|checks|review|audit)\b/.test(s) ||
        /^check (?:for )?(?:any |the )?(?:issues|problems|errors|flaws|mistakes)\b/.test(s) ||
        /^check (?:the )?(?:design|dfm|manufacturability|physics)\b/.test(s) ||
        new RegExp(`^(?:is|are) (?:there )?(?:anything|something|any (?:issues|problems|errors|flaws)) (?:wrong )?(?:with ${part})?$`).test(s) ||
        new RegExp(`^(?:what is|whats) wrong(?: with ${part})?$`).test(s) ||
        new RegExp(`^any (?:issues|problems|errors|flaws)(?: with ${part})?$`).test(s) ||
        new RegExp(`^(?:can|could|should) (?:i|we|you) (?:3d )?(?:print|laser cut|cut|mill|machine|make|manufacture) ${part}\\b`).test(s) ||
        new RegExp(`^(?:is|are) ${part} (?:3d )?(?:printable|manufacturable|makeable|stable|sturdy|strong enough|ready|ok|okay|good)\\b`).test(s) ||
        new RegExp(`^(?:will|would|does|can|could) ${part} (?:3d )?(?:print|tip|tip over|fall over|fall|hold up|hold|work)\\b`).test(s);
      if (!asked) return null;
      const named = /\b(?:print|printed|printing|printable|printer|laser|cnc|mill|milled|milling|machine|machined|machining)\b/.test(s) ? findProcess(s) : null;
      return named ? { type: "check", process: named } : { type: "check" };
    },
  },
  {
    name: "picture",
    words: words(
      "take grab save get capture snap give show send picture pic photo image screenshot screen shot snapshot render",
      "of part model stand plate bracket disc view from side front back rear top bottom left right iso isometric above below now please",
    ),
    run(s) {
      const noun = "(?:picture|pic|photo|image|screenshot|screen shot|snapshot|render)";
      if (!new RegExp(`^(?:please )?(?:(?:take|grab|save|get|capture|snap|give me|show me) (?:a |an |the )?${noun}|${noun})\\b`).test(s)) return null;
      const side = /\b(?:from|of) (?:the )?(top|bottom|front|back|rear|left|right|side|iso|isometric|above|below)\b/.exec(s);
      const view = side ? VIEW_OF[side[1]] : undefined;
      return view ? { type: "snapshot", view } : { type: "snapshot" };
    },
  },
  {
    name: "fix",
    words: words(
      "fix fixed repair resolve solve correct sort out yes ok okay please go ahead now for me up auto autofix",
      "issue issues problem problems error errors warning warnings flaw flaws all every everything first worst",
      "thin wall walls floor hole holes edge edges close tip tips tipping tippy over fall falls falling stability unstable balance wobble wobbles wobbly flex flexes flexing bendy bending springy corner corners sharp slot slots narrow small tiny too",
      "clearance kerf tight bolt print printing printed 3d laser cut cutting cnc mill milling machining make it printable manufacturable millable",
    ),
    run(s) {
      const lead = "(?:(?:yes|ok|okay|please|go ahead and|now) )*";
      // "Auto-fix", "auto fix it for CNC": every finding, for that process when one is named.
      const auto = new RegExp(`^${lead}auto ?fix\\b(.*)$`).exec(s);
      // "Make it printable", "make it manufacturable for laser cutting".
      const make = new RegExp(`^${lead}make (?:it|this|that|the part) (printable|millable|machinable|laser ?cuttable|manufacturable|makeable)\\b(.*)$`).exec(s);
      if (auto || make) {
        const able: Record<string, Process> = { printable: "fdm", millable: "cnc", machinable: "cnc", "laser cuttable": "laser", lasercuttable: "laser" };
        const process = make && able[make[1]] ? able[make[1]] : findProcess(auto ? auto[1] : make![2]);
        return process ? { type: "fix", all: true, process } : { type: "fix", all: true };
      }
      const m = new RegExp(`^${lead}(?:fix|repair|resolve|solve|correct|sort out)\\b(.*)$`).exec(s);
      if (!m) return null;
      const rest = m[1].trim();
      // "Fix it for laser cutting": Auto-Fix for that process.
      const forProcess = /\bfor (?:the )?(.+)$/.exec(rest);
      const process = forProcess ? findProcess(forProcess[1]) : null;
      if (process) return { type: "fix", all: true, process };
      if (/\b(?:all|every|everything|them|those|these|issues|problems|errors|warnings|flaws)\b/.test(rest)) return { type: "fix", all: true };
      const named = FIX_RULES.find(([re]) => re.test(rest));
      return named ? { type: "fix", rule: named[1] } : { type: "fix" };
    },
  },
  {
    name: "process",
    words: words(
      "set use switch change make process method manufacturing way made be will going gonna im am were are is go move flip to over back ok okay now please",
      "print printed printing printer 3d laser cut cutting cutter cnc mill milled milling machine machined machining waterjet sheet",
    ),
    run(s) {
      const m =
        /^(?:set|switch|change) (?:the )?(?:process|method|manufacturing(?: method| process)?)(?: to| for)? (.+)$/.exec(s) ||
        // "Switch to CNC", "go to laser cutting", "change it to 3D printing".
        /^(?:(?:ok|okay|now|please) )*(?:switch|change|go|move|flip)(?: it| this| over| back)? to ((?:3d )?print\w*|(?:a )?laser(?: cut\w*)?|cnc(?: mill\w*| machin\w*)?|mill\w*|machin\w*)$/.exec(s) ||
        /^(?:i am|im|we are|were) (?:going to |gonna )?((?:3d )?(?:print|laser cut|mill|machine)\w*)(?: (?:it|this|that))?$/.exec(s) ||
        /^use ((?:3d )?printing|laser cutting|cnc(?: milling| machining)?|a laser(?: cutter)?|a (?:3d )?printer|a (?:cnc )?(?:mill|machine))$/.exec(s) ||
        /^(?:it|this|that) (?:will be|is going to be|is) ((?:3d )?printed|laser cut|milled|machined|cnc machined|cnc milled)$/.exec(s);
      const process = m ? findProcess(m[1]) : null;
      return process ? { type: "process", process } : null;
    },
  },

  // ------------------------------------------------------------ named parameters, and a stand's own sizes
  {
    name: "parameters",
    answers: true,
    words: words(
      "set change make update adjust lean tilt put list show what are whats parameter parameters dimensions numbers named called can",
      "angle lip gap base rest depth length height deep long tall high back forward upright more less steeper flatter deg degrees degree should be is stand phone tablet further straighter leg legs both each vertical standing",
      "hole slot pocket pattern fillet chamfer ring extrude grid diameter radius inset spacing width distance columns rows count pitch",
      COMPARE.replace(/\|/g, " "),
      DEGREE_VOCAB,
    ),
    run(s) {
      if (/^(?:list|show)(?: me)?(?: all)?(?: the)? parameters$|^(?:what are|whats) the parameters$|^what (?:parameters )?can i change$|^parameters$/.test(s)) return { type: "inspect", q: "parameters" };
      if (QUESTION.test(s)) return null;
      const sc = new Scan(s);
      const lead = "(?:set|change|make|update|adjust|put)";
      // "Set hole 1 diameter to 5": a later step's number, by its parameter name.
      const named = new RegExp(`^${lead} (?:the )?(?:parameter )?(${PARAM_KIND}) ?(\\d+) (${PARAM_WORD})(?: parameter)? (?:to |at |be )?${N}$`).exec(s);
      if (named) return { type: "param", name: `${named[1]}${named[2]}_${named[3]}`, value: Number(named[4]) };
      // The stand's lean: "lean it back to 50 degrees", "set the angle to 60", "tilt it back a bit".
      const lean = new RegExp(`^(?:lean|tilt) (?:it|this|that|the (?:rest|back|stand|phone|tablet)) (?:back |forward )?(?:to |at |by )?${N}(?: deg| degrees?)?$`).exec(s)
        ?? new RegExp(`^${lead} (?:the |its )?(?:lean|tilt|(?:stand|rest|back rest|phone|tablet) angle) (?:to |at |be )?${N}(?: deg| degrees?)?$`).exec(s);
      if (lean) return { type: "resize", dim: "angle", value: Number(lean[1]) };
      if (/^(?:lean|tilt) (?:it|this|that|the (?:rest|back|stand)) (?:back|further back)(?: (?:a )?(?:bit|little|more|some|further))*$|^make (?:it|the (?:rest|back|stand)) (?:lean back more|flatter|less upright)$/.test(s)) return { type: "resize", dim: "angle", dir: -1 };
      if (/^(?:lean|tilt) (?:it|this|that|the (?:rest|back|stand)) forward(?: (?:a )?(?:bit|little|more|some))*$|^(?:make|stand) (?:it|the (?:rest|back|stand)) (?:more upright|steeper|up straighter|up)$/.test(s)) return { type: "resize", dim: "angle", dir: 1 };
      // The stand's other sizes, by the names people use for them.
      const sized: [string, BaseDim][] = [
        ["lip(?: height)?", "lip"], ["gap", "gap"], ["base(?: leg)?(?: depth| length)?", "length"], ["(?:back )?rest(?: height| length)?", "height"],
        ["upright(?: leg)?(?: height| length)?", "height"], ["(?:vertical|upright|standing) leg", "height"],
      ];
      // An L-bracket's "legs": both of them.
      const legs = new RegExp(`^${lead} (?:the |both |both the |its )?legs (?:to |at |be )?${N}(?: (?:long|tall|high))?(?: each)?$`).exec(s);
      if (legs) return [{ type: "resize", dim: "length", value: Number(legs[1]) }, { type: "resize", dim: "height", value: Number(legs[1]) }];
      for (const [word, dim] of sized) {
        const m = sc.has(new RegExp(`^${lead} (?:the |its )?${word}\\b`)) ? new RegExp(`^${lead} (?:the |its )?${word} (?:to |at |be )?${N}(?: (?:deep|long|tall|high))?$`).exec(s) : null;
        if (m) return { type: "resize", dim, value: Number(m[1]) };
        const grow = new RegExp(`^make (?:the |its )?${word} (?:(?:a )?(?:bit|little|lot|much) )?(longer|deeper|taller|higher|bigger|wider|shorter|shallower|lower|smaller|narrower)$`).exec(s);
        if (grow) return { type: "resize", dim, dir: /^(?:longer|deeper|taller|higher|bigger|wider)$/.test(grow[1]) ? 1 : -1 };
      }
      // "Set parameter lip to 15", "set the gap parameter to 12": any name; the session knows which exist.
      const free = new RegExp(`^${lead} (?:the )?parameter ([a-z][a-z0-9 ]*?) (?:to |at |be )${N}$`).exec(s) ?? new RegExp(`^${lead} (?:the )?([a-z][a-z0-9 ]*?) parameter (?:to |at |be )${N}$`).exec(s);
      if (free) return { type: "param", name: free[1].trim().replace(/ /g, "_"), value: Number(free[2]) };
      return null;
    },
  },

  // ------------------------------------------------------------ history
  {
    name: "history",
    words: words("undo redo re do oops whoops no wait revert take back go roll jump rewind before right added adding step steps times start over scratch fresh clear everything part model new reset delete scrap wipe put bring last feature operation never mind nevermind", "forget about cancel nope not thats is was wrong oh second next make create begin open add give end", KIND_VOCAB),
    run(s) {
      if (/^scrap (?:that|it|this)(?: one| step)?$/.test(s)) return { type: "undo", n: 1 };
      // Said to the app, these take back the last step. Anywhere else they could mean anything.
      if (LENIENT && /^(?:forget (?:that|it|about it|about that)|cancel (?:that|it|that step|the last step)|nope|no not that|not that|thats wrong|that is wrong|that was wrong|no thats wrong|wrong|no no(?: no)*|oh no|back|go back 1|go back 1 step|back 1 step|1 step back|take it back)$/.test(s)) {
        return { type: "undo", n: 1 };
      }
      // "New part" is a request for a second part, not to clear this one: the open part stays on the shelf.
      if (/^(?:(?:start|make|create|begin|open|add|give me) )?(?:a |an )?(?:new|another|second|fresh|next) (?:part|one)$|^new$/.test(s) && (s !== "new" || LENIENT) && !/^(?:open )?(?:the )?next (?:part|one)$/.test(s)) {
        return { hint: "What shall I start? Say start a plate 96 by 64, or a disc 40 across. This part stays on the shelf." };
      }
      if (/^(?:start over|start again|start from scratch|start fresh|clear everything|clear the (?:part|model)|reset(?: everything| the (?:part|model))?|delete everything|scrap everything|scrap the part|wipe everything)$/.test(s)) {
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
      // "Redo all", "go to the end": every step that was undone comes back.
      if (/^(?:redo (?:all|everything|it all|all of it|all the steps)|(?:go|jump|skip) (?:forward )?to the end|forward to the end)$/.test(s)) return { type: "redo", n: 99 };
      return null;
    },
  },

  // ------------------------------------------------------------ the parts shelf
  {
    name: "parts",
    answers: true,
    words: words(
      "open reopen re go back to switch swap change show me load bring up return jump take move part parts next previous prev last other another earlier",
      ORDINALS.join(" "),
      "number what which do did i we have got made list all how many is are there so far delete remove trash discard bin throw away get rid of this that current my shelf on whats",
      "one plate bracket lbracket disc stand still kept am",
    ),
    run(s) {
      // Said to the app: "next", "previous", "the first one", "go back to the plate".
      if (LENIENT && /^(?:the )?(?:next|next one)$/.test(s)) return { type: "part", op: "next" };
      if (LENIENT && /^(?:the )?(?:previous|prev|previous one)$/.test(s)) return { type: "part", op: "prev" };
      const one = new RegExp(`^(?:open|go to|go back to|back to|switch to|switch back to|take me to|take me back to|show me|bring up|return to|jump to) the (${ORDINALS.join("|")}|last|other) one$`).exec(s);
      if (one && LENIENT) return one[1] === "other" ? { type: "part", op: "next" } : one[1] === "last" ? { type: "part", op: "prev" } : { type: "part", op: "open", n: ORDINALS.indexOf(one[1]) + 1 };
      const kindName = /^(?:open|reopen|go to|go back to|back to|switch to|switch back to|take me to|take me back to|bring up|return to|jump to) the (plate|lbracket|bracket|disc|disk|stand)$/.exec(s);
      if (kindName) return { type: "part", op: "open", kind: kindName[1] === "bracket" ? "lbracket" : kindName[1] === "disk" ? "disc" : (kindName[1] as "plate" | "lbracket" | "disc" | "stand") };
      if (/^(?:is|are) the other (?:one|part|parts|ones) still (?:there|here|kept)$|^(?:which|what) part (?:is (?:this|open)|am i (?:on|in))$|^(?:where|wheres) (?:is )?the other (?:one|part)$/.test(s)) return { type: "part", op: "list" };
      if (!/\bparts?\b/.test(s)) return null;
      // "Delete part to": deleting on a misheard number is not a guess worth taking.
      const misheard = /^(?:delete|remove|trash|discard|bin|throw away|get rid of) (?:the )?part (to|too|won|for|tree)$/.exec(s);
      if (misheard) return LENIENT ? { hint: `Delete part ${{ to: 2, too: 2, won: 1, for: 4, tree: 3 }[misheard[1] as "to"]}? Say delete part ${{ to: 2, too: 2, won: 1, for: 4, tree: 3 }[misheard[1] as "to"]}.` } : null;
      const ord = new RegExp(`\\b(${ORDINALS.join("|")}) part\\b`).exec(s);
      const said = new RegExp(`\\bpart (?:number )?${N}`).exec(s);
      const n = said ? Number(said[1]) : ord ? ORDINALS.indexOf(ord[1]) + 1 : undefined;
      const sane = n === undefined || (Number.isInteger(n) && n >= 1 && n <= 99);
      const which = String.raw`(?:part (?:number )?-?\d+(?:\.\d+)?|(?:${ORDINALS.join("|")}) part)`;

      if (
        /^(?:(?:what|which) parts (?:do|did|have) (?:i|we)(?: got| have| made)?(?: so far)?|(?:show|list|give)(?: me)?(?: the| my| all(?: the| my| of the| of my)?)? parts(?: list)?|how many parts(?: do (?:i|we) have| are there| have (?:i|we) (?:got|made))?|parts list|list parts|whats on the shelf|what is on the shelf|show (?:me )?the shelf)$/.test(s) ||
        (LENIENT && /^(?:the |my |all )?parts$/.test(s))
      ) {
        return { type: "part", op: "list" };
      }
      if (/^(?:delete|remove|trash|discard|bin|throw away|get rid of) /.test(s)) {
        if (new RegExp(`^(?:delete|remove|trash|discard|bin|throw away|get rid of) (?:this|that|the current|current|the) part$`).test(s)) return { type: "part", op: "delete" };
        if (n !== undefined && new RegExp(`^(?:delete|remove|trash|discard|bin|throw away|get rid of) (?:the )?${which}$`).test(s)) return sane ? { type: "part", op: "delete", n } : null;
        return null;
      }
      if (/^(?:(?:go to|switch to|open|show(?: me)?|move to|jump to) )?(?:the )?(?:next|other) part$|^(?:switch|swap) parts$|^(?:change|switch|swap) to (?:the other|another) part$/.test(s)) return { type: "part", op: "next" };
      if (/^(?:(?:go (?:back )?to|switch (?:back )?to|open|show(?: me)?|back to|jump to|return to) )?(?:the )?(?:previous|prev|last|earlier) part$|^go back a part$|^back 1 part$/.test(s)) return { type: "part", op: "prev" };
      if (n !== undefined) {
        const lead = "(?:open|reopen|re open|go to|go back to|back to|switch to|switch back to|swap to|change to|show(?: me)?|load|bring up|return to|jump to|take me to|take me back to)";
        if (new RegExp(`^${lead} (?:the )?${which}$`).test(s) || (LENIENT && new RegExp(`^(?:the )?${which}$`).test(s))) return sane ? { type: "part", op: "open", n } : null;
        return null;
      }
      if (/^(?:open|go to|switch to|load) (?:a |another )?part$/.test(s)) return { hint: "Which part? Say open part 2, or what parts do I have." };
      return null;
    },
  },

  // ------------------------------------------------------------ again: the newest hole, slot, pocket or kit step once more
  {
    name: "repeat",
    words: words("another one more same thing again do that it this repeat make add put place drop give time of those them ditto copy duplicate clone hole holes slot slots pocket pockets cutout window too as well also ones", WHERE_VOCAB),
    run(s) {
      // Said to the app right after a hole: "and here", "here too", "copy that here", "same hole here".
      if (LENIENT && /^(?:and )?(?:right )?(?:here|there)(?: too| as well| also| again)?$|^(?:and )?(?:also |again )(?:right )?here$/.test(s)) return { type: "repeat", where: { at: "pointer" } };
      if (/^(?:copy|duplicate|clone) (?:that|it|this)(?: one)? (?:right )?(?:here|there)$|^(?:the )?same (?:hole|slot|pocket|cutout|window|one|thing) (?:right )?(?:here|there)(?: too| again)?$/.test(s)) return { type: "repeat", where: { at: "pointer" } };
      const many = new RegExp(`^${N} more(?: (?:holes?|slots?|pockets?|of (?:those|them|these)|ones?))? (?:right )?(?:here|there)$`).exec(s);
      if (many && Number(many[1]) > 1) return { hint: "One at a time: point at each spot and say another one here." };
      const m = /^(?:(?:add|put|place|drop|make|give me) )?(another(?: one)?|1 more(?: of (?:those|them|these))?(?: one)?|another of (?:those|them|these)|(?:the )?same again|(?:the )?same thing again|same|(?:do|repeat|make) (?:that|it|this|the same(?: thing)?) again|again|1 more time|ditto)\b ?(.*)$/.exec(s);
      if (!m) return null;
      // "same" alone is not a request; it has to say where.
      const sc = new Scan(m[2]);
      const { where, explicit } = whereIn(sc);
      if (sc.s && !known(sc.s, new Set())) return null;
      if (m[1] === "same" && !explicit) return null;
      // "Do that again" and "one more" are everyday phrases. Without a place, only when said to the app.
      if (!explicit && !LENIENT) return null;
      return explicit ? { type: "repeat", where } : { type: "repeat" };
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
      "flip over turn upside down other underneath iso isometric home 3d perspective default plan birds eye underside above below look see go switch so can",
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
      // "Flip it so I can see the bottom": the view that was asked for.
      const see = new RegExp(`^(?:flip|turn|rotate|spin) (?:it|the ${part})(?: over| around)? so (?:i|we) can see (?:the )?(${VIEW_NAMES})(?: side| face)?$`).exec(s);
      if (see) return { type: "view", view: VIEW_OF[see[1]] ?? "flip" };
      const v = new RegExp(`^(show me |show |show me it from |show it from |show me from |show from |look at it from |look at |look from |view it from |view from |view |see it from |see |from |go to |switch to |give me )?(?:the |a )?(${VIEW_NAMES})( down)?( side)?( view| face)?$`).exec(s);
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
      "material kit using use am i steps step list done slots slot pockets pocket fillets chamfers hole size so which read set team in use",
      PART_VOCAB,
      MATERIAL_VOCAB,
    ),
    selfChecked: true,
    run(s) {
      const question = QUESTION.test(s) || /^(?:tell|check|give me|show me|measure|find)\b/.test(s);
      // "How much would it weigh in gold": a material we do not know gets named, not swapped for another.
      const tail = /\b(?:weigh|weighs|weight|mass|heavy)\b.*?\b(?:in|if (?:it was|it were|its) made of) ((?!the |it\b|this\b|that\b)[a-z]+(?: [a-z]+)?)$/.exec(s);
      if (tail && !findMaterial(tail[1]) && !/^(?:grams?|kilos?|kilograms?|kg|pounds?|lbs?|ounces?|oz|total)$/.test(tail[1]) && known(s.slice(0, tail.index + tail[0].length - tail[1].length), this.words)) {
        const names = MATERIALS.map((m) => (/^(?:pla|petg|abs)$/.test(m.key) ? m.key.toUpperCase() : m.key === "carbon" ? "carbon fibre" : m.key));
        return { hint: `I do not know ${tail[1]}. I know ${names.slice(0, -1).join(", ")} and ${names.at(-1)}.` };
      }
      if (/\b(?:weigh|weighs|weight|mass|heavy)\b.*\bin$/.test(s)) return { hint: "Weigh it in which material? Say how much does it weigh in aluminium." };
      if (!known(s, this.words)) return null;
      const material = findMaterial(s)?.key;
      const part = `(?:${PART_NOUN})`;
      if (/\b(?:weigh|weighs|weight|mass|heavy)\b/.test(s)) return { type: "inspect", q: "mass", material };
      // What it is made of, and with which kit.
      if (/^(?:what|which) (?:is it|is this|is the (?:part|plate|bracket|disc)) made (?:of|out of|from)$|^(?:what|which) material (?:is (?:it|this|the part)|am i using|are we using|is set)$|^whats it made (?:of|out of|from)$/.test(s)) return { type: "inspect", q: "summary", about: "material" };
      if (/^(?:what|which) kit (?:am i using|are we using|is (?:it|this|set|in use)|is the team using)$|^whats the kit$/.test(s)) return { type: "inspect", q: "summary", about: "kit" };
      // The steps: how many, what they are, one of them.
      const stepQ = new RegExp(`^(?:what|whats|what is) (?:in )?step ${N}$|^(?:describe|tell me about) step ${N}$`).exec(s);
      if (stepQ) return { type: "inspect", q: "summary", about: "step", step: Number(stepQ[1] ?? stepQ[2]) };
      if (/^(?:how many steps(?: (?:is that|are there|have i done|have i made|do i have|so far))?|(?:list|show me|give me|read me|read out) (?:the |all the |my )?steps|what (?:have i|did i|have we) (?:done|made)(?: so far)?|what steps (?:are there|do i have|have i done))$/.test(s)) return { type: "inspect", q: "summary", about: "steps" };
      // How many of one kind of step.
      const count = /^(?:how many|count(?: the)?|number of) (slots|pockets|fillets|chamfers|cutouts|windows)(?: are there| do i have| have i made| on it| on (?:it|the part))?$/.exec(s);
      if (count) return { type: "inspect", q: "summary", about: "count", kind: /pocket|cutout|window/.test(count[1]) ? "pocket" : (count[1].replace(/s$/, "") as FeatureKind) };
      if (/^(?:what size is|how big is|what is the size of|whats the size of|what diameter is|how wide is) (?:that|this|the|the last) hole$/.test(s)) return { type: "inspect", q: "summary", about: "hole" };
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
    words: words("delete remove drop get rid kill erase lose take out away ditch bin trash", TARGET_VOCAB),
    run(s) {
      // "take that out", "take the slot away": the verb wrapped round what goes.
      const wrapped = /^take (.+?) (?:out|away)$/.exec(s);
      const del = wrapped ? [s, "take out", wrapped[1]] : /^(delete|remove|erase|drop|get rid of|kill|lose|take out|take away|ditch|bin|trash) (.+)$/.exec(s);
      // "drop it here" places something; it does not remove it.
      if (!del || /\b(?:here|there)\b/.test(s)) return null;
      // No prompt when nothing of ours is named: "delete all" is said to every program.
      const t = targetIn(new Scan(del[2]));
      if (!t) return null;
      // "drop it" and "lose it" are figures of speech. The casual verbs have to name what goes,
      // unless the person is talking to the app.
      const plain = /^(?:delete|remove|erase|get rid of|take out|take away)$/.test(del[1]) || (LENIENT && /^(?:kill|lose|ditch|drop|bin|trash)$/.test(del[1]));
      if (vague(t) && !plain && !/\b(?:last|latest|previous|recent)\b/.test(del[2])) return null;
      return { type: "delete", target: t };
    },
  },

  // ------------------------------------------------------------ move
  {
    name: "move",
    words: words("move shift nudge slide bump scoot over towards toward bring put here there not no spot place where im am pointing under cursor mouse pointer", DIRECTION.replace(/\|/g, " "), TARGET_VOCAB),
    run(s) {
      // "No, not there, here": the last step goes where the mouse is now.
      if (/^(?:no )?not (?:there|that spot|that place) (?:(?:put it |move it )?(?:over )?(?:here|this spot))$/.test(s)) return { type: "move", target: { by: "last" }, dir: "right", dist: 0, to: { at: "pointer" } };
      const mv = /^(?:move|shift|slide) (.+?) (?:right )?(?:here|over here|to here|to this spot|where (?:im|i am) pointing|under the (?:cursor|mouse|pointer))$/.exec(s);
      if (mv && /^(?:that|this|it|the|those|these|step)\b/.test(mv[1])) {
        const t = targetIn(new Scan(mv[1]));
        // "Move it here" with nothing named could be a window or a file: only when said to the app.
        if (t && (!vague(t) || LENIENT)) return { type: "move", target: t.by === "pointer" ? (t.kind ? { by: "kind", kind: t.kind } : { by: "last" }) : t, dir: "right", dist: 0, to: { at: "pointer" } };
      }
      const mv2 = /^(?:move|shift|nudge|slide|bump|scoot) (.+)$/.exec(s);
      if (!mv2) return null;
      const sc = new Scan(mv2[1]);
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
      if (!named || vague(named)) {
        return LENIENT && named && sc.has(new RegExp(`\\b(?:${DIRECTION})\\b`)) ? { hint: "Move it how far? Say move it 5 left." } : null;
      }
      return { hint: sc.has(new RegExp(`\\b(?:${DIRECTION})\\b`)) ? "Move it how far?" : "Move it which way?" };
    },
  },

  // ------------------------------------------------------------ resize the base
  {
    name: "resize",
    words: words(
      "make set change resize stretch adjust increase decrease reduce raise lower bump up add take off lengthen shorten widen narrow thicken thin down base whole more less should be is",
      "long wide thick tall high across diameter length width thickness height get out thing times as double halve half triple",
      DEGREE_VOCAB,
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

      // No number: "make it thicker", "a bit longer", "thicken the plate". The session picks the step.
      // Thicker and thinner can only be about the part; the others need the part named,
      // because "make it shorter" is said of emails too, unless the person is talking to the app.
      const grow = new RegExp(`^(?:(?:make|get) (${base}) )?(${DEGREE} )?(?:more |even )?(${COMPARE})$`).exec(s);
      if (grow) {
        const [, subject, degree, word] = grow;
        const allowed = subject ? /thicker|thinner/.test(word) || /^the /.test(subject) || LENIENT : LENIENT && !/higher|lower/.test(word);
        if (!allowed) return null;
        const out: Command = { type: "resize", dim: dimOf(word), dir: /shorter|narrower|thinner|lower/.test(word) ? -1 : 1 };
        return degree && BIG_DEGREE.test(degree) ? { ...out, big: true } : out;
      }
      // "Twice as thick", "half as long", "double the width".
      const times = new RegExp(`^(?:make |get )?(?:${base} )?(${N} times|half) as (thick|long|wide|tall|high)$`).exec(s) ?? new RegExp(`^(double|halve|half|triple) (?:the |its )?(thickness|length|width|height)$`).exec(s);
      if (times) {
        const k = /half|halve/.test(times[1]) ? 0.5 : times[1] === "double" ? 2 : times[1] === "triple" ? 3 : Number(new RegExp(N).exec(times[1])?.[1]);
        const word = times[times.length - 1];
        if (!(k > 0) || k > 10) return null;
        return { type: "resize", dim: dimOf(word), times: k };
      }
      const verbDir = new RegExp(`^(lengthen|shorten|widen|narrow|thicken|thin)(?: (${base}))?(?: out| down| up)?(?: ${DEGREE})?$`).exec(s);
      if (verbDir) {
        const [, verb, subject] = verbDir;
        if (!/thick|thin/.test(verb) && !(subject && /^the /.test(subject)) && !LENIENT) return null;
        if (verb === "thin" && !subject) return null;
        const dim: BaseDim = /lengthen|shorten/.test(verb) ? "length" : /widen|narrow/.test(verb) ? "width" : "thickness";
        return { type: "resize", dim, dir: /shorten|narrow|thin$/.test(verb) ? -1 : 1, ...(BIG_DEGREE.test(s) ? { big: true } : {}) };
      }
      const dimDir = new RegExp(`^(increase|decrease|reduce|raise|lower|bump up|bump) (?:the |its )?(${dimName})(?: of the (?:${PART_NOUN}))?(?: ${DEGREE})?$`).exec(s);
      if (dimDir) return { type: "resize", dim: dimOf(dimDir[2]), dir: /decrease|reduce|lower/.test(dimDir[1]) ? -1 : 1, ...(BIG_DEGREE.test(s) ? { big: true } : {}) };
      if (LENIENT) {
        const ask = new RegExp(`^(?:change|set|adjust|make|resize) (?:the |its )?(${dimName})(?: of the (?:${PART_NOUN}))?$`).exec(s);
        if (ask) return { hint: `What ${ask[1]}? Say change the ${ask[1]} to 5.` };
      }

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
      // "Change the thickness 2 5": a number left over means the sentence was not heard whole. Ask, do not guess.
      const extra = sc.nums();
      if (out.length === 1 && extra.length && out[0].type === "resize" && out[0].value !== undefined) {
        const said = out[0].value;
        return { hint: `I heard ${num(said, 2)} and ${num(extra[0], 2)}. Say the ${out[0].dim} again with one number, like change the ${out[0].dim} to ${num(extra[0], 2)}.` };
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
      "make set change update edit adjust increase decrease reduce bump up should be is corner corners center middle",
      "countersink counterbore tapped threaded clearance close fit plain turn switch into ones",
      "radius diameter depth distance length width spacing pitch count size height inset angle rows columns",
      "bigger larger smaller wider narrower longer shorter deeper shallower tighter looser taller thicker thinner higher lower more less deep long wide tall across get",
      DEGREE_VOCAB,
      TARGET_VOCAB,
      SPEC,
    ),
    run(s) {
      const big = BIG_DEGREE.test(s) ? { big: true as const } : {};
      // "Bigger", "a bit smaller": the step made last, said to the app.
      const bare = new RegExp(`^(?:${DEGREE} )?(?:more |even )?(bigger|larger|smaller|deeper|shallower)$`).exec(s);
      if (bare) return LENIENT ? { type: "edit", target: { by: "last" }, ...(/deeper|shallower/.test(bare[1]) ? { param: "depth" } : {}), dir: /smaller|shallower/.test(bare[1]) ? -1 : 1, ...big } : null;
      // "Make that hole countersunk", "make the tapped holes clearance": a different head or fit, same size.
      const head = /^(?:make|change|turn|switch) (.+?) (?:in)?to (?:an? )?(countersink|counterbore|tapped|threaded|clearance|close fit|plain)(?: holes?| fit| ones?)?$|^(?:make|change|turn) (.+?) (countersink|counterbore|tapped|threaded|clearance|close fit|plain)(?: holes?| fit| ones?)?$/.exec(s);
      if (head) {
        const what = head[1] ?? head[3];
        const to = head[2] ?? head[4];
        const sc = new Scan(what);
        sc.cut(/\b(?:tapped|threaded|clearance|countersink|counterbore|plain)\b/);
        const t = targetIn(sc) ?? (/\b(?:them|all|those|these)\b/.test(what) ? { by: "kind" as const, kind: "hole" as const, all: true } : undefined);
        if (t && (t.by !== "kind" || t.kind === "hole") && !(t.by === "pointer" && t.kind && t.kind !== "hole")) {
          const target: FeatureTarget = t;
          if (to === "countersink") return { type: "edit", target, csink: true };
          if (to === "counterbore") return { type: "edit", target, cbore: true };
          if (to === "plain") return { type: "edit", target, csink: false, cbore: false };
          return { type: "edit", target, fit: to === "tapped" || to === "threaded" ? "tap" : to === "close fit" ? "close" : "clearance" };
        }
      }
      // The head of a counterbored or countersunk hole: "make the counterbore 2 deep", "the countersink 12 across".
      const headSize = new RegExp(`^(?:make|set|change) (?:the |that |this )?(counterbore|countersink)(?: on (?:the |that |this )?hole)? (?:to |at |be )?(?:${N} (deep|across|wide|diameter)|(depth|diameter|width) (?:to |at |be )?${N})$`).exec(s);
      if (headSize) {
        const deep = (headSize[3] ?? headSize[4]) === "deep" || (headSize[3] ?? headSize[4]) === "depth";
        return { type: "edit", target: { by: "kind", kind: "hole" }, param: `${headSize[1]} ${deep ? "depth" : "diameter"}`, value: Number(headSize[2] ?? headSize[5]) };
      }
      const headDir = new RegExp(`^make (?:the |that |this )?(counterbore|countersink) (?:${DEGREE} )?(?:more |even )?(deeper|shallower|bigger|smaller|wider|narrower)$`).exec(s);
      if (headDir) return { type: "edit", target: { by: "kind", kind: "hole" }, param: `${headDir[1]} ${/deeper|shallower/.test(headDir[2]) ? "depth" : "diameter"}`, dir: /shallower|smaller|narrower/.test(headDir[2]) ? -1 : 1, ...big };
      // "Make the pocket corners 6": the corners of a pocket are its radius.
      const pocketCorners = new RegExp(`^(?:make|set|change) (?:the |that |this )?(?:pocket|cutout|window)(?: corner)?(?:s)? (?:corners? )?(?:radius )?(?:to |at |be )?${N}$`).exec(s);
      if (pocketCorners && /\bcorners?\b|\bradius\b/.test(s)) return { type: "edit", target: { by: "kind", kind: "pocket" }, param: "radius", value: Number(pocketCorners[1]) };
      // No number: "make that hole bigger", "make the slot a bit longer". The session picks the step and says the new size.
      const grow = new RegExp(`^(?:make|get) (.+?) (?:${DEGREE} )?(?:more |even )?(${EDIT_DIR})$`).exec(s);
      if (grow && !/\d/.test(grow[1]) && !new RegExp(`\\b(?:${EDIT_DIR})\\b`).test(grow[1])) {
        const sc = new Scan(grow[1].replace(/\b(?:center|centre|middle)\b/, " ").replace(/\s+/g, " ").trim());
        let param = sc.cut(/\b(radius|diameter|depth|length|width|spacing|pitch|height|inset|angle)\b/)?.[1];
        sc.cut(/\bsize\b/);
        let target = targetIn(sc);
        if (!target && param) {
          target = /spacing|pitch/.test(param) ? { by: "kind", kind: "pattern" } : param === "radius" ? { by: "kind", kind: "fillet" } : param === "diameter" || param === "inset" ? { by: "kind", kind: "hole" } : { by: "last" };
        }
        if (!target) return null;
        // "Make it bigger" could be about anything on screen; with a step named it is ours.
        if (vague(target) && !param && !LENIENT) return null;
        const word = grow[2];
        param ??= /wider|narrower/.test(word) ? "width" : /longer|shorter/.test(word) ? "length" : /deeper|shallower/.test(word) ? "depth" : undefined;
        const dir = /smaller|narrower|shorter|shallower|tighter|thinner|lower/.test(word) ? -1 : 1;
        return param ? { type: "edit", target, param, dir, ...big } : { type: "edit", target, dir, ...big };
      }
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
      // "Make them all M5": a screw size can only be about holes.
      if (!target && spec.key && /\b(?:them|all|those|these|every)\b/.test(sc.s)) target = { by: "kind", kind: "hole", all: true };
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
      "part one second third next do legs leg lengths as like",
      SPEC,
    ),
    run(s) {
      // "Let's do a second part, a disc 40 across", "start a new one, 50 by 50": a new part, said around the shape.
      s = s.replace(/^(?:(?:start|make|do|create|begin|add) )?(?:an? )?(?:new|second|third|another|next) (?:part|one)(?: (?:as|with|like))? (?=(?:an? |the )?(?:\d|lbracket|bracket|plate|disc|disk|sheet|panel))/, "new ");
      if (/^new \d/.test(s) && /\d by \d/.test(s)) s = s.replace(/^new /, "new plate ");
      // "60 wide, 40 by 40 legs": the legs are the bracket's two sizes.
      s = s.replace(new RegExp(`(${N} by ${N}) (?:legs?|leg lengths?)\\b`), "$1");
      const shape =
        /\blbracket\b|\bbrackets?\b/.test(s) ? "lbracket"
        : /\b(?:disc|disk|circular plate|round plate|circle plate)\b/.test(s) ? "disc"
        : /\b(?:plate|sheet|panel|blank|base ?plate|rectangle|slab|block|bar)\b/.test(s) ? "plate"
        : null;
      if (!shape) return null;
      const leadsWithShape = /^(?:a |an |new |another )?(?:\d[\d. by]*)?(?:lbracket|bracket|plate|sheet|panel|disc|disk|base ?plate|round plate|circular plate|blank|slab|block|bar)\b/.test(s);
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
      // A plate has no height: "96 wide, 64 tall" names its two sides, across then up, as on the screen.
      if (height !== undefined) {
        if (length === undefined && width !== undefined && !d) [l, w] = [width, height];
        else if (width === undefined && !d) w = height;
        else return { hint: "Which size is which? Say a plate 96 by 64, 3 thick." };
      }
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
      "spacing pitch apart centers spaced gap grid middle",
      TARGET_VOCAB,
    ),
    run(s) {
      const verb = /^(pattern|array|repeat|duplicate|copy|replicate|make a pattern|make an array|make a bolt circle|linear pattern|circular pattern|radial pattern|polar pattern|polar array|bolt circle)\b/.exec(s);
      // "a 4 by 3 pattern of that hole": the noun, with counts, and not a kit or motor pattern.
      const noun = /\b(?:pattern|array)\b/.test(s) && /\d by \d|\d (?:times|copies)\b/.test(s) && !/\b(?:kit|gobilda|rev|tetrix|nema\d*|hole pattern|hole grid|mounting grid|bolt pattern)\b/.test(s);
      if (!verb && !noun) return null;
      // "copy that" and "repeat that" are everyday phrases; only the CAD words earn a prompt.
      const prompts = !verb || !/^(?:repeat|duplicate|copy|replicate)$/.test(verb[1]);
      // "2 by 2 by 48 by 32": a pause between the counts and the spacing, heard as one more "by".
      const sc = new Scan(s.replace(new RegExp(`(${N} by ${N}) by (?=${N} by ${N})`), "$1 at ").replace(/\bmiddle\b/g, "center"));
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
    words: words("cut drill slot slots long length wide width deep depth deg rotated turned tilted angle angled vertical vertically upright horizontal horizontally up down north south lengthwise along", ADD_VOCAB, WHERE_VOCAB, SPEC),
    run(s) {
      if (!/\bslots?\b/.test(s)) return null;
      const sc = new Scan(s);
      const face = placedOn(sc);
      const size = sizeIn(sc);
      if (!known(sc.s, this.words)) return null;
      const spec = sc.spec();
      if (spec.unknown) return { hint: unknownSize(spec.unknown) };
      const { where, explicit } = whereIn(sc);
      const depth = sc.named("deep|depth");
      // "rotated 90", "turned 45 deg", "at an angle of 60": an angle needs its word or the unit.
      const angM = sc.cut(new RegExp(`(?:at |rotated |turned |angled (?:at )?)?${N} deg\\b`)) ?? sc.cut(new RegExp(`\\b(?:rotated|turned|angled|tilted)(?: by| at| to)? ${N}\\b|\\bat an angle of ${N}\\b|\\bat ${N} to the (?:side|edge)\\b`));
      const angVal = angM ? Number(angM.slice(1).find((g) => g !== undefined)) : undefined;
      const ang = angVal !== undefined ? angVal : /\b(?:vertical|vertically|upright|up and down|north south|along y)\b/.test(s) ? 90 : 0;
      const len = sc.named("long|length");
      // "M4 slot": wide enough for the screw to slide.
      const wid = sc.named("wide|width") ?? (spec.key ? METRIC[spec.key].clearance : undefined);
      const d = sc.dims();
      const rest = sc.nums();
      if (!explicit && !d && !rest.length && len === undefined && wid === undefined && !size && !asksToAdd(s)) return null;
      const table = size ? SIZE_WORDS[size].slot : undefined;
      const slot: Command = { type: "slot", len: len ?? d?.[0] ?? rest[0] ?? table?.[0], wid: wid ?? d?.[1] ?? (len === undefined ? rest[1] : rest[0]) ?? table?.[1], ang, depth, where };
      return face ? { ...slot, face } : slot;
    },
  },

  // ------------------------------------------------------------ pocket / cutout
  {
    name: "pocket",
    selfChecked: true,
    words: words("cut out pocket pockets cutout window recess rectangular rectangle opening notch square deep depth radius way wide width long length tall high height hole rounded round lightening lightning weight saving", ADD_VOCAB, WHERE_VOCAB),
    run(s) {
      const through = /\b(?:cutout|cut out|window|through|opening|rectangular hole)\b/.test(s);
      const named = /\b(?:pockets?|cutout|cut out|window|rectangular (?:hole|cut|opening)|opening|notch)\b/.test(s);
      // "recess this 2" pushes a face in; "a recess here, 20 by 10" is a pocket.
      const recess = /\ba recess\b|^recess (?:right )?(?:here|there)\b/.test(s) || (/\brecess\b/.test(s) && /\d by \d/.test(s));
      if (!named && !recess) return null;
      const sc = new Scan(s);
      const face = placedOn(sc);
      const size = sizeIn(sc);
      if (!known(sc.s, this.words)) return null;
      // "with 4 mm corners", "4 radius corners", "rounded corners of 5": the corner radius, before "corners" can read as a place.
      const cornerR = sc.cut(new RegExp(`\\b(?:with |and )?${N} (?:radius |rounded |round )?corners\\b|\\b(?:with |and )?(?:rounded |round )?corners (?:of |radius )?${N}`));
      const { where, explicit } = whereIn(sc);
      const depth = sc.named("deep|depth");
      // The size goes first, so "30 by 20 radius 4" reads 4 as the radius and not 20.
      const sq = sc.cut(new RegExp(`${N} square\\b|\\bsquare ${N}`));
      const d = sq ? [Number(sq[1] ?? sq[2]), Number(sq[1] ?? sq[2])] : sc.dims();
      const r = cornerR ? Number(cornerR[1] ?? cornerR[2]) : sc.named("corner radius|radius corners|radius");
      const w = sc.named("wide|width|long|length");
      const h = sc.named("tall|high|height");
      const rest = sc.nums();
      if (!explicit && !d && !rest.length && w === undefined && !size && !asksToAdd(s)) return null;
      const table = size ? SIZE_WORDS[size].pocket : undefined;
      const pocket: Command = {
        type: "pocket",
        w: w ?? d?.[0] ?? rest[0] ?? table?.[0],
        h: h ?? d?.[1] ?? rest[1] ?? rest[0] ?? w ?? table?.[1],
        depth: depth ?? d?.[2] ?? (through ? 0 : undefined),
        r, where,
      };
      return face ? { ...pocket, face } : pocket;
    },
  },

  // ------------------------------------------------------------ fillet / chamfer
  {
    name: "fillet and chamfer",
    words: words("fillet fillets round off over out radius rad chamfer chamfers break deburr edge edges corner corners vertical upright top bottom hole holes everything everywhere whole part entire selected selection deg outer outside outline perimeter too rounder rounded soften softer more some", DEGREE_VOCAB, ADD_VOCAB),
    run(s) {
      // "Round off the corners a bit", "make the corners rounder": no size said, so the session picks one,
      // or grows the corner fillet that is already there.
      if (new RegExp(`^(?:round|round off|soften) (?:the |all the |all 4 )?corners(?: off)?(?: ${DEGREE}| more| some)?$|^make (?:the |all the )?corners (?:${DEGREE} )?(?:more )?(?:rounder|round|rounded|softer)$`).test(s)) {
        return { type: "fillet", r: 0, edges: "vertical", auto: true };
      }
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
    words: words("drill bore poke punch get hole holes counterbore countersink tap tapped tapping threaded thread close fit tight snug clearance mounting bolt screw screws blind deep depth diameter dia wide across size circle pitch pcd base upright leg next", ADD_VOCAB, WHERE_VOCAB, SPEC),
    run(s) {
      if (!/\bholes?\b|\bdrill\b|\bbore\b|\bcounterbore\b|\bcountersink\b/.test(s)) return null;
      const sc = new Scan(s);
      const face = placedOn(sc);
      const size = sizeIn(sc);
      if (!known(sc.s, this.words)) return null;
      const said = sc.spec();
      if (said.unknown) return { hint: unknownSize(said.unknown) };
      // "a small hole here": the size word stands for a screw size, unless a number was said too.
      const spec = { key: said.key ?? (size && !sc.nums().length ? SIZE_WORDS[size].hole : undefined) };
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
      if (count && Number(count[1]) !== 4) {
        // Said to the app: ask where they go rather than say nothing.
        const n = Number(count[1]);
        return LENIENT && Number.isInteger(n) && n >= 2 && n <= 12 ? { hint: `Where should the ${n} holes go? Point at each spot and say hole here${spec.key ? `, ${spec.key}` : ""}, once for each.` } : null;
      }
      // "On the base" of an L-bracket is a face we cannot name: ask for the pointer.
      const leg = /\b(?:on|in|into|through) the (base|upright|leg)\b/.exec(s);
      if (leg && !explicit) return { hint: `Point at the spot on the ${leg[1]} and say hole here${spec.key ? `, ${spec.key}` : ""}.` };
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
  "one same again open next previous get take scrap thicker thinner longer shorter wider narrower bigger smaller",
  "check fix repair lean tilt list run",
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

// ---------------------------------------------------------------- lenient repair

/**
 * Mishearings repaired only when the person is clearly talking to the app. Applied to the
 * lower-cased sentence before it is tidied, so the usual number and unit repairs still run.
 */
const MISHEARD: Fix[] = [
  // "startup plate", "start up a plate", "star a plate"
  [/\bstart ?up(?: an?)?\b(?= (?:new )?(?:plate|plates|disc|disk|lbracket|l bracket|bracket|sheet|panel)\b)/g, "start a"],
  [/\b(?:star|stark|stat|starter|started) (an?|the|new)\b(?= (?:new )?(?:plate|disc|disk|l bracket|bracket|sheet|panel)\b)/g, "start $1"],
  [/\b(?:plates|played a|plated)\b(?= \d| (?:of )?(?:about |around )?\d)/g, "plate"],
  [/\b(?:hear|hare|ear|heer)\b/g, "here"],
  [/\b(?:park|pot|pat|parked|pard|bart)\b(?= (?:won|one|to|too|two|tree|three|for|four|\d)\b)/g, "part"],
  [/\b(?:the |a )?part (?:won|one)\b/g, "part 1"],
  [/\bpart (?:to|too)\b/g, "part 2"],
  [/\bpart (?:tree|free)\b/g, "part 3"],
  [/\bpart (?:for|fore)\b/g, "part 4"],
  [/\blist the part\b/g, "list the parts"],
  [/\b(?:eye ?so|i so|eyes so|ice oh|i saw|aiso)\b(?= view\b|$)/g, "iso"],
  [/\bcounter ?(?:boar|bor|bar|boa|boor|bore?d?|bought|board?s?)\b/g, "counterbore"],
  [/\bcounter ?(?:sync|sank|sunken|think|stink|zinc)\b/g, "countersink"],
  [/\b(?:shampoo|shampoos|champion|chamfur|shamfur|champagne|jam for|sham for)\b/g, "chamfer"],
  [/\b(?:fillip|phillip|philip|fill up|fill it up)\b(?= (?:the|these|this|those|all|every|it)\b)/g, "fillet"],
  [/(\d|\b(?:one|two|three|four|five|six|seven|eight|nine|ten|half)) (?:fig|fick|fik|thing|think|tick|sick|thic|thik|fit)\b(?= *(?:[,.!?]|$))/g, "$1 thick"],
  [/\bstep ?files?\b|\bstepfile\b|\bstep fly\b/g, "step"],
  [/\b(?:s t l|sdl|stl file|s tl|st l)\b/g, "stl"],
  [/\b(?:nemo|nima|neema|emma|nema) ?(?:17|seventeen)\b/g, "nema 17"],
  [/\bstepper (?:motor )?mount\b/g, "nema 17 mount"],
  [/\b(?:to|too|two) (?:buy|bye|bi|by) (?:to|too|two)\b/g, "2 by 2"],
  [/\b(?:for|fore|four) (?:buy|bye|bi|by) (?:for|fore|four)\b/g, "4 by 4"],
  [/\b(?:to|too) (?:buy|bye|bi|by)\b(?= \d)/g, "2 by"],
  [/\bwhole\b/g, "hole"],
  [/\bholds\b(?= (?:in|on|at)\b)/g, "holes"],
  [/\b(?:pocket|pockets|socket|rocket) (?=(?:here|there|in the|on the)\b)/g, "pocket "],
  [/\b(?:the )?(?:thickness|length|width|height) (?:to|too|two) (?=\d)/g, (m) => m.replace(/ (?:to|too|two) $/, " to ")],
];

/** Words dropped by the recogniser: "a tapped M3 in the centre" has lost its "hole". */
const DROPPED: Fix[] = [
  [/\b((?:tapped|threaded|counterbored|counterbore|countersunk|countersink|clearance) m\d+(?:\.\d+)?|m\d+(?:\.\d+)? (?:tapped|clearance|counterbored|countersunk))\b(?! holes?\b)(?=.*\b(?:here|there|center|centre|middle|corners?)\b)/g, "$1 hole"],
  [/^((?:an? |the )?m\d+(?:\.\d+)?)(?! holes?\b)(?= (?:here|there|in the|on the|at)\b)/g, "$1 hole"],
];

/** Every word some rule knows. A word outside it is a candidate for a mishearing. */
let VOCAB: Set<string> | undefined;
function vocab(): Set<string> {
  if (VOCAB) return VOCAB;
  VOCAB = new Set<string>([...BASE, ...CLAUSE_START]);
  for (const r of rules) for (const w of r.words) VOCAB.add(w);
  for (const w of "here there please thanks part parts plate disc lbracket iso view hole holes".split(" ")) VOCAB.add(w);
  return VOCAB;
}

function editDistance(a: string, b: string): number {
  if (Math.abs(a.length - b.length) > 2) return 9;
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const keep = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = keep;
    }
  }
  return row[b.length];
}

/** How a word sounds, roughly: consonants, with the usual confusions folded together. */
function soundOf(w: string): string {
  return w
    .replace(/ph/g, "f").replace(/ck|q|c(?=[aou])|ch(?=r)/g, "k").replace(/c/g, "s").replace(/z/g, "s").replace(/th/g, "t")
    .replace(/(?!^)[aeiouyhw]/g, "").replace(/(.)\1+/g, "$1");
}

/** Known words a heard word may have been meant as, closest first. */
function nearWords(w: string): string[] {
  if (w.length < 4 || /\d/.test(w)) return [];
  const sound = soundOf(w);
  const out: [string, number][] = [];
  for (const v of vocab()) {
    if (v.length < 4 || /[#\d]/.test(v)) continue;
    const d = editDistance(w, v);
    const limit = w.length >= 7 ? 2 : 1;
    if (d <= limit || (d <= limit + 1 && soundOf(v) === sound)) out.push([v, d - (soundOf(v) === sound ? 0.5 : 0)]);
  }
  return out.sort((a, b) => a[1] - b[1]).slice(0, 3).map(([v]) => v);
}

/** A repaired reading may never throw work away or send anything anywhere. */
function safeRepair(commands: Command[]): boolean {
  return commands.every((c) => c.type !== "reset" && c.type !== "delete" && !(c.type === "part" && c.op === "delete") && !(c.type === "export" && c.send) && c.type !== "undo" && c.type !== "goto");
}

/** The repaired sentence in plain words, the way the person would have written it. */
function plainHeard(s: string): string {
  return s
    .replace(/\bm(\d+(?:\.\d+)?)\b/g, "M$1").replace(/\bnema(\d+)\b/g, "NEMA $1").replace(/\b(stl|dxf)\b/g, (m) => m.toUpperCase()).replace(/\bstep\b(?= file| and|$)/g, "STEP")
    .replace(/\blbracket\b/g, "L-bracket").replace(/\bgobilda\b/g, "goBILDA").replace(/\bcenter\b/g, "centre").replace(/\s+/g, " ").trim();
}

function repairedResult(text: string, raw: string): ParseResult | null {
  const r = parseOnce(text);
  if (!r.ok || !r.commands.length || !safeRepair(r.commands)) return null;
  const heard = plainHeard(r.normalized);
  return heard === plainHeard(normalize(raw)) ? { ...r } : { ...r, heardAs: heard };
}

/**
 * Lenient mode, after the sentence did not parse as said: repair it. First the known
 * mishearings and dropped words, then one word at a time (a word heard as a near neighbour,
 * one extra word, a word said twice). The first reading that parses wins.
 */
function repaired(raw: string): ParseResult | null {
  let text = applyFixes(` ${raw.toLowerCase()} `, MISHEARD).trim();
  const direct = repairedResult(text, raw) ?? repairedResult(applyFixes(normalize(text), DROPPED), raw);
  if (direct) return direct;
  text = normalize(text);
  const toks = text.split(" ");
  if (toks.length < 1 || toks.length > 24) return null;
  const known = vocab();
  const tries: string[] = [];
  // A word said twice: "make it thicker thicker".
  for (let i = 1; i < toks.length; i++) if (toks[i] === toks[i - 1]) tries.push([...toks.slice(0, i), ...toks.slice(i + 1)].join(" "));
  // A word heard as its near neighbour.
  for (let i = 0; i < toks.length; i++) {
    if (known.has(toks[i]) || NUMBER_TOKEN.test(toks[i]) || /^m\d|^nema\d/.test(toks[i])) continue;
    for (const v of nearWords(toks[i])) tries.push([...toks.slice(0, i), v, ...toks.slice(i + 1)].join(" "));
    // Two words run together: "stepfile", "holehere".
    for (let k = 2; k < toks[i].length - 1; k++) {
      const [a, b] = [toks[i].slice(0, k), toks[i].slice(k)];
      if (known.has(a) && known.has(b) && a.length > 2 && b.length > 2) tries.push([...toks.slice(0, i), a, b, ...toks.slice(i + 1)].join(" "));
    }
  }
  // One extra word nobody needs: "a plate of 96 by 64".
  // Not in a question: "how much does a car weigh" is not about the part with "car" taken out.
  if (toks.length >= 3 && !QUESTION.test(text)) for (let i = 0; i < toks.length; i++) if (!known.has(toks[i]) && !NUMBER_TOKEN.test(toks[i]) && toks[i].length <= 4) tries.push([...toks.slice(0, i), ...toks.slice(i + 1)].join(" "));
  for (const t of tries.slice(0, 60)) {
    const r = repairedResult(t, raw) ?? repairedResult(applyFixes(t, DROPPED), raw);
    if (r) return r;
  }
  return null;
}

export function parse(raw: string, opts?: ParseOptions): ParseResult {
  const before = LENIENT;
  LENIENT = !!opts?.lenient;
  try {
    const r = parseOnce(raw);
    if (r.ok || !LENIENT || typeof raw !== "string" || raw.length > MAX_LENGTH) return r;
    return repaired(raw) ?? r;
  } finally {
    LENIENT = before;
  }
}

function parseOnce(raw: string): ParseResult {
  if (typeof raw !== "string" || raw.length > MAX_LENGTH) return NOTHING("");
  const marked = tidy(raw);
  const normalized = unmark(marked);
  if (!normalized) return NOTHING(normalized);

  const bare = BARE_CORRECTION.exec(normalized);
  if (bare) return { ok: true, commands: [{ type: "edit", target: { by: "last" }, value: Number(bare[1]) }], normalized };
  // "Actually, 120 by 100": two sizes with nothing to say what they belong to. Ask rather than guess.
  const pair = new RegExp(`^(?:no |make it |make that )?${N} by ${N}$`).exec(normalized);
  if (pair && LENIENT) return NOTHING(normalized, `Make which one ${pair[1]} by ${pair[2]}? Say make the plate ${pair[1]} by ${pair[2]}.`);
  // "No, M6" or, said to the app, "hmm, actually M6" (the "actually" is gone by now): the last step, at that size.
  const bareSpec = /^((?:(?:no|nope|sorry|wait|i mean|i meant|make that) )*)m(\d+(?:\.\d+)?)$/.exec(normalized);
  if (bareSpec && (bareSpec[1] || LENIENT)) {
    const key = `M${bareSpec[2]}`;
    return METRIC[key] ? { ok: true, commands: [{ type: "edit", target: { by: "last" }, spec: key }], normalized } : NOTHING(normalized, unknownSize(key));
  }
  // "Hole here M4, no M5", "slot here 20 by 5, no, 20 by 6": the same correction for a screw size or a size pair.
  const taken = "(?:no|nope|sorry|wait|i mean|i meant|or rather)(?: (?:no|sorry|i mean|i meant))*";
  const fixSpec = new RegExp(`^(.*\\bm\\d+(?:\\.\\d+)?\\b.*?) ${taken} (m\\d+(?:\\.\\d+)?)$`).exec(normalized);
  const fixDims = new RegExp(`^(.*\\d by -?\\d.*?) ${taken} (-?\\d+(?:\\.\\d+)? by -?\\d+(?:\\.\\d+)?)$`).exec(normalized);
  for (const [m, shape] of [[fixSpec, /\bm\d+(?:\.\d+)?\b/g], [fixDims, /-?\d+(?:\.\d+)? by -?\d+(?:\.\d+)?/g]] as const) {
    if (!m) continue;
    const at = [...m[1].matchAll(shape)].at(-1);
    if (!at || at.index === undefined) continue;
    const r = parseOnce(`${m[1].slice(0, at.index)}${m[2]}${m[1].slice(at.index + at[0].length)}`);
    if (r.ok) return { ...r, normalized };
  }
  const fix = CORRECTION.exec(normalized);
  if (fix) {
    // Said again with the new number in place of the last one before the correction.
    const head = fix[1];
    const at = [...head.matchAll(new RegExp(N, "g"))].at(-1);
    if (at && at.index !== undefined) {
      const again = `${head.slice(0, at.index)}${at[0].replace(at[1], fix[2])}${head.slice(at.index + at[0].length)}`;
      const r = parseOnce(again);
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
