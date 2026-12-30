import {
  closeSync, constants, fsyncSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync,
} from "node:fs";
import path from "node:path";
import { CONTEXT_ATTACHMENTS_DIR, contextAttachmentPath } from "@zeros/protocol/attachment-policy";
import type { AttachmentProgress } from "../../../shared/remote-attachment-contract";
import { withWorkspaceGitMutation } from "../git/mutation-lock";
import { digestAt, openedAt, regularPath, trackedFiles, versionDigest, type CheckoutContent } from "./checkout";
import type { HostCheckoutUploads } from "./checkout-uploads";
import { noSpaceLeft } from "./file-problem";

/** One file as the host recorded it. `file` is its name on the disk. */
export type AttachedFile = { attachmentId: string; file: string; size: number; digest: string };
export type AttachmentPlace = { workspaceId: string; bindingGeneration: number; repositoryId: string; nativeWorkspaceId: string };
/** `owned` also verifies the repository; `current` reads only what `owned` read before. */
export type ProvenCheckout = { root: string; owned(): boolean; current(): boolean };

const pathOf = ({ attachmentId, file }: AttachedFile) => contextAttachmentPath(attachmentId, file);

/** The bytes that were attached, opened where they were put: a regular file, and no link on the way. Null for anything else there. */
function openAttached(root: string, file: AttachedFile): number | null {
  const full = path.join(root, pathOf(file));
  let fd: number | undefined;
  try {
    if (!regularPath(root, pathOf(file))) return null;
    fd = openSync(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd, { bigint: true });
    if (openedAt(fd, full) && stat.size === BigInt(file.size) && versionDigest(fd, stat) === file.digest) return fd;
  } catch { /* Gone, or changed while it was read. */ }
  if (fd !== undefined) closeSync(fd);
  return null;
}

