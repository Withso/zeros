import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { afterEach, expect, it, vi } from "vitest";
import { WorkspaceSetup, type SetupRunner } from "../setup";
import { RepositorySetupSource } from "../repository-setup";
import { WorkspaceScope } from "../scope";
import { WorkspaceService } from "../service";
import { operationEnvironment } from "../../sharing/operation-environment";
import { config } from "../../__tests__/worker-fixtures";
import { processStat } from "../../resources/process-stat";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
async function fixture(script: string, runner?: SetupRunner, unborn?: boolean) {
  const directory = await mkdtemp(join(tmpdir(), "worker-setup-process-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const activity = vi.fn();
  const setup = new WorkspaceSetup({ directory, workspace: { ...config.workspace, checkoutPath: directory, setup: script },
    gitEnvironment: {}, runner, activity, unborn, recordNoop: unborn });
  cleanups.push(() => setup.dispose());
  return { directory, setup, activity, statusPath: join(directory, "workspace-setup", `${config.workspace.id}.json`) };
}

it("records a setup no-op for an unborn checkout even when a setup command is selected", async () => {
  const runner = vi.fn(async () => 0);
  const f = await fixture("echo configured", runner, true);
  f.setup.start(true);
  await f.setup.done();
  expect(f.setup.selected()).toBe(false);
  expect(await f.setup.outcome()).toBe("noop");
  expect(JSON.parse(await readFile(f.statusPath, "utf8"))).toMatchObject({ state: "succeeded", exitCode: 0 });
  expect(runner).not.toHaveBeenCalled();
});

it("runs deferred setup once the checkout has a commit, including after a worker restart", async () => {
  const runner = vi.fn(async () => 0);
  const f = await fixture("echo configured", runner, true);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: f.directory });
  git("init", "-q");
  f.setup.start(true);
  await f.setup.done();
  await f.setup.startDeferred();
  expect(runner).not.toHaveBeenCalled();
  await f.setup.dispose();
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "--allow-empty", "-qm", "First commit");
  const restarted = new WorkspaceSetup({ directory: f.directory, workspace: { ...config.workspace, checkoutPath: f.directory, setup: "echo configured" },
    gitEnvironment: {}, runner, activity: () => {} });
  cleanups.push(() => restarted.dispose());
  await Promise.all([restarted.startDeferred(), restarted.startDeferred()]);
  await restarted.done();
  expect(runner).toHaveBeenCalledTimes(1);
  expect(await restarted.outcome()).toBe("succeeded");
});

it("passes the triggering person's Git environment to deferred setup", async () => {
  const runner = vi.fn<SetupRunner>(async () => 0);
  const f = await fixture("echo configured", runner, true);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: f.directory });
  git("init", "-q");
  f.setup.start(true);
  await f.setup.done();
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "--allow-empty", "-qm", "First commit");
  await operationEnvironment.run({ git: { GH_ZEROS_CONTEXT_SOCKET: "/tmp/fixture-person.sock" },
    zeros: { ZEROS_EXECUTION_CONTEXT: "fixture-context" } }, () => f.setup.startDeferred());
  await f.setup.done();
  expect(runner.mock.calls[0]?.[2]).toMatchObject({
    env: { GH_ZEROS_CONTEXT_SOCKET: "/tmp/fixture-person.sock", ZEROS_EXECUTION_CONTEXT: "fixture-context" },
  });
});

