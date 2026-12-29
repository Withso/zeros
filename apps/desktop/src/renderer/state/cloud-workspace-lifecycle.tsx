import { useEffect } from "react";
import { isFeatureEnabled } from "../config/release-channel";
import { isLocalDevelopment, nativeInvoke, nativeListen } from "../platform/runtime";
import { cloudWorkspaceCapability } from "../platform/cloud-capability";
import { getActiveBridge } from "../platform/bridge/active-bridge";
import { WorkspaceRuntimeClient } from "../platform/bridge/workspace-runtime-client";
import { cloudWorkspaceKey, parseCloudWorkspaceKey, type CloudWorkspaceTarget } from "../platform/bridge/cloud-workspace-key";
import { hasCloudWorkspaceAccountAccess } from "../features/team/cloud-workspace-account-access";
import { requestCloudWorkspaceOpen, subscribeCloudWorkspaceOpens } from "./cloud-workspace-open-intent";
import { watchFirstOrganization } from "./first-organization";
import { startAccountStream } from "./cloud-account-stream";
import type { AccountStreamLiveSnapshot, AccountStreamState } from "../../../shared/cloud-account-stream";
import { claimDraftWake } from "./cloud-draft-wakes";
import { cloudWakeAllowed, startError, type CloudWakeBy } from "./cloud-wake-rules";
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
  refreshCloudWorkspaceStreamSnapshot,
  setCloudWorkspaceListsFailed,
  setCloudWorkspaceListsRead,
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
import { refreshCloudGitRefsFromHint } from "./cloud-git-refs-hint";
import {
  CATALOG_HINT_COALESCE_MS, catalogFocusRefreshDue, catalogMembershipKey, catalogRefreshDelayMs, watchCloudCatalogEvents,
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

/** Keys that are not work in the workspace: a bare modifier, Escape, or a Command shortcut that edits or saves no text
 * (quit, close, settings, tab switching). Typing, paste, cut, undo/redo, deletion, save and Command-Return still wake. */
const NON_WORK_KEYS = new Set(["Meta", "Control", "Alt", "Shift", "CapsLock", "Fn", "FnLock", "Hyper", "Super", "OS", "Escape"]);
const COMMAND_EDIT_KEYS = new Set(["v", "x", "z", "y", "s", "Backspace", "Delete", "Enter"]);
function wakingKey(event: KeyboardEvent): boolean {
  if (NON_WORK_KEYS.has(event.key)) return false;
  return !event.metaKey || COMMAND_EDIT_KEYS.has(event.key.length === 1 ? event.key.toLowerCase() : event.key);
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
    let repairPending = false, failed = false;
    const requestRepair = () => {
      repairPending = true;
      return refresh();
    };
    // A hint names its workspace: read that document. The whole list stays the repair for gaps, deletions and wide bursts.
    // A hint that cannot read now (hidden window, signed out) leaves the repair pending for the window's return.
    const readHinted = async (targets: Array<{ organizationId: string; workspaceId: string }>) => {
      if (!canRefresh()) return requestRepair();
      await Promise.all(targets.map(target => refreshCloudWorkspace(target, "catalog_hint")));
    };
    const catalogEvents = watchCloudCatalogEvents(nativeListen, { refresh: requestRepair, workspaces: readHinted,
      gitRefs: target => refreshCloudGitRefsFromHint(cloudWorkspaceKey(target)), modeChanged: () => schedule() },
      () => nativeInvoke<{ catalogEvents?: unknown }>("cloud_catalog_stream_state", {}));
    // account-stream-v1: main's socket follows the catalog's non-archived workspaces (inert until the server offers it).
    const stopAccountStream = startAccountStream({ listen: nativeListen,
      follow: workspaces => nativeInvoke("cloud_account_stream_follow", { workspaces }),
      state: () => nativeInvoke<AccountStreamState>("cloud_account_stream_state", {}),
      behind: (target, chatId) => nativeInvoke<boolean>("cloud_account_stream_behind", { ...target, chatId }),
      live: () => nativeInvoke<AccountStreamLiveSnapshot>("cloud_account_stream_live", {}),
      began: (target, at) => {
        const folder = cloudWorkspaceKey(target), state = useWorkspaceStore.getState();
        if ((state.workspaceActivityByFolder[folder] ?? 0) < at) state.dispatch({ type: "RECORD_WORKSPACE_ACTIVITY", folder, at });
      } });
    const pruneChats = (confirmedRemovals: readonly string[] = []) => {
      const state = useWorkspaceStore.getState();
      const removed = new Set(confirmedRemovals);
      const candidates = new Set([
        ...state.chats.map(chat => chat.folder), ...confirmedRemovals,
        ...Object.keys(state.activeChatByFolder), ...Object.keys(state.workbenchByScope),
        ...Object.keys(state.workspaceActivityByFolder), ...Object.values(state.lastWorkspaceByRepoRoot),
      ]);
      const active = selectActiveFolder(state);
      if (active) candidates.add(active);
      const folders = [...candidates].filter(value => {
        const target = parseCloudWorkspaceKey(value);
        if (!target) return false;
        const doc = cloudWorkspaceDocument(target);
        return removed.has(value) || (doc ? !canReadCloudWorkspace(doc) : cloudWorkspaceCatalogConfirmed());
      });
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
      const interval = repairPending && !failed ? CATALOG_HINT_COALESCE_MS
        : catalogRefreshDelayMs(catalogEvents.active() && !failed, cloudCatalogNeedsFastRefresh());
      const delay = lastRefresh === undefined ? 0 : Math.max(0, lastRefresh + interval - performance.now());
      timer = window.setTimeout(refresh, Math.ceil(delay));
    };
    const refresh = (): Promise<void> => {
      if (refreshing) { refreshAgain = true; return flight ?? Promise.resolve(); }
      if (!canRefresh()) return Promise.resolve();
      window.clearTimeout(timer);
      timer = undefined;
      lastRefresh = performance.now();
      refreshing = true;
      const version = authVersion;
      const repair = repairPending;
      repairPending = false;
      const read = repair ? refreshCloudWorkspaceStreamSnapshot() : refreshCloudWorkspaceCatalog();
      flight = read.then(() => {
        failed = false;
        if (!alive || version !== authVersion) return;
        runtime()?.pruneCloudConnections();
        pruneChats();
      }).catch(() => {
        failed = true;
        if (repair) repairPending = true;
      }).finally(() => {
        refreshing = false; flight = undefined;
        // Asked again during this read: one more read, a short delay after it (never back to back).
        if (refreshAgain) {
          refreshAgain = false;
          if (timer !== undefined) window.clearTimeout(timer);
          timer = alive ? window.setTimeout(refresh, CATALOG_HINT_COALESCE_MS) : undefined;
          return;
        }
        // Not when it is read again at once, as after a change of the account during the read.
        if (alive) setCloudWorkspaceListsFailed(failed);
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
    const offFirst = watchFirstOrganization();
    let memberships = catalogMembershipKey(getTeamStoreState().me);
    const offOrganizations = subscribeOrganizationSnapshots(() => {
      const next = catalogMembershipKey(getTeamStoreState().me);
      if (next === memberships) return;
      memberships = next;
      lastRefresh = undefined;
      refresh();
      schedule();
    });
    let blurredAt = document.hasFocus?.() === false ? performance.now() : undefined;
    let hiddenAt = document.visibilityState === "hidden" ? performance.now() : undefined;
    const returned = (awaySince: number | undefined) => {
      const due = catalogFocusRefreshDue(catalogEvents.active(), awaySince, performance.now());
      if (due || (repairPending && !refreshing)) {
        if (!canRefresh()) { repairPending = true; return; }
        // Focus and visibility can arrive in either order, on either side of the read.
        if (blurredAt !== undefined) blurredAt = performance.now();
        hiddenAt = undefined;
        catalogEvents.catchUp();
      } else schedule();
    };
    const blur = () => { blurredAt ??= performance.now(); };
    const focus = () => {
      returned(blurredAt);
      blurredAt = undefined;
    };
    const visibility = () => {
      if (document.visibilityState === "hidden") {
        hiddenAt ??= performance.now();
        runtime()?.cancelSpeculativeWarmups();
        schedule();
      } else {
        returned(hiddenAt);
        hiddenAt = undefined;
      }
    };
    const initial = authVersion;
    void getSession().then(session => { if (initial === authVersion) install(session); }).catch(() => {});
    void cloudWorkspaceCapability().then(capability => {
      if (!alive) return;
      enabled = capability.enabled;
      setCloudWorkspaceListsRead(enabled);
      refresh();
    }).catch(() => { if (alive) setCloudWorkspaceListsRead(false); });
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("blur", blur);
    window.addEventListener("focus", focus);
    return () => {
      alive = false;
      if (timer !== undefined) window.clearTimeout(timer);
      offSchedule(); offRows(); offAuth(); offIdentity(); offOrganizations(); offFirst(); catalogEvents.stop(); stopAccountStream();
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("blur", blur);
      window.removeEventListener("focus", focus);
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
    // Only the selected workspace of a focused window starts (Conductor's keep-alive rule): an open that arrives
    // unfocused, such as a link handled in the background, waits for focus and lapses if the view changes first.
    let deferred: { key: string; by: CloudWakeBy } | undefined;
    const off = subscribeCloudWorkspaceOpens((target, wakeIntent, by) => {
      changed();
      const key = cloudWorkspaceKey(target), bridge = runtime();
      if (!bridge || !ownsView(key) || pending?.key === key || !hasCloudWorkspaceAccountAccess(target.organizationId) ||
          !canOpenCloudWorkspace(target) || !cloudWakeAllowed(cloudWorkspaceDocument(target), by, Date.now())) return;
      if (by !== "button" && document.hasFocus?.() === false) { deferred = { key, by }; return; }
      deferred = undefined;
      if (typeof by === "object" && !claimDraftWake(key, by.draft, Date.now())) return;
      cancel();
      const intent = { key, target, account: cloudCatalogGeneration(), owner: cloudWorkspaceOwnerGeneration(target),
        stopVersion: cloudWorkspaceStopVersion(target), controller: new AbortController() };
      pending = intent;
      void bridge.openWorkspace(target, { signal: intent.controller.signal, wakeIntent, ...(by === "open" ? {} : { reason: "interaction" }) })
        .then(() => { if (!intent.controller.signal.aborted && ownsView(key)) clearWorkbenchConnectionFailure(key); })
        .catch(error => { if (!intent.controller.signal.aborted && ownsView(key)) recordCloudOpenFailure(key, error); })
        .finally(() => { if (pending === intent) pending = undefined; });
    });
    const interact = (event: Event) => {
      if (!event.isTrusted || !(event.target instanceof Element)) return;
      if (event instanceof KeyboardEvent && !wakingKey(event)) return;
      // A find bar searches what is already on this computer.
      if (event.target.closest('[inert], [hidden], [aria-hidden="true"], [data-find-bar]')) return;
      const key = event.target.closest("[data-cloud-workspace-surface]")?.getAttribute("data-cloud-workspace-surface");
      if (!key || !ownsView(key)) return;
      const used = event.target.closest("[data-workspace-use]")?.getAttribute("data-workspace-use");
      if (used === "chat") {
        const target = parseCloudWorkspaceKey(key), doc = target && cloudWorkspaceDocument(target);
        // A keydown can delete text, move the cursor or be cancelled. The
        // composer reports actual insertions, including those without a key.
        if (doc?.wakesOnUseUntil !== undefined && (event instanceof KeyboardEvent ||
            (doc.status === "stopped" && (!doc.capabilities.canStart || startError(doc))))) return;
      }
      // Saving a file asks for the machine itself, however long it has slept.
      const saves = used === "tab" && event instanceof KeyboardEvent && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s";
      requestCloudWorkspaceOpen(key, saves ? "button" : used ? "use" : "look");
    };
    const focused = () => {
      const waited = deferred;
      deferred = undefined;
      if (waited && ownsView(waited.key)) requestCloudWorkspaceOpen(waited.key, waited.by);
    };
    window.addEventListener("focus", focused);
    const offSelection = useWorkspaceStore.subscribe(changed);
    const offCatalog = subscribeCloudWorkspaces(changed);
    document.addEventListener("visibilitychange", changed);
    document.addEventListener("pointerdown", interact, { capture: true, passive: true });
    document.addEventListener("keydown", interact, { capture: true, passive: true });
    return () => {
      cancel(); off(); offSelection(); offCatalog();
      window.removeEventListener("focus", focused);
      document.removeEventListener("visibilitychange", changed);
      document.removeEventListener("pointerdown", interact, true);
      document.removeEventListener("keydown", interact, true);
    };
  }, []);
  return null;
}