/** Makes each folder on the way itself and refuses one that is a link, `.context` included. */
function folderFor(root: string, file: AttachedFile): string | null {
  let folder = root;
  for (const part of path.posix.dirname(pathOf(file)).split("/")) {
    folder = path.join(folder, part);
    try { mkdirSync(folder); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    if (!lstatSync(folder).isDirectory() || realpathSync(folder) !== folder) return null;
  }
  return folder;
}

const RULE = "*\n";
/** These files are for the agent and no part of the work, whatever the repository ignores. The rule ignores itself too, and a file that is there already is never written. */
function keepOut(root: string, folder: string, beside: boolean): void {
  const ignore = path.join(beside ? folder : path.join(root, CONTEXT_ATTACHMENTS_DIR), ".gitignore");
  // In its own folder an empty one is what a crash left. Anywhere else it can be the project's.
  if (beside && lstatSync(ignore, { throwIfNoEntry: false })?.size === 0) unlinkSync(ignore);
  try { writeFileSync(ignore, RULE, { flag: "wx", flush: true }); }
  catch (error) {
    // An empty one, as a full disk leaves it, would show every file as work from then on.
    if (noSpaceLeft(error)) try { unlinkSync(ignore); } catch { /* It wasn't made. */ }
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}

/** The unfinished file and, once nothing else is left in its folder, the rule and the folder. */
function tidy(root: string, file: AttachedFile): void {
  const part = pathOf(file) + PART, folder = path.posix.dirname(part), rule = path.posix.join(folder, ".gitignore");
  try {
    if (regularPath(root, part)) unlinkSync(path.join(root, part));
    const left = readdirSync(path.join(root, folder));
    if (left.length === 1 && left[0] === ".gitignore" && regularPath(root, rule) && readFileSync(path.join(root, rule), "utf8") === RULE) unlinkSync(path.join(root, rule));
    if (realpathSync(path.join(root, folder)) === path.join(root, folder)) rmdirSync(path.join(root, folder));
  } catch { /* It is gone, or something else lies in it. */ }
}

/** Beside the file, until it is whole: stopped in the middle, the host finds nothing under the file's own name. */
const PART = ".part";
function place(root: string, file: AttachedFile, content: CheckoutContent, beside: boolean, current: () => boolean): boolean {
  const folder = current() ? folderFor(root, file) : null;
  if (!folder) return false;
  const full = path.join(root, pathOf(file)), part = full + PART, taken = () => !!lstatSync(full, { throwIfNoEntry: false });
  if (taken()) {
    // The host stopped after it put the file there, and before it recorded that.
    const there = openAttached(root, file);
    if (there !== null) closeSync(there);
    return there !== null;
  }
  let fd: number | undefined, whole = false;
  try {
    keepOut(root, folder, beside);
    if (regularPath(root, pathOf(file) + PART)) unlinkSync(part);
    fd = openSync(part, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    if (!openedAt(fd, part) || !current()) return false;
    content.writeTo(fd);
    fsyncSync(fd);
    if (!openedAt(fd, part) || digestAt(fd) !== file.digest || taken()) return false;
    renameSync(part, full);
    return whole = openedAt(fd, full);
  } finally {
    if (fd !== undefined) closeSync(fd);
    // What is only half there goes, so the same file can come again.
    if (!whole) tidy(root, file);
  }
}

/**
 * The attached files in a workspace's own checkout. It writes, reads and
 * deletes only below `.context/attachments/`, only files it put there, and
 * never through a link.
 */
export class HostCheckoutAttachments {
  constructor(private readonly deps: {
    uploads: HostCheckoutUploads | null;
    proven(place: AttachmentPlace): Promise<ProvenCheckout | null>;
    /** On a Mac the person's own attachments lie there too, and Git goes on seeing those. What keeps a device's file out lies in that file's own folder. */
    ruleBeside?: true;
  }) {}

  /** The pieces wait in the host's profile, and the file is placed once it is whole. Null: this workspace can't take it. */
  async receive(at: AttachmentPlace, controllerId: string, file: AttachedFile, offset: number, bytes: Buffer, authorize: () => boolean): Promise<AttachmentProgress | null> {
    const { attachmentId, size, digest } = file, { workspaceId, bindingGeneration } = at;
    if (!this.deps.uploads) return null;
    // Asked before the first piece, so nobody sends a whole file for nothing.
    if (offset === 0) {
      const checkout = await this.deps.proven(at);
      if (!checkout || !regularPath(checkout.root, pathOf(file), true) || !authorize()) return null;
    }
    const staged = this.deps.uploads.receive({ uploadId: attachmentId, controllerId, workspaceId, bindingGeneration, path: pathOf(file), size, digest, expectedDigest: null },
      offset, bytes);
    if (!staged) return null;
    if (staged.state !== "complete") return { attachmentId, ...staged };
    try {
      const checkout = await this.deps.proven(at);
      return checkout && await withWorkspaceGitMutation(checkout.root, async () => checkout.owned() && authorize() &&
        place(checkout.root, file, staged.content, !!this.deps.ruleBeside, () => checkout.current() && authorize()) ? { attachmentId, state: "attached" as const } : null, { scope: "worktree" });
    } finally { staged.finish(); }
  }

  /** Whose half-sent files leave no room for this one, which has none yet. */
  full(controllerId: string, { attachmentId, size }: Pick<AttachedFile, "attachmentId" | "size">) { return this.deps.uploads?.full({ uploadId: attachmentId, controllerId, size }) ?? null; }

  /** The pieces of a file that nobody waits for any more. */
  discard(attachmentId: string): void { this.deps.uploads?.discard(attachmentId); }

  async read(at: AttachmentPlace, file: AttachedFile, offset: number, maxBytes: number): Promise<Buffer | null> {
    const checkout = await this.deps.proven(at), fd = checkout && openAttached(checkout.root, file);
    if (typeof fd !== "number") return null;
    try {
      const bytes = Buffer.alloc(Math.max(0, Math.min(maxBytes, file.size - offset)));
      for (let done = 0; done < bytes.length;) {
        const count = readSync(fd, bytes, done, bytes.length - done, offset + done);
        if (!count) return null;
        done += count;
      }
      return checkout!.current() ? bytes : null;
    } finally { closeSync(fd); }
  }

  /** False: that checkout can't be proven now, or somebody wants the file after all, which `unwanted` says at the last moment.
   * A file that is no longer the one that came stays where it is, and so does one that Git tracks: somebody made it part of the work. */
  async remove(at: AttachmentPlace, file: AttachedFile, unwanted: () => boolean): Promise<boolean> {
    const checkout = await this.deps.proven(at);
    return !!checkout && withWorkspaceGitMutation(checkout.root, async () => {
      // Without an answer it stays for now.
      const tracked = await trackedFiles(checkout.root, [pathOf(file)], true).catch(() => null);
      if (!tracked || !checkout.owned() || !unwanted()) return false;
      if (tracked.length) return true;
      const fd = openAttached(checkout.root, file), full = path.join(checkout.root, pathOf(file));
      try {
        if (!checkout.current() || fd !== null && !openedAt(fd, full)) return false;
        if (fd !== null) unlinkSync(full);
      } finally { if (fd !== null) closeSync(fd); }
      tidy(checkout.root, file);
      return true;
    }, { scope: "worktree" });
  }
}
