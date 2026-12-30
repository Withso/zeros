import { constants } from "node:fs";
import { link, mkdir, lstat, open, readdir, rename, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { basename, dirname, extname, join } from "node:path";
import { isCloudEnvironmentPath } from "@zeros/protocol/cloud-v2-relay";
import { FILE_DOWNLOAD_MIME_TYPE, MAX_FILE_MEDIA_BYTES, fileMediaRangeSchema, fileMediaType, fileMediaVersion } from "@zeros/protocol/file-media";
import { FILE_SEARCH_ENDED_CODE, FileSearchParamsSchema, type FileSearchPage } from "@zeros/protocol/file-search";
import { FileSearches } from "@zeros/protocol/file-search-pages";
import { encodeText, encodedSave, encodingName, isUtf8Text, readText, type EncodedSave } from "@zeros/protocol/text-encoding";
import { rankCloudFilePaths } from "@zeros/protocol/workspace-paths";
import { boundedInteger, commandRunner, type CommandRunner } from "./commands";
import { CheckedFiles, descriptorPath, tryFilePublication } from "./checked-files";
import { searchFiles, TEXT_LIMIT } from "./file-search";
import { reqString, unsupported, WorkspaceError, type WorkspaceScope } from "./scope";

const IMAGE_LIMIT = 5 * 1024 * 1024;
const IMAGE_TYPES: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".bmp": "image/bmp", ".ico": "image/x-icon", ".avif": "image/avif", ".svg": "image/svg+xml" };
const VIDEO_TYPES: Record<string, string> = { ".mp4": "video/mp4", ".m4v": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime", ".ogv": "video/ogg", ".mkv": "video/x-matroska" };
const byBytes = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const FILE_CHANGED = "The file changed. Refresh it before saving; your draft is still available.";

/** The target's text without following a final symlink, or null when absent. */
async function currentText(path: string, exact = false): Promise<string | null> {
  let handle;
  try { handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > TEXT_LIMIT) return null;
    if (exact) return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await handle.readFile());
    return await handle.readFile("utf8");
  } finally { await handle.close(); }
}

// A competing editor can replace the path during any awaited filesystem call.
// Take possession of the actual previous entry before comparing. link() never
// overwrites a third party's file. Preserve the displaced version if restoration
// is unsafe, including a failed close, a second edit, or a lost race to restore.
async function publishMirror(target: string, temporary: string, expected: string) {
  const previous = temporary + ".previous";
  await rename(target, previous);
  let published = false;
  try {
    if (await currentText(previous, true) !== expected) return false;
    await link(temporary, target);
    published = true;
    if (await currentText(previous, true) !== expected) return false;
    await rm(previous);
    return true;
  } finally {
    if (!published) {
      await link(previous, target);
      await rm(previous);
    }
  }
}

export class FileService {
  readonly checked: CheckedFiles;
  private readonly run: CommandRunner;
  private readonly searches: FileSearches;
  constructor(private readonly scope: WorkspaceScope, run?: CommandRunner, private readonly changed: () => void = () => {}) {
    this.run = run ?? commandRunner(scope.root); this.checked = new CheckedFiles(scope);
    this.searches = new FileSearches((request, push, signal) => searchFiles(scope.root, request, push, signal));
  }

  dispose(): void { this.searches.dispose(); }

