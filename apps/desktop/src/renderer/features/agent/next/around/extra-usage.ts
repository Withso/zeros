import { useSyncExternalStore } from "react";
import { getSetting, setSetting } from "../../../../platform/settings";
import { isUsageNotice } from "../../transcript-notices";
import type { Turn } from "../../turn-grouping";
import type { AgentMessage } from "../../use-agent-session";
import { isExtraUsage } from "./notice-words";

type UsageRow = Extract<AgentMessage, { kind: "error_notice" }>;
/** How long a limit counts, by the name Claude gives it. One without a name here stays until somebody closes it. */
const WINDOWS: [RegExp, number][] = [[/five_hour/, 5 * 3_600_000], [/seven_day|week/, 7 * 86_400_000]];

/** One list of events never changes, so each is read once. */
const read = new WeakMap<readonly AgentMessage[], readonly UsageRow[]>();
const NONE: readonly UsageRow[] = [];
function usageRows(events: readonly AgentMessage[]): readonly UsageRow[] {
  let rows = read.get(events);
  if (!rows) read.set(events, rows = events.some(isUsageNotice) ? events.filter((event): event is UsageRow => event.kind === "error_notice" && isUsageNotice(event)) : NONE);
  return rows;
}

/**
 * The cost that Claude announced last and that may still run. `ids`: all of its
 * notices from the answers without a break before it. Claude says it again in
 * each answer, and closing one closes them all. After an answer without it, it
 * is news again.
 */
export function extraUsage(turns: readonly Pick<Turn, "providerEvents" | "recordedTurnId">[], now: number): { ids: string[]; until?: number } | null {
  let index = turns.length - 1;
  while (index >= 0 && !usageRows(turns[index]!.providerEvents).length) index--;
  const last = index >= 0 ? usageRows(turns[index]!.providerEvents).at(-1)! : undefined;
  // Used up altogether: nothing runs, so nothing costs.
  if (!last || !isExtraUsage(last.message)) return null;
  const length = WINDOWS.find(([name]) => name.test(last.code ?? ""))?.[1], until = length && last.createdAt + length;
  if (until && until <= now) return null;
  const ids: string[] = [];
  while (index >= 0) {
    // Messages written in the middle of an answer split it into parts.
    const answer = turns[index]!.recordedTurnId, before = ids.length;
    do ids.push(...usageRows(turns[index]!.providerEvents).filter((row) => isExtraUsage(row.message)).map((row) => row.id));
    while (--index >= 0 && answer !== null && turns[index]!.recordedTurnId === answer);
    if (ids.length === before) break;
  }
  return { ids, ...(until && { until }) };
}

const CLOSED = "agent-chat:closed-notices", MOST = 256;
const closed = (): string[] => { const saved = getSetting<unknown>(CLOSED, []); return Array.isArray(saved) ? saved.filter((id): id is string => typeof id === "string") : []; };
/** Kept on this computer, so that a closed notice doesn't come back with the next start. */
export const isClosed = (ids: readonly string[]) => { const all = closed(); return ids.some((id) => all.includes(id)); };
const listening = new Set<() => void>();
export function close(ids: readonly string[]): void {
  setSetting(CLOSED, [...closed().filter((id) => !ids.includes(id)), ...ids].slice(-MOST));
  for (const listen of listening) listen();
}
/** Closed in one window, it is closed in each. */
function onClosed(listen: () => void): () => void {
  const elsewhere = ({ key }: StorageEvent) => { if (key === null || key.endsWith(CLOSED)) listen(); };
  listening.add(listen);
  window.addEventListener("storage", elsewhere);
  return () => { listening.delete(listen); window.removeEventListener("storage", elsewhere); };
}
export const useClosed = (ids: readonly string[]): boolean => useSyncExternalStore(onClosed, () => isClosed(ids), () => isClosed(ids));
