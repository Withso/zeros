import { useEffect } from "react";
import { cloudScopedId } from "../../platform/bridge/cloud-workspace-key";
import { activeRemoteHostBridge, watchRemotePrompts } from "../../platform/bridge/remote-host-bridge";
import { notifyHandoutAsked } from "../../platform/notify-user";
import { cloudWorkspaceDocumentById, refreshCloudWorkspaceCatalog, subscribeCloudWorkspaces } from "../../state/cloud-workspace-catalog";
import { useSessionsStore } from "../agent/sessions-store";

/** Marks the chats in Cloud that wait for the person because one of their computers asks them, and tells them of each question once. */
export function startCloudHandouts(): () => void {
  const told = new Set<string>(), unknown = new Set<string>();
  const update = () => {
    const asked = activeRemoteHostBridge()?.cloudHandouts() ?? [], chats = new Set<string>();
    for (const askId of told) if (!asked.some(row => row.askId === askId)) told.delete(askId);
    for (const { workspaceId, chatId, askId } of asked) {
      const organizationId = cloudWorkspaceDocumentById(workspaceId)?.organizationId;
      if (!organizationId) {
        // Once for each: this runs again when the list has it.
        if (!unknown.has(workspaceId)) void refreshCloudWorkspaceCatalog().catch(() => {});
        unknown.add(workspaceId);
        continue;
      }
      const chat = cloudScopedId({ organizationId, workspaceId }, chatId);
      chats.add(chat);
      if (askId === null || told.has(askId)) continue;
      told.add(askId);
      notifyHandoutAsked(chat, askId);
    }
    useSessionsStore.getState().setAskingChats(chats);
  };
  const stops = [watchRemotePrompts(update), subscribeCloudWorkspaces(update)];
  update();
  return () => {
    for (const stop of stops) stop();
    useSessionsStore.getState().setAskingChats(new Set());
  };
}

export function CloudHandoutHost() {
  useEffect(() => startCloudHandouts(), []);
  return null;
}