  async handle(op: string, params: Record<string, unknown>): Promise<unknown> {
    this.scope.assertId(params.workspaceId);
    for (const name of ["cwd", "folder", "repoRoot"]) if (params[name] !== undefined) this.scope.folder(params[name]);
    switch (op) {
      case "file.read":
        if (params.blob !== undefined) return this.readBlob(params.path, params.blob);
        return this.read(typeof params.path === "string" ? params.path : "", params.includeVideo === true, params.streamMedia === true, params.exactUtf8 === true, false, typeof params.encoding === "string" ? params.encoding : undefined);
      case "file.readRange": return this.readRange(params);
      case "file.write": {
        // A dedicated field makes older workers reject the request before
        // writing. Their ordinary editor write lacks a conditional publish.
        if (typeof params.mirrorText === "string" && params.content === undefined &&
            typeof params.expectedContent === "string" && typeof params.path === "string")
          return this.write(params.path, params.mirrorText, params.expectedContent, true);
        const encoded = encodedSave(params);
        if (encoded) return this.write(typeof params.path === "string" ? params.path : "", encoded.encodedText, encoded.expectedContent, false, undefined, encoded);
        if (typeof params.content !== "string") throw new WorkspaceError("VALIDATION_FAILED", "File content must be text.");
        if (params.expectedContent !== undefined && typeof params.expectedContent !== "string")
          throw new WorkspaceError("VALIDATION_FAILED", "Expected file content must be text.");
        return this.write(typeof params.path === "string" ? params.path : "", params.content, params.expectedContent);
      }
      case "file.tree": {
        // The app already has the tree. Only echo visible relative paths, in
        // request order, so scrolling does not enumerate the repository again.
        if (params.includeSizes === true && params.sizePaths !== undefined) {
          const paths = params.sizePaths;
          if (!Array.isArray(paths) || paths.length > 256 || paths.some(path =>
            typeof path !== "string" || path.length > 4096 || this.scope.relative(path) !== path))
            throw new WorkspaceError("VALIDATION_FAILED", "Choose up to 256 relative file paths.");
          return this.withSizes(paths, 0);
        }
        const args = ["ls-files", "--cached", "--others", ...(params.includeIgnored === true ? [] : ["--exclude-standard"]), "-z"];
        const [{ stdout }, deleted] = await Promise.all([
          this.run("git", args, { readOnly: true }),
          this.run("git", ["ls-files", "--deleted", "-z"], { readOnly: true }),
        ]);
        const missing = new Set(deleted.stdout.split("\0"));
        const limit = boundedInteger(params.limit, 20_000, 100_000);
        const paths = [...new Set(stdout.split("\0").filter(Boolean))].filter(path => !missing.has(path) && this.isFilePath(path));
        const files = typeof params.query === "string" ? rankCloudFilePaths(paths, params.query, limit) : paths.sort(byBytes).slice(0, limit);
        if (params.includeSizes !== true) return { files };
        return this.withSizes(files, boundedInteger(params.sizeOffset, 0, 100_000));
      }
      case "file.search": return this.search(params);
      case "file.ignored": return { entries: await this.ignored(params) };
      case "fs.listDir": {
        const path = this.scope.path(params.path ?? this.scope.root, true);
        const handle = await this.checked.directory(path);
        try {
          const entries = [];
          for (const entry of await readdir(descriptorPath(handle), { withFileTypes: true })) {
            if (entry.name.startsWith(".")) continue;
            const candidate = join(path, entry.name);
            const child = await this.checked.directory(candidate).catch(() => null);
            if (child) { await child.close(); entries.push({ name: entry.name, path: candidate }); }
          }
          return { path, parent: path === this.scope.root ? null : dirname(path), entries: entries.sort((a, b) => a.name.localeCompare(b.name)) };
        } finally { await handle.close(); }
      }
      default: return unsupported();
    }
  }

  private async withSizes(files: string[], start: number) {
    const end = Math.min(files.length, start + 256);
    const sizes = Array<number | null>(files.length).fill(null);
    for (let i = start; i < end; i += 8) {
      await Promise.all(files.slice(i, Math.min(i + 8, end)).map(async (path, index) => {
        sizes[i + index] = await this.fileSize(path).catch(() => null);
      }));
    }
    return { files, sizes };
  }

  private async fileSize(path: string): Promise<number | null> {
    const parent = await this.checked.directory(dirname(this.scope.path(path)));
    try {
      const info = await lstat(join(descriptorPath(parent), basename(path)));
      await this.checked.assertDescriptor(parent);
      return info.isFile() && Number.isSafeInteger(info.size) ? info.size : null;
    } finally { await parent.close(); }
  }

