import { useEffect } from "react";
import { isFeatureEnabled } from "../config/release-channel";
import { isLocalDevelopment, nativeInvoke, nativeListen } from "../platform/runtime";
import { cloudWorkspaceCapability } from "../platform/cloud-capability";
import { getActiveBridge } from "../platform/bridge/active-bridge";
import { WorkspaceRuntimeClient } from "../platform/bridge/workspace-runtime-client";
import { cloudWorkspaceKey, parseCloudWorkspaceKey, type CloudWorkspaceTarget } from "../platform/bridge/cloud-workspace-key";
import { hasCloudWorkspaceAccountAccess } from "../features/team/cloud-workspace-account-access";
import { requestCloudWorkspaceOpen, subscribeCloudWorkspaceOpens } from "./cloud-workspace-open-intent";
import { canOpenCloudWorkspace } from "./cloud-workspace-wake";
import { getSession, getStoredAuthUser, onAuthStateChange, onStoredIdentityChange, type AuthSessionInfo } from "../features/auth/auth-store";
import { getTeamStoreState, subscribeOrganizationSnapshots } from "../features/team/team-store";
import {
  cloudWorkspaceCatalogConfirmed,
  canReadCloudWorkspace,
  cloudCatalogNeedsFastRefresh,
  cloudWorkspaceDocument,
  cloudCatalogGeneration,
  cloudWorkspaceOwnerGeneration,
  cloudWorkspaceStopVersion,
  refreshCloudWorkspace,
  refreshCloudWorkspaceCatalog,
  subscribeCloudWorkspaces,
  subscribeCloudWorkspaceRows,
} from "./cloud-workspace-catalog";
import { notifyProjectsChanged, notifyWorkspacesChanged, pruneCloudWorkspaceCollections } from "./use-projects";
import { clearWorkspaceSettling } from "./pending-workspaces";
import { selectActiveFolder, useWorkspaceStore } from "./store";
import { useSessionsStore } from "../features/agent/sessions-store";
import { warmCloudWorkspaceDestination } from "./cloud-workspace-warmup";
import { attachSelectedCloudWorkspace } from "./selected-cloud-workspace-attach";
import { clearWorkbenchConnectionFailure, recordWorkbenchConnectionFailure } from "./workbench-availability";
import {
  CATALOG_HINT_COALESCE_MS, catalogFocusRefreshDue, catalogMembershipKey, catalogRefreshDelayMs, watchCloudCatalogEvents, type CatalogHintTarget,
  CatalogRepair, catalogFoldersToPrune,
} from "./cloud-catalog-events";

function recordCloudOpenFailure(key: string, error: unknown): void {
  const target = parseCloudWorkspaceKey(key), doc = target ? cloudWorkspaceDocument(target) : undefined;
  // Starting, stopping and creating are calm server-owned progress.
  if (doc && !doc.error && ["stopping", "waking", "provisioning"].includes(doc.status)) return;
  recordWorkbenchConnectionFailure(key, error, "open");
}

function runtime(): WorkspaceRuntimeClient | null {
  const bridge = getActiveBridge();
  return bridge instanceof WorkspaceRuntimeClient ? bridge : null;
}

/** Account and catalog lifecycle for cloud workspaces, mounted once beside the
 * persistence controller. The conversation and workbench renderers are the
 * Local ones; this only keeps the catalog current and opens what is selected. */
export function CloudWorkspaceLifecycle() {
  return isFeatureEnabled("cloud-workspaces") ? <ActiveCloudWorkspaceLifecycle /> : null;
}

