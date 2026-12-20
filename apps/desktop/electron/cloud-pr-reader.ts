// Cloud workspace PR status and Review read on this Mac, straight from GitHub (Conductor's model): Electron main
// reads with the person's own GitHub App user token, the one this Mac already holds for GitHub (renewed through the
// control plane with the main-held refresh binding, never issued to a renderer session), and runs one GraphQL query
// per read.
// No Electron imports, so the projection, identity checks and lifecycle are unit testable.
// The token never leaves this module: the result is a positive projection of display fields, and errors carry fixed
// codes and copy, never upstream text. Anything this Mac cannot show exactly as the cloud connection would (no App
// credential here, another GitHub account, a renamed repository, a fork or another branch's PR, an incomplete reply)
// answers MAC_READ_UNAVAILABLE, and the renderer reads that one through the control plane as before.
// Which repository, branch and GitHub account a read may use is main's own evidence: the workspace document and the
// cloud connection status, read from the control plane as the signed-in session and cached for a few minutes. The
// renderer only names the workspace and PR.

import { createHash } from "node:crypto";
import { mainCloudRequestCensus } from "./cloud-request-census";
import type { CloudPrDeclineReason } from "../shared/cloud-request-census";
import { CHECK_ANNOTATIONS_PAGE, checkRunAnnotationsReason, checkRunExplained, checkRunReason } from "../shared/check-run-reason";
import { projectPrMergeState } from "../src/engine/git/pr-merge-state";
import { checkLogTail } from "../shared/check-run-log";
import { DEPLOYMENT_CONTEXT, DEPLOYMENTS_SELECTION, mergeDeploymentCards, type DeploymentCard, type GithubDeploymentNode } from "../shared/pr-deployments";
import { z } from "zod";
import type { PrCodeAnnotation, PrInlineReview, PrReviewThread } from "@zeros/protocol/github-review";

export type CloudPrReaderCredential = { accessToken: string; githubUserId?: string | undefined };
export type CloudPrReaderDeps = {
  /** This Mac's GitHub App credential for the signed-in account, renewed when due. With `rejected` (the token
   * GitHub refused), renewed only while that is still the current token; otherwise the current credential. */
  credential(rejected?: string): Promise<CloudPrReaderCredential | null>;
  /** The signed-in session's identity; main's cached authority belongs to it. */
  session(): Promise<{ sub: string; accountId?: string | undefined; sessionId?: string | undefined } | null>;
  /** A control-plane GET as the signed-in session: the JSON body, null when refused (a 4xx); throws otherwise. */
  controlPlane(path: string): Promise<unknown>;
  /** GitHub fetch (GraphQL). */
  githubFetch: typeof fetch;
  githubApiUrl?: string;
  now?(): number;
  /** How long a workspace document read from the control plane, or a PR read's GitHub query, took (census only). */
  timing?(hop: "document" | "github", ms: number): void;
};

const slug = z.string().regex(/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/)
  .refine(value => value.split("/").every(part => part !== "." && part !== ".."));
const githubId = z.string().regex(/^[1-9][0-9]{0,15}$/);
const uuid = z.string().uuid();
/** A cloud workspace's PR, by workspace, repository folder (a workspace of several) and number. `expected` is the
 * renderer's view of the pin: it only prompts main to re-read the workspace sooner, never authorizes anything. */
export const CloudPrStatusRequestSchema = z.object({
  organizationId: uuid,
  workspaceId: uuid,
  folder: z.string().regex(/^[A-Za-z0-9_.-]{1,100}$/).refine(value => value !== "." && value !== "..").optional(),
  prNumber: z.number().int().positive().max(2_147_483_647),
  expected: z.object({ repositoryId: githubId, branch: z.string().min(1).max(255) }).strict().optional(),
  /** The renderer's change markers: a new `connection` (account, connection generation) re-reads the organization's
   * connection, a new `checkout` (branch or head lifetime) re-reads the workspace. They only prompt reads. */
  hint: z.object({ connection: z.string().min(1).max(320), checkout: z.string().min(1).max(64),
    /** The workspace's own ref notices, shared by its repositories. */
    workspace: z.string().min(1).max(32).optional(),
    /** The cloud connection generation the renderer last confirmed (Settings or status read). */
    generation: z.string().regex(/^[a-f0-9]{64}$/).optional() }).strict().optional(),
  /** What the views asking together need; absent is the status (details and checks) alone. */
  parts: z.array(z.enum(["status", "commits", "timeline", "inline"])).min(1).max(4)
    .refine(parts => new Set(parts).size === parts.length).optional(),
  /** An explicit Retry of the Review diff: one GitHub could not produce for this revision is read once more. */
  retry: z.literal(true).optional(),
}).strict();
export type CloudPrPart = "status" | "commits" | "timeline" | "inline";
export type CloudPrStatusRequest = z.infer<typeof CloudPrStatusRequestSchema>;
/** A cloud workspace repository's branch, to find its PR: the status request without a PR. */
export const CloudPrDiscoverRequestSchema = CloudPrStatusRequestSchema.omit({ prNumber: true, parts: true, retry: true }).strict();
/** A check run of a cloud workspace's PR, to read its annotations or job log: the status request for one check run. */
export const CloudPrCheckAnnotationsRequestSchema = CloudPrStatusRequestSchema.omit({ parts: true, retry: true })
  .extend({ checkRunId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) }).strict();
type TargetRequest = z.infer<typeof CloudPrDiscoverRequestSchema>;
/** What main reads: the control plane's pin for that repository and the cloud connection's GitHub account. */
type ReadTarget = { repository: string; repositoryId: string; branch: string; githubUserId: string };

/** Main's own evidence for a read, cached per session: the cloud connection's selected App account and each
 * workspace repository's pin, as the control plane reports them. Expired evidence admits no new read. */
export const AUTHORITY_TTL_MS = 5 * 60_000;
/** A refusal or failure is re-asked no sooner than this; so is a pin the renderer reports as different. */
const AUTHORITY_RETRY_MS = 30_000;
const ConnectionReply = z.object({
  generation: z.string().max(128).optional(),
  selectedMethod: z.string().nullable(),
  methods: z.object({ "github-app": z.object({ health: z.string(), githubUserId: githubId.optional() }).passthrough() }).passthrough(),
}).passthrough();
const GithubState = z.object({ repositoryId: githubId, branch: z.string().min(1).max(255).nullable(),
  baseBranch: z.string().min(1).max(255).nullable().optional().catch(undefined) }).passthrough();
const WorkspaceReply = z.object({ workspace: z.object({
  id: uuid, organizationId: uuid, repository: slug, readOnly: z.boolean().optional(), teamSharing: z.unknown().optional(),
  capabilities: z.object({ githubPullRequests: z.literal(1).optional() }).passthrough(),
  github: GithubState.optional(),
  root: z.string().optional().catch(undefined),
  repositories: z.array(z.object({ repository: slug, checkoutPath: z.string(), github: GithubState.optional() }).passthrough())
    .max(10).optional().catch(undefined),
}).passthrough() }).passthrough();
type Pin = { repository: string; repositoryId: string; branch: string };
/** The pin the control plane reports for this workspace repository, or null when it admits no PR read there. */
function pinOf(reply: unknown, request: TargetRequest): Pin | null {
  const located = locate(reply, request);
  return located?.github?.branch ? { repository: located.repository, repositoryId: located.github.repositoryId, branch: located.github.branch } : null;
}
/** The base branch the control plane's PR lookup prefers for this repository (`CloudGithubApi.find`). */
function baseBranchOf(reply: unknown, request: TargetRequest): string | null {
  return locate(reply, request)?.github?.baseBranch ?? null;
}
function locate(reply: unknown, request: TargetRequest): { repository: string; github: z.infer<typeof GithubState> | undefined } | null {
  const parsed = WorkspaceReply.safeParse(reply);
  if (!parsed.success) return null;
  const workspace = parsed.data.workspace;
  // A read-only view (a teammate's workspace) is the PR route's to refuse or allow: it reads through the control plane.
  if (workspace.id !== request.workspaceId || workspace.organizationId !== request.organizationId ||
      workspace.capabilities.githubPullRequests !== 1 || workspace.readOnly === true || workspace.teamSharing !== undefined) return null;
  const several = workspace.root && workspace.repositories && workspace.repositories.length > 1 ? workspace.repositories : null;
  let repository: string, github: z.infer<typeof GithubState> | undefined;
  if (request.folder === undefined) {
    if (several) return null;
    repository = workspace.repository; github = workspace.github;
  } else {
    const index = several ? several.findIndex(entry => entry.checkoutPath === `${workspace.root}/${request.folder}`) : -1;
    if (index < 0) return null;
    repository = several![index]!.repository; github = several![index]!.github ?? (index === 0 ? workspace.github : undefined);
  }
  return { repository, github };
}

export type CloudPrReadCode = "MAC_READ_UNAVAILABLE" | "GITHUB_RATE_LIMITED" | "GITHUB_API_ERROR" | "GITHUB_DIFF_UNAVAILABLE";
/** Why GitHub cannot produce a PR's diff (406): `too_large` only when its error body says so. */
export type CloudPrDiffUnavailable = "too_large" | "diff_unavailable";
/** Which of a command's GitHub requests failed (`lookup`), and why, as closed names: the request timed out, the fetch
 * itself failed, GitHub answered a non-OK `status`, or its reply could not be read. */
export type CloudPrLookupName = "status" | "summaries" | "discover" | "revision" | "diff" | "sources" | "annotations" | "log";
export type CloudPrFailure = { cause: "timeout" | "fetch" | "status" | "unreadable"; status?: number; lookup: CloudPrLookupName };
/** Errors the renderer may see: fixed codes and fixed copy. */
export class CloudPrReadError extends Error {
  /** `reason`: why a MAC_READ_UNAVAILABLE was declined; `failure`: why a GITHUB_API_ERROR happened. Both for main's
   * census and log only; never sent to the renderer. */
  constructor(readonly code: CloudPrReadCode, message: string, readonly reason?: CloudPrDeclineReason,
    readonly failure?: CloudPrFailure, readonly unproducible?: CloudPrDiffUnavailable) { super(message); this.name = "CloudPrReadError"; }
}
const failure = {
  fallback: (reason: CloudPrDeclineReason = "inexact") =>
    new CloudPrReadError("MAC_READ_UNAVAILABLE", "This pull request is read through Zeros.", reason),
  limited: () => new CloudPrReadError("GITHUB_RATE_LIMITED", "GitHub's rate limit was reached. Pull request status will resume shortly."),
  unavailable: (why: CloudPrFailure) => new CloudPrReadError("GITHUB_API_ERROR", "GitHub could not be reached. Try again.", undefined, why),
  unproducible: (why: CloudPrDiffUnavailable) => new CloudPrReadError("GITHUB_DIFF_UNAVAILABLE", "GitHub could not be reached. Try again.",
    undefined, { cause: "status", status: 406, lookup: "diff" }, why),
};
/** A fetch or body read that threw: AbortSignal.timeout rejects with a TimeoutError. */
const thrown = (error: unknown): CloudPrFailure["cause"] => (error as { name?: unknown } | null)?.name === "TimeoutError" ? "timeout" : "fetch";

