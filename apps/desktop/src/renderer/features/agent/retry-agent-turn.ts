import { TURN_CONTINUATION_PREAMBLE } from "@zeros/protocol/turn-continuation";
import type {
  AgentMessage,
  AgentTextMessage,
  MessageContentSegment,
} from "@zeros/protocol/agent-messages";
import type { ChatThread } from "../../state/store";
import { waitingForLocalRetry } from "./session-close-lifecycle";
import type { SessionsActions } from "./sessions-context";
import { messageToEditorContent } from "./composer-editor/reconstruct";
import { encodeAttachments } from "./encode-attachments";
import { loadTranscriptSnapshot } from "./chat-transcript-attach";
import { buildForkTranscriptAttachment, createForkedChat } from "./fork-chat";
import { envForChat } from "./model-catalog";
import type { ComposerAttachment } from "./composer-attachments";
import { isAutoFixNote, lastUserPrompt } from "./auth-prompt-recovery";
import { isCloudWorkspace } from "../../platform/bridge/cloud-workspace-key";
import type { ResumedMessage } from "./limit-resume";

// Shared across retained surfaces/remounts; entries live only during a retry.
const pending = new Set<string>();
const pendingCloudPrompts = new Set<string>();

function readRetryTranscript(
  source: ChatThread,
  prompt: AgentTextMessage,
  events: AgentMessage[],
) {
  return loadTranscriptSnapshot({
    chatId: source.id,
    mode: "concise",
    throughMessageId: prompt.id,
    lastMessageAt: events.reduce(
      (latest, event) => Math.max(latest, event.createdAt),
      source.updatedAt,
    ),
    meta: { title: source.title, folder: source.folder },
  });
}

export function warmRetryTranscript(
  source: ChatThread,
  prompt: AgentTextMessage,
  events: AgentMessage[],
): void {
  void readRetryTranscript(source, prompt, events).catch(() => {});
}

export function turnProducedWork(events: AgentMessage[]): boolean {
  return events.some(
    (event) =>
      (!("parentToolId" in event) || !event.parentToolId) &&
      (event.kind === "tool" ||
        event.kind === "thinking" ||
        (event.kind === "text" &&
          (event.role === "agent" || event.role === "thought") &&
          event.text.trim().length > 0)),
  );
}

export interface RetryAgentTurnRequest {
  chatId: string;
  prompt: AgentTextMessage;
  events: AgentMessage[];
  newChat: boolean;
  /** Zeros sends the message again by itself, under this id in a cloud workspace. Only what the outbox can check
   * against other devices is sent there. */
  resumeAs?: ResumedMessage;
}

interface RetryDependencies {
  sessions: Pick<
    SessionsActions,
    | "getSession"
    | "getSendGeneration"
    | "getCloseActivity"
    | "prepareForSend"
    | "ensureSession"
    | "sendPrompt"
    | "recoverCloudPrompt"
  >;
  getChat(id: string): ChatThread | undefined;
  /** Asks Auto-fix to look again. It sends its own note, if there still is something to say. */
  askAutoFix(chatId: string): Promise<void>;
  /** Publish route and destination in the same synchronous store transition. */
  publishChat(chat: ChatThread): void;
}

/** Whether this chat still ends with the prompt being retried, unchanged
 * since the user clicked: "busy" while it runs work (a compaction) or holds
 * dispatchable messages, "idle" when a retry may send. */
