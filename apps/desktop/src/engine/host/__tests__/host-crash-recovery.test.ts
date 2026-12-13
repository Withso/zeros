import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { canonicalRemoteOperationInput, type RemotePrincipal } from "@zeros/protocol/remote-host";
import { setHostGitEnvironment } from "../../git/host-git-environment";
import { listWorkspaceLifecycles } from "../../git/state";
import { HostControllers } from "../controllers";
import { ensureHostIdentity, type HostIdentity } from "../host-db";
import { hostProfileEnv, hostProfileLayout } from "../profile";
import { HostRepositories } from "../repositories";
import { hostServeSteps, serveHost } from "../serve";
import { openHostProfile } from "../start";
import { Client, FULL } from "../../transport/__tests__/remote-host-fixtures";

const repoRoot = path.resolve(__dirname, "../../../../../..");
const CHILD = path.join(__dirname, "fixtures", "host-crash-child.ts");
const ENV_NAMES = [...Object.keys(hostProfileEnv(hostProfileLayout("/x"))), "HOME", "XDG_CONFIG_HOME", "ZEROS_STATE_ROOT", "ZEROS_LOG_DIR"];
const savedEnv = Object.fromEntries(ENV_NAMES.map(name => [name, process.env[name]]));
const dirs: string[] = [];
const children: ChildProcess[] = [];
const stops: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  for (const child of children.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  setHostGitEnvironment(null);
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args], {
    cwd, encoding: "utf8", env: { PATH: process.env.PATH ?? "", HOME: "/nonexistent", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  }).trim();
}

/** A profile with one approved repository and one admitted controller, provisioned while no host runs. */
function provisioned() {
  const t = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "zh-crash-")));
  dirs.push(t);
  const seed = path.join(t, "seed");
  fs.mkdirSync(seed);
  git(seed, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(seed, "README.md"), "x\n");
  git(seed, "add", "README.md");
  git(seed, "commit", "-q", "-m", "x");
  const remote = path.join(t, "remote.git");
  git(t, "clone", "-q", "--bare", seed, remote);
  const repo = path.join(t, "repo");
  git(t, "clone", "-q", remote, repo);
  const profile = path.join(t, "p");
  const opened = openHostProfile({ root: profile });
  try {
    const identity = ensureHostIdentity(opened.hostDb);
    const repositories = new HostRepositories(opened.hostDb, { profileRoot: opened.layout.root, desktopRoots: opened.desktopRoots });
    repositories.approve("web", repo);
    const controllers = new HostControllers(opened.hostDb, identity, { repositoryActive: id => repositories.isActive(id) });
    return { profile, repo, identity, issued: controllers.issue({ repositories: { web: FULL } }) };
  } finally {
    opened.release();
  }
}

