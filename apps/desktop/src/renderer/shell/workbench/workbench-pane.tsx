// ──────────────────────────────────────────────────────────
// Workbench — primary tabs and optional docked terminals
// ──────────────────────────────────────────────────────────
// Files, Browser, and Terminal share the primary strip. Setup is seeded there
// for discovery; each terminal owns its own tab. A terminal can move into the
// resizable bottom panel independently. TerminalPanel owns one bounded xterm
// deck across both placements, while this component supplies its main host.
// Browsers and recent Files remain retained; dirty editors are never evicted.

import React, {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  useWorkbenchTabs,
  useActiveWorkbenchTabId,
  useWorkspaceDispatch,
  useWorkspaceStore,
} from "../../state/store";
import { workbenchScopeKey, selectWorkbench } from "../../state/workspace-store";
import { handleShortcut } from "../../state/shortcuts";
import { RetainedDesignDeck } from "./design-deck";
import { WorkbenchTabContent } from "./tab-content";
import { migrateDesignPresentation, shouldMountWorkbenchTab, type WorkbenchTab } from "./tab-model";
import {
  isWorkbenchEditorDirty,
  useWorkbenchDirtyEditorIds,
} from "./tabs/code-editor/editor-state";
import { SETUP_SUBTAB } from "../terminal/use-setup-control";
import { WorkbenchTabStrip } from "./tab-strip";
import { WorkbenchToggleButton } from "./toggle-button";
import { useTerminalStore } from "../terminal/terminal-store";
import { useWorkbenchFolder } from "./use-workbench-folder";
import { TerminalPanel } from "./tabs/terminal-tab";
import { availableWorkspaceTabs } from "./tab-capabilities";
import { useActiveWorkspace } from "../../state/use-active-workspace";
import {
  clearWorkspaceSettling,
  useWorkspaceSettling,
} from "../../state/pending-workspaces";
import { isLocalMainWorkspace } from "../../state/local-main-workspace";
import {
  invalidateWorkspaceFiles,
  loadWorkspaceFiles,
} from "../workspace-files-cache";
import { ZerosSpinner } from "../../shared/ui/loading";
import {
  armFreshWorkspaceChangesSwitch,
  disarmFreshWorkspaceChangesSwitch,
  shouldInitializeFreshWorkspace,
} from "./fresh-workspace";
import {
  clearFirstTerminalLanding,
  firstPanelKindOf,
  firstPanelOwner,
  observeFirstPanelChoice,
  peekFirstWorkbenchPanel,
  recordFirstWorkbenchPanel,
  requestFirstTerminalLanding,
} from "./first-panel";
import { useInstantViewSwitch } from "../../shared/ui/use-instant-view-switch";
import { DiffWorkerPoolProvider } from "./diff-worker-pool";
import { restoreScrollWithin } from "../scroll-memory";
import {
  useRetainedViewKeys,
  useRetainedViewKeySet,
  useStableRetainedViewOrder,
} from "../use-retained-view-keys";
import { PrStatusRow } from "../pr/pr-status-row";
import { useRepositoryRemote } from "../../features/repositories/use-repository-remote";
import { RepositorySwitcher, repositoryOriginUrl } from "./repository-switcher";
import { useBrowserFloatEntries } from "../../features/browser/browser-float-store";
import { activeBrowserDeckKeys, browserViewKey } from "./browser-deck-keys";
import { ActivityScope } from "../../shared/ui/loading/activity-scope";
import { cloudDesignTarget, cloudDesignVisible } from "../../platform/bridge/direct-design";
import { subscribeCloudWorkspaces } from "../../state/cloud-workspace-catalog";
import { isCloudWorkspace } from "../../platform/bridge/cloud-workspace-key";
import { adjacentNavigationIndex, navigationShortcutBlocked, type NavigationDirection } from "../../shared/lib/navigation-shortcuts";
import { hasShortcutPriorityClaim } from "../../features/agent/shortcut-priority";

