import { z } from "zod";
import type { RemoteGithubReply, RemotePullRequest } from "@zeros/protocol/remote-github";

export type OpenedPullRequest = Exclude<RemoteGithubReply, { state: "token" }>;
const MAX_ANSWER = 1024 * 1024;
const pullRequest = z.object({ number: z.int().positive() });

async function json(response: Response): Promise<unknown> {
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const part of (response.body ?? []) as AsyncIterable<Uint8Array>) {
    if ((size += part.length) > MAX_ANSWER) throw new Error("GitHub's answer is too long.");
    parts.push(part);
  }
  try { return JSON.parse(Buffer.concat(parts).toString("utf8")); } catch { return null; }
}

/** Opens it in the name of the person whose access this is, or finds the one that this branch already has. Null: GitHub
 * gave no answer that counts. */
export async function openPullRequest(token: string, project: string, asked: RemotePullRequest, fetcher = fetch): Promise<OpenedPullRequest | null> {
  const url = `https://api.github.com/repos/${project}/pulls`;
  const headers = { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "content-type": "application/json" };
  const call = async (query: string, init: RequestInit = {}) => {
    const response = await fetcher(url + query, { ...init, headers, redirect: "manual", signal: AbortSignal.timeout(15_000) });
    // It says "forbidden" too when it is only asked too often.
    if (response.status === 429 || response.headers.has("retry-after") || response.status === 403 && response.headers.get("x-ratelimit-remaining") === "0") {
      await response.body?.cancel();
      throw new Error("GitHub asks to wait.");
    }
    return { status: response.status, body: await json(response) };
  };
  const refused = (reason: Extract<OpenedPullRequest, { state: "refused" }>["reason"]): OpenedPullRequest => ({ state: "refused", reason });
  const opened = (number: number, existing: boolean): OpenedPullRequest => ({ state: "pull-request", number, url: `https://github.com/${project}/pull/${number}`, existing });
  /** Null: this access doesn't reach the repository. */
  const find = async () => {
    const { status, body } = await call(`?state=open&per_page=1&head=${encodeURIComponent(`${project.split("/")[0]}:${asked.head}`)}`);
    if (status === 301 || status === 403 || status === 404) return null;
    if (status !== 200) throw new Error("GitHub unavailable");
    return z.array(pullRequest).max(1).parse(body)[0]?.number;
  };
  try {
    const before = await find();
    if (before === null) return refused("repository-refused");
    if (before) return opened(before, true);
    // GitHub may have opened it although its answer never came.
    const { status, body } = await call("", { method: "POST", body: JSON.stringify(asked) }).catch(() => ({ status: 0, body: null }));
    if (status === 201) return opened(pullRequest.parse(body).number, false);
    if (status >= 400 && status < 500 && status !== 422) return refused("pull-request-refused");
    if (status === 422 && /No commits between/i.test(JSON.stringify(body))) return refused("pull-request-empty");
    const after = await find();
    if (after) return opened(after, status === 422);
    return status === 422 ? refused("pull-request-refused") : null;
  } catch { return null; }
}
