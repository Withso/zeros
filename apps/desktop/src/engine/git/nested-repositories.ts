import { lstat, readdir } from "node:fs/promises";
import path from "node:path";
import { CONTEXT_FOLDER } from "@zeros/protocol/attachment-policy";
import { runGitRead } from "./git-exec";

/** Without --directory Git returns a single slash-terminated entry at the boundary of another checkout. */
export function repositoryNames(entries: string[]): string[] {
  return entries.filter(entry => entry.endsWith("/")).map(entry => entry.slice(0, -1));
}

const generated = new Set([".venv", "target", "dist", "build", ".next", "__pycache__"]);

// Git hides broken .git pointers entirely and lists bare repositories as ordinary files.
// Inspect directory entries only, never following links or descending into Git metadata.
export async function archiveDirectory(root: string, folder: string) {
  // A generated folder may itself be a pages checkout. Never enumerate its contents.
  if (generated.has(path.basename(folder))) {
    const repository = await lstat(path.join(root, folder, ".git")).then(() => true, error => {
      if (error.code === "ENOENT") return false;
      throw error;
    });
    return { repository, children: [], hasEnv: false };
  }
  const entries = await readdir(path.join(root, folder), { withFileTypes: true });
  const repository = entries.some(e => e.name === ".git") ||
    (entries.some(e => e.name === "HEAD") && entries.some(e => e.name === "objects" && e.isDirectory()) &&
      entries.some(e => e.name === "refs" && e.isDirectory()));
  const children = entries.filter(e => e.isDirectory() && e.name !== ".git" && e.name !== "node_modules")
    .map(e => folder ? folder + "/" + e.name : e.name);
  return { repository, children, hasEnv: entries.some(e => /^\.env/i.test(e.name)) };
}

export async function otherEntries(root: string, scope: "visible" | "context", signal?: AbortSignal): Promise<string[]> {
  const flags = scope === "visible" ? ["--exclude-standard", ...(signal ? ["--exclude=node_modules/"] : [])]
    : ["--", `:(literal)${CONTEXT_FOLDER}`];
  const { stdout, stderr } = await runGitRead(root, ["ls-files", "--others", "-z", ...flags], {
    maxBufferBytes: 256 * 1024 * 1024, signal,
  });
  if (signal && (stderr || stdout.includes("\uFFFD"))) throw new Error("Incomplete checkout listing");
  return stdout.split("\0").filter(Boolean);
}
