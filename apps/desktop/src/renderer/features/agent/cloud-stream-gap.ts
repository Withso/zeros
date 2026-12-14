import type { AgentMessage } from "./use-agent-session";

const settled = (status: string) => status === "completed" || status === "failed";

/** The version of one row to keep: the live copy unless the worker's copy has provably moved past it. */
function advanced(live: AgentMessage, stored: AgentMessage): AgentMessage {
  if (live.kind === "tool" && stored.kind === "tool") {
    // A Background Task row can reopen after it settles; the live copy may be the newer run.
    if (live.toolKind === "background_task") return live;
    if ((stored.resultRevision ?? 0) > (live.resultRevision ?? 0)) return stored;
    return settled(stored.status) && !settled(live.status) ? stored : live;
  }
  if (live.kind === "text" && stored.kind === "text" && !live.retracted) {
    if (stored.retracted) return stored;
    // Chunks this renderer missed at the end of a message: the stored text extends the live one.
    if (stored.text.length > live.text.length && stored.text.startsWith(live.text)) return stored;
  }
  return live;
}

/**
 * Repairs a streaming cloud transcript after its relay reconnected. Updates sent while the Mac was away never arrive:
 * a tool's result stays "Waiting for output." and a tool that started is missing, so later updates for it are dropped.
 *
 * The live copy stays canonical. A row only the worker window has is inserted in window order; a row both have takes the
 * worker's version only when it is provably further along (a settled tool, a newer result, a longer text with the same
 * start, a retraction). Rows that streamed in after the worker answered stay at the end. Without any shared row the live
 * copy is kept, and the turn's end replaces it as before.
 */
export function mergeStreamingWindow(live: AgentMessage[], stored: AgentMessage[]): AgentMessage[] {
  if (!stored.length || !live.length) return live;
  const position = new Map(stored.map((message, index) => [message.id, index]));
  const liveIds = new Set(live.map(message => message.id));
  let last = -1;
  for (let index = live.length - 1; index >= 0; index--) if (position.has(live[index]!.id)) { last = index; break; }
  if (last < 0) return live;
  const out: AgentMessage[] = [];
  let next = 0;
  const missingBefore = (end: number) => {
    for (; next < end; next++) if (!liveIds.has(stored[next]!.id)) out.push(stored[next]!);
  };
  for (let index = 0; index <= last; index++) {
    const message = live[index]!, at = position.get(message.id);
    if (at === undefined) { out.push(message); continue; }
    if (at >= next) { missingBefore(at); next = at + 1; }
    out.push(advanced(message, stored[at]!));
  }
  missingBefore(stored.length);
  for (let index = last + 1; index < live.length; index++) out.push(live[index]!);
  return out.length === live.length && out.every((message, index) => message === live[index]) ? live : out;
}