it("waits for the configured script to appear at HEAD before running deferred setup once", async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "worker-deferred-script-")));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const checkoutPath = join(directory, "checkout");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: checkoutPath, encoding: "utf8" }).trim();
  const commit = (message: string) => git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", message);
  await mkdir(checkoutPath);
  git("init", "-q");
  const workspace = { ...config.workspace, checkoutPath, setupScript: "setup.sh" };
  const runner = vi.fn<SetupRunner>(async () => 0);
  const setup = new WorkspaceSetup({ directory, workspace, gitEnvironment: {}, runner, activity() {}, unborn: true });
  cleanups.push(() => setup.dispose());
  // On Linux this also exercises the source reader's procfs-bound checkout.
  if (process.platform !== "linux") {
    const read = vi.spyOn(RepositorySetupSource, "read").mockImplementation(async (cwd, path, _env, _signal, revision) => {
      const commit = revision ?? git("rev-parse", "HEAD");
      return {
        cwd, path, commit, blob: git("rev-parse", `${commit}:${path}`),
        bytes: Buffer.from(git("show", `${commit}:${path}`)), assertCurrent() {}, async close() {},
      } as RepositorySetupSource;
    });
    cleanups.push(async () => { read.mockRestore(); });
  }
  setup.start(true);
  await setup.done();
  let admission: Promise<void> | undefined;
  const service = await WorkspaceService.open(new WorkspaceScope(workspace), directory, {
    watch: false,
    onHeadChanged: () => { admission = setup.startDeferred(); },
  });
  cleanups.push(() => service.dispose());
  const poll = async () => { await service.poll(); await admission; await setup.done(); };

  await writeFile(join(checkoutPath, "README.md"), "# First commit\n");
  git("add", "README.md");
  commit("Add README");
  await writeFile(join(checkoutPath, workspace.setupScript), "echo configured\n");
  await poll();
  const status = async () => JSON.parse(await readFile(join(directory, "workspace-setup", `${workspace.id}.json`), "utf8"));
  expect(await status()).toMatchObject({ deferred: true });
  expect(runner).not.toHaveBeenCalled();

  git("add", workspace.setupScript);
  commit("Add configured setup script");
  await poll();
  expect(runner).toHaveBeenCalledOnce();
  expect(await status()).toMatchObject({ state: "succeeded", source: { commit: git("rev-parse", "HEAD") } });
  expect(await status()).not.toHaveProperty("deferred");

  await writeFile(join(checkoutPath, "README.md"), "# Third commit\n");
  git("add", "README.md");
  commit("Update README");
  await poll();
  expect(runner).toHaveBeenCalledOnce();
});

it("fails setup after one hour, joining cancellation before releasing busy", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let started!: (signal: AbortSignal) => void, finish!: (code: number | null) => void, idle!: () => void;
  const admitted = new Promise<AbortSignal>(resolve => { started = resolve; });
  const completed = new Promise<number | null>(resolve => { finish = resolve; });
  const inactive = new Promise<void>(resolve => { idle = resolve; });
  const f = await fixture("pnpm dev", async (_file, _args, { signal }) => { started(signal); return completed; });
  // Cleanup can always settle the fake, including when the red assertion fails.
  cleanups.push(async () => { finish(null); });
  f.activity.mockImplementation(() => { if (!f.setup.busy) idle(); });
  f.setup.start(true);
  const signal = await admitted;
  await vi.advanceTimersByTimeAsync(3_600_000 - 1);
  expect(signal.aborted).toBe(false);
  expect(f.setup.busy).toBe(true);
  await vi.advanceTimersByTimeAsync(1);
  expect(signal.aborted).toBe(true);
  expect(f.setup.busy).toBe(true);
  // A shell may handle TERM and exit successfully; the deadline still failed.
  finish(0);
  await inactive;
  expect(f.setup.busy).toBe(false);
  expect(JSON.parse(await readFile(f.statusPath, "utf8"))).toMatchObject({ state: "failed", reason: "timed_out", exitCode: null });
  expect(vi.getTimerCount()).toBe(0);
});

it("joins a real shell that ignores TERM after cancelling its process group", async () => {
  const f = await fixture("trap '' TERM\nprintf ready > started\nwhile :; do sleep 60; done");
  f.setup.start(true);
  await expect.poll(() => readFile(join(f.directory, "started"), "utf8").catch(() => "")).toBe("ready");
  expect(f.setup.busy).toBe(true);
  await f.setup.dispose();
  expect(f.setup.busy).toBe(false);
  expect(JSON.parse(await readFile(f.statusPath, "utf8"))).toMatchObject({ state: "interrupted" });
});

it("retires background descendants even when their shell already exited and closed output", async () => {
  const f = await fixture("sleep 60 </dev/null >/dev/null 2>&1 &\nprintf '%s' $! > descendant\n");
  let pid: number | undefined;
  try {
    f.setup.start(true); await expect.poll(() => f.setup.busy).toBe(false);
    pid = Number(await readFile(join(f.directory, "descendant"), "utf8"));
    await f.setup.dispose();
    await expect.poll(async () => {
      const stat = await readFile(`/proc/${pid}/stat`, "utf8").catch(() => "");
      return stat !== "" && !["Z", "X"].includes(stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3));
    }, { timeout: 1000 }).toBe(false);
  } finally { if (pid) { try { process.kill(pid, "SIGKILL"); } catch { /* Already exited. */ } } }
});

