// Cloud workspace PR status read on this Mac, straight from GitHub (Conductor's model): Electron main reads with the
// person's own GitHub App user token, the one this Mac already holds for GitHub (renewed through the control plane
// with the main-held refresh binding, never issued to a renderer session), and runs one GraphQL query per read.
// No Electron imports, so the projection, identity checks and lifecycle are unit testable.
// The token never leaves this module: the result is a positive projection of display fields, and errors carry fixed
// codes and copy, never upstream text. Anything this Mac cannot show exactly as the cloud connection would (no App
// credential here, another GitHub account, a renamed repository, a fork or another branch's PR, an incomplete reply)
// answers MAC_READ_UNAVAILABLE, and the renderer reads that one through the control plane as before.
// Which repository, branch and GitHub account a read may use is main's own evidence: the workspace document and the
// cloud connection status, read from the control plane as the signed-in session and cached for a few minutes. The
// renderer only names the workspace and PR.

import { createHash } from "node:crypto";
import { z } from "zod";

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
  /** The caller's cadence: a completed query for the same PR and lifetime answers reads within it (Conductor's gate
   * skips a repeat inside the interval). Absent for a read that must reach GitHub. */
  pace: z.number().int().min(500).max(60_000).optional(),
  /** The renderer's change markers: a new `connection` (account, connection generation) re-reads the organization's
   * connection, a new `checkout` (branch or head lifetime) re-reads the workspace. They only prompt reads. */
  hint: z.object({ connection: z.string().min(1).max(320), checkout: z.string().min(1).max(64),
    /** The workspace's own ref notices, shared by its repositories. */
    workspace: z.string().min(1).max(32).optional(),
    /** The PR's refusal/write generation: fences shared GitHub work only. */
    presentation: z.string().min(1).max(32).optional(),
    /** Advanced when the control plane refused the workspace binding (checkout changed or gone): re-read it once. */
    binding: z.string().min(1).max(32).optional(),
    /** The cloud connection generation the renderer last confirmed (Settings or status read). */
    generation: z.string().regex(/^[a-f0-9]{64}$/).optional() }).strict().optional(),
}).strict();
export type CloudPrStatusRequest = z.infer<typeof CloudPrStatusRequestSchema>;
/** What main reads: the control plane's pin for that repository and the cloud connection's GitHub account. */
type ReadTarget = { repository: string; repositoryId: string; branch: string; prNumber: number; githubUserId: string };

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
const GithubState = z.object({ repositoryId: githubId, branch: z.string().min(1).max(255).nullable() }).passthrough();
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
function pinOf(reply: unknown, request: CloudPrStatusRequest): Pin | null {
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
  return github?.branch ? { repository, repositoryId: github.repositoryId, branch: github.branch } : null;
}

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
      reviewRequests(first:100){totalCount nodes{requestedReviewer{__typename ... on User{login avatarUrl} ... on Bot{login avatarUrl} ... on Mannequin{login avatarUrl} ... on Team{name}}}}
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
function sameIdentity(data: unknown, request: ReadTarget, credential: CloudPrReaderCredential): boolean {
  const viewer = record(record(data)?.viewer), repository = record(record(data)?.repository), pr = record(repository?.pullRequest);
  const id = (value: unknown) => String(record(value)?.databaseId ?? "");
  // The token's own account, from GitHub, is the cloud connection's (an ID: logins can be reused).
  return String(viewer?.databaseId ?? "") === request.githubUserId &&
    (credential.githubUserId === undefined || credential.githubUserId === request.githubUserId) &&
    String(repository?.databaseId ?? "") === request.repositoryId && pr?.number === request.prNumber &&
    id(pr.baseRepository) === request.repositoryId && id(pr.headRepository) === request.repositoryId &&
    pr.headRefName === request.branch;
}

/** GitHub GraphQL points under which this Mac stops reading PR status until the window resets (Conductor's gate). */
export const RATE_LIMIT_FLOOR = 500;