/** The control-plane reads a failed command stands for, as the renderer names them when it reads through Zeros. */
const GH_READS: Record<CloudPrPart, string> = { status: "gh.prGet,gh.prChecks", commits: "gh.prCommits", timeline: "gh.prReviews",
  inline: "gh.prInlineReview" };
export type CloudPrCommand = "cloud_pr_status" | "cloud_pr_review_diff" | "cloud_pr_discover" | "cloud_source_read"
  | "cloud_pr_check_annotations" | "cloud_pr_check_log";
/** One main.log line for a read that failed with GITHUB_API_ERROR: closed names and GitHub's status only, never a token,
 * URL or upstream text. */
export function describeCloudPrFailure(command: CloudPrCommand, args: unknown, error: unknown): string {
  const asked = (args as { parts?: unknown } | null)?.parts;
  const parts = Array.isArray(asked) ? asked.filter((part): part is CloudPrPart => typeof part === "string" && Object.hasOwn(GH_READS, part)) : [];
  const reads = command === "cloud_pr_status" ? (parts.length ? parts : ["status" as const]).map(part => GH_READS[part]).join(",")
    : command === "cloud_pr_review_diff" ? "gh.prReviewDiff" : command === "cloud_pr_discover" ? "gh.prSync"
    : command === "cloud_pr_check_annotations" ? "gh.prCheckAnnotations" : command === "cloud_pr_check_log" ? "gh.prCheckLog" : null;
  const why = error instanceof CloudPrReadError ? error.failure : undefined;
  return `github_failed command=${command}${reads ? ` reads=${reads}` : ""}` + (why
    ? ` step=${why.lookup} cause=${why.cause}${why.status !== undefined ? ` status=${why.status}` : ""}` : " cause=other");
}

const contexts = (inline: boolean) => `totalCount pageInfo{hasNextPage} nodes{__typename
  ... on CheckRun{id databaseId name status conclusion title detailsUrl startedAt completedAt isRequired(pullRequestNumber:$number) checkSuite{app{slug}}${inline
    ? " url annotations(first:100){totalCount nodes{path location{start{line} end{line}} annotationLevel title message}}" : ""}}
  ... on StatusContext{context state targetUrl description isRequired(pullRequestNumber:$number)}}`;
const COMMITS = `allCommits: commits(first:100){totalCount nodes{commit{oid message author{name email date user{login avatarUrl}}
  committer{date} statusCheckRollup{state}}}}`;
const TIMELINE = `reviews(first:100){totalCount nodes{databaseId state body url submittedAt author{__typename login avatarUrl}}}
  comments(first:100){totalCount nodes{databaseId body url createdAt updatedAt author{__typename login avatarUrl}}}`;
/** The control plane's review-thread fields, one page of up to 100 threads. */
const THREADS = `reviewThreads(first:100){pageInfo{hasNextPage} nodes{
  id path diffSide startLine line originalStartLine originalLine isResolved isOutdated viewerCanResolve viewerCanUnresolve
  comments(first:50){pageInfo{hasNextPage} nodes{id databaseId body url createdAt updatedAt lastEditedAt diffHunk
    author{login avatarUrl __typename} originalCommit{oid}}}}}`;
/** One GraphQL query for every part the views asking together need. */
function queryFor(parts: ReadonlySet<CloudPrPart>): string {
  const inline = parts.has("inline");
  return `query($owner:String!,$name:String!,$number:Int!){
  rateLimit{cost remaining resetAt}
  viewer{login databaseId${inline ? " avatarUrl" : ""}}
  repository(owner:$owner,name:$name){
    databaseId isPrivate viewerPermission squashMergeAllowed mergeCommitAllowed rebaseMergeAllowed
    pullRequest(number:$number){
      number url title body state isDraft createdAt updatedAt mergedAt mergeable mergeStateStatus reviewDecision
      mergeQueueEntry{position} autoMergeRequest{mergeMethod enabledAt} viewerCanEnableAutoMerge viewerCanDisableAutoMerge
      baseRefName headRefName headRefOid baseRefOid additions deletions changedFiles
      baseRepository{databaseId} headRepository{databaseId nameWithOwner} mergeCommit{oid} author{login avatarUrl}
      reviewRequests(first:100){totalCount nodes{requestedReviewer{__typename ... on User{login avatarUrl} ... on Bot{login avatarUrl} ... on Mannequin{login avatarUrl} ... on Team{name}}}}
      assignees(first:100){totalCount nodes{login avatarUrl}}
      labels(first:100){totalCount nodes{name color}}
      baseRef{
        branchProtectionRule{requiredStatusCheckContexts}
        rules(first:100){pageInfo{hasNextPage} nodes{type parameters{... on RequiredStatusChecksParameters{requiredStatusChecks{context}}}}}
      }
      commits(last:1){nodes{commit{statusCheckRollup{contexts(first:100){${contexts(inline)}}}}}}
      ${parts.has("status") ? `${DEPLOYMENTS_FIELD}: commits(last:1){nodes{commit{oid ${DEPLOYMENTS_SELECTION}}}}` : ""}
      ${parts.has("commits") ? COMMITS : ""}
      ${parts.has("timeline") ? TIMELINE : ""}
      ${inline ? THREADS : ""}
    }
  }
}`;
}
/** The head commit's GitHub deployments, on their own field: an error there (a token without deployment access) leaves
 * only those cards out, as on the server. */
const DEPLOYMENTS_FIELD = "headDeployments";
/** Fields a token may be refused (merge queues are their own App permission): GitHub nulls them, which reads as
 * neither waiting for review nor queued, nor auto-merging, nor deployed, as on the server. */
const OPTIONAL_FIELDS = new Set(["reviewDecision", "mergeQueueEntry", "autoMergeRequest", DEPLOYMENTS_FIELD]);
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

/** Output summaries can be 64 KiB each, so the rollup asks only for titles; a second query reads the summaries of the
 * runs whose reason shows (`checkRunExplained`), by node ID. */
const SUMMARIES_QUERY = `query($owner:String!,$name:String!,$ids:[ID!]!){
  repository(owner:$owner,name:$name){databaseId}
  nodes(ids:$ids){... on CheckRun{id summary}}
}`;
/** The rollup's check runs whose reason shows, by node ID: at most the 100 one `nodes(ids:)` query takes. */
export function explainedCheckRunIds(data: unknown): string[] {
  const pull = record(record(record(data)?.repository)?.pullRequest);
  const rollup = nodes<{ commit?: { statusCheckRollup?: { contexts?: unknown } | null } }>(pull?.commits)[0]?.commit?.statusCheckRollup;
  return nodes<Record<string, unknown>>(rollup?.contexts)
    .filter(node => node.__typename === "CheckRun" && typeof node.id === "string" && typeof node.conclusion === "string" &&
      checkRunExplained(node.conclusion.toLowerCase()))
    .map(node => node.id as string).slice(0, 100);
}

/** Project GitHub's GraphQL reply into the PR and checks shapes the PR views already use. Exported for tests.
 * `failedRequiredSources`: the base-branch requirement fields GitHub reported as errors; `summaries`: output
 * summaries by check-run node ID. */
export function projectCloudPrStatus(data: unknown, failedRequiredSources: ReadonlySet<string> = new Set(),
  summaries: ReadonlyMap<string, string> = new Map()) {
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
    ...(state === "ready" ? projectPrMergeState(raw) : {}),
  };
  type Check = { name: string; status: string; conclusion: string | null; detailsUrl: string | null; startedAt: number | null;
    completedAt: number | null; required?: boolean; rerunnable?: boolean; reason?: string; checkRunId?: number };
  const commits = nodes<{ commit?: { statusCheckRollup?: { contexts?: unknown } | null } }>(raw.commits);
  const rollup = commits[0]?.commit?.statusCheckRollup;
  const contexts = record(rollup?.contexts);
  // A head commit without a rollup has no checks yet. A rollup this reply does not hold completely is not shown as
  // complete: a 101st failing check would vanish from the totals.
  if (commits.length !== 1 || (rollup && (!contexts || record(contexts.pageInfo)?.hasNextPage !== false ||
      typeof contexts.totalCount !== "number" || nodes(contexts).length !== contexts.totalCount))) throw failure.fallback();
  const checks: Check[] = [];
  const statusDeployments: DeploymentCard[] = [];
  for (const node of nodes<Record<string, unknown>>(contexts)) {
    if (node.__typename === "CheckRun" && typeof node.name === "string") {
      const conclusion = typeof node.conclusion === "string" ? node.conclusion.toLowerCase() : null;
      const reason = checkRunReason(conclusion, { title: typeof node.title === "string" ? node.title : null,
        summary: typeof node.id === "string" ? summaries.get(node.id) ?? null : null });
      checks.push({ name: node.name, status: String(node.status ?? "").toLowerCase(), conclusion,
        detailsUrl: typeof node.detailsUrl === "string" ? node.detailsUrl : null, startedAt: time(node.startedAt),
        completedAt: time(node.completedAt), required: node.isRequired === true,
        rerunnable: (node.checkSuite as { app?: { slug?: unknown } } | null)?.app?.slug === "github-actions", ...(reason ? { reason } : {}),
        ...(Number.isSafeInteger(node.databaseId) && (node.databaseId as number) > 0 ? { checkRunId: node.databaseId as number } : {}) });
    } else if (node.__typename === "StatusContext" && typeof node.context === "string") {
      const githubStatus = String(node.state ?? "").toLowerCase(), pending = githubStatus === "pending" || githubStatus === "expected";
      const url = typeof node.targetUrl === "string" ? node.targetUrl : null;
      if (DEPLOYMENT_CONTEXT.test(node.context)) {
        statusDeployments.push({ environment: node.context, state: githubStatus, description: typeof node.description === "string" ? node.description : null, url });
        if (node.isRequired !== true) continue;
      }
      checks.push({ name: node.context, status: pending ? "in_progress" : "completed", conclusion: pending ? null : githubStatus,
        detailsUrl: url, startedAt: null, completedAt: null, required: node.isRequired === true });
    } else throw failure.fallback();
  }
  const deploymentCommit = nodes<{ commit?: { oid?: unknown; deployments?: unknown } }>(raw[DEPLOYMENTS_FIELD])[0]?.commit;
  const deployments = mergeDeploymentCards(statusDeployments, deploymentCommit && deploymentCommit.oid === raw.headRefOid
    ? nodes<GithubDeploymentNode>(deploymentCommit.deployments) : []);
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
/** The parts one read answered. `declined`: parts this Mac cannot show exactly; the renderer reads them through Zeros. */
export type CloudPrRead = { declined: CloudPrPart[]; rateLimit: CloudPrStatus["rateLimit"]; pr?: CloudPrStatus["pr"];
  checks?: CloudPrStatus["checks"]; commits?: CloudPrCommit[]; timeline?: CloudPrTimelineItem[]; inline?: PrInlineReview };
