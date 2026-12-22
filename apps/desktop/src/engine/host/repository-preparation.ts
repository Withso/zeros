import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, realpathSync, renameSync, rmdirSync, rmSync, type BigIntStats } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type Database from "better-sqlite3";
import { REPOSITORY_PREPARE_FAILURES, type RepositoryPrepareFailure } from "@zeros/protocol/remote-repositories";
import type { RemotePreparation } from "@zeros/protocol/remote-host";
import { hostGitEnvironment } from "../git/host-git-environment";
import { withImmediate } from "./host-db";
import { groupWriteIsTrusted } from "./private-group";
import { canonicalHostPath, within } from "./profile";
import type { HostRepositories } from "./repositories";
import { allowsSource, parseAllowedSource, parseRepositorySource, sourceKey, sourceName, type RepositorySource } from "./repository-source";
import { HostRepositoryError, nativePath, storedPath } from "./stored-path";
import { localWindowsPath } from "./windows-profile";

export class RepositoryPrepareRefused extends Error {
  constructor(readonly code: RepositoryPrepareFailure) {
    super(REPOSITORY_PREPARE_FAILURES[code]);
  }
}

export interface PrepareRepositoryRequest {
  /** Its receipt is already claimed, so one id reaches here at most once. */
  operationId: string;
  controllerId: string;
  grantEpoch: number;
  source: string;
  repositoryId?: string;
  preparation: RemotePreparation;
  /** Whether this controller may start workspaces in an approved repository. */
  usable(repositoryId: string): boolean;
  /** Only checkouts the administrator approved: nothing is cloned. */
  reuseOnly: boolean;
  /** The controller's permission as it stands now. Read throughout the clone. */
  authorized(): boolean;
}

export type PreparedRepository =
  | { repositoryId: string; origin: "existing" | "cloned" }
  | { choices: string[] };

type Row = {
  operation_id: string; controller_id: string; repository_id: string; folder: string;
  state: "cloning" | "publishing" | "approved" | "removed"; staging: string | null; checkout: string | null;
};
type Ending = "cancelled" | "access" | "timeout";
type Running = { controllerId: string; stop: AbortController; ending?: Ending };

const MAX_CLONES = 4;
const MAX_CHOICES = 64;
const CLONE_LIMIT_MS = 60 * 60_000;
const ACCESS_CHECK_MS = 250;
const STDERR_TAIL = 16 * 1024;
const nullDevice = process.platform === "win32" ? "NUL" : "/dev/null";

// Not the device number, which macOS assigns again at every start.
const identity = (stat: BigIntStats) => `${stat.ino}:${stat.birthtimeNs}`;
const folderAt = (at: string) => {
  const stat = lstatSync(at, { bigint: true, throwIfNoEntry: false });
  return stat?.isDirectory() ? stat : undefined;
};

