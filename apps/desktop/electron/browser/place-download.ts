// The last step of a download: from the private folder it was loaded into to
// the person's folder, whole or not at all. A page never writes there.

import { randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { link, open, readFile, readdir, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";

import { splitFileName } from "./files";

const MAX_SAME_NAME = 1_000;
const HIDDEN_COPY = /^\.zeros-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.download$/;
export const isCopyNote = (name: string): boolean => /^copy-.*\.json$/.test(name);

/** What `link` says on a disk that has no hard links. */
const NO_LINKS = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EMLINK", "EXDEV"]);

export interface PlaceDownloadInput {
  source: string;
  folder: string;
  name: string;
  /** Private folder for the note that lets the next start find a copy a crash
   * left in `folder`. */
  journalRoot: string;
  /** The source stays, as a file of its own. */
  keepSource?: boolean;
  /** Puts the Mac's mark for files from the internet on a copy. */
  mark?: (file: string) => Promise<unknown>;
  /** Ends a copy that is under way. */
  signal?: AbortSignal;
  /** Tests only: a disk that is full, far away or simple. */
  files?: Partial<FileSteps>;
}

interface FileSteps {
  link(from: string, to: string): Promise<void>;
  copy(from: string, to: string, signal?: AbortSignal): Promise<void>;
}

const COPY_BYTES = 1024 * 1024;

const copy: FileSteps["copy"] = (from, to, signal) =>
  pipeline(
    createReadStream(from, { highWaterMark: COPY_BYTES }),
    createWriteStream(to, { flags: "wx", highWaterMark: COPY_BYTES }),
    { signal },
  );

const code = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code ?? "";

/** Saves `source` as `name` in `folder` and returns its path. A name that is
 * taken gets a number ("report (2).csv"). It never overwrites, never makes
 * `folder`, and leaves nothing there when it throws. */
export async function placeDownload(input: PlaceDownloadInput): Promise<string> {
  const files: FileSteps = { link, copy, ...input.files };
  if (!input.keepSource) {
    try {
      const target = await firstFree(input, (path) => files.link(input.source, path));
      await unlink(input.source).catch(() => undefined);
      return target;
    } catch (error) {
      if (!NO_LINKS.has(code(error))) throw error;
    }
  }

  const hidden = join(input.folder, `.zeros-${randomUUID()}.download`);
  const note = join(input.journalRoot, `copy-${randomUUID()}.json`);
  let reserved: string | null = null;
  await writeFile(note, JSON.stringify([hidden]), { mode: 0o600 });
  try {
    await files.copy(input.source, hidden, input.signal);
    await input.mark?.(hidden);
    input.signal?.throwIfAborted();
    let target: string;
    try {
      target = await firstFree(input, (path) => files.link(hidden, path));
      await unlink(hidden).catch(() => undefined);
    } catch (error) {
      if (!NO_LINKS.has(code(error))) throw error;
      // Taking the name with an empty file first keeps the rename from
      // replacing somebody else's.
      target = await firstFree(input, async (path) => {
        await (await open(path, "wx")).close();
        reserved = path;
      });
      await writeFile(note, JSON.stringify([hidden, target]));
      await rename(hidden, target);
      reserved = null;
    }
    if (!input.keepSource) await unlink(input.source).catch(() => undefined);
    return target;
  } catch (error) {
    await unlink(hidden).catch(() => undefined);
    if (reserved) await unlink(reserved).catch(() => undefined);
    throw error;
  } finally {
    await unlink(note).catch(() => undefined);
  }
}

async function firstFree(
  { folder, name }: PlaceDownloadInput,
  take: (path: string) => Promise<void>,
): Promise<string> {
  const { stem, ending } = splitFileName(name);
  for (let number = 1; number <= MAX_SAME_NAME; number += 1) {
    const path = join(folder, number === 1 ? name : `${stem} (${number})${ending}`);
    try {
      await take(path);
      return path;
    } catch (error) {
      if (code(error) !== "EEXIST") throw error;
    }
  }
  throw new Error("The folder already has too many files with this name.");
}

/** Removes what earlier runs left: their half loaded files, and the copies
 * their notes name. `current` is this run's folder. */
export async function sweepDownloads(savingRoot: string, current: string): Promise<void> {
  const runs = await readdir(savingRoot).catch(() => []);
  for (const run of runs) {
    if (run === current) continue;
    const root = join(savingRoot, run);
    for (const name of await readdir(root).catch(() => [])) {
      if (isCopyNote(name)) await removeNoted(join(root, name));
    }
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function removeNoted(note: string): Promise<void> {
  let noted: unknown;
  try {
    noted = JSON.parse(await readFile(note, "utf8"));
  } catch {
    return;
  }
  if (!Array.isArray(noted)) return;
  const [copy, reserved] = noted as unknown[];
  if (typeof copy !== "string" || !HIDDEN_COPY.test(basename(copy))) return;
  await unlink(copy).catch(() => undefined);
  // A name taken for the copy that never got its file.
  if (typeof reserved !== "string" || dirname(reserved) !== dirname(copy)) return;
  const left = await stat(reserved).catch(() => null);
  if (left?.isFile() && left.size === 0) await unlink(reserved).catch(() => undefined);
}
