import {
  CLOUD_GITHUB_PR_OPERATIONS,
  CLOUD_GITHUB_PR_WRITES,
  CloudGithubPrRequestSchema,
  CloudGithubPrResponseSchema,
  type CloudGithubPrAuthority,
} from "@zeros/protocol/cloud-github-pr";
import { sharingFor } from "./team-sharing-registry";
import {
  cloudGithubPrCatalogContext,
  cloudGithubPrCatalogKeys,
  hasCloudGithubPrCapability,
  onCloudGithubPrContextChange,
} from "./cloud-github-pr-capability";
import { getOrganizationStoreGeneration } from "../features/team/team-store";
import {
  cloudTargetForValue,
  cloudWorkspaceKey,
  parseCloudWorkspaceKey,
  type CloudWorkspaceTarget,
} from "./bridge/cloud-workspace-key";
import { cloudRepositoryLayout } from "./bridge/cloud-repository-routing";
import { forgetPrCachesForWorkspace } from "../shell/pr/pr-cache-forget";
import { workspacePrRefVersion } from "../shell/pr/pr-ref-version";
import { noteCloudPrRefusal } from "./cloud-pr-refusals";
import { forgetReviewCachesForFolders } from "../features/code-review/review-cache-forget";
import { invalidateCloudGithubPrScope } from "./cloud-github-pr-scope";

type Revision = { headSha: string; baseSha: string };
type Snapshot = {
  authority: CloudGithubPrAuthority;
  revisions: Map<number, Revision>;
  catalog: ReturnType<typeof cloudGithubPrCatalogContext>;
};
const snapshots = new Map<string, Snapshot>(),
  flights = new Map<string, Promise<unknown>>(),
  scopeEpochs = new Map<string, number>();
let epoch = 0;
// Loaded lazily to avoid an import cycle, once, so a fan-out's requests share it.
let transportModule: Promise<typeof import("./cloud-workspaces")> | undefined;
const transport = () => (transportModule ??= import("./cloud-workspaces"));
const changed = () =>
  new Error(
    "Your GitHub connection or workspace changed. Refresh before continuing.",
  );
const same = (a: CloudGithubPrAuthority, b: CloudGithubPrAuthority) =>
  JSON.stringify(a) === JSON.stringify(b);
const samePresentation = (a: CloudGithubPrAuthority, b: CloudGithubPrAuthority) =>
  a.connectionGeneration === b.connectionGeneration && a.repositoryId === b.repositoryId &&
  a.repository === b.repository && a.branch === b.branch && a.baseBranch === b.baseBranch;
const errorCodes: Record<string, string> = {
  github_connection_required: "NOT_AUTHENTICATED",
  github_authorization_required: "NOT_AUTHENTICATED",
  github_authorization_expired: "NOT_AUTHENTICATED",
  github_cloud_access_denied: "GITHUB_FORBIDDEN_SCOPE",
  github_cloud_write_denied: "GITHUB_FORBIDDEN_SCOPE",
  github_repository_unavailable: "GITHUB_FORBIDDEN_SCOPE",
  github_installation_required: "GITHUB_REPO_NOT_INSTALLED",
  github_installation_suspended: "GITHUB_INSTALLATION_SUSPENDED",
  github_sso_required: "GITHUB_SSO_REQUIRED",
  github_rate_limited: "GITHUB_RATE_LIMITED",
  github_unavailable: "GITHUB_API_ERROR",
};

export function cloudGithubPrAvailable(target: CloudWorkspaceTarget): boolean {
  return hasCloudGithubPrCapability(target);
}
/** `repository`: one repository of a workspace of several, by its key and name; its
 * authority and revisions are its own. The first repository of a workspace of one
 * keeps the workspace's key. */
export type CloudGithubPrRepository = { key: string; repository: string };
export function cloudGithubPrAuthority(
  target: CloudWorkspaceTarget,
  repository?: CloudGithubPrRepository,
): CloudGithubPrAuthority | undefined {
  const snapshot = snapshots.get(repository?.key ?? cloudWorkspaceKey(target));
  const authority = snapshot?.catalog === cloudGithubPrCatalogContext(target, repository?.key) ? snapshot?.authority : undefined;
  return authority ? { ...authority } : undefined;
}

