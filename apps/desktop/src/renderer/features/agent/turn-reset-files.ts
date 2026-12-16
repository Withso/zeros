import { isUserTurnMessage, type AgentMessage } from "@zeros/protocol/agent-messages";
import { turnRowCache, turnRowKey } from "@/renderer/state/read-caches";

/** Distinct files the turns from `turnId` onward changed, from the turn rows
 *  and recorded summaries this renderer already holds (no read). */
export function filesFromTurnOnward(chatId: string, turnId: string, messages: readonly AgentMessage[]): number {
  const start = messages.findIndex((message) => message.id === turnId);
  const prompts = start < 0 ? [] : messages.slice(start).filter(isUserTurnMessage);
  const ids = new Set([turnId, ...prompts.map((message) => message.id)]);
  const paths = new Set<string>();
  for (const id of ids) {
    const prompt = prompts.find((message) => message.id === id);
    const files = turnRowCache.peekSnapshot(turnRowKey(chatId, id)).data?.files
      ?? (prompt?.kind === "text" ? prompt.turnSummary?.files : undefined) ?? [];
    for (const file of files) paths.add(file.path);
  }
  return paths.size;
}
