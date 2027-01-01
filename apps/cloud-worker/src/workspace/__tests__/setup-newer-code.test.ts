// A new workspace from a build whose code is newer than the build: the build's setup runs once more.
import { execFileSync } from "node:child_process";
import { cp, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { config } from "../../__tests__/worker-fixtures";
import { WorkspaceSetup, type SetupRunner } from "../setup";
import { setupNotice } from "../setup-notices";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function fixture(options: { built?: "older" | "same" | "unknown"; runner?: SetupRunner; homeOnRealDisk?: () => Promise<void>; lfs?: boolean } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "worker-setup-newer-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: directory, encoding: "utf8" }).trim();
  const commit = (message: string) => { git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "--allow-empty", "-qm", message); return git("rev-parse", "HEAD"); };
  git("init", "-q");
  const older = commit("Built");
  const head = commit("Newer");
  if (options.lfs) await writeFile(join(directory, ".gitattributes"), "*.bin filter=lfs\n");
  const builtCommit = options.built === "same" ? head : options.built === "unknown" ? "d".repeat(40) : older;
  const runner = vi.fn<SetupRunner>(options.runner ?? (async () => 0)), started = vi.fn(async () => {}), storageError = vi.fn(), reports: { state: string; startedAt: number }[] = [];
  const open = () => {
    const setup = new WorkspaceSetup({ directory, workspace: { ...config.workspace, checkoutPath: directory, setup: "echo packages", builtCommit,
      behavior: { auto_run_after_setup: true } }, gitEnvironment: {}, runner, activity: () => {}, homeOnRealDisk: options.homeOnRealDisk, onStorageError: storageError,
      startRun: started, startRunOnCreate: started, report: async status => { reports.push(status); } });
    cleanups.push(() => setup.dispose());
    return setup;
  };
  /** As the worker starts: what starts at once, then the setup for newer code. */
  const start = async (setup: WorkspaceSetup, createdBranch = true, fetched?: Promise<void>) => {
    setup.planForNewerCode(createdBranch, fetched);
    setup.start(createdBranch);
    await setup.startupDone();
    await setup.runForNewerCode();
  };
  const status = async () => JSON.parse(await readFile(join(directory, "workspace-setup", `${config.workspace.id}.json`), "utf8"));
  return { directory, builtCommit, runner, started, storageError, reports, open, start, status, git, commit };
}

describe("when it runs", () => {
  it("runs once more, in the checkout, when the code is newer than the build", async () => {
    const f = await fixture(), setup = f.open();
    await f.start(setup);
    expect(f.runner).toHaveBeenCalledTimes(1);
    expect(f.runner.mock.calls[0]![1][1]).toMatch(/\necho packages$/);
    expect(f.runner.mock.calls[0]![2].cwd).toBe(f.directory);
    expect(await f.status()).toMatchObject({ state: "succeeded", builtCommit: f.builtCommit });
    expect(await setup.info()).toMatchObject({ hasCommand: true, command: "echo packages", state: "passed" });
    await expect.poll(() => f.reports.map(report => report.state)).toEqual(["running", "succeeded"]);
  });

  it.each(["same", "unknown"] as const)("starts nothing when the build's commit is %s, and offers no setup, as before", async built => {
    const f = await fixture({ built }), setup = f.open();
    await f.start(setup);
    expect(f.runner).not.toHaveBeenCalled();
    expect(setup.busy).toBe(false);
    expect(await setup.info()).toMatchObject({ hasCommand: false, command: null, state: null });
    expect(setup.agentCommand).toBeUndefined();
  });

  it("stops counting as work as soon as the comparison finds nothing newer, before its turn comes", async () => {
    const f = await fixture({ built: "same" }), setup = f.open();
    setup.planForNewerCode(true);
    expect(setup.busy).toBe(true);
    await expect.poll(() => setup.busy).toBe(false);
  });

  it("starts nothing when the checkout's own commit can't be read", async () => {
    const f = await fixture(), setup = f.open();
    await rm(join(f.directory, ".git"), { recursive: true });
    await f.start(setup);
    expect(f.runner).not.toHaveBeenCalled();
  });

  it("compares what is checked out after the newest code was fetched", async () => {
    const f = await fixture({ built: "same" }), setup = f.open();
    await f.start(setup, true, Promise.resolve().then(() => { f.commit("Fetched"); }));
    expect(f.runner).toHaveBeenCalledTimes(1);
  });
});

