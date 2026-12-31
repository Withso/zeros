// What the engine last read about each Local pull request, with or without a window. The island shows it when it began
// after the island's own look; a workspace nobody looks at gets its row's state from here.

import { useSyncExternalStore } from "react";
import { getWaitForAllChecks } from "../../features/settings/wait-for-all-checks";
import { getKnownPersonalOrganizationIds } from "../../features/team/organization-membership-history";
import { getTeamStoreState, subscribeOrganizationSnapshots } from "../../features/team/team-store";
import { bridgeGhPrObserved, bridgeGhPrOrganizations } from "../../platform/bridge/workspace-bridge";
import type { RuntimeClient } from "../../platform/bridge/runtime-client";
import { gitChangeCounts, gitStatus, type ChangeCounts, type PR, type PrChecksResult, type PullRequestReading, type StatusResult } from "../../platform/git";
import { documentIsForeground, pollWhileForeground } from "../../shared/lib/element-activity";
import { getPrIslandKind, isPrIslandKindHeld, publishPrReadingKind } from "./pr-island-state-store";
import { derivePrIslandState, prLocalStatus, prMarkKind } from "./pr-status";
import { stabilizePrIslandState } from "./pr-status-stability";

/** Local Git reads at a time while many rows change at once. */
const PARALLEL_ROWS = 2;
const ROW_REFRESH_MS = 5 * 60_000;

const readings = new Map<string, PullRequestReading>();
const listeners = new Set<() => void>();
const keyOf = (workspaceId: string, prNumber: number) => `${workspaceId}#${prNumber}`;

/** Takes the engine's answer: for `workspaceIds`, or for every workspace. Returns what is new in it. */
export function notePullRequestReadings(next: readonly PullRequestReading[], workspaceIds?: readonly string[]): PullRequestReading[] {
  const asked = workspaceIds && new Set(workspaceIds);
  const kept = new Set(next.map((reading) => keyOf(reading.workspaceId, reading.prNumber)));
  for (const [key, reading] of readings) if (!kept.has(key) && (!asked || asked.has(reading.workspaceId))) readings.delete(key);
  const news = next.filter((reading) => readings.get(keyOf(reading.workspaceId, reading.prNumber))?.readAt !== reading.readAt);
  for (const reading of news) readings.set(keyOf(reading.workspaceId, reading.prNumber), reading);
  for (const listener of listeners) listener();
  return news;
}

