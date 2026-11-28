// Builds the MCP server and the VoiceOS integration folder:
//
//   server/mcp.bundle.mjs              the MCP server, bundled from voiceos/src/mcp.ts; the hub
//                                      imports it and serves it at /mcp
//   voiceos/integration/
//     voiceos.integration.json         the manifest (runtime: remote-mcp at the hub's /mcp), from src/core/tools.ts
//     voiceos.integration.preview.json safe sample arguments for every tool
//     icon.png                         rendered from voiceos/src/icon.svg
//     README.md
//
//   node voiceos/build.mjs [--icon]    (--icon redraws the icon even when it is up to date)

import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { sourceHash } from "./stamp.mjs";
import { validateFolder } from "./validate.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const OUT = join(HERE, "integration");
export const MCP_BUNDLE = join(ROOT, "server", "mcp.bundle.mjs");
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
mkdirSync(OUT, { recursive: true });
// The stdio server this folder used to hold; VoiceOS now reaches the hub's /mcp.
rmSync(join(OUT, "server.ts"), { force: true });

/** Import a TypeScript module of this project by bundling it in memory. */
async function importTs(file) {
  const result = await build({ entryPoints: [file], bundle: true, format: "esm", platform: "neutral", target: "es2022", write: false, logLevel: "silent" });
  const code = result.outputFiles[0].text;
  return import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);
}

// ---------------------------------------------------------------- the MCP server

const serverOptions = {
  entryPoints: [join(HERE, "src", "mcp.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "es2022",
  legalComments: "none",
  // The hub runs from this project, so the SDK and zod come from its node_modules.
  packages: "external",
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
  // voiceos/verify.mjs compares these with the sources, so a bundle older than its code is caught.
  `// source-hash: ${stamp}`,
  `// source-files: ${sourceFiles.join(";")}`,
  '// Built by voiceos/build.mjs from voiceos/src/mcp.ts. Change the source, then run "npm run build".',
].join("\n");

const bundle = await build({
  ...serverOptions,
  outfile: MCP_BUNDLE,
  banner: { js: banner },
  define: {
    __SPOKEN_PARTS_VERSION__: JSON.stringify(pkg.version),
    __SPOKEN_PARTS_BUILD__: JSON.stringify(stamp),
  },
  logLevel: "warning",
  metafile: true,
});
const serverBytes = Object.values(bundle.metafile.outputs)[0].bytes;
console.log(`server/mcp.bundle.mjs              ${(serverBytes / 1024).toFixed(0)} KB, source hash ${stamp}`);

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
\`src/core/tools.ts\` in the Spoken Parts project and run \`npm run build\`.

## The MCP server

The Spoken Parts hub serves the MCP server over HTTP at
\`${tools.MCP_URL}\` (Streamable HTTP, stateless). There is no process to
start: run \`npm start\` in the project and keep the browser tab open. The
manifest's runtime is \`remote-mcp\` at that URL.

Any MCP client can use the same URL. Preferences can be set on it:
\`?FAST_COMMANDS=false\` sends every sentence through the agent, and
\`?SPOKEN_PARTS_TURN_LOG=off\` stops the command log.

## Link it to VoiceOS

1. In the Spoken Parts project run \`npm install\`, \`npm run build\`, then \`npm start\`.
2. In VoiceOS, add the integration: **Install from folder** with this folder,
   or add \`${tools.MCP_URL}\` as an MCP server by hand.
3. After a rebuild, run \`npm start\` again (it replaces the older hub), then
   press **Reload** on the Spoken Parts page in VoiceOS.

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
command is not pasted. Everything else goes on untouched. The MCP server is the
hub on this computer (${tools.HUB_HOST}); nothing leaves it.

Turn it off with the **Fast commands** switch in the integration's settings, or
with the Transcript access toggle on its page.

## Check it

From the Spoken Parts project:

- \`node voiceos/validate.mjs\` checks the manifest against the VoiceOS rules.
- \`node voiceos/verify.mjs --mock-hub\` talks real MCP over HTTP to the built server with a stand-in hub.
- \`node voiceos/verify.mjs\` does the same against the running hub's /mcp. It needs an
  open tab and it replaces the part in it, so save your work first.
- \`npm run e2e\` runs the whole product with nothing faked.

## Files

| File | What it is |
| --- | --- |
| \`voiceos.integration.json\` | The manifest: ${manifest.tools.length} tools, ${manifest.intents.length} fast intents, hooks, speech vocabulary. |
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
