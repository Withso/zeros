import type { ChatSpeed } from "@zeros/protocol/codex-service-tiers";
// Typed chat and transcript access over workspace-bridge.ts. The engine's Zeros
// DB is the single source of truth and persists messages on emit, so there is no
// renderer write path for transcripts. Per-client UI state lives in
// device-local.ts.

import { nativeInvoke } from "../../platform/runtime";
import {
  listContextGraph,
  notifyContextGraphChanged,
} from "../../platform/context-graph";
import type { AgentMessage } from "./use-agent-session";
import { isUserPromptRow, type LeadingPrompt } from "./transcript-leading-prompt";
import { inspectOrphanedLocalTool } from "./renderers/tool-readiness";
import { decodeStoredAgentMessage, type StoredAgentMessageSource } from "@zeros/protocol/agent-messages";
import type {
  ProviderBinding,
  ProviderMetadata,
} from "@zeros/protocol/identities";
import {
  isAgentAttachmentDiskPath,
  readAgentAttachmentFile,
} from "./attachment-file-reader";
import { getActiveBridge } from "../../platform/bridge/active-bridge";
import { runtimeExecutionKey } from "../../platform/bridge/ws-client";
import { WorkspaceRuntimeClient } from "../../platform/bridge/workspace-runtime-client";
import { parseCloudScopedId, parseCloudWorkspaceKey } from "../../platform/bridge/cloud-workspace-key";
import { resolveBridgeWorkspaceIdForCwd } from "../../platform/bridge/workspace-id-resolver";
import {
  bridgeAttachmentWrite,
  bridgeChatList,
  bridgeChatSnapshot,
  bridgeChatDelete,
  bridgeChatDeleteUnused,
  bridgeChatClearProviderIdentity,
  bridgeChatSwitchAgent,
  bridgeChatBulkUpsert,
  bridgeChatCreateChild,
  bridgeMessageWindow,
  bridgeMessageWindowSnapshot,
  bridgeMessageWindowOlder,
  bridgePreviousMessageId,
  bridgeMessagePrompts,
  bridgeMessageClear,
  bridgeMessageTruncateFrom,
  bridgeDbHead,
  workspaceOp,
  bridgeDbPull,
  bridgeChatSummaries,
  type MessageSearchHit,
  type DbPullResult,
  type ChatMessageDelta,
  type ChatSnapshotWire,
  type MessageWindowSnapshot,
  type ChatPromptIndexEntry,
} from "../../platform/bridge/workspace-bridge";

export type { MessageSearchHit, DbPullResult, ChatMessageDelta, ChatPromptIndexEntry };
export { cachedWindowOlderMessages } from "./cloud-cached-transcript-page";

function requireBridge(action: string) {
  const bridge = getActiveBridge();
  if (!bridge) {
    throw new Error(
      `Can't ${action}: not connected to the Zeros engine yet — try again in a moment.`,
    );
  }
  return bridge;
}

export interface PersistedMessageWire {
  msgId: string;
  kind: string;
  /** JSON-serialized AgentMessage (string, not parsed) so the wire envelope
   *  stays stable as the message shape evolves. */
  payload: string;
  createdAt: number;
}

export function fromPersistedMessage(
  p: PersistedMessageWire,
  source?: StoredAgentMessageSource,
): AgentMessage | null {
  if (!p.msgId || !Number.isFinite(p.createdAt)) return null;
  const message = decodeStoredAgentMessage(p, source);
  if (source === "cloud" && message.kind === "error_notice" && message.rawMessage !== undefined) {
    // Older workers kept provider diagnostics in the notice payload.
    const { rawMessage: _rawMessage, ...displayNotice } = message;
    return displayNotice;
  }
  return source === "local" ? inspectOrphanedLocalTool(message, () => JSON.parse(p.payload)) : message;
}

const transcriptSource = (chatId: string): StoredAgentMessageSource => parseCloudScopedId(chatId) ? "cloud" : "local";

/** Persist the exact user row needed for sign-in or failed-send recovery.
 * Uses the engine's existing message upsert, including before admission. */
export async function persistAuthenticationPrompt(
  bridge: import("../../platform/bridge/ws-client").RuntimeClient,
  chatId: string,
  message: import("./use-agent-session").AgentTextMessage,
): Promise<void> {
  const result = (await workspaceOp(bridge, "messages.import", {
    chatId,
    messages: [
      {
        msgId: message.id,
        kind: message.kind,
        payload: JSON.stringify(message),
        createdAt: message.createdAt,
      },
    ],
  })) as { imported?: number };
  if (result.imported !== 1)
    throw new Error("Could not save the message for retry.");
}

