// Shared fixtures for tests that run a host as a real child process: a
// profile provisioned while no host runs, the child itself, and a controller
// that speaks to it over the profile's Unix socket.

import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { canonicalRemoteOperationInput, type RemoteCapability, type RemoteDestination, type RemotePrincipal } from "@zeros/protocol/remote-host";
import { setHostGitEnvironment } from "../../git/host-git-environment";
import { HostControllers } from "../controllers";
import { ensureHostIdentity, type HostIdentity } from "../host-db";
import { hostProfileEnv, hostProfileLayout } from "../profile";
import { HostRepositories } from "../repositories";
import { openHostProfile } from "../start";
import { markHostFixtureProfile } from "../device-key-store";
import { Client, FULL } from "../../transport/__tests__/remote-host-fixtures";
import { onWindows, profileRoot } from "./profile-fixtures";

export const REPO_ROOT = path.resolve(__dirname, "../../../../../..");

const ENV_NAMES = [...Object.keys(hostProfileEnv(hostProfileLayout("/x"))), "HOME", "XDG_CONFIG_HOME", "ZEROS_STATE_ROOT", "ZEROS_LOG_DIR"];
const savedEnv = Object.fromEntries(ENV_NAMES.map(name => [name, process.env[name]]));
const dirs: string[] = [];
const children: ChildProcess[] = [];
const stops: Array<() => Promise<void>> = [];

/** Registers an in-process host to stop after the test. */
export function stopAfterTest(stop: () => Promise<void>): void {
  stops.push(stop);
}

/** Call from afterEach: stops in-process hosts, kills children, restores the environment and removes temp folders. */
export async function cleanUpHostProcesses(): Promise<void> {
  for (const stop of stops.splice(0)) await stop();
  for (const child of children.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  setHostGitEnvironment(null);
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  // Windows keeps a folder for as long as a program that was ended still holds a file in it.
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true, ...(onWindows && { maxRetries: 40, retryDelay: 100 }) });
}

export function tempDir(prefix: string): string {
  // Windows TEMP can be an 8.3 alias, which the host and Git expand.
  const t = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  dirs.push(t);
  return t;
}

/** Git run by the test itself, with no personal configuration at all. */
export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args], {
    cwd, encoding: "utf8", env: { PATH: process.env.PATH ?? "", HOME: "/nonexistent", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  }).trim();
}

/** Worktrees Git knows for the repository, besides its main checkout. */
export function gitWorktrees(repo: string): string[] {
  return git(repo, "worktree", "list", "--porcelain").split("\n")
    .filter(line => line.startsWith("worktree "))
    .map(line => path.normalize(line.slice("worktree ".length)))
    .filter(worktree => worktree !== repo)
    .sort();
}

export function branches(repo: string): string[] {
  return git(repo, "for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n").filter(Boolean).sort();
}

export interface ProvisionedHost {
  t: string;
  profile: string;
  repo: string;
  identity: HostIdentity;
  issued: { controllerId: string; secret: string };
}

/**
 * A profile with one approved repository ("web", a clone with an origin) and
 * one admitted controller, provisioned while no host runs. `automation` adds
 * repository automation a create must ignore: a setup script and a
 * files-to-copy rule for an ignored file.
 */
