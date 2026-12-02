// Cloud workspace PR status read on this Mac, straight from GitHub (Conductor's model): Electron main holds the
// person's own GitHub App user token, issued and renewed by the control plane (POST /v1/cloud-v2/github/token), and
// runs one GraphQL query per read. No Electron imports, so the projection and token lifecycle are unit testable.
// The token never leaves this module: the result is a positive projection of display fields, and errors carry
// fixed codes and copy, never upstream text.

import { createHash } from "node:crypto";
import { z } from "zod";

type Session = { accessToken: string; sub: string; accountId?: string | undefined; sessionId?: string | undefined };
export type CloudPrReaderDeps = {
  session(): Promise<Session | null>;
  baseUrl(): string;
  /** Control-plane fetch (token issuance). */
  controlPlaneFetch: typeof fetch;
  /** GitHub fetch (GraphQL). */
  githubFetch: typeof fetch;
  githubApiUrl?: string;
  now?(): number;
};

export const CloudPrStatusRequestSchema = z.object({
  organizationId: z.string().uuid(),
  repository: z.string().regex(/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/)
    .refine(value => value.split("/").every(part => part !== "." && part !== "..")),
  prNumber: z.number().int().positive().max(2_147_483_647),
}).strict();
export type CloudPrStatusRequest = z.infer<typeof CloudPrStatusRequestSchema>;

/** Errors the renderer may see: fixed codes the existing PR views already understand, and fixed copy. */
export class CloudPrReadError extends Error {
  constructor(readonly code: "NOT_AUTHENTICATED" | "GITHUB_UNSUPPORTED" | "GITHUB_ACCESS_DENIED" | "PR_NOT_FOUND" |
    "GITHUB_RATE_LIMITED" | "GITHUB_API_ERROR", message: string) { super(message); this.name = "CloudPrReadError"; }
}
const failure = {
  auth: () => new CloudPrReadError("NOT_AUTHENTICATED", "Reconnect your GitHub account to continue."),
  unsupported: () => new CloudPrReadError("GITHUB_UNSUPPORTED", "This connection reads pull requests through Zeros."),
  denied: () => new CloudPrReadError("GITHUB_ACCESS_DENIED", "Your GitHub connection cannot read this pull request."),
  missing: () => new CloudPrReadError("PR_NOT_FOUND", "This pull request is unavailable to your GitHub connection."),
  limited: () => new CloudPrReadError("GITHUB_RATE_LIMITED", "GitHub's rate limit was reached. Pull request status will resume shortly."),
  unavailable: () => new CloudPrReadError("GITHUB_API_ERROR", "GitHub could not be reached. Try again."),
};

const TokenSchema = z.object({ accessToken: z.string().min(20).max(512), expiresAtMs: z.number().int().positive().nullable(),
  login: z.string().min(1).max(100), generation: z.string().min(1).max(256) });
type Token = { value: string; expiresAtMs: number | null; owner: string; organizationId: string };
/** Renew this long before expiry (Conductor refreshes within 60 s of expiry). */
const RENEW_BEFORE_MS = 60_000;

const QUERY = `query($owner:String!,$name:String!,$number:Int!){
  rateLimit{cost remaining resetAt}
  repository(owner:$owner,name:$name){
    isPrivate viewerPermission squashMergeAllowed mergeCommitAllowed rebaseMergeAllowed
    pullRequest(number:$number){
      number url title body state isDraft createdAt updatedAt mergedAt mergeable mergeStateStatus
      baseRefName headRefName headRefOid baseRefOid additions deletions changedFiles
      headRepository{nameWithOwner} mergeCommit{oid} author{login avatarUrl}
      reviewRequests(first:20){nodes{requestedReviewer{__typename ... on User{login avatarUrl} ... on Team{name}}}}
      assignees(first:20){nodes{login avatarUrl}}
      labels(first:20){nodes{name color}}
      commits(last:1){nodes{commit{statusCheckRollup{contexts(first:100){nodes{__typename
        ... on CheckRun{name status conclusion detailsUrl startedAt completedAt isRequired(pullRequestNumber:$number) checkSuite{app{slug}}}
        ... on StatusContext{context state targetUrl description isRequired(pullRequestNumber:$number)}
      }}}}}}
    }
  }
}`;

const time = (value: unknown): number | null => typeof value === "string" && !Number.isNaN(Date.parse(value)) ? Date.parse(value) : null;
const person = (value: unknown) => {
  const v = value as { login?: unknown; avatarUrl?: unknown } | null;
  return v && typeof v.login === "string" ? { login: v.login, avatarUrl: typeof v.avatarUrl === "string" ? v.avatarUrl : null } : null;
};

const isPerson = (value: ReturnType<typeof person>): value is { login: string; avatarUrl: string | null } => value !== null;