function transcriptRow(message: AgentMessage) {
  return {
    msgId: message.id,
    kind: message.kind,
    payload: JSON.stringify(message),
    createdAt: message.createdAt,
  };
}

/** Persist one Zeros-authored transcript row (a user-applied agent switch)
 * through the engine's message upsert. */
export async function persistTranscriptRow(
  bridge: import("../../platform/bridge/ws-client").RuntimeClient,
  chatId: string,
  message: AgentMessage,
): Promise<void> {
  const result = (await workspaceOp(bridge, "messages.import", {
    chatId,
    messages: [transcriptRow(message)],
  })) as { imported?: number };
  if (result.imported !== 1) throw new Error("Could not save the switch.");
}

/** Cloud: the worker stops the chat, swaps its agent, clears the old
 * provider's identity and saves the switch row in one operation. */
export function switchCloudChatAgent(
  bridge: import("../../platform/bridge/ws-client").RuntimeClient,
  input: {
    chatId: string;
    fromAgentId: string;
    agentId: string;
    model: string | null;
    effort: string;
    fast: boolean;
    speed?: ChatSpeed;
    message: AgentMessage;
  },
) {
  const { message, ...rest } = input;
  return bridgeChatSwitchAgent(bridge, { ...rest, message: transcriptRow(message) });
}

export async function windowMessages(
  chatId: string,
  limit: number,
  before?: number,
): Promise<AgentMessage[]> {
  return (await windowMessagesSnapshot(chatId, limit, before)).messages;
}

export type AgentMessageWindow = Omit<MessageWindowSnapshot, "messages" | "turnOpening"> & {
  messages: AgentMessage[];
  /** The opening prompt of the turn the window starts inside. */
  leadingPrompt?: LeadingPrompt;
};

function leadingPromptFromWire(
  row: PersistedMessageWire | undefined,
  messages: readonly AgentMessage[],
  source: StoredAgentMessageSource,
): LeadingPrompt | undefined {
  if (!row) return undefined;
  const message = fromPersistedMessage(row, source);
  return isUserPromptRow(message) &&
    !messages.some((candidate) => candidate.id === message.id)
    ? message
    : undefined;
}

export async function windowMessagesSnapshot(
  chatId: string,
  limit: number,
  before?: number,
): Promise<AgentMessageWindow> {
  const bridge = requireBridge("load the chat transcript");
  const page = await bridgeMessageWindowSnapshot(bridge, chatId, limit, before);
  const { turnOpening, ...rest } = page;
  const source = transcriptSource(chatId);
  const messages = page.messages
    .map(row => fromPersistedMessage(row, source))
    .filter((m): m is AgentMessage => m !== null);
  const leadingPrompt = leadingPromptFromWire(turnOpening, messages, source);
  return { ...rest, messages, ...(rest.complete !== undefined ? { complete: rest.complete && messages.length === page.messages.length } : {}),
    ...(leadingPrompt ? { leadingPrompt } : {}) };
}

export async function probeOlderMessages(chatId: string, beforeMsgId: string) {
  const id = await bridgePreviousMessageId(requireBridge("check for older messages"), chatId, beforeMsgId);
  return id ? [{ id }] : [];
}

/** Fetch the next page of older messages relative to the oldest
 *  visible message. Chronological order; renderer prepends. Empty = no older
 *  rows (renderer hides "Load older"). */
export async function windowOlderMessages(
  chatId: string,
  limit: number,
  beforeMsgId: string,
): Promise<AgentMessage[]> {
  const rows = await bridgeMessageWindowOlder(
    requireBridge("load older chat messages"),
    chatId,
    limit,
    beforeMsgId,
  );
  const source = transcriptSource(chatId);
  return rows
    .map(row => fromPersistedMessage(row, source))
    .filter((m): m is AgentMessage => m !== null);
}

/** Every prompt of a chat, oldest-first: Local engine history, or the cloud
 *  control plane's mirror (never the worker). */
export function listChatPrompts(chatId: string): Promise<ChatPromptIndexEntry[]> {
  return bridgeMessagePrompts(requireBridge("list the chat's prompts"), chatId);
}

