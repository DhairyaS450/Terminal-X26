// Builds the installable VoiceOS integration folder, voiceos/integration:
//
//   server.ts                          one self-contained file, bundled from voiceos/src/server.ts
//   voiceos.integration.json           the manifest, written from src/core/tools.ts
//   voiceos.integration.preview.json   safe sample arguments for every tool
//   icon.png                           rendered from voiceos/src/icon.svg
//   README.md
//
//   node voiceos/build.mjs [--icon]    (--icon redraws the icon even when it is up to date)

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { sourceHash } from "./stamp.mjs";
import { validateFolder } from "./validate.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const OUT = join(HERE, "integration");
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
mkdirSync(OUT, { recursive: true });

/** Import a TypeScript module of this project by bundling it in memory. */
async function importTs(file) {
  const result = await build({ entryPoints: [file], bundle: true, format: "esm", platform: "neutral", target: "es2022", write: false, logLevel: "silent" });
  const code = result.outputFiles[0].text;
  return import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);
}

// ---------------------------------------------------------------- server bundle

const serverOptions = {
  entryPoints: [join(HERE, "src", "server.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "es2022",
  legalComments: "none",
};
// Which project files end up in the bundle: a dry run tells, so the stamp covers exactly those.
const dry = await build({ ...serverOptions, write: false, metafile: true, logLevel: "silent" });
const sourceFiles = Object.keys(dry.metafile.inputs)
  .map((p) => p.replace(/\\/g, "/"))
  .filter((p) => !p.startsWith("node_modules/") && !p.includes("/node_modules/"))
  .sort();
const stamp = sourceHash(sourceFiles);
const banner = [
  "// GENERATED FILE: do not edit.",
  // voiceos/verify.mjs compares these with the sources, so a folder older than its code is caught.
  `// source-hash: ${stamp}`,
  `// source-files: ${sourceFiles.join(";")}`,
  '// Built by voiceos/build.mjs from voiceos/src/server.ts. Change the source, then run "node voiceos/build.mjs".',
  "// Plain JavaScript with every dependency inlined, in a .ts file because that is what VoiceOS runs: bun server.ts",
  // Some inlined dependencies are CommonJS and reach for require() at run time.
  'import { createRequire as __spokenPartsCreateRequire } from "node:module";',
  "const require = __spokenPartsCreateRequire(import.meta.url);",
].join("\n");

const bundle = await build({
  ...serverOptions,
  outfile: join(OUT, "server.ts"),
  banner: { js: banner },
  define: {
    // The server starts the hub from this checkout when it is not running.
    __SPOKEN_PARTS_ROOT__: JSON.stringify(ROOT),
    __SPOKEN_PARTS_VERSION__: JSON.stringify(pkg.version),
    __SPOKEN_PARTS_BUILD__: JSON.stringify(stamp),
  },
  logLevel: "warning",
  metafile: true,
});
const serverBytes = Object.values(bundle.metafile.outputs)[0].bytes;
console.log(`server.ts                          ${(serverBytes / 1024).toFixed(0)} KB, source hash ${stamp}`);

// ---------------------------------------------------------------- manifest and fixtures

const tools = await importTs(join(ROOT, "src", "core", "tools.ts"));
const manifest = tools.buildManifest({ version: pkg.version });
writeFileSync(join(OUT, "voiceos.integration.json"), `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`voiceos.integration.json           ${manifest.tools.length} tools, ${manifest.intents.length} intents`);

writeFileSync(join(OUT, "voiceos.integration.preview.json"), `${JSON.stringify(tools.buildPreview(), null, 2)}\n`);
console.log("voiceos.integration.preview.json   written");

// ---------------------------------------------------------------- icon

async function drawIcon(svgFile, pngFile) {
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({ channel: "chrome", headless: true, args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"] });
  try {
    const page = await browser.newPage({ viewport: { width: 256, height: 256 }, deviceScaleFactor: 1 });
    const svg = readFileSync(svgFile, "utf8");
    await page.setContent(`<!doctype html><html><body style="margin:0;background:transparent">${svg.replace("<svg ", '<svg style="display:block" ')}</body></html>`);
    await page.screenshot({ path: pngFile, type: "png", omitBackground: true, clip: { x: 0, y: 0, width: 256, height: 256 } });
  } finally {
    await browser.close();
  }
}

const svgFile = join(HERE, "src", "icon.svg");
const pngFile = join(OUT, "icon.png");
const stale = !existsSync(pngFile) || statSync(pngFile).mtimeMs < statSync(svgFile).mtimeMs;
if (stale || process.argv.includes("--icon")) {
  try {
    await drawIcon(svgFile, pngFile);
    console.log("icon.png                           drawn from icon.svg, 256 x 256");
  } catch (err) {
    // An older icon is still a usable icon; no icon at all is a broken folder.
    if (!existsSync(pngFile)) {
      console.error(`FAIL icon: could not render icon.svg with Chrome (${err.message}). Install Google Chrome, then run the build again.`);
      process.exit(1);
    }
    console.warn(`WARN icon: could not redraw icon.png (${err.message}); keeping the existing file`);
  }
} else console.log("icon.png                           up to date");

// ---------------------------------------------------------------- readme

const readme =`# Spoken Parts for VoiceOS

This folder is a VoiceOS integration. It lets VoiceOS drive Spoken Parts, the
voice CAD app for plates and brackets: you point with the mouse and say what
you want.

It is generated. Do not edit these files; change \`voiceos/src\` or
\`src/core/tools.ts\` in the Spoken Parts project and run \`npm run build:voiceos\`.

## Install

1. In the Spoken Parts project run \`npm install\`, then \`npm run build\`.
2. In VoiceOS open Settings, Agent Mode, Integrations, and choose **Install from folder**.
3. Pick this folder: \`${OUT}\`

VoiceOS runs \`bun server.ts\` here. The server talks to the Spoken Parts hub on
this computer (port 4517, or the ${tools.PORT_ENV} environment variable). Only
making a part ("start a plate 96 by 64") or "open Spoken Parts" starts the hub
and opens the browser tab; any other request while the app is closed answers
"Spoken Parts is not open" and opens nothing.

## Reload after a change

Run \`npm run build:voiceos\`, then press **Reload** on the Spoken Parts page in
VoiceOS. It reads the manifest again and restarts the server.

## What to say

Start with the app in front of you:

- "Start a plate 96 by 64, 3 thick"
- Hover a face: "Extrude this 20" or "Cut this 2 deep"
- Shift-click edges: "Fillet these, 2 mil" or "Chamfer these 1"
- Point at a spot: "Hole here, M4"
- "Pattern that hole 4 by 3 at 8 mil spacing"
- "Make it 10 longer", "Change the thickness to 5", "Undo"
- "Top view", "Flip it over", "Section through the middle"
- "How much does it weigh in aluminium", "What is the smallest wall"
- "Export the STL", or "Export the DXF and send it to the team channel"

"This", "here" and "these" mean whatever you are pointing at or have selected
in the tab.

## What it hears

This integration declares VoiceOS hooks. VoiceOS gives it what you say in Agent
Mode, and what you dictate while a web browser is the front app. It acts on a
sentence only when both of these hold:

- the sentence is a CAD command, and
- the Spoken Parts tab has focus, or it is on screen and a web browser is the
  front app (and VoiceOS does not name another website as the page in front).

Generic words such as "undo", "top", "never mind" or "how big is it" need the
tab to have focus, because they could be meant for anything.

Then the command runs at once, with no wait for the agent, and a dictated
command is not pasted. Everything else goes on untouched. The server talks only
to the Spoken Parts hub on this computer (${tools.HUB_HOST}); nothing leaves it.

On Windows, VoiceOS (checked on 0.1.43) does not pass dictation to integrations:
it names the front app by process name only, and dictation hooks are matched by
bundle id. Dictate into the Spoken Parts command bar instead; the app runs what
is pasted there. Agent Mode works the same on both systems.

Turn it off with the **Fast commands** switch in the integration's settings, or
with the Transcript access toggle on its page.

## Check it

From the Spoken Parts project:

- \`node voiceos/validate.mjs\` checks the manifest against the VoiceOS rules.
- \`node voiceos/verify.mjs --mock-hub\` talks real MCP to \`server.ts\` with a stand-in hub.
- \`node voiceos/verify.mjs\` does the same against the running app. It needs an open
  tab and it replaces the part in it, so save your work first.
- \`node voiceos/e2e.mjs\` runs the whole chain with nothing faked: it builds the app,
  starts the real hub on a spare port, opens the app in headless Chrome and drives
  it through this server, pointer included.

## Files

| File | What it is |
| --- | --- |
| \`voiceos.integration.json\` | The manifest: ${manifest.tools.length} tools, ${manifest.intents.length} fast intents, hooks, speech vocabulary. |
| \`server.ts\` | The MCP server, one bundled file. |
| \`voiceos.integration.preview.json\` | Safe sample arguments for every tool. |
| \`icon.png\` | The app icon. |
`;
writeFileSync(join(OUT, "README.md"), readme);
console.log("README.md                          written");

// ---------------------------------------------------------------- validate

const { ok, lines } = validateFolder(join(OUT, "voiceos.integration.json"));
for (const line of lines) console.log(line);
if (!ok) {
  console.error("build: FAIL (the manifest does not pass validation)");
  process.exit(1);
}
console.log(`build: OK -> ${OUT}`);
