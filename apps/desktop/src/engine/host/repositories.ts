import type Database from "better-sqlite3";
import { lstatSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { withImmediate } from "./host-db";
import { canonicalHostPath, within } from "./profile";

export class HostRepositoryError extends Error {
  readonly code = "HOST_REPOSITORY_REFUSED";
}

type RepositoryRow = {
  repository_id: string;
  root: string;
  git_dir: string;
  git_dev: string;
  git_ino: string;
  approved_at: number;
  retired_at: number | null;
};

type Checkout = { root: string; gitDir: string; gitDev: string; gitIno: string };

/**
 * Repositories the host's administrator approved for remote work. Only this
 * store turns a controller's repository id into a path on the host; nothing a
 * controller sends can add, change or point at an entry. An id names one
 * checkout for good: creation receipts identify their repository only by this
 * id, so a replaced checkout is approved under a new id and the old id is
 * retired, never reassigned.
 */
export class HostRepositories {
  constructor(
    private readonly db: Database.Database,
    private readonly protect: { profileRoot: string; desktopRoots: readonly string[] },
    private readonly now: () => number = Date.now,
  ) {}

  /** Host administration only. Stores the checkout's real path and Git directory identity. */
  approve(repositoryId: string, root: string): string {
    if (typeof repositoryId !== "string" || repositoryId.length < 1 || repositoryId.length > 256)
      throw new HostRepositoryError("A repository id must be 1 to 256 characters.");
    const checkout = this.verifiedCheckout(root);
    try {
      withImmediate(this.db, () => {
        this.db.prepare(`
          INSERT INTO host_repositories (repository_id, root, git_dir, git_dev, git_ino, approved_at)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run(repositoryId, checkout.root, checkout.gitDir, checkout.gitDev, checkout.gitIno, this.now());
      });
    } catch (error) {
      if (error instanceof Error && /cannot be replaced|UNIQUE constraint failed/.test(error.message))
        throw new HostRepositoryError("That repository id was already used, or that folder is already approved.");
      throw error;
    }
    return checkout.root;
  }

  /** Host administration only. The id is never usable again. */
  retire(repositoryId: string): boolean {
    return withImmediate(this.db, () =>
      this.db.prepare("UPDATE host_repositories SET retired_at = ? WHERE repository_id = ? AND retired_at IS NULL")
        .run(this.now(), repositoryId).changes > 0);
  }

  /** The approved folder, re-verified against its recorded checkout on every
   * use, or null when the id is unknown or retired. */
  root(repositoryId: string): string | null {
    const row = this.row(repositoryId);
    if (!row || row.retired_at !== null) return null;
    let current: Checkout;
    try {
      current = this.verifiedCheckout(row.root);
    } catch {
      throw new HostRepositoryError("The approved repository folder moved or changed; approve it again under a new id.");
    }
    if (current.root !== row.root || current.gitDir !== row.git_dir || current.gitDev !== row.git_dev || current.gitIno !== row.git_ino)
      throw new HostRepositoryError("The approved repository folder moved or changed; approve it again under a new id.");
    return current.root;
  }

  /** Whether the id is approved, unretired and still names its recorded checkout. */
  isActive(repositoryId: string): boolean {
    try {
      return this.root(repositoryId) !== null;
    } catch {
      return false;
    }
  }

  list(): Array<{ repositoryId: string; root: string; retired: boolean }> {
    return (this.db.prepare("SELECT * FROM host_repositories ORDER BY repository_id").all() as RepositoryRow[])
      .map(row => ({ repositoryId: row.repository_id, root: row.root, retired: row.retired_at !== null }));
  }

  private row(repositoryId: string): RepositoryRow | undefined {
    return this.db.prepare("SELECT * FROM host_repositories WHERE repository_id = ?").get(repositoryId) as RepositoryRow | undefined;
  }

  /** A main checkout (its .git is a folder), outside the host profile and every desktop root. */
  private verifiedCheckout(root: string): Checkout {
    if (typeof root !== "string" || !path.isAbsolute(root) || root.includes("\0"))
      throw new HostRepositoryError("A repository folder must be an absolute path.");
    let real: string;
    let gitDir: string;
    let gitDev: string;
    let gitIno: string;
    try {
      real = realpathSync(root);
      if (!lstatSync(real).isDirectory()) throw new HostRepositoryError(`${root} is not a folder.`);
      const dotGit = lstatSync(path.join(real, ".git"), { throwIfNoEntry: false });
      if (!dotGit?.isDirectory())
        throw new HostRepositoryError(`${root} is not the main checkout of a Git repository.`);
      gitDir = realpathSync(path.join(real, ".git"));
      const identity = statSync(gitDir, { bigint: true });
      gitDev = identity.dev.toString();
      gitIno = identity.ino.toString();
    } catch (error) {
      if (error instanceof HostRepositoryError) throw error;
      throw new HostRepositoryError(`${root} could not be checked (${(error as Error).message}).`);
    }
    const profile = canonicalHostPath(this.protect.profileRoot);
    if (within(real, profile) || within(profile, real))
      throw new HostRepositoryError(`${root} overlaps the host profile.`);
    for (const desktop of this.protect.desktopRoots) {
      if (within(real, path.resolve(desktop)) || within(real, canonicalHostPath(desktop)))
        throw new HostRepositoryError(`${root} is inside a desktop profile (${desktop}).`);
    }
    return { root: real, gitDir, gitDev, gitIno };
  }
}
