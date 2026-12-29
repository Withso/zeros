import type { ChatRowWire } from "../features/agent/agent-history-client";
import { isCloudWorkspace } from "../platform/bridge/cloud-workspace-key";
import { sanitizeChatDirectories } from "./chat-boot-cache";
import { normalizeChatPermissionMode } from "./chat-permission";
import { readStatusNote } from "./status-note";
import type { ChatThread } from "./store";

/** ChatThread → SQLite wire row. Every field stays JSON-safe, so IPC needs no
 *  custom serializer. */
export function threadToRow(c: ChatThread): ChatRowWire {
  return {
    id: c.id,
    folder: c.folder ?? "",
    agentId: c.agentId ?? null,
    agentName: c.agentName ?? null,
    model: c.model ?? null,
    effort: c.effort,
    permissionMode: c.permissionMode,
    lastModeId: c.lastModeId ?? null,
    prePlanModeId: c.prePlanModeId ?? null,
    fast: !!c.fast, ...(c.speed ? { speed: c.speed } : {}),
    additionalDirectories: sanitizeChatDirectories(c.additionalDirectories),
    title: c.title ?? "",
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
    sessionId: c.sessionId ?? null,
    providerBinding: c.providerBinding ?? null,
    providerMetadata: c.providerMetadata ?? null,
    pinned: !!c.pinned,
    archived: !!c.archived,
    sourceChatId: c.sourceChatId ?? null,
    kind: c.kind ?? null,
  };
}

/** SQLite wire row → ChatThread, normalizing legacy and unknown values. */
export function rowToThread(r: ChatRowWire): ChatThread {
  const validEffort = [
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
    "ultracode",
    "persistent",
  ] as const;
  type Effort = (typeof validEffort)[number];
  const effort: Effort = (validEffort as readonly string[]).includes(r.effort)
    ? (r.effort as Effort)
    : "high";
  // Normalize the persisted posture, migrating the legacy vocabulary
  // (full/auto-edit/ask/plan-only) to the current one.
  const permissionMode = normalizeChatPermissionMode(r.permissionMode);
  // The wire widens `kind` to a nullable string so legacy rows round-trip;
  // anything else becomes undefined (== "chat").
  const resolvedKind: ChatThread["kind"] =
    r.kind === "terminal" || r.kind === "chat" || r.kind === "side" ? r.kind : undefined;
  const providerBinding =
    r.providerBinding?.providerId === r.agentId ? r.providerBinding : undefined;
  const statusNote = readStatusNote(r.statusNote);
  return {
    id: r.id,
    composerMode: r.composerMode === "design" ? "design" : "code",
    composerModeRevision: Number.isSafeInteger(r.composerModeRevision) && r.composerModeRevision! >= 0 ? r.composerModeRevision : 0,
    folder: r.folder,
    agentId: r.agentId,
    agentName: r.agentName,
    model: r.model,
    effort,
    permissionMode,
    // Exact mode ids round-trip as-is (string|null) — they're validated against
    // the live agent's advertised modes at reconcile time, not here.
    ...(r.lastModeId ? { lastModeId: r.lastModeId } : {}),
    ...(r.prePlanModeId ? { prePlanModeId: r.prePlanModeId } : {}),
    fast: !!r.fast, ...(r.speed ? { speed: r.speed } : {}),
    additionalDirectories: sanitizeChatDirectories(r.additionalDirectories),
    // A Cloud chat's row is made there with its first message, and has no name yet.
    title: r.title || (isCloudWorkspace(r.folder) ? "Untitled" : r.title),
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    sessionId: r.sessionId ?? undefined,
    providerBinding,
    providerMetadata: providerBinding
      ? (r.providerMetadata ?? undefined)
      : undefined,
    pinned: r.pinned,
    archived: r.archived,
    sourceChatId: r.sourceChatId ?? undefined,
    kind: resolvedKind,
    ...(r.parentChatId && r.rootChatId
      ? { parentChatId: r.parentChatId, rootChatId: r.rootChatId }
      : {}),
    ...(statusNote ? { statusNote } : {}),
  };
}
