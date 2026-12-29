import { AsyncResource } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync, readSync, renameSync, rmSync } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import type { LfsFileState } from "../../../shared/lfs-file-state";
import { getLoginShellPath } from "../agents/adapters/shared/login-shell-path";
import { sanitizeProbedPath } from "../env/launcher-env";
import { LOCAL_READ_FLAGS, openLocalDirectory, openLocalFile } from "../local-orchestration/filesystem";
import { mapBounded } from "./bounded-parallel";
import { configuredPullRemote, engineLfsBinary, findWorktreeTerritory, runGit, runGitRead } from "./git-exec";
import { copyGitTemporaryFile } from "./git-temporary";
import { withWorkspaceGitMutation } from "./mutation-lock";

/* Zeros' Git runs no filters, so what it writes for a file that Git LFS keeps elsewhere is a stand-in: a few lines that name
 * the real file. After an operation that wrote files, this step gets the real ones and puts them in place, in the background. */

/** Which stand-ins to replace: those written since a time, those left over from before, or named ones. */
interface LfsRequest { since?: number; left?: boolean; paths?: string[] }
interface Checkout { root: string; gitDir: string; common: string }
interface Entry { mode: string; oid: string; stage: string }
/** With the `bytes` of a stand-in, or without for a real file. */
interface Written { path: string; mode: string; oid: string; size: number; bytes?: Buffer }
interface StandIn extends Written { bytes: Buffer }

const HEADER = "version https://git-lfs.github.com/spec/v1\n";
const MAX_STAND_IN = 1_024;
const FOLDER = "zeros-lfs-";
/** The files that couldn't be had yet, so that the next Pull tries them again, also after a restart. */
const LEFT = "zeros-lfs-files";
/** Other Git operations of Zeros wait while the files are put in place and compared, so that happens in parts. */
const PART_BYTES = 64 * 1024 * 1024;
const ANSWER_MS = 5_000;
/** Without an answer Git LFS tries every file again and again, so a download ends when nothing has arrived for `quietMs`.
 * Another Git command that holds Git's list is waited for up to `lockMs`. */
export const lfsLimits = { quietMs: 30_000, lockMs: 3_000 };

const steps = new Map<string, { done: Promise<void>; next: LfsRequest | null }>();
const asked = new Set<string>();
const rules = new Map<string, { of: string; found: boolean }>();
// A step outlives the operation that starts it, and so must not run inside that operation's lock.
const outside = new AsyncResource("zeros-lfs-files");

function checkoutAt(cwd: string): Checkout | null {
  const found = findWorktreeTerritory(cwd);
  return found && { root: found.root, gitDir: found.metadata[0]!, common: found.metadata.at(-1)! };
}

// ── Does this repository use Git LFS? ────────────────────