/** The engine clamps messages.window / messages.windowOlder at 1000 rows for
 *  every caller (workspace/service.ts), so this is the largest useful page.
 *  Asking for MORE than the clamp is harmless — the walk never treats a short
 *  page as the end of history, so the two numbers are not coupled. */
const TRANSCRIPT_PAGE = 1000;

/** A page can carry megabytes of tool payloads — well past what the 10s
 *  default (sized for small metadata ops) covers. */
const TRANSCRIPT_PAGE_TIMEOUT_MS = 60_000;

/** Backstop against an unterminated page walk (≈200k messages). */
const TRANSCRIPT_MAX_PAGES = 200;

/** Stop the walk once we hold more raw payload than the formatter could
 *  possibly keep (it caps the document at TRANSCRIPT_TOTAL_MAX and only ever
 *  shrinks payloads from there). Generous headroom over that cap, since
 *  per-field clipping means raw bytes and rendered bytes aren't 1:1.
 *
 *  Safe precisely BECAUSE both halves run newest-first: this walk pages
 *  backwards from the tail, and the formatter fills from the newest section
 *  back — so the rows we stop short of are the oldest, which are exactly the
 *  ones the formatter would have dropped anyway. Without this, a tool-heavy
 *  chat pulls hundreds of MB across 200 round trips to render 2 MB. */
const TRANSCRIPT_CHAR_BUDGET = 4_000_000;

/** Is `beforeMsgId` the oldest row this chat has? One row, not one page — the
 *  answer is a single bit and the walk only asks after it already holds
 *  megabytes.
 *
 *  A failure answers "no". This runs only on the bound path, where the
 *  alternative to a cheap wrong-in-the-safe-direction answer is failing a
 *  transcript read that has otherwise entirely succeeded: telling the user
 *  their copy may be partial costs them a sentence, and throwing costs them
 *  the transcript. */
async function noOlderThan(
  bridge: Parameters<typeof bridgeMessageWindowOlder>[0],
  chatId: string,
  beforeMsgId: string,
): Promise<boolean> {
  try {
    const probe = await bridgeMessageWindowOlder(
      bridge,
      chatId,
      1,
      beforeMsgId,
      TRANSCRIPT_PAGE_TIMEOUT_MS,
    );
    return probe.length === 0;
  } catch {
    return false;
  }
}

export interface LoadedTranscript {
  /** Chronological, oldest-first. */
  messages: AgentMessage[];
  /** False when a bound stopped the walk before the start of history, so the
   *  caller can say the copy is partial instead of reporting it complete. */
  complete: boolean;
}

/** A chat's persisted transcript, oldest-first, for "copy transcript", which
 *  must not stop at the renderer's window (a background slot may be empty or
 *  hold only a prefetch window, and the active one is capped), so it pages the
 *  engine. It cursors on the raw wire `msgId`, so a page whose rows all fail to
 *  parse can't read as the end, and only an empty page ends the walk, so a
 *  lower engine clamp can't silently cap every copy. */
export async function loadFullTranscript(
  chatId: string,
): Promise<LoadedTranscript> {
  const bridge = requireBridge("copy the chat transcript");
  const pages: PersistedMessageWire[][] = [];
  let page = await bridgeMessageWindow(
    bridge,
    chatId,
    TRANSCRIPT_PAGE,
    undefined,
    TRANSCRIPT_PAGE_TIMEOUT_MS,
  );
  let chars = 0;
  let complete = true;
  while (page.length > 0) {
    pages.unshift(page);
    for (const r of page) chars += r.payload.length;
    if (
      pages.length >= TRANSCRIPT_MAX_PAGES ||
      chars >= TRANSCRIPT_CHAR_BUDGET
    ) {
      // Hitting the byte budget is not the same as leaving history behind, and the
      // difference is user-visible (`complete: false` drives the partial-copy
      // messages): one page of a tool-heavy chat can exceed 4 MB while the chat is
      // complete. So ask for one row older than the oldest held; `limit: 1` stays
      // below any engine clamp, and an empty answer is the same proof of end.
      complete = await noOlderThan(bridge, chatId, page[0].msgId);
      break;
    }
    page = await bridgeMessageWindowOlder(
      bridge,
      chatId,
      TRANSCRIPT_PAGE,
      page[0].msgId,
      TRANSCRIPT_PAGE_TIMEOUT_MS,
    );
  }
  const source = transcriptSource(chatId);
  return {
    messages: pages
      .flat()
      .map(row => fromPersistedMessage(row, source))
      .filter((m): m is AgentMessage => m !== null),
    complete,
  };
}

