import { useEffect, useState, type ComponentProps, type ReactNode, type Ref } from "react";
import { GitBranch } from "lucide-react";
import { isRemoteDestinationValue } from "@zeros/protocol/remote-host";
import { ZerosSpinner } from "@/renderer/shared/ui/loading";
import { Conversation, ConversationContent } from "@/renderer/shared/ui/primitives/elements";
import { isCloudWorkspace } from "../../platform/bridge/cloud-workspace-key";
import type { AgentFailure } from "../../platform/bridge/failure";
import { Button } from "../../shared/ui";
import type { ChatThread } from "../../state/store";
import { RemoteChatOffline } from "../remote-hosts/remote-computer-expired";
import { hasParentContext } from "./add-child-session";
import type { ChatSession } from "./agent-chat";
import { AGENT_NOTICE_ACTION, AgentNotice } from "./agent-notice";
import { ChatProvenance } from "./chat-provenance";
import { copyFormulaSources } from "./chat-selection";
import { ChatSelectionPopup, type ChatSelectionPopupProps } from "./chat-selection-popup";
import { ChatStatusLine } from "./chat-status-line";
import { ChatTranscriptPills } from "./chat-transcript-pills";
import { CheckpointRail } from "./checkpoint-rail";
import { cloudPromptTurnActivity } from "./cloud-prompt-presentation";
import { promptTerminal } from "./cloud-prompt-channel";
import { TRANSCRIPT_STATUS_ROW_CLS } from "./composer-shell";
import { ChatFindBar } from "./find/chat-find-bar";
import { FindFoldsContext, type FindFolds } from "./find/find-folds";
import { LocalTranscriptPaintProbeMount } from "./local-transcript-paint-probe";
import { NoChatHistory } from "./no-chat-history";
import { SideChatBranchBanner } from "./side-chat-banner";
import { StepDisclosuresContext } from "./step-disclosures";
import { tailTurnInFlight } from "./tail-indicators";
import { shouldRenderTranscriptTurnInitially } from "./transcript-content-policy";
import { ChatEnd, ChatNotLoaded } from "./next/around/chat-end";
import { useNextChat } from "./next/next-chat";
import { TranscriptTurn, type TranscriptTurnShared, type TranscriptTurnTail } from "./transcript-turn";
import { groupMessagesIntoTurns, isProviderTurnTail, turnKey, type EditAgentContext } from "./turn-container";
import { TurnFailureCard } from "./turn-failure-card";
import type { useTranscriptHistoryStatus } from "./use-transcript-history-status";

type FindBarProps = ComponentProps<typeof ChatFindBar>;
type FailureCardProps = ComponentProps<typeof TurnFailureCard>;

