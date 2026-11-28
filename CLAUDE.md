# Spoken Parts: notes for Claude

Voice-first CAD for plates and brackets. See README.md for how it fits together.

## The MCP server is HTTP only

- The MCP server lives in `voiceos/src/mcp.ts`. `npm run build` bundles it to
  `server/mcp.bundle.mjs` (generated, not in git), and the hub (`server/hub.mjs`)
  serves it at `http://127.0.0.1:4517/mcp`: Streamable HTTP, stateless, JSON
  answers, a new `McpServer` per request. A plain `GET /mcp` is a health
  check that answers `{"status":"healthy"}`.
- **Never add a stdio MCP server**, a `StdioServerTransport`, or a second MCP
  process. Every tool, hook and MCP feature goes through the `/mcp` handler.
  Clients (VoiceOS, Claude, Inspector) connect to the URL.
- The user links VoiceOS to the server by hand. Do not add UI that claims
  VoiceOS is connected.

## Adding or changing a tool

1. Declare it in `TOOLS` in `src/core/tools.ts`: name, title, description and
   JSON input schema. The VoiceOS manifest, its preview fixture and the MCP
   server's zod schemas are all generated from this list.
2. Turn its arguments into `Command`s (or raw words) in `planTool` in the same
   file. If it needs a new command, add the type in `src/core/types.ts` and run
   it in the browser session (`src/app/exec.ts`).
3. Do not register tools by hand in `voiceos/src/mcp.ts`: `buildServer` there
   registers every entry of `TOOLS`. Only change `mcp.ts` for behaviour every
   tool shares (hooks, results, the command log).
4. Rules that hold for every tool go in `SERVER_INSTRUCTIONS` in
   `src/core/tools.ts`; what one tool needs goes in its own description
   (a client may never show the server instructions to its model).
5. State that must outlive one request (the hook's turn, the command log) is
   module-level in `mcp.ts`. Nothing may depend on an MCP session.
6. `npm run build`, then `npm run e2e`.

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
  `src/app/exec.ts`) and `mcp.ts` returns it as an MCP image block, never as
  text.

## Tests

Only the two ends are tested: `npm run e2e` (the whole product, nothing
mocked) and `node voiceos/verify.mjs [--mock-hub]` (real MCP over HTTP).
`npx tsc --noEmit` for types. Do not add unit-test suites back.
