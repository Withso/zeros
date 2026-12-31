import { getActiveBridge } from "../platform/bridge/active-bridge";
import { isCloudWorkspace } from "../platform/bridge/cloud-workspace-key";
import { workspaceOp } from "../platform/bridge/workspace-bridge";
import { isRemoteChatRow } from "./remote-destination";
import type { ChatThread } from "./store";

export function localChatOpened(chat: ChatThread): void {
  // Restoring the visible chat must never start a paid turn.
  if (globalThis.navigator?.userActivation?.isActive) notifyLocalEngine(chat, "local.chatOpened");
}

export function localLimitWait(chat: ChatThread, turnId: string, reset: number): void {
  notifyLocalEngine(chat, "local.limitWait", { turnId, reset });
}

function notifyLocalEngine(chat: ChatThread, op: string, wait?: { turnId: string; reset: number }): void {
  if (chat.kind === "terminal" || isCloudWorkspace(chat.folder) || isRemoteChatRow(chat)) return;
  const bridge = getActiveBridge();
  if (!bridge || bridge.status !== "connected") return;
  void workspaceOp(bridge, op,
    { chatId: chat.id, folder: chat.folder, ...wait }, 10_000, true).catch(() => {});
}
