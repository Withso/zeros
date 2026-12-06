// ──────────────────────────────────────────────────────────
// useWorkspacePrSync — reveal a PR opened outside the engine
// ──────────────────────────────────────────────────────────
//
// The "Create PR" flow hands the agent a brief and lets IT run `git push` +
// `gh pr create` in its own shell — which never touches the engine, so the
// workspace row's prNumber stays null and the PR-status island (gated on
// prNumber) would never appear. (Same for a PR opened from the terminal or
// github.com.)
//
// This hook closes that gap: for the active workspace that has NO prNumber yet,
// it asks the engine to detect the branch's open PR on GitHub and backfill the
// row (prNumber/prState/prUrl). A cloud workspace is looked up on this Mac first
// (see lookUpWorkspacePr). On success it nudges the workspace-list
// consumers (topbar, sidebar, island) to re-read — so the island appears and the
// "Create PR" button hides, all from the one persisted field.
//
// It runs on the shared refresh signal (agent turn-end + git/DB change), on app
// resume, and at a bounded visible-only interval. Once prNumber is set the hook
// short-circuits — the island/Review surfaces keep recorded PR state fresh.
// ──────────────────────────────────────────────────────────

import { useCallback, useEffect } from "react";

import { ghPrSync, onGithubCredentialStoreChanged, type Workspace } from "../../platform/git";
import { notifyWorkspacesChanged } from "../../state/use-projects";
import { isLocalMainWorkspace } from "../../state/local-main-workspace";
import { useGitRefreshKey } from "../use-git-refresh-key";
import { registerPrWorkspaceCacheForget } from "./pr-cache-forget";
import { isCloudWorkspace, parseCloudScopedId } from "../../platform/bridge/cloud-workspace-key";
import { documentIsForeground, pollWhileForeground } from "../../shared/lib/element-activity";
import { publishWorkspacePrDiscovery, workspacePrDiscoveryKey, workspacePrDiscoverySnapshot } from "./workspace-pr-discovery-state";
import { workspacePrRefVersion, workspacePrTurnVersion } from "./pr-ref-version";
import { useCloudGithubPrScope } from "../../platform/cloud-github-pr-scope";
import { cloudPrDocumentRevision, cloudPrLifetime, discoverCloudPr } from "../../platform/cloud-pr-direct";
import { cloudRequestCensus } from "../../platform/cloud-request-census";
import type { CloudPrLookupReason } from "../../../../shared/cloud-request-census";

/** Last probe per workspace id. Switching INTO a PR-less worktree re-runs the
 *  effect with an unchanged refresh generation — pure navigation, so a recent
 *  identical probe already answered it. Local refresh-key changes probe
 *  immediately; cloud ref hints bypass healthy reuse but preserve error backoff. */
type Probe = { refreshKey: number; at: number; failures?: number; retryAt?: number; awaitingCredential?: boolean; refsVersion?: number; turnVersion?: number; key?: string; retired?: boolean };
const lastProbe = new Map<string, Probe>();
const PROBE_FRESH_MS = 60_000;
/** Idle is quiet: a PR opened only on github.com is found within 5 min in a cloud workspace (its pushes and Zeros' own
 * PR actions are signals); Local keeps its minute. */
const CLOUD_PR_DISCOVERY_POLL_MS = 300_000;
export const prDiscoveryPollMs = (local: boolean): number => local ? PROBE_FRESH_MS : CLOUD_PR_DISCOVERY_POLL_MS;
const RESUME_PROBE_FRESH_MS = 2_000;
/** Local file and Git events do not change the GitHub credential, so a sign-in
 * failure waits for a credential change, a manual retry or this interval. */
const LOCAL_SIGN_IN_RETRY_MS = 300_000;
let credentialWatch: Promise<unknown> | null = null;
function retryWhenCredentialChanges(): void {
  credentialWatch ??= onGithubCredentialStoreChanged(() => {
    for (const probe of lastProbe.values()) {
      if (!probe.awaitingCredential) continue;
      probe.awaitingCredential = false;
      probe.retryAt = undefined;
    }
  }).catch(() => { credentialWatch = null; });
}
const MAX_PR_PROBE_WORKSPACES = 128;
type ProbeReason = "refresh" | "resume" | "poll" | "manual";
type ProbeConsumer = (reason: ProbeReason) => Promise<unknown> | undefined;
type ProbeFlight = { request: Promise<unknown>; queued: ProbeReason | null };
const inflightProbes = new Map<string, ProbeFlight>();
const probeConsumers = new Map<string, Set<ProbeConsumer>>();

