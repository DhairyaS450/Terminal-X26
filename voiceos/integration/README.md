# Spoken Parts for VoiceOS

This folder is a VoiceOS integration. It lets VoiceOS drive Spoken Parts, the
voice CAD app for plates and brackets: you point with the mouse and say what
you want.

It is generated. Do not edit these files; change `voiceos/src` or
`src/core/tools.ts` in the Spoken Parts project and run `npm run build`.

## The MCP server

The Spoken Parts hub serves the MCP server over HTTP at
`http://127.0.0.1:4517/mcp` (Streamable HTTP, stateless). There is no process to
start: run `npm start` in the project and keep the browser tab open. The
manifest's runtime is `remote-mcp` at that URL.

Any MCP client can use the same URL. Preferences can be set on it:
`?FAST_COMMANDS=false` sends every sentence through the agent, and
`?SPOKEN_PARTS_TURN_LOG=off` stops the command log.

## Link it to VoiceOS

1. In the Spoken Parts project run `npm install`, `npm run build`, then `npm start`.
2. In VoiceOS, add the integration: **Install from folder** with this folder,
   or add `http://127.0.0.1:4517/mcp` as an MCP server by hand.
3. After a rebuild, run `npm start` again (it replaces the older hub), then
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
hub on this computer (127.0.0.1); nothing leaves it.

Turn it off with the **Fast commands** switch in the integration's settings, or
with the Transcript access toggle on its page.

## Check it

From the Spoken Parts project:

- `node voiceos/validate.mjs` checks the manifest against the VoiceOS rules.
- `node voiceos/verify.mjs --mock-hub` talks real MCP over HTTP to the built server with a stand-in hub.
- `node voiceos/verify.mjs` does the same against the running hub's /mcp. It needs an
  open tab and it replaces the part in it, so save your work first.
- `npm run e2e` runs the whole product with nothing faked.

## Files

| File | What it is |
| --- | --- |
| `voiceos.integration.json` | The manifest: 15 tools, 30 fast intents, hooks, speech vocabulary. |
| `voiceos.integration.preview.json` | Safe sample arguments for every tool. |
| `icon.png` | The app icon. |
