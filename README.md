# Spoken Parts

Voice-first CAD for plates and brackets, driven by VoiceOS.

The mouse says **where**, the voice says **what** and **how much**. Hover a face
and say "extrude this 20". Click a few edges and say "fillet these, 2 mil".
Point and say "hole here, M4". Every step stays a parameter you can change
later ("make that hole M5", "make it 10 longer"), and one word undoes it.

## The hardware linter: ESLint and `--fix` for physical parts

Pick how the part will be made in the top bar (**3D Print | Laser Cut | CNC**)
and the linter checks the live solid, after every change, against that
process. Failing faces glow red on the part, the pill says how many issues,
and VoiceOS says the worst one in 15 words or fewer. Say "fix it for laser
cutting" (or press **Auto-Fix**) and the part morphs from red to green. One
undo brings the flawed part back.

| Process | Rule | Fails when | Auto-Fix |
| --- | --- | --- | --- |
| 3D Print | `MIN_WALL_THICKNESS` | wall < 2.4 mm | thicken to 3.0 |
| 3D Print | `HOLE_EDGE_MARGIN` | centre < 1.5 x dia from the edge, or < 2.0 mm of web | move the hole in |
| 3D Print | `BOLT_CLEARANCE` | a hole within 0.25 mm of a metric size (M3 at 3.0) | open to nominal + 0.3 (3.3) |
| Laser Cut | `MIN_WEB_THICKNESS` | sheet or web < 2.5 mm | 3.0 |
| Laser Cut | `KERF_CLEARANCE` | a bolt hole or tab slot with < 0.2 mm allowance | + 0.2 mm |
| Laser Cut | `HOLE_EDGE_MARGIN` | < 2.5 mm of web to the edge | move the hole in |
| CNC | `INTERNAL_CORNER_RADIUS` | sharp vertical inside corners, or R < 1.6 (3.175 mm endmill) | R2.0 corners |
| CNC | `MIN_WALL_THICKNESS` | wall < 2.0 mm | 3.0 |
| CNC | `HOLE_EDGE_MARGIN` | < 2.5 mm of web to the edge | move the hole in |

Everything is measured off the solid and the steps (`src/core/linter.ts`), never
guessed: bores are read from the cylinder faces, sharp corners from concave
vertical edges. Each finding carries a deterministic patch made of ordinary
commands, so Auto-Fix runs through the same path as speech. Overhangs, bed
size, tiny holes and narrow slots from the older checks (`src/core/dfm.ts`) are
in the same report.

- **Demo part:** **Load demo part** (or Alt+0) builds a 60 x 40 bracket, 1.5 mm
  thick, with two 3.0 mm M3 holes 3 mm from the ends and a sharp-cornered
  cutout. It fails all three processes for real.
- **Say:** "check this for 3D printing", "lint it for CNC", "switch to laser
  cutting", "fix it for CNC", "auto-fix", "make it printable", "undo".
- **Keys, if the microphone fails on stage:** Alt+1 / Alt+2 / Alt+3 pick the
  process, Alt+F runs Auto-Fix, Alt+0 loads the demo part.
- **VoiceOS tools:** `lint_for_process({ process })` and
  `auto_fix_for_process({ process? })`. They plan to the same `process` and
  `fix` commands the buttons and sentences use.

## How it fits together

```
VoiceOS --stdio MCP--> voiceos/integration/server.ts --HTTP--> server/hub.mjs --WebSocket--> browser tab
```

- **The browser tab** owns everything: the 3D scene, what is under the cursor,
  the feature list and the geometry kernel (OpenCascade through replicad, in a
  worker). Every route ends in the same place: typed text, dictation pasted
  into the command bar, agent tools, fast intents and hooks all become the same
  `Command` objects, run by one `Session` through `handleExec`
  (`src/app/exec.ts`).
