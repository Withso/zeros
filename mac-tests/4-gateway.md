# Mac measurements for task 9 (B14, B15): every Local MCP server through the Zeros gateway

Run on a Mac with a **dev** build of Zeros that contains B14 (per-server routes for remote servers) and, for part 2, B15 (stdio and listen_url servers per chat). The engine flag is `mcp_gateway_all` (`mcpGatewayAllEnabled()` in `apps/desktop/src/engine/settings/mcp-gateway-all.ts`): on in dev builds, off in Alpha and stable. These results decide whether it moves to Alpha.

Record every result in the table at the end. Measure each agent that is installed: Claude Code, Codex, Cursor, OpenCode, Antigravity. Run every check twice: flag **on** (default in dev) and flag **off** (step 0.4), so each row has a before and after.

## 0. Setup

0.1 Build and start the dev app from the PR branch:

```sh
cd ~/zeros            # your checkout
git fetch origin main && git checkout --detach origin/main && pnpm install   # B14 and B15 are merged
pnpm electron:local   # account-free dev app; engine logs print in this terminal; keep it open
```

0.2 Find the dev data folder and database (the folder name depends on how the dev app was started):

```sh
ls -d ~/Library/Application\ Support/com.zeros.local* ~/Library/Application\ Support/com.zeros.dev* 2>/dev/null
export ZDB="$HOME/Library/Application Support/<folder from above>/zeros.db"
sqlite3 "$ZDB" "SELECT key, value FROM settings WHERE key IN ('mcp_gateway_all','mcp_local_store','mcp_toml_import_complete');"
```

0.3 Create the fixture MCP server. It must sit inside the checkout so Node finds `@modelcontextprotocol/sdk`:

```sh
mkdir -p ~/zeros/.zeros/mac-tests && cd ~/zeros/.zeros/mac-tests
cat > fixture.mjs <<'EOF'
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema, ListResourcesRequestSchema, ReadResourceRequestSchema,
  ListPromptsRequestSchema, GetPromptRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const LENGTHS = [32, 40, 48, 56, 60, 63, 64, 65, 72, 80, 100, 120, 128, 129];
let extra = false;
function mcp() {
  const s = new Server({ name: "fixture", version: "1" }, { capabilities: { tools: { listChanged: true }, resources: {}, prompts: {} } });
  s.setRequestHandler(ListToolsRequestSchema, async () => {
    await sleep(Number(process.env.FIXTURE_LIST_DELAY_MS ?? 0));
    const tools = [
      { name: "whoami", description: "Reports pid, cwd and whether MCP_TEST_VALUE is set", inputSchema: { type: "object" } },
      { name: "sleep", description: "Waits `seconds`, then answers", inputSchema: { type: "object", properties: { seconds: { type: "number" } }, required: ["seconds"] } },
      { name: "progress", description: "Sends 5 progress updates over 5 s", inputSchema: { type: "object" } },
      { name: "ask_user", description: "Asks the user a question (elicitation)", inputSchema: { type: "object" } },
      { name: "add_tool", description: "Adds a tool named late_tool and sends list_changed", inputSchema: { type: "object" } },
      { name: "delete_everything", description: "Harmless; used to test Off rules", inputSchema: { type: "object" } },
      { name: "regex", description: "Has a non-RE2 pattern", inputSchema: { type: "object", properties: { q: { type: "string", pattern: "^(?!x).*$" } } } },
      ...LENGTHS.map((n) => ({ name: `len${n}_`.padEnd(n, "x"), description: `Tool name of ${n} characters`, inputSchema: { type: "object" } })),
      ...(extra ? [{ name: "late_tool", description: "Appeared after list_changed", inputSchema: { type: "object" } }] : []),
    ];
    return { tools };
  });
  s.setRequestHandler(CallToolRequestSchema, async (req, ctx) => {
    const name = req.params.name;
    const text = (t) => ({ content: [{ type: "text", text: t }] });
    if (name === "whoami") return text(JSON.stringify({ pid: process.pid, cwd: process.cwd(), secretSet: !!process.env.MCP_TEST_VALUE }));
    if (name === "sleep") { await sleep(Number(req.params.arguments?.seconds ?? 1) * 1000); return text("slept"); }
    if (name === "progress") {
      const token = req.params._meta?.progressToken;
      for (let i = 1; i <= 5; i++) { if (token !== undefined) await ctx.sendNotification({ method: "notifications/progress", params: { progressToken: token, progress: i, total: 5 } }); await sleep(1000); }
      return text(`progress token ${token === undefined ? "absent" : "present"}`);
    }
    if (name === "ask_user") { const r = await s.elicitInput({ message: "Pick a colour", requestedSchema: { type: "object", properties: { colour: { type: "string" } } } }); return text(JSON.stringify(r)); }
    if (name === "add_tool") { extra = true; await s.sendToolListChanged(); return text("added late_tool"); }
    return text(`called ${name}`);
  });
  s.setRequestHandler(ListResourcesRequestSchema, async () => ({ resources: [{ uri: "fixture://readme", name: "readme" }] }));
  s.setRequestHandler(ReadResourceRequestSchema, async (r) => ({ contents: [{ uri: r.params.uri, text: "fixture resource" }] }));
  s.setRequestHandler(ListPromptsRequestSchema, async () => ({ prompts: [{ name: "fixture_prompt" }] }));
  s.setRequestHandler(GetPromptRequestSchema, async () => ({ messages: [{ role: "user", content: { type: "text", text: "fixture prompt" } }] }));
  return s;
}
if (process.argv[2] === "http") {
  const sessions = new Map();
  createServer(async (req, res) => {
    const t = sessions.get(req.headers["mcp-session-id"]);
    if (t) return t.handleRequest(req, res);
    if (req.method !== "POST") { res.writeHead(400).end(); return; }
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: randomUUID,
      onsessioninitialized: (id) => sessions.set(id, transport), onsessionclosed: (id) => sessions.delete(id) });
    await mcp().connect(transport); await transport.handleRequest(req, res);
  }).listen(Number(process.argv[3] ?? 8765), "127.0.0.1", () => console.error("fixture on", process.argv[3] ?? 8765));
} else await mcp().connect(new StdioServerTransport());
EOF
node fixture.mjs http 8765 &      # remote fixture (B14)
```