describe("once", () => {
  it("compares what is there when the newest code couldn't be fetched", async () => {
    const f = await fixture(), setup = f.open();
    await f.start(setup, true, Promise.reject(new Error("offline")));
    expect(f.runner).toHaveBeenCalledTimes(1);
  });

  it("never runs again on a later start, in one it ran in or in an older workspace, and can be run again by hand after that", async () => {
    const older = await fixture();
    await older.start(older.open(), false);
    expect(older.runner).not.toHaveBeenCalled();

    const f = await fixture({ runner: async () => 1 });
    await f.start(f.open());
    for (const createdBranch of [false, true]) {
      const woken = f.open();
      await f.start(woken, createdBranch);
      expect(f.runner).toHaveBeenCalledTimes(1);
      expect(await woken.info()).toMatchObject({ hasCommand: true, state: "failed" });
    }
    const woken = f.open(), before = Date.parse((await f.status()).startedAt);
    await woken.rerun(before);
    await woken.done();
    expect(f.runner).toHaveBeenCalledTimes(2);
    // Also after the next wake.
    expect(await f.open().info()).toMatchObject({ hasCommand: true, state: "failed" });
  });

  it("is stopped when the workspace sleeps while it waits for the disk, and doesn't start by itself after that", async () => {
    const f = await fixture({ homeOnRealDisk: () => new Promise(() => {}) }), setup = f.open(), running = f.start(setup);
    await expect.poll(async () => (await setup.info()).state).toBe("running");
    await setup.dispose(); await running;
    expect(f.runner).not.toHaveBeenCalled();
    const woken = f.open();
    await f.start(woken, false);
    expect(f.runner).not.toHaveBeenCalled();
    expect(await woken.info()).toMatchObject({ hasCommand: true, state: "stopped" });
  });
});

