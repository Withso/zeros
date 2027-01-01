// ──────────────────────────────────────────────────────────
// Auto-update notifications (renderer orchestration)
// ──────────────────────────────────────────────────────────
//
// Owns ALL user-facing update UX. Mounted once at the app root, ABOVE the
// AuthGate (AppShell) so the staged-update toast can appear on every screen.
// Checking/downloading is main-process-owned and continues with no window.
// useAnyAgentRunning reads a global zustand store, so no provider is needed:
//
//   • A persistent "New update available" toast (See changes · [Restart when
//     idle] · Restart) only after the platform installer confirms staging.
//     Deferred restarts wait for agents, Local setup and Local run actions.
//     The General preference can arm this automatically for staged updates.
//   • Dismissing (×) suppresses the toast and re-surfaces it after
//     RESHOW_INTERVAL_MS. An update installs only from Restart (or the
//     automatic preference), never on an ordinary quit.
//   • The macOS "Check for Updates" menu item (menu-check-for-updates event)
//     runs a manual check and, when nothing's newer, shows a "You're up to
//     date!" toast. When it finds an update still downloading, the same toast
//     shows "Downloading update" with its percent until it is ready. Background
//     downloads stay silent.
//
// The actual download/install lives in apps/desktop/electron/updater.ts; this is just the
// view. Under `pnpm dev` (no packaged main) the updater no-ops, so a manual
// check always reports "up to date" and the pending toast never appears.
// ──────────────────────────────────────────────────────────

import { useCallback, useEffect, useRef, useState, type ReactElement } from "react";

import {
  isElectron,
  nativeInvoke,
  nativeListen,
} from "@/renderer/platform/runtime";
import { openChangelog } from "./changelog";
import { useUpdater } from "@/renderer/platform/updater";
import { useDocumentActive } from "@/renderer/state/use-document-active";
import {
  anyAgentHasActiveWork,
  useAnyAgentRunning,
  useSessionsStore,
} from "@/renderer/features/agent/sessions-store";
import {
  getRestartAutomaticallyOnUpdate,
  useRestartAutomaticallyOnUpdate,
} from "../settings/update-settings";
import {
  dismissUpdateToast,
  pressUpdateToast,
  showUpdateToast,
  toast,
} from "@/renderer/shared/ui/primitives/elements";
import { useRequiredUpdateStore } from "./required-update-state";
import { RequiredUpdateScreen } from "./required-update-screen";
import { readLocalWork, useLocalWork, type LocalWork } from "./local-setup-activity";
import { mergeClientUpgradeRequired } from "../../../../shared/client-compatibility";
import { onUpdateCheckRequest } from "./update-actions";
import { downloadPercent } from "./download-progress";

// How long to suppress the toast after the user dismisses it (×): re-surfacing
// every hour just nags — a few hours strikes the balance. Tune freely.
const RESHOW_INTERVAL_MS = 4 * 60 * 60 * 1000;

// Require the app to stay continuously idle this long before a deferred
// "Restart when idle" fires, so a brief gap between turns doesn't restart
// mid-task.
const IDLE_GRACE_MS = 30 * 1000;
const SETUP_WAIT_POLL_MS = 5 * 1000;
const SETUP_WAIT_LIMIT_MS = 5 * 60 * 1000;
// The automatic preference restarts only once nobody has touched the Mac for
// this long, so updates land while the user is away rather than mid-task.
const USER_AWAY_SECONDS = 10 * 60;

/** An unreadable idle time counts as activity: the restart waits for the next read. */
async function readUserIdleSeconds(): Promise<number> {
  try {
    const seconds = await nativeInvoke<unknown>("system_idle_time");
    return typeof seconds === "number" && Number.isFinite(seconds) && seconds >= 0 ? seconds : 0;
  } catch {
    return 0;
  }
}

const LOCAL_WORK_ACTIVITY: Record<LocalWork, { running: string; still: string; withAgents: string }> = {
  setup: { running: "Setup script running", still: "Setup still running", withAgents: "Agents and setup running" },
  run: { running: "Run action running", still: "Run action still running", withAgents: "Agents and run action running" },
  "setup and run": {
    running: "Setup and run action running",
    still: "Setup and run action still running",
    withAgents: "Agents, setup and run action running",
  },
};