export type CloudGithubPrRoute = { target: CloudWorkspaceTarget; repository?: CloudGithubPrRepository };
/** Only `gh.authStatus` is about the connection; every other operation is one repository's. */
const CONNECTION_OPERATIONS = new Set(["gh.authStatus"]);

/**
 * The repository a pull request request for this workspace id is for, or null
 * for an id that is not a cloud workspace. Every cloud pull request request and
 * authority read goes through here. In a workspace of several repositories:
 * - a repository's key (`<key>/<folder>`) is that repository;
 * - the workspace key with `repository` set is the repository of that name;
 * - the bare workspace key is the first repository for connection reads, and
 *   `gh.prSync` syncs every repository (see `requestCloudGithubPrFor`);
 * - anything else is refused, never served as the first repository: a pull
 *   request number on the bare key may be another repository's (the combined
 *   mark), and a folder that is not a repository names none.
 * Each repository's state is kept under its own key. A workspace of one
 * repository keeps its workspace key, as before.
 */
export function cloudGithubPrRoute(workspaceId: unknown, op: string, input: Record<string, unknown> = {}): CloudGithubPrRoute | null {
  const target = cloudTargetForValue(workspaceId);
  if (!target) return null;
  const folder = parseCloudWorkspaceKey(workspaceId)?.relativePath;
  const layout = cloudRepositoryLayout(target);
  const named = typeof input.repository === "string" ? input.repository.toLowerCase() : null;
  const root = cloudWorkspaceKey(target);
  const scope = (entry: { repository: string; folder: string }): CloudGithubPrRoute =>
    ({ target, repository: { key: `${root}/${entry.folder}`, repository: entry.repository } });
  if (folder) {
    const entry = layout?.repositories.find(row => row.folder === folder);
    if (!entry || (named !== null && named !== entry.repository.toLowerCase()))
      throw new Error("This folder is not one of the workspace's repositories.");
    return scope(entry);
  }
  if (!layout) return { target };
  if (named !== null) {
    const entry = layout.repositories.find(row => row.repository.toLowerCase() === named);
    if (!entry) throw new Error("This repository is not part of this workspace.");
    return scope(entry);
  }
  if (CONNECTION_OPERATIONS.has(op) || op === "gh.prSync") return scope(layout.repositories[0]!);
  throw new Error("Choose which of this workspace's repositories this pull request is in.");
}

/** A workspace id's pull request request, or null for a Local id. A refusal is a rejected promise. */
export function requestCloudGithubPrFor(workspaceId: unknown, op: string, input: Record<string, unknown> = {}): Promise<unknown> | null {
  let scope: CloudGithubPrRoute | null;
  try { scope = cloudGithubPrRoute(workspaceId, op, input); }
  catch (error) { return Promise.reject(error); }
  if (!scope) return null;
  const layout = cloudRepositoryLayout(scope.target);
  if (op === "gh.prSync" && layout && !parseCloudWorkspaceKey(workspaceId)?.relativePath && typeof input.repository !== "string") {
    // Syncing the workspace syncs each repository, so a pull request opened in any of them is found.
    const root = cloudWorkspaceKey(scope.target);
    return Promise.all(layout.repositories.map(entry =>
      requestCloudGithubPr(scope.target, op, input, { key: `${root}/${entry.folder}`, repository: entry.repository })))
      .then(results => results.find(result => result != null) ?? null);
  }
  return requestCloudGithubPr(scope.target, op, input, ...(scope.repository ? [scope.repository] : []));
}

/** Per PR route key: advanced by a confirmed access refusal or a successful write. A Mac read from before either is
 * never joined or delivered afterwards, in the renderer or in main (Conductor's retry issues a fresh command). */
const presentations = new Map<string, number>();
let presentationCounter = 0, presentationFloor = 0;
/** Per PR route key: advanced when the control plane reports the workspace's checkout changed or gone. Main re-reads
 * the workspace once for it, so no fresh GitHub query uses a binding Zeros already refused. */
