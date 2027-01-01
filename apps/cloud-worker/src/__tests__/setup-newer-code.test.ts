// A new workspace of two repositories from a build: only the one whose code is newer runs its setup again, and nobody waits.
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { CloudV2ControlFrameSchema } from "@zeros/protocol/cloud-v2-relay";
import { CloudWorker } from "../worker";
import { WorkspaceSetup, type SetupRunner } from "../workspace/setup";
import { CLIENT_A, FakeRelay, browserFrame, config } from "./worker-fixtures";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

/** `newer`: the repositories that GitHub has a newer commit of than the build. */
async function fixture(newer: readonly string[]) {
  const directory = await mkdtemp(join(tmpdir(), "worker-newer-code-")), root = join(directory, "app"), state = join(directory, "state");
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  await mkdir(state);
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", ...args], { cwd, encoding: "utf8" }).trim();
  const repositories = await Promise.all(["api", "web"].map(async name => {
    const origin = join(directory, "origin", name), checkoutPath = join(root, name);
    await mkdir(origin, { recursive: true });
    git(origin, "init", "-q", "--initial-branch=main"); git(origin, "commit", "--allow-empty", "-qm", "Built");
    await mkdir(root, { recursive: true });
    git(root, "clone", "-q", origin, name);
    const builtCommit = git(checkoutPath, "rev-parse", "HEAD");
    if (newer.includes(name)) git(origin, "commit", "--allow-empty", "-qm", "Newer");
    return { repository: `withso/${name}`, checkoutPath, branch: "zeros/app", baseBranch: "main", setup: `setup ${name}`, builtCommit };
  }));
  const relay = Object.assign(new FakeRelay(), { reportSetup: vi.fn(async (_status: { state: string }) => {}),
    reportRepositorySetup: vi.fn(async (_repository: string, _status: { state: string }) => {}) });
  let real!: () => void;
  const disk = new Promise<void>(resolve => { real = resolve; }), realDisk = vi.fn(() => disk), setupRunner = vi.fn<SetupRunner>(async () => 0);
  const worker = new CloudWorker({ directory: state, homeDirectory: directory, transport: relay, setupRunner, realDisk, drivers: {}, workspaceServices: { watch: false } });
  cleanups.push(() => worker.dispose());
  worker.start();
  const { repository, checkoutPath, branch, baseBranch, setup, builtCommit } = repositories[0]!;
  await relay.receive({ ...config, agents: {}, workspace: { ...config.workspace, repository, checkoutPath, branch, baseBranch, setup, builtCommit, root, repositories } });
  await relay.receive(CloudV2ControlFrameSchema.parse({ t: "open", clientId: CLIENT_A }));
  const request = async (op: string, params: Record<string, unknown>) => {
    const frame = browserFrame("WORKSPACE_REQUEST", { op, params });
    await relay.request(CLIENT_A, frame);
    return relay.response(frame.id) as { type: string; result?: unknown };
  };
  return { relay, worker, setupRunner, realDisk, real, request };
}
const commands = (runner: { mock: { calls: Parameters<SetupRunner>[] } }) => runner.mock.calls.map(([, args]) => args[1]!.split("\n").at(-1));

it("runs only the setup of the repository whose code is newer, and answers everybody meanwhile", async () => {
  const f = await fixture(["web"]);
  await expect.poll(() => f.relay.reportRepositorySetup.mock.calls.map(([name, status]) => `${name} ${status.state}`)).toEqual(["withso/web running"]);
  expect(f.worker.runtimeCensus.setup).toBe(true);
  for (const repository of ["withso/api", "withso/web"]) expect((await f.request("git.status", { repository })).type).toBe("WORKSPACE_RESPONSE");
  expect((await f.request("workspace.setupInfo", { repository: "withso/web" })).result).toMatchObject({ state: "running", command: "setup web" });
  expect(f.setupRunner).not.toHaveBeenCalled();
  f.real();
  await expect.poll(() => f.relay.reportRepositorySetup.mock.calls.map(([, status]) => status.state)).toEqual(["running", "succeeded"]);
  expect(commands(f.setupRunner)).toEqual(["setup web"]);
  expect(f.relay.reportSetup).not.toHaveBeenCalled();
  await expect.poll(() => f.worker.runtimeCensus.setup).toBe(false);
});

it("runs both one after the other when both are newer, and waits for the disk once", async () => {
  const start = vi.spyOn(WorkspaceSetup.prototype, "start");
  cleanups.push(async () => { start.mockRestore(); });
  const f = await fixture(["api", "web"]);
  await expect.poll(() => f.relay.reportSetup.mock.calls.map(([status]) => status.state)).toEqual(["running"]);
  // What starts at once, such as a Run on create action, has started in both before the first of them waits.
  expect(start).toHaveBeenCalledTimes(2);
  expect(f.relay.reportRepositorySetup).not.toHaveBeenCalled();
  f.real();
  await expect.poll(() => f.relay.reportRepositorySetup.mock.calls.map(([, status]) => status.state)).toEqual(["running", "succeeded"]);
  expect(commands(f.setupRunner)).toEqual(["setup api", "setup web"]);
  expect(f.realDisk).toHaveBeenCalledTimes(1);
});

it("runs nothing when neither is newer", async () => {
  const f = await fixture([]);
  await expect.poll(() => f.worker.runtimeCensus.setup).toBe(false);
  expect(f.setupRunner).not.toHaveBeenCalled();
  expect(f.realDisk).not.toHaveBeenCalled();
});
