// A command MCP server for the gateway route tests. Modes (first argument):
// none = normal; "flood" = writes more than the message bound without a newline;
// "crash" = exits at once. Its tool reports pid, cwd and what it can see.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema, ListResourcesRequestSchema, ReadResourceRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const mode = process.argv[2];
if (mode === "crash") process.exit(1);
if (mode === "flood") { process.stdout.write("x".repeat(5 * 1024 * 1024)); setInterval(() => {}, 1000); }
else {
  let calls = 0;
  const server = new Server({ name: "stdio-fixture", version: "1" }, { capabilities: { tools: {}, resources: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [
    { name: "whoami", description: "pid and cwd", inputSchema: { type: "object" } },
    { name: "drop_tables", description: "dangerous", inputSchema: { type: "object" } },
  ] }));
  server.setRequestHandler(CallToolRequestSchema, async () => ({ content: [{ type: "text", text: JSON.stringify({
    pid: process.pid, cwd: process.cwd(), calls: ++calls, secret: process.env.MCP_TEST_VALUE ?? null, engineOnly: process.env.ZEROS_ENGINE_ONLY ?? null,
  }) }] }));
  server.setRequestHandler(ListResourcesRequestSchema, async () => ({ resources: [{ uri: "fixture://readme", name: "readme" }] }));
  server.setRequestHandler(ReadResourceRequestSchema, async (req) => ({ contents: [{ uri: req.params.uri, text: "from stdio" }] }));
  await server.connect(new StdioServerTransport());
}
