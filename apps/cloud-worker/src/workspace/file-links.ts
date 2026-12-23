import { createHash, randomUUID } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { access, link, lstat, mkdir, open, rename, unlink, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { CLOUD_V2_MAX_FRAME_BYTES } from "@zeros/protocol/cloud-v2-relay";
import type { z } from "zod";
import { FILE_LINK_LIMITS, fileLinkLeftOut, FileLinkNameSchema, type FileLinkListResult, type FileLinkReadEntry, type FileLinkReadParamsSchema, type FileLinkReadResult, type FileLinkWriteParams,
  type FileLinkWriteResult } from "@zeros/protocol/cloud-v2-file-links";
import { gitRecords, type CommandRunner } from "./commands";

type FileLinkReadParams = Exclude<z.infer<typeof FileLinkReadParamsSchema>, { start: true }>;
/** Text of the branch's start read in one Git command. */
const START_BATCH_BYTES = 8_000_000;

/** Room a read reply leaves for its envelope and its entries besides content. */
const FRAME_RESERVE = 256 * 1024;
const frameReserve = (paths: readonly string[]) => Math.max(FRAME_RESERVE, paths.reduce((bytes, path) => bytes + Buffer.byteLength(JSON.stringify(path)) + 200, 4096));
const GIT_IN_PROGRESS = ["rebase-merge", "rebase-apply", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD"];
const at = (dir: FileHandle, name: string) => `/proc/self/fd/${dir.fd}/${name}`;
const code = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;
const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const same = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
const stat = (path: string) => lstat(path, { bigint: true }).catch(error => { if (code(error) === "ENOENT") return undefined; throw error; });
/** One regular file with a single name, the only kind a link reads or replaces. */
const plain = (info: BigIntStats) => info.isFile() && info.nlink === 1n;

/** Text exactly as the control plane checks it: valid UTF-8, BOM kept, no NUL. */
function text(data: Buffer): string | null {
  if (data.includes(0)) return null;
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data); } catch { return null; }
}

class Changing extends Error {}

/** A name a link can't carry, with what can't be shown escaped. */
const shown = (name: string) => name.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, char => `\\u{${char.charCodeAt(0).toString(16)}}`).slice(0, 512);

/**
 * The file links' worker half for one checkout (the workspace's, or one repository of several). Every path is resolved
 * one component at a time from the checkout's own descriptor with O_NOFOLLOW: a symbolic link anywhere, a folder,
 * socket, FIFO or device, or a file with more than one hard link is `unsupported`, found by lstat and never opened.
 * Paths are the contract's (FileLinkNameSchema: relative, never hidden, never `.git`); the caller checks they are the
 * link's own. Nothing here logs, and no error carries a path or content.
 */
export class FileLinkFiles {
  /** `began`: the commit the checkout's branch began at. */
  constructor(private readonly root: string, private readonly run: CommandRunner, private readonly began: () => Promise<string>,
    private readonly limits: { fileBytes: number; frameBytes: number } = { fileBytes: FILE_LINK_LIMITS.fileBytes, frameBytes: CLOUD_V2_MAX_FRAME_BYTES }) {}

