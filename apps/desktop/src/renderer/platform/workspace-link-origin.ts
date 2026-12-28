import { createContext, useCallback, useContext } from "react";

// A dialog may render outside its tab or chat. React still knows its owner.
export const WorkspaceLinkFolder = createContext<string | undefined>(undefined);

export function useWorkspaceLinkRef() {
  const folder = useContext(WorkspaceLinkFolder);
  return useCallback((element: HTMLElement | null) => {
    if (element) registerWorkspaceLinks(element, folder);
  }, [folder]);
}

// Only renderer-owned surfaces may supply an origin. In particular, attributes
// in provider-authored markup cannot mark a link as running on this Mac.
const origins = new WeakMap<EventTarget, string>();

export function registerWorkspaceLinks(element: HTMLElement, folder: string | undefined): void {
  if (folder) origins.set(element, folder);
  else origins.delete(element);
}

export function workspaceLinkOrigin(event: MouseEvent): string | undefined {
  for (const node of event.composedPath()) {
    const folder = origins.get(node);
    if (folder) return folder;
  }
}
