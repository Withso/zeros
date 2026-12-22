import { Tooltip } from "../../../shared/ui/primitives/tooltip";
import { isRemoteDestinationValue } from "../../../state/remote-destination";
// ──────────────────────────────────────────────────────────
// Setup tab — workbench terminal panel's pinned Setup tab
// ──────────────────────────────────────────────────────────
//
// A small state machine over the workspace's setup command (`scripts.setup`,
// e.g. `pnpm install`), rendered from `workspace.setupInfo`:
//   • loading                 → centered spinner (never flash an empty state
//                               before the first fetch resolves).
//   • no script configured    → illustration + "Add setup script" (opens
//                               Settings → Scripts) + "Write with agent" +
//                               one-line description.
//   • script, never ran       → illustration + "Run setup" + description.
//   • starting (no output yet)→ centered "Starting setup…" spinner.
//   • running                 → live output + a "Stop setup" button.
//   • finished (live log)     → output + a filled outcome badge ("Setup
//                               complete" / "Setup failed" / "Setup stopped")
//                               + "Rerun setup" (only with a setup command;
//                               the submodule fetch logs here without one).
//                               A failed run adds "Fix with agent".
//                               The complete/failed badge
//                               auto-dismisses 15s after the user has VIEWED
//                               the tab (the countdown waits for the visit).
//   • finished (no log — an   → the empty layout with "Run setup again" (and
//                               "Fix with agent" when it failed), a
//     app restart dropped the   "Last run …" description, and the outcome
//     in-memory buffer)         badge bottom-right. The result is durable even
//                               though the streamed log is not.
//
// BOTH surfaces run through the engine's SetupManager now: a real WORKTREE
// resolves everything from its workspace row (state persisted across
// restarts), and the TRUNK / "main" — the synthetic `local:<repoSlug>`
// workspace with no engine row — passes its repoRoot so the run executes in
// the repo root with in-memory state. Same view, same status language
// (see apps/desktop/src/engine/git/setup-runner.ts).
// ──────────────────────────────────────────────────────────

import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
  type ForwardedRef,
  type ReactNode,
} from "react";
import { Terminal as XTerm } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { FileCode, RotateCw, Square, SquarePlay } from "lucide-react";

import {
  workspaceSetupInfo,
  workspaceRerunSetup,
  workspaceStopSetup,
  type Workspace,
  type WorkspaceSetupInfo,
} from "../../../platform/git";
import { cn } from "../../../shared/ui/cn";
import { Button } from "../../../shared/ui";
import { Badge } from "../../../shared/ui/primitives";
import { toast } from "../../../shared/ui/primitives/elements";
import { useWorkspaceDispatch, useWorkspaceStore } from "../../../state/store";
import { useActiveWorkspace } from "../../../state/use-active-workspace";
import {
  documentIsVisible,
  useDocumentActive,
} from "../../../state/use-document-active";
import { isLocalMainWorkspace } from "../../../state/local-main-workspace";
import { acknowledgeSetupFailure } from "../../../state/setup-failure-acknowledgements";
import { useProjects } from "../../../state/use-projects";
import { useBridge } from "../../../platform/bridge/use-bridge";
import { repoPageViewForSection } from "../../../features/repositories/repo-page";
import { requestCloudEnvironmentSettings } from "../../../features/settings/environment-selection";
import { parseCloudWorkspaceKey } from "../../../platform/bridge/cloud-workspace-key";
import { cloudWorkspaceDocument } from "../../../state/cloud-workspace-catalog";
import { useAppThemeRevision } from "../../../shared/theme/use-theme-variant";
import { ZerosSpinner } from "@/renderer/shared/ui/loading";
import { createTerminalResizeScheduler } from "../../terminal/terminal-resize-scheduler";
import { isUsableTerminalDimensions } from "../../terminal/terminal-dimensions";
import { useWorkbenchStatusSource } from "../tab-status";
import { setupStatusAction } from "./setup-status-action";
import { buildFixSetupPrompt, buildWriteSetupPrompt } from "./setup-agent-prompts";
import { composerChatFor } from "./review-model";
import { Inline } from "@/renderer/shared/ui/layout/inline";
import { Stack } from "@/renderer/shared/ui/layout/stack";
import { EmptyState } from "@/renderer/shared/ui/layout/empty-state";

