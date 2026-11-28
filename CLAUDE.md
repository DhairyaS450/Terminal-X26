# Spoken Parts: notes for Claude

Voice-first CAD for plates and brackets. See README.md for how it fits together.

## The MCP server is stdio, started by VoiceOS

- The MCP server lives in `voiceos/src/server.ts`. `npm run build` bundles it
  to `voiceos/integration/server.ts`, and VoiceOS starts it with its own bun
  (`bun server.ts`, manifest runtime `local-mcp`) and talks to it over stdio.
  It holds no CAD state: it sends commands to the hub (`server/hub.mjs`,
  `http://127.0.0.1:4517/api/*`), which relays them to the browser tab.
- `node voiceos/register.mjs` installs or refreshes the build in VoiceOS.
- Keep this architecture. Do not move the MCP server into the hub or onto an
  HTTP `/mcp` endpoint, and do not add a second MCP server.
- stdout is the MCP channel: log to stderr only.

## Adding or changing a tool

1. Declare it in `TOOLS` in `src/core/tools.ts`: name, title, description and
   JSON input schema. The VoiceOS manifest, its preview fixture and the MCP
   server's zod schemas are all generated from this list. The description must
   say what the tool does, then "Use when ..." with phrasings people say.
2. Turn its arguments into `Command`s (or raw words) in `planTool` in the same
   file. If it needs a new command, add the type in `src/core/types.ts` and run
   it in the browser session (`src/core/session.ts`, `src/app/exec.ts`).
3. Do not register tools by hand in `voiceos/src/server.ts`: it registers every
   entry of `TOOLS`. Only change `server.ts` for behaviour every tool shares
   (hooks, results, the command log).
4. Rules that hold for every tool go in `SERVER_INSTRUCTIONS` in
   `src/core/tools.ts`; what one tool needs goes in its own description
   (a client may never show the server instructions to its model).
5. Add sample arguments for it to `PREVIEW` in `src/core/tools.ts`.
6. `npm run build`, then `node voiceos/verify.mjs --mock-hub` and `npm run e2e`.

## Agent tools: scene, aiming, scripts, look

- `get_part_state` runs the `scene` command: steps with values, faces and
  edges with ids (`Session.scene` in `src/core/session.ts`). Tools take
  `face_id` / `edge_ids` from it as `aim` on the command; `Session.aimed` turns
  them into a pointer. Ids are only valid until the part changes.
- `run_script` adds a `script` feature (`ScriptFeature`): replicad code run by
  `runScript` in `src/kernel/core.ts`. Keep it a feature like any other (it
  reruns on rebuild, is undoable, its params edit through `edit_feature`).
  Do not run script code anywhere but the kernel worker.
- `look` runs the `look` command; the tab renders a JPEG (`lookPicture` in
  `src/app/exec.ts`) and `server.ts` returns it as an MCP image block, never
  as text.

## Tests

Only the two ends are tested: `npm run e2e` (the whole product, nothing
mocked) and `node voiceos/verify.mjs [--mock-hub]` (real MCP over stdio to the
built server). `npx tsc --noEmit` for types. Do not add unit-test suites back.