/** The parts a GraphQL error under each field leaves unknown; an error anywhere else leaves the whole reply unknown. */
const PART_FIELDS: ReadonlyArray<readonly [string, readonly CloudPrPart[]]> = [
  ["allCommits", ["commits"]], ["reviews", ["timeline"]], ["comments", ["timeline"]], ["reviewThreads", ["inline"]],
  ["commits", ["status", "inline"]],
];
/** Project each asked part on its own: one this Mac cannot show exactly is declined without withholding the others.
 * `failedRequired`: the base-branch requirement fields GitHub reported as errors; `failedParts`: parts it left unknown. */
export function projectCloudPrRead(data: unknown, parts: ReadonlySet<CloudPrPart>, failedRequired: ReadonlySet<string> = new Set(),
  failedParts: ReadonlySet<CloudPrPart> = new Set()): CloudPrRead {
  const rate = record(record(data)?.rateLimit);
  const result: CloudPrRead = { declined: [], rateLimit: { cost: typeof rate?.cost === "number" ? rate.cost : null,
    remaining: typeof rate?.remaining === "number" ? rate.remaining : null, resetAt: time(rate?.resetAt) } };
  const project = (part: CloudPrPart, apply: () => void) => {
    if (!parts.has(part)) return;
    // Any projection failure is this part's: GitHub's reply held something the control plane would show otherwise.
    try { if (failedParts.has(part)) decline(); apply(); } catch { result.declined.push(part); }
  };
  project("status", () => { const status = projectCloudPrStatus(data, failedRequired); result.pr = status.pr; result.checks = status.checks; });
  project("commits", () => { result.commits = projectCloudPrCommits(data); });
  project("timeline", () => { result.timeline = projectCloudPrTimeline(data); });
  project("inline", () => { result.inline = projectCloudPrInlineReview(data); });
  return result;
}
/** The asked parts of a read that may have answered more; null when it answered none of them. */
function partsOf(read: CloudPrRead, asked: ReadonlySet<CloudPrPart>, parts: ReadonlySet<CloudPrPart>): CloudPrRead | null {
  const declined = read.declined.filter(part => parts.has(part));
  if (declined.length === parts.size) return null;
  if (asked.size === parts.size) return read;
  return { declined, rateLimit: read.rateLimit,
    ...(parts.has("status") && read.pr && read.checks ? { pr: read.pr, checks: read.checks } : {}),
    ...(parts.has("commits") && read.commits ? { commits: read.commits } : {}),
    ...(parts.has("timeline") && read.timeline ? { timeline: read.timeline } : {}),
    ...(parts.has("inline") && read.inline ? { inline: read.inline } : {}) };
}

/** A part this Mac cannot show exactly as the control plane does: the renderer reads that one through Zeros. */
class Declined extends Error {}
const decline = (): never => { throw new Declined(); };
const pullRequestOf = (data: unknown) => record(record(record(data)?.repository)?.pullRequest);
const bounded = (value: unknown, max: number): string => typeof value === "string" && value.length <= max ? value : decline();
/** Every node of a connection this reply holds completely (the control plane pages up to 1000; the Mac reads 100). */
function complete<T>(connection: unknown): T[] {
  const list = nodes<T>(connection), total = record(connection)?.totalCount;
  return typeof total === "number" && total === list.length ? list : decline();
}
/** A user's avatar as the control plane's REST read reports it: GraphQL adds a cache key (`u`) REST omits. */
function restAvatar(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    if (url.hostname === "avatars.githubusercontent.com" && /^\/u\/[0-9]+$/.test(url.pathname)) url.searchParams.delete("u");
    return url.toString();
  } catch { return decline(); }
}
const restDate = (value: unknown): number => time(value) ?? decline();

export type CloudPrCommit = { sha: string; abbreviatedSha: string; message: string; authorName: string; authorLogin: string | null;
  authorAvatarUrl: string | null; date: number; coAuthors: never[]; additions: null; deletions: null; changedFiles: null;
  checks: "passed" | "failed" | "pending" | null };
const GITHUB_APP_BOT_EMAIL = /^[0-9]+\+[^@]+\[bot\]@users\.noreply\.github\.com$/i;
/** The PR's commits as the control plane's REST read reports them (`CloudGithubApi.commits`). */
export function projectCloudPrCommits(data: unknown): CloudPrCommit[] {
  const pr = pullRequestOf(data);
  return complete<{ commit?: unknown }>(pr?.allCommits).map(node => {
    const commit = record(node.commit) ?? decline();
    const author = record(commit.author), user = record(author?.user);
    // REST names a GitHub App bot as the commit's author; GraphQL's `user` is a User only, so it has none to show.
    if (!user && typeof author?.email === "string" && GITHUB_APP_BOT_EMAIL.test(author.email)) decline();
    const sha = typeof commit.oid === "string" && /^[a-f0-9]{40}$/.test(commit.oid) ? commit.oid : decline();
    const login = user ? bounded(user.login, 100) : null;
    const name = author && author.name !== null && author.name !== undefined ? bounded(author.name, 512) : null;
    const state = record(commit.statusCheckRollup)?.state;
    return {
      sha, abbreviatedSha: sha.slice(0, 7), message: bounded(commit.message, 100_000),
      authorName: name ?? login ?? "Deleted account", authorLogin: login, authorAvatarUrl: user ? restAvatar(user.avatarUrl) : null,
      date: restDate(author?.date ?? record(commit.committer)?.date ?? pr?.createdAt),
      coAuthors: [], additions: null, deletions: null, changedFiles: null,
      checks: state === "SUCCESS" ? "passed" : state === "FAILURE" || state === "ERROR" ? "failed"
        : state === "PENDING" || state === "EXPECTED" ? "pending" : null,
    };
  });
}

export type CloudPrTimelineItem = { kind: "review" | "comment"; id: number; author: string; authorAvatarUrl: string | null;
  state: string; body: string; url: string; createdAt: number; editedAt: number | null };
/** The REST login and avatar of a review or comment author. */
function restActor(value: unknown): { login: string; avatarUrl: string | null } {
  const actor = record(value);
  // A deleted account, a mannequin or an organization: no REST form verified to match.
  if (!actor || (actor.__typename !== "User" && actor.__typename !== "Bot")) return decline();
  const login = bounded(actor.login, 100);
  return actor.__typename === "Bot" ? { login: `${login}[bot]`, avatarUrl: typeof actor.avatarUrl === "string" ? actor.avatarUrl : null }
    : { login, avatarUrl: restAvatar(actor.avatarUrl) };
}
/** Submitted reviews and conversation comments, oldest first, as `CloudGithubApi.reviews` reports them. */
export function projectCloudPrTimeline(data: unknown): CloudPrTimelineItem[] {
  const pr = pullRequestOf(data);
  const id = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : decline();
  const url = (value: unknown) => { const v = bounded(value, 2048); try { new URL(v); return v; } catch { return decline(); } };
  const reviews = complete<Record<string, unknown>>(pr?.reviews)
    .filter(row => row.submittedAt != null && row.state !== "PENDING")
    .map(row => {
      const actor = restActor(row.author);
      return { kind: "review" as const, id: id(row.databaseId), author: actor.login, authorAvatarUrl: actor.avatarUrl,
        state: bounded(row.state, 64).toLowerCase(), body: bounded(row.body ?? "", 100_000), url: url(row.url), createdAt: restDate(row.submittedAt), editedAt: null };
    });
  const comments = complete<Record<string, unknown>>(pr?.comments).map(row => {
    const actor = restActor(row.author);
    // REST's `updated_at`, which the control plane reads, moves only on an edit.
    const createdAt = restDate(row.createdAt), updatedAt = time(row.updatedAt);
    return { kind: "comment" as const, id: id(row.databaseId), author: actor.login, authorAvatarUrl: actor.avatarUrl,
      state: "commented", body: bounded(row.body ?? "", 100_000), url: url(row.url), createdAt,
      editedAt: updatedAt !== null && updatedAt > createdAt ? updatedAt : null };
  });
  return [...reviews, ...comments].sort((a, b) => a.createdAt - b.createdAt || a.id - b.id);
}

/* The inline review as `CloudGithubReviewApi.get` reports it. The thread projection and every cap below are that
 * method's; they must change together. */
const safePath = (value: string) =>
  // eslint-disable-next-line no-control-regex -- control characters are what this rejects
  value.length > 0 && !/^[\\/]|^[A-Za-z]:|[\0-\x1f\\]/.test(value) && value.split("/").every(part => part !== "" && part !== "." && part !== "..");
