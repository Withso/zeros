import type { CheckoutLists } from "./checkout-lists";
import type { HostDiffView } from "./adapter";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, ftruncateSync, lstatSync, openSync, readSync, realpathSync, type BigIntStats, writeSync } from "node:fs";
import path from "node:path";
import { isSensitiveWorkspacePath } from "@zeros/protocol/workspace-paths";
import { runGitRead } from "../git/git-exec";
import { gitIndexFingerprint } from "../git/index-fingerprint";
import { operationInProgress } from "./checkout-merge";
import { pathspecBatches, pathspecsOnStdin } from "./checkout-pathspecs";
import {
  checkoutPath, DEFAULT_BINARY_READ_BYTES, MAX_ENTRIES, MAX_RESUMABLE_BYTES, MAX_TEXT_BYTES, MAX_TRANSFER_BYTES, type CheckoutRead,
} from "../../../shared/remote-checkout-contract";

const options = { timeoutMs: 10_000, maxBufferBytes: 4 * 1024 * 1024 };
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const CHUNK = 1024 * 1024;

const unchanged = (before: BigIntStats, after: BigIntStats) => before.size === after.size && before.ctimeNs === after.ctimeNs &&
  before.mtimeNs === after.mtimeNs && after.nlink === 1n;

/** The SHA-256 of a regular, singly linked file read through `fd`, which must not change while it is read. */
export function digestAt(fd: number, max = MAX_RESUMABLE_BYTES) {
  const before = fstatSync(fd, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n || before.size > max) throw new Error("Unavailable file");
  const hash = createHash("sha256");
  const buffer = Buffer.alloc(Math.min(CHUNK, Number(before.size)));
  for (let offset = 0; offset < Number(before.size);) {
    const count = readSync(fd, buffer, 0, Math.min(buffer.length, Number(before.size) - offset), offset);
    if (!count) throw new Error("Short read");
    hash.update(buffer.subarray(0, count));
    offset += count;
  }
  if (!unchanged(before, fstatSync(fd, { bigint: true }))) throw new Error("Unavailable file");
  return hash.digest("hex");
}

/** Bytes to place in a checkout, from memory or from a staged file the host already verified. */
export type CheckoutContent = { size: number; digest: string; writeTo(fd: number): void };

export function bufferContent(bytes: Buffer): CheckoutContent {
  return {
    size: bytes.length, digest: digest(bytes),
    writeTo: fd => { for (let offset = 0; offset < bytes.length;) offset += writeSync(fd, bytes, offset, bytes.length - offset, offset); },
  };
}

/** Takes the room that `size` bytes need before anything in the file changes. Without that room it stays as it was. */
export function takeRoom(fd: number, size: number): void {
  const before = fstatSync(fd).size;
  if (size <= before) return;
  try {
    const nothing = Buffer.alloc(Math.min(CHUNK, size - before));
    for (let at = before; at < size;) at += writeSync(fd, nothing, 0, Math.min(nothing.length, size - at), at);
    fsyncSync(fd);
  } catch (error) {
    ftruncateSync(fd, before);
    throw error;
  }
}

/** Copies `size` bytes from `source`, which must still hold exactly what was verified when the copy ends. */
export function fileContent(source: number, size: number, sha256: string): CheckoutContent {
  return {
    size, digest: sha256,
    writeTo: fd => {
      const before = fstatSync(source, { bigint: true });
      if (before.size !== BigInt(size)) throw new Error("Unavailable file");
      const buffer = Buffer.alloc(Math.min(CHUNK, size));
      for (let offset = 0; offset < size;) {
        const count = readSync(source, buffer, 0, Math.min(buffer.length, size - offset), offset);
        if (!count) throw new Error("Short read");
        for (let written = 0; written < count;) written += writeSync(fd, buffer, written, count - written, offset + written);
        offset += count;
      }
      if (!unchanged(before, fstatSync(source, { bigint: true }))) throw new Error("Unavailable file");
    },
  };
}