export async function clearChat(chatId: string): Promise<void> {
  await bridgeMessageClear(requireBridge("clear the chat transcript"), chatId);
}

/** Incremental delta sync. `dbHead()` is the engine's current global
 *  rev (a client's cursor right after a full load); `dbPull(since)` returns only
 *  what changed after the cursor (chat upserts + deleted ids). */
export async function dbHead(): Promise<number> {
  return bridgeDbHead(requireBridge("read the database revision"));
}

export async function dbPull(since: number): Promise<DbPullResult> {
  return bridgeDbPull(requireBridge("sync chat changes"), since);
}

/** Drop the message with the given id and
 *  every later message for this chat. The click-to-edit flow calls this before
 *  re-sending the edited prompt so the stored history matches the in-memory
 *  truncation. */
export async function truncateMessagesFrom(
  chatId: string,
  fromMsgId: string,
  bridge = requireBridge("truncate the chat transcript"),
): Promise<number> {
  await bridgeMessageTruncateFrom(bridge, chatId, fromMsgId);
  return 0;
}

/** Hand-maintained 1:1 mirror of the engine's `ChatSummaryRow`
 *  (engine/db/chats.ts). There is no schema and no coercion at this boundary —
 *  the bridge result is a bare cast — so the two interfaces must be edited
 *  together or the renderer reads undefined. */
export interface ChatSummaryWire {
  chatId: string;
  title: string;
  folder: string;
  summary: string;
  summaryAt: number;
  /** The agent that authored the prior chat, used to
   *  render its monochrome logo on the summary pill. Null when no agent bound. */
  agentId: string | null;
  agentName: string | null;
  /** Prompts the user sent to this agent — the number on a transcript pill.
   *  NOT the persisted row count, which counts every tool call and reasoning
   *  block and so reported "55 messages" for a two-question chat. See the
   *  field's doc on the engine side. */
  userMessageCount: number;
  /** Epoch ms of the newest message; 0 when unknown. "Last active" in the
   *  transcript hover preview. Never an ordering key. */
  lastMessageAt: number;
}

/** Prior chats in this folder with a summary (the first user message), newest
 *  chat first by CREATION date. Drives the "Add chat transcripts" pill row on
 *  an empty chat. Served from the engine over the shared bridge. */
export async function listChatSummariesForFolder(args: {
  folder: string;
  excludeChatId?: string;
}): Promise<ChatSummaryWire[]> {
  if (!args.folder) return [];
  return bridgeChatSummaries(
    requireBridge("list chat summaries"),
    args.folder,
    args.excludeChatId,
  );
}

export type { AttachmentWriteResult } from "@zeros/protocol/attachment-policy";
import type { AttachmentWriteResult, AttachmentTransferOptions } from "@zeros/protocol/attachment-policy";

export interface AttachmentReadResult {
  base64: string;
  mimeType: string;
  bytes: number;
}

/** Only context-graph paths minted by the attachment writer (plus the previous
 *  chat-scoped layout during migration) are valid transcript references. A
 *  transcript can arrive over sync/import, so never let a forged `diskPath`
 *  turn edit-resend into an arbitrary workspace-file reader. */
export { isAgentAttachmentDiskPath } from "./attachment-file-reader";

/** Persist a base64-encoded attachment into the workspace's context graph
 *  (`<cwd>/.context/<scope>/attachments/<attachmentId>/<file>`) and
 *  return both the absolute and cwd-relative paths. Every composer attachment
 *  lands here the moment it is staged — images so non-vision agents can
 *  reference them by path, text files / transcripts so the Context tab canvas
 *  shows what was attached. `chatId` is provenance only and optional: staging
 *  happens before the first prompt creates the chat. Unrelated to chat
 *  storage — a dedicated file-write IPC. */
type ContextAttachmentWriteArgs = AttachmentTransferOptions & {
  cwd: string;
  chatId?: string | null;
  attachmentId: string;
  base64: string;
  mimeType: string;
  filename: string;
  managedHandoff?: boolean;
};

/** Capture both transport and destination for the WHOLE import, including
 * queued chunks. A runtime switch must reject, never redirect a later chunk. */
