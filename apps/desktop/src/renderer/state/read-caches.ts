import type { DesignCheckoutStatus } from "@zeros/protocol/design-context";
// ──────────────────────────────────────────────────────────
// Shared read caches for pickers, dialogs, and settings probes
// ──────────────────────────────────────────────────────────
//
// One KeyedAsyncCache per data shape, shared by every surface that shows it,
// so reopening a popover (or a second surface asking for the same repo's
// branches) paints the previous rows instantly and refetches only past the
// freshness window. Consumers mount these with useCachedRead.
//
// Freshness windows are per data shape: how stale can a picker's first paint
// be before a background revalidation is worth a bridge/GitHub round-trip?
// ──────────────────────────────────────────────────────────

import type {
  Branch,
  GithubOwner,
  GithubBranch,
  PR,
  RepoBranchCatalog,
  WorkingDirectoriesWire,
  Workspace,
} from "../platform/git";
import type { GithubAuthSnapshot } from "@zeros/protocol/github-auth";
import type { GithubIssueList } from "@zeros/protocol/github-issues";
import type {
  AgentMemorySettings,
  AgentProviderQuota,
} from "@zeros/protocol/agent-events";
import type { FilesToCopyPreviewWire } from "../platform/bridge/workspace-bridge";
import { turnGet, type TurnInfo } from "../platform/turns";
import { forgetPersistedTurnRows, loadPersistedTurnRow, rememberTurnRow } from "./turn-row-persistence";
import { KeyedAsyncCache } from "../shared/lib/keyed-async-cache";
import type { CloudSourcePr } from "../platform/cloud-source-direct";
import { isCloudWorkspace } from "../platform/bridge/cloud-workspace-key";
import type { bridgeDesignListDirectories } from "../platform/bridge/design-bridge";
import type { DesignReviewEvidence, DesignReviewSnapshot, DesignProposalReview, DesignReviewFileDetail } from "@zeros/protocol/design-review";


export const designReviewCache = new KeyedAsyncCache<DesignReviewSnapshot>({
  maxEntries: 32, maxWeight: 4 * 1024 * 1024, weightOf: value => JSON.stringify(value).length * 2,
});
export const designReviewDetailCache = new KeyedAsyncCache<DesignProposalReview | DesignReviewFileDetail>({
  maxEntries: 8, maxWeight: 4 * 1024 * 1024, weightOf: value => JSON.stringify(value).length * 2,
});
export const designReviewEvidenceCache = new KeyedAsyncCache<DesignReviewEvidence>({
  maxEntries: 2, maxWeight: 6 * 1024 * 1024, weightOf: value => (value.before.length + value.after.length) * 2 + 2048,
});
export function invalidateDesignReviewCache(workspaceId?: string): void {
  for (const cache of [designReviewCache, designReviewDetailCache, designReviewEvidenceCache]) {
    for (const key of cache.keys()) {
      if (!workspaceId || JSON.parse(key)[0] === workspaceId) cache.invalidate(key);
    }
  }
}
export function forgetDesignReviewCache(workspaceId: string): void {
  for (const cache of [designReviewCache, designReviewDetailCache, designReviewEvidenceCache]) {
    for (const key of cache.keys()) if (JSON.parse(key)[0] === workspaceId) cache.forget(key);
  }
}

/** Local git reads (bridge round-trip, no network): branches move often, so
 *  revalidate after a short window — still instant within a browsing burst. */
export const GIT_READ_MAX_AGE_MS = 30_000;

/** Working-folder candidates are Git-derived and receive exact change-bus
 * invalidations. This window is only a safety recheck for missed out-of-band
 * changes; ordinary sidebar round trips remain cache-only. */
export const WORKING_DIRECTORIES_MAX_AGE_MS = 60_000;

/** GitHub API reads: PRs/owners change on human timescales; probing more than
 *  once a minute per key burns rate limit for no visible benefit. */
export const GITHUB_READ_MAX_AGE_MS = 60_000;

/** Provider settings are host-local diagnostics. Reopening or switching the
 * provider tab is not an invalidation; explicit writes and engine reconnects
 * refresh these snapshots. The bounded freshness window still catches edits
 * made directly in a provider's native configuration. */
