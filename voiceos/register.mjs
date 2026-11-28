// Install the built Spoken Parts integration into VoiceOS, or refresh it.
//
// VoiceOS 0.1.43 has no "Install from folder" button, and it never looks into
// its app folder by itself: it only starts what its own list names. This
// script copies voiceos/integration into VoiceOS's app folder and writes the
// same list entry VoiceOS writes when it installs a local folder.
//
//   First time:
//     1. npm run build
//     2. Quit VoiceOS completely (tray or menu bar icon, Quit).
//     3. node voiceos/register.mjs
//     4. Start VoiceOS. The app is under Apps, Custom, My Apps.
//
//   After every later build:
//     node voiceos/register.mjs      (VoiceOS may stay open)
//     then press Reload on Spoken Parts in VoiceOS.
//
//   Undo:
//     node voiceos/register.mjs --remove     (VoiceOS closed)
//
// The VoiceOS settings file also holds your VoiceOS sign-in. This script reads
// and writes it whole, keeps a backup next to it the first time, and never
// prints anything from it.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BUILT = path.join(HERE, "integration");
const MANIFEST = "voiceos.integration.json";

/** VoiceOS's own data folder. VOICEOS_DATA_DIR is for tests. */
const dataDir =
  process.env.VOICEOS_DATA_DIR ||
  (process.platform === "win32"
    ? path.join(process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), "VoiceOS")
    : path.join(os.homedir(), "Library", "Application Support", "VoiceOS"));
const storeFile = path.join(dataDir, "config.json");
const appsRoot = path.join(dataDir, "custom-mcps");

function fail(message) {
  console.error(message);
  process.exit(1);
}

/** The id VoiceOS gives the app's server: the same hash its own code uses. */
function serverIdFor(manifestId) {
  const digest = createHash("sha256").update(manifestId).digest("base64url").toLowerCase().replace(/[^a-z0-9_]/g, "").slice(0, 13);
  return `int_${digest}`;
}

function voiceosRunning() {
  if (process.env.VOICEOS_DATA_DIR) return false;
  try {
    if (process.platform === "win32") {
      return /VoiceOS\.exe/i.test(execFileSync("tasklist", ["/FI", "IMAGENAME eq VoiceOS.exe", "/NH"], { encoding: "utf8" }));
    }
    execFileSync("pgrep", ["-x", "VoiceOS"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const QUIT_FIRST =
  "VoiceOS is still running. Quit it completely (tray or menu bar icon, Quit), then run this again.\n" +
  "It rewrites its settings while it runs, which would undo this.";

const remove = process.argv.includes("--remove");

if (!fs.existsSync(path.join(BUILT, MANIFEST))) fail("The integration is not built yet. Run: npm run build");
if (!fs.existsSync(storeFile)) fail(`VoiceOS settings not found at ${storeFile}.\nInstall VoiceOS, open it once and sign in, then run this again.`);

const manifest = JSON.parse(fs.readFileSync(path.join(BUILT, MANIFEST), "utf8"));

let store;
try {
  store = JSON.parse(fs.readFileSync(storeFile, "utf8"));
} catch {
  fail("Could not read the VoiceOS settings file; nothing was changed.");
}

const list = Array.isArray(store.installedIntegrations) ? store.installedIntegrations : [];
const existing = list.find((r) => r?.manifest?.id === manifest.id);
const others = list.filter((r) => r?.manifest?.id !== manifest.id);

function writeStore() {
  const backup = `${storeFile}.before-spoken-parts`;
  if (!fs.existsSync(backup)) fs.copyFileSync(storeFile, backup);
  // Makes VoiceOS go through its installed list again at its next start.
  delete store.installedIntegrationsSyncedOwner;
  const tmp = `${storeFile}.tmp-spoken-parts`;
  fs.writeFileSync(tmp, JSON.stringify(store, null, "\t"));
  fs.renameSync(tmp, storeFile);
  console.log(`Backup of the settings as they were: ${backup}`);
}

if (remove) {
  if (!existing) {
    console.log(`${manifest.name} is not in the VoiceOS list. Nothing to remove.`);
    process.exit(0);
  }
  if (voiceosRunning()) fail(QUIT_FIRST);
  store.installedIntegrations = others;
  writeStore();
  console.log(`Removed ${manifest.name} from the VoiceOS list. Its folder is still at ${existing.dirPath}; delete it if you like.`);
  process.exit(0);
}

// Where the copy lives: where VoiceOS already has it, or a folder of our own.
const dir = existing?.dirPath && fs.existsSync(existing.dirPath) ? existing.dirPath : path.join(appsRoot, "Spoken-Parts");
const fresh = !existing || existing.dirPath !== dir;
if (fresh && voiceosRunning()) fail(QUIT_FIRST);

fs.mkdirSync(dir, { recursive: true });
for (const name of fs.readdirSync(BUILT)) {
  fs.cpSync(path.join(BUILT, name), path.join(dir, name), { recursive: true });
}
// The copy needs to know where this checkout is, to start the hub when it is down (voiceos/src/hub.ts projectRoot).
fs.writeFileSync(path.join(dir, "root.txt"), `${path.resolve(HERE, "..")}\n`);
console.log(`Copied the build to ${dir}`);
console.log(`${manifest.tools?.length ?? 0} tools, ${manifest.intents?.length ?? 0} fast commands, hooks: ${Object.keys(manifest.hooks ?? {}).join(", ") || "none"}.`);

if (!fresh) {
  console.log(`${manifest.name} is already in the VoiceOS list. Press Reload on it in VoiceOS (Apps, Custom, My Apps) to load this build.`);
  process.exit(0);
}

others.push({
  manifest,
  dirPath: dir,
  // No owner on purpose: VoiceOS fills in the signed-in account itself.
  enabled: true,
  installedAt: existing?.installedAt ?? new Date().toISOString(),
  source: "local-folder",
  serverId: serverIdFor(manifest.id),
  configValues: existing?.configValues ?? {},
});
store.installedIntegrations = others;
writeStore();
console.log(`Added ${manifest.name} (${manifest.id}) to the VoiceOS list.`);
console.log("Start VoiceOS. Look under Apps, Custom, My Apps.");
