import {
  sameProviderBinding,
  sameProviderMetadata,
} from "@zeros/protocol/identities";

import { isNamedChatTitle } from "../shared/lib/workspace-name";
import type { ChatThread } from "./store";
import { cloudWorkspaceKey, isCloudWorkspace, parseCloudWorkspaceKey, type CloudWorkspaceTarget } from "../platform/bridge/cloud-workspace-key";
import { isRemoteChatRow } from "./remote-destination";
import { sameStatusNote } from "./status-note";

/** A backend snapshot says nothing about an unqueried owner. Retain its boot
 * cache, but wait for that backend's confirmation before writing it back. */
export function canMirrorChat(
  chat: Pick<ChatThread, "folder"> & Partial<Pick<ChatThread, "id" | "sourceChatId" | "parentChatId" | "rootChatId">>,
  confirmedCloudWorkspaces: ReadonlySet<string>,
  confirmedLocalChats = true,
  canSyncCloud?: (target: CloudWorkspaceTarget) => boolean,
): boolean {
  if (isRemoteChatRow(chat)) return false;
  if (!isCloudWorkspace(chat.folder)) return confirmedLocalChats;
  try {
    const owner = parseCloudWorkspaceKey(chat.folder);
    return owner !== null && confirmedCloudWorkspaces.has(cloudWorkspaceKey(owner)) && (canSyncCloud?.(owner) ?? true);
  } catch {
    return false;
  }
}

function sameComposerMode(left: ChatThread, right: ChatThread): boolean {
  return (left.composerMode ?? "code") === (right.composerMode ?? "code") &&
    (left.composerModeRevision ?? 0) === (right.composerModeRevision ?? 0);
}

function sameDirectories(left: string[], right: string[]): boolean {
  return (
    left.length === right.length &&
    left.every((directory, index) => directory === right[index])
  );
}

type PersistedChatField = readonly [name: string, same: (left: ChatThread, right: ChatThread) => boolean];
const PERSISTED_CHAT_FIELDS: readonly PersistedChatField[] = [
  ["id", (l, r) => l.id === r.id],
  ["folder", (l, r) => l.folder === r.folder],
  ["kind", (l, r) => l.kind === r.kind],
  ["agentId", (l, r) => l.agentId === r.agentId],
  ["agentName", (l, r) => l.agentName === r.agentName],
  ["model", (l, r) => l.model === r.model],
  ["effort", (l, r) => l.effort === r.effort],
  ["speed", (l, r) => (l.speed === "ultrafast") === (r.speed === "ultrafast")],
  ["fast", (l, r) => l.fast === r.fast],
  ["permissionMode", (l, r) => l.permissionMode === r.permissionMode],
  ["lastModeId", (l, r) => l.lastModeId === r.lastModeId],
  ["prePlanModeId", (l, r) => l.prePlanModeId === r.prePlanModeId],
  ["composerMode", (l, r) => (l.composerMode ?? "code") === (r.composerMode ?? "code")],
  ["composerModeRevision", (l, r) => (l.composerModeRevision ?? 0) === (r.composerModeRevision ?? 0)],
  ["title", (l, r) => l.title === r.title],
  ["createdAt", (l, r) => l.createdAt === r.createdAt],
  ["updatedAt", (l, r) => l.updatedAt === r.updatedAt],
  ["sessionId", (l, r) => l.sessionId === r.sessionId],
  ["providerBinding", (l, r) => sameProviderBinding(l.providerBinding, r.providerBinding)],
  ["providerMetadata", (l, r) => sameProviderMetadata(l.providerMetadata, r.providerMetadata)],
  ["pinned", (l, r) => l.pinned === r.pinned],
  ["archived", (l, r) => l.archived === r.archived],
  ["sourceChatId", (l, r) => l.sourceChatId === r.sourceChatId],
  ["parentChatId", (l, r) => l.parentChatId === r.parentChatId],
  ["rootChatId", (l, r) => l.rootChatId === r.rootChatId],
  ["statusNote", (l, r) => sameStatusNote(l.statusNote, r.statusNote)],
  ["additionalDirectories", (l, r) => sameDirectories(l.additionalDirectories ?? [], r.additionalDirectories ?? [])],
];

/** Semantic equality for a persisted chat row. `updatedAt` alone is not enough:
 * older builds did not consistently touch it for every picker field. */
export function samePersistedChat(
  left: ChatThread,
  right: ChatThread,
): boolean {
  return PERSISTED_CHAT_FIELDS.every(([, same]) => same(left, right));
}

/** Fields a cloud worker keeps from its own row on every upsert
 * (SessionStore.upsert); a pushed difference in these alone changes nothing. */
const WORKER_OWNED_CHAT_FIELDS = new Set(["createdAt", "composerModeRevision", "sessionId", "providerBinding", "providerMetadata", "statusNote"]);
/** Fields the Local engine alone writes. */
const ENGINE_OWNED_CHAT_FIELDS = new Set(["statusNote"]);

/** Whether pushing `left` over `right` could change the stored row: a chat
 * compares only the fields its engine or worker accepts from here. */
export function sameMirroredChat(left: ChatThread, right: ChatThread): boolean {
  const owned = isCloudWorkspace(left.folder) ? WORKER_OWNED_CHAT_FIELDS : ENGINE_OWNED_CHAT_FIELDS;
  return PERSISTED_CHAT_FIELDS.every(([name, same]) => owned.has(name) || same(left, right));
}

