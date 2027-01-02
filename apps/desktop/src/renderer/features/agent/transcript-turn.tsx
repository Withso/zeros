// ──────────────────────────────────────────────────────────
// TranscriptTurn — one memoized transcript turn
// ──────────────────────────────────────────────────────────
//
// AgentChat re-renders on every streamed chunk of its live turn. Each turn
// used to be rendered inline with a new render function, new edit/retry/fork
// closures and a new footer element, so React re-rendered every turn of the
// transcript for every chunk: work and garbage that grew with the length of
// the conversation. A settled turn now receives only values that stay equal
// while another turn streams (the turn object, booleans, the shared props
// object and its stable callbacks); everything that belongs to the live tail
// travels in `tail`, which is null for every other turn.
// ──────────────────────────────────────────────────────────

import { turnEndedNaturally } from "./turn-end";
import type { RemotePrompt } from "../../platform/bridge/remote-transcripts";
import { usePromptSender } from "./use-prompt-sender";
import React, { memo, useCallback, useMemo } from "react";
import type { CloudV2PromptState } from "@zeros/protocol/cloud-v2-prompts";
import { isCloudWorkspace } from "../../platform/bridge/cloud-workspace-key";
import { isRemoteDestinationValue } from "@zeros/protocol/remote-host";
import { promptTerminal } from "./cloud-prompt-channel";
import type { CloudTurnEnding } from "./cloud-turn-presentation";
import type { AgentFailure } from "../../platform/bridge/failure";
import type { WorkflowProgress } from "../../platform/bridge/agent-events";
import { AuthenticationNotice } from "./authentication-notice";
import {
  authenticationFailureMessage,
  cloudAuthenticationFailure,
  authenticationTurnOutput,
  authenticationTurnState,
  isAutoFixNote,
} from "./auth-prompt-recovery";
import type { ComposerAttachment } from "./composer-attachments";
import type { ComposerSegment } from "./composer-editor";
import { pickStartedAt } from "./activity-hud";
import { MessageView, type RendererContext } from "./renderers";
import { workOver } from "./renderers/handover-presentation";
import { WorkOverRows } from "./renderers/handover-row";
import { isPrAutoAction } from "./auto-action";
import { findPartKey } from "./find/find-text";
import { TurnContainer, TurnPromptHeader, type EditAgentContext } from "./turn-container";
import { TurnEventList } from "./turn-event-list";
import { TurnDisclosureProvider } from "./turn-disclosures";
import { useNextChat } from "./next/next-chat";
import { TurnFooter, turnFooterFailureLabel } from "./turn-footer";
import { latestTerminalNotice, legacyTerminalProse, turnFailureForCard } from "./turn-failure";
import type { Turn } from "./turn-grouping";
import type { AgentMessage, AgentSessionState, AgentTextMessage } from "./use-agent-session";
import type { SideChatSource } from "./side-chat";


/** Handlers shared by every turn. Their identities must not change while the
 *  conversation streams; AgentChat routes each through its newest closure. */
export interface TranscriptTurnActions {
  editAndResubmit: (
    messageId: string,
    editedText: string,
    attachments: ComposerAttachment[],
    segments?: ComposerSegment[],
    resetFiles?: boolean,
    lastMsgId?: string,
  ) => void | boolean | Promise<void | boolean>;
  retryTurn: (prompt: AgentTextMessage, events: AgentMessage[], newChat: boolean) => Promise<void>;
  compactAndRetryTurn: (prompt: AgentTextMessage, events: AgentMessage[]) => Promise<void>;
  warmRetryTranscript: (prompt: AgentTextMessage, events: AgentMessage[]) => void;
  continueTurn: () => void;
  forkToNewTab: (messageId: string, text: string) => void;
  warmForkToNewTab: (messageId: string, text: string) => void;
  /** Opens a side chat branched at a message of this chat. */
  openSideChat: (from: SideChatSource) => void;
  warmSideChat: (from: SideChatSource) => void;
  signIn: (provider?: string) => void;
  chooseModel?: () => void;
  stopWorkflow?: (taskId: string) => void;
}