const bindingRefusals = new Map<string, number>();
let bindingCounter = 0;
function refuseBinding(key: string): void {
  bindingRefusals.delete(key);
  bindingRefusals.set(key, ++bindingCounter);
  while (bindingRefusals.size > 256) bindingRefusals.delete(bindingRefusals.keys().next().value!);
}
function retirePresentation(key: string, refused = false): void {
  presentations.delete(key);
  presentations.set(key, ++presentationCounter);
  // Never back to an older value: an evicted route takes the floor, which only rises.
  while (presentations.size > 256) {
    const [evictedKey, evicted] = presentations.entries().next().value!;
    presentations.delete(evictedKey);
    presentationFloor = Math.max(presentationFloor, evicted);
  }
  if (refused) noteCloudPrRefusal(key);
}
const presentationOf = (target: CloudWorkspaceTarget, repositoryKey?: string) =>
  Math.max(presentationFloor, presentations.get(repositoryKey ?? cloudWorkspaceKey(target)) ?? 0);
/** The account, connection scope and catalog pin lifetime, without the refusal/write generation. */
const baseStampFor = (target: CloudWorkspaceTarget, repositoryKey?: string) => JSON.stringify([getOrganizationStoreGeneration(), epoch,
  scopeEpochs.get(target.organizationId) ?? 0, cloudGithubPrCatalogContext(target, repositoryKey)?.version ?? null]);
const stampFor = (target: CloudWorkspaceTarget, repositoryKey?: string) =>
  JSON.stringify([baseStampFor(target, repositoryKey), presentationOf(target, repositoryKey)]);
/** The stamp without the refusal/write generation: what a declined read and an automatic retry are keyed by. */
export function cloudPrBaseStamp(workspaceId: string, prNumber: number): string | null {
  let scope: CloudGithubPrRoute | null;
  try { scope = cloudGithubPrRoute(workspaceId, "gh.prGet", { prNumber }); } catch { return null; }
  return scope ? baseStampFor(scope.target, scope.repository?.key) : null;
}
/** The cloud connection generation this renderer last confirmed, per organization (any Settings or status read). */
const connectionGenerations = new Map<string, string>();
export function noteCloudGithubConnectionGeneration(organizationId: string, generation: string): void {
  // Kept for every organization this account confirmed (bounded by its memberships, cleared with the account):
  // losing one would let main reuse a selection this window saw change.
  connectionGenerations.set(organizationId, generation);
}
/** The two change markers main keys its evidence by: the account and confirmed connection generation (per
 * organization), and the checkout's lifetime (per workspace repository: its catalog version, which a new branch or
 * head advances, and its acknowledged ref version, which a worker's ref notice advances first). */
/** This renderer's own lifetime: a reopened window is a new one, so main re-checks the connection on its first read
 * rather than reuse a selection the previous window may have seen change (Conductor's fresh command per window). */
const rendererInstance = typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : String(Math.random());
/** The ref version a PR surface and its native read share: a worker's ref notice names the workspace, so a
 * repository of several takes the workspace's version along with its own. */
