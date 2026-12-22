import { useSyncExternalStore } from "react";
import { parseRemoteWorkspaceKey, remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import type { Project } from "./projects-store";

/** The remote workspaces this window has open. Never saved: the host confirms
 * each one again, and a folder it no longer confirms has no project. */
const projects = new Map<string, Project>();

function workspaceKeyOf(folder: string): string | null {
  try {
    const target = parseRemoteWorkspaceKey(folder);
    return target && remoteWorkspaceKey(target);
  } catch {
    return null;
  }
}

export function publishRemoteProject(key: string, name: string): void {
  if (projects.get(key)?.name === name) return;
  projects.set(key, { id: key, name, repoRoot: key, repoSlug: key, originUrl: null, addedAt: 0 });
}

export function remoteProjectForFolder(folder: string): Project | null {
  const key = workspaceKeyOf(folder);
  return (key && projects.get(key)) || null;
}

export function openRemoteWorkspaceKeys(): string[] {
  return [...projects.keys()];
}

export function forgetRemoteProject(key: string): void {
  projects.delete(key);
  setRemoteChatsKnown(key, true);
}

/** Opened by name only: whether they have chats is known once their computer answers, so none is started for them. */
const unlisted = new Set<string>();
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