export const PROVIDER_DIAGNOSTIC_MAX_AGE_MS = 60_000;

/** Keyed by workspace id — remote branches offered as PR targets. */
export const remoteBranchesCache = new KeyedAsyncCache<Branch[]>(32);

/** Keyed by repo slug — all local+remote branches for create-from pickers. */
export const allBranchesCache = new KeyedAsyncCache<Branch[]>(32);

/** Create's local rows include the checkout path: two clones of the same slug
 * must never share branch availability. Key is JSON([repoRoot, repoSlug]). */
export const createLocalBranchesCache = new KeyedAsyncCache<Branch[]>(32);
/** Separate fast/offline and network snapshots let a slow fetch keep confirmed
 * rows visible. Both keys are JSON([repoRoot, originUrl]); a confirmed remote
 * change immediately leaves the old capability snapshot behind. */
export const createBranchCatalogCache = new KeyedAsyncCache<RepoBranchCatalog>(32);
export const createRemoteCatalogCache = new KeyedAsyncCache<RepoBranchCatalog>(32);

/** Settings changes invalidate both catalogs even while Create is unmounted.
 * Ref-change signals skip the network snapshot to avoid fetch event loops. */
export function invalidateCreateSourceCaches(network = true): void {
  createLocalBranchesCache.invalidateAll();
  createBranchCatalogCache.invalidateAll();
  if (network) createRemoteCatalogCache.invalidateAll();
}

/** Keyed by origin URL — open PRs for create-from pickers. */
export const openPrsCache = new KeyedAsyncCache<PR[]>(32);
/** Checkout-free Cloud Computer sources: JSON([user, org, repository id,
 * owner, name, installation id]). Account/organization changes never share rows. */
export const computerBranchesCache = new KeyedAsyncCache<GithubBranch[]>({
  maxEntries: 32, reconcile: (previous, next) => JSON.stringify(previous) === JSON.stringify(next) ? previous! : next,
});
export const computerPrsCache = new KeyedAsyncCache<CloudSourcePr[]>({
  maxEntries: 32, reconcile: (previous, next) => JSON.stringify(previous) === JSON.stringify(next) ? previous! : next,
});

/** Create's issues, by [the key of where they are read, what was searched]. Neither
 * place shares another's: This Mac's is an address, the others name the account too. */
export const githubIssuesCache = new KeyedAsyncCache<GithubIssueList>(32);

/** Composer results belong to an exact checkout, origin and cloud account
 * generation. Identical origins must not share Local/cloud authorization. */
export const composerPrsCache = new KeyedAsyncCache<PR[]>(32);
let cloudComposerPrsEpoch = 0;
export function composerPrsKey(cwd: string | null, originUrl: string): string {
  return JSON.stringify([isCloudWorkspace(cwd) ? cloudComposerPrsEpoch : null, cwd, originUrl]);
}
export function clearCloudComposerPrs(): void {
  cloudComposerPrsEpoch++;
  for (const key of composerPrsCache.keys()) {
    if (isCloudWorkspace(JSON.parse(key)[1])) composerPrsCache.forget(key);
  }
}

/** Keyed by repo slug (or "*" for every repo) — workspace summaries for
 *  pickers that only need branch/name rows, not the live board collections. */
export const pickerWorkspacesCache = new KeyedAsyncCache<Workspace[]>(16);

/** Transient text for staged transcript hover previews, never draft storage.
 * Both the number of files and their aggregate decoded size are bounded. */
export const attachmentTextPreviewsCache = new KeyedAsyncCache<string>({
  maxEntries: 16,
  maxWeight: 8 * 1024 * 1024,
  weightOf: (text) => text.length * 2,
});

/** The folder Design mode would open (or create) for a checkout — see
 *  state/design-directory-target.ts for the key shape and fetcher. Null data
 *  means the engine could not preview it. */
export const designCheckoutStatusCache = new KeyedAsyncCache<DesignCheckoutStatus>(32);

