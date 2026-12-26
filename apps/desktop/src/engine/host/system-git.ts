import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { win32 } from "node:path";

type Env = Readonly<Record<string, string | undefined>>;

/** The system's Git: one found on the account's PATH can be a wrapper that adds its own credentials. Git for Windows can be there for one account alone. */
export function systemGit(platform: NodeJS.Platform = process.platform, env: Env = process.env, there: (file: string) => boolean = existsSync): string {
  if (platform !== "win32") return "/usr/bin/git";
  const places = [env.ProgramFiles, env.ProgramW6432, win32.join(env.USERPROFILE ?? homedir(), "AppData", "Local", "Programs")].flatMap(base => base ? [win32.join(base, "Git", "cmd", "git.exe")] : []);
  return places.find(there) ?? places[0]!;
}

/** A window that was open before Git for Windows was installed doesn't have it in its PATH. */
export function pathWithGit(platform: NodeJS.Platform = process.platform, env: Env = process.env, there: (file: string) => boolean = existsSync): string | undefined {
  const path = env.PATH ?? env.Path, git = systemGit(platform, env, there);
  if (platform !== "win32" || path?.split(";").some(folder => folder && there(win32.join(folder, "git.exe"))) || !there(git)) return path;
  return [path, win32.dirname(git)].filter(Boolean).join(";");
}

/**
 * The shell that Git for Windows brings, for a repository's scripts: they belong to a team whose other computers run them in such
 * a shell. Never one from the PATH: that is often the one of a Linux beside Windows, which sees other files.
 */
export const gitShell = (env: Env = process.env, there: (file: string) => boolean = existsSync): string =>
  win32.join(win32.dirname(systemGit("win32", env, there)), "..", "bin", "bash.exe");
