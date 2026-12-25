import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, realpathSync, unlinkSync } from "node:fs";
import path from "node:path";
import { GitError } from "../git/errors";
import { runGit, runGitRead } from "../git/git-exec";
import { checkoutPath, CheckoutUncertain, type CheckoutWrite } from "../../../shared/remote-checkout-contract";
import { noSpaceLeft } from "./file-problem";
import { regularPath, digestAt, fileContent, trackedFiles, type CheckoutContent } from "./checkout";

type FileChange = Extract<CheckoutWrite, { operation: "checkout.delete" | "checkout.rename" }>
  | { operation: "checkout.create"; params: { path: string }; content: CheckoutContent };

function vacant(root: string, name: string): boolean {
  if (!checkoutPath.safeParse(name).success) return false;
  const full = path.join(root, name);
  const parent = path.dirname(full);
  return regularPath(root, name, true) && realpathSync(parent) === parent && lstatSync(parent).isDirectory() && !lstatSync(full, { throwIfNoEntry: false });
}

/**
 * Only tracked files may be removed. Use an exclusive destination for both create and move.
 * Intent-to-add makes a new path reviewable without staging its contents. Once the new
 * path exists, any failure but a full disk is uncertain and must not cause an automatic retry.
 */
export async function changeFile(
  root: string, change: FileChange, current: () => boolean, indexIdentity: () => string | null,
  opened: (fd: number, name: string) => boolean,
) {
  const digestOf = (fd: number) => digestAt(fd);
  const from = change.operation === "checkout.create" ? undefined : change.params;
  const to = change.operation === "checkout.rename" ? change.params.to :
    change.operation === "checkout.create" ? change.params.path : undefined;
  let source: number | undefined;
  let destination: number | undefined;
  let changed = false;
  try {
    if (to) {
      if (!vacant(root, to) || !current()) return null;
      const entries = await runGitRead(root, ["ls-files", "--cached", "-z", "--", ":(literal)" + to]);
      if (entries.stdout) return null;
      try {
        await runGitRead(root, ["check-ignore", "--no-index", "--quiet", "--", to]);
        return null;
      } catch (error) {
        if (!(error instanceof GitError) || error.context?.exitCode !== 1) return null;
      }
    }
    if (from) {
      if (!(await trackedFiles(root, [from.path], true)).includes(from.path) || !current() || !regularPath(root, from.path)) return null;
      source = openSync(path.join(root, from.path), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    }
    const validSource = () => !from || (source !== undefined && opened(source, path.join(root, from.path)) &&
      digestOf(source) === from.expectedDigest);
    if (!validSource() || !current()) return null;
    const removeSource = async (validCopy: () => boolean) => {
      if (!from) throw new CheckoutUncertain();
      const name = ":(literal)" + from.path;
      const index = indexIdentity();
      const safe = () => !!index && indexIdentity() === index && validSource() && validCopy();
      if (!safe()) throw new CheckoutUncertain();
      // A new, unstaged file has an intent-to-add placeholder. Remove only that
      // placeholder. Keep any real staged entry when deleting the working copy.
      // Plumbing: porcelain diff rewrites a stat-dirty index even with optional locks off.
      const { stdout } = await runGitRead(root, ["diff-files", "--no-renames", "--ita-invisible-in-index",
        "--name-only", "--diff-filter=A", "-z", "--", name]);
      if (stdout === from.path + "\0") {
        await runGit(root, ["update-index", "--force-remove", "--", from.path], {
          timeoutMs: 15_000,
          beforeSpawn: () => {
            if (!safe()) throw new CheckoutUncertain();
            changed = true;
          },
        });
        if (!validCopy() || !validSource() || !indexIdentity()) throw new CheckoutUncertain();
      } else if (!safe()) throw new CheckoutUncertain();
      unlinkSync(path.join(root, from.path));
      changed = true;
    };
    if (to) {
      const name = path.join(root, to);
      const content = change.operation === "checkout.create" ? change.content
        : fileContent(source!, fstatSync(source!).size, from!.expectedDigest);
      const mode = source !== undefined && (fstatSync(source).mode & 0o100) ? 0o700 : 0o600;
      if (!vacant(root, to) || !current()) return null;
      const fd = destination = openSync(name, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
      changed = true;
      if (!opened(fd, name) || !current()) throw new CheckoutUncertain();
      try {
        content.writeTo(fd);
        fsyncSync(fd);
      } catch (error) {
        // Only its beginning is there: nobody wants that, and it takes the room that is missing.
        if (noSpaceLeft(error) && opened(fd, name)) {
          unlinkSync(name);
          changed = false;
        }
        throw error;
      }
      const validCopy = () => opened(fd, name) && digestAt(fd) === content.digest;
      await runGit(root, ["add", "--intent-to-add", "--", ":(literal)" + to], {
        timeoutMs: 15_000,
        beforeSpawn: () => {
          if (!validCopy() || !validSource() || !current()) throw new CheckoutUncertain();
        },
      });
      if (!(await trackedFiles(root, [to])).includes(to) || !validCopy() || !validSource() || !indexIdentity())
        throw new CheckoutUncertain();
      const digest = digestOf(fd);
      if (from) {
        if (digest !== from.expectedDigest || !validSource() || !indexIdentity()) throw new CheckoutUncertain();
        await removeSource(validCopy);
      }
      return { path: to, digest };
    }
    if (!from || !validSource() || !current()) return null;
    await removeSource(() => true);
    return { path: from.path, digest: from.expectedDigest };
  } catch (error) {
    if (changed) throw new CheckoutUncertain();
    if (noSpaceLeft(error)) throw error;
    return null;
  } finally {
    try {
      if (source !== undefined) closeSync(source);
    } finally {
      if (destination !== undefined) closeSync(destination);
    }
  }
}