/** Only a small regular file is read, so a symlink or device planted there cannot redirect or stall it. */
export function hasLfsRule(file: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = fstatSync(fd);
    return info.isFile() && info.size <= 1024 * 1024 && /\bfilter=lfs\b/.test(readFileSync(fd, "utf8"));
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Changes whenever a `.gitattributes` does, and is empty when there is none. Read from Git's own list without a process: there, a name follows the id of its
 * content and two bytes of flags, of which one is zero. Null when the list is split over files and has to be asked for. */
async function rulesFingerprint({ gitDir, common }: Checkout): Promise<string | null> {
  const [index, own, names] = await Promise.all([readFile(path.join(gitDir, "index")).catch(() => Buffer.alloc(0)),
    stat(path.join(common, "info", "attributes")).then(info => `${info.mtimeMs}:${info.size}`, () => ""), readdir(gitDir)]);
  if (names.some(name => name.startsWith("sharedindex."))) return null;
  const hash = createHash("sha1").update(own), first = index.indexOf("attributes\0");
  if (first < 0 && !own) return "";
  for (let at = first; at >= 0; at = index.indexOf("attributes\0", at + 1)) hash.update(index.subarray(Math.max(0, index.lastIndexOf(0, at) - 40), at));
  return hash.digest("hex");
}

/** Whether any folder has a rule for Git LFS. Remembered until one of the rules changes, so that a repository without one
 * costs no process after an operation. */
export async function usesLfs(cwd: string): Promise<boolean> {
  const checkout = checkoutAt(cwd);
  if (!checkout) return false;
  const { root, common } = checkout, of = await rulesFingerprint(checkout), known = rules.get(root);
  if (of === "") return false;
  if (of !== null && known?.of === of) return known.found;
  const files = (await runGitRead(root, ["ls-files", "-z", "--", ":(glob)**/.gitattributes"])).stdout.split("\0").filter(Boolean);
  const found = [path.join(common, "info", "attributes"), ...files.map(file => path.join(root, file))].some(hasLfsRule);
  rules.delete(root);
  if (of !== null) rules.set(root, { of, found });
  if (rules.size > 256) rules.delete(rules.keys().next().value!);
  return found;
}

// ── Stand-ins ────────────────────────────────────────────

/** Which file these bytes stand for, or null when they are no stand-in. */
function realFile(bytes: Buffer): { sha256: string; size: number } | null {
  if (bytes.length >= MAX_STAND_IN || !bytes.toString("latin1", 0, HEADER.length).startsWith(HEADER)) return null;
  const [, sha256, size] = /^oid sha256:([0-9a-f]{64})\nsize (\d+)$/m.exec(bytes.toString("latin1")) ?? [];
  return sha256 && size ? { sha256, size: Number(size) } : null;
}

export function isLfsStandIn(bytes: Buffer): boolean {
  return realFile(bytes) !== null;
}

/** The same for a file and for its stand-in. */
export function lfsContentId(bytes: Buffer): string {
  return realFile(bytes)?.sha256 ?? createHash("sha256").update(bytes).digest("hex");
}

/** Null when these bytes are no stand-in. Otherwise the real content, or `missing` when Git LFS doesn't have it on this computer. */
export async function lfsContent(cwd: string, bytes: Buffer, limit: number): Promise<Buffer | "missing" | null> {
  const file = realFile(bytes), checkout = file && checkoutAt(cwd);
  if (!checkout) return file && "missing";
  const { sha256, size } = file;
  if (size > limit) return "missing";
  try {
    const handle = await openLocalFile(path.join(checkout.common, "lfs", "objects", sha256.slice(0, 2), sha256.slice(2, 4), sha256));
    try {
      const { size: stored } = await handle.stat();
      return stored === size ? await handle.readFile() : "missing";
    } finally { await handle.close(); }
  } catch { return "missing"; }
}

async function readStandIn(file: string): Promise<Buffer | null> {
  try {
    const info = await lstat(file);
    if (!info.isFile() || info.size >= MAX_STAND_IN) return null;
    const handle = await openLocalFile(file);
    try {
      const buffer = Buffer.alloc(MAX_STAND_IN), { bytesRead } = await handle.read(buffer, 0, MAX_STAND_IN, 0);
      const bytes = buffer.subarray(0, bytesRead);
      return realFile(bytes) && bytes;
    } finally { await handle.close(); }
  } catch { return null; }
}

/** The files that Git LFS has a rule for, as Git lists them. */
async function lfsEntries(root: string, env?: Record<string, string>): Promise<Map<string, Entry[]>> {
  const { stdout } = await runGitRead(root, ["ls-files", "-s", "-z", "--", ":(attr:filter=lfs)"], { env, maxBufferBytes: 256 * 1024 * 1024 });
  const entries = new Map<string, Entry[]>();
  for (const line of stdout.split("\0").filter(Boolean)) {
    const tab = line.indexOf("\t"), [mode, oid, stage] = line.slice(0, tab).split(" ") as [string, string, string], file = line.slice(tab + 1);
    entries.set(file, [...entries.get(file) ?? [], { mode, oid, stage }]);
  }
  return entries;
}

/** The files that an operation wrote or left over. Mostly stand-ins, but an older copy of a workspace has the real ones. */
async function findWritten(root: string, request: LfsRequest, left: string[]): Promise<Written[]> {
  const entries = await lfsEntries(root), named = new Set([...request.paths ?? [], ...request.left ? left : []]);
  // A moment earlier, because some disks keep only whole seconds.
  const since = request.since === undefined ? Infinity : request.since - 2_000;
  const found = await mapBounded([...entries], 16, async ([file, [entry]]): Promise<Written | null> => {
    const info = await lstat(path.join(root, file)).catch(() => null);
    if (!info?.isFile() || !entry || info.ctimeMs < since && !named.has(file)) return null;
    const bytes = await readStandIn(path.join(root, file));
    if (!bytes) return { path: file, ...entry, size: info.size };
    const oid = createHash(entry.oid.length === 64 ? "sha256" : "sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
    return { path: file, mode: entry.mode, oid, bytes, size: realFile(bytes)!.size };
  });
  return found.filter(file => file !== null);
}

// ── Getting the real files ───────────────────────────────

async function lfsProgram(root: string): Promise<string | null> {
  return engineLfsBinary(root) ?? engineLfsBinary(root, sanitizeProbedPath(await getLoginShellPath().catch(() => "")));
}

/** Where Git LFS gets the files: the remote it picks by itself, or the address that the person's or the repository's settings
 * name. Zeros signs in there and nowhere else. */
async function lfsSource(root: string, common: string): Promise<{ remote: string; url?: string; storage: string }> {
  const read = async (...from: string[]) => {
    const { stdout } = await runGitRead(root, ["config", ...from, "--null", "--get-regexp", "^(lfs\\.(url|storage)|remote\\..*\\.(lfsurl|url)|remote\\.lfsdefault)$"]).catch(() => ({ stdout: "" }));
    return new Map(stdout.split("\0").filter(Boolean).map(row => [row.slice(0, row.indexOf("\n")), row.slice(row.indexOf("\n") + 1)] as const));
  };
  const [own, shared] = await Promise.all([read("--includes"), read("--blob", ":.lfsconfig")]);
  const names = [...own.keys()].flatMap(key => /^remote\.(.*)\.url$/.exec(key)?.[1] ?? []);
  const remote = own.get("remote.lfsdefault") ?? await configuredPullRemote(root) ?? (names.includes("origin") ? "origin" : names[0] ?? "origin");
  const url = own.get("lfs.url") ?? shared.get("lfs.url") ?? own.get(`remote.${remote}.lfsurl`) ?? shared.get(`remote.${remote}.lfsurl`);
  return { remote, ...(url ? { url } : {}), storage: path.resolve(common, own.get("lfs.storage") ?? "lfs") };
}

/** Aborts when neither a finished file nor a part of one has arrived for a while. */
function whileArriving(storage: string, into: string): { signal: AbortSignal; end(): void } {
  const stop = new AbortController();
  let before = "", since = Date.now();
  const timer = setInterval(async () => {
    const names = await readdir(path.join(storage, "incomplete")).catch(() => []);
    const parts = await Promise.all(names.map(name => stat(path.join(storage, "incomplete", name)).then(info => `${name}:${info.size}`, () => "")));
    const now = [(await readdir(into, { recursive: true }).catch(() => [])).length, ...parts].join();
    if (now !== before) [before, since] = [now, Date.now()];
    else if (Date.now() - since > lfsLimits.quietMs) stop.abort();
  }, lfsLimits.quietMs / 15);
  return { signal: stop.signal, end: () => clearInterval(timer) };
}

/** Lets Git write the files into a folder of its own, away from the checkout. Git LFS gets them all with one request. */
async function download({ root, gitDir, common }: Checkout, folder: string, program: string, files: StandIn[]): Promise<StandIn[]> {
  const index = path.join(folder, "index"), paths = path.join(folder, "paths"), into = path.join(folder, "files"), env = { GIT_INDEX_FILE: index };
  await mkdir(into);
  await copyGitTemporaryFile(path.join(gitDir, "index"), index);
  await runGit(root, ["update-index", "-z", "--index-info"], { env, input: files.map(file => `${file.mode} ${file.oid} 0\t${file.path}\0`).join("") });
  const source = await lfsSource(root, common);
  const real: StandIn[] = [];
  for (let left = files; left.length;) {
    await writeFile(paths, left.map(file => `:(literal)${file.path}\0`).join(""));
    const { signal, end } = whileArriving(source.storage, into);
    await runGit(root, ["restore", "--worktree", `--pathspec-from-file=${paths}`, "--pathspec-file-nul"],
      { env, lfs: { program, source, into: { gitDir, folder: into } }, backgroundFetch: true, signal }).catch(() => {}).finally(end);
    // For one that can't be had there is the stand-in again, an empty file or a part of it.
    const came = await mapBounded(left, 16, async file => {
      const info = await lstat(path.join(into, file.path)).catch(() => null);
      return info?.isFile() === true && info.size === file.size;
    });
    // One file that can't be had makes Git LFS give up on the rest, so those get another try as long as some arrive.
    if (!came.includes(true)) {
      console.warn(`[git-lfs] ${left.length} of ${files.length} files couldn't be fetched`);
      break;
    }
    real.push(...left.filter((_, position) => came[position]));
    left = left.filter((_, position) => !came[position]);
  }
  return real;
}

/** Replaces the stand-in at `target`. False when it isn't exactly the one that was read before: then someone else wrote it. */
async function replace(source: string, target: string, expected: Buffer): Promise<boolean> {
  const directory = await openLocalDirectory(path.dirname(target)), pinned = path.join(directory.path, path.basename(target));
  const swap = (from: string) => {
    let fd: number | undefined;
    try {
      fd = openSync(pinned, LOCAL_READ_FLAGS);
      const buffer = Buffer.alloc(MAX_STAND_IN);
      if (!fstatSync(fd).isFile() || !buffer.subarray(0, readSync(fd, buffer, 0, MAX_STAND_IN, 0)).equals(expected)) return false;
      renameSync(from, pinned);
      return true;
    } finally { if (fd !== undefined) closeSync(fd); }
  };
  const near = `${pinned}.${randomUUID()}.zeros`;
  try {
    return swap(source);
  } catch (error) {
    // The repository's Git data can be on another disk.
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
    const { atime, mtime } = await stat(source);
    await copyFile(source, near, constants.COPYFILE_EXCL);
    await utimes(near, atime, mtime);
    return swap(near);
  } finally {
    await rm(near, { force: true }).catch(() => {});
    await directory.handle.close();
  }
}

async function untilUnlocked(index: string): Promise<void> {
  for (const until = Date.now() + lfsLimits.lockMs; await lstat(`${index}.lock`).catch(() => null);) {
    if (Date.now() > until) throw new Error("another Git command holds the list of files");
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

/** Puts `renewed` in place of Git's list under Git's own lock, unless the list has changed or another Git command has the lock.
 * All at once, so that a quit can't leave the lock behind. */
function swapIndex(index: string, before: Buffer, renewed: string): boolean {
  const lock = `${index}.lock`;
  try { closeSync(openSync(lock, "wx")); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
  try {
    if (!readFileSync(index).equals(before)) return false;
    renameSync(renewed, index);
    return true;
  } finally { rmSync(lock, { force: true }); }
}

/** Git's list still says how big the stand-ins were, so without this every picture would look changed. Only the times and
 * sizes in it are renewed: Git compares the content itself and never stages an edit. That happens in a copy, so that nobody's
 * Git has to wait for it, and starts again when someone stages something meanwhile. */
async function settle(root: string, index: string, folder: string, program: string, placed: Written[]): Promise<void> {
  const copy = path.join(folder, "settled"), env = { GIT_INDEX_FILE: copy };
  for (let tries = 0; tries < 5; tries++) {
    const { atimeMs, mtimeMs } = await stat(index), before = await readFile(index);
    await writeFile(copy, before);
    // Git compares a file again that changed after its list was written, so the copy must not look newer than the list.
    await utimes(copy, atimeMs / 1_000, (Math.floor(mtimeMs) - 1) / 1_000);
    const entries = await lfsEntries(root, env);
    const same = placed.filter(file => entries.get(file.path)?.every(entry => entry.stage === "0" && entry.oid === file.oid && entry.mode === file.mode));
    if (!same.length) return;
    await runGit(root, ["update-index", "-z", "--index-info"], { env, input: same.map(file => `${file.mode} ${file.oid} 0\t${file.path}\0`).join("") });
    await runGit(root, ["update-index", "-q", "--unmerged", "--refresh"], { env, lfs: { program } });
    await untilUnlocked(index);
    if (swapIndex(index, before, copy)) return;
  }
  throw new Error("the list of files kept changing");
}

async function run(checkout: Checkout, request: LfsRequest): Promise<void> {
  const { root, gitDir, common } = checkout, leftFile = path.join(gitDir, LEFT);
  const left = (await readFile(leftFile, "utf8").catch(() => "")).split("\0").filter(Boolean);
  if (!request.paths?.length && !(request.left && left.length) && !await usesLfs(root)) return;
  const written = await findWritten(root, request, left), done = new Set<string>();
  const files = written.filter((file): file is StandIn => file.bytes !== undefined);
  // Written first, so that a quit during the download leaves them for the next Pull.
  const remember = async () => {
    const still = [...new Set([...request.left ? [] : left, ...written.map(file => file.path)])].filter(file => !done.has(file));
    if (still.length) await writeFile(leftFile, still.join("\0"));
    else await rm(leftFile, { force: true });
  };
  if (written.length || left.length) await remember();
  const program = written.length ? await lfsProgram(root) : null;
  if (!program) return;
  for (const name of await readdir(common)) {
    const pid = name.startsWith(FOLDER) ? Number.parseInt(name.slice(FOLDER.length), 10) : 0;
    if (pid > 0 && pid !== process.pid && !isRunning(pid)) await rm(path.join(common, name), { recursive: true, force: true });
  }
  const index = await realpath(path.join(gitDir, "index")), folder = await mkdtemp(path.join(common, `${FOLDER}${process.pid}-`));
  try {
    const real: Written[] = [...files.length ? await download(checkout, folder, program, files) : [], ...written.filter(file => !file.bytes)];
    // Git can't tell by the time whether a file changed in the second in which its list was written.
    await new Promise(resolve => setTimeout(resolve, 1_050 - Date.now() % 1_000));
    while (real.length) {
      const part: Written[] = [];
      for (let bytes = 0; real.length && bytes < PART_BYTES; bytes += part.at(-1)!.size) part.push(real.shift()!);
      await withWorkspaceGitMutation(root, async () => {
        // A stand-in that stays keeps the list clean, but a real file that Git doesn't know of would block the next Pull.
        await untilUnlocked(index);
        const placed: Written[] = [];
        for (const file of part) {
          const went = !file.bytes || await replace(path.join(folder, "files", file.path), path.join(root, file.path), file.bytes).catch(() => null);
          if (went) placed.push(file);
          else if (went === false) done.add(file.path);
        }
        await settle(root, index, folder, program, placed);
        for (const file of placed) done.add(file.path);
      }, { scope: "worktree" });
    }
  } finally {
    await rm(folder, { recursive: true, force: true });
    await remember();
  }
}

function isRunning(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

// ── One step at a time in a checkout ─────────────────────

function start(checkout: Checkout, request: LfsRequest): Promise<void> {
  const { root } = checkout, running = steps.get(root);
  if (running) {
    const { next } = running;
    running.next = next ? { since: Math.min(next.since ?? Infinity, request.since ?? Infinity), left: next.left || request.left,
      paths: [...next.paths ?? [], ...request.paths ?? []] } : request;
    return running.done;
  }
  const step: { done: Promise<void>; next: LfsRequest | null } = { done: Promise.resolve(), next: request };
  steps.set(root, step);
  step.done = outside.runInAsyncScope(async () => {
    while (step.next) {
      const now = step.next;
      step.next = null;
      await run(checkout, now).catch(error => console.warn("[git-lfs] the real files couldn't be fetched:", error instanceof Error ? error.message : error));
    }
    steps.delete(root);
  });
  return step.done;
}

/** After an operation that wrote files with Git, get the real ones for the stand-ins it left. Returns at once. */
export function fetchLfsFiles(cwd: string, request: { since: number; left?: boolean }): void {
  const checkout = checkoutAt(cwd);
  if (checkout) void start(checkout, request);
}

/** For tests, and for work that has to wait for the files. */
export function lfsFilesSettled(cwd: string): Promise<void> {
  return steps.get(checkoutAt(cwd)?.root ?? "")?.done ?? Promise.resolve();
}

/** What a picture that can't be shown waits for. Asking once starts its download, and `retry` starts it again. */
export async function lfsFileState(cwd: string, file: string, retry: boolean): Promise<LfsFileState> {
  const checkout = checkoutAt(cwd), until = Date.now() + ANSWER_MS;
  if (!checkout) return "ready";
  const { root } = checkout, key = `${root}\0${file}`;
  if (retry) asked.delete(key);
  for (;;) {
    if (!await readStandIn(path.join(root, file)) || !(await lfsEntries(root)).has(file)) return "ready";
    if (!await lfsProgram(root)) return "missing";
    const running = steps.get(root)?.done;
    if (!running && asked.has(key)) return "failed";
    const done = running ?? (asked.add(key), start(checkout, { paths: [file] }));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<true>(resolve => { timer = setTimeout(resolve, Math.max(0, until - Date.now()), true); });
    const waited = await Promise.race([done, late]);
    clearTimeout(timer);
    if (waited === true) return "pending";
  }
}