/** What the chat hands its turns. It draws them and keeps nothing of the chat's state. */
export interface ChatTurnsProps {
  chatId: string | undefined;
  chat: ChatThread | null;
  session: ChatSession;
  surfaceActive: boolean;
  interactive: boolean;
  readOnly: boolean;
  transcriptReadOnly: boolean;
  /** This is the chat on screen. */
  transcriptActive: boolean;
  /** Set while an opened agent has a tab beside this one. */
  panel?: { id: string; labelledBy: string };
  /** That agent's tab is in front. */
  concealed: boolean;
  scrollRef: Ref<HTMLDivElement>;
  scrollEl: HTMLDivElement | null;
  historyStatus: ReturnType<typeof useTranscriptHistoryStatus>;
  /** What an empty chat shows. */
  start: {
    ready: boolean;
    /** The first message of a Cloud workspace waits until its machine runs. */
    firstMessageWaits: boolean;
    /** null: not known yet. */
    hasTranscripts: boolean | null;
    /** A message of this chat still waits. */
    messagesWait: boolean;
    sideChatSeed: ComponentProps<typeof SideChatBranchBanner>["seed"] | null | undefined;
    transcripts: ComponentProps<typeof ChatTranscriptPills>;
  };
  turns: ReturnType<typeof groupMessagesIntoTurns>;
  isStreaming: boolean;
  pendingLocalTurnId: string | null;
  /** The last turn that ran after somebody signed in again. */
  authenticationRecoveredAt: number;
  initialAnchorTurnIndex: number;
  shared: TranscriptTurnShared;
  tail: TranscriptTurnTail;
  steps: NonNullable<ComponentProps<typeof StepDisclosuresContext.Provider>["value"]>;
  findFolds: FindFolds;
  /** The sent message that is being changed, and what its box needs. */
  edit: {
    messageId: string | null;
    pills: ReactNode;
    project: { originUrl?: string | null; repoRoot?: string } | null | undefined;
    box: EditAgentContext["box"] | null | undefined;
  };
  /** The agent couldn't be made ready. card: a failure with its own card. */
  preparation: {
    failure: AgentFailure;
    card: FailureCardProps["failure"] | null;
    onReconnect: FailureCardProps["onReconnect"];
    onChooseModel: FailureCardProps["onChooseModel"];
    onStartNewSession: FailureCardProps["onStartNewSession"];
    onRetry: FailureCardProps["onRetry"];
  } | null;
  selection: Omit<ChatSelectionPopupProps, "root">;
  rail: Omit<ComponentProps<typeof CheckpointRail>, "active" | "scrollEl">;
  find: Pick<FindBarProps, "composerSlotRef" | "cardHoldsKeyboard" | "subagentChildren" | "editBaselines" | "liveTextSource" | "hasOlder" | "history" | "onOpenChange">;
  benchmark: {
    enabled: boolean;
    metadata: Record<string, unknown> | undefined;
    windowVersion: number | undefined;
    acceptedRevision: ComponentProps<typeof LocalTranscriptPaintProbeMount>["acceptedRevision"];
  };
}

function TranscriptRetryButton({ retryAt, retry }: { retryAt?: number; retry: () => void }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (retryAt === undefined) return;
    let timer: ReturnType<typeof setTimeout>;
    const tick = () => {
      const time = Date.now();
      setNow(time);
      const remaining = retryAt - time;
      if (remaining > 0) timer = setTimeout(tick, remaining % 1_000 || 1_000);
    };
    tick();
    return () => clearTimeout(timer);
  }, [retryAt]);
  const seconds = Math.max(0, Math.ceil(((retryAt ?? 0) - now) / 1_000));
  return <Button variant="ghost" size="compact" disabled={seconds > 0} onClick={retry}>
    {seconds > 0 ? `Retrying in ${seconds}s` : "Retry"}
  </Button>;
}