- **The hub** (`server/hub.mjs`) is a small local relay on
  `http://127.0.0.1:4517`. It serves the built app, keeps a WebSocket to each
  open tab and gives the VoiceOS server an HTTP API (`/api/status`,
  `/api/exec`, `/api/mark`, `/api/files`, `/api/open`, `/api/quit`). Exports
  are saved to the `Spoken Parts` folder in your Documents (the one Explorer
  shows, OneDrive included); the hub prints the folder when it starts.
- **The VoiceOS server** (`voiceos/src/server.ts`, bundled to
  `voiceos/integration/server.ts`) is an MCP server that VoiceOS starts with
  its own bun. It holds no CAD state. It answers tool calls, fast intents and
  the transcript hook by sending commands to the hub.
- **The parser** (`src/core/parser.ts`) turns speech into commands with no
  model in the loop. The hook uses it, so a sentence runs the moment you stop
  talking.

## Run it

```
npm install
npm run build
npm start
```

`npm run build` builds the web app into `dist/` and the VoiceOS folder into
`voiceos/integration/`. `npm start` starts the hub and opens the app in your
browser. If an older hub from a previous build is still running, `npm start`
replaces it. If the app is already open, it does not open a second tab.

## Install into VoiceOS

The VoiceOS side is a local MCP server: one bundled file
(`voiceos/integration/server.ts`) that VoiceOS starts with its own bun and
talks to over stdio, plus a manifest (`voiceos.integration.json`) that names
its 25 tools, 30 fast commands, the transcript hook and the speech hints.
There is nothing to configure by hand: no port, no key, no JSON to edit.

**VoiceOS 0.1.43 has no "Install from folder" button.** Its docs describe one,
and the text is in the app, but nothing on screen opens it. VoiceOS also never
looks into its app folder by itself: it starts only what its own list of
installed apps names. So the install is one script that copies the build into
VoiceOS's app folder and adds it to that list, the same entry VoiceOS writes
when it installs a local folder.

### First time on a computer

You need VoiceOS installed, opened once and signed in.

1. Build:

   ```
   npm install
   npm run build
   ```

2. Quit VoiceOS completely: tray icon (Windows) or menu bar icon (Mac), Quit.
   Closing its window is not enough. VoiceOS rewrites its settings while it
   runs, so the script refuses to go on until it is closed.

3. Install:

   ```
   node voiceos/register.mjs
   ```

   It copies the build to `custom-mcps/Spoken-Parts` in the VoiceOS data
   folder (`%APPDATA%\VoiceOS` on Windows,
   `~/Library/Application Support/VoiceOS` on a Mac), adds Spoken Parts to the
   installed list in `config.json` there, and keeps a backup of that file as
   `config.json.before-spoken-parts` the first time.

4. Start VoiceOS. Spoken Parts is under **Apps -> Custom -> My Apps**, switched
   on.

5. Start the app, so the server has something to talk to:

   ```
   npm start
   ```

6. Try it in Agent Mode with the Spoken Parts tab in front: "Start a plate, 96
   by 64, 3 thick." Then point at the plate and say "Hole here, M4."

### After every rebuild

```
npm run build
node voiceos/register.mjs
```

VoiceOS can stay open for this: the script only refreshes the copied files.
Then press **Reload** on Spoken Parts in VoiceOS. The parser is bundled into
the server, so a change to what the app understands reaches VoiceOS only after
this.

### Check that it is running

- In VoiceOS, the app's page shows its tools and a Logs section.
- In the VoiceOS log (`%APPDATA%\VoiceOS\logs\main.log`) look for
  `Connection settled { serverId: 'int_...', state: 'connected' }` and, after a
  command, `Executing custom MCP tool: int_.../run_cad_command`.
- `node voiceos/verify.mjs` runs every tool and hook against the running app
  (it replaces the part on screen).

### Remove it

Quit VoiceOS, then:

```
node voiceos/register.mjs --remove
```

Or copy `config.json.before-spoken-parts` back over `config.json`.

### What to know before you run it

- The script edits a VoiceOS settings file that also holds your VoiceOS
  sign-in. It reads and writes the file whole and prints nothing from it.
