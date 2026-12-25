import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { closeZerosDb, isZerosDbOpen } from "../../db/database";
import { settleBackgroundRemovals } from "../../git/cleanup";
import { getWorkspaceById } from "../../git/state";
import { deleteWorkspace } from "../../git/worktree";
import { callHostAdmin } from "../admin-channel";
import { HostWorkspaceBindings } from "../bindings";
import { HostControllers } from "../controllers";
import { RealHostEnginePort } from "../engine-port";
import { ensureHostIdentity } from "../host-db";
import { runInternalHost } from "../internal-launch";
import { HostRepositories } from "../repositories";
import { SessionMarks } from "../session-marks";
import { openHostProfile } from "../start";
import { HostWorkspaceAdmin } from "../workspace-removal";
import { FULL } from "../../transport/__tests__/remote-host-fixtures";
import { cleanUpHostProcesses, connectController, markFixtureProfile, remoteRequest, REPO_ROOT, spawnHostProcess } from "./host-process-fixtures";
import { itDirectHost, onWindows, profileRoot, windowsTimeout } from "./profile-fixtures";

// Each test makes and opens private Windows profiles through PowerShell, which takes tens of seconds there.
if (onWindows) vi.setConfig({ testTimeout: 240_000 });

const trashRemoval = vi.hoisted(() => ({ fails: false }));
vi.mock("node:fs/promises", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const rm: typeof actual.rm = (target, options) => trashRemoval.fails && /\.zeros-trash-[0-9a-f]{8}$/.test(String(target))
    ? Promise.reject(Object.assign(new Error("permission denied"), { code: "EACCES" })) : actual.rm(target, options);
  return { ...actual, rm };
});

const dirs: string[] = [];
afterEach(async () => {
  await cleanUpHostProcesses();
  // A test that timed out may still hold its profile's database, which would refuse every later open in this process.
  if (isZerosDbOpen()) closeZerosDb();
  // Windows keeps a deleted file busy briefly after its last handle closes.
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const CLI = path.join(REPO_ROOT, "apps", "desktop", "src", "cli.ts");

/** Serves the profile as a real `zeros host start` process, with one controller that may run the fixture agent. */
async function serve(root: string) {
  markFixtureProfile(root);
  const profile = openHostProfile({ root });
  let identity, issued;
  try {
    identity = ensureHostIdentity(profile.hostDb);
    const repositories = new HostRepositories(profile.hostDb, { profileRoot: profile.layout.root, desktopRoots: profile.desktopRoots });
    issued = new HostControllers(profile.hostDb, identity, { repositoryActive: id => repositories.isActive(id) })
      .issue({ repositories: { "repo-1": [...FULL, "edit"] } });
  } finally { profile.release(); }
  const host = await spawnHostProcess([process.execPath, "--import", "tsx", CLI, "host", "start", "--profile", root],
    line => line.startsWith("Zeros host is running"));
  const status = await callHostAdmin(root, { op: "status" });
  if (!status.ok || !("status" in status)) throw new Error("no status");
  const { client, principal } = await connectController(status.status.controllerSocket!, identity, issued);
  expect(await client.call("resume", {})).toMatchObject({ ok: true });
  const stop = async () => {
    client.close();
    expect(await callHostAdmin(root, { op: "stop" })).toEqual({ ok: true, stopping: true });
    expect(await host.exited).toBe(0);
  };
  return { client, principal, stop };
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args], {
    cwd, encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", HOME: "/nonexistent", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  }).trim();
}

/** A host profile with one approved repository and one bound workspace, created by the engine's own path. */
async function hostWithWorkspace() {
  const t = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "host-removal-")));
  dirs.push(t);
  const repo = path.join(t, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "README.md"), "one\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "one");
  const root = profileRoot(path.join(t, "profile"));
  const profile = openHostProfile({ root });
  try {
    const { hostId, profileId } = ensureHostIdentity(profile.hostDb);
    const repositories = new HostRepositories(profile.hostDb, { profileRoot: profile.layout.root, desktopRoots: profile.desktopRoots });
    repositories.approve("repo-1", repo);
    const port = new RealHostEnginePort(repositories, () => {});
    const bindings = new HostWorkspaceBindings(profile.hostDb);
    const operationId = randomUUID(), workspaceId = randomUUID();
    const nativeWorkspaceId = port.allocateNativeWorkspaceId("task");
    bindings.reserve({ operationId, workspaceId, hostId, profileId, repositoryId: "repo-1", nativeWorkspaceId });
    await port.createWorkspace({ operationId, workspaceId, nativeWorkspaceId, repositoryId: "repo-1" });
    const binding = bindings.bindReservation(operationId);
    const ws = getWorkspaceById(nativeWorkspaceId)!;
    return { t, repo, root, binding, checkout: ws.path, branch: ws.branch };
  } finally { profile.release(); }
}

