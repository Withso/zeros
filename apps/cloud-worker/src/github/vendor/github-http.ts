// GENERATED from apps/control-plane/src/cloud/github-http.ts by apps/cloud-worker/scripts/sync-github-reads.mjs. Do not edit: change the source and
// run `node apps/cloud-worker/scripts/sync-github-reads.mjs`.
import { z } from "zod";
import { createHash } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { HttpError } from "./http-error.js";
import { GithubTemporaryError, githubRateLimit, githubRetryAfter } from "./github-availability.js";

export type CloudGithubHttpOptions = {
  apiBaseUrl: string;
  /** User access token or PAT. Never an installation token for user actions. */
  token: string;
  assertCurrent(): Promise<void>;
  /** Called as each request is sent (after its authority check) and as its response or failure arrives. */
  exchanged?(): void;
  fetch?: typeof fetch;
  /** Exact server-owned owner/workspace/checkout/connection identity. */
  cacheScope?: string;
};
type ConditionalResponse = { etag: string; text: string; bytes: number; at: number };
const conditionalResponses = new Map<string, ConditionalResponse>();
let conditionalBytes = 0;
function forgetConditional(key: string): void {
  conditionalBytes -= conditionalResponses.get(key)?.bytes ?? 0;
  conditionalResponses.delete(key);
}
function rememberConditional(key: string, etag: string | null, text: string): void {
  if (!etag || etag.length > 512 || /[\r\n]/.test(etag)) return;
  forgetConditional(key);
  const bytes = Buffer.byteLength(text) + Buffer.byteLength(key) + Buffer.byteLength(etag);
  conditionalResponses.set(key, { etag, text, bytes, at: Date.now() });
  conditionalBytes += bytes;
  for (const oldest of conditionalResponses.keys()) {
    if (conditionalResponses.size <= 128 && conditionalBytes <= 8 * 1024 * 1024) break;
    forgetConditional(oldest);
  }
}
const unavailable = () =>
  new HttpError(
    503,
    "github_unavailable",
    "GitHub could not be reached. Try again.",
  );

/** GitHub cannot produce this diff (406): a permanent answer for the revision, not an outage. `reason` is `too_large`
 * only when GitHub's error body says so (`errors: [{ resource: "PullRequest", field: "diff", code: "too_large" }]`); its
 * REST docs list the 406 without a body. At most 4 KB of that body is read, and none of it is kept. */
export const GITHUB_DIFF_UNAVAILABLE = "github_diff_unavailable";
export { GithubTemporaryError };
async function githubDiffUnavailable(response: Response): Promise<HttpError> {
  let text = "";
  const reader = response.body?.getReader();
  if (reader) {
    const decoder = new TextDecoder();
    try {
      for (let bytes = 0; ;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        bytes += chunk.value.byteLength;
        if (bytes > 4 * 1024) { text = ""; break; }
        text += decoder.decode(chunk.value, { stream: true });
      }
    } catch { text = ""; }
    finally { void reader.cancel().catch(() => {}); reader.releaseLock(); }
  }
  let errors: unknown;
  try { errors = (JSON.parse(text) as { errors?: unknown } | null)?.errors; } catch { /* not GitHub's error envelope */ }
  const tooLarge = Array.isArray(errors) && errors.some(error => (error as { code?: unknown } | null)?.code === "too_large");
  return new HttpError(422, GITHUB_DIFF_UNAVAILABLE, "GitHub cannot show this pull request's diff. Open it on GitHub.",
    { reason: tooLarge ? "too_large" : "diff_unavailable" });
}

/** GitHub's refusal of a request as the error this courier reports; no upstream text is kept. */
async function githubRefusal(response: Response): Promise<Error> {
  const limited = await githubRateLimit(response);
  void response.body?.cancel().catch(() => {});
  if (limited) return limited;
  if (response.status === 401)
    return new HttpError(
      409,
      "github_authorization_expired",
      "Reconnect your GitHub connection to continue.",
    );
  if (
    response.status === 403 &&
    response.headers.get("x-github-sso")?.includes("required")
  )
    return new HttpError(
      403,
      "github_sso_required",
      "Authorize this connection for your organization in GitHub.",
    );
  if (response.status === 403)
    return new HttpError(
      403,
      "github_cloud_access_denied",
      "Your selected GitHub connection does not permit this action.",
    );
  if (response.status === 404)
    return new HttpError(
      404,
      "github_repository_unavailable",
      "This repository or pull request is unavailable to your selected GitHub connection.",
    );
  if (response.status === 405)
    return new HttpError(
      409,
      "github_merge_blocked",
      "GitHub requires checks, reviews, or branch protection conditions before merging.",
    );
  if (response.status === 409)
    return new HttpError(
      409,
      "github_pr_changed",
      "The pull request changed. Refresh before trying again.",
    );
  if (response.status === 422)
    return new HttpError(
      422,
      "github_invalid_operation",
      "GitHub could not apply this action. Refresh the pull request and check its current state.",
    );
  return new GithubTemporaryError("github_unavailable", githubRetryAfter(response));
}