function safeUrl(value: string | null | undefined): string | null {
  try {
    const url = new URL(value ?? "");
    return url.protocol === "https:" && !url.username && !url.password ? url.toString() : null;
  } catch { return null; }
}
const lineSchema = z.number().int().positive().max(2_147_483_647);
const shaSchema = z.string().regex(/^[a-f0-9]{40}$/);
const dateSchema = z.string().refine(value => Number.isFinite(Date.parse(value)));
const ThreadSchema = z.object({
  id: z.string().min(1).max(256), path: z.string().max(4096), diffSide: z.enum(["LEFT", "RIGHT"]),
  startLine: lineSchema.nullable(), line: lineSchema.nullable(), originalStartLine: lineSchema.nullable(), originalLine: lineSchema.nullable(),
  isResolved: z.boolean(), isOutdated: z.boolean(), viewerCanResolve: z.boolean(), viewerCanUnresolve: z.boolean(),
  comments: z.object({ pageInfo: z.object({ hasNextPage: z.boolean() }), nodes: z.array(z.object({
    id: z.string().min(1).max(256), databaseId: z.number().int().positive().safe().nullable(), body: z.string().max(100_000), url: z.string(),
    author: z.object({ login: z.string().max(100), avatarUrl: z.string(), __typename: z.string().max(100) }).nullable(),
    createdAt: dateSchema, updatedAt: dateSchema, lastEditedAt: dateSchema.nullable().optional(), originalCommit: z.object({ oid: shaSchema }).nullable(),
    diffHunk: z.string().max(100_000).optional(),
  })).max(50) }),
});
type Thread = z.infer<typeof ThreadSchema>;
function threadContext(thread: Thread): string | undefined {
  const patch = thread.comments.nodes[0]?.diffHunk, end = thread.originalLine;
  if (!patch || end === null) return undefined;
  const start = thread.originalStartLine ?? end, lines: string[] = [];
  let left = 0, right = 0;
  for (const value of patch.split("\n")) {
    const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(value);
    if (header) { left = Number(header[1]); right = Number(header[2]); continue; }
    if ((!left && !right) || ![" ", "+", "-"].includes(value[0]!)) continue;
    const included = thread.diffSide === "LEFT" ? value[0] !== "+" : value[0] !== "-", at = thread.diffSide === "LEFT" ? left : right;
    if (included && at >= start && at <= end) lines.push(value.slice(1).replace(/\r$/, ""));
    if (value[0] !== "+") left++;
    if (value[0] !== "-") right++;
  }
  const result = lines.join("\n");
  return lines.length === end - start + 1 && result.length <= 8000 ? result : undefined;
}
function projectThread(thread: Thread): PrReviewThread {
  let bytes = 0;
  const comments = thread.comments.nodes.map(row => ({
    id: row.id, databaseId: row.databaseId,
    author: { login: row.author?.login ?? "Deleted account", avatarUrl: safeUrl(row.author?.avatarUrl),
      kind: row.author?.__typename === "Bot" ? "bot" as const : "human" as const },
    body: row.body.slice(0, 60_000), url: safeUrl(row.url), createdAt: Date.parse(row.createdAt), updatedAt: Date.parse(row.updatedAt),
    editedAt: row.lastEditedAt ? Date.parse(row.lastEditedAt) : null, commitSha: row.originalCommit?.oid ?? null,
  })).filter(row => { bytes += Buffer.byteLength(JSON.stringify(row)); return bytes <= 256 * 1024; });
  const source = threadContext(thread);
  return { id: thread.id, path: thread.path, side: thread.diffSide, startLine: thread.startLine, line: thread.line,
    originalStartLine: thread.originalStartLine, originalLine: thread.originalLine, isResolved: thread.isResolved,
    isOutdated: thread.isOutdated, canResolve: thread.viewerCanResolve, canUnresolve: thread.viewerCanUnresolve, comments,
    commentsTruncated: thread.comments.pageInfo.hasNextPage || comments.length !== thread.comments.nodes.length,
    ...(source === undefined ? {} : { context: source }) };
}
const AnnotatedRunSchema = z.object({
  databaseId: z.number().int().positive().safe(), name: z.string().max(512),
  detailsUrl: z.string().nullable().optional(), url: z.string().nullable().optional(),
  annotations: z.object({ totalCount: z.number().int().nonnegative(), nodes: z.array(z.object({
    path: z.string().max(4096), location: z.object({ start: z.object({ line: lineSchema }), end: z.object({ line: lineSchema }) }),
    annotationLevel: z.enum(["NOTICE", "WARNING", "FAILURE"]), title: z.string().nullable(), message: z.string().max(100_000),
  })).max(100) }),
});
/** Threads, the head commit's check annotations and the replying account. */
export function projectCloudPrInlineReview(data: unknown): PrInlineReview {
  const pr = pullRequestOf(data) ?? decline();
  const headSha = shaSchema.safeParse(pr.headRefOid), baseSha = shaSchema.safeParse(pr.baseRefOid);
  if (!headSha.success || !baseSha.success) return decline();
  const reviewThreads = record(pr.reviewThreads);
  if (!reviewThreads || record(reviewThreads.pageInfo)?.hasNextPage !== false) return decline();
  const threads: PrReviewThread[] = [];
  let bytes = 0, threadsTruncated = false;
  for (const node of nodes<unknown>(reviewThreads)) {
    const parsed = ThreadSchema.safeParse(node);
    if (!parsed.success) return decline();
    if (!safePath(parsed.data.path)) continue;
    const row = projectThread(parsed.data);
    bytes += Buffer.byteLength(JSON.stringify(row));
    if (bytes > 1536 * 1024) { threadsTruncated = true; break; }
    threads.push(row);
  }
  // The control plane lists the head commit's latest check runs over REST (`check-runs?filter=latest`), newest
  // first. GitHub does not document that the PR rollup's CheckRuns are that same set, ordered by descending
  // databaseId, with annotations in the same order; on a 53-run PR (2026-12-03) all three matched exactly.
  const commits = nodes<{ commit?: { statusCheckRollup?: { contexts?: unknown } | null } }>(pr.commits);
  const rollup = commits[0]?.commit?.statusCheckRollup, contextList = record(rollup?.contexts);
  if (commits.length !== 1 || (rollup && (!contextList || record(contextList.pageInfo)?.hasNextPage !== false ||
      typeof contextList.totalCount !== "number" || nodes(contextList).length !== contextList.totalCount))) return decline();
  const runs = nodes<Record<string, unknown>>(contextList).filter(node => node.__typename === "CheckRun").map(node => {
    const parsed = AnnotatedRunSchema.safeParse(node);
    return parsed.success ? parsed.data : decline();
  }).sort((a, b) => b.databaseId - a.databaseId);
  const annotated = runs.filter(run => run.annotations.totalCount > 0);
  const annotations: PrCodeAnnotation[] = [];
  let annotationsTruncated = annotated.length > 20, annotationBytes = 0;
  for (const run of annotated.slice(0, 20)) {
    if (annotations.length >= 1000 || annotationBytes > 512 * 1024) { annotationsTruncated = true; continue; }
    // The control plane reads further pages of a run; the Mac reads one.
    if (run.annotations.totalCount > run.annotations.nodes.length) return decline();
    for (const [index, row] of run.annotations.nodes.entries()) {
      if (!safePath(row.path) || row.location.end.line < row.location.start.line) continue;
      const annotation: PrCodeAnnotation = { id: `${run.databaseId}:${index}`, path: row.path, startLine: row.location.start.line,
        endLine: row.location.end.line, level: row.annotationLevel.toLowerCase() as PrCodeAnnotation["level"],
        title: (row.title ?? "").slice(0, 1024), message: row.message.slice(0, 60_000), source: run.name,
        url: safeUrl(run.detailsUrl ?? run.url), commitSha: headSha.data };
      annotationBytes += Buffer.byteLength(JSON.stringify(annotation));
      if (annotations.length >= 1000 || annotationBytes > 512 * 1024) { annotationsTruncated = true; break; }
      annotations.push(annotation);
    }
  }
  const viewer = record(record(data)?.viewer);
  const viewerLogin = typeof viewer?.login === "string" && viewer.login.length >= 1 && viewer.login.length <= 100 ? viewer.login : decline();
  const viewerAvatar = typeof viewer?.avatarUrl === "string" && viewer.avatarUrl.length <= 2048 ? viewer.avatarUrl : decline();
  return { headSha: headSha.data, baseSha: baseSha.data, threads, threadsTruncated, annotations, annotationsTruncated,
    annotationError: null, viewer: { login: viewerLogin, avatarUrl: safeUrl(viewerAvatar) } };
}

/** One GraphQL read: its query and variables (beside the repository's owner and name), its reply size limit, and the
 * projection that checks and shapes GitHub's reply. */
type Lookup<T> = { name: CloudPrLookupName; query: string; variables: Record<string, unknown>; maxBytes: number;
  /** A REST path under the pinned repository read as a diff, in place of the GraphQL query; `project` gets its text. */
  diffPath?: string;
  /** A REST path under the pinned repository read as JSON, in place of the GraphQL query; `project` gets its body. */
  restPath?: string;
  /** A job log's REST path under the pinned repository; `project` gets the log's end (`checkLogTail`). */
  logPath?: string;
  project(data: unknown, errors: Array<Record<string, unknown> | null>, held: CloudPrReaderCredential): T };

/** The body as text, or null once it passes `maxBytes` (the rest is not read). */
async function boundedText(response: Response, maxBytes: number): Promise<string | null> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let text = "", bytes = 0;
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) return text + decoder.decode();
    bytes += chunk.value.byteLength;
    if (bytes > maxBytes) { await reader.cancel().catch(() => {}); return null; }
    text += decoder.decode(chunk.value, { stream: true });
  }
}

/** The PR's identity and revision, checked before and after its diff is read. */
const REVISION_QUERY = `query($owner:String!,$name:String!,$number:Int!){
  rateLimit{cost remaining resetAt}
  viewer{login databaseId}
  repository(owner:$owner,name:$name){
    databaseId
    pullRequest(number:$number){number headRefName headRefOid baseRefOid baseRepository{databaseId} headRepository{databaseId}}
  }
}`;
/** The control plane's limit on a GitHub reply (`github-http.ts`): a larger diff is read through Zeros, which refuses it
 * with the same message. */
const MAX_DIFF_BYTES = 2 * 1024 * 1024;
export type CloudPrReviewDiff = { headSha: string; baseSha: string; patch: string };
/** A diff GitHub cannot produce for this revision: permanent until the head or base moves. */
export type CloudPrReviewDiffUnavailable = { unavailable: CloudPrDiffUnavailable; headSha: string; baseSha: string };
/** GitHub's 406 body names an oversized diff as `{ errors: [{ resource: "PullRequest", field: "diff", code: "too_large" }] }`;
 * its REST docs list the 406 without a body. Only this much of it is read, and none of it is kept. */
const MAX_DIFF_ERROR_BYTES = 4 * 1024;
async function unproducibleDiff(response: Response): Promise<CloudPrDiffUnavailable> {
  const text = await boundedText(response, MAX_DIFF_ERROR_BYTES).catch(() => null);
  let body: unknown = null;
  try { body = text ? JSON.parse(text) : null; } catch { /* not GitHub's error envelope */ }
  const errors = record(body)?.errors;
  return Array.isArray(errors) && errors.some(error => record(error)?.code === "too_large") ? "too_large" : "diff_unavailable";
}

/** GitHub refuses a whole diff past about 20,000 lines or 300 files, while its files listing gives each file's own
 * patch, 100 per page, for at most 3,000 files. A full last page may hide more, so the listing is complete only below
 * that cap. Review parses the listing as the whole diff, within the limit its status read already allows. */
const FILES_PAGE = 100, MAX_FILES_PAGES = 30, MAX_FILES_DIFF_BYTES = 8 * 1024 * 1024;
/** Listed diffs kept per revision (head and base fix their content), bounded by count and total size. */
const MAX_LISTED_PATCHES = 16, MAX_LISTED_PATCH_CHARS = 4 * MAX_FILES_DIFF_BYTES;
const listedPath = (value: unknown): string | null =>
  typeof value === "string" && value.length > 0 && value.length <= 4096 && !/[\0\r\n]/.test(value) ? value : null;