function ownsRetrySource(
  deps: Pick<RetryDependencies, "getChat"> & { sessions: Pick<SessionsActions, "getSession" | "getSendGeneration" | "getCloseActivity"> },
  source: ChatThread,
  prompt: AgentTextMessage,
  generation: number,
  intent?: "manual",
): "idle" | "busy" | false {
  const chat = deps.getChat(source.id);
  const session = deps.sessions.getSession(source.id);
  if (!session || session.transcriptState !== "resident" || session.transcriptPresentation) return false;
  // The opening of a long turn may sit outside the resident window. Only
  // the engine-confirmed opening can authorize this explicit retry.
  const lastPrompt = lastUserPrompt(session.messages, session.leadingPrompt);
  if (
    deps.sessions.getSendGeneration(source.id) !== generation ||
    chat?.agentId !== source.agentId ||
    chat?.folder !== source.folder ||
    lastPrompt?.id !== prompt.id
  ) return false;
  const activity = deps.sessions.getCloseActivity(source.id);
  return !activity.running && (activity.queuedCount === 0 || waitingForLocalRetry(source.id, session, intent)) ? "idle" : "busy";
}

/** Explicit user retry. Keep the failed history and composer draft, reconstruct
 * attachments from durable references, and revalidate ownership after awaits. */