/** How much of a job log's end one read keeps: the last few thousand lines. */
const CHECK_LOG_TAIL_BYTES = 256 * 1024;
/** A job log past this size is not downloaded to its end; it reads as too large. */
const CHECK_LOG_MAX_BYTES = 64 * 1024 * 1024;

/** A GitHub Actions job log's end as text: `log` null when the log is too large to read, `truncated` when earlier lines
 * were dropped. The body is read once; only the last `CHECK_LOG_TAIL_BYTES` are held. */
async function checkLogTail(
  body: ReadableStream<Uint8Array> | null | undefined,
): Promise<{ log: string | null; truncated: boolean }> {
  const chunks: Uint8Array[] = [];
  let held = 0, total = 0;
  const reader = body?.getReader();
  if (reader) {
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        total += chunk.value.byteLength;
        if (total > CHECK_LOG_MAX_BYTES) {
          await reader.cancel().catch(() => {});
          return { log: null, truncated: true };
        }
        chunks.push(chunk.value);
        held += chunk.value.byteLength;
        while (chunks.length > 1 && held - chunks[0]!.byteLength >= CHECK_LOG_TAIL_BYTES) held -= chunks.shift()!.byteLength;
      }
    } finally {
      reader.releaseLock();
    }
  }
  const bytes = new Uint8Array(held);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  const truncated = total > CHECK_LOG_TAIL_BYTES;
  let start = truncated ? held - CHECK_LOG_TAIL_BYTES : 0;
  // A cut lands mid-line, maybe mid-character: start after the next line break.
  if (truncated) { const newline = bytes.indexOf(0x0a, start); start = newline < 0 ? start : newline + 1; }
  return { log: new TextDecoder().decode(bytes.subarray(start)).replace(/^\uFEFF/, ""), truncated };
}

const readScope = new AsyncLocalStorage<Map<string, Promise<unknown>>>();
/** Within `work` (one create, say), each GitHub read (a GET with one token and
 * URL) is made at most once: later identical reads share its answer, success or
 * failure. Nothing outlives the scope, so a later operation always reads again
 * and a denial takes effect at once. */
export function withGithubReadScope<T>(work: () => Promise<T>): Promise<T> {
  return readScope.run(new Map(), work);
}

/** Only fixed GitHub API paths reach this courier. No upstream response body,
 * arbitrary URL, redirect, or credential is included in an error. */
export class CloudGithubHttp {
  constructor(private readonly options: CloudGithubHttpOptions) {}

  /** GitHub offers fine-grained tokens no Checks permission, so it refuses them check runs in private repositories
   * whatever the person allows. Any other connection's refusal can be fixed on GitHub and stays an error. */
  refusedToFineGrainedToken(error: unknown): boolean {
    return error instanceof HttpError && error.code === "github_cloud_access_denied" &&
      this.options.token.startsWith("github_pat_");
  }

  async request(
    path: string,
    input: {
      method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
      body?: unknown;
      text?: boolean;
      mutation?: boolean;
      repositoryLookup?: boolean;
      /** What was deleted, or moved to another repository, is `github_gone`: no outage, and no question of access. */
      mayBeGone?: boolean;
    } = {},
  ): Promise<unknown> {
    const reads = readScope.getStore();
    if (!reads || (input.method && input.method !== "GET") || input.body !== undefined || input.mutation) return this.send(path, input);
    const key = JSON.stringify([createHash("sha256").update(this.options.token).digest("hex"), this.options.apiBaseUrl, path, input.text === true,
      input.repositoryLookup === true]);
    let pending = reads.get(key);
    if (!pending) { pending = this.send(path, input); reads.set(key, pending); }
    return pending;
  }

