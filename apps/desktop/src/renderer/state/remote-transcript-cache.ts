import { activeRemoteHostBridge } from "../platform/bridge/remote-host-bridge";
import { remoteFolderForChatId } from "./remote-destination";
import type { LocalTranscriptCache } from "./local-transcript-cache";

export type TranscriptCache = Pick<LocalTranscriptCache, "epoch" | "peek" | "read" | "remember" | "forget">;

/** Main keeps a remote chat's saved copy and the bridge writes it, so nothing of it is held here. */
const remoteTranscriptCache: TranscriptCache = {
  epoch: 0,
  peek: () => null,
  read: async chatId => {
    const messages = await activeRemoteHostBridge()?.savedMessages(chatId).catch(() => null);
    return messages?.length ? { messages, leadingPrompt: null } : null;
  },
  remember: () => {},
  forget: () => {},
};

export function remoteTranscriptCacheFor(chatId: string, folder?: string | null): TranscriptCache | null {
  const workspace = remoteFolderForChatId(chatId);
  return workspace !== null && (folder === undefined || folder === null || folder === workspace) && activeRemoteHostBridge() ? remoteTranscriptCache : null;
}
