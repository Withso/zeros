// A command MCP server for the gateway route tests. Modes (first argument):
// none = normal; "flood" = writes more than the message bound without a newline;
// "crash" = exits at once with code 1. Its tool reports pid, cwd and what it can see.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema, ListResourcesRequestSchema, ReadResourceRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const mode = process.argv[2];
// "crash" prints why on stderr, with its secret variable, before it exits.
if (mode === "crash") process.stderr.write(`npm ERR! auth ${process.env.MCP_TEST_VALUE} rejected\n`, () => process.exit(1));
else if (mode === "flood") { process.stdout.write("x".repeat(5 * 1024 * 1024)); setInterval(() => {}, 1000); }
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
  process.stderr.write("notes ready\n");
  await server.connect(new StdioServerTransport());
}
