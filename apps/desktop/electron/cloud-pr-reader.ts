// Cloud workspace PR status read on this Mac, straight from GitHub (Conductor's model): Electron main reads with the
// person's own GitHub App user token, the one this Mac already holds for GitHub (renewed through the control plane
// with the main-held refresh binding, never issued to a renderer session), and runs one GraphQL query per read.
// No Electron imports, so the projection, identity checks and lifecycle are unit testable.
// The token never leaves this module: the result is a positive projection of display fields, and errors carry fixed
// codes and copy, never upstream text. Anything this Mac cannot show exactly as the cloud connection would (no App
// credential here, another GitHub account, a renamed repository, a fork or another branch's PR, an incomplete reply)
// answers MAC_READ_UNAVAILABLE, and the renderer reads that one through the control plane as before.

import { z } from "zod";

export type CloudPrReaderCredential = { accessToken: string; githubUserId?: string | undefined };
export type CloudPrReaderDeps = {
  /** This Mac's GitHub App credential for the signed-in account, renewed when due; `force` after GitHub refused it. */
  credential(force: boolean): Promise<CloudPrReaderCredential | null>;
  /** GitHub fetch (GraphQL). */
  githubFetch: typeof fetch;
  githubApiUrl?: string;
  now?(): number;
};

const slug = z.string().regex(/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/)
  .refine(value => value.split("/").every(part => part !== "." && part !== ".."));
/** The admitted catalog's pin for one repository of a cloud workspace, and the cloud connection's GitHub account ID. */
export const CloudPrStatusRequestSchema = z.object({
  repository: slug,
  repositoryId: z.string().regex(/^[1-9][0-9]{0,15}$/),
  branch: z.string().min(1).max(255),
  prNumber: z.number().int().positive().max(2_147_483_647),
  githubUserId: z.string().regex(/^[1-9][0-9]{0,15}$/),
}).strict();
export type CloudPrStatusRequest = z.infer<typeof CloudPrStatusRequestSchema>;

export type CloudPrReadCode = "MAC_READ_UNAVAILABLE" | "GITHUB_RATE_LIMITED" | "GITHUB_API_ERROR";
/** Errors the renderer may see: fixed codes and fixed copy. */
export class CloudPrReadError extends Error {
  constructor(readonly code: CloudPrReadCode, message: string) { super(message); this.name = "CloudPrReadError"; }
}
const failure = {
  fallback: () => new CloudPrReadError("MAC_READ_UNAVAILABLE", "This pull request is read through Zeros."),
  limited: () => new CloudPrReadError("GITHUB_RATE_LIMITED", "GitHub's rate limit was reached. Pull request status will resume shortly."),
  unavailable: () => new CloudPrReadError("GITHUB_API_ERROR", "GitHub could not be reached. Try again."),
};

const CONTEXTS = `totalCount pageInfo{hasNextPage} nodes{__typename
  ... on CheckRun{name status conclusion detailsUrl startedAt completedAt isRequired(pullRequestNumber:$number) checkSuite{app{slug}}}
  ... on StatusContext{context state targetUrl description isRequired(pullRequestNumber:$number)}}`;
const QUERY = `query($owner:String!,$name:String!,$number:Int!){
  rateLimit{cost remaining resetAt}
  viewer{login databaseId}
  repository(owner:$owner,name:$name){
    databaseId isPrivate viewerPermission squashMergeAllowed mergeCommitAllowed rebaseMergeAllowed
    pullRequest(number:$number){
      number url title body state isDraft createdAt updatedAt mergedAt mergeable mergeStateStatus
      baseRefName headRefName headRefOid baseRefOid additions deletions changedFiles
      baseRepository{databaseId} headRepository{databaseId nameWithOwner} mergeCommit{oid} author{login avatarUrl}
      reviewRequests(first:100){totalCount nodes{requestedReviewer{__typename ... on User{login avatarUrl} ... on Team{name}}}}
      assignees(first:100){totalCount nodes{login avatarUrl}}
      labels(first:100){totalCount nodes{name color}}
      baseRef{
        branchProtectionRule{requiredStatusCheckContexts}
        rules(first:100){pageInfo{hasNextPage} nodes{type parameters{... on RequiredStatusChecksParameters{requiredStatusChecks{context}}}}}
      }
      commits(last:1){nodes{commit{statusCheckRollup{contexts(first:100){${CONTEXTS}}}}}}
    }
  }
}`;
/** Fields whose failure leaves only the not-yet-reported required checks unknown, as on the server. */
const REQUIRED_SOURCES = [["repository", "pullRequest", "baseRef", "branchProtectionRule"], ["repository", "pullRequest", "baseRef", "rules"]];

