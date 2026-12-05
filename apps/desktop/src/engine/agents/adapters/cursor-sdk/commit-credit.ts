import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import {
  cursorCliConfigPath,
  cursorCommitCreditEnabled,
  withCursorCommitCredit,
} from "@zeros/protocol/cursor-commit-credit";

/** Cursor's "Made with Cursor" credit as its CLI config states it. The same
 *  file the Cursor CLI reads, so the choice also applies outside Zeros. */
export interface CursorCommitCredit {
  enabled: boolean;
}

type Env = Readonly<Record<string, string | undefined>>;

const configPath = (env: Env) => cursorCliConfigPath(env, homedir(), path.join);

async function readText(file: string): Promise<string | null> {
  try { return await readFile(file, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export async function readCursorCommitCredit(env: Env = process.env): Promise<CursorCommitCredit> {
  return { enabled: cursorCommitCreditEnabled(await readText(configPath(env))) };
}

/** Writes both credits, keeping every other key. A dotfile symlink is
 *  followed so the linked file changes, not the link. */
export async function writeCursorCommitCredit(enabled: boolean, env: Env = process.env): Promise<CursorCommitCredit> {
  const configured = configPath(env);
  const target = await realpath(configured).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return configured;
    throw error;
  });
  const text = await readText(target);
  const next = withCursorCommitCredit(text, enabled);
  if (next === text) return { enabled };
  const directory = path.dirname(target);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const mode = text === null ? 0o600 : (await stat(target)).mode & 0o777;
  const temporary = path.join(directory, `.${path.basename(target)}.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, next, { mode, flag: "wx" });
    await chmod(temporary, mode);
    await rename(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
  return { enabled };
}