  /** Any failure after a request went out (an error status, a body that fails or is discarded) ends every earlier
   * check's cover: the next request and the service's own check observe authority again. */
  private async send(path: string, input: Parameters<CloudGithubHttp["exchange"]>[1]): Promise<unknown> {
    try { return await this.exchange(path, input); }
    catch (error) { this.options.exchanged?.(); throw error; }
  }

  private async exchange(
    path: string,
    input: {
      method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
      body?: unknown;
      text?: boolean;
      mutation?: boolean;
      repositoryLookup?: boolean;
      mayBeGone?: boolean;
    },
  ): Promise<unknown> {
    if (
      !path.startsWith("/") ||
      path.startsWith("//") ||
      /[\0\r\n\\]/.test(path)
    )
      throw new HttpError(422, "invalid_input", "Invalid GitHub request.");
    const mutation =
      input.mutation ??
      (path !== "/graphql" &&
        input.method !== undefined &&
        input.method !== "GET");
    let response!: Response;
    let url = `${this.options.apiBaseUrl.replace(/\/$/, "")}${path}`;
    const cacheKey = !mutation && (!input.method || input.method === "GET") && this.options.cacheScope
      ? JSON.stringify([this.options.cacheScope, createHash("sha256").update(this.options.token).digest("hex"), url, input.text === true]) : null;
    let cached = cacheKey ? conditionalResponses.get(cacheKey) : undefined;
    if (cached && Date.now() - cached.at >= 15 * 60_000) {
      forgetConditional(cacheKey!);
      cached = undefined;
    }
    for (let redirects = 0; ; redirects++) {
      await this.options.assertCurrent();
      this.options.exchanged?.();
      try {
        response = await (this.options.fetch ?? fetch)(url, {
          method: input.method ?? "GET",
          redirect: input.repositoryLookup || input.mayBeGone ? "manual" : "error",
          signal: AbortSignal.timeout(15_000),
          headers: {
            authorization: `Bearer ${this.options.token}`,
            accept: input.text
              ? "application/vnd.github.diff"
              : "application/vnd.github+json",
            "x-github-api-version": "2026-03-10",
            "user-agent": "zeros-control-plane",
            ...(cached && redirects === 0 ? { "if-none-match": cached.etag } : {}),
            ...(input.body === undefined
              ? {}
              : { "content-type": "application/json" }),
          },
          ...(input.body === undefined
            ? {}
            : { body: JSON.stringify(input.body) }),
        });
      } catch {
        throw unavailable();
      } finally {
        this.options.exchanged?.();
      }
      if (
        !input.repositoryLookup ||
        ![301, 302, 307, 308].includes(response.status)
      )
        break;
      try {
        await response.body?.cancel();
        const next = new URL(response.headers.get("location") ?? "", url);
        if (
          redirects >= 2 ||
          (input.method && input.method !== "GET") ||
          next.origin !== new URL(this.options.apiBaseUrl).origin ||
          next.username ||
          next.password ||
          next.search ||
          next.hash ||
          !/^\/(repositories\/[1-9][0-9]*|repos\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)$/.test(
            next.pathname,
          )
        )
          throw unavailable();
        url = next.toString();
        cached = undefined;
      } catch {
        throw unavailable();
      }
    }
    if (response.status === 304) {
      if (!cached || !cacheKey) throw unavailable();
      // A response's data is always checked after it arrived; no earlier check covers it.
      this.options.exchanged?.();
      await this.options.assertCurrent();
      rememberConditional(cacheKey, cached.etag, cached.text);
      return input.text ? cached.text : JSON.parse(cached.text) as unknown;
    }
    if (input.mayBeGone && [301, 302, 307, 308, 404, 410].includes(response.status)) {
      await response.body?.cancel();
      throw new HttpError(404, "github_gone", "This is no longer in the repository.");
    }
    if (response.status === 406 && input.text) throw await githubDiffUnavailable(response);
    if (!response.ok) throw await githubRefusal(response);
    if (response.status === 204) {
      if (!mutation) { this.options.exchanged?.(); await this.options.assertCurrent(); }
      return null;
    }
    const reader = response.body?.getReader();
    if (!reader) {
      // A write may answer 201 with no body at all (re-running workflow jobs).
      if (mutation) return null;
      throw unavailable();
    }
    // Recursive Git trees contain metadata for the entire checkout, including large monorepos.
    const limit = /^\/repos\/[\w.-]+\/[\w.-]+\/git\/trees\/[a-f0-9]{40}\?recursive=1$/.test(path) ? 16 * 1024 * 1024 : 2 * 1024 * 1024;
    let text = "",
      bytes = 0;
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        bytes += chunk.value.byteLength;
        if (bytes > limit) {
          await reader.cancel();
          throw new HttpError(
            413,
            "github_response_too_large",
            "This GitHub response is too large. Open it in GitHub.",
          );
        }
        text += decoder.decode(chunk.value, { stream: true });
      }
      text += decoder.decode();
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw unavailable();
    } finally {
      reader.releaseLock();
    }
    // A confirmed write is an outcome, even if access was revoked while it was
    // in flight. Its caller fences presentation and returns that receipt without
    // replaying it. Protected reads always revalidate before releasing data.
    if (!mutation) { this.options.exchanged?.(); await this.options.assertCurrent(); }
    if (input.text) {
      if (cacheKey) rememberConditional(cacheKey, response.headers.get("etag"), text);
      return text;
    }
    // Some writes answer 201 with no body (re-running workflow jobs).
    if (mutation && text.trim() === "") return null;
    try {
      const value = JSON.parse(text) as unknown;
      if (cacheKey) rememberConditional(cacheKey, response.headers.get("etag"), text);
      return value;
    } catch {
      throw unavailable();
    }
  }

  /** A job log at a fixed repository path. GitHub answers with a redirect to the log's storage, which is read without
   * this connection's token; only the log's end is kept. */
  async log(path: string): Promise<{ log: string | null; truncated: boolean }> {
    try { return await this.readLog(path); }
    catch (error) { this.options.exchanged?.(); throw error; }
  }

  private async readLog(path: string): Promise<{ log: string | null; truncated: boolean }> {
    if (!path.startsWith("/") || path.startsWith("//") || /[\0\r\n\\?#]/.test(path))
      throw new HttpError(422, "invalid_input", "Invalid GitHub request.");
    const send = this.options.fetch ?? fetch;
    await this.options.assertCurrent();
    this.options.exchanged?.();
    let response: Response;
    try {
      response = await send(`${this.options.apiBaseUrl.replace(/\/$/, "")}${path}`, {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(15_000),
        headers: {
          authorization: `Bearer ${this.options.token}`,
          accept: "application/vnd.github+json",
          "x-github-api-version": "2026-03-10",
          "user-agent": "zeros-control-plane",
        },
      });
    } catch {
      throw unavailable();
    } finally {
      this.options.exchanged?.();
    }
    if (![301, 302, 303, 307, 308].includes(response.status)) {
      if (!response.ok) throw await githubRefusal(response);
      void response.body?.cancel().catch(() => {});
      throw unavailable();
    }
    void response.body?.cancel().catch(() => {});
    let storage: URL;
    try { storage = new URL(response.headers.get("location") ?? ""); } catch { throw unavailable(); }
    if (storage.protocol !== "https:" || storage.username || storage.password) throw unavailable();
    let result: { log: string | null; truncated: boolean };
    try {
      const stored = await send(storage.toString(), {
        method: "GET", redirect: "error", signal: AbortSignal.timeout(30_000), headers: { "user-agent": "zeros-control-plane" },
      });
      if (!stored.ok) { void stored.body?.cancel().catch(() => {}); throw unavailable(); }
      result = await checkLogTail(stored.body);
    } catch {
      throw unavailable();
    }
    this.options.exchanged?.();
    await this.options.assertCurrent();
    return result;
  }

  async json<T>(
    path: string,
    schema: z.ZodType<T>,
    input?: Parameters<CloudGithubHttp["request"]>[1],
  ): Promise<T> {
    const parsed = schema.safeParse(await this.request(path, input));
    if (!parsed.success)
      throw new HttpError(
        503,
        "github_invalid_response",
        "GitHub returned an incomplete response. Try again.",
      );
    return parsed.data;
  }

  async pages<T>(path: string, schema: z.ZodType<T>, limit = 10): Promise<T[]> {
    const rows: T[] = [];
    for (let page = 1; page <= limit; page++) {
      const values = await this.json(
        `${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`,
        z.array(schema).max(100),
      );
      rows.push(...values);
      if (values.length < 100) return rows;
    }
    throw new HttpError(
      413,
      "github_results_truncated",
      "GitHub returned too many results. Open the full list in GitHub.",
    );
  }
}

export const githubName = z
  .string()
  .regex(/^[A-Za-z0-9_.-]{1,100}$/)
  .refine((value) => value !== "." && value !== "..");
/** An account GitHub names as an author, reviewer or assignee. GitHub App bots come back in REST as `<slug>[bot]`;
 * names a person or client supplies (owner, repository) stay `githubName`. */
export const githubActorLogin = z.string().max(105).refine((value) => {
  const name = value.endsWith("[bot]") ? value.slice(0, -5) : value;
  return githubName.safeParse(name).success;
});
export const githubSha = z.string().regex(/^[a-f0-9]{40}$/);
export const githubId = z.number().int().positive().safe();
export const githubDate = z
  .string()
  .refine((value) => Number.isFinite(Date.parse(value)));
export const githubRepositorySchema = z.object({
  id: githubId,
  name: githubName,
  owner: z.object({ login: githubName }),
  default_branch: z.string().min(1).max(512),
  private: z.boolean(),
  archived: z.boolean(),
  disabled: z.boolean().optional(),
  allow_squash_merge: z.boolean().optional(),
  allow_merge_commit: z.boolean().optional(),
  allow_rebase_merge: z.boolean().optional(),
  delete_branch_on_merge: z.boolean().optional(),
  has_issues: z.boolean().optional(),
  /** Orders repository pickers, most recently pushed first. */
  pushed_at: z.string().max(64).nullable().optional(),
  permissions: z
    .object({
      pull: z.boolean().optional(),
      push: z.boolean().optional(),
      admin: z.boolean().optional(),
    })
    .optional(),
});
export type CloudGithubRepositoryIdentity = {
  repositoryId: string;
  repository: string;
  defaultBranch: string;
  private: boolean;
  canPush: boolean;
  allowedMergeMethods?: Array<"squash" | "merge" | "rebase">;
  /** GitHub deletes merged head branches itself; absent when GitHub did not report it. */
  deleteBranchOnMerge?: boolean;
  /** The repository has issues turned off. */
  issuesOff?: true;
};
export type CloudGithubRepositoryTarget = {
  repositoryId?: string | null;
  repository: string;
};

export async function resolveCloudGithubRepository(
  http: CloudGithubHttp,
  target: CloudGithubRepositoryTarget,
): Promise<CloudGithubRepositoryIdentity> {
  const id = target.repositoryId;
  if (id != null && !/^[1-9][0-9]{0,15}$/.test(id))
    throw new HttpError(
      409,
      "github_repository_changed",
      "The saved GitHub repository identity is invalid.",
    );
  const parts = target.repository.split("/");
  if (
    parts.length !== 2 ||
    parts.some((value) => !githubName.safeParse(value).success)
  )
    throw new HttpError(
      422,
      "github_repository_invalid",
      "Select a GitHub repository.",
    );
  const row = await http.json(
    id
      ? `/repositories/${id}`
      : `/repos/${parts.map(encodeURIComponent).join("/")}`,
    githubRepositorySchema,
    { repositoryLookup: true },
  );
  if (id && String(row.id) !== id)
    throw new HttpError(
      409,
      "github_repository_changed",
      "The GitHub repository identity changed. Reconnect before continuing.",
    );
  if (row.archived || row.disabled)
    throw new HttpError(
      403,
      "github_repository_unavailable",
      "This repository is archived or disabled in GitHub.",
    );
  const methods = {
    squash: row.allow_squash_merge,
    merge: row.allow_merge_commit,
    rebase: row.allow_rebase_merge,
  } as const;
  const allowedMergeMethods = (Object.keys(methods) as Array<keyof typeof methods>)
    .filter((method) => methods[method] === true);
  return {
    repositoryId: String(row.id),
    repository: `${row.owner.login}/${row.name}`,
    defaultBranch: row.default_branch,
    private: row.private,
    canPush: row.permissions?.push === true || row.permissions?.admin === true,
    ...(allowedMergeMethods.length > 0 || Object.values(methods).every((allowed) => allowed === false)
      ? { allowedMergeMethods }
      : {}),
    ...(row.delete_branch_on_merge === undefined ? {} : { deleteBranchOnMerge: row.delete_branch_on_merge }),
    ...(row.has_issues === false ? { issuesOff: true as const } : {}),
  };
}