it("ends on Stop what a shell that has already ended left running with the setup's output", async () => {
  const f = await fixture("sleep 60 &\nprintf '%s' $! > descendant\nprintf '%s' $$ > shell\n"), at = (pid: number) => processStat(pid)?.state ?? "gone";
  const written = async (name: string) => Number(await readFile(join(f.directory, name), "utf8").catch(() => ""));
  f.setup.start(true);
  await expect.poll(() => written("shell")).toBeGreaterThan(0);
  const shell = await written("shell"), left = await written("descendant");
  await expect.poll(() => at(shell)).toBe("gone");
  expect(at(left)).toBe("S"); expect(f.setup.busy).toBe(true);
  await f.setup.dispose();
  await expect.poll(() => at(left)).toMatch(/^(Z|X|gone)$/);
  expect(JSON.parse(await readFile(f.statusPath, "utf8"))).toMatchObject({ state: "interrupted" });
});

it("treats an existing admission path as final without following or overwriting it", async () => {
  const runner = vi.fn<SetupRunner>(async () => 0), f = await fixture("unused", runner);
  const outside = join(f.directory, "retained"); await writeFile(outside, "unchanged");
  await mkdir(join(f.directory, "workspace-setup")); await symlink(outside, f.statusPath);
  f.setup.start(true);
  await expect.poll(() => f.setup.busy).toBe(false);
  expect(runner).not.toHaveBeenCalled();
  expect(await readFile(outside, "utf8")).toBe("unchanged");
});

it("fetches Git LFS files before the workspace setup script, and alone when none is configured", async () => {
  const run = async (script: string) => {
    let ran!: (command: string) => void;
    const called = new Promise<string>(resolve => { ran = resolve; });
    const f = await fixture(script, async (_file, args) => { ran(args.at(-1)!); return 0; });
    await writeFile(join(f.directory, ".gitattributes"), "*.psd filter=lfs diff=lfs merge=lfs -text\n");
    f.setup.start(true);
    return called;
  };
  const withScript = await run("pnpm install");
  expect(withScript).toMatch(/git lfs pull/);
  expect(withScript.indexOf("git lfs pull")).toBeLessThan(withScript.indexOf("pnpm install"));
  expect(await run("")).toMatch(/git lfs pull/);
});

it("runs nothing extra for a repository without Git LFS", async () => {
  const runner = vi.fn(async () => 0);
  const f = await fixture("", runner);
  f.setup.start(true);
  await f.setup.dispose();
  expect(runner).not.toHaveBeenCalled();
});

it.each([false, true])("loads custom tools only when the recipe does not supply them (recipe tools: %s)", async recipeTools => {
  const f = await fixture('node --version && bun --version');
  vi.stubEnv("HOME", f.directory);
  cleanups.push(async () => { vi.unstubAllEnvs(); });
  // Simulate the standard installer paths and an interactive-only bashrc,
  // the shell profile layout used when neither installer changes PATH globally.
  execFileSync("bash", ["-lc", `
    mkdir -p "$HOME/.nvm/versions/node/v99.0.0/bin" "$HOME/.bun/bin"
    printf '#!/bin/sh\\necho v99.0.0\\n' > "$HOME/.nvm/versions/node/v99.0.0/bin/node"
    printf '#!/bin/sh\\necho 99.1.0\\n' > "$HOME/.bun/bin/bun"
    chmod +x "$HOME/.nvm/versions/node/v99.0.0/bin/node" "$HOME/.bun/bin/bun"
    mkdir -p "$HOME/recipe-bin"
    if [[ "$1" = true ]]; then
      printf '#!/bin/sh\\necho recipe-node\\n' > "$HOME/recipe-bin/node"
      printf '#!/bin/sh\\necho recipe-bun\\n' > "$HOME/recipe-bin/bun"
      chmod +x "$HOME/recipe-bin/node" "$HOME/recipe-bin/bun"
    fi
    cat > "$HOME/.nvm/nvm.sh" <<'NVM'
export PATH="$HOME/.nvm/versions/node/v99.0.0/bin:$PATH"
NVM
    cat > "$HOME/.bashrc" <<'BASHRC'
[[ $- == *i* ]] || return
. "$HOME/.nvm/nvm.sh"
export PATH="$HOME/.bun/bin:$PATH"
BASHRC
    printf '. "$HOME/.bashrc"\\nexport PATH="$HOME/recipe-bin"\\n' > "$HOME/.bash_profile"
  `, "install-fixture", String(recipeTools)], { cwd: f.directory, env: { HOME: f.directory, PATH: process.env.PATH } });
  f.setup.start(true);
  expect(await f.setup.outcome()).toBe("succeeded");
  const log = await readFile(join(f.directory, "workspace-setup", `${config.workspace.id}.log`), "utf8");
  expect(log).toContain(recipeTools ? "recipe-node" : "v99.0.0");
  expect(log).toContain(recipeTools ? "recipe-bun" : "99.1.0");
});