/** Starts the real host process and waits until it admits controllers. */
async function spawnHost(profile: string, point: string): Promise<{ child: ChildProcess; socketPath: string; exited: Promise<NodeJS.Signals | number | null> }> {
  const child = spawn(process.execPath, ["--import", "tsx", CHILD, profile, point], { cwd: repoRoot, stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  const exited = new Promise<NodeJS.Signals | number | null>(resolve => child.once("exit", (code, signal) => resolve(signal ?? code)));
  let stdout = "";
  let stderr = "";
  child.stderr!.on("data", chunk => (stderr += chunk));
  const socketPath = await new Promise<string>((resolve, reject) => {
    child.stdout!.on("data", chunk => {
      stdout += chunk;
      const line = stdout.split("\n").find(candidate => candidate.startsWith("{"));
      if (line) resolve((JSON.parse(line) as { socketPath: string }).socketPath);
    });
    void exited.then(code => reject(new Error(`host exited (${String(code)}) before it was ready: ${stderr}`)));
  });
  return { child, socketPath, exited };
}

async function connect(socketPath: string, identity: HostIdentity, issued: { controllerId: string; secret: string }) {
  const client = await Client.connect(socketPath);
  client.send({
    type: "hello", hello: { protocol: "zeros.remote", versions: [1], hostId: identity.hostId, profileId: identity.profileId },
    controllerId: issued.controllerId, credential: issued.secret,
  });
  const welcome = await client.waitFor(frame => frame.type === "welcome", 10_000);
  return { client, principal: welcome.principal as RemotePrincipal };
}

function createRequest(principal: RemotePrincipal, operationId: string, params: Record<string, unknown> = {}) {
  const unsigned = { operationId, principal, destination: { kind: "repository" as const, hostId: principal.hostId, repositoryId: "web" }, operation: "workspace.create" };
  const payloadDigest = createHash("sha256").update(canonicalRemoteOperationInput(unsigned, params)).digest("hex");
  return { request: { ...unsigned, payloadDigest }, params };
}

/** Worktrees Git knows for the repository, besides its main checkout. */
function gitWorktrees(repo: string): string[] {
  return git(repo, "worktree", "list", "--porcelain").split("\n")
    .filter(line => line.startsWith("worktree "))
    .map(line => line.slice("worktree ".length))
    .filter(worktree => worktree !== repo)
    .sort();
}

function branches(repo: string): string[] {
  return git(repo, "for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n").filter(Boolean).sort();
}

/** Each point, with what the dead process left on disk: the journal phase, Git's worktrees and branches, the binding and the receipt. */
const CRASH_POINTS = [
  { point: "prepared", converges: "rolled-back", left: { phase: "prepared", worktrees: 0, branches: 2, bound: false } },
  { point: "branch-created", converges: "rolled-back", left: { phase: "branch-created", worktrees: 1, branches: 2, bound: false } },
  { point: "worktree-created", converges: "rolled-back", left: { phase: "worktree-created", worktrees: 1, branches: 2, bound: false } },
  { point: "work-applied", converges: "bound", left: { phase: "work-applied", worktrees: 1, branches: 2, bound: false } },
  { point: "published", converges: "bound", left: { phase: null, worktrees: 1, branches: 2, bound: false } },
  { point: "bound", converges: "bound", left: { phase: null, worktrees: 1, branches: 2, bound: true } },
] as const;

/** Read-only look at what the killed process committed, before anything restarts. */
function leftBehind(world: ReturnType<typeof provisioned>, operationId: string) {
  const layout = hostProfileLayout(world.profile);
  const engine = new Database(path.join(layout.dataDir, "zeros.db"), { readonly: true });
  const host = new Database(path.join(layout.dataDir, "host.db"), { readonly: true });
  try {
    const journal = engine.prepare("SELECT phase FROM workspace_lifecycle_journal").all() as Array<{ phase: string }>;
    const receipt = host.prepare("SELECT state FROM remote_receipts WHERE operation_id = ?").get(operationId) as { state: string };
    const bound = (host.prepare("SELECT COUNT(*) AS n FROM remote_workspace_bindings").get() as { n: number }).n > 0;
    return {
      phase: journal.length ? journal.map(row => row.phase).join(",") : null,
      worktrees: gitWorktrees(world.repo).length,
      branches: branches(world.repo).length,
      bound,
      receipt: receipt.state,
    };
  } finally {
    engine.close();
    host.close();
  }
}

describe("a host killed during a workspace create", () => {
  for (const { point, converges, left } of CRASH_POINTS) {
    it(`converges after SIGKILL at ${point}: Git and the database agree, and the receipt reports outcome unknown`, async () => {
      const world = provisioned();
      const host = await spawnHost(world.profile, point);
      const { client, principal } = await connect(host.socketPath, world.identity, world.issued);
      const operationId = randomUUID();
      const request = createRequest(principal, operationId);
      client.send({ type: "operate", id: "create", ...request });
      expect(await host.exited).toBe("SIGKILL");
      await client.done;
      expect(client.frames.find(frame => frame.type === "result")).toBeUndefined();
      expect(leftBehind(world, operationId)).toEqual({ ...left, receipt: "accepted" });

      await expectConverged(world, principal, operationId, request, converges, "unknown");
    }, 60_000);
  }

  it("replays the stored outcome when killed after the create settled", async () => {
    const world = provisioned();
    const host = await spawnHost(world.profile, "settled");
    const { client, principal } = await connect(host.socketPath, world.identity, world.issued);
    const operationId = randomUUID();
    const request = createRequest(principal, operationId);
    const created = await client.call("operate", request);
    expect(created).toMatchObject({ ok: true });
    host.child.kill("SIGKILL");
    expect(await host.exited).toBe("SIGKILL");

    await expectConverged(world, principal, operationId, request, "bound", "succeeded", created.result);
  }, 60_000);
});

/**
 * Restarts the profile in this process and checks it converged: no journal
 * left, Git's worktrees and branches match the database's workspaces, the
 * reservation is bound or abandoned, the receipt is settled as expected, the
 * same operation id replays and a changed payload under it is refused.
 */
async function expectConverged(
  world: ReturnType<typeof provisioned>,
  crashed: RemotePrincipal,
  operationId: string,
  request: ReturnType<typeof createRequest>,
  converges: "rolled-back" | "bound",
  receiptState: "unknown" | "succeeded",
  storedResult?: unknown,
) {
  const running = await serveHost(hostServeSteps({ root: world.profile }));
  stops.push(() => running.stop());
  const { db, hostDb } = running.profile;
  expect(running.profile.identity).toEqual(world.identity);

  expect(listWorkspaceLifecycles()).toEqual([]);
  const rows = db.prepare("SELECT id, path, branch FROM workspaces WHERE repo_root = ? AND archived_at IS NULL ORDER BY path")
    .all(world.repo) as Array<{ id: string; path: string; branch: string }>;
  expect(gitWorktrees(world.repo)).toEqual(rows.map(row => row.path));
  expect(branches(world.repo)).toEqual(["main", ...rows.map(row => row.branch)].sort());

  const reservation = hostDb.prepare("SELECT workspace_id, native_workspace_id, abandoned_at FROM remote_workspace_reservations WHERE operation_id = ?")
    .get(operationId) as { workspace_id: string; native_workspace_id: string; abandoned_at: number | null };
  const bindings = hostDb.prepare("SELECT workspace_id, native_workspace_id FROM remote_workspace_bindings").all();
  if (converges === "bound") {
    expect(rows.map(row => row.id)).toEqual([reservation.native_workspace_id]);
    expect(reservation.abandoned_at).toBeNull();
    expect(bindings).toEqual([{ workspace_id: reservation.workspace_id, native_workspace_id: reservation.native_workspace_id }]);
  } else {
    expect(rows).toEqual([]);
    expect(reservation.abandoned_at).not.toBeNull();
    expect(bindings).toEqual([]);
  }
  const receipt = hostDb.prepare("SELECT state FROM remote_receipts WHERE operation_id = ?").get(operationId) as { state: string };
  expect(receipt.state).toBe(receiptState);

  // The same controller, on its unchanged grant, retries over the restarted host.
  const { client, principal } = await connect(running.services.transport.socketPath!, world.identity, world.issued);
  expect(principal).toEqual(crashed);
  const replay = await client.call("operate", request);
  if (receiptState === "unknown") expect(replay).toEqual({ ok: false, reason: "outcome-unknown" });
  else expect(replay).toEqual({ ok: true, result: storedResult, replayed: true });
  expect(await client.call("operate", createRequest(principal, operationId, { prompt: "something else" })))
    .toEqual({ ok: false, reason: "payload-changed" });
  // Nothing ran again: still at most the one workspace.
  expect(gitWorktrees(world.repo)).toEqual(rows.map(row => row.path));
  await client.close();
}
