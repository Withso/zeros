import { useMemo, useSyncExternalStore } from "react";
import type { Workspace } from "../platform/git";
import { parseCloudWorkspaceKey } from "../platform/bridge/cloud-workspace-key";
import { NO_CREATOR } from "./no-creator";
import { isLocalMainWorkspace } from "./local-main-workspace";
import { pinnedWorkspaceIds, subscribePinnedWorkspaces, usePinnedWorkspaceIds } from "./pinned-workspaces";
import { ownSectionLookup, useOwnSections, type OwnSection, type OwnSectionId } from "./sidebar-sections";
import { cloudWorkspaceDocument, getCloudWorkspaceDocuments, subscribeCloudWorkspaces } from "./cloud-workspace-catalog";

/** A row's current Creator: null for a Local row (always this account's), ""
 * for a cloud row whose document has no Creator yet (matches no person), and
 * NO_CREATOR for a cloud row whose Creator is gone (3B; only the No Creator filter matches it). */
export type CreatorOf = (workspace: Workspace) => string | null;
export { NO_CREATOR };

export function creatorLookup(documents: ReturnType<typeof getCloudWorkspaceDocuments>): CreatorOf {
  const byId = new Map(documents.map(doc => [doc.id, doc.ownerUserId === null ? NO_CREATOR : doc.ownerUserId ?? ""]));
  return workspace => {
    const target = parseCloudWorkspaceKey(workspace.id) ?? parseCloudWorkspaceKey(workspace.path);
    return target ? (byId.get(target.workspaceId) ?? "") : null;
  };
}

/** One lookup per catalog snapshot (stable while the documents are). */
export function useCloudWorkspaceCreators(): CreatorOf {
  const documents = useSyncExternalStore(subscribeCloudWorkspaces, getCloudWorkspaceDocuments, getCloudWorkspaceDocuments);
  return useMemo(() => creatorLookup(documents), [documents]);
}

/** The document's pin for this person: beside the sharing fields, or alone where nobody shares. */
const documentPinned = (doc: ReturnType<typeof getCloudWorkspaceDocuments>[number] | undefined) => doc?.sharing?.pinned ?? doc?.pinned;

/** Which sidebar section a row belongs in for the viewer. A pinned row is
 * Pinned whoever runs it, then a row in one of the viewer's own sections is
 * there. Past that, a Local row, a row without sharing fields and the viewer's
 * own row are theirs; a teammate's row shows only when followed. */
export function sidebarSectionLookup(documents: ReturnType<typeof getCloudWorkspaceDocuments>, me: string | null, pinnedIds: ReadonlySet<string>, own: readonly OwnSection[] = []) {
  const byId = new Map(documents.map(doc => [doc.id, doc]));
  const ownSectionOf = ownSectionLookup(own);
  return (workspace: Workspace): "pinned" | "mine" | "following" | OwnSectionId | null => {
    const target = parseCloudWorkspaceKey(workspace.id) ?? parseCloudWorkspaceKey(workspace.path);
    const doc = target ? byId.get(target.workspaceId) : undefined;
    if (target ? documentPinned(doc) : pinnedIds.has(workspace.id)) return "pinned";
    const placed = ownSectionOf(workspace);
    if (placed) return placed;
    if (!doc?.sharing) return "mine";
    if (doc.sharing.viewerRole === "creator" || (me !== null && doc.ownerUserId === me)) return "mine";
    return doc.sharing.following ? "following" : null;
  };
}

/** Whose work a row is, ignoring Pinned: a pinned teammate row is still theirs. */
export function sharingOwnerLookup(documents: ReturnType<typeof getCloudWorkspaceDocuments>, me: string | null) {
  const byId = new Map(documents.map(doc => [doc.id, doc]));
  return (workspace: Workspace): "mine" | "following" | null => {
    const target = parseCloudWorkspaceKey(workspace.id) ?? parseCloudWorkspaceKey(workspace.path);
    const doc = target ? byId.get(target.workspaceId) : undefined;
    if (!doc?.sharing) return "mine";
    if (doc.sharing.viewerRole === "creator" || (me !== null && doc.ownerUserId === me)) return "mine";
    return doc.sharing.following ? "following" : null;
  };
}

