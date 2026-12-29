import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeWindowsExchange, replaceOnWindows } from "./windows-exchange";
import { readPrivateFile, removePrivateFile } from "./private-file";
import { transitionFile } from "../../../../../scripts/internal-release/standalone.mjs";
import { waitingFile, type ExchangeFile } from "../../../../../scripts/internal-release/exchange-files.mjs";

const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const runtime = process.platform === "win32" ? "node.exe" : "node";
const program = "manager.cjs";
const installed = (name: string) => name === program ? "zeros.cjs" : name;

/** Whether the file has the signed contents, or null where there is none.
 * Refuses a link and a file with a second name. What is checked and what is
 * read is one open file. Windows can't refuse a link while opening it, so the
 * name must still belong to that file afterwards. */
function matches(path: string, file: ExchangeFile): boolean | null {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.nlink !== 1n) throw new Error("Invalid installation file.");
    if (opened.size !== BigInt(file.bytes)) return false;
    const same = digest(readFileSync(fd)) === file.digest;
    const named = lstatSync(path, { bigint: true });
    if (named.dev !== opened.dev || named.ino !== opened.ino) throw new Error("Invalid installation file.");
    return same;
  } finally { closeSync(fd); }
}

/** Resolve only the exact files pinned by the authenticated version. */
export function candidate(root: string, file: ExchangeFile): string {
  let path = join(root, waitingFile(file.name)), same = matches(path, file);
  if (same === null) same = matches(path = join(root, installed(file.name)), file);
  if (!same) throw new Error("Installation file does not match the release.");
  return path;
}

/** Run privately, before replacing anything. An older program that just exits successfully is not a successful trial.
 * `target`: the version whose files these are. It needn't be installed itself. */
export function tryInstallation(root: string, files: ExchangeFile[], versions: number[], limit = 60_000, target = versions.at(-1)): void {
  const paths = new Map(files.map(file => [file.name, candidate(root, file)]));
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^NODE_(OPTIONS|PATH|COMPILE_CACHE)$/i.test(key)) delete env[key];
  // A trial that is killed can't remove its own temporary homes.
  const temp = mkdtempSync(join(tmpdir(), "zeros-trial-"));
  let result;
  try {
    result = spawnSync(paths.get(runtime)!, ["--no-global-search-paths", paths.get(program)!, "--try-installation", String(target)], {
      cwd: root, encoding: "utf8", timeout: limit, killSignal: "SIGKILL", maxBuffer: 64 * 1024, windowsHide: true,
      env: { ...env, TMPDIR: temp, TMP: temp, TEMP: temp },
    });
  } finally {
    try { rmSync(temp, { recursive: true, force: true }); } catch { /* Windows keeps it while the stopped version still runs there. */ }
  }
  if (result.status !== 0 || result.error || result.stdout.trim() !== JSON.stringify({ versions }))
    throw new Error("Installation trial failed.");
  // Found out here, no service has to stop for it.
  const node = paths.get(runtime)!;
  if (process.platform === "win32" && node === join(root, waitingFile(runtime))) beforeWindowsExchange([node], 5_000);
}