import { popoverBoundaryProps } from "@/renderer/shared/ui/popover-boundary";
import { Surface } from "@/renderer/shared/ui/layout/surface";
import { observePullRequestAppearance } from "./pr-appearance";
// Proportional columns (2026-07-17): workbench grows by `(1 - ratio)·100`,
// the complement of conversation pane's `--zeros-column-2-ratio` grow factor (see
// CONVERSATION_DEFAULT_WIDTH_CLS in conversation/conversation-pane.tsx) — so a window
// resize/maximize is shared between the two columns in proportion
// instead of flowing entirely into workbench. `flex-basis: 0` lets the
// grow factors decide the split; `min-w-[200px]` floors it. The ×100
// scale keeps the grow sum ≥ 1 so workbench absorbs ALL the remainder
// when conversation pane freezes at its 2400px cap on ultrawide windows (bare
// 0..1 factors leave an empty gap at the right edge there). No top inset
// (2026-07-12): the h-10 header is the column's full 0..40px title strip, like
// repository panel and conversation pane. Flush (2026-11-09, as on 2026-07-11):
// the column runs to the window's right and bottom edges, and its `border-l`
// is the one seam against conversation pane, the line that pane's resize
// handle runs along.
const WORKBENCH_PANE_CLS =
  "border-border1 relative flex min-h-0 min-w-[200px] flex-col overflow-hidden border-l bg-bg1 [flex:calc((1_-_var(--zeros-column-2-ratio,0.5))*100)_1_0px]";
/** Everything under the header, flush under it. Rendered as a canvas Surface,
 *  which paints bg1 and binds --surface-border to border1 for what sits
 *  inside. */
const WORKBENCH_BODY_CLS = "flex min-h-0 flex-1 flex-col overflow-hidden";
/** Bound rich File/diff DOM while making the common recent-tab path instant. */
const MAX_RETAINED_WORKBENCH_VIEWS = 6;
/** Iframes are expensive, so preserve the recent cross-workspace working set
 * instead of tying their lifetime to the currently selected worktree. */
const MAX_RETAINED_BROWSER_VIEWS = 8;

interface BrowserViewTarget {
  scope: string;
  tab: WorkbenchTab;
}

/** A renderer-wide, bounded iframe deck. Keeping this subscription below the
 * main Workbench component means a hidden workspace's title/URL update does not
 * rerender the active tab strip or source surfaces. */
function RetainedBrowserDeck({
  activeId,
  surfaceActive,
}: {
  activeId: string | null;
  surfaceActive: boolean;
}) {
  const workbenchByScope = useWorkspaceStore((state) => state.workbenchByScope);
  const activeScope = useWorkspaceStore(workbenchScopeKey);
  const floatEntries = useBrowserFloatEntries(activeScope);
  const targets = useMemo(() => {
    const next = new Map<string, BrowserViewTarget>();
    for (const [scope, slice] of Object.entries(workbenchByScope)) {
      for (const tab of slice.tabs) {
        if (tab.type !== "browser") continue;
        next.set(browserViewKey(scope, tab.id), { scope, tab });
      }
    }
    return next;
  }, [workbenchByScope]);
  const availableKeys = useMemo(() => new Set(targets.keys()), [targets]);
  const currentBrowserKeys = useMemo(() => {
    const scopeKeys: string[] = [];
    for (const [key, target] of targets) {
      if (target.scope === activeScope) scopeKeys.push(key);
    }
    return activeBrowserDeckKeys({
      scopeKeys,
      availableKeys,
      activeScope,
      activeId,
      floats: floatEntries,
    });
  }, [activeId, activeScope, availableKeys, floatEntries, targets]);
  const retainedKeys = useRetainedViewKeySet(
    currentBrowserKeys,
    MAX_RETAINED_BROWSER_VIEWS,
    availableKeys,
  );
  // MRU order controls eviction only. Rendering that order directly would
  // physically move a keyed iframe whenever the active tab changes; Chromium
  // reloads a browsing context when its DOM node moves. Keep already-mounted
  // siblings fixed so A → B → A preserves JS, forms, media, and scroll.
  const renderedKeys = useStableRetainedViewOrder(retainedKeys);

  return renderedKeys.map((key) => {
    const target = targets.get(key);
    if (!target) return null;
    const isActive =
      surfaceActive &&
      target.scope === activeScope &&
      target.tab.id === activeId;
    return (
      <RetainedBrowserView
        key={key}
        scope={target.scope}
        tab={target.tab}
        active={isActive}
      />
    );
  });
}