/** One page of the listing as Git's sections, which Review splits by `diff --git`; null for a row it cannot show
 * exactly. A file without `patch` (binary, or its own diff too large) is a section without hunks. The mode lines only
 * mark a file added or deleted: the listing does not carry its mode. */
function projectCloudPrFilesPage(rows: unknown): string[] | null {
  if (!Array.isArray(rows)) return null;
  const sections: string[] = [];
  for (const row of rows.map(record)) {
    const path = listedPath(row?.filename), status = row?.status, patch = row?.patch;
    if (!row || !path || typeof status !== "string" || (patch !== undefined && patch !== null && typeof patch !== "string")) return null;
    const moved = status === "renamed" || status === "copied";
    const from = moved ? listedPath(row.previous_filename) : path;
    if (!from) return null;
    const lines = [`diff --git a/${from} b/${path}`];
    if (status === "added") lines.push("new file mode 100644");
    else if (status === "removed") lines.push("deleted file mode 100644");
    else if (moved) lines.push(`${status === "renamed" ? "rename" : "copy"} from ${from}`, `${status === "renamed" ? "rename" : "copy"} to ${path}`);
    if (typeof patch === "string" && patch.length > 0) {
      lines.push(status === "added" ? "--- /dev/null" : `--- a/${from}`, status === "removed" ? "+++ /dev/null" : `+++ b/${path}`);
      lines.push(patch.replace(/\n$/, ""));
    }
    sections.push(`${lines.join("\n")}\n`);
  }
  return sections;
}

/** A cloud create's source picker: an organization and one repository, before any workspace exists. */
export const CloudSourceRequestSchema = z.object({
  organizationId: uuid, repository: slug, kind: z.enum(["branches", "prs"]),
}).strict();
type CloudSourceRequest = z.infer<typeof CloudSourceRequestSchema>;
export type CloudSourceBranch = { name: string; isDefault: boolean };
export type CloudSourcePr = { number: number; title: string; url: string; isDraft: boolean; headBranch: string; baseBranch: string;
  headRepository: string | null };
// The Local engine's listing reads the first 100 branches by name and the 50 newest open PRs; these match it.
const BRANCHES_QUERY = `query($owner:String!,$name:String!){
  viewer{databaseId}
  repository(owner:$owner,name:$name){
    nameWithOwner defaultBranchRef{name}
    refs(refPrefix:"refs/heads/",first:100,orderBy:{field:ALPHABETICAL,direction:ASC}){nodes{name}}
  }
}`;
const OPEN_PRS_QUERY = `query($owner:String!,$name:String!){
  viewer{databaseId}
  repository(owner:$owner,name:$name){
    nameWithOwner
    pullRequests(states:[OPEN],first:50,orderBy:{field:CREATED_AT,direction:DESC}){
      nodes{number title url isDraft headRefName baseRefName headRepository{nameWithOwner}}
    }
  }
}`;
const branchName = (value: unknown): string => typeof value === "string" && value.length > 0 && value.length <= 255 ? value : decline();
function projectCloudSourceBranches(repository: Record<string, unknown>): CloudSourceBranch[] {
  const fallbackDefault = record(repository.defaultBranchRef)?.name;
  return nodes<Record<string, unknown>>(repository.refs).slice(0, 100).map(ref => {
    const name = branchName(ref?.name);
    return { name, isDefault: name === fallbackDefault };
  });
}
function projectCloudSourcePrs(repository: Record<string, unknown>): CloudSourcePr[] {
  return nodes<Record<string, unknown>>(repository.pullRequests).slice(0, 50).map(pr => {
    const number = pr?.number, url = bounded(pr?.url, 300);
    const parsed = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/([1-9][0-9]{0,9})$/.exec(url);
    if (typeof number !== "number" || !parsed || Number(parsed[1]) !== number) return decline();
    const head = record(pr.headRepository)?.nameWithOwner;
    return { number, title: bounded(pr.title, 1_000), url, isDraft: pr.isDraft === true,
      headBranch: branchName(pr.headRefName), baseBranch: branchName(pr.baseRefName),
      headRepository: typeof head === "string" && slug.safeParse(head).success ? head : null };
  });
}

const DISCOVER_QUERY = `query($owner:String!,$name:String!,$branch:String!){
  rateLimit{cost remaining resetAt}
  viewer{login databaseId}
  repository(owner:$owner,name:$name){
    databaseId
    pullRequests(headRefName:$branch,first:100,orderBy:{field:UPDATED_AT,direction:DESC},states:[OPEN,CLOSED,MERGED]){
      totalCount nodes{number url state isDraft updatedAt baseRefName headRefName baseRepository{databaseId} headRepository{databaseId}}
    }
  }
}`;
export type CloudPrFound = { number: number; url: string; state: "ready" | "draft" | "closed" | "merged" };
/** The PR `CloudGithubApi.find` selects for the branch: this repository's own, open on the base branch, else open,
 * else the most recently updated. Exported for tests. */
export function projectCloudPrDiscovery(data: unknown, target: { repository: string; repositoryId: string; branch: string;
  baseBranch: string | null }): CloudPrFound | null {
  const id = (value: unknown) => String(record(value)?.databaseId ?? "");
  const matching = complete<Record<string, unknown>>(record(record(data)?.repository)?.pullRequests).filter(pr =>
    pr.headRefName === target.branch && id(pr.headRepository) === target.repositoryId && id(pr.baseRepository) === target.repositoryId);
  const open = (pr: Record<string, unknown>) => pr.state === "OPEN";
  const tiers = [matching.filter(pr => open(pr) && pr.baseRefName === target.baseBranch), matching.filter(open), matching];
  const tier = tiers.find(candidates => candidates.length > 0);
  if (!tier) return null;
  const [selected, next] = tier;
  // GitHub orders equal update times its own way in each API: which one the control plane would pick is unknown.
  if (next && time(next.updatedAt) === time(selected!.updatedAt)) return decline();
  const number = selected!.number, url = selected!.url;
  // A GitHub PR URL for this number; `gh.prSync {url}` checks on the control plane that it names the pinned repository.
  const parsed = typeof url === "string" ? /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/([1-9][0-9]{0,9})$/.exec(url) : null;
  if (typeof number !== "number" || !parsed || Number(parsed[1]) !== number) return decline();
  const state = selected!.state === "MERGED" ? "merged" : selected!.state === "CLOSED" ? "closed" : selected!.isDraft === true ? "draft" : "ready";
  return { number, url: parsed[0], state };
}

