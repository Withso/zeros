import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { assertSafeGitRef, runGit } from "./git-exec";

/** Git's ls-remote omits HEAD when the remote default branch is unborn. */
export async function emptyPushDestination(cwd: string, remote: string, direction: "fetch" | "push" = "push") {
  assertSafeGitRef(remote, "push.remote");
  const read = async (args: string[], path = cwd) => (await runGit(path, args, {
    readOnly: true, timeoutMs: 5_000, maxBufferBytes: 1024 * 1024,
  })).stdout.trim();
  try {
    const url = await read(["remote", "get-url", ...(direction === "push" ? ["--push"] : []), "--all", remote]);
    if (!url || url.startsWith("-") || /[\r\n]/.test(url)) return null;
    let branch: string;
    if (url.startsWith("file:") || !url.includes(":")) {
      const folder = url.startsWith("file:") ? fileURLToPath(url) : resolve(cwd, url);
      if (await read(["ls-remote", "--refs", "--", url])) return null;
      const head = await read(["symbolic-ref", "--quiet", "HEAD"], folder);
      if (!head.startsWith("refs/heads/")) return null;
      branch = head.slice("refs/heads/".length);
    } else {
      const { parseGitHubRemote, repositoryDefaultBranch } = await import("./github");
      const repository = parseGitHubRemote(url);
      if (await read(["ls-remote", "--refs", "--", url])) return null;
      branch = await repositoryDefaultBranch(repository);
    }
    if (!branch || branch.startsWith("-")) return null;
    await read(["check-ref-format", `refs/heads/${branch}`]);
    return { url, branch };
  } catch {
    return null;
  }
}
