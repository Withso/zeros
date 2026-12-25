import { RemoteGithubProjectSchema } from "@zeros/protocol/remote-github";
import type Database from "better-sqlite3";
import { execFileSync } from "node:child_process";
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, realpathSync, statSync, type BigIntStats } from "node:fs";
import path from "node:path";
import { localWindowsPath } from "./windows-profile";
import { HostRepositoryError, nativePath, storedPath } from "./stored-path";
import { readHostIdentity, withImmediate } from "./host-db";
import { matchRecordedFolder, persistentIdentityOf, systemIdentityPlatform, type IdentityPlatform, type PersistentFolderIdentity } from "./persistent-identity";
import { canonicalHostPath, within } from "./profile";
import { HostWorkspaceRefs, type RefKind } from "./workspace-refs";
import { originSource } from "./repository-source";
import { HostRepositoryPreparations } from "./repository-preparation";

export { HostRepositoryError } from "./stored-path";

/**
 * The approved folder is still at its path, but this host can't show it is
 * the checkout that was approved (on macOS: a row approved before volume
 * UUIDs were recorded, read after a reboot). Another volume can hold the
 * same path and inode, so the id is never carried over: the host's owner
 * retires it and approves the folder under a new id, with new grants.
 */
export class RepositoryNeedsReapprovalError extends HostRepositoryError {}

/** Nothing is known to be wrong with the folder: this computer was too busy to check it. */
class RepositoryCheckTimeoutError extends HostRepositoryError {
  constructor() { super("Git took too long to check this repository. Try again."); }
}

/**
 * approved: usable now. needs-reapproval: see RepositoryNeedsReapprovalError.
 * unavailable: approved, but its folder can't be shown to be the approved
 * checkout right now (moved, replaced, unreadable). retired: never again.
 */
export type RepositoryState = "approved" | "needs-reapproval" | "unavailable" | "retired";

type RepositoryRow = {
  repository_id: string;
  root: string;
  git_dir: string;
  git_dev: string;
  git_ino: string;
  volume_uuid: string | null;
  git_birth: string | null;
  approved_at: number;
  retired_at: number | null;
};

type Checkout = { root: string; gitDir: string; gitDev: string; gitIno: string; stat: BigIntStats };

/**
 * Repositories the host's administrator approved for remote work. Only this
 * store turns a controller's repository id into a path on the host; nothing a
 * controller sends can add, change or point at an entry. An id names one
 * checkout for good: creation receipts identify their repository only by this
 * id, so a replaced checkout is approved under a new id and the old id is
 * retired, never reassigned.
 */
export class HostRepositories {
  /** Called after a repository was approved or retired, or its GitHub repository was named, which is the one given here. */
  onChange?: (named?: string) => void;
  /** Repositories a permitted controller brings to this host. */
  readonly preparations: HostRepositoryPreparations;
  readonly refs: HostWorkspaceRefs;

  constructor(
    private readonly db: Database.Database,
    private readonly protect: { profileRoot: string; desktopRoots: readonly string[] },
    private readonly now: () => number = Date.now,
    private readonly identity: IdentityPlatform = systemIdentityPlatform,
  ) {
    this.refs = new HostWorkspaceRefs(db, now);
    this.preparations = new HostRepositoryPreparations(db, this, protect, now);
  }

  /** What these workspaces made in their shared repository. */
  namesMadeBy(repositoryId: string, workspaceIds: readonly string[]): { branch: Map<string, number>; tag: Set<string>; stash: Set<string> } {
    const made = { branch: new Map<string, number>(), tag: new Set<string>(), stash: new Set<string>() };
    const rows = this.db.prepare("SELECT kind, name, workspace_id, recorded_at FROM host_workspace_refs WHERE repository_id = ?")
      .all(repositoryId) as { kind: RefKind; name: string; workspace_id: string; recorded_at: number }[];
    for (const row of rows) if (workspaceIds.includes(row.workspace_id)) {
      if (row.kind === "branch") made.branch.set(row.name, row.recorded_at);
      else made[row.kind].add(row.name);
    }
    return made;
  }