describe("the run", () => {
  it("counts as running and as work from its first moment, and begins on the real disk", async () => {
    let real!: () => void;
    const disk = new Promise<void>(resolve => { real = resolve; }), f = await fixture({ homeOnRealDisk: () => disk }), setup = f.open();
    setup.planForNewerCode(true);
    expect(setup.busy).toBe(true);
    const running = f.start(setup);
    await expect.poll(async () => (await setup.agentStatus())?.state).toBe("running");
    expect(setup.busy).toBe(true);
    expect(f.reports.map(report => report.state)).toEqual(["running"]);
    expect(f.runner).not.toHaveBeenCalled();
    real(); await running;
    expect(f.runner).toHaveBeenCalledTimes(1);
    expect(setup.busy).toBe(false);
  });

  it("records how it ended in the folder that took the first one's place during the wait", async () => {
    let real!: () => void;
    const disk = new Promise<void>(resolve => { real = resolve; });
    const f = await fixture({ homeOnRealDisk: () => disk, runner: async (_command, _args, options) => { options.output(Buffer.from("installed")); return 0; } }), setup = f.open();
    const running = f.start(setup), first = `${f.directory}-first`, name = `${config.workspace.id}.json`;
    await expect.poll(async () => (await setup.agentStatus())?.state).toBe("running");
    const { startedAt } = await f.status();
    await cp(f.directory, `${f.directory}-real`, { recursive: true });
    await rename(f.directory, first); cleanups.push(() => rm(first, { recursive: true, force: true }));
    await rename(`${f.directory}-real`, f.directory);
    real(); await running;
    expect(await f.status()).toMatchObject({ state: "succeeded", startedAt, builtCommit: f.builtCommit });
    expect(await setup.info()).toMatchObject({ state: "passed", log: "installed" });
    expect((await readdir(join(f.directory, "workspace-setup"))).sort()).toEqual([name, `${config.workspace.id}.log`]);
    expect(JSON.parse(await readFile(join(first, "workspace-setup", name), "utf8"))).toMatchObject({ state: "running" });
    expect(f.storageError).not.toHaveBeenCalled();
  });

  it("runs nothing and reports the storage when its status can't be written after the wait", async () => {
    let real!: () => void;
    const disk = new Promise<void>(resolve => { real = resolve; }), f = await fixture({ homeOnRealDisk: () => disk }), setup = f.open(), running = f.start(setup);
    await expect.poll(async () => (await setup.agentStatus())?.state).toBe("running");
    await rm(join(f.directory, "workspace-setup"), { recursive: true });
    real(); await running;
    expect(f.storageError).toHaveBeenCalledTimes(1);
    expect(f.runner).not.toHaveBeenCalled();
    expect(setup.busy).toBe(false);
  });

  it("begins its hour after the wait", async () => {
    let real!: () => void;
    const disk = new Promise<void>(resolve => { real = resolve; }), f = await fixture({ homeOnRealDisk: () => disk }), setup = f.open();
    const timers = vi.spyOn(globalThis, "setTimeout"), hours = () => timers.mock.calls.filter(([, ms]) => ms === 3_600_000).length;
    cleanups.push(async () => { timers.mockRestore(); });
    const running = f.start(setup);
    await expect.poll(async () => (await setup.agentStatus())?.state).toBe("running");
    expect(hours()).toBe(0);
    real(); await running;
    expect(hours()).toBe(1);
  });

  it("starts what starts on create at once and nothing when it ends, and a failure leaves the files", async () => {
    let real!: () => void;
    const disk = new Promise<void>(resolve => { real = resolve; }), f = await fixture({ runner: async () => 1, homeOnRealDisk: () => disk }), setup = f.open();
    await writeFile(join(f.directory, "installed"), "by the build");
    const running = f.start(setup);
    await expect.poll(() => f.started.mock.calls.length).toBe(1);
    expect(f.runner).not.toHaveBeenCalled();
    real(); await running;
    expect(await f.status()).toMatchObject({ state: "failed", exitCode: 1 });
    expect(f.started).toHaveBeenCalledTimes(1);
    expect(await readFile(join(f.directory, "installed"), "utf8")).toBe("by the build");
  });

  it("stays the later setup when the comparison is done before the workspace starts", async () => {
    let real!: () => void;
    const disk = new Promise<void>(resolve => { real = resolve; }), f = await fixture({ homeOnRealDisk: () => disk }), setup = f.open();
    setup.planForNewerCode(true);
    await expect.poll(() => setup.starting).toBe(true);
    expect(setup.agentCommand).toBe("echo packages");
    const running = f.start(setup);
    await expect.poll(async () => (await setup.agentStatus())?.state).toBe("running");
    expect(f.runner).not.toHaveBeenCalled();
    real(); await running;
    expect(f.runner).toHaveBeenCalledTimes(1);
    expect(f.started).toHaveBeenCalledTimes(1);
  });

  it("starts nothing when it succeeds", async () => {
    const f = await fixture();
    await f.start(f.open());
    expect(f.started).toHaveBeenCalledTimes(1);
  });

  it("fetches the files of Git LFS at once, and then runs", async () => {
    let real!: () => void;
    const disk = new Promise<void>(resolve => { real = resolve; }), f = await fixture({ lfs: true, homeOnRealDisk: () => disk }), setup = f.open(), running = f.start(setup);
    await expect.poll(() => f.runner.mock.calls.length).toBe(1);
    expect(f.runner.mock.calls[0]![1][1]).toContain("git lfs pull");
    expect(f.runner.mock.calls[0]![1][1]).not.toContain("echo packages");
    real(); await running;
    expect(f.runner).toHaveBeenCalledTimes(2);
    expect(f.runner.mock.calls[1]![1][1]).toMatch(/\necho packages$/);
    expect(f.runner.mock.calls[1]![1][1]).not.toContain("git lfs pull");
    await expect.poll(() => f.reports.map(report => report.state)).toEqual(["running", "succeeded", "running", "succeeded"]);
    expect(f.reports[2]!.startedAt).toBeGreaterThan(f.reports[0]!.startedAt);
  });
});

it("tells the agent that it is running, and later how it ended", async () => {
  for (const [code, end] of [[0, "Workspace setup finished."], [3, "Workspace setup failed with exit code 3."]] as const) {
    let go!: () => void;
    const wait = new Promise<void>(resolve => { go = resolve; }), f = await fixture({ runner: async () => code, homeOnRealDisk: () => wait }), told = f.open();
    const running = f.start(told);
    await expect.poll(async () => (await told.agentStatus())?.state).toBe("running");
    const first = await setupNotice([told], [], false, true);
    expect(first!.text).toContain("Setup is still running (command \"echo packages\")");
    go(); await running;
    expect((await setupNotice([told], first!.keys, false))!.text).toBe(end);
  }
});
