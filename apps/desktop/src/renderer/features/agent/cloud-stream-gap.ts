import type { AgentMessage, AgentToolMessage } from "./use-agent-session";

const settled = (status: string) => status === "completed" || status === "failed";

/** The version of one tool row to keep: the live copy unless the worker's copy has provably moved past it. */
function advanced(live: AgentToolMessage, stored: AgentToolMessage): AgentToolMessage {
  // A Background Task row can reopen after it settles; the live copy may be the newer run.
  if (live.toolKind === "background_task") return live;
  if ((stored.resultRevision ?? 0) > (live.resultRevision ?? 0)) return stored;
  return settled(stored.status) && !settled(live.status) ? stored : live;
}

/**
 * Repairs a streaming cloud transcript after its relay reconnected. Updates sent while the Mac was away never arrive:
 * a tool's result stays "Waiting for output." and a tool that started is missing, so later updates for it are dropped.
 *
 * Only tool rows are repaired. Their ids are the same on both sides, and every later event for them either replaces
 * fields (`tool_call_update`) or, for a repeated start, is applied as an update by the store, so events that arrive after
 * the worker's answer, even ones it already includes, add nothing twice. Text is never taken mid-turn: its live ids differ
 * from the worker's and its deltas carry no offset, so a delta the answer already held would be appended again. The
 * turn's end replaces the whole transcript as before.
 *
 * The live copy stays canonical. A tool only the worker window has is inserted in window order; a tool both have takes
 * the worker's version only when it is further along (settled, or a newer result). The person's messages have the same
 * ids on both sides too, so they mark the place of a turn's first tool. Rows that streamed in after the last shared one
 * stay at the end. Without any the live copy is kept.
 *
 * `sent` names the messages of the send queue. The chat shows those beside this copy until the worker's row for one
 * arrives, live or here: a turn that began before this app listened gets its message and its calls together.
 */
export function mergeStreamingWindow(live: AgentMessage[], window: AgentMessage[], sent?: ReadonlySet<string>): AgentMessage[] {
  for (const message of window) {
    if (!sent?.has(message.id) || message.kind !== "text" || message.role !== "user" || live.some(row => row.id === message.id)) continue;
    // What this turn already streamed came after its message was sent.
    const later = live.findIndex(row => row.createdAt > message.createdAt), at = later < 0 ? live.length : later;
    live = [...live.slice(0, at), message, ...live.slice(at)];
  }
  const stored = window.filter(message => message.kind === "tool" || message.kind === "text" && message.role === "user");
  if (!stored.some(message => message.kind === "tool") || !live.length) return live;
  const position = new Map(stored.map((message, index) => [message.id, index]));
  const liveIds = new Set(live.map(message => message.id));
  let last = -1;
  for (let index = live.length - 1; index >= 0; index--) if (position.has(live[index]!.id)) { last = index; break; }
  if (last < 0) return live;
  const out: AgentMessage[] = [];
  let next = 0;
  const missingBefore = (end: number) => {
    for (; next < end; next++) if (stored[next]!.kind === "tool" && !liveIds.has(stored[next]!.id)) out.push(stored[next]!);
  };
  for (let index = 0; index <= last; index++) {
    const message = live[index]!, at = position.get(message.id);
    if (at === undefined) { out.push(message); continue; }
    // Calls before the first message both have belong to earlier turns, which this copy doesn't hold.
    if (at >= next) { if (next || message.kind === "tool") missingBefore(at); next = at + 1; }
    const kept = stored[at]!;
    out.push(message.kind === "tool" && kept.kind === "tool" ? advanced(message, kept) : message);
  }
  missingBefore(stored.length);
  for (let index = last + 1; index < live.length; index++) out.push(live[index]!);
  return out.length === live.length && out.every((message, index) => message === live[index]) ? live : out;
}