export async function retryAgentTurn(
  request: RetryAgentTurnRequest,
  deps: RetryDependencies,
): Promise<void> {
  const { chatId, prompt } = request;
  const source = deps.getChat(chatId);
  const sourceSession = deps.sessions.getSession(chatId);
  if (!source?.agentId || !sourceSession) return;
  if (!request.newChat && isCloudWorkspace(source.folder) && sourceSession.cloudOutbox?.rows.some(row => row.id === prompt.id)) {
    // Durable failures stay retryable even when a later message is pending.
    // Recovery reads the original receipt first and uses the saved bytes; it
    // neither starts a bridge request nor reconstructs files from an idle VM.
    const key = JSON.stringify([chatId, prompt.id]);
    if (pendingCloudPrompts.has(key)) return;
    pendingCloudPrompts.add(key);
    try { await deps.sessions.recoverCloudPrompt(chatId, prompt.id, true, ...(request.resumeAs ? [request.resumeAs] : [])); }
    finally { pendingCloudPrompts.delete(key); }
    return;
  }
  if (pending.has(chatId)) return;
  if (request.resumeAs && isCloudWorkspace(source.folder)) return;
  const sourceGeneration = deps.sessions.getSendGeneration(chatId);
  const ownsSource = () => ownsRetrySource(deps, source, prompt, sourceGeneration, request.resumeAs ? undefined : "manual") === "idle";
  if (!ownsSource()) return;
  if (isAutoFixNote(prompt)) {
    pending.add(chatId);
    try { await deps.askAutoFix(chatId); }
    catch { throw new Error("Could not retry. Please try again."); }
    finally { pending.delete(chatId); }
    return;
  }
  // A Design execution may recover only within its existing document scope.
  if (request.newChat && sourceSession.agentRole === "design") return;
  pending.add(chatId);
  try {
    if (isCloudWorkspace(source.folder)) {
      // Unknown acceptance is still the original command. Observe it before
      // preparing a destination, encoding attachments or publishing a fork.
      if (await deps.sessions.recoverCloudPrompt(chatId, prompt.id)) return;
      if (!ownsSource()) return;
    }
    const destination = request.newChat ? createForkedChat(source) : source;
    const transcript = request.newChat
      ? readRetryTranscript(source, prompt, request.events)
      : null;
    if (request.newChat) deps.publishChat(destination);
    const destinationGeneration = deps.sessions.getSendGeneration(
      destination.id,
    );
    const ownsDestination = () => {
      const chat = deps.getChat(destination.id);
      const slot = deps.sessions.getSession(destination.id);
      return (
        chat?.agentId === source.agentId &&
        chat?.folder === source.folder &&
        deps.sessions.getSendGeneration(destination.id) ===
          destinationGeneration &&
        (!request.newChat || !slot || !lastUserPrompt(slot.messages))
      );
    };
    const wakeIntent = isCloudWorkspace(destination.folder) ? { id: crypto.randomUUID() } : undefined;
    const preparation = deps.sessions.prepareForSend(destination.id, ...(wakeIntent ? [wakeIntent] : []));
    if (preparation) await preparation;
    if (!ownsDestination() || !ownsSource()) return;
    const attachments: ComposerAttachment[] = [
      ...messageToEditorContent(prompt).attachments,
    ];
    if (transcript) {
      const snapshot = await transcript;
      if (!ownsDestination() || !ownsSource()) return;
      if (snapshot.count === 0)
        throw new Error(
          "The source transcript could not be read. Retry from the original chat.",
        );
      const attachment = buildForkTranscriptAttachment({
        sourceChatId: chatId,
        sourceLabel: source.title || "Previous chat",
        text: snapshot.text,
        complete: snapshot.complete,
      });
      attachments.push({
        ...attachment,
        id: crypto.randomUUID(),
        kind: "text",
        mimeType: "text/plain",
        size: new TextEncoder().encode(attachment.text).length,
        data: "",
        validation: { ok: true },
      });
    }
    const encoded = await encodeAttachments(attachments, {
      supportsImage:
        sourceSession.initialize?.agentCapabilities?.promptCapabilities
          ?.image !== false,
      cwd: source.folder || sourceSession.cwd || null,
      chatId: destination.id,
      agentId: source.agentId,
    });
    if (encoded.skipped.length > 0) {
      throw new Error(
        `Could not retry with the original attachments: ${encoded.skipped.map((entry) => entry.name).join(", ")}. Restore them and try again.`,
      );
    }
    // Reconstruction and encoding preserve attachment order. Replace every
    // inline chip with its newly resolved metadata, then append new context
    // such as the fork transcript. Segments take precedence over the flat
    // attachment list on the next edit/retry, so both must describe this send.
    let attachmentIndex = 0;
    const segments = prompt.segments?.length
      ? prompt.segments.map((segment): MessageContentSegment =>
          segment.type === "attachment"
            ? { type: "attachment", ...encoded.bubbleAttachments[attachmentIndex++]! }
            : segment,
        )
      : undefined;
    if (segments) {
      for (const attachment of encoded.bubbleAttachments.slice(attachmentIndex))
        segments.push({ type: "attachment", ...attachment });
    }
    if (!ownsDestination() || !ownsSource()) return;
    const currentDestination = deps.getChat(destination.id)!;
    await deps.sessions.ensureSession(destination.id, source.agentId, {
      cwd: source.folder,
      env: envForChat(currentDestination, sourceSession.initialize),
      ...(sourceSession.agentRole === "design"
        ? {
            agentRole: "design",
            designDocumentId: sourceSession.designDocumentId ?? undefined,
          }
        : {}),
    });
    if (!ownsDestination() || !ownsSource()) return;
    if (request.newChat) {
      const activity = deps.sessions.getCloseActivity(destination.id);
      if (activity.running || activity.queuedCount > 0) return;
    }
    const original =
      prompt.retryText ?? prompt.authRecovery?.text ?? prompt.text;
    const continuing = turnProducedWork(request.events);
    // Include the request even when resuming: a provider may have confirmed a
    // fresh conversation during recovery. This also makes repeated retries
    // safe when the preceding continuation itself never reached the provider.
    const continuation = TURN_CONTINUATION_PREAMBLE;
    const text =
      continuing && !original.startsWith(continuation)
        ? `${continuation}${original}`
        : original;
    const sendArgs: Parameters<SessionsActions["sendPrompt"]> = [
      destination.id,
      text,
      continuing ? "Continue" : prompt.text,
      encoded.blocks.length ? encoded.blocks : undefined,
      encoded.bubbleAttachments.length ? encoded.bubbleAttachments : undefined,
      continuing ? undefined : segments,
      prompt.autoAction,
    ];
    if (wakeIntent) sendArgs[9] = wakeIntent;
    if (request.resumeAs) sendArgs[13] = request.resumeAs.id;
    await deps.sessions.sendPrompt(...sendArgs);
  } finally {
    pending.delete(chatId);
  }
}