export function cloudPrRefVersion(workspaceId: string): number {
  let scope: CloudGithubPrRoute | null = null;
  try { scope = cloudGithubPrRoute(workspaceId, "gh.prGet", {}); } catch { /* not routable as a PR scope */ }
  const own = workspacePrRefVersion(workspaceId);
  return scope ? Math.max(own, workspacePrRefVersion(cloudWorkspaceKey(scope.target)),
    scope.repository ? workspacePrRefVersion(scope.repository.key) : 0) : own;
}
export function cloudPrChangeMarkers(workspaceId: string, prNumber: number):
  { connection: string; checkout: string; workspace: string; presentation: string; binding: string; generation?: string } | null {
  let scope: CloudGithubPrRoute | null;
  try { scope = cloudGithubPrRoute(workspaceId, "gh.prGet", { prNumber }); } catch { return null; }
  if (!scope) return null;
  const version = cloudGithubPrCatalogContext(scope.target, scope.repository?.key)?.version;
  const organizationId = scope.target.organizationId, generation = connectionGenerations.get(organizationId);
  const root = cloudWorkspaceKey(scope.target);
  const own = Math.max(workspacePrRefVersion(workspaceId), scope.repository ? workspacePrRefVersion(scope.repository.key) : 0);
  return version === undefined ? null : {
    connection: JSON.stringify([rendererInstance, getOrganizationStoreGeneration(), epoch, scopeEpochs.get(organizationId) ?? 0,
      generation ?? null]),
    // This repository's own lifetime (its catalog version and its own ref notices).
    checkout: `${version}:${own}`,
    // Fences main's shared GitHub work only (no evidence re-read): a read from before a refusal or write is not joined.
    presentation: String(presentationOf(scope.target, scope.repository?.key)),
    // A refused workspace binding (checkout changed or workspace gone): main re-reads the workspace once.
    binding: String(bindingRefusals.get(scope.repository?.key ?? root) ?? 0),
    // The workspace's ref notices, shared by its repositories: one document re-read covers them all.
    workspace: String(workspacePrRefVersion(root)),
    ...(generation ? { generation } : {}) };
}
/** The account, connection generation and exact catalog lifetime (repository and branch pin) a Mac read of this PR
 * starts in; null for a PR that is not a cloud workspace's. A reply or refusal under another one is not used. */
export function cloudPrDisplayStamp(workspaceId: string, prNumber: number): string | null {
  let scope: CloudGithubPrRoute | null;
  try { scope = cloudGithubPrRoute(workspaceId, "gh.prGet", { prNumber }); } catch { return null; }
  return scope ? stampFor(scope.target, scope.repository?.key) : null;
}
const sha = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{40}$/.test(value);
/** The revision the clicked view shows: its PR's head and base, or the head and base an action names (Re-run, a
 * line comment on a diff). Every supplied head must agree, as must every supplied base. */
function clickedRevision(revision: unknown, params: Record<string, unknown>): Partial<Revision> | "conflict" | null {
  const view = revision && typeof revision === "object" ? revision as { headSha?: unknown; baseSha?: unknown } : {};
  const heads = [view.headSha, params.headSha, params.commitSha].filter(value => value !== undefined);
  const bases = [view.baseSha, params.baseSha].filter(value => value !== undefined);
  if (!heads.length || !heads.every(sha) || !bases.every(sha)) return null;
  if (new Set(heads).size > 1 || new Set(bases).size > 1) return "conflict";
  return { headSha: heads[0] as string, ...(bases.length ? { baseSha: bases[0] as string } : {}) };
}

/** Listeners told when a PR write was sent, so a Mac read from before it is not reused. */
const writeListeners = new Set<() => void>();
export function onCloudGithubPrWrite(listener: () => void): () => void {
  writeListeners.add(listener);
  return () => writeListeners.delete(listener);
}