- It skips the screen where VoiceOS says nobody checked this app and asks you
  to trust it. Read `voiceos/src/server.ts` if you want to see what you are
  trusting: it talks only to the Spoken Parts hub on this computer
  (`127.0.0.1:4517`), and starts that hub when you ask for a new part.
- This is not an official install route. It was worked out from the VoiceOS
  0.1.43 app code and checked on Windows: the app appeared, its server
  connected, and Agent Mode called its tools. A later VoiceOS version may
  change the list format; if the app does not appear, remove it as above.
- If VoiceOS gets a real "Install from folder" button, use that with
  `voiceos/integration` and forget this script.

**Another way, not tried:** let VoiceOS's App Studio build and save any small
app (Apps -> Custom -> Create), then run `node voiceos/adopt.mjs`. It puts
Spoken Parts into that app's folder under the id VoiceOS already knows; press
Reload on it afterwards. This goes through VoiceOS's own install, with no
settings edit.

## Three ways to talk to it

1. **Dictation into the command bar.** Click the command bar (or press `/`),
   hold your VoiceOS dictation key and speak. VoiceOS types the words in and
   the app runs them. Dictation is unlimited on the free plan, so this is the
   path for the demo. On Windows this is the only way dictation reaches the app:
   VoiceOS 0.1.43 sends no app id there, so the dictation hook never fires.
2. **Agent Mode, answered by the hook.** Say a CAD sentence to VoiceOS Agent
   Mode. The transcript hook parses it with no model, runs it in the open tab
   and answers in the notch before the agent starts. It takes a sentence only
   when the Spoken Parts tab has focus, or is on screen with a browser in
   front. Bare generic words ("undo", "top", "never mind", "how big is it", "one more", "next part")
   need the tab focused, because they could be meant for something else.