export function getPullRequestReading(workspaceId: string, prNumber: number | null): PullRequestReading | null {
  return prNumber === null ? null : readings.get(keyOf(workspaceId, prNumber)) ?? null;
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
export function usePullRequestReading(workspaceId: string, prNumber: number | null): PullRequestReading | null {
  return useSyncExternalStore(subscribe, () => getPullRequestReading(workspaceId, prNumber));
}

/** The window's own look, or the engine's when that one began later. Only the window reads a pull request's every detail. */
export function withNewerReading<Look extends { pr: PR | null; checks: PrChecksResult | null; githubAt: number }>(
  own: Look, reading: PullRequestReading | null,
): Look {
  if (!reading?.checks || reading.source === "window" || own.pr?.number !== reading.prNumber || (reading.readAt <= own.githubAt && own.githubAt <= Date.now())) return own;
  const sameCommit = own.pr.headSha === reading.pr.headSha;
  return {
    ...own, githubAt: reading.readAt, pr: { ...own.pr, ...reading.pr },
    checks: { ...reading.checks, deployments: sameCommit ? own.checks?.deployments ?? [] : [] },
  };
}

interface Reads {
  list(workspaceIds?: readonly string[], refresh?: boolean): Promise<PullRequestReading[]>;
  status(workspaceId: string): Promise<StatusResult>;
  counts(workspaceId: string): Promise<ChangeCounts>;
  waitForAllChecks(): boolean;
}

export function startPullRequestReadings(bridge: RuntimeClient, reads: Reads = {
  list: (workspaceIds, refresh) => bridgeGhPrObserved(bridge, workspaceIds, refresh), status: gitStatus, counts: gitChangeCounts, waitForAllChecks: getWaitForAllChecks,
}): () => void {
  let stopped = false, running = false, refresh = false;
  let wanted: "all" | Set<string> | null = null;
  const local = () => !stopped && bridge.executionIdentity.kind === "local" && bridge.status === "connected";

  const showRow = async (reading: PullRequestReading) => {
    const { workspaceId, prNumber, pr, checks, readAt } = reading;
    if (isPrIslandKindHeld(workspaceId, prNumber)) return;
    const checkout = await Promise.all([reads.status(workspaceId), reads.counts(workspaceId)]).catch(() => null);
    if (stopped || getPullRequestReading(workspaceId, prNumber) !== reading || isPrIslandKindHeld(workspaceId, prNumber)) return;
    const waitForAllChecks = reads.waitForAllChecks();
    const inputs = { prState: pr.state, status: prLocalStatus(checkout?.[0] ?? null, checkout?.[1] ?? null), pr, checks };
    const state = derivePrIslandState(inputs, { waitForAllChecks });
    const kind = prMarkKind(state.kind, inputs, waitForAllChecks);
    if (!kind) return;
    if (!checkout) {
      // Only a previous clean checkout and a positive GitHub verdict can stand in for local Git.
      const last = getPrIslandKind(workspaceId, prNumber);
      const clean = last === "ready-to-merge" || last === "checks-pending" || last === "review-required";
      const ready = kind === "ready-to-merge" && clean && pr.isMergeable === true;
      const warning = kind === "merge-conflicts" || kind === "unable-to-merge";
      publishPrReadingKind(workspaceId, prNumber, ready || warning ? kind : "pr-open", readAt);
      return;
    }
    // Seed the action for the same head and base if the workspace is opened during a later check.
    stabilizePrIslandState(`${keyOf(workspaceId, prNumber)}@${pr.baseBranch}:${pr.headSha ?? "unknown"}`, state,
      { verdictHoldsMerge: waitForAllChecks && !!checks?.partial });
    publishPrReadingKind(workspaceId, prNumber, kind, readAt);
  };

  const run = async () => {
    if (running) return;
    running = true;
    try {
      while (wanted && local()) {
        const ids = wanted === "all" ? undefined : [...wanted];
        wanted = null;
        const ask = refresh && documentIsForeground();
        refresh = false;
        const snapshot = await reads.list(ids, ask);
        if (!local()) return;
        const news = notePullRequestReadings(snapshot, ids);
        const rows = news.values();
        await Promise.all(Array.from({ length: PARALLEL_ROWS }, async () => { for (const reading of rows) await showRow(reading); }));
      }
    } catch {
      // An engine from before this request, or a connection that just ended: the next one reads everything.
    } finally {
      running = false;
    }
  };
  const want = (workspaceIds?: readonly string[]) => {
    if (!workspaceIds) wanted = "all";
    else if (wanted !== "all") wanted = new Set([...wanted ?? [], ...workspaceIds]);
    void run();
  };

  const refreshRows = () => {
    refresh = documentIsForeground();
    want();
  };
  const offStatus = bridge.onStatusChange((status) => { if (status === "connected") refreshRows(); });
  const offChanged = bridge.on("DB_CHANGED", (message) => {
    const { kinds, workspaceIds } = message as { kinds?: string[]; workspaceIds?: string[] };
    if (kinds?.includes("pullRequests")) want(workspaceIds);
  });
  const stopPolling = bridge.executionIdentity.kind === "local" ? pollWhileForeground(refreshRows, ROW_REFRESH_MS) : undefined;
  if (!documentIsForeground()) want();
  return () => {
    stopped = true;
    stopPolling?.();
    offStatus();
    offChanged();
  };
}

interface Account {
  /** The signed-in person's organizations, or null while nobody's are known. */
  organizations(): readonly string[] | null;
  subscribe(listener: () => void): () => void;
  send(organizationIds: readonly string[]): Promise<void>;
}

/** Tells the engine whose organization workspaces it may read. Until the account was read once, what it was told before
 *  a reload of the window stands; after a sign-out, nothing. */
export function startPullRequestOrganizations(bridge: RuntimeClient, account: Account = {
  organizations: () => {
    const { me } = getTeamStoreState();
    return me && [...(me.organizations ?? me.teams).map((organization) => organization.id), ...getKnownPersonalOrganizationIds()];
  },
  subscribe: subscribeOrganizationSnapshots, send: (organizationIds) => bridgeGhPrOrganizations(bridge, organizationIds),
}): () => void {
  let known: string | null = null, sent: string | null = null;
  const tell = (again = false) => {
    const organizations = account.organizations();
    if (organizations) known = JSON.stringify([...new Set(organizations)].sort());
    else if (known !== null) known = "[]";
    if (known === null || (!again && known === sent) || bridge.executionIdentity.kind !== "local" || bridge.status !== "connected") return;
    sent = known;
    // An engine from before this request reads none of them.
    account.send(JSON.parse(known) as string[]).catch(() => {});
  };
  const offAccount = account.subscribe(() => tell());
  const offStatus = bridge.onStatusChange((status) => { if (status === "connected") tell(true); });
  tell();
  return () => {
    offAccount();
    offStatus();
  };
}

export function resetPullRequestReadingsForTesting(): void {
  readings.clear();
}