const time = (value: unknown): number | null => typeof value === "string" && !Number.isNaN(Date.parse(value)) ? Date.parse(value) : null;
const person = (value: unknown) => {
  const v = value as { login?: unknown; avatarUrl?: unknown } | null;
  return v && typeof v.login === "string" ? { login: v.login, avatarUrl: typeof v.avatarUrl === "string" ? v.avatarUrl : null } : null;
};
const isPerson = (value: ReturnType<typeof person>): value is { login: string; avatarUrl: string | null } => value !== null;
const nodes = <T>(value: unknown): T[] => Array.isArray((value as { nodes?: unknown } | null)?.nodes) ? (value as { nodes: T[] }).nodes : [];
const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;

/** The check names the base branch requires, from classic protection and rulesets; null when neither could be read. */
function requiredNames(baseRef: unknown, failed: ReadonlySet<string>): Set<string> | null {
  const ref = record(baseRef);
  if (!ref) return null;
  const protection = failed.has("branchProtectionRule") ? null : record(ref.branchProtectionRule) ?? {};
  if (record(record(ref.rules)?.pageInfo)?.hasNextPage === true) throw failure.fallback();
  const rules = failed.has("rules") || !record(ref.rules) ? null : nodes<{ type?: unknown; parameters?: unknown }>(ref.rules);
  if (!protection && !rules) return null;
  const names = new Set<string>();
  const contexts = protection?.requiredStatusCheckContexts;
  if (Array.isArray(contexts)) for (const name of contexts) if (typeof name === "string") names.add(name);
  for (const rule of rules ?? []) {
    if (rule.type !== "REQUIRED_STATUS_CHECKS") continue;
    const checks = record(rule.parameters)?.requiredStatusChecks;
    if (Array.isArray(checks)) for (const check of checks) {
      const name = record(check)?.context;
      if (typeof name === "string") names.add(name);
    }
  }
  return names;
}

/** Project GitHub's GraphQL reply into the PR and checks shapes the PR views already use. Exported for tests.
 * `failedRequiredSources`: the base-branch requirement fields GitHub reported as errors. */
