import { CONTEXT_FOLDER } from "@zeros/protocol/attachment-policy";
import { runGitRead } from "./git-exec";

/** Without --directory Git returns a single slash-terminated entry at the boundary of another checkout. */
export function repositoryNames(entries: string[]): string[] {
  return entries.filter(entry => entry.endsWith("/")).map(entry => entry.slice(0, -1));
}

export async function otherEntries(root: string, scope: "visible" | "context" | "archive", signal?: AbortSignal, folder?: string): Promise<string[]> {
  const flags = scope === "visible" ? ["--exclude-standard", ...(signal ? ["--exclude=node_modules/"] : [])]
    : scope === "context" ? ["--", `:(literal)${CONTEXT_FOLDER}`] : ["--exclude=node_modules/"];
  const { stdout, stderr } = await runGitRead(root, ["ls-files", "--others", "-z", ...flags, ...(folder ? ["--", `:(literal)${folder}`] : [])], {
    maxBufferBytes: 256 * 1024 * 1024, signal,
  });
  if (signal && (stderr || stdout.includes("\uFFFD"))) throw new Error("Incomplete checkout listing");
  return stdout.split("\0").filter(Boolean);
}