/** The reply is the pinned repository's PR for the workspace's branch, read as the cloud connection's GitHub account. */
function sameIdentity(data: unknown, request: ReadTarget & { prNumber: number }, credential: CloudPrReaderCredential): boolean {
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
  const flights = new Map<string, Array<{ parts: ReadonlySet<CloudPrPart>; read: Promise<CloudPrRead> }>>();
  const discoveries = new Map<string, Promise<CloudPrFound | null>>();
  /** Review diffs GitHub could not produce, by GitHub account, repository, branch, PR, head and base: not read again
   * for that revision unless the person retries. */
  const unproducible = new Map<string, CloudPrDiffUnavailable>();
  /** Revisions whose whole diff GitHub refused as too large but whose files it listed: read from the listing again. */
  const listedOnly = new Set<string>();
  /** The diff assembled from the files listing, per revision: a refresh does not list every page again. */
  const listedPatches = new Map<string, string>();
  const keepListedPatch = (revision: string, patch: string): void => {
    listedPatches.delete(revision);
    if (patch.length > MAX_LISTED_PATCH_CHARS) return;
    listedPatches.set(revision, patch);
    let total = 0;
    for (const kept of listedPatches.values()) total += kept.length;
    for (const [key, kept] of listedPatches) {
      if (listedPatches.size <= MAX_LISTED_PATCHES && total <= MAX_LISTED_PATCH_CHARS) break;
      listedPatches.delete(key); total -= kept.length;
    }
  };
  /** GitHub's backoff per GitHub account: one account's exhausted quota never blocks another's reads. */
  const blocked = new Map<string, number>();
  /** The GitHub account a credential proves, or the token itself when the credential names none. */
  const identity = (credential: CloudPrReaderCredential) =>
    credential.githubUserId ?? `token:${createHash("sha256").update(credential.accessToken).digest("hex").slice(0, 16)}`;
  const block = (githubUserId: string, until: number) => {
    blocked.set(githubUserId, Math.max(blocked.get(githubUserId) ?? 0, until));
    while (blocked.size > 16) blocked.delete(blocked.keys().next().value!);
  };
  /** `covered`: the renderer change markers this evidence already reflects, kept with the evidence itself so no
   * other activity can evict them. */
  type Cached<T> = { value: T | null; at: number; ok: boolean; pending?: Promise<T | null>; covered: Map<string, string> };
  type Account = { githubUserId: string | null; generation: string | null };
  const accounts = new Map<string, Cached<Account>>(), documents = new Map<string, Cached<unknown>>();
  /** Whether this evidence reflects an older value of a marker: a marker it has not seen is adopted (a first
   * observation finds current evidence), one it saw with another value means the renderer saw a change. */
  const stale = (entry: Cached<unknown> | undefined, key: string, value: string | undefined): boolean => {
    if (value === undefined || !entry) return false;
    const seen = entry.covered.get(key);
    if (seen === undefined) { entry.covered.set(key, value); return false; }
    return seen !== value;
  };
  /** Evidence the control plane reports for this session, shared by concurrent reads, fresh for AUTHORITY_TTL_MS. A
   * refusal or failure is re-asked after AUTHORITY_RETRY_MS; meanwhile, and once evidence expires, nothing is admitted.
   * `refresh`: "soon" re-reads evidence older than AUTHORITY_RETRY_MS, "now" re-reads it unconditionally. */
  const evidence = <T>(cache: Map<string, Cached<T>>, key: string, load: () => Promise<T | null>,
    refresh: "none" | "soon" | "now" = "none", covers: ReadonlyArray<readonly [string, string | undefined]> = []): Promise<Cached<T>> => {
    const held = cache.get(key), age = held ? now() - held.at : Infinity;
    // After a change, only a request that starts now counts: an earlier one in flight answers for the old state.
    if (held?.pending && refresh !== "now") return held.pending.then(() => held);
    const fresh = held && (held.ok ? age < AUTHORITY_TTL_MS && refresh !== "now" && !(refresh === "soon" && age >= AUTHORITY_RETRY_MS)
      : age < AUTHORITY_RETRY_MS && refresh !== "now");
    if (held && fresh) return Promise.resolve(held);
    const startEpoch = epoch;
    // A load started now reflects every marker the replaced evidence reflected, and every marker this caller has seen.
    const entry: Cached<T> = { value: null, at: now(), ok: false, covered: new Map([...(held?.covered ?? []),
      ...covers.filter((cover): cover is readonly [string, string] => cover[1] !== undefined)]) };
    entry.pending = load().then(value => { entry.value = value; entry.ok = true; return value; }, () => null)
      .finally(() => { delete entry.pending; if (epoch !== startEpoch) cache.delete(key); });
    cache.set(key, entry);
    while (cache.size > 64) cache.delete(cache.keys().next().value!);
    return entry.pending.then(() => entry);
  };
  /** The organization's cloud connection: its selected App account when connected, and its generation. */
  const loadAccount = (organizationId: string) => async (): Promise<Account> => {
    mainCloudRequestCensus.route("github_connection");
    const status = ConnectionReply.safeParse(await deps.controlPlane(
      `/v1/cloud-v2/github/connection?organizationId=${organizationId}`));
    const app = status.success ? status.data.methods["github-app"] : undefined;
    return { generation: status.success ? status.data.generation ?? null : null,
      githubUserId: status.success && status.data.selectedMethod === "github-app" && app?.health === "connected" && app.githubUserId
        ? app.githubUserId : null };
  };
  const owner = (session: NonNullable<Awaited<ReturnType<CloudPrReaderDeps["session"]>>>) =>
    JSON.stringify([session.sub, session.accountId ?? null, session.sessionId ?? null]);
  /** The pin and GitHub account this read may use, from main's own evidence, and a check that the account evidence it
   * came from is still the current one; null hands the read to the control plane. */
  const target = async (request: TargetRequest): Promise<{ read: ReadTarget; baseBranch: string | null; generation: string | null;
    lifetime: unknown[]; current(withBase?: boolean): Promise<boolean> }> => {
    const session = await deps.session();
    if (!session) throw failure.fallback("no_session");
    const who = owner(session), org = JSON.stringify([who, request.organizationId]);
    const docKey = JSON.stringify([who, request.organizationId, request.workspaceId]);
    // As in Conductor, a read that starts after the person's selection is confirmed uses that selection. The account
    // evidence keeps the connection marker (this window, account, scope) and the confirmed generation it reflects: a
    // new window, a change or a newly confirmed generation re-reads the connection first.
    const confirmed = request.hint?.generation;
    const heldAccount = accounts.get(org);
    // Once per newly confirmed generation: a renderer whose confirmation is older than the server's is not re-asked.
    const generationChanged = confirmed !== undefined && heldAccount?.ok === true &&
      heldAccount.value?.generation !== confirmed && heldAccount.covered.get("confirmed") !== confirmed;
    const connectionChanged = stale(heldAccount, "connection", request.hint?.connection) || generationChanged;
    // The workspace document keeps the workspace-wide ref notice and each repository's checkout marker it reflects.
    // The workspace key cannot be a folder name (a NUL never is).
    const heldDoc = documents.get(docKey);
    const checkoutChanged = stale(heldDoc, `folder:${request.folder ?? ""}`, request.hint?.checkout);
    const workspaceChanged = stale(heldDoc, "\u0000workspace", request.hint?.workspace);
    const heldPin = (() => { const doc = documents.get(docKey); return doc?.ok ? pinOf(doc.value, request) : null; })();
    // The renderer seeing another pin prompts a sooner re-read; the control plane's answer decides.
    const differs = !!request.expected && (!heldPin || heldPin.repositoryId !== request.expected.repositoryId || heldPin.branch !== request.expected.branch);
    const [account, doc] = await Promise.all([
      evidence(accounts, org, loadAccount(request.organizationId), connectionChanged ? "now" : "none",
        [["connection", request.hint?.connection], ["confirmed", confirmed]]),
      evidence(documents, docKey, () => {
        mainCloudRequestCensus.detail("pr_reader");
        const startedAt = now();
        return deps.controlPlane(`/v1/cloud-v2/workspaces/${request.workspaceId}`)
          .finally(() => deps.timing?.("document", now() - startedAt));
      },
        checkoutChanged || workspaceChanged || connectionChanged ? "now" : differs ? "soon" : "none",
        [[`folder:${request.folder ?? ""}`, request.hint?.checkout], ["\u0000workspace", request.hint?.workspace]]),
    ]);
    const githubUserId = account.ok ? account.value?.githubUserId : null, pin = doc.ok ? pinOf(doc.value, request) : null;
    if (!githubUserId) throw failure.fallback("not_app_connection");
    if (!pin) throw failure.fallback(doc.ok ? "no_pin" : "no_document");
    // A view for another checkout never receives this one's PR: the caller's pin must be the control plane's.
    if (request.expected && (pin.repositoryId !== request.expected.repositoryId || pin.branch !== request.expected.branch)) throw failure.fallback("other_pin");
    const resolvedPin = JSON.stringify(pin);
    return { read: { ...pin, githubUserId }, baseBranch: baseBranchOf(doc.value, request), generation: account.value?.generation ?? null,
      // The connection lifetime a shared GitHub request must belong to: a read from before a switch never serves after.
      lifetime: [account.value?.generation ?? null, request.hint?.connection ?? null, request.hint?.checkout ?? null,
        request.hint?.workspace ?? null],
      // Current while the account evidence is the same entry and this repository's pin is unchanged (a sibling
      // repository's re-read of the same workspace document leaves it current).
      // A sibling repository's pending re-read of the document is awaited, then this repository's pin compared.
      // `withBase`: the base branch it resolved is still the document's too (a PR lookup prefers it).
      current: async (withBase = false) => {
        const nowAccount = accounts.get(org);
        if (nowAccount !== account || !account.ok || account.pending) return false;
        // Compare against the latest document: after awaiting a re-read, look the entry up again, since a newer one
        // may have replaced it meanwhile.
        let latest = documents.get(docKey);
        for (let round = 0; latest?.pending && round < 4; round++) { await latest.pending; latest = documents.get(docKey); }
        return accounts.get(org) === account && !!latest?.ok && !latest.pending &&
          JSON.stringify(pinOf(latest.value, request)) === resolvedPin &&
          (!withBase || baseBranchOf(latest.value, request) === baseBranchOf(doc.value, request));
      } };
  };
  const query = async (credential: CloudPrReaderCredential, request: ReadTarget, lookup: Lookup<unknown>) => {
    const [owner, name] = request.repository.split("/") as [string, string];
    const api = (deps.githubApiUrl ?? "https://api.github.com").replace(/\/+$/, "");
    try {
      // The pinned slug is validated (`slug`) and the path is fixed by the caller, so neither can leave the repository.
      if (lookup.diffPath) return await deps.githubFetch(`${api}/repos/${owner}/${name}${lookup.diffPath}`, {
        method: "GET", redirect: "error", signal: AbortSignal.timeout(30_000),
        headers: { authorization: `Bearer ${credential.accessToken}`, accept: "application/vnd.github.diff", "user-agent": "zeros-desktop" },
      });
      if (lookup.logPath) {
        const answer = await deps.githubFetch(`${api}/repos/${owner}/${name}${lookup.logPath}`, {
          method: "GET", redirect: "manual", signal: AbortSignal.timeout(15_000),
          headers: { authorization: `Bearer ${credential.accessToken}`, accept: "application/vnd.github+json", "user-agent": "zeros-desktop" },
        });
        if (![301, 302, 303, 307, 308].includes(answer.status)) return answer;
        await answer.body?.cancel();
        // GitHub redirects to the log's storage, a signed address read without the token.
        const storage = new URL(answer.headers.get("location") ?? "");
        if (storage.protocol !== "https:" || storage.username || storage.password) throw new TypeError("log storage");
        return await deps.githubFetch(storage.toString(), {
          method: "GET", redirect: "error", signal: AbortSignal.timeout(30_000), headers: { "user-agent": "zeros-desktop" },
        });
      }
      if (lookup.restPath) return await deps.githubFetch(`${api}/repos/${owner}/${name}${lookup.restPath}`, {
        method: "GET", redirect: "error", signal: AbortSignal.timeout(15_000),
        headers: { authorization: `Bearer ${credential.accessToken}`, accept: "application/vnd.github+json", "user-agent": "zeros-desktop" },
      });
      return await deps.githubFetch(`${api}/graphql`, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(15_000),
        headers: { authorization: `Bearer ${credential.accessToken}`, "content-type": "application/json", "user-agent": "zeros-desktop" },
        body: JSON.stringify({ query: lookup.query, variables: { owner, name, ...lookup.variables } }),
      });
    } catch (error) { throw failure.unavailable({ cause: thrown(error), lookup: lookup.name }); }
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
  const credential = async (rejected?: string) => {
    let value: CloudPrReaderCredential | null;
    try { value = await deps.credential(rejected); } catch { throw failure.fallback("no_credential"); }
    if (!value) throw failure.fallback("no_credential");
    return value;
  };
  const run = async <T>(request: ReadTarget, lookup: Lookup<T>, started: number, restarted = false): Promise<T> => {
    const credentialStarted = credentialEpoch;
    try { return await attempt(request, lookup, () => {
      if (epoch !== started) throw failure.fallback("changed");
      if (credentialEpoch !== credentialStarted) throw restart;
    }); } catch (error) {
      if (error !== restart) throw error;
      // A rotation (often the renewal after a 401) or reconnect: read once more with the current credential. The reply
      // is still checked against the cloud connection's account.
      if (restarted) throw failure.fallback("changed");
      return run(request, lookup, started, true);
    }
  };
  const attempt = async <T>(request: ReadTarget, lookup: Lookup<T>, current: () => void): Promise<T> => {
    let held = await credential();
    current();
    // A Mac credential known to be another GitHub account than the cloud connection's is not used at all.
    if (held.githubUserId !== undefined && held.githubUserId !== request.githubUserId) throw failure.fallback("other_account");
    if (now() < (blocked.get(identity(held)) ?? 0)) throw failure.limited();
    let response = await query(held, request, lookup);
    current();
    if (response.status === 401) {
      await response.body?.cancel();
      // Recheck after the wait: a rotation or sign-out meanwhile restarts or drops this read rather than act on it.
      current();
      // Renew only the refused token: the controller compares it under its lock, so a replacement installed
      // meanwhile is used as is and never reported (Conductor's report-failure).
      held = await credential(held.accessToken);
      current();
      // The replacement passes the same checks as the first credential.
      if (held.githubUserId !== undefined && held.githubUserId !== request.githubUserId) throw failure.fallback("other_account");
      if (now() < (blocked.get(identity(held)) ?? 0)) throw failure.limited();
      response = await query(held, request, lookup);
      current();
    }
    if (response.status === 401) { await response.body?.cancel(); throw failure.fallback("unauthorized"); }
    if (response.status === 403 || response.status === 429) {
      const until = backoff(response);
      await response.body?.cancel();
      // Another session's backoff is not installed for this one.
      current();
      if (until === null) throw failure.fallback("forbidden");
      block(identity(held), until);
      throw failure.limited();
    }
    if (response.status === 406 && lookup.diffPath) {
      const why = await unproducibleDiff(response);
      current();
      throw failure.unproducible(why);
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw failure.unavailable({ cause: "status", status: response.status, lookup: lookup.name });
    }
    if (lookup.logPath) {
      const tail = await checkLogTail(response.body).catch((error: unknown) => {
        throw failure.unavailable({ cause: thrown(error), lookup: lookup.name });
      });
      current();
      return lookup.project(tail, [], held);
    }
    // A diff is read only up to its limit, as the control plane reads it.
    let unread: CloudPrFailure["cause"] = "unreadable";
    const text = lookup.diffPath || lookup.restPath ? await boundedText(response, lookup.maxBytes).catch((error: unknown) => {
      throw failure.unavailable({ cause: thrown(error), lookup: lookup.name });
    })
      : await response.text().catch((error: unknown) => { unread = thrown(error); return ""; });
    current();
    if (text === null || text.length > lookup.maxBytes) throw failure.fallback();
    if (lookup.diffPath) return lookup.project(text, [], held);
    let body: { data?: unknown; errors?: unknown };
    try { body = JSON.parse(text); } catch { throw failure.unavailable({ cause: unread, lookup: lookup.name }); }
    if (lookup.restPath) return lookup.project(body, [], held);
    const errors = Array.isArray(body.errors) ? body.errors.map(record) : [];
    if (errors.some(error => error?.type === "RATE_LIMITED")) {
      // GitHub's own reset: from the reply's rateLimit, else its headers, else a minute.
      const reset = time(record(record(body.data)?.rateLimit)?.resetAt) ?? (Number(response.headers.get("x-ratelimit-reset")) * 1_000 || null);
      block(identity(held), reset !== null && reset > now() ? Math.min(reset, now() + 3_600_000) : now() + 60_000);
      throw failure.limited();
    }
    return lookup.project(body.data, errors, held);
  };
  /** One query for every part the views asking together need, checked against the pinned PR. `ids`: the check runs
   * whose output summaries `withSummaries` adds to their reasons. */
  const statusLookup = (request: ReadTarget, prNumber: number, parts: ReadonlySet<CloudPrPart>, generation: string | null): Lookup<{
    read: CloudPrRead; ids: string[]; withSummaries(summaries: ReadonlyMap<string, string>): void }> => ({
    name: "status", query: queryFor(parts), variables: { number: prNumber },
    // Review's parts carry discussions and diff hunks: the control plane admits up to about 2 MB of them, projected.
    maxBytes: (parts.size === 1 && parts.has("status") ? 1 : 8) * 1024 * 1024,
    project: (data, errors, held) => {
      // An error on a requirement source leaves only the unreported required checks unknown, one under a part's field
      // leaves that part unknown; any other field is missing.
      const failedRequired = new Set<string>(), failedParts = new Set<CloudPrPart>();
      for (const error of errors) {
        const path = Array.isArray(error?.path) ? error.path : [];
        const source = REQUIRED_SOURCES.find(prefix => prefix.every((part, index) => path[index] === part));
        const field = path[0] === "repository" && path[1] === "pullRequest" ? PART_FIELDS.find(([name]) => name === path[2]) : undefined;
        if (source) failedRequired.add(source[source.length - 1]!);
        else if (field) for (const part of field[1]) failedParts.add(part);
        else if (path[0] === "repository" && path[1] === "pullRequest" && OPTIONAL_FIELDS.has(String(path[2]))) continue;
        else throw failure.fallback();
      }
      if (!data || !sameIdentity(data, { ...request, prNumber }, held)) throw failure.fallback();
      const projected = projectCloudPrRead(data, parts, failedRequired, failedParts);
      const read: CloudPrRead = !projected.inline ? projected
        // A reply or resolve from the inline review applies only under the connection this read was verified under; one
        // without a known generation (an older control plane) is read through Zeros.
        : !generation ? (({ inline: _inline, ...rest }) => ({ ...rest, declined: [...projected.declined, "inline" as const] }))(projected)
        : { ...projected, inline: { ...projected.inline, connectionGeneration: generation } };
      return { read, ids: read.checks ? explainedCheckRunIds(data) : [], withSummaries: summaries => {
        try { read.checks = projectCloudPrStatus(data, failedRequired, summaries).checks; } catch { /* titles alone */ }
      } };
    },
  });
  /** Output summaries of the named check runs, read in the pinned repository; empty when GitHub reports any error. */
  const summariesLookup = (request: ReadTarget, ids: readonly string[]): Lookup<Map<string, string>> => ({
    name: "summaries", query: SUMMARIES_QUERY, variables: { ids }, maxBytes: 2 * 1024 * 1024,
    project: (data, errors) => {
      const summaries = new Map<string, string>(), asked = new Set(ids);
      if (errors.length || String(record(record(data)?.repository)?.databaseId ?? "") !== request.repositoryId) return summaries;
      const found = record(data)?.nodes;
      for (const node of Array.isArray(found) ? found.map(record) : [])
        if (typeof node?.id === "string" && asked.has(node.id) && typeof node.summary === "string") summaries.set(node.id, node.summary);
      return summaries;
    },
  });
  /** The branch's PRs, read as the cloud connection's account from the pinned repository. */
  const discoverLookup = (request: ReadTarget, baseBranch: string | null): Lookup<CloudPrFound | null> => ({
    name: "discover", query: DISCOVER_QUERY, variables: { branch: request.branch }, maxBytes: 1024 * 1024,
    project: (data, errors, held) => {
      const viewer = record(record(data)?.viewer), repository = record(record(data)?.repository);
      if (errors.length || String(viewer?.databaseId ?? "") !== request.githubUserId ||
          (held.githubUserId !== undefined && held.githubUserId !== request.githubUserId) ||
          String(repository?.databaseId ?? "") !== request.repositoryId) throw failure.fallback();
      try { return projectCloudPrDiscovery(data, { ...request, baseBranch }); }
      catch (error) { if (error instanceof Declined) throw failure.fallback(); throw error; }
    },
  });
  /** The PR's head and base, only when it is the pinned branch's PR in the pinned repository, as the cloud account sees it. */
  const revisionLookup = (request: ReadTarget, prNumber: number): Lookup<{ headSha: string; baseSha: string }> => ({
    name: "revision", query: REVISION_QUERY, variables: { number: prNumber }, maxBytes: 64 * 1024,
    project: (data, errors, held) => {
      if (errors.length || !data || !sameIdentity(data, { ...request, prNumber }, held)) throw failure.fallback();
      const pr = record(record(record(data)?.repository)?.pullRequest);
      const headSha = shaSchema.safeParse(pr?.headRefOid), baseSha = shaSchema.safeParse(pr?.baseRefOid);
      if (!headSha.success || !baseSha.success) throw failure.fallback();
      return { headSha: headSha.data, baseSha: baseSha.data };
    },
  });
  const diffLookup = (prNumber: number): Lookup<string> => ({
    name: "diff", query: "", variables: {}, diffPath: `/pulls/${prNumber}`, maxBytes: MAX_DIFF_BYTES, project: text => String(text),
  });
  /** One page of the PR's files listing, each file with its own patch (see `projectCloudPrFilesPage`). */
  const filesLookup = (prNumber: number, page: number): Lookup<string[] | null> => ({
    name: "diff", query: "", variables: {}, restPath: `/pulls/${prNumber}/files?per_page=${FILES_PAGE}&page=${page}`,
    maxBytes: MAX_FILES_DIFF_BYTES, project: projectCloudPrFilesPage,
  });
  /** The PR's diff assembled from its files listing, or null when the listing definitively cannot show every file
   * exactly: GitHub refuses it (406), a page passes the size limit, a row cannot be shown, or the 3,000-file cap may
   * hide some. Any other error (a 5xx, a timeout, a rate limit, a refused credential, a change meanwhile) keeps its own
   * meaning, so it stays retryable and is never kept as that revision's too_large. */
  const listedDiff = async (request: ReadTarget, prNumber: number, started: number): Promise<string | null> => {
    let text = "";
    for (let page = 1; page <= MAX_FILES_PAGES; page++) {
      const sections = await run(request, filesLookup(prNumber, page), started).catch((error: unknown) => {
        const definitive = error instanceof CloudPrReadError && (
          (error.code === "GITHUB_API_ERROR" && error.failure?.cause === "status" && error.failure.status === 406) ||
          // `run` declines a REST body past the lookup's byte limit as inexact.
          (error.code === "MAC_READ_UNAVAILABLE" && error.reason === "inexact"));
        if (!definitive) throw error;
        return null;
      });
      if (!sections) return null;
      text += sections.join("");
      if (text.length > MAX_FILES_DIFF_BYTES) return null;
      if (sections.length < FILES_PAGE) return text;
    }
    return null;
  };
  /** A check run's first page of annotations in the pinned repository, as one plain-text reason. */
  const annotationsLookup = (checkRunId: number): Lookup<{ reason: string | null }> => ({
    name: "annotations", query: "", variables: {}, restPath: `/check-runs/${checkRunId}/annotations?per_page=${CHECK_ANNOTATIONS_PAGE}`,
    maxBytes: 4 * 1024 * 1024,
    project: data => {
      if (!Array.isArray(data)) throw failure.fallback();
      const text = (value: unknown) => typeof value === "string" ? value : null;
      return { reason: checkRunAnnotationsReason(data.map(record).filter((row): row is Record<string, unknown> => row !== null).map(row =>
        ({ annotation_level: text(row.annotation_level), title: text(row.title), message: text(row.message) }))) ?? null };
    },
  });
  /** A GitHub Actions job's log in the pinned repository (its check run ID is the job's): its end. */
  const logLookup = (checkRunId: number): Lookup<{ log: string | null; truncated: boolean }> => ({
    name: "log", query: "", variables: {}, logPath: `/actions/jobs/${checkRunId}/logs`, maxBytes: 0,
    project: data => data as { log: string | null; truncated: boolean },
  });
  /** A cloud create's branches or open PRs, only for exactly the requested repository as the connection's account. */
  const sourcesLookup = (request: ReadTarget, kind: CloudSourceRequest["kind"]): Lookup<CloudSourceBranch[] | CloudSourcePr[]> => ({
    name: "sources", query: kind === "branches" ? BRANCHES_QUERY : OPEN_PRS_QUERY, variables: {}, maxBytes: 1024 * 1024,
    project: (data, errors, held) => {
      const viewer = record(record(data)?.viewer), repository = record(record(data)?.repository);
      if (errors.length || String(viewer?.databaseId ?? "") !== request.githubUserId ||
          (held.githubUserId !== undefined && held.githubUserId !== request.githubUserId) ||
          typeof repository?.nameWithOwner !== "string" ||
          repository.nameWithOwner.toLowerCase() !== request.repository.toLowerCase()) throw failure.fallback();
      try { return kind === "branches" ? projectCloudSourceBranches(repository) : projectCloudSourcePrs(repository); }
      catch (error) { if (error instanceof Declined) throw failure.fallback(); throw error; }
    },
  });
  return {
    /** Branches or open PRs for a cloud create's source picker, before any workspace exists: read as the organization's
     * cloud connection account, with this Mac's credential for that same account. */
    async sources(value: unknown): Promise<CloudSourceBranch[] | CloudSourcePr[]> {
      const parsed = CloudSourceRequestSchema.safeParse(value);
      if (!parsed.success) throw failure.fallback("invalid_request");
      const started = epoch;
      const session = await deps.session();
      if (!session) throw failure.fallback("no_session");
      const account = await evidence(accounts, JSON.stringify([owner(session), parsed.data.organizationId]),
        loadAccount(parsed.data.organizationId));
      const githubUserId = account.ok ? account.value?.githubUserId : null;
      if (!githubUserId) throw failure.fallback("not_app_connection");
      if (epoch !== started) throw failure.fallback("changed");
      const request: ReadTarget = { repository: parsed.data.repository, repositoryId: "", branch: "", githubUserId };
      const result = await run(request, sourcesLookup(request, parsed.data.kind), started);
      if (epoch !== started) throw failure.fallback("changed");
      return result;
    },
    async read(value: unknown): Promise<CloudPrRead> {
      const parsed = CloudPrStatusRequestSchema.safeParse(value);
      if (!parsed.success) throw failure.fallback("invalid_request");
      const started = epoch;
      // Eligibility first: an organization this Mac does not read for goes to the control plane, backoff or not.
      const resolved = await target(parsed.data);
      // Evidence replaced while it resolved (a switch, a new pin) starts no GitHub work.
      if (epoch !== started || !(await resolved.current())) throw failure.fallback("changed");
      // Views asking for the same resolved checkout and account, in the same connection and checkout lifetime (a
      // switch or a push starts a new one), share one read until it settles.
      // A read already asking for every part this caller needs answers it too.
      const parts: ReadonlySet<CloudPrPart> = new Set(parsed.data.parts ?? ["status"]);
      const key = JSON.stringify([started, resolved.read, parsed.data.prNumber, resolved.lifetime]);
      const joined = flights.get(key)?.find(flight => [...parts].every(part => flight.parts.has(part)));
      const asked = joined?.parts ?? parts;
      let pending = joined?.read;
      if (!pending) {
        const startedAt = now();
        // Views joining this flight share the summaries read too.
        const read = run(resolved.read, statusLookup(resolved.read, parsed.data.prNumber, parts, resolved.generation), started)
          .then(async reply => {
            if (!reply.ids.length) return reply.read;
            // Without the summaries a reason keeps the title alone; the checks themselves are already exact.
            const summaries = await run(resolved.read, summariesLookup(resolved.read, reply.ids), started).catch(() => null);
            if (summaries?.size) reply.withSummaries(summaries);
            return reply.read;
          });
        const flight = { parts, read };
        flights.set(key, [...flights.get(key) ?? [], flight]);
        while (flights.size > 64) flights.delete(flights.keys().next().value!);
        const settle = () => {
          deps.timing?.("github", now() - startedAt);
          const left = flights.get(key)?.filter(entry => entry !== flight);
          if (left?.length) flights.set(key, left); else if (flights.get(key)) flights.delete(key);
        };
        read.then(settle, settle);
        pending = read;
      }
      const answered = partsOf(await pending, asked, parts);
      // Delivered only while the evidence this caller resolved is still main's current evidence.
      if (epoch !== started || !(await resolved.current())) throw failure.fallback("changed");
      if (!answered) throw failure.fallback();
      return answered;
    },
    /** The PR's published diff, as the control plane's `gh.prReviewDiff` reads it: the head and base must not move
     * while the patch is read. A diff GitHub cannot produce (406) is that revision's answer, not a fallback; one too
     * large for a single reply is assembled from the PR's files listing first (`listedDiff`). */
    async diff(value: unknown): Promise<CloudPrReviewDiff | CloudPrReviewDiffUnavailable> {
      const parsed = CloudPrStatusRequestSchema.safeParse(value);
      if (!parsed.success) throw failure.fallback("invalid_request");
      const started = epoch, prNumber = parsed.data.prNumber;
      const resolved = await target(parsed.data);
      if (epoch !== started || !(await resolved.current())) throw failure.fallback("changed");
      const before = await run(resolved.read, revisionLookup(resolved.read, prNumber), started);
      const revision = JSON.stringify([resolved.read.githubUserId, resolved.read.repositoryId, resolved.read.branch, prNumber,
        before.headSha, before.baseSha]);
      if (parsed.data.retry) { unproducible.delete(revision); listedOnly.delete(revision); listedPatches.delete(revision); }
      const unavailable = async (why: CloudPrDiffUnavailable): Promise<CloudPrReviewDiffUnavailable> => {
        if (epoch !== started || !(await resolved.current())) throw failure.fallback("changed");
        unproducible.delete(revision); unproducible.set(revision, why);
        while (unproducible.size > 64) unproducible.delete(unproducible.keys().next().value!);
        return { unavailable: why, ...before };
      };
      /** A diff too large for one reply is read file by file; too_large stands only when that cannot be read either. */
      const listed = async (): Promise<string | CloudPrReviewDiffUnavailable> => {
        listedOnly.delete(revision); listedOnly.add(revision);
        while (listedOnly.size > 64) listedOnly.delete(listedOnly.values().next().value!);
        const text = await listedDiff(resolved.read, prNumber, started);
        if (text === null) return unavailable("too_large");
        fromListing = true;
        return text;
      };
      const known = unproducible.get(revision);
      if (known) return unavailable(known);
      const kept = listedPatches.get(revision);
      if (kept !== undefined) {
        if (epoch !== started || !(await resolved.current())) throw failure.fallback("changed");
        return { ...before, patch: kept };
      }
      let fromListing = false;
      const patch = await (listedOnly.has(revision) ? listed() : run(resolved.read, diffLookup(prNumber), started).catch(async (error: unknown) => {
        if (!(error instanceof CloudPrReadError) || !error.unproducible) throw error;
        // The diff is read by PR number: a head or base that moved meanwhile may be the revision GitHub refused, so the
        // refusal is that revision's only while both are unchanged; otherwise it is an ordinary GitHub error.
        const after = await run(resolved.read, revisionLookup(resolved.read, prNumber), started);
        if (after.headSha !== before.headSha || after.baseSha !== before.baseSha) throw failure.unavailable(error.failure!);
        return error.unproducible === "too_large" ? listed() : unavailable(error.unproducible);
      }));
      if (typeof patch !== "string") return patch;
      const after = await run(resolved.read, revisionLookup(resolved.read, prNumber), started);
      if (after.headSha !== before.headSha || after.baseSha !== before.baseSha) throw failure.fallback();
      if (epoch !== started || !(await resolved.current())) throw failure.fallback("changed");
      if (fromListing) keepListedPatch(revision, patch);
      return { ...before, patch };
    },
    /** A failed check run's annotations, as the control plane's `gh.prCheckAnnotations` reads them: only while the PR is
     * the pinned branch's own, read as the cloud connection's account. */
    async annotations(value: unknown): Promise<{ reason: string | null }> {
      const parsed = CloudPrCheckAnnotationsRequestSchema.safeParse(value);
      if (!parsed.success) throw failure.fallback("invalid_request");
      const started = epoch;
      const resolved = await target(parsed.data);
      if (epoch !== started || !(await resolved.current())) throw failure.fallback("changed");
      const before = await run(resolved.read, revisionLookup(resolved.read, parsed.data.prNumber), started);
      const result = await run(resolved.read, annotationsLookup(parsed.data.checkRunId), started);
      // As for a diff: the PR must still be the pinned branch's own, at the same revision, once the read is done.
      const after = await run(resolved.read, revisionLookup(resolved.read, parsed.data.prNumber), started);
      if (after.headSha !== before.headSha || after.baseSha !== before.baseSha) throw failure.fallback();
      if (epoch !== started || !(await resolved.current())) throw failure.fallback("changed");
      return result;
    },
    /** A GitHub Actions job's log, as the control plane's `gh.prCheckLog` reads it: only while the PR is the pinned
     * branch's own, read as the cloud connection's account. */
    async log(value: unknown): Promise<{ log: string | null; truncated: boolean }> {
      const parsed = CloudPrCheckAnnotationsRequestSchema.safeParse(value);
      if (!parsed.success) throw failure.fallback("invalid_request");
      const started = epoch;
      const resolved = await target(parsed.data);
      if (epoch !== started || !(await resolved.current())) throw failure.fallback("changed");
      const before = await run(resolved.read, revisionLookup(resolved.read, parsed.data.prNumber), started);
      const result = await run(resolved.read, logLookup(parsed.data.checkRunId), started);
      const after = await run(resolved.read, revisionLookup(resolved.read, parsed.data.prNumber), started);
      if (after.headSha !== before.headSha || after.baseSha !== before.baseSha) throw failure.fallback();
      if (epoch !== started || !(await resolved.current())) throw failure.fallback("changed");
      return result;
    },
    /** The PR the control plane's lookup (`gh.prSync`) would find for this repository's branch, or null for none. */
    async discover(value: unknown): Promise<CloudPrFound | null> {
      const parsed = CloudPrDiscoverRequestSchema.safeParse(value);
      if (!parsed.success) throw failure.fallback("invalid_request");
      const started = epoch;
      const resolved = await target(parsed.data);
      if (epoch !== started || !(await resolved.current())) throw failure.fallback("changed");
      const key = JSON.stringify([started, resolved.read, resolved.baseBranch, resolved.lifetime]);
      let pending = discoveries.get(key);
      if (!pending) {
        const read = run(resolved.read, discoverLookup(resolved.read, resolved.baseBranch), started);
        discoveries.set(key, pending = read);
        while (discoveries.size > 64) discoveries.delete(discoveries.keys().next().value!);
        const settle = () => { if (discoveries.get(key) === read) discoveries.delete(key); };
        read.then(settle, settle);
      }
      const found = await pending;
      if (epoch !== started || !(await resolved.current(true))) throw failure.fallback("changed");
      return found;
    },
    /** Account change or sign-out: replies to earlier reads are not delivered. */
    clear(): void {
      epoch++; flights.clear(); discoveries.clear(); accounts.clear(); documents.clear(); blocked.clear(); unproducible.clear();
      listedOnly.clear(); listedPatches.clear();
    },
    /** The GitHub App credential changed: reads in flight start once more with the current one. */
    credentialChanged(): void { credentialEpoch++; },
  };
}
