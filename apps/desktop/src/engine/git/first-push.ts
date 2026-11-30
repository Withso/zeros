import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { assertSafeGitRef, runGit } from "./git-exec";

/** Git's ls-remote omits HEAD when the remote default branch is unborn. */
export async function probePushDestination(
  cwd: string,
  remote: string,
  { direction = "push", localRefsFirst = false, allowMultiple = false, bestEffort = false }: {
    direction?: "fetch" | "push"; localRefsFirst?: boolean; allowMultiple?: boolean; bestEffort?: boolean;
  } = {},
): Promise<{ url: string; empty: boolean; branch: string | null } | null> {
  assertSafeGitRef(remote, "push.remote");
  const read = async (args: string[], path = cwd) => (await runGit(path, args, {
    readOnly: true, timeoutMs: bestEffort ? 1_000 : 5_000, maxBufferBytes: 1024 * 1024,
  })).stdout.trim();
  try {
    const urls = (await read(["remote", "get-url", ...(direction === "push" ? ["--push"] : []), "--all", remote])).split("\n");
    const url = urls[0];
    if (!url || urls.some(value => !value || value.startsWith("-") || value.includes("\r"))) return null;
    const trackedUrl = localRefsFirst && await read(["for-each-ref", "--count=1", "--format=%(objectname)", `refs/remotes/${remote}`])
      ? await read(["remote", "get-url", remote]) : null;
    const hasRefs = async (destination: string) => {
      if (destination === trackedUrl) return true;
      if (bestEffort) return Boolean(await read(["ls-remote", "--", destination, "HEAD", "refs/*"]));
      return Boolean(await read(["ls-remote", "--", destination, "HEAD"]) ||
        await read(["ls-remote", "--refs", "--", destination]));
    };
    if (urls.length > 1) {
      // Ordinary Git pushes to every pushurl. Verify each destination while
      // keeping first publication restricted to one verified default branch.
      if (!allowMultiple) return null;
      const results = await Promise.allSettled(urls.map(hasRefs));
      const emptyIndex = results.findIndex(result => result.status === "fulfilled" && !result.value);
      if (emptyIndex >= 0) return { url: urls[emptyIndex]!, empty: true, branch: null };
      return results.every(result => result.status === "fulfilled") ? { url, empty: false, branch: null } : null;
    }
    if (await hasRefs(url))
      return { url, empty: false, branch: null };
    try {
      let branch: string;
      if (url.startsWith("file:") || !url.includes(":")) {
        const folder = url.startsWith("file:") ? fileURLToPath(url) : resolve(cwd, url);
        const head = await read(["symbolic-ref", "--quiet", "HEAD"], folder);
        branch = head.startsWith("refs/heads/") ? head.slice("refs/heads/".length) : "";
      } else if (!bestEffort) {
        const { parseGitHubRemote, repositoryDefaultBranch } = await import("./github");
        branch = await repositoryDefaultBranch(parseGitHubRemote(url));
      } else {
        return { url, empty: true, branch: null };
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
