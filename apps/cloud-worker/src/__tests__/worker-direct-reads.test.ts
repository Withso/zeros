import { afterEach, expect, it } from "vitest";
import type { BridgeMessage } from "@zeros/protocol/messages";
import { CloudWorker } from "../worker";
import { CLIENT_A, CLIENT_B, FakeRelay, browserFrame, config } from "./worker-fixtures";
import { repositoryFixture } from "../workspace/__tests__/repository-fixture";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function fixture() {
  const f = await repositoryFixture();
  const relay = new FakeRelay();
  const worker = new CloudWorker({ directory: f.state, homeDirectory: f.directory, transport: relay, prepareCheckout: async () => {}, drivers: {}, workspaceServices: { watch: false } });
  cleanups.push(() => worker.dispose());
  worker.start();
  await relay.receive({ ...config, agents: {}, workspace: f.scope.workspace });
  const request = async (clientId: string, op: string, params: Record<string, unknown> = {}) => {
    const frame = browserFrame("WORKSPACE_REQUEST", { op, params });
    await relay.request(clientId, frame);
    return relay.response(frame.id) as Extract<BridgeMessage, { type: "WORKSPACE_RESPONSE" | "WORKSPACE_ERROR" }>;
  };
  return { ...f, relay, worker, request };
}

it("answers a direct read client's read-list requests as the relay's client would, and refuses everything else unrun", async () => {
  const f = await fixture();
  await f.relay.receive({ t: "open", clientId: CLIENT_A, reader: true });
  expect(f.relay.bridge().some(entry => entry.clientId === CLIENT_A && entry.frame.type === "ENGINE_READY")).toBe(true);
  const read = await f.request(CLIENT_A, "file.read", { path: "readme.txt" });
  expect(read.type).toBe("WORKSPACE_RESPONSE");
  // The same person's relay client, open alongside, is served exactly as before: reads and writes.
  await f.relay.receive({ t: "open", clientId: CLIENT_B });
  const relayed = await f.request(CLIENT_B, "file.read", { path: "readme.txt" });
  expect(relayed.type).toBe("WORKSPACE_RESPONSE");
  expect((relayed as { result: unknown }).result).toEqual((read as { result: unknown }).result);
  for (const [op, params] of [["file.write", { path: "readme.txt", content: "owned\n" }], ["git.status", { includeFirstPush: true }],
    ["workspace.get", { archiveCheck: true }], ["workspace.resources", { watch: true }], ["sync.snapshot", {}], ["workspace.runInfo", {}]] as const) {
    expect(await f.request(CLIENT_A, op, params), op).toMatchObject({ type: "WORKSPACE_ERROR", code: "DIRECT_READ_REFUSED", op });
  }
  expect(await f.git("show", ":readme.txt")).toBe("initial");
  const before = f.relay.bridge().filter(entry => entry.clientId === CLIENT_A).length;
  for (const type of ["PTY_LIST", "AGENT_LIST_AGENTS"]) await f.relay.request(CLIENT_A, browserFrame(type, {}));
  expect(f.relay.bridge().filter(entry => entry.clientId === CLIENT_A)).toHaveLength(before);
  expect((await f.request(CLIENT_B, "file.write", { path: "readme.txt", content: "relay\n" })).type).toBe("WORKSPACE_RESPONSE");
});

it("searches files for both kinds of client, and says what is wrong with a pattern", async () => {
  const f = await fixture();
  await f.relay.receive({ t: "open", clientId: CLIENT_A, reader: true });
  await f.relay.receive({ t: "open", clientId: CLIENT_B });
  const search = { workspaceId: config.workspace.id, query: "initial", searcher: "window" }, files = [{ path: "readme.txt", hits: [{ line: 1, column: 1, text: "initial", ranges: [[0, 7]] }] }];
  for (const client of [CLIENT_A, CLIENT_B])
    expect(await f.request(client, "file.search", search)).toMatchObject({ type: "WORKSPACE_RESPONSE", result: { files } });
  expect(await f.request(CLIENT_A, "file.search", { ...search, query: "(", regex: true }))
    .toMatchObject({ type: "WORKSPACE_ERROR", code: "FILE_SEARCH_PATTERN", message: "This pattern can't be read: missing closing parenthesis." });
});