/** Values every turn reads that change only with the chat, its mode or its
 *  surfacing — never with a streamed chunk. */
export interface TranscriptTurnShared {
  chatId: string | null | undefined;
  folder: string | null | undefined;
  agentDisplayName: string;
  signInAgentId: string | null;
  surfaceActive: boolean;
  deferContent: boolean;
  provisionalTranscript: boolean;
  scrollRoot: HTMLElement | null;
  readOnly: boolean;
  transcriptReadOnly: boolean;
  /** In a chat on another computer: the messages that this person may change or take back. */
  rewindable: ReadonlySet<string> | null;
  interactive: boolean;
  hasChatThread: boolean;
  designRole: boolean;
  /** The agent can compact its context here (the context ring's Compact now). */
  compactionAvailable: boolean;
  /** Codex in a cloud workspace whose runtime can fork natively. */
  setEditingMessageId: (id: string | null) => void;
  /** Renderer context without per-message streaming fields; TurnEventList
   *  derives isStreaming/lastMessageId for its own turn. */
  ctx: RendererContext;
  actions: TranscriptTurnActions;
}

/** Session state only the visual tail turn presents. */
export interface TranscriptTurnTail {
  failure: AgentFailure | null;
  failureKind: string | undefined;
  sessionStreaming: boolean;
  lastStopReason: AgentSessionState["lastStopReason"];
  activeTurnStartedAt: number | null;
  backgroundContinuationActive: boolean;
  backgroundStartedAt: number | null | undefined;
  workflow: WorkflowProgress | null;
}

export interface TranscriptTurnProps {
  turn: Turn;
  threadTailKey: string | null;
  isVisualTail: boolean;
  isActivityTail?: boolean;
  durablePrompt?: boolean;
  receiptState?: CloudV2PromptState;
  presentation?: CloudTurnEnding;
  startedAt?: number;
  /** A cloud message the running workspace has not begun: when it was sent. */
  cloudWaitingSince?: number;
  isActiveProviderSegment: boolean;
  ownsProviderFooter: boolean;
  turnIsPendingLocal: boolean;
  turnInFlight: boolean;
  recovered: boolean;
  initialContent: boolean;
  /** This turn's prompt is open in the edit composer. The toolbar pills and
   *  agent context are only read while editing, so other turns receive none
   *  and stay equal as the chat re-renders. */
  editing: boolean;
  editToolbarPills?: React.ReactNode;
  editAgentContext?: EditAgentContext;
  shared: TranscriptTurnShared;
  tail: TranscriptTurnTail | null;
}

