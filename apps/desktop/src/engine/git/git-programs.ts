// Git looks into a submodule by starting a second Git in its folder. Zeros gives Git a program folder in which that
// second Git reads a submodule only through the workspace's own Git data.
import {
  closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import path from "node:path";
import { assertPrivateDirectory, createPrivateDirectory, createRunDirectory } from "../env/private-directory";
import { hostGitEnvironment } from "./host-git-environment";

/** Runs a program as the engine does. Passed in, because that code uses this file. */
type Run = (command: string, args: string[], options: { cwd?: string; env: Record<string, string | undefined>; timeoutMs: number }) => Promise<{ stdout: string }>;
const quoted = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/** Git starts it with GIT_DIR=.git in a submodule, and also in the checkout's own root, $ZEROS_GIT_ROOT, for example for a
 * push over HTTPS. `status` in a submodule whose Git data lies in $ZEROS_GIT_MODULES names that data itself. For any other
 * the answer is that nothing changed. No other command runs inside a submodule. */
const program = (git: string) => `#!/bin/sh
if [ "\${GIT_DIR-}" = .git ] && [ ! . -ef "\${ZEROS_GIT_ROOT:-/}" ]; then
  case "$1" in
    status) ;;
    diff) exit 0 ;;
    *) echo "Zeros runs no Git command inside a submodule." >&2; exit 128 ;;
  esac
  data=
  [ -f .git ] && [ ! -L .git ] && IFS= read -r data < .git
  case "$data" in
    "gitdir: "*) data=$(cd "\${data#gitdir: }" 2>/dev/null && pwd -P) ;;
    *) data= ;;
  esac
  case "$data" in "\${ZEROS_GIT_MODULES:-//}"/?*) ;; *) exit 0 ;; esac
  GIT_DIR=$data GIT_WORK_TREE=$(pwd -P)
  export GIT_DIR GIT_WORK_TREE
fi
exec ${quoted(git)} "$@"
`;

/** The person's own environment, which a Git installed through a version manager may need, without Git's settings. */
const surroundings = () => Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
const plain = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" };

/** A tiny repository with a submodule that has settings of its own: they must not apply. */
async function assertKept(run: Run, binary: string, folder: string, programs: string): Promise<void> {
  const repo = path.join(folder, "check"), sub = path.join(repo, "sub"), marker = path.join(folder, "applied"), file = path.join(sub, "file");
  const git = async (cwd: string, env: Record<string, string>, ...args: string[]) => {
    await run(binary, ["-c", "user.name=Zeros", "-c", "user.email=zeros@localhost", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "commit.gpgSign=false", ...args],
      { cwd, timeoutMs: 10_000, env: { ...surroundings(), ...plain, ...env } });
  };
  mkdirSync(sub, { recursive: true });
  try {
    writeFileSync(file, "one\n");
    writeFileSync(path.join(sub, ".gitattributes"), "file filter=check\n");
    for (const cwd of [sub, repo]) {
      await git(cwd, {}, "init", "-q");
      await git(cwd, {}, "add", ".");
      await git(cwd, {}, "commit", "-q", "-m", "check");
    }
    await git(sub, {}, "config", "filter.check.clean", `touch ${quoted(marker)}; cat`);
    writeFileSync(file, "two\n");
    utimesSync(file, 1, 1);
    for (const args of [["status", "--porcelain"], ["add", "-A"]]) await git(repo, { GIT_EXEC_PATH: programs }, ...args);
    if (existsSync(marker)) throw new Error("This Git doesn't use Zeros' program folder.");
  } finally { rmSync(repo, { recursive: true, force: true }); }
}

/** Whether a file is a program rather than text. */
function startsProgram(file: string): boolean {
  if (!statSync(file).isFile()) return false;
  const start = Buffer.alloc(4), descriptor = openSync(file, "r");
  try { readSync(descriptor, start, 0, 4, 0); } finally { closeSync(descriptor); }
  return start.some(byte => byte < 9 || byte > 126);
}

async function make(run: Run, binary: string): Promise<string> {
  // Git puts it first in the PATH of everything it starts, so its path has no space. A host keeps to its own profile.
  const folder = hostGitEnvironment() ? createPrivateDirectory("zeros-git-programs-") : createRunDirectory("zeros-git-programs-");
  try {
    const { stdout } = await run(binary, ["--exec-path"], { timeoutMs: 10_000, env: { ...surroundings(), ...plain } });
    if (!path.isAbsolute(stdout.trim())) throw new Error("This Git doesn't name its program folder.");
    const own = realpathSync(stdout.trim()), programs = path.join(folder, "programs");
    mkdirSync(programs, { mode: 0o700 });
    for (const name of readdirSync(own)) {
      const file = path.join(own, name), entry = path.join(programs, name);
      if (name === "git") continue;
      // Git finds the settings that came with it from the path a program was started with, so programs are started where
      // they are. Folders stay links, and so do shell scripts, which other scripts read in.
      if (startsProgram(file)) writeFileSync(entry, `#!/bin/sh\nexec ${quoted(file)} "$@"\n`, { mode: 0o700 });
      else symlinkSync(file, entry);
    }
    writeFileSync(path.join(programs, "git"), program(existsSync(path.join(own, "git")) ? path.join(own, "git") : binary), { mode: 0o700 });
    await assertKept(run, binary, folder, programs);
    return programs;
  } catch (error) {
    rmSync(folder, { recursive: true, force: true });
    throw error;
  }
}

const RETRY_MS = 60_000;
const made = new Map<string, { programs: Promise<string | null>; at: number }>();
/** The program folder for this Git, made and tried once. Null where there is none, such as on Windows; one that couldn't be
 * made is tried again after a minute. */
export async function gitProgramFolder(run: Run, binary: string): Promise<string | null> {
  if (process.platform === "win32") return null;
  const stat = statSync(binary), key = [binary, stat.ino, stat.size, stat.mtimeMs].join(":");
  const known = made.get(key);
  if (known) {
    const programs = await known.programs;
    if (programs === null && Date.now() - known.at < RETRY_MS) return null;
    if (programs) try {
      assertPrivateDirectory(path.dirname(programs));
      if (lstatSync(path.join(programs, "git")).isFile()) return programs;
    } catch { /* It has gone. */ }
  }
  // Several calls may wait for the same one.
  if (made.get(key) === known) made.set(key, { at: Date.now(), programs: make(run, binary).catch((error: unknown) => {
    console.warn("[git] no program folder:", error instanceof Error ? error.message.split("\n")[0] : "failed");
    return null;
  }) });
  return made.get(key)!.programs;
}

/** This checkout's root, and where Git keeps the data of its submodules; null outside a repository. */
export function checkoutOf(cwd: string): { root: string; modules: string } | null {
  for (let directory = path.resolve(cwd); ; directory = path.dirname(directory)) {
    const link = path.join(directory, ".git"), stat = statSync(link, { throwIfNoEntry: false });
    // Git doesn't take anything else for a repository either, and reading a pipe would hold everything up.
    if (stat?.isDirectory() || stat?.isFile()) try {
      const target = stat.isDirectory() ? link : /^gitdir: (.+)$/m.exec(readFileSync(link, "utf8"))?.[1];
      // As the file system writes it, also when the path was typed in another case: the small Git compares with `pwd -P`.
      return target ? { root: directory, modules: path.join(realpathSync.native(path.resolve(directory, target)), "modules") } : null;
    } catch { return null; }
    if (path.dirname(directory) === directory) return null;
  }
}

/** Of `git status --porcelain=v2 -z --no-renames`, the submodules with changed or new files, also in a conflict. A new
 * commit alone isn't one. */
export function changedSubmodules(status: string): string[] {
  return status.split("\0").flatMap(row => {
    const name = /^(?:1 \S\S S.(?:M.|.U) (?:\S+ ){5}|u \S\S S.(?:M.|.U) (?:\S+ ){7})(.+)$/s.exec(row)?.[1];
    return name ? [name] : [];
  });
}

/** Of `git ls-files --stage -z`, the submodules with Git data that lies somewhere else. Zeros doesn't look into them. */
export function foreignSubmodules(cwd: string, listing: string): string[] {
  const data = checkoutOf(cwd)?.modules;
  return listing.split("\0").filter(row => row.startsWith("160000 ")).map(row => row.slice(row.indexOf("\t") + 1)).filter(name => {
    const link = path.join(cwd, name, ".git"), stat = lstatSync(link, { throwIfNoEntry: false });
    if (!stat) return false;
    if (!stat.isFile() || !data) return true;
    try {
      const target = /^gitdir: (.+)$/m.exec(readFileSync(link, "utf8"))?.[1];
      return !target || !realpathSync.native(path.resolve(cwd, name, target)).startsWith(data + path.sep);
    } catch { return true; }
  });
}
