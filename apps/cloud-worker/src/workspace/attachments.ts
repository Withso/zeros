import { constants } from "node:fs";
import { link, lstat, mkdir, open, opendir, realpath, rm, stat, statfs, type FileHandle } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { basename, dirname, join, sep } from "node:path";
import { z } from "zod";
import { operationEnvironment } from "../sharing/operation-environment";
import { ATTACHMENT_CHUNK_BYTES, contextAttachmentLocations, contextAttachmentPath, parseContextAttachmentPath, safeAttachmentFilename, validateAttachmentFile, type AttachmentWriteResult } from "@zeros/protocol/attachment-policy";
import { CheckedFiles, descriptorPath } from "./checked-files";
import { WorkspaceError, reqString, type WorkspaceScope } from "./scope";

const ID = /^[a-zA-Z0-9_-]{1,128}$/;
const IDLE_MS = 5 * 60_000;
const RESUME_MS = 24 * 60 * 60_000;
const DISK_RESERVE = 64 * 1024 * 1024;
// Omit legacy base64 on every checked request so an older worker refuses it before writing.
const resumeSchema = z.object({ sha256: z.string().regex(/^[a-f0-9]{64}$/), probe: z.literal(true).optional(),
  chunk: z.string().max(Math.ceil(ATTACHMENT_CHUNK_BYTES / 3) * 4).optional() }).strict();

async function verify(file: FileHandle, total: number, expected: string): Promise<void> {
  const hash = createHash("sha256"), buffer = Buffer.allocUnsafe(Math.min(256 * 1024, total));
  for (let position = 0; position < total;) {
    const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, total - position), position);
    if (!bytesRead) throw invalid("The attachment is incomplete.");
    hash.update(buffer.subarray(0, bytesRead));
    position += bytesRead;
  }
  if (hash.digest("hex") !== expected) throw invalid("Attachment checksum mismatch. Start the upload again.");
}

type Completion = Pick<Upload, "attachmentId" | "filename" | "mimeType" | "total" | "owner"> & {
  sha256: string; offset: number; lastChunkHash: string; expires: number; checking?: Promise<AttachmentWriteResult>;
};

interface Upload {
  sha256?: string; owner?: string;
  lastChunkAt: number; removing?: Promise<void>;
  attachmentId: string; filename: string; mimeType: string; total: number; offset: number;
  path: string; file?: FileHandle; busy: boolean; timer?: ReturnType<typeof setTimeout>;
  done?: Promise<AttachmentWriteResult>;
}
interface Storage { dev: number; ino: number; root: string }
const invalid = (message: string) => new WorkspaceError("ATTACHMENT_INVALID", message);

/** Whether an open part is still the file its path leads to. */
async function inPlace(file: FileHandle, path: string): Promise<boolean> {
  try {
    const held = await file.stat(), named = await lstat(path);
    return named.isFile() && held.dev === named.dev && held.ino === named.ino && await realpath(descriptorPath(file)) === path;
  } catch { return false; }
}

function retention(upload: Upload): number {
  return upload.sha256 ? RESUME_MS : IDLE_MS;
}

function active(upload: Upload): boolean {
  return upload.busy || Date.now() - upload.lastChunkAt < IDLE_MS;
}

// Walk only private worker state. Pin each directory while using it and never
// follow a link into a checkout. A failed sweep is retried before admission.
async function withDirectory(path: string, visit: (directory: string) => Promise<void>): Promise<void> {
  const handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR" || error.code === "ELOOP") return;
      throw error;
    });
  if (!handle) return;
  try { await visit(descriptorPath(handle)); }
  finally { await handle.close(); }
}

async function clearAbandoned(state: string): Promise<void> {
  const clear = (root: string) => withDirectory(join(root, "attachment-uploads"), async directory => {
    for await (const entry of await opendir(directory)) {
      if (entry.isFile() && /^upload-[a-f0-9-]{36}\.part$/.test(entry.name))
        await rm(join(directory, entry.name), { force: true });
    }
  });
  await clear(state);
  // The workspace can have fewer repositories after a restart.
  await withDirectory(join(state, "repositories"), async repositories => {
    for await (const entry of await opendir(repositories)) {
      if (entry.isDirectory() && /^\d+$/.test(entry.name))
        await withDirectory(join(repositories, entry.name), clear);
    }
  });
}