const RetainedBrowserView = React.memo(function RetainedBrowserView({
  scope,
  tab,
  active,
}: {
  scope: string;
  tab: WorkbenchTab;
  active: boolean;
}) {
  return (
    <div
      // A hidden iframe still re-lays-out its guest document on every size
      // change; the freeze pin (resize-gesture-freeze.ts) keeps retained
      // browser views frozen during seam drags so only the visible one pays.
      {...(!active ? { inert: "", "data-zeros-resize-freeze": "" } : {})}
      className={[
        "absolute inset-0 flex min-h-0 min-w-0 flex-col overflow-hidden",
        active
          ? "pointer-events-auto visible opacity-100"
          : "pointer-events-none invisible opacity-0",
      ].join(" ")}
      aria-hidden={!active}
    >
      <WorkbenchTabContent tab={tab} active={active} scope={scope} />
    </div>
  );
});

// Header: h-10 is the shared chrome-band height, so its content centers at y=20
// — the same midline as the conversation column's chat strip (h-10 too, since
// 2026-09-01) and the app sidebar's title band. That parity is load-bearing: the
// workbench expand control lives in THIS row while the panel is open and in the
// chat strip's trailing slot while it is collapsed, and it must not shift as
// ownership changes hands. It stays borderless: second-row chrome owns any
// separator it needs (Files' viewer toolbar or a created PR's framed status row).
// The tab row ends on a 1px border1 separator above the open tab.
const WORKBENCH_HEADER_CLS = "border-border1 flex h-10 shrink-0 items-center gap-1 border-b pr-2";

// Workbench fills the height terminal panel leaves. The seam resizer enforces a usable
// pixel floor while dragging; min-h-0 lets flex resize it without overflow.
const WORKBENCH_CONTENT_CLS =
  "flex min-h-0 flex-1 flex-col overflow-hidden bg-bg1";

// ── "Setting up workspace" — the settling window for a fresh create ────────
// While a just-created workspace's surface assembles, both tab rows are
// replaced by a loading row each ("Setting up workspace" + spinner); the real
// strips/tabs mount together in one reveal once the first data is in. The
// window opens before navigation (markWorkspaceSettling in the create surfaces)
// and closes here only after the authoritative workspace row lands and its file
// index either resolves or fails. A timed-out create remains gated until exact
// engine reads confirm publication or rollback.
const SETTLING_SAFETY_TIMEOUT_MS = 8_000;

function SettingUpRow({ grow }: { grow?: boolean }) {
  // Deliberately NO header/tab strip — during setup the row is just a calm
  // centered loader with the label under it (spec: no Open file/Changes/
  // Review strip, no Setup/Run/Terminal strip, nothing else).
  return (
    <div
      className={[
        "bg-bg1 flex min-h-0 flex-col items-center justify-center gap-3 overflow-hidden",
        grow ? "flex-1" : "border-border1 h-[45%] shrink-0 border-t",
      ].join(" ")}
      role="status"
      aria-live="polite"
    >
      <ZerosSpinner size={24} label="Setting up workspace" />
      <span className="text-fg1 text-sm font-medium">Setting up workspace</span>
    </div>
  );
}

// Workbench can unmount when the whole column is collapsed. Keep the creation
// one-shot at module lifetime so re-expanding within the freshness window does
// not erase a resize/tab choice the user made after the initial landing.
const initializedFreshWorkspaceIds = new Set<string>();
/** Distinguishes a workspace created by this live renderer from one restored by
 * an app restart that happens to be less than 30 seconds after its creation. */
const workbenchSessionStartedAt =
  typeof performance !== "undefined" && Number.isFinite(performance.timeOrigin)
    ? performance.timeOrigin
    : Date.now();

interface WorkbenchPaneProps {
  /** Provided by app-shell — toggles workbench visibility. Rendered in the
   *  header. */
  onToggleWorkbench: () => void;
  /** False while the persistent workspace route is hidden behind Home. */
  surfaceActive?: boolean;
  /** Keep the view deck mounted but out of layout while Workbench is closed. */
  collapsed?: boolean;
  /** The workspace route is showing, even with Workbench collapsed. Defaults to
   *  `surfaceActive`. */
  workspaceActive?: boolean;
}

