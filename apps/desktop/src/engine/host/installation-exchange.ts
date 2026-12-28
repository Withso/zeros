import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removePrivateFile } from "./private-file";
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

/** Run privately, before replacing anything. An older program that just exits successfully is not a successful trial. */
export function tryInstallation(root: string, files: ExchangeFile[], versions: number[], limit = 60_000): void {
  const paths = new Map(files.map(file => [file.name, candidate(root, file)]));
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^NODE_(OPTIONS|PATH|COMPILE_CACHE)$/i.test(key)) delete env[key];
  // A trial that is killed can't remove its own temporary homes.
  const temp = mkdtempSync(join(tmpdir(), "zeros-trial-"));
  let result;
  try {
    result = spawnSync(paths.get(runtime)!, ["--no-global-search-paths", paths.get(program)!, "--try-installation"], {
      cwd: root, encoding: "utf8", timeout: limit, killSignal: "SIGKILL", maxBuffer: 64 * 1024, windowsHide: true,
      env: { ...env, TMPDIR: temp, TMP: temp, TEMP: temp },
    });
  } finally {
    try { rmSync(temp, { recursive: true, force: true }); } catch { /* Windows keeps it while the stopped version still runs there. */ }
  }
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
  removePrivateFile(root, waitingFile(name));
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    name === "NODE-LICENSE" || name === "bootstrap.json" ? 0o600 : 0o700);
  try { writeFileSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
}

type Exchange = {
  root: string;
  files: ExchangeFile[];
  versions: number[];
  before: { node: string; program: string };
  owned(): void;
  replace?(from: string, to: string): void;
};

/** The caller holds both locks and supplies the authenticated release and
 * original pair. A consumed staging slot means its destination must now
 * match the new release. The signed start file is always the final rename. */
export function exchangeInstallation({ root, files, versions, before, owned, replace = renameSync }: Exchange): void {
  const start = process.platform === "win32" ? "zeros.cmd" : "zeros";
  const pin = (name: string) => files.find(file => file.name === name)!.digest;
  const after = { node: pin(runtime), program: pin(program) };
  const bridge = Buffer.from(transitionFile(process.platform, before, after));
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
  if (present(start) !== digest(bridge)) {
    if (present(runtime) !== before.node || present("zeros.cjs") !== before.program) throw Error("Installation changed.");
    stageInstallationFile(root, "transition", bridge);
    syncFolder(root);
    move("transition", start);
  }
  for (const name of [runtime, program, ...(process.platform === "win32" ? ["zeros-start.exe"] : []), "NODE-LICENSE", "bootstrap.json", start]) {
    if (lstatSync(join(root, waitingFile(name)), { throwIfNoEntry: false })) move(name, installed(name));
  }
}
