import { spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { accountGitSetting } from "../git/git-exec";
import { parseRepositorySource, sourceName, type RepositorySource } from "./repository-source";

/** The system's Git, as the host itself uses. */
const GIT = "/usr/bin/git";
/** A Mac without Apple's command line tools has only a stand-in there, which fails. */
export const gitHere = (): boolean => spawnSync(GIT, ["--version"], { stdio: "ignore" }).status === 0;
/** Whether this account's Git names commits: a host takes the account's name only with both its name and its email. */
export const gitAuthorHere = async (home: string): Promise<boolean> =>
  (await Promise.all([accountGitSetting(home, "user.name"), accountGitSetting(home, "user.email")])).every(Boolean);

/** The checkout this folder is in, or null. */
export function checkoutAt(folder: string): string | null {
  const found = spawnSync(GIT, ["-C", folder, "rev-parse", "--show-toplevel"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  const root = found.status === 0 ? found.stdout.replace(/\n$/, "") : "";
  try { return root ? realpathSync(root) : null; } catch { return null; }
}

/** The repository this folder is in, also one without files. */
const repositoryAt = (folder: string) => spawnSync(GIT, ["-C", folder, "rev-parse", "--absolute-git-dir"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).stdout?.trim() || null;
/** The folder for copies: `zeros` in this home, unless that is something else already, such as another repository. */
export function copiesFolder(home: string): string {
  const folder = join(home, "zeros"), other = join(home, "zeros-repositories");
  if (!lstatSync(folder, { throwIfNoEntry: false })) return folder;
  if (!statSync(folder, { throwIfNoEntry: false })?.isDirectory()) return other;
  const repository = repositoryAt(folder);
  return repository && repository !== repositoryAt(home) ? other : folder;
}

export type Chosen = { kind: "folder"; folder: string } | { kind: "copy"; source: RepositorySource } | { kind: "neither" };
export function chosenRepository(typed: string, home: string, cwd: string): Chosen {
  const text = typed.trim(), folder = resolve(cwd, text === "~" ? home : text.startsWith("~/") ? join(home, text.slice(2)) : text);
  if (text && statSync(folder, { throwIfNoEntry: false })?.isDirectory()) return { kind: "folder", folder: checkoutAt(folder) ?? folder };
  const source = parseRepositorySource(text);
  return source && source.kind !== "file" ? { kind: "copy", source } : { kind: "neither" };
}

/** An id no other repository of this host has. */
export function freeId(folder: string, taken: ReadonlySet<string>): string {
  const name = sourceName({ kind: "file", path: folder, url: "" });
  for (let n = 1; ; n++) if (!taken.has(n === 1 ? name : `${name}-${n}`)) return n === 1 ? name : `${name}-${n}`;
}

type Run = (args: string[]) => Promise<boolean>;
/** The person's own Git, with their sign-ins. It may ask on the terminal for an SSH key's phrase or a new server, never for a password. */
const ownGit: Run = args => new Promise(done => {
  // Ctrl-C reaches Git too: it ends, and what it left is removed here.
  const stay = () => {};
  process.on("SIGINT", stay);
  const end = (ok: boolean) => { process.off("SIGINT", stay); done(ok); };
  const child = spawn(GIT, args, { stdio: "inherit", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
  child.once("error", () => end(false));
  child.once("close", code => end(code === 0));
});

/** Copies it to `<parent>/<name>`: all of it, or nothing. A folder that is there already is never written into. */
export async function copyRepository(source: RepositorySource, parent: string, run: Run = ownGit): Promise<{ folder: string } | { taken: string } | null> {
  const folder = join(parent, sourceName(source));
  if (existsSync(folder)) return { taken: folder };
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const draft = mkdtempSync(join(parent, ".zeros-copying-"));
  try {
    const copy = join(draft, basename(folder));
    if (!await run(["clone", "--origin", "origin", "--", source.url, copy])) return null;
    // Renaming replaces an empty folder without a word: making it first proves that the name was free.
    try { mkdirSync(folder); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return { taken: folder };
      throw error;
    }
    renameSync(copy, folder);
    return { folder: realpathSync(folder) };
  } finally { rmSync(draft, { recursive: true, force: true, maxRetries: 4 }); }
}
