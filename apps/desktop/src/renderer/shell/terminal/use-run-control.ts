// ──────────────────────────────────────────────────────────
// useRunControl — the repo's run ACTIONS (multi-run)
// ──────────────────────────────────────────────────────────
//
// Shared by per-action terminal views, sidebar controls, and the native Run
// shortcut. Resolves the repo's `[[scripts.run_actions]]`
// (with the legacy single `scripts.run` migrated to one default "run" action
// at read time — see @zeros/protocol/run-actions), filters them to this OS, and
// owns start/stop/focus per action.
//
// Starting goes through the ENGINE (workspace.startRun): the engine resolves
// the action's command from settings by id, spawns it as the PTY's foreground
// process (one-shot `zsh -l -c`, so the exit code is honest — RunManager),
// and this hook then ATTACHES a terminal-store session to the deterministic
// per-(folder, action) id (`runSessionId`) so TerminalSessionView reattaches
// to the live engine PTY. A repeat start of a live action just refocuses it.
// Starting reveals the action in its current tab or bottom-panel placement.

import { isRemoteDestinationValue } from "../../state/remote-destination";
import { triggerGitRefresh } from "../use-git-refresh-key";
import { useRemoteRuns } from "./remote-run";
import { useCallback, useMemo } from "react";
import {
  filterRunActionsForPlatform,
  normalizeRunPlatform,
  parseRunActions,
  runSessionId,
  type RunAction,
} from "../../platform/workspace-run-identity";

import { useActiveWorkspace } from "../../state/use-active-workspace";
import { isLocalMainWorkspace } from "../../state/local-main-workspace";
import { useResolvedSettings } from "../../features/settings/use-settings";
import { isCloudWorkspace } from "../../platform/bridge/cloud-workspace-key";
import { ptyKill } from "../../platform/pty";
import { workspaceStartRun, workspaceStopRun } from "../../platform/git";
import { toast } from "../../shared/ui/primitives/elements";
import { useTerminalStore } from "./terminal-store";
import { openWorkbenchTerminal } from "../workbench/open-terminal";
import { recordWorkspaceActivity } from "../../state/workspace-store";
import { recordLastRunAction } from "./last-run-action";
import { clearRunPending, setRunPending } from "./run-pending-store";

/** This renderer's platform in the run-actions vocabulary (mac/linux/win),
 *  or null when undetectable (then no action is filtered out). */
function currentRunPlatform() {
  if (typeof navigator === "undefined") return null;
  return normalizeRunPlatform(
    `${navigator.platform ?? ""} ${navigator.userAgent ?? ""}`,
  );
}

/** Read + normalize the repo's run actions out of resolved settings. Empty
 *  array when none configured → no Run controls anywhere. */
export function readRunActions(
  resolved: ReturnType<typeof useResolvedSettings>["resolved"],
): RunAction[] {
  return parseRunActions(resolved?.effective.scripts);
}

export interface RunControl {
  /** Platform-eligible actions, normalized (exactly one isDefault). Empty =
   *  the repo defines no run actions → the Run sub-tab shows its "Add run
   *  action" state. */
  remote?: import("../../platform/bridge/remote-panel-scripts").RemoteRuns;
  actions: RunAction[];
  /** True once `actions` reflects RESOLVED settings on a runnable surface —
   *  false while settings are still loading (or there's no chat/workspace),
   *  when an empty list means "unknown", not "none configured". Gates the
   *  add-script empty state AND the stale-session cleanup so neither fires
   *  off a not-yet-loaded snapshot. */
  actionsReady: boolean;
  actionsError: string | null;
  /** The ⌘R action (null when `actions` is empty). */
  defaultAction: RunAction | null;
  /** The deterministic session id for one action's run terminal. */
  runIdFor(actionId: string): string;
  /** Start (or focus, when already live) one action — engine-spawned, then
   *  attached as this folder's run terminal + focused as the active sub-tab. */
  startRun(actionId?: string): void;
  /** Stop one action's live run (records "stopped", not "failed"). */
  stopRun(actionId: string): void;
}