/** A compaction that has not shown its row by then was refused or lost. */
const COMPACTION_START_MS = 60_000;
/** Bounds a compaction whose row never settles (a lost connection). */
const COMPACTION_SETTLE_MS = 10 * 60_000;
const COMPACTION_POLL_MS = 250;

function compactionRows(messages: readonly AgentMessage[]) {
  return messages.filter(
    (message): message is Extract<AgentMessage, { kind: "tool" }> =>
      message.kind === "tool" && message.toolKind === "compaction" && !message.parentToolId,
  );
}

function compactionError(output: unknown): string | null {
  const error = output && typeof output === "object" ? (output as { error?: unknown }).error : undefined;
  return typeof error === "string" && error.trim() ? error.trim() : null;
}

export interface CompactAndRetryDependencies extends RetryDependencies {
  sessions: RetryDependencies["sessions"] & Pick<SessionsActions, "compactContext">;
}

/** Explicit recovery for a turn that ended with a full context: run the
 * provider's own compaction, wait for its row to settle and the chat to go
 * idle, then retry that same turn. A failed or refused compaction throws and
 * sends nothing; Stop, a new message or a changed chat abandons it quietly. */
export async function compactAndRetryAgentTurn(
  request: Omit<RetryAgentTurnRequest, "newChat">,
  deps: CompactAndRetryDependencies,
): Promise<void> {
  const { chatId, prompt } = request;
  if (pending.has(chatId)) return;
  const source = deps.getChat(chatId);
  const sourceSession = deps.sessions.getSession(chatId);
  if (!source?.agentId || !sourceSession) return;
  const generation = deps.sessions.getSendGeneration(chatId);
  if (ownsRetrySource(deps, source, prompt, generation) !== "idle") return;
  pending.add(chatId);
  try {
    if (!sourceSession.sessionId) {
      // Compaction runs on the live provider session; resume it first, the
      // way Retry does before it sends.
      const wakeIntent = isCloudWorkspace(source.folder) ? { id: crypto.randomUUID() } : undefined;
      const preparation = deps.sessions.prepareForSend(chatId, ...(wakeIntent ? [wakeIntent] : []));
      if (preparation) await preparation;
      if (ownsRetrySource(deps, source, prompt, generation) !== "idle") return;
      await deps.sessions.ensureSession(chatId, source.agentId, {
        cwd: source.folder,
        env: envForChat(deps.getChat(chatId) ?? source, sourceSession.initialize),
        ...(sourceSession.agentRole === "design"
          ? { agentRole: "design", designDocumentId: sourceSession.designDocumentId ?? undefined }
          : {}),
      });
      if (ownsRetrySource(deps, source, prompt, generation) !== "idle") return;
      if (!deps.sessions.getSession(chatId)?.sessionId) throw new Error("The agent isn't ready. Try again.");
    }
    const known = new Set(compactionRows(deps.sessions.getSession(chatId)!.messages).map((row) => row.id));
    deps.sessions.compactContext(chatId);
    const startedAt = Date.now();
    for (;;) {
      await new Promise((resolve) => setTimeout(resolve, COMPACTION_POLL_MS));
      const owner = ownsRetrySource(deps, source, prompt, generation);
      if (!owner) return;
      const row = compactionRows(deps.sessions.getSession(chatId)?.messages ?? []).find((candidate) => !known.has(candidate.id));
      if (row?.status === "failed") throw new Error(compactionError(row.rawOutput) ?? "Couldn't compact this chat.");
      if (row?.status === "completed" && owner === "idle") break;
      const waited = Date.now() - startedAt;
      if (!row && waited >= COMPACTION_START_MS) throw new Error("Compaction didn't start. Try again.");
      if (waited >= COMPACTION_SETTLE_MS) throw new Error("Compaction is taking too long. Try again later.");
    }
  } finally {
    pending.delete(chatId);
  }
  await retryAgentTurn({ ...request, newChat: false }, deps);
}