/** Project GitHub's GraphQL reply into the PR and checks shapes the PR views already use. Exported for tests. */
export function projectCloudPrStatus(data: unknown) {
  const repository = (data as { repository?: Record<string, unknown> | null } | null)?.repository;
  const raw = repository?.pullRequest as Record<string, unknown> | null | undefined;
  if (!repository || !raw || typeof raw.number !== "number") throw failure.missing();
  const githubState = String(raw.state);
  const state = githubState === "MERGED" ? "merged" : githubState === "CLOSED" ? "closed" : raw.isDraft === true ? "draft" : "ready";
  const permission = String(repository.viewerPermission ?? "");
  const methods = ([["squash", repository.squashMergeAllowed], ["merge", repository.mergeCommitAllowed], ["rebase", repository.rebaseMergeAllowed]] as const)
    .filter(([, allowed]) => allowed === true).map(([method]) => method);
  const nodes = <T>(value: unknown): T[] => Array.isArray((value as { nodes?: unknown } | null)?.nodes) ? (value as { nodes: T[] }).nodes : [];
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
  const contexts = nodes<{ commit?: { statusCheckRollup?: { contexts?: unknown } | null } }>(raw.commits)[0]?.commit?.statusCheckRollup?.contexts;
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
    }
  }
  const pass = new Set(["success", "neutral", "skipped"]);
  const fail = new Set(["failure", "cancelled", "timed_out", "action_required", "startup_failure", "stale", "error"]);
  const rate = (data as { rateLimit?: { cost?: unknown; remaining?: unknown; resetAt?: unknown } } | null)?.rateLimit;
  return {
    pr,
    checks: { checks, deployments, total: checks.length, passed: checks.filter(check => pass.has(check.conclusion ?? "")).length,
      failed: checks.filter(check => fail.has(check.conclusion ?? "")).length, pending: checks.filter(check => check.conclusion === null).length },
    rateLimit: { cost: typeof rate?.cost === "number" ? rate.cost : null, remaining: typeof rate?.remaining === "number" ? rate.remaining : null,
      resetAt: time(rate?.resetAt) },
  };
}
export type CloudPrStatus = ReturnType<typeof projectCloudPrStatus>;

/** One reader per process: tokens by organization and account, in memory only. */
export function createCloudPrReader(deps: CloudPrReaderDeps) {
  const now = deps.now ?? Date.now;
  const tokens = new Map<string, Token>();
  const owner = (session: Session) => JSON.stringify([session.sub, session.accountId, session.sessionId]);
  const issue = async (session: Session, organizationId: string, rejected?: string): Promise<Token> => {
    let response: Response;
    try {
      response = await deps.controlPlaneFetch(`${deps.baseUrl().replace(/\/+$/, "")}/v1/cloud-v2/github/token`, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(15_000),
        headers: { authorization: `Bearer ${session.accessToken}`, "content-type": "application/json" },
        body: JSON.stringify({ organizationId, ...(rejected ? { rejectedTokenHash: rejected } : {}) }),
      });
    } catch { throw failure.unavailable(); }
    if (response.status === 409) { await response.body?.cancel(); throw failure.unsupported(); }
    if (response.status === 401 || response.status === 403) { await response.body?.cancel(); throw failure.auth(); }
    if (!response.ok) { await response.body?.cancel(); throw failure.unavailable(); }
    const parsed = TokenSchema.safeParse(await response.json().catch(() => null));
    if (!parsed.success) throw failure.unavailable();
    return { value: parsed.data.accessToken, expiresAtMs: parsed.data.expiresAtMs, owner: owner(session), organizationId };
  };
  const token = async (session: Session, organizationId: string, rejected?: Token): Promise<Token> => {
    const key = JSON.stringify([owner(session), organizationId]), cached = tokens.get(key);
    if (!rejected && cached && (cached.expiresAtMs === null || cached.expiresAtMs - now() > RENEW_BEFORE_MS)) return cached;
    const issued = await issue(session, organizationId, rejected ? createHash("sha256").update(rejected.value).digest("hex") : undefined);
    tokens.set(key, issued);
    return issued;
  };
  const query = async (token: Token, request: CloudPrStatusRequest) => {
    const [ownerName, name] = request.repository.split("/") as [string, string];
    let response: Response;
    try {
      response = await deps.githubFetch(`${(deps.githubApiUrl ?? "https://api.github.com").replace(/\/+$/, "")}/graphql`, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(15_000),
        headers: { authorization: `Bearer ${token.value}`, "content-type": "application/json", "user-agent": "zeros-desktop" },
        body: JSON.stringify({ query: QUERY, variables: { owner: ownerName, name, number: request.prNumber } }),
      });
    } catch { throw failure.unavailable(); }
    return response;
  };
  return {
    async read(value: unknown): Promise<CloudPrStatus> {
      const request = CloudPrStatusRequestSchema.parse(value);
      const session = await deps.session();
      if (!session) throw failure.auth();
      let current = await token(session, request.organizationId);
      let response = await query(current, request);
      if (response.status === 401) {
        // Report the failed token by its hash once and retry with a replacement (Conductor's report-failure).
        await response.body?.cancel();
        current = await token(session, request.organizationId, current);
        response = await query(current, request);
      }
      if (response.status === 401) { await response.body?.cancel(); throw failure.auth(); }
      if (response.status === 403 || response.status === 429) {
        const limited = response.status === 429 || response.headers.get("x-ratelimit-remaining") === "0";
        await response.body?.cancel();
        throw limited ? failure.limited() : failure.denied();
      }
      if (!response.ok) { await response.body?.cancel(); throw failure.unavailable(); }
      const text = await response.text().catch(() => "");
      if (text.length > 1024 * 1024) throw failure.unavailable();
      let body: { data?: unknown; errors?: Array<{ type?: unknown }> };
      try { body = JSON.parse(text); } catch { throw failure.unavailable(); }
      if (body.errors?.some(error => error.type === "RATE_LIMITED")) throw failure.limited();
      if (body.errors?.some(error => error.type === "NOT_FOUND")) throw failure.missing();
      if (body.errors?.some(error => error.type === "FORBIDDEN")) throw failure.denied();
      if (!body.data) throw failure.unavailable();
      return projectCloudPrStatus(body.data);
    },
    /** Account change, sign-out or disconnect: forget every token. */
    clear(): void { tokens.clear(); },
  };
}
