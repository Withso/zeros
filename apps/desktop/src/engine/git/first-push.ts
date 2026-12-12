import { fileURLToPath } from "node:url";
import { isAbsolute, resolve } from "node:path";
import { assertSafeGitRef, classifyGitTransportError, runGit } from "./git-exec";
import { GitError, isGitError } from "./errors";

type PushDestination = { url: string; empty: boolean; branch: string | null };

async function firstPushTarget(url: string) {
  if (url.startsWith("file:") || isAbsolute(url) || !url.includes(":")) return { local: true as const };
  const github = await import("./github");
  try {
    return { local: false as const, repository: github.parseGitHubRemote(url), defaultBranch: github.repositoryDefaultBranch };
  } catch {
    return null;
  }
}

/** Git's ls-remote omits HEAD when the remote default branch is unborn. */
export async function probePushDestination(
  cwd: string,
  remote: string,
  { direction = "push", localRefsFirst = false, allowMultiple = false, bestEffort = false, offerGithubHttps = false }: {
    direction?: "fetch" | "push"; localRefsFirst?: boolean; allowMultiple?: boolean; bestEffort?: boolean;
    /** The person's own first push: a blocked GitHub SSH probe offers HTTPS
     * instead of reading as an unavailable destination. */
    offerGithubHttps?: boolean;
  } = {},
): Promise<PushDestination | null> {
  assertSafeGitRef(remote, "push.remote");
  const read = async (args: string[], path = cwd) => (await runGit(path, args, {
    readOnly: true,
    // Outlasts the bounded GitHub SSH connect so a dropped port 22 can be told apart.
    timeoutMs: bestEffort ? 1_000 : offerGithubHttps ? 30_000 : 5_000,
    maxBufferBytes: 1024 * 1024,
    ...(offerGithubHttps ? { offerGithubHttps, mapErrorCode: classifyGitTransportError } : {}),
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
    const inspect = async (destination: string): Promise<PushDestination | null> => {
      if (await hasRefs(destination)) return { url: destination, empty: false, branch: null };
      // Other hosts can advertise zero refs while withholding the unborn default.
      // Keep their ordinary pushes available and require a verified branch for explicit publication.
      const target = await firstPushTarget(destination);
      if (!target) return null;
      const empty = { url: destination, empty: true, branch: null };
      if (urls.length > 1 || (bestEffort && !target.local)) return empty;
      try {
        let branch: string;
        if (target.local) {
          const folder = destination.startsWith("file:") ? fileURLToPath(destination) : resolve(cwd, destination);
          const head = await read(["symbolic-ref", "--quiet", "HEAD"], folder);
          branch = head.startsWith("refs/heads/") ? head.slice("refs/heads/".length) : "";
        } else {
          branch = await target.defaultBranch(target.repository);
        }
        if (!branch || branch.startsWith("-")) return empty;
        await read(["check-ref-format", `refs/heads/${branch}`]);
        return { ...empty, branch };
      } catch (error) {
        if (direction === "fetch" && isGitError(error) && error.code === "NOT_AUTHENTICATED") {
          throw new GitError({
            code: "NOT_AUTHENTICATED",
            message: "Connect GitHub in Settings → Integrations to create a workspace from this empty repository.",
          });
        }
        return empty;
      }
    };
    if (urls.length === 1) return await inspect(url);
    // Ordinary Git pushes to every pushurl. First publication requires one destination.
    if (!allowMultiple) return null;
    const results = await Promise.allSettled(urls.map(inspect));
    const required = results.find(result => result.status === "fulfilled" && result.value?.empty);
    if (required?.status === "fulfilled") return required.value;
    return results.every(result => result.status === "fulfilled" && result.value)
      ? { url, empty: false, branch: null } : null;
  } catch (error) {
    if (direction === "fetch" && isGitError(error) && error.code === "NOT_AUTHENTICATED") throw error;
    if (isGitError(error) && error.context?.githubHttpsOffer) throw error;
    return null;
  }
}

export async function emptyPushDestination(
  cwd: string, remote: string, options?: Parameters<typeof probePushDestination>[2],
) {
  const destination = await probePushDestination(cwd, remote, options);
  return destination?.empty && destination.branch ? { url: destination.url, branch: destination.branch } : null;
}
