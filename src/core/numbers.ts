// Spoken numbers -> digits. "ninety six by sixty four" -> "96 by 64",
// "two point five" -> "2.5", "one and a half" -> "1.5", "an eighth" -> "0.125".

const UNITS: Record<string, number> = {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9,
  ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16,
  seventeen: 17, eighteen: 18, nineteen: 19,
};
const TENS: Record<string, number> = {
  twenty: 20, thirty: 30, forty: 40, fourty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
};
/** Fraction words: the value of one of them, and whether the word is a plural ("quarters"). */
const FRACTIONS: Record<string, number> = {
  half: 0.5, halves: 0.5, quarter: 0.25, quarters: 0.25, eighth: 0.125, eighths: 0.125, sixteenth: 0.0625, sixteenths: 0.0625,
};
const DIGIT = /^\d+(?:\.\d+)?$/;
/** Words after which "one" is a pronoun, not a number ("the last one"). */
const PRONOUN_BEFORE = new Set(["last", "that", "this", "which", "each", "every", "the", "another", "other", "first", "second", "third", "previous", "new", "same", "big", "small"]);
/** ...unless what follows shows it is a measurement after all ("fillet this one mil"). */
const MEASURE_AFTER = new Set(["mm", "cm", "inch", "deg", "point", "hundred", "thousand", "by", "time", "times"]);

// Own-property lookups only: "constructor" and friends are not number words.
const has = (table: Record<string, number>, w: string | undefined): w is string => w !== undefined && Object.hasOwn(table, w);
const isUnit = (w: string | undefined): w is string => has(UNITS, w);
const isTens = (w: string | undefined): w is string => has(TENS, w);

function isNumWord(w: string | undefined): boolean {
  return isUnit(w) || isTens(w) || w === "hundred" || w === "thousand";
}

function fmt(n: number): string {
  return String(Math.round(n * 1e6) / 1e6);
}

const isArticle = (w: string | undefined) => w === "a" || w === "an";

/** "and a half", "and a quarter", "and three quarters" starting at t[j]: the amount and how many words it took. */
function andFraction(t: string[], j: number): { add: number; used: number } | null {
  if (t[j] !== "and") return null;
  if (isArticle(t[j + 1]) && (t[j + 2] === "half" || t[j + 2] === "quarter" || t[j + 2] === "eighth")) {
    return { add: FRACTIONS[t[j + 2]], used: 3 };
  }
  if (t[j + 1] === "three" && t[j + 2] === "quarters") return { add: 0.75, used: 3 };
  return null;
}

function pronounOne(t: string[], i: number, prev: string | undefined): boolean {
  if (t[i] !== "one" || prev === undefined || !PRONOUN_BEFORE.has(prev)) return false;
  return !MEASURE_AFTER.has(t[i + 1] ?? "") && !andFraction(t, i + 1);
}

export function wordsToDigits(text: string): string {
  const t = text.split(/\s+/).filter(Boolean);
  const out: string[] = [];
  let i = 0;
  while (i < t.length) {
    const w = t[i];
    const prev = out[out.length - 1];

    // "half a mil", "a quarter of an inch", "three quarters", "one half", "an eighth"
    if (has(FRACTIONS, w)) {
      const each = FRACTIONS[w];
      const plural = w.endsWith("s");
      let value: number | null = null;
      if (prev !== undefined && DIGIT.test(prev) && (plural || prev === "1")) {
        value = Number(prev) * each;
        out.pop();
      } else if (!plural && isArticle(prev)) {
        value = each;
        out.pop();
      } else if (w === "half" || w === "quarter") {
        value = each;
      }
      if (value !== null) {
        i += 1;
        // "half a mil", "a quarter of an inch", "three quarters of a mil"
        if (t[i] === "of" && isArticle(t[i + 1])) i += 2;
        else if (isArticle(t[i])) i += 1;
        out.push(fmt(value));
        continue;
      }
    }

    // "a couple of mil"
    if (w === "couple" && isArticle(prev)) {
      out.pop();
      out.push("2");
      i += t[i + 1] === "of" ? 2 : 1;
      continue;
    }

    const next = t[i + 1];
    const startsNumber =
      DIGIT.test(w) ||
      (isNumWord(w) && !pronounOne(t, i, prev)) ||
      (isArticle(w) && (next === "hundred" || next === "thousand")) ||
      (w === "point" && (/^\d+$/.test(next ?? "") || isUnit(next) || next === "oh"));
    if (!startsNumber) {
      out.push(w);
      i += 1;
      continue;
    }

    let total = 0;
    let current = 0;
    let last: "none" | "unit" | "tens" | "hundred" | "digits" = "none";
    let j = i;
    if (isArticle(w)) {
      current = 1;
      last = "unit";
      j += 1;
    }
    for (; j < t.length; j++) {
      const x = t[j];
      if (DIGIT.test(x)) {
        if (last !== "none") break;
        current = Number(x);
        last = "digits";
      } else if (isUnit(x)) {
        if (last === "unit" || last === "digits") break;
        current += UNITS[x];
        last = "unit";
      } else if (isTens(x)) {
        if (last === "unit" || last === "tens" || last === "digits") break;
        current += TENS[x];
        last = "tens";
      } else if (x === "hundred") {
        if (last === "none" || last === "hundred") break;
        current *= 100;
        last = "hundred";
      } else if (x === "thousand") {
        if (last === "none") break;
        total += current * 1000;
        current = 0;
        last = "none";
        // allow "two thousand five hundred"
        if (!isNumWord(t[j + 1])) {
          j += 1;
          break;
        }
      } else if (x === "and" && last === "hundred" && isNumWord(t[j + 1])) {
        // "one hundred and five"
      } else break;
    }
    let value = total + current;

    // decimals: "point two five", "point 5", "point oh five"
    if (t[j] === "point") {
      let k = j + 1;
      let frac = "";
      while (k < t.length) {
        const x = t[k];
        if (/^\d+$/.test(x)) frac += x;
        else if (isUnit(x) && UNITS[x] < 10) frac += String(UNITS[x]);
        else if (x === "oh") frac += "0";
        else break;
        k += 1;
      }
      if (frac) {
        value += Number(`0.${frac}`);
        j = k;
      }
    }
    const extra = andFraction(t, j);
    if (extra) {
      value += extra.add;
      j += extra.used;
    }
    out.push(fmt(value));
    i = j;
  }
  return out.join(" ");
}

/** "3 holes", "1 hole". */
export const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** Rounded to the nearest step, decimal-clean: 3.3 stays 3.3, not 3.3000000000000003. */
export const roundTo = (n: number, step = 0.01) => Number((Math.round(n / step) * step).toFixed(6));

export function num(n: number, digits = 2): string {
  const r = Math.round(n * 10 ** digits) / 10 ** digits;
  return String(Object.is(r, -0) ? 0 : r);
}
