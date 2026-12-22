import { isRemoteDestinationValue, parseRemoteScopedId, remoteWorkspaceKey } from "@zeros/protocol/remote-host";

/** A row that names a remote host anywhere in its identity belongs to that
 * host. Renderer caches, boot restore and the Local engine mirror must never
 * hold it, including when the value is malformed. */
export function isRemoteChatRow(row: {
  id?: unknown;
  folder?: unknown;
  sourceChatId?: unknown;
  parentChatId?: unknown;
  rootChatId?: unknown;
}): boolean {
  return [row.id, row.folder, row.sourceChatId, row.parentChatId, row.rootChatId].some(isRemoteDestinationValue);
}

export function isRemoteWorkspaceRow(row: {
  placement?: unknown;
  id?: unknown;
  path?: unknown;
  repoRoot?: unknown;
  repoSlug?: unknown;
  parentWorkspaceId?: unknown;
}): boolean {
  return row.placement === "remote" ||
    [row.id, row.path, row.repoRoot, row.repoSlug, row.parentWorkspaceId].some(isRemoteDestinationValue);
}

/** The workspace a remote chat id names; null for any other id. */
export function remoteFolderForChatId(id: string): string | null {
  try {
    const target = parseRemoteScopedId(id);
    return target && remoteWorkspaceKey(target);
  } catch {
    return null;
  }
}

export { isRemoteDestinationValue };