export const designDirectoryTargetCache = new KeyedAsyncCache<{
  directory: string;
  exists: boolean;
} | null>(64);
/** Design workbench directory choices, including stable registration IDs. */
export const designDirectoryListingCache = new KeyedAsyncCache<
  Awaited<ReturnType<typeof bridgeDesignListDirectories>>
>(32);
/** JSON([cloud workspace key, relative directory]); includes empty VM folders. */
/** Design folders change on Git timescales (a commit, a pull). The exact
 *  signals — a confirmed mode switch, external ref changes — patch or
 *  invalidate the key; this window only catches out-of-band edits. */
export const DESIGN_DIRECTORY_TARGET_MAX_AGE_MS = 30_000;

/** Top-level sparse-checkout candidates, keyed by both the worktree path used
 * for the request and its opaque workspace identity. The modest hard bound is
 * several times larger than the retained workbench deck while preventing old
 * repository snapshots from accumulating for the renderer's lifetime. */
export const workingDirectoriesCache =
  new KeyedAsyncCache<WorkingDirectoriesWire>(64);

export interface WorkingDirectoriesRequest {
  cwd: string;
  workspaceId: string | null;
}

function normalizeWorkingDirectoriesCwd(cwd: string): string {
  if (cwd === "/" || /^[A-Za-z]:[\\/]$/.test(cwd)) return cwd;
  return cwd.replace(/[\\/]+$/, "") || cwd;
}

/** The request is encoded in the key because a queued cache refresh can run
 * after the component closure that initiated it has moved to another owner. */
export function workingDirectoriesCacheKey(
  cwd: string,
  workspaceId?: string | null,
): string {
  return JSON.stringify([
    normalizeWorkingDirectoriesCwd(cwd),
    workspaceId?.trim() || null,
  ]);
}

export function workingDirectoriesRequest(
  key: string,
): WorkingDirectoriesRequest {
  const [cwd, workspaceId] = JSON.parse(key) as [string, string | null];
  return { cwd, workspaceId };
}

function sameOrderedStrings(
  first: readonly string[],
  second: readonly string[],
): boolean {
  return (
    first.length === second.length &&
    first.every((value, index) => value === second[index])
  );
}

/** Strip mutation-only diagnostics and preserve the confirmed object/array
 * identities when a background Git read returns the same state. */
export function stableWorkingDirectoriesSnapshot(
  key: string,
  next: WorkingDirectoriesWire,
): WorkingDirectoriesWire {
  const previous = workingDirectoriesCache.peekSnapshot(key).data;
  if (
    previous &&
    previous.sparse === next.sparse &&
    previous.supported === next.supported &&
    previous.unsupportedReason === next.unsupportedReason &&
    sameOrderedStrings(previous.all, next.all) &&
    sameOrderedStrings(previous.locked, next.locked) &&
    sameOrderedStrings(previous.included, next.included)
  ) {
    return previous;
  }
  const { leftBehind: _leftBehind, ...snapshot } = next;
  return snapshot;
}

/** Mark matching retained worktrees stale without clearing their confirmed
 * rows. With no scope this is the deliberate coarse fallback. */
export function invalidateWorkingDirectoriesReadCache(
  cwd?: string | null,
  workspaceId?: string | null,
): void {
  const normalizedCwd = cwd ? normalizeWorkingDirectoriesCwd(cwd) : null;
  const normalizedWorkspaceId = workspaceId?.trim() || null;
  if (!normalizedCwd && !normalizedWorkspaceId) {
    workingDirectoriesCache.invalidateAll();
    return;
  }
  for (const key of workingDirectoriesCache.keys()) {
    let request: WorkingDirectoriesRequest;
    try {
      request = workingDirectoriesRequest(key);
    } catch {
      continue;
    }
    if (
      (normalizedCwd !== null && request.cwd === normalizedCwd) ||
      (normalizedWorkspaceId !== null &&
        request.workspaceId === normalizedWorkspaceId)
    ) {
      workingDirectoriesCache.invalidate(key);
    }
  }
}

/** Device probes use "auth"; signed-in Settings keeps a snapshot per Zeros account. */
export const ghAuthStatusCache = new KeyedAsyncCache<GithubAuthSnapshot>(16);