export function provisioned(options: { origin?: string; automation?: boolean; profileName?: string; capabilities?: RemoteCapability[] } = {}): ProvisionedHost {
  const t = tempDir("zh-proc-");
  const seed = path.join(t, "seed");
  fs.mkdirSync(seed);
  git(seed, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(seed, "README.md"), "x\n");
  if (options.automation) {
    fs.writeFileSync(path.join(seed, ".gitignore"), ".env\n");
    fs.writeFileSync(path.join(seed, ".worktreeinclude"), ".env\n");
    fs.mkdirSync(path.join(seed, ".zeros"));
    fs.writeFileSync(path.join(seed, ".zeros", "settings.toml"), `[scripts]\nsetup = "touch SETUP_RAN"\n`);
  }
  git(seed, "add", "-A");
  git(seed, "commit", "-q", "-m", "x");
  const remote = path.join(t, "remote.git");
  git(t, "clone", "-q", "--bare", seed, remote);
  const repo = path.join(t, "repo");
  git(t, "clone", "-q", remote, repo);
  if (options.automation) fs.writeFileSync(path.join(repo, ".env"), "SECRET=1\n");
  if (options.origin) git(repo, "remote", "set-url", "origin", options.origin);
  const profile = profileRoot(path.join(t, options.profileName ?? "p"));
  const opened = openHostProfile({ root: profile });
  try {
    const identity = ensureHostIdentity(opened.hostDb);
    markHostFixtureProfile(opened.layout.stateRoot);
    const repositories = new HostRepositories(opened.hostDb, { profileRoot: opened.layout.root, desktopRoots: opened.desktopRoots });
    repositories.approve("web", repo);
    const controllers = new HostControllers(opened.hostDb, identity, { repositoryActive: id => repositories.isActive(id) });
    return { t, profile, repo, identity, issued: controllers.issue({ repositories: { web: options.capabilities ?? FULL } }) };
  } finally {
    opened.release();
  }
}

/** How a process ends that killed itself. Windows knows no signals. */
export const KILLED = onWindows ? 1 : "SIGKILL";

export interface HostProcess {
  child: ChildProcess;
  exited: Promise<NodeJS.Signals | number | null>;
  stdout: () => string;
  stderr: () => string;
}

/**
 * Starts `command` and waits for a stdout line `ready` accepts. The node
 * process runs the engine's TypeScript through tsx, as in development.
 */
export async function spawnHostProcess(
  command: string[],
  ready: (line: string) => boolean,
  options: { env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<HostProcess> {
  const [file, ...args] = command;
  const child = spawn(file, args, { cwd: REPO_ROOT, stdio: ["ignore", "pipe", "pipe"], env: options.env ?? process.env });
  children.push(child);
  const exited = new Promise<NodeJS.Signals | number | null>(resolve => child.once("exit", (code, signal) => resolve(signal ?? code)));
  let stdout = "";
  let stderr = "";
  child.stderr!.on("data", chunk => (stderr += chunk));
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`host was not ready in time: ${stderr}`)), options.timeoutMs ?? 30_000);
    child.stdout!.on("data", chunk => {
      stdout += chunk;
      if (stdout.split("\n").some(ready)) {
        clearTimeout(timer);
        resolve();
      }
    });
    void exited.then(code => {
      clearTimeout(timer);
      reject(new Error(`host exited (${String(code)}) before it was ready: ${stderr}`));
    });
  });
  return { child, exited, stdout: () => stdout, stderr: () => stderr };
}

export async function connectController(socketPath: string, identity: HostIdentity, issued: { controllerId: string; secret: string }) {
  const client = await Client.connect(socketPath);
  client.send({
    type: "hello", hello: { protocol: "zeros.remote", versions: [1], hostId: identity.hostId, profileId: identity.profileId },
    controllerId: issued.controllerId, credential: issued.secret,
  });
  const welcome = await client.waitFor(frame => frame.type === "welcome", 10_000);
  return { client, principal: welcome.principal as RemotePrincipal };
}

/** A signed operation request as a controller builds it. */
export function remoteRequest(
  principal: RemotePrincipal, operation: string, destination: RemoteDestination, params: Record<string, unknown> = {},
  operationId: string = randomUUID(),
) {
  const unsigned = { operationId, principal, destination, operation };
  const payloadDigest = createHash("sha256").update(canonicalRemoteOperationInput(unsigned, params)).digest("hex");
  return { request: { ...unsigned, payloadDigest }, params };
}

export function createRequest(principal: RemotePrincipal, operationId: string, params: Record<string, unknown> = {}) {
  return remoteRequest(principal, "workspace.create", { kind: "repository", hostId: principal.hostId, repositoryId: "web" }, params, operationId);
}

/** Marks a (possibly not yet created) profile as a disposable fixture profile, as only a test harness may. */
export function markFixtureProfile(root: string): string {
  const { stateRoot } = hostProfileLayout(root);
  if (onWindows && !fs.existsSync(root)) profileRoot(root);
  fs.mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
  markHostFixtureProfile(stateRoot);
  return root;
}