it.each([0, 1])("starts the repository's configured run once after successful setup (setup exit %i)", async code => {
  const f = await fixture("");
  const runner = vi.fn<SetupRunner>(async () => code);
  const startRun = vi.fn(async () => {});
  const setup = new WorkspaceSetup({ directory: f.directory, workspace: { ...config.workspace, checkoutPath: f.directory, setup: "setup-command",
    behavior: { auto_run_after_setup: true } }, gitEnvironment: {}, runner, startRun, activity() {} });
  cleanups.push(() => setup.dispose());
  setup.start(true);
  await setup.done();
  setup.start(true);
  await setup.done();
  expect(runner).toHaveBeenCalledTimes(1);
  expect(startRun).toHaveBeenCalledTimes(code ? 0 : 1);
  expect(setup.busy).toBe(false);
});

it("guards a setup rerun across retries, simultaneous requests, a restart and a later run", async () => {
  const f = await fixture("");
  let finish!: (code: number) => void;
  const runner = vi.fn<SetupRunner>(async (_file, _args, options) => {
    options.output(Buffer.from("initial"));
    return 1;
  });
  const startRun = vi.fn(async () => {}), startRunOnCreate = vi.fn(async () => {});
  const create = () => {
    const setup = new WorkspaceSetup({ directory: f.directory, gitEnvironment: {}, runner, startRun, startRunOnCreate,
      workspace: { ...config.workspace, checkoutPath: f.directory, setup: "true", behavior: { auto_run_after_setup: true } }, activity() {} });
    cleanups.push(() => setup.dispose());
    return setup;
  };
  const setup = create();
  setup.start(true);
  await setup.done();
  const status = async () => JSON.parse(await readFile(f.statusPath, "utf8"));
  const initial = Date.parse((await status()).startedAt);
  runner.mockImplementationOnce(async (_file, _args, options) => {
    options.output(Buffer.from("second"));
    return new Promise<number>(resolve => { finish = resolve; });
  });
  const [first, retry] = await Promise.all([setup.rerun(initial), setup.rerun(initial)]);
  expect(first.startedAt).toBeGreaterThan(initial);
  expect(retry).toEqual(first);
  await expect.poll(() => runner.mock.calls.length).toBe(2);
  expect((await status()).state).toBe("running");
  expect(await status()).not.toHaveProperty("exitCode");
  expect((await setup.info()).log).not.toContain("initial");
  await expect(setup.rerun(first.startedAt)).rejects.toMatchObject({ code: "SETUP_BUSY" });
  finish(0);
  await setup.done();
  expect(await setup.info()).toMatchObject({ state: "passed", log: "second" });
  expect(startRun).not.toHaveBeenCalled();
  expect(startRunOnCreate).not.toHaveBeenCalled();
  await setup.dispose();
  const restarted = create();
  restarted.start(false);
  await restarted.done();
  expect(await restarted.rerun(initial)).toEqual(first);
  expect(runner).toHaveBeenCalledTimes(2);
  await restarted.rerun(first.startedAt);
  await restarted.done();
  await expect(restarted.rerun(initial)).rejects.toMatchObject({ code: "SETUP_CHANGED" });
  expect(runner).toHaveBeenCalledTimes(3);
});

it("rechecks startup admission if it begins while a manual rerun reads the prior result", async () => {
  const f = await fixture("true", async () => 0);
  f.setup.start(true);
  await f.setup.done();
  const prior = Date.parse(JSON.parse(await readFile(f.statusPath, "utf8")).startedAt);
  let release!: () => void;
  const admitted = new Promise<void>(resolve => { release = resolve; });
  const runner = vi.fn<SetupRunner>(async () => 0);
  const setup = new WorkspaceSetup({ directory: f.directory, gitEnvironment: {}, runner, onAdmitted: () => admitted,
    workspace: { ...config.workspace, checkoutPath: f.directory, setup: "true" }, activity() {} });
  try {
    const pending = setup.rerun(prior);
    setup.start(true);
    await expect(pending).rejects.toMatchObject({ code: "SETUP_BUSY" });
    expect(runner).not.toHaveBeenCalled();
  } finally {
    release();
    await setup.dispose();
  }
});
