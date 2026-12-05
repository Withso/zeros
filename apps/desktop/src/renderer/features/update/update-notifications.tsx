// ──────────────────────────────────────────────────────────
// Auto-update notifications (renderer orchestration)
// ──────────────────────────────────────────────────────────
//
// Owns ALL user-facing update UX. Mounted once at the app root, ABOVE the
// AuthGate (AppShell) so the staged-update toast can appear on every screen.
// Checking/downloading is main-process-owned and continues with no window.
// useAnyAgentRunning reads a global zustand store, so no provider is needed:
//
//   • A standing prompt (See changes · [Restart when idle] · Restart) only
//     after the platform installer confirms staging: a row in a shown sidebar
//     (sidebar-update-row.tsx), else the persistent "New update available" toast.
//     Deferred restarts wait for agents and Local setup.
//     The General preference can arm this automatically for staged updates.
//   • Dismissing (× or "Hide for now") suppresses it and re-surfaces it after
//     RESHOW_INTERVAL_MS. An update installs only from Restart (or the
//     automatic preference), never on an ordinary quit.
//   • The macOS "Check for Updates" menu item (menu-check-for-updates event)
//     runs a manual check and, when nothing's newer, shows a "You're up to
//     date!" toast.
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
  showUpdateToast,
  toast,
} from "@/renderer/shared/ui/primitives/elements";
import { useRequiredUpdateStore } from "./required-update-state";
import { RequiredUpdateScreen } from "./required-update-screen";
import { setUpdatePrompt, useUpdatePromptHosted, type UpdatePrompt } from "./update-prompt";
import { readLocalSetupRunning, useLocalSetupRunning } from "./local-setup-activity";
import { mergeClientUpgradeRequired } from "../../../../shared/client-compatibility";

const CHANGELOG_URL = "https://zeros.build/changelog";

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

function openChangelog(): void {
  if (isElectron()) {
    void nativeInvoke("shell_open_url", { url: CHANGELOG_URL });
  } else {
    window.open(CHANGELOG_URL, "_blank", "noopener,noreferrer");
  }
}

export function UpdateNotifications(): ReactElement | null {
  const { status, install } = useUpdater();
  const anyAgentRunning = useAnyAgentRunning();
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
  // Keep explicit one-time intent independent: disabling the preference only
  // cancels automatic restarts, not a restart the user separately requested.
  const shouldRestartWhenIdle = restartWhenIdle !== null || restartAutomatically;
  // Last error-status message already toasted. Main publishes `error` only for
  // failures worth acting on (a user-initiated install that failed, or staging
  // aborted because the disk is full — which recurs on every retry until space
  // is freed, and used to loop invisibly forever). Show each distinct message
  // once, not once per 5-minute retry.
  const [shownError, setShownError] = useState("");

  const ready = status.kind === "ready";
  // From the Restart click until the app quits or main reports a failure.
  const restarting = startingRestart || (status.kind === "ready" && status.installing === true);
  const version = "version" in status ? status.version : "";
  const setupWaitExpired = setupWaitExpiredVersion === version;
  const showReadyToast = ready && !required && Date.now() >= suppressedUntil &&
    (!shouldRestartWhenIdle || setupWaitExpired) && !restarting;
  const setupRunning = useLocalSetupRunning(useDocumentActive(showReadyToast && !setupWaitExpired));
  const activity = anyAgentRunning
    ? (setupRunning && !setupWaitExpired ? "Agents and setup running" : "Agents running")
    : setupWaitExpired ? "Setup still running" : setupRunning ? "Setup script running" : undefined;

  // ── Manual "Check for Updates" (macOS app menu) ──
  useEffect(() => {
    if (!isElectron()) return;
    let unlisten: (() => void) | null = null;
    void nativeListen("menu-check-for-updates", () => {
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
            if (getRestartAutomaticallyOnUpdate()) {
              toast.info(
                "Zeros will restart to update once agents and setup are idle and you've been away for 10 minutes.",
              );
            }
          }
        } catch {
          // updater_check rejects when the CHECK itself failed (offline, feed
          // unreachable) — never silently, and never a false "up to date".
          toast.error("Couldn't check for updates — try again in a bit.");
        }
      })();
    }).then((fn) => {
      unlisten = fn;
    });
    return () => unlisten?.();
  }, []);

  // ── Action handlers (stable identities) ──
  const handleRestart = useCallback(() => {
    setStartingRestart(true);
    dismissUpdateToast();
    void install(setupWaitExpired ? { requireReady: true } : undefined).finally(() => setStartingRestart(false));
  }, [install, setupWaitExpired]);

  const handleRestartWhenIdle = useCallback(() => {
    setRestartWhenIdle(setupRunning ? "setup" : "idle");
    dismissUpdateToast();
  }, [setupRunning]);

  const handleDismiss = useCallback(() => {
    setSuppressedUntil(Date.now() + RESHOW_INTERVAL_MS);
  }, []);

  // ── Show / update / hide the standing prompt ──
  // A shown sidebar hosts it as a row; the persistent toast is for screens without one, since it sits over the
  // composer and the terminal.
  const hosted = useUpdatePromptHosted();
  useEffect(() => {
    if (!showReadyToast) {
      dismissUpdateToast();
      setUpdatePrompt(null);
      return;
    }
    const prompt: UpdatePrompt = {
      version,
      activity,
      restartLabel: setupWaitExpired ? "Restart anyway" : "Restart",
      onSeeChanges: openChangelog,
      onRestart: handleRestart,
      onRestartWhenIdle: activity && (!setupWaitExpired || anyAgentRunning) ? handleRestartWhenIdle : undefined,
      onDismiss: handleDismiss,
    };
    setUpdatePrompt(prompt);
    if (hosted) {
      dismissUpdateToast();
      return;
    }
    showUpdateToast({
      title: "New update available",
      description: version
        ? `Version ${version} is ready.`
        : "A new version is ready.",
      onSeeChanges: prompt.onSeeChanges,
      onRestart: prompt.onRestart,
      activity,
      restartLabel: setupWaitExpired ? "Restart anyway" : undefined,
      onRestartWhenIdle: prompt.onRestartWhenIdle,
      onDismiss: prompt.onDismiss,
    });
  }, [
    showReadyToast,
    hosted,
    version,
    activity,
    anyAgentRunning,
    setupWaitExpired,
    handleRestart,
    handleRestartWhenIdle,
    handleDismiss,
  ]);
  useEffect(() => () => setUpdatePrompt(null), []);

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
    const canRestart = () => stillWanted() && !anyAgentHasActiveWork(useSessionsStore.getState());
    function setupBlocksRestart(setup: boolean | null): boolean {
      if (setup === false || (setup === null && !setupWait.current)) {
        setupWait.current = null;
        setSetupWaitExpiredVersion(null);
        return false;
      }
      const now = Date.now();
      const waiting = setupWait.current ??= { version, deadline: now + SETUP_WAIT_LIMIT_MS };
      const remaining = waiting.deadline - now;
      if (remaining <= 0) setSetupWaitExpiredVersion(version);
      id = window.setTimeout(waitForSetup, remaining > 0 ? Math.min(SETUP_WAIT_POLL_MS, remaining) : SETUP_WAIT_POLL_MS);
      return true;
    }
    async function waitForSetup() {
      if (!stillWanted()) return;
      const setup = await readLocalSetupRunning();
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
      const setup = await readLocalSetupRunning();
      if (!canRestart()) return;
      if (setupBlocksRestart(setup)) return;
      // A stale ready snapshot must never arm main's install-on-download latch.
      void install({ requireReady: true });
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
