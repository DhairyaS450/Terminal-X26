// Put the built Spoken Parts integration into a folder VoiceOS already knows.
//
// VoiceOS 0.1.43 has no "Install from folder" button: the only way to get a
// local app into "My Apps" is to let its App Studio create one. This script
// takes the folder of such an app and replaces what is in it with Spoken
// Parts, keeping the app id VoiceOS registered, because Reload refuses a
// folder whose id changed.
//
//   node voiceos/adopt.mjs "C:\path\to\the\folder VoiceOS opened"
//
// Then press Reload on that app in VoiceOS.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BUILT = path.join(HERE, "integration");
const MANIFEST = "voiceos.integration.json";

function fail(message) {
  console.error(message);
  process.exit(1);
}

/**
 * Where VoiceOS keeps the apps its App Studio builds: one folder per app,
 * named after the app plus eight characters, under its own data folder.
 */
function studioRoot() {
  const data = process.env.APPDATA || path.join(process.env.HOME || "", "Library", "Application Support");
  return path.join(data, "VoiceOS", "custom-mcps");
}

/** The newest Studio app folder that has a manifest, or "" when there is none. */
function newestStudioApp() {
  const root = studioRoot();
  if (!fs.existsSync(root)) return "";
  const found = fs
    .readdirSync(root)
    .map((name) => path.join(root, name))
    .filter((dir) => fs.existsSync(path.join(dir, MANIFEST)))
    .map((dir) => ({ dir, at: fs.statSync(dir).mtimeMs }))
    .sort((a, b) => b.at - a.at);
  return found[0]?.dir ?? "";
}

let target = process.argv[2] ? path.resolve(process.argv[2]) : "";
if (!target) {
  target = newestStudioApp();
  if (!target) {
    fail(
      `VoiceOS has not saved an app yet: nothing with a ${MANIFEST} in\n  ${studioRoot()}\n` +
        "In VoiceOS: Apps, Custom, Create. Describe any small app, let the build finish, then save it.\n" +
        "Run this again afterwards, or give a folder: node voiceos/adopt.mjs \"C:\\path\\to\\folder\"",
    );
  }
  console.log(`Using the newest app VoiceOS built: ${target}`);
}
if (!fs.existsSync(path.join(BUILT, MANIFEST))) fail("The integration is not built yet. Run: npm run build");
if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) fail(`Not a folder: ${target}`);
if (path.resolve(target) === path.resolve(BUILT)) fail("That is the build folder itself. Give the folder VoiceOS created.");

const theirPath = path.join(target, MANIFEST);
if (!fs.existsSync(theirPath)) fail(`No ${MANIFEST} in ${target}. Pick the folder VoiceOS shows for the app ("Open folder").`);

let theirs;
try {
  theirs = JSON.parse(fs.readFileSync(theirPath, "utf8"));
} catch {
  fail(`Could not read ${theirPath}.`);
}
if (typeof theirs.id !== "string" || !theirs.id) fail(`${theirPath} has no id.`);

// Keep what was there, once, so the swap can be undone by hand.
const backup = path.join(target, ".before-spoken-parts");
if (!fs.existsSync(backup)) {
  fs.mkdirSync(backup);
  for (const name of fs.readdirSync(target)) {
    if (name === ".before-spoken-parts" || name === "node_modules") continue;
    fs.cpSync(path.join(target, name), path.join(backup, name), { recursive: true });
  }
}

for (const name of fs.readdirSync(BUILT)) {
  fs.cpSync(path.join(BUILT, name), path.join(target, name), { recursive: true });
}
// The copy needs to know where this checkout is, to start the hub when it is down (voiceos/src/hub.ts projectRoot).
fs.writeFileSync(path.join(target, "root.txt"), `${path.resolve(HERE, "..")}\n`);

const ours = JSON.parse(fs.readFileSync(path.join(BUILT, MANIFEST), "utf8"));
ours.id = theirs.id;
fs.writeFileSync(theirPath, `${JSON.stringify(ours, null, 2)}\n`);

console.log(`Spoken Parts is now in ${target}`);
console.log(`It keeps the id VoiceOS knows: ${theirs.id}`);
console.log(`${ours.tools?.length ?? 0} tools, ${ours.intents?.length ?? 0} fast commands, hooks: ${Object.keys(ours.hooks ?? {}).join(", ") || "none"}.`);
console.log("Now press Reload on that app in VoiceOS. Run this again after every npm run build.");
