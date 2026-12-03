import { useMemo } from "react";
import type { AgentMessage } from "@zeros/protocol/agent-messages";
import { useSessionsStore } from "./sessions-store";

export interface NativeSubagent {
  id: string;
  ownerChatId: string;
  title: string;
  running: boolean;
}

/** Nested subagents stay inside their parent's card, so only a chat's direct
 *  subagents count. */
function isDirectSubagent(m: AgentMessage): m is Extract<AgentMessage, { kind: "tool" }> {
  return m.kind === "tool" && m.toolKind === "subagent" && !m.parentToolId;
}

/** Provider-native subagents (Claude Task, Codex agents) a chat started
 *  directly. */
export function nativeSubagentsOf(ownerChatId: string, messages: readonly AgentMessage[]): NativeSubagent[] {
  return messages.flatMap((m) =>
    isDirectSubagent(m)
      ? [{
          id: m.toolCallId,
          ownerChatId,
          title: m.title.trim() || "Agent",
          running: m.status === "pending" || m.status === "in_progress",
        }]
      : []);
}

const SEP = "\u0000";
const ROW = "\u0001";

/** Primitive selector key so transcript deltas that do not touch a subagent
 *  leave subscribers alone. */
export function useNativeSubagents(chatIds: readonly string[]): readonly NativeSubagent[] {
  const key = useSessionsStore((state) => chatIds.flatMap((chatId) => {
    const messages = state.sessions[chatId]?.messages;
    return messages
      ? nativeSubagentsOf(chatId, messages).map((s) => [s.id, chatId, s.title, s.running ? "1" : ""].join(SEP))
      : [];
  }).join(ROW));
  return useMemo(() => (key
    ? key.split(ROW).map((row) => {
        const [id, ownerChatId, title, running] = row.split(SEP);
        return { id: id!, ownerChatId: ownerChatId!, title: title!, running: running === "1" };
      })
    : []), [key]);
}

/** Which of these chats started a native subagent, as one primitive. */
export function useNativeSubagentOwners(chatIds: readonly string[]): ReadonlySet<string> {
  const key = useSessionsStore((state) => chatIds.filter((chatId) => {
    const messages = state.sessions[chatId]?.messages;
    return !!messages && messages.some(isDirectSubagent);
  }).join(ROW));
  return useMemo(() => new Set(key ? key.split(ROW) : []), [key]);
}