/** The chat itself: its history, its turns, and what floats over them. */
export function ChatTurns({
  chatId, chat, session, surfaceActive, interactive, readOnly, transcriptReadOnly, transcriptActive, panel, concealed, scrollRef, scrollEl,
  historyStatus, start, turns, isStreaming, pendingLocalTurnId, authenticationRecoveredAt, initialAnchorTurnIndex, shared, tail, steps,
  findFolds, edit, preparation, selection, rail, find, benchmark,
}: ChatTurnsProps) {
  const nextChat = useNextChat();
  // A connection can end in the middle of a read. Let the reason take the same row.
  const loadingHistory = historyStatus === "loading" ? (
    <div className={TRANSCRIPT_STATUS_ROW_CLS}>
      <ZerosSpinner size={14} label="Loading conversation" className="shrink-0" />
      <span aria-hidden="true">Loading conversation…</span>
    </div>
  ) : historyStatus === "waiting" ? (
    <div role="status" aria-label="Waiting for conversation" className={TRANSCRIPT_STATUS_ROW_CLS}>
      <span aria-hidden="true" className="inline-flex shrink-0">
        <ZerosSpinner size={14} label="Waiting" />
      </span>
      Loading conversation…
    </div>
  ) : null;
  // --chat-column is the chat's single width: the --chat-lane text column
  // (Settings → Appearance → Chat width) inside px-7 gutters, shared with the
  // composer and the read-only history bar. It is a maximum, so narrower panes
  // shrink without fixed gutters.
  // The wrapper keeps the top mask outside the scroller, pinned to the viewport top.
  return (
    <div
      id={panel?.id}
      role={panel ? "tabpanel" : undefined}
      aria-labelledby={panel?.labelledBy}
      className={concealed ? "hidden" : "relative flex min-h-0 flex-1 flex-col"}
      {...(concealed ? { inert: "" } : {})}
    >
      {/* `zeros-agent-body` and `zeros-agent-messages` are hooks for
          styles/global/scrollbars.css and the UI smoke drivers. */}
      <Conversation
        ref={scrollRef}
        data-agent-diff-collision-boundary=""
        onCopy={copyFormulaSources}
        // `isolate` keeps everything layered inside the transcript (code
        // gutters, copy buttons) under the top fade and the rail. A docked
        // summary island floats over the pane's right side: the padding keeps
        // the content clear of it, with or without a scrollbar, while the bar
        // stays at this scroller's own edge, the pane's (--chat-aside-inset,
        // ChatPane).
        className="zeros-agent-body zeros-agent-scrollbar isolate min-h-0 flex-1 overflow-x-hidden overflow-y-auto bg-transparent pr-(--chat-aside-inset)"
        style={{ position: "relative" }}
      >
        <ConversationContent
          // flex-none matters: ConversationContent's flex-1 would pin this box to the
          // scroller's height, so pb-8 would never reach the real bottom. pt-8 starts the
          // first message below the 32px top fade; px-7 clears the checkpoint rail.
          // Mirror any change on the composer column.
          className="zeros-agent-messages mx-auto flex w-full max-w-(--chat-column) min-w-0 flex-none flex-col gap-5 overflow-visible px-7 pt-8 pb-8"
          {...benchmark.metadata}
          data-local-transcript-benchmark-active={benchmark.enabled && transcriptActive ? "true" : undefined}
        >
          {benchmark.enabled && (
            <LocalTranscriptPaintProbeMount
              enabled
              chatId={chatId}
              folder={shared.folder}
              active={transcriptActive}
              scrollRoot={scrollEl}
              transcriptState={session.transcriptState}
              transcriptPresentation={session.transcriptPresentation}
              windowVersion={benchmark.windowVersion ?? 0}
              acceptedRevision={benchmark.acceptedRevision}
            />
          )}
          {/* Older history auto-pages in via AgentChat's nearTop effect, with
            no visible affordance: scrolling back should show everything. */}
          {chat && isRemoteDestinationValue(chat.folder) && historyStatus !== "unavailable" ? (
            <RemoteChatOffline chat={chat} empty={session.messages.length === 0} active={surfaceActive}>
              {loadingHistory}
            </RemoteChatOffline>
          ) : loadingHistory}
          {historyStatus === "unavailable" && (nextChat ? (
            <ChatNotLoaded error={session.transcriptReadError} retryAt={surfaceActive ? session.transcriptRetryAt : undefined} retry={() => session.hydrateChat({ retry: true })} />
          ) : (
            <div role="status" aria-label="Chat history unavailable" className={TRANSCRIPT_STATUS_ROW_CLS}>
              <span>{session.transcriptReadError ?? "Chat history isn’t available yet."}</span>
              <TranscriptRetryButton retryAt={surfaceActive ? session.transcriptRetryAt : undefined}
                retry={() => { void session.hydrateChat({ retry: true }).catch(() => {}); }} />
            </div>
          ))}
          {/* Describes the workspace, not the session, so it is not gated on status
              and a respawn cannot make it blink. Hidden on error. */}
          {readOnly && chat &&
            session.transcriptState === "resident" &&
            session.messages.length === 0 && (
              <NoChatHistory chat={chat} waits={start.messagesWait} active={surfaceActive} />
            )}
          {/* A side chat opens on its branch banner, above Add chat
              transcripts; after the first send only the banner remains, as
              the transcript's first item, so it scrolls away with it. */}
          {start.sideChatSeed && <SideChatBranchBanner seed={start.sideChatSeed} active={surfaceActive} />}
          {!readOnly &&
            start.ready &&
            // The workspace's rows stay while its first message waits; transcripts are offered only before it is sent.
            (session.messages.length === 0 || start.firstMessageWaits && start.hasTranscripts !== true) &&
            !session.error && (
              <ChatProvenance
                folder={chat?.folder}
                hasTranscripts={start.hasTranscripts}
              >
                {/* The transcript pills replace the workspace rows when a transcript is on
                    offer (provenanceBlockShape), and disappear after the first send. */}
                <ChatTranscriptPills {...start.transcripts} />
              </ChatProvenance>
            )}
          {!start.sideChatSeed && hasParentContext(chat) && (
            <p className={TRANSCRIPT_STATUS_ROW_CLS} data-parent-context-banner="">
              <GitBranch className="size-3.5 shrink-0" strokeWidth={1.5} aria-hidden="true" />
              Includes context from parent
            </p>
          )}
          <StepDisclosuresContext.Provider value={steps}>
          <FindFoldsContext.Provider value={findFolds}>
          {turns.map((turn, i) => {
            // A steer starts a new VISUAL prompt segment but remains inside
            // the same provider turn. Only the visual tail owns sticky/tail
            // UI, while every segment sharing that provider turn stays live
            // so its streaming tool group does not collapse mid-run.
            const isVisualTail = i === turns.length - 1;
            const receipt = cloudPromptTurnActivity(session, turns, i);
            // One answer for the shimmer AND the footer (see tailTurnInFlight):
            // they are two halves of the same claim, and computing them apart
            // is what let a reopened chat show the working shimmer while
            // hiding this turn's own STOPPED BY USER pill.
            const turnIsPendingLocal =
              !!turn.userPrompt && pendingLocalTurnId === turn.userPrompt.id;
            const editing = !!turn.userPrompt && turn.userPrompt.id === edit.messageId;
            return (
              <TranscriptTurn
                key={turnKey(turn)}
                turn={turn}
                threadTailKey={turns.length ? turnKey(turns[turns.length - 1]) : null}
                isVisualTail={isVisualTail}
                isActiveProviderSegment={receipt.active}
                isActivityTail={receipt.activityTail}
                durablePrompt={receipt.durable}
                receiptState={receipt.state}
                presentation={receipt.presentation}
                startedAt={receipt.startedAt}
                cloudWaitingSince={receipt.waitingSince}
                ownsProviderFooter={isProviderTurnTail(turns, i)}
                turnIsPendingLocal={turnIsPendingLocal}
                turnInFlight={tailTurnInFlight({
                  sessionStreaming: isStreaming && (!session.cloudOutbox || receipt.active),
                  pendingLocalTurn: turnIsPendingLocal,
                  hasEvents: turn.events.length > 0,
                  durableAwaitingStart: receipt.durable && !receipt.presentation && !promptTerminal(receipt.state) &&
                    isProviderTurnTail(turns, i),
                })}
                recovered={authenticationRecoveredAt > i}
                initialContent={shouldRenderTranscriptTurnInitially({
                  index: i,
                  turnCount: turns.length,
                  anchorIndex: initialAnchorTurnIndex,
                  activeProviderSegment: receipt.active && (isStreaming || !!session.cloudOutbox),
                  pendingLocalTurn: turnIsPendingLocal,
                })}
                editing={editing}
                editToolbarPills={editing && !readOnly ? edit.pills : undefined}
                editAgentContext={
                  editing && chat
                    ? {
                        agentId: chat.agentId,
                        agentName: chat.agentName,
                        agentSupportsImage:
                          session.initialize?.agentCapabilities
                            ?.promptCapabilities?.image !== false,
                        modelId: chat.model,
                        availableCommands: session.availableCommands,
                        availableSubagents: session.availableSubagents,
                        cwd: session.cwd ?? chat.folder ?? null,
                        originUrl: edit.project?.originUrl ?? null,
                        originRepoRoot: edit.project?.repoRoot,
                        ...(edit.box && { box: edit.box }),
                      }
                    : undefined
                }
                shared={shared}
                tail={receipt.current ? tail : null}
              />
            );
          })}
          </FindFoldsContext.Provider>
          </StepDisclosuresContext.Provider>
          {nextChat ? (
            <ChatEnd chatId={chatId} chat={chat} session={session} interactive={interactive} transcriptReadOnly={transcriptReadOnly} readOnly={readOnly} surfaceActive={surfaceActive} preparation={preparation} />
          ) : (<>
          {!readOnly && isCloudWorkspace(session.cwd) && (session.cloudStop?.state === "unconfirmed" || session.cloudStop?.state === "failed") && (
            <AgentNotice
              data-cloud-stop-notice
              message={session.cloudStop.state === "failed" ? "Stop was refused. Try Stop again." : "Stop could not be confirmed. Reconnect to check this turn."}
            >
              <div className="mt-1">
                <Button type="button" variant="ghost" className={AGENT_NOTICE_ACTION}
                  disabled={!interactive} onClick={() => { void session.cancel(); }}>
                  Retry Stop
                </Button>
              </div>
            </AgentNotice>
          )}
          {preparation && (
            preparation.card ? <TurnFailureCard failure={preparation.card} folder={session.cwd ?? chat?.folder ?? null}
              readOnly={!interactive || transcriptReadOnly} onReconnect={preparation.onReconnect} onChooseModel={preparation.onChooseModel}
              onStartNewSession={preparation.onStartNewSession} onRetry={preparation.onRetry} /> : <AgentNotice
              data-agent-preparation-notice
              message={preparation.failure.advice ?? preparation.failure.message}
            />
          )}
          {chatId && <ChatStatusLine chatId={chatId} />}
          </>)}
          {/* -mt-5 cancels the column's gap-5 so the spacer adds exactly its height
              to scrollHeight, which the rail's reach math assumes. */}
          {rail.bottomSpacerPx > 0 && (
            <div
              aria-hidden="true"
              className="-mt-5 flex-none"
              style={{ height: rail.bottomSpacerPx }}
            />
          )}
        </ConversationContent>
      </Conversation>
      {/* Stable top fade under the chat strip, present from the first paint so a
          restore never pops it in; it never takes clicks. */}
      <div
        aria-hidden="true"
        data-chat-top-fade=""
        // It ends where the transcript column starts (pt-8), so the first
        // message never sits under it while scrolled content still dissolves
        // under the strip. It stops short of the scrollbar, or of a docked
        // summary island, so neither fades.
        className="pointer-events-none absolute top-0 left-0 right-[max(var(--scrollbar-size),var(--chat-aside-inset,0px))] z-1 h-8 bg-gradient-to-b from-(--pane-bg) to-transparent"
      />
      <ChatSelectionPopup
        // A quote never crosses chats, even if this body is reused for another.
        key={chatId ?? "new-chat"}
        root={scrollEl}
        {...selection}
      />
      {/* A sibling of the scroller so the rail stays pinned; z-2 paints above
          the top mask. */}
      <CheckpointRail
        active={surfaceActive}
        scrollEl={scrollEl}
        {...rail}
      />
      <ChatFindBar
        key={`find:${chatId}`}
        active={transcriptActive}
        scroller={scrollEl}
        folds={findFolds}
        messages={session.messages}
        turns={turns}
        live={isStreaming}
        {...find}
      />
    </div>
  );
}
