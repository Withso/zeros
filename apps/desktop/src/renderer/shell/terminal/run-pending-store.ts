import { useSyncExternalStore } from "react";

/** A run action between a click and the engine's answer, keyed by its
 * deterministic run session id so every surface (Run tab, headers, sidebar
 * rows) shows the same state. */
export type RunPending = "starting" | "stopping";

// A Stop clears when a status read shows the run is no longer live. If no
// read ever arrives (a lost cloud kill), the button must not stay disabled.
const STOP_PENDING_MAX_MS = 15_000;

const pending = new Map<string, RunPending>();
const stopTimers = new Map<string, ReturnType<typeof setTimeout>>();
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function clearTimer(sessionId: string): void {
  const timer = stopTimers.get(sessionId);
  if (timer === undefined) return;
  clearTimeout(timer);
  stopTimers.delete(sessionId);
}

export function setRunPending(sessionId: string, state: RunPending): void {
  if (!sessionId) return;
  clearTimer(sessionId);
  if (state === "stopping") {
    stopTimers.set(
      sessionId,
      setTimeout(() => clearRunPending(sessionId, "stopping"), STOP_PENDING_MAX_MS),
    );
  }
  if (pending.get(sessionId) === state) return;
  pending.set(sessionId, state);
  emit();
}

/** Clear `sessionId`'s pending state; with `only`, clear it only while it is
 * still that state, so a late answer never clears a newer click. */
export function clearRunPending(sessionId: string, only?: RunPending): void {
  const current = pending.get(sessionId);
  if (!current || (only && current !== only)) return;
  clearTimer(sessionId);
  pending.delete(sessionId);
  emit();
}

export function getRunPending(sessionId: string): RunPending | null {
  return pending.get(sessionId) ?? null;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useRunPending(sessionId: string): RunPending | null {
  const read = () => getRunPending(sessionId);
  return useSyncExternalStore(subscribe, read, read);
}
