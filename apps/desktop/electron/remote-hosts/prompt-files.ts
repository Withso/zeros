import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { constants, lstatSync, readdirSync, realpathSync, renameSync, unlinkSync } from "node:fs";
import { open, statfs, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { ATTACHMENT_LIMITS, FileSourceSchema, MessageFileSchema, type FileSource, type MessageFile } from "../../shared/remote-attachment-contract";
import { noSpaceLeft } from "../../src/engine/host/file-problem";
import { accountControllerRoot, accountControllerRoots, changeDirectory, CONTROLLER_FILE_LIMIT, ensurePrivateDirectory, readPrivateFile, writeNewPrivateFile, type DeviceKeySealing } from "./controller-identity";
import { createWorkspaceStorage, WorkspaceStorageError } from "./workspace-storage";

export const PROMPT_FILE_LIMITS = Object.freeze({
  /** On this device, whatever accounts it has. As much as one workspace takes. */
  totalBytes: ATTACHMENT_LIMITS.workspaceBytes,
  /** Free space left on the disk. */
  reserveBytes: 256 * 1024 * 1024,
  /** Days on which this app itself saw one wait. A clock that is wrong once must not end them all. */
  days: 30,
  /** How long one stays that no message names. The message that will name it may still be on its way here, or a box puts it back. */
  unnamedMs: 60_000,
  /** How long one counts that no message names yet. A box or its message does that at once. */
  arrivingMs: 5_000,
});
const FOLDER = "message-files", PIECE = 1024 * 1024, TAG = 16;
const fileName = /^[a-f0-9]{24}-([0-9a-f-]{36})\.sealed$/;
/** Undefined for what isn't a whole file. */
const idOf = (file: string) => fileName.exec(path.basename(file))?.[1];
const headerSchema = z.strictObject({ file: MessageFileSchema, digest: z.string().regex(/^[0-9a-f]{64}$/), key: z.base64().length(44), source: FileSourceSchema.optional() });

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
  source?: FileSource;
  /** SHA-256 of what is in it. */
  digest: string;
  /** Null once the file is gone, or isn't what was written. */
  read(offset: number, length: number): Promise<Buffer | null>;
}

/** Files being written, by their temporary name. One that isn't listed any more was cleared, and is never published. */
const writing = new Map<string, { size: number; left: number }>();
/** How often everything in a folder was cleared. A store that was opened before that writes nothing any more. */
const clearings = new Map<string, number>();
/** Since when no message is known to name a file: a window just heard that it is here, or a look found none. By the time since
 * this app's start, which no clock changes. */
const unnamed = new Map<string, number>();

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

/** Beside the folder: on how many days each file was seen there, the last such day, and those that could not be removed. */
const noteSchema = z.object({ day: z.string(), seen: z.record(z.string(), z.number()), left: z.array(z.string()) });
type Note = z.infer<typeof noteSchema>;
const noteOf = (folder: string) => `${folder}.json`;
/** Without one every file waits its days anew. */
function readNote(folder: string): Note {
  try { return noteSchema.parse(JSON.parse(readPrivateFile(noteOf(folder)) ?? "")); }
  catch { return { day: "", seen: {}, left: [] }; }
}
function saveNote(folder: string, { day, seen, left }: Note): void {
  const lies = (name: string) => !!statOf(path.join(folder, name));
  const note = { day, seen: Object.fromEntries(Object.entries(seen).filter(([name]) => lies(name))), left: left.filter(lies) }, file = noteOf(folder), temp = `${file}.tmp`;
  if (!Object.keys(note.seen).length && !note.left.length) return remove(file);
  if (JSON.stringify(note) === JSON.stringify(readNote(folder))) return;
  remove(temp);
  writeNewPrivateFile(temp, JSON.stringify(note));
  changeDirectory(path.dirname(folder), () => renameSync(temp, file));
}
/** It counts as gone. */
const isLeft = (file: string) => readNote(path.dirname(file)).left.includes(path.basename(file));