function currentProbeConsumer(workspaceId: string): ProbeConsumer | undefined {
  // One request owns every consumer's shared snapshot. Calling all of them on
  // retry would make each one queue yet another retry behind the first.
  return Array.from(probeConsumers.get(workspaceId) ?? []).at(-1);
}

/** Review's standard failure banner retries the same active discovery owner. */
export async function retryWorkspacePrDiscovery(workspaceId: string): Promise<void> {
  await currentProbeConsumer(workspaceId)?.("manual");
}

/** Synthetic Local-main rows deliberately have no engine workspace record. */
export function isWorkspacePrSyncEligible(
  workspace: Pick<Workspace, "id" | "repoSlug" | "prNumber"> | null | undefined,
): boolean {
  return !!(
    workspace?.id &&
    workspace.repoSlug &&
    workspace.prNumber == null &&
    !isLocalMainWorkspace(workspace.id)
  );
}

export function shouldProbeWorkspacePr(
  previous: { refreshKey: number; at: number } | undefined,
  refreshKey: number,
  now: number,
  reason: "refresh" | "resume" | "poll",
): boolean {
  if (!previous) return true;
  if (reason !== "poll" && previous.refreshKey !== refreshKey) return true;
  return (
    now - previous.at >=
    (reason === "resume" ? RESUME_PROBE_FRESH_MS : PROBE_FRESH_MS)
  );
}

function recordProbe(
  workspaceId: string,
  probe: Probe,
): void {
  lastProbe.delete(workspaceId);
  lastProbe.set(workspaceId, probe);
  while (lastProbe.size > MAX_PR_PROBE_WORKSPACES) {
    const oldest = lastProbe.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    const retired = lastProbe.get(oldest);
    lastProbe.delete(oldest);
    // Its late reply is no longer admissible, so also retire the pending UI
    // state. Otherwise that state stays pinned beyond both caches' bounds.
    const key = retired?.key ?? oldest;
    const snapshot = workspacePrDiscoverySnapshot(key);
    if (snapshot.pending) publishWorkspacePrDiscovery(key, { ...snapshot, pending: false });
  }
}

function retireOtherBranch(id: string, key: string): void {
  const previous = lastProbe.get(id);
  if (!previous?.key || previous.key === key) return;
  previous.retired = true;
  const snapshot = workspacePrDiscoverySnapshot(previous.key);
  if (snapshot.pending) publishWorkspacePrDiscovery(previous.key, { ...snapshot, pending: false });
}

// Deletion purge (pr-cache-forget): probe bookkeeping is keyed by the exact
// workspace id, which never returns after a permanent delete. Dropping an
// in-flight probe's slot is safe — its finally block only deletes the slot if
// it still owns it.
registerPrWorkspaceCacheForget((workspaceId) => {
  lastProbe.delete(workspaceId);
  inflightProbes.delete(workspaceId);
});

/** Test-only seams for the deletion-purge path (the probe cache is
 *  module-private and only written through the mounted hook). */
export function recordWorkspacePrProbeForTests(
  workspaceId: string,
  probe: { refreshKey: number; at: number },
): void {
  recordProbe(workspaceId, probe);
}

export function peekWorkspacePrProbeForTests(
  workspaceId: string,
): { refreshKey: number; at: number } | null {
  return lastProbe.get(workspaceId) ?? null;
}

/** PRs this Mac found and asked the control plane to record, per branch lifetime (the discovery key) and PR: in flight
 * (`settled` unset), or settled at this workspace's document revision. */