/** Removes a folder only while it is still the one recorded. False when something is left there. */
function removeRecorded(at: string, recorded: string | null): boolean {
  const found = lstatSync(at, { bigint: true, throwIfNoEntry: false });
  if (!found) return true;
  if (recorded === null || !found.isDirectory() || identity(found) !== recorded) return false;
  rmSync(at, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  return !existsSync(at);
}

/** A folder made for a clone and never filled: rmdir refuses anything that isn't empty. */
function removeEmpty(at: string): boolean {
  if (!lstatSync(at, { throwIfNoEntry: false })) return true;
  try {
    rmdirSync(at);
    return true;
  } catch {
    return false;
  }
}

/**
 * Brings a repository to this host for a controller its owner permitted:
 * reuses a checkout the controller may already use, or clones one into the
 * folder the owner chose. A clone is approved only in the transaction that
 * also proves the permission still stands; until then it sits under a
 * recorded staging name nothing else reads, and a failed, cancelled or
 * interrupted one is removed.
 */
export class HostRepositoryPreparations {
  private readonly running = new Map<string, Running>();
  private stopping = false;

  constructor(
    private readonly db: Database.Database,
    private readonly repositories: Pick<HostRepositories, "approvedIds" | "origin" | "approve">,
    private readonly protect: { profileRoot: string; desktopRoots: readonly string[] },
    private readonly now: () => number = Date.now,
    /** Tests only: the end of a cloned repository's id. */
    private readonly suffix: () => string = () => randomBytes(3).toString("hex"),
  ) {}

  /** The owner's clone folder while it is still usable, or null. */
  folder(): string | null {
    const row = this.db.prepare("SELECT folder FROM host_preparation_folder").get() as { folder: string } | undefined;
    if (!row) return null;
    try {
      const folder = nativePath(row.folder);
      return this.checkedFolder(folder) === folder ? folder : null;
    } catch {
      return null;
    }
  }

  /** The folder the owner chose, usable or not, for the owner's own view. */
  chosen(): { folder: string | null; usable: boolean } {
    const row = this.db.prepare("SELECT folder FROM host_preparation_folder").get() as { folder: string } | undefined;
    return { folder: row ? nativePath(row.folder) : null, usable: this.folder() !== null };
  }

  /** Host administration only. Null stops the host offering preparation. */
  setFolder(folder: string | null): string | null {
    const checked = folder === null ? null : this.checkedFolder(folder);
    withImmediate(this.db, () => {
      this.db.prepare("DELETE FROM host_preparation_folder").run();
      if (checked) this.db.prepare("INSERT INTO host_preparation_folder (singleton, folder, chosen_at) VALUES (1, ?, ?)").run(storedPath(checked), this.now());
    });
    return checked;
  }

  private checkedFolder(folder: string): string {
    if (typeof folder !== "string" || !path.isAbsolute(folder) || folder.includes("\0") || (process.platform === "win32" && !localWindowsPath(folder)))
      throw new HostRepositoryError("The clone folder must be an absolute path.");
    const real = canonicalHostPath(folder);
    const stat = folderAt(real);
    if (!stat) throw new HostRepositoryError(`${folder} is not a folder. Create it first.`);
    if (process.getuid && (Number(stat.uid) !== process.getuid() ||
        (Number(stat.mode) & 0o002) || ((Number(stat.mode) & 0o020) && !groupWriteIsTrusted({ gid: Number(stat.gid) }))))
      throw new HostRepositoryError(`${folder} must belong to this account, and no one else may write to it.`);
    if (existsSync(path.join(real, ".git"))) throw new HostRepositoryError(`${folder} is itself a repository. Choose a folder to put repositories in.`);
    if (this.overlapsProtected(real)) throw new HostRepositoryError(`${folder} overlaps a Zeros profile.`);
    return real;
  }

  private overlapsProtected(real: string): boolean {
    const profile = canonicalHostPath(this.protect.profileRoot);
    return within(real, profile) || within(profile, real) ||
      this.protect.desktopRoots.some(desktop => within(real, path.resolve(desktop)) || within(real, canonicalHostPath(desktop)));
  }

  async prepare(request: PrepareRepositoryRequest): Promise<PreparedRepository> {
    const source = parseRepositorySource(request.source);
    if (source?.kind === "ssh") throw new RepositoryPrepareRefused("repository-ssh-not-supported");
    const allowed = request.preparation.sources.flatMap(entry => parseAllowedSource(entry) ?? []);
    if (!source || !allowsSource(allowed, source)) throw new RepositoryPrepareRefused("repository-source-not-allowed");

    const key = sourceKey(source);
    const matches = this.repositories.approvedIds().filter(id => request.usable(id) && this.cameFrom(id, key));
    if (request.repositoryId !== undefined) {
      if (!matches.includes(request.repositoryId)) throw new RepositoryPrepareRefused("repository-not-available");
      withImmediate(this.db, () => this.db.prepare(`INSERT INTO host_repository_choices (controller_id, source, repository_id) VALUES (?, ?, ?)
        ON CONFLICT (controller_id, source) DO UPDATE SET repository_id = excluded.repository_id`)
        .run(request.controllerId, key, request.repositoryId));
      return { repositoryId: request.repositoryId, origin: "existing" };
    }
    if (matches.length === 1) return { repositoryId: matches[0]!, origin: "existing" };
    if (matches.length) {
      const chosen = this.db.prepare("SELECT repository_id FROM host_repository_choices WHERE controller_id = ? AND source = ?")
        .get(request.controllerId, key) as { repository_id: string } | undefined;
      if (chosen && matches.includes(chosen.repository_id)) return { repositoryId: chosen.repository_id, origin: "existing" };
      return { choices: matches.slice(0, MAX_CHOICES) };
    }
    if (request.reuseOnly) throw new RepositoryPrepareRefused("repository-source-not-allowed");
    return { repositoryId: await this.clone(request, source), origin: "cloned" };
  }

  private cameFrom(repositoryId: string, key: string): boolean {
    const origin = this.repositories.origin(repositoryId);
    if (!origin) return false;
    // An owner's own checkout may name an account in its address, or a plain folder.
    const text = path.isAbsolute(origin) ? pathToFileURL(origin).href : origin.replace(/^(https?:\/\/)[^/@]*@/i, "$1");
    const source = parseRepositorySource(text);
    return !!source && source.kind !== "ssh" && sourceKey(source) === key;
  }

  /** Ends a clone this controller started. False once it is approved, already ended, or another controller's. */
  cancel(controllerId: string, operationId: string): boolean {
    const run = this.running.get(operationId);
    if (!run || run.controllerId !== controllerId || run.ending) return false;
    this.end(run, "cancelled");
    return true;
  }

  /** The host is stopping: every clone ends, and none starts. */
  stop(): void {
    this.stopping = true;
    for (const run of this.running.values()) this.end(run, "cancelled");
  }

  private end(run: Running, ending: Ending): void {
    run.ending ??= ending;
    run.stop.abort();
  }

  private async clone(request: PrepareRepositoryRequest, source: RepositorySource): Promise<string> {
    if (this.stopping) throw new RepositoryPrepareRefused("repository-prepare-cancelled");
    if (this.running.size >= MAX_CLONES || [...this.running.values()].some(run => run.controllerId === request.controllerId))
      throw new RepositoryPrepareRefused("repository-prepare-busy");
    const folder = this.folder();
    if (!folder) throw new HostRepositoryError("No clone folder is set.");
    let url = source.url;
    if (source.kind === "file") {
      const real = realpathSync(existsSync(source.path) ? source.path : source.path + ".git");
      if (this.overlapsProtected(real)) throw new RepositoryPrepareRefused("repository-source-not-allowed");
      url = pathToFileURL(real).href;
    }
    const run: Running = { controllerId: request.controllerId, stop: new AbortController() };
    this.running.set(request.operationId, run);
    const check = () => {
      if (!run.ending && !request.authorized()) this.end(run, "access");
    };
    const watch = setInterval(check, ACCESS_CHECK_MS);
    watch.unref?.();
    let row: Row | undefined;
    try {
      row = this.reserve(request, folder, sourceName(source));
      const staging = stagingOf(row);
      mkdirSync(staging, { mode: 0o700 });
      row.staging = identity(folderAt(staging)!);
      this.record(row);
      const checkout = path.join(staging, "checkout");
      await this.fetch(url, source, checkout, run);
      check();
      if (run.ending) throw new Error("ended");
      // Nothing below waits, so a cancellation or a withdrawal is either seen above or comes after approval.
      this.publish(request, row, checkout);
      return row.repository_id;
    } catch (error) {
      if (row) this.discard(row);
      if (run.ending === "timeout") throw new RepositoryPrepareRefused("repository-unreachable");
      if (run.ending) throw new RepositoryPrepareRefused("repository-prepare-cancelled");
      throw error;
    } finally {
      clearInterval(watch);
      this.running.delete(request.operationId);
    }
  }

  /** An id no repository or clone here ever had, recorded before anything exists on disk. */
  private reserve(request: PrepareRepositoryRequest, folder: string, name: string): Row {
    const known = this.db.prepare(`SELECT 1 FROM host_repositories WHERE repository_id = ?
      UNION ALL SELECT 1 FROM host_repository_preparations WHERE repository_id = ?`);
    for (let attempt = 0; attempt < 16; attempt += 1) {
      const id = `${name}-${this.suffix()}`;
      if (known.get(id, id)) continue;
      if (lstatSync(path.join(folder, id), { throwIfNoEntry: false })) throw new RepositoryPrepareRefused("repository-folder-occupied");
      const row: Row = {
        operation_id: request.operationId, controller_id: request.controllerId, repository_id: id, folder, state: "cloning", staging: null, checkout: null,
      };
      withImmediate(this.db, () => this.db.prepare(`INSERT INTO host_repository_preparations
        (operation_id, controller_id, repository_id, folder, state, started_at) VALUES (?, ?, ?, ?, 'cloning', ?)`)
        .run(row.operation_id, row.controller_id, row.repository_id, storedPath(folder), this.now()));
      return row;
    }
    throw new HostRepositoryError("Couldn't find a free repository id.");
  }

  private record(row: Row): void {
    withImmediate(this.db, () => this.write(row));
  }

  private write(row: Row): void {
    this.db.prepare("UPDATE host_repository_preparations SET state = ?, staging = ?, checkout = ? WHERE operation_id = ?")
      .run(row.state, row.staging, row.checkout, row.operation_id);
  }

  private publish(request: PrepareRepositoryRequest, row: Row, checkout: string): void {
    const stat = folderAt(checkout);
    if (!stat || !folderAt(path.join(checkout, ".git")) || existsSync(path.join(checkout, ".git", "shallow")))
      throw new RepositoryPrepareRefused("repository-incomplete");
    row.checkout = identity(stat);
    row.state = "publishing";
    this.record(row);
    const root = path.join(row.folder, row.repository_id);
    try {
      // POSIX renames over an empty folder without a word: making it first proves the name was free.
      // Windows refuses to rename onto anything.
      if (process.platform !== "win32") mkdirSync(root);
      else if (lstatSync(root, { throwIfNoEntry: false })) throw Object.assign(new Error(), { code: "EEXIST" });
      renameSync(checkout, root);
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (code !== "EEXIST" && code !== "ENOTEMPTY") throw error;
      // What is there is someone else's: it is no longer among what this clone may remove.
      row.state = "cloning";
      this.record(row);
      throw new RepositoryPrepareRefused("repository-folder-occupied");
    }
    const commit = () => {
      const standing = this.db.prepare(`SELECT 1 FROM host_controllers WHERE controller_id = ? AND grant_epoch = ? AND revoked_at IS NULL
        AND preparation IS NOT NULL AND (expires_at IS NULL OR expires_at > ?)`).get(request.controllerId, request.grantEpoch, this.now());
      if (!standing || !request.authorized()) throw new HostRepositoryError("The permission ended while the repository was being brought.");
      this.db.prepare("INSERT INTO host_prepared_repositories (controller_id, repository_id, prepared_at) VALUES (?, ?, ?)")
        .run(request.controllerId, row.repository_id, this.now());
      this.write({ ...row, state: "approved" });
    };
    try {
      this.repositories.approve(row.repository_id, root, commit);
    } catch (error) {
      if (error instanceof HostRepositoryError && / is a partial clone;/.test(error.message)) throw new RepositoryPrepareRefused("repository-incomplete");
      throw error;
    }
    row.state = "approved";
    try { removeRecorded(stagingOf(row), row.staging); } catch { /* an empty staging folder is never read again */ }
  }

  /** Removes what an unapproved clone left. What can't be proven its own stays recorded for the next start. */
  private discard(row: Row): boolean {
    if (row.state === "approved") return true;
    try {
      const staging = stagingOf(row), root = path.join(row.folder, row.repository_id);
      if (canonicalHostPath(row.folder) !== row.folder) return false;
      const published = row.state !== "publishing" || removeRecorded(root, row.checkout) || removeEmpty(root);
      const staged = removeRecorded(staging, row.staging) || (row.staging === null && removeEmpty(staging));
      if (!published || !staged) return false;
      row.state = "removed";
      this.record(row);
      return true;
    } catch {
      return false;
    }
  }

  /** Once per start, before serving: removes what clones an earlier run never finished left behind. */
  recover(): { removed: number; left: number } {
    const counts = { removed: 0, left: 0 };
    const rows = this.db.prepare("SELECT * FROM host_repository_preparations WHERE state IN ('cloning', 'publishing')").all() as Row[];
    for (const row of rows) {
      let removed = false;
      try { removed = this.discard({ ...row, folder: nativePath(row.folder) }); } catch { /* left for the next start */ }
      counts[removed ? "removed" : "left"] += 1;
    }
    return counts;
  }

  /**
   * One clone under the host profile's own Git configuration: whatever
   * credential its owner put there, and no other. The environment is built
   * from nothing, so no token, helper setting, proxy or agent of the account
   * running the host reaches Git.
   */
  private async fetch(url: string, source: RepositorySource, checkout: string, run: Running): Promise<void> {
    const own = hostGitEnvironment();
    if (!own) throw new HostRepositoryError("Cloning needs a host profile's Git configuration.");
    const env = cloneEnvironment(own, source.kind === "file" ? "file" : source.scheme);
    const result = await gitChild([
      "-c", `core.hooksPath=${nullDevice}`, "-c", "core.fsmonitor=false", "-c", "submodule.recurse=false",
      "-c", "http.followRedirects=false", "-c", "fetch.uriprotocols=", "-c", "transfer.bundleURI=false",
      "-c", "http.lowSpeedLimit=1", "-c", "http.lowSpeedTime=60", "-c", "maintenance.auto=false", "-c", "gc.auto=0",
      "-c", "clone.rejectShallow=true", "-c", "core.longpaths=true",
      // Progress also ends the clone if this host dies: Git's next line to the closed pipe stops it.
      "clone", "--progress", "--template=", "--no-local", "--origin", "origin", "--", url, checkout,
    ], env, path.dirname(checkout), run.stop.signal, () => this.end(run, "timeout"));
    if (run.ending) throw new Error("ended");
    if (result.code !== 0) throw new RepositoryPrepareRefused(cloneFailure(result.stderr));
    const head = await gitChild(["-C", checkout, "rev-parse", "--quiet", "--verify", "HEAD^{commit}"],
      { ...env, GIT_ALLOW_PROTOCOL: "" }, checkout, run.stop.signal, () => this.end(run, "timeout"));
    if (!run.ending && head.code !== 0) throw new RepositoryPrepareRefused("repository-incomplete");
  }
}

const stagingOf = (row: Row) => path.join(row.folder, `.zeros-preparing-${row.operation_id}`);

/** The system's Git, as publishing uses: one found on the account's PATH can be a wrapper that adds its own credentials. */
const systemGit = () => process.platform === "win32" ? path.join(process.env.ProgramFiles ?? "C:\\Program Files", "Git", "cmd", "git.exe") : "/usr/bin/git";

function cloneEnvironment(own: { home: string; xdgConfigHome: string; globalConfig: string }, protocol: string): NodeJS.ProcessEnv {
  const windows: NodeJS.ProcessEnv = process.platform === "win32" ? {
    SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec, PATHEXT: process.env.PATHEXT, TEMP: process.env.TEMP, TMP: process.env.TMP,
    USERPROFILE: own.home, APPDATA: path.join(own.home, "AppData", "Roaming"), LOCALAPPDATA: path.join(own.home, "AppData", "Local"),
  } : { TMPDIR: process.env.TMPDIR };
  return {
    ...Object.fromEntries(Object.entries(windows).filter(([, value]) => value !== undefined)),
    PATH: process.platform === "win32" ? `${path.dirname(systemGit())};${process.env.SystemRoot}\\System32` : "/usr/bin:/bin", LANG: "C", LC_ALL: "C",
    HOME: own.home, XDG_CONFIG_HOME: own.xdgConfigHome, GIT_CONFIG_GLOBAL: own.globalConfig, GIT_CONFIG_NOSYSTEM: "1",
    GIT_ALLOW_PROTOCOL: protocol, GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1", GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never",
  };
}

/** Git and every helper it started end together, so nothing writes after the clone is removed. */
function killTree(child: ChildProcess, signal: "SIGTERM" | "SIGKILL"): void {
  if (child.pid === undefined) return;
  try {
    if (process.platform === "win32") spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }).on("error", () => child.kill());
    else process.kill(-child.pid, signal);
  } catch { /* already gone */ }
}