/** How often to re-pull the setup buffer while a run is live. The buffer is the
 *  source of truth; we delta-append, so polling is exact (no dup/gap). */
const LIVE_POLL_MS = 900;

/** A run outcome — every terminal state the outcome badge can show. */
export type SetupOutcome = "passed" | "failed" | "stopped";

/** True for a FINISHED run's state (running/null excluded). The single home of
 *  this list — the badge, the restored-outcome layout, and the tab dot
 *  (terminal-tab.tsx) all narrow through it. */
export function isSetupOutcome(
  state: WorkspaceSetupInfo["state"],
): state is SetupOutcome {
  return state === "passed" || state === "failed" || state === "stopped";
}

/** Resolve a CSS token to a concrete color (xterm can't read CSS vars). Returns
 *  undefined when unavailable so xterm falls back to its built-in default — same
 *  pattern as terminal-session-view's resolveTerminalTheme (no hex literals). */
function resolveToken(token: string): string | undefined {
  try {
    const v = getComputedStyle(document.documentElement)
      .getPropertyValue(token)
      .trim();
    return v || undefined;
  } catch {
    return undefined;
  }
}

export interface SetupViewHandle {
  /** Reuse the view's runner, output reset, busy guard, and error handling. */
  run(): Promise<void>;
}

/** Terminal panel's Setup view. Both a real worktree AND the trunk /
 *  "main" render the same engine-backed runner — the trunk (which has no
 *  engine workspace row) passes its repoRoot so the engine runs setup in the
 *  repo root itself, with the identical status language.
 *  `visible` = the user is actually LOOKING at this view (Terminal pane
 *  active + Setup sub-tab selected); it gates the outcome badge's 15s
 *  auto-dismiss countdown. */
export const SetupView = forwardRef<
  SetupViewHandle,
  {
    workspace: Workspace | null;
    visible: boolean;
    onBusyChange(workspaceId: string, busy: boolean): void;
  }
>(function SetupView({ workspace, visible, onBusyChange }, ref) {
  const openScripts = useOpenScriptsSettings();
  const askAgent = useAskAgentInComposer(workspace?.id ?? "");
  const active = useDocumentActive(visible);
  // The Setup view is one of the workspace's workbench status sources.
  useWorkbenchStatusSource({ error: null, pending: false }, workspace?.id);
  // On screen, a failed setup has been seen: the sidebar row stops saying so.
  const failedWorkspaceId = active && workspace?.setupState === "failed" ? workspace.id : null;
  useEffect(() => {
    if (failedWorkspaceId) acknowledgeSetupFailure(failedWorkspaceId);
  }, [failedWorkspaceId]);
  if (!workspace) return <SetupLoading />;
  return (
    <WorkspaceSetup
      // Remount on workspace switch so the xterm + buffer cursor reset cleanly.
      key={workspace.id}
      workspaceId={workspace.id}
      // Only the trunk needs the explicit repoRoot fallback; a real worktree
      // must keep resolving from its row (a deleted row should error, not
      // silently run setup at the repo root).
      repoRoot={
        isLocalMainWorkspace(workspace) ? workspace.repoRoot : undefined
      }
      visible={active}
      onAddSetupScript={openScripts}
      onAskAgent={askAgent}
      controlRef={ref}
      onBusyChange={onBusyChange}
    />
  );
});

let askAgentCounter = 0;

/** Put a brief into the active chat's composer for the person to review and
 *  send, the way a failing check's "Add to chat" does. Never sends. */