3. **Agent Mode through tools and fast intents.** Anything the hook leaves
   (a vague request, an export with a destination such as "send it to the build
   channel") goes to the VoiceOS agent, which calls the Spoken Parts tools, or
   to a fast intent. Only "start a plate ..." or "open Spoken Parts" may start
   the app; any other tool call while the app is closed answers "Spoken Parts
   is not open" and opens nothing.

**Hands-free mode.** VoiceOS hands-free mode sends one long recording as one
text, so the app sees only one pointer position for it. Say one pointed command
per pause ("hole here, M4", pause, move, "hole here, M4"), never two "here"s in
one breath.

## The 75-second demo

Before you start:

- `npm start`; the tab is open, focused and the only Spoken Parts tab.
- VoiceOS: Spoken Parts installed and reloaded after the last build, **Fast
  commands** on, Slack connected in Agent Mode.
- Chrome allows downloads for `127.0.0.1:4517` (the first export asks).
- Run `node voiceos/verify.mjs` once against the running app (it replaces the
  part; reload checkpoint 1 afterwards).

| # | Mouse | Say (Dictation into the command bar, unless noted) |
| --- | --- | --- |
| 0 | | "Start the clock." |
| 1 | | "Start a plate, 96 by 64, 3 thick." |
| 2 | point near the lower left corner | "Hole here, M4." |
| 3 | | "Pattern it 2 by 2, 48 by 32." |
| 4 | | "Fillet the corners, 4." |
| 5 | | "Slot in the centre, 20 by 6." |
| 6 | | "Chamfer the top edges, half a mil." |
| 7 | | "How much does it weigh in aluminium?" |
| 8 | | "What is the smallest wall?" |
| 9 | | Agent Mode: "Export the STL and send it to the build channel." Confirm the card. |
| 10 | | "Stop the clock." |

**Fallback keys.** If a step goes wrong, press **Ctrl+Alt+N** to load the part
as it stands after step N (1 to 6), then carry on with the next line. "Undo"
also works. The clock is also on **Ctrl+Alt+T** and clickable in the top bar.

**If the send fails on stage:** the files are already saved (the card and the
toast name the folder). Say "the STL is in Documents, Spoken Parts" and move on.

## "Why VoiceOS and not a mic button?"

A mic button only hears you while its page has focus, and it needs a model to
understand anything. VoiceOS hears you everywhere, types into any field, and
gives the app the sentence before any model runs, so "fillet these, 2 mil" is
done in a few milliseconds by a parser, with your hand still on the mouse. And
when you say "send it to the build channel", the same voice reaches Slack, Drive
and Gmail through VoiceOS, which a web page never could.

## What you can say

- **Make:** "start a plate 96 by 64, 3 thick", "make me an L-bracket with four M4 holes", "new disc 60 across, 4 thick", "a small plate", "a big disc"
- **Parts shelf:** a new part never throws the old one away; it goes on the shelf. "list the parts", "open part 1", "next part", "previous part", "delete part 2"
- **Again:** "another one here", "one more", "same again" (the last hole, slot, pocket or kit step, where you point)
- **Push and pull:** "extrude this 20", "pull this up 5", "cut this 2 deep"
- **Holes:** "hole here, M4", "put a 5 mil hole here", "M3 holes in the corners", "tapped M3 hole in the centre", "counterbored M5 hole here"
- **Slots and pockets:** "slot here 20 by 5", "slot in the centre, 20 by 6", "cut a window 40 by 20 here"
- **Patterns:** "pattern that 4 by 3 at 8", "pattern it 2 by 2, 48 by 32", "pattern that hole 6 times around the centre"
- **Edges:** "fillet these, 2 mil", "fillet the corners 4", "chamfer the top edges, half a mil", "chamfer all the edges 1"
- **Kits and motors:** "add the kit hole pattern to this face", "use the goBILDA kit", "NEMA 17 mount in the centre"
- **Change:** "make it 10 longer", "change the thickness to 5", "make that hole M5", "make this hole M5", "move this hole 5 left", "delete this", "get rid of that"
- **Change, no number:** "make it thicker", "make it a bit longer", "make that hole bigger"; the app picks a sensible step and says the new size
- **Where:** "hole on the top", "slot in the centre", "M3 holes in the corners"
- **History:** "undo", "undo that twice", "redo", "go back to before the fillet", "start over"
- **View:** "top view", "iso view", "flip it over", "zoom to fit", "x-ray", "wireframe", "section through the middle", "spin it"
- **Ask:** "how much does it weigh in aluminium", "how big is it", "will it fit on a 220 by 220 bed", "what is the smallest wall"
- **Export:** "export the STL", "export the STL and the DXF", Agent Mode: "export the STEP and send it to the build channel"
- **Clock:** "start the clock", "stop the clock", "reset the clock"

"This" means what is under the cursor; "these" means your selection. All sizes
are millimetres ("mil" and "mm" both work).

## What an agent can do beyond speech

Three tools are for agents (Claude, VoiceOS's agent) more than for spoken
sentences:

- **`get_part_state`**: the part in numbers. Every step with its values
  (sizes, positions, script params), every face (id, side or normal, centre,
  size, area, the step that made it) and edge (id, type, midpoint, length,
  groups such as `outline`, `vertical`, `holes`), and what the mouse is on.
  The ids are indices into the part as it is now and change after every
  change.
- **Aiming by id**: `extrude_face`, `add_hole`, `add_cutout`, `add_kit_holes`
  and `run_script` take `face_id`, and `round_edges` takes `edge_ids`, from
  that summary, in place of the mouse.
- **`run_script`**: a step written in JavaScript with
  [replicad](https://replicad.xyz) (the same OpenCascade kernel as every other
  step). The code is a function body with every replicad export in scope,
  plus `base` (the part so far), `params` (its numbers) and `at` (an optional
  spot), and returns a solid. The step keeps its code and reruns on every
  rebuild; its params change with `edit_feature` (`script_param`). It runs in
  the kernel's worker under the kernel's 20 s limit, with network, worker and
  storage names blocked; that is not a hard sandbox, so only run code from an
  agent you trust.
- **`look`**: a JPEG of the view (or a standard view), returned as an MCP
  image, so the agent can check what it built.

The MCP server also sends instructions every client gets once on connecting
(`SERVER_INSTRUCTIONS` in `src/core/tools.ts`): units, pointing, coordinates,
which tool to pick, when to use a script and when to look, and what to do
after a failure.

## AI for free wording (optional)

The parser runs first and stays instant. A sentence typed or dictated into the
command bar that it cannot read ("round off the sharp bits a little", "在中间打一个M4的孔")
goes to a language model, which answers by calling the same tools the VoiceOS
agent uses (`src/core/tools.ts`). Those calls become ordinary commands, shown
with an **AI** chip. The VoiceOS hook never uses it, so sentences meant for
other apps are still left alone.

Any OpenAI-compatible endpoint works, through one client (`server/ai.mjs`).
Open **Settings -> AI for free wording -> Set up** and pick a provider:
OpenAI, Google Gemini, Anthropic Claude, OpenRouter, Groq, DeepSeek, Mistral,
xAI, Together, Qwen, Moonshot, Zhipu, SiliconFlow, Ollama and LM Studio are
filled in (`src/core/ai-presets.json`), or choose **Custom endpoint** for your
own server. Paste a key, press **Load models**, pick one and press **Test**.
For a model that cannot call tools, set **Tool calling** to **JSON prompt**.

The hub keeps the settings and the key in `~/.spoken-parts/ai.json`; the page
never sees the key. A preset also reads its provider's usual variable
(`OPENAI_API_KEY`, `GEMINI_API_KEY`, ...). Environment variables override the
file: `SPOKEN_PARTS_AI_PRESET`, `SPOKEN_PARTS_AI_BASE_URL`,
`SPOKEN_PARTS_AI_MODEL`, `SPOKEN_PARTS_AI_KEY`, and `SPOKEN_PARTS_AI=off`
turns it off. With nothing set up, the app behaves exactly as before.

## If it mishears you

Speech-to-text gets words wrong: "start a plate" comes out as "startup plate",
"hole" as "whole", "M4" as "and four", "chamfer" as "chamber". When you are
clearly talking to the app, it forgives that: typing or dictating into its
command bar, or speaking in Agent Mode while the Spoken Parts tab has focus.
Then a misheard, dropped, merged or extra word does not break the sentence,
and the answer starts with what it understood (I heard "start a plate, 96
by 64, 3 thick"), so you can see what ran. If that is not what you meant,
say "undo".

While the tab is only on screen and something else has focus, it stays
strict, because the words may be meant for that other app. Click the tab
first. VoiceOS is also given the words that get misheard most (fillet,
chamfer, M4, start a plate, extrude, counterbore, goBILDA, L-bracket, NEMA 17,
Spoken Parts) as recognition hints.

## Tests

The two ends of the chain are tested end to end: what goes in (a sentence, the
mouse) and what comes out (the part, the reply, the exported files). The
hardware linter also has unit tests against the real kernel in Node.

```
npm run build                        # first: the e2e runs the built dist/ and voiceos/integration
npm run test:unit                    # vitest: the linter (tests/linter.test.ts) and the design checks, real OpenCascade
npm run e2e                          # the whole product on port 4631, both demo routes, nothing mocked
node voiceos/verify.mjs --mock-hub   # real MCP to the built server with a stand-in hub (port 4598)
node voiceos/verify.mjs              # the same against the running app (replaces the part)
npx tsc --noEmit                     # types
```

`npm run e2e` drives the real app in headless Chrome through the built VoiceOS
server: it runs the demo once through the transcript hook and once through the
agent's tool calls, and checks the geometry, the replies and the files on disk.
Screenshots and exports land in `tests/out/e2e/`.

## Checking how well VoiceOS's model understands you

The VoiceOS server keeps a command log at `.spoken-parts/voiceos-turns.jsonl`
in your user folder. For each Agent Mode sentence Spoken Parts took part in, it
records what was said, every tool call VoiceOS made for it (a fast intent or
the agent) with the arguments exactly as the model sent them, and whether
those match what the app's own parser makes of the same sentence. Sentences
meant for other apps are never written. Turn it off with **Keep a command
log** in the Spoken Parts settings in VoiceOS.

To test the model rather than the parser, switch **Fast commands** off: then
no sentence is run by the hook, and every one goes through VoiceOS's model.

```
node voiceos/turns.mjs             # every call: said, model, SAME / DIFFERS / PARSER_NO, reply
node voiceos/turns.mjs --last 20
```

Test runs (`verify`, `e2e`) write no log unless
`SPOKEN_PARTS_TURN_LOG` names a file.

## Troubleshooting

- **"Spoken Parts is not open."** Say "open Spoken Parts" or "start a plate 96
  by 64", or run `npm start`.
- **"An older Spoken Parts hub is still running."** Run `npm start`; it stops
  the old hub and starts the current one.
- **Commands from VoiceOS do nothing, typed ones work.** Rebuild with
  `npm run build`, press Reload in VoiceOS, and check that the tab has focus.
  With the tab only on screen, generic words ("undo", "top") are left alone on
  purpose.
- **The notch says "Working on ...".** The app took longer than the hook may
  wait; the result appears in the tab. A measurement or an export that is late
  is handed to the agent, which shows the card.
- **"Spoken Parts is still working on an earlier command."** A command timed
  out but is still running in the tab. Wait for it, then say the next one. A
  command that timed out is never run later.
- **Exports are not where you looked.** The hub prints the folder at start;
  the card and the toast show the full path.
- **Two tabs.** Close one. The hub never opens a second tab while one is
  connected, and after a restart it waits up to 10 s for the old tab to
  reconnect before opening a new one.

## Not yet verified against real VoiceOS

These were checked against the VoiceOS SDK code, its docs and the installed
app's files, with VoiceOS's own bun, and end to end in a VoiceOS simulator
(since removed), but not inside a running VoiceOS. The simulator copies the
HookBus (payloads, budgets, app filters, fail-open) from the app's code; what
it cannot copy is stood in for, and those stand-ins are the open questions:

- Installed in real VoiceOS 0.1.43 on Windows with `voiceos/register.mjs`: the
  server connects and Agent Mode calls its tools. The hook, the fast commands
  and the cards have not been watched there yet; hook payloads come from
  reading the app's code and log.
- How Windows dictation types into the field. The simulator tried a Ctrl+V
  paste, one injected text event and per-character typing at 8 and 25 ms a
  character: all four run by themselves, once. A slower typist pace than
  that, or a paste the page never sees, is untested.
- The fast-intent selector is a model in VoiceOS; the simulator uses a strict
  template matcher. Which intent the real selector picks for a sentence, and
  whether it picks one at all for words meant for another app, is unknown.
  The server now refuses a generic change ("undo", "top view") that arrives
  as a tool call when the sentence was said with a non-browser app in front
  and the tab not focused, and says why.
- The agent is the Claude Code CLI in the simulator, not VoiceOS's model.
- What VoiceOS tells the model after a declined confirmation card.
- Whether the Spoken Parts tab still reports focus while the VoiceOS overlay is
  up. If it does not, generic words in Agent Mode go to the fast intents and the
  agent instead of the hook (slower, still correct).
- The Slack hand-off: whether the Slack tool attaches a local file from the
  `paths` we return, or only posts the message. Rehearse the send three times.
- Whether the fast-intent selector picks the two-spacing pattern intent for
  "pattern that 2 by 2 at 48 by 32".
- How Chrome on Windows is named in the hook payload ("chrome" or the site's
  domain). Both are handled.
- Background export tools: not added. Exports finish in a few seconds, and a
  background tool returns before the files exist, so the send chain could not
  attach them in the same turn.
