import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, expect, it } from "vitest";
import { MCP_SERVER_OUTPUT_CAPABILITY, MCP_SERVER_OUTPUT_OP } from "@zeros/protocol/agent-extensions";
import { McpServerLogs } from "@zeros/protocol/mcp-server-logs";
import { CloudWorker } from "../worker";
import { MCP_OUTPUT_DIRECTORY, mcpOutputKey } from "../mcp/server-output";
import { CLIENT_A, CLIENT_B, FakeRelay, WORKSPACE_ID, browserFrame, config } from "./worker-fixtures";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const SERVER = "33333333-3333-4333-8333-333333333333";
const ALEX = "44444444-4444-4444-8444-444444444444", SAM = "55555555-5555-4555-8555-555555555555";

/** Output a previous worker process kept, masked, in this state directory. */
async function kept(directory: string, owner: string | null, text: string) {
  const logs = new McpServerLogs(join(directory, MCP_OUTPUT_DIRECTORY));
  const stream = new PassThrough();
  logs.capture(mcpOutputKey(owner, SERVER), [stream], ["fixture-api-key-0000"]);
  stream.end(text);
  await new Promise(resolve => setTimeout(resolve, 30));
}

async function setup(acting: boolean, seed: (directory: string) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), "zeros-mcp-output-"));
  await seed(directory);
  const relay = new FakeRelay();
  // Its own home: a worker writes the Git identity there.
  const homeDirectory = join(directory, "home");
  await mkdir(homeDirectory);
  const worker = new CloudWorker({ directory, homeDirectory, transport: relay, prepareCheckout: async () => {}, drivers: {}, workspaceServices: { watch: false } });
  cleanups.push(async () => { await worker.dispose(); await rm(directory, { recursive: true, force: true }); });
  worker.start();
  // An activated workspace starts only on an existing checkout without a bootstrap.
  const checkoutPath = join(directory, "checkout");
  await mkdir(join(checkoutPath, ".git"), { recursive: true });
  await relay.receive({ ...config, workspace: { ...config.workspace, checkoutPath }, agents: {}, ...(acting ? { actingUser: 1 as const, gitIdentity: null } : {}) });
  const read = async (clientId: string, params: Record<string, unknown> = { workspaceId: WORKSPACE_ID, serverId: SERVER }) => {
    const frame = browserFrame("WORKSPACE_REQUEST", { op: MCP_SERVER_OUTPUT_OP, params });
    await relay.request(clientId, frame);
    return relay.response(frame.id);
  };
  return { relay, read };
}

it("reads a server's kept output, masked, and says so on ENGINE_READY (U11)", async () => {
  const f = await setup(false, directory => kept(directory, null, "booting\nkey fixture-api-key-0000 loaded\n"));
  await f.relay.receive({ t: "open", clientId: CLIENT_A });
  const ready = f.relay.bridge("ENGINE_READY").find(entry => entry.clientId === CLIENT_A)!.frame as { capabilities?: string[] };
  expect(ready.capabilities).toContain(MCP_SERVER_OUTPUT_CAPABILITY);
  expect(await f.read(CLIENT_A)).toMatchObject({ type: "WORKSPACE_RESPONSE", result: { lines: ["booting", "key •••• loaded"], updatedAt: expect.any(String) } });
  // A server with no output yet reads empty; a malformed id is refused.
  expect(await f.read(CLIENT_A, { workspaceId: WORKSPACE_ID, serverId: "66666666-6666-4666-8666-666666666666" }))
    .toMatchObject({ type: "WORKSPACE_RESPONSE", result: { lines: [], updatedAt: null } });
  expect(await f.read(CLIENT_A, { workspaceId: WORKSPACE_ID, serverId: "../etc" })).toMatchObject({ type: "WORKSPACE_ERROR" });
});

it("gives each person only the output of their own runs in a shared workspace (U11)", async () => {
  const f = await setup(true, async directory => {
    await kept(directory, ALEX, "alex's run\n");
    // The creator's runs before the workspace was shared stay the creator's alone.
    await kept(directory, null, "creator's run\n");
  });
  await f.relay.receive({ t: "open", clientId: CLIENT_A, userId: ALEX, contextId: randomUUID() });
  await f.relay.receive({ t: "open", clientId: CLIENT_B, userId: SAM, contextId: randomUUID() });
  expect(await f.read(CLIENT_A)).toMatchObject({ result: { lines: ["alex's run"] } });
  expect(await f.read(CLIENT_B)).toMatchObject({ result: { lines: [], updatedAt: null } });
  // Without a person the worker can't tell whose runs to show.
  await f.relay.receive({ t: "open", clientId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc" });
  expect(await f.read("cccccccc-cccc-4ccc-8ccc-cccccccccccc")).toMatchObject({ type: "WORKSPACE_ERROR" });
});