  private isFilePath(path: string): boolean { try { this.scope.path(path); return true; } catch { return false; } }

  private async search(params: Record<string, unknown>): Promise<FileSearchPage> {
    // A request also says which repository of a workspace it is for.
    const request = FileSearchParamsSchema.strip().safeParse(params);
    if (!request.success) throw new WorkspaceError("VALIDATION_FAILED", `Invalid file search: ${request.error.issues[0]?.message}`);
    try { return await this.searches.page(request.data); }
    catch (error) {
      if ((error as { code?: unknown }).code !== FILE_SEARCH_ENDED_CODE) throw error;
      throw new WorkspaceError(FILE_SEARCH_ENDED_CODE, (error as Error).message);
    }
  }

  /** An image as Git stored it (one side of a Changes comparison), by blob id. */
  private async readBlob(input: unknown, blob: unknown): Promise<unknown> {
    const path = this.scope.relative(input), mime = IMAGE_TYPES[extname(path).toLowerCase()];
    if (!mime) throw new WorkspaceError("VALIDATION_FAILED", "Only an image can be read from Git.");
    if (typeof blob !== "string" || !/^[0-9a-f]{7,64}$/.test(blob)) throw new WorkspaceError("VALIDATION_FAILED", "Invalid Git object.");
    const object = `${blob}^{blob}`;
    let size: number;
    try { size = Number((await this.run("git", ["cat-file", "-s", object], { readOnly: true })).stdout.trim()); }
    catch { return { kind: "error", path, bytes: 0, error: "This version isn't stored in Git." }; }
    if (!Number.isSafeInteger(size)) return { kind: "error", path, bytes: 0, error: "This version isn't stored in Git." };
    if (size > IMAGE_LIMIT) return { kind: "too-large", path, bytes: size };
    const oid = (await this.run("git", ["rev-parse", "--verify", object], { readOnly: true })).stdout.trim();
    const { bytes = Buffer.alloc(0) } = await this.run("git", ["cat-file", "blob", oid], { readOnly: true, binary: true, maxBuffer: IMAGE_LIMIT + 1 });
    return { kind: "image", path, bytes: bytes.length, dataUrl: `data:${mime};base64,${bytes.toString("base64")}`, blobId: oid };
  }

