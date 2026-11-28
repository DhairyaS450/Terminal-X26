// A hash of the project source files that went into voiceos/integration/server.ts.
// build.mjs writes it, with the list of those files, into the bundle; verify.mjs
// recomputes it and fails when the folder VoiceOS runs is older than its code.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Hash of the given project files (paths relative to the project, forward slashes). */
export function sourceHash(files) {
  const hash = createHash("sha1");
  for (const file of [...files].sort()) {
    hash.update(file);
    hash.update("\0");
    let text = "";
    try {
      // Line endings do not change the program.
      text = readFileSync(join(ROOT, file), "utf8").replace(/\r\n/g, "\n");
    } catch {
      text = "(missing)";
    }
    hash.update(text);
    hash.update("\0");
  }
  return hash.digest("hex").slice(0, 12);
}

/** The stamp a built server.ts carries: its hash and the files it was made from. Null when there is none. */
export function bundleStamp(serverFile) {
  try {
    const head = readFileSync(serverFile, "utf8").slice(0, 8000);
    const hash = /\/\/ source-hash: ([0-9a-f]{12})/.exec(head)?.[1];
    const files = /\/\/ source-files: (.+)/.exec(head)?.[1];
    return hash && files ? { hash, files: files.trim().split(";") } : null;
  } catch {
    return null;
  }
}
