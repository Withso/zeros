import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { assertSafeGitRef, runGit } from "./git-exec";

/** Git's ls-remote omits HEAD when the remote default branch is unborn. */
export async function probePushDestination(
  cwd: string,
  remote: string,
  { direction = "push", localRefsFirst = false }: { direction?: "fetch" | "push"; localRefsFirst?: boolean } = {},
): Promise<{ url: string; empty: boolean; branch: string | null } | null> {
  assertSafeGitRef(remote, "push.remote");
  const read = async (args: string[], path = cwd) => (await runGit(path, args, {
    readOnly: true, timeoutMs: 5_000, maxBufferBytes: 1024 * 1024,
  })).stdout.trim();
  try {
    const url = await read(["remote", "get-url", ...(direction === "push" ? ["--push"] : []), "--all", remote]);
    if (!url || url.startsWith("-") || /[\r\n]/.test(url)) return null;
    if (localRefsFirst && await read(["for-each-ref", "--count=1", "--format=%(objectname)", `refs/remotes/${remote}`]) &&
        url === await read(["remote", "get-url", remote])) return { url, empty: false, branch: null };
    if (await read(["ls-remote", "--", url, "HEAD"]) || await read(["ls-remote", "--refs", "--", url]))
      return { url, empty: false, branch: null };
    try {
      let branch: string;
      if (url.startsWith("file:") || !url.includes(":")) {
        const folder = url.startsWith("file:") ? fileURLToPath(url) : resolve(cwd, url);
        const head = await read(["symbolic-ref", "--quiet", "HEAD"], folder);
        branch = head.startsWith("refs/heads/") ? head.slice("refs/heads/".length) : "";
      } else {
        const { parseGitHubRemote, repositoryDefaultBranch } = await import("./github");
        branch = await repositoryDefaultBranch(parseGitHubRemote(url));
      }
      if (!branch || branch.startsWith("-")) return { url, empty: true, branch: null };
      await read(["check-ref-format", `refs/heads/${branch}`]);
      return { url, empty: true, branch };
    } catch {
      return { url, empty: true, branch: null };
    }
  } catch {
    return null;
  }
}

export async function emptyPushDestination(
  cwd: string, remote: string, options?: Parameters<typeof probePushDestination>[2],
) {
  const destination = await probePushDestination(cwd, remote, options);
  return destination?.empty && destination.branch ? { url: destination.url, branch: destination.branch } : null;
}
