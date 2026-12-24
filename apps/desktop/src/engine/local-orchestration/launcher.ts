import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, chmod, lstat, mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { createRunDirectory } from "../env/private-directory";
import { engineCliInvocation, type EngineCliInvocation, type EngineCliRuntime } from "../cli-invocation";

export type LocalCliInvocation = EngineCliInvocation;
export type LocalCliRuntime = EngineCliRuntime;

export function localCliInvocation(runtime?: LocalCliRuntime): LocalCliInvocation {
  return engineCliInvocation("local", runtime);
}

function shellQuote(value: string): string {
  if (value.includes("\0")) throw new Error("A CLI invocation cannot contain NUL.");
  return "'" + value.replace(/'/g, "'\"'\"'") + "'";
}

/** The commands the shared `zeros` launcher passes to the engine binary. */
export const ZEROS_LAUNCHER_COMMANDS = ["local", "computer", "browser"] as const;

export function localCliLauncher(invocation: LocalCliInvocation): string {
  // The invocation ends with its own command ("local"); the launcher passes
  // the caller's command instead.
  const base = invocation.args.at(-1) === "local" ? invocation.args.slice(0, -1) : invocation.args;
  return [
    "#!/bin/sh",
    'case "${1-}" in',
    "  " + ZEROS_LAUNCHER_COMMANDS.join("|") + ") ;;",
    "  *)",
    "    printf '%s\\n' 'Only `zeros local`, `zeros computer` and `zeros browser` are available here.' >&2",
    "    exit 2",
    "    ;;",
    "esac",
    "exec " + [invocation.executable, ...base].map(shellQuote).join(" ") + ' "$@"',
    "",
  ].join("\n");
}

export interface LocalCliBinOptions {
  dataDir: string;
  execPath?: string;
  entry?: string;
  execArgv?: readonly string[];
  cwd?: string;
}

async function privateDirectory(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (!(await lstat(directory)).isDirectory()) throw new Error("Local CLI directory must not be a symlink.");
  await chmod(directory, 0o700);
}

/** Agents get the folder on their PATH, and many build scripts can't take one with a space, such as an app named
 * "Zeros Alpha" has. Then a small starter in Zeros' short folder stands in for the command there. Where that can't be
 * made, the folder with the space is better than no command. */
export async function localCliPathDirectory(options: LocalCliBinOptions): Promise<string> {
  const directory = await ensureLocalCliBinDir(options);
  if (process.platform === "win32" || !/\s/.test(directory)) return directory;
  try {
    const short = createRunDirectory("zeros-cli-");
    await writeFile(path.join(short, "zeros"), `#!/bin/sh\nexec ${shellQuote(path.join(directory, "zeros"))} "$@"\n`, { flag: "wx", mode: 0o700 });
    return short;
  } catch (error) {
    console.warn("[Zeros] No short folder for the zeros command:", error instanceof Error ? error.message : "failed");
    return directory;
  }
}

/** This returns a PATH directory, not a credential. Tokens stay in the admitted
 * execution's environment and never enter the launcher or its arguments. */
export async function ensureLocalCliBinDir(options: LocalCliBinOptions): Promise<string> {
  const runtime: LocalCliRuntime = {
    execPath: options.execPath ?? process.execPath,
    entry: options.entry ?? (options.execPath === undefined ? process.argv[1] : undefined),
    execArgv: options.execArgv ?? (options.execPath === undefined ? process.execArgv : []),
    cwd: options.cwd ?? process.cwd(),
  };
  const invocation = localCliInvocation(runtime);
  const packaged = path.join(path.dirname(invocation.executable), "bin");
  if (invocation.args.length === 1) {
    const launcher = path.join(packaged, "zeros");
    try {
      if ((await stat(launcher)).isFile()) {
        await access(launcher, constants.X_OK);
        return packaged;
      }
    } catch { /* A source or unpackaged engine uses its data directory. */ }
  }

  const root = path.resolve(options.dataDir, "local-cli");
  const directory = path.join(root, "bin");
  await privateDirectory(root);
  await privateDirectory(directory);
  const temporary = path.join(directory, ".zeros-" + randomUUID() + ".tmp");
  try {
    await writeFile(temporary, localCliLauncher(invocation), { flag: "wx", mode: 0o755 });
    await chmod(temporary, 0o755);
    await rename(temporary, path.join(directory, "zeros"));
  } finally {
    await rm(temporary, { force: true });
  }
  return directory;
}
