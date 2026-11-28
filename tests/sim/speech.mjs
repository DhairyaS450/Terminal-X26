// What VoiceOS's speech-to-text makes of a sentence: capitalised, punctuated,
// numbers as digits or as words, units spelled several ways. Each variant is a
// way a real transcript has been seen to write the same words.

const WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"];

/** Capital first letter, end punctuation ("?" for a question), no doubled spaces. */
export function asTranscript(text) {
  let t = text.trim().replace(/\s+/g, " ");
  if (!t) return t;
  t = t[0].toUpperCase() + t.slice(1);
  if (!/[.?!]$/.test(t)) t += /^(how|what|where|which|will|does|is|can|do|why|who|when)\b/i.test(t) ? "?" : ".";
  return t;
}

/** Speech length for a sentence: about a third of a second a word, as VoiceOS reports audioDurationMs. */
export function speechMsFor(text) {
  const words = text.split(/\s+/).filter(Boolean).length;
  return Math.round(300 + 330 * words);
}

const VARIANTS = {
  // "2 mil" written the other ways people and STT write it.
  units: [(t) => t, (t) => t.replace(/(\d(?:\.\d+)?) ?mil\b/g, "$1 millimeters"), (t) => t.replace(/(\d(?:\.\d+)?) ?mil\b/g, "$1 mm"), (t) => t.replace(/(\d(?:\.\d+)?) ?mil\b/g, "$1mm")],
  // "M4" heard as "M 4", "m four", "M-4".
  screw: [(t) => t, (t) => t.replace(/\bM(\d+)\b/g, "M $1"), (t) => t.replace(/\bM(\d+)\b/g, (_, d) => `m ${WORDS[Number(d)] ?? d}`), (t) => t.replace(/\bM(\d+)\b/g, "M-$1")],
  // "96 by 64" written "96 x 64" or "96x64".
  by: [(t) => t, (t) => t.replace(/(\d) by (\d)/g, "$1 x $2"), (t) => t.replace(/(\d) by (\d)/g, "$1x$2")],
  // Small numbers as words.
  words: [(t) => t, (t) => t.replace(/\b(\d{1,2})\b(?!\.\d)/g, (m, d) => (Number(d) <= 12 ? WORDS[Number(d)] : m))],
  // Punctuation STT puts in: a comma before the number, or none at all.
  commas: [(t) => t, (t) => t.replace(/,/g, ""), (t) => t.replace(/ (\d[\d.]*(?: ?(?:mil|mm|millimeters))?)([.?!])$/, ", $1$2")],
};

/** Every combination of the named variant families, de-duplicated, starting with the sentence as written. */
export function variants(text, families) {
  let out = [text];
  for (const fam of families) {
    const next = [];
    for (const t of out) for (const f of VARIANTS[fam]) next.push(f(t));
    out = [...new Set(next)];
  }
  return out.map(asTranscript);
}
