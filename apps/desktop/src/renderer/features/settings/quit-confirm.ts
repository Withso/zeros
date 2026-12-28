import { useEffect, useSyncExternalStore } from "react";
import { nativeInvoke, useNativeRuntime } from "../../platform/runtime";
import { countLocalAgentsWithActiveWork, useSessionsStore } from "../agent/sessions-store";

/** Electron main asks before a quit that would stop Local agents; it holds
 *  only the count this window reports. */
export function startQuitConfirmReporter(): () => void {
  let disposed = false;
  // A window that was just loaded knows no chat yet, so its first zero says nothing: until it has seen an agent work,
  // main keeps to the engine's own number.
  let lastReported: number | undefined = 0;
  const report = () => {
    if (disposed) return;
    const working = countLocalAgentsWithActiveWork(useSessionsStore.getState());
    if (lastReported === working) return;
    lastReported = working;
    void nativeInvoke("quit_confirm_report", { working }).catch(() => {
      if (!disposed && lastReported === working) lastReported = undefined;
    });
  };
  const unsubscribe = useSessionsStore.subscribe(report);
  report();
  return () => {
    disposed = true;
    unsubscribe();
    void nativeInvoke("quit_confirm_report", { working: 0 }).catch(() => {});
  };
}

export type EngineChoice = "ask" | "keep" | "stop";

interface QuitConfirmSnapshot {
  engine?: EngineChoice;
  enabled: boolean | null;
  saving: boolean;
}

// Main persists this device preference; the dialog's Don't ask again writes it there too.
let snapshot: QuitConfirmSnapshot = { enabled: null, saving: false };
const listeners = new Set<() => void>();
let revision = 0;

function publish(next: QuitConfirmSnapshot): void {
  snapshot = next;
  for (const listener of listeners) listener();
}

export function loadQuitConfirmPreference(): Promise<void> {
  if (snapshot.saving) return Promise.resolve();
  const atRevision = ++revision;
  return nativeInvoke<{ enabled: boolean; engine?: EngineChoice }>("quit_confirm_get").then(({ enabled, engine }) => {
    if (revision === atRevision) publish({ enabled, engine, saving: false });
  });
}

export const setQuitConfirmEnabled = (enabled: boolean) => save({ enabled });
export const setEngineAfterQuit = (engine: EngineChoice) => save({ engine });

async function save(change: { enabled: boolean } | { engine: EngineChoice }): Promise<void> {
  const atRevision = ++revision;
  publish({ ...snapshot, saving: true });
  try {
    const result = await nativeInvoke<{ enabled: boolean; engine?: EngineChoice }>("quit_confirm_set", change);
    if (revision === atRevision) publish({ ...result, saving: false });
  } catch (error) {
    if (revision === atRevision) publish({ ...snapshot, saving: false });
    throw error;
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
const read = () => snapshot;

export function useQuitConfirmPreference(active: boolean): QuitConfirmSnapshot {
  const { ready } = useNativeRuntime();
  // Re-read on each visit: the quit dialog can turn it off from main.
  useEffect(() => {
    if (ready && active) void loadQuitConfirmPreference().catch(() => {});
  }, [ready, active]);
  return useSyncExternalStore(subscribe, read, read);
}