// Ranged reads of one version ask for its digest once per chunk; a version is its file identity and change times.
const digests = new Map<string, string>();
export function versionDigest(fd: number, stat: BigIntStats) {
  const version = [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
  const known = digests.get(version);
  if (known) return known;
  const value = digestAt(fd);
  if (digests.size >= 16) digests.delete(digests.keys().next().value!);
  digests.set(version, value);
  return value;
}

export function bytesAt(fd: number, max = MAX_TRANSFER_BYTES) {
  const before = fstatSync(fd, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n || before.size > max) throw new Error("Unavailable file");
  const buffer = Buffer.alloc(Number(before.size));
  for (let offset = 0; offset < buffer.length;) {
    const count = readSync(fd, buffer, offset, buffer.length - offset, offset);
    if (!count) throw new Error("Short read");
    offset += count;
  }
  const after = fstatSync(fd, { bigint: true });
  if (before.size !== after.size || before.ctimeNs !== after.ctimeNs || before.mtimeNs !== after.mtimeNs || after.nlink !== 1n)
    throw new Error("Unavailable file");
  return buffer;
}

export function textAt(fd: number) {
  const buffer = bytesAt(fd, MAX_TEXT_BYTES);
  if (buffer.includes(0)) throw new Error("Unavailable file");
  return { digest: digest(buffer), text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer) };
}

/** The descriptor is a regular, singly linked file, and the very file now at `full` (no link on the way). */
export function openedAt(fd: number, full: string): boolean {
  const opened = fstatSync(fd, { bigint: true });
  if (!opened.isFile() || opened.nlink !== 1n) return false;
  if (realpathSync(full) !== full) return false;
  const there = lstatSync(full, { bigint: true });
  return there.dev === opened.dev && there.ino === opened.ino;
}

export function regularPath(root: string, relative: string, allowMissing = false): boolean {
  if (!checkoutPath.safeParse(relative).success) return false;
  let current = root;
  const parts = relative.split("/");
  for (const [i, part] of parts.entries()) {
    current = path.join(current, part);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (!stat) return allowMissing;
    if (i === parts.length - 1 ? !stat.isFile() || stat.nlink !== 1 : !stat.isDirectory()) return false;
  }
  return realpathSync(current) === current;
}

/** Regular files in the index, in index order. With `unmerged`, also each conflicted path whose every side is a regular file. */
export async function trackedFiles(root: string, paths: string[] = [], unmerged = false) {
  const stdout = paths.length ? await batched(root, ["ls-files", "--stage", "-z", "--"], paths.map(p => `:(literal)${p}`))
    : (await runGitRead(root, ["ls-files", "--stage", "-z", "--"], options)).stdout;
  const regular = new Map<string, boolean>();
  for (const record of stdout.split("\0")) {
    const match = /^([0-7]{6}) [0-9a-f]+ ([0-3])\t(.+)$/s.exec(record);
    if (!match || (match[2] !== "0" && !unmerged) || match[3]!.includes("\uFFFD") || !checkoutPath.safeParse(match[3]).success) continue;
    regular.set(match[3]!, (regular.get(match[3]!) ?? true) && /^100(?:644|755)$/.test(match[1]!));
  }
  return [...regular].filter(([, file]) => file).map(([name]) => name);
}

/** One read of `command` per batch of `specs`, outputs joined in order. Each output ends its records with NUL. */
async function batched(root: string, command: string[], specs: string[]) {
  let stdout = "";
  for (const batch of pathspecBatches(specs)) stdout += (await runGitRead(root, [...command, ...batch], options)).stdout;
  return stdout;
}

/** A staged deletion has left the index. Require an exact regular file
 * from HEAD in that case. In particular a directory must never expand to
 * its descendants when unstaging an explicit path. */
