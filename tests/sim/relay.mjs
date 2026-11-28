// The agent half of the VoiceOS stand-in. The Claude Code CLI launches this as
// its only MCP server. It launches the real integration server the way VoiceOS
// does (VoiceOS's bun, "server.ts", cwd voiceos/integration, preferences as env
// vars) and stands between the model and it the way VoiceOS does:
//   - the reserved hook tools are not shown to the model;
//   - a tool with a manifest confirmation is held until the card is answered
//     (SIM_CONFIRM=approve|decline; the bound arguments are logged);
//   - the glance card is lifted out of the result before the model reads it.
// Every call is appended to SIM_RELAY_LOG as one JSON line.

import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { validateGlance } from "../../voiceos/validate.mjs";
import { BUN, FOLDER, PORT, serverEnv } from "./lib.mjs";
import { boundArgs } from "./voiceos.mjs";

const LOG = process.env.SIM_RELAY_LOG;
const CONFIRM = process.env.SIM_CONFIRM === "decline" ? "decline" : "approve";
const prefs = JSON.parse(process.env.SIM_PREFS || "{}");
const port = Number(process.env.SIM_HUB_PORT) || PORT;
const manifest = JSON.parse(readFileSync(join(FOLDER, "voiceos.integration.json"), "utf8"));
const record = (entry) => {
  if (LOG) appendFileSync(LOG, `${JSON.stringify({ at: Date.now(), ...entry })}\n`);
};

const transport = new StdioClientTransport({ command: BUN, args: ["server.ts"], cwd: FOLDER, env: serverEnv(prefs, port), stderr: "ignore" });
const client = new Client({ name: "voiceos-sim-relay", version: "1.0.0" });
await client.connect(transport);
const { tools } = await client.listTools();
const visible = tools.filter((t) => !t.name.startsWith("voiceos_hook_"));

const server = new Server({ name: "spoken-parts", version: "1.0.0" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: visible }));
server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const name = req.params.name;
  const args = req.params.arguments ?? {};
  const def = manifest.tools.find((t) => t.name === name);
  if (!def || name.startsWith("voiceos_hook_")) return { isError: true, content: [{ type: "text", text: `Unknown tool ${name}.` }] };
  if (def.confirmation) {
    record({ kind: "confirm", tool: name, args, card: boundArgs(def.confirmation, args), decision: CONFIRM });
    if (CONFIRM === "decline") return { isError: true, content: [{ type: "text", text: "The user cancelled this in the confirmation card, so it did not run." }] };
  }
  const t0 = performance.now();
  const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 60000 });
  const ms = performance.now() - t0;
  const text = result.content?.find((c) => c.type === "text")?.text ?? "";
  let modelText = text;
  let blocks = null;
  try {
    const json = JSON.parse(text);
    if (json && typeof json === "object" && json._voiceos_glance) {
      blocks = json._voiceos_glance.blocks;
      delete json._voiceos_glance;
      modelText = JSON.stringify(json);
    }
  } catch {
    // Plain text results go through as they are.
  }
  const glance = blocks ? validateGlance(blocks) : null;
  record({ kind: "call", tool: name, args, ms, isError: !!result.isError, text: modelText.slice(0, 1500), glanceOk: glance ? glance.ok : null });
  return { ...result, content: [{ type: "text", text: modelText }] };
});

process.stdin.on("close", () => {
  void client.close().finally(() => process.exit(0));
});
await server.connect(new StdioServerTransport());