/** The last confirmed authority for a workspace id, resolved the same way as its requests. */
export function cloudGithubPrAuthorityFor(workspaceId: unknown, op = "gh.repoAccess"): CloudGithubPrAuthority | undefined {
  let scope: CloudGithubPrRoute | null;
  try { scope = cloudGithubPrRoute(workspaceId, op); } catch { return undefined; }
  return scope ? cloudGithubPrAuthority(scope.target, scope.repository) : undefined;
}
/** `exact`: only this key, not the repositories of a workspace of several under it. */
function forgetPresentation(key: string, exact = false): void {
  forgetPrCachesForWorkspace(key);
  forgetReviewCachesForFolders(
    (folder) => folder === key || (!exact && folder.startsWith(`${key}/`)),
  );
  invalidateCloudGithubPrScope(key);
}
onCloudGithubPrContextChange((key, retainPresentation) => {
  // A new HEAD invalidates request authority, not the same branch's last confirmed presentation.
  if (retainPresentation) return;
  // Each repository of a workspace of several has its own context and change;
  // the workspace's own change reaches them only when the workspace is gone.
  const repositories = [...cloudGithubPrCatalogKeys()].some(each => each.startsWith(`${key}/`));
  for (const each of [...snapshots.keys()])
    if (each === key || (!repositories && each.startsWith(`${key}/`))) { snapshots.delete(each); if (each !== key) forgetPresentation(each); }
  forgetPresentation(key, repositories);
});
export function clearCloudGithubPr(organizationId?: string): void {
  if (organizationId)
    scopeEpochs.set(organizationId, (scopeEpochs.get(organizationId) ?? 0) + 1);
  else {
    epoch++;
    scopeEpochs.clear();
    connectionGenerations.clear();
  }
  for (const key of new Set([...snapshots.keys(), ...cloudGithubPrCatalogKeys()])) {
    if (!organizationId || key.startsWith(`cloud://${organizationId}/`)) {
      snapshots.delete(key);
      forgetPresentation(key);
    }
  }
  // Clearing deduplication permits new reads; epochs still fence old replies.
  for (const key of flights.keys())
    if (!organizationId || key.includes(organizationId)) flights.delete(key);
  if (scopeEpochs.size > 128) {
    epoch++;
    scopeEpochs.clear();
    invalidateCloudGithubPrScope();
  } else invalidateCloudGithubPrScope(organizationId);
}