export async function stageArguments(root: string, paths: string[], stage: boolean): Promise<{ args: string[]; input: string } | null> {
  // Staging a conflicted path records its resolution: the file as it is, or its deletion.
  const tracked = new Set(await trackedFiles(root, paths, stage));
  const specs = paths.map(file => `:(literal)${file}`);
  // The write is one command, so its pathspecs go on stdin.
  const write = (command: string[]) => {
    const { args, input } = pathspecsOnStdin(specs);
    return { args: [...command, ...args], input };
  };
  if (stage) return paths.every(file => tracked.has(file)) ? write(["add", "-u"]) : null;
  // Restoring from HEAD would silently resolve a conflict as this branch's side.
  if (await batched(root, ["ls-files", "--unmerged", "-z", "--"], specs)) return null;

  const head = (await runGitRead(root, ["rev-parse", "--verify", "HEAD"], options)).stdout.trim();
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(head)) return null;
  const stdout = await batched(root, ["ls-tree", "-z", head, "--"], specs);
  for (const row of stdout.split("\0").filter(Boolean)) {
    const match = /^100(?:644|755) blob [0-9a-f]+\t(.+)$/s.exec(row);
    if (!match || !paths.includes(match[1]!)) return null;
    tracked.add(match[1]!);
  }
  if (!paths.every(file => tracked.has(file))) return null;
  const index = await batched(root, ["ls-files", "-z", "--"], specs);
  if (index.split("\0").some(file => file && !paths.includes(file))) return null;
  return write(["restore", "--staged", "--source=" + head]);
}

/** On a machine several people share: what was made in workspaces this person may see. */
export interface ShownNames {
  /** Read from Git's logs, so only a request about branches asks. */
  branches(): Promise<ReadonlySet<string>>;
  tag: ReadonlySet<string>;
}

/** Branch names on the repository's remotes, each with the ref that holds what was pushed. */
async function published(root: string) {
  const { stdout } = await runGitRead(root, ["for-each-ref", "--format=%(refname:strip=3) %(refname) %(objectname)%(if)%(symref)%(then) symbolic%(end)", "refs/remotes/"], options);
  const refs = new Map<string, { ref: string; target: string }>();
  for (const [name, ref, target, symbolic] of stdout.split("\n").map(line => line.split(" ")))
    if (name && ref && target && !symbolic && (!refs.has(name) || ref.startsWith("refs/remotes/origin/"))) refs.set(name, { ref, target });
  return refs;
}
/** The branch the repository's main folder has open. */
const openInMain = async (root: string) => /^branch refs\/heads\/(.+)$/m.exec((await runGitRead(root, ["worktree", "list", "--porcelain"], options)).stdout.split("\n\n")[0]!)?.[1];

async function branchShown(root: string, shown: ShownNames) {
  const pushed = await published(root), main = await openInMain(root), theirs = await shown.branches();
  return (name: string, target: string) => theirs.has(name) || name === main ? target : pushed.get(name)?.target;
}

/**
 * The one ref whose commits they may start from when they name a branch, or
 * null as for one that does not exist. A branch they know only from the remote
 * gives what was pushed: its newer commits here are still someone's own. The
 * ref is whole, since Git reads a short name as a tag first.
 */
export async function branchStart(root: string, shown: ShownNames, name: string): Promise<string | null> {
  const theirs = (await shown.branches()).has(name) || name === await openInMain(root), local = `refs/heads/${name}`;
  if (theirs && (await runGitRead(root, ["for-each-ref", "--format=%(refname)", local], options)).stdout.split("\n").includes(local)) return local;
  return (await published(root)).get(name)?.ref ?? null;
}

/** Whether they may name this branch as a target: one they see here, or one the remote had. */
export async function branchKnown(root: string, shown: ShownNames | undefined, name: string): Promise<boolean> {
  if (shown) return await branchStart(root, shown, name) !== null;
  const local = `refs/heads/${name}`;
  return (await published(root)).has(name) || (await runGitRead(root, ["for-each-ref", "--format=%(refname)", local], options)).stdout.split("\n").includes(local);
}

