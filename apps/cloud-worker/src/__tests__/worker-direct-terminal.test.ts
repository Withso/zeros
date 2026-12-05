import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { CloudWorker } from "../worker";
import { CLIENT_A, FakeRelay, browserFrame, config } from "./worker-fixtures";
import { repositoryFixture } from "../workspace/__tests__/repository-fixture";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

it("serves a direct terminal client only PTY frames, counted as activity like any app connection", async () => {
  const f = await repositoryFixture();
  const relay = new FakeRelay();
  const worker = new CloudWorker({ directory: f.state, homeDirectory: f.directory, transport: relay, prepareCheckout: async () => {}, drivers: {}, workspaceServices: { watch: false } });
  cleanups.push(() => worker.dispose());
  worker.start();
  await relay.receive({ ...config, agents: {}, workspace: f.scope.workspace });
  const admit = vi.spyOn((worker as unknown as { runtimeGate: { admit(): unknown } }).runtimeGate, "admit");
  await relay.receive({ t: "open", clientId: CLIENT_A, terminal: true });
  expect(admit).toHaveBeenCalled();
  expect(worker.runtimeCensus.clients).toBe(true);
  const sent = () => relay.bridge().filter(entry => entry.clientId === CLIENT_A && entry.frame.type !== "ENGINE_READY");
  await relay.request(CLIENT_A, browserFrame("WORKSPACE_REQUEST", { op: "file.write", params: { path: "readme.txt", content: "owned\n" } }));
  await relay.request(CLIENT_A, browserFrame("AGENT_LIST_AGENTS"));
  expect(sent()).toEqual([]);
  expect(await readFile(join(f.scope.root, "readme.txt"), "utf8")).toBe("initial\n");
  const list = browserFrame("PTY_LIST", { workspaceId: f.scope.workspace.id });
  await relay.request(CLIENT_A, list);
  await expect.poll(() => sent().map(entry => entry.frame.type)).toEqual(["PTY_LIST_RESULT"]);
});