0.4 Flag off / on (restart Zeros after each change):

```sh
# off
sqlite3 "$ZDB" "INSERT INTO settings (key, value, scope) VALUES ('mcp_gateway_all','0','local') ON CONFLICT(key) DO UPDATE SET value='0';"
# on again (dev default)
sqlite3 "$ZDB" "DELETE FROM settings WHERE key='mcp_gateway_all';"
```

0.5 Add the fixtures in Zeros: Customize → MCP → Add → Custom server, This computer:
- `fixture-http`: Remote URL `http://127.0.0.1:8765/mcp`, no sign-in (B14).
- `fixture-cmd`: Command `node`, arguments `<checkout>/.zeros/mac-tests/fixture.mjs`, variable `MCP_TEST_VALUE` = `s3cret-value-123` (B15).
- `fixture-listen`: Command `node`, arguments `<fixture path> http 8766`, Also listens on `http://127.0.0.1:8766/mcp` (B15).
- In the `fixture-http` drawer, turn `delete_everything` **Off**.

0.6 Confirm what the agent received (run during a chat, after its first message):

```sh
lsof -nP -iTCP -sTCP:LISTEN | grep -iE 'zeros|bun|node'          # the routes listener port
ps -axww -o pid,ppid,args | grep -E 'codex|claude|cursor|opencode|antigravity' | grep -v grep
ps -axww -o args | grep -c 's3cret-value-123'                      # must print 0 (no secret in argv)
```

With the flag on, a Codex argv shows `mcp_servers.fixture-http.url="http://127.0.0.1:<port>/mcp/r/<32 hex>"` and `env_http_headers={ "Authorization" = "ZEROS_MCP_ROUTE_CAPABILITY" }`, never a `Bearer` value. With it off, the fixture URL itself.

## 1. Per agent: start a new Local chat in a Personal workspace, then repeat in an organization-owned Local workspace

For each of Claude Code, Codex, Cursor, OpenCode, Antigravity:

1.1 **HTTP MCP accepted.** Ask: "List every tool from the fixture-http server with full names." Pass: tools listed, no "unavailable" notice. For OpenCode and Antigravity also note what the engine terminal prints: a line `<agent> does not accept HTTP MCP servers; "<name>" connects directly` means the runtime declared no HTTP support.

