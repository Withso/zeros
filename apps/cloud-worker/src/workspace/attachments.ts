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
const invalid = (message: string) => new WorkspaceError("ATTACHMENT_INVALID", message);

function retention(upload: Upload): number {
  return upload.sha256 ? RESUME_MS : IDLE_MS;
}

function active(upload: Upload): boolean {
  return upload.busy || Date.now() - upload.lastChunkAt < IDLE_MS;
}

// All checkouts on one worker share the same disk. Serialize admission and the
// bounded chunk write only. Checksums and publication can proceed independently.
export class AttachmentBudget {
  private readonly partials = new Map<Upload, () => Promise<void>>();
  private tail = Promise.resolve();

  constructor(private readonly maxBytes = 1_000_000_000) {}

  release(upload: Upload): void { this.partials.delete(upload); }

  append(upload: Upload, chunk: Buffer, remove: () => Promise<void>): Promise<void> {
    const task = this.tail.then(async () => {
      for (;;) {
        const disk = await statfs(dirname(upload.path));
        let bytes = chunk.length;
        for (const part of this.partials.keys()) bytes += part.offset;
        if (bytes <= this.maxBytes && (this.partials.has(upload) || this.partials.size < 32) &&
            disk.bavail * disk.bsize >= DISK_RESERVE + chunk.length) break;
        const oldest = [...this.partials].find(([part]) => !part.busy);
        if (!oldest) throw invalid("Not enough space for this upload.");
        await oldest[1]();
        if (this.partials.has(oldest[0])) throw invalid("Could not free attachment space.");
      }
      this.partials.delete(upload);
      this.partials.set(upload, remove);
      let written = 0;
      while (written < chunk.length) {
        const { bytesWritten } = await upload.file!.write(chunk, written, chunk.length - written, upload.offset + written);
        if (!bytesWritten) throw invalid("The attachment could not be saved.");
        written += bytesWritten;
      }
      upload.offset += written;
    });
    this.tail = task.catch(() => {});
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
  private storageIdentity?: { dev: number; ino: number; root: string };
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
  private async prepareStorage(): Promise<void> {
    this.storage ??= (async () => {
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      const info = await lstat(this.directory), root = await realpath(this.scope.root), directory = await realpath(this.directory);
      if (!info.isDirectory() || info.isSymbolicLink() || directory === root || directory.startsWith(root + sep) || (await stat(root)).dev !== info.dev) throw invalid("Attachment temporary storage is unavailable outside this checkout.");
      this.storageIdentity = { dev: info.dev, ino: info.ino, root: directory };
      // Reclaim only our stale regular partial files. A new worker never scans
      // the user's checkout or follows a symlink during interrupted cleanup.
      const entries = await opendir(this.directory);
      let visited = 0;
      for await (const entry of entries) {
        if (++visited > 128) break;
        if (!/^upload-[a-f0-9-]{36}\.part$/.test(entry.name) || !entry.isFile()) continue;
        const path = join(this.directory, entry.name), file = await lstat(path).catch(() => null);
        if (file?.isFile() && Date.now() - file.mtimeMs > RESUME_MS) await rm(path, { force: true });
      }
    })();
    const preparing = this.storage;
    try { await preparing; }
    catch (error) {
      // A failed first attempt must not poison every Retry until worker restart.
      if (this.storage === preparing) { this.storage = undefined; this.storageIdentity = undefined; }
      throw error;
    }
    const identity = this.storageIdentity!, current = await lstat(this.directory);
    if (!current.isDirectory() || current.dev !== identity.dev || current.ino !== identity.ino || await realpath(this.directory) !== identity.root) throw invalid("Attachment temporary storage changed.");
  }
  private remove(id: string, upload: Upload): Promise<void> {
    return upload.removing ??= this.unlink(id, upload);
  }
  private async unlink(id: string, upload: Upload): Promise<void> {
    if (this.uploads.get(id) === upload) this.uploads.delete(id);
    clearTimeout(upload.timer);
    await upload.file?.close().catch(() => {});
    // The held fd may already be closed, but never traverse a replaced parent.
    try {
      const current = await lstat(this.directory);
      if (current.dev === this.storageIdentity?.dev && current.ino === this.storageIdentity?.ino) {
        await rm(upload.path, { force: true });
        this.budget.release(upload);
      }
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
        current.file ??= await open(current.path, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
        if (await realpath(descriptorPath(current.file)) !== current.path) throw invalid("Attachment temporary file moved.");
        await this.budget.append(current, chunk, () => this.remove(id, current));
        if (current.offset !== total) {
          current.lastChunkAt = Date.now();
          current.timer = setTimeout(() => { void this.remove(id, current); }, retention(current));
          current.timer.unref();
          return { absolutePath: "", relativePath: "", mimeType, bytes: current.offset, pending: true };
        }
        await current.file.sync();
        if (current.sha256) await verify(current.file, total, current.sha256);
        const relativePath = contextAttachmentPath(attachmentId, safeAttachmentFilename(filename));
        const { parent } = await this.checked.writeParent(relativePath);
        try {
          await this.assertRecordLocation(parent, dirname(relativePath));
          await this.prepareStorage();
          const info = await current.file.stat(), named = await lstat(current.path);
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
      } catch (error) {
        await this.remove(id, current); throw error;
      } finally {
        current.busy = false;
        if (current.offset === total) await this.remove(id, current);
      }
    })();
    current.done = task;
    return task;
  }
}