export function projectCloudPrStatus(data: unknown, failedRequiredSources: ReadonlySet<string> = new Set()) {
  const repository = record(record(data)?.repository);
  const raw = record(repository?.pullRequest);
  if (!repository || !raw || typeof raw.number !== "number") throw failure.fallback();
  const githubState = String(raw.state);
  const state = githubState === "MERGED" ? "merged" : githubState === "CLOSED" ? "closed" : raw.isDraft === true ? "draft" : "ready";
  const permission = String(repository.viewerPermission ?? "");
  const methods = ([["squash", repository.squashMergeAllowed], ["merge", repository.mergeCommitAllowed], ["rebase", repository.rebaseMergeAllowed]] as const)
    .filter(([, allowed]) => allowed === true).map(([method]) => method);
  // Lists the server shows up to 100 of: a longer one goes to the server so both paths show the same metadata.
  for (const list of [raw.reviewRequests, raw.assignees, raw.labels]) {
    const total = record(list)?.totalCount;
    if (typeof total !== "number" || total !== nodes(list).length) throw failure.fallback();
  }
  const pr = {
    number: raw.number, url: String(raw.url ?? ""), state, title: String(raw.title ?? ""), body: String(raw.body ?? ""),
    authorLogin: person(raw.author)?.login ?? "", authorAvatarUrl: person(raw.author)?.avatarUrl ?? null,
    baseBranch: String(raw.baseRefName ?? ""), headBranch: String(raw.headRefName ?? ""),
    headSha: typeof raw.headRefOid === "string" ? raw.headRefOid : undefined,
    baseSha: typeof raw.baseRefOid === "string" ? raw.baseRefOid : undefined,
    headRepository: (raw.headRepository as { nameWithOwner?: unknown } | null)?.nameWithOwner as string | undefined ?? null,
    mergeableState: String(raw.mergeStateStatus ?? "UNKNOWN").toLowerCase(),
    isMergeable: raw.mergeable === "MERGEABLE" ? true : raw.mergeable === "CONFLICTING" ? false : null,
    canMerge: ["ADMIN", "MAINTAIN", "WRITE"].includes(permission),
    allowedMergeMethods: methods, baseRepositoryPrivate: repository.isPrivate === true,
    createdAt: time(raw.createdAt) ?? 0, updatedAt: time(raw.updatedAt) ?? 0, mergedAt: time(raw.mergedAt),
    mergeCommitSha: (raw.mergeCommit as { oid?: unknown } | null)?.oid as string | undefined ?? null,
    ...(typeof raw.additions === "number" ? { additions: raw.additions } : {}),
    ...(typeof raw.deletions === "number" ? { deletions: raw.deletions } : {}),
    ...(typeof raw.changedFiles === "number" ? { changedFiles: raw.changedFiles } : {}),
    requestedReviewers: nodes<{ requestedReviewer?: unknown }>(raw.reviewRequests).map(node => person(node.requestedReviewer)).filter(isPerson),
    assignees: nodes(raw.assignees).map(person).filter(isPerson),
    labels: nodes<{ name?: unknown; color?: unknown }>(raw.labels).filter(label => typeof label.name === "string")
      .map(label => ({ name: label.name as string, color: typeof label.color === "string" ? label.color : null })),
  };
  type Check = { name: string; status: string; conclusion: string | null; detailsUrl: string | null; startedAt: number | null;
    completedAt: number | null; required?: boolean; rerunnable?: boolean };
  const commits = nodes<{ commit?: { statusCheckRollup?: { contexts?: unknown } | null } }>(raw.commits);
  const rollup = commits[0]?.commit?.statusCheckRollup;
  const contexts = record(rollup?.contexts);
  // A head commit without a rollup has no checks yet. A rollup this reply does not hold completely is not shown as
  // complete: a 101st failing check would vanish from the totals.
  if (commits.length !== 1 || (rollup && (!contexts || record(contexts.pageInfo)?.hasNextPage !== false ||
      typeof contexts.totalCount !== "number" || nodes(contexts).length !== contexts.totalCount))) throw failure.fallback();
  const checks: Check[] = [];
  const deployments: Array<{ environment: string; state: string; description: string | null; url: string | null }> = [];
  for (const node of nodes<Record<string, unknown>>(contexts)) {
    if (node.__typename === "CheckRun" && typeof node.name === "string") {
      const conclusion = typeof node.conclusion === "string" ? node.conclusion.toLowerCase() : null;
      checks.push({ name: node.name, status: String(node.status ?? "").toLowerCase(), conclusion,
        detailsUrl: typeof node.detailsUrl === "string" ? node.detailsUrl : null, startedAt: time(node.startedAt),
        completedAt: time(node.completedAt), required: node.isRequired === true,
        rerunnable: (node.checkSuite as { app?: { slug?: unknown } } | null)?.app?.slug === "github-actions" });
    } else if (node.__typename === "StatusContext" && typeof node.context === "string") {
      const githubStatus = String(node.state ?? "").toLowerCase(), pending = githubStatus === "pending" || githubStatus === "expected";
      const url = typeof node.targetUrl === "string" ? node.targetUrl : null;
      if (/deploy|pages|vercel|netlify|cloudflare|preview/i.test(node.context)) {
        deployments.push({ environment: node.context, state: githubStatus, description: typeof node.description === "string" ? node.description : null, url });
        if (node.isRequired !== true) continue;
      }
      checks.push({ name: node.context, status: pending ? "in_progress" : "completed", conclusion: pending ? null : githubStatus,
        detailsUrl: url, startedAt: null, completedAt: null, required: node.isRequired === true });
    } else throw failure.fallback();
  }
  // Required checks that have not reported yet, as the server lists them; unknown when neither source was readable.
  const required = requiredNames(raw.baseRef, failedRequiredSources);
  const reported = new Set(checks.map(check => check.name));
  const expected = required ? [...required].filter(name => !reported.has(name)).map(name => ({ name })) : undefined;
  const pass = new Set(["success", "neutral", "skipped"]);
  const fail = new Set(["failure", "cancelled", "timed_out", "action_required", "startup_failure", "stale", "error"]);
  const passed = checks.filter(check => pass.has(check.conclusion ?? "")).length;
  const failed = checks.filter(check => fail.has(check.conclusion ?? "")).length;
  const rate = record(record(data)?.rateLimit);
  return {
    pr,
    checks: { checks, deployments, total: checks.length, passed, failed, pending: checks.length - passed - failed,
      ...(expected ? { expected } : {}) },
    rateLimit: { cost: typeof rate?.cost === "number" ? rate.cost : null, remaining: typeof rate?.remaining === "number" ? rate.remaining : null,
      resetAt: time(rate?.resetAt) },
  };
}
export type CloudPrStatus = ReturnType<typeof projectCloudPrStatus>;