function ActiveCloudWorkspaceLifecycle() {
  const folder = useWorkspaceStore(selectActiveFolder);

  useEffect(() => {
    if (isLocalDevelopment()) return;
    let alive = true, enabled = false;
    const storedAccount = () => getStoredAuthUser()?.accountId ?? getStoredAuthUser()?.sub ?? null;
    let account = storedAccount();
    let authVersion = 0, lastRefresh: number | undefined, refreshing = false;
    let timer: number | undefined, refreshAgain = false, flight: Promise<void> | undefined;
    // A repair (a stream restart, a hint a targeted read could not answer) needs a full list that started at or
    // after it was asked for. It stays pending across hidden windows, focus changes and failed reads until one
    // such list succeeds.
    const repairs = new CatalogRepair();
    const repair = (): Promise<void> => { repairs.request(); return refresh(); };
    // A hint names the workspace that changed: read just its document. An unknown workspace, a failed or unordered
    // read, or a hidden window answers false, and the watcher asks for a repair instead.
    const detail = async (targets: Array<CatalogHintTarget & { hintedAt: number }>): Promise<boolean> => {
      if (!canRefresh() || targets.some(target => !cloudWorkspaceDocument(target))) return false;
      const version = authVersion;
      try { await Promise.all(targets.map(target => refreshCloudWorkspace(target, { notBefore: target.hintedAt }))); }
      catch { return false; }
      if (alive && version === authVersion) {
        runtime()?.pruneCloudConnections();
        // Only what these reads established: a workspace now unreadable. Omission from a list is not evidence here.
        pruneChats([], new Set(targets.map(target => cloudWorkspaceKey(target))));
      }
      return true;
    };
    // R1 catalog-events-v1: the account stream's events drive refreshes; the timer is then a 60 s fallback.
    const catalogEvents = watchCloudCatalogEvents(nativeListen, { refresh: repair, modeChanged: () => schedule(), detail },
      () => nativeInvoke<{ catalogEvents?: unknown }>("cloud_catalog_stream_state", {}));
    /** `only`: consider just these owners, and prune one only when its document says it is unreadable. */
    const pruneChats = (confirmedRemovals: readonly string[] = [], only?: ReadonlySet<string>) => {
      const state = useWorkspaceStore.getState();
      const removed = new Set(confirmedRemovals);
      const candidates = new Set([
        ...state.chats.map(chat => chat.folder), ...confirmedRemovals,
        ...Object.keys(state.activeChatByFolder), ...Object.keys(state.workbenchByScope),
        ...Object.keys(state.workspaceActivityByFolder), ...Object.values(state.lastWorkspaceByRepoRoot),
      ]);
      const active = selectActiveFolder(state);
      if (active) candidates.add(active);
      const folders = catalogFoldersToPrune(candidates, value => {
        const target = parseCloudWorkspaceKey(value);
        if (!target) return "other";
        const doc = cloudWorkspaceDocument(target);
        return !doc ? "missing" : canReadCloudWorkspace(doc) ? "readable" : "unreadable";
      }, { removed, only, listComplete: cloudWorkspaceCatalogConfirmed() });
      if (!folders.length) return;
      for (const chat of state.chats) if (folders.includes(chat.folder)) useSessionsStore.getState().removeSession(chat.id);
      state.dispatch({ type: "PRUNE_CLOUD_WORKSPACES", folders });
    };
    const canRefresh = () => alive && enabled && !!account && !!getTeamStoreState().me && document.visibilityState !== "hidden";
    // Transitional workspaces (creating, starting, stopping) poll quickly.
    const schedule = () => {
      if (timer !== undefined) window.clearTimeout(timer);
      timer = undefined;
      if (!canRefresh() || refreshing) return;
      // A pending repair whose last attempt did not fail (it started too early) follows shortly; otherwise as usual.
      const delay = lastRefresh === undefined ? 0 : repairs.delay(
        Math.max(0, lastRefresh + catalogRefreshDelayMs(catalogEvents.active(), cloudCatalogNeedsFastRefresh()) - performance.now()));
      timer = window.setTimeout(refresh, Math.ceil(delay));
    };
    const refresh = (): Promise<void> => {
      if (refreshing) { refreshAgain = true; return flight ?? Promise.resolve(); }
      if (!canRefresh()) return Promise.resolve();
      lastRefresh = performance.now();
      refreshing = true;
      const version = authVersion, startedAt = Date.now(), notBefore = repairs.notBefore;
      flight = refreshCloudWorkspaceCatalog(undefined, notBefore === undefined ? {} : { notBefore }).then(() => {
        repairs.settled(startedAt, true);
        if (!alive || version !== authVersion) return;
        runtime()?.pruneCloudConnections();
        pruneChats();
      }).catch(() => { repairs.settled(startedAt, false); }).finally(() => {
        refreshing = false; flight = undefined;
        // Asked again during this read: one more read, a short delay after it (never back to back).
        if (refreshAgain) {
          refreshAgain = false;
          if (timer !== undefined) window.clearTimeout(timer);
          timer = alive ? window.setTimeout(refresh, CATALOG_HINT_COALESCE_MS) : undefined;
          return;
        }
        schedule();
      });
      return flight;
    };
    const offSchedule = subscribeCloudWorkspaces(schedule);
    const offRows = subscribeCloudWorkspaceRows(change => {
      runtime()?.pruneCloudConnections();
      if (change.removedWorkspaceIds.length) {
        pruneCloudWorkspaceCollections(change.removedWorkspaceIds);
        pruneChats(change.removedWorkspaceIds);
      }
      if (change.projectsChanged) notifyProjectsChanged();
      for (const slug of change.repoSlugs) notifyWorkspacesChanged(slug, change.workspaceIds);
    });
    const install = (session: AuthSessionInfo | null) => {
      if (!alive) return;
      const next = session?.user.accountId ?? session?.user.sub ?? storedAccount();
      // The same account re-announced (launch restores the session, then auth confirms it): one read already covers it.
      const same = next === account && lastRefresh !== undefined;
      account = next;
      if (same) { schedule(); return; }
      lastRefresh = undefined;
      refresh();
      schedule();
    };
    const offAuth = onAuthStateChange(session => { authVersion++; install(session); });
    const offIdentity = onStoredIdentityChange(() => { authVersion++; install(null); });
    let memberships = catalogMembershipKey(getTeamStoreState().me);
    const offOrganizations = subscribeOrganizationSnapshots(() => {
      const next = catalogMembershipKey(getTeamStoreState().me);
      if (next === memberships) return;
      memberships = next;
      lastRefresh = undefined;
      refresh();
      schedule();
    });
    // With pushed catalog events a focus or return reads only after a long gap; without them, as before.
    const returned = () => {
      if (repairs.pending || catalogFocusRefreshDue(catalogEvents.active(), lastRefresh, performance.now())) void refresh();
      else schedule();
    };
    const visibility = () => {
      if (document.visibilityState === "hidden") runtime()?.cancelSpeculativeWarmups();
      returned();
    };
    const initial = authVersion;
    void getSession().then(session => { if (initial === authVersion) install(session); }).catch(() => {});
    void cloudWorkspaceCapability().then(capability => {
      if (!alive) return;
      enabled = capability.enabled;
      refresh();
    }).catch(() => {});
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("focus", returned);
    return () => {
      alive = false;
      if (timer !== undefined) window.clearTimeout(timer);
      offSchedule(); offRows(); offAuth(); offIdentity(); offOrganizations(); catalogEvents.stop();
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("focus", returned);
    };
  }, []);

  // Keep the selected workspace attached. A stopped VM is not woken by this:
  // history comes from the control plane until the user opens it.
  useEffect(() => {
    const target = parseCloudWorkspaceKey(folder);
    const bridge = runtime();
    if (!target || !bridge || !folder) return;
    return attachSelectedCloudWorkspace({
      document: () => cloudWorkspaceDocument(target),
      hidden: () => document.visibilityState === "hidden",
      warmHistory: () => bridge.warmHistoryWorkspace(target),
      connect: () => warmCloudWorkspaceDestination(folder),
      subscribe: subscribeCloudWorkspaces,
      onVisibility: listener => {
        document.addEventListener("visibilitychange", listener);
        return () => document.removeEventListener("visibilitychange", listener);
      },
      connected: () => { clearWorkspaceSettling(folder); clearWorkbenchConnectionFailure(folder); },
      failed: error => recordWorkbenchConnectionFailure(folder, error, "connect"),
    });
  }, [folder]);

  // Navigation and trusted input share one intent before child editors handle
  // the event, so a resulting save joins the wake already in progress.
  useEffect(() => {
    let pending: { key: string; target: CloudWorkspaceTarget; account: number; owner: number | undefined; stopVersion: number; controller: AbortController } | undefined;
    const cancel = () => { pending?.controller.abort(); pending = undefined; };
    const ownsView = (key: string) => {
      const state = useWorkspaceStore.getState();
      return document.visibilityState !== "hidden" && state.activePage === "workspace" && selectActiveFolder(state) === key;
    };
    const changed = () => {
      if (pending && (!ownsView(pending.key) || pending.account !== cloudCatalogGeneration() ||
          pending.owner !== cloudWorkspaceOwnerGeneration(pending.target) ||
          pending.stopVersion !== cloudWorkspaceStopVersion(pending.target) || !canOpenCloudWorkspace(pending.target))) cancel();
    };
    const off = subscribeCloudWorkspaceOpens((target, wakeIntent, reason) => {
      changed();
      const key = cloudWorkspaceKey(target), bridge = runtime();
      if (!bridge || !ownsView(key) || pending?.key === key || !hasCloudWorkspaceAccountAccess(target.organizationId) ||
          !canOpenCloudWorkspace(target)) return;
      cancel();
      const intent = { key, target, account: cloudCatalogGeneration(), owner: cloudWorkspaceOwnerGeneration(target),
        stopVersion: cloudWorkspaceStopVersion(target), controller: new AbortController() };
      pending = intent;
      void bridge.openWorkspace(target, { signal: intent.controller.signal, wakeIntent, ...(reason ? { reason } : {}) })
        .then(() => { if (!intent.controller.signal.aborted && ownsView(key)) clearWorkbenchConnectionFailure(key); })
        .catch(error => { if (!intent.controller.signal.aborted && ownsView(key)) recordCloudOpenFailure(key, error); })
        .finally(() => { if (pending === intent) pending = undefined; });
    });
    const interact = (event: Event) => {
      if (!event.isTrusted || !(event.target instanceof Element)) return;
      if (event.target.closest('[inert], [hidden], [aria-hidden="true"]')) return;
      const key = event.target.closest("[data-cloud-workspace-surface]")?.getAttribute("data-cloud-workspace-surface");
      if (key && ownsView(key)) requestCloudWorkspaceOpen(key, "interaction");
    };
    const offSelection = useWorkspaceStore.subscribe(changed);
    const offCatalog = subscribeCloudWorkspaces(changed);
    document.addEventListener("visibilitychange", changed);
    document.addEventListener("pointerdown", interact, { capture: true, passive: true });
    document.addEventListener("keydown", interact, { capture: true, passive: true });
    return () => {
      cancel(); off(); offSelection(); offCatalog();
      document.removeEventListener("visibilitychange", changed);
      document.removeEventListener("pointerdown", interact, true);
      document.removeEventListener("keydown", interact, true);
    };
  }, []);
  return null;
}