// All checkouts on one worker share the same disk. Serialize admission and the
// bounded chunk write only. Checksums and publication can proceed independently.
export class AttachmentBudget {
  private readonly partials = new Map<Upload, () => Promise<void>>();
  private tail = Promise.resolve();
  private readonly cleaned = new Set<string>();

  constructor(private readonly maxBytes = 1_000_000_000, private readonly workerDirectory?: string) {}

  release(upload: Upload): void { this.partials.delete(upload); }

  append(upload: Upload, size: number, remove: () => Promise<void>, write: () => Promise<FileHandle>): Promise<FileHandle> {
    const task = this.tail.then(async () => {
      const state = this.workerDirectory ?? dirname(dirname(upload.path));
      if (!this.cleaned.has(state)) {
        await clearAbandoned(state);
        this.cleaned.add(state);
      }
      if (upload.offset + size > this.maxBytes) throw invalid("Not enough space for this upload.");
      const attempted = new Set<Upload>();
      for (;;) {
        const disk = await statfs(dirname(upload.path));
        let bytes = size;
        for (const part of this.partials.keys()) bytes += part.offset;
        if (bytes <= this.maxBytes && (this.partials.has(upload) || this.partials.size < 32) &&
            disk.bavail * disk.bsize >= DISK_RESERVE + size) break;
        const oldest = [...this.partials].find(([part]) => !part.busy && !attempted.has(part));
        if (!oldest) throw invalid("Not enough space for this upload.");
        // A failed unlink stays charged. Try other idle files this time.
        attempted.add(oldest[0]);
        await oldest[1]();
      }
      this.partials.delete(upload);
      this.partials.set(upload, remove);
      return write();
    });
    this.tail = task.then(() => {}, () => {});
    return task;
  }
}

/** Standalone cloud receiver. The authenticated workspace service selects the
 * owner; a Local source capability or another checkout is never accepted.
 * One bounded chunk per upload, four active transfers per checkout, private partial files,
 * atomic no-clobber publication. Nothing stores file bytes in prompt/history. */
