import { isUserTurnMessage, userTurnSteeredId, type AgentMessage } from "@zeros/protocol/agent-messages";
import { turnRowCache, turnRowKey } from "@/renderer/state/read-caches";

/** Distinct files the turns from `turnId` onward changed, from the turn rows
 *  and recorded summaries this renderer already holds (no read). */
export function filesFromTurnOnward(chatId: string, turnId: string, messages: readonly AgentMessage[]): { count: number; hint?: string } {
  const start = messages.findIndex((message) => message.id === turnId);
  const prompts = start < 0 ? [] : messages.slice(start).filter(isUserTurnMessage);
  const ids = new Set([turnId, ...prompts.map((message) => message.id)]);
  const paths = new Set<string>(), skipped = new Set<string>();
  for (const id of ids) {
    const prompt = prompts.find((message) => message.id === id);
    const files = turnRowCache.peekSnapshot(turnRowKey(chatId, id)).data?.files
      ?? (prompt?.kind === "text" ? prompt.turnSummary?.files : undefined) ?? [];
    for (const file of files) (file.tooLarge ? skipped : paths).add(file.path);
  }
  for (const path of skipped) paths.delete(path);
  const first = skipped.values().next().value?.split("/").pop();
  if (!first) return { count: paths.size };
  const chars = Array.from(first);
  const name = chars.length > 21 ? chars.slice(0, 12).join("") + "…" + chars.slice(-8).join("") : first;
  const hint = skipped.size === 1
    ? `${name} is too large to reset. It stays as it is.`
    : `${skipped.size} files are too large to reset. They stay as they are.`;
  return { count: paths.size, hint };
}

export function editScope(chatId: string, turnId: string, messages: readonly AgentMessage[]) {
  const start = messages.findIndex(message => message.id === turnId);
  const later = start < 0 ? 0 : messages.slice(start + 1).filter(message =>
    isUserTurnMessage(message) && !userTurnSteeredId(message) && !(message.kind === "text" && message.queued)).length;
  const opening = messages[start];
  const saved = turnRowCache.peekSnapshot(turnRowKey(chatId, turnId)).data ||
    (opening?.kind === "text" && opening.turnSummary);
  let lastMsgId: string | undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.kind !== "text" || !message.queued) { lastMsgId = message.id; break; }
  }
  return { later, lastMsgId, count: saved ? filesFromTurnOnward(chatId, turnId, messages).count : 0 };
}

export function resetFilesLabel(count: number) {
  return count ? `Also reset files (${count})` : "Also reset files";
}