export async function readCheckout(
  root: string, request: CheckoutRead, current: () => boolean, opened: (fd: number, full: string) => boolean,
  floor: () => Promise<string>, ownedStashes: () => ReadonlySet<string>,
  listing: { cache: CheckoutLists; version: string }, shown?: ShownNames, allowUntracked = false, target?: string,
) {
  const read = async (...args: string[]) => (await runGitRead(root, args, options)).stdout;
  const extras = async (file?: string) => {
    if (!allowUntracked) return [];
    const raw = await read("ls-files", "--others", "--exclude-standard", "-z", "--", ...(file ? [":(literal)" + file] : []));
    return raw.split("\0").filter(name => name && !name.includes("\uFFFD") && checkoutPath.safeParse(name).success &&
      !isSensitiveWorkspacePath(name, path.posix.normalize));
  };
  const refs = async (namespace: "heads" | "remotes" | "tags", includeTargets = false) => {
    const hidden = shown && namespace !== "remotes";
    const raw = await read("for-each-ref", ...(hidden ? [] : ["--count=" + (MAX_ENTRIES + 1)]), "--sort=refname",
      "--format=%(refname:strip=2)%00%(objectname)", "refs/" + namespace + "/");
    const branch = hidden && namespace === "heads" ? await branchShown(root, shown) : undefined;
    const all: string[][] = [];
    for (const line of raw.split("\n")) {
      const [name, target] = line.split("\0");
      if (!name || !target || (shown && namespace === "tags" && !shown.tag.has(name))) continue;
      const visible = branch ? branch(name, target) : target;
      if (visible) all.push([name, visible]);
      if (all.length > MAX_ENTRIES) break;
    }
    const rows = all.slice(0, MAX_ENTRIES);
    return { names: rows.map(row => row[0]!), truncated: all.length > MAX_ENTRIES,
      ...(includeTargets && { targets: rows.map(row => row[1]!) }) };
  };
  switch (request.operation) {
    case "git.changeCounts":
    case "git.changeLineCounts": {
      const before = await gitIndexFingerprint(root);
      const base = await floor();
      const diff = (...args: string[]) => read("diff", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all", "-z", ...args, "--");
      if (request.operation === "git.changeLineCounts") {
        let additions = 0, deletions = 0;
        const rows = (await diff("--numstat", "--find-renames", base)).split("\0");
        for (let i = 0; i < rows.length - 1; i++) {
          const row = rows[i]!;
          const fields = /^(\d+|-)\t(\d+|-)\t/.exec(row);
          if (!fields) throw new Error("Unavailable comparison");
          // With -z a renamed file has two separate NUL-terminated paths.
          if (fields[0] === row) {
            if (!rows[i + 1] || !rows[i + 2]) throw new Error("Unavailable comparison");
            i += 2;
          }
          if (fields[1] !== "-") additions += Number(fields[1]);
          if (fields[2] !== "-") deletions += Number(fields[2]);
        }
        if (before !== await gitIndexFingerprint(root)) throw new Error("Changed index");
        return { additions, deletions };
      }
      // Each comparison has its own path set. A file added to the index
      // then deleted on disk belongs only to the staged and unstaged sets.
      const count = async (...args: string[]) => (await diff("--name-only", "--find-renames", ...args)).split("\0").filter(Boolean).length;
      const [all, uncommitted, staged, unstaged, extra] = await Promise.all([
        count(base), count("HEAD"), count("--cached", "HEAD"), count(), extras(),
      ]);
      if (before !== await gitIndexFingerprint(root)) throw new Error("Changed index");
      return { all: all + extra.length, uncommitted: uncommitted + extra.length, staged, unstaged: unstaged + extra.length };
    }
    case "git.show":
    case "git.blame": {
      const blob = async (object: string) => {
        const text = await read("cat-file", "blob", object);
        if (text.includes("\0") || text.includes("\uFFFD") || Buffer.byteLength(text) > MAX_TEXT_BYTES || !current())
          throw new Error("Unavailable text");
        return { text, digest: digest(Buffer.from(text)) };
      };
      if ("stage" in request.params) {
        // A side of a conflict in this checkout's own index.
        const { stage, path: name } = request.params;
        const entries = (await read("ls-files", "--stage", "-z", "--", `:(literal)${name}`)).split("\0");
        const entry = entries.map(record => /^100(?:644|755) ([a-f0-9]+) ([1-3])\t(.+)$/s.exec(record))
          .find(match => match && Number(match[2]) === stage && match[3] === name);
        if (!entry || !current()) throw new Error("Unavailable stage");
        return { stage, path: name, ...await blob(entry[1]!) };
      }
      // Never accept a raw object lookup, a symbolic path, or another
      // checkout's private refs. Only regular files in this HEAD's history.
      const { sha, path: name } = request.params;
      await read("merge-base", "--is-ancestor", sha, "HEAD");
      const entry = await read("ls-tree", "-z", sha, "--", `:(literal)${name}`);
      const match = /^100(?:644|755) blob ([a-f0-9]+)\t(.+)\0$/s.exec(entry);
      if (!match || match[2] !== name || !current()) throw new Error("Unavailable revision");
      const { text, digest: hash } = await blob(match[1]!);
      if (request.operation === "git.show") return { sha, path: name, text, digest: hash };
      const { start = 1, limit = MAX_ENTRIES } = request.params;
      const count = text ? text.split("\n").length - (text.endsWith("\n") ? 1 : 0) : 0;
      const end = Math.min(start + limit - 1, count);
      if (end < start) return { sha, path: name, lines: [], truncated: false };
      const blame = await read("blame", "--line-porcelain", "--no-textconv", "-L", start + "," + end, sha, "--", name);
      const lines = [];
      for (const line of blame.split("\n")) {
        const header = /^([0-9a-f]{40}|[0-9a-f]{64}) [0-9]+ ([0-9]+)(?: [0-9]+)?$/.exec(line);
        if (header) lines.push({ sha: header[1]!, line: Number(header[2]) });
      }
      if (lines.length !== end - start + 1) throw new Error("Unavailable blame");
      return { sha, path: name, lines, truncated: end < count };
    }
    case "checkout.list": {
      const { offset = 0, limit = MAX_ENTRIES } = request.params;
      const files = await listing.cache.get(root, listing.version, () => trackedFiles(root, [], true));
      return { paths: files.slice(offset, offset + limit), truncated: files.length > offset + limit };
    }
    case "checkout.read": {
      const relative = request.params.path;
      const tracked = (await trackedFiles(root, [relative], true)).includes(relative);
      if ((!tracked && !(await extras(relative)).includes(relative)) || !current() || !regularPath(root, relative))
        throw new Error("Unavailable file");
      const full = path.join(root, relative);
      const fd = openSync(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        if (!opened(fd, full)) throw new Error("Unavailable file");
        const { offset, maxBytes = DEFAULT_BINARY_READ_BYTES } = request.params;
        if (offset !== undefined) {
          const before = fstatSync(fd, { bigint: true });
          if (!before.isFile() || before.nlink !== 1n || before.size > BigInt(MAX_RESUMABLE_BYTES) || BigInt(offset) > before.size)
            throw new Error("Unavailable file");
          const whole = versionDigest(fd, before);
          const chunk = Buffer.alloc(Math.min(maxBytes, Number(before.size) - offset));
          for (let at = 0; at < chunk.length;) {
            const count = readSync(fd, chunk, at, chunk.length - at, offset + at);
            if (!count) throw new Error("Short read");
            at += count;
          }
          if (!unchanged(before, fstatSync(fd, { bigint: true })) || !opened(fd, full) || !current()) throw new Error("Changed file");
          return { path: relative, digest: whole, encoding: "base64", base64: chunk.toString("base64"), offset, size: Number(before.size) };
        }
        const data = request.params.encoding === "base64" ? bytesAt(fd, maxBytes) : undefined;
        const file = data ? { encoding: "base64", base64: data.toString("base64"), digest: digest(data) } : textAt(fd);
        if (!opened(fd, full) || !current()) throw new Error("Changed file");
        return { path: relative, ...file };
      } finally { closeSync(fd); }
    }
    case "git.hasChanges":
    case "git.status": {
      const fingerprint = request.operation === "git.status" ? await gitIndexFingerprint(root) : null;
      const progress = request.operation === "git.status" && request.params.includeOperation ? await operationInProgress(root) : undefined;
      const changes = await read("status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=no", "--ignore-submodules=all");
      if (request.operation === "git.hasChanges") return { changed: changes !== "" || (await extras()).length > 0 };
      const rows = changes.split("\0").filter(Boolean);
      const { offset = 0, limit = MAX_ENTRIES } = request.params;
      const files = rows.slice(offset, offset + limit).map(row => ({
        path: row.slice(3), index: row[0], worktree: row[1],
      }));
      const extra = request.params.includeUntracked && allowUntracked ? await extras() : undefined;
      const start = Math.max(0, offset - rows.length);
      if (!fingerprint || fingerprint !== await gitIndexFingerprint(root)) throw new Error("Changed index");
      return { indexFingerprint: fingerprint, files, truncated: offset + limit < rows.length + (extra?.length ?? 0),
        ...(extra && { untracked: extra.slice(start, start + limit - files.length) }), ...(progress !== undefined && { operation: progress }) };
    }
    case "git.stashList": {
      const { offset = 0, limit = MAX_ENTRIES } = request.params;
      const owned = ownedStashes();
      if (!owned.size) return { stashes: [], truncated: false };
      const raw = await read("stash", "list", "--no-show-signature", "--no-decorate", "--no-notes", "-z", "--format=%H%x00%ct%x00%gs");
      const fields = raw.split("\0");
      if (fields.pop() !== "" || fields.length % 3) throw new Error("Invalid Git stash list");
      const stashes = [];
      let index = 0;
      for (let i = 0; i < fields.length; i += 3) {
        if (!owned.has(fields[i]!)) continue;
        if (index++ < offset) continue;
        if (stashes.length === limit) return { stashes, truncated: true };
        const subject = fields[i + 2]!;
        const message = subject.slice(0, 1024).replace(/[\uD800-\uDBFF]$/, "");
        stashes.push({ index: index - 1, ref: `stash@{${index - 1}}`, sha: fields[i]!, date: Number(fields[i + 1]) * 1000,
          message, ...(message.length < subject.length && { messageTruncated: true }) });
      }
      return { stashes, truncated: false };
    }
    case "git.log": {
      const { offset = 0, limit = MAX_ENTRIES } = request.params;
      const raw = await read("log", "--no-show-signature", "--no-decorate", "--no-notes", "-z", "--format=%H%x00%s",
        "--max-count=" + (limit + 1), "--skip=" + offset, "HEAD", "--");
      const fields = raw.split("\0");
      const commits = [];
      for (let i = 0; i + 1 < fields.length && i < 2 * limit; i += 2)
        commits.push({ sha: fields[i], subject: fields[i + 1]!.slice(0, 1024) });
      return { commits, truncated: fields.length > 2 * limit + 1 };
    }
    case "git.tagList": return refs("tags", request.params.includeTargets);
    case "git.branches": return refs("heads", request.params.includeTargets);
    case "git.remoteBranches": return refs("remotes");
    case "git.target": return target ? { base: target } : null;
    case "git.listAllBranches": return { local: await refs("heads"), remote: await refs("remotes") };
  }
}

export async function readDiff(checkout: string, limits: { maxBytes: number; maxFiles: number }, file?: string): Promise<HostDiffView> {
  const base = ["-c", "core.quotePath=false", "diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames"];
  // A literal pathspec still includes a directory's descendants, even when HEAD names a file there.
  const selected = file === undefined ? [] : [":(top,literal)" + file, ":(top,exclude,literal)" + file + "/"];
  const { stdout: numstat } = await runGitRead(checkout, [...base, "--numstat", "-z", "HEAD", "--", ...selected], { maxBufferBytes: 4 * 1024 * 1024 });
  const entries = numstat.split("\0").filter(Boolean).map(line => {
    const [added, deleted, ...rest] = line.split("\t");
    const count = (value: string | undefined) => (value === undefined || value === "-" ? null : Number(value));
    return { path: rest.join("\t"), additions: count(added), deletions: count(deleted) };
  }).filter(entry => entry.path);
  const files = entries.slice(0, limits.maxFiles);
  let truncated = entries.length > files.length;
  if (!files.length) return { files, patch: "", truncated };
  let patch = "";
  try {
    // Each batch is a separate diff of the same commit, so the parts join in the order the files are listed.
    const batches = selected.length ? [selected] : pathspecBatches(files.map(file => `:(literal)${file.path}`));
    for (const specs of batches) {
      patch += (await runGitRead(checkout, [...base, "HEAD", "--", ...specs], { maxBufferBytes: limits.maxBytes * 4 + 64 * 1024 })).stdout;
      if (Buffer.byteLength(patch, "utf8") > limits.maxBytes) break;
    }
  } catch {
    // Larger than the read would ever return: the file list stands alone.
    return { files, patch: "", truncated: true };
  }
  if (Buffer.byteLength(patch, "utf8") > limits.maxBytes) {
    const cut = Buffer.from(patch, "utf8").subarray(0, limits.maxBytes).toString("utf8");
    patch = cut.slice(0, cut.lastIndexOf("\n") + 1);
    truncated = true;
  }
  return { files, patch, truncated };
}