export class AttachmentTransfers {
  private readonly completed = new Map<string, Completion>();
  private readonly uploads = new Map<string, Upload>();
  private readonly checked: CheckedFiles;
  private storage?: Promise<void>;
  private storageIdentity?: Storage;
  private disposed = false;
  constructor(private readonly scope: WorkspaceScope, private readonly directory: string, private readonly changed: () => void,
    private readonly budget = new AttachmentBudget()) {
    this.checked = new CheckedFiles(scope);
  }
  get busy(): boolean { return [...this.uploads.values()].some(active); }
  private async assertRecordLocation(file: FileHandle, relativePath: string): Promise<void> {
    await this.checked.assertDescriptor(file);
    // Checkpoints deliberately skip symbolic links in attachment layouts.
    // Never acknowledge a redirected record and then discard its recovery copy.
    if (await realpath(descriptorPath(file)) !== join(await realpath(this.scope.root), relativePath))
      throw invalid("Attachment storage cannot use symbolic links.");
  }
  private async checkStorage(): Promise<Storage> {
    const info = await lstat(this.directory), root = await realpath(this.scope.root), directory = await realpath(this.directory);
    if (!info.isDirectory() || info.isSymbolicLink() || directory === root || directory.startsWith(root + sep) || (await stat(root)).dev !== info.dev) throw invalid("Attachment temporary storage is unavailable outside this checkout.");
    return { dev: info.dev, ino: info.ino, root: directory };
  }
  /** The folder this path leads to now. A started machine puts its loaded home folder in the place of the one it showed
   * first, with the same files: another folder is fine at the same real path, once it passes every check again. */
  private async currentStorage(identity: Storage): Promise<Storage> {
    const current = await lstat(this.directory);
    if (current.isDirectory() && current.dev === identity.dev && current.ino === identity.ino && await realpath(this.directory) === identity.root) return identity;
    const found = await this.checkStorage();
    if (found.root !== identity.root) throw invalid("Attachment temporary storage changed.");
    return found;
  }
  private async prepareStorage(): Promise<void> {
    this.storage ??= (async () => {
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      this.storageIdentity = await this.checkStorage();
    })();
    const preparing = this.storage;
    try { await preparing; }
    catch (error) {
      // A failed first attempt must not poison every Retry until worker restart.
      if (this.storage === preparing) { this.storage = undefined; this.storageIdentity = undefined; }
      throw error;
    }
    this.storageIdentity = await this.currentStorage(this.storageIdentity!);
  }
  /** A running upload's part after its folder was replaced: the file at its path, with exactly what was received so far. */
  private async reopen(upload: Upload): Promise<FileHandle> {
    const file = await open(upload.path, constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => undefined);
    const info = await file?.stat();
    if (!file || !info!.isFile() || info!.size !== upload.offset || !await inPlace(file, upload.path)) {
      await file?.close();
      throw invalid("Attachment temporary file moved.");
    }
    await upload.file?.close().catch(() => {});
    return file;
  }
  private remove(id: string, upload: Upload): Promise<void> {
    return upload.removing ??= this.unlink(id, upload).finally(() => { delete upload.removing; });
  }
  private async unlink(id: string, upload: Upload): Promise<void> {
    if (this.uploads.get(id) === upload) this.uploads.delete(id);
    clearTimeout(upload.timer);
    await upload.file?.close().catch(() => {});
    // The held fd may already be closed, but never traverse a folder that fails the checks.
    try {
      const identity = this.storageIdentity;
      if (!identity) return;
      // In another folder only this very part is removed; one that isn't there stays charged.
      if (await this.currentStorage(identity) !== identity) {
        const part = await lstat(upload.path);
        if (!part.isFile() || part.size !== upload.offset) return;
      }
      await rm(upload.path, { force: true });
      this.budget.release(upload);
    } catch { /* Startup cleanup covers an interrupted worker. */ }
  }
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.completed.clear();
    await Promise.allSettled([...this.uploads.values()].map(upload => upload.done));
    await Promise.all([...this.uploads].map(([id, upload]) => this.remove(id, upload)));
  }

  private async resolve(attachmentId: string, filename: string, mimeType: string, diskPath: unknown): Promise<AttachmentWriteResult> {
    let safeName = safeAttachmentFilename(filename);
    const candidates = new Set<string>();
    if (diskPath !== undefined) {
      const parsed = typeof diskPath === "string" ? parseContextAttachmentPath(diskPath) : null;
      if (!parsed || parsed.folderId !== attachmentId || [".", ".."].includes(parsed.filename)) throw invalid("Invalid attachment path identity.");
      safeName = parsed.filename; candidates.add(diskPath as string);
    }
    for (const path of contextAttachmentLocations(attachmentId, safeName)) candidates.add(path);
    let result: AttachmentWriteResult | undefined;
    for (const path of candidates) {
      const file = await this.checked.file(path).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return null; throw error; });
      if (!file) continue;
      try {
        const info = await file.stat();
        await this.assertRecordLocation(file, path);
        const validation = validateAttachmentFile({ name: safeName, mimeType, size: info.size });
        if (!validation.ok) throw invalid(validation.reason!);
        if (result) throw invalid("The saved attachment is ambiguous — attach it again.");
        result = { absolutePath: this.scope.path(path), relativePath: path, mimeType, bytes: info.size, skipped: true };
        if (path === diskPath) return result;
      } finally { await file.close(); }
    }
    if (!result) throw new WorkspaceError("ATTACHMENT_UNAVAILABLE", "The saved attachment is not available — attach it again.");
    return result;
  }

  // A receipt proves who published the attachment. The checkout can change
  // afterwards, so verify the current file again before confirming completion.
  private async replay(receipt: Completion): Promise<AttachmentWriteResult> {
    const { attachmentId, filename, mimeType, total, sha256 } = receipt;
    const relativePath = contextAttachmentPath(attachmentId, safeAttachmentFilename(filename));
    const file = await this.checked.file(relativePath);
    try {
      await this.assertRecordLocation(file, relativePath);
      const before = await file.stat();
      if (!before.isFile() || before.size !== total) throw invalid("The saved attachment changed.");
      await verify(file, total, sha256);
      await this.assertRecordLocation(file, relativePath);
      const after = await file.stat();
      if (after.size !== total || after.ctimeMs !== before.ctimeMs) throw invalid("The saved attachment changed.");
      return { absolutePath: this.scope.path(relativePath), relativePath, mimeType, bytes: total };
    } finally { await file.close(); }
  }

  async write(params: Record<string, unknown>): Promise<AttachmentWriteResult> {
    if (this.disposed) throw invalid("The workspace is closing.");
    const attachmentId = reqString(params, "attachmentId"), filename = reqString(params, "filename"), mimeType = reqString(params, "mimeType");
    const parsed = resumeSchema.optional().safeParse(params.resume);
    if (!parsed.success) throw invalid("Invalid upload verification.");
    const resume = parsed.data;
    if (resume && (params.base64 !== undefined || params.resolve === true ||
        [resume.probe, resume.chunk !== undefined, params.abort === true].filter(Boolean).length !== 1))
      throw invalid("Choose one upload action.");
    const base64 = resume ? resume.chunk ?? "" : params.base64;
    if (!ID.test(attachmentId) || params.nativeSourceId !== undefined || typeof base64 !== "string") throw invalid("Invalid cloud attachment transfer.");
    if (params.resolve === true) return this.resolve(attachmentId, filename, mimeType, params.diskPath);
    const id = reqString(params, "uploadId");
    if (!ID.test(id)) throw invalid("Invalid upload identity.");
    const owner = resume ? operationEnvironment.getStore()?.requester?.userId : undefined;
    const completed = resume && this.completed.get(id);
    if (completed && completed.expires > Date.now()) {
      if (completed.owner !== owner || completed.sha256 !== resume.sha256 || completed.attachmentId !== attachmentId ||
          completed.filename !== filename || completed.mimeType !== mimeType || completed.total !== params.totalBytes)
        throw invalid("Attachment transfer changed.");
      if (params.abort === true) throw invalid("The attachment is already saved.");
      if (!resume.probe && (completed.offset !== params.offset ||
          completed.lastChunkHash !== createHash("sha256").update(base64).digest("hex"))) throw invalid("Unexpected final chunk.");
      return completed.checking ??= this.replay(completed).finally(() => { delete completed.checking; });
    }
    let upload = this.uploads.get(id);
    // A paused event loop can receive a request before its overdue timer runs.
    if (upload && !upload.busy && Date.now() - upload.lastChunkAt >= retention(upload)) {
      void this.remove(id, upload);
      upload = undefined;
    }
    if (upload && (upload.sha256 !== resume?.sha256 || upload.owner !== owner)) throw invalid("Attachment transfer changed.");
    if (upload && (upload.attachmentId !== attachmentId || upload.filename !== filename || upload.mimeType !== mimeType)) throw invalid("Attachment metadata changed.");
    if (upload?.busy) throw invalid("The attachment upload is busy.");
    if (params.abort === true) {
      if (upload) await this.remove(id, upload);
      return { absolutePath: "", relativePath: "", mimeType, bytes: 0, pending: true };
    }
    const total = params.totalBytes as number, offset = params.offset as number;
    const validation = validateAttachmentFile({ name: filename, mimeType, size: total });
    if (!validation.ok) throw invalid(validation.reason!);
    if (resume?.probe) {
      if (upload && upload.total !== total) throw invalid("Attachment metadata changed.");
      return { absolutePath: "", relativePath: "", mimeType, bytes: upload?.offset ?? 0, pending: true };
    }
    if (resume && total > 0 && !base64) throw invalid("An upload chunk must contain bytes.");
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > total || (upload && (upload.total !== total || upload.offset !== offset)) || (!upload && offset !== 0)) throw invalid("Unexpected attachment offset.");
    if (base64.length > Math.ceil(ATTACHMENT_CHUNK_BYTES / 3) * 4 || base64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(base64) || (!base64 && offset !== 0)) throw invalid("Invalid attachment chunk.");
    if ((!upload || !active(upload)) && [...this.uploads.values()].filter(active).length >= 4)
      throw invalid("Too many attachment uploads. Wait for another to finish.");
    let keep = !!upload;
    if (!upload) {
      upload = { lastChunkAt: 0, sha256: resume?.sha256, owner, attachmentId, filename, mimeType, total,
        offset: 0, path: join(this.directory, `upload-${randomUUID()}.part`), busy: true };
      this.uploads.set(id, upload);
    }
    const current = upload;
    clearTimeout(current.timer); current.busy = true;
    const task = (async () => {
      try {
        const chunk = Buffer.from(base64, "base64");
        if (chunk.length > ATTACHMENT_CHUNK_BYTES || offset + chunk.length > total || chunk.toString("base64") !== base64) throw invalid("Invalid attachment chunk size.");
        await this.prepareStorage();
        const file = await this.budget.append(current, chunk.length, () => this.remove(id, current), async () => {
          keep = false;
          current.file ??= await open(current.path, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
          if (!await inPlace(current.file, current.path)) current.file = await this.reopen(current);
          while (current.offset < offset + chunk.length) {
            const written = current.offset - offset;
            const { bytesWritten } = await current.file.write(chunk, written, chunk.length - written, current.offset);
            if (!bytesWritten) throw invalid("The attachment could not be saved.");
            current.offset += bytesWritten;
          }
          return current.file;
        });
        if (current.offset !== total) {
          current.lastChunkAt = Date.now();
          keep = true;
          return { absolutePath: "", relativePath: "", mimeType, bytes: current.offset, pending: true };
        }
        await file.sync();
        if (current.sha256) await verify(file, total, current.sha256);
        const relativePath = contextAttachmentPath(attachmentId, safeAttachmentFilename(filename));
        const { parent } = await this.checked.writeParent(relativePath);
        try {
          await this.assertRecordLocation(parent, dirname(relativePath));
          await this.prepareStorage();
          const info = await file.stat(), named = await lstat(current.path);
          if (info.size !== total || info.ino !== named.ino || info.dev !== named.dev || !named.isFile()) throw invalid("Attachment temporary file changed.");
          await this.assertRecordLocation(parent, dirname(relativePath));
          // link is atomic and fails on an existing destination; it cannot
          // overwrite a user edit or expose a partial file to agents.
          await link(current.path, `${descriptorPath(parent)}/${basename(relativePath)}`).catch((error: NodeJS.ErrnoException) => {
            if (error.code === "EEXIST") throw invalid("An attachment already exists at this path. Resolve it before uploading again.");
            throw error;
          });
          await parent.sync();
          await this.assertRecordLocation(parent, dirname(relativePath));
          if (resume && !this.disposed) {
            const now = Date.now();
            for (const [key, receipt] of this.completed) if (receipt.expires <= now) this.completed.delete(key);
            if (this.completed.size >= 64) this.completed.delete(this.completed.keys().next().value!);
            this.completed.set(id, { attachmentId, filename, mimeType, total, offset, owner, sha256: resume.sha256,
              lastChunkHash: createHash("sha256").update(base64).digest("hex"), expires: now + IDLE_MS });
          }
          this.changed();
          return { absolutePath: this.scope.path(relativePath), relativePath, mimeType, bytes: total };
        } finally { await parent.close(); }
      } finally {
        current.busy = false;
        // Refusal before admission leaves the previous offset and deadline intact.
        const remaining = retention(current) - (Date.now() - current.lastChunkAt);
        if (!keep || remaining <= 0) await this.remove(id, current);
        else {
          current.timer = setTimeout(() => { void this.remove(id, current); }, remaining);
          current.timer.unref();
        }
      }
    })();
    current.done = task;
    return task;
  }
}