/** The rows a chat-list change writes back: new to the engine copy, or no older
 * than it and different in something the engine would store. */
export function chatsAheadOfEngine(chats: readonly ChatThread[], engine: ReadonlyMap<string, ChatThread>): ChatThread[] {
  return chats.filter((chat) => {
    const engineChat = engine.get(chat.id);
    if (!engineChat) return true;
    if (chat.updatedAt < engineChat.updatedAt) return false;
    return !sameMirroredChat(chat, engineChat);
  });
}

/** Names (never values) of the persisted fields that differ, for diagnostics. */
export function persistedChatDiff(left: ChatThread, right: ChatThread): string[] {
  return PERSISTED_CHAT_FIELDS.flatMap(([name, same]) => same(left, right) ? [] : [name]);
}

export interface ReconciledChatSnapshot {
  /** Stable local array when the authoritative snapshot changes nothing. */
  chats: ChatThread[];
  /** Local-only/newer rows that genuinely need write-through to the engine. */
  rowsToPush: ChatThread[];
  /** Cached rows removed by an authoritative engine tombstone. */
  removedIds: string[];
}

/**
 * Reconcile the synchronous boot cache with one complete engine snapshot.
 *
 * The engine wins timestamp ties, tombstones win over stale cache rows, and a
 * genuinely newer/local-only renderer row is retained for crash-safe
 * write-through. Unchanged local objects and arrays retain identity so a
 * background DB_CHANGED read cannot remount the chat surface.
 */
export function reconcileChatSnapshot(
  local: ChatThread[],
  remote: ChatThread[],
  remoteDeletedIds: Iterable<string>,
  confirmedCloudWorkspaces: Iterable<string> = [],
  confirmedLocalChats = true,
): ReconciledChatSnapshot {
  const confirmed = new Set(confirmedCloudWorkspaces);
  const deleted = new Set(remoteDeletedIds);
  const remoteById = new Map<string, ChatThread>();
  for (const chat of remote) {
    if (!canMirrorChat(chat, confirmed, confirmedLocalChats)) continue;
    remoteById.set(chat.id, chat);
    // A live row represents a recreation and is newer than an old tombstone.
    deleted.delete(chat.id);
  }

  const chats: ChatThread[] = [];
  const rowsToPush: ChatThread[] = [];
  const removedIds: string[] = [];

  for (const localChat of local) {
    // Transport retention may predate a completed delete, restore or edit in
    // this consumer. Neither stale rows nor stale tombstones own this backend.
    if (!canMirrorChat(localChat, confirmed, confirmedLocalChats)) {
      chats.push(localChat);
      continue;
    }
    if (deleted.has(localChat.id)) {
      removedIds.push(localChat.id);
      continue;
    }

    let remoteChat = remoteById.get(localChat.id);
    if (!remoteChat) {
      // The row may have been created immediately before a crash, before the
      // bridge write landed. No tombstone means preserving and backfilling it
      // is safer than silently losing the user's chat.
      chats.push(localChat);
      if (canMirrorChat(localChat, confirmed, confirmedLocalChats)) rowsToPush.push(localChat);
      continue;
    }
    remoteById.delete(localChat.id);

    // Product mode is engine-owned, with its own revision. A title/model edit
    // must neither hide a newer mode nor restore an older in-flight snapshot.
    const modeOwner = (remoteChat.composerModeRevision ?? 0) >= (localChat.composerModeRevision ?? 0)
      ? remoteChat : localChat;
    const modeFields = { composerMode: modeOwner.composerMode, composerModeRevision: modeOwner.composerModeRevision };
    if (modeOwner === localChat && remoteChat.composerModeRevision !== localChat.composerModeRevision)
      remoteChat = { ...remoteChat, ...modeFields };

    if (localChat.updatedAt > remoteChat.updatedAt) {
      const merged = modeOwner === remoteChat && !sameComposerMode(localChat, remoteChat)
        ? { ...localChat, ...modeFields } : localChat;
      // A status moves no `updatedAt`, so a row that is newer here still takes it, or its end, from the sender.
      const current = sameStatusNote(merged.statusNote, remoteChat.statusNote) ? merged : { ...merged, statusNote: remoteChat.statusNote };
      chats.push(current);
      if (canMirrorChat(merged, confirmed, confirmedLocalChats)) rowsToPush.push(merged);
    } else if (samePersistedChat(localChat, remoteChat)) {
      chats.push(localChat);
    } else {
      // The durable engine row wins older values and timestamp ties. A tie can
      // happen with legacy rows whose settings changed without touching time.
      // Only a name stays: a cloud computer makes the chat's row when it takes
      // the first message, and by then the chat can have got its name here.
      if (isCloudWorkspace(localChat.folder) && isNamedChatTitle(localChat.title) && !isNamedChatTitle(remoteChat.title)) {
        const named = { ...remoteChat, title: localChat.title };
        chats.push(samePersistedChat(localChat, named) ? localChat : named);
        rowsToPush.push(named);
      } else chats.push(remoteChat);
    }
  }

  // Engine-created chats that this renderer has never seen are appended in the
  // engine's stable order; presentation layers apply their own updatedAt sort.
  for (const chat of remote) {
    if (remoteById.has(chat.id) && !deleted.has(chat.id)) {
      chats.push(chat);
      remoteById.delete(chat.id);
    }
  }

  const stable =
    chats.length === local.length &&
    chats.every((chat, index) => chat === local[index]);
  return {
    chats: stable ? local : chats,
    rowsToPush,
    removedIds,
  };
}