export const TranscriptTurn = memo(function TranscriptTurn({
  turn,
  threadTailKey,
  isVisualTail,
  isActivityTail = isVisualTail,
  durablePrompt = false,
  receiptState,
  presentation,
  startedAt,
  cloudWaitingSince,
  isActiveProviderSegment,
  ownsProviderFooter,
  turnIsPendingLocal,
  turnInFlight,
  recovered,
  initialContent,
  editing,
  editToolbarPills,
  editAgentContext,
  shared,
  tail,
}: TranscriptTurnProps) {
  const { actions, ctx } = shared;
  // The new agent chat says at the end of the answer that it waits for a sign-in, with everything else that ended it.
  const nextChat = useNextChat();
  const prompt = turn.userPrompt;
  const authState = authenticationTurnState({
    userPrompt: prompt,
    events: turn.events,
    failureKind: tail?.failureKind,
    isTail: isVisualTail,
    inFlight: turnInFlight,
    recovered,
    readOnly: shared.transcriptReadOnly,
  });
  const authRequired = !shared.transcriptReadOnly && authState === "sign-in";
  const authStopped = authState === "stopped" || authState === "signed-in";
  const failureTurnId = turn.recordedTurnId;
  const terminal = failureTurnId && !turnInFlight && (ownsProviderFooter || !isVisualTail)
    ? latestTerminalNotice(turn.providerEvents, failureTurnId)
    : undefined;
  const terminalAuthCard = authRequired && !!failureTurnId && !!shared.chatId && ownsProviderFooter &&
    !shared.provisionalTranscript && !!turnFailureForCard({
      events: turn.providerEvents, turnId: failureTurnId, fallback: tail?.failure, provider: shared.signInAgentId,
    })?.remedy;
  const visibleEvents = useMemo(() => {
    const events = authState ? authenticationTurnOutput(turn.events) : turn.events;
    const duplicate = terminal && legacyTerminalProse(turn.providerEvents, terminal);
    return duplicate ? events.filter(event => event !== duplicate) : events;
  }, [authState, terminal, turn.events, turn.providerEvents]);

  const promptId = prompt?.id;
  const promptText = prompt?.text;
  // Team sharing: who sent this turn's message, when it was someone else.
  const sender = usePromptSender(shared.chatId, prompt?.role === "user" ? promptId : null, shared.surfaceActive !== false, (prompt as RemotePrompt | undefined)?.sender);
  const rewinds = !!promptId && !!shared.rewindable?.has(promptId);
  const editable =
    !!prompt &&
    !((shared.transcriptReadOnly && !rewinds) || prompt.autoAction || prompt.localFrom || prompt.queued || turn.isSteer);
  const onEdit = useCallback(
    (editedText: string, attachments: ComposerAttachment[], segments: ComposerSegment[], resetFiles?: boolean, lastMsgId?: string) =>
      actions.editAndResubmit(promptId!, editedText, attachments, segments, resetFiles, lastMsgId),
    [actions, promptId],
  );
  const providerEvents = turn.providerEvents;
  const note = !prompt && !turn.isSteer && isAutoFixNote(turn.events[0]) ? turn.events[0] : null;
  const retried = prompt ?? note;
  const warmRetry = useCallback(
    () => actions.warmRetryTranscript(prompt!, providerEvents),
    [actions, prompt, providerEvents],
  );
  const retry = useCallback(
    () => actions.retryTurn(retried!, providerEvents, false),
    [actions, retried, providerEvents],
  );
  const compactAndRetry = useCallback(
    () => actions.compactAndRetryTurn(retried!, providerEvents),
    [actions, retried, providerEvents],
  );
  const retryNewChat = useCallback(
    () => actions.retryTurn(prompt!, providerEvents, true),
    [actions, prompt, providerEvents],
  );
  const fork = useCallback(
    () => actions.forkToNewTab(promptId!, promptText!),
    [actions, promptId, promptText],
  );
  const forkIntent = useCallback(
    () => actions.warmForkToNewTab(promptId!, promptText!),
    [actions, promptId, promptText],
  );
  const retryable = shared.interactive && !!prompt && !prompt.localFrom;
  // Auto-fix works in this chat, on the computer that has it.
  const repeatable = retryable || (shared.interactive && !!note && !isRemoteDestinationValue(shared.folder));
  const promptSideChat = useMemo<SideChatSource | null>(
    () => (promptId && typeof promptText === "string"
      ? { messageId: promptId, promptId, role: "user", text: promptText }
      : null),
    [promptId, promptText],
  );
  // The footer branches at the turn's last answer, else at its prompt.
  const footerSideChat = useMemo<SideChatSource | null>(() => {
    if (!promptId) return null;
    for (let index = providerEvents.length - 1; index >= 0; index -= 1) {
      const event = providerEvents[index];
      if (event.kind === "text" && event.role === "agent" && event.text.trim()) {
        return { messageId: event.id, promptId, role: "agent", text: event.text };
      }
    }
    return promptSideChat;
  }, [promptId, providerEvents, promptSideChat]);
  const sideChatEnabled = shared.interactive && shared.hasChatThread;
  const signInAgentId = shared.signInAgentId, agentName = shared.agentDisplayName, turnFailed = !!terminal || !!authState || (isVisualTail && !!tail?.failure), steered = turn.isSteer && repeatable && isVisualTail;
  const notices = useMemo<RendererContext["notices"]>(
    () => nextChat ? { agent: signInAgentId ?? "claude", name: agentName, last: isVisualTail, failed: turnFailed, ...(steered ? { sendAgain: retry } : {}) } : undefined,
    [nextChat, signInAgentId, agentName, isVisualTail, turnFailed, steered, retry],
  );
  const eventCtx = useMemo<RendererContext>(
    () => (sideChatEnabled
      ? { ...ctx, openSideChat: actions.openSideChat, warmSideChat: actions.warmSideChat, turnPromptId: promptId ?? null, ...(notices && { notices }) }
      : notices ? { ...ctx, notices } : ctx),
    [ctx, sideChatEnabled, actions, promptId, notices],
  );
  const sideChatFromPrompt = useCallback(() => {
    if (promptSideChat) actions.openSideChat(promptSideChat);
  }, [actions, promptSideChat]);
  const sideChatFromPromptIntent = useCallback(() => {
    if (promptSideChat) actions.warmSideChat(promptSideChat);
  }, [actions, promptSideChat]);
  const sideChatFromFooter = useCallback(() => {
    if (footerSideChat) actions.openSideChat(footerSideChat);
  }, [actions, footerSideChat]);
  const sideChatFromFooterIntent = useCallback(() => {
    if (footerSideChat) actions.warmSideChat(footerSideChat);
  }, [actions, footerSideChat]);

  const over = useMemo(() => workOver(prompt), [prompt]);

  // PR actions use the label for the action and the segments for the draft.
  // They form one provider turn, including when restored from saved history.
  const hasForwardedDraft = !!prompt?.segments?.length && isPrAutoAction(prompt.autoAction);
  const turnContent = (
    <TurnContainer
      turn={turn}
      isActive={isVisualTail}
      deferContent={shared.deferContent}
      surfaceActive={shared.surfaceActive}
      scrollRoot={shared.scrollRoot}
      initialContent={initialContent}
    >
      {() => (
        <>
          {/* Follow-up queue rows do not render here. A first prompt
              awaiting only provider admission does: it is already
              presented as this active turn, before wire dispatch. */}
          {over ? <div className="flex w-full max-w-(--chat-lane) min-w-0 flex-col pt-5"><WorkOverRows work={over} /></div> : prompt && (
            // Click-to-edit is enabled for ALL turns including the active one
            // ("regenerate this prompt with a tweak"). For the active turn,
            // editAndResubmit cancels the in-flight stream before truncating
            // and resending. Auto-sent messages are copy-only because their
            // short label cannot round-trip. Mid-turn steers are also
            // copy-only: their reset boundary is the opening provider prompt,
            // not the steer message id.
            <TurnPromptHeader
              chatId={shared.chatId ?? undefined}
              messageId={prompt.id}
              createdAt={prompt.createdAt}
              // The keep-alive deck keeps hidden chats mounted, so the
              // prompt's fold needs the surfacing signal to stop measuring and
              // fold back on tab switch.
              surfaceActive={shared.surfaceActive}
              editingMessageId={editing ? prompt.id : null}
              onRequestEdit={shared.setEditingMessageId}
              originalText={prompt.text}
              originalAttachments={prompt.attachments}
              originalSegments={prompt.segments}
              autoAction={prompt.autoAction}
              forwardedDraft={hasForwardedDraft && (
                <MessageView message={{ ...prompt, id: findPartKey(prompt.id, "draft"), text: "", autoAction: undefined }} ctx={ctx} />
              )}
              localFrom={prompt.localFrom}
              sender={sender}
              pending={prompt.queued === true && prompt.queuedDelivery === "sending"}
              rewinds={rewinds}
              onEdit={editable ? onEdit : undefined}
              editToolbarPills={editToolbarPills}
              editAgentContext={editAgentContext}
              onSideChat={sideChatEnabled && promptSideChat ? sideChatFromPrompt : undefined}
              onSideChatIntent={sideChatEnabled && promptSideChat ? sideChatFromPromptIntent : undefined}
            >
              {/* The user prompt renders as a full-width bubble that folds
                  when long. TurnPromptHeader paints the bubble chrome, the
                  fold and the hover popup; the inner
                  TextMessage contributes just the text. */}
              <MessageView message={hasForwardedDraft
                ? { ...prompt, attachments: undefined, segments: undefined }
                : prompt} ctx={ctx} />
            </TurnPromptHeader>
          )}
          {/* Per-turn footer (run time, copy output, "…" Reset to this point,
              authored file pills) renders INSIDE TurnEventList's 800 lane so
              it hugs the answer. A turn counts as IN FLIGHT while streaming,
              and also while THIS renderer's own send for it is still pending
              session (re)creation; keyed on the pending TURN, never on
              session status. */}
          {(nextChat || !authRequired || terminalAuthCard || visibleEvents.length > 0) && (
            <TurnEventList
              events={visibleEvents}
              // Known with the same update that ends streaming: the session
              // patches status, failure and stop reason together.
              endedNaturally={!!tail && !tail.sessionStreaming && turnEndedNaturally({
                stopReason: presentation ? presentation.stopReason : tail.lastStopReason,
                failure: tail.failure,
                cancelled: receiptState === "cancelled" || authStopped,
              })}
              usageEvents={turn.providerEvents}
              failureTurnId={(!authRequired || terminalAuthCard) && shared.chatId ? turn.recordedTurnId ?? undefined : undefined}
              isActive={isActiveProviderSegment}
              isStreaming={turnInFlight && !authStopped}
              showActivity={isActivityTail}
              surfaceActive={shared.surfaceActive}
              activityEvents={turn.providerEvents}
              activityStartedAt={startedAt ?? pickStartedAt(
                turn.providerEvents,
                turn.recordedStartedAt,
                tail ? tail.activeTurnStartedAt : null,
                tail && tail.backgroundContinuationActive && !turnIsPendingLocal
                  ? tail.backgroundStartedAt
                  : null,
              )}
              workflow={tail?.workflow ?? null}
              cloudWaitingSince={cloudWaitingSince}
              onStopWorkflow={shared.transcriptReadOnly ? undefined : actions.stopWorkflow}
              ctx={eventCtx}
              footer={
                // Cached rows have no native turn/usage authority: a
                // provisional footer paints only cached turn metadata, inert
                // and without reset/fork controls, so validation never shifts
                // the transcript by inserting the row.
                (nextChat || !authState || terminalAuthCard) &&
                turn.recordedTurnId &&
                shared.chatId &&
                ownsProviderFooter && (!durablePrompt || presentation || promptTerminal(receiptState) || prompt?.recoveryFailure) ? (
                  shared.provisionalTranscript ? (
                    <TurnFooter
                      provisional
                      readOnly={shared.readOnly}
                      surfaceActive={shared.surfaceActive}
                      chatId={shared.chatId}
                      turnId={turn.recordedTurnId}
                      threadTailKey={threadTailKey}
                      folder={shared.folder}
                      recordedSummary={turn.recordedSummary}
                      provider={shared.signInAgentId}
                      providerName={shared.agentDisplayName}
                      failure={tail?.failure ?? null}
                      recoveryFailure={prompt?.recoveryFailure}
                      durablePrompt={durablePrompt}
                      receiptState={receiptState}
                      presentation={presentation}
                      events={turn.providerEvents}
                      startedAt={turn.recordedStartedAt}
                      live={isActivityTail && turnInFlight}
                      fallbackStopReason={presentation ? presentation.stopReason ?? null : receiptState === "cancelled" ? "cancelled" : tail && !tail.sessionStreaming ? tail.lastStopReason : null}
                      fallbackStatusLabel={tail && !tail.sessionStreaming ? turnFooterFailureLabel(tail.failure) : null}
                      isLastTurn={isVisualTail}
                      signIn={authState}
                    />
                  ) :
                  <TurnFooter
                    readOnly={shared.readOnly}
                    rewinds={rewinds}
                    surfaceActive={shared.surfaceActive}
                    chatId={shared.chatId}
                    turnId={turn.recordedTurnId}
                    threadTailKey={threadTailKey}
                    folder={shared.folder}
                    recordedSummary={turn.recordedSummary}
                    provider={shared.signInAgentId}
                    providerName={shared.agentDisplayName}
                    failure={tail?.failure ?? null}
                    recoveryFailure={prompt?.recoveryFailure}
                    durablePrompt={durablePrompt}
                    receiptState={receiptState}
                    presentation={presentation}
                    onRetryNewChatIntent={retryable && shared.hasChatThread ? warmRetry : undefined}
                    onRetry={repeatable && (isVisualTail || durablePrompt) ? retry : undefined}
                    onCompactAndRetry={repeatable && isVisualTail && shared.compactionAvailable ? compactAndRetry : undefined}
                    onRetryNewChat={retryable && isVisualTail && !shared.designRole && !durablePrompt ? retryNewChat : undefined}
                    onReconnect={shared.interactive ? actions.signIn : undefined}
                    onStartNewSession={retryable && isVisualTail && isCloudWorkspace(shared.folder) ? fork : undefined}
                    onChooseModel={shared.interactive ? actions.chooseModel : undefined}
                    events={turn.providerEvents}
                    startedAt={turn.recordedStartedAt}
                    live={isActivityTail && turnInFlight}
                    fallbackStopReason={presentation ? presentation.stopReason ?? null : receiptState === "cancelled" ? "cancelled" : tail && !tail.sessionStreaming ? tail.lastStopReason : null}
                    fallbackStatusLabel={tail && !tail.sessionStreaming ? turnFooterFailureLabel(tail.failure) : null}
                    // "An auto-rebuild is re-running THIS turn": only while
                    // this renderer's own send owns it.
                    retrying={isVisualTail && turnIsPendingLocal}
                    isLastTurn={isVisualTail}
                    // One-click resume after a token-cap / budget stop: the
                    // user typing "Continue" and hitting send.
                    onContinue={actions.continueTurn}
                    onFork={prompt && !shared.readOnly ? fork : undefined}
                    onForkIntent={prompt && !shared.readOnly ? forkIntent : undefined}
                    promptId={promptId}
                    prompt={prompt}
                    signIn={authState}
                    onSideChat={sideChatEnabled && footerSideChat ? sideChatFromFooter : undefined}
                    onSideChatIntent={sideChatEnabled && footerSideChat ? sideChatFromFooterIntent : undefined}
                  />
                ) : null
              }
            />
          )}
          {(!nextChat && !terminalAuthCard && (authRequired || authStopped)) && (
            <AuthenticationNotice
              historical={authStopped}
              resolved={authState === "signed-in"}
              message={authenticationFailureMessage(turn.events, tail?.failure ?? null)}
              cloud={isCloudWorkspace(shared.folder) ? cloudAuthenticationFailure(turn.events, tail?.failure) : undefined}
              name={shared.agentDisplayName}
              onSignIn={actions.signIn}
            />
          )}
        </>
      )}
    </TurnContainer>
  );
  return (
    <TurnDisclosureProvider
      key={JSON.stringify([eventCtx.attachmentCwd ?? null, eventCtx.chatId])}
      events={visibleEvents}
      subagentChildren={eventCtx.subagentChildren}
    >
      {turnContent}
    </TurnDisclosureProvider>
  );
});