function useAskAgentInComposer(workspaceId: string): (text: string) => void {
  const dispatch = useWorkspaceDispatch();
  const chatId = useWorkspaceStore((s) => composerChatFor(s.chats, s.activeChatId));
  return useCallback(
    (text: string) => {
      if (!chatId) {
        toast.info("Open a chat to ask an agent.");
        return;
      }
      askAgentCounter += 1;
      dispatch({
        type: "ENQUEUE_COMPOSER_APPEND",
        append: { id: `setup-agent-${workspaceId}-${askAgentCounter}`, text, chatId, source: "manual" },
      });
    },
    [chatId, dispatch, workspaceId],
  );
}

/** Open the active repo's settings (default: the legacy "scripts" section,
 *  mapped to Environment alongside "run-actions"). Repo settings live on the
 *  repository page — this lands on the requested section's
 *  view in the page toggle. When the repo can't be resolved to a project,
 *  fall back to global Settings. */
export function useOpenScriptsSettings(section = "scripts"): () => void {
  const dispatch = useWorkspaceDispatch();
  const { workspace, repository } = useActiveWorkspace();
  const { projects } = useProjects();
  const repoRoot = workspace?.repoRoot ?? null;
  const workspaceId = workspace?.id;
  const repositoryName = repository?.repository;
  return useCallback(() => {
    if (section === "environment") {
      const cloud = parseCloudWorkspaceKey(workspaceId);
      const doc = cloud && cloudWorkspaceDocument(cloud);
      if (doc && requestCloudEnvironmentSettings(doc, repositoryName)) {
        dispatch({ type: "SET_ACTIVE_PAGE", page: "settings" });
        return;
      }
    }
    const projectId = repoRoot
      ? projects.find((p) => p.repoRoot === repoRoot)?.id
      : undefined;
    if (projectId) {
      dispatch({
        type: "OPEN_REPO_PAGE",
        projectId,
        view: repoPageViewForSection(section || "scripts"),
      });
    } else {
      dispatch({ type: "SET_ACTIVE_PAGE", page: "settings" });
    }
  }, [dispatch, projects, repoRoot, section, workspaceId, repositoryName]);
}