export function createContextAttachmentWriter(cwd: string): (args: ContextAttachmentWriteArgs) => Promise<AttachmentWriteResult> {
  const bridge = getActiveBridge();
  const executionKey = bridge ? runtimeExecutionKey(bridge.executionIdentity) : null;
  const cloud = parseCloudWorkspaceKey(cwd);
  const workspaceBridge = bridge instanceof WorkspaceRuntimeClient ? bridge : null;
  const accessKey = workspaceBridge?.workspaceAccessKey(cwd);
  let admittedKey: string | undefined;
  let workspace: Promise<string> | undefined;
  const assertTarget = () => {
    if (bridge !== getActiveBridge() || (bridge && runtimeExecutionKey(bridge.executionIdentity) !== executionKey) ||
      (workspaceBridge && (workspaceBridge.workspaceAccessKey(cwd) !== accessKey ||
        (admittedKey !== undefined && workspaceBridge.workspaceExecutionKey(cwd) !== admittedKey)))) {
      throw new Error("The attachment workspace changed — return to its workspace and retry");
    }
  };
  return async (args) => {
    assertTarget();
    let result: AttachmentWriteResult;
    if (bridge) {
      workspace ??= (async () => {
        // Selecting a file is explicit work. Wake before chunk transfer so a
        // stopped VM never waits for a prompt that is itself waiting on upload.
        if (cloud && workspaceBridge) await workspaceBridge.openWorkspace(cloud, { reason: "interaction" });
        assertTarget();
        admittedKey = workspaceBridge?.workspaceExecutionKey(cwd);
        return await resolveBridgeWorkspaceIdForCwd(bridge, cwd) ?? cwd;
      })();
      const workspaceId = await workspace;
      assertTarget();
      result = await bridgeAttachmentWrite(bridge, workspaceId, args);
    } else {
      result = await nativeInvoke<AttachmentWriteResult>("agent_attachment_write", { ...args });
    }
    assertTarget();
    if (!result.skipped && !result.pending) notifyContextGraphChanged(cwd);
    return result;
  };
}

export async function writeContextAttachment(args: ContextAttachmentWriteArgs): Promise<AttachmentWriteResult> {
  return createContextAttachmentWriter(args.cwd)(args);
}

/** Resolve a persisted disk reference back to prompt bytes for edit-resend.
 *  The base64 exists only for this read/send call; it is never copied into the
 *  message or composer document. Legacy data-URL messages bypass this path in
 *  reconstruct.ts and remain editable. */
export async function readImageAttachment(args: {
  cwd: string;
  diskPath: string;
  attachmentId?: string;
  mimeType: string;
}): Promise<AttachmentReadResult> {
  if (!isAgentAttachmentDiskPath(args.diskPath)) {
    throw new Error("invalid image attachment path");
  }
  const result = await readAgentAttachmentFile(args);
  if (result?.kind !== "image" || !result.dataUrl) {
    throw new Error(
      result?.kind === "too-large"
        ? "saved image is too large to re-send"
        : "saved image is no longer available",
    );
  }
  const match = /^data:([^;]+);base64,(.+)$/.exec(result.dataUrl);
  if (!match) throw new Error("saved image data is invalid");
  return {
    base64: match[2],
    mimeType: match[1] || args.mimeType,
    bytes: result.bytes,
  };
}

/** Locate a graph record from its durable attachment id. Images persist a
 *  `diskPath` on the sent bubble; text attachments persist only the id, and
 *  the physical filename is the ENGINE's sanitised form of the original name
 *  (files/context-graph.ts owns that sanitiser precisely so nobody keeps a
 *  second copy). So ask the store where the record is rather than rebuilding
 *  the path here. A graph past the engine's listing cap can hide a record; the
 *  caller then reports the attachment unavailable, exactly as before. */
async function contextGraphPathForAttachment(
  cwd: string,
  attachmentId: string,
): Promise<string | null> {
  const graph = await listContextGraph(cwd);
  return (
    graph.items.find((item) => item.attachmentId === attachmentId)?.relPath ??
    null
  );
}

/** Resolve a text attachment's body back out of its context-graph record.
 *
 *  Edit-in-place rebuilds text chips WITHOUT their bytes: the sent bubble
 *  keeps the graph reference, never the body (reconstruct.ts), because a
 *  transcript row must not carry a second copy of every file. Without this
 *  read, re-sending an edited message silently dropped every text attachment
 *  it carried — including the `.txt` a long clipboard paste now becomes, which
 *  used to be inline prompt text that round-tripped through edit for free.
 *
 *  Returns null when the record is gone or is no longer readable as text; the
 *  caller reports that as a skipped attachment rather than sending an empty
 *  `<file>` block that would tell the agent the file was empty. */