export function UpdateNotifications(): ReactElement | null {
  const { status, install } = useUpdater();
  const anyAgentRunning = useAnyAgentRunning() || (status.kind === "ready" && !!status.agentsWorking);
  const restartAutomatically = useRestartAutomaticallyOnUpdate();
  const storedRequired = useRequiredUpdateStore((state) => state.required);
  const required = status.required ? mergeClientUpgradeRequired(storedRequired, status.required) : storedRequired;

  useEffect(() => {
    if (status.required) useRequiredUpdateStore.getState().requireUpdate(status.required);
  }, [status.required]);

  // 0 = not suppressed. Otherwise the epoch-ms until which the toast is hidden.
  const [suppressedUntil, setSuppressedUntil] = useState(0);
  const [restartWhenIdle, setRestartWhenIdle] = useState<"idle" | "setup" | null>(null);
  const [startingRestart, setStartingRestart] = useState(false);
  const [setupWaitExpiredVersion, setSetupWaitExpiredVersion] = useState<string | null>(null);
  const setupWait = useRef<{ version: string; deadline: number } | null>(null);
  const [waitWork, setWaitWork] = useState<LocalWork>("setup");
  // Keep explicit one-time intent independent: disabling the preference only
  // cancels automatic restarts, not a restart the user separately requested.
  // An administrator has to be there for it, so nothing restarts by itself any more.
  const onlyByHand = status.kind === "ready" && status.onlyByHand === true;
  const onlyByHandNow = useRef(onlyByHand);
  onlyByHandNow.current = onlyByHand;
  const shouldRestartWhenIdle = !onlyByHand && (restartWhenIdle !== null || restartAutomatically);
  // Last error-status message already toasted. Main publishes `error` only for
  // failures worth acting on (a user-initiated install that failed, or staging
  // aborted because the disk is full — which recurs on every retry until space
  // is freed, and used to loop invisibly forever). Show each distinct message
  // once, not once per 5-minute retry.
  const [shownError, setShownError] = useState("");
  // The version a manual check found, followed until it is ready, fails or is dismissed.
  const [followedVersion, setFollowedVersion] = useState<string | null>(null);

  const ready = status.kind === "ready";
  // From the Restart click until the app quits or main reports a failure.
  const restarting = startingRestart || ("installing" in status && status.installing === true);
  const version = "version" in status ? status.version : "";
  const setupWaitExpired = setupWaitExpiredVersion === version;
  const showReadyToast = ready && !required && Date.now() >= suppressedUntil &&
    (!shouldRestartWhenIdle || setupWaitExpired) && !restarting;
  // macOS takes in the update only now, which can take a minute. Without a word the app would look broken until it closes. A press
  // that comes while a newer version is still downloading is remembered by main, which restarts once that is there.
  const showRestartingToast = restarting && !required;
  const showDownloadToast = followedVersion !== null && !required &&
    (status.kind === "checking" || status.kind === "available" || status.kind === "downloading");
  const percent = downloadPercent(status);
  const downloadVersion = version || followedVersion;
  const localWork = useLocalWork(useDocumentActive(showReadyToast && !setupWaitExpired));
  const activity = anyAgentRunning
    ? (localWork && !setupWaitExpired ? LOCAL_WORK_ACTIVITY[localWork].withAgents : "Agents running")
    : setupWaitExpired
      ? LOCAL_WORK_ACTIVITY[waitWork].still
      : localWork ? LOCAL_WORK_ACTIVITY[localWork].running : undefined;

  // ── Manual "Check for Updates" (macOS app menu, command palette) ──
  useEffect(() => {
    if (!isElectron()) return;
    let unlisten: (() => void) | null = null;
    const check = () => {
      void (async () => {
        // An explicit menu click means "show me the state now": let a still-
        // persisting failure toast again with this fresh attempt.
        setShownError("");
        try {
          const meta = await nativeInvoke<{ version: string } | null>(
            "updater_check",
          );
          if (!meta) {
            toast.success("You're up to date!", {
              description: "You're running the latest version of Zeros.",
            });
          } else {
            // An update IS available. The persistent toast normally surfaces
            // it via `status` below — but if the user previously dismissed it
            // (4h suppression) or armed "Restart when idle", it's hidden and a
            // manual check would show NOTHING. An explicit menu click means
            // "show me the state now": lift both so the toast re-appears, or
            // acknowledge the automatic restart while keeping it armed.
            setSuppressedUntil(0);
            setRestartWhenIdle(null);
            setFollowedVersion(meta.version);
            if (getRestartAutomaticallyOnUpdate() && !onlyByHandNow.current) {
              toast.info(
                "Zeros will restart to update once agents, setup and run actions are idle and you've been away for 10 minutes.",
              );
            }
          }
        } catch {
          // updater_check rejects when the CHECK itself failed (offline, feed
          // unreachable) — never silently, and never a false "up to date".
          toast.error("Couldn't check for updates — try again in a bit.");
        }
      })();
    };
    const offRequest = onUpdateCheckRequest(check);
    let disposed = false;
    void nativeListen("menu-check-for-updates", check).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });
    return () => {
      disposed = true;
      offRequest();
      unlisten?.();
    };
  }, []);

  // ── The click that brings Zeros to the front works the toast too (electron/first-press.ts) ──
  useEffect(() => {
    if (!isElectron()) return;
    const listening = nativeListen<Parameters<typeof pressUpdateToast>[0]>("first-press", pressUpdateToast);
    return () => void listening.then((stop) => stop());
  }, []);

  // ── Action handlers (stable identities) ──
  const handleRestart = useCallback(() => {
    setStartingRestart(true);
    void install(setupWaitExpired ? { requireReady: true } : undefined).finally(() => setStartingRestart(false));
  }, [install, setupWaitExpired]);

  const handleRestartWhenIdle = useCallback(() => {
    setRestartWhenIdle(localWork ? "setup" : "idle");
    dismissUpdateToast();
  }, [localWork]);

  const handleDismiss = useCallback(() => {
    setSuppressedUntil(Date.now() + RESHOW_INTERVAL_MS);
  }, []);

  const handleStopFollowing = useCallback(() => setFollowedVersion(null), []);

  // ── Follow a manually found download until it settles ──
  useEffect(() => {
    if (followedVersion === null) return;
    if (status.kind === "ready" || status.kind === "error") setFollowedVersion(null);
    else if (status.kind === "idle") {
      // Main reports a failed background download as idle; this one was asked for.
      setFollowedVersion(null);
      toast.error("Couldn't download the update — try again in a bit.");
    }
  }, [followedVersion, status.kind]);

  // ── Show / update / hide the persistent toast ──
  useEffect(() => {
    if (showRestartingToast) return;
    if (!showReadyToast) {
      if (!showDownloadToast) {
        dismissUpdateToast();
        return;
      }
      // Same toast id: it turns into the ready toast in place once staged.
      showUpdateToast({
        title: "Downloading update",
        description: [`Version ${downloadVersion}`, percent === null ? null : `${percent}%`].filter(Boolean).join(" · "),
        progress: percent,
        onSeeChanges: openChangelog,
        onDismiss: handleStopFollowing,
      });
      return;
    }
    showUpdateToast({
      title: "New update available",
      description: version
        ? `Version ${version} is ready.`
        : "A new version is ready.",
      onSeeChanges: openChangelog,
      onRestart: handleRestart,
      activity,
      restartLabel: setupWaitExpired ? "Restart anyway" : undefined,
      onRestartWhenIdle: activity && !onlyByHand && (!setupWaitExpired || anyAgentRunning) ? handleRestartWhenIdle : undefined,
      onDismiss: handleDismiss,
    });
  }, [
    showRestartingToast,
    showReadyToast,
    showDownloadToast,
    downloadVersion,
    percent,
    handleStopFollowing,
    version,
    activity,
    anyAgentRunning,
    onlyByHand,
    setupWaitExpired,
    handleRestart,
    handleRestartWhenIdle,
    handleDismiss,
  ]);

  // ── The same toast from the chosen restart until the app closes or it fails ──
  useEffect(() => {
    if (showRestartingToast) showUpdateToast({
      title: "Restarting to update",
      description: "Zeros closes and opens again by itself. This can take a minute.",
      progress: percent,
      onDismiss: () => {},
    });
  }, [showRestartingToast, percent]);

  // ── Surface persistent, actionable update failures (e.g. disk full) ──
  useEffect(() => {
    if (status.kind !== "error" || status.message === shownError) return;
    setShownError(status.message);
    toast.warning("Couldn't install the update", {
      description: status.message,
    });
  }, [status, shownError]);

  // ── Re-surface once the suppression window elapses ──
  useEffect(() => {
    const remaining = suppressedUntil - Date.now();
    if (remaining <= 0) return;
    const id = window.setTimeout(() => setSuppressedUntil(0), remaining);
    return () => window.clearTimeout(id);
  }, [suppressedUntil]);

  useEffect(() => {
    if (required || !shouldRestartWhenIdle || !ready || setupWait.current?.version !== version) {
      setupWait.current = null;
      setSetupWaitExpiredVersion(null);
    }
    if (required || !shouldRestartWhenIdle || !ready || restarting || (anyAgentRunning && !setupWait.current)) return;
    let cancelled = false;
    let id = 0;
    // Work or opt-out can arrive before React runs this effect's cleanup, and
    // again while the idle time is being read.
    const stillWanted = () =>
      !cancelled &&
      (restartWhenIdle || getRestartAutomaticallyOnUpdate()) &&
      !useRequiredUpdateStore.getState().required;
    const canRestart = () => !anyAgentRunning && stillWanted() && !anyAgentHasActiveWork(useSessionsStore.getState());
    function setupBlocksRestart(setup: LocalWork | false | null): boolean {
      if (setup === false || (setup === null && !setupWait.current)) {
        setupWait.current = null;
        setSetupWaitExpiredVersion(null);
        return false;
      }
      if (setup) setWaitWork(setup);
      const now = Date.now();
      const waiting = setupWait.current ??= { version, deadline: now + SETUP_WAIT_LIMIT_MS };
      const remaining = waiting.deadline - now;
      if (remaining <= 0) setSetupWaitExpiredVersion(version);
      id = window.setTimeout(waitForSetup, remaining > 0 ? Math.min(SETUP_WAIT_POLL_MS, remaining) : SETUP_WAIT_POLL_MS);
      return true;
    }
    async function waitForSetup() {
      if (!stillWanted()) return;
      const setup = await readLocalWork();
      if (!stillWanted()) return;
      if (!setupBlocksRestart(setup) && canRestart()) {
        id = window.setTimeout(attempt, IDLE_GRACE_MS);
      }
    }
    async function attempt() {
      if (!canRestart()) return;
      if (!restartWhenIdle) {
        const idleSeconds = await readUserIdleSeconds();
        if (!canRestart()) return;
        if (idleSeconds < USER_AWAY_SECONDS) {
          id = window.setTimeout(attempt, (USER_AWAY_SECONDS - idleSeconds) * 1000);
          return;
        }
      }
      const setup = await readLocalWork();
      if (!canRestart()) return;
      if (setupBlocksRestart(setup)) return;
      // A stale ready snapshot must never arm main's install-on-download latch.
      void install({ requireReady: true, whenIdle: true });
    }
    id = setupWait.current || restartWhenIdle === "setup"
      ? window.setTimeout(waitForSetup, SETUP_WAIT_POLL_MS)
      : window.setTimeout(attempt, IDLE_GRACE_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(id);
    };
  }, [required, shouldRestartWhenIdle, restartWhenIdle, anyAgentRunning, ready, version, restarting, install]);

  return required ? <RequiredUpdateScreen required={required} status={status} install={install} /> : null;
}
