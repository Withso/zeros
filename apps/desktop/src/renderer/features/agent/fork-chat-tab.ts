import { sayInCorner } from "./next/around/corner";
import type { ChatThread } from "../../state/store";
import { isRemoteChatRow } from "../../state/remote-destination";
import { useWorkspaceStore } from "../../state/workspace-store";
import { toast } from "../../shared/ui/primitives/elements";
import { chatAgentActivity } from "./agent-activity";
import { loadFullTranscript } from "./agent-history-client";
import {
  transcriptMessagesThroughTurn,
  transcriptPillLabel,
  type TranscriptSnapshot,
} from "./chat-transcript-attach";
import {
  deliverTextAttachmentToChat,
  trackPendingTextAttachmentDelivery,
} from "./composer-text-attachment-delivery";
import { buildForkTranscriptAttachment, createForkedChat } from "./fork-chat";
import { useSessionsStore } from "./sessions-store";
import { formatTranscript } from "./transcript-format";
import { partitionTurn } from "./turn-partition";
import type { AgentMessage } from "./use-agent-session";

type Dispatch = ReturnType<typeof useWorkspaceStore.getState>["dispatch"];

const isPrompt = (message: AgentMessage): message is Extract<AgentMessage, { kind: "text" }> =>
  message.kind === "text" && message.role === "user" && !message.queued && !message.resumeBoundary;

/** The newest turn a fork may copy: settled and answered, the rule the turn
 * footer's Fork uses. While a turn is in flight, the latest prompt is it. */
export function latestForkableTurn(
  messages: readonly AgentMessage[],
  inFlight: boolean,
): string | null {
  const prompts: number[] = [];
  messages.forEach((message, index) => {
    if (isPrompt(message)) prompts.push(index);
  });
  for (let turn = prompts.length - (inFlight ? 2 : 1); turn >= 0; turn -= 1) {
    const start = prompts[turn];
    // Queued follow-ups belong to the composer queue, not the turn.
    const events = messages
      .slice(start + 1, prompts[turn + 1] ?? messages.length)
      .filter((event) => event.kind !== "text" || event.role !== "user");
    const answered = partitionTurn(events).finalOutput.some(
      (event) => event.kind === "text" && event.text.trim().length > 0,
    );
    if (answered) return messages[start].id;
  }
  return null;
}

export function turnInFlight(chatId: string): boolean {
  const { sessions, pendingLocalTurns } = useSessionsStore.getState();
  return chatAgentActivity(sessions[chatId], pendingLocalTurns[chatId]) !== null;
}

/** Whether the chat tab can fork without a read. A resident transcript names
 * its latest finished turn; a released or unopened one is forkable once its
 * agent is idle, and the click reads the turn from saved history. A chat on
 * another computer can't be forked yet: the new one would be this Mac's. */
export function canForkChat(chat: ChatThread): boolean {
  if (chat.kind === "terminal" || isRemoteChatRow(chat)) return false;
  const slot = useSessionsStore.getState().sessions[chat.id];
  const inFlight = turnInFlight(chat.id);
  if (slot && slot.messages.length > 0) return latestForkableTurn(slot.messages, inFlight) !== null;
  return !inFlight && (!!slot?.hasTranscript || !!chat.sessionId || !!chat.providerBinding);
}

/** Opens the fork's tab at once; its transcript attachment follows the read.
 * Only Zeros-owned settings and lineage cross (createForkedChat). */
export function forkIntoNewTab(
  dispatch: Dispatch,
  source: ChatThread,
  sourceLabel: string,
  snapshot: Promise<TranscriptSnapshot>,
): void {
  const fresh = createForkedChat(source);
  dispatch({ type: "ADD_CHAT", chat: fresh });
  // The user may permanently delete the destination while the bounded history
  // walk is in flight. Do not retain an orphan delivery.
  const destinationExists = () =>
    useWorkspaceStore.getState().chats.some((candidate) => candidate.id === fresh.id);
  const delivery = snapshot
    .then((transcript) => {
      if (!destinationExists()) return;
      if (transcript.count === 0) {
        throw new Error("The selected turn has no concise transcript.");
      }
      deliverTextAttachmentToChat(
        fresh.id,
        buildForkTranscriptAttachment({
          sourceChatId: source.id,
          sourceLabel,
          text: transcript.text,
          complete: transcript.complete,
        }),
      );
    })
    .catch((error) => {
      if (!destinationExists()) return;
      console.error("[Zeros] conversation fork transcript failed:", error);
      sayInCorner({ red: true, title: "Chat not copied", more: "Open it and try again" }, () => toast.error("Couldn't fork this chat. Reopen it and try again."));
    });
  trackPendingTextAttachmentDelivery(fresh.id, delivery);
}

/** The history through the latest finished turn, so a running turn never
 * copies a moving stream. */
export function readLatestTurnTranscript(
  chat: ChatThread,
): { sourceLabel: string; snapshot: Promise<TranscriptSnapshot> } {
  const inFlight = turnInFlight(chat.id);
  const sourceLabel = transcriptPillLabel({ title: chat.title, summary: "" });
  const snapshot = loadFullTranscript(chat.id).then(({ messages, complete }) => {
    const through = latestForkableTurn(messages, inFlight);
    if (!through) throw new Error("The chat has no finished turn to fork.");
    const { text, count, truncated } = formatTranscript(
      transcriptMessagesThroughTurn(messages, through),
      "concise",
      { title: sourceLabel, folder: chat.folder },
      { includeProviderDetail: false },
    );
    return { text, count, truncated, complete };
  });
  return { sourceLabel, snapshot };
}

/** The chat tab menu and ⌥⌘↵. */
export function forkChatFromLatestTurn(
  chat: ChatThread,
  dispatch: Dispatch = useWorkspaceStore.getState().dispatch,
): void {
  if (!canForkChat(chat)) return;
  const { sourceLabel, snapshot } = readLatestTurnTranscript(chat);
  forkIntoNewTab(dispatch, chat, sourceLabel, snapshot);
}
