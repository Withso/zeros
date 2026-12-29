// Stopping one request. The service takes a Stop first and the machine
// confirms it a moment later, so every Stop waits. This follows the request
// the owner stopped, never whichever is newest, and only says that a Stop
// isn't confirmed once that took too long. Asking again always names the
// revision of the first ask: at a newer one it could stop the next request.

import { useSyncExternalStore } from "react";

import type { BotHistory, BotMessage } from "../../platform/cloud-bots";
import { botIsBusy, isLifecycleConflict, isRevisionConflict, outcomeUnknown } from "./bots-model";

/** How long a Stop may take before the owner is told. */
export const STOP_WAIT_MS = 10_000;

export interface BotStop {
  id: number;
  /** The stopped request; null when history didn't carry it yet. */
  messageId: string | null;
  /** What the owner saw when stopping; null for a Stop made on another device. */
  revision: number | null;
  at: number;
  sending: boolean;
  overdue: boolean;
}

export interface BotStopDeps {
  stop: (revision: number) => Promise<void>;
  /** The Bot and its conversation, read now; null when that failed. */
  read: () => Promise<BotHistory | null>;
}

export type BotStopResult = { kind: "waiting" } | { kind: "done" } | { kind: "changed" } | { kind: "failed"; error: unknown };

const stops = new Map<string, BotStop>();
const listeners = new Set<() => void>();
let nextId = 0;

function set(key: string, value: BotStop | null): void {
  if (value) stops.set(key, value);
  else stops.delete(key);
  for (const listener of listeners) listener();
}

/** Late answers change only the Stop they belong to. */
function patch(key: string, id: number, change: Partial<BotStop>): void {
  const stop = stops.get(key);
  if (stop?.id === id) set(key, { ...stop, ...change });
}

export function endStop(key: string, id: number): void {
  if (stops.get(key)?.id === id) set(key, null);
}

export function useBotStop(key: string): BotStop | null {
  return useSyncExternalStore(
    (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
    () => stops.get(key) ?? null,
    () => null,
  );
}

const running = (message: BotMessage) => message.role === "user" && (message.status === "working" || message.status === "waking");

/** The request a Stop ends now. */
export function runningRequest(messages: readonly BotMessage[]): string | null {
  for (let index = messages.length - 1; index >= 0; index--) if (running(messages[index]!)) return messages[index]!.id;
  return null;
}

/** What the conversation says about a stopped request. `running` proves
 * nothing: an older service never says that it knows of a Stop. */
export function stopOutcome(history: Pick<BotHistory, "messages" | "activity">, messageId: string | null): "stopped" | "pending" | "running" {
  const message = messageId === null
    ? history.messages.find((entry) => entry.stopPending)
    : history.messages.find((entry) => entry.id === messageId);
  if (!message) return botIsBusy(history.activity) ? "running" : "stopped";
  if (!running(message)) return "stopped";
  return message.stopPending ? "pending" : "running";
}

export async function stopBot(key: string, target: { messageId: string | null; revision: number }, deps: BotStopDeps): Promise<BotStopResult> {
  if (stops.has(key)) return { kind: "waiting" };
  const stop: BotStop = { ...target, id: ++nextId, at: Date.now(), sending: true, overdue: false };
  set(key, stop);
  return ask(key, stop, target.revision, deps);
}

/** A Stop another device or an earlier window made. */
export function noteStop(key: string, messageId: string): void {
  if (!stops.has(key)) set(key, { id: ++nextId, messageId, revision: null, at: Date.now(), sending: false, overdue: false });
}

export function tellOverdue(key: string, id: number): void {
  patch(key, id, { overdue: true });
}

async function ask(key: string, stop: BotStop, revision: number, deps: BotStopDeps, accepted: Partial<BotStop> = {}): Promise<BotStopResult> {
  try {
    await deps.stop(revision);
  } catch (error) {
    patch(key, stop.id, { sending: false });
    const fresh = await deps.read();
    // No answer: the Stop may be known. The wait goes on.
    if (outcomeUnknown(error)) return { kind: "waiting" };
    const outcome = fresh ? stopOutcome(fresh, stop.messageId) : "running";
    if (outcome === "pending") return { kind: "waiting" };
    endStop(key, stop.id);
    if (outcome === "stopped") return { kind: "done" };
    return isRevisionConflict(error) || isLifecycleConflict(error) ? { kind: "changed" } : { kind: "failed", error };
  }
  patch(key, stop.id, { sending: false, ...accepted });
  const fresh = await deps.read();
  // Stopped before the conversation was on screen: from here on, follow the request it names.
  const named = stop.messageId === null ? fresh?.messages.find((message) => message.stopPending)?.id : undefined;
  if (named) patch(key, stop.id, { messageId: named });
  return { kind: "waiting" };
}

/** Check again: read first. Only a Stop the service doesn't show is asked again. */
export async function checkStop(key: string, deps: BotStopDeps): Promise<BotStopResult> {
  const stop = stops.get(key);
  if (!stop) return { kind: "done" };
  const fresh = await deps.read();
  const now = stops.get(key);
  if (!fresh || now?.id !== stop.id) return { kind: "waiting" };
  const outcome = stopOutcome(fresh, stop.messageId);
  if (outcome === "stopped" || (outcome === "running" && stop.revision === null)) {
    endStop(key, stop.id);
    return { kind: "done" };
  }
  if (outcome === "pending" || now.sending) return { kind: "waiting" };
  patch(key, stop.id, { sending: true });
  // Taken this time: the machine gets its moment to confirm again.
  return ask(key, stop, stop.revision!, deps, { at: Date.now(), overdue: false });
}

/** Bots deleted elsewhere, or a scope the owner can no longer see. */
export function forgetStops(prefix: string, keep?: ReadonlySet<string>): void {
  for (const key of [...stops.keys()]) if (key.startsWith(prefix) && !keep?.has(key)) set(key, null);
}
