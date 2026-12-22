import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import { expect, it, vi } from "vitest";
import { hostProfileLayout, hostStateDbFile } from "../../apps/desktop/src/engine/host/profile";
import { HostDirectoryStore } from "../../apps/desktop/src/engine/host/directory-store";
import { loopbackDirectory } from "../../apps/desktop/src/engine/host/__tests__/directory-fixtures";
import { gitServer } from "../../apps/desktop/src/engine/host/__tests__/git-http-fixture";
import { result } from "../../apps/desktop/electron/remote-hosts/__tests__/shared-host-cases";
import { install, localRelay } from "./shared-release.mjs";
import { pairedDevice, portablePeers } from "./shared-peers.mjs";
import { cloneOverSsh } from "./c-ssh.mjs";
import { configure, scriptCases } from "./c-scripts.mjs";
import { liveChat } from "./c-live.mjs";
import { gitCases, paging } from "./c-git.mjs";
import { journeyTrace, phases } from "./c-checks.mjs";

const limit = { timeout: 45_000, interval: 200 };
const windows = process.platform === "win32";

async function enroll(host, identity, devices, cleanup) {
  const machineId = randomUUID(), ownerId = devices[0].accountId;
  const plane = await loopbackDirectory({ ...identity, hostKey: devices[0].hostKey }, {
    revision: 1, maxAgeMs: null, projects: [],
    machine: { machineId, kind: "personal", ownerId, trustedPeople: false, offlineHistory: "prohibited" },
    members: [{ accountId: ownerId, name: "Owner", role: "member", trusted: false, fullTerminal: false, git: null,
      projects: [], devices: devices.map(d => d.controllerKey) }],
  });
  cleanup.push(plane.close);
  const layout = hostProfileLayout(host.profile);
  const db = new Database(hostStateDbFile(layout), { fileMustExist: true });
  try {
    new HostDirectoryStore(db).enroll({ machineId, origin: plane.origin, trust: plane.trust, personalOwner: ownerId }, Date.now());
  } finally { db.close(); }
  return plane;
}