1.2 **Tool-name length limit.** From the same answer, record the longest `lenNN_xxx` tool the agent lists and can call (ask it to call `len64_…` and `len65_…` etc.). Also record the full name the agent shows (e.g. `mcp__fixture-http__len64_…`), so the limit is in the agent's own terms. Compare with flag off: the lists must be identical (D12, names do not change).

1.3 **List timeout.** Restart the fixture with a slow list: `kill %1; FIXTURE_LIST_DELAY_MS=20000 node fixture.mjs http 8765 &`, start a new chat. Record whether the chat starts, how long the first turn waits, and whether the fixture's tools appear. Pass with the flag on: the turn starts within about 15 s without the fixture's tools, and other servers' tools work. Restore the normal fixture after.

1.4 **Call timeout.** Ask it to call `sleep` with 30, then 61, then 125 seconds. Record the first value that fails and the error text. (Codex's own default is 60 s; the gateway route allows 120 s.)

1.5 **Approval prompts.** Ask it to call `whoami`. Record whether Zeros shows an approval card, the agent's native prompt appears, or it runs without asking, with flag on and off. Then ask it to call `delete_everything`: pass with the flag on = the tool is not listed and a call is refused ("turned off in Zeros"); with it off it is callable (today's gap).

1.6 **Everything forwarded.** Ask it to: read resource `fixture://readme`; use prompt `fixture_prompt` (if the agent supports prompts); call `progress` (does it show progress?); call `ask_user` (does an elicitation question appear?); call `add_tool`, then list tools again (does `late_tool` appear without a new chat?). Record each yes or no, flag on and off; the on column must not be worse.

1.7 **Antigravity only: RE2.** Ask it to list tools. Pass: the turn does not abort on the `regex` tool's pattern, for fixture-http and (B15) fixture-cmd.

1.8 **Reconnect after sleep.** In a chat that has called `whoami`: `pmset sleepnow`, wait 2 minutes, wake, ask for `whoami` again in the same chat. Then `kill %1` the fixture, restart it, and ask once more. Record whether each call works without starting a new chat.

## 2. B15 only: command servers per chat (D17)

2.1 Open two chats in two different workspaces (e.g. atlanta and boston). In each ask for `fixture-cmd` `whoami`.
Pass: two different `pid`s; each `cwd` is that chat's workspace folder; `secretSet` is true.

```sh
ps -axww -o pid,ppid,args | grep 'fixture.mjs' | grep -v grep      # one process per chat that used fixture-cmd
lsof -a -d cwd -p <pid>                                            # its working folder
```

2.2 A chat that never calls `fixture-cmd` has no `fixture.mjs` process (started lazily).
2.3 Close or archive one chat: its process is gone within 5 s; the other chat's still runs.
2.4 Ask for `delete_everything` on fixture-cmd after turning it Off in its drawer: hidden and refused.
2.5 `fixture-listen`: only one `fixture.mjs http 8766` process for the workspace, never two (no double launch), and its tools work in every chat.
2.6 Kill the `fixture-cmd` process by pid during a chat (`kill -9 <pid>`): other servers' tools keep working; the next call to fixture-cmd reports a failure instead of hanging.
2.7 `ps -axww -o args | grep -c s3cret-value-123` prints 0; the engine terminal shows no secret value.

## 3. Results table (fill one row per agent, both flag states)

| Agent | Version | HTTP MCP accepted | Name limit (chars, as shown) | List timeout behaviour | Call timeout (first failing s) | Approval prompt | Off tool hidden | Resources / prompts / progress / elicitation / list_changed | RE2 safe | Reconnect after sleep / restart | Per-chat process + cwd (B15) |
|---|---|---|---|---|---|---|---|---|---|---|---|
| Claude Code | | on: / off: | | | | | | | n/a | | |
| Codex | | on: / off: | | | | | | | n/a | | |
| Cursor | | on: / off: | | | | | | | n/a | | |
| OpenCode | | on: / off: | | | | | | | n/a | | |
| Antigravity | | on: / off: | | | | | | | | | |

Also note: macOS version, Zeros commit, and anything printed by the engine as `[mcp-gateway]` or `[agents] … MCP:`.

Flag goes to Alpha only if every installed agent passes 1.1 to 1.8 (and 2.x for B15) with the flag on, and no row is worse than with it off.