  permitsUntracked(controllerId: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM host_device_consents
      WHERE controller_id = ? AND consent = 'untracked-files' AND wording = 1`).get(controllerId);
  }

  /** The host profile these approvals belong to. */
  get profileRoot(): string { return this.protect.profileRoot; }
  get profileId(): string | undefined { return readHostIdentity(this.db)?.profileId; }

  /**
   * Host administration, or a preparation its owner permitted. Stores the
   * checkout's real path and Git directory identity. `commit` runs inside the
   * same transaction after the insert; if it throws, nothing is approved.
   */
  approve(repositoryId: string, root: string, commit: () => void = () => undefined, github?: string): string {
    if (typeof repositoryId !== "string" || repositoryId.length < 1 || repositoryId.length > 256)
      throw new HostRepositoryError("A repository id must be 1 to 256 characters.");
    const checkout = this.verifiedCheckout(root);
    const persistent = this.persistentOf(checkout);
    if (!sameFolder(checkout.gitDir, checkout.stat)) throw new HostRepositoryError(`${root} changed while it was being checked.`);
    try {
      withImmediate(this.db, () => {
        this.db.prepare(`
          INSERT INTO host_repositories (repository_id, root, git_dir, git_dev, git_ino, volume_uuid, git_birth, approved_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(repositoryId, storedPath(checkout.root), storedPath(checkout.gitDir), checkout.gitDev, checkout.gitIno,
          persistent?.volumeUuid ?? null, persistent?.birthtimeNs ?? null, this.now());
        if (github !== undefined) this.confirmGithub(repositoryId, github);
        commit();
      });
    } catch (error) {
      if (error instanceof Error && /cannot be replaced|UNIQUE constraint failed/.test(error.message))
        throw new HostRepositoryError("That repository id was already used, or that folder is already approved.");
      throw error;
    }
    this.onChange?.();
    return checkout.root;
  }

  /** Host administration only. The id is never usable again. */
  retire(repositoryId: string): boolean {
    const retired = withImmediate(this.db, () =>
      this.db.prepare("UPDATE host_repositories SET retired_at = ? WHERE repository_id = ? AND retired_at IS NULL")
        .run(this.now(), repositoryId).changes > 0);
    if (retired) this.onChange?.();
    return retired;
  }

  /** The approved folder, re-verified against its recorded checkout on every
   * use, or null when the id is unknown or retired. */
  root(repositoryId: string): string | null {
    const row = this.row(repositoryId);
    if (!row || row.retired_at !== null) return null;
    return this.verified(row);
  }

  /**
   * Offline host administration only: the recorded folder, verified exactly as
   * `root` verifies it, even after the id was retired. Lets the owner prove and
   * remove a retired workspace's checkout. Never a grant for remote use.
   */
  administeredRoot(repositoryId: string): string | null {
    const row = this.row(repositoryId);
    return row ? this.verified(row) : null;
  }

  private verified(row: RepositoryRow): string {
    let current: Checkout;
    try {
      current = this.verifiedCheckout(row.root);
    } catch (error) {
      if (error instanceof RepositoryCheckTimeoutError) throw error;
      if (error instanceof HostRepositoryError && / is a partial clone;/.test(error.message))
        throw new HostRepositoryError("The approved repository is now a partial clone; a host works offline and needs every object locally.");
      throw new HostRepositoryError("The approved repository folder moved or changed; approve it again under a new id.");
    }
    if (current.root !== row.root || current.gitDir !== row.git_dir || current.gitIno !== row.git_ino)
      throw new HostRepositoryError("The approved repository folder moved or changed; approve it again under a new id.");
    if (this.matches(row, current.stat) !== "same") {
      // Same folder, Git directory and inode, but a device number from another boot and no volume UUID to prove it.
      if (current.gitDev !== row.git_dev && !row.volume_uuid && this.identity.platform === "darwin")
        throw new RepositoryNeedsReapprovalError("This repository needs reapproval: the Mac restarted since it was approved, and the folder can't be shown to be the same checkout. Retire it, approve the folder again under a new id, and grant it again.");
      throw new HostRepositoryError("The approved repository folder moved or changed; approve it again under a new id.");
    }
    if (!row.volume_uuid) this.recordPersistentIdentity(row, current);
    // Verification ran other programs (Git, and on macOS the volume lookup): the Git directory
    // checked is still the one at the path, or nothing is accepted.
    if (!sameFolder(current.gitDir, current.stat))
      throw new HostRepositoryError("The approved repository folder moved or changed; approve it again under a new id.");
    return current.root;
  }

  /**
   * The recorded folder, while the id is unretired and the folder and its Git
   * directory are still the ones recorded, checked without running Git. For
   * the final check before a write; `root` is the full verification.
   */
  recordedRoot(repositoryId: string): string | null {
    const row = this.row(repositoryId);
    if (!row || row.retired_at !== null) return null;
    try {
      if (realpathSync(row.root) !== row.root || realpathSync(path.join(row.root, ".git")) !== row.git_dir) return null;
      return this.matches(row, statSync(row.git_dir, { bigint: true })) === "same" ? row.root : null;
    } catch {
      return null;
    }
  }

  state(repositoryId: string): RepositoryState | null {
    const row = this.row(repositoryId);
    if (!row) return null;
    if (row.retired_at !== null) return "retired";
    try {
      this.root(repositoryId);
      return "approved";
    } catch (error) {
      return error instanceof RepositoryNeedsReapprovalError ? "needs-reapproval" : "unavailable";
    }
  }

  private matches(row: RepositoryRow, stat: BigIntStats) {
    const persistent: PersistentFolderIdentity | null = row.volume_uuid ? { volumeUuid: row.volume_uuid, birthtimeNs: row.git_birth ?? "0" } : null;
    return matchRecordedFolder({ dev: row.git_dev, ino: row.git_ino, persistent }, row.git_dir, stat, this.identity);
  }

  private persistentOf(checkout: Checkout): PersistentFolderIdentity | null {
    try {
      return persistentIdentityOf(checkout.gitDir, checkout.stat, this.identity);
    } catch (error) {
      throw new HostRepositoryError(`${checkout.root} could not be approved: ${(error as Error).message}`);
    }
  }

  /**
   * A row approved before volume UUIDs were recorded acquires one only here,
   * once its original device and inode check has just passed (same boot). If
   * the volume can't be read now, the row stays as it is and is tried again.
   */
  private recordPersistentIdentity(row: RepositoryRow, current: Checkout): void {
    if (this.identity.platform !== "darwin") return;
    let persistent: PersistentFolderIdentity | null;
    try {
      persistent = persistentIdentityOf(current.gitDir, current.stat, this.identity);
    } catch {
      return;
    }
    if (!persistent) return;
    withImmediate(this.db, () => {
      this.db.prepare(`
        UPDATE host_repositories SET volume_uuid = ?, git_birth = ?
        WHERE repository_id = ? AND retired_at IS NULL AND volume_uuid IS NULL AND git_dev = ? AND git_ino = ?
      `).run(persistent.volumeUuid, persistent.birthtimeNs, row.repository_id, current.gitDev, current.gitIno);
    });
  }

  /** Whether the id is approved, unretired and still names its recorded checkout. */
  isActive(repositoryId: string): boolean {
    try {
      return this.root(repositoryId) !== null;
    } catch {
      return false;
    }
  }

  /** Whether its owner retired this repository. One whose folder is only missing is not. */
  isRetired(repositoryId: string): boolean {
    return this.db.prepare("SELECT 1 FROM host_repositories WHERE repository_id = ? AND retired_at IS NOT NULL").get(repositoryId) !== undefined;
  }

  /** Unretired ids, unverified. */
  approvedIds(): string[] {
    return (this.db.prepare("SELECT repository_id FROM host_repositories WHERE retired_at IS NULL ORDER BY repository_id")
      .all() as Array<{ repository_id: string }>).map(row => row.repository_id);
  }

  /** The one address a usable, whole checkout was cloned from, or null. */
  origin(repositoryId: string): string | null {
    try {
      const root = this.root(repositoryId);
      if (!root || existsSync(path.join(root, ".git", "shallow"))) return null;
      const urls = readGitConfig(path.join(root, ".git"), ["--get-all", "remote.origin.url"]).split("\n").filter(Boolean);
      return urls.length === 1 ? urls[0]! : null;
    } catch {
      return null;
    }
  }

  suggestedGithub(repositoryId: string) {
    const origin = this.origin(repositoryId);
    const source = origin && originSource(origin);
    if (!source || source.kind !== "web" || source.host !== "github.com" || source.segments.length !== 2) return null;
    return RemoteGithubProjectSchema.safeParse(source.segments.join("/").replace(/\.git$/i, "")).data ?? null;
  }

  github(repositoryId: string) {
    const name = this.db.prepare("SELECT project FROM host_repository_github WHERE repository_id = ?").pluck().get(repositoryId);
    return RemoteGithubProjectSchema.safeParse(name).data ?? null;
  }

  /** The repositories in use here that have a GitHub name. */
  githubCheckouts(): { project: string; gitDir: string }[] {
    return (this.db.prepare(`SELECT project, git_dir FROM host_repositories JOIN host_repository_github USING (repository_id) WHERE retired_at IS NULL ORDER BY repository_id`)
      .all() as { project: string; git_dir: string }[]).filter(({ project }) => RemoteGithubProjectSchema.safeParse(project).success)
      .map(({ project, git_dir }) => ({ project, gitDir: nativePath(git_dir) }));
  }

  confirmGithub(repositoryId: string, project: string) {
    if (!RemoteGithubProjectSchema.safeParse(project).success) throw new HostRepositoryError("Use a GitHub repository name like owner/name.");
    const saved = this.db.prepare(`INSERT INTO host_repository_github(repository_id, project, confirmed_at)
      SELECT repository_id, ?, ? FROM host_repositories WHERE repository_id = ? AND retired_at IS NULL
      ON CONFLICT(repository_id) DO UPDATE SET project=excluded.project, confirmed_at=excluded.confirmed_at`).run(project, this.now(), repositoryId);
    if (!saved.changes) throw new HostRepositoryError("No such approved repository.");
    if (!this.db.inTransaction) this.onChange?.(repositoryId);
  }

  list(): Array<{ repositoryId: string; github?: string; root: string; retired: boolean; state: RepositoryState }> {
    return (this.db.prepare("SELECT * FROM host_repositories ORDER BY repository_id").all() as RepositoryRow[])
      .map(row => ({
        github: this.github(row.repository_id) ?? undefined,
        repositoryId: row.repository_id, root: nativePath(row.root), retired: row.retired_at !== null,
        state: row.retired_at !== null ? "retired" : this.state(row.repository_id) ?? "unavailable",
      }));
  }

  private row(repositoryId: string): RepositoryRow | undefined {
    const row = this.db.prepare("SELECT * FROM host_repositories WHERE repository_id = ?").get(repositoryId) as RepositoryRow | undefined;
    return row && { ...row, root: nativePath(row.root), git_dir: nativePath(row.git_dir) };
  }

  /** A main checkout (its .git is a folder), outside the host profile and every desktop root. */
  private verifiedCheckout(root: string): Checkout {
    if (typeof root !== "string" || (process.platform === "win32" && !localWindowsPath(root)) || !path.isAbsolute(root) || root.includes("\0"))
      throw new HostRepositoryError("A repository folder must be an absolute path.");
    let real: string;
    let gitDir: string;
    let gitDev: string;
    let gitIno: string;
    let stat: BigIntStats;
    try {
      real = process.platform === "win32" ? realpathSync.native(root) : realpathSync(root);
      if (!lstatSync(real).isDirectory()) throw new HostRepositoryError(`${root} is not a folder.`);
      const dotGit = lstatSync(path.join(real, ".git"), { throwIfNoEntry: false });
      if (!dotGit?.isDirectory())
        throw new HostRepositoryError(`${root} is not the main checkout of a Git repository.`);
      gitDir = realpathSync(path.join(real, ".git"));
      if (isPartialClone(gitDir))
        throw new HostRepositoryError(`${root} is a partial clone; a host works offline and needs every object locally.`);
      stat = statSync(gitDir, { bigint: true });
      gitDev = stat.dev.toString();
      gitIno = stat.ino.toString();
    } catch (error) {
      if (error instanceof HostRepositoryError) throw error;
      if ((error as NodeJS.ErrnoException).code === "ETIMEDOUT") throw new RepositoryCheckTimeoutError();
      throw new HostRepositoryError(`${root} could not be checked (${(error as Error).message}).`);
    }
    const profile = canonicalHostPath(this.protect.profileRoot);
    if (within(real, profile) || within(profile, real))
      throw new HostRepositoryError(`${root} overlaps the host profile.`);
    for (const desktop of this.protect.desktopRoots) {
      if (within(real, path.resolve(desktop)) || within(real, canonicalHostPath(desktop)))
        throw new HostRepositoryError(`${root} is inside a desktop profile (${desktop}).`);
    }
    return { root: real, gitDir, gitDev, gitIno, stat };
  }
}

