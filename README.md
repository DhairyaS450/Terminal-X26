# Spoken Parts

Voice-first CAD for plates and brackets, driven by VoiceOS.

The mouse says **where**, the voice says **what** and **how much**. Hover a face
and say "extrude this 20". Click a few edges and say "fillet these, 2 mil".
Point and say "hole here, M4". Every step stays a parameter you can change
later ("make that hole M5", "make it 10 longer"), and one word undoes it.

## How it fits together

```
VoiceOS (or any MCP client) --HTTP POST /mcp--> server/hub.mjs --WebSocket--> browser tab
```

- **The browser tab** owns everything: the 3D scene, what is under the cursor,
  the feature list and the geometry kernel (OpenCascade through replicad, in a
  worker). Every route ends in the same place: typed text, dictation pasted
  into the command bar, agent tools, fast intents and hooks all become the same
  `Command` objects, run by one `Session` through `handleExec`
  (`src/app/exec.ts`).
- **The hub** (`server/hub.mjs`) is a small local relay on
  `http://127.0.0.1:4517`. It serves the built app, keeps a WebSocket to each
  open tab, serves the MCP server at `/mcp`, and has its own HTTP API
  (`/api/status`, `/api/exec`, `/api/mark`, `/api/files`, `/api/open`,
  `/api/quit`) that the MCP server calls. Exports
  are saved to the `Spoken Parts` folder in your Documents (the one Explorer
  shows, OneDrive included); the hub prints the folder when it starts.
- **The MCP server** (`voiceos/src/mcp.ts`, bundled to
  `server/mcp.bundle.mjs`) runs inside the hub and answers at
  `http://127.0.0.1:4517/mcp` (Streamable HTTP, stateless, JSON answers). It
  holds no CAD state. It answers tool calls, fast intents and the transcript
  hook by sending commands to the tab through the hub. There is no stdio
  server and no process for a client to start.
- **The parser** (`src/core/parser.ts`) turns speech into commands with no
  model in the loop. The hook uses it, so a sentence runs the moment you stop
  talking.

## Run it

```
npm install
npm run build
npm start
```

`npm run build` builds the web app into `dist/`, the MCP server into
`server/mcp.bundle.mjs` and the VoiceOS manifest into `voiceos/integration/`.
`npm start` starts the hub, serves the MCP server at
`http://127.0.0.1:4517/mcp` and opens the app in your browser. If an older hub
from a previous build is still running, `npm start` replaces it (a rebuilt MCP
server counts as a new build). If the app is already open, it does not open a
second tab.

## Connect an MCP client

Keep `npm start` running and the tab open, then point the client at
`http://127.0.0.1:4517/mcp`:

- **VoiceOS**: link it yourself, either **Install from folder** with
  `voiceos/integration` (its manifest's runtime is `remote-mcp` at that URL,
  with the hooks, fast intents and speech terms) or by adding the URL as an MCP
  server.
- **Claude Code**: `claude mcp add --transport http spoken-parts http://127.0.0.1:4517/mcp`
- **MCP Inspector**: `npx @modelcontextprotocol/inspector`, transport
  Streamable HTTP, the same URL.

To check that the MCP server is up, open `http://127.0.0.1:4517/mcp` in a
browser (or `localhost:5273/mcp` under `npm run dev`): it answers
`{"status":"healthy", ...}`, or `unhealthy` with what to run.

Preferences go on the URL: `?FAST_COMMANDS=false` sends every sentence
through the agent instead of the hook, and `?SPOKEN_PARTS_TURN_LOG=off` stops
the command log. The hub's environment variables of the same names set the
defaults. `/mcp` takes MCP calls as POST, from this computer; a web page may call
it only from the hub's own origin.

After every rebuild, run `npm start` again, then reload Spoken Parts in
VoiceOS. `node voiceos/verify.mjs --mock-hub` fails when the MCP server is
older than its sources, and the hub log shows its build in the `mcp ready:`
line.

### Linking VoiceOS

VoiceOS 0.1.43 has no "Install from folder" button. Its docs describe one,
and the text is in the app, but nothing on screen opens it. VoiceOS also never
looks into its app folder by itself: it starts only what its own list of
installed apps names. So the install is one script that copies the manifest
(`voiceos/integration`: tools, fast commands, hooks, speech hints, and the
`/mcp` URL as its runtime) into VoiceOS's app folder and adds it to that list,
the same entry VoiceOS writes when it installs a local folder.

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

