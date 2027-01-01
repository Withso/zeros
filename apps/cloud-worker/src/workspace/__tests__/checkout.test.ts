import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import { checkoutGit, cloneMissingCheckout, prepareCheckout } from "../checkout";
import { processStat } from "../../resources/process-stat";
import { config } from "../../__tests__/worker-fixtures";

const run = promisify(execFile);
const directories: string[] = [];
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  for (const dir of directories.splice(0)) await rm(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "worker-checkout-")); directories.push(root);
  const source = join(root, "source"), checkout = join(root, "checkout");
  const git = async (cwd: string, ...args: string[]) => (await run("git", args, { cwd, timeout: 10_000 })).stdout.trim();
  await git(root, "init", "--initial-branch=main", source);
  await writeFile(join(source, "file.txt"), "initial\n");
  await git(source, "add", ".");
  await git(source, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "initial");
  await git(root, "clone", source, checkout);
  const advance = async () => {
    await writeFile(join(source, "file.txt"), "new remote base\n");
    await git(source, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-am", "advance");
    return git(source, "rev-parse", "HEAD");
  };
  return { root, source, checkout, git, advance, workspace: { ...config.workspace, checkoutPath: checkout } };
}

/** Hold a real Git child at one operation, without network access or sleeps
 * standing in for an observed race. The fixture release is an explicit gate. */
async function holdGit(root: string, operation: "fetch" | "merge") {
  const bin = join(root, "bin"), started = join(root, "started"), released = join(root, "released");
  const realGit = (await run("sh", ["-c", "command -v git"])).stdout.trim();
  await mkdir(bin);
  await writeFile(join(bin, "git"), `#!${process.execPath}
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
(async () => {
  if (process.argv[2] === ${JSON.stringify(operation)}) {
    fs.writeFileSync(${JSON.stringify(started)}, String(process.pid));
    while (!fs.existsSync(${JSON.stringify(released)})) await delay(10);
  }
  const child = spawn(${JSON.stringify(realGit)}, process.argv.slice(2), { stdio: 'inherit' });
  child.once('error', () => process.exit(1));
  child.once('exit', code => process.exit(code ?? 1));
})().catch(() => process.exit(1));
`, { mode: 0o700 });
  // Broker wiring only admits GIT_*/GH_* keys; PATH belongs to the worker's
  // runtime environment, so install the fixture there as the real spawn sees it.
  vi.stubEnv("PATH", `${bin}:${process.env.PATH ?? ""}`);
  return {
    entered: () => expect.poll(() => access(started).then(() => true, () => false)).toBe(true),
    release: () => writeFile(released, "released"), pid: async () => Number(await readFile(started, "utf8")) };
}

it("creates from the on-disk base before fetching, then fast-forwards an untouched branch", async () => {
  const { checkout, git, workspace, advance } = await fixture();
  const before = await git(checkout, "rev-parse", "HEAD"), remote = await advance();
  const timing = vi.fn();
  const result = await prepareCheckout(workspace, {}, timing);
  cleanups.push(() => result.refresh?.dispose() ?? Promise.resolve());
  expect(result.createdBranch).toBe(true); expect(result.refresh?.mayFastForward).toBe(true);
  expect(timing.mock.calls.map(([record]) => record.phase)).toEqual(["worker_checkout_switch"]);
  expect(await git(checkout, "branch", "--show-current")).toBe(workspace.branch);
  expect(await git(checkout, "rev-parse", "HEAD")).toBe(before);
  await result.refresh!.start();
  expect(await git(checkout, "rev-parse", "HEAD")).toBe(remote);
  expect(timing.mock.calls.map(([record]) => record.phase)).toEqual(["worker_checkout_switch", "worker_checkout_fetch"]);
});