const recorded = new Map<string, { settled?: number }>();
const declinedByMain = (error: unknown) => (error as { code?: unknown } | null)?.code === "MAC_READ_UNAVAILABLE";
/** A lookup answered under an earlier account, connection, checkout or base: neither recorded nor published. */
const SUPERSEDED = Symbol("superseded");
/** Cloud, as Conductor finds a visible workspace's PR: this Mac looks on GitHub itself, and only when it finds one asks
 * the control plane to look (`gh.prSync`), which selects and records the PR. The control plane looks every time when
 * this Mac cannot (a token connection, no GitHub App credential here) or the person asks. Local: the engine's lookup. */
type Lookup = { number: number } | null | typeof SUPERSEDED;
function lookUpWorkspacePr(id: string, key: string, reason: ProbeReason, local: boolean): Promise<Lookup> {
  if (local || reason === "manual") return ghPrSync(id);
  // Each step after the lookup is checked against the lifetime it started in.
  const lifetime = cloudPrLifetime(id), current = () => cloudPrLifetime(id) === lifetime;
  let unavailable: CloudPrLookupReason = "not_readable";
  const direct = discoverCloudPr(id, why => { unavailable = why; });
  if (!direct) { cloudRequestCensus.prLookup(unavailable); return ghPrSync(id); }
  return direct.then<Lookup, Lookup>(found => {
    if (!current()) return SUPERSEDED;
    if (!found) return null;
    const once = JSON.stringify([key, found.number]), marker = recorded.get(once);
    // Coalesced while the request is in flight, and until this workspace's document changed after it settled and still
    // shows no PR (the worker's checkout moved away and back): then once more per such document.
    if (marker && (marker.settled === undefined || cloudPrDocumentRevision(id) <= marker.settled)) return found;
    const entry: { settled?: number } = {};
    recorded.delete(once); recorded.set(once, entry);
    while (recorded.size > MAX_PR_PROBE_WORKSPACES) recorded.delete(recorded.keys().next().value!);
    // Another Mac may record the same PR meanwhile: the control plane's write is then a no-op.
    return ghPrSync(id).then(pr => { entry.settled = cloudPrDocumentRevision(id); return pr; },
      (error: unknown) => { if (recorded.get(once) === entry) recorded.delete(once); throw error; });
  }, (error: unknown) => {
    if (!current()) return SUPERSEDED;
    if (declinedByMain(error)) { cloudRequestCensus.prLookup("declined"); return ghPrSync(id); }
    throw error;
  });
}