  /** The files of one folder, by Git: tracked ones that still exist, and new ones it doesn't ignore. */
  async list(folder: string): Promise<FileLinkListResult> {
    if (await this.gitBusy([folder])) return { state: "git-busy" };
    const held = await this.parent(`${folder}/-`, false);
    if (typeof held === "string") return held === "link" ? { state: "unsupported", link: true } : { state: held };
    await held.dir.close();
    const records = await gitRecords(this.root, ["--literal-pathspecs", "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", `${folder}/`],
      FILE_LINK_LIMITS.files, record => !fileLinkLeftOut(record.toString("utf8")));
    if (!records) return { state: "too-many" };
    // The folder is a repository of its own.
    if (records.some(record => record.toString("latin1").replace(/\/$/, "") === Buffer.from(folder).toString("latin1"))) return { state: "unsupported" };
    const files = new Set<string>(), refused = new Set<string>();
    for (const record of records) {
      // A repository in here is listed as `name/`. It stays one entry: a folder, which no link copies.
      const bytes = record.at(-1) === 47 ? record.subarray(0, -1) : record;
      let name: string | undefined;
      try { name = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); } catch { /* No name a link can carry. */ }
      if (name === undefined || !FileLinkNameSchema.safeParse(name).success) refused.add(shown(name ?? bytes.toString("utf8")));
      else if (await lstat(join(this.root, name)).then(() => true, () => false)) files.add(name);
    }
    return { state: "ready", files: [...files], refused: [...refused] };
  }

  /** One consistent read: digests only, or content within maxBytes and the frame limit (the first file never deferred).
   * `each` (file-link-v2): a file that changes meanwhile is only that file's answer, and a symbolic link is named one. */
  async read(params: FileLinkReadParams, each = false): Promise<FileLinkReadResult> {
    if (await this.gitBusy(params.paths)) return { state: "git-busy" };
    const contents = "maxBytes" in params, maxBytes = contents ? params.maxBytes : Infinity;
    const frameBudget = this.limits.frameBytes - frameReserve(params.paths);
    const files: FileLinkReadEntry[] = [];
    let used = 0, framed = 0;
    try {
      for (const [index, path] of params.paths.entries()) {
        const entry = await this.readOne(path, contents, size => index > 0 && used + size > maxBytes)
          .then((entry): FileLinkReadEntry => !each && entry.kind === "unsupported" ? { path, kind: "unsupported" } : entry)
          .catch((error): FileLinkReadEntry => { if (each && error instanceof Changing) return { path, kind: "changing" }; throw error; });
        if (entry.kind === "text" && entry.content !== undefined) {
          const escaped = Buffer.byteLength(JSON.stringify(entry.content));
          if (index > 0 && framed + escaped > frameBudget) { files.push({ path, kind: "deferred" }); continue; }
          used += entry.bytes; framed += escaped;
        }
        files.push(entry);
      }
    } catch (error) {
      if (error instanceof Changing) return { state: "changing" };
      throw error;
    }
    return { state: "ready", files };
  }

  /** Digests of what these files held where the checkout's branch began, whatever they hold now. */
  async started(paths: readonly string[]): Promise<FileLinkReadResult> {
    if (await this.gitBusy(paths)) return { state: "git-busy" };
    const { stdout } = await this.run("git", ["--literal-pathspecs", "ls-tree", "-z", "-l", "--full-tree", await this.began(), "--", ...paths], { readOnly: true });
    const files = new Map<string, FileLinkReadEntry>(), texts: Array<{ path: string; oid: string; bytes: number }> = [];
    for (const record of stdout.split("\0")) {
      const [, mode, oid, size, path] = /^(\d+) \w+ ([a-f0-9]+) +(\d+|-)\t([^]*)$/.exec(record) ?? [];
      if (!path) continue;
      if (!mode!.startsWith("100")) files.set(path, { path, kind: "unsupported" });
      else if (Number(size) > this.limits.fileBytes) files.set(path, { path, kind: "too-large", bytes: Number(size) });
      else texts.push({ path, oid: oid!, bytes: Number(size) });
    }
    while (texts.length) {
      const batch = [texts.shift()!];
      for (let bytes = batch[0]!.bytes; texts.length && bytes + texts[0]!.bytes <= START_BATCH_BYTES; bytes += batch.at(-1)!.bytes) batch.push(texts.shift()!);
      const output = (await this.run("git", ["cat-file", "--batch=%(objectsize)"], { readOnly: true, binary: true, maxBuffer: 2 * START_BATCH_BYTES,
        input: batch.map(({ oid }) => `${oid}\n`).join("") })).bytes!;
      let at = 0;
      for (const { path, bytes } of batch) {
        const from = output.indexOf(10, at) + 1;
        // Git doesn't have this object here.
        if (output.toString("latin1", at, from - 1) !== String(bytes)) { files.set(path, { path, kind: "unsupported" }); at = from; continue; }
        const data = output.subarray(from, from + bytes);
        files.set(path, text(data) === null ? { path, kind: "binary", bytes } : { path, kind: "text", bytes, sha256: sha256(data) });
        at = from + bytes + 1;
      }
    }
    return { state: "ready", files: paths.map(path => files.get(path) ?? { path, kind: "missing" }) };
  }

  /** The destination's guarded write: replaces the file whose SHA-256 the pass read, or creates a missing one (and its
   * missing folders) without replacing anything that appeared meanwhile. Atomic: a temporary file in the same folder,
   * then a rename over the read file, or a hard link that fails if the name exists. */
  async write(params: FileLinkWriteParams): Promise<FileLinkWriteResult> {
    const data = Buffer.from(params.mirrorText, "utf8"), path = params.path;
    if (data.length > this.limits.fileBytes) return { kind: "too-large", path, bytes: data.length };
    if (await this.gitBusy([path])) return { kind: "git-busy" };
    const creating = "expectedMissing" in params;
    const parent = await this.parent(path, creating);
    if (parent === "missing") return { kind: "changed", path };
    if (typeof parent === "string") return { kind: "unsupported", path };
    const { dir, name } = parent;
    try {
      const target = at(dir, name);
      const before = await stat(target);
      if (before && !plain(before)) return { kind: "unsupported", path };
      if (creating ? before : !before) return { kind: "changed", path };
      if (before) {
        const current = await this.content(dir, name, before).catch(error => { if (error instanceof Changing) return null; throw error; });
        if (!current || sha256(current) !== (params as { expectedSha256: string }).expectedSha256) return { kind: "changed", path };
      }
      const temporary = `.zeros-link-${randomUUID()}.tmp`;
      const handle = await open(at(dir, temporary), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o666);
      try {
        try {
          if (before) await handle.chmod(Number(before.mode) & 0o777);
          await handle.writeFile(data); await handle.sync();
        } finally { await handle.close(); }
        if (before) {
          // The file it replaces is still the one just hashed.
          const now = await stat(target);
          if (!now || !same(now, before)) return { kind: "changed", path };
          await rename(at(dir, temporary), target);
        } else {
          try { await link(at(dir, temporary), target); }
          catch (error) { if (code(error) === "EEXIST") return { kind: "changed", path }; throw error; }
        }
      } finally { await unlink(at(dir, temporary)).catch(() => {}); }
      return { kind: "success", path, bytes: data.length };
    } finally { await dir.close(); }
  }

  private async readOne(path: string, contents: boolean, defer: (size: number) => boolean): Promise<FileLinkReadEntry> {
    const parent = await this.parent(path, false);
    if (parent === "missing") return { path, kind: "missing" };
    if (typeof parent === "string") return { path, kind: "unsupported", ...(parent === "link" ? { link: true } : {}) };
    const { dir, name } = parent;
    try {
      const info = await stat(at(dir, name));
      if (!info) return { path, kind: "missing" };
      if (!plain(info)) return { path, kind: "unsupported", ...(info.isSymbolicLink() ? { link: true } : {}) };
      if (info.size > BigInt(this.limits.fileBytes)) return { path, kind: "too-large", bytes: Number(info.size) };
      if (contents && defer(Number(info.size))) return { path, kind: "deferred" };
      const data = await this.content(dir, name, info);
      const value = text(data);
      if (value === null) return { path, kind: "binary", bytes: data.length };
      return { path, kind: "text", bytes: data.length, sha256: sha256(data), ...(contents ? { content: value } : {}) };
    } finally { await dir.close(); }
  }

  /** The file lstat found, read whole through one descriptor that is still that file before and after the read. */
  private async content(dir: FileHandle, name: string, info: BigIntStats): Promise<Buffer> {
    let handle: FileHandle;
    try { handle = await open(at(dir, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_NOCTTY); }
    catch (error) { if (["ENOENT", "ELOOP", "ENXIO"].includes(code(error) ?? "")) throw new Changing(); throw error; }
    try {
      const opened = await handle.stat({ bigint: true });
      if (!plain(opened) || !same(opened, info) || opened.size > BigInt(this.limits.fileBytes)) throw new Changing();
      // One byte more than it holds, to see it grow.
      const buffer = Buffer.alloc(Number(opened.size) + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
        if (!bytesRead) break;
        length += bytesRead;
      }
      if (BigInt(length) !== opened.size || !same(await handle.stat({ bigint: true }), opened)) throw new Changing();
      return buffer.subarray(0, length);
    } finally { await handle.close(); }
  }

  /** The open folder holding `path`'s last component. Every folder is opened with O_DIRECTORY | O_NOFOLLOW from the one
   * before it, so a link (`link`) or a non-folder (`unsupported`) anywhere ends it; `create` makes missing folders, else `missing`. */
  private async parent(path: string, create: boolean): Promise<{ dir: FileHandle; name: string } | "missing" | "unsupported" | "link"> {
    const parts = path.split("/"), name = parts.pop()!;
    let dir = await open(this.root, constants.O_RDONLY | constants.O_DIRECTORY);
    try {
      for (const part of parts) {
        const next = await this.folder(dir, part, create);
        if (typeof next === "string") { await dir.close(); return next; }
        await dir.close(); dir = next;
      }
      return { dir, name };
    } catch (error) { await dir.close(); throw error; }
  }

  private async folder(dir: FileHandle, part: string, create: boolean): Promise<FileHandle | "missing" | "unsupported" | "link"> {
    const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
    for (let attempt = 0; ; attempt++) {
      try { return await open(at(dir, part), flags); }
      catch (error) {
        if (code(error) === "ELOOP" || code(error) === "ENOTDIR") return (await stat(at(dir, part)))?.isSymbolicLink() ? "link" : "unsupported";
        if (code(error) !== "ENOENT") throw error;
        if (!create || attempt > 0) return "missing";
        await mkdir(at(dir, part)).catch(error => { if (code(error) !== "EEXIST") throw error; });
      }
    }
  }

  /** A merge, rebase, cherry-pick or revert in progress, or one of these paths unmerged. Not a repository: never busy. */
  private async gitBusy(paths: readonly string[]): Promise<boolean> {
    const dir = (await this.run("git", ["rev-parse", "--absolute-git-dir"], { readOnly: true }).catch(() => ({ stdout: "" }))).stdout.trim();
    if (!dir) return false;
    for (const file of GIT_IN_PROGRESS) if (await access(join(dir, file)).then(() => true, () => false)) return true;
    const { stdout } = await this.run("git", ["--literal-pathspecs", "ls-files", "--unmerged", "-z", "--", ...paths], { readOnly: true });
    return stdout.length > 0;
  }
}
