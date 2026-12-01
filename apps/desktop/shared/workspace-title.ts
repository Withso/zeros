/** A new workspace's name until one of its chats is first named; the
 * engine and control plane keep that first title on the workspace. */
export const UNTITLED_WORKSPACE_TITLE = "Untitled";

/** A cloud workspace document's title by the sidebar's rule: "Untitled" until
 * its first chat is named; a control plane without titles keeps its name. */
export function cloudWorkspaceDocumentTitle(document: {
  name: string;
  title?: string | null;
}): string {
  if (document.title === undefined) return document.name;
  return document.title?.trim() || UNTITLED_WORKSPACE_TITLE;
}
