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
}
