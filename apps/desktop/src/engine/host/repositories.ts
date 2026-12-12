import type Database from "better-sqlite3";
import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";
import { withImmediate } from "./host-db";
import { canonicalHostPath, within } from "./profile";

export class HostRepositoryError extends Error {
  readonly code = "HOST_REPOSITORY_REFUSED";
}

type RepositoryRow = { repository_id: string; root: string; approved_at: number };

/**
 * Repositories the host's administrator approved for remote work. Only this
 * store turns a controller's repository id into a path on the host; nothing a
 * controller sends can add, change or point at an entry.
 */
export class HostRepositories {
  constructor(
    private readonly db: Database.Database,
    private readonly protect: { profileRoot: string; desktopRoots: readonly string[] },
    private readonly now: () => number = Date.now,
  ) {}

  /** Host administration only. Stores the repository's real path. */
  approve(repositoryId: string, root: string): string {
    if (typeof repositoryId !== "string" || repositoryId.length < 1 || repositoryId.length > 256)
      throw new HostRepositoryError("A repository id must be 1 to 256 characters.");
    const real = this.verifiedRoot(root);
    try {
      withImmediate(this.db, () => {
        this.db.prepare("INSERT INTO host_repositories (repository_id, root, approved_at) VALUES (?, ?, ?)")
          .run(repositoryId, real, this.now());
      });
    } catch (error) {
      if (error instanceof Error && /cannot be replaced|UNIQUE constraint failed/.test(error.message))
        throw new HostRepositoryError("That repository id or folder is already approved.");
      throw error;
    }
    return real;
  }

  /** Host administration only. */
  revoke(repositoryId: string): boolean {
    return withImmediate(this.db, () =>
      this.db.prepare("DELETE FROM host_repositories WHERE repository_id = ?").run(repositoryId).changes > 0);
  }

  /** The approved folder, re-verified on every use, or null when not approved. */
  root(repositoryId: string): string | null {
    const row = this.db.prepare("SELECT repository_id, root, approved_at FROM host_repositories WHERE repository_id = ?")
      .get(repositoryId) as RepositoryRow | undefined;
    if (!row) return null;
    const real = this.verifiedRoot(row.root);
    if (real !== row.root) throw new HostRepositoryError("The approved repository folder moved; approve it again.");
    return real;
  }

  list(): Array<{ repositoryId: string; root: string }> {
    return (this.db.prepare("SELECT repository_id, root, approved_at FROM host_repositories ORDER BY repository_id").all() as RepositoryRow[])
      .map(row => ({ repositoryId: row.repository_id, root: row.root }));
  }

  /** A main checkout (its .git is a folder), outside the host profile and every desktop root. */
  private verifiedRoot(root: string): string {
    if (typeof root !== "string" || !path.isAbsolute(root) || root.includes("\0"))
      throw new HostRepositoryError("A repository folder must be an absolute path.");
    let real: string;
    try {
      real = realpathSync(root);
      if (!lstatSync(real).isDirectory()) throw new HostRepositoryError(`${root} is not a folder.`);
      const dotGit = lstatSync(path.join(real, ".git"), { throwIfNoEntry: false });
      if (!dotGit?.isDirectory())
        throw new HostRepositoryError(`${root} is not the main checkout of a Git repository.`);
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
    return real;
  }
}