export function useWorkspacePrSync(workspace: Workspace | null): void {
  const refreshKey = useGitRefreshKey(workspace?.path, workspace?.id);
  const id = workspace?.id ?? null;
  const repoSlug = workspace?.repoSlug ?? null;
  const scope = useCloudGithubPrScope(id);
  const key = workspacePrDiscoveryKey(workspace, scope);
  const eligible = isWorkspacePrSyncEligible(workspace);
  const local = !!workspace && !isCloudWorkspace(workspace.id) && !isCloudWorkspace(workspace.path) && !parseCloudScopedId(workspace.id);

  const probe = useCallback(
    (reason: ProbeReason) => {
      // Only DETECT while unrecorded — once the row has a prNumber, Review's
      // live store owns freshness. Local-main has no PR branch.
      if (!eligible || !id || !repoSlug || !key) return;
      if (!documentIsForeground()) return;
      retireOtherBranch(id, key);
      const refsVersion = workspacePrRefVersion(id);
      const turnVersion = workspacePrTurnVersion(id);
      const previous = lastProbe.get(id);
      const activity = !!previous && (previous.refsVersion !== refsVersion || previous.turnVersion !== turnVersion);
      const contextChanged = !!previous && (previous.key !== key || previous.retired);
      const pending = inflightProbes.get(id);
      if (pending) {
        // A turn can create the PR while an older lookup is still reading
        // "none". Returning from GitHub or retrying can also be the only nudge.
        // The age gate coalesces mount/focus events that started this read.
        if (reason === "manual" || contextChanged || activity || shouldProbeWorkspacePr(previous, refreshKey, Date.now(), reason)) {
          pending.queued = pending.queued === "manual" ? "manual" : reason;
        }
        return pending.request;
      }
      const now = Date.now();
      // Ordinary file events arrive for every agent write; reserve immediate
      // discovery for refs and turn completion, and preserve error backoff.
      if (reason !== "manual" && !contextChanged && previous && (now < (previous.retryAt ?? 0) || !local && !activity && now - previous.at < 30_000)) return;
      if (reason !== "manual" && !contextChanged && !activity && !shouldProbeWorkspacePr(previous, refreshKey, now, reason)) {
        return;
      }
      const probe: Probe = { refreshKey, at: now, failures: contextChanged ? 0 : previous?.failures ?? 0, refsVersion, turnVersion, key };
      recordProbe(id, probe);
      const snapshot = workspacePrDiscoverySnapshot(key);
      publishWorkspacePrDiscovery(key, { ...snapshot, pending: true });
      let found = false;
      const request: Promise<void> = lookUpWorkspacePr(id, key, reason, local)
        .then((pr) => {
          // Deletion/eviction retires the observation, including its late tail.
          if (lastProbe.get(id) !== probe || probe.retired || workspacePrRefVersion(id) !== refsVersion) return;
          if (pr === SUPERSEDED) {
            // The current owner looks again under the new lifetime.
            const flight = inflightProbes.get(id);
            if (flight && !flight.queued) flight.queued = reason;
            return;
          }
          probe.failures = 0;
          found = !!pr && pr.number > 0;
          // A queued refresh invalidated this absence. Keep any earlier
          // confirmation, but let the successor establish a new one.
          const checked = !found && (snapshot.checked || !inflightProbes.get(id)?.queued);
          publishWorkspacePrDiscovery(key, { pending: false, checked, error: null });
          if (!found) return;
          // The engine stamped the row — refresh the workspace-list consumers
          // so Create PR atomically gives way to PR status + Review.
          notifyWorkspacesChanged(repoSlug);
        })
        .catch((error: unknown) => {
          if (lastProbe.get(id) !== probe || probe.retired || workspacePrRefVersion(id) !== refsVersion) return;
          publishWorkspacePrDiscovery(key, { pending: false, checked: snapshot.checked, error });
          if (!local) {
            probe.failures = Math.min(4, (probe.failures ?? 0) + 1);
            probe.retryAt = Date.now() + Math.min(300_000, 60_000 * 2 ** (probe.failures - 1));
          } else if ((error as { code?: unknown } | null)?.code === "NOT_AUTHENTICATED") {
            probe.awaitingCredential = true;
            probe.retryAt = Date.now() + LOCAL_SIGN_IN_RETRY_MS;
            retryWhenCredentialChanges();
          }
        })
        .finally(() => {
          const flight = inflightProbes.get(id);
          if (flight?.request !== request) return;
          inflightProbes.delete(id);
          const current = workspacePrDiscoverySnapshot(key);
          if (lastProbe.get(id) === probe && current.pending) publishWorkspacePrDiscovery(key, { ...current, pending: false });
          if (flight.queued && !found) {
            // Use the currently mounted owner, never the closure that started
            // an old request. Hidden/unmounted owners cannot start a successor.
            return currentProbeConsumer(id)?.(flight.queued);
          }
        });
      inflightProbes.set(id, { request, queued: null });
      return request;
    },
    [eligible, id, repoSlug, key, refreshKey, local],
  );

  useEffect(() => {
    if (!id || !key) return;
    retireOtherBranch(id, key);
    if (!eligible) return;
    let consumers = probeConsumers.get(id);
    if (!consumers) { consumers = new Set(); probeConsumers.set(id, consumers); }
    consumers.add(probe);
    void probe("refresh");
    return () => {
      consumers.delete(probe);
      if (consumers.size === 0 && probeConsumers.get(id) === consumers) probeConsumers.delete(id);
    };
  }, [id, key, eligible, probe]);

  // A PR can be opened entirely on github.com, with no local file/Git event.
  // Re-probe promptly when the user returns to Zeros and periodically while the
  // active workspace remains visible, bounded to one call per minute.
  useEffect(() => {
    if (!eligible || !id || !repoSlug) return;
    // Discovery has no work while the window is away. The existing
    // exact-workspace age and in-flight guards coalesce return events.
    return pollWhileForeground(() => probe("resume"), prDiscoveryPollMs(local));
  }, [eligible, id, repoSlug, probe, local]);
}