function syncFolder(root: string) {
  if (process.platform === "win32") return;
  const fd = openSync(root, constants.O_RDONLY | constants.O_DIRECTORY);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

/** Staging is private to the holder of the update lock. An interrupted write
 * cannot be mistaken for its replacement, which must match the signed list. */
export function stageInstallationFile(root: string, name: string, bytes: Buffer) {
  const path = join(root, waitingFile(name));
  removePrivateFile(root, waitingFile(name));
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    name === "NODE-LICENSE" || name === "bootstrap.json" ? 0o600 : 0o700);
  try { writeFileSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
}

/** Copies a signed file for a process that outlasts the renames. What was checked is what will run. */
export function stageCopy(root: string, file: ExchangeFile, slot: string): string {
  const path = join(root, waitingFile(slot));
  let ready: boolean | null = false;
  try { ready = matches(path, file); } catch { /* Replaced below. */ }
  if (!ready) {
    stageInstallationFile(root, slot, readFileSync(candidate(root, file)));
    if (!matches(path, file)) {
      removePrivateFile(root, waitingFile(slot));
      throw new Error("Installation file changed while it was copied.");
    }
  }
  return path;
}

const workers = [["node.exe", "worker-node"], [program, "worker-program"]] as const;

/** Windows holds a running executable open. Neither the worker nor the parent
 * that watches it may run from the installed Node or the file replacing it. */
export function prepareWindowsWorker(root: string, files: ExchangeFile[], available?: number): [string, string] {
  const pin = (name: string) => files.find(file => file.name === name)!;
  const missing = workers.filter(([, slot]) => !lstatSync(join(root, waitingFile(slot)), { throwIfNoEntry: false }));
  const disk = statfsSync(root);
  if ((available ?? disk.bavail * disk.bsize) < missing.reduce((sum, [name]) => sum + pin(name).bytes, 0))
    throw Error("Not enough space for the installation worker.");
  const [node, manager] = workers.map(([name, slot]) => stageCopy(root, pin(name), slot));
  return [node!, manager!];
}

/** Before Node is exchanged, whatever runs from the installed one or from the one that waits is in the way. */
export function windowsNodeInUse(root: string, patience?: number) {
  beforeWindowsExchange([runtime, waitingFile(runtime)].map(name => join(root, name)).filter(file => lstatSync(file, { throwIfNoEntry: false })), patience);
}

/** Called with the update lock. As long as the last rename is outstanding
 * the command file can still need these copies. */
export function removeWindowsWorker(root: string) {
  if (lstatSync(join(root, waitingFile("zeros.cmd")), { throwIfNoEntry: false })) return;
  for (const [, slot] of workers) removePrivateFile(root, waitingFile(slot));
}

type Exchange = {
  root: string;
  files: ExchangeFile[];
  versions: number[];
  target?: number;
  before: { node: string; program: string };
  owned(): void;
  replace?(from: string, to: string): void;
  /** How long to wait on Windows for the last process that runs from Node. */
  patience?: number;
};

/** The caller holds both locks and supplies the authenticated release and
 * original pair. A consumed staging slot means its destination must now
 * match the new release. The signed start file is always the final rename. */
export function exchangeInstallation({ root, files, versions, target = versions.at(-1), before, owned, patience, replace = process.platform === "win32" ? replaceOnWindows : renameSync }: Exchange): void {
  const start = process.platform === "win32" ? "zeros.cmd" : "zeros";
  const pin = (name: string) => files.find(file => file.name === name)!.digest;
  const after = { node: pin(runtime), program: pin(program) };
  const bridge = Buffer.from(transitionFile(process.platform, before, after, target));
  const present = (name: string) => digest(readFileSync(join(root, name)));
  owned();
  tryInstallation(root, files, versions, undefined, target);
  const move = (slot: string, target: string) => {
    owned();
    replace(join(root, waitingFile(slot)), join(root, target));
    syncFolder(root);
  };
  if (!lstatSync(join(root, waitingFile(start)), { throwIfNoEntry: false })) {
    if (present(start) !== pin(start) || files.some(file => present(installed(file.name)) !== file.digest)) throw Error("Incomplete installation.");
    return;
  }
  if (process.platform === "win32") {
    prepareWindowsWorker(root, files);
    // Also what a trial left behind. Nothing has changed until here.
    if (lstatSync(join(root, waitingFile(runtime)), { throwIfNoEntry: false })) windowsNodeInUse(root, patience);
  }
  if (present(start) !== digest(bridge)) {
    if (present(runtime) !== before.node || present("zeros.cjs") !== before.program) throw Error("Installation changed.");
    stageInstallationFile(root, "transition", bridge);
    syncFolder(root);
    move("transition", start);
  }
  // The launcher now carries the recovery state, including after a power cut.
  removePrivateFile(root, waitingFile("attempt"));
  removePrivateFile(root, waitingFile("download"));
  for (const name of [runtime, program, ...(process.platform === "win32" ? ["zeros-start.exe"] : []), "NODE-LICENSE", "bootstrap.json", start]) {
    if (lstatSync(join(root, waitingFile(name)), { throwIfNoEntry: false })) move(name, installed(name));
  }
}

type Fetch = (name: string, limit: number) => Promise<Buffer>;

/** A busy service can defer publication for days. Reuse each file only
 * against the current signed pins, even if the installed version changed. */
export async function stageExchange(root: string, files: ExchangeFile[], release: Buffer, load: () => Promise<Fetch>,
  space?: number): Promise<boolean> {
  const start = process.platform === "win32" ? "zeros.cmd" : "zeros";
  const missing = new Set<string>(), ready = new Set<string>();
  let required = 1024 * 1024;
  removePrivateFile(root, waitingFile("transition"));
  for (const file of files) {
    if (!matches(join(root, installed(file.name)), file)) missing.add(file.name);
    const waiting = waitingFile(file.name);
    try { if (matches(join(root, waiting), file)) ready.add(file.name); } catch { /* Not ours to reuse. Removed below. */ }
    if (!ready.has(file.name)) removePrivateFile(root, waiting);
    if (missing.has(file.name) && !ready.has(file.name)) required += file.bytes;
    if (process.platform === "win32" && (file.name === runtime || file.name === program)) {
      const slot = file.name === runtime ? "worker-node" : "worker-program";
      if (!lstatSync(join(root, waitingFile(slot)), { throwIfNoEntry: false })) required += file.bytes;
    }
  }
  if (!missing.size) return false;
  // The bootstrap signs the list itself. This receipt avoids another fetch
  // only. The trial still checks its signature and every file before use.
  const receipt = (bootstrap: Buffer) => digest(release) + digest(bootstrap);
  if ([...missing].every(name => ready.has(name)) && ready.has(start)) {
    try {
      const bootstrap = readPrivateFile(root, waitingFile("bootstrap.json"), 16 * 1024);
      if (bootstrap && readPrivateFile(root, waitingFile("download"), 128) === receipt(Buffer.from(bootstrap))) return true;
    } catch { /* Replace an incomplete receipt or record below. */ }
  }
  const disk = statfsSync(root);
  if ((space ?? disk.bavail * disk.bsize) < required) throw Error("Not enough space for installation files.");
  const fetch = await load();
  if (!(await fetch("release.json", 64 * 1024)).equals(release)) throw Error("Package list has moved on.");
  for (const file of files) {
    if (ready.has(file.name) || (!missing.has(file.name) && file.name !== start)) continue;
    const data = missing.has(file.name) ? await fetch(file.name, file.bytes) : readFileSync(join(root, start));
    if (data.length !== file.bytes || digest(data) !== file.digest) throw Error("Damaged installation download.");
    stageInstallationFile(root, file.name, data);
  }
  const bootstrap = await fetch("bootstrap.json", 16 * 1024);
  stageInstallationFile(root, "bootstrap.json", bootstrap);
  stageInstallationFile(root, "download", Buffer.from(receipt(bootstrap)));
  syncFolder(root);
  return true;
}

/** The temporary launcher names the signed version whose files are waiting.
 * An update may have become current since its first rename. */
export function interruptedExchange(start: string) {
  const windows = /^rem zeros-exchange ([1-9][0-9]*) *$/m.exec(start);
  if (windows && Number.isSafeInteger(Number(windows[1]))) {
    const [node, program] = [...start.matchAll(/^call :verify "[^"]+" ([0-9a-f]{64}) ([0-9a-f]{64}) /gm)];
    if (node && program) return { target: Number(windows[1]), before: { node: node[1]!, program: program[1]! }, after: { node: node[2]!, program: program[2]! } };
  }
  const match = /^# zeros-exchange ([1-9][0-9]*) ([0-9a-f]{64}) ([0-9a-f]{64})$/m.exec(start);
  const next = /^verify "\$base\/node" "[0-9a-f]{64}" ([0-9a-f]{64}) && verify "\$base\/zeros\.cjs" "[0-9a-f]{64}" ([0-9a-f]{64}) /m.exec(start);
  if (!match || !next || !Number.isSafeInteger(Number(match[1]))) return null;
  return { target: Number(match[1]), before: { node: match[2]!, program: match[3]! }, after: { node: next[1]!, program: next[2]! } };
}
