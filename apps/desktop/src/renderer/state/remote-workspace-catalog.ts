import { useSyncExternalStore } from "react";
import { isRemoteDestinationValue } from "@zeros/protocol/remote-host";
import type { Project } from "./projects-store";
import { isNewRemoteChat, NEW_CHAT_TITLE, newRemotePicks, restoreNewRemoteChat } from "./remote-new-chats";
import { loadRemotePlaces, remotePlaceOf, saveRemotePlaces } from "./remote-places";
import type { ChatThread } from "./store";

const project = (key: string, name: string): Project => ({ id: key, name, repoRoot: key, repoSlug: key, originUrl: null, addedAt: 0 });
/** What was open when the app last ended. It has no names until its computer or this device's saved copy gives them. */
const restored = loadRemotePlaces();
for (const { started } of restored) for (const { id, picks } of started) restoreNewRemoteChat(id, picks);
/** The remote workspaces this window has open. The host confirms each one
 * again, and a folder it no longer confirms has no project. */
const projects = new Map<string, Project>(restored.map(({ folder }) => [folder, project(folder, "")]));

export function publishRemoteProject(key: string, name: string): void {
  if (projects.get(key)?.name === name) return;
  // The last ones opened stand at the end, and a restart keeps those.
  projects.delete(key);
  projects.set(key, project(key, name));
}

export function remoteProjectForFolder(folder: string): Project | null {
  const key = remotePlaceOf(folder);
  return (key && projects.get(key)) || null;
}

/** Whether a restart may show this folder or chat again. One on another computer that isn't open here is kept nowhere. */
export function keepsDestination(value: unknown): boolean {
  if (!isRemoteDestinationValue(value)) return true;
  const key = remotePlaceOf(value);
  return !!key && projects.has(key);
}

/** A start brought it back by its id alone. It may well have a name. */
export const remoteChatIsUnnamed = (chat: Pick<ChatThread, "folder" | "title" | "agentId">) => !chat.title && !chat.agentId && isRemoteDestinationValue(chat.folder);

/** The chats that were open, without anything about them. One that its computer doesn't have yet comes last. */
export const restoredRemoteChats = (): ChatThread[] => restored.flatMap(({ folder, chats, started }) => [
  ...chats.map(id => ({ id, agentId: null, title: "" })), ...started.map(({ id, agentId }) => ({ id, agentId, title: NEW_CHAT_TITLE })),
].map((chat, n) => ({ ...chat, folder, agentName: null, model: null, effort: "medium" as const, permissionMode: "auto" as const, createdAt: n, updatedAt: n })));

/** Called with every change of the window's chats. */
export function rememberRemotePlaces(chats: readonly ChatThread[]): void {
  saveRemotePlaces([...projects.keys()].map(folder => {
    const open = chats.filter(chat => chat.folder === folder && !chat.archived && chat.kind !== "terminal").sort((a, b) => a.createdAt - b.createdAt);
    return {
      folder, chats: open.filter(chat => !isNewRemoteChat(chat.id)).map(chat => chat.id),
      started: open.filter(chat => isNewRemoteChat(chat.id)).map(({ id, agentId }) => ({ id, agentId, picks: newRemotePicks(id) })),
    };
  }));
}

export function openRemoteWorkspaceKeys(): string[] {
  return [...projects.keys()];
}

export function forgetRemoteProject(key: string): void {
  projects.delete(key);
  setRemoteChatsKnown(key, true);
}

/** Opened by name only: whether they have chats is known once their computer answers, so none is started for them. */
const unlisted = new Set<string>(restored.map(({ folder }) => folder));
const listeners = new Set<() => void>();

export function setRemoteChatsKnown(key: string, known: boolean): void {
  if (unlisted.has(key) !== known) return;
  if (known) unlisted.delete(key);
  else unlisted.add(key);
  for (const listener of [...listeners]) listener();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

export const remoteChatsKnown = (folder: string | null | undefined) => !folder || !unlisted.has(folder);
export const useRemoteChatsKnown = (folder: string | null | undefined) => useSyncExternalStore(subscribe, () => remoteChatsKnown(folder), () => true);