function WorkspaceSetup({
  workspaceId,
  repoRoot,
  visible,
  onAddSetupScript,
  onAskAgent,
  controlRef,
  onBusyChange,
}: {
  workspaceId: string;
  /** Set ONLY for the trunk / "main" (no engine row) — lets the setup ops
   *  resolve the repo's command and run in the repo root. */
  repoRoot?: string;
  /** The user is viewing this tab (drives the badge auto-dismiss countdown). */
  visible: boolean;
  /** Open Settings → Scripts (shown when the repo has no setup command). */
  onAddSetupScript: () => void;
  /** Put a setup brief into the composer (Write with agent / Fix with agent). */
  onAskAgent: (text: string) => void;
  controlRef: ForwardedRef<SetupViewHandle>;
  onBusyChange(workspaceId: string, busy: boolean): void;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const mountedRef = useRef(false);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const xtermRef = useRef<XTerm | null>(null);
  const resizeSchedulerRef = useRef<ReturnType<
    typeof createTerminalResizeScheduler
  > | null>(null);
  const refetchRequestRef = useRef<Promise<void> | null>(null);
  // A state-change broadcast that lands during an in-flight snapshot must earn
  // one trailing exact-key read. Plain concurrent readers still share the
  // current request; only a real invalidation queues another generation.
  const refetchQueuedRef = useRef(false);
  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      refetchQueuedRef.current = false;
    };
  }, []);
  // Keep the exact rendered prefix: a hidden rerun can replace the full buffer
  // without this observer ever seeing the intermediate empty snapshot.
  const renderedLogRef = useRef("");
  const [info, setInfo] = useState<WorkspaceSetupInfo | null>(null);
  const [readFailure, setReadFailure] = useState<unknown>(null);
  const [readPending, setReadPending] = useState(false);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const updateBusy = useCallback(
    (next: boolean) => {
      busyRef.current = next;
      setBusy(next);
      onBusyChange(workspaceId, next);
    },
    [onBusyChange, workspaceId],
  );
  const bridge = useBridge();

  // Pull the buffer + state and append only an exact extension. A replacement
  // (even one of equal or greater length) resets the grid + cursor.
  const refetch = useCallback(
    (ensureLatest = false): Promise<void> => {
      const active = () =>
        mountedRef.current && visibleRef.current && documentIsVisible();
      if (!active()) return Promise.resolve();
      const existing = refetchRequestRef.current;
      if (existing) {
        if (ensureLatest) refetchQueuedRef.current = true;
        return existing;
      }
      const request = (async () => {
        setReadPending(true);
        do {
          if (!active()) return;
          refetchQueuedRef.current = false;
          let next: WorkspaceSetupInfo;
          try {
            next = await workspaceSetupInfo({ workspaceId, repoRoot });
          } catch (error) {
            if (!active()) return;
            // Bridge not ready / transient — keep showing what we have. A real
            // invalidation that arrived during the failed read still gets its
            // trailing attempt; otherwise the first-snapshot retry handles it.
            if (refetchQueuedRef.current) continue;
            setReadFailure(error);
            return;
          }
          // A hidden/retired surface neither paints this response nor starts a
          // trailing invalidation. Reveal requests a fresh exact-key snapshot.
          if (!active()) return;
          // An invalidation or reveal supersedes this snapshot. Preserve the
          // confirmed buffer until the trailing exact-key read completes.
          if (refetchQueuedRef.current) continue;
          const term = xtermRef.current;
          if (term) {
            if (!next.log.startsWith(renderedLogRef.current)) {
              term.reset();
              renderedLogRef.current = "";
            }
            if (next.log.length > renderedLogRef.current.length) {
              term.write(next.log.slice(renderedLogRef.current.length));
              renderedLogRef.current = next.log;
            }
          }
          setInfo(next);
          setReadFailure(null);
        } while (refetchQueuedRef.current);
      })().finally(() => {
        if (mountedRef.current) setReadPending(false);
        if (refetchRequestRef.current === request) {
          refetchRequestRef.current = null;
        }
      });
      refetchRequestRef.current = request;
      return request;
    },
    [workspaceId, repoRoot],
  );
  useWorkbenchStatusSource(
    {
      error: readFailure,
      pending: readPending,
      primary: true,
      hasContent: info !== null,
      retry: () => refetch(true),
    },
    workspaceId,
  );

  // Setup may start/finish outside this component: automatic setup after a
  // branch workspace is created, or a control action from another connected
  // client. Subscribe only while this retained surface is visible, filter by
  // the exact managed workspace when the event is scoped, and pull the full
  // log/state snapshot. Rowless trunk broadcasts intentionally omit ids.
  useEffect(() => {
    if (!visible) return;
    const off = bridge?.on("DB_CHANGED", (msg) => {
      const change = msg as { kinds?: unknown; workspaceIds?: unknown };
      if (
        !Array.isArray(change.kinds) ||
        !change.kinds.includes("setup")
      ) {
        return;
      }
      const changedWorkspaceIds = Array.isArray(change.workspaceIds)
        ? change.workspaceIds.filter(
            (id): id is string => typeof id === "string",
          )
        : [];
      if (
        changedWorkspaceIds.length > 0 &&
        !changedWorkspaceIds.includes(workspaceId)
      ) {
        return;
      }
      void refetch(true);
    });
    return () => off?.();
  }, [bridge, refetch, visible, workspaceId]);

  // Mount the xterm once. The visible effect below owns the initial read too.
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const term = new XTerm({
      fontFamily:
        'ui-monospace, "Geist Mono", "SF Mono", Menlo, Consolas, monospace',
      fontSize: 12,
      // Same rationale as terminal-session-view: scrollback is resident
      // memory per mounted terminal; setup logs rarely need more than a
      // couple thousand lines of history.
      scrollback: 2_000,
      disableStdin: true, // read-only log
      cursorStyle: "underline",
      cursorBlink: false,
      // The setup PTY is a real TTY → output already has CRLF; don't re-convert
      // (matches terminal-session-view; convertEol:true would double the \r).
      convertEol: false,
      theme: {
        background: resolveToken("--bg1"),
        foreground: resolveToken("--fg1"),
      },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);
    xtermRef.current = term;
    const doFit = () => {
      if (!visibleRef.current) return;
      const proposed = fit.proposeDimensions();
      if (
        !isUsableTerminalDimensions(proposed) ||
        (proposed.cols === term.cols && proposed.rows === term.rows)
      ) {
        return;
      }
      try {
        fit.fit();
      } catch {
        /* not yet sized */
      }
    };
    doFit();
    // Setup used to run `fit()` synchronously for every ResizeObserver
    // notification. Unlike a normal box measurement, xterm fit reflows its
    // scrollback buffer; that hot loop was the visible terminal-panel jerk in
    // the reported screenshots. Share the same settled scheduler as shells.
    const scheduler = createTerminalResizeScheduler(doFit);
    resizeSchedulerRef.current = scheduler;
    const ro = new ResizeObserver(() => {
      if (visibleRef.current) scheduler.request();
    });
    ro.observe(host);
    return () => {
      ro.disconnect();
      scheduler.dispose();
      if (resizeSchedulerRef.current === scheduler) {
        resizeSchedulerRef.current = null;
      }
      term.dispose();
      xtermRef.current = null;
      renderedLogRef.current = "";
    };
  }, [refetch]);

  // While a run is live, poll the buffer for new output + the terminal state.
  useEffect(() => {
    if (!visible || info?.state !== "running") return;
    const id = window.setInterval(() => void refetch(), LIVE_POLL_MS);
    return () => window.clearInterval(id);
  }, [visible, info?.state, refetch]);

  // The initial fetch can fail while the engine bridge is still coming up
  // (refetch swallows the error). Without a retry the tab would sit on the
  // loading spinner forever — the live poll above only starts once a
  // "running" snapshot has landed. Retry until the first snapshot arrives.
  useEffect(() => {
    if (!visible || info) return;
    const id = window.setInterval(() => void refetch(), 2_000);
    return () => window.clearInterval(id);
  }, [visible, info, refetch]);

  // A hidden retained setup does no polling. On reveal, catch up the complete
  // log/state once and fit the already-mounted grid to its real bounds.
  useEffect(() => {
    if (!visible) return;
    // A pre-hide read may still be pending. Sharing it alone would miss setup
    // invalidations received while unsubscribed, so coalesce one trailing read.
    void refetch(true);
    // This also marks the scheduler dirty when dragging the collapsed row
    // open, guaranteeing one exact release-time fit even if ResizeObserver
    // coalesces away the visibility geometry change.
    resizeSchedulerRef.current?.flush();
  }, [visible, refetch]);

  // Re-resolve the xterm colors when the concrete app theme flips. xterm holds concrete values, not CSS vars, so
  // the mount-time resolve goes stale without this. Runs once at mount too,
  // which is a harmless re-set of the same values.
  //
  // useLayoutEffect (not useEffect): applyTheme() sets data-theme on <html>
  // synchronously inside the store's refresh(), so the whole app re-themes in
  // the same commit. A post-paint useEffect would re-resolve this terminal a
  // frame LATER — a visible flash of the old background against the flipped app
  // (the "switches very lately" report). Running pre-paint (the token values are
  // already live) lands it in the same frame; refresh() repaints the grid now.
  const themeRevision = useAppThemeRevision();
  useLayoutEffect(() => {
    const term = xtermRef.current;
    if (!term) return;
    term.options.theme = {
      background: resolveToken("--bg1"),
      foreground: resolveToken("--fg1"),
    };
    try {
      term.refresh(0, Math.max(0, term.rows - 1));
    } catch {
      /* not laid out yet — the mount effect paints the initial theme */
    }
  }, [themeRevision]);

  const run = useCallback(async () => {
    if (busyRef.current) return;
    updateBusy(true);
    try {
      const res = await workspaceRerunSetup({ workspaceId, repoRoot });
      if (!res.hasCommand) {
        toast.error("No setup command configured for this repo.");
        return;
      }
      // Reset the grid for the fresh run, then start tracking it.
      xtermRef.current?.reset();
      renderedLogRef.current = "";
      await refetch(true);
    } catch (err) {
      toast.error(
        `Couldn't run setup: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      updateBusy(false);
    }
  }, [refetch, workspaceId, repoRoot, updateBusy]);

  useImperativeHandle(controlRef, () => ({ run }), [run]);

  const stop = useCallback(async () => {
    if (busyRef.current) return;
    updateBusy(true);
    try {
      await workspaceStopSetup({ workspaceId, repoRoot, ...(info?.operationId && { operationId: info.operationId }) });
      await refetch(true);
    } catch (err) {
      toast.error(
        `Couldn't stop setup: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      updateBusy(false);
    }
  }, [refetch, workspaceId, repoRoot, updateBusy, info?.operationId]);

  const state = info?.state ?? null;
  const hasLog = !!info && info.log.length > 0;
  const canRun = parseCloudWorkspaceKey(workspaceId) === null && !info?.blocked;
  const action = setupStatusAction({ state, hasLog, hasCommand: info?.hasCommand, canRun });
  const outcome: SetupOutcome | null = isSetupOutcome(state) ? state : null;

  // A NEW run resets this workspace's badge dismissal — its outcome deserves
  // its own 15s, even if the fresh log happens to match a dismissed key.
  useEffect(() => {
    if (state === "running") dismissedBadgeByWorkspace.delete(workspaceId);
  }, [state, workspaceId]);

  // The complete/failed badge auto-dismisses 15s after the user has VIEWED it;
  // "stopped" stays — it's the only explanation of a log with no result.
  const dismissKey =
    hasLog && outcome && outcome !== "stopped"
      ? `${outcome}:${info.log.length}`
      : null;
  const badgeVisible = useAutoDismissBadge(
    workspaceId,
    dismissKey,
    visible && hasLog,
  );

  return (
    <div className="relative flex size-full min-h-0 min-w-0 flex-col overflow-hidden">
      {/* The xterm is always mounted (so writes land); the empty overlay covers
          it until there's output. */}
      <div
        className={cn(
          // FitAddon reads width/height from xterm's immediate parent but only
          // subtracts padding from xterm's own element. Under the app-wide
          // border-box sizing, host padding is included in those dimensions,
          // so it lives here and the measured child is the exact content area.
          "size-full min-h-0 min-w-0 overflow-hidden px-2 py-1",
          hasLog ? "opacity-100" : "opacity-0",
        )}
      >
        <div
          ref={hostRef}
          className="size-full min-h-0 min-w-0 overflow-hidden"
        />
      </div>

      {!hasLog && (
        <div className="absolute inset-0">
          {!info ? (
            // First paint — never flash an empty state before the state is known.
            <SetupLoading />
          ) : !info.hasCommand && isRemoteDestinationValue(workspaceId) ? (
            <SetupEmptyLayout icon={FileCode} action={null} description="No setup script on this computer." />
          ) : info.blocked ? (
            <SetupRunEmpty busy={false} blocked={info.blocked} />
          ) : !info.hasCommand ? (
            <SetupAddEmpty
              onAdd={onAddSetupScript}
              onWrite={() => onAskAgent(buildWriteSetupPrompt())}
            />
          ) : state === "running" || busy ? (
            // Run accepted but no output yet (auto-run on a fresh worktree, or
            // the user just pressed Run) — an honest "starting" beat.
            <SetupStarting />
          ) : outcome ? (
            // The last run's result survived a restart; the streamed log didn't.
            <SetupLastRunEmpty
              outcome={outcome}
              busy={busy}
              onRun={canRun ? run : undefined}
              onFix={() => onAskAgent(buildFixSetupPrompt({ command: info.command, log: "" }))}
            />
          ) : (
            <SetupRunEmpty busy={busy} onRun={canRun ? run : undefined} />
          )}
        </div>
      )}

      {/* Status cluster, bottom-right: a running run gets ONE action ("Stop
          setup") — rendered even before the first output byte, so a silent or
          hung command is still cancelable from the "Starting setup…" state; a
          finished log gets the outcome badge + "Rerun setup". */}
      {(hasLog || state === "running") && (
        <div className="absolute right-3 bottom-3 flex items-center gap-2">
          {action === "stop" && info?.mayStop !== false ? (
            <SetupActionButton
              busy={busy}
              onClick={() => void stop()}
              label="Stop setup"
              icon="stop"
            />
          ) : (
            <>
              {outcome && (outcome === "stopped" || badgeVisible) && (
                <SetupStatusBadge outcome={outcome} />
              )}
              {outcome === "failed" && (
                <Button
                  variant="secondary"
                  onClick={() => onAskAgent(buildFixSetupPrompt({ command: info?.command ?? null, log: info?.log ?? "" }))}
                >
                  Fix with agent
                </Button>
              )}
              {action === "rerun" && (
                <SetupActionButton
                  busy={busy}
                  onClick={() => void run()}
                  label="Rerun setup"
                  icon="rerun"
                />
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}

// ── Outcome badge + auto-dismiss ──────────────────────────

const BADGE_DISMISS_MS = 15_000;

/** The LAST dismissed outcome badge per workspace (`<outcome>:<log length>`
 *  identifies one finished run). Module-level — NOT component state — because
 *  this view unmounts on every sub-tab switch, and a dismissed badge must not
 *  reappear when the user comes back. One slot per workspace (only one badge
 *  exists at a time), so the map stays O(workspaces). */
const dismissedBadgeByWorkspace = new Map<string, string>();
const MAX_DISMISSED_SETUP_BADGES = 128;

function rememberDismissedSetupBadge(workspaceId: string, key: string): void {
  dismissedBadgeByWorkspace.delete(workspaceId);
  dismissedBadgeByWorkspace.set(workspaceId, key);
  while (dismissedBadgeByWorkspace.size > MAX_DISMISSED_SETUP_BADGES) {
    const oldest = dismissedBadgeByWorkspace.keys().next().value as
      | string
      | undefined;
    if (oldest === undefined) break;
    dismissedBadgeByWorkspace.delete(oldest);
  }
}

/** True while the badge for `key` should show. The 15s countdown runs only
 *  while `counting` (the user is actually viewing the tab) — if setup finishes
 *  while they're elsewhere, the badge waits for their visit. `key` null = no
 *  dismissable badge (returns false). */
function useAutoDismissBadge(
  workspaceId: string,
  key: string | null,
  counting: boolean,
): boolean {
  const [, bump] = useReducer((c: number) => c + 1, 0);
  useEffect(() => {
    if (!key || !counting) return;
    if (dismissedBadgeByWorkspace.get(workspaceId) === key) return;
    const id = window.setTimeout(() => {
      rememberDismissedSetupBadge(workspaceId, key);
      bump();
    }, BADGE_DISMISS_MS);
    return () => window.clearTimeout(id);
  }, [workspaceId, key, counting]);
  return key != null && dismissedBadgeByWorkspace.get(workspaceId) !== key;
}

const BADGE_LABEL: Record<SetupOutcome, string> = {
  passed: "Setup complete",
  failed: "Setup failed",
  stopped: "Setup stopped",
};

/** Outcome badge — the tinted status pair, no icon. Green for a pass; red
 *  for failed AND stopped (per the state-catalog reference — a neutral yellow
 *  for "stopped" is a one-variant change here). */
export function SetupStatusBadge({ outcome }: { outcome: SetupOutcome }) {
  return (
    <Badge
      variant={outcome === "passed" ? "success" : "failure"}
      className="select-none"
    >
      {BADGE_LABEL[outcome]}
    </Badge>
  );
}

// ── Status-cluster action button (Stop / Rerun) ───────────

function SetupActionButton({
  busy,
  onClick,
  label,
  icon,
}: {
  busy: boolean;
  onClick: () => void;
  label: string;
  icon: "rerun" | "stop";
}) {
  return (
    <Button variant="secondary" disabled={busy} onClick={onClick}>
      {busy ? (
        <ZerosSpinner size={16} />
      ) : icon === "stop" ? (
        <Square />
      ) : (
        <RotateCw />
      )}
      {label}
    </Button>
  );
}

// ── Loading / starting states ─────────────────────────────

/** First-paint cover — the state isn't known yet, so say nothing (no
 *  "No setup output yet" flash for a workspace whose setup already passed). */
function SetupLoading() {
  return <div className="h-full min-h-0" aria-busy="true" />;
}

/** The run has been accepted but the first output byte hasn't landed yet —
 *  the only indicator is this centered beat (no bottom-right pill). */
function SetupStarting() {
  return (
    <Stack
      gap={3}
      align="center"
      justify="center"
      className="h-full min-h-0 px-6 text-center"
    >
      <ZerosSpinner size={20} />
      <div className="text-fg2 text-xs">Starting setup…</div>
    </Stack>
  );
}

// ── Empty states (icon → Setup → one line → action) ────

/** Every Setup state is the shared titled empty state. */
function SetupEmptyLayout({
  icon,
  action,
  description,
}: {
  icon: typeof FileCode;
  action: ReactNode;
  description: string;
}) {
  return (
    <EmptyState icon={icon} title="Setup" action={action}>
      {description}
    </EmptyState>
  );
}

/** "Run setup" empty state — a setup script exists but nothing has run yet
 *  this session and no prior result is on record. */
function SetupRunEmpty({ busy, onRun, blocked }: { busy: boolean; onRun?: () => void; blocked?: string }) {
  return (
    <SetupEmptyLayout
      icon={SquarePlay}
      action={onRun || blocked ? (
        <Tooltip label={blocked}>
          <Button variant="secondary" disabled={busy} aria-disabled={blocked ? true : undefined} onClick={blocked ? undefined : onRun}>
            Run setup
          </Button>
        </Tooltip>
      ) : null}
      description={onRun || blocked ? "Run the setup script." : "Setup runs when the workspace is created."}
    />
  );
}

const LAST_RUN_COPY: Record<SetupOutcome, string> = {
  passed: "Last run finished successfully.",
  failed: "Last run failed.",
  stopped: "Last run was stopped before it finished.",
};

/** Post-restart summary — the durable outcome survived, the streamed log
 *  didn't. The line is the summary, so no badge repeats it. */
function SetupLastRunEmpty({
  outcome,
  busy,
  onRun,
  onFix,
}: {
  outcome: SetupOutcome;
  busy: boolean;
  /** Omitted where setup cannot be run again (cloud). */
  onRun?: () => void;
  onFix: () => void;
}) {
  return (
    <SetupEmptyLayout
      icon={SquarePlay}
      action={
        <Inline gap={2} align="center">
          {onRun && (
            <Button
              variant="secondary"
              disabled={busy}
              onClick={() => onRun()}
            >
              <RotateCw />
              Run setup again
            </Button>
          )}
          {outcome === "failed" && (
            <Button variant="secondary" onClick={() => onFix()}>
              Fix with agent
            </Button>
          )}
        </Inline>
      }
      description={LAST_RUN_COPY[outcome]}
    />
  );
}

/** "Add setup script" empty state — the repo has no `scripts.setup`. The button
 *  opens Settings → Scripts (see useOpenScriptsSettings). */
function SetupAddEmpty({ onAdd, onWrite }: { onAdd: () => void; onWrite: () => void }) {
  return (
    <SetupEmptyLayout
      icon={FileCode}
      action={
        <Inline gap={2} align="center">
          <Button variant="secondary" onClick={() => onAdd()}>
            Add setup script
          </Button>
          <Button variant="secondary" onClick={() => onWrite()}>
            Write with agent
          </Button>
        </Inline>
      }
      description="Runs when a worktree is created, to install dependencies."
    />
  );
}
