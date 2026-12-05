import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, basename, join } from "node:path";

import { withCursorCommitCredit } from "@zeros/protocol/cursor-commit-credit";

/** Sets Cursor's commit and PR credit in this VM's Cursor CLI config, which
 *  the host's SDK reads for every run (its settings include "user"). Keeps
 *  every other key and refuses a file that is not a JSON object. */
export async function applyCursorCommitCredit(configPath: string, enabled: boolean): Promise<void> {
  const target = await realpath(configPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return configPath;
    throw error;
  });
  let text: string | null = null;
  try { text = await readFile(target, "utf8"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  const next = withCursorCommitCredit(text, enabled);
  if (next === text) return;
  const directory = dirname(target);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const mode = text === null ? 0o600 : (await stat(target)).mode & 0o777;
  const temporary = join(directory, `.${basename(target)}.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, next, { mode, flag: "wx" });
    await chmod(temporary, mode);
    await rename(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}