/** Published PR reads bypass the VM. An explicit merge can wake a stopped workspace. */
export function requestCloudGithubPr(
  target: CloudWorkspaceTarget,
  op: string,
  input: Record<string, unknown>,
  repository?: CloudGithubPrRepository,
  /** `prepared`: a write whose preconditions were just checked against a fresh server read.
   * `fresh`: a read that must start now rather than join one already in flight. */
  mode: "prepared" | "fresh" | null = null,
): Promise<unknown> {
  if (!CLOUD_GITHUB_PR_OPERATIONS.has(op) || !cloudGithubPrAvailable(target))
    return Promise.reject(
      new Error(
        "Pull requests are not available for this cloud workspace. Update its cloud runtime and try again.",
      ),
    );
  const key = repository?.key ?? cloudWorkspaceKey(target),
    account = getOrganizationStoreGeneration(),
    startEpoch = epoch,
    scopeEpoch = scopeEpochs.get(target.organizationId) ?? 0;
  const context = cloudGithubPrCatalogContext(target, repository?.key);
  const current = () =>
    account === getOrganizationStoreGeneration() &&
    epoch === startEpoch &&
    scopeEpoch === (scopeEpochs.get(target.organizationId) ?? 0) &&
    context === cloudGithubPrCatalogContext(target, repository?.key);
  const captured = snapshots.get(key),
    write = CLOUD_GITHUB_PR_WRITES.has(op);
  // `revision`: the head and base the clicked view shows (writes only); it is never sent as is.
  const { workspaceId: _workspaceId, repository: _repository, revision: viewRevision, ...params } = input;
  // A caller's remote is only a Local hint; cloud uses the server-pinned repository.
  if (op === "gh.prList") {
    delete params.owner;
    delete params.repo;
    delete params.originUrl;
  }
  if (write) {
    // A write carrying the revision its view shows (every PR surface sends one; this Mac may have read it from GitHub
    // itself) applies to exactly that revision, after a fresh server read confirms it is still current. Neither
    // another view's revision nor a cached server revision substitutes for it.
    if (mode !== "prepared" && typeof params.prNumber === "number") {
      const clicked = clickedRevision(viewRevision, params);
      if (clicked === "conflict") return Promise.reject(prChanged());
      if (clicked) {
        const { revision: _revision, commitSha: _commitSha, headSha: _headSha, baseSha: _baseSha, ...rest } = input;
        return prepareFromView(target, op, rest, repository, params.prNumber, clicked);
      }
    }
    if (!captured || captured.catalog !== context)
      return Promise.reject(
        new Error("Refresh GitHub status before applying this action."),
      );
    if (typeof params.prNumber === "number") {
      const revision = captured.revisions.get(params.prNumber);
      if (!revision)
        return Promise.reject(
          new Error("Refresh this pull request before applying this action."),
        );
      params.headSha ??= params.commitSha ?? revision.headSha;
      params.baseSha ??= revision.baseSha;
      delete params.commitSha;
    }
    if (op === "gh.prComment") params.kind ??= "conversation";
  }
  const parsed = CloudGithubPrRequestSchema.safeParse({
    op,
    params,
    ...(write ? { expected: captured!.authority } : {}),
  });
  if (!parsed.success)
    return Promise.reject(
      new Error(
        "This cloud pull request action is not supported. Refresh and try again.",
      ),
    );
  const flightKey = JSON.stringify([
    account,
    startEpoch,
    scopeEpoch,
    key,
    context,
    parsed.data,
  ]);
  const existing = !write && mode !== "fresh" && flights.get(flightKey);
  if (existing) return existing;
  if (flights.size >= 256)
    return Promise.reject(new Error("GitHub is busy. Try again shortly."));
  const pending = transport()
    .then(async ({ cloudAccountRequest }) => {
      if (!current()) throw changed();
      if (op === "gh.prMerge") {
        const { cloudWorkspaceDocument } = await import("../state/cloud-workspace-catalog");
        const doc = cloudWorkspaceDocument(target);
        if (doc?.status === "stopped" || doc?.status === "waking") {
          const { canOpenCloudWorkspace, wakeCloudWorkspace } = await import("../state/cloud-workspace-wake");
          if (!current()) throw changed();
          if (!canOpenCloudWorkspace(target)) throw new Error("This cloud workspace cannot be started for merge.");
          await wakeCloudWorkspace(target, doc, undefined, "interaction");
        }
        if (!current()) throw changed();
      }
      return cloudAccountRequest(
        `/v1/cloud-v2/workspaces/${target.workspaceId}/github`,
        CloudGithubPrResponseSchema,
        { body: repository ? { ...parsed.data, repository: repository.repository } : parsed.data, idempotencyKey: crypto.randomUUID() },
        {
          ...sharingFor(target.workspaceId),
          githubPullRequest: true,
          ...(write ? { mutationReceipt: true } : {}),
        },
      );
    })
    .then(async (response) => {
      if (write) { retirePresentation(key); for (const listener of writeListeners) listener(); }
      if (write && (!current() || response.authorityCurrent === false)) {
        // Preserve the successful receipt without publishing its snapshot into a different GitHub authority.
        if (current()) {
          snapshots.delete(key);
          forgetPresentation(key);
        }
        return response.result;
      }
      if (!current() || response.authorityCurrent === false) throw changed();
      const live = snapshots.get(key);
      if (
        live &&
        live !== captured &&
        !same(live.authority, response.authority)
      )
        throw changed();
      if (write && !same(captured!.authority, response.authority))
        throw changed();
      const matching = live && live.catalog === context && same(live.authority, response.authority);
      const snapshot: Snapshot = matching
        ? live
        : { authority: response.authority, revisions: new Map(), catalog: context };
      if (live && !samePresentation(live.authority, response.authority)) forgetPresentation(key);
      const result = response.result;
      if (
        result &&
        typeof result === "object" &&
        "headSha" in result &&
        "baseSha" in result &&
        typeof result.headSha === "string" &&
        typeof result.baseSha === "string" &&
        /^[a-f0-9]{40}$/.test(result.headSha) &&
        /^[a-f0-9]{40}$/.test(result.baseSha)
      ) {
        const number = "number" in result ? result.number : params.prNumber;
        if (typeof number === "number") {
          snapshot.revisions.set(number, {
            headSha: result.headSha,
            baseSha: result.baseSha,
          });
          if (snapshot.revisions.size > 16)
            snapshot.revisions.delete(snapshot.revisions.keys().next().value!);
        }
      }
      snapshots.delete(key);
      snapshots.set(key, snapshot);
      while (snapshots.size > 128)
        snapshots.delete(snapshots.keys().next().value!);
      // Load catalog refresh lazily to avoid an import cycle; unchanged PR reads need no catalog I/O.
      if (write || op === "gh.prSync")
        await import("../state/cloud-workspace-catalog")
          .then(({ refreshCloudWorkspace, cloudWorkspaceDocument }) =>
            write || prSyncChangesDocument(documentPullRequest(cloudWorkspaceDocument(target), repository), result) ? refreshCloudWorkspace(target) : undefined)
          .catch(() => {});
      if (!current() && !write) throw changed();
      return result;
    })
    .catch((error) => {
      // The checkout behind this PR changed: main re-reads the workspace before its next GitHub query.
      if (current() && error && typeof error === "object" && "code" in error && error.code === "github_pr_identity_changed")
        refuseBinding(key);
      if (
        current() &&
        error &&
        typeof error === "object" &&
        "code" in error &&
        [
          "github_authorization_changed",
          "github_authorization_expired",
          "github_connection_required",
          "github_repository_unavailable",
          "github_cloud_access_denied",
          "github_sso_required",
          "github_installation_required",
          "github_installation_suspended",
          "not_found",
        ].includes(String(error.code))
      ) {
        snapshots.delete(key);
        if (["github_authorization_changed", "not_found", "github_repository_unavailable"].includes(String(error.code))) refuseBinding(key);
        retirePresentation(key, true);
        forgetPresentation(key);
      }
      if (
        error instanceof Error &&
        "code" in error &&
        typeof error.code === "string" &&
        Object.hasOwn(errorCodes, error.code)
      ) {
        const code = errorCodes[error.code]!;
        if (
          op === "gh.repoAccess" &&
          !["GITHUB_API_ERROR", "GITHUB_RATE_LIMITED"].includes(code)
        )
          return {
            state: "blocked",
            connected: code !== "NOT_AUTHENTICATED",
            code,
            message: error.message,
            remediation:
              "Check your cloud GitHub connection in Settings → Integrations.",
          };
        throw Object.assign(new Error(error.message), { code });
      }
      throw error;
    })
    .finally(() => {
      if (flights.get(flightKey) === pending) flights.delete(flightKey);
    });
  if (!write && mode !== "fresh") flights.set(flightKey, pending);
  return pending;
}

