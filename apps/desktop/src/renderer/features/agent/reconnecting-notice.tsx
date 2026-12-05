import { useEffect, useLayoutEffect, useState, type ReactNode } from "react";
import { ZerosSpinner } from "@/renderer/shared/ui/loading";
import type { AgentMessage } from "./use-agent-session";

// A provider retry notice is the live tail only until something newer reaches this Mac. A retry that recovers within
// the grace period is not shown; one that has been the tail for a minute is no longer news (the agent is plainly still
// working, or another Mac's transcript has not caught up), so the line returns to its timer.
export const RECONNECT_GRACE_MS = 3_000;
export const RECONNECT_STALE_MS = 60_000;
export type ReconnectPhase = "grace" | "shown" | "stale";

export function reconnectPhase(seenAt: number, now: number): ReconnectPhase {
  const age = now - seenAt;
  return age < RECONNECT_GRACE_MS ? "grace" : age < RECONNECT_STALE_MS ? "shown" : "stale";
}

// First sighting on this Mac, shared by the loader line and the row and kept across a remount. A provider's createdAt
// may come from another machine's clock.
const seen = new Map<string, number>();
function firstSeen(id: string): number {
  let at = seen.get(id);
  if (at === undefined) {
    at = Date.now();
    seen.set(id, at);
    if (seen.size > 64) seen.delete(seen.keys().next().value!);
  }
  return at;
}

export function useReconnectPhase(id: string | null): ReconnectPhase | null {
  const [since, setSince] = useState<{ id: string; at: number } | null>(null);
  const [tick, wake] = useState(0);
  useLayoutEffect(() => {
    if (id === null) return;
    const at = firstSeen(id);
    setSince((previous) => previous?.id === id && previous.at === at ? previous : { id, at });
  }, [id]);
  const at = id !== null && since?.id === id ? since.at : id !== null ? seen.get(id) ?? null : null;
  const phase = id === null ? null : at === null ? "grace" : reconnectPhase(at, Date.now());
  useEffect(() => {
    if (at === null || phase === "stale") return;
    const next = at + (phase === "grace" ? RECONNECT_GRACE_MS : RECONNECT_STALE_MS);
    const timer = setTimeout(() => wake((value) => value + 1), Math.max(0, next - Date.now()));
    return () => clearTimeout(timer);
  }, [at, phase, tick]);
  return phase;
}

/** The live tail's retry notice: nothing during the grace period, the reconnecting status while current, then the
 * notice's settled record. */
export function ReconnectingNoticeRow({ message, settled }: { message: AgentMessage; settled: ReactNode }) {
  const phase = useReconnectPhase(message.id);
  if (phase === "grace") return null;
  if (phase === "stale") return <>{settled}</>;
  return (
    <div className="text-fg1 flex items-center gap-2 py-1 text-reading leading-5" role="status" aria-live="polite">
      <ZerosSpinner size={16} label="Reconnecting agent" className="shrink-0" />
      <span>Reconnecting agent</span>
    </div>
  );
}