/** The reply is the pinned repository's PR for the workspace's branch, read as the cloud connection's GitHub account. */
function sameIdentity(data: unknown, request: CloudPrStatusRequest, credential: CloudPrReaderCredential): boolean {
  const viewer = record(record(data)?.viewer), repository = record(record(data)?.repository), pr = record(repository?.pullRequest);
  const id = (value: unknown) => String(record(value)?.databaseId ?? "");
  // The token's own account, from GitHub, is the cloud connection's (an ID: logins can be reused).
  return String(viewer?.databaseId ?? "") === request.githubUserId &&
    (credential.githubUserId === undefined || credential.githubUserId === request.githubUserId) &&
    String(repository?.databaseId ?? "") === request.repositoryId && pr?.number === request.prNumber &&
    id(pr.baseRepository) === request.repositoryId && id(pr.headRepository) === request.repositoryId &&
    pr.headRefName === request.branch;
}

/** One reader per process. It keeps no token: each read asks for this Mac's current credential. */
export function createCloudPrReader(deps: CloudPrReaderDeps) {
  const now = deps.now ?? Date.now;
  /** Sign-out or account switch: earlier reads are not delivered. */
  let epoch = 0;
  /** The GitHub App credential changed (rotation, reconnect, disconnect): earlier reads start once more under it. */
  let credentialEpoch = 0;
  const restart = Symbol("restart");
  /** GitHub's backoff, honored across every view until it passes. */
  let blockedUntil = 0;
  const flights = new Map<string, Promise<CloudPrStatus>>();
  const query = async (credential: CloudPrReaderCredential, request: CloudPrStatusRequest) => {
    const [owner, name] = request.repository.split("/") as [string, string];
    try {
      return await deps.githubFetch(`${(deps.githubApiUrl ?? "https://api.github.com").replace(/\/+$/, "")}/graphql`, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(15_000),
        headers: { authorization: `Bearer ${credential.accessToken}`, "content-type": "application/json", "user-agent": "zeros-desktop" },
        body: JSON.stringify({ query: QUERY, variables: { owner, name, number: request.prNumber } }),
      });
    } catch { throw failure.unavailable(); }
  };
  const backoff = (response: Response): number | null => {
    const retryAfter = Number(response.headers.get("retry-after"));
    if (Number.isFinite(retryAfter) && retryAfter > 0) return now() + Math.min(retryAfter, 3_600) * 1_000;
    if (response.headers.get("x-ratelimit-remaining") === "0") {
      const reset = Number(response.headers.get("x-ratelimit-reset")) * 1_000;
      return Number.isFinite(reset) && reset > now() ? Math.min(reset, now() + 3_600_000) : now() + 60_000;
    }
    return response.status === 429 ? now() + 60_000 : null;
  };
  const credential = async (force: boolean) => {
    let value: CloudPrReaderCredential | null;
    try { value = await deps.credential(force); } catch { throw failure.fallback(); }
    if (!value) throw failure.fallback();
    return value;
  };
  const run = async (request: CloudPrStatusRequest, started: number, restarted = false): Promise<CloudPrStatus> => {
    const credentialStarted = credentialEpoch;
    try { return await attempt(request, () => {
      if (epoch !== started) throw failure.fallback();
      if (credentialEpoch !== credentialStarted) throw restart;
    }); } catch (error) {
      if (error !== restart) throw error;
      // A rotation (often the renewal after a 401) or reconnect: read once more with the current credential. The reply
      // is still checked against the cloud connection's account.
      if (restarted) throw failure.fallback();
      return run(request, started, true);
    }
  };
  const attempt = async (request: CloudPrStatusRequest, current: () => void): Promise<CloudPrStatus> => {
    let held = await credential(false);
    current();
    let response = await query(held, request);
    current();
    if (response.status === 401) {
      // The controller reports the refused token by its hash and renews it once (Conductor's report-failure).
      await response.body?.cancel();
      held = await credential(true);
      current();
      response = await query(held, request);
      current();
    }
    if (response.status === 401) { await response.body?.cancel(); throw failure.fallback(); }
    if (response.status === 403 || response.status === 429) {
      const until = backoff(response);
      await response.body?.cancel();
      if (until === null) throw failure.fallback();
      blockedUntil = Math.max(blockedUntil, until);
      throw failure.limited();
    }
    if (!response.ok) { await response.body?.cancel(); throw failure.unavailable(); }
    const text = await response.text().catch(() => "");
    current();
    if (text.length > 1024 * 1024) throw failure.fallback();
    let body: { data?: unknown; errors?: unknown };
    try { body = JSON.parse(text); } catch { throw failure.unavailable(); }
    const errors = Array.isArray(body.errors) ? body.errors.map(record) : [];
    if (errors.some(error => error?.type === "RATE_LIMITED")) {
      // GitHub's own reset: from the reply's rateLimit, else its headers, else a minute.
      const reset = time(record(record(body.data)?.rateLimit)?.resetAt) ?? (Number(response.headers.get("x-ratelimit-reset")) * 1_000 || null);
      blockedUntil = Math.max(blockedUntil, reset !== null && reset > now() ? Math.min(reset, now() + 3_600_000) : now() + 60_000);
      throw failure.limited();
    }
    // An error on a requirement source leaves only the unreported required checks unknown; any other field is missing.
    const failedRequired = new Set<string>();
    for (const error of errors) {
      const path = Array.isArray(error?.path) ? error.path : [];
      const source = REQUIRED_SOURCES.find(prefix => prefix.every((part, index) => path[index] === part));
      if (!source) throw failure.fallback();
      failedRequired.add(source[source.length - 1]!);
    }
    if (!body.data || !sameIdentity(body.data, request, held)) throw failure.fallback();
    return projectCloudPrStatus(body.data, failedRequired);
  };
  return {
    read(value: unknown): Promise<CloudPrStatus> {
      const parsed = CloudPrStatusRequestSchema.safeParse(value);
      if (!parsed.success) return Promise.reject(failure.fallback());
      if (now() < blockedUntil) return Promise.reject(failure.limited());
      // Views asking for the same PR while a read is outstanding share it until it settles.
      const key = JSON.stringify([epoch, parsed.data]);
      const existing = flights.get(key);
      if (existing) return existing;
      const pending = run(parsed.data, epoch).finally(() => { if (flights.get(key) === pending) flights.delete(key); });
      flights.set(key, pending);
      return pending;
    },
    /** Account change or sign-out: replies to earlier reads are not delivered. */
    clear(): void { epoch++; flights.clear(); blockedUntil = 0; },
    /** The GitHub App credential changed: reads in flight start once more with the current one. */
    credentialChanged(): void { credentialEpoch++; },
  };
}
