# Spoken Parts for VoiceOS

This folder is a VoiceOS integration. It lets VoiceOS drive Spoken Parts, the
voice CAD app for plates and brackets: you point with the mouse and say what
you want.

It is generated. Do not edit these files; change `voiceos/src` or
`src/core/tools.ts` in the Spoken Parts project and run `npm run build:voiceos`.

## Install

1. In the Spoken Parts project run `npm install`, then `npm run build`.
2. In VoiceOS open Settings, Agent Mode, Integrations, and choose **Install from folder**.
3. Pick this folder: `C:\Users\GRAPE\coding\Terminal-X26\.claude\worktrees\ai-natural-language-commands-14c3e5\voiceos\integration`

VoiceOS runs `bun server.ts` here. The server talks to the Spoken Parts hub on
this computer (port 4517, or the SPOKEN_PARTS_PORT environment variable). Only
making a part ("start a plate 96 by 64") or "open Spoken Parts" starts the hub
and opens the browser tab; any other request while the app is closed answers
"Spoken Parts is not open" and opens nothing.

## Reload after a change

Run `npm run build:voiceos`, then press **Reload** on the Spoken Parts page in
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
to the Spoken Parts hub on this computer (127.0.0.1); nothing leaves it.

On Windows, VoiceOS (checked on 0.1.43) does not pass dictation to integrations:
it names the front app by process name only, and dictation hooks are matched by
bundle id. Dictate into the Spoken Parts command bar instead; the app runs what
is pasted there. Agent Mode works the same on both systems.

Turn it off with the **Fast commands** switch in the integration's settings, or
with the Transcript access toggle on its page.

## Check it

From the Spoken Parts project:

- `node voiceos/validate.mjs` checks the manifest against the VoiceOS rules.
- `node voiceos/verify.mjs --mock-hub` talks real MCP to `server.ts` with a stand-in hub.
- `node voiceos/verify.mjs` does the same against the running app. It needs an open
  tab and it replaces the part in it, so save your work first.
- `npm run e2e` runs the whole product with nothing faked: the real hub on a spare
  port, the app in headless Chrome, driven through this server, pointer included.

## Files

| File | What it is |
| --- | --- |
| `voiceos.integration.json` | The manifest: 18 tools, 30 fast intents, hooks, speech vocabulary. |
| `server.ts` | The MCP server, one bundled file. |
| `voiceos.integration.preview.json` | Safe sample arguments for every tool. |
| `icon.png` | The app icon. |