/** Single-key ("owners") — authed user + orgs for the publish dialog. */
export const ghOwnersCache = new KeyedAsyncCache<GithubOwner[]>(1);

/** Provider-global usage limits and memory settings, keyed by agent id. */
export const providerQuotaCache =
  new KeyedAsyncCache<AgentProviderQuota | null>(8);
export const providerMemorySettingsCache =
  new KeyedAsyncCache<AgentMemorySettings>(8);

/** Files-to-copy preview, keyed by `filesToCopyPreviewKey(repoRoot, patterns)`.
 *
 *  Keys accumulate FAST: a repo has one saved-patterns key plus one per edit
 *  the user pauses on, and every checkbox toggle is an edit. The bound is
 *  therefore generous — an editing session can mint dozens, and evicting the
 *  saved-state entry (which is listener-free while a draft is on screen, so it
 *  is the first LRU candidate) just costs one extra scan on the way back. The
 *  pane itself never blanks on a cache miss; it holds the last result it got. */
export const filesToCopyPreviewCache =
  new KeyedAsyncCache<FilesToCopyPreviewWire>(96);

/** Recorded turn rows, keyed by `turnRowKey(chatId, turnId)` — the footer's
 *  authoritative duration, status/stop reason, usage, and authored file pills.
 *
 *  Cached because the footer is REMOUNTED constantly: every chat-tab switch,
 *  workspace switch, and app reload rebuilds the transcript, and the footer used
 *  to start each of those from `null` and paint a settled turn with NO status
 *  pill until its bridge read resolved — so a stopped turn read as an ordinary
 *  finished one for a beat before "STOPPED BY USER" appeared. A retained
 *  snapshot paints the truth on the first frame instead.
 *
 *  A row is written once (finishTurn, before the client is told the turn ended)
 *  and afterwards only by reset/undo, which invalidate below.
 *
 *  Bounded well above one deck's worth of footers: every turn in a hydrated
 *  transcript mounts one (content-visibility skips paint, not React), and the
 *  retained deck holds several chats — a tighter bound would just make two long
 *  chats evict each other's rows and reintroduce the blank first paint. Rows are
 *  small (a file list and a usage record). */
export const turnRowCache = new KeyedAsyncCache<TurnInfo | null>({
  maxEntries: 512,
  // A restart paints the last confirmed Local row, then the mount confirms it.
  initialSnapshot: loadPersistedTurnRow,
});

/** Read a recorded turn row and keep the engine's answer for the next launch. */
export async function readTurnRow(chatId: string, turnId: string): Promise<TurnInfo | null> {
  const row = await turnGet(chatId, turnId);
  rememberTurnRow(turnRowKey(chatId, turnId), row);
  return row;
}

export function turnRowKey(chatId: string, turnId: string): string {
  return `${chatId}\u0000${turnId}`;
}

/** Mark a chat's cached turn rows stale. `runningOnly` limits it to rows read
 *  before their turn finalized: a stopped turn that is no longer the tail has
 *  no live stop reason to fall back on, so its footer needs the final row. */
export function refreshChatTurnRows(chatId: string, runningOnly = false): void {
  const prefix = turnRowKey(chatId, "");
  for (const key of turnRowCache.keys()) {
    if (!key.startsWith(prefix)) continue;
    if (runningOnly && turnRowCache.peekSnapshot(key).data?.status !== "running") continue;
    turnRowCache.invalidate(key);
  }
}

/** A reset (or its undo) rewrites the target turn's row AND removes/restores
 *  every later one, so no single key describes the change. */
export function invalidateTurnRows(): void {
  forgetPersistedTurnRows();
  turnRowCache.invalidateAll();
}

/** Preview of the SAVED patterns (`patterns: null`) vs an unsaved draft. The
 *  draft is part of the key so switching back to the saved list repaints from
 *  cache instead of re-running git. */
export function filesToCopyPreviewKey(
  repoRoot: string,
  patterns: readonly string[] | null,
): string {
  return JSON.stringify([repoRoot, patterns]);
}

