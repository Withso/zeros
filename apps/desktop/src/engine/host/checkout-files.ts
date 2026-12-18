import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, realpathSync, unlinkSync, writeFileSync,
} from "node:fs";
import path from "node:path";
import { GitError } from "../git/errors";
import { runGit, runGitRead } from "../git/git-exec";
import { checkoutPath, CheckoutUncertain, type CheckoutWrite } from "../../../shared/remote-checkout-contract";
import { regularPath, textAt, trackedFiles } from "./checkout";

type FileChange = Extract<CheckoutWrite, { operation: "checkout.create" | "checkout.delete" | "checkout.rename" }>;

function vacant(root: string, name: string): boolean {
  if (!checkoutPath.safeParse(name).success) return false;
  const full = path.join(root, name);
  const parent = path.dirname(full);
  return regularPath(root, name, true) && realpathSync(parent) === parent && lstatSync(parent).isDirectory() && !lstatSync(full, { throwIfNoEntry: false });
}

/**
 * Only tracked text may be removed. Use an exclusive destination for both create and move.
 * Intent-to-add makes a new path reviewable without staging its contents. Once the new
 * path exists, any failure is uncertain and must not cause an automatic retry.
 */
export async function changeTextFile(
  root: string, change: FileChange, current: () => boolean, afterIndexChange: () => boolean,
  opened: (fd: number, name: string) => boolean,
) {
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
      if (!(await trackedFiles(root, [from.path])).includes(from.path) || !current() || !regularPath(root, from.path)) return null;
      source = openSync(path.join(root, from.path), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    }
    const validSource = () => !from || (source !== undefined && opened(source, path.join(root, from.path)) &&
      textAt(source).digest === from.expectedDigest);
    if (!validSource() || !current()) return null;
    if (to) {
      const name = path.join(root, to);
      const contents = change.operation === "checkout.create" ? change.params.text : textAt(source!).text;
      const mode = source !== undefined && (fstatSync(source).mode & 0o100) ? 0o700 : 0o600;
      if (!vacant(root, to) || !current()) return null;
      const fd = destination = openSync(name, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
      changed = true;
      if (!opened(fd, name) || !current()) throw new CheckoutUncertain();
      writeFileSync(fd, contents);
      fsyncSync(fd);
      const validCopy = () => opened(fd, name) && textAt(fd).text === contents;
      await runGit(root, ["add", "--intent-to-add", "--", ":(literal)" + to], {
        timeoutMs: 15_000,
        beforeSpawn: () => {
          if (!validCopy() || !validSource() || !current()) throw new CheckoutUncertain();
        },
      });
      if (!(await trackedFiles(root, [to])).includes(to) || !validCopy() || !validSource() || !afterIndexChange())
        throw new CheckoutUncertain();
      const { digest } = textAt(fd);
      if (from) {
        if (digest !== from.expectedDigest || !validSource() || !afterIndexChange()) throw new CheckoutUncertain();
        unlinkSync(path.join(root, from.path));
      }
      return { path: to, digest };
    }
    if (!from || !validSource() || !current()) return null;
    unlinkSync(path.join(root, from.path));
    changed = true;
    return { path: from.path, digest: from.expectedDigest };
  } catch {
    if (changed) throw new CheckoutUncertain();
    return null;
  } finally {
    try {
      if (source !== undefined) closeSync(source);
    } finally {
      if (destination !== undefined) closeSync(destination);
    }
  }
}
