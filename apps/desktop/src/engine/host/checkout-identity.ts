import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import path from "node:path";

export function gitFileIdentity(file: string, optional = false): string | null {
  try {
    const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!stat) return optional ? "absent" : null;
    if (!stat.isFile() || stat.nlink !== 1n) return null;
    return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
  } catch {
    return null;
  }
}

const GIT_LINK_MAX_BYTES = 4096;

/** A small regular file's identity and bytes, read from a descriptor opened without following a link or blocking. */
export function smallFile(file: string): { dev: string; ino: string; text: string } | null {
  let fd: number;
  try {
    fd = openSync(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.size > GIT_LINK_MAX_BYTES) return null;
    if (process.platform === "win32") {
      const current = lstatSync(file, { bigint: true });
      if (!current.isFile() || current.dev !== stat.dev || current.ino !== stat.ino || realpathSync(file) !== file) return null;
    }
    const bytes = Buffer.alloc(GIT_LINK_MAX_BYTES + 1);
    let length = 0;
    for (let read = -1; read !== 0 && length <= GIT_LINK_MAX_BYTES;) {
      read = readSync(fd, bytes, length, bytes.length - length, length);
      length += read;
    }
    if (length > GIT_LINK_MAX_BYTES) return null;
    return { dev: stat.dev.toString(), ino: stat.ino.toString(), text: bytes.subarray(0, length).toString("utf8") };
  } finally {
    closeSync(fd);
  }
}

/**
 * A linked checkout's managed Git identity, read without running Git: its
 * `.git` file and the worktree administrative directory that file names,
 * with that directory's HEAD, common directory and link back to the checkout.
 * Any change to which repository or worktree registration owns the folder
 * changes it, even while the folder itself stays in place.
 */
export function managedGitIdentity(checkout: string, repository: string, branch: string, registrationOnly: boolean) {
  const link = smallFile(path.join(checkout, ".git"));
  const named = link?.text.match(/^gitdir: (.+)\n?$/);
  if (!link || !named) return null;
  const admin = path.resolve(checkout, named[1]!);
  // Only inspect the registration of a worktree of this verified main
  // checkout. In particular a link must never initiate a Windows UNC read.
  if (path.dirname(admin) !== path.join(repository, ".git", "worktrees")) return null;
  const directory = directoryIdentity(admin);
  if (!directory) return null;
  const common = smallFile(path.join(admin, "commondir")), back = smallFile(path.join(admin, "gitdir"));
  if (!common || !back) return null;
  const registration = JSON.stringify([link, admin, directory, common, back]);
  const registered = { registration, admin, adminInode: directory.ino };
  if (registrationOnly) return { git: registration, ...registered };
  const head = smallFile(path.join(admin, "HEAD"));
  if (!head) return null;
  const git = JSON.stringify([registration, head]);
  const name = /^ref: refs\/heads\/(.+)\n?$/.exec(head.text)?.[1];
  if (name) return { git, ...registered, branch: name };

  // A stopped rebase detaches HEAD. Only the registered branch at its original tip can take it back.
  const dir = path.join(admin, "rebase-merge");
  const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
  if (!oid.test(head.text.trim())) return null;
  if (!lstatSync(dir, { throwIfNoEntry: false }) && !lstatSync(path.join(admin, "rebase-apply"), { throwIfNoEntry: false }))
    return { git, ...registered, detached: true };
  if (!directoryIdentity(dir)) return null;
  const state = (name: string) => smallFile(path.join(dir, name))?.text.trim();
  const original = state("orig-head"), stopped = state("stopped-sha");
  if (state("head-name") !== "refs/heads/" + branch || !original || !oid.test(original) ||
      !stopped || !oid.test(stopped) || smallFile(path.join(admin, "REBASE_HEAD"))?.text.trim() !== stopped) return null;
  return { git: JSON.stringify([git, branch, original, stopped]), ...registered, rebasingFrom: original };
}

/** The identity of a local directory, rejecting symbolic links. */
export function directoryIdentity(dir: string): { dev: string; ino: string } | null {
  // Windows does not expose directory descriptors through fs.open.
  // Sample the full NTFS id on both sides of resolution, rejecting junctions.
  if (process.platform === "win32") {
    const before = lstatSync(dir, { bigint: true });
    if (!before.isDirectory() || realpathSync(dir) !== dir) return null;
    const after = lstatSync(dir, { bigint: true });
    if (!after.isDirectory() || before.dev !== after.dev || before.ino !== after.ino) return null;
    return { dev: before.dev.toString(), ino: before.ino.toString() };
  }
  let fd: number;
  try {
    fd = openSync(dir, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    const stat = fstatSync(fd, { bigint: true });
    return stat.isDirectory() ? { dev: stat.dev.toString(), ino: stat.ino.toString() } : null;
  } finally {
    closeSync(fd);
  }
}