export function useSharingOwners(me: string | null) {
  const documents = useSyncExternalStore(subscribeCloudWorkspaces, getCloudWorkspaceDocuments, getCloudWorkspaceDocuments);
  return useMemo(() => sharingOwnerLookup(documents, me), [documents, me]);
}

export function useSidebarSections(me: string | null, owner: string) {
  const documents = useSyncExternalStore(subscribeCloudWorkspaces, getCloudWorkspaceDocuments, getCloudWorkspaceDocuments);
  const pinnedIds = usePinnedWorkspaceIds();
  const own = useOwnSections(owner);
  return useMemo(() => sidebarSectionLookup(documents, me, pinnedIds, own), [documents, me, pinnedIds, own]);
}

/** Whether a workspace is pinned. Null where Pin isn't offered: a plain folder, a workspace on
 * another computer, and a cloud workspace whose server says nothing about pins (an older one). */
export function workspacePinned(workspace: Workspace): boolean | null {
  const target = parseCloudWorkspaceKey(workspace.id) ?? parseCloudWorkspaceKey(workspace.path);
  if (target) return documentPinned(cloudWorkspaceDocument(target)) ?? null;
  return workspace.placement === "remote" || isLocalMainWorkspace(workspace) ? null : pinnedWorkspaceIds().has(workspace.id);
}

function subscribePins(listener: () => void): () => void {
  const stops = [subscribeCloudWorkspaces(listener), subscribePinnedWorkspaces(listener)];
  return () => { for (const stop of stops) stop(); };
}

export function useWorkspacePinned(workspace: Workspace): boolean | null {
  const read = () => workspacePinned(workspace);
  return useSyncExternalStore(subscribePins, read, read);
}

/** Team sharing: true when this folder is a teammate's cloud workspace the
 * account only reads (never connected, woken or written). */
export function cloudFolderIsReader(folder: string | null | undefined): boolean {
  const target = folder ? parseCloudWorkspaceKey(folder) : null;
  return !!target && cloudWorkspaceDocument(target)?.sharing?.readOnly === true;
}
export function useCloudFolderIsReader(folder: string | null | undefined): boolean {
  const read = () => cloudFolderIsReader(folder);
  return useSyncExternalStore(subscribeCloudWorkspaces, read, read);
}
/** Team sharing: only people who can manage a cloud workspace archive or
 * restore it, as in its right-click menu. Other rows are the account's own. */
export function workspaceCanManage(workspace: Pick<Workspace, "path">): boolean {
  const target = parseCloudWorkspaceKey(workspace.path);
  const document = target ? cloudWorkspaceDocument(target) : undefined;
  return !document?.sharing || document.capabilities.canManage;
}
/** One reader predicate per catalog snapshot, for lists of folders. */
export function useCloudReaderLookup(): (folder: string) => boolean {
  const documents = useSyncExternalStore(subscribeCloudWorkspaces, getCloudWorkspaceDocuments, getCloudWorkspaceDocuments);
  return useMemo(() => {
    const readers = new Set(documents.filter(doc => doc.sharing?.readOnly === true).map(doc => doc.id));
    return (folder: string) => {
      const target = parseCloudWorkspaceKey(folder);
      return !!target && readers.has(target.workspaceId);
    };
  }, [documents]);
}

/** No-Creator bar: whether a folder's document negotiated team ownership and has no Creator (exact organization + workspace). */
export function useCloudNoCreatorLookup(): (folder: string) => boolean {
  const documents = useSyncExternalStore(subscribeCloudWorkspaces, getCloudWorkspaceDocuments, getCloudWorkspaceDocuments);
  return useMemo(() => {
    const none = new Set(documents.filter(doc => doc.sharing?.ownership && doc.ownerUserId === null).map(doc => `${doc.organizationId}|${doc.id}`));
    return (folder: string) => {
      const target = parseCloudWorkspaceKey(folder);
      return !!target && none.has(`${target.organizationId}|${target.workspaceId}`);
    };
  }, [documents]);
}

/** The folder's cloud document when it carries Team sharing fields (a stable reference), else null. */
export function useCloudFolderSharedDocument(folder: string | null | undefined) {
  const read = () => {
    const target = folder ? parseCloudWorkspaceKey(folder) : null;
    const doc = target ? cloudWorkspaceDocument(target) : undefined;
    return doc?.sharing ? doc : null;
  };
  return useSyncExternalStore(subscribeCloudWorkspaces, read, read);
}
