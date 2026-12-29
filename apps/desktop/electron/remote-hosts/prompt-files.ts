import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { constants, lstatSync, readdirSync, realpathSync, renameSync, unlinkSync } from "node:fs";
import { open, statfs, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { ATTACHMENT_LIMITS, MessageFileSchema, type MessageFile } from "../../shared/remote-attachment-contract";
import { noSpaceLeft } from "../../src/engine/host/file-problem";
import { accountControllerRoot, accountControllerRoots, changeDirectory, CONTROLLER_FILE_LIMIT, ensurePrivateDirectory, type DeviceKeySealing } from "./controller-identity";
import { createWorkspaceStorage, WorkspaceStorageError } from "./workspace-storage";

export const PROMPT_FILE_LIMITS = Object.freeze({
  /** On this device, whatever accounts it has. As much as one workspace takes. */
  totalBytes: ATTACHMENT_LIMITS.workspaceBytes,
  /** Free space left on the disk. */
  reserveBytes: 256 * 1024 * 1024,
  ageMs: 30 * 24 * 60 * 60_000,
  /** How long one stays that no message names. The message that will name it may still be on its way here. */
  unnamedMs: 60_000,
});
const FOLDER = "message-files", PIECE = 1024 * 1024, TAG = 16;
const fileName = /^[a-f0-9]{24}-([0-9a-f-]{36})\.sealed$/;
const headerSchema = z.strictObject({ file: MessageFileSchema, digest: z.string().regex(/^[0-9a-f]{64}$/), key: z.base64().length(44) });

/** One file on its way here. After an error nothing of it is left. */
export interface PromptFileWriter {
  /** The next bytes, in order. */
  write(bytes: Uint8Array): Promise<void>;
  /** Only from here on there is a file. */
  finish(): Promise<void>;
  abandon(): Promise<void>;
}
export interface KeptPromptFile {
  file: MessageFile;
  /** SHA-256 of what is in it. */
  digest: string;
  /** Null once the file is gone, or isn't what was written. */
  read(offset: number, length: number): Promise<Buffer | null>;
}

/** Files being written, by their temporary name. One that isn't listed any more was cleared, and is never published. */
const writing = new Map<string, { size: number; left: number }>();

const unavailable = () => new WorkspaceStorageError("unavailable");
const codeOf = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code ?? "";
const isMissing = (error: unknown) => codeOf(error) === "ENOENT";
/** Nothing that reaches a caller names a file or a path. */
const failure = (error: unknown) =>
  error instanceof WorkspaceStorageError ? error : new WorkspaceStorageError(noSpaceLeft(error) ? "no-space" : "unavailable");

function remove(file: string): void {
  try { unlinkSync(file); }
  catch (error) { if (!isMissing(error)) throw error; }
}

function folderOf(dir: string): string | null {
  try { return path.join(realpathSync(dir), FOLDER); }
  catch (error) { if (isMissing(error)) return null; throw error; }
}

/** What lies in an account's folder. None, where nobody ever had a file. */
function filesIn(folder: string | null): string[] {
  try { return folder ? readdirSync(folder).map(name => path.join(folder, name)) : []; }
  catch (error) { if (isMissing(error)) return []; throw error; }
}

const statOf = (file: string) => lstatSync(file, { throwIfNoEntry: false });
/** Leads a file's name with its computer, so clearing one needs neither the keychain nor an index. */
const hostPrefix = (hostId: string) => createHash("sha256").update(JSON.stringify(["zeros.workspace.v1", "files", hostId])).digest("hex").slice(0, 24) + "-";

/** Removes an account's files, or those that wait for one computer. A file still being written ends too. Needs no keychain. */
export function clearPromptFiles(dir: string, hostId?: string): void {
  const folder = folderOf(dir), prefix = folder && path.join(folder, hostId === undefined ? "" : hostPrefix(hostId));
  if (!prefix) return;
  for (const file of [...writing.keys()]) if (file.startsWith(prefix)) writing.delete(file);
  for (const file of filesIn(folder)) if (file.startsWith(prefix)) remove(file);
}

/** Removes what waited too long, and what a crash left unfinished. Needs no keychain. */
export function tidyPromptFiles(dir: string, now = Date.now()): void {
  for (const file of filesIn(folderOf(dir))) {
    if (writing.has(file)) continue;
    const stat = statOf(file);
    if (stat && (!fileName.test(path.basename(file)) || now - stat.mtimeMs > PROMPT_FILE_LIMITS.ageMs)) remove(file);
  }
}

/** Runs for each account's folder. One that can't be cleared doesn't keep the others. */
function forEachOf(roots: readonly string[], work: (root: string) => void): void {
  let failed: unknown;
  for (const root of roots) try { work(root); } catch (error) { failed ??= error; }
  if (failed !== undefined) throw failed;
}
/** The files of an account that a person signed out, or of every account but those that are signed in. */
export function clearLeftFiles(userData: string, left: { signedOut: string } | { held: readonly string[] }): void {
  if ("signedOut" in left) return clearPromptFiles(accountControllerRoot(userData, left.signedOut));
  const held = new Set(left.held.map(account => accountControllerRoot(userData, account)));
  forEachOf(accountControllerRoots(userData).filter(root => !held.has(root)), root => clearPromptFiles(root));
}
export const tidyAllPromptFiles = (userData: string): void => forEachOf(accountControllerRoots(userData), root => tidyPromptFiles(root));

/** Every piece has a number of its own under a key of its own, so none can stand in for another. */
function nonceOf(index: number): Buffer {
  const nonce = Buffer.alloc(12);
  nonce.writeUInt32BE(index, 8);
  return nonce;
}
const sealedSize = (size: number) => size + Math.ceil(size / PIECE) * TAG;

async function writeWhole(handle: FileHandle, bytes: Uint8Array, position: number): Promise<void> {
  for (let done = 0; done < bytes.length;) done += (await handle.write(bytes, done, bytes.length - done, position + done)).bytesWritten;
}
async function readWhole(handle: FileHandle, length: number, position: number): Promise<Buffer | null> {
  const bytes = Buffer.alloc(length);
  for (let done = 0; done < length;) {
    const { bytesRead } = await handle.read(bytes, done, length - done, position + done);
    if (!bytesRead) return null;
    done += bytesRead;
  }
  return bytes;
}

/** Null: there is no such file, or not one that this app made and nobody else can open. */
async function withFile<T>(file: string, read: (handle: FileHandle, size: number) => Promise<T | null>): Promise<T | null> {
  let handle: FileHandle;
  try { handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { if (isMissing(error) || codeOf(error) === "ELOOP") return null; throw error; }
  try {
    const stat = await handle.stat(), uid = process.getuid?.();
    return stat.isFile() && stat.nlink === 1 && (stat.mode & 0o077) === 0 && (uid === undefined || stat.uid === uid) ? await read(handle, stat.size) : null;
  } finally { await handle.close(); }
}

async function guarded<T>(work: () => Promise<T>): Promise<T> {
  try { return await work(); }
  catch (error) { throw failure(error); }
}

/**
 * The files of messages that wait on this device, sealed as the messages are:
 * each under a key of its own, which only the keychain opens. They lie in the
 * account's folder, apart from the messages' records, which hold their names.
 * `accounts`: the folders of every account here, which share the limit.
 */
export function createPromptFiles(dir: string, sealing: DeviceKeySealing, { now = Date.now, accounts = () => [] }: { now?: () => number; accounts?: () => readonly string[] } = {}) {
  const { queue, vault } = createWorkspaceStorage(dir, sealing, now), folder = path.join(vault.root, FOLDER);
  const place = (hostId: string, attachmentId: string) => ({
    file: path.join(folder, `${hostPrefix(hostId)}${attachmentId}.sealed`),
    header: vault.sealed(vault.keyOf("file", JSON.stringify([hostId, attachmentId]))),
  });
  const used = () => {
    const folders = new Set([folder, ...accounts().map(folderOf)]);
    const lying = [...folders].flatMap(filesIn).filter(file => !writing.has(file)).reduce((sum, file) => sum + (statOf(file)?.size ?? 0), 0);
    return [...writing.values()].reduce((sum, { size }) => sum + size, lying);
  };
  /** With what the others still have to write. A disk that doesn't answer says it itself, once it is full. */
  const isCrowded = async () => {
    const disk = await statfs(folder).catch(() => null), left = [...writing.values()].reduce((sum, file) => sum + file.left, 0);
    return !!disk && disk.bavail * disk.bsize < left + PROMPT_FILE_LIMITS.reserveBytes;
  };

  /** Null: it is here already. */
  const begin = (hostId: string, input: MessageFile): Promise<PromptFileWriter | null> => guarded(async () => {
    const file = MessageFileSchema.parse(input), { file: target, header } = place(hostId, file.attachmentId);
    if (!await sealing.available()) throw new WorkspaceStorageError("locked");
    vault.verifyRoot();
    ensurePrivateDirectory(folder);
    if (statOf(target)) return null;
    // A window that was loaded again begins again.
    for (const other of [...writing.keys()]) if (other.startsWith(target)) { writing.delete(other); remove(other); }
    if (used() + file.size > PROMPT_FILE_LIMITS.totalBytes) throw new WorkspaceStorageError("files-full");
    const temp = `${target}.${randomUUID()}.tmp`, room = { size: file.size, left: file.size };
    let handle: FileHandle | undefined;
    const live = () => { if (writing.get(temp) !== room) throw unavailable(); };
    const abandon = async () => {
      if (writing.get(temp) === room) writing.delete(temp);
      await handle?.close().catch(() => {});
      remove(temp);
    };
    const step = async (work: () => Promise<void>) => {
      try {
        live();
        await work();
      } catch (error) {
        await abandon().catch(() => {});
        throw failure(error);
      }
    };
    writing.set(temp, room);
    await step(async () => {
      if (await isCrowded()) throw new WorkspaceStorageError("no-space");
      handle = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      // As for every file here: the umask can take the owner's own right to read it.
      await handle.chmod(0o600);
      live();
    });

    const key = randomBytes(32), hash = createHash("sha256"), piece = Buffer.alloc(PIECE);
    let filled = 0, pieces = 0, taken = 0;
    const seal = (plain: Buffer) => {
      const cipher = createCipheriv("aes-256-gcm", key, nonceOf(pieces)), at = pieces++ * (PIECE + TAG);
      return { at, bytes: Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]), size: plain.length };
    };
    const save = async ({ at, bytes, size }: ReturnType<typeof seal>) => {
      await writeWhole(handle!, bytes, at);
      room.left -= size;
    };
    return {
      write: bytes => step(async () => {
        if (taken + bytes.length > file.size) throw unavailable();
        taken += bytes.length;
        hash.update(bytes);
        for (let at = 0; at < bytes.length;) {
          const part = bytes.subarray(at, at + PIECE - filled);
          piece.set(part, filled);
          at += part.length;
          filled += part.length;
          if (filled < PIECE) continue;
          filled = 0;
          await save(seal(piece));
        }
        live();
      }),
      finish: () => step(async () => {
        if (taken !== file.size) throw unavailable();
        if (filled) await save(seal(piece.subarray(0, filled)));
        const sealed = Buffer.from(await header.encode({ file, digest: hash.digest("hex"), key: key.toString("base64") }), "latin1"), length = Buffer.alloc(4);
        length.writeUInt32BE(sealed.length);
        await writeWhole(handle!, Buffer.concat([sealed, length]), sealedSize(file.size));
        await handle!.sync();
        await handle!.close();
        vault.verifyRoot();
        try { changeDirectory(folder, () => renameSync(temp, target)); }
        catch (error) { remove(target); throw error; }
        writing.delete(temp);
      }),
      abandon: () => guarded(abandon),
    };
  });

  /** Null: it is gone, or damaged. A locked keychain throws, as the file may well be there. */
  const read = (hostId: string, attachmentId: string): Promise<KeptPromptFile | null> => guarded(async () => {
    const { file: target, header } = place(hostId, attachmentId);
    const found = await withFile(target, async (handle, size) => {
      const end = size - 4, length = end < 0 ? null : (await readWhole(handle, 4, end))?.readUInt32BE();
      if (!length || length > Math.min(end, CONTROLLER_FILE_LIMIT)) return null;
      const sealed = await readWhole(handle, length, end - length);
      const opened = sealed && await header.decode(sealed.toString("latin1")).then(({ data }) => headerSchema.parse(data), error => {
        if (error instanceof WorkspaceStorageError && error.code === "locked") throw error;
        return null;
      });
      return opened && opened.file.attachmentId === attachmentId && sealedSize(opened.file.size) === end - length ? opened : null;
    });
    if (!found) return null;
    const { file, digest } = found, key = Buffer.from(found.key, "base64");
    return {
      file, digest,
      read: (offset, length) => guarded(() => withFile(target, async handle => {
        const end = Math.min(offset + length, file.size), first = Math.floor(offset / PIECE), parts: Buffer[] = [];
        for (let index = first; index * PIECE < end; index++) {
          const size = Math.min(PIECE, file.size - index * PIECE), sealed = await readWhole(handle, size + TAG, index * (PIECE + TAG));
          if (!sealed) return null;
          const decipher = createDecipheriv("aes-256-gcm", key, nonceOf(index), { authTagLength: TAG }).setAuthTag(sealed.subarray(size));
          try { parts.push(Buffer.concat([decipher.update(sealed.subarray(0, size)), decipher.final()])); }
          catch { return null; }
        }
        return Buffer.concat(parts).subarray(offset - first * PIECE, Math.max(offset, end) - first * PIECE);
      })),
    };
  });

  /** Removes the files that nothing written here names any more. None, while a record can't be read or changes meanwhile. */
  const sweep = (): Promise<void> => guarded(async () => {
    const before = now() - PROMPT_FILE_LIMITS.unnamedMs;
    const old = filesIn(folder).filter(file => fileName.test(path.basename(file)) && (statOf(file)?.mtimeMs ?? Infinity) < before);
    if (!old.length) return;
    const { ids, unchanged } = await queue.fileIds();
    if (unchanged()) for (const file of old) if (!ids.has(fileName.exec(path.basename(file))![1]!)) remove(file);
  });

  return { begin, open: read, sweep };
}
export type StoredPromptFiles = ReturnType<typeof createPromptFiles>;