5. Start the app: the hub serves the MCP server at `/mcp`, so VoiceOS has
   something to talk to:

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

VoiceOS can stay open for this: the script only refreshes the copied manifest.
Then run `npm start` again (it replaces the older hub, which serves the older
MCP server) and press **Reload** on Spoken Parts in VoiceOS.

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
  to trust it. Read `voiceos/src/mcp.ts` if you want to see what you are
  trusting: it runs inside the Spoken Parts hub on this computer
  (`127.0.0.1:4517/mcp`) and talks only to the browser tab.
- This is not an official install route. It was worked out from the VoiceOS
  0.1.43 app code and checked on Windows with the earlier stdio server: the
  app appeared, its server connected, and Agent Mode called its tools. The
  manifest now declares `remote-mcp` at the hub's `/mcp` instead, and that
  has not been tried in VoiceOS yet. A later VoiceOS version may change the
  list format; if the app does not appear, remove it as above.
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
   front. Bare generic words ("undo", "top", "never mind", "how big is it")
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

- **Make:** "start a plate 96 by 64, 3 thick", "make me an L-bracket with four M4 holes", "new disc 60 across, 4 thick"
- **Push and pull:** "extrude this 20", "pull this up 5", "cut this 2 deep"
- **Holes:** "hole here, M4", "put a 5 mil hole here", "M3 holes in the corners", "tapped M3 hole in the centre", "counterbored M5 hole here"
- **Slots and pockets:** "slot here 20 by 5", "slot in the centre, 20 by 6", "cut a window 40 by 20 here"
- **Patterns:** "pattern that 4 by 3 at 8", "pattern it 2 by 2, 48 by 32", "pattern that hole 6 times around the centre"
- **Edges:** "fillet these, 2 mil", "fillet the corners 4", "chamfer the top edges, half a mil", "chamfer all the edges 1"
- **Kits and motors:** "add the kit hole pattern to this face", "use the goBILDA kit", "NEMA 17 mount in the centre"
- **Change:** "make it 10 longer", "change the thickness to 5", "make that hole M5", "make this hole M5", "move this hole 5 left", "delete this"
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
  storage names blocked; that is not a hard sandbox, so only run code from
  an agent you trust.
- **`look`**: a JPEG of the view (or a standard view), returned as an MCP
  image, so the agent can check what it built.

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

## Tests

Only the two ends of the chain are tested: what goes in (a sentence, the
mouse) and what comes out (the part, the reply, the exported files).

```
npm run build                        # first: the e2e runs the built dist/ and voiceos/integration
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

The MCP server keeps a command log at `.spoken-parts/voiceos-turns.jsonl`
in your user folder. For each Agent Mode sentence Spoken Parts took part in, it
records what was said, every tool call VoiceOS made for it (a fast intent or
the agent) with the arguments exactly as the model sent them, and whether
those match what the app's own parser makes of the same sentence. Sentences
meant for other apps are never written. Turn it off with
`?SPOKEN_PARTS_TURN_LOG=off` on the MCP URL, or `SPOKEN_PARTS_TURN_LOG=off`
in the hub's environment (a file path there moves it).

To test the model rather than the parser, switch Fast commands off
(`?FAST_COMMANDS=false` on the URL VoiceOS uses): then
no sentence is run by the hook, and every one goes through VoiceOS's model.

```
node voiceos/turns.mjs             # every call: said, model, SAME / DIFFERS / PARSER_NO, reply
node voiceos/turns.mjs --last 20
```

Test runs (`verify`, `e2e`) write no log.

## Troubleshooting

- **"Spoken Parts is not open."** Say "open Spoken Parts" or "start a plate 96
  by 64", or run `npm start`.
- **"An older Spoken Parts hub is still running."** Run `npm start`; it stops
  the old hub and starts the current one.
- **Commands from VoiceOS do nothing, typed ones work.** Check that `npm start`
  is running (the hub log shows `MCP server at .../mcp`), that VoiceOS points
  at `http://127.0.0.1:4517/mcp`, and that the tab has focus. After a rebuild,
  run `npm start` again and reload Spoken Parts in VoiceOS.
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