/** Runs for each, and says only then that one failed. */
function forEachOf<T>(all: readonly T[], work: (one: T) => void): void {
  let failed: unknown;
  for (const one of all) try { work(one); } catch (error) { failed ??= error; }
  if (failed !== undefined) throw failed;
}
/** One that can't be removed doesn't keep the others. It is noted, and tried again at the next start. */
function removeAll(folder: string, files: readonly string[], note = readNote(folder)): void {
  const left = new Set(note.left);
  forEachOf([
    () => forEachOf(files, file => {
      try { remove(file); }
      catch (error) {
        if (fileName.test(path.basename(file))) left.add(path.basename(file));
        throw error;
      }
    }),
    () => saveNote(folder, { ...note, left: [...left] }),
  ], step => step());
}

/** Removes an account's files, or those that wait for one computer. A file still being written ends too. Needs no keychain. */
export function clearPromptFiles(dir: string, hostId?: string): void {
  const folder = folderOf(dir), prefix = folder && path.join(folder, hostId === undefined ? "" : hostPrefix(hostId));
  if (!folder || !prefix) return;
  if (hostId === undefined) clearings.set(folder, (clearings.get(folder) ?? 0) + 1);
  for (const file of [...writing.keys()]) if (file.startsWith(prefix)) writing.delete(file);
  removeAll(folder, filesIn(folder).filter(file => file.startsWith(prefix)));
}