const prChanged = () => Object.assign(new Error("The pull request changed. Refresh before applying this action."), { code: "PR_CHANGED" });
function prepareFromView(target: CloudWorkspaceTarget, op: string, input: Record<string, unknown>,
  repository: CloudGithubPrRepository | undefined, prNumber: number, clicked: Partial<Revision>): Promise<unknown> {
  return requestCloudGithubPr(target, "gh.prGet", { prNumber }, repository, "fresh").then(value => {
    const pr = value as { headSha?: unknown; baseSha?: unknown } | null;
    // A mismatch needs the view to show the new revision first.
    if (pr?.headSha !== clicked.headSha || (clicked.baseSha !== undefined && pr?.baseSha !== clicked.baseSha)) throw prChanged();
    return requestCloudGithubPr(target, op, { ...input, headSha: clicked.headSha, baseSha: clicked.baseSha ?? pr?.baseSha }, repository, "prepared");
  });
}

/** Treat an unknown catalog or result as needing revalidation. */
function prSyncChangesDocument(github: { prNumber: number | null; prState: string | null; prUrl: string | null } | undefined, result: unknown): boolean {
  if (!github) return true;
  if (result === null || result === undefined) return github.prNumber !== null;
  if (typeof result !== "object") return true;
  const pr = result as { number?: unknown; url?: unknown; state?: unknown };
  return pr.number !== github.prNumber || pr.url !== github.prUrl || pr.state !== github.prState;
}

/** The pull request the document shows for this request's repository: its own entry for one of several. */
function documentPullRequest(document: { github?: Parameters<typeof prSyncChangesDocument>[0]; repositories?: { repository: string; github?: Parameters<typeof prSyncChangesDocument>[0] }[] } | undefined,
  repository: CloudGithubPrRepository | undefined): Parameters<typeof prSyncChangesDocument>[0] {
  if (!repository) return document?.github;
  return document?.repositories?.find(entry => entry.repository.toLowerCase() === repository.repository.toLowerCase())?.github;
}