const noSubscription = () => () => {};

export function WorkbenchPane({
  onToggleWorkbench,
  surfaceActive = true,
  collapsed = false,
  workspaceActive = surfaceActive,
}: WorkbenchPaneProps) {
  const allTabs = useWorkbenchTabs();
  const [terminalHost, setTerminalHost] = useState<HTMLDivElement | null>(null);
  const persistedActiveId = useActiveWorkbenchTabId();
  const workbenchSlice = useWorkspaceStore(selectWorkbench);
  const scope = useWorkspaceStore(workbenchScopeKey);
  const dirtyEditorIds = useWorkbenchDirtyEditorIds();
  // The Changes tab's PR status row and the Review tab share one condition:
  // the active workspace has a PR. Tracked here for the creation-moment
  // auto-focus below.
  const { workspace: activeWorkspace, project: activeProject, repositoryWorkspace } =
    useActiveWorkspace();
  const { remoteUrl: reviewRemoteUrl } = useRepositoryRemote(
    activeProject?.repoRoot, activeProject?.originUrl ?? null, surfaceActive && !collapsed,
  );
  const cloudFolder = isCloudWorkspace(activeWorkspace?.path) ? activeWorkspace?.path : undefined;
  const subscribeCloud = cloudFolder && surfaceActive ? subscribeCloudWorkspaces : noSubscription;
  const previewKey = React.useSyncExternalStore(
    subscribeCloud,
    () => cloudFolder ? cloudDesignTarget(cloudFolder)?.key : undefined,
  );
  const cloudDesign = React.useSyncExternalStore(
    subscribeCloud,
    () => !!cloudFolder && cloudDesignVisible(cloudFolder),
  );
  const tabs = useMemo(
    () => availableWorkspaceTabs(allTabs, activeProject, reviewRemoteUrl, cloudDesign),
    [allTabs, activeProject, reviewRemoteUrl, cloudDesign],
  );
  const storedActiveId = activeWorkspace
    ? migrateDesignPresentation(workbenchSlice, activeWorkspace.kind === "design" ? "design" : "code").activeId
    : persistedActiveId;
  const refreshWorkspaceId = activeWorkspace
    ? isLocalMainWorkspace(activeWorkspace)
      ? activeWorkspace.repoRoot
      : activeWorkspace.id
    : null;
  // A workspace of several repositories: its current repository's pull request.
  const prNumber = repositoryWorkspace?.prNumber ?? null;

  // Re-validate the stored active id against the tab list: a stale id (including
  // a removed tab) falls back to the first File tab, then
  // Changes, rather than a dead pane.
  const activeId = tabs.some((t) => t.id === storedActiveId)
    ? storedActiveId
    : (tabs.find((t) => t.type === "files")?.id ??
      tabs.find((t) => t.type === "changes")?.id ??
      tabs[0]?.id ??
      null);
  const activeWorkbenchTab = tabs.find((tab) => tab.id === activeId) ?? null;
  // Changes and Review are retained simultaneously, but their branch chrome
  // must have ONE owner. Mounting PrStatusRow inside both bodies gave each tab
  // an independent React snapshot; whichever tab refreshed last could disagree
  // with the other until its next request settled. Keeping one row above the
  // retained deck makes the status/action identity continuous across the hop.
  // Review with a pull request draws Git status and PR status itself
  // (Overview), so it has one Merge; without one it keeps the row's target
  // branch and Create PR.
  const showSharedPrStatusRow =
    !!activeWorkspace &&
    !isLocalMainWorkspace(activeWorkspace) &&
    (activeWorkbenchTab?.type === "changes" ||
      (activeWorkbenchTab?.type === "review" && prNumber == null));
  // Recent clean File views join the always-retained Browser/source surfaces;
  // this preserves tree/editor layout without mounting an unbounded tab set.
  const availableWorkbenchIds = useMemo(
    () => new Set(tabs.map((tab) => tab.id)),
    [tabs],
  );
  const workbenchIdsToRetain = useRetainedViewKeys(
    activeId,
    MAX_RETAINED_WORKBENCH_VIEWS,
    availableWorkbenchIds,
  );

  const workbenchRef = useRef<HTMLDivElement | null>(null);
  // The docked terminal panel sizes against the body it lives in.
  const bodyRef = useRef<HTMLDivElement | null>(null);

  // Collapse hides the whole column with display:none, which clamps every
  // scroller inside to 0 (unlike the visibility-hidden retention pattern the
  // tab decks use). On expand, hand registered scrollers (changes list,
  // review body, file viewers) their offsets back before the frame paints.
  const prevCollapsedRef = useRef(collapsed);
  useLayoutEffect(() => {
    const wasCollapsed = prevCollapsedRef.current;
    prevCollapsedRef.current = collapsed;
    if (wasCollapsed && !collapsed) restoreScrollWithin(workbenchRef.current);
  }, [collapsed]);

  const dispatch = useWorkspaceDispatch();
  useLayoutEffect(() => {
    if (activeWorkspace && !workbenchSlice.designPresentationMigrated) {
      dispatch({ type: "MIGRATE_DESIGN_PRESENTATION", scope, kind: activeWorkspace.kind === "design" ? "design" : "code" });
    }
  }, [activeWorkspace, dispatch, scope, workbenchSlice.designPresentationMigrated]);

  // ── Auto-focus the Review tab when a PR is CREATED ──────────────────
  // The moment the in-view workspace's prNumber flips null → number, reveal
  // the PR: activate the pinned Review tab (the full review surface; the
  // Changes tab's PR status row lights up on its own) — unless the user is
  // mid-work in workbench: any interaction (click / scroll / typing) in the
  // last few seconds, or unsaved editor changes, suppresses the yank. Only a
  // LIVE transition counts: the first sight of a workspace that already has a
  // PR (boot, workspace switch) is not a creation.
  const { folderKey, chatCwd } = useWorkbenchFolder();
  useInstantViewSwitch(
    surfaceActive ? `${folderKey}:${activeId ?? "empty"}` : "workbench:hidden",
    workbenchRef,
  );

  // ── Settling: fresh-create loading rows ──────────────────────────────────
  // The create surface flags the announced worktree path before navigation;
  // the flag is checked against both the workspace row's path and the chat cwd
  // (they are the same string for a fresh create, but the cwd exists in
  // renderer state before the authoritative workspace-list row lands).
  const workspacePath = activeWorkspace?.path ?? null;
  const settlingByPath = useWorkspaceSettling(workspacePath);
  const settlingByCwd = useWorkspaceSettling(chatCwd ?? null);
  const settling = settlingByPath || settlingByCwd;
  const settlingFolder = settlingByPath
    ? workspacePath
    : settlingByCwd
      ? (chatCwd ?? null)
      : null;
  // The reveal requires the workspace ROW to have landed (create RPC resolved
  // + list refetched): settling begins at click time against an announced path,
  // so a premature files read could resolve empty/missing before checkout.
  const settlingRowLanded =
    !!settlingFolder && workspacePath === settlingFolder;
  useEffect(() => {
    if (!settling || !settlingFolder || !settlingRowLanded) return;
    let cancelled = false;
    const reveal = () => {
      if (cancelled) return;
      cancelled = true;
      // Clear every key the flag might live under (path vs cwd spelling).
      clearWorkspaceSettling(settlingFolder);
      if (workspacePath) clearWorkspaceSettling(workspacePath);
      if (chatCwd) clearWorkspaceSettling(chatCwd);
    };
    // Ready = the workspace's file index landed (the slowest first paint in
    // workbench); the timeout guarantees the reveal even if that load fails.
    // Drop any snapshot warmed against the pre-checkout missing path first —
    // serving it would reveal an empty file tree for a populated worktree.
    invalidateWorkspaceFiles(settlingFolder);
    void loadWorkspaceFiles(settlingFolder).then(reveal, reveal);
    const timer = window.setTimeout(reveal, SETTLING_SAFETY_TIMEOUT_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [settling, settlingFolder, settlingRowLanded, workspacePath, chatCwd]);
  const reviewTabId = useMemo(
    () => tabs.find((t) => t.type === "review")?.id ?? null,
    [tabs],
  );
  const reviewTabIdRef = useRef(reviewTabId);
  reviewTabIdRef.current = reviewTabId;
  const lastWorkbenchInteractionRef = useRef(0);
  const markWorkbenchInteraction = () => {
    lastWorkbenchInteractionRef.current = Date.now();
    disarmFreshWorkspaceChangesSwitch(scope);
  };
  const seenPrByWorkspace = useRef(new Map<string, number | null>());
  // The current repository's key: its pull request number is that repository's.
  const prWatchKey = repositoryWorkspace?.id ?? activeWorkspace?.id ?? null;
  useEffect(() => {
    if (!prWatchKey) return;
    if (!observePullRequestAppearance(seenPrByWorkspace.current, prWatchKey, prNumber)) return; // not a live null → PR flip
    const WORKBENCH_IDLE_MS = 10_000;
    if (Date.now() - lastWorkbenchInteractionRef.current < WORKBENCH_IDLE_MS)
      return;
    if (isWorkbenchEditorDirty()) return;
    if (reviewTabIdRef.current) {
      dispatch({ type: "ACTIVATE_WORKBENCH_TAB", id: reviewTabIdRef.current });
    }
  }, [prWatchKey, prNumber, dispatch]);

  // ── New-workspace defaults: Open file + Setup in primary tabs ────────────────────────────
  // A newly-created workspace may reuse stale persisted UI state if its path was
  // used before, so defaults are asserted once after BOTH its createdAt and cwd
  // arrive: workbench is reset to Open file / Changes / Review with Open file active;
  // Setup has its own primary tab and no terminal is docked. Keep the saved
  // panel height for this workspace.
  useEffect(() => {
    if (!activeWorkspace) return;
    const id = activeWorkspace.id;
    if (initializedFreshWorkspaceIds.has(id)) return;
    const createdAt = activeWorkspace.createdAt;
    if (typeof createdAt !== "number" || !Number.isFinite(createdAt)) return;
    if (
      !shouldInitializeFreshWorkspace({
        createdAt,
        sessionStartedAt: workbenchSessionStartedAt,
      })
    ) {
      initializedFreshWorkspaceIds.add(id);
      return;
    }
    // Wait for the real workspace cwd. Marking the id before it arrives would
    // write Setup under the temporary "~" fallback and never retry.
    if (!chatCwd) return;
    initializedFreshWorkspaceIds.add(id);
    const firstPanel = peekFirstWorkbenchPanel(firstPanelOwner(activeWorkspace));
    if (firstPanel === "terminal") requestFirstTerminalLanding(scope);
    else clearFirstTerminalLanding(scope);
    dispatch({ type: "RESET_WORKBENCH_TABS", firstPanel });
    if (firstPanel === "files") armFreshWorkspaceChangesSwitch(scope);
    useTerminalStore.getState().setActiveTerminalTab(folderKey, SETUP_SUBTAB);
  }, [activeWorkspace, chatCwd, folderKey, scope, dispatch]);

  // Remember Files vs terminal for this owner's next new workspace. Watch the
  // stored id, not the validated one: a tab hidden until its project loads
  // briefly falls back to Files, which is not a choice.
  const activeOrganizationId = activeWorkspace?.organizationId;
  const activePlacement = activeWorkspace?.placement;
  const activePath = activeWorkspace?.path;
  const firstPanelOwnerKey = useMemo(
    () =>
      activePath === undefined
        ? null
        : firstPanelOwner({
            organizationId: activeOrganizationId,
            placement: activePlacement,
            path: activePath,
          }),
    [activeOrganizationId, activePlacement, activePath],
  );
  const lastActiveRef = useRef<{ scope: string; id: string | null } | null>(null);
  useEffect(() => {
    const previous = lastActiveRef.current;
    const next = { scope, id: storedActiveId };
    lastActiveRef.current = next;
    // Closing the active tab or losing its terminal selects a neighbour automatically.
    if (previous?.id && previous.id !== storedActiveId && !allTabs.some(tab => tab.id === previous.id)) return;
    const kind = observeFirstPanelChoice(
      previous,
      next,
      allTabs.find((tab) => tab.id === storedActiveId),
    );
    if (kind && firstPanelOwnerKey) recordFirstWorkbenchPanel(firstPanelOwnerKey, kind);
  }, [scope, storedActiveId, allTabs, firstPanelOwnerKey]);

  useEffect(() => {
    if (!surfaceActive || collapsed || settling) return;
    const step = (direction: NavigationDirection) => () => {
      const selected = selectWorkbench(useWorkspaceStore.getState()).activeId;
      const current = tabs.findIndex(tab => tab.id === selected);
      const index = adjacentNavigationIndex(tabs.length,
        current < 0 ? tabs.findIndex(tab => tab.id === activeId) : current,
        direction, true);
      if (index !== null) dispatch({ type: "ACTIVATE_WORKBENCH_TAB", id: tabs[index].id, scope });
    };
    const controller = new AbortController();
    const handler = (event: KeyboardEvent) => {
      if (tabs.length === 0 || hasShortcutPriorityClaim() || navigationShortcutBlocked(event)) return;
      const state = useWorkspaceStore.getState();
      if (state.activePage !== "workspace" || workbenchScopeKey(state) !== scope) return;
      if (
        handleShortcut(event, "previous-side-tab", step(-1), controller.signal) ||
        handleShortcut(event, "next-side-tab", step(1), controller.signal)
      ) {
        event.stopPropagation();
      }
    };
    window.addEventListener("keydown", handler, true);
    return () => {
      controller.abort();
      window.removeEventListener("keydown", handler, true);
    };
  }, [activeId, collapsed, dispatch, scope, settling, surfaceActive, tabs]);

  // Browser iframes live in the renderer-wide bounded deck below. Pinned source
  // views stay alive here. The active File is mounted normally; any OTHER dirty
  // File remains alive invisibly until it is saved or closed. Clean inactive
  // File tabs stay lazy, avoiding N editors doing work on every filesystem
  // refresh just to preserve state they do not have.
  const retainedWorkbenchSet = new Set(workbenchIdsToRetain);
  const mountedTabs = tabs.filter(
    (tab) =>
      tab.type !== "browser" &&
      tab.type !== "design" &&
      tab.type !== "terminal" &&
      (retainedWorkbenchSet.has(tab.id) ||
        shouldMountWorkbenchTab(tab, activeId, dirtyEditorIds)),
  );

  return (
    // The capture handlers feed the PR-auto-focus idle guard (pointer/scroll/
    // typing anywhere in workbench = "user is busy here"); events inside the
    // browser tab's iframe don't bubble out, but the iframe keeps its state
    // across a tab switch anyway.
    <DiffWorkerPoolProvider>
      <ActivityScope.Provider value={folderKey && !isCloudWorkspace(folderKey) ? surfaceActive && !collapsed : undefined}>
      <div
        ref={workbenchRef}
        data-zeros-column-3=""
        {...popoverBoundaryProps}
        {...(collapsed ? { inert: "" } : {})}
        className={WORKBENCH_PANE_CLS}
        style={collapsed ? { display: "none" } : undefined}
        aria-hidden={collapsed}
        data-zeros-root=""
        onPointerDownCapture={markWorkbenchInteraction}
        onWheelCapture={markWorkbenchInteraction}
        onKeyDownCapture={markWorkbenchInteraction}
      >
        {settling ? (
          // Fresh create still assembling: BOTH tab rows are replaced by a
          // "Setting up workspace" loading row — no Open file/Changes/Review
          // strip, no Setup/Run/Terminal strip — then everything mounts at
          // once when the settling flag clears (see the reveal effect above).
          // The header band stays, empty, so the body holds its place
          // through the reveal.
          <div data-tauri-drag-region className={WORKBENCH_HEADER_CLS} aria-hidden="true" />
        ) : (
            // Primary File / Design / Changes / Review / Browser / Terminal tabs.
            <div
              data-testid="workbench-header"
              className={WORKBENCH_HEADER_CLS}
            >
              <div className="h-full min-w-0 flex-1">
                <WorkbenchTabStrip
                  tabs={tabs}
                  activeId={activeId}
                  onReselect={tab => {
                    const kind = firstPanelKindOf(tab);
                    if (kind && firstPanelOwnerKey) recordFirstWorkbenchPanel(firstPanelOwnerKey, kind);
                  }}
                  folderKey={folderKey}
                  workspaceId={refreshWorkspaceId}
                />
              </div>
              <WorkbenchToggleButton
                workbenchCollapsed={false}
                onToggle={onToggleWorkbench}
              />
            </div>
        )}
        {/* One body for both states. It stays mounted through the reveal, so
            the docked terminal's resizer finds it attached when the panel
            mounts: React attaches a parent's ref only after its children's
            layout effects, and a body mounting with the panel would leave
            the stored height unapplied. */}
        <Surface
          ref={bodyRef}
          kind="canvas"
          className={WORKBENCH_BODY_CLS}
          data-workbench-body=""
        >
          {settling ? (
            <>
              <SettingUpRow grow />
              <SettingUpRow />
            </>
          ) : (
            <>
              <div className={WORKBENCH_CONTENT_CLS}>
                {showSharedPrStatusRow && (
                  <PrStatusRow
                    workspace={repositoryWorkspace}
                    originUrl={repositoryOriginUrl(activeWorkspace, repositoryWorkspace, activeProject?.originUrl ?? null)}
                    active={surfaceActive && !collapsed}
                    leading={<RepositorySwitcher workspace={activeWorkspace} active={surfaceActive && !collapsed} />}
                  />
                )}
                <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
                  <RetainedDesignDeck
                    cloudPreviewKey={previewKey}
                    workspace={activeWorkspace}
                    folder={folderKey}
                    active={surfaceActive && !collapsed && activeWorkbenchTab?.type === "design"}
                  />
                  {/* Pinned sources and active/dirty File surfaces stay mounted;
                    only the active tab is visible. */}
                  {mountedTabs.map((tab) => {
                    const isActive =
                      surfaceActive && !collapsed && tab.id === activeId;
                    return (
                      <div
                        key={tab.id}
                        // Retained-but-hidden tab bodies (diff views, editors)
                        // are pinned during seam drags so only the active tab
                        // re-lays-out per frame. See resize-gesture-freeze.ts.
                        {...(!isActive
                          ? { inert: "", "data-zeros-resize-freeze": "" }
                          : {})}
                        className={[
                          "absolute inset-0 flex min-h-0 min-w-0 flex-col overflow-hidden",
                          isActive
                            ? "pointer-events-auto visible opacity-100"
                            : "pointer-events-none invisible opacity-0",
                        ].join(" ")}
                        aria-hidden={!isActive}
                      >
                        <WorkbenchTabContent
                          tab={tab}
                          active={isActive}
                          scope={folderKey}
                        />
                      </div>
                    );
                  })}
                  <div
                    ref={setTerminalHost}
                    {...(activeWorkbenchTab?.type !== "terminal" ||
                    !surfaceActive ||
                    collapsed
                      ? { inert: "" }
                      : {})}
                    aria-hidden={
                      activeWorkbenchTab?.type !== "terminal" ||
                      !surfaceActive ||
                      collapsed
                    }
                    className={
                      activeWorkbenchTab?.type === "terminal" &&
                      surfaceActive &&
                      !collapsed
                        ? "absolute inset-0 flex min-h-0 min-w-0 flex-col overflow-hidden"
                        : "pointer-events-none invisible absolute inset-0 flex min-h-0 min-w-0 flex-col overflow-hidden"
                    }
                  />
                  <RetainedBrowserDeck
                    activeId={activeId}
                    surfaceActive={surfaceActive && !collapsed}
                  />
                </div>
              </div>
              <TerminalPanel
                folderKey={folderKey}
                chatCwd={chatCwd}
                surfaceActive={surfaceActive && !collapsed}
                hotkeysActive={workspaceActive}
                workbenchHost={terminalHost}
                containerRef={bodyRef}
              />
            </>
          )}
        </Surface>
      </div>
      </ActivityScope.Provider>
    </DiffWorkerPoolProvider>
  );
}