/** One reader per process. It keeps no token: each read asks for this Mac's current credential. */
export function createCloudPrReader(deps: CloudPrReaderDeps) {
  const now = deps.now ?? Date.now;
  /** Sign-out or account switch: earlier reads are not delivered. */
  let epoch = 0;
  /** The GitHub App credential changed (rotation, reconnect, disconnect): earlier reads start once more under it. */
  let credentialEpoch = 0;
  const restart = Symbol("restart");
  const flights = new Map<string, Promise<CloudPrStatus>>();
  /** The last completed query per shared-read key, for Conductor's per-interval gate. */
  const settled = new Map<string, { at: number; status: CloudPrStatus }>();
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
  const owner = (session: NonNullable<Awaited<ReturnType<CloudPrReaderDeps["session"]>>>) =>
    JSON.stringify([session.sub, session.accountId ?? null, session.sessionId ?? null]);
  /** The pin and GitHub account this read may use, from main's own evidence, and a check that the account evidence it
   * came from is still the current one; null hands the read to the control plane. */
  const target = async (request: CloudPrStatusRequest): Promise<{ read: ReadTarget; lifetime: unknown[]; current(): Promise<boolean> } | null> => {
    const session = await deps.session();
    if (!session) return null;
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
    const bindingRefused = stale(heldDoc, "\u0000binding", request.hint?.binding);
    const heldPin = (() => { const doc = documents.get(docKey); return doc?.ok ? pinOf(doc.value, request) : null; })();
    // The renderer seeing another pin prompts a sooner re-read; the control plane's answer decides.
    const differs = !!request.expected && (!heldPin || heldPin.repositoryId !== request.expected.repositoryId || heldPin.branch !== request.expected.branch);
    const [account, doc] = await Promise.all([
      evidence(accounts, org, async (): Promise<Account> => {
        const status = ConnectionReply.safeParse(await deps.controlPlane(
          `/v1/cloud-v2/github/connection?organizationId=${request.organizationId}`));
        const app = status.success ? status.data.methods["github-app"] : undefined;
        return { generation: status.success ? status.data.generation ?? null : null,
          githubUserId: status.success && status.data.selectedMethod === "github-app" && app?.health === "connected" && app.githubUserId
            ? app.githubUserId : null };
      }, connectionChanged ? "now" : "none", [["connection", request.hint?.connection], ["confirmed", confirmed]]),
      evidence(documents, docKey, () => deps.controlPlane(`/v1/cloud-v2/workspaces/${request.workspaceId}`),
        checkoutChanged || workspaceChanged || bindingRefused || connectionChanged ? "now" : differs ? "soon" : "none",
        [[`folder:${request.folder ?? ""}`, request.hint?.checkout], ["\u0000workspace", request.hint?.workspace],
          ["\u0000binding", request.hint?.binding]]),
    ]);
    const githubUserId = account.ok ? account.value?.githubUserId : null, pin = doc.ok ? pinOf(doc.value, request) : null;
    if (!githubUserId || !pin) return null;
    // A view for another checkout never receives this one's PR: the caller's pin must be the control plane's.
    if (request.expected && (pin.repositoryId !== request.expected.repositoryId || pin.branch !== request.expected.branch)) return null;
    const resolvedPin = JSON.stringify(pin);
    return { read: { ...pin, prNumber: request.prNumber, githubUserId },
      // The connection lifetime a shared GitHub request must belong to: a read from before a switch never serves after.
      lifetime: [account.value?.generation ?? null, request.hint?.connection ?? null, request.hint?.checkout ?? null,
        request.hint?.workspace ?? null, request.hint?.presentation ?? null],
      // Current while the account evidence is the same entry and this repository's pin is unchanged (a sibling
      // repository's re-read of the same workspace document leaves it current).
      // A sibling repository's pending re-read of the document is awaited, then this repository's pin compared.
      current: async () => {
        const nowAccount = accounts.get(org);
        if (nowAccount !== account || !account.ok || account.pending) return false;
        // Compare against the latest document: after awaiting a re-read, look the entry up again, since a newer one
        // may have replaced it meanwhile.
        let latest = documents.get(docKey);
        for (let round = 0; latest?.pending && round < 4; round++) { await latest.pending; latest = documents.get(docKey); }
        return accounts.get(org) === account && !!latest?.ok && !latest.pending &&
          JSON.stringify(pinOf(latest.value, request)) === resolvedPin;
      } };
  };
  const query = async (credential: CloudPrReaderCredential, request: ReadTarget) => {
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
  const credential = async (rejected?: string) => {
    let value: CloudPrReaderCredential | null;
    try { value = await deps.credential(rejected); } catch { throw failure.fallback(); }
    if (!value) throw failure.fallback();
    return value;
  };
  const run = async (request: ReadTarget, started: number, restarted = false): Promise<CloudPrStatus> => {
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
  const attempt = async (request: ReadTarget, current: () => void): Promise<CloudPrStatus> => {
    let held = await credential();
    current();
    // A Mac credential known to be another GitHub account than the cloud connection's is not used at all.
    if (held.githubUserId !== undefined && held.githubUserId !== request.githubUserId) throw failure.fallback();
    if (now() < Math.max(blocked.get(identity(held)) ?? 0, blocked.get(request.githubUserId) ?? 0)) throw failure.limited();
    let response = await query(held, request);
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
      if (held.githubUserId !== undefined && held.githubUserId !== request.githubUserId) throw failure.fallback();
      if (now() < (blocked.get(identity(held)) ?? 0)) throw failure.limited();
      response = await query(held, request);
      current();
    }
    if (response.status === 401) { await response.body?.cancel(); throw failure.fallback(); }
    if (response.status === 403 || response.status === 429) {
      const until = backoff(response);
      await response.body?.cancel();
      // Another session's backoff is not installed for this one.
      current();
      if (until === null) throw failure.fallback();
      block(identity(held), until);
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
      block(identity(held), reset !== null && reset > now() ? Math.min(reset, now() + 3_600_000) : now() + 60_000);
      throw failure.limited();
    }
    // Conductor's gate, recorded before anything can decline the reply: with under 500 points left, no PR status
    // polls until GitHub's window resets. Charged to the verified viewer (whose quota it is) and to this credential.
    const rate = record(record(body.data)?.rateLimit), remaining = rate?.remaining, resetAt = time(rate?.resetAt);
    if (typeof remaining === "number" && remaining < RATE_LIMIT_FLOOR) {
      const until = Math.min(resetAt !== null && resetAt > now() ? resetAt : now() + 60_000, now() + 3_600_000);
      const viewer = record(record(body.data)?.viewer)?.databaseId;
      block(identity(held), until);
      if (typeof viewer === "number") block(String(viewer), until);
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
    async read(value: unknown): Promise<CloudPrStatus> {
      const parsed = CloudPrStatusRequestSchema.safeParse(value);
      if (!parsed.success) throw failure.fallback();
      const started = epoch;
      // Eligibility first: an organization this Mac does not read for goes to the control plane, backoff or not.
      const resolved = await target(parsed.data);
      // Evidence replaced while it resolved (a switch, a new pin) starts no GitHub work.
      if (epoch !== started || !resolved || !(await resolved.current())) throw failure.fallback();
      // Views asking for the same resolved checkout and account, in the same connection and checkout lifetime (a
      // switch or a push starts a new one), share one read until it settles.
      const key = JSON.stringify([started, resolved.read, resolved.lifetime]);
      // Conductor's gate: a query this PR completed within the caller's cadence answers it, so surfaces reading at
      // different moments still make one query per interval. A refusal, write or new lifetime is another key.
      const last = settled.get(key);
      if (parsed.data.pace !== undefined && last && now() - last.at < parsed.data.pace - 250 && (await resolved.current()))
        return last.status;
      let pending = flights.get(key);
      if (!pending) {
        const flight = run(resolved.read, started).then(status => {
          if (epoch === started) {
            settled.delete(key); settled.set(key, { at: now(), status });
            while (settled.size > 64) settled.delete(settled.keys().next().value!);
          }
          return status;
        }).finally(() => { if (flights.get(key) === flight) flights.delete(key); });
        flights.set(key, pending = flight);
      }
      const status = await pending;
      // Delivered only while the evidence this caller resolved is still main's current evidence.
      if (epoch !== started || !(await resolved.current())) throw failure.fallback();
      return status;
    },
    /** Account change or sign-out: replies to earlier reads are not delivered. */
    clear(): void {
      epoch++; flights.clear(); settled.clear(); accounts.clear(); documents.clear(); blocked.clear();
    },
    /** The GitHub App credential changed: reads in flight start once more with the current one. */
    credentialChanged(): void { credentialEpoch++; settled.clear(); },
  };
}