export function useRunControl(
  folderKey: string,
  chatCwd: string | undefined,
  visible = true,
  selected?: string,
): RunControl {
  const { workspace: activeWs } = useActiveWorkspace();
  const paired = isRemoteDestinationValue(folderKey) || isRemoteDestinationValue(activeWs?.id);
  const remote = useRemoteRuns(paired && visible && activeWs?.id === folderKey ? folderKey : null, selected);
  // Resolve from the checkout so private workspace overrides compose with
  // live repository defaults, matching the engine command selection.
  const { resolved, error: actionsError } = useResolvedSettings(
    activeWs?.path || activeWs?.repoRoot || folderKey || undefined, undefined, !paired,
  );
  // Gated on a real chat folder — a chatless surface has no runnable workspace.
  const actions = useMemo(
    () =>
      paired ? (remote?.value?.available ?? []).map(({ actionId, name, oneShot }) => ({ id: actionId, name, oneShot, command: "" } as RunAction)) :
      chatCwd && activeWs
        ? filterRunActionsForPlatform(
            readRunActions(resolved),
            isCloudWorkspace(folderKey) ? "linux" : currentRunPlatform(),
          )
        : [],
    [chatCwd, activeWs, resolved, folderKey, paired, remote],
  );
  const actionsReady = paired ? !!remote?.value : !!chatCwd && !!activeWs && resolved != null;
  const defaultAction = useMemo(
    () => actions.find((a) => a.isDefault) ?? actions[0] ?? null,
    [actions],
  );

  const workspaceId = activeWs?.id ?? "";
  // Only the trunk needs the explicit repoRoot fallback (no engine row); a
  // real worktree resolves from its row (same contract as the setup ops).
  const repoRoot =
    activeWs && isLocalMainWorkspace(activeWs) ? activeWs.repoRoot : undefined;

  const createSession = useTerminalStore((s) => s.createSession);
  const forceCloseSession = useTerminalStore((s) => s.forceCloseSession);

  const runIdFor = useCallback(
    (actionId: string) => (folderKey ? runSessionId(folderKey, actionId) : ""),
    [folderKey],
  );

  const startRun = useCallback(
    (actionId?: string) => {
      const action = actionId
        ? actions.find((a) => a.id === actionId)
        : defaultAction;
      if (!action || !folderKey || !workspaceId) return;
      if (remote?.value?.blocked) return void toast.error(remote.value.blocked);
      const sessionId = runSessionId(folderKey, action.id);
      // Publish navigation at click time. The engine response only attaches
      // its exact session, so a later tab/workspace selection always wins.
      openWorkbenchTerminal(folderKey, {
        terminalId: sessionId,
        title: action.name,
      });
      recordWorkspaceActivity(folderKey);
      const start = async (confirmation?: string) => {
        setRunPending(sessionId, "starting");
        try {
          const res = await workspaceStartRun({
            workspaceId,
            repoRoot,
            actionId: action.id,
            confirmation,
            sessionId,
          });
          if (res.confirmation) {
            toast.info("Stop the other workspace’s run?", {
              description: "This repository runs one workspace at a time.",
              action: { label: "Stop and start", onClick: () => void start(res.confirmation) },
            });
            return;
          }
          if (!res.hasCommand) {
            toast.error(`No command configured for "${action.name}".`);
            return;
          }
          // Nothing spawned: a Stop (or the archive reaper) landed while the
          // engine was still resolving the run's env. Creating the tab anyway
          // would attach it to a PTY that does not exist, find no buffered log to
          // replay, and render an instantly-"(exited)" blank pane — immediately
          // after the user pressed Stop.
          if (res.cancelled) return;
          if (paired) { triggerGitRefresh(folderKey); return; }
          recordLastRunAction(workspaceId, action.id);
          // An EXITED session is force-dropped first so the recreate re-mounts
          // and reattaches to the fresh engine PTY (closeSession would refuse
          // to drop a folder's last tab); an ALIVE one is reused (focused); a
          // never-started one is created. Either way createSession sets the
          // terminal panel's active tab = the run id.
          const existing = useTerminalStore
            .getState()
            .sessions.find((s) => s.id === sessionId);
          if (existing && !existing.alive) forceCloseSession(sessionId);
          createSession(
            folderKey,
            null,
            undefined,
            sessionId,
            false,
            action.name,
          );
        } catch (err) {
          toast.error(
            `Couldn't start ${action.name}: ${err instanceof Error ? err.message : String(err)}`,
          );
        } finally {
          clearRunPending(sessionId, "starting");
        }
      };
      void start();
    },
    [
      actions,
      defaultAction,
      folderKey,
      workspaceId,
      repoRoot,
      forceCloseSession, paired, remote,
      createSession,
    ],
  );

  const stopRun = useCallback(
    (actionId: string) => {
      if (!folderKey) return;
      const sessionId = runSessionId(folderKey, actionId);
      if (paired) {
        const latest = remote?.value?.available.find(action => action.actionId === actionId)?.latest;
        if (!latest?.mayStop) return;
        void workspaceStopRun({ workspaceId, sessionId, actionId, operationId: latest.operationId })
          .catch(error => toast.error(String(error))).finally(() => triggerGitRefresh(folderKey));
        return;
      }
      // Cleared by the next status read that no longer shows the run live
      // (useRunStatuses): a cloud kill answers before the VM reports the exit.
      setRunPending(sessionId, "stopping");
      void (isCloudWorkspace(folderKey) ? ptyKill({ sessionId }) : workspaceStopRun({ workspaceId, sessionId })).catch((err) => {
        clearRunPending(sessionId, "stopping");
        toast.error(
          `Couldn't stop the run: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    },
    [folderKey, workspaceId, remote, paired],
  );

  return {
    actions,
    actionsReady,
    actionsError: paired ? remote?.error ?? null : actionsError,
    remote: remote?.value,
    defaultAction,
    runIdFor,
    startRun,
    stopRun,
  };
}