it("continues an existing source branch under its own name, tracking it, and follows it rather than the base", async () => {
  const { source, checkout, git, workspace, advance } = await fixture();
  const commit = (message: string) => git(source, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", message);
  await git(source, "switch", "-c", "feature/topic"); await commit("topic");
  const topic = await git(source, "rev-parse", "HEAD");
  await git(source, "switch", "main"); await advance();
  const continued = { ...workspace, branch: "feature/topic", baseBranch: "main", sourceExisting: true as const };
  // The clone predates the branch: it is fetched under its own name.
  const result = await prepareCheckout(continued);
  cleanups.push(() => result.refresh?.dispose() ?? Promise.resolve());
  expect(result.createdBranch).toBe(true);
  expect(await git(checkout, "branch", "--show-current")).toBe("feature/topic");
  expect(await git(checkout, "rev-parse", "HEAD")).toBe(topic);
  expect(await git(checkout, "rev-parse", "--abbrev-ref", "feature/topic@{upstream}")).toBe("origin/feature/topic");
  await git(source, "switch", "feature/topic"); await commit("someone else's push");
  const pushed = await git(source, "rev-parse", "HEAD");
  await result.refresh!.start();
  expect(await git(checkout, "rev-parse", "HEAD")).toBe(pushed);
});

it("starts a continued branch from its recorded head and refuses one that is gone", async () => {
  const { source, checkout, git, workspace } = await fixture();
  await git(source, "switch", "-c", "feature/topic");
  await git(source, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "topic");
  const topic = await git(source, "rev-parse", "HEAD");
  await git(checkout, "fetch", "origin");
  const pinned = await prepareCheckout({ ...workspace, branch: "feature/topic", baseBranch: "main", baseCommit: topic, sourceExisting: true });
  cleanups.push(() => pinned.refresh?.dispose() ?? Promise.resolve());
  expect(pinned.refresh?.mayFastForward).toBe(true);
  expect(await git(checkout, "rev-parse", "HEAD")).toBe(topic);
  expect(await git(checkout, "config", "branch.feature/topic.merge")).toBe("refs/heads/feature/topic");
  await expect(prepareCheckout({ ...workspace, branch: "feature/gone", baseBranch: "main", sourceExisting: true }))
    .rejects.toMatchObject({ code: "WORKSPACE_UNAVAILABLE" });
  expect(await git(checkout, "branch", "--list", "feature/gone")).toBe("");
});

async function continuedFixture() {
  const f = await fixture();
  const commit = (cwd: string, message: string) => f.git(cwd, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", message);
  await f.git(f.source, "switch", "-c", "feature/topic"); await commit(f.source, "topic at the build");
  const built = await f.git(f.source, "rev-parse", "HEAD");
  // The Cloud Computer's build left a local branch with the continued name in its snapshot.
  await f.git(f.checkout, "fetch", "origin"); await f.git(f.checkout, "switch", "-c", "feature/topic", "origin/feature/topic");
  await commit(f.source, "pushed after the build");
  const pushed = await f.git(f.source, "rev-parse", "HEAD");
  await f.git(f.source, "switch", "main");
  return { ...f, commit, built, pushed, continued: { ...f.workspace, branch: "feature/topic", baseBranch: "main", sourceExisting: true as const } };
}

it("moves a continued branch inherited from the build to the source head on the workspace's first boot", async () => {
  const { checkout, git, continued, pushed } = await continuedFixture();
  await git(checkout, "branch", "--unset-upstream", "feature/topic");
  const result = await prepareCheckout(continued, {}, undefined, { owned: false });
  cleanups.push(() => result.refresh?.dispose() ?? Promise.resolve());
  expect(await git(checkout, "rev-parse", "HEAD")).toBe(pushed);
  expect(await git(checkout, "rev-parse", "--abbrev-ref", "feature/topic@{upstream}")).toBe("origin/feature/topic");
});

it("never moves a resumed or dirty continued branch, and repairs only a missing upstream", async () => {
  const { checkout, git, continued, built, commit } = await continuedFixture();
  await commit(checkout, "the workspace's own work");
  const own = await git(checkout, "rev-parse", "HEAD");
  await git(checkout, "branch", "--unset-upstream", "feature/topic");
  // Resumed (a restore or a rebuild that kept the worker's state): its upstream comes back, its commit stays.
  const resumed = await prepareCheckout(continued, {}, undefined, { owned: true });
  cleanups.push(() => resumed.refresh?.dispose() ?? Promise.resolve());
  expect(await git(checkout, "rev-parse", "HEAD")).toBe(own);
  expect(await git(checkout, "rev-parse", "--abbrev-ref", "feature/topic@{upstream}")).toBe("origin/feature/topic");
  // An upstream the person changed is theirs.
  await git(checkout, "branch", "--set-upstream-to=origin/main", "feature/topic");
  const changed = await prepareCheckout(continued, {}, undefined, { owned: true });
  cleanups.push(() => changed.refresh?.dispose() ?? Promise.resolve());
  expect(await git(checkout, "rev-parse", "--abbrev-ref", "feature/topic@{upstream}")).toBe("origin/main");
  // Unowned but holding unpublished work, or dirty: left alone.
  const unpublished = await prepareCheckout(continued, {}, undefined, { owned: false });
  cleanups.push(() => unpublished.refresh?.dispose() ?? Promise.resolve());
  expect(await git(checkout, "rev-parse", "HEAD")).toBe(own);
  await git(checkout, "reset", "--hard", built);
  await writeFile(join(checkout, "file.txt"), "uncommitted\n");
  const dirty = await prepareCheckout(continued, {}, undefined, { owned: false });
  cleanups.push(() => dirty.refresh?.dispose() ?? Promise.resolve());
  expect(await git(checkout, "rev-parse", "HEAD")).toBe(built);
  expect(await readFile(join(checkout, "file.txt"), "utf8")).toBe("uncommitted\n");
});

it("ignores a pinned commit that is not the continued branch's, as an older control plane could record", async () => {
  const { checkout, git, continued, pushed } = await continuedFixture();
  await git(checkout, "switch", "main"); await git(checkout, "branch", "-D", "feature/topic");
  const target = await git(checkout, "rev-parse", "origin/main");
  const result = await prepareCheckout({ ...continued, baseCommit: target });
  cleanups.push(() => result.refresh?.dispose() ?? Promise.resolve());
  expect(await git(checkout, "branch", "--show-current")).toBe("feature/topic");
  expect(await git(checkout, "rev-parse", "HEAD")).not.toBe(target);
  await result.refresh!.start();
  expect(await git(checkout, "rev-parse", "HEAD")).toBe(pushed);
});

it("starts from the recorded head when the source was rewound behind the snapshot's cached tip", async () => {
  const { source, checkout, git, continued, commit } = await continuedFixture();
  // The snapshot's origin/feature/topic is a child of the recorded head, which someone force-pushed GitHub back to.
  await git(checkout, "fetch", "origin");
  await git(checkout, "switch", "main"); await git(checkout, "branch", "-D", "feature/topic");
  const cached = await git(checkout, "rev-parse", "origin/feature/topic");
  const rewound = await git(checkout, "rev-parse", "origin/feature/topic~1");
  await git(source, "update-ref", "refs/heads/feature/topic", rewound);
  const result = await prepareCheckout({ ...continued, baseCommit: rewound });
  cleanups.push(() => result.refresh?.dispose() ?? Promise.resolve());
  expect(cached).not.toBe(rewound);
  expect(await git(checkout, "rev-parse", "HEAD")).toBe(rewound);
  expect(await git(checkout, "rev-parse", "origin/feature/topic")).toBe(rewound);
  await commit(checkout, "on the rewound branch");
  expect(await git(checkout, "merge-base", "--is-ancestor", cached, "HEAD").then(() => true, () => false)).toBe(false);
});

it("opens an empty remote on the workspace branch without creating any commit", async () => {
  const root = await mkdtemp(join(tmpdir(), "worker-unborn-")); directories.push(root);
  const source = join(root, "source"), checkout = join(root, "checkout");
  await run("git", ["init", "--bare", "--initial-branch=trunk", source]);
  await run("git", ["clone", "--", source, checkout]);
  const result = await prepareCheckout({ ...config.workspace, baseBranch: "trunk", checkoutPath: checkout });
  expect(result.createdBranch).toBe(true);
  expect((await run("git", ["symbolic-ref", "--short", "HEAD"], { cwd: checkout })).stdout.trim()).toBe(config.workspace.branch);
  expect((await run("git", ["show-ref"], { cwd: checkout }).catch(error => error)).code).toBe(1);
  expect((await run("git", ["status", "--porcelain"], { cwd: checkout })).stdout).toBe("");
});

it("wakes an unborn workspace after another workspace publishes without touching local work", async () => {
  const root = await mkdtemp(join(tmpdir(), "worker-unborn-wake-")); directories.push(root);
  const { source, git } = await fixture();
  const checkout = join(root, "checkout");
  await git(root, "init", "--initial-branch=workspace/fixture", checkout);
  const workspace = { ...config.workspace, branch: "workspace/fixture", checkoutPath: checkout };
  await git(checkout, "remote", "add", "origin", source);
  await writeFile(join(checkout, "local.txt"), "local work\n");
  await git(checkout, "add", "local.txt");
  const result = await prepareCheckout(workspace);
  expect(result.createdBranch).toBe(false);
  expect(await git(checkout, "status", "--porcelain")).toBe("A  local.txt");
  expect(await git(checkout, "symbolic-ref", "--short", "HEAD")).toBe(workspace.branch);
  await expect(git(checkout, "rev-parse", "--verify", "HEAD")).rejects.toThrow();
});

it("fetches a published base before using an empty Cloud snapshot for a new workspace", async () => {
  const root = await mkdtemp(join(tmpdir(), "worker-unborn-snapshot-")); directories.push(root);
  const { source, git } = await fixture();
  const checkout = join(root, "checkout");
  await git(root, "init", "--initial-branch=main", checkout);
  const workspace = { ...config.workspace, checkoutPath: checkout, baseCommit: await git(source, "rev-parse", "HEAD") };
  await git(checkout, "remote", "add", "origin", source);
  const result = await prepareCheckout(workspace);
  expect(result.createdBranch).toBe(true);
  expect(await git(checkout, "rev-parse", "HEAD")).toBe(workspace.baseCommit);
  expect(await git(checkout, "symbolic-ref", "--short", "HEAD")).toBe(workspace.branch);
});

it("uses a locally present baseCommit and never advances it after fetching", async () => {
  const { checkout, git, workspace, advance } = await fixture();
  const baseCommit = await git(checkout, "rev-parse", "HEAD"), remote = await advance();
  await git(checkout, "fetch", "origin");
  expect(await git(checkout, "rev-parse", "origin/main")).toBe(remote);
  const result = await prepareCheckout({ ...workspace, baseCommit });
  cleanups.push(() => result.refresh?.dispose() ?? Promise.resolve());
  expect(result.refresh?.mayFastForward).toBe(false);
  expect(await git(checkout, "rev-parse", "HEAD")).toBe(baseCommit);
  await result.refresh!.start();
  expect(await git(checkout, "rev-parse", "origin/main")).toBe(remote);
  expect(await git(checkout, "rev-parse", "HEAD")).toBe(baseCommit);
});

it("keeps a detached checkout intact when it no longer matches the restored head", async () => {
  const { checkout, git, workspace, advance } = await fixture();
  const base = await git(checkout, "rev-parse", "HEAD");
  const newer = await advance();
  await git(checkout, "fetch", "origin");
  await git(checkout, "update-ref", "refs/zeros/restored-head", base);
  await git(checkout, "switch", "--detach", newer);

  await expect(prepareCheckout({ ...workspace, baseCommit: base })).rejects.toMatchObject({ code: "WORKSPACE_UNAVAILABLE" });
  expect(await git(checkout, "rev-parse", "HEAD")).toBe(newer);
  expect(await git(checkout, "branch", "--list", workspace.branch)).toBe("");
  expect(await git(checkout, "rev-parse", "refs/zeros/restored-head")).toBe(base);
});

it("falls back to the on-disk base when baseCommit is missing locally", async () => {
  const { checkout, git, workspace, advance } = await fixture();
  const before = await git(checkout, "rev-parse", "HEAD"), remote = await advance();
  const result = await prepareCheckout({ ...workspace, baseCommit: "a".repeat(40) });
  cleanups.push(() => result.refresh?.dispose() ?? Promise.resolve());
  expect(result.refresh?.mayFastForward).toBe(true);
  expect(await git(checkout, "rev-parse", "HEAD")).toBe(before);
  await result.refresh!.start();
  expect(await git(checkout, "rev-parse", "HEAD")).toBe(remote);
});

it("switches to an existing workspace branch without fetching or moving its work", async () => {
  const { checkout, git, workspace, advance } = await fixture();
  await git(checkout, "switch", "-c", workspace.branch);
  await writeFile(join(checkout, "local.txt"), "uncommitted\n");
  const before = await git(checkout, "rev-parse", "HEAD");
  const remote = await advance(), result = await prepareCheckout(workspace);
  cleanups.push(() => result.refresh?.dispose() ?? Promise.resolve());
  expect(result.createdBranch).toBe(false); expect(result.refresh?.mayFastForward).toBe(false);
  expect(await git(checkout, "rev-parse", "origin/main")).toBe(before);
  await result.refresh!.start();
  expect(await git(checkout, "rev-parse", "origin/main")).toBe(remote);
  expect(await git(checkout, "rev-parse", "HEAD")).toBe(before);
  expect(await git(checkout, "status", "--porcelain")).toContain("?? local.txt");
});

it.each(["commit", "edit", "stage", "branch", "activity"])("does not fast-forward after %s", async change => {
  const { checkout, git, workspace, advance } = await fixture();
  const remote = await advance(), result = await prepareCheckout(workspace);
  cleanups.push(() => result.refresh?.dispose() ?? Promise.resolve());
  if (change === "edit" || change === "stage" || change === "commit") {
    await writeFile(join(checkout, "file.txt"), "owned work\n");
    if (change === "stage") await git(checkout, "add", "file.txt");
    if (change === "commit") await git(checkout, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-am", "owned");
  } else if (change === "branch") await git(checkout, "switch", "main");
  else await result.refresh!.touch();
  const before = await git(checkout, "rev-parse", "HEAD"), status = await git(checkout, "status", "--porcelain");
  await result.refresh!.start();
  expect(await git(checkout, "rev-parse", "origin/main")).toBe(remote);
  expect(await git(checkout, "rev-parse", "HEAD")).toBe(before);
  expect(await git(checkout, "status", "--porcelain")).toBe(status);
  if (["edit", "stage", "commit"].includes(change)) expect(await readFile(join(checkout, "file.txt"), "utf8")).toBe("owned work\n");
});

it("preserves unrelated untracked files during an otherwise safe fast-forward", async () => {
  const { checkout, git, workspace, advance } = await fixture();
  const remote = await advance(), result = await prepareCheckout(workspace);
  cleanups.push(() => result.refresh?.dispose() ?? Promise.resolve());
  await writeFile(join(checkout, "local.txt"), "retained\n");
  await result.refresh!.start();
  expect(await git(checkout, "rev-parse", "HEAD")).toBe(remote);
  expect(await readFile(join(checkout, "local.txt"), "utf8")).toBe("retained\n");
});

it.each([false, true])("a failed fetch leaves the %s existing branch available", async existing => {
  const { root, checkout, git, workspace } = await fixture();
  if (existing) await git(checkout, "switch", "-c", workspace.branch);
  await git(checkout, "remote", "set-url", "origin", join(root, "missing"));
  const before = await git(checkout, "rev-parse", "HEAD"), result = await prepareCheckout(workspace);
  cleanups.push(() => result.refresh?.dispose() ?? Promise.resolve());
  await expect(result.refresh!.start()).resolves.toBeUndefined();
  expect(await git(checkout, "rev-parse", "HEAD")).toBe(before);
  expect(await git(checkout, "branch", "--show-current")).toBe(workspace.branch);
});

/** Records each Git subcommand the worker runs, delegating to the real Git. */
async function logGit(root: string) {
  const bin = join(root, "log-bin"), log = join(root, "git.log");
  const realGit = (await run("sh", ["-c", "command -v git"])).stdout.trim();
  await mkdir(bin);
  await writeFile(join(bin, "git"), `#!${process.execPath}
const fs = require('node:fs');
const { spawn } = require('node:child_process');
fs.appendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(" ") + "\\n");
const child = spawn(${JSON.stringify(realGit)}, process.argv.slice(2), { stdio: 'inherit' });
child.once('error', () => process.exit(1));
child.once('exit', code => process.exit(code ?? 1));
`, { mode: 0o700 });
  vi.stubEnv("PATH", `${bin}:${process.env.PATH ?? ""}`);
  return async () => (await readFile(log, "utf8").catch(() => "")).split("\n").filter(Boolean);
}

it("does not refresh the index with a no-op switch when the workspace branch is already checked out", async () => {
  const { root, checkout, git, workspace } = await fixture();
  await git(checkout, "switch", "-c", workspace.branch);
  const commands = await logGit(root);
  const result = await prepareCheckout(workspace);
  cleanups.push(() => result.refresh?.dispose() ?? Promise.resolve());
  expect(result.createdBranch).toBe(false);
  expect((await commands()).filter(command => command.startsWith("switch"))).toEqual([]);
  expect(await git(checkout, "symbolic-ref", "--short", "HEAD")).toBe(workspace.branch);
});

it("still switches to an existing workspace branch that is not checked out", async () => {
  const { root, checkout, git, workspace } = await fixture();
  await git(checkout, "switch", "-c", workspace.branch);
  await git(checkout, "switch", "main");
  const commands = await logGit(root);
  const result = await prepareCheckout(workspace);
  cleanups.push(() => result.refresh?.dispose() ?? Promise.resolve());
  expect((await commands()).filter(command => command.startsWith("switch"))).toEqual([`switch -- ${workspace.branch}`]);
  expect(await git(checkout, "symbolic-ref", "--short", "HEAD")).toBe(workspace.branch);
});

it("wakes on the branch an agent left checked out with uncommitted work, never switching back over it", async () => {
  const { root, checkout, git, workspace } = await fixture();
  await git(checkout, "switch", "-c", workspace.branch);
  await git(checkout, "switch", "-c", "agent/topic");
  await writeFile(join(checkout, "file.txt"), "agent commit\n");
  await git(checkout, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-am", "agent work");
  // Git refuses to switch to the stored branch over this edit; the wake must not depend on that switch.
  await writeFile(join(checkout, "file.txt"), "uncommitted agent edit\n");
  const head = await git(checkout, "rev-parse", "HEAD"), commands = await logGit(root);
  const result = await prepareCheckout(workspace);
  cleanups.push(() => result.refresh?.dispose() ?? Promise.resolve());
  expect(result).toMatchObject({ createdBranch: false, keptBranch: true });
  expect(result.refresh?.mayFastForward).toBe(false);
  expect((await commands()).filter(command => command.startsWith("switch"))).toEqual([]);
  expect(await git(checkout, "symbolic-ref", "--short", "HEAD")).toBe("agent/topic");
  expect(await git(checkout, "rev-parse", "HEAD")).toBe(head);
  expect(await readFile(join(checkout, "file.txt"), "utf8")).toBe("uncommitted agent edit\n");
});

it("keeps a clean agent branch holding commits the stored branch lacks, for new and continued workspaces", async () => {
  const { checkout, git, workspace, continued, commit } = await continuedFixture();
  for (const target of [workspace, continued]) {
    await git(checkout, "switch", "-C", target.branch, "origin/main");
    await git(checkout, "switch", "-C", "agent/topic");
    await commit(checkout, "agent work");
    const head = await git(checkout, "rev-parse", "HEAD");
    const result = await prepareCheckout(target, {}, undefined, target.sourceExisting ? { owned: true } : {});
    cleanups.push(() => result.refresh?.dispose() ?? Promise.resolve());
    expect(result).toMatchObject({ createdBranch: false, keptBranch: true });
    expect(await git(checkout, "symbolic-ref", "--short", "HEAD")).toBe("agent/topic");
    expect(await git(checkout, "rev-parse", "HEAD")).toBe(head);
  }
});

it("keeps an agent branch with work after the stored branch was deleted, once this workspace owns the disk", async () => {
  const { checkout, git, workspace } = await fixture();
  await git(checkout, "switch", "-c", "agent/renamed");
  await writeFile(join(checkout, "file.txt"), "uncommitted agent edit\n");
  const result = await prepareCheckout(workspace, {}, undefined, { owned: true, resumed: true });
  cleanups.push(() => result.refresh?.dispose() ?? Promise.resolve());
  expect(result).toMatchObject({ createdBranch: false, keptBranch: true });
  expect(await git(checkout, "symbolic-ref", "--short", "HEAD")).toBe("agent/renamed");
  expect(await git(checkout, "branch", "--list", workspace.branch)).toBe("");
});

it("still creates the workspace branch over a dirty build checkout on a first boot", async () => {
  const { checkout, git, workspace } = await fixture();
  // A build's install step may leave a tracked file changed; that is not this workspace's work.
  await writeFile(join(checkout, "file.txt"), "build edit\n");
  const result = await prepareCheckout(workspace);
  cleanups.push(() => result.refresh?.dispose() ?? Promise.resolve());
  expect(result).toMatchObject({ createdBranch: true });
  expect(result).not.toHaveProperty("keptBranch");
  expect(await git(checkout, "symbolic-ref", "--short", "HEAD")).toBe(workspace.branch);
});

it.each([false, true])("moves a dirty build checkout that holds another workspace's state onto a new branch (stored branch exists: %s)", async exists => {
  const { checkout, git, workspace } = await fixture();
  if (exists) { await git(checkout, "switch", "-c", workspace.branch); await git(checkout, "switch", "-c", "build/default"); }
  else await git(checkout, "switch", "-c", "build/default");
  await writeFile(join(checkout, "file.txt"), "build edit\n");
  // The worker state path is shared by every workspace: a disk with state that is not this workspace's is not a resume.
  const result = await prepareCheckout(workspace, {}, undefined, { owned: true, resumed: false });
  cleanups.push(() => result.refresh?.dispose() ?? Promise.resolve());
  expect(result).not.toHaveProperty("keptBranch");
  expect(await git(checkout, "symbolic-ref", "--short", "HEAD")).toBe(workspace.branch);
  expect(await readFile(join(checkout, "file.txt"), "utf8")).toBe("build edit\n");
});

it("names the failing Git step and a closed reason, never Git's output, when a checkout step fails", async () => {
  const { checkout, git, workspace } = await fixture();
  await git(checkout, "switch", "-c", workspace.branch);
  await writeFile(join(checkout, "file.txt"), "stored branch\n");
  await git(checkout, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-am", "stored work");
  await git(checkout, "switch", "main");
  // First boot of a continued branch (not owned): an unpublished tip is left alone, and the switch to it is refused.
  await writeFile(join(checkout, "file.txt"), "private-canary\n");
  const failure = await prepareCheckout({ ...workspace, sourceExisting: true }, {}, undefined, { owned: false }).then(() => undefined, (error: unknown) => error);
  expect(failure).toMatchObject({ code: "WORKSPACE_UNAVAILABLE", checkoutFailure: { step: "switch", reason: "local_changes" } });
  expect(JSON.stringify(failure) + String((failure as Error).message)).not.toContain("private-canary");
  expect(JSON.stringify(failure)).not.toContain("file.txt");
  expect(await readFile(join(checkout, "file.txt"), "utf8")).toBe("private-canary\n");
});

it("admits activity while fetch is held and never fast-forwards after it", async () => {
  const { root, checkout, git, workspace, advance } = await fixture();
  const remote = await advance(), held = await holdGit(root, "fetch");
  const preparing = prepareCheckout(workspace);
  cleanups.push(async () => { await held.release(); await (await preparing).refresh?.dispose(); });
  const winner = await Promise.race([preparing.then(result => ({ result })), held.entered().then(() => ({ fetchBeforeReady: true }))]);
  expect(winner).toHaveProperty("result");
  if (!("result" in winner)) return;
  const result = winner.result;
  const before = await git(checkout, "rev-parse", "HEAD"), refresh = result.refresh!.start();
  await held.entered();
  await result.refresh!.touch(); // Must not wait behind the held network step.
  expect(await git(checkout, "rev-parse", "HEAD")).toBe(before);
  await held.release(); await refresh;
  expect(await git(checkout, "rev-parse", "origin/main")).toBe(remote);
  expect(await git(checkout, "rev-parse", "HEAD")).toBe(before);
});

it("joins an already admitted fast-forward before admitting work", async () => {
  const { root, checkout, git, workspace, advance } = await fixture();
  const remote = await advance(), held = await holdGit(root, "merge"), result = await prepareCheckout(workspace);
  cleanups.push(() => result.refresh?.dispose() ?? Promise.resolve());
  const refresh = result.refresh!.start(); await held.entered();
  let admitted = false;
  const activity = result.refresh!.touch().then(() => { admitted = true; });
  await Promise.resolve(); expect(admitted).toBe(false);
  await held.release(); await Promise.all([refresh, activity]);
  expect(admitted).toBe(true); expect(await git(checkout, "rev-parse", "HEAD")).toBe(remote);
});

it("cancels and joins a held Git child before Stop completes", async () => {
  const { root, workspace } = await fixture(), held = await holdGit(root, "fetch");
  const preparing = prepareCheckout(workspace);
  cleanups.push(async () => { await held.release(); await (await preparing).refresh?.dispose(); });
  const winner = await Promise.race([preparing.then(result => ({ result })), held.entered().then(() => ({ fetchBeforeReady: true }))]);
  expect(winner).toHaveProperty("result");
  if (!("result" in winner)) return;
  const result = winner.result;
  const refresh = result.refresh!.start(); await held.entered();
  const pid = await held.pid();
  await result.refresh!.dispose(); await refresh;
  expect(() => process.kill(pid, 0)).toThrow();
});

it("rejects option-like and invalid branch names before invoking checkout", async () => {
  const { checkout, git, workspace } = await fixture();
  for (const branch of ["--force", "main~1", "../outside"]) await expect(prepareCheckout({ ...workspace, branch })).rejects.toThrow();
  expect(await git(checkout, "branch", "--show-current")).toBe("main");
});

it("clones a repository that is not on disk, then prepares its branch; leaves a checkout alone and never clones over other files", async () => {
  const f = await fixture();
  const missing = { ...f.workspace, checkoutPath: join(f.root, "project", "web"), branch: "zeros/app", baseBranch: "main" };
  expect(await cloneMissingCheckout(missing, "withso/web", {}, f.source)).toBe(true);
  expect(await readFile(join(missing.checkoutPath, "file.txt"), "utf8")).toBe("initial\n");
  await expect(prepareCheckout(missing)).resolves.toMatchObject({ createdBranch: true });
  expect(await f.git(missing.checkoutPath, "branch", "--show-current")).toBe("zeros/app");
  expect(await f.git(missing.checkoutPath, "status", "--porcelain")).toBe("");
  // Present: untouched, even when the origin moved.
  await f.advance();
  expect(await cloneMissingCheckout(missing, "withso/web", {}, f.source)).toBe(false);
  expect(await readFile(join(missing.checkoutPath, "file.txt"), "utf8")).toBe("initial\n");
  // A folder holding anything else is never cloned over.
  const occupied = { ...missing, checkoutPath: join(f.root, "project", "docs") };
  await mkdir(occupied.checkoutPath, { recursive: true }); await writeFile(join(occupied.checkoutPath, "notes.txt"), "mine\n");
  await expect(cloneMissingCheckout(occupied, "withso/docs", {}, f.source)).rejects.toThrow(/already holds other files/);
  expect(await readFile(join(occupied.checkoutPath, "notes.txt"), "utf8")).toBe("mine\n");
  // Only a GitHub owner/name.
  for (const name of ["../etc", "withso/..", "withso", "-x/y"])
    await expect(cloneMissingCheckout({ ...missing, checkoutPath: join(f.root, "x") }, name, {}, f.source)).rejects.toThrow(/Invalid repository/);
  // A name may start with a dot, like .github.
  expect(await cloneMissingCheckout({ ...missing, checkoutPath: join(f.root, "dot") }, "withso/.github", {}, f.source)).toBe(true);
  // A clone that fails says so without a path or Git's text.
  await expect(cloneMissingCheckout({ ...missing, checkoutPath: join(f.root, "y") }, "withso/y", {}, join(f.root, "absent")))
    .rejects.toThrow("This repository could not be cloned. Check that its GitHub connection can read it.");
});

it("names a missing checkout folder as missing, never as an invalid branch name", async () => {
  const { root, workspace } = await fixture();
  // A fork whose archive lacked its checkout: nothing at the path.
  await expect(prepareCheckout({ ...workspace, checkoutPath: join(root, "absent") })).rejects.toMatchObject({ code: "CHECKOUT_MISSING" });
  await writeFile(join(root, "a-file"), "not a folder\n");
  await expect(prepareCheckout({ ...workspace, checkoutPath: join(root, "a-file") })).rejects.toMatchObject({ code: "CHECKOUT_MISSING" });
});

it("ends on Stop all that Git started, also when Git itself has ended", async () => {
  const { root } = await fixture(), at = (pid: number) => processStat(pid)?.state ?? "gone";
  const written = async (name: string) => Number(await readFile(join(root, name), "utf8").catch(() => ""));
  for (const [name, after] of [["with", "wait"], ["without", "kill -9 $PPID"]] as const) {
    const stop = new AbortController();
    const run = checkoutGit(root, {})(["-c", `alias.long=!cd '${root}' && { sleep 60 & echo $! > ${name}; echo $PPID > ${name}-git; ${after}; }`, "long"], stop.signal);
    await Promise.all([expect(run).rejects.toThrow("Git command failed."), (async () => {
      await expect.poll(() => written(`${name}-git`)).toBeGreaterThan(0);
      if (name === "without") await expect.poll(async () => at(await written("without-git"))).toBe("gone");
      expect(at(await written(name))).toBe("S");
      stop.abort();
    })()]);
    await expect.poll(async () => at(await written(name))).toMatch(/^(Z|X|gone)$/);
  }
});