  async designDirectories(): Promise<string[]> {
    const { stdout } = await this.run("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", ":(glob)**/meta/design.toml"],
      { readOnly: true, maxBuffer: 64 * 1024, timeout: 4000 });
    const suffix = "/meta/design.toml";
    const directories = new Set(stdout.split("\0").filter(path => path.endsWith(suffix)).map(path => path.slice(0, -suffix.length)));
    if (directories.size > 32) throw new Error("Too many Design directories.");
    return [...directories].sort(byBytes);
  }

  async readDesignText(path: string): Promise<string> {
    const result = await this.read(path, false, false, false, true) as { kind: string; content?: string };
    if (result.kind !== "text" || typeof result.content !== "string") throw new Error("Design file unavailable.");
    return result.content;
  }

  async designConflicts(): Promise<string[]> {
    const { stdout } = await this.run("git", ["ls-files", "--unmerged", "-z"], { readOnly: true, timeout: 4000 });
    const paths = new Set<string>();
    for (const entry of stdout.split("\0")) {
      if (!entry) continue;
      paths.add(this.scope.relative(entry.slice(entry.indexOf("\t") + 1)));
      if (paths.size === 64) break;
    }
    return [...paths];
  }

  async reserveDesignFolder(name: string, live: () => boolean): Promise<boolean> {
    if (basename(name) !== name || name.startsWith(".") || !live() || (await this.designConflicts()).length) return false;
    const root = await this.checked.directory();
    try {
      await this.checked.assertExact(root, ".");
      if (!live()) return false;
      await mkdir(join(descriptorPath(root), name));
      await root.sync();
      return true;
    } finally { await root.close(); }
  }

  async renameDesignFolder(name: string, destination: string, live: () => boolean): Promise<boolean> {
    if ([name, destination].some(part => basename(part) !== part || part.startsWith(".")) ||
        !live() || (await this.designConflicts()).length) return false;
    const root = await this.checked.directory();
    try {
      const path = join(descriptorPath(root), name);
      const next = join(descriptorPath(root), destination);
      if (!(await lstat(path)).isDirectory()) return false;
      if (await lstat(next).catch(error => { if (error.code !== "ENOENT") throw error; return null; })) return false;
      await this.checked.assertExact(root, ".");
      if (!live()) return false;
      await rename(path, next);
      await root.sync();
      this.changed();
      return true;
    } finally { await root.close(); }
  }

  async changeDesignFrame(path: string, source: string, create: boolean, live: () => boolean): Promise<boolean> {
    if (!live() || (await this.designConflicts()).length || !live()) return false;
    const { parent, mode } = await this.checked.writeParent(path);
    const temporary = `${descriptorPath(parent)}/.zeros-create-${randomUUID()}`;
    const target = `${descriptorPath(parent)}/${basename(path)}`;
    try {
      if (create) {
        const handle = await open(temporary, "wx", mode);
        try { await handle.writeFile(source); await handle.sync(); } finally { await handle.close(); }
      }
      await this.checked.assertExact(parent, dirname(path));
      if (!live()) return false;
      if (create) await link(temporary, target);
      else {
        if (await currentText(target) !== source || !live()) return false;
        await rm(target);
      }
      await parent.sync();
      this.changed();
      return true;
    } catch { return false; }
    finally {
      if (create) await rm(temporary, { force: true }).catch(() => {});
      await parent.close();
    }
  }

  async replaceDesignText(path: string, expected: string, content: string, live: () => boolean): Promise<boolean> {
    // A matching working-tree file can still have unresolved index stages.
    if ((await this.designConflicts()).length || !live()) return false;
    const result = await this.write(path, content, expected, false, live) as { kind: string };
    return result.kind === "success";
  }

  private async read(input: string, includeVideo = false, streamMedia = false, exactUtf8 = false, exact = false, encoding?: string): Promise<unknown> {
    let path = input;
    try {
      path = this.scope.relative(input);
      const file = await this.checked.file(input);
      try {
        const info = await file.stat(), extension = extname(path).toLowerCase();
        const videoMime = includeVideo ? VIDEO_TYPES[extension] : undefined;
        const document = fileMediaType(path);
        const documentMime = document?.kind === "document" ? document.mimeType : undefined;
        const mime = IMAGE_TYPES[extension] ?? videoMime ?? documentMime;
        if (mime && streamMedia) {
          await this.checked.assertDescriptor(file);
          if (info.size > MAX_FILE_MEDIA_BYTES) return { kind: "too-large", path, bytes: info.size };
          return { kind: documentMime ? "binary" : videoMime ? "video" : "image", path, bytes: info.size, media: { mimeType: mime, version: fileMediaVersion(info) } };
        }
        if (documentMime) return { kind: "binary", path, bytes: info.size };
        // A file with no preview, or whose text isn't its bytes, still streams, bounded, for download.
        const download = <T extends object>(result: T) =>
          streamMedia && info.size <= MAX_FILE_MEDIA_BYTES
            ? { ...result, media: { mimeType: FILE_DOWNLOAD_MIME_TYPE, version: fileMediaVersion(info) } }
            : result;
        const limit = mime ? IMAGE_LIMIT : TEXT_LIMIT;
        if (info.size > limit) return mime ? { kind: "too-large", path, bytes: info.size } : download({ kind: "too-large", path, bytes: info.size });
        const buffer = Buffer.alloc(Math.min(info.size + 1, limit + 1));
        const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
        await this.checked.assertDescriptor(file);
        if (exact) await this.checked.assertExact(file, path);
        if (bytesRead > limit) return { kind: "too-large", path, bytes: bytesRead };
        const data = buffer.subarray(0, bytesRead), bytes = data.length;
        if (mime) return { kind: videoMime ? "video" : "image", path, bytes, dataUrl: `data:${mime};base64,${data.toString("base64")}` };
        // These two callers take UTF-8 or nothing.
        const text = exact || exactUtf8 ? data.subarray(0, 8000).includes(0) ? null : { content: data.toString("utf8") } : readText(data, encoding);
        if (!text) return download({ kind: "binary", path, bytes });
        if (exact && (!data.equals(Buffer.from(data.toString("utf8"))) || bytes !== info.size)) throw new Error("Invalid Design text.");
        if (exactUtf8) return { kind: "text", path, bytes, exactUtf8, content:
          new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data) };
        const result = { kind: "text", path, bytes, ...text };
        return isUtf8Text(text) ? result : download(result);
      } finally { await file.close(); }
    } catch (error) {
      let missing = false;
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        try { await lstat(this.scope.path(input)); }
        catch (statError) { missing = (statError as NodeJS.ErrnoException).code === "ENOENT"; }
      }
      return { kind: "error", path, bytes: 0, error: missing
        ? "file no longer exists on disk" : "The file could not be read within this workspace." };
    }
  }

  private async readRange(params: Record<string, unknown>): Promise<unknown> {
    const range = fileMediaRangeSchema.parse(params);
    const file = await this.checked.file(range.path);
    try {
      const info = await file.stat();
      if (info.size > MAX_FILE_MEDIA_BYTES || fileMediaVersion(info) !== range.version || range.offset > info.size) throw new WorkspaceError("FILE_CHANGED", "The file changed. Reopen it to continue.");
      const length = Math.min(range.length, info.size - range.offset), buffer = Buffer.allocUnsafe(length);
      let bytes = 0;
      while (bytes < length) {
        const { bytesRead } = await file.read(buffer, bytes, length - bytes, range.offset + bytes);
        if (!bytesRead) throw new WorkspaceError("FILE_CHANGED", "The file changed while reading.");
        bytes += bytesRead;
      }
      await this.checked.assertDescriptor(file);
      if (fileMediaVersion(await file.stat()) !== range.version) throw new WorkspaceError("FILE_CHANGED", "The file changed while reading.");
      return { bytes, base64: buffer.toString("base64") };
    } finally { await file.close(); }
  }

  /** Whether a save leaves the file in its encoding: writing UTF-8 needs an absent or a UTF-8 file. A file in an
   * older encoding is replaced only while it holds exactly the bytes the save was made from. */
  private async keepsEncoding(path: string, shown?: Uint8Array): Promise<boolean> {
    let file;
    try { file = await this.checked.file(path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return !shown; throw error; }
    try {
      if (shown) return (await file.stat()).size === shown.length && (await file.readFile()).equals(shown);
      const decoder = new TextDecoder("utf-8", { fatal: true });
      try {
        for await (const chunk of file.createReadStream({ autoClose: false })) decoder.decode(chunk as Buffer, { stream: true });
        decoder.decode();
      } catch (error) { if (error instanceof TypeError) return false; throw error; }
      return true;
    } finally { await file.close(); }
  }

  private async write(input: string, content: string, expectedContent?: string, mirror = false, designLive?: () => boolean, encoded?: EncodedSave): Promise<unknown> {
    let path = input;
    try {
      path = this.scope.relative(input);
      const shown = !encoded ? undefined : encodingName(encoded.encoding) ? encodeText(encoded.expectedContent, encoded.encoding) : { missing: "" };
      if (shown && "missing" in shown) return { kind: "error", path, bytes: 0, error: FILE_CHANGED };
      const written = encoded && !encoded.convert ? encodeText(content, encoded.encoding) : { bytes: Buffer.from(content, "utf8") };
      if ("missing" in written) return { kind: "error", path, bytes: 0, error: "The encoding of this file doesn't have every character of the text.", missingCharacter: written.missing };
      const bytes = written.bytes.length;
      if (bytes > TEXT_LIMIT) return { kind: "too-large", path, bytes };
      const { parent, mode } = await this.checked.writeParent(input);
      const temporary = `${descriptorPath(parent)}/.zeros-write-${randomUUID()}`;
      const name = basename(path), target = `${descriptorPath(parent)}/${name}`;
      const environment = isCloudEnvironmentPath(name);
      // A guarded write replaces only the exact text the client showed; read it
      // again just before the rename so a change in between is not overwritten.
      let releaseFile: (() => void) | undefined;
      try {
        if (expectedContent !== undefined && !encoded) {
          const current = await currentText(target, mirror);
          if (current !== expectedContent && !(environment && current === content))
            return { kind: "error", path, bytes: 0, error: FILE_CHANGED };
        }
        await this.checked.assertDescriptor(parent);
        const handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
        try { await handle.writeFile(written.bytes); await handle.chmod(mode); await handle.sync(); }
        finally { await handle.close(); }
        releaseFile = await tryFilePublication(parent, name, environment && expectedContent !== undefined && !encoded ? content : undefined);
        if (!releaseFile) return { kind: "error", path, bytes: 0, error: FILE_CHANGED };
        await this.checked.assertDescriptor(parent);
        if (!mirror && !await this.keepsEncoding(path, shown?.bytes)) return { kind: "error", path, bytes: 0, error: FILE_CHANGED };
        if (expectedContent !== undefined && !encoded) {
          const current = await currentText(target, mirror);
          if (current !== expectedContent) {
            if (environment && current === content) return { kind: "success", path, bytes };
            return { kind: "error", path, bytes: 0, error: FILE_CHANGED };
          }
        }
        if (designLive) {
          await this.checked.assertExact(parent, dirname(path));
          if (!designLive()) throw new Error("Design session ended.");
        }
        if (mirror) {
          if (environment || expectedContent === undefined || !await publishMirror(target, temporary, expectedContent))
            return { kind: "error", path, bytes: 0, error: FILE_CHANGED };
        } else await rename(temporary, target);
        await parent.sync(); this.changed();
        return { kind: "success", path, bytes };
      } finally { releaseFile?.(); await rm(temporary, { force: true }).catch(() => {}); await parent.close(); }
    } catch { return { kind: "error", path, bytes: 0, error: "The file could not be written within this workspace." }; }
  }

  private async ignored(params: Record<string, unknown>): Promise<string[]> {
    const limit = boundedInteger(params.limit, 5000, 20_000);
    if (limit === 0) return [];
    if (params.dir !== undefined) {
      const path = this.scope.relative(reqString(params, "dir"));
      const handle = await this.checked.directory(path);
      try {
        return (await readdir(descriptorPath(handle), { withFileTypes: true })).filter(entry => entry.name !== ".git")
          .map(entry => `${path}/${entry.name}${entry.isDirectory() ? "/" : ""}`).sort(byBytes).slice(0, limit);
      } finally { await handle.close(); }
    }
    const { stdout } = await this.run("git", ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"], { readOnly: true });
    const collapsed: string[] = [], entries: string[] = [];
    for (const entry of stdout.split("\0").filter(Boolean).sort(byBytes)) {
      if (!this.isFilePath(entry) || collapsed.some(parent => entry.startsWith(parent))) continue;
      if (entry.endsWith("/")) {
        const handle = await this.checked.directory(entry).catch(() => null);
        if (!handle) continue;
        try { if (!(await readdir(descriptorPath(handle))).some(name => name !== ".git")) continue; }
        finally { await handle.close(); }
        collapsed.push(entry);
      }
      entries.push(entry); if (entries.length === limit) break;
    }
    return entries;
  }
}
