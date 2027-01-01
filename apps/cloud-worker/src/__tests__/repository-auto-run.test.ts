import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { runSessionId } from "@zeros/protocol/run-actions";
import { CloudWorker } from "../worker";
import { CLIENT_A, FakeRelay, NO_PROCESS, browserFrame, config } from "./worker-fixtures";
import { repositoryFixture } from "../workspace/__tests__/repository-fixture";

const native = vi.hoisted(() => ({
  spawn: vi.fn(), kill: vi.fn(),
}));
vi.mock("node-pty", () => ({ spawn: native.spawn }));
// Its shell is made up, so no number on this computer stands for it.
vi.mock("../resources/own-process", async importOriginal => ({ ...await importOriginal<typeof import("../resources/own-process")>(), OwnProcess: class { alive = true; signal() {} } }));

it("starts the repository's configured Run after setup and exposes it to the creator's ordinary Run controls", async () => {
  const { root, state } = await repositoryFixture();
  await mkdir(join(root, ".zeros"));
  await writeFile(join(root, ".zeros/settings.toml"), [
    "[[scripts.run_actions]]", 'id = "dev"', 'name = "Dev"', 'command = "npm run dev"', "default = true",
  ].join("\n"));
  native.spawn.mockReturnValue({ pid: NO_PROCESS, onData: () => ({ dispose() {} }), onExit: () => ({ dispose() {} }),
    resize() {}, kill: native.kill });
  const relay = new FakeRelay();
  const setupRunner = vi.fn(async () => 0);
  const worker = new CloudWorker({ directory: state, homeDirectory: state, transport: relay, drivers: {}, workspaceServices: { watch: false },
    setupRunner, prepareCheckout: async () => ({ createdBranch: true }) });
  try {
    worker.start();
    await relay.receive({ ...config, agents: {}, workspace: { ...config.workspace, checkoutPath: root, setup: "true",
      behavior: { auto_run_after_setup: true } } });
    await expect.poll(() => native.spawn.mock.calls.length).toBe(1);
    expect(native.spawn.mock.calls[0]?.[1]).toContain("npm run dev");
    expect(setupRunner).toHaveBeenCalledTimes(1);
    await relay.receive({ t: "open", clientId: CLIENT_A });
    const id = runSessionId(root, "dev");
    const info = browserFrame("WORKSPACE_REQUEST", { op: "workspace.runInfo", params: { workspaceId: config.workspace.id, sessionIds: [id] } });
    await relay.request(CLIENT_A, info);
    expect(relay.response(info.id)).toMatchObject({ result: { actions: { dev: { live: true, state: "running" } } } });
    const settings = browserFrame("WORKSPACE_REQUEST", { op: "settings.resolve", params: { repoRoot: root } });
    await relay.request(CLIENT_A, settings);
    expect(relay.response(settings.id)).toMatchObject({ result: { effective: { scripts: { run_actions: [{ id: "dev", name: "Dev" }] } } } });
    const attach = browserFrame("PTY_CREATE", { sessionId: id, cwd: root });
    await relay.request(CLIENT_A, attach);
    expect(relay.response(attach.id)).toMatchObject({ type: "PTY_CREATED", reattached: true, sessionId: id });
    expect(native.spawn).toHaveBeenCalledTimes(1);
    await relay.request(CLIENT_A, browserFrame("PTY_KILL", { sessionId: id }));
    expect(native.kill).toHaveBeenCalledTimes(1);
  } finally { await worker.dispose(); }
});

it.each([["after setup", "true"], ["without a setup", undefined]])("starts the person's Run on create actions on a new workspace %s", async (_name, setup) => {
  native.spawn.mockClear();
  const { root, state } = await repositoryFixture();
  await mkdir(join(root, ".zeros"));
  await writeFile(join(root, ".zeros/settings.toml"), [
    "[[scripts.run_actions]]", 'id = "dev"', 'name = "Dev"', 'command = "npm run dev"', "default = true",
  ].join("\n"));
  native.spawn.mockReturnValue({ pid: NO_PROCESS, onData: () => ({ dispose() {} }), onExit: () => ({ dispose() {} }),
    resize() {}, kill: native.kill });
  const relay = new FakeRelay();
  const worker = new CloudWorker({ directory: state, homeDirectory: state, transport: relay, drivers: {}, workspaceServices: { watch: false },
    setupRunner: vi.fn(async () => 0), prepareCheckout: async () => ({ createdBranch: true }) });
  try {
    worker.start();
    await relay.receive({ ...config, agents: {}, workspace: { ...config.workspace, checkoutPath: root, ...(setup ? { setup } : {}),
      behavior: { run_actions: [{ id: "watch", name: "Watch", command: "npm run watch", run_on_create: true }] } } });
    await expect.poll(() => native.spawn.mock.calls.length).toBe(1);
    expect(native.spawn.mock.calls[0]?.[1]).toContain("npm run watch");
  } finally { await worker.dispose(); }
});