function cli(root: string) {
  const out: string[] = [], err: string[] = [];
  const run = (...args: string[]) => runInternalHost(["workspaces", ...args, "--profile", root], {
    io: { out: line => out.push(line), err: line => err.push(line) },
  });
  const listed = async () => {
    expect(await run("list")).toBe(0);
    return JSON.parse(out.at(-1)!).workspaces as Array<{ workspaceId: string; retired: boolean; removal: string | null }>;
  };
  return { run, out, err, listed };
}

const branches = (repo: string) => git(repo, "for-each-ref", "--format=%(refname:short)", "refs/heads/").split("\n");

describe("removing a retired workspace's checkout", () => {
  it("refuses an active workspace and uncommitted work, then removes the checkout and keeps the branch", async () => {
    const w = await hostWithWorkspace();
    const { run, out, err, listed } = cli(w.root);
    const remove = ["remove", w.binding.workspaceId, "--generation", "1"];
    expect(await run(...remove)).toBe(1);
    expect(err.at(-1)).toContain("Retire it first");
    expect(fs.existsSync(w.checkout)).toBe(true);

    expect(await run("retire", w.binding.workspaceId, "--generation", "1")).toBe(0);
    expect(await run("remove", w.binding.workspaceId, "--generation", "2")).toBe(1);
    fs.writeFileSync(path.join(w.checkout, "notes.txt"), "unsaved\n");
    expect(await run(...remove)).toBe(1);
    expect(err.at(-1)).toContain("uncommitted or untracked changes");
    expect(fs.readFileSync(path.join(w.checkout, "notes.txt"), "utf8")).toBe("unsaved\n");
    expect((await listed())[0]).toMatchObject({ retired: true, removal: null });

    expect(await run(...remove, "--discard-changes")).toBe(0);
    expect(out.at(-1)).toBe("Checkout removed. The branch was kept. Receipts, transcripts and the retired workspace ID remain on this host.");
    expect(fs.existsSync(w.checkout)).toBe(false);
    expect(fs.readdirSync(path.dirname(w.checkout)).filter(name => name.startsWith(".zeros-trash-"))).toEqual([]);
    expect(branches(w.repo)).toContain(w.branch);
    expect(git(w.repo, "worktree", "list", "--porcelain")).not.toContain(w.checkout);
    expect((await listed())[0]).toMatchObject({ workspaceId: w.binding.workspaceId, retired: true, removal: "complete" });
    expect(JSON.stringify(await listed())).not.toContain(w.binding.nativeWorkspaceId);

    expect(await run(...remove, "--discard-changes")).toBe(1);
    expect(err.at(-1)).toContain("already removed");
    expect(fs.readFileSync(path.join(w.repo, "README.md"), "utf8")).toBe("one\n");
  }, windowsTimeout(240_000));

  it.runIf(!onWindows)("ends what an agent left running there under a host that was ended hard", async () => {
    const w = await hostWithWorkspace(), { run } = cli(w.root);
    const marks = new SessionMarks(w.binding.profileId, path.join(w.root, "runtime"));
    // On a Mac by the shell that an agent uses there: /bin/sh reads no start file, and hides its variables.
    const left = spawn(process.platform === "darwin" ? "/bin/zsh" : "/bin/sh", ["-c", "sleep 300; :"],
      { cwd: w.checkout, detached: true, stdio: "ignore", env: { ...process.env, ...marks.variables(marks.create()) } });
    try {
      expect(await run("retire", w.binding.workspaceId, "--generation", "1")).toBe(0);
      expect(left.signalCode).toBeNull();
      expect(await run("remove", w.binding.workspaceId, "--generation", "1")).toBe(0);
      await vi.waitFor(() => expect(left.signalCode).toBe("SIGTERM"), 5_000);
      expect(fs.existsSync(w.checkout)).toBe(false);
    } finally {
      try { process.kill(-left.pid!, "SIGKILL"); } catch { /* It ended. */ }
    }
  }, 60_000);

  it("removes nothing while an agent's command there can't be ended", async () => {
    const binding = { workspaceId: "w", hostId: "h", profileId: "p", generation: 1, nativeWorkspaceId: "n", repositoryId: "r" };
    const removeRetiredCheckout = vi.fn(), endCommands = vi.fn(async () => { throw new Error("still there"); });
    const admin = new HostWorkspaceAdmin({ identity: { hostId: "h", profileId: "p" }, port: { removeRetiredCheckout, reclaimStagedCheckouts: vi.fn() }, endCommands,
      bindings: { retired: () => binding, removal: () => undefined } as unknown as HostWorkspaceBindings });
    expect(await admin.remove("w", 1, { deleteBranch: false, discardChanges: false })).toEqual({ state: "busy" });
    expect(endCommands).toHaveBeenCalledWith("n");
    expect(removeRetiredCheckout).not.toHaveBeenCalled();
  });

  it.each(["fetched", "with Git data of its own", "with a commit that exists only there"])("refuses a checkout whose submodule may hold unsaved work: %s", async kind => {
    const w = await hostWithWorkspace();
    const { run, err } = cli(w.root), library = path.join(w.t, "library"), sub = path.join(w.checkout, "sub");
    fs.mkdirSync(library);
    git(library, "init", "-q", "-b", "main");
    fs.writeFileSync(path.join(library, "file"), "one\n");
    git(library, "add", "file");
    git(library, "commit", "-q", "-m", "one");
    git(w.checkout, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", library, "sub");
    git(w.checkout, "commit", "-q", "-m", "submodule");
    if (kind === "with Git data of its own") {
      const data = git(sub, "rev-parse", "--absolute-git-dir");
      fs.rmSync(path.join(sub, ".git"));
      fs.cpSync(data, path.join(sub, ".git"), { recursive: true });
      git(w.checkout, "config", "--file", path.join(sub, ".git", "config"), "--unset", "core.worktree");
    }
    if (kind.startsWith("with a commit")) {
      git(sub, "commit", "-q", "--allow-empty", "-m", "only here");
      git(w.checkout, "add", "sub");
      git(w.checkout, "commit", "-q", "-m", "names it");
    } else fs.writeFileSync(path.join(sub, "notes"), "unsaved\n");
    expect(await run("retire", w.binding.workspaceId, "--generation", "1")).toBe(0);
    const remove = ["remove", w.binding.workspaceId, "--generation", "1"];
    expect(await run(...remove)).toBe(1);
    expect(err.at(-1)).toContain("uncommitted or untracked changes");
    expect(fs.existsSync(sub)).toBe(true);
    expect(await run(...remove, "--discard-changes")).toBe(0);
    expect(fs.existsSync(w.checkout)).toBe(false);
  }, windowsTimeout(240_000));

  it("deletes the branch only when another branch, tag or remote-tracking ref holds its commits", async () => {
    const w = await hostWithWorkspace();
    const { run, out, err } = cli(w.root);
    fs.writeFileSync(path.join(w.checkout, "feature.txt"), "work\n");
    git(w.checkout, "add", "feature.txt");
    git(w.checkout, "commit", "-q", "-m", "work");
    const tip = git(w.checkout, "rev-parse", "HEAD");
    expect(await run("retire", w.binding.workspaceId, "--generation", "1")).toBe(0);
    const remove = ["remove", w.binding.workspaceId, "--generation", "1", "--delete-branch"];
    expect(await run(...remove)).toBe(1);
    expect(err.at(-1)).toContain("no other branch, tag or remote-tracking branch contains");
    expect(fs.existsSync(path.join(w.checkout, "feature.txt"))).toBe(true);

    git(w.repo, "tag", "kept-work", tip);
    expect(await run(...remove)).toBe(0);
    expect(out.at(-1)).toContain("The branch was deleted.");
    expect(fs.existsSync(w.checkout)).toBe(false);
    expect(branches(w.repo)).not.toContain(w.branch);
    expect(git(w.repo, "rev-parse", "kept-work")).toBe(tip);
  });

  it("finishes an interrupted removal only with its original options", async () => {
    const w = await hostWithWorkspace();
    const { run, err, listed } = cli(w.root);
    expect(await run("retire", w.binding.workspaceId, "--generation", "1")).toBe(0);
    const profile = openHostProfile({ root: w.root });
    try {
      expect(new HostWorkspaceBindings(profile.hostDb).beginRemoval(w.binding, { deleteBranch: false, discardChanges: true })).toBe(true);
      for (const statement of [
        "DELETE FROM remote_workspace_removals",
        "UPDATE remote_workspace_removals SET branch = 'delete'",
        "UPDATE remote_workspace_removals SET state = 'removed'",
        `INSERT INTO remote_workspace_removals (workspace_id, state, branch, discard, started_at) VALUES ('${randomUUID()}', 'removing', 'keep', 0, 1)`,
      ]) expect(() => profile.hostDb.exec(statement)).toThrow();
    } finally { profile.release(); }
    expect((await listed())[0]).toMatchObject({ removal: "pending" });
    expect(await run("remove", w.binding.workspaceId, "--generation", "1")).toBe(1);
    expect(err.at(-1)).toContain("same options");
    expect(fs.existsSync(w.checkout)).toBe(true);
    expect(await run("remove", w.binding.workspaceId, "--generation", "1", "--discard-changes")).toBe(0);
    expect(fs.existsSync(w.checkout)).toBe(false);
    expect((await listed())[0]).toMatchObject({ removal: "complete" });
  });

  it("records an unknown branch outcome when an interrupted removal already deleted the checkout", async () => {
    const w = await hostWithWorkspace();
    const { run, out, listed } = cli(w.root);
    expect(await run("retire", w.binding.workspaceId, "--generation", "1")).toBe(0);
    const options = { deleteBranch: true, discardChanges: false };
    let profile = openHostProfile({ root: w.root });
    try {
      expect(new HostWorkspaceBindings(profile.hostDb).beginRemoval(w.binding, options)).toBe(true);
      await deleteWorkspace({ workspaceId: w.binding.nativeWorkspaceId, includeBranch: false });
      await settleBackgroundRemovals();
    } finally { profile.release(); }
    expect(fs.existsSync(w.checkout)).toBe(false);
    expect(await run("remove", w.binding.workspaceId, "--generation", "1", "--delete-branch")).toBe(0);
    expect(out.at(-1)).toBe("Checkout removed. Receipts, transcripts and the retired workspace ID remain on this host.");
    expect((await listed())[0]).toMatchObject({ removal: "complete" });
    profile = openHostProfile({ root: w.root });
    try {
      expect(new HostWorkspaceBindings(profile.hostDb).removal(w.binding.workspaceId)).toEqual({ state: "removed", ...options, branchRemoved: null });
    } finally { profile.release(); }
    expect(branches(w.repo)).toContain(w.branch);
  });

  it("reports a removal whose moved-aside checkout could not be deleted, and deletes it on rerun", async () => {
    const w = await hostWithWorkspace();
    const { run, out, err, listed } = cli(w.root);
    expect(await run("retire", w.binding.workspaceId, "--generation", "1")).toBe(0);
    const staged = () => fs.readdirSync(path.dirname(w.checkout)).filter(name => name.startsWith(".zeros-trash-"));
    trashRemoval.fails = true;
    try {
      expect(await run("remove", w.binding.workspaceId, "--generation", "1")).toBe(1);
    } finally { trashRemoval.fails = false; }
    expect(err.at(-1)).toBe("Removal started but could not be confirmed. Rerun the same command to finish it.");
    expect(fs.existsSync(w.checkout)).toBe(false);
    expect(staged()).toHaveLength(1);
    expect((await listed())[0]).toMatchObject({ removal: "pending" });

    expect(await run("remove", w.binding.workspaceId, "--generation", "1")).toBe(0);
    expect(out.at(-1)).toBe("Checkout removed. Receipts, transcripts and the retired workspace ID remain on this host.");
    expect(staged()).toEqual([]);
    expect((await listed())[0]).toMatchObject({ removal: "complete" });
    expect(branches(w.repo)).toContain(w.branch);
  });

  it("refuses a workspace whose checkout record disappeared without a recorded removal", async () => {
    const w = await hostWithWorkspace();
    const { run, err, listed } = cli(w.root);
    expect(await run("retire", w.binding.workspaceId, "--generation", "1")).toBe(0);
    const profile = openHostProfile({ root: w.root });
    try {
      await deleteWorkspace({ workspaceId: w.binding.nativeWorkspaceId, includeBranch: false });
      await settleBackgroundRemovals();
    } finally { profile.release(); }
    expect(await run("remove", w.binding.workspaceId, "--generation", "1")).toBe(1);
    expect(err.at(-1)).toBe("This host no longer records a checkout for this workspace. Nothing was removed.");
    expect((await listed())[0]).toMatchObject({ retired: true, removal: null });
  });

  it("removes nothing when the folder at the checkout path is not the managed checkout", async () => {
    const w = await hostWithWorkspace();
    const { run, err } = cli(w.root);
    expect(await run("retire", w.binding.workspaceId, "--generation", "1")).toBe(0);
    const elsewhere = path.join(w.t, "elsewhere");
    fs.renameSync(w.checkout, elsewhere);
    fs.symlinkSync(w.repo, w.checkout);
    expect(await run("remove", w.binding.workspaceId, "--generation", "1", "--discard-changes")).toBe(1);
    expect(err.at(-1)).toContain("could not be verified");
    expect(fs.lstatSync(w.checkout).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(path.join(w.repo, "README.md"), "utf8")).toBe("one\n");
    expect(fs.existsSync(path.join(elsewhere, "README.md"))).toBe(true);
  });

  it("removes a retired workspace of a retired repository but nothing once the repository folder moved", async () => {
    const w = await hostWithWorkspace();
    const second = await hostWithWorkspace();
    const { run } = cli(w.root);
    const retireRepository = (root: string) => {
      const profile = openHostProfile({ root });
      try {
        new HostRepositories(profile.hostDb, { profileRoot: profile.layout.root, desktopRoots: profile.desktopRoots }).retire("repo-1");
      } finally { profile.release(); }
    };
    retireRepository(w.root);
    expect(await run("retire", w.binding.workspaceId, "--generation", "1")).toBe(0);
    expect(await run("remove", w.binding.workspaceId, "--generation", "1")).toBe(0);
    expect(fs.existsSync(w.checkout)).toBe(false);

    const moved = cli(second.root);
    retireRepository(second.root);
    expect(await moved.run("retire", second.binding.workspaceId, "--generation", "1")).toBe(0);
    fs.renameSync(second.repo, second.repo + "-moved");
    fs.mkdirSync(second.repo);
    expect(await moved.run("remove", second.binding.workspaceId, "--generation", "1")).toBe(1);
    expect(moved.err.at(-1)).toContain("could not be verified");
    expect(fs.existsSync(second.checkout)).toBe(true);
  });

  itDirectHost("retires and removes through the running host, never while a turn still runs in the checkout", async () => {
    const w = await hostWithWorkspace();
    let host = await serve(w.root);
    const { run, out, err, listed } = cli(w.root);
    const destination = { kind: "workspace" as const, hostId: host.principal.hostId, workspaceId: w.binding.workspaceId };
    const chatId = randomUUID();
    expect(await host.client.call("operate", remoteRequest(host.principal, "chats.upsert", destination, { chat: { chatId } })))
      .toMatchObject({ ok: true });
    // The fixture agent waits on its permission prompt: the turn outlives the retirement.
    expect(await host.client.call("operate", remoteRequest(host.principal, "AGENT_PROMPT", destination, { chatId, prompt: "fix it" })))
      .toMatchObject({ ok: true });
    await host.client.waitFor(() => host.client.events().some(frame => frame.event.kind === "permission"), 10_000);
    const remove = ["remove", w.binding.workspaceId, "--generation", "1"];
    expect(await run(...remove)).toBe(1);
    expect(err.at(-1)).toContain("Retire it first");
    expect(await run("retire", w.binding.workspaceId, "--generation", "1")).toBe(0);
    expect((await listed())[0]).toMatchObject({ workspaceId: w.binding.workspaceId, retired: true, removal: null });
    expect(await run(...remove)).toBe(1);
    expect(err.at(-1)).toBe("A turn, terminal or another removal is still using this workspace. Nothing was removed. Try again once it ends.");
    expect(fs.existsSync(w.checkout)).toBe(true);
    expect((await listed())[0]).toMatchObject({ removal: null });
    await host.stop();

    host = await serve(w.root);
    fs.writeFileSync(path.join(w.checkout, "notes.txt"), "unsaved\n");
    expect(await run(...remove)).toBe(1);
    expect(err.at(-1)).toContain("uncommitted or untracked changes");
    expect(await run(...remove, "--discard-changes")).toBe(0);
    expect(out.at(-1)).toBe("Checkout removed. The branch was kept. Receipts, transcripts and the retired workspace ID remain on this host.");
    expect(fs.existsSync(w.checkout)).toBe(false);
    expect(fs.readdirSync(path.dirname(w.checkout)).filter(name => name.startsWith(".zeros-trash-"))).toEqual([]);
    expect(branches(w.repo)).toContain(w.branch);
    expect((await listed())[0]).toMatchObject({ removal: "complete" });
    expect(await callHostAdmin(w.root, { op: "status" })).toMatchObject({ ok: true, status: { profileRoot: w.root } });
    await host.stop();
    expect((await listed())[0]).toMatchObject({ removal: "complete" });
    expect(await run(...remove, "--discard-changes")).toBe(1);
    expect(err.at(-1)).toContain("already removed");
  });

  itDirectHost("names a running host that has no admin channel, such as a Relay host, and changes nothing", async () => {
    const w = await hostWithWorkspace();
    markFixtureProfile(w.root);
    const host = await spawnHostProcess(
      [process.execPath, "--import", "tsx", path.join(__dirname, "fixtures", "host-crash-child.ts"), w.root, "settled"], line => line.startsWith("{"));
    const { run, err } = cli(w.root);
    expect(await run("retire", w.binding.workspaceId, "--generation", "1")).toBe(1);
    expect(err.at(-1)).toBe("Another host process holds this profile without an admin channel, such as an older Relay host. Stop it, then rerun this command.");
    host.child.kill("SIGKILL");
    await host.exited;
    expect((await cli(w.root).listed())[0]).toMatchObject({ retired: false });
  });

  it("refuses unknown and repeated flags", async () => {
    const w = await hostWithWorkspace();
    const { run } = cli(w.root);
    for (const extra of [["--force"], ["--delete-branch", "--delete-branch"]])
      expect(await run("remove", w.binding.workspaceId, "--generation", "1", ...extra)).toBe(2);
    expect(await run("retire", w.binding.workspaceId, "--generation", "1", "--delete-branch")).toBe(2);
    expect(fs.existsSync(w.checkout)).toBe(true);
  });
});