async function gitChild(
  args: string[], env: NodeJS.ProcessEnv, cwd: string, signal: AbortSignal, timedOut: () => void,
): Promise<{ code: number | null; stderr: string }> {
  const child = spawn(systemGit(), args, {
    cwd, env, stdio: ["ignore", "ignore", "pipe"], windowsHide: true, detached: process.platform !== "win32",
  });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-STDERR_TAIL); });
  let force: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    killTree(child, "SIGTERM");
    force = setTimeout(() => killTree(child, "SIGKILL"), 2_000);
  };
  const limit = setTimeout(timedOut, CLONE_LIMIT_MS);
  try {
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
      // A helper can hold the pipe open after Git exits, so the rest of the output gets a moment and no more.
      child.once("exit", value => { setTimeout(() => resolve(value), 1_000).unref(); });
    });
    return { code, stderr };
  } finally {
    clearTimeout(limit);
    clearTimeout(force);
    signal.removeEventListener("abort", stop);
    if (signal.aborted) killTree(child, "SIGKILL");
  }
}

/** Git's own words, in its C locale, read only here: they can hold an address or a path and never leave the host. */
export function cloneFailure(stderr: string): RepositoryPrepareFailure {
  if (/source repository is shallow/i.test(stderr)) return "repository-incomplete";
  if (/transport '.*' not allowed/i.test(stderr)) return "repository-source-not-allowed";
  if (/terminal prompts disabled|could not read (?:Username|Password)|Authentication failed|Access denied|Invalid username or|returned error: 40[13]/i.test(stderr))
    return "repository-credentials-required";
  if (/could not resolve|failed to connect|couldn't connect|connection (?:refused|timed out|reset)|timed out|too slow|certificate|SSL|TLS|returned error: 5\d\d|remote end hung up|early EOF/i.test(stderr))
    return "repository-unreachable";
  return "repository-not-available";
}
