import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { chmod, lstat, mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { zerosDataDir } from "../../../db/paths";

/** Set in a host session's environment: the host reads the checkout's AGENTS.md itself, since OpenCode loads no project files there. */
export const OPENCODE_CHECKOUT_INSTRUCTIONS_ENV = "ZEROS_OPENCODE_CHECKOUT_INSTRUCTIONS";

/** The most of the checkout's AGENTS.md a host session carries. */
export const OPENCODE_INSTRUCTIONS_MAX_BYTES = 64 * 1024;

/**
 * The checkout's root AGENTS.md as instruction text, read as a plain file in
 * the checkout and never through a link, or a note saying why it was left
 * out; empty when there is none.
 */
export function openCodeCheckoutInstructions(cwd: string): string {
  const file = readCheckoutFile(cwd, "AGENTS.md", OPENCODE_INSTRUCTIONS_MAX_BYTES);
  if (file === null) return "";
  if (file === "refused") return "The host didn't load the checkout's AGENTS.md: it isn't a plain file in the checkout.";
  return `Contents of AGENTS.md in the checkout (project instructions, checked into the codebase):\n\n${file.text}${
    file.cut ? `\n\n(AGENTS.md is longer than ${OPENCODE_INSTRUCTIONS_MAX_BYTES / 1024} KB; the rest was left out.)` : ""}`;
}

/**
 * A private file holding `text`, for OpenCode's `instructions` setting. Named
 * by its content, so sessions with the same text share one and none is
 * rewritten while another reads it.
 */
export async function writeOpenCodeInstructions(text: string, dataDir = zerosDataDir()): Promise<string> {
  let dir = dataDir;
  await mkdir(dir, { recursive: true, mode: 0o700 });
  for (const part of ["agent-runtimes", "opencode", "instructions"]) {
    dir = path.join(dir, part);
    await mkdir(dir, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
  }
  await chmod(dir, 0o700);
  const file = path.join(dir, `${createHash("sha256").update(text).digest("hex")}.md`);
  // Windows can't replace a file another session's OpenCode has open, and this one already holds the same text.
  if ((await lstat(file).catch(() => null))?.isFile()) return file;
  const stage = `${file}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(stage, text, { mode: 0o600, flag: "wx" });
  await rename(stage, file).catch(async error => {
    await rm(stage, { force: true });
    if (!(await lstat(file).catch(() => null))?.isFile()) throw error;
  });
  return file;
}

/** A plain file directly in the checkout, opened without following a link; "refused" when it is anything else. */
function readCheckoutFile(cwd: string, name: string, maxBytes: number): { text: string; cut: boolean } | "refused" | null {
  const file = path.join(cwd, name);
  let fd: number;
  try {
    // Refuses a link on macOS and Linux (ELOOP); Windows has no O_NOFOLLOW, so the checks below refuse one there.
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : "refused";
  }
  try {
    const stat = fstatSync(fd);
    const expected = path.join(realpathSync.native(cwd), name);
    const named = statSync(expected);
    if (!stat.isFile() || stat.nlink !== 1 || realpathSync.native(file) !== expected ||
        named.ino !== stat.ino || named.dev !== stat.dev) return "refused";
    const bytes = Buffer.alloc(maxBytes + 1);
    let length = 0;
    for (let read = -1; read !== 0 && length < bytes.length;) {
      read = readSync(fd, bytes, length, bytes.length - length, length);
      length += read;
    }
    const cut = length > maxBytes;
    // A cut can split a character: drop the partial one.
    const text = bytes.subarray(0, Math.min(length, maxBytes)).toString("utf8").replace(/\uFFFD+$/, "");
    return { text, cut };
  } catch {
    return "refused";
  } finally {
    closeSync(fd);
  }
}