/** Read a preview key back into the request that produced it.
 *
 *  The pane fetches THROUGH this rather than straight from render state: the
 *  cache can invoke a fetcher long after it was handed over (a queued
 *  follow-up once an invalidation lands mid-request), by which point the live
 *  draft has moved on while the key it will store under has not — so the newer
 *  draft's preview ended up cached, error-free, under the older draft's key. */
export function filesToCopyPreviewRequest(key: string): {
  repoRoot: string;
  patterns: string[] | null;
} {
  const [repoRoot, patterns] = JSON.parse(key) as [string, string[] | null];
  return { repoRoot, patterns };
}

/** A settings write or a `.worktreeinclude` edit changes what a preview would
 *  return, for the saved key AND every draft key of that repo. Mounted panes
 *  revalidate behind their current rows; closed ones pay nothing. */
export function invalidateFilesToCopyForRepo(repoRoot: string): void {
  for (const key of filesToCopyPreviewCache.keys()) {
    let root: unknown;
    try {
      root = (JSON.parse(key) as unknown[])[0];
    } catch {
      continue; // not ours to interpret; leave it alone
    }
    if (root === repoRoot) filesToCopyPreviewCache.invalidate(key);
  }
}

/** Workspace mutations (create/archive/branch ops) move branches and
 *  checkouts. Mark the affected picker rows stale — mounted pickers refresh in
 *  the background; closed ones pay nothing until reopened. Remote-branch
 *  entries are keyed by workspace id (not repo). Cloud notifications supply
 *  those exact owners; legacy Local notifications retain the coarse fallback.
 *  The next open of a picker refetches behind its cached rows. */
export function invalidateRepoReadCaches(repoSlug: string | "*", workspaceIds?: readonly string[]): void {
  if (workspaceIds) {
    const owners = new Set(workspaceIds);
    for (const cache of [createLocalBranchesCache, createBranchCatalogCache])
      for (const key of cache.keys())
        if (owners.has(JSON.parse(key)[0])) cache.invalidate(key);
    for (const id of owners) remoteBranchesCache.invalidate(id);
  } else {
    invalidateCreateSourceCaches(false);
    remoteBranchesCache.invalidateAll();
  }
  if (repoSlug === "*") {
    allBranchesCache.invalidateAll();
    pickerWorkspacesCache.invalidateAll();
  } else {
    allBranchesCache.invalidate(repoSlug);
    pickerWorkspacesCache.invalidate(repoSlug);
    pickerWorkspacesCache.invalidate("*");
  }
}

/** External fetch/ref changes arrive with opaque workspace ids, not repository
 * slugs. Invalidate the exact target-branch catalogs plus the bounded repo-wide
 * branch catalogs. Mounted pickers silently refresh; closed pickers do no work. */
export function invalidateExternalGitRefCaches(
  workspaceIds?: readonly string[],
): void {
  // A fetch can cause this very signal. Re-read its local refs without
  // triggering another network fetch; intent/Refresh/reconnect own that read.
  invalidateCreateSourceCaches(false);
  if (!workspaceIds || workspaceIds.length === 0) {
    remoteBranchesCache.invalidateAll();
  } else {
    for (const workspaceId of new Set(workspaceIds.filter(Boolean))) {
      remoteBranchesCache.invalidate(workspaceId);
    }
  }
  // allBranchesCache is repo-slug keyed, and host paths/slugs deliberately do
  // not travel on the watcher event. Its hard bound makes exact retained-key
  // invalidation cheap and privacy-preserving.
  allBranchesCache.invalidateAll();
  // A pull/checkout can bring a committed design folder into (or out of) a
  // checkout, which flips the mode toggle between "switch" and "create".
  invalidateDesignDirectoryTargetReadCache();
}

/** Design-directory previews are keyed by an opaque workspace id or a local
 * repository root. Recognition watcher events carry neither repository roots
 * nor project slugs, so their safe exact semantic boundary is the bounded
 * cache itself. */
export function invalidateDesignDirectoryTargetReadCache(): void {
  designCheckoutStatusCache.invalidateAll();
  designDirectoryTargetCache.invalidateAll();
  designDirectoryListingCache.invalidateAll();
}

