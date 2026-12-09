import { KEEP_AWAKE_ACTIVITY_REQUEST } from "../../../../shared/keep-awake";
import { nativeInvoke, nativeListen } from "../../platform/runtime";
import { isCloudWorkspace } from "../../platform/bridge/cloud-workspace-key";
import { agentExecutionActivity, parkedOnUser } from "../agent/agent-activity";
import { useSessionsStore, type SessionsStoreState } from "../agent/sessions-store";

// Check every Local workspace: a user-blocked parent can still have background work.
export function anyAgentNeedsKeepAwake(
  state: Pick<SessionsStoreState, "sessions" | "pendingLocalTurns">,
): boolean {
  for (const [chatId, slot] of Object.entries(state.sessions)) {
    if (isCloudWorkspace(slot.cwd)) {
      // Cloud turns and background work run on the VM whether or not the Mac
      // sleeps; only a send this renderer has not handed off yet needs it.
      if (slot.cloudSendWait?.state === "waiting") return true;
      continue;
    }
    if (parkedOnUser(slot)) {
      if (slot.backgroundTasks.length > 0 && slot.lastStopReason !== "cancelled") return true;
      continue;
    }
    if (agentExecutionActivity(slot, state.pendingLocalTurns[chatId]) !== null) return true;
  }
  // A send may temporarily outlive its slot while the session is re-seeded.
  return Object.entries(state.pendingLocalTurns).some(([chatId, turn]) => !!turn && !state.sessions[chatId]);
}

// Electron main owns the refresh clock so background Chromium throttling cannot decide sleep.
export function startKeepAwakeActivityReporter(): () => void {
  let disposed = false;
  let lastReported: boolean | undefined;
  let stopListening: (() => void) | undefined;
  const report = (force = false) => {
    if (disposed) return;
    const active = anyAgentNeedsKeepAwake(useSessionsStore.getState());
    if (!force && lastReported === active) return;
    lastReported = active;
    void nativeInvoke("keep_awake_activity", { active }).catch(() => {
      if (!disposed && lastReported === active) lastReported = undefined;
    });
  };
  const unsubscribe = useSessionsStore.subscribe(() => report());
  report();
  void nativeListen(KEEP_AWAKE_ACTIVITY_REQUEST, () => report(true)).then(stop => {
    if (disposed) stop();
    else {
      stopListening = stop;
      report();
    }
  }).catch(() => {});
  return () => {
    disposed = true;
    unsubscribe();
    stopListening?.();
    void nativeInvoke("keep_awake_activity", { active: false }).catch(() => {});
  };
}
