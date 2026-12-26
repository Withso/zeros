/** One session elsewhere whose work is over, by the ID that the agent has for it. */
export interface AgentHandoverOver { sessionId: string; ended: "completed" | "failed" }

/** `bubble.autoAction` of that message, by which the chat shows a row instead of a sent message. */
export const AGENT_HANDOVER_OVER_ACTION = "handover-result";
/** `bubble.displayText`: all that a list, a queue or an app from before shows. The whole message goes along as `bubble.retryText`. */
export const AGENT_HANDOVER_OVER_LABEL = "Chat finished";
const HEAD = "[Zeros] Work you handed on is over:", LINE = /^- (\S{1,512}): (completed|failed)$/;
/** What an agent is told once work that it handed to another place is over. It reads the answers itself, so no other agent's
 * words ever reach it by themselves. */
export const agentHandoverOver = (work: readonly AgentHandoverOver[]): string =>
  [HEAD, ...work.map(({ sessionId, ended }) => `- ${sessionId}: ${ended}`), "", "Read the answer with message.list and its sessionId."].join("\n");

/** The sessions that such a message names, or null for any other text. What stands behind them may differ by place. */
export function readAgentHandoverOver(text: string): AgentHandoverOver[] | null {
  const [head, ...lines] = text.split("\n"), work: AgentHandoverOver[] = [];
  if (head !== HEAD) return null;
  for (const line of lines) {
    const [, sessionId, ended] = LINE.exec(line) ?? [];
    if (!sessionId) break;
    work.push({ sessionId, ended: ended as AgentHandoverOver["ended"] });
  }
  return work.length ? work : null;
}
