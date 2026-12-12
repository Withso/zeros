import { constants } from "node:fs";
import { open, readlink, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { WORKSPACE_READ_TOOL_LIMITS } from "@zeros/protocol/workspace-read-tools";
import { allChangesFloor, diffFileSummary, isInternal } from "./diff";
import { GitError } from "./errors";
import { runGitRead } from "./git-exec";
import { resolveRepoForGitOp } from "./worktree";

const AGENT_DIFF_GIT_BYTES = 6 * 1024 * 1024;
const BINARY_PROBE_BYTES = 8000;

function workspacePathspec(root: string, file: string): string {
  const relative = path.relative(root, path.resolve(root, file));
  if (relative.startsWith("..") || path.isAbsolute(relative))
    throw new GitError({ code: "VALIDATION_FAILED", message: "That path is outside this workspace." });
  return `:(literal)${relative || "."}`;
}

function cut(text: string, maxBytes: number, truncated: boolean): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text) <= maxBytes) return { text, truncated };
  const head = Buffer.from(text).subarray(0, maxBytes).toString("utf8").replace(/�$/, "");
  return { text: head.slice(0, Math.max(0, head.lastIndexOf("\n") + 1)) || head, truncated: true };
}

const tooLarge = (error: unknown) =>
  ((error as { cause?: { code?: unknown } })?.cause?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER");

/** An untracked file as Git would print it against /dev/null, without
 * `git diff --no-index` (whose exit status 1 means "differs"). */
async function untrackedPatch(root: string, file: string, gitBytes: number): Promise<string> {
  const absolute = path.join(root, file);
  const header = (mode: string) => `diff --git a/${file} b/${file}\nnew file mode ${mode}\n`;
  let handle: FileHandle;
  try {
    // One handle for the type check and the read, so a swap to a symlink
    // after listing is never followed; O_NONBLOCK keeps a FIFO from blocking.
    handle = await open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ELOOP") throw error;
    const target = await readlink(absolute);
    return `${header("120000")}--- /dev/null\n+++ b/${file}\n@@ -0,0 +1 @@\n+${target}\n\\ No newline at end of file\n`;
  }
  let bytes: Buffer;
  let mode: string;
  try {
    const info = await handle.stat();
    if (!info.isFile()) return "";
    mode = info.mode & 0o111 ? "100755" : "100644";
    if (info.size > gitBytes) return `${header(mode)}[${info.size} bytes, too large to show]\n`;
    bytes = await handle.readFile();
  } finally {
    await handle.close();
  }
  if (bytes.subarray(0, BINARY_PROBE_BYTES).includes(0))
    return `${header(mode)}Binary files /dev/null and b/${file} differ\n`;
  if (bytes.length === 0) return header(mode);
  const text = bytes.toString("utf8");
  const ended = text.endsWith("\n");
  const lines = (ended ? text.slice(0, -1) : text).split("\n");
  return `${header(mode)}--- /dev/null\n+++ b/${file}\n@@ -0,0 +1${lines.length === 1 ? "" : `,${lines.length}`} @@\n` +
    lines.map((line) => `+${line}\n`).join("") + (ended ? "" : "\\ No newline at end of file\n");
}

/** Read-only text for agents: the Changes view's All comparison (fork point
 * against the working tree, plus untracked files), cut at maxBytes. Matches
 * the cloud worker's GetWorkspaceDiff output. */
export async function agentDiff(
  workspaceId: string,
  input: { stat?: boolean; file?: string },
  limits: { maxBytes?: number; gitBytes?: number } = {},
): Promise<{ text: string; truncated: boolean }> {
  const maxBytes = limits.maxBytes ?? WORKSPACE_READ_TOOL_LIMITS.outputBytes;
  const gitBytes = limits.gitBytes ?? AGENT_DIFF_GIT_BYTES;
  const ws = await resolveRepoForGitOp(workspaceId);
  const paths = input.file === undefined ? [] : [workspacePathspec(ws.path, input.file)];
  const floor = await allChangesFloor(ws);
  const untracked = (await runGitRead(ws.path, ["-c", "core.quotePath=false", "ls-files", "--others", "--exclude-standard", "-z", "--", ...paths],
    { maxBufferBytes: AGENT_DIFF_GIT_BYTES })).stdout.split("\0").filter((file) => file && !isInternal(file));
  const stat = async () => {
    const letters: Record<string, string> = { added: "A", modified: "M", deleted: "D", renamed: "R" };
    return [...(await diffFileSummary(ws.path, [floor], paths, AGENT_DIFF_GIT_BYTES)).map((file) =>
      `${letters[file.status] ?? "M"} ${file.oldPath ? `${file.oldPath} -> ` : ""}${file.path} ${file.binary ? "(binary)" : `+${file.additions} -${file.deletions}`}\n`),
    ...untracked.map((file) => `A ${file} (untracked)\n`)];
  };
  if (input.stat) return cut((await stat()).join(""), maxBytes, false);
  const parts: string[] = [];
  let truncated = false;
  try {
    parts.push((await runGitRead(ws.path, ["-c", "core.quotePath=false", "diff", "--no-ext-diff", "--no-textconv", "--no-color", "-U3", floor, "--", ...paths],
      { maxBufferBytes: gitBytes })).stdout);
  } catch (error) {
    if (!tooLarge(error)) throw error;
    // An empty tracked section would read as "nothing changed": list the files instead.
    return cut([...await stat(), "The full diff is too large to show. Ask for one file at a time with file.\n"].join(""), maxBytes, true);
  }
  let bytes = Buffer.byteLength(parts[0]!);
  for (const file of untracked) {
    if (bytes >= maxBytes) { truncated = true; break; }
    const patch = await untrackedPatch(ws.path, file, gitBytes).catch(() => "");
    parts.push(patch);
    bytes += Buffer.byteLength(patch);
  }
  return cut(parts.join(""), maxBytes, truncated);
}