/** Removes what waited too long, what a crash left unfinished, and what could not be removed before. Needs no keychain. */
export function tidyPromptFiles(dir: string, now = Date.now()): void {
  const folder = folderOf(dir);
  if (!folder) return;
  const note = readNote(folder), day = new Date(now).toISOString().slice(0, 10), files = filesIn(folder).filter(file => !writing.has(file));
  const names = files.map(file => path.basename(file)).filter(name => fileName.test(name));
  // A clock that jumps back begins no day, so one that is reset again and again counts none twice.
  const seen = day <= note.day ? note.seen : Object.fromEntries(names.map(name => [name, (note.seen[name] ?? 0) + 1]));
  removeAll(folder, files.filter(file => {
    const name = path.basename(file);
    return !fileName.test(name) || note.left.includes(name) || (seen[name] ?? 0) > PROMPT_FILE_LIMITS.days;
  }), { ...note, day, seen });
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
  const opened = clearings.get(folder);
  /** Those that wait, but for a damaged one that is replaced. One whose message is gone lies here for a moment more, in nobody's way. */
  const used = async (except: string) => {
    const others = accounts().filter(at => folderOf(at) !== folder), sizeOf = (files: readonly string[]) => files.reduce((sum, file) => sum + (statOf(file)?.size ?? 0), 0);
    let sum = [...writing.values()].reduce((all, { size }) => all + size, 0);
    for (const [at, names] of [[folder, () => queue], ...others.map(dir => [folderOf(dir), () => createWorkspaceStorage(dir, sealing, now).queue] as const)] as const) {
      const lying = filesIn(at).filter(file => file !== except && !writing.has(file));
      if (!lying.length) continue;
      // While a message can't be read, every file may be one of its own.
      const ids = await names().fileIds().then(found => found.ids, () => null);
      sum += sizeOf(lying.filter(file => !ids || ids.has(idOf(file) ?? "") || performance.now() - (unnamed.get(file) ?? -Infinity) < PROMPT_FILE_LIMITS.arrivingMs));
    }
    return sum;
  };
  /** With what the others still have to write. A disk that doesn't answer says it itself, once it is full. */
  const isCrowded = async () => {
    const disk = await statfs(folder).catch(() => null), left = [...writing.values()].reduce((sum, file) => sum + file.left, 0);
    return !!disk && disk.bavail * disk.bsize < left + PROMPT_FILE_LIMITS.reserveBytes;
  };

  /** Null: it is here already. */
  const begin = (hostId: string, input: MessageFile, source?: FileSource): Promise<PromptFileWriter | null> => guarded(async () => {
    const file = MessageFileSchema.parse(input), { file: target, header } = place(hostId, file.attachmentId);
    // A window that was loaded again begins again.
    for (const other of [...writing.keys()]) if (other.startsWith(target)) { writing.delete(other); remove(other); }
    const temp = `${target}.${randomUUID()}.tmp`, room = { size: 0, left: 0 };
    let handle: FileHandle | undefined, here = false;
    const live = () => { if (writing.get(temp) !== room || clearings.get(folder) !== opened) throw unavailable(); };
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
    // From now on a sign-out ends it, also while the keychain is asked.
    writing.set(temp, room);
    await step(async () => {
      if (!await sealing.available()) throw new WorkspaceStorageError("locked");
      live();
      vault.verifyRoot();
      ensurePrivateDirectory(folder);
      here = !!statOf(target) && await isWhole(hostId, file.attachmentId);
      live();
      if (here) return;
      room.size = room.left = file.size;
      if (await used(target) > PROMPT_FILE_LIMITS.totalBytes) throw new WorkspaceStorageError("files-full");
      live();
      if (await isCrowded()) throw new WorkspaceStorageError("no-space");
      handle = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      // As for every file here: the umask can take the owner's own right to read it.
      await handle.chmod(0o600);
      live();
    });
    if (here) {
      writing.delete(temp);
      unnamed.set(target, performance.now());
      return null;
    }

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
        const sealed = Buffer.from(await header.encode({ file, digest: hash.digest("hex"), key: key.toString("base64"), ...(source && { source }) }), "latin1"), length = Buffer.alloc(4);
        length.writeUInt32BE(sealed.length);
        await writeWhole(handle!, Buffer.concat([sealed, length]), sealedSize(file.size));
        await handle!.sync();
        const mine = await handle!.stat();
        await handle!.close();
        // Nothing waits between this look and the new name: no sign-out and no newer try comes in between.
        live();
        vault.verifyRoot();
        if (isLeft(target)) { const note = readNote(folder); saveNote(folder, { ...note, left: note.left.filter(name => name !== path.basename(target)) }); }
        try { changeDirectory(folder, () => renameSync(temp, target)); }
        catch (error) {
          const lies = statOf(target);
          if (lies?.dev === mine.dev && lies.ino === mine.ino) remove(target);
          throw error;
        }
        writing.delete(temp);
        unnamed.set(target, performance.now());
      }),
      abandon: () => guarded(abandon),
    };
  });

  /** Null: it is gone, or damaged. A locked keychain throws, as the file may well be there. */
  const read = (hostId: string, attachmentId: string): Promise<KeptPromptFile | null> => guarded(async () => {
    const { file: target, header } = place(hostId, attachmentId);
    if (isLeft(target)) return null;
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
    const { file, digest, source } = found, key = Buffer.from(found.key, "base64");
    return {
      file, digest, ...(source && { source }),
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

  /** Every piece of it opens. */
  const isWhole = async (hostId: string, attachmentId: string) => {
    const kept = await read(hostId, attachmentId);
    if (!kept) return false;
    for (let at = 0; at < kept.file.size; at += PIECE) if (!await kept.read(at, PIECE)) return false;
    return true;
  };

  /**
   * Removes the files that nothing written here has named for a minute. One look isn't enough: a box can save a moment later
   * what was cut out of another one. None, while a record can't be read or changes meanwhile. True: some may go at a next look.
   */
  const sweep = (): Promise<boolean> => guarded(async () => {
    const lying = filesIn(folder).filter(idOf);
    for (const file of unnamed.keys()) if (path.dirname(file) === folder && !lying.includes(file)) unnamed.delete(file);
    if (!lying.length) return false;
    const { ids, unchanged } = await queue.fileIds();
    if (!unchanged()) return true;
    const loose = lying.filter(file => !ids.has(idOf(file)!)), at = performance.now();
    for (const file of lying) if (!loose.includes(file)) unnamed.delete(file);
    for (const file of loose) if (!unnamed.has(file)) unnamed.set(file, at);
    const gone = loose.filter(file => at - unnamed.get(file)! >= PROMPT_FILE_LIMITS.unnamedMs);
    removeAll(folder, gone);
    for (const file of gone) unnamed.delete(file);
    return loose.length > gone.length;
  });

  /** Without the keychain, so a damaged one counts. */
  const has = (hostId: string, attachmentId: string): boolean => {
    const { file } = place(hostId, attachmentId);
    return !!statOf(file) && !isLeft(file);
  };

  return { begin, open: read, has, sweep };
}
export type StoredPromptFiles = ReturnType<typeof createPromptFiles>;
