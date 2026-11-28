// Reads the turn log the VoiceOS server writes (voiceos/src/turnlog.ts) and
// prints, per tool call, what was said, what VoiceOS's model sent and whether
// it agrees with the app's own parser. Then a count per verdict.
//
//   node voiceos/turns.mjs [log file] [--last N] [--json]

import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const argv = process.argv.slice(2);
const lastAt = argv.indexOf("--last");
const last = lastAt >= 0 ? Number(argv[lastAt + 1]) : Infinity;
const asJson = argv.includes("--json");
const fileArg = argv.find((a, i) => !a.startsWith("--") && argv[i - 1] !== "--last");
const envFile = process.env.SPOKEN_PARTS_TURN_LOG?.trim();
const file = fileArg ?? (envFile && !/^(?:0|off|false|no)$/i.test(envFile) ? envFile : path.join(os.homedir(), ".spoken-parts", "voiceos-turns.jsonl"));

if (!existsSync(file)) {
  console.error(`No turn log at ${file} yet. Rebuild (npm run build), reload Spoken Parts in VoiceOS, and say a few CAD sentences in Agent Mode.`);
  process.exit(1);
}

const entries = readFileSync(file, "utf8")
  .split("\n")
  .filter((l) => l.trim())
  .flatMap((l) => {
    try {
      return [JSON.parse(l)];
    } catch {
      return [];
    }
  });
const turns = entries.filter((e) => e.kind === "turn");
const calls = entries.filter((e) => e.kind === "tool").slice(-last);

if (asJson) {
  console.log(JSON.stringify(calls, null, 2));
  process.exit(0);
}

const short = (v) => JSON.stringify(v);
for (const c of calls) {
  const when = String(c.at).replace("T", " ").slice(0, 19);
  console.log(`\n${when}  ${c.agreement.toUpperCase()}${c.ok ? "" : "  (failed)"}`);
  console.log(`  said:   ${c.transcript ?? "(no sentence in the last 30 s)"}`);
  console.log(`  model:  ${c.tool} ${short(c.raw_args ?? c.args)}${c.after_ms != null ? `  ${c.after_ms} ms after the sentence` : ""}`);
  if (c.hook?.decision === "handled") console.log("  note:   the hook had already run this sentence; this call came anyway");
  for (const f of c.fields ?? []) console.log(`  differs: ${f.type}.${f.key}  parser ${short(f.parser)}  model ${short(f.model)}`);
  if (c.unmatched?.parser?.length) console.log(`  only the parser: ${short(c.unmatched.parser)}`);
  if (c.unmatched?.model?.length) console.log(`  only the model:  ${short(c.unmatched.model)}`);
  console.log(`  reply:  ${c.reply}`);
}

const count = {};
for (const c of calls) count[c.agreement] = (count[c.agreement] ?? 0) + 1;
const handled = turns.filter((t) => t.hook?.decision === "handled").length;
console.log(`\n${calls.length} tool call${calls.length === 1 ? "" : "s"}: ${Object.entries(count).map(([k, v]) => `${k} ${v}`).join(", ") || "none"}`);
console.log(`${turns.length} sentence${turns.length === 1 ? "" : "s"} logged, ${handled} run by the hook without the model`);
console.log(`(${file})`);