/**
 * A partial (promisor) clone can lack objects a checkout needs, and Git would
 * fetch them on demand. A host is offline, so such a repository is refused
 * outright: its config marks it (extensions.partialClone, remote.*.promisor)
 * or its packs do (*.promisor). Git can't escape or abbreviate a key's name, so
 * a config without these words can't set one or include a file that does. Any
 * other is read with Git itself, from that one file, with no personal or
 * system configuration.
 */
function isPartialClone(gitDir: string): boolean {
  const text = plainConfig(gitDir);
  const marked = text !== null && !/promisor|partialclone|include/i.test(text) ? "" : readGitConfig(gitDir, ["--includes", "--get-regexp", "^(extensions\\.partialclone|remote\\..*\\.promisor)$"]);
  for (const line of marked.split("\n")) {
    const [key, value = ""] = line.trim().split(/\s+/, 2);
    if (!key) continue;
    if (key.toLowerCase() === "extensions.partialclone") return true;
    if (key.toLowerCase().endsWith(".promisor") && !["false", "no", "off", "0"].includes(value.toLowerCase())) return true;
  }
  const packs = path.join(gitDir, "objects", "pack");
  let entries: string[] = [];
  try {
    entries = readdirSync(packs);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return entries.some(name => name.endsWith(".promisor"));
}

/** Null leaves it to Git, which has a time limit: agents can write this file, or put a pipe or an endless one here. */
function plainConfig(gitDir: string): string | null {
  let fd: number;
  try { fd = openSync(path.join(gitDir, "config"), constants.O_RDONLY | (constants.O_NONBLOCK ?? 0)); } catch { return null; }
  try {
    const stat = fstatSync(fd);
    return stat.isFile() && stat.size <= 1 << 20 ? readFileSync(fd, "latin1") : null;
  } catch { return null; } finally { closeSync(fd); }
}

/** Reads one repository's own configuration file, and no other. Empty when the key is absent; throws when it can't be read. */
function readGitConfig(gitDir: string, query: string[]): string {
  try {
    return execFileSync("git", ["config", "--file", path.join(gitDir, "config"), ...query], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 5_000,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: gitDir, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
    });
  } catch (error) {
    if ((error as { status?: number }).status === 1) return "";
    throw error;
  }
}

function sameFolder(at: string, seen: BigIntStats): boolean {
  try {
    const now = lstatSync(at, { bigint: true });
    return now.dev === seen.dev && now.ino === seen.ino;
  } catch {
    return false;
  }
}
