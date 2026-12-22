import { getChat, upsertChatIfOwnedOrAbsent } from "../db/chats";
import { getLocalLink, insertLocalLink } from "../db/local-orchestration";

export function createHostChild(folder: string, input: { chatId: string; parentChatId: string; title?: string },
  authorize: () => boolean, now: number): string | null {
  const { chatId, parentChatId } = input;
  let root: string | null = null;
  // The link and the fresh row must commit together. Never copy the parent's provider session or extra directories.
  const result = upsertChatIfOwnedOrAbsent(chatId, folder, existing => {
    const parent = getChat(parentChatId);
    if (existing || !parent || parent.archived || parent.folder !== folder || getLocalLink(chatId) || !authorize())
      throw new Error("Child unavailable");
    const link = insertLocalLink({ chatId, parentChatId, now });
    if (link.parentChatId !== parentChatId || getChat(link.rootChatId)?.folder !== folder) throw new Error("Parent changed");
    root = link.rootChatId;
    return {
      id: chatId, folder, agentId: parent.agentId, agentName: parent.agentName, title: input.title ?? "",
      model: parent.model, effort: parent.effort, permissionMode: parent.permissionMode, lastModeId: parent.lastModeId,
      prePlanModeId: parent.prePlanModeId, fast: parent.fast, additionalDirectories: [], createdAt: now, updatedAt: now,
      sessionId: null, providerBinding: null, providerMetadata: null, pinned: false, archived: false, sourceChatId: null, kind: null,
    };
  });
  return result.status === "saved" ? root : null;
}