export async function readTextAttachment(args: {
  cwd: string;
  attachmentId: string;
  /** Preferred when the sent bubble carried one; images always do. */
  diskPath?: string;
}): Promise<string | null> {
  const diskPath =
    args.diskPath && isAgentAttachmentDiskPath(args.diskPath)
      ? args.diskPath
      : await contextGraphPathForAttachment(args.cwd, args.attachmentId);
  if (!diskPath || !isAgentAttachmentDiskPath(diskPath)) return null;
  const result = await readAgentAttachmentFile({
    cwd: args.cwd,
    diskPath,
    attachmentId: args.attachmentId,
  });
  return result?.kind === "text" ? (result.content ?? null) : null;
}

// There is deliberately NO remove counterpart: the context graph is
// append-only from the app (context-graph-staging.ts) — a record leaves the
// graph only when the user deletes it on disk.

/** Wire shape mirrors the engine chats row. The renderer translates to/from the
 *  in-memory ChatThread shape because store.tsx is the single source of truth on
 *  field types (booleans, optional fields). */
export interface ChatRowWire {
  id: string;
  composerMode?: "code" | "design";
  composerModeRevision?: number;
  folder: string;
  agentId: string | null;
  agentName: string | null;
  model: string | null;
  effort: string;
  permissionMode: string;
  /** Exact agent mode id the user last selected (lossless vs permissionMode);
   *  null ≡ unset. Lets bypass/auto survive a restart. */
  lastModeId: string | null;
  /** Mode to return to when the Plan toggle is switched off; null ≡ unset. */
  prePlanModeId: string | null;
  fast: boolean;
  speed?: ChatSpeed;
  /** Extra dirs Claude can access beyond `folder` (the `/add-dir` command).
   *  Absolute paths; JSON-array TEXT in the engine `chats` table. */
  additionalDirectories: string[];
  title: string;
  createdAt: number;
  updatedAt: number;
  /** Read/downgrade compatibility only. Live routing uses executionId and
   * durable resume uses providerBinding. */
  sessionId: string | null;
  providerBinding?: ProviderBinding | null;
  providerMetadata?: ProviderMetadata | null;
  pinned: boolean;
  archived: boolean;
  sourceChatId: string | null;
  /** "chat" | "terminal" | null. NULL is the legacy chat marker for rows written
   *  before the Conversation pane terminal-tab feature shipped. */
  kind: string | null;
  /** Read-only `zeros local` lineage; omitted for a chat no agent started. */
  parentChatId?: string | null;
  rootChatId?: string | null;
  /** The agent's status, read-only (readStatusNote checks it); absent from an engine or worker that has none. */
  statusNote?: unknown;
}

export async function dbListChats(): Promise<ChatRowWire[]> {
  return bridgeChatList(requireBridge("list chats"));
}

/** Atomic live rows + deletion identities for exact boot reconciliation. */
export async function dbChatSnapshot(): Promise<ChatSnapshotWire> {
  return bridgeChatSnapshot(requireBridge("load the chat snapshot"));
}

export async function dbDeleteChat(id: string): Promise<void> {
  await bridgeChatDelete(requireBridge("delete the chat"), id);
}

/** Local only: see bridgeChatDeleteUnused. */
export async function dbDeleteUnusedChat(id: string, draft = false): Promise<void> {
  await bridgeChatDeleteUnused(requireBridge("close the chat"), id, draft);
}

export async function dbClearChatProviderIdentity(input: {
  chatId: string;
  agentId: string;
  resumeId: string;
}): Promise<boolean> {
  return bridgeChatClearProviderIdentity(
    requireBridge("clear a stale chat provider binding"),
    input,
  );
}

/** Local only: persist `chat` linked as a child of `parentChatId`. */
export async function dbCreateChildChat(
  chat: ChatRowWire,
  parentChatId: string,
): Promise<{ parentChatId: string; rootChatId: string }> {
  return bridgeChatCreateChild(requireBridge("add a child session"), chat, parentChatId);
}

export async function dbReplaceAllChats(chats: ChatRowWire[]): Promise<void> {
  await bridgeChatBulkUpsert(requireBridge("save chats"), chats);
}
