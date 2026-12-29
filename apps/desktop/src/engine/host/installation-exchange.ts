import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, fsyncSync, lstatSync, openSync, readFileSync, renameSync, statfsSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeWindowsExchange, replaceOnWindows } from "./windows-exchange";
import { readPrivateFile, removePrivateFile } from "./private-file";
import { transitionFile } from "../../../../../scripts/internal-release/standalone.mjs";
import { waitingFile, type ExchangeFile } from "../../../../../scripts/internal-release/exchange-files.mjs";

const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const runtime = process.platform === "win32" ? "node.exe" : "node";
const program = "manager.cjs";
const installed = (name: string) => name === program ? "zeros.cjs" : name;

/** Resolve only the exact files pinned by the authenticated version. */
export function candidate(root: string, file: ExchangeFile): string {
  const waiting = join(root, waitingFile(file.name));
  const path = lstatSync(waiting, { throwIfNoEntry: false }) ? waiting : join(root, installed(file.name));
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size !== file.bytes || digest(readFileSync(path)) !== file.digest)
    throw new Error("Installation file does not match the release.");
  return path;
}

/** Run privately, before replacing anything. An older program that just exits successfully is not a successful trial. */
export function tryInstallation(root: string, files: ExchangeFile[], versions: number[]): void {
  const paths = new Map(files.map(file => [file.name, candidate(root, file)]));
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^NODE_(OPTIONS|PATH|COMPILE_CACHE)$/i.test(key)) delete env[key];
  const result = spawnSync(paths.get(runtime)!, ["--no-global-search-paths", paths.get(program)!, "--try-installation"], {
    cwd: root, encoding: "utf8", timeout: 60_000, killSignal: "SIGKILL", maxBuffer: 64 * 1024, windowsHide: true, env,
  });
  if (result.status !== 0 || result.error || result.stdout.trim() !== JSON.stringify({ versions }))
    throw new Error("Installation trial failed.");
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
  if (lstatSync(path, { throwIfNoEntry: false })) unlinkSync(path);
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    name === "NODE-LICENSE" || name === "bootstrap.json" ? 0o600 : 0o700);
  try { writeFileSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
}

const workers = [["node.exe", "worker-node"], [program, "worker-program"]] as const;

/** Windows holds a running executable open. Neither the worker nor the parent
 * that watches it may run from the installed Node or the file replacing it. */
export function prepareWindowsWorker(root: string, files: ExchangeFile[], available?: number): [string, string] {
  const paths: string[] = [];
  const disk = statfsSync(root);
  let space = available ?? disk.bavail * disk.bsize;
  for (const [name, slot] of workers) {
    const file = files.find(entry => entry.name === name)!;
    const path = join(root, waitingFile(slot));
    const check = () => candidate(root, { ...file, name: slot }) === path;
    let ready = false;
    if (lstatSync(path, { throwIfNoEntry: false })) {
      try { ready = check(); } catch { /* Replace an interrupted copy. */ }
    }
    if (!ready) {
      space -= file.bytes;
      if (space < 0) throw Error("Not enough space for the installation worker.");
      stageInstallationFile(root, slot, readFileSync(candidate(root, file)));
      if (!check()) throw Error("Missing installation worker.");
    }
    paths.push(path);
  }
  return [paths[0]!, paths[1]!];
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
};

/** The caller holds both locks and supplies the authenticated release and
 * original pair. A consumed staging slot means its destination must now
 * match the new release. The signed start file is always the final rename. */
export function exchangeInstallation({ root, files, versions, target = versions.at(-1), before, owned, replace = process.platform === "win32" ? replaceOnWindows : renameSync }: Exchange): void {
  const start = process.platform === "win32" ? "zeros.cmd" : "zeros";
  const pin = (name: string) => files.find(file => file.name === name)!.digest;
  const after = { node: pin(runtime), program: pin(program) };
  const bridge = Buffer.from(transitionFile(process.platform, before, after, target));
  const present = (name: string) => digest(readFileSync(join(root, name)));
  owned();
  tryInstallation(root, files, versions);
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
    beforeWindowsExchange(join(root, runtime));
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
    const path = join(root, installed(file.name));
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.nlink !== 1)) throw Error("Invalid installation file.");
    if (!stat || stat.size !== file.bytes || digest(readFileSync(path)) !== file.digest) missing.add(file.name);
    const waiting = join(root, waitingFile(file.name));
    if (lstatSync(waiting, { throwIfNoEntry: false })) {
      try { candidate(root, file); ready.add(file.name); } catch { unlinkSync(waiting); }
    }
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
    const [node, program] = [...start.matchAll(/^call :verify "[^"]+" ([0-9a-f]{64}) [0-9a-f]{64} /gm)];
    if (node && program) return { target: Number(windows[1]), before: { node: node[1]!, program: program[1]! } };
  }
  const match = /^# zeros-exchange ([1-9][0-9]*) ([0-9a-f]{64}) ([0-9a-f]{64})$/m.exec(start);
  if (!match || !Number.isSafeInteger(Number(match[1]))) return null;
  return { target: Number(match[1]), before: { node: match[2]!, program: match[3]! } };
}