it.runIf(!!process.env.ZEROS_SHARED_RUN)("proves C on a signed standalone host", async () => {
  const root = realpathSync.native(process.env.ZEROS_SHARED_RUN);
  let failed = false;
  const checks = { failures: [] }, cleanup = [], devices = [], commands = [];
  const trace = journeyTrace();
  const save = error => writeFileSync(join(root, "checks.json"), JSON.stringify({ ...checks, failure: trace.failure(error) }), { mode: 0o600 });
  const step = name => { trace.step(name); save(); };
  const mark = (key, value = true) => {
    if (!phases.includes(key) && key !== "ssh") throw Error("Unknown check");
    checks[key] = value;
    step(key === "ssh" ? "open-chat" : key === "publication" ? "enroll" : phases[phases.indexOf(key) + 1] ?? "cleanup");
  };
  try {
    step("installed");
    const host = await install(root, mark, commands);
    cleanup.push(host.model.close);
    host.gitBin = windows ? realpathSync.native(execFileSync(join(process.env.SystemRoot, "System32", "where.exe"), ["git.exe"],
      { env: host.env, cwd: host.folder, timeout: 10_000, encoding: "utf8", windowsHide: true }).split(/\r?\n/)[0]) : "/usr/bin/git";
    for (const [key, value] of [["user.name", "Fixture"], ["user.email", "test@example.invalid"], ["commit.gpgsign", "false"], ["core.longpaths", "true"]])
      host.git("config", key, value);
    writeFileSync(join(host.repo, "shared.txt"), "base\n");
    host.git("add", ".");
    host.git("commit", "-qm", "fixture");
    const publicRoot = join(root, "upstream");
    mkdirSync(publicRoot, { mode: 0o700 });
    const bare = join(publicRoot, "published.git"), source = pathToFileURL(bare).href;
    host.git("clone", "--bare", "--no-local", ".", bare);
    host.git("-C", bare, "config", "http.receivepack", "true");
    const upstream = await gitServer(publicRoot);
    cleanup.push(() => upstream.close());
    const relay = await localRelay(host, cleanup);
    let running = await relay.start("provision");
    const { hostId, profileId } = running.identity;
    await running.admin("approve-repository", { repositoryId: "web", root: host.repo });
    const folder = join(host.folder, "clones");
    if (!windows) mkdirSync(folder, { mode: 0o700 });
    await running.admin("preparation-folder", { folder });
    const roots = new Set([join(host.folder, "first"), join(host.folder, "second")]);
    if (windows || process.env.ZEROS_TEST_PORTABLE_PEER === "1") portablePeers(roots);
    const account = randomUUID();
    for (const dir of roots) {
      mkdirSync(dir, { mode: 0o700 });
      devices.push(trace.watch(await pairedDevice(dir, account, relay, running.admin, [], { sources: [source], capabilities: ["read", "create-workspace"] })));
    }
    const [first, other] = devices;
    await first.connect();
    mark("paired");
    const at = { kind: "host", hostId };
    const prepare = async params => result(await first.operate("repository.prepare", at, params));
    const original = await prepare({ source }), copy = await prepare({ source, cloneAgain: true });
    expect(original.origin).toBe("cloned");
    expect(copy.origin).toBe("cloned");
    expect(copy.repositoryId).not.toBe(original.repositoryId);
    for (const row of [original, copy]) expect(readFileSync(join(folder, row.repositoryId, "shared.txt"), "utf8")).toBe("base\n");
    mark("cloneAgain");
    const { workspaceId } = result(await first.operate("workspace.create", { kind: "repository", hostId, repositoryId: "web" }, {}));
    const dest = { kind: "workspace", hostId, workspaceId };
    const read = async (name, params = {}) => result(await first.read(name, dest, params));
    const change = async (name, params = {}) => result(await first.operate(name, dest, params));
    const { bindingGeneration } = await read("chats.summariesForFolder");
    first.close();
    await relay.stop();
    running = await relay.start("resume", {
      scope: { hostId, profileId, controllerId: first.controllerId, grantEpoch: first.grantEpoch, workspaceId, bindingGeneration, repositoryId: "web" },
      target: { kind: "loopback", port: Number(new URL(upstream.url).port) },
    });
    await first.connect();
    const expectedHead = host.git("rev-parse", "HEAD"), push = { expectedHead, expectedRemote: null, project: "test/published" };
    expect(await change("git.fetch")).toMatchObject({ state: "missing" });
    expect(await change("git.push", push)).toMatchObject({ state: "published", sha: expectedHead });
    expect(await change("git.push", push)).toMatchObject({ state: "conflict", sha: expectedHead });
    expect(await change("git.fetch")).toMatchObject({ state: "fetched", sha: expectedHead });
    mark("publication");
    first.close();
    await relay.stop();
    configure(host);
    const plane = await enroll(host, { hostId, profileId }, devices, cleanup);
    step("resume");
    running = await relay.start("resume");
    await expect.poll(() => plane.asked.some(q => q.after === 1), limit).toBe(true);
    const live = liveChat({ trace, first, dest, bindingGeneration, read, change, host, commands, running, mark });
    for (const device of devices) for (const consent of ["untracked-files", "full-terminal"]) {
      const allow = host.command("host", "grants", consent, "allow", device.controllerId, "--profile", host.profile);
      allow.child.stdin.on("error", () => {});
      allow.child.stdin.end("yes\n");
      const { stdout } = await allow;
      expect(stdout.includes(consent === "full-terminal" ? "Allow a full terminal?" : "Show untracked files?")).toBe(true);
    }
    step("reconnect");
    await first.connect(live.receive);
    await other.connect();
    step("access");
    expect((await read("workspace.access")).may).toMatchObject({ terminal: "full", untrackedFiles: true });
    step("worktree");
    const paths = host.git("worktree", "list", "--porcelain", "-z").split("\0").filter(s => s.startsWith("worktree ")).map(s => realpathSync.native(s.slice(9)));
    expect(paths).toHaveLength(2);
    const cwd = paths[1];
    host.cwd = cwd;
    host.id = hostId;
    const git = (...args) => host.git("-C", cwd, ...args);
    const attempt = async (name, run) => {
      step(name);
      const failure = await trace.attempt(name, run);
      if (failure) {
        checks.failures.push(failure);
        save();
      }
      return !failure;
    };
    const ctx = { host, cwd, git, dest, first, other, running, relay, read, change, commands, mark, step, cleanup, trace, attempt };
    async function ssh() {
      const failure = await trace.ssh(() => cloneOverSsh(ctx, bare, folder));
      if (!failure) return;
      checks.sshFailure = { ...failure, ...running.status() };
      mark("ssh", false);
      checks.sshFailure.hostResponding = await running.admin("review").then(() => true, () => false);
      try {
        first.close();
        await first.connect();
        checks.sshFailure.reconnected = (await first.read("workspace.list")).ok;
      } catch { checks.sshFailure.reconnected = false; }
      Object.assign(checks.sshFailure, running.status());
      step(windows ? "cleanup" : "open-chat");
    }
    if (!windows) await ssh();
    const opened = await attempt("open-chat", live.open);
    if (opened) await attempt("liveHistory", live.history);
    const finished = await attempt("files", () => gitCases(ctx, live.agent));
    if (!finished && checks.failures.at(-1).step === "rebase") {
      // Only the test's own paused rebase, after recording its failure.
      await attempt("rebase", () => {
        if (existsSync(resolve(cwd, git("rev-parse", "--git-path", "rebase-merge")))) git("rebase", "--abort");
      });
    }
    if (opened) await attempt("agentBranch", () => live.branches(git));
    await attempt("paging", () => paging(ctx));
    await attempt("terminal", async () => {
      const proof = randomUUID();
      writeFileSync(join(host.folder, "terminal-proof"), proof + "\n", { flag: "wx", mode: 0o600 });
      const { terminalId } = await change("PTY_CREATE", { cols: 100, rows: 24 });
      try {
        const data = windows ? 'type "%USERPROFILE%\\terminal-proof"\r' : 'cat "$HOME/terminal-proof"\r';
        await change("PTY_WRITE", { terminalId, data });
        await expect.poll(async () => (await read("PTY_LIST", { terminalId })).output.includes(proof),
          { timeout: 12_000, interval: 200 }).toBe(true);
        expect((await other.read("PTY_LIST", dest, { terminalId })).ok).toBe(false);
      } finally {
        await change("PTY_KILL", { terminalId });
      }
      mark("terminal");
    });
    await attempt("setup", async () => { running = await scriptCases(ctx); });
    if (windows) await ssh();
  } catch (error) {
    save(error);
    throw error;
  } finally {
    for (const device of devices) try { device.close(); } catch { failed = true; }
    for (const close of cleanup.reverse()) try { await close(); } catch { failed = true; }
    vi.restoreAllMocks();
  }
  if (failed) throw Error("Cleanup failed");
}, 12 * 60_000);