/** A NON-initial bridge (re)connection — engine restart, crash recovery, a
 *  network drop — is an authoritative freshness boundary for EVERY
 *  engine-derived snapshot above: branches may have moved, PRs merged, auth
 *  changed while the renderer couldn't hear DB_CHANGED broadcasts. Mark every
 *  retained key stale — mounted consumers revalidate silently behind their
 *  cached rows; closed surfaces pay nothing until reopened. Lives here (not at
 *  the reconnect call site in use-git-refresh-key) so adding a cache above and
 *  enrolling it in the reconnect boundary is one edit in one file. */
export function invalidateAllEngineReadCaches(): void {
  invalidateCreateSourceCaches();
  invalidateDesignReviewCache();
  attachmentTextPreviewsCache.invalidateAll();
  remoteBranchesCache.invalidateAll();
  allBranchesCache.invalidateAll();
  openPrsCache.invalidateAll();
  computerBranchesCache.invalidateAll();
  computerPrsCache.invalidateAll();
  githubIssuesCache.invalidateAll();
  composerPrsCache.invalidateAll();
  pickerWorkspacesCache.invalidateAll();
  ghAuthStatusCache.invalidateAll();
  ghOwnersCache.invalidateAll();
  providerQuotaCache.invalidateAll();
  providerMemorySettingsCache.invalidateAll();
  filesToCopyPreviewCache.invalidateAll();
  workingDirectoriesCache.invalidateAll();
  designCheckoutStatusCache.invalidateAll();
  mcpGatewayStatusCache.invalidateAll();
  mcpComposedCache.invalidateAll();
  designDirectoryTargetCache.invalidateAll();
  designDirectoryListingCache.invalidateAll();


  // Turn rows are engine state too: a reset (or a turn settling) on ANOTHER
  // device lands while this renderer is deaf to DB_CHANGED.
  turnRowCache.invalidateAll();
}

/** MCP status belongs to an exact engine connection. Retain confirmed data on
 * revalidation; WeakMap identities cannot mix local and remote credentials. */
export const mcpGatewayStatusCache = new KeyedAsyncCache<import("../platform/bridge/workspace-bridge").McpGatewayStatusWire>(16);
const mcpBridgeKeys = new WeakMap<object, string>();
let mcpBridgeSequence = 0;
export function mcpGatewayStatusKey(bridge: object, execution = "local:sidecar", repoRoot?: string): string {
  let key = mcpBridgeKeys.get(bridge);
  if (!key) { key = `mcp:${++mcpBridgeSequence}`; mcpBridgeKeys.set(bridge, key); }
  return repoRoot ? `${key}:${execution}:repo:${repoRoot}` : `${key}:${execution}`;
}

/** The composed (every layer) MCP server list, per exact engine connection. */
/** This computer's MCP start failures and logs, for one engine connection. */
export const mcpServerLogsCache = new KeyedAsyncCache<import("../platform/bridge/workspace-bridge").McpServerLogWire[]>(4);
export function mcpServerLogsKey(bridge: object, execution = "local:sidecar"): string {
  return `${mcpGatewayStatusKey(bridge, execution)}:logs`;
}
/** This Mac's runtime state of Myself and organization servers (U1, `mcp.organizationStatus`). */
export const mcpOrganizationStatusCache = new KeyedAsyncCache<import("../platform/bridge/workspace-bridge").McpOrganizationStatusWire[]>(4);
export function mcpOrganizationStatusKey(bridge: object, execution = "local:sidecar"): string {
  return `${mcpGatewayStatusKey(bridge, execution)}:organization`;
}
export const mcpComposedCache = new KeyedAsyncCache<import("../platform/bridge/workspace-bridge").ComposedMcpServerWire[]>(16);
export function mcpComposedKey(bridge: object, execution = "local:sidecar"): string {
  return `${mcpGatewayStatusKey(bridge, execution)}:composed`;
}

/** This Mac's Cursor commit and PR credit, from Cursor's CLI config. */
export const cursorCommitCreditCache = new KeyedAsyncCache<{ enabled: boolean }>(1);
