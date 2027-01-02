import * as notes from "./next/around/chat-note-words";
import { forgetNote, sayInChat, solves } from "./next/around/chat-notes";
import { sayInCorner } from "./next/around/corner";
import { sayNotSent } from "./next/around/say-not-sent";
import { modeRefusal, PermissionModeChanges } from "./permission-mode-change";
import { awaitComposerMode } from "./composer-mode";
import { changeSessionConfigOption, PendingSessionConfigSnapshots, sessionComposerOptions, sessionOptionsBlockSend } from "./session-config-options";
import { providerFollowUpPolicy } from "./composer-submit-action";
import { backfillLocalPromptTranscript, checkPromptTurn, LocalPromptRecoveryError, requestLocalPrompt } from "./local-prompt-recovery";
// Bridge-connected session actions (ensureSession, sendPrompt, …). Data lives
// in sessions-store.ts, whose selectors keep one chat's stream from
// re-rendering another's components.

import { queuedMessagesInSendOrder, QueueHolds, SendQueue, type QueuePauseReason } from "./send-queue";
import { withoutQueueSkillMetadata } from "./composer-editor/segments";
import { localQueueJournal, localQueuedPrompt, restoredLocalQueue, type LocalQueueSnapshot, type SteeringAttempt } from "./local-queue-journal";
import { AGENT_UPDATE_BACKLOG_LIMIT, createAgentUpdateFlushScheduler } from "./agent-update-flush-scheduler";
import { notifyAgentSendFailure } from "./agent-send-failure-toast";
import { askForNotifications } from "../../platform/notify-ask";
import { backgroundChatToast } from "../../platform/notify-user";
import { hasPromptAttachmentReferences, refreshPromptAttachments } from "./refresh-prompt-attachments";
import { reconcileHistoryMessages } from "./history-message-identity";
import { localTranscriptPerformance } from "./local-transcript-performance";
import React, {
  startTransition,
  useCallback,
  useEffect,
  useMemo,
  useRef,
} from "react";
import type {
  AgentGoal,
  ContentBlock,
  InitializeResponse,
  SessionMode,
  SessionNotification,
} from "../../platform/bridge/agent-events";
import type {
  AgentBoundaryStatusChangedMessage,
  AgentBoundaryPortsChangedMessage,
  AgentBoundaryPortOpenedMessage,
  AgentAgentsListMessage,
  AgentAgentInitializedMessage,
  AgentErrorMessage,
  AgentGoalChangedMessage,
  AgentConfigurationProvenanceMessage,
  AgentModeChangedMessage,
  AgentMemoryResetCompleteMessage,
  AgentMemorySettingsMessage,
  AgentProviderQuotaMessage,
  AgentProviderQuotaUpdatedMessage,
  AgentPromptBubble,
  AgentPromptCompleteMessage,
  AgentPromptFailedMessage,
  AgentSessionClosedMessage,
  AgentSessionCreatedMessage,
  AgentSessionLoadedMessage,
  AgentSessionsListMessage,
  AgentSafetyReviewRetriedMessage,
  AgentSteeredMessage,
  WorkspaceResponseMessage,
} from "../../platform/bridge/messages";
import { publishLocalQueue, replayLocalQueues } from "./local-queue-presence";
import { observeEngineInstalls } from "./agent-install-progress";
import { useBridge } from "../../platform/bridge/use-bridge";
import { getActiveBridge } from "../../platform/bridge/active-bridge";
import { refreshAgentModelCatalog } from "./refresh-agent-model-catalog";
import { watchCloudAgentsChanged } from "./cloud-agents-changed";
import { invalidateCloudAgentRegistry } from "./workspace-agent-registry";
import { TranscriptHydrationRetries } from "./transcript-hydration-retries";
import { cloudScopedId, cloudWorkspaceKey, isCloudWorkspace, parseCloudScopedId, parseCloudWorkspaceKey } from "../../platform/bridge/cloud-workspace-key";
import { claudeSessionWritesLostToast } from "./claude-session-writes-lost";
import { canSwitchPristineChat } from "./pristine-chat";
import { cloudReplyOwnership, remoteUnavailableError } from "../../platform/bridge/cloud-runtime-wire";
import { executionIdentities, isRemoteSession, readsFromHost, refuseRemoteSession, slotIdentities } from "./remote-session";
import { remoteFolderForChatId } from "../../state/remote-destination";
import { remoteRouter } from "../../platform/bridge/remote-router";
import { CLOUD_ANSWER_RECEIPTS_FEATURE } from "@zeros/protocol/cloud-v2-prompts";
import { readParkedCloudPlan } from "./cloud-plan-review";
import { WorkspaceRuntimeClient } from "../../platform/bridge/workspace-runtime-client";
import { hasCloudWorkspaceAccountAccess, useCloudWorkspaceAccountAccess } from "../team/cloud-workspace-account-access";
import { cloudCatalogGeneration, cloudWorkspaceDocument, cloudWorkspaceStopVersion, canBackgroundSyncCloudWorkspace, canReadCloudWorkspace, isCloudWorkspaceLifecyclePending, subscribeCloudWorkspaces } from "../../state/cloud-workspace-catalog";
import { CloudWorkspaceWakeEndedError, type CloudWorkspaceWakeIntent } from "../../state/cloud-workspace-wake";
import { CloudSendPreparation } from "./cloud-send-preparation";
import { CloudSendWait, CloudSendWaitError, type CloudSendWaitBudget } from "./cloud-send-wait";
import { ControlPlaneError } from "../team/control-plane";
import { chatChangeTargets } from "../../state/chat-change-targets";
import { TranscriptRereads, transcriptNoticeReader } from "./transcript-rereads";
import { CloudCatchUp, isCloudCatchUp } from "./cloud-catch-up";
import { mergeStreamingWindow } from "./cloud-stream-gap";
import { isResumedMessageId } from "../../../../shared/resumed-message";
import type { LocalToolFrame } from "../../../../shared/local-tool-output";
import { LocalToolResults } from "./local-tool-results";
import { chatInView, subscribeChatsInView } from "./chat-unread";
import { BackgroundTaskSnapshots, backgroundBlocksPrompt, hasBackgroundAgentWork, hasRunningBackgroundCommand, loadedBackgroundTaskState } from "./background-task-state";
import { cloudSessionMetadata } from "./cloud-session-metadata";
import {
  deriveProviderEnv,
  getProviderBinaryOverride,
} from "../settings/provider-prefs";
import { deriveMcpSecretEnv } from "./mcp-secrets";
import { deriveEnvVaultEnv } from "./env-vault";
import {
  type AgentMessage,
  type AgentSessionState,
  type AgentTextMessage,
  type AgentUsage,
} from "./use-agent-session";
import {
  BLANK,
  buildQuestionStamp,
  MAX_MESSAGES_PER_CHAT,
  MAX_EXPANDED_MESSAGES_PER_CHAT,
  mergeWindowedTail,
  useSessionsStore,
  canBatchLocalTranscriptUpdate,
} from "./sessions-store";
import {
  clearChat as persistClearChat,
  windowMessages as persistWindowMessages,
  windowMessagesSnapshot as persistMessageWindow,
  persistAuthenticationPrompt,
} from "./agent-history-client";
import { toast } from "@/renderer/shared/ui/primitives/elements";
import { copyToClipboardWithFallback } from "@/renderer/shared/lib/clipboard";
import { cloudRetryAfterMs, retryableCloudRequest } from "../../platform/cloud-request-retry";
import { redactLogSecrets } from "@zeros/protocol/scrub";
import { isQuietProviderUpdate } from "@zeros/protocol/provider-notice-policy";
import { HARNESS_SWITCH_TOOL_KIND } from "./harness-switch";
import {
  classifyRpcError,
  isRecoverable,
  type AgentFailure,
} from "../../platform/bridge/failure";
import { createRunningChatAdoption } from "./adopt-running-chats";
import { permissionPolicyOption } from "./policies";
import {
  agentModeForPermission,
  agentFamily,
  chatEnvDriftKey,
  envForChat,
} from "./model-catalog";
import { agentAppliesConfigLive } from "./live-config-support";
import type { WorkspaceState } from "../../state/store";
import { useWorkspaceStore } from "../../state/workspace-store";
import { providerQuotaCache } from "../../state/read-caches";
import { flushPersistedTurnRows } from "../../state/turn-row-persistence";
import { requestUserSettingsSection } from "../settings/settings-navigation";
import { shellOpenUrl } from "../../platform/app";
import { externalUrlsForQuestionResponse } from "./question-external-actions";
import { deliverOptionalAnswer } from "./optional-answer-delivery";
import {
  AGENT_NEW_SESSION_TIMEOUT_MS,
  prepareAgentRuntime,
  shouldCancelStalledSessionAdmission,
  shouldRetrySessionAdmission,
} from "./session-admission-policy";
import {
  getClaudeIdleTimeoutMinutes,
  isClaudeWakeupBeyondIdleTimeout,
} from "./reliability-settings";
import {
  buildAdditionalDirsSystemInstruction,
  prependSystemInstruction,
} from "@zeros/protocol/system-instructions";
import { legacyProviderBinding, sameProviderBinding, type ProviderBinding } from "@zeros/protocol/identities";
import { resolveBridgeWorkspaceIdForCwd } from "../../platform/bridge/workspace-id-resolver";
import { CONVERSATION_REPLAY_CAPABILITY, synthesizeReplayPrompt } from "@zeros/protocol/conversation-replay";
import { activeProviderTurnId } from "./turn-grouping";
import {
  AuthPromptRecovery,
  lastUserPrompt,
  pendingAuthenticationPrompts,
} from "./auth-prompt-recovery";
import { getAgentsSnapshot, refreshAgents } from "./agents-cache";
import { isRunnableAgent } from "./agent-runnable";
import { messageToEditorContent } from "./composer-editor/reconstruct";
import { encodeAttachments } from "./encode-attachments";
import { countPromptAttachments } from "./attachment-reference";
import { ActionsCtx, type AgentRestartResult, type SessionsActions, type CloudQueuedPrompt } from "./sessions-context";
import { registerAttachmentSourceOwner } from "./attachment-source-retention";
import { questionRequestIsBrowserApproval } from "./pending-question-tools";
import { nativeInvoke, nativeListen, onNativeBeforeQuit } from "../../platform/runtime";
import {
  admissionRouteWithoutFlight,
  admissionCancellationAction,
  agentUpdateFlushMode,
  bindFailureWasSuperseded,
  bindStillOwnsSessionSlot,
  bumpCancelGeneration,
  cancelledQueuedMessageAction,
  cancelGeneration,
  cancelledSince,
  clearPrebindGoalSnapshotsForChat,
  detachAdmissionFlight,
  executionActorForRecovery,
  loadedSessionStatus,
  markPrebindGoalSnapshot,
  markPrebindDirty,
  type PrebindGoalSnapshot,
  promptFailureShouldRecover,
  promptFailureShouldResumeProvider,
  providerCapabilityRefreshCanRun,
  providerCapabilityRefreshExecution,
  queuedPromptPresentation,
  queuedSendNowAction,
  queueReleaseAction,
  recoveredSessionIdentity,
  recoveryLoadLocator,
  resumeFailureInvalidatesBinding,
  sendAdmissionPark,
  sharedAdmissionFlightAction,
  shouldPreserveAdmissionPromptOnFailure,
  shouldQueuePrompt,
  statusForFailure,
  takePrebindGoalSnapshot,
  takePrebindDirty,
} from "./session-reload-lifecycle";
import { queueBehindRunningTurn } from "./busy-turn-queue";
import {
  restoreDeferredLocalPrompt,
  takeQueuedPromptDispatch,
  type QueuedPromptDispatch,
} from "./local-prompt-admission";
import {
  trackAgentSessionStarted,
  trackAgentTurnStarted,
  trackAgentFirstResponse,
  trackAgentPromptCompleted,
  trackAgentSessionEnded,
  trackAgentFailed,
  trackAiGeneration,
  trackAgentPromptStarted,
  trackAgentPromptFinished,
  adoptAgentPromptCorrelation,
  peekAgentPromptId,
  trackAgentPermissionDecided,
  trackAgentQuestionAnswered,
} from "../../platform/observability/analytics/agent-events";
import {
  messageSnapshotsEqual,
  retainMessageReferences,
} from "./message-persistence-tracker";
import { localTranscriptCache, cloudTranscriptCache, transcriptCacheFor } from "../../state/local-transcript-cache";
import {
  acceptsProvisionalLocalSend,
  forgetFreshLocalChat,
  presentCachedTranscript,
  presentKnownEmptyLocalTranscript,
  rememberLocalTranscript,
  rememberTranscript,
  canReplaceCloudTranscript,
  takeFreshLocalChat,
} from "./local-transcript-presentation";
import { forgetEmptyLocalChat, rememberEmptyLocalChat } from "./fresh-local-chats";
import {
  flushPersistedTranscriptSummaries,
  forgetLocalChatPrompt,
  noteLocalChatPrompt,
} from "./use-chat-transcript-summaries";
import {
  canApplyTranscriptRead,
  invalidateTranscriptRequest,
  isCurrentTranscriptRequest,
  releaseTranscriptRequest,
  shouldEvictTranscriptPayload,
  hiddenTranscriptChanges,
} from "./transcript-retention";
import {
  closeActivityForSession,
  closeRouteForSession,
} from "./session-close-lifecycle";
import { consumeFreshCloudChat } from "./fresh-cloud-chats";
import { queuedEdit, returnQueuedEdit } from "./queued-edits";
import { useCloudPromptOutbox } from "./use-cloud-prompt-outbox";
import { cloudPromptHasLegacyActivity, projectCloudPromptSession } from "./cloud-prompt-presentation";
import { definitiveCloudStopFailure } from "./cloud-turn-presentation";
import { CloudPromptHandoff } from "./cloud-prompt-handoff";

// Reconcile runs on every bind (new session, respawn, resume): re-applying the
// persisted chat.permissionMode is idempotent and restores the user's mode
// after a force-respawn or restart.

/** The cwd to spawn or resume a chat's agent in. Several recovery paths spawn
 *  without one (sendPrompt's rebuild, a model-swap respawn, a reconnect retry),
 *  so fall back to the chat's own folder and then the active scope, as
 *  useChatCwd does. null only when the chat has no folder anywhere. */
function resolveSpawnCwd(
  chatId: string,
  optionsCwd: string | undefined,
  existingCwd: string | null | undefined,
): string | null {
  if (optionsCwd && optionsCwd.length > 0) return optionsCwd;
  if (existingCwd && existingCwd.length > 0) return existingCwd;
  const ws = useWorkspaceStore.getState();
  const chat = ws.chats.find((c) => c.id === chatId);
  if (chat?.folder && chat.folder.length > 0) return chat.folder;
  if (ws.newAgentFolder && ws.newAgentFolder.length > 0)
    return ws.newAgentFolder;
  return null;
}

/** The chat's composer env, read fresh from the store, so a prompt never runs
 *  on a session whose env silently diverged from the pills. Undefined without a
 *  ChatThread. */
function chatComposerEnv(
  chatId: string,
  initialize: InitializeResponse | null,
): Record<string, string> | undefined {
  const chat = useWorkspaceStore.getState().chats.find((c) => c.id === chatId);
  return chat ? envForChat(chat, initialize) : undefined;
}

function newPromptDiagnosticId(): string {
  const randomUuid = globalThis.crypto?.randomUUID?.();
  return randomUuid
    ? `prompt-${randomUuid}`
    : `prompt-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

/** Resolve the engine `workspaceId` to thread into a spawn/resume RPC for a
 *  cwd. Managed worktrees embed their id in the path; the primary checkout
 *  needs the bridge workspace list so remote/cloud clients send `local-main`
 *  instead of a raw host path. */
function resolveSpawnWorkspaceId(
  bridge: NonNullable<ReturnType<typeof useBridge>>,
  cwd: string | null,
): Promise<string | null> {
  return resolveBridgeWorkspaceIdForCwd(bridge, cwd);
}

/** Apply a permission posture chosen before the session existed, now that its
 *  modes are known (agentModeForPermission). Quiet: the active mode shows on
 *  the composer pills. A no-op without a safe target or when already applied. */
async function reconcilePermissionModeAtBind(
  bridge: NonNullable<ReturnType<typeof useBridge>>,
  getStore: typeof useSessionsStore.getState,
  args: {
    chatId: string;
    agentId: string;
    sessionId: string;
    availableModes: SessionMode[];
    currentModeId: string | null;
    bindCancelled?: () => boolean;
  },
): Promise<void> {
  const {
    chatId,
    agentId,
    sessionId,
    availableModes,
    currentModeId,
    bindCancelled,
  } = args;
  const bindStillOwnsSlot = (): boolean => {
    const slot = getStore().sessions[chatId];
    return bindStillOwnsSessionSlot({
      cancelled: bindCancelled?.() ?? false,
      expectedExecutionId: sessionId,
      slotExecutionId: slot?.executionId,
      slotSessionId: slot?.sessionId,
    });
  };
  if (availableModes.length === 0) return;
  // Chat threads (which carry permissionMode) live in the workspace store,
  // not the sessions store that `getStore` snapshots.
  const chat = useWorkspaceStore.getState().chats.find((c) => c.id === chatId);
  if (!chat) return;
  // Prefer the exact mode id last selected in-session (lastModeId), which
  // round-trips losslessly; otherwise the persisted posture. A new chat starts in
  // the safe "auto" default, and "danger" exists only if the user picked it.
  const exact =
    chat.lastModeId && availableModes.find((m) => m.id === chat.lastModeId);
  const desired =
    exact ||
    agentModeForPermission(chat.permissionMode, availableModes, agentId);
  // No target (an agent that doesn't advertise the posture's mode → keep its
  // own default), or already in the desired mode → nothing to do. The
  // `=== currentModeId` short-circuit keeps the common idempotent re-bind a no-op.
  if (!desired || desired.id === currentModeId) return;
  if (!bindStillOwnsSlot()) return;
  getStore().patchSession(chatId, { currentModeId: desired.id });
  try {
    const resp = await bridge.request<
      AgentModeChangedMessage | AgentErrorMessage
    >(
      {
        type: "AGENT_SET_MODE",
        agentId,
        executionId: sessionId,
        sessionId,
        modeId: desired.id,
      },
      10_000,
    );
    if (resp.type === "AGENT_ERROR" && bindStillOwnsSlot() && getStore().sessions[chatId]?.currentModeId === desired.id) {
      getStore().patchSession(chatId, { currentModeId });
    }
  } catch {
    if (bindStillOwnsSlot() && getStore().sessions[chatId]?.currentModeId === desired.id) {
      getStore().patchSession(chatId, { currentModeId });
    }
  }
}

/** Messages hydrated into memory per chat on first mount; older ones load on
 *  scroll-up. */
const HYDRATE_WINDOW = 200;

/** Three attempts with exponential backoff for failures that prove the prior
 *  request is no longer running (transport replacement or an expired durable
 *  binding). Admission timeouts deliberately do not retry; see
 *  session-admission-policy.ts. */
const ENSURE_SESSION_ATTEMPTS = 3;
const ENSURE_SESSION_BACKOFF_MS = [0, 800, 2_000];

/** Long agent turns are allowed to run for hours. This watchdog only fires
 *  when the renderer sees no prompt activity at all: no streamed update,
 *  permission/question event, question settlement, or user response. */
const PROMPT_INACTIVITY_TIMEOUT_MS = 30 * 60_000;

/** After six hours of work, check whether Local still owns a live turn. */
const PROMPT_ABSOLUTE_TIMEOUT_MS = 6 * 60 * 60_000;

/** How long to wait for AGENT_QUESTION_SETTLED, the answer's delivery receipt.
 *  No echo means the answer may be lost (ws-client drops sends mid-reconnect),
 *  and the turn would otherwise sit loading until the inactivity timeout. */
const ANSWER_ACK_TIMEOUT_MS = 10_000;

/** The guaranteed-delivery fallback: when the blocking answer channel fails
 *  twice (see the watchdog in respondToQuestion), the answer is delivered as
 *  a regular next-turn prompt instead. Plain text the model reads the same
 *  way it reads the deny-message — the question's outcome still lands. */
function questionFallbackPrompt(
  request: import("../../platform/bridge/agent-events").QuestionRequest,
  outcome: import("../../platform/bridge/agent-events").QuestionOutcome,
): string {
  if (outcome.outcome === "declined") {
    return "I declined your request. Do not proceed with the requested action.";
  }
  if (outcome.outcome !== "answered") {
    return "I dismissed your question — proceed with your best judgment.";
  }
  const stamp = buildQuestionStamp(request, outcome);
  const lines = (stamp.answers ?? []).map((a) => `- ${a.prompt} → ${a.value}`);
  return `Answering your question(s):\n${lines.join("\n")}`;
}

function promptInactivityError(): Error & { code?: string } {
  const err = new Error("Agent response failure") as Error & { code?: string };
  err.code = "PROMPT_INACTIVITY";
  return err;
}

/** Pull the classified failure off an AGENT_ERROR bridge message when
 *  the engine populated it; otherwise classify from the free-form
 *  message so older engine builds still produce the right UI state. */
function failureFromAgentError(
  msg: AgentErrorMessage,
  fallbackStage: AgentFailure["stage"],
): AgentFailure {
  if (msg.failure) return msg.failure as AgentFailure;
  return classifyRpcError({
    agentId: msg.agentId,
    stage: fallbackStage ?? "initialize",
    error: new Error(msg.message),
  });
}

function openClaudeModelsSettings(): void {
  // Publish the destination before the route so a cold/retained Settings page
  // paints Models on its first visible render.
  requestUserSettingsSection("models");
  useWorkspaceStore
    .getState()
    .dispatch({ type: "SET_ACTIVE_PAGE", page: "settings" });
}

export function AgentSessionsProvider({
  children,
}: {
  children: React.ReactNode;
}) {
  const bridge = useBridge();
  useEffect(() => bridge ? observeEngineInstalls(bridge) : undefined, [bridge]);
  const cloudComputerV2 = useCloudWorkspaceAccountAccess();

  // Async actions read the store through this, because state captured before an
  // await is stale.
  const getStore = useSessionsStore.getState;

  // Turn-state pushes can settle a prompt that began before this renderer was
  // loaded. The local send promise/finally does not exist in that case, so the
  // bridge listener reaches the normal queue release through this late-bound ref.
  const pauseFailedQueueRef = useRef<(chatId: string) => void>(() => {});
  const releaseQueueRef = useRef<(chatId: string) => void>(() => {});
  const reconcileChatMessagesRef = useRef<(chatId: string) => Promise<void>>(
    async () => {},
  );
  // Account stream history notices are counted change notices, like DB_CHANGED below (assigned once its refs exist).
  const transcriptNoticedRef = useRef<(chatId: string) => void>(() => {});
  const cloudPrompts = useCloudPromptOutbox(chatId => { void reconcileChatMessagesRef.current(chatId).catch(() => {}); },
    chatId => transcriptNoticedRef.current(chatId));

  // An engine turn can stream while a reloaded renderer is still hydrating its
  // disk window and therefore has no exact session slot to receive pushes. Mark
  // that exact chat/session dirty (bounded) and re-window once the turn settles;
  // replaying raw chunks would duplicate text already present in the DB window.
  const prebindDirtySessionsRef = useRef(new Map<string, string>());
  const permissionModeChangesRef = useRef(new PermissionModeChanges());
  const prebindBackgroundTasksRef = useRef(new BackgroundTaskSnapshots());
  const prebindConfigRef = useRef(new PendingSessionConfigSnapshots());
  const prebindGoalSnapshotsRef = useRef(
    new Map<string, PrebindGoalSnapshot>(),
  );

  // Per-chat in-flight ensureSession promises. Concurrent callers wait on
  // the existing promise instead of starting a duplicate. Force=true
  // bypasses (model swap intends a rebuild).
  const ensureInFlightRef = useRef(new Map<string, Promise<void>>());
  // Browser/plugin capability changes are boot-scoped in native providers.
  // Share one close→resume transaction per chat so a settings broadcast and a
  // store-settle notification cannot both restart the same provider thread.
  const capabilityRefreshInFlightRef = useRef(
    new Map<string, Promise<boolean>>(),
  );
  const agentRestartsRef = useRef(new Map<string, Promise<AgentRestartResult>>());

  // The key of the loadIntoChat flight registered in ensureInFlightRef. Boot
  // effects re-call loadIntoChat with the same agent and binding while it warms;
  // without the key each call superseded the admission at the engine. Only a
  // different explicit binding may supersede a running load.
  const loadFlightKeysRef = useRef(new Map<string, string>());
  // Whether the registered load flight is only probing for an already-live
  // execution. A real focus/send may share the RPC, but must retry admission
  // if that probe settles without a route.
  const loadFlightAdoptOnlyRef = useRef(new Map<string, boolean>());

  // Chats whose disk hydrate could not be trusted: the bridge was absent or
  // reconnecting, or the window RPC failed. An empty read then is not "no
  // history", and trusting it parks the chat on a blank transcript. Parked ids
  // follow their own workspace's connection.
  const retryHydrateRef = useRef<(chatId: string, isCurrent: () => boolean) => Promise<void>>(async () => {});
  const pendingHydratesRef = useRef(new TranscriptHydrationRetries(
    (chatId, isCurrent) => retryHydrateRef.current(chatId, isCurrent),
  ));
  // Intent prefetch and the retained ChatBody can request the same cold
  // transcript in one frame. Share that disk/DB window read per chat instead
  // of relying only on the post-await stale-write guard.
  const hydrateInFlightRef = useRef(new Map<string, Promise<void>>());
  useEffect(() => {
    const pending = pendingHydratesRef.current;
    const inFlight = hydrateInFlightRef.current;
    const rereads = transcriptRereadsRef.current, reconciling = reconcileInFlightRef.current;
    // Retiring the provider: in-flight reads stop counting as current, so a late failure cannot schedule a retry.
    return () => { pending.clear(); inFlight.clear(); reconciling.clear(); rereads.dispose(); };
  }, []);
  // Warm retained chats reconcile against durable history in the background.
  // Hover intent followed by selection must share that same window read.
  const reconcileInFlightRef = useRef(new Map<string, Promise<void>>());
  const transcriptRereadsRef = useRef(new TranscriptRereads());
  transcriptNoticedRef.current = transcriptNoticeReader(transcriptRereadsRef.current, reconcileInFlightRef.current,
    chatId => { void reconcileChatMessagesRef.current(chatId).catch(() => {}); });
  // After a cloud workspace catches up, the transcripts on screen read one at a time; the rest read when opened.
  const cloudCatchUpRef = useRef<CloudCatchUp | null>(null);
  useEffect(() => {
    const catchUp = cloudCatchUpRef.current = new CloudCatchUp({
      noticed: chatId => transcriptRereadsRef.current.noticed(chatId),
      owes: chatId => transcriptRereadsRef.current.owesRead(chatId),
      resident: chatId => getStore().sessions[chatId]?.transcriptState === "resident",
      visible: () => document.visibilityState !== "hidden",
      read: chatId => reconcileChatMessagesRef.current(chatId),
      readEnded: chatId => transcriptRereadsRef.current.readEnded(chatId),
    });
    const shown = () => catchUp.shown();
    const offView = subscribeChatsInView(chatIds => catchUp.shown(chatIds));
    document.addEventListener("visibilitychange", shown);
    return () => {
      offView(); document.removeEventListener("visibilitychange", shown); catchUp.stop();
      if (cloudCatchUpRef.current === catchUp) cloudCatchUpRef.current = null;
    };
  }, [getStore]);
  const conversationResetFlightsRef = useRef(new Map<string, Promise<void>>());
  const promptAbortRef = useRef(new Map<string, AbortController>());
  // Exact chat ids owned by the committed 12-view renderer deck. This is
  // intentionally published by a passive effect in ChatDeck, never by
  // an abandoned concurrent render.
  const retainedChatIdsRef = useRef<ReadonlySet<string>>(new Set());

  // A synchronous lock against concurrent sendPrompt calls: two rapid clicks can
  // both pass the status === "streaming" check before either flips it. Set at
  // the top of sendPrompt, before any await.
  const sendingChatsRef = useRef(new Map<string, symbol>());

  // Whether the in-flight turn has streamed assistant content. When a prompt
  // fails recoverably (often a transport blip while the engine-side turn lives
  // on), resending after output landed would run the turn twice on a second
  // session.
  const turnProducedOutputRef = useRef(new Map<string, boolean>());
  // Additional dirs already announced to the agent. The first-turn preamble names
  // the dirs present then; a dir added later (/add-dir) gets one notice on the
  // next turn.
  const announcedDirsRef = useRef(new Map<string, Set<string>>());

  // questionId → the timer awaiting AGENT_QUESTION_SETTLED after an answer. If it
  // fires, the answer was lost in transit, and the question re-queues once so
  // the user can answer again.
  const answerAcksRef = useRef(
    new Map<string, ReturnType<typeof setTimeout>>(),
  );
  const retriedAnswersRef = useRef(new Set<string>());
  const promptActivityRef = useRef(new Map<string, () => void>());
  const promptBackgroundIdleRef = useRef(new Map<string, (executionId: string) => void>());
  const questionChatRef = useRef(new Map<string, string>());
  /** Declared below the bridge effect, so the flush reaches them through refs. A
   *  provider that raises its own effort still needs the new env pushed into the
   *  live session, as a pill click does. */
  const setModelRef = useRef<SessionsActions["setModel"] | null>(null);
  const setModeAgainRef = useRef<SessionsActions["setMode"] | null>(null);
  const updateConfigRef = useRef<SessionsActions["updateConfig"] | null>(null);
  // One warning per exact session/task/timestamp; bounded against task-id churn.
  const warnedLongWakeupsRef = useRef(new Set<string>());
  const writesLostToastsRef = useRef(new Set<string>());
  const flushLocalNotificationsRef = useRef<(chatId?: string) => void>(() => {});

  // Transcript content drains once per frame inside startTransition, so
  // token-rate input applies together. Hidden windows stop frames, so the flush
  // scheduler's deadline and backlog bound keep streams draining. Permissions,
  // questions, exits and turn boundaries drain synchronously: an auto-answer or
  // a parked agent must never wait for a paint.
  useEffect(() => {
    if (!bridge) return;

    type PermissionReq =
      import("../../platform/bridge/agent-events").RequestPermissionRequest;

    const updateBuffer: SessionNotification[] = [];
    const permBuffer: Array<{
      agentId: string;
      permissionId: string;
      request: PermissionReq;
    }> = [];
    const permissionSettledBuffer: Array<{
      permissionId: string;
      sessionId: string;
    }> = [];
    const questionBuffer: Array<{
      agentId: string;
      questionId: string;
      request: import("../../platform/bridge/agent-events").QuestionRequest;
    }> = [];
    const questionSettledBuffer: Array<{
      questionId: string;
      outcome: import("../../platform/bridge/agent-events").QuestionOutcome;
      chatId?: string;
    }> = [];
    const stderrBuffer: Array<{ agentId: string; line: string }> = [];
    const exitBuffer: Array<{
      agentId: string;
      sessionId: string | null;
      code: number | null;
      signal: string | null;
    }> = [];

    const drain = () => {
      if (
        updateBuffer.length === 0 &&
        permBuffer.length === 0 &&
        permissionSettledBuffer.length === 0 &&
        questionBuffer.length === 0 &&
        questionSettledBuffer.length === 0 &&
        stderrBuffer.length === 0 &&
        exitBuffer.length === 0
      ) {
        return;
      }
      // Drain into local arrays so any new event arriving mid-flush
      // queues for the next frame instead of being lost or re-processed.
      const updates = updateBuffer.splice(0);
      const perms = permBuffer.splice(0);
      const permissionSettles = permissionSettledBuffer.splice(0);
      const questions = questionBuffer.splice(0);
      const questionSettles = questionSettledBuffer.splice(0);
      const stderrs = stderrBuffer.splice(0);
      const exits = exitBuffer.splice(0);

      // Permissions and exits change routing, so they stay urgent; token chunks and
      // stderr go through startTransition.
      const store = useSessionsStore.getState();

      for (const p of perms) {
        // Auto-respond when a chat policy matches, before the prompt UI lands. Policies
        // are keyed by chat, derived from the request's sessionId as the store does.
        const sid = (p.request as { sessionId?: string }).sessionId;
        const chatId = sid ? store.executionToChatId[sid] : undefined;
        const policies = chatId ? (store.chatPolicies[chatId] ?? []) : [];
        const tool = p.request.toolCall;
        if (isRemoteSession(chatId, ...slotIdentities(chatId ? store.sessions[chatId] : undefined), ...executionIdentities(p.request))) continue;
        if (p.request.autoResolution) {
          trackAgentPermissionDecided({
            chatId: chatId ?? "",
            agentId: p.agentId,
            decision: `auto_${p.request.autoResolution}`,
            toolKind: tool.kind,
          });
          // This is an adapter-emitted observation of a gate it already
          // resolved. Never render a card or send a duplicate response.
          continue;
        }
        // An approval can precede the first streamed chunk. Replaying the
        // prompt after a crash could run the approved action twice.
        if (chatId) turnProducedOutputRef.current.set(chatId, true);
        const policyOption = chatId ? permissionPolicyOption(policies, p.request) : null;
        if (policyOption) {
          const sent = bridge.send({
            type: "AGENT_PERMISSION_RESPONSE",
            ...cloudReplyOwnership(chatId ? store.sessions[chatId]?.cwd : undefined, chatId ?? "", p.request),
            permissionId: p.permissionId,
            response: {
              outcome: { outcome: "selected", optionId: policyOption.optionId },
            },
          });
          if (!sent) {
            store.applyBridgePermissionRequest(p.agentId, p.permissionId, p.request);
            continue;
          }
          trackAgentPermissionDecided({
            chatId: chatId ?? "",
            agentId: p.agentId,
            decision: `policy_${policyOption.kind}`,
            toolKind: tool.kind,
          });
          if (chatId) promptActivityRef.current.get(chatId)?.();
          // Skip the pendingPermission path so the prompt never blinks; auto-allow is
          // silent.
          continue;
        }
        store.applyBridgePermissionRequest(
          p.agentId,
          p.permissionId,
          p.request,
        );
      }
      for (const settled of permissionSettles) {
        const chatId = store.executionToChatId[settled.sessionId];
        if (chatId && !isRemoteSession(chatId, settled.sessionId, ...slotIdentities(store.sessions[chatId]))) {
          store.settlePendingPermission(chatId, settled.permissionId);
        }
      }
      for (const q of questions) {
        // Questions carry no allow/deny semantics an "always" rule could match, so
        // they are always shown.
        store.applyBridgeQuestionRequest(q.agentId, q.questionId, q.request);
      }
      for (const qs of questionSettles) {
        // Engine settled it (timeout / abort / another client) — evict the
        // parked card + stamp the record. No-op when already answered here.
        store.applyBridgeQuestionSettled(qs.questionId, qs.outcome);
      }
      for (const e of exits) {
        store.applyBridgeAgentExit(e.agentId, e.sessionId);
      }

      // An agent can raise its own reasoning tier (Codex moving to native ultra) and
      // report it; snapshot the pre-flush value to tell a real adoption from a
      // repeated notification.
      const effortBefore = new Map<string, string>();
      for (const n of updates) {
        const u = n.update as { sessionUpdate?: string };
        if (u?.sessionUpdate !== "current_effort_update") continue;
        const cid =
          (n as { chatId?: string }).chatId ??
          store.executionToChatId[n.sessionId];
        if (!cid || effortBefore.has(cid)) continue;
        const chat = useWorkspaceStore
          .getState()
          .chats.find((c) => c.id === cid);
        if (chat) effortBefore.set(cid, chat.effort);
      }

      startTransition(() => {
        const s = useSessionsStore.getState();
        for (let index = 0; index < updates.length;) {
          const batchStart = index;
          while (index < updates.length && canBatchLocalTranscriptUpdate(useSessionsStore.getState(), updates[index])) index++;
          if (index > batchStart) {
            s.applyBridgeTranscriptUpdates(updates.slice(batchStart, index));
            continue;
          }
          const n = updates[index++];
          const before = useSessionsStore.getState();
          const terminalTurn = n.update.sessionUpdate === "turn_state" && n.update.state !== "running" ? n.update : null;
          const chatId =
            (n as { chatId?: string }).chatId ??
            before.executionToChatId[n.sessionId];
          const exactSession =
            !!chatId && (before.sessions[chatId]?.executionId ?? before.sessions[chatId]?.sessionId) === (n.executionId ?? n.sessionId);
          s.applyBridgeUpdate(n, pauseFailedQueueRef.current);
          const after = useSessionsStore.getState();
          // The reducer may reject an older turn on this same route. Its
          // completion cannot clear the current review or release its queue.
          if (terminalTurn && exactSession && chatId && before.sessions[chatId] !== after.sessions[chatId] &&
              after.sessions[chatId]?.foregroundTurnId === terminalTurn.turnId) {
            s.clearStrandedPlanReview(chatId);
            // Release, not just drain: a turn this renderer did not issue has no
            // sendPrompt finally, and drainNextQueued alone would strand the queue when
            // the settle left the chat unhealthy.
            releaseQueueRef.current(chatId);
            // Adopted turns (renderer reloaded mid-prompt) have no sendPrompt
            // finally. Emit finish from the engine's durable turn_state push;
            // idempotent with the local-send path when both observe the same id.
            const turnUpdate = terminalTurn;
            // Prefer sendPrompt's finally when this renderer still owns the
            // in-flight RPC — it has usage/effectiveModel/retry metadata.
            // Adopted turns have no local send lock, so finish from turn_state.
            const promptId = peekAgentPromptId(chatId);
            if (promptId && !sendingChatsRef.current.has(chatId)) {
              const slot = after.sessions[chatId];
              trackAgentPromptFinished({
                promptId,
                chatId,
                agentId: slot?.agentId ?? "unknown",
                outcome:
                  turnUpdate.state === "cancelled"
                    ? "cancelled"
                    : turnUpdate.state === "failed"
                      ? "failed"
                      : "completed",
                durationMs: Math.max(
                  0,
                  Date.now() -
                    (turnUpdate.startedAt ||
                      slot?.activeTurnStartedAt ||
                      Date.now()),
                ),
                retryCount: 0,
                stopReason: turnUpdate.stopReason,
              });
            }
            if (
              takePrebindDirty(
                prebindDirtySessionsRef.current,
                chatId,
                n.sessionId,
              )
            ) {
              void reconcileChatMessagesRef.current(chatId);
            }
          }
        }
        // One store pass per flush: every line otherwise re-copies the slot of
        // each resident chat on that agent and notifies every subscriber.
        s.applyBridgeStderrLines(stderrs);
      });

      // Push an adopted effort into the live session as the pills do: Codex re-reads
      // session.env on every turn/start. setModel first, then updateConfig, which
      // pushes the whole env and stamps appliedChatEnvKey.
      for (const [cid, before] of effortBefore) {
        const chat = useWorkspaceStore
          .getState()
          .chats.find((c) => c.id === cid);
        if (!chat || chat.effort === before) continue;
        if (chat.model) setModelRef.current?.(cid, chat.model);
        updateConfigRef.current?.(cid);
      }
    };

    let flushing = false;
    const flush = () => {
      flushing = true;
      try { drain(); } finally { flushing = false; }
    };
    const scheduler = createAgentUpdateFlushScheduler(flush);
    let disposed = false;
    let localFlushQueued = false;
    const queueLocalFlush = () => {
      if (localFlushQueued || disposed) return;
      localFlushQueued = true;
      queueMicrotask(() => {
        localFlushQueued = false;
        if (!disposed) flushLocal();
      });
    };
    const flushLocal = (onlyChatId?: string) => {
      // First paint and hidden-page delivery use a microtask, so a notification
      // received re-entrantly during a control drain cannot overtake its batch.
      if (flushing) { queueLocalFlush(); return; }
      const state = useSessionsStore.getState();
      if (onlyChatId && (!state.sessions[onlyChatId]?.cwd || isCloudWorkspace(state.sessions[onlyChatId].cwd))) return;
      const local: SessionNotification[] = [];
      const remaining: SessionNotification[] = [];
      // Take only each chat's leading run of batchable content. An earlier
      // non-batchable update for the same chat (a recorded user row, a model
      // fallback notice) drains first on the ordinary schedule, and everything
      // after it waits with it so the transcript keeps its arrival order.
      const held = new Set<string>();
      for (const notification of updateBuffer) {
        const chatId = (notification as SessionNotification & { chatId?: string }).chatId ??
          state.executionToChatId[notification.executionId ?? notification.sessionId];
        if ((!onlyChatId || chatId === onlyChatId) && !(chatId && held.has(chatId)) &&
            canBatchLocalTranscriptUpdate(state, notification)) local.push(notification);
        else {
          if (chatId) held.add(chatId);
          remaining.push(notification);
        }
      }
      updateBuffer.length = 0;
      updateBuffer.push(...remaining);
      if (local.length) state.applyBridgeTranscriptUpdates(local);
      // Keep an unrelated cloud batch on its original frame/deadline. With no
      // updates left, the no-op drain also releases both pending callbacks.
      if (!updateBuffer.length && !stderrBuffer.length && !permBuffer.length &&
          !permissionSettledBuffer.length && !questionBuffer.length &&
          !questionSettledBuffer.length && !exitBuffer.length) scheduler.flushNow();
    };
    flushLocalNotificationsRef.current = flushLocal;
    const visibilityChanged = () => {
      if (document.visibilityState === "hidden") queueLocalFlush();
    };
    document.addEventListener("visibilitychange", visibilityChanged);

    const admissionMetadata = (raw: AgentSessionCreatedMessage | AgentSessionLoadedMessage) => {
      const state = useSessionsStore.getState();
      const executionId = raw.type === "AGENT_SESSION_CREATED" ? raw.session.executionId ?? raw.session.sessionId : raw.executionId ?? raw.sessionId;
      const chatId = state.executionToChatId[executionId];
      if (!chatId) return;
      const patch = cloudSessionMetadata(state.sessions[chatId], raw);
      if (patch) state.patchSession(chatId, patch);
    };
    const unsubCreated = bridge.on("AGENT_SESSION_CREATED", raw => admissionMetadata(raw as AgentSessionCreatedMessage));
    const unsubLoaded = bridge.on("AGENT_SESSION_LOADED", raw => admissionMetadata(raw as AgentSessionLoadedMessage));
    const unsubOutboxReady = bridge.on("ENGINE_READY", raw => cloudPrompts.observe(raw));
    const receipts = bridge as Partial<Pick<WorkspaceRuntimeClient, "onCloudPromptReceipts">>;
    const unsubPromptReceipts = typeof receipts.onCloudPromptReceipts === "function"
      ? receipts.onCloudPromptReceipts(event => cloudPrompts.promptReceipts(event)) : () => {};

    const adoption = createRunningChatAdoption({
      attached: (chatId, executionId) => {
        const slot = useSessionsStore.getState().sessions[chatId];
        return (slot?.executionId ?? slot?.sessionId) === executionId || ensureInFlightRef.current.has(chatId) || sendingChatsRef.current.has(chatId);
      },
      chat: (chatId) => {
        const chat = useWorkspaceStore.getState().chats.find((c) => c.id === chatId);
        return chat && !isCloudWorkspace(chat.folder) && !parseCloudScopedId(chatId) ? chat : null;
      },
      adopt: async (chat) => {
        const agentId = chat.agentId!;
        // Nobody has opened it: what is saved of it is read then, with its beginning, and until then its words stay out of memory.
        if (!useSessionsStore.getState().sessions[chat.id]) useSessionsStore.getState().setSession(chat.id, { ...BLANK, transcriptState: "cold" });
        return await loadIntoChatRef.current?.(chat.id, agentId, (chat.providerBinding?.providerId === agentId ? chat.providerBinding : null) ??
          (chat.sessionId ? legacyProviderBinding(agentId, chat.sessionId) : null),
        { agentName: chat.agentName ?? agentId, cwd: chat.folder, env: envForChat(chat, useSessionsStore.getState().sessions[chat.id]?.initialize), adoptOnly: true }) ?? false;
      },
    });
    const unsubChats = useWorkspaceStore.subscribe((next, previous) => { if (next.chats !== previous.chats) adoption.chatsChanged(); });

    const readTool = (bridge as Partial<Pick<WorkspaceRuntimeClient, "readLocalTool">>).readLocalTool?.bind(bridge);
    const localTools = readTool ? new LocalToolResults(getStore,
      chatId => document.visibilityState !== "hidden" && chatInView(chatId),
      readTool, useSessionsStore.subscribe) : null;
    const offTools = localTools && subscribeChatsInView(localTools.shown);
    if (localTools) document.addEventListener("visibilitychange", localTools.shown);
    const unsubUpdate = bridge.on("AGENT_SESSION_UPDATE", (raw) => {
      cloudPrompts.observe(raw);
      const msg = raw as LocalToolFrame;
      const state = useSessionsStore.getState();
      const sessionUpdate = msg.notification.update as {
        sessionUpdate?: string;
        goal?: AgentGoal | null;
        tasks?: Array<{
          taskId: string;
          taskType?: string;
          scheduledFor?: number;
        }>;
      };
      if (
        msg.agentId === "claude" &&
        sessionUpdate.sessionUpdate === "background_tasks_update" &&
        Array.isArray(sessionUpdate.tasks)
      ) {
        const warned = warnedLongWakeupsRef.current;
        const timeout = getClaudeIdleTimeoutMinutes();
        const now = Date.now();
        let showWarning = false;
        for (const task of sessionUpdate.tasks) {
          if (
            task.taskType !== "scheduled_wakeup" ||
            typeof task.scheduledFor !== "number" ||
            !isClaudeWakeupBeyondIdleTimeout(task.scheduledFor, timeout, now)
          )
            continue;
          const key = `${msg.notification.sessionId}\u0000${task.taskId}\u0000${task.scheduledFor}`;
          if (warned.has(key)) continue;
          warned.add(key);
          showWarning = true;
        }
        while (warned.size > 200) {
          const oldest = warned.values().next().value as string | undefined;
          if (oldest === undefined) break;
          warned.delete(oldest);
        }
        if (showWarning) {
          const wakesIn = msg.chatId ?? state.executionToChatId[msg.notification.executionId ?? msg.notification.sessionId];
          sayInChat(wakesIn, notes.STAYS_AWAKE(openClaudeModelsSettings), () => toast.info("Claude will stay active", {
            description: "A wake-up is beyond your idle limit.",
            action: {
              label: "Go to settings",
              onClick: openClaudeModelsSettings,
            },
          }));
        }
      }
      // The engine's chatId wins over the possibly stale sessionId→chatId index, so a
      // live update is never dropped mid respawn, create-load or early emit.
      const chatId =
        msg.chatId ??
        state.executionToChatId[
          msg.notification.executionId ?? msg.notification.sessionId
        ];
      const sourceExecution =
        msg.notification.executionId ?? msg.notification.sessionId;
      if (msg.chatId && msg.agentId && msg.notification.update.sessionUpdate === "turn_state")
        adoption.turn(msg.chatId, msg.agentId, sourceExecution, msg.notification.update.state);
      const writesLost = claudeSessionWritesLostToast(
        msg.notification.update as { sessionUpdate?: string; code?: string; at?: number },
        sourceExecution,
        isCloudWorkspace((chatId ? state.sessions[chatId]?.cwd : undefined) ?? "") || Boolean(chatId && parseCloudScopedId(chatId)),
        writesLostToastsRef.current,
      );
      if (writesLost) sayInChat(chatId, notes.notSaved(isCloudWorkspace((chatId ? state.sessions[chatId]?.cwd : undefined) ?? "") ? "workspace-disk" : "disk"),
        () => toast.error(writesLost.title, { description: writesLost.description }));
      if (msg.notification.update.sessionUpdate === "session_config_options_update") {
        const slot = chatId ? state.sessions[chatId] : undefined;
        if (!msg.requestId && chatId && slot?.agentId === msg.agentId && !isCloudWorkspace(slot.cwd) && !parseCloudScopedId(chatId)) {
          if ((slot.executionId ?? slot.sessionId) === sourceExecution) {
            state.applyBridgeUpdate({ ...msg.notification, ...{ chatId } });
          } else if (slot.status === "warming" || slot.status === "streaming") {
            // A provider push can overtake the new/load reply that binds this route.
            prebindConfigRef.current.remember(chatId, sourceExecution, msg.agentId, msg.notification.update);
          }
        }
        return;
      }
      if (msg.notification.update.sessionUpdate === "current_model_update") {
        // Control state cannot wait for the transcript's animation frame:
        // the prompt RPC may settle and drain the next queued send first.
        state.applyBridgeUpdate({ ...msg.notification, ...(chatId ? { chatId } : {}) } as SessionNotification);
        const slot = chatId ? useSessionsStore.getState().sessions[chatId] : undefined;
        const chat = useWorkspaceStore.getState().chats.find((c) => c.id === chatId);
        if (chatId && (slot?.executionId ?? slot?.sessionId) === sourceExecution && chat?.model === msg.notification.update.model)
          updateConfigRef.current?.(chatId);
        return;
      }
      if (
        chatId && msg.notification.update.sessionUpdate === "background_tasks_update" &&
        ((state.sessions[chatId]?.executionId ?? state.sessions[chatId]?.sessionId) !== sourceExecution || ensureInFlightRef.current.has(chatId))
      ) {
        prebindBackgroundTasksRef.current.remember(chatId, sourceExecution, msg.notification.update);
      }
      if (msg.notification.update.sessionUpdate === "background_tasks_update" ||
          msg.notification.update.sessionUpdate === "workflow_progress_update") {
        // Queue ownership is control state. Publish before the foreground RPC
        // can settle and drain; animation-frame buffering would race that drain.
        state.applyBridgeUpdate({ ...msg.notification, ...(chatId ? { chatId } : {}) } as SessionNotification);
        if (chatId) promptActivityRef.current.get(chatId)?.();
        if (chatId) queueMicrotask(() => {
          const slot = useSessionsStore.getState().sessions[chatId];
          if ((slot?.executionId ?? slot?.sessionId) !== sourceExecution) return;
          if (!hasBackgroundAgentWork(slot, { forLocalRestart: true })) {
            promptBackgroundIdleRef.current.get(chatId)?.(sourceExecution);
            for (const queued of sendQueueRef.current.get(chatId) ?? []) {
              if (queued.backgroundRestartExecution === sourceExecution)
                queued.backgroundRestartExecution = undefined;
            }
          }
          if (slot?.status === "ready" && !backgroundBlocksPrompt(slot)) {
            releaseQueueRef.current(chatId);
          }
        });
        return;
      }
      if (
        chatId &&
        sessionUpdate.sessionUpdate === "goal_update" &&
        (state.sessions[chatId]?.executionId ??
          state.sessions[chatId]?.sessionId) !== sourceExecution
      ) {
        markPrebindGoalSnapshot(
          prebindGoalSnapshotsRef.current,
          chatId,
          sourceExecution,
          sessionUpdate.goal ?? null,
        );
      }
      // Only a genuinely unbound/cold slot needs a later disk reconcile. A
      // different non-null session id is an intentionally superseded owner;
      // remembering its late pushes would retain a stale dirty key forever.
      if (chatId && !state.sessions[chatId]?.sessionId) {
        // Refresh insertion order for this semantic owner, then cap the cold
        // chat set so multiplayer/background traffic cannot grow it forever.
        markPrebindDirty(
          prebindDirtySessionsRef.current,
          chatId,
          msg.notification.sessionId,
        );
      }
      // Time-to-first-token: measured at receive time, before the frame buffer, so
      // batching does not skew it. trackAgentFirstResponse emits once per turn.
      const activeTurnId = chatId ? state.pendingLocalTurns?.[chatId] ?? state.sessions[chatId]?.foregroundTurnId : undefined;
      // A switch row records state, not the turn's work; Claude's applied mode
      // can arrive when the query starts, before any reply.
      const switchRow = (msg.notification.update as { kind?: unknown }).kind === HARNESS_SWITCH_TOOL_KIND;
      if (chatId && (!msg.notification.turnId || msg.notification.turnId === activeTurnId) && !isQuietProviderUpdate(msg.notification.update) && !switchRow) {
        promptActivityRef.current.get(chatId)?.();
        const su = (msg.notification.update as { sessionUpdate?: string })
          .sessionUpdate;
        if (su === "agent_message_chunk")
          trackAgentFirstResponse(chatId, "message");
        else if (su === "agent_thought_chunk")
          trackAgentFirstResponse(chatId, "thought");
        else if (su === "tool_call")
          trackAgentFirstResponse(chatId, "tool_call");
        // Record that this turn streamed visible content, so a transport blip that
        // rejects the prompt while the engine-side turn has already answered does not
        // trigger a resend that streams the turn twice.
        if (
          su === "agent_message_chunk" ||
          su === "agent_thought_chunk" ||
          su === "tool_call"
        )
          turnProducedOutputRef.current.set(chatId, true);
      }
      const update = msg.notification.update;
      if (localTools && chatId && (update.sessionUpdate === "tool_result_retraction" || update.sessionUpdate === "message_retraction")) {
        localTools.retract(chatId, sourceExecution,
          update.sessionUpdate === "tool_result_retraction" ? update.toolCallIds : update.messageIds);
      }
      if (localTools && chatId && (update.sessionUpdate === "tool_call_update" || update.sessionUpdate === "tool_call")) {
        const start = update.sessionUpdate === "tool_call";
        const settled = update.status === "completed" || update.status === "failed";
        if (settled) localTools.completed(chatId, sourceExecution, update.toolCallId);
        const slot = state.sessions[chatId];
        const loading = slot?.transcriptState === "loading" && (start || settled);
        const compact = msg.localToolResult === `tool-${update.toolCallId}`;
        if ((compact || loading) && !parseCloudScopedId(chatId) && !isCloudWorkspace(slot?.cwd ?? "") &&
            !isRemoteSession(chatId, sourceExecution, ...slotIdentities(slot))) {
          if (loading) localTools.duringLoad(chatId, sourceExecution, update.toolCallId, msg.notification);
          // Mark a cold/loading transcript dirty before hydration can finish.
          // A resident start must likewise precede its saved result.
          const resident = slot?.transcriptState === "resident";
          if (!resident || start) updateBuffer.push({ ...msg.notification, chatId } as SessionNotification);
          scheduler.flushNow();
          if (resident && msg.localToolResult)
            localTools.changed(chatId, sourceExecution, msg.localToolResult, update.toolCallId, msg.notification);
          return;
        }
      }
      // Carry the engine's chatId through the rAF buffer so applyBridgeUpdate
      // routes by it too (same anti-drop reasoning as above).
      updateBuffer.push(
        msg.chatId
          ? ({ ...msg.notification, chatId: msg.chatId } as SessionNotification)
          : msg.notification,
      );
      const tail = chatId ? state.sessions[chatId]?.messages.at(-1) : undefined;
      const firstLocalText = update.sessionUpdate === "agent_message_chunk" && update.content.type === "text" &&
        !!update.content.text && (tail?.kind !== "text" || tail.role !== "agent" || !tail.text ||
          (update.messageId && update.messageId !== tail.messageId));
      if (canBatchLocalTranscriptUpdate(state, updateBuffer[updateBuffer.length - 1]) &&
          (firstLocalText || document.visibilityState === "hidden")) queueLocalFlush();
      if (agentUpdateFlushMode(sessionUpdate) === "turn-boundary") {
        // The engine sends terminal turn_state before AGENT_PROMPT_COMPLETE.
        // Drain the final text/tool chunks and that terminal marker in this
        // callback, as one transition. Otherwise the awaited prompt response
        // can publish `ready` while those chunks still sit in the next-frame
        // buffer, briefly mounting partial prose as a bright final answer.
        scheduler.flushNow();
      } else if (updateBuffer.length >= AGENT_UPDATE_BACKLOG_LIMIT) {
        // Codex repeats the whole command log with every output delta. A
        // throttled background timer must not let those snapshots pile up.
        scheduler.flushNow();
      } else {
        scheduler.schedule();
      }
    });

    const unsubBoundaryPorts = bridge.on(
      "AGENT_BOUNDARY_PORTS_CHANGED",
      (raw) => {
        const msg = raw as AgentBoundaryPortsChangedMessage;
        const state = useSessionsStore.getState();
        const chatId = msg.chatId ?? state.executionToChatId[msg.executionId];
        if (!chatId) return;
        const session = state.sessions[chatId];
        // An event from a retired execution must never overwrite the exact
        // snapshot published atomically with its replacement route.
        if (session?.executionId !== msg.executionId) return;
        state.patchSession(chatId, { boundaryPorts: msg.snapshot });
      },
    );

    const unsubBoundaryStatus = bridge.on(
      "AGENT_BOUNDARY_STATUS_CHANGED",
      (raw) => {
        const msg = raw as AgentBoundaryStatusChangedMessage;
        useSessionsStore
          .getState()
          .applyBridgeBoundaryStatus(msg.agentId, msg.executionId, msg.status);
      },
    );

    const unsubPerm = bridge.on("AGENT_PERMISSION_REQUEST", (raw) => {
      const msg = raw as {
        agentId: string;
        permissionId: string;
        request: PermissionReq;
      };
      const sid = (msg.request as { sessionId?: string }).sessionId;
      const chatId = sid
        ? useSessionsStore.getState().executionToChatId[sid]
        : undefined;
      if (chatId) promptActivityRef.current.get(chatId)?.();
      permBuffer.push({
        agentId: msg.agentId,
        permissionId: msg.permissionId,
        request: msg.request,
      });
      scheduler.flushNow();
    });

    const unsubPermissionSettled = bridge.on(
      "AGENT_PERMISSION_SETTLED",
      (raw) => {
        const msg = raw as { permissionId: string; sessionId: string };
        const chatId =
          useSessionsStore.getState().executionToChatId[msg.sessionId];
        if (chatId) promptActivityRef.current.get(chatId)?.();
        permissionSettledBuffer.push({
          permissionId: msg.permissionId,
          sessionId: msg.sessionId,
        });
        scheduler.flushNow();
      },
    );

    const unsubQuestion = bridge.on("AGENT_QUESTION_REQUEST", (raw) => {
      const msg = raw as {
        agentId: string;
        questionId: string;
        request: import("../../platform/bridge/agent-events").QuestionRequest;
      };
      const chatId =
        useSessionsStore.getState().executionToChatId[msg.request.sessionId];
      if (chatId) {
        questionChatRef.current.set(msg.questionId, chatId);
        promptActivityRef.current.get(chatId)?.();
      }
      questionBuffer.push({
        agentId: msg.agentId,
        questionId: msg.questionId,
        request: msg.request,
      });
      scheduler.flushNow();
    });

    const unsubQuestionSettled = bridge.on("AGENT_QUESTION_SETTLED", (raw) => {
      const msg = raw as {
        questionId: string;
        outcome: import("../../platform/bridge/agent-events").QuestionOutcome;
        chatId?: string;
      };
      const chatId = questionChatRef.current.get(msg.questionId);
      if (chatId) {
        promptActivityRef.current.get(chatId)?.();
        questionChatRef.current.delete(msg.questionId);
      }
      // Delivery receipt for the answer-ack watchdog — clear it HERE (not in
      // the rAF flush) so a slow frame can't fire a false "answer lost".
      const ackTimer = answerAcksRef.current.get(msg.questionId);
      if (ackTimer) {
        clearTimeout(ackTimer);
        answerAcksRef.current.delete(msg.questionId);
      }
      retriedAnswersRef.current.delete(msg.questionId);
      questionSettledBuffer.push({
        questionId: msg.questionId,
        outcome: msg.outcome,
        chatId: msg.chatId ?? chatId,
      });
      scheduler.flushNow();
    });

    const unsubProviderQuota = bridge.on(
      "AGENT_PROVIDER_QUOTA_UPDATED",
      (raw) => {
        const message = raw as AgentProviderQuotaUpdatedMessage;
        providerQuotaCache.setData(message.agentId, message.quota);
      },
    );

    const unsubStderr = bridge.on("AGENT_AGENT_STDERR", (raw) => {
      const msg = raw as { agentId: string; line: string };
      stderrBuffer.push({ agentId: msg.agentId, line: msg.line });
      if (stderrBuffer.length >= AGENT_UPDATE_BACKLOG_LIMIT) scheduler.flushNow();
      else scheduler.schedule();
    });

    const unsubExit = bridge.on("AGENT_AGENT_EXITED", (raw) => {
      const msg = raw as {
        agentId: string;
        sessionId?: string | null;
        code: number | null;
        signal: string | null;
      };
      // The agent subprocess exited; the engine owns respawn (session-manager.ts).
      // Mark the chat reconnecting and clear its dead sessionId; the next user action
      // lands on the respawned process. sessionId scopes the blip to one chat (Codex
      // runs a child per chat). No automatic retry: those loops reconnected forever
      // when revival was impossible.
      exitBuffer.push({
        agentId: msg.agentId,
        sessionId: msg.sessionId ?? null,
        code: msg.code,
        signal: msg.signal,
      });
      scheduler.flushNow();
    });

    return () => {
      // Flush anything still queued so a tear-down (e.g. provider remount,
      // bridge swap on engine respawn) doesn't drop final permission
      // prompts or exit events that the next listener can't observe.
      scheduler.flushNow();
      unsubChats();
      unsubUpdate();
      offTools?.();
      if (localTools) {
        document.removeEventListener("visibilitychange", localTools.shown);
        localTools.stop();
      }
      unsubCreated();
      unsubLoaded();
      unsubOutboxReady();
      unsubPromptReceipts();
      unsubBoundaryStatus();
      unsubBoundaryPorts();
      unsubPerm();
      unsubPermissionSettled();
      unsubQuestion();
      unsubQuestionSettled();
      unsubProviderQuota();
      unsubStderr();
      unsubExit();
      // Anything buffered during that final flush drains now; no frame or
      // timer callback outlives this listener set.
      scheduler.dispose();
      disposed = true;
      flushLocalNotificationsRef.current = () => {};
      document.removeEventListener("visibilitychange", visibilityChanged);
      // Answer-ack watchdogs are deliberately NOT cleared here: a bridge swap
      // is the very failure the watchdog guards against (the send dropped on
      // the dying socket). The timer's own status guard ("streaming" only)
      // keeps a stale fire from resurrecting a card on a dead/reset chat.
    };
  }, [bridge, cloudPrompts, getStore]);

  const listAgents = useCallback<SessionsActions["listAgents"]>(
    async (force = false) => {
      // Throw rather than resolve []: a missing bridge means the engine is
      // unreachable, and an empty list would be cached as an authoritative "no
      // agents installed".
      if (!bridge) throw new Error("Engine not connected");
      const resp = await bridge.request<AgentAgentsListMessage>(
        { type: "AGENT_LIST_AGENTS", force },
        30_000,
      );
      return resp.agents;
    },
    [bridge],
  );

  const initAgent = useCallback<SessionsActions["initAgent"]>(
    async (agentId) => {
      if (!bridge) throw new Error("Engine not connected");
      // 5 min ceiling covers a provider runtime's cold first initialize;
      // the engine's warm pool keeps later calls fast.
      const resp = await bridge.request<
        AgentAgentInitializedMessage | AgentErrorMessage
      >({ type: "AGENT_INIT_AGENT", agentId }, 5 * 60_000);
      if (resp.type === "AGENT_ERROR") {
        getStore().setWarmAgent(agentId, false);
        const failure = failureFromAgentError(resp, "initialize");
        const err = new Error(failure.message) as Error & {
          failure?: AgentFailure;
        };
        err.failure = failure;
        throw err;
      }
      getStore().setWarmAgent(agentId, true);
      return resp.initialize;
    },
    [bridge, getStore],
  );

  // ensureSession is referenced by sendPrompt's recovery path (and could
  // be by future bridge handlers); a ref breaks the circular dependency
  // without re-arranging the component.
  const ensureSessionRef = useRef<SessionsActions["ensureSession"] | null>(
    null,
  );
  const loadIntoChatRef = useRef<SessionsActions["loadIntoChat"] | null>(null);
  const hydrateCloudSendRef = useRef<SessionsActions["hydrateChat"] | null>(null);
  const beginCloudSendWaitRef = useRef<((chatId: string) => void) | null>(null);
  /** Self-ref so sendPrompt's turn-completion flush can re-invoke it for the
   *  next queued send (a useCallback can't reference itself in its body). */
  const sendPromptRef = useRef<SessionsActions["sendPrompt"] | null>(null);
  const steerQueuedRef = useRef<SessionsActions["steerQueued"] | null>(null);
  const authPromptsRef = useRef(new AuthPromptRecovery());
  const authPersistenceRef = useRef(new Map<string, Promise<void>>());
  // The same exact-user-row upsert retains pre-admission failures and sign-in
  // recovery. Per-chat serialization protects both from reload/write races.
  const persistAuthPrompt = useCallback(
    (chatId: string, message: AgentTextMessage) => {
      if (!bridge) return;
      const previous =
        authPersistenceRef.current.get(chatId) ?? Promise.resolve();
      const saving = previous
        .catch(() => {})
        .then(() => persistAuthenticationPrompt(bridge, chatId, withoutQueueSkillMetadata(message)));
      authPersistenceRef.current.set(chatId, saving);
      void saving
        .catch(() =>
          sayInChat(chatId, notes.notSaved("other"), () => toast.error("Could not save the message for retry.")),
        )
        .finally(() => {
          if (authPersistenceRef.current.get(chatId) === saving)
            authPersistenceRef.current.delete(chatId);
        });
    },
    [bridge],
  );
  /** Per-chat FIFO of sends waiting for admission or an earlier live turn.
   * Flushed one at a time, so the engine only ever sees one turn. The first
   * admission-waiting entry is presented as active; later entries are the
   * editable follow-up queue. */
  const sendQueueRef = useRef(
    new SendQueue<{
      sendWhilePaused?: boolean;
      steerRequest?: SteeringAttempt;
      steerBatch?: symbol;
      receiptOnly?: boolean;
      args: Parameters<SessionsActions["sendPrompt"]>;
      cloud?: boolean;
      prepared?: boolean;
      cloudQueue?: CloudQueuedPrompt;
      /** Send now, once the cloud delivers by itself, while the agent works. */
      steer?: boolean;
      waitStartedAt?: number;
      /** Display only; the monotonic waitStartedAt owns the deadline. */
      waitDisplayStartedAt?: number;
      waitBudget?: CloudSendWaitBudget;
      failureLogId?: string;
      waitStopVersion?: number;
      /** One user attempt, retained through readiness retries, never admission. */
      wakeIntent?: CloudWorkspaceWakeIntent;
      retryAdmission?: boolean;
      backgroundRestartExecution?: string;
      /** Toast identity survives explicit renewal of a refused delivery ID. */
      queueEntryId?: string;
      /** Sent over a cached Local paint: waits until the engine window is
       * resident, then drainAfterTranscript releases it. */
      awaitingTranscript?: boolean;
      /** Id of the greyed placeholder bubble shown while this send waits. */
      bubbleId: string;
    }>(),
  );
  const cloudFlushRef = useRef(new Map<string, NonNullable<ReturnType<typeof sendQueueRef.current.get>>[number]>());
  const cloudHandoffRef = useRef(new CloudPromptHandoff());
  const migrateCloudSends = useCallback((chatId: string) => cloudHandoffRef.current.run({
    chatId, queue: sendQueueRef.current,
    waits: entry => queueHeldRef.current.waits(chatId, entry.bubbleId),
    cancelReadiness: () => { cloudSendWaitRef.current.cancel(chatId); cloudSendPreparationRef.current.cancel(chatId); },
    save: entry => cloudPrompts.send(chatId, { text: entry.args[1], displayText: entry.args[2], attachments: entry.args[3],
      bubbleAttachments: entry.args[4], segments: entry.args[5], cloudQueue: entry.cloudQueue }, { id: entry.bubbleId, autoAction: entry.args[6], deferDelivery: true,
      ...(entry.steer ? { mode: "steer" as const } : {}) }),
    remove: entry => {
      const slot = getStore().sessions[chatId];
      if (slot) getStore().patchSession(chatId, { messages: slot.messages.filter(message => message.id !== entry.bubbleId ||
        message.kind !== "text" || !message.queued), cloudSendWait: undefined,
        ...(sendQueueRef.current.get(chatId)?.length ? {} : { queuePaused: false, queuePauseReason: undefined }) });
    },
  }), [cloudPrompts, getStore]);
  /** False: the original queue and draft are kept, and an explicit Send can retry. */
  const handOverToCloud = useCallback((chatId: string): Promise<boolean> =>
    migrateCloudSends(chatId).then(() => cloudPrompts.refresh(chatId)).then(() => true, () => false), [cloudPrompts, migrateCloudSends]);

  useEffect(() => subscribeCloudWorkspaces(() => {
    // After Stop a queue waits for the person, not for the next change of the workspace list.
    for (const chatId of sendQueueRef.current.keys())
      if (cloudPrompts.available(chatId) && sendQueueRef.current.pauseReason(chatId) !== "stop") void handOverToCloud(chatId);
  }), [cloudPrompts, handOverToCloud]);

  const pauseQueue = useCallback(
    (chatId: string, reason: QueuePauseReason, failedSend?: symbol) => {
      sendQueueRef.current.pause(chatId, reason, failedSend);
      const slot = getStore().sessions[chatId];
      if (slot && (!slot.queuePaused || slot.queuePauseReason !== reason))
        getStore().patchSession(chatId, { queuePaused: true, queuePauseReason: reason });
    },
    [getStore],
  );
  const resumeQueue = useCallback(
    (chatId: string) => {
      const resumed = sendQueueRef.current.resume(chatId);
      const slot = getStore().sessions[chatId];
      if (slot?.queuePaused || slot?.queuePauseReason)
        getStore().patchSession(chatId, { queuePaused: false, queuePauseReason: undefined });
      return resumed;
    },
    [getStore],
  );

  // Local follow-ups outlive a quit or reload. A chat's saved queue is only
  // rewritten after it has been read back this session, so clearing a chat
  // before its restore cannot erase what it saved. An entry stays saved until
  // it leaves the queue for dispatch: a claim only guards edits and double
  // sends, it is not delivery. Steered sends are already with the agent.
  const localQueueReadRef = useRef(new Set<string>());
  // Until the early sends leave, the journal contains the live queue followed
  // by this saved tail. Only the live entries are eligible for dispatch.
  const deferredLocalQueuesRef = useRef(new Map<string, LocalQueueSnapshot>());
  const localQueueSavesRef = useRef(new Set<string>());
  // A remote session is never a Local queue owner: its queued prompt content
  // must not reach the Local journal, including behind an ordinary chat id.
  const isLocalQueueChat = useCallback((chatId: string) => {
    const slot = getStore().sessions[chatId];
    return !parseCloudScopedId(chatId) && !isCloudWorkspace(slot?.cwd) && !isRemoteSession(chatId, ...slotIdentities(slot));
  }, [getStore]);
  pauseFailedQueueRef.current = (chatId) => {
    const queue = sendQueueRef.current;
    if (queue.get(chatId)?.length && (!queue.isPaused(chatId) || queue.pauseReason(chatId) === "reload") && isLocalQueueChat(chatId))
      pauseQueue(chatId, "turn-failed", sendingChatsRef.current.get(chatId));
  };
  const saveLocalQueue = useCallback((chatId: string) => {
    const deferred = deferredLocalQueuesRef.current.get(chatId);
    if ((!deferred && !localQueueReadRef.current.has(chatId)) || !isLocalQueueChat(chatId)) return;
    const queue = sendQueueRef.current;
    const messages = getStore().sessions[chatId]?.messages ?? [];
    // A turn that ends late must not save the queue of a deleted chat again.
    const deleted = useWorkspaceStore.getState().retiredDraftChatIds?.includes(chatId);
    const entries = (deleted ? [] : queue.get(chatId) ?? [])
      .filter(entry => !entry.cloud && (!entry.steerRequest || entry.steerRequest.agentId === "codex"))
      .map(entry => localQueuedPrompt(entry, messages));
    if (deferred && !deleted) entries.push(...deferred.entries);
    // A restored attempt reads its receipt again before deciding whether it is still uncertain.
    const reason = queue.pauseReason(chatId) ?? deferred?.pauseReason;
    void localQueueJournal().write(chatId, entries, reason === "unconfirmed" ? "reload" : reason).catch(() => { /* The in-memory queue still sends; only restart recovery is lost. */ });
  }, [getStore, isLocalQueueChat]);
  const settleQueuedEditRef = useRef<(chatId: string) => void>(() => {});
  const publishQueue = useCallback((chatId: string) => {
    const pending = !!sendQueueRef.current.get(chatId)?.length;
    // Until the journal read completes, an empty in-memory queue proves nothing.
    if ((pending || localQueueReadRef.current.has(chatId)) && isLocalQueueChat(chatId))
      publishLocalQueue(bridge, chatId, pending);
  }, [bridge, isLocalQueueChat]);
  useEffect(() => {
    const queue = sendQueueRef.current;
    const unsubscribe = replayLocalQueues(bridge, localQueueReadRef.current, queue, publishQueue);
    queue.onChange = chatId => {
      publishQueue(chatId);
      if (localQueueSavesRef.current.has(chatId)) return;
      localQueueSavesRef.current.add(chatId);
      queueMicrotask(() => {
        localQueueSavesRef.current.delete(chatId);
        saveLocalQueue(chatId);
        if (!localQueueReadRef.current.has(chatId) && (!queue.get(chatId)?.length || queue.isPaused(chatId)) && isLocalQueueChat(chatId))
          void restoreLocalQueueRef.current(chatId);
        settleQueuedEditRef.current(chatId);
      });
    };
    return () => { unsubscribe?.(); queue.onChange = undefined; };
  }, [bridge, isLocalQueueChat, publishQueue, saveLocalQueue]);
  /** A chat let go with its archived workspace keeps what waits in memory, but not the rows. As in the journal, a Codex
   * message without its receipt is one of them, and shows that. */
  const showWaiting = useCallback((chatId: string) => {
    const queue = sendQueueRef.current, slot = getStore().sessions[chatId];
    if (slot?.transcriptState !== "resident") return;
    const waiting = (queue.get(chatId) ?? []).filter(entry => (!entry.steerRequest || entry.steerRequest.agentId === "codex") && !queue.isSending(chatId, entry.bubbleId));
    const { bubbles } = restoredLocalQueue(chatId, waiting.map(entry => localQueuedPrompt(entry, slot.messages)), new Set(slot.messages.map(message => message.id)));
    if (bubbles.length) getStore().patchSession(chatId, { messages: [...slot.messages, ...bubbles],
      ...queue.pauseState(chatId),
      ...(isCloudWorkspace(slot.cwd) ? { transcriptState: slot.transcriptState,
        transcriptPresentation: slot.transcriptPresentation, transcriptDirty: slot.transcriptDirty } : {}) });
  }, [getStore]);
  /** Bring back a Local chat's saved follow-ups once its history is resident.
   * They return paused, in the queue card, so nothing is sent until the user
   * chooses Send now. A queue that was still flowing reads as paused by the reload. */
  const restoreLocalQueue = useCallback(async (chatId: string) => {
    if (localQueueReadRef.current.has(chatId) || !isLocalQueueChat(chatId)) return showWaiting(chatId);
    const deferred = deferredLocalQueuesRef.current.get(chatId);
    let saved: LocalQueueSnapshot;
    try { saved = deferred ?? await localQueueJournal().read(chatId); } catch { return; }
    if (localQueueReadRef.current.has(chatId) || !isLocalQueueChat(chatId) ||
        deferred !== deferredLocalQueuesRef.current.get(chatId)) return;
    const slot = getStore().sessions[chatId];
    if (!slot || slot.transcriptState !== "resident") return;
    const queued = sendQueueRef.current.get(chatId) ?? [];
    // Pausing now would also pause the new sends. Hold back only the old
    // entries, but persist both in case the window closes again.
    if (saved.entries.length && queued.length && !sendQueueRef.current.isPaused(chatId)) {
      if (!deferred) {
        deferredLocalQueuesRef.current.set(chatId, saved);
        saveLocalQueue(chatId);
      }
      return;
    }
    deferredLocalQueuesRef.current.delete(chatId);
    localQueueReadRef.current.add(chatId);
    queueMicrotask(() => settleQueuedEditRef.current(chatId));
    const known = new Set([...queued.map(entry => entry.bubbleId), ...slot.messages.map(message => message.id)]);
    const { entries, bubbles } = restoredLocalQueue(chatId, saved.entries, known);
    if (entries.length === 0) { saveLocalQueue(chatId); publishQueue(chatId); return; }
    getStore().patchSession(chatId, { messages: [...slot.messages, ...bubbles] });
    sendQueueRef.current.set(chatId, [...queued, ...entries]);
    pauseQueue(chatId, sendQueueRef.current.pauseReason(chatId) ?? saved.pauseReason ?? "reload");
    for (const entry of entries) {
      if (entry.receiptOnly) void steerQueuedRef.current?.(chatId, entry.bubbleId);
    }
  }, [getStore, isLocalQueueChat, pauseQueue, publishQueue, saveLocalQueue, showWaiting]);
  const restoreLocalQueueRef = useRef(restoreLocalQueue);
  restoreLocalQueueRef.current = restoreLocalQueue;
  /** Resetting a chat discards its follow-ups, in memory and on disk, even when
   * they were never read back this session. Closing one keeps those. */
  const discardLocalQueue = useCallback((chatId: string) => {
    if (parseCloudScopedId(chatId) || isRemoteSession(chatId, ...slotIdentities(getStore().sessions[chatId]))) return;
    deferredLocalQueuesRef.current.delete(chatId);
    localQueueReadRef.current.add(chatId);
    queueMicrotask(() => settleQueuedEditRef.current(chatId));
    void localQueueJournal().write(chatId, []).catch(() => { /* Nothing else to undo. */ });
  }, [getStore]);
  const discardLocalQueueRef = useRef(discardLocalQueue);
  discardLocalQueueRef.current = discardLocalQueue;

  const retryCloudQueuedPrompt = useCallback((chatId: string, entry: NonNullable<ReturnType<typeof sendQueueRef.current.get>>[number], account: number | undefined,
    folder: string | null | undefined) => {
    if (!entry.cloud || account !== cloudCatalogGeneration() || getStore().sessions[chatId]?.cwd !== folder ||
        !sendQueueRef.current.get(chatId)?.includes(entry)) return;
    for (const queued of sendQueueRef.current.get(chatId) ?? []) if (queued.cloud) { queued.waitStartedAt = undefined; queued.waitDisplayStartedAt = undefined; queued.waitBudget = undefined; queued.waitStopVersion = undefined; queued.wakeIntent = undefined; queued.failureLogId = undefined; }
    resumeQueue(chatId); beginCloudSendWaitRef.current?.(chatId);
  }, [getStore, resumeQueue]);
  const markQueuedDelivery = useCallback(
    (
      chatId: string,
      messageId: string,
      queuedDelivery: "sending" | "unconfirmed" | undefined,
    ) => {
      const slot = getStore().sessions[chatId];
      if (!slot) return;
      const message = slot.messages.find((m): m is AgentTextMessage => m.id === messageId && m.kind === "text" && !!m.queued);
      if (!message) return;
      // A lost receipt retries its original turn and visible position, even
      // after another execution starts. Only a new attempt owns the live tail.
      const receipt = sendQueueRef.current.get(chatId)?.find(entry => entry.bubbleId === messageId)?.steerRequest;
      const turnId = queuedDelivery === "sending" && !receipt && slot.status === "streaming"
        ? activeProviderTurnId(slot.messages, messageId) : undefined;
      const pending = { ...message, queuedDelivery, ...(turnId ? { steeredTurnId: turnId } : {}) };
      getStore().patchSession(chatId, {
        // Show Send now at the current tail before awaiting consumption. Its
        // provider-turn owner keeps the working timer continuous. Later ACKs
        // replace this row in place instead of moving it past streamed output.
        messages: turnId && message.steeredTurnId !== turnId
          ? promoteToEnd(slot.messages, messageId, pending, slot.historyExpanded)
          : slot.messages.map(m => m === message ? pending : m),
        ...(isCloudWorkspace(slot.cwd) ? { transcriptState: slot.transcriptState,
          transcriptPresentation: slot.transcriptPresentation, transcriptDirty: slot.transcriptDirty } : {}),
      });
    },
    [getStore],
  );

  // A flushed queued send hands its placeholder bubble id to the re-entrant
  // sendPrompt through this map, which promotes the placeholder into the live
  // bubble at the transcript end. If the session cannot be re-established,
  // demotion keeps the user's text.
  const flushBubbleRef = useRef(new Map<string, QueuedPromptDispatch>());

  /** What may not go out yet: a queued message being changed, kept by its
   *  record in the workspace store, and everything while the agent restarts.
   *  An edit open on screen also keeps the queue when a turn fails. */
  const queueHeldRef = useRef(new QueueHolds(chatId => useWorkspaceStore.getState().queuedEdits[chatId]?.messageId));

  /** chatId → cancel generation. Bumped by every cancel() and re-read by an
   *  in-flight sendPrompt after each await, so a Stop is honoured even while the
   *  send is still parked on a session rebuild / resume and has therefore not
   *  reached the engine yet. See bumpCancelGeneration. */
  const cancelGenerationsRef = useRef(new Map<string, number>());
  const cloudStopsRef = useRef(new Map<string, { operationId: string; promise: Promise<boolean> }>());
  const cloudClosesRef = useRef(new Map<string, Promise<boolean>>());
  const cloudSendPreparationRef = useRef(new CloudSendPreparation());
  const cloudSendWaitRef = useRef(new CloudSendWait());
  useEffect(() => () => { cloudSendPreparationRef.current.clear(); cloudSendWaitRef.current.clear(); }, [bridge, cloudComputerV2]);
  useEffect(() => {
    if (cloudComputerV2) return registerAttachmentSourceOwner(() =>
      [...sendQueueRef.current.values()].flatMap(entries => entries.flatMap(entry => entry.cloudQueue?.draft.attachments ?? [])));
  }, [cloudComputerV2]);
  const prepareForSend = useCallback<SessionsActions["prepareForSend"]>((chatId, wakeIntent) => {
    if (conversationResetFlightsRef.current.has(chatId)) {
      return (async () => {
        for (;;) {
          const resetting = conversationResetFlightsRef.current.get(chatId);
          if (!resetting) return;
          await resetting;
        }
      })();
    }
    if (!cloudComputerV2) return null;
    const current = () => {
      // Never fall back to the active folder: a hidden chat can own an
      // explicit send while the user navigates to another workspace.
      const folder = useWorkspaceStore.getState().chats.find(chat => chat.id === chatId)?.folder ??
        getStore().sessions[chatId]?.cwd;
      const target = parseCloudWorkspaceKey(folder);
      const doc = target ? cloudWorkspaceDocument(target) : undefined;
      return target && folder && hasCloudWorkspaceAccountAccess(target.organizationId) &&
        canReadCloudWorkspace(doc) && doc?.capabilities.canWrite ? {
        folder, account: cloudCatalogGeneration(),
        generation: doc.generation.number, lifecyclePending: isCloudWorkspaceLifecyclePending(doc),
        stopVersion: cloudWorkspaceStopVersion(target),
        cancellation: cancelGeneration(cancelGenerationsRef.current, chatId),
      } : undefined;
    };
    const owner = current();
    if (!owner) return null;
    if (!(bridge instanceof WorkspaceRuntimeClient)) return Promise.reject(new Error("Cloud workspace connection is unavailable"));
    const target = parseCloudWorkspaceKey(owner.folder)!;
    return cloudSendPreparationRef.current.prepare(chatId, owner,
      signal => bridge.openWorkspace(target, { signal, wakeIntent }), current, subscribeCloudWorkspaces);
  }, [bridge, cloudComputerV2, getStore]);

  /** Dispose only the exact route returned by a create/load that completed
   * after its renderer operation was cancelled. Deliberately omit chatId: a
   * fast History reopen may already own a newer route for the conversation,
   * and stale cleanup must never invalidate that replacement. */
  const closeLateExecution = useCallback(
    (agentId: string, executionId: string): void => {
      bridge?.send({
        type: "AGENT_CLOSE_SESSION",
        agentId,
        executionId,
        sessionId: executionId,
      });
    },
    [bridge],
  );

  /** A timed-out RPC has only stopped the renderer's wait; the engine may
   * still be preparing a boundary or awaiting provider startup. Invalidate the
   * chat-scoped bind so its provisional/late execution is revoked and proved
   * stopped. The engine's close-flight barrier also keeps an immediate manual
   * retry from racing that teardown. */
  const cancelStalledAdmission = useCallback(
    (agentId: string, chatId: string, options: { userStop?: true } = {}): void => {
      void bridge
        ?.request<AgentSessionClosedMessage | AgentErrorMessage>(
          {
            type: "AGENT_CLOSE_SESSION",
            agentId,
            chatId,
            // Only the user's Stop says so; failure cleanup closes do not.
            ...(options.userStop ? { userStop: true } : {}),
          },
          { timeoutMs: 15_000 },
        )
        .catch(() => {});
    },
    [bridge],
  );

  const releaseArchivedSessionRef = useRef<(chatId: string) => void>(() => {});

  /** Release payloads that are outside the committed deck and no longer owned
   *  by a local operation. The slot itself stays: session routing, active-turn
   *  status, gates, questions, task wake-ups and config updates remain live. */
  const evictUnretainedTranscripts = useCallback((only?: readonly string[]): void => {
    const store = getStore();
    const chats = new Map(useWorkspaceStore.getState().chats.map((chat) => [chat.id, chat]));
    // `only`: just these chats (a turn that ended outside the deck), so a chat opened before the deck publishes it stays.
    const candidates = only
      ? only.flatMap((chatId) => store.sessions[chatId] ? [[chatId, store.sessions[chatId]!] as const] : [])
      : Object.entries(store.sessions);
    for (const [chatId, slot] of candidates) {
      const chat = chats.get(chatId);
      if (!chat) {
        if (only) continue;
        pendingHydratesRef.current.delete(chatId);
        invalidateTranscriptRequest(hydrateInFlightRef.current, chatId);
        invalidateTranscriptRequest(reconcileInFlightRef.current, chatId);
        transcriptRereadsRef.current.forget(chatId);
        store.detachSession(chatId);
        continue;
      }
      const queued = (sendQueueRef.current.get(chatId)?.length ?? 0) > 0 ||
        (slot.cloudOutbox?.pendingCount ?? 0) > 0;
      const live = slot.status === "streaming" || slot.activeTurnStartedAt != null ||
        !!slot.pendingPermission || slot.pendingPermissions.length > 0 ||
        slot.pendingQuestions.length > 0 || hasBackgroundAgentWork(slot) ||
        !!slot.cloudPromptPending || !!slot.cloudStop || !!store.pendingLocalTurns[chatId] ||
        cloudSendPreparationRef.current.has(chatId);
      if (
        !shouldEvictTranscriptPayload({
          retained: retainedChatIdsRef.current.has(chatId),
          sending: sendingChatsRef.current.has(chatId) || live,
          queued,
          queueHeld: queueHeldRef.current.has(chatId),
          ensuring: ensureInFlightRef.current.has(chatId),
        })
      ) {
        continue;
      }

      if (chat.archived && useWorkspaceStore.getState().pendingAutoSend[chatId] === undefined) {
        releaseArchivedSessionRef.current(chatId);
        continue;
      }

      // Invalidate, rather than await, cold reads that belonged to the view
      // which just left the deck. Identity guards below prevent their late
      // results from resurrecting the evicted payload; a later reopen starts a
      // fresh exact read immediately.
      pendingHydratesRef.current.delete(chatId);
      invalidateTranscriptRequest(hydrateInFlightRef.current, chatId);
      invalidateTranscriptRequest(reconcileInFlightRef.current, chatId);
      transcriptRereadsRef.current.forget(chatId);

      if (
        slot.transcriptState === "cold" &&
        slot.messages.length === 0 &&
        slot.stderrLog.length === 0 &&
        slot.historyExpanded !== true
      ) {
        continue;
      }
      store.evictTranscript(chatId);
    }
  }, [getStore]);

  // Each local send's finally runs the eviction pass; a cloud turn ends by push instead. A transcript that left the
  // deck while its turn ran is released once that turn ends, and a scrolled-up one keeps a ceiling while it streams.
  // Only those chats are touched, so one opened before the deck publishes it is left alone.
  useEffect(() => useSessionsStore.subscribe((state, previous) => {
    const hidden = hiddenTranscriptChanges(state.sessions, previous.sessions, retainedChatIdsRef.current, hasBackgroundAgentWork,
      MAX_EXPANDED_MESSAGES_PER_CHAT);
    if (!hidden) return;
    queueMicrotask(() => {
      for (const chatId of hidden.overgrown)
        if (!retainedChatIdsRef.current.has(chatId)) useSessionsStore.getState().capTranscript(chatId, MAX_EXPANDED_MESSAGES_PER_CHAT);
      if (hidden.ended.length) evictUnretainedTranscripts(hidden.ended);
    });
  }), [evictUnretainedTranscripts]);

  const setRetainedChatIds = useCallback<SessionsActions["setRetainedChatIds"]>(
    (chatIds) => {
      const previous = retainedChatIdsRef.current;
      const next = new Set(chatIds);
      if (
        previous.size === next.size &&
        [...next].every((chatId) => previous.has(chatId))
      ) {
        return;
      }
      retainedChatIdsRef.current = next;
      evictUnretainedTranscripts();
    },
    [evictUnretainedTranscripts],
  );

  const refreshQueuedAttachments = useCallback(
    async (
      chatId: string,
      entry: {
        bubbleId: string;
        args: Parameters<SessionsActions["sendPrompt"]>;
      },
    ): Promise<boolean> => {
      const slot = getStore().sessions[chatId];
      const args = entry.args;
      const refreshed = await refreshPromptAttachments(
        {
          attachments: args[3],
          bubbleAttachments: args[4],
          segments: args[5],
        },
        {
          cwd: slot?.cwd ?? null,
          chatId,
          agentId: slot?.agentId,
          supportsImage: true,
        },
      );
      if (
        !sendQueueRef.current.get(chatId)?.includes(entry) ||
        entry.args !== args ||
        getStore().sessions[chatId]?.cwd !== slot?.cwd
      )
        return false;
      entry.args = [...args];
      entry.args[3] = refreshed.attachments;
      entry.args[4] = refreshed.bubbleAttachments;
      entry.args[5] = refreshed.segments;
      const current = getStore().sessions[chatId];
      if (current)
        getStore().patchSession(chatId, {
          messages: current.messages.map((message) =>
            message.kind === "text" && message.id === entry.bubbleId
              ? {
                  ...message,
                  attachments: refreshed.bubbleAttachments,
                  segments: refreshed.segments,
                }
              : message,
          ),
        });
      return true;
    },
    [getStore],
  );

  /** Keep ownership of the row until its files resolve. Errors leave an
   * editable queued message, and Stop invalidates the pending dispatch. */
  const flushQueuedPrompt = useCallback(
    async (
      chatId: string,
      entry: {
        bubbleId: string;
        args: Parameters<SessionsActions["sendPrompt"]>;
        cloud?: boolean;
        prepared?: boolean;
        waitStartedAt?: number;
        retryAdmission?: boolean;
        backgroundRestartExecution?: string;
      },
      allowBackgroundWork = false,
      explicitOverride = false,
    ): Promise<boolean> => {
      if (refuseRemoteSession(chatId, ...slotIdentities(getStore().sessions[chatId]))) return false;
      if (!sendQueueRef.current.claim(chatId, entry.bubbleId)) return false;
      const generation = cancelGeneration(cancelGenerationsRef.current, chatId);
      const local = !entry.cloud && !isCloudWorkspace(getStore().sessions[chatId]?.cwd);
      const stopped = () => cancelledSince(cancelGenerationsRef.current, chatId, generation);
      const ownsEntry = () =>
        sendQueueRef.current.get(chatId)?.includes(entry) === true;
      markQueuedDelivery(chatId, entry.bubbleId, "sending");
      try {
        if (!entry.cloud && hasPromptAttachmentReferences({ bubbleAttachments: entry.args[4] })) {
          if (!(await refreshQueuedAttachments(chatId, entry))) return false;
        }
        // Cloud readiness and file refresh finish before claiming the row, so
        // it stays editable/removable throughout the expected wait.
        const send = sendPromptRef.current;
        const slot = getStore().sessions[chatId];
        const status = slot?.status;
        if (
          !ownsEntry() ||
          !send ||
          stopped() ||
          !sendQueueRef.current.canDispatch(chatId, entry.bubbleId) ||
          queueHeldRef.current.waits(chatId, entry.bubbleId) ||
          sendingChatsRef.current.has(chatId) ||
          !status ||
          status === "warming" ||
          status === "streaming" ||
          sessionOptionsBlockSend(slot) ||
          !allowBackgroundWork && backgroundBlocksPrompt(slot)
        )
          return false;
        const remaining = sendQueueRef.current
          .get(chatId)!
          .filter((item) => item !== entry);
        if (remaining.length) sendQueueRef.current.set(chatId, remaining);
        else sendQueueRef.current.delete(chatId);
        sendQueueRef.current.release(chatId, entry.bubbleId);
        const localBackgroundOverride = explicitOverride && !entry.cloud && bridge?.executionIdentity?.kind === "local" &&
            !isCloudWorkspace(slot.cwd) && (hasBackgroundAgentWork(slot, { forLocalRestart: true }) ||
              !!entry.backgroundRestartExecution &&
              entry.backgroundRestartExecution === (slot.executionId ?? slot.sessionId));
        flushBubbleRef.current.set(chatId, { bubbleId: entry.bubbleId, localBackgroundOverride });
        if (entry.cloud) cloudFlushRef.current.set(chatId, entry);
        void send(...entry.args);
        return true;
      } catch (error) {
        if (ownsEntry() && !(local && stopped())) {
          if (entry.cloud) {
            entry.prepared = false;
            beginCloudSendWaitRef.current?.(chatId);
          } else {
            pauseQueue(chatId, "send-failed");
            // The message stays queued, so Retry is its Send now.
            sayNotSent(chatId, notes.queuedNotSent(error, solves(chatId, "send-now", () => steerQueuedRef.current?.(chatId, entry.bubbleId, true))), () => toast.error("Queued message wasn't sent", backgroundChatToast(chatId, {
              description: error instanceof Error ? error.message : String(error),
              action: { label: "Retry", onClick: () => void steerQueuedRef.current?.(chatId, entry.bubbleId, true) },
            })));
          }
        }
        return false;
      } finally {
        // Release even if Stop removed an admission placeholder during resolution.
        sendQueueRef.current.release(chatId, entry.bubbleId);
        if (ownsEntry()) markQueuedDelivery(chatId, entry.bubbleId, undefined);
        // An explicit Send after Stop may have been waiting on this old claim.
        const slot = getStore().sessions[chatId];
        if (local && stopped() && slot?.status === "ready" && !isCloudWorkspace(slot.cwd)) {
          releaseQueueRef.current(chatId);
        }
      }
    },
    [bridge, getStore, markQueuedDelivery, pauseQueue, refreshQueuedAttachments],
  );

  /** Flush the HEAD of a chat's send queue if (and only if) it may fire now:
   *  not being changed, nothing in flight, session ready. The single drain entry point
   *  — the turn-completion finally, releaseQueue, and a send parked behind an
   *  idle queue all funnel here so FIFO order holds everywhere. */
  const drainNextQueued = useCallback(
    (chatId: string): void => {
      if (!sendQueueRef.current.canDrain(chatId)) return;
      if (sendingChatsRef.current.has(chatId)) return;
      const slot = getStore().sessions[chatId];
      if (sessionOptionsBlockSend(slot) || backgroundBlocksPrompt(slot)) return;
      const q = sendQueueRef.current.get(chatId);
      if (!q || q.length === 0 || queueHeldRef.current.waits(chatId, q[0]!.bubbleId)) return;
      if (q[0]?.awaitingTranscript && slot?.transcriptState !== "resident") return;
      if (q[0]?.backgroundRestartExecution &&
          q[0].backgroundRestartExecution === (slot?.executionId ?? slot?.sessionId)) return;
      if (q[0]?.cloud && !q[0].prepared) {
        if (!getStore().sessions[chatId]?.cloudSendWait) beginCloudSendWaitRef.current?.(chatId);
        return;
      }
      if (getStore().sessions[chatId]?.status !== "ready") return;
      if (q[0]?.steerRequest) {
        void steerQueuedRef.current?.(chatId, q[0].bubbleId);
        return;
      }
      void flushQueuedPrompt(chatId, q[0]!);
    },
    [getStore, flushQueuedPrompt],
  );
  const settleSendQueue = useCallback(
    (chatId: string): void => {
      const queued = sendQueueRef.current.get(chatId);
      if (!queued || queued.length === 0 || !sendQueueRef.current.canDrain(chatId)) return;
      const settled = getStore().sessions[chatId];
      // A send over a cached paint is released by drainAfterTranscript, never
      // paused by a session settle that raced the history read.
      if (queued[0]?.awaitingTranscript && settled?.transcriptState !== "resident") return;
      if (settled?.status === "ready" && backgroundBlocksPrompt(settled)) return;
      // An admitted cloud send waits in the editable FIFO. Readiness failures
      // belong to its bounded editable wait, never the Local admission path.
      if (queued.some(entry => entry.cloud)) {
        if (!settled?.cloudSendWait) beginCloudSendWaitRef.current?.(chatId);
        return;
      }
      const action = queueReleaseAction({
        status: settled?.status ?? "idle",
        // Edits hold their own row during dispatch, not the failed admission ahead of it.
        queueHeld: queueHeldRef.current.has(chatId, "restart"),
        hasBackgroundWork: backgroundBlocksPrompt(settled),
      });
      if (action === "drain") return drainNextQueued(chatId);
      if (action === "hold") return;
      // Only the admission placeholder belongs on the failure card. The
      // remaining entries keep their original payloads and edit ownership.
      const active = settled?.messages.find((message): message is AgentTextMessage =>
        message.kind === "text" && message.queuedPresentation === "active-turn" &&
        queued.some(entry => entry.bubbleId === message.id));
      const entry = active && queued.find(item => item.bubbleId === active.id);
      const failure = settled?.failure;
      const preserve = entry && shouldPreserveAdmissionPromptOnFailure(failure?.kind, active?.queuedPresentation);
      if (preserve) {
        const waiting = queued.filter(item => item !== entry);
        if (waiting.length) sendQueueRef.current.set(chatId, waiting);
        else sendQueueRef.current.delete(chatId);
      }
      if (sendQueueRef.current.get(chatId)?.length) pauseQueue(chatId, "turn-failed");
      if (!settled || !active || !entry) return;

      const prompt: AgentTextMessage = { ...active, queuedPresentation: undefined };
      if (preserve && failure) {
        prompt.queued = false;
        prompt.queuedEditable = undefined;
        prompt.retryText = entry.args[1];
        prompt.recoveryFailure = {
          kind: failure.kind,
          ...(failure.providerCode ? { providerCode: failure.providerCode } : {}),
          message: redactLogSecrets(failure.message).slice(0, 8000),
        };
        if (failure.kind === "auth-required") {
          prompt.authRecovery = { text: entry.args[1] };
          if (settled.agentId) authPromptsRef.current.remember(chatId, settled.agentId, entry.bubbleId, entry.args);
        }
      }
      getStore().patchSession(chatId, {
        messages: settled.messages.map(message => message === active ? prompt : message),
        activeTurnStartedAt: null,
      });
      if (preserve) persistAuthPrompt(chatId, prompt);
      getStore().setPendingLocalTurn(chatId, null);
    },
    [getStore, drainNextQueued, pauseQueue, persistAuthPrompt],
  );
  /** Release sends made over a cached Local paint once the engine window is
   *  resident. A ready session drains normally; any other settled state sends
   *  the head the way a direct send would (admission, rebuild or sign-in). */
  const drainAfterTranscript = useCallback(
    (chatId: string): void => {
      const queued = sendQueueRef.current.get(chatId);
      if (!queued?.some((entry) => entry.awaitingTranscript)) return;
      const slot = getStore().sessions[chatId];
      if (slot?.transcriptState !== "resident" || slot.transcriptPresentation) return;
      for (const entry of queued) delete entry.awaitingTranscript;
      if (slot.status === "ready") {
        drainNextQueued(chatId);
        return;
      }
      if (slot.status === "streaming" || slot.status === "warming" ||
          sendingChatsRef.current.has(chatId) || queueHeldRef.current.waits(chatId, queued[0]!.bubbleId) ||
          !sendQueueRef.current.canDrain(chatId)) return;
      void flushQueuedPrompt(chatId, queued[0]!);
    },
    [drainNextQueued, flushQueuedPrompt, getStore],
  );
  releaseQueueRef.current = settleSendQueue;

  /** Ends the edit of a queued message that was removed, sent or changed somewhere else. The queue says so, not the
   *  transcript, which can be away for a moment. After a restart it is asked once it has been read back. */
  const settleQueuedEdit = useCallback((chatId: string): void => {
    const edit = queuedEdit(chatId);
    if (!edit) return;
    const entry = sendQueueRef.current.get(chatId)?.find(item => item.bubbleId === edit.messageId);
    if (!entry && isLocalQueueChat(chatId) && !localQueueReadRef.current.has(chatId)) return;
    const says = entry && (entry.args[2] ?? entry.args[1]).trim();
    if (says === edit.said.trim() || says === edit.draft.text.trim()) return;
    returnQueuedEdit(chatId);
  }, [isLocalQueueChat]);
  settleQueuedEditRef.current = settleQueuedEdit;

  const ensureSession = useCallback<SessionsActions["ensureSession"]>(
    async (chatId, agentId, options) => {
      // Before the bridge check, credential preparation (provider, MCP and
      // environment-vault env), provider initialization and any optimistic
      // slot write: a remote destination is never Local-eligible.
      const ownedCwd = getStore().sessions[chatId]?.cwd;
      if (refuseRemoteSession(chatId, options?.cwd, ...slotIdentities(getStore().sessions[chatId]), resolveSpawnCwd(chatId, options?.cwd, ownedCwd))) return;
      if (!bridge) return;
      const store = getStore();
      let existing = store.sessions[chatId];

      // Already wired up and healthy — nothing to do unless the caller
      // forces a rebuild. `reconnecting` and `auth-required` count as
      // "not healthy" so user interaction kicks retry.
      if (
        !options?.force &&
        existing &&
        existing.sessionId &&
        existing.agentId === agentId &&
        (existing.status === "ready" || existing.status === "streaming")
      ) {
        return;
      }

      // De-dup concurrent calls. A user clicking Send while initial
      // creation is mid-warming would otherwise kick off a parallel
      // newSession, orphaning the first sessionId. Wait on the existing
      // promise instead. Force still bypasses.
      if (!options?.force) {
        const inflight = ensureInFlightRef.current.get(chatId);
        if (inflight) {
          const activeAdoptOnly =
            loadFlightAdoptOnlyRef.current.get(chatId) === true;
          await inflight;
          existing = getStore().sessions[chatId];
          if (
            sharedAdmissionFlightAction({
              activeAdoptOnly,
              requestedAdoptOnly: false,
              hasLiveSession: Boolean(
                existing?.executionId ?? existing?.sessionId,
              ),
            }) === "reuse"
          ) {
            return;
          }
        }
      }

      // A send behind a lazy probe, or the first send after Stop detached a
      // cancelled resume, must adopt the durable provider conversation before
      // falling back to a fresh session. Cancellation keeps that binding on
      // purpose even though no admission flight remains.
      const providerBinding = existing?.providerBinding;
      const loadIntoChat = loadIntoChatRef.current;
      const bindGeneration = cancelGeneration(
        cancelGenerationsRef.current,
        chatId,
      );
      const bindCancelled = () =>
        cancelledSince(cancelGenerationsRef.current, chatId, bindGeneration);
      const admissionRoute = admissionRouteWithoutFlight({
        force: options?.force === true,
        replaceProviderConversation:
          options?.replaceProviderConversation === true,
        hasProviderBinding: Boolean(providerBinding),
        canLoad: Boolean(loadIntoChat),
      });
      if (admissionRoute !== "create" && providerBinding && loadIntoChat) {
        // A forced config recovery must replace the ephemeral execution before
        // loading its durable provider binding. AGENT_LOAD_SESSION deliberately
        // re-adopts a live execution as-is, so loading without this close would
        // preserve context but silently keep the stale model/effort config.
        if (admissionRoute === "restart") {
          const executionId = existing?.executionId ?? existing?.sessionId;
          if (executionId) {
            getStore().patchSession(chatId, {
              status: "warming",
              error: null,
              failure: null,
            });
            try {
              const closed = await bridge.request<
                AgentSessionClosedMessage | AgentErrorMessage
              >(
                {
                  type: "AGENT_CLOSE_SESSION",
                  agentId,
                  chatId,
                  executionId,
                  sessionId: executionId,
                },
                { timeoutMs: 30_000 },
              );
              if (bindCancelled()) return;
              if (closed.type === "AGENT_ERROR") {
                const failure = failureFromAgentError(closed, "loadSession");
                getStore().patchSession(chatId, {
                  status: statusForFailure(failure),
                  error: failure.message,
                  failure,
                });
                settleSendQueue(chatId);
                return;
              }
            } catch (error) {
              if (bindCancelled()) return;
              const failure = classifyRpcError({
                agentId,
                stage: "loadSession",
                error,
              });
              if (shouldCancelStalledSessionAdmission(failure.kind)) {
                cancelStalledAdmission(agentId, chatId);
              }
              getStore().patchSession(chatId, {
                status: statusForFailure(failure),
                error: failure.message,
                failure,
              });
              settleSendQueue(chatId);
              return;
            }

            // A replacement lifecycle won the slot while close was pending.
            // Never resume the old provider binding over its new route.
            const current = getStore().sessions[chatId];
            if (
              !current ||
              current.agentId !== agentId ||
              (current.executionId !== executionId &&
                current.sessionId !== executionId)
            ) {
              return;
            }
          }
        }
        const adopted = await loadIntoChat(chatId, agentId, providerBinding, {
          agentName: options?.agentName ?? existing?.agentName ?? agentId,
          cwd: options?.cwd ?? existing?.cwd ?? undefined,
          env: options?.env,
          ...executionActorForRecovery(existing, options),
        });
        if (adopted) return;
        existing = getStore().sessions[chatId];
      }

      // Resolve cwd once so the slot and the bridge call agree; resolveSpawnCwd also
      // recovers the chat's own folder for recovery paths that omit it.
      const resolvedCwd = resolveSpawnCwd(chatId, options?.cwd, existing?.cwd);
      const executionActor = executionActorForRecovery(existing, options);

      let bindWasSuperseded = false;
      const work = (async () => {
        getStore().setSession(chatId, {
          ...BLANK,
          agentId,
          agentName: options?.agentName ?? agentId,
          agentRole: executionActor.agentRole ?? "code",
          designDocumentId: executionActor.designDocumentId ?? null,
          cwd: resolvedCwd,
          status: "warming",
          transcriptState: existing?.transcriptState ?? BLANK.transcriptState,
          transcriptPresentation: existing?.transcriptPresentation ?? null,
          transcriptDirty: existing?.transcriptDirty ?? false,
          hasTranscript: existing?.hasTranscript ?? false,
          messages: existing?.messages ?? [],
          ...(!isCloudWorkspace(resolvedCwd) && sendQueueRef.current.pauseState(chatId)),
          ...(existing?.cloudSendWait ? { cloudSendWait: existing.cloudSendWait } : {}),
          // Keep the context-gauge reading across a same-agent rebuild; the next settled
          // turn overwrites it. Another agent's numbers never carry.
          usage: existing?.agentId === agentId ? existing.usage : BLANK.usage,
        });

        // Race the bridge request against an outer timer: ws-client's reconnect grace
        // (about 7 s) would otherwise mask the cap passed down.
        let lastFailure: AgentFailure | null = null;
        const attemptOnce = async (): Promise<
          AgentSessionCreatedMessage | AgentErrorMessage | null
        > => {
          const cloud = isCloudWorkspace(resolvedCwd);
          const cliBinaryOverride = cloud ? undefined : getProviderBinaryOverride(agentId);
          const spawnWorkspaceId = await resolveSpawnWorkspaceId(
            bridge,
            resolvedCwd,
          );
          if (bindCancelled()) return null;

          // Merge env from Settings → Providers (auth method +
          // gateway URL) with any explicit env the caller supplied.
          // Explicit env (e.g. from the AuthModal first-time flow)
          // wins on conflict.
          const presetEnv = cloud ? {} : await deriveProviderEnv(agentId);
          // MCP secret env vars (Keychain, user + this cwd's repo scope)
          // couriered into the agent's process env so stdio MCP servers
          // inherit them — never written into MCP config.
          const mcpSecretEnv = cloud ? {} : await deriveMcpSecretEnv(bridge, resolvedCwd);
          // Environment vault (user scope + this cwd's repo scope) — ALL
          // UI-managed env vars, Keychain-only. Under provider/session env.
          const envVaultEnv = cloud ? {} : await deriveEnvVaultEnv(bridge, resolvedCwd);
          const mergedEnv =
            options?.env ||
            Object.keys(presetEnv).length > 0 ||
            Object.keys(mcpSecretEnv).length > 0 ||
            Object.keys(envVaultEnv).length > 0
              ? {
                  ...mcpSecretEnv,
                  ...envVaultEnv,
                  ...presetEnv,
                  ...(options?.env ?? {}),
                }
              : undefined;
          if (bindCancelled()) return null;

          if (!cloud && !cliBinaryOverride && (agentId === "opencode" || agentId === "antigravity")) {
            await prepareAgentRuntime(bridge, chatId, agentId, spawnWorkspaceId, bindCancelled);
            if (bindCancelled()) return null;
          }
          let timeout: number | undefined;
          const timer = new Promise<never>((_, reject) => {
            timeout = window.setTimeout(
              () =>
                reject(
                  new Error(
                    `Request timeout: AGENT_NEW_SESSION (${AGENT_NEW_SESSION_TIMEOUT_MS}ms cap)`,
                  ),
                ),
              AGENT_NEW_SESSION_TIMEOUT_MS,
            );
          });
          const request = bridge.request<
            AgentSessionCreatedMessage | AgentErrorMessage
          >(
            {
              type: "AGENT_NEW_SESSION",
              agentId,
              ...executionActor,
              chatId,
              cwd: resolvedCwd ?? undefined,
              workspaceId: spawnWorkspaceId ?? undefined,
              env: mergedEnv,
              cliBinary: cliBinaryOverride,
            },
            AGENT_NEW_SESSION_TIMEOUT_MS,
          );
          try {
            return await Promise.race([request, timer]);
          } finally {
            if (timeout !== undefined) window.clearTimeout(timeout);
          }
        };

        for (let attempt = 1; attempt <= ENSURE_SESSION_ATTEMPTS; attempt++) {
          // Backoff between attempts. Index 0 is the first try (no
          // wait); indices 1-2 are the retry waits.
          const backoff = ENSURE_SESSION_BACKOFF_MS[attempt - 1] ?? 2_000;
          if (backoff > 0) {
            await new Promise((r) => setTimeout(r, backoff));
          }
          if (bindCancelled()) return;
          try {
            const resp = await attemptOnce();
            if (!resp) return;
            if (bindCancelled()) {
              if (resp.type === "AGENT_SESSION_CREATED") {
                closeLateExecution(
                  agentId,
                  resp.session.executionId ?? resp.session.sessionId,
                );
              }
              return;
            }
            if (resp.type === "AGENT_ERROR") {
              lastFailure = failureFromAgentError(resp, "newSession");
              console.warn(
                `[Zeros ensureSession] attempt ${attempt}/${ENSURE_SESSION_ATTEMPTS} for ${agentId}: AGENT_ERROR kind=${lastFailure.kind} message=${lastFailure.message}`,
              );
              if (bindFailureWasSuperseded(lastFailure)) {
                bindWasSuperseded = true;
                return;
              }
              if (!shouldRetrySessionAdmission(lastFailure.kind)) break;
              continue;
            }
            const executionId =
              resp.session.executionId ?? resp.session.sessionId;
            const providerBinding =
              resp.session.providerBinding ??
              (resp.session.executionId
                ? null
                : legacyProviderBinding(agentId, resp.session.sessionId));
            const prebindGoal = takePrebindGoalSnapshot(
              prebindGoalSnapshotsRef.current,
              chatId,
              executionId,
            );
            getStore().patchSession(chatId, {
              // Keep the session non-sendable until its persisted permission
              // mode has been applied. Publishing ready first allowed an
              // immediate Enter/auto-send to race AGENT_SET_MODE and run with
              // the adapter default instead of the user's selection.
              status: "warming",
              executionId,
              sessionId: executionId,
              providerBinding,
              providerMetadata: resp.session.providerMetadata ?? null,
              boundary: resp.session.boundary ?? null,
              boundaryPorts: resp.session.boundaryPorts ?? null,
              session: resp.session,
              needsConversationReplay: !!existing?.messages.length,
              initialize: resp.initialize,
              ...(!isCloudWorkspace(resolvedCwd) && resp.session.configOptions
                ? prebindConfigRef.current.bind(chatId, executionId, agentId, resp.session) : {}),
              followUpPolicy: isCloudWorkspace(resolvedCwd) ? undefined : resp.session.followUpPolicy,
              availableModes: resp.session.modes?.availableModes ?? [],
              currentModeId: resp.session.modes?.currentModeId ?? null,
              // usage deliberately NOT reset here: the warming setSession
              // above already blanked or carried it (same-agent rebuild
              // keeps the gauge reading; the next settled turn refreshes it).
              error: null,
              failure: null,
              // Settings-drift guard: record the chat env this session was
              // ACTUALLY created with, so sendPrompt can detect a stale
              // session (model/effort changed while warming) and respawn.
              appliedChatEnvKey: chatEnvDriftKey(options?.env),
              ...loadedBackgroundTaskState(prebindBackgroundTasksRef.current.take(chatId, executionId)),
              ...(prebindGoal !== undefined ? { goal: prebindGoal } : {}),
            });
            clearPrebindGoalSnapshotsForChat(
              prebindGoalSnapshotsRef.current,
              chatId,
            );
            prebindBackgroundTasksRef.current.clearChat(chatId);
            prebindDirtySessionsRef.current.delete(chatId);
            getStore().setWarmAgent(agentId, true);
            // Honour a permission posture picked in the empty composer
            // (before modes existed) now that the session's modes are known.
            if (bridge) {
              await reconcilePermissionModeAtBind(bridge, getStore, {
                chatId,
                agentId,
                sessionId: executionId,
                availableModes: resp.session.modes?.availableModes ?? [],
                currentModeId: resp.session.modes?.currentModeId ?? null,
                bindCancelled,
              });
            }
            const bound = getStore().sessions[chatId];
            const modelOption = !existing?.hasTranscript && bound?.configOptions && sessionComposerOptions(bound.configOptions).modelOption;
            const desiredModel = modelOption && useWorkspaceStore.getState().chats.find(chat => chat.id === chatId)?.model;
            if (bound && modelOption && desiredModel && desiredModel !== modelOption.currentValue && !bindCancelled() &&
                (bound.executionId ?? bound.sessionId) === executionId) {
              try {
                await changeSessionConfigOption(bridge, getStore, chatId, modelOption.id, desiredModel, true);
              } catch {
                if (!bindCancelled() && (getStore().sessions[chatId]?.executionId ?? getStore().sessions[chatId]?.sessionId) === executionId) {
                  getStore().patchSession(chatId, { rejectedConfigOption: modelOption.id });
                }
              }
            }
            const cancelled = bindCancelled();
            const boundSlot = getStore().sessions[chatId];
            if (
              !bindStillOwnsSessionSlot({
                cancelled,
                expectedExecutionId: executionId,
                slotExecutionId: boundSlot?.executionId,
                slotSessionId: boundSlot?.sessionId,
              })
            ) {
              // A cancelled bind may have created an execution the engine does
              // not know the renderer abandoned, so dispose it. Exact-route
              // replacement/revocation is already owned by the engine and must
              // not be overwritten by this stale continuation.
              if (cancelled) closeLateExecution(agentId, executionId);
              return;
            }
            getStore().patchSession(chatId, { status: "ready" });
            trackAgentSessionStarted(agentId, chatId);
            // A queue parked while the chat was down drains now that it is ready again.
            // drainNextQueued is self-gated (ready, idle, not held), so this cannot
            // spawn-storm.
            drainNextQueued(chatId);
            return;
          } catch (err) {
            if (bindCancelled()) return;
            lastFailure = classifyRpcError({
              agentId,
              stage: "newSession",
              error: err,
            });
            if (shouldCancelStalledSessionAdmission(lastFailure.kind)) {
              cancelStalledAdmission(agentId, chatId);
            }
            console.warn(
              `[Zeros ensureSession] attempt ${attempt}/${ENSURE_SESSION_ATTEMPTS} for ${agentId} threw: kind=${lastFailure.kind} msg=${lastFailure.message}`,
            );
            if (bindFailureWasSuperseded(lastFailure)) {
              bindWasSuperseded = true;
              return;
            }
            if (!shouldRetrySessionAdmission(lastFailure.kind)) break;
          }
        }

        // Both attempts exhausted (or fast-failed). Route by
        // classification: recoverable → reconnecting (muted),
        // auth-required → Sign-in chip, else → failed (red).
        const failure =
          lastFailure ??
          classifyRpcError({
            agentId,
            stage: "newSession",
            error: new Error("No response"),
          });
        getStore().patchSession(chatId, {
          status: statusForFailure(failure),
          error: failure.message,
          failure,
        });
        // A send that arrived during this warm parked in the queue
        // (shouldQueuePrompt treats `warming` as busy) and nothing else will
        // ever come back for it: drainNextQueued only fires on `ready`, so
        // without this the composer freezes behind an un-drainable queue.
        settleSendQueue(chatId);
      })();

      ensureInFlightRef.current.set(chatId, work);
      try {
        await work;
        // A newer exact-chat bind owns the result. Do not publish an error or
        // retry against it. When the superseding work belongs to another
        // client (there is no replacement local flight), leave this slot in a
        // calm recoverable state so the next send can re-adopt the winner.
        if (
          bindWasSuperseded &&
          Object.is(ensureInFlightRef.current.get(chatId), work)
        ) {
          getStore().patchSession(chatId, {
            status: "reconnecting",
            error: null,
            failure: null,
          });
        }
      } finally {
        // Identity-checked, like loadIntoChat's: a loadSession that installed
        // its own deferred here while this ensure was running owns the entry
        // now, and clearing it would close the dedupe window early — letting a
        // concurrent ensureSession mint a second session mid-adoption.
        if (Object.is(ensureInFlightRef.current.get(chatId), work)) {
          ensureInFlightRef.current.delete(chatId);
        }
        evictUnretainedTranscripts();
      }
    },
    [
      bridge,
      getStore,
      drainNextQueued,
      settleSendQueue,
      closeLateExecution,
      cancelStalledAdmission,
      evictUnretainedTranscripts,
    ],
  );

  useEffect(() => {
    ensureSessionRef.current = ensureSession;
  }, [ensureSession]);

  const refreshModelCatalog = useCallback((chatId: string) => {
    const slot = getStore().sessions[chatId];
    if (!bridge || !slot?.agentId) return;
    // A background refresh: a remote session is skipped without a toast.
    if (isRemoteSession(chatId, ...slotIdentities(slot))) return;
    const agentId = slot.agentId;
    void refreshAgentModelCatalog({
      current: () => {
        const current = getStore().sessions[chatId];
        if (getActiveBridge() !== bridge || !current || current.agentId !== agentId) return null;
        if (isRemoteSession(chatId, ...slotIdentities(current))) return null;
        return { bridge, key: JSON.stringify([chatId, current.cwd, current.agentId,
          current.executionId, current.sessionId, current.appliedChatEnvKey, cloudCatalogGeneration()]),
          initialize: current.initialize };
      },
      request: async () => {
        const response = await bridge.request<AgentAgentInitializedMessage | AgentErrorMessage>({
          type: "AGENT_INIT_AGENT", agentId, ...(isCloudWorkspace(slot.cwd) ? { chatId } : {}),
        }, 10_000);
        return response.type === "AGENT_AGENT_INITIALIZED" ? response.initialize : null;
      },
      publish: initialize => getStore().patchSession(chatId, { initialize }),
    });
  }, [bridge, getStore]);

  const sendPrompt = useCallback<SessionsActions["sendPrompt"]>(
    async (
      chatId,
      text,
      displayText,
      attachments,
      bubbleAttachments,
      segments,
      autoAction,
      onAccepted,
      cloudQueue,
      wakeIntent,
      preferredFollowUp = "queue",
      onCommitted,
      admitEdit,
      localResumeId,
    ) => {
      // First, before queue admission, the optimistic bubble, credential
      // preparation or any bridge dispatch. Throwing keeps the composer draft.
      if (refuseRemoteSession(chatId, ...slotIdentities(getStore().sessions[chatId]))) throw remoteUnavailableError();
      askForNotifications();
      const dispatch = takeQueuedPromptDispatch(flushBubbleRef.current, chatId);
      const flushBubbleId = dispatch?.bubbleId;
      const localBackgroundOverride = dispatch?.localBackgroundOverride === true;
      const original = getStore().sessions[chatId];
      if (sessionOptionsBlockSend(original)) throw new Error("Confirm the session options before sending.");
      const followUpBehavior = providerFollowUpPolicy(original) ?? preferredFollowUp;
      const steerSubmission = (messageId: string) => {
        const generation = cancelGeneration(cancelGenerationsRef.current, chatId);
        void steerQueuedRef.current?.(chatId, messageId).then(delivered => {
          if (delivered === false && !cancelledSince(cancelGenerationsRef.current, chatId, generation) &&
              sendQueueRef.current.get(chatId)?.some(entry => entry.bubbleId === messageId)) {
            sayInChat(chatId, notes.notSentNow(), () => toast.error("Couldn't send now", { description: "The message stays queued. Choose Send now to retry delivery." }));
          }
        });
      };
      const chat = useWorkspaceStore.getState().chats.find(candidate => candidate.id === chatId);
      const cloudTarget = parseCloudWorkspaceKey(chat?.folder ?? original?.cwd);
      if (cloudTarget && !hasCloudWorkspaceAccountAccess(cloudTarget.organizationId))
        throw new Error("Cloud workspace run access is required to send a message");
      const cloudSend = cloudComputerV2 && cloudTarget !== null;
      // A Local follow names the resumed turn before it starts, including when it passes through the queue.
      const resumeId = cloudTarget ? undefined : localResumeId ?? (flushBubbleId && isResumedMessageId(flushBubbleId) ? flushBubbleId : undefined);
      if (admitEdit) {
        if (!bridge || !original?.agentId || cloudSend && !cloudPrompts.available(chatId)) throw new Error("Edited message wasn't sent");
        await prepareForSend(chatId, wakeIntent);
      }
      // Behind a message that is being changed it waits here, or it would overtake it.
      const behindEdit = sendQueueRef.current.get(chatId)?.some(entry => queueHeldRef.current.waits(chatId, entry.bubbleId));
      if (cloudSend && cloudPrompts.available(chatId) && !dispatch && (admitEdit || !behindEdit)) {
        const generation = cancelGeneration(cancelGenerationsRef.current, chatId);
        await migrateCloudSends(chatId);
        if (cancelledSince(cancelGenerationsRef.current, chatId, generation)) throw new Error("Stopped before sending. Your draft has been kept.");
        // Replacing a sent message must never become a queued follow-up. Other sends wait behind a queued edit.
        if (admitEdit || !sendQueueRef.current.get(chatId)?.length) {
          const replacementId = admitEdit ? await admitEdit() : undefined;
          await cloudPrompts.send(chatId, { text, displayText, attachments, bubbleAttachments, segments, cloudQueue }, {
            ...(replacementId && { id: replacementId }), autoAction, mode: !replacementId && followUpBehavior === "steer" ? "steer" : "prompt", accepted: onAccepted, committed: onCommitted,
          });
          return;
        }
      }
      const flushedCloud = cloudSend && dispatch ? cloudFlushRef.current.get(chatId) : undefined;
      const cloudAccount = isCloudWorkspace(chat?.folder ?? original?.cwd) ? cloudCatalogGeneration() : undefined;
      if (flushedCloud) cloudFlushRef.current.delete(chatId);
      // Accept before wake/session initialization. Readiness owns no payload;
      // the existing FIFO supplies editing, removal and exactly-once promotion.
      if (cloudSend && !dispatch) {
        const current = getStore().sessions[chatId];
        const slot = current ?? { ...BLANK, agentId: chat?.agentId ?? null, cwd: chat?.folder ?? null };
        if (!current) getStore().setSession(chatId, slot);
        const bubbleId = `queued-${crypto.randomUUID()}`;
        const queuedMsg: AgentTextMessage = {
          id: bubbleId, kind: "text", role: "user", text: displayText ?? text,
          createdAt: Date.now(), queued: true,
          queuedEditable: !autoAction && !/^\s*<(?:from_previous_chat|context_handoff)/.test(text),
          ...(bubbleAttachments?.length ? { attachments: bubbleAttachments } : {}),
          ...(segments?.length ? { segments } : {}), ...(autoAction ? { autoAction } : {}),
        };
        const q = sendQueueRef.current.get(chatId) ?? [];
        if (sendQueueRef.current.isPaused(chatId)) for (const entry of q) if (entry.cloud) { entry.waitStartedAt = undefined; entry.waitDisplayStartedAt = undefined; entry.waitBudget = undefined; entry.waitStopVersion = undefined; entry.wakeIntent = undefined; entry.failureLogId = undefined; }
        q.push({ cloud: true, bubbleId, queueEntryId: bubbleId, cloudQueue, wakeIntent, args: [chatId, text, displayText, attachments, bubbleAttachments, segments, autoAction] });
        sendQueueRef.current.set(chatId, q);
        getStore().patchSession(chatId, { messages: capUserAppend(slot.messages, queuedMsg, slot.historyExpanded),
          transcriptState: slot.transcriptState, transcriptPresentation: slot.transcriptPresentation, transcriptDirty: slot.transcriptDirty });
        resumeQueue(chatId);
        onAccepted?.();
        if (followUpBehavior === "steer" && (slot.status === "streaming" || hasBackgroundAgentWork(slot))) {
          steerSubmission(bubbleId);
        } else if (slot.status !== "streaming" && !backgroundBlocksPrompt(slot) && !sendingChatsRef.current.has(chatId)) {
          beginCloudSendWaitRef.current?.(chatId);
        }
        return;
      }
      if (!bridge) return;
      const replacementId = admitEdit ? await admitEdit() : undefined;
      // Admission broadcasts the cut before returning. Undo during the resulting
      // reload advances this generation before there is a queue entry to remove.
      const editGeneration = replacementId ? cancelGeneration(cancelGenerationsRef.current, chatId) : undefined;
      const preparation = cloudSend && dispatch ? null : prepareForSend(chatId, wakeIntent);
      if (preparation) await preparation;
      if (editGeneration !== undefined && cancelledSince(cancelGenerationsRef.current, chatId, editGeneration)) {
        onAccepted?.(); // The replacement was saved, then deliberately cancelled.
        return;
      }
      // A reset notification can already have hydrated the accepted bubble.
      const append = replacementId
        ? (rows: AgentMessage[], message: AgentTextMessage, expanded?: boolean) => promoteToEnd(rows, replacementId, message, expanded)
        : capUserAppend;
      const entrySlot = getStore().sessions[chatId];
      const registryAgent = getAgentsSnapshot()?.find(
        (agent) => agent.id === entrySlot?.agentId,
      );
      if (
        entrySlot?.agentId &&
        !isCloudWorkspace(entrySlot.cwd) &&
        entrySlot.status !== "auth-required" &&
        pendingAuthenticationPrompts(entrySlot.messages, flushBubbleId)
          .length === 0 &&
        registryAgent?.installed &&
        !isRunnableAgent(registryAgent) &&
        !sendingChatsRef.current.has(chatId) &&
        entrySlot.status !== "streaming"
      ) {
        const message: AgentTextMessage = {
          id: flushBubbleId ?? replacementId ?? resumeId ?? `user-${crypto.randomUUID()}`,
          kind: "text",
          role: "user",
          text: displayText ?? text,
          createdAt: Date.now(),
          authRecovery: { text },
          ...(bubbleAttachments?.length
            ? { attachments: bubbleAttachments }
            : {}),
          ...(segments?.length ? { segments } : {}),
          ...(autoAction ? { autoAction } : {}),
        };
        authPromptsRef.current.remember(chatId, entrySlot.agentId, message.id, [
          chatId,
          text,
          displayText,
          attachments,
          bubbleAttachments,
          segments,
          autoAction,
        ]);
        getStore().patchSession(chatId, {
          status: "auth-required",
          failure: {
            kind: "auth-required",
            stage: "prompt",
            agentId: entrySlot.agentId,
            message: `Connect ${registryAgent.name} in Settings to continue.`,
          },
          error: null,
          activeTurnStartedAt: null,
          messages: flushBubbleId
            ? promoteToEnd(
                entrySlot.messages,
                flushBubbleId,
                message,
                entrySlot.historyExpanded,
              )
            : append(
                entrySlot.messages,
                message,
                entrySlot.historyExpanded,
              ),
        });
        persistAuthPrompt(chatId, message);
        pauseFailedQueueRef.current(chatId);
        getStore().setPendingLocalTurn(chatId, null);
        onAccepted?.();
        return;
      }
      // Only an explicit send releases a Stop pause. Automatic FIFO flushes
      // and editing callbacks cannot restart stopped work.
      const resumingQueue = !replacementId && !flushBubbleId && resumeQueue(chatId);
      const entryStatus = getStore().sessions[chatId]?.status ?? "idle";
      // A cold Local chat paints its cached window before the engine answers.
      // A send made over it shows now as the active turn and waits for the
      // engine window (drainAfterTranscript), so it never reaches the engine
      // ahead of the history it follows.
      const awaitingTranscript = !flushBubbleId && !cloudSend &&
        acceptsProvisionalLocalSend(chatId, getStore().sessions[chatId]);
      const resumingLocal = resumingQueue && !cloudSend;
      const queueFacts = {
        // A stopped attachment refresh may still own the dispatch claim.
        hasLocalSend: sendingChatsRef.current.has(chatId) || (resumingLocal && sendQueueRef.current.isSending(chatId)),
        hasQueuedSends: !replacementId && !resumingQueue && (sendQueueRef.current.get(chatId)?.length ?? 0) > 0,
        // An edit holds its own row, behind the send that resumes the queue.
        queueHeld: queueHeldRef.current.has(chatId, resumingLocal ? "restart" : undefined),
        flushing: !!flushBubbleId,
      };
      // A turn is in flight or earlier sends are still queued: queue this send in
      // order instead of dropping it. The engine only ever sees one turn; queued
      // sends render in the composer's queue card.
      if (
        awaitingTranscript ||
        shouldQueuePrompt({
          status: entryStatus,
          hasBackgroundWork: backgroundBlocksPrompt(getStore().sessions[chatId]),
          ...queueFacts,
        })
      ) {
        const bubbleId = replacementId ?? resumeId ?? `queued-${Date.now()}-${Math.random()
          .toString(36)
          .slice(2, 8)}`;
        const presentation = replacementId ? "active-turn" : cloudSend ? "follow-up" : queuedPromptPresentation({
          reason: entryStatus === "warming" || awaitingTranscript && entryStatus !== "streaming" ? "admission" : "busy-turn",
          ...queueFacts,
        });
        const queuedMsg: AgentTextMessage = {
          id: bubbleId,
          kind: "text",
          role: "user",
          text: displayText ?? text,
          createdAt: Date.now(),
          queued: true,
          ...(presentation === "active-turn"
            ? { queuedPresentation: "active-turn" as const }
            : {}),
          // The edit flow rebuilds the wire text through the normal pipeline, so
          // mentions re-expand. A send carrying an invisible import preamble
          // (<from_previous_chat>) stays uneditable, or editing would drop it.
          queuedEditable:
            !autoAction && !/^\s*<(?:from_previous_chat|context_handoff)/.test(text),
          ...(bubbleAttachments && bubbleAttachments.length > 0
            ? { attachments: bubbleAttachments }
            : {}),
          ...(segments && segments.length > 0 ? { segments } : {}),
          ...(autoAction ? { autoAction } : {}),
        };
        const slot = getStore().sessions[chatId];
        if (slot) {
          getStore().patchSession(chatId, {
            messages: append(
              slot.messages,
              queuedMsg,
              slot.historyExpanded,
            ),
            ...(presentation === "active-turn"
              ? { activeTurnStartedAt: queuedMsg.createdAt }
              : {}),
          });
          if (presentation === "active-turn") {
            getStore().setPendingLocalTurn(chatId, queuedMsg.id);
          }
        }
        const q = sendQueueRef.current.get(chatId) ?? [];
        q[replacementId || resumingQueue ? "unshift" : "push"]({
          args: [
            chatId,
            text,
            displayText,
            attachments,
            bubbleAttachments,
            segments,
            autoAction,
          ],
          bubbleId,
          ...(replacementId && { sendWhilePaused: true }),
          ...(awaitingTranscript ? { awaitingTranscript: true } : {}),
        });
        sendQueueRef.current.set(chatId, q);
        onAccepted?.();
        // The queue may be parked in an IDLE chat (nothing in flight to
        // trigger the turn-completion drain) — kick it so this send isn't
        // stranded. No-op while held/in-flight/non-ready.
        if (!replacementId && followUpBehavior === "steer" && (slot?.status === "streaming" || hasBackgroundAgentWork(slot))) {
          steerSubmission(bubbleId);
        } else drainNextQueued(chatId);
        return;
      }
      // A send that needs admission (no session yet, or env drift from the pills)
      // parks like a send into a warming chat: the active turn shows now, the
      // session builds in the background, and ensureSession's ready-drain
      // dispatches it.
      {
        const slot = getStore().sessions[chatId];
        const expectedEnv = slot?.agentId
          ? chatComposerEnv(chatId, slot.initialize)
          : undefined;
        const park = slot?.agentId
          ? sendAdmissionPark({
              hasAgent: true,
              hasSession: !!slot.sessionId,
              status: slot.status,
              appliedChatEnvKey: slot.appliedChatEnvKey,
              expectedEnvKey: expectedEnv
                ? chatEnvDriftKey(expectedEnv)
                : undefined,
            })
          : null;
        if (slot?.agentId && park && ensureSessionRef.current) {
          const bubbleId =
            flushBubbleId ?? replacementId ?? resumeId ??
            `queued-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
          if (!flushBubbleId) {
            const presentation = replacementId ? "active-turn" : cloudSend ? "follow-up" : queuedPromptPresentation({
              reason: "admission",
              ...queueFacts,
            });
            // Same shape as the queue branch above; a flush already has its
            // placeholder in the transcript store, so it is reused untouched.
            const queuedMsg: AgentTextMessage = {
              id: bubbleId,
              kind: "text",
              role: "user",
              text: displayText ?? text,
              createdAt: Date.now(),
              queued: true,
              ...(presentation === "active-turn"
                ? { queuedPresentation: "active-turn" as const }
                : {}),
              queuedEditable:
                !autoAction &&
                !/^\s*<(?:from_previous_chat|context_handoff)/.test(text),
              ...(bubbleAttachments && bubbleAttachments.length > 0
                ? { attachments: bubbleAttachments }
                : {}),
              ...(segments && segments.length > 0 ? { segments } : {}),
              ...(autoAction ? { autoAction } : {}),
            };
            getStore().patchSession(chatId, {
              messages: append(
                slot.messages,
                queuedMsg,
                slot.historyExpanded,
              ),
              ...(presentation === "active-turn"
                ? { activeTurnStartedAt: queuedMsg.createdAt }
                : {}),
            });
            if (presentation === "active-turn") {
              getStore().setPendingLocalTurn(chatId, queuedMsg.id);
            }
          }
          const q = sendQueueRef.current.get(chatId) ?? [];
          const entry: {
            args: Parameters<SessionsActions["sendPrompt"]>;
            bubbleId: string;
            cloud?: boolean;
          } = {
            args: [
              chatId,
              text,
              displayText,
              attachments,
              bubbleAttachments,
              segments,
              autoAction,
            ],
            bubbleId,
            ...(replacementId && { sendWhilePaused: true }),
            ...(cloudSend ? { cloud: true } : {}),
          };
          // Re-admission must keep an explicit send ahead of the queue it resumed.
          if (flushBubbleId || replacementId || resumingQueue) q.unshift(entry);
          else q.push(entry);
          sendQueueRef.current.set(chatId, q);
          onAccepted?.();
          if (cloudSend) { beginCloudSendWaitRef.current?.(chatId); return; }
          // Publishes `warming` synchronously (so later sends queue behind),
          // drains on ready and pauses follow-ups on failure. De-duped against an admission the
          // mount spawn already has in flight; `force` only for a genuine
          // drift respawn (which resumes the provider thread, exactly like the
          // in-turn reconcile it replaces on this path).
          void ensureSessionRef
            .current(chatId, slot.agentId, {
              cwd: slot.cwd ?? undefined,
              env: expectedEnv,
              ...executionActorForRecovery(slot),
              ...(park === "drift-respawn" || slot.status === "auth-required"
                ? { force: true }
                : {}),
            })
            .catch(() => {});
          return;
        }
      }
      const sendOwner = Symbol();
      sendingChatsRef.current.set(chatId, sendOwner);
      let sentUserMessageId: string | null = null;
      let promptDiagnostics: {
        promptId: string;
        agentId: string;
        startedAt: number;
      } | null = null;
      let promptRetryCount = 0;
      // Set when the engine refused this send because another turn already
      // runs and the message went back to the queue (queueBehindRunningTurn).
      let requeuedBehindTurn = false;
      let recoveredLocalExecution: string | null = null;
      let cloudSendOwner: { cwd: string | null; agentId: string | null; sessionId: string | null } | null = null;
      let cloudTerminalFailure: AgentFailure | null = null;
      const ownsCloudSend = () => !cloudSendOwner || (
        cloudAccount === cloudCatalogGeneration() &&
        getStore().sessions[chatId]?.cwd === cloudSendOwner.cwd &&
        getStore().sessions[chatId]?.agentId === cloudSendOwner.agentId &&
        getStore().sessions[chatId]?.sessionId === cloudSendOwner.sessionId
      );
      let promptOwner: { cwd: string | null; agentId: string | null } | null = null;
      let requestExecutionId: string | null = null;
      const ownsPromptConversation = () => {
        const slot = getStore().sessions[chatId];
        return ownsCloudSend() && (!promptOwner || !!slot && slot.cwd === promptOwner.cwd && slot.agentId === promptOwner.agentId);
      };
      const ownsPromptIdentity = () => {
        const slot = getStore().sessions[chatId];
        return ownsPromptConversation() && (!sentUserMessageId || !!slot &&
          (!slot.foregroundTurnId || slot.foregroundTurnId === sentUserMessageId));
      };
      const ownsPromptTurn = () => ownsPromptIdentity() && (!requestExecutionId ||
        (getStore().sessions[chatId]?.executionId ?? getStore().sessions[chatId]?.sessionId) === requestExecutionId);
      let promptInterruptedAfterOutput:
        | (Pick<AgentFailure, "kind" | "stage"> &
            Partial<Pick<AgentFailure, "message">>)
        | null = null;
      let promptResult: {
        stopReason?: string;
        effectiveModel?: string | null;
        inputTokens?: number;
        outputTokens?: number;
        cacheReadTokens?: number;
        cacheWriteTokens?: number;
        reasoningTokens?: number;
        costUsd?: number;
      } | null = null;
      // Captured once: preparation can await a rebuild, a drift respawn or a resume
      // while the chat shows Stop, and each await re-reads it before the prompt goes
      // out (see bumpCancelGeneration).
      const sendGeneration = cancelGeneration(
        cancelGenerationsRef.current,
        chatId,
      );
      const stoppedByUser = () =>
        cancelledSince(cancelGenerationsRef.current, chatId, sendGeneration);
      /** Leave the chat as a completed stop leaves it: undo a streaming or warming
       *  state set after the stop and release the unused cancel flag. A recorded
       *  failure is never overwritten. */
      const settleStoppedSend = () => {
        const slot = getStore().sessions[chatId];
        // Observation loss and provider completion do not prove the accepted
        // cloud command's paired retirement. Its Stop flight owns that wait.
        if (slot?.cloudStop && isCloudWorkspace(slot.cwd)) return;
        if (
          slot &&
          (slot.status === "streaming" || slot.status === "warming")
        ) {
          getStore().patchSession(chatId, {
            status: "ready",
            error: null,
            failure: null,
            lastStopReason: "cancelled",
            activeTurnStartedAt: null,
          });
        }
        if (getStore().cancellingChats.has(chatId)) {
          getStore().setCancelling(chatId, false);
        }
      };
      try {
        let current = getStore().sessions[chatId];
        if (!current || !current.agentId) return;
        if (current.status === "streaming") return;

        // The session bounced: await one rebuild before dropping the prompt, passing
        // the slot's cwd and the chat's composer env. Without the env the session ran
        // the CLI's default model while the pill showed the chat's pick.
        if (!current.sessionId && ensureSessionRef.current) {
          try {
            await ensureSessionRef.current(chatId, current.agentId, {
              cwd: current.cwd ?? undefined,
              env: chatComposerEnv(chatId, current.initialize),
              ...executionActorForRecovery(current),
            });
          } catch {
            /* ensureSession patches the slot with the failure */
          }
          current = getStore().sessions[chatId];
          if (!current || !current.sessionId) return;
        }
        if (!current.sessionId) return;

        // The single choke point every prompt passes: if the chat's env differs from
        // what the live session was created with (pills changed while warming, when
        // live updates no-op), force-respawn first. The rebuild resumes the provider
        // conversation. A slot without appliedChatEnvKey predates the guard and is
        // skipped.
        {
          const expected = chatComposerEnv(chatId, current.initialize);
          if (
            expected &&
            current.agentId &&
            current.appliedChatEnvKey !== undefined &&
            current.appliedChatEnvKey !== chatEnvDriftKey(expected) &&
            ensureSessionRef.current
          ) {
            try {
              if (bridge.executionIdentity?.kind === "local" && !isCloudWorkspace(current.cwd) &&
                  hasBackgroundAgentWork(current) && agentAppliesConfigLive(current.agentId)) {
                // The engine owns restart admission. Staging the config keeps
                // the current process and lets it defer before persistence.
                bridge.send({
                  type: "AGENT_UPDATE_CONFIG",
                  agentId: current.agentId,
                  sessionId: current.sessionId,
                  executionId: current.executionId ?? current.sessionId,
                  env: expected,
                });
                getStore().patchSession(chatId, { appliedChatEnvKey: chatEnvDriftKey(expected) });
              } else {
                await ensureSessionRef.current(chatId, current.agentId, {
                  cwd: current.cwd ?? undefined,
                  env: expected,
                  ...executionActorForRecovery(current),
                  force: true,
                });
              }
            } catch {
              /* ensureSession patches the slot with the failure */
            }
            current = getStore().sessions[chatId];
            if (!current || !current.sessionId) return;
          }
        }

        // The point of no return: a Stop during the awaits above means this prompt
        // must never reach the engine, or the agent starts work right after the user
        // stopped it.
        if (stoppedByUser()) {
          settleStoppedSend();
          return;
        }

        const admissionPlaceholder = flushBubbleId
          ? current.messages.find(
              (message): message is AgentTextMessage =>
                message.kind === "text" &&
                message.id === flushBubbleId &&
                (cloudSend || message.queuedPresentation === "active-turn"),
            )
          : undefined;
        const userMessage: AgentTextMessage = {
          id: flushedCloud?.retryAdmission ? `user-${crypto.randomUUID()}`
            : replacementId ?? resumeId ?? admissionPlaceholder?.id ?? (cloudSend && flushBubbleId ? flushBubbleId : `user-${crypto.randomUUID()}`),
          kind: "text",
          role: "user",
          text: displayText ?? text,
          ...(displayText != null && displayText !== text ? { retryText: text } : {}),
          createdAt: admissionPlaceholder?.createdAt ?? Date.now(),
          // Persist attachment chips on the user bubble; omit an empty array.
          ...(bubbleAttachments && bubbleAttachments.length > 0
            ? { attachments: bubbleAttachments }
            : {}),
          ...(segments && segments.length > 0 ? { segments } : {}),
          ...(autoAction ? { autoAction } : {}),
        };
        // A terminal admission receipt is durable. Only the explicit retry of
        // that refused row renews its delivery identity; expected waits retain
        // the same identity across reconnects and engine replacement.
        if (flushedCloud) {
          flushedCloud.queueEntryId ??= flushedCloud.bubbleId;
          flushedCloud.retryAdmission = false; flushedCloud.bubbleId = userMessage.id;
        }
        sentUserMessageId = userMessage.id;
        promptOwner = { cwd: current.cwd, agentId: current.agentId };
        authPromptsRef.current.remember(
          chatId,
          current.agentId!,
          userMessage.id,
          [
            chatId,
            text,
            displayText,
            attachments,
            bubbleAttachments,
            segments,
            autoAction,
          ],
        );
        // Tell the agent once, on its next turn, about a dir added after the chat
        // started. Prepended to the agent text only; the bubble stays clean.
        const chatDirs =
          useWorkspaceStore.getState().chats.find((c) => c.id === chatId)
            ?.additionalDirectories ?? [];
        const announced = announcedDirsRef.current.get(chatId);
        let dirNotice = "";
        let announcedNow: string[] = [];
        if (!announced) {
          // First send for this chat (new OR reopened): seed with the current set
          // — already announced by the preamble / present in the resumed history.
          announcedDirsRef.current.set(chatId, new Set(chatDirs));
        } else {
          const fresh = chatDirs.filter((d) => !announced.has(d));
          if (fresh.length > 0) {
            dirNotice = buildAdditionalDirsSystemInstruction(fresh);
            for (const d of fresh) announced.add(d);
            announcedNow = fresh;
          }
        }
        const pendingAuth = pendingAuthenticationPrompts(
          current.messages,
          flushBubbleId,
        );
        const prompt: ContentBlock[] = [
          { type: "text", text: prependSystemInstruction(dirNotice, text) },
          ...(attachments ?? []),
        ];
        // The engine persists displayText so a reopened bubble renders its pills as
        // composed, and keeps the expanded request for explicit Retry. displayText
        // also keeps the wire prompt's dir notice out of the persisted bubble.
        const bubbleDisplayText = displayText ?? text;
        const bubble: AgentPromptBubble | undefined =
          segments?.length || bubbleAttachments?.length ||
          bubbleDisplayText !== text || autoAction != null ||
          dirNotice !== "" || pendingAuth.length > 0
            ? {
                ...(bubbleDisplayText !== text ? { retryText: text } : {}),
                displayText: bubbleDisplayText,
                ...(segments?.length ? { segments } : {}),
                ...(bubbleAttachments?.length ? { attachments: bubbleAttachments } : {}),
                ...(autoAction != null ? { autoAction } : {}),
              }
            : undefined;

        // Append the user bubble immediately for instant UX feedback.
        getStore().patchSession(chatId, {
          status: "streaming",
          error: null,
          failure: null,
          lastStopReason: null,
          foregroundTurnId: userMessage.id,
          ...(isCloudWorkspace(current.cwd)
            ? { cloudPromptPending: true, activeTurnStartedAt: null }
            : { activeTurnStartedAt: userMessage.createdAt }),
          // On a queued-send flush, PROMOTE the placeholder. A follow-up's
          // array slot is mid-previous-turn and must move to the end; an active
          // admission placeholder is already the tail, so this preserves its
          // identity/time without a visible reset. Otherwise append normally.
          messages: flushBubbleId
            ? promoteToEnd(
                current.messages,
                flushBubbleId,
                userMessage,
                current.historyExpanded,
              )
            : append(
                current.messages,
                userMessage,
                current.historyExpanded,
              ),
        });
        // New turn → no streamed output yet. The update listener flips this true
        // on the first assistant chunk; the recoverable-failure handler below
        // reads it to decide whether a resend would duplicate the turn.
        turnProducedOutputRef.current.set(chatId, false);
        // Publish which turn this renderer has in flight (cleared in the finally). The
        // tail reads it to tell a running turn from a reopen, which session status
        // cannot (pendingLocalTurns, tailTurnInFlight).
        getStore().setPendingLocalTurn(chatId, userMessage.id);
        if (isCloudWorkspace(current.cwd)) cloudSendOwner = { cwd: current.cwd, agentId: current.agentId, sessionId: current.sessionId };
        // A cloud turn that this send no longer owns, or that the user
        // stopped, ends without presenting its late failure.
        const abandonedCloudPrompt = () => isCloudWorkspace(current.cwd) && (!ownsPromptTurn() || stoppedByUser());
        const settleCloudPromptFailure = (failure: AgentFailure) => {
          if (!isCloudWorkspace(current.cwd)) return false;
          if (!ownsPromptTurn()) return true;
          // Once a cloud command is accepted, observation loss is never
          // permission to rebuild its provider and dispatch that prompt again.
          cloudTerminalFailure = failure;
          if (turnProducedOutputRef.current.get(chatId)) promptInterruptedAfterOutput = failure;
          pauseQueue(chatId, "turn-failed");
          getStore().patchSession(chatId, { status: failure.kind === "auth-required" ? "auth-required" : "failed",
            error: failure.message, failure, activeTurnStartedAt: null });
          return true;
        };
        onAccepted?.();

        if (pendingAuth.length) {
          // The old prompts stay stopped in the transcript. Carry them only
          // as context for THIS new user message; never re-dispatch an old turn
          // or trigger work just because a connection status changed.
          await authPersistenceRef.current.get(chatId)?.catch(() => {});
          const context: ContentBlock[] = [
            {
              type: "text",
              text: "These earlier user messages were interrupted by sign-in. Use them as context for my new message.\n<previous_user_messages>",
            },
          ];
          for (const previous of pendingAuth) {
            const cached = authPromptsRef.current.read(
              chatId,
              current.agentId!,
              previous.id,
            );
            const restored = cached
              ? { blocks: cached[3] ?? [], skipped: [] }
              : await encodeAttachments(
                  messageToEditorContent(previous).attachments,
                  {
                    supportsImage:
                      current.initialize?.agentCapabilities?.promptCapabilities
                        ?.image !== false,
                    cwd: current.cwd,
                    chatId,
                    agentId: current.agentId!,
                  },
                );
            context.push(
              { type: "text", text: previous.authRecovery!.text },
              ...restored.blocks,
            );
            if (restored.skipped.length)
              context.push({
                type: "text",
                text: "Some attachments from this earlier message are unavailable. Ask me to reattach them if needed.",
              });
          }
          context.push({
            type: "text",
            text: "</previous_user_messages>\nMy new message follows.",
          });
          prompt.unshift(...context);
          if (stoppedByUser()) {
            settleStoppedSend();
            return;
          }
        }

        // Minted before runPrompt so the AGENT_PROMPT wire payload and local
        // telemetry share one durable correlation id across rebuild/retry.
        const promptId = newPromptDiagnosticId();
        let backgroundReleasedAfterDispatch = false;

        // The prompt is a parameter so rebuildAndRetry can prepend a
        // <previous_conversation> replay preamble.
        const runPrompt = async (
          sessionId: string,
          promptToSend: ContentBlock[],
        ): Promise<AgentPromptCompleteMessage | AgentPromptFailedMessage> =>
          new Promise((resolve, reject) => {
            requestExecutionId = sessionId;
            const pendingIds = new Set(pendingAuth.map((message) => message.id));
            const replayAtDispatch = getStore().sessions[chatId];
            if (sessionOptionsBlockSend(replayAtDispatch)) {
              reject(new Error("Confirm the session options before sending."));
              return;
            }
            // New Local engines own canonical replay. Older engines and cloud
            // keep their existing renderer path until they advertise support.
            const rendererReplays = isCloudWorkspace(current.cwd) ||
              !bridge.supportsEngineCapability?.(CONVERSATION_REPLAY_CAPABILITY);
            const replay = rendererReplays && replayAtDispatch?.needsConversationReplay
              ? synthesizeReplayPrompt(current.messages.filter((message) =>
                  message.id !== userMessage.id && !pendingIds.has(message.id)
                ))
              : null;
            const outgoing = replay?.text
              ? [{ type: "text" as const, text: replay.text }, ...promptToSend]
              : promptToSend;
            const controller = new AbortController();
            promptAbortRef.current.set(chatId, controller);
            let timer: ReturnType<typeof setTimeout> | null = null;
            let absoluteTimer: ReturnType<typeof setTimeout> | null = null;
            const localRoute = !isCloudWorkspace(current.cwd) && bridge.executionIdentity?.kind === "local";
            let checkTurn: (() => ReturnType<typeof checkPromptTurn>) | undefined;
            let unsubscribe: (() => void) | undefined;
            let paused = false;
            let remaining = PROMPT_ABSOLUTE_TIMEOUT_MS;
            let deadline = 0;
            let settled = false;

            const cleanup = () => {
              settled = true;
              unsubscribe?.();
              if (promptAbortRef.current.get(chatId) === controller) promptAbortRef.current.delete(chatId);
              if (timer) {
                clearTimeout(timer);
                timer = null;
              }
              if (absoluteTimer) {
                clearTimeout(absoluteTimer);
                absoluteTimer = null;
              }
              if (promptActivityRef.current.get(chatId) === touchActivity) {
                promptActivityRef.current.delete(chatId);
              }
              if (promptBackgroundIdleRef.current.get(chatId) === backgroundIdle) {
                promptBackgroundIdleRef.current.delete(chatId);
              }
            };
            const finishResolve = (
              value: AgentPromptCompleteMessage | AgentPromptFailedMessage,
            ) => {
              if (settled) return;
              if (value.type === "AGENT_PROMPT_COMPLETE" &&
                  value.stopReason !== "cancelled" &&
                  replayAtDispatch?.needsConversationReplay &&
                  sameProviderBinding(replayAtDispatch.providerBinding, getStore().sessions[chatId]?.providerBinding) &&
                  ownsPromptTurn() && getStore().sessions[chatId]?.sessionId === sessionId) {
                getStore().patchSession(chatId, { needsConversationReplay: false });
              }
              cleanup();
              resolve(value);
            };
            const finishReject = (err: unknown) => {
              if (settled) return;
              cleanup();
              reject(err);
            };
            const timeout = () => {
              controller.abort();
              finishReject(promptInactivityError());
            };
            const touchActivity = () => {
              if (settled || paused) return;
              if (timer) clearTimeout(timer);
              timer = setTimeout(timeout, PROMPT_INACTIVITY_TIMEOUT_MS);
            };
            const armDeadline = () => {
              deadline = performance.now() + remaining;
              absoluteTimer = setTimeout(async () => {
                if (!checkTurn) return timeout();
                const checking = absoluteTimer;
                if (timer) clearTimeout(timer);
                const observed = await checkTurn().catch(() => null);
                if (settled || paused || checking !== absoluteTimer) return;
                if (!ownsPromptTurn() || stoppedByUser() || getStore().sessions[chatId]?.sessionId !== sessionId) {
                  controller.abort();
                  return finishReject(new DOMException("Prompt turn superseded", "AbortError"));
                }
                if (!observed) return timeout();
                if (observed !== "running") {
                  if (localRoute) markRecovery();
                  finishResolve(observed);
                  controller.abort();
                  return;
                }
                remaining = 60 * 60_000;
                armDeadline();
                touchActivity();
              }, remaining);
            };
            const syncCards = () => {
              const slot = getStore().sessions[chatId];
              const waiting = slot?.sessionId === sessionId && (!!slot.pendingPermission ||
                slot.pendingPermissions.length > 0 || slot.pendingQuestions.some(q => q.request.blocking));
              if (settled || paused === waiting) return;
              paused = waiting;
              if (paused) {
                remaining = Math.max(0, deadline - performance.now());
                if (absoluteTimer) clearTimeout(absoluteTimer);
                if (timer) clearTimeout(timer);
              } else {
                armDeadline();
                touchActivity();
              }
            };
            const backgroundIdle = (executionId: string) => {
              if (executionId === sessionId) backgroundReleasedAfterDispatch = true;
            };

            promptActivityRef.current.set(chatId, touchActivity);
            touchActivity();
            armDeadline();
            if (localRoute) {
              unsubscribe = useSessionsStore.subscribe(syncCards);
              syncCards();
            }

            const selectionRevision = getStore().sessions[chatId]?.modelSelectionRevision ?? 0;
            getStore().patchSession(chatId, { modelSelectionRevisionAtRequest: selectionRevision });
            const markRecovery = () => {
              recoveredLocalExecution = sessionId;
              getStore().patchSession(chatId, { transcriptDirty: true });
            };
            const send = () => {
              // Mode application can await while another client starts work.
              // The original send must not dispatch over that successor.
              if (!ownsPromptTurn() || stoppedByUser()) return Promise.reject(new DOMException("Prompt turn superseded", "AbortError"));
              // A native failure can arrive before the RPC tells us the same
              // send can recover. Never release a Stop or a restored pause.
              if (promptRetryCount && sendQueueRef.current.pausedBy(chatId, sendOwner)) resumeQueue(chatId);
              backgroundReleasedAfterDispatch = false;
              if (localRoute) {
                promptBackgroundIdleRef.current.set(chatId, backgroundIdle);
              }
              const wireBubble = withoutQueueSkillMetadata(replay?.text ? { ...bubble, displayText: userMessage.text } : bubble);
              const request = {
                type: "AGENT_PROMPT" as const,
                agentId: current.agentId!,
                executionId: sessionId,
                sessionId,
                prompt: outgoing,
                // Keep elapsed time continuous across the admission/provider
                // startup that happened after the optimistic bubble appeared.
                startedAt: userMessage.createdAt,
                // Persist the user msg under the renderer's id so turn ids align
                // (the footer + reset key on it) without a transcript re-window.
                userMessageId: userMessage.id,
                // Durable correlation for PostHog/logs across renderer reload.
                promptId,
                ...(localBackgroundOverride && localRoute ? { localBackgroundOverride: true as const } : {}),
                ...(wireBubble ? { bubble: wireBubble } : {}),
              };
              if (localRoute || isCloudWorkspace(current.cwd)) {
                checkTurn = () => checkPromptTurn(bridge, request, chatId, controller.signal);
              }
              return isCloudWorkspace(current.cwd)
                ? bridge.request<AgentPromptCompleteMessage | AgentPromptFailedMessage>(
                    request, { timeoutMs: 0, signal: controller.signal },
                  )
                : requestLocalPrompt(bridge, request, {
                    chatId,
                    signal: controller.signal,
                    isCurrent: () => ownsPromptTurn() && !stoppedByUser() &&
                      getStore().sessions[chatId]?.sessionId === sessionId,
                    onRecovery: markRecovery,
                  });
            };
            const modeSelection = awaitComposerMode(bridge, chatId);
            void (modeSelection ? modeSelection.then(send) : send())
              .then(finishResolve, finishReject);
          });

        // A brand-new chat has nothing to continue, so it never replays or shows the
        // "Continuing session" notice.
        const hasPriorContext = current.messages.some(
          (m) => m.kind === "text" && m.role === "agent",
        );

        // Re-establish the SAME provider conversation in the (usually freshly
        // respawned) engine via its durable binding, then retry THIS prompt on
        // the replacement execution returned by loadSession. A dead execution
        // id is never a resume locator. Returns the prompt result, or null if
        // loadSession didn't re-establish (caller then cold-rebuilds).
        const tryResumeSameSession = async (): Promise<
          | AgentPromptCompleteMessage
          | AgentPromptFailedMessage
          | "superseded"
          | null
        > => {
          try {
            // Prefer the newest exact-chat slot: providers can publish a
            // stronger native binding after this send captured `current`.
            // Fall back to the durable chat row for older/cold slots that did
            // not yet receive the binding during renderer hydration.
            const recoverySlot = getStore().sessions[chatId] ?? current;
            const persistedChat = useWorkspaceStore
              .getState()
              .chats.find((chat) => chat.id === chatId);
            const recoveryProviderBinding =
              recoverySlot.providerBinding ??
              (persistedChat?.providerBinding?.providerId === current.agentId
                ? persistedChat.providerBinding
                : null);
            const recoveryProviderMetadata =
              recoverySlot.providerMetadata ??
              persistedChat?.providerMetadata ??
              null;
            const cloud = isCloudWorkspace(current.cwd);
            const presetEnv = cloud ? {} : await deriveProviderEnv(current.agentId!);
            const mcpSecretEnv = cloud ? {} : await deriveMcpSecretEnv(
              bridge,
              current.cwd ?? null,
            );
            const envVaultEnv = cloud ? {} : await deriveEnvVaultEnv(
              bridge,
              current.cwd ?? null,
            );
            const composerEnv = chatComposerEnv(chatId, current.initialize);
            const mergedEnv =
              composerEnv ||
              Object.keys(presetEnv).length > 0 ||
              Object.keys(mcpSecretEnv).length > 0 ||
              Object.keys(envVaultEnv).length > 0
                ? {
                    ...mcpSecretEnv,
                    ...envVaultEnv,
                    ...presetEnv,
                    ...(composerEnv ?? {}),
                  }
                : undefined;
            const resumeWorkspaceId = await resolveSpawnWorkspaceId(
              bridge,
              current.cwd ?? null,
            );
            if (!ownsPromptIdentity()) return "superseded";
            const loaded = await bridge.request<
              AgentSessionLoadedMessage | AgentErrorMessage
            >(
              {
                type: "AGENT_LOAD_SESSION",
                agentId: current.agentId!,
                chatId,
                ...recoveryLoadLocator(recoveryProviderBinding),
                cwd: current.cwd ?? undefined,
                workspaceId: resumeWorkspaceId ?? undefined,
                env: mergedEnv,
                cliBinary: getProviderBinaryOverride(current.agentId!),
              },
              60_000,
            );
            if (!ownsPromptIdentity()) return "superseded";
            if (loaded.type !== "AGENT_SESSION_LOADED") {
              const failure = failureFromAgentError(loaded, "loadSession");
              return bindFailureWasSuperseded(failure) ? "superseded" : null;
            }
            const recovered = recoveredSessionIdentity(loaded, {
              providerBinding: recoveryProviderBinding,
              providerMetadata: recoveryProviderMetadata,
            });
            if (!recovered) return null;
            const prebindGoal = takePrebindGoalSnapshot(
              prebindGoalSnapshotsRef.current,
              chatId,
              recovered.executionId,
            );
            // Publish the new route before any retry (or a Stop observed after
            // the load). The old execution disappeared with the engine and can
            // no longer receive prompts, cancellation, or lifecycle events.
            getStore().patchSession(chatId, {
              ...recovered,
              foregroundTurnId: userMessage.id,
              ...loadedBackgroundTaskState(prebindBackgroundTasksRef.current.take(chatId, recovered.executionId) ?? loaded.response.backgroundTasks),
              ...(!cloud && loaded.response.configOptions
                ? prebindConfigRef.current.bind(chatId, recovered.executionId, current.agentId!, loaded.response) : {}),
              followUpPolicy: cloud ? undefined : loaded.response.followUpPolicy,
              needsConversationReplay: loaded.response.resumedFresh === true,
              ...(prebindGoal !== undefined ? { goal: prebindGoal } : {}),
            });
            clearPrebindGoalSnapshotsForChat(
              prebindGoalSnapshotsRef.current,
              chatId,
            );
            prebindBackgroundTasksRef.current.clearChat(chatId);
            // The resume can take a minute with the chat showing Stop; re-check before
            // re-sending. null here becomes a clean stop, not a cold rebuild.
            if (stoppedByUser()) return null;
            promptRetryCount += 1;
            return await runPrompt(recovered.executionId, prompt);
          } catch (err) {
            const failure = classifyRpcError({
              agentId: current.agentId!,
              stage: "loadSession",
              error: err,
            });
            return bindFailureWasSuperseded(failure) ? "superseded" : null;
          }
        };

        const rebuildAndRetry = async (opts?: {
          replayHistory?: boolean;
        }): Promise<
          AgentPromptCompleteMessage | AgentPromptFailedMessage | null
        > => {
          if (!ownsPromptIdentity()) return null;
          // A recovery re-sends the prompt; after a Stop it would restart the turn the
          // user just ended.
          if (stoppedByUser()) {
            settleStoppedSend();
            return null;
          }
          // The session is almost always just gone from a restarted engine (a dev
          // respawn or the watchdog), not expired. Re-attach the same session and retry
          // with full context and no replay preamble, when there is context to keep.
          if (opts?.replayHistory && current.sessionId && hasPriorContext) {
            // A second registered-owner transition can begin after loadSession
            // admits the replacement but before its prompt dispatch. Retry the
            // durable resume a small bounded number of times; never fall into a
            // cold provider conversation merely because workspace switching
            // happened twice in quick succession.
            for (let resumeAttempt = 1; resumeAttempt <= 3; resumeAttempt++) {
              getStore().patchSession(chatId, {
                status: "warming",
                error: null,
                failure: null,
              });
              const resumed = await tryResumeSameSession();
              if (!ownsPromptIdentity()) return null;
              if (stoppedByUser()) {
                settleStoppedSend();
                return null;
              }
              if (resumed === "superseded") {
                // A newer local adoption may already be in flight. Wait for it
                // and route the retry through the execution it publishes; never
                // turn this ownership race into a cold provider conversation.
                const replacementFlight = ensureInFlightRef.current.get(chatId);
                if (replacementFlight) {
                  await replacementFlight.catch(() => {});
                }
                if (!ownsPromptIdentity()) return null;
                if (stoppedByUser()) {
                  settleStoppedSend();
                  return null;
                }
                const replacement = getStore().sessions[chatId];
                if (replacement?.sessionId && replacement.status === "ready") {
                  promptRetryCount += 1;
                  return runPrompt(replacement.sessionId, prompt);
                }
                if (replacement && replacement.status !== "streaming") {
                  getStore().patchSession(chatId, {
                    status: "reconnecting",
                    error: null,
                    failure: null,
                  });
                }
                return null;
              }
              if (!resumed) break;

              const resumeFailure =
                resumed.type === "AGENT_PROMPT_FAILED"
                  ? failureFromAgentError(
                      {
                        ...resumed,
                        message: resumed.error,
                      } as unknown as AgentErrorMessage,
                      "prompt",
                    )
                  : null;
              const territoryRestartedAgain =
                resumeFailure?.kind === "lifecycle-superseded" &&
                resumeFailure.stage === "prompt";
              if (territoryRestartedAgain && resumeAttempt < 3) continue;
              if (territoryRestartedAgain) {
                // Three consecutive authority changes is no longer one
                // transition to replay through. Stay calm and resumable; the
                // next user action will adopt the durable binding again.
                getStore().patchSession(chatId, {
                  status: "reconnecting",
                  error: null,
                  failure: null,
                });
                return null;
              }
              const resumeFailedRecoverably =
                resumeFailure !== null &&
                promptFailureShouldRecover(resumeFailure);
              // Success or a failure the user must see ends here; only a recoverable
              // re-failure (a real resume rejection) falls through to the cold rebuild.
              if (!resumeFailedRecoverably) {
                getStore().patchSession(chatId, {
                  status: "streaming",
                  error: null,
                  failure: null,
                });
                return resumed;
              }
              break;
            }
          }

          getStore().patchSession(chatId, {
            status: "warming",
            error: null,
            failure: null,
          });
          try {
            // Pass the chat's original cwd, or the strict gateway rejects the force call.
            await ensureSessionRef.current?.(chatId, current.agentId!, {
              force: true,
              replaceProviderConversation: true,
              cwd: current.cwd ?? undefined,
              env: chatComposerEnv(chatId, current.initialize),
              ...executionActorForRecovery(current),
            });
          } catch {
            /* surfaces via store below */
          }
          if (!ownsPromptIdentity()) return null;
          if (stoppedByUser()) {
            settleStoppedSend();
            return null;
          }
          const rebuilt = getStore().sessions[chatId];
          if (!rebuilt?.sessionId || rebuilt.status !== "ready") return null;

          // After a session-expired rebuild, prepend the prior conversation as an
          // invisible replay preamble, but only when there is real context: reaching
          // here with it means the true resume above failed, and replay avoids amnesia.
          const promptToSend: ContentBlock[] = prompt;
          let messagesAfterRebuild = rebuilt.messages;
          const userMsgIndex = rebuilt.messages.findIndex(
            (m) => m.id === userMessage.id,
          );
          if (userMsgIndex < 0) {
            // Defensive: re-append the user message if it was pruned from the slot.
            messagesAfterRebuild = capUserAppend(
              rebuilt.messages,
              userMessage,
              rebuilt.historyExpanded,
            );
          }

          getStore().patchSession(chatId, {
            status: "streaming",
            error: null,
            failure: null,
            lastStopReason: null,
            foregroundTurnId: userMessage.id,
            messages: messagesAfterRebuild,
            needsConversationReplay: rebuilt.needsConversationReplay || !!(opts?.replayHistory && hasPriorContext),
          });
          promptRetryCount += 1;
          return runPrompt(rebuilt.sessionId, promptToSend);
        };

        const turnStartedAt = Date.now();
        const telemetryChat = useWorkspaceStore
          .getState()
          .chats.find((chat) => chat.id === chatId);
        promptDiagnostics = {
          promptId,
          agentId: current.agentId!,
          startedAt: turnStartedAt,
        };
        const { image: imageAttachmentCount, text: textAttachmentCount } =
          countPromptAttachments(attachments, bubbleAttachments);
        trackAgentPromptStarted({
          promptId,
          chatId,
          agentId: current.agentId!,
          requestedModel: telemetryChat?.model,
          effort: telemetryChat?.effort,
          permissionMode: telemetryChat?.permissionMode,
          nativeMode: current.currentModeId ?? telemetryChat?.lastModeId,
          fastEnabled: telemetryChat?.fast === true,
          contentBlockCount: prompt.length,
          imageAttachmentCount,
          textAttachmentCount,
          mentionFileCount:
            segments?.filter(
              (segment) =>
                segment.type === "mention" && segment.kind === "file",
            ).length ?? 0,
          mentionFolderCount:
            segments?.filter(
              (segment) =>
                segment.type === "mention" && segment.kind === "folder",
            ).length ?? 0,
          mentionSelectionCount:
            segments?.filter(
              (segment) =>
                segment.type === "mention" && segment.kind === "selection",
            ).length ?? 0,
          additionalDirectoryCount:
            telemetryChat?.additionalDirectories?.length ?? 0,
          isAutoAction: autoAction != null,
          autoActionKind: autoAction,
          protocolVersion:
            typeof current.initialize?.protocolVersion === "number"
              ? current.initialize.protocolVersion
              : undefined,
        });
        // Arm time-to-first-token for this turn, covering any rebuild or retry below.
        trackAgentTurnStarted(current.agentId!, chatId);
        try {
          let resp:
            | AgentPromptCompleteMessage
            | AgentPromptFailedMessage
            | null;
          try {
            // current was captured several awaits ago; dispatch to the live execution so
            // the prompt cannot target a superseded id.
            resp = await runPrompt(
              getStore().sessions[chatId]?.sessionId ?? current.sessionId,
              prompt,
            );
          } catch (firstErr) {
            if (!ownsPromptTurn()) return;
            // A Stop is the usual reason this rejects: killing the provider reads as a
            // recoverable transport close, and rebuilding would restart the stopped turn.
            // Settle quietly, like a clean cancel.
            if (stoppedByUser() || getStore().cancellingChats.has(chatId)) {
              settleStoppedSend();
              return;
            }
            if (!isCloudWorkspace(current.cwd) && firstErr instanceof DOMException && firstErr.name === "AbortError") {
              // The observed route was removed or replaced during recovery.
              return;
            }
            // A reconnect has already checked the exact engine-owned turn.
            // Failure to prove its state is never permission to replay a
            // possibly delivered prompt or replace its provider conversation.
            if (firstErr instanceof LocalPromptRecoveryError) {
              const slot = getStore().sessions[chatId];
              if (!slot || slot.sessionId !== firstErr.executionId) return;
              const failure = slot.failure ?? classifyRpcError({
                agentId: current.agentId!, stage: "prompt", error: firstErr,
              });
              promptInterruptedAfterOutput = failure;
              getStore().patchSession(chatId, {
                status: "failed", error: failure.message, failure,
              });
              return;
            }
            if (abandonedCloudPrompt()) return;
            const failure = classifyRpcError({
              agentId: current.agentId!,
              stage: "prompt",
              error: firstErr,
            });
            if (settleCloudPromptFailure(failure)) return;
            if (!promptFailureShouldRecover(failure)) {
              getStore().patchSession(chatId, {
                status: statusForFailure(failure),
                error: failure.message,
                failure,
              });
              return;
            }
            // If this turn already streamed content, the recoverable error is a transport
            // blip while the engine-side turn lives on. Re-running it on a fresh session
            // would stream the turn twice; keep the chat usable and record the
            // interruption.
            if (turnProducedOutputRef.current.get(chatId)) {
              promptInterruptedAfterOutput = failure;
              getStore().patchSession(chatId, {
                status: "ready",
                error: failure.message,
                failure,
              });
              return;
            }
            // Replay history only when the agent's session is gone; transport closes and
            // timeouts leave its context alive.
            resp = await rebuildAndRetry({
              replayHistory: promptFailureShouldResumeProvider(failure),
            });
            if (!resp) return;
          }

          if (!cloudSend && bridge.executionIdentity?.kind === "local" &&
              resp.type === "AGENT_PROMPT_FAILED" && resp.localPromptDeferred === "background-restart") {
            if (stoppedByUser() || getStore().cancellingChats.has(chatId)) {
              if (ownsPromptTurn()) settleStoppedSend();
            } else if (ownsPromptConversation()) {
              const slot = getStore().sessions[chatId];
              const execution = resp.executionId ?? resp.sessionId;
              const { messages, restartExecution } = restoreDeferredLocalPrompt({
                messages: slot?.messages ?? [],
                bubble: userMessage,
                editable: !autoAction && !/^\s*<(?:from_previous_chat|context_handoff)/.test(text),
                execution, currentExecution: slot?.executionId ?? slot?.sessionId,
                backgroundActive: hasBackgroundAgentWork(slot, { forLocalRestart: true }),
                backgroundReleasedAfterDispatch,
              });
              requeuedBehindTurn = true;
              for (const dir of announcedNow) announcedDirsRef.current.get(chatId)?.delete(dir);
              const queue = sendQueueRef.current.get(chatId) ?? [];
              queue.unshift({
                args: [chatId, text, displayText, attachments, bubbleAttachments, segments, autoAction],
                bubbleId: userMessage.id,
                backgroundRestartExecution: restartExecution,
              });
              sendQueueRef.current.set(chatId, queue);
              getStore().patchSession(chatId, {
                messages,
                ...(ownsPromptTurn() ? { status: "ready", lastStopReason: null, activeTurnStartedAt: null } : {}),
              });
            }
            return;
          }
          if (!ownsPromptTurn()) return;
          if (resp.type === "AGENT_PROMPT_FAILED") {
            // After a user cancel, this failure is the expected exit of the stopped
            // subprocess. The generation catches a stop that arrived while the send was
            // still being prepared.
            if (stoppedByUser() || getStore().cancellingChats.has(chatId)) {
              settleStoppedSend();
              return;
            }
            if (abandonedCloudPrompt()) return;
            // Another turn already runs on this session (a Local CLI message, another
            // window). Nothing was delivered, so queue behind it instead of showing a
            // failure.
            if (resp.activeTurn && !cloudSend) {
              const slot = getStore().sessions[chatId];
              const queued = slot && queueBehindRunningTurn({
                messages: slot.messages,
                bubbleId: userMessage.id,
                editable: !autoAction && !/^\s*<(?:from_previous_chat|context_handoff)/.test(text),
                activeTurn: resp.activeTurn,
              });
              if (queued) {
                requeuedBehindTurn = true;
                // The resend announces any directory this attempt claimed.
                for (const dir of announcedNow) announcedDirsRef.current.get(chatId)?.delete(dir);
                getStore().patchSession(chatId, queued);
                if (getStore().pendingLocalTurns[chatId] === userMessage.id) getStore().setPendingLocalTurn(chatId, null);
                const queue = sendQueueRef.current.get(chatId) ?? [];
                queue.unshift({
                  args: [chatId, text, displayText, attachments, bubbleAttachments, segments, autoAction],
                  bubbleId: userMessage.id,
                });
                sendQueueRef.current.set(chatId, queue);
                if (followUpBehavior === "steer") steerSubmission(userMessage.id);
                return;
              }
            }
            const failure = failureFromAgentError(
              { ...resp, message: resp.error } as unknown as AgentErrorMessage,
              "prompt",
            );
            if (settleCloudPromptFailure(failure)) return;
            // A recoverable failure (usually session-expired: Codex "no rollout found",
            // Claude "session not found") rebuilds and retries silently instead of
            // showing an error.
            if (promptFailureShouldRecover(failure)) {
              // The same duplicate-turn guard as the throw path: the answer is already in.
              if (turnProducedOutputRef.current.get(chatId)) {
                promptInterruptedAfterOutput = failure;
                getStore().patchSession(chatId, {
                  status: "ready",
                  error: failure.message,
                  failure,
                });
                return;
              }
              const retried = await rebuildAndRetry({
                replayHistory: promptFailureShouldResumeProvider(failure),
              });
              if (!retried || !ownsPromptTurn()) return;
              if (retried.type === "AGENT_PROMPT_FAILED") {
                if (abandonedCloudPrompt()) return;
                // The retry failed too; surface it without a third attempt.
                const retryFailure = failureFromAgentError(
                  {
                    ...retried,
                    message: retried.error,
                  } as unknown as AgentErrorMessage,
                  "prompt",
                );
                getStore().patchSession(chatId, {
                  status: statusForFailure(retryFailure),
                  error: retryFailure.message,
                  failure: retryFailure,
                });
                return;
              }
              resp = retried;
            } else {
              getStore().patchSession(chatId, {
                status: statusForFailure(failure),
                error: failure.message,
                failure,
              });
              return;
            }
          }

          if (isCloudWorkspace(current.cwd) && resp.stopReason !== "cancelled") {
            // A durable receipt can beat the ordered transcript stream. Read
            // the engine's persisted tail before publishing final completion;
            // native empty/tool-only turns are valid and require no text test.
            const windowed = reconcileHistoryMessages(await persistWindowMessages(chatId, HYDRATE_WINDOW));
            if (!ownsPromptTurn() || stoppedByUser()) return;
            const fresh = getStore().sessions[chatId];
            if (windowed.length) getStore().patchSession(chatId, { messages: mergeWindowedTail(fresh.messages, windowed) });
          }
          if (!cloudSend && resp.stopReason !== "cancelled" && current.agentId === "claude" &&
              getAgentsSnapshot()?.some(agent => agent.id === "claude" && (agent.bedrockRegion || agent.vertexRegion) && agent.authenticated === false)) {
            void refreshAgents(listAgents).catch(() => {});
          }

          // Read the wire usage with the canonical TurnUsage names (cacheReadTokens,
          // cacheWriteTokens, reasoningTokens), not the store's AgentUsage names, as the
          // analytics block below does.
          const turnUsage = (resp.response as { usage?: unknown } | undefined)
            ?.usage as
            | {
                inputTokens?: number;
                outputTokens?: number;
                cacheReadTokens?: number;
                cacheWriteTokens?: number;
                reasoningTokens?: number;
              }
            | undefined;
          const slot = getStore().sessions[chatId];
          const responseExecutionId = resp.executionId ?? resp.sessionId;
          if (
            !slot ||
            !bindStillOwnsSessionSlot({
              cancelled: false,
              expectedExecutionId: responseExecutionId,
              slotExecutionId: slot.executionId,
              slotSessionId: slot.sessionId,
            })
          ) {
            // A territory revoke can settle an old prompt after a replacement
            // route (or no route) is already authoritative. Its usage/status
            // must not resurrect or mark that newer slot ready.
            return;
          }
          const wasCancelling = getStore().cancellingChats.has(chatId);
          const pendingCloudStop = isCloudWorkspace(slot.cwd) && !!slot.cloudStop;
          if (wasCancelling && !pendingCloudStop) getStore().setCancelling(chatId, false);
          const u = slot.usage;
          const nextUsage: AgentUsage = turnUsage
            ? {
                ...u,
                inputTokens: u.inputTokens + (turnUsage.inputTokens ?? 0),
                outputTokens: u.outputTokens + (turnUsage.outputTokens ?? 0),
                cachedReadTokens:
                  u.cachedReadTokens + (turnUsage.cacheReadTokens ?? 0),
                cachedWriteTokens:
                  u.cachedWriteTokens + (turnUsage.cacheWriteTokens ?? 0),
                thoughtTokens:
                  u.thoughtTokens + (turnUsage.reasoningTokens ?? 0),
              }
            : u;
          getStore().patchSession(chatId, {
            status: pendingCloudStop ? slot.status : "ready",
            error: pendingCloudStop ? slot.error : null,
            failure: pendingCloudStop ? slot.failure : null,
            lastStopReason: pendingCloudStop ? slot.lastStopReason : wasCancelling
              ? "cancelled"
              : resp.type === "AGENT_PROMPT_COMPLETE"
                ? resp.stopReason
                : null,
            activeTurnStartedAt: pendingCloudStop ? slot.activeTurnStartedAt : null,
            usage: nextUsage,
          });
          // Analytics: metadata only (model name, token counts, cost), never content.
          const promptResponse = resp.response as
            | {
                effectiveModel?: string;
                usage?: {
                  inputTokens?: number;
                  outputTokens?: number;
                  cacheReadTokens?: number;
                  cacheWriteTokens?: number;
                  reasoningTokens?: number;
                  totalCostUsd?: number;
                  accountingVersion?: 1;
                  costKind?: "estimated" | "reported";
                  perModel?: Array<{ model?: string }>;
                };
              }
            | undefined;
          const tu = promptResponse?.usage;
          const chatModel =
            useWorkspaceStore.getState().chats.find((c) => c.id === chatId)
              ?.model ?? null;
          // Do not fall back to perModel[0]: Claude sorts that list by cost for
          // the usage popover, so an expensive subagent would mis-attribute the
          // whole turn. Adapters that know a better model send effectiveModel.
          const effectiveModel = promptResponse?.effectiveModel ?? chatModel;
          const completedStopReason =
            resp.type === "AGENT_PROMPT_COMPLETE" ? resp.stopReason : undefined;
          const turnDurationMs = Date.now() - turnStartedAt;
          promptResult = {
            stopReason: completedStopReason,
            effectiveModel,
            inputTokens: tu?.inputTokens,
            outputTokens: tu?.outputTokens,
            cacheReadTokens: tu?.cacheReadTokens,
            cacheWriteTokens: tu?.cacheWriteTokens,
            reasoningTokens: tu?.reasoningTokens,
            costUsd: tu?.totalCostUsd,
          };
          trackAgentPromptCompleted({
            agentId: current.agentId!,
            chatId,
            stopReason: completedStopReason,
            durationMs: turnDurationMs,
            model: effectiveModel,
            inputTokens: tu?.inputTokens,
            outputTokens: tu?.outputTokens,
            costUsd: tu?.totalCostUsd,
          });
          trackAiGeneration({
            agentId: current.agentId!,
            model: effectiveModel,
            traceId: promptDiagnostics?.promptId,
            latencyMs: turnDurationMs,
            inputTokens: tu?.inputTokens,
            outputTokens: tu?.outputTokens,
            cacheReadTokens: tu?.cacheReadTokens,
            cacheWriteTokens: tu?.cacheWriteTokens,
            reasoningTokens: tu?.reasoningTokens,
            costUsd: tu?.totalCostUsd,
            accountingVersion: tu?.accountingVersion,
            costKind: tu?.costKind,
          });
        } catch (err) {
          if (!ownsPromptTurn()) return;
          // Same cancel-suppression as the AGENT_PROMPT_FAILED branch
          // above: the await chain may reject (timeout, transport-closed)
          // because the subprocess died from our SIGTERM, not from a
          // real fault. Don't surface as agent-error.
          if (stoppedByUser() || getStore().cancellingChats.has(chatId)) {
            settleStoppedSend();
            return;
          }
          if (abandonedCloudPrompt()) return;
          const failure = classifyRpcError({
            agentId: current.agentId!,
            stage: "prompt",
            error: err,
          });
          if (settleCloudPromptFailure(failure)) return;
          getStore().patchSession(chatId, {
            status: statusForFailure(failure),
            error: failure.message,
            failure,
          });
        }
      } finally {
        const terminalSlot = getStore().sessions[chatId];
        let ownsTerminalSlot = ownsPromptTurn();
        // Includes model refusals. Refresh only metadata; queued sends and the
        // saved model stay under their existing admission and user-intent gates.
        if (ownsTerminalSlot && !stoppedByUser()) refreshModelCatalog(chatId);
        const terminalPrompt =
          terminalSlot && lastUserPrompt(terminalSlot.messages);
        if (
          ownsTerminalSlot && !stoppedByUser() && terminalSlot?.failure &&
          terminalPrompt?.id === sentUserMessageId
        ) {
          const failedPrompt: AgentTextMessage = {
            ...terminalPrompt,
            recoveryFailure: {
              kind: terminalSlot.failure.kind,
              ...(terminalSlot.failure.providerCode ? { providerCode: terminalSlot.failure.providerCode } : {}),
              message: redactLogSecrets(terminalSlot.failure.message).slice(0, 8000),
            },
          };
          getStore().patchSession(chatId, {
            messages: terminalSlot.messages.map((message) =>
              message.id === failedPrompt.id ? failedPrompt : message,
            ),
          });
          persistAuthPrompt(chatId, failedPrompt);
        }
        if (
          ownsTerminalSlot && terminalSlot?.failure?.kind === "auth-required" &&
          terminalPrompt &&
          terminalSlot.agentId
        ) {
          const args = authPromptsRef.current.read(
            chatId,
            terminalSlot.agentId,
            terminalPrompt.id,
          );
          if (args) {
            const blocked = {
              ...terminalPrompt,
              authRecovery: { text: args[1] },
            };
            getStore().patchSession(chatId, {
              messages: terminalSlot.messages.map((m) =>
                m.id === blocked.id ? blocked : m,
              ),
            });
            persistAuthPrompt(chatId, blocked);
          }
        }
        const lifecycleCancelled = stoppedByUser();
        if (ownsTerminalSlot && !lifecycleCancelled && !requeuedBehindTurn && !cloudSend &&
            (promptInterruptedAfterOutput || terminalSlot?.failure || terminalSlot?.lastStopReason === "blocking_limit")) {
          pauseFailedQueueRef.current(chatId);
          // A lost transport may never deliver the native end that clears this timer.
          if (terminalSlot?.activeTurnStartedAt != null)
            getStore().patchSession(chatId, { activeTurnStartedAt: null });
        }
        // Release only this send's presentation owner. A newer native turn can
        // already be running (or settled) while this RPC is still retiring.
        const pendingOwner = sentUserMessageId ?? flushBubbleId;
        if (pendingOwner && getStore().pendingLocalTurns[chatId] === pendingOwner)
          getStore().setPendingLocalTurn(chatId, null);
        if (promptDiagnostics) {
          const terminal = getStore().sessions[chatId];
          const stopReason =
            promptResult?.stopReason ?? (ownsTerminalSlot ? terminal?.lastStopReason : undefined) ?? undefined;
          const cancelled = stopReason === "cancelled" || (!!cloudSendOwner && lifecycleCancelled) || requeuedBehindTurn;
          const healthy =
            ownsTerminalSlot &&
            !promptInterruptedAfterOutput &&
            (!cloudSendOwner || promptResult !== null) &&
            terminal?.status === "ready" &&
            !terminal.failure;
          trackAgentPromptFinished({
            promptId: promptDiagnostics.promptId,
            chatId,
            agentId: promptDiagnostics.agentId,
            outcome: cancelled
              ? "cancelled"
              : promptInterruptedAfterOutput
                ? "interrupted"
                : healthy
                  ? "completed"
                  : "failed",
            durationMs: Date.now() - promptDiagnostics.startedAt,
            retryCount: promptRetryCount,
            stopReason,
            effectiveModel: promptResult?.effectiveModel,
            inputTokens: promptResult?.inputTokens,
            outputTokens: promptResult?.outputTokens,
            cacheReadTokens: promptResult?.cacheReadTokens,
            cacheWriteTokens: promptResult?.cacheWriteTokens,
            reasoningTokens: promptResult?.reasoningTokens,
            costUsd: promptResult?.costUsd,
            failure:
              promptInterruptedAfterOutput ??
              (healthy ? null : cloudTerminalFailure ?? (ownsTerminalSlot ? terminal?.failure : null)),
          });
        }
        if (ownsTerminalSlot && getStore().sessions[chatId]?.status === "ready")
          authPromptsRef.current.delete(chatId);
        if (ownsTerminalSlot && recoveredLocalExecution && bridge &&
            getStore().sessions[chatId]?.sessionId === recoveredLocalExecution &&
            getStore().sessions[chatId]?.status !== "streaming") {
          // Fill a recovered stream gap before releasing the RPC lock, and
          // recheck ownership if a native successor arrives during the read.
          const ownsRecovery = () => ownsPromptTurn() && !stoppedByUser() &&
            getStore().sessions[chatId]?.sessionId === recoveredLocalExecution &&
            getStore().sessions[chatId]?.status !== "streaming";
          const applied = await backfillLocalPromptTranscript(bridge, {
            isCurrent: ownsRecovery,
            reconcile: async () => {
              await reconcileChatMessagesRef.current(chatId);
              return getStore().sessions[chatId]?.transcriptDirty === false;
            },
          });
          if (!applied && ownsRecovery()) pauseQueue(chatId, "reconnect");
          ownsTerminalSlot = ownsPromptTurn();
        }
        if (!ownsTerminalSlot) {
          if (sendingChatsRef.current.get(chatId) === sendOwner) sendingChatsRef.current.delete(chatId);
          // B may have finished while A still held the RPC lock. Its terminal
          // event could not drain C then; retry only the normal healthy drain,
          // never A's plan/failure cleanup on B's state.
          const settled = getStore().sessions[chatId];
          if (ownsPromptConversation() && (requeuedBehindTurn || (settled?.executionId ?? settled?.sessionId) === requestExecutionId) &&
              settled?.status === "ready") drainNextQueued(chatId);
        }
        if (ownsTerminalSlot) {
          if (sendingChatsRef.current.get(chatId) === sendOwner) sendingChatsRef.current.delete(chatId);
          // Drop a plan-review card stranded by a terminal turn (the adapter's
          // 30-minute auto-deny, or a turn that died mid-plan); its buttons would click
          // into a resolved gate. Real Allow/Deny gates are untouched.
          getStore().clearStrandedPlanReview(chatId);
          // A queued flush that bailed before committing keeps its greyed placeholder:
          // demote it to a normal bubble at the transcript end, keeping the user's text.
          if (flushBubbleId) {
            const slot = getStore().sessions[chatId];
            const ph = slot?.messages.find((m) => m.id === flushBubbleId);
            if (ph && ph.kind === "text" && ph.queued &&
                !sendQueueRef.current.get(chatId)?.some(entry => entry.bubbleId === flushBubbleId)) {
              getStore().patchSession(chatId, {
                messages: capUserAppend(
                  slot!.messages.filter((m) => m.id !== flushBubbleId),
                  {
                    ...ph,
                    queued: false,
                    queuedPresentation: undefined,
                    queuedEditable: undefined,
                  },
                  slot!.historyExpanded,
                ),
                ...(ph.queuedPresentation === "active-turn"
                  ? { activeTurnStartedAt: null }
                  : {}),
              });
            }
          }
          if (lifecycleCancelled) {
            // Stop preserved and paused follow-ups. A later explicit send may
            // have resumed them; the queue owns that choice, never this old turn.
            drainNextQueued(chatId);
          } else {
            settleSendQueue(chatId);
          }
          evictUnretainedTranscripts();
        }
      }
    },
    [
      bridge,
      getStore,
      drainNextQueued,
      resumeQueue,
      settleSendQueue,
      pauseQueue,
      evictUnretainedTranscripts,
      persistAuthPrompt,
      prepareForSend,
      cloudComputerV2,
      refreshModelCatalog,
      cloudPrompts,
      migrateCloudSends,
      listAgents,
    ],
  );
  sendPromptRef.current = sendPrompt;

  const beginCloudSendWait = useCallback((chatId: string) => {
    if (!cloudComputerV2 || sendQueueRef.current.isPaused(chatId)) return;
    const slot = getStore().sessions[chatId], target = parseCloudWorkspaceKey(slot?.cwd);
    const first = sendQueueRef.current.get(chatId)?.[0];
    if (!slot || !target || !first?.cloud || queueHeldRef.current.waits(chatId, first.bubbleId)) return;
    if (cloudPrompts.available(chatId)) { void handOverToCloud(chatId); return; }
    const startedAt = first.waitStartedAt ??= performance.now();
    const displayStartedAt = first.waitDisplayStartedAt ??= Date.now();
    first.failureLogId ??= crypto.randomUUID();
    const stopVersion = first.waitStopVersion ??= cloudWorkspaceStopVersion(target);
    const folder = slot.cwd, account = cloudCatalogGeneration();
    const workspaceBridge = bridge instanceof WorkspaceRuntimeClient ? bridge : null;
    let needsAdoption = workspaceBridge?.statusForWorkspace(folder) !== "connected";
    let generation = cloudWorkspaceDocument(target)?.generation.number;
    let phase: "admission" | "history" = "admission";
    const cancellation = cancelGeneration(cancelGenerationsRef.current, chatId);
    const current = () => cloudCatalogGeneration() === account && getStore().sessions[chatId]?.cwd === folder &&
      cancelGeneration(cancelGenerationsRef.current, chatId) === cancellation && !sendQueueRef.current.isPaused(chatId) &&
      sendQueueRef.current.get(chatId)?.[0]?.bubbleId === first.bubbleId;
    const readiness = () => {
      if (cloudWorkspaceStopVersion(target) !== stopVersion)
        throw new CloudWorkspaceWakeEndedError("Cloud workspace was stopped. Your messages are still queued. Try again.");
      const doc = cloudWorkspaceDocument(target);
      if (generation !== undefined && (!doc || doc.generation.number < generation && !isCloudWorkspaceLifecyclePending(doc)))
        throw new CloudSendWaitError("The workspace generation or access changed. Your messages are still queued. Try again.", "workspace_unavailable");
      if (doc?.deletedAt || ["archived", "archiving", "deleting", "deleted", "failed", "error"].includes(doc?.status ?? "") || doc?.error && doc.status !== "stopped")
        throw new CloudSendWaitError(doc?.error?.message ?? `The workspace is ${doc?.status}. Your messages are still queued.`,
          doc?.deletedAt || ["archived", "archiving", "deleting", "deleted"].includes(doc?.status ?? "") ? "workspace_archived" : "workspace_unavailable");
      if (doc && !doc.capabilities.canWrite) throw new CloudSendWaitError("You do not have permission to run agents in this workspace.", "workspace_unavailable");
      // Replacement and rollback progress belong to this undispatched row.
      generation = doc?.generation.number ?? generation;
      const ready = doc?.status === "ready" || doc?.status === "busy";
      const fresh = getStore().sessions[chatId];
      // An admitted follow-up still crosses the same admission/checkpoint
      // guards, but it is not a first-session readiness wait.
      const waitPhase = ready ? "sending" : "starting-workspace";
      if (fresh?.cloudSendWait?.state !== "waiting" || fresh.cloudSendWait.phase !== waitPhase ||
          fresh.cloudSendWait.turnId !== first.bubbleId || fresh.cloudSendWait.startedAt !== displayStartedAt)
        getStore().patchSession(chatId, { cloudSendWait: { state: "waiting", phase: waitPhase, turnId: first.bubbleId, startedAt: displayStartedAt } });
      // VM readiness and bridge readiness are independent. An idle tunnel
      // drop must not spend the agent's acceptance budget or lose this FIFO.
      const connected = workspaceBridge?.statusForWorkspace(folder) === "connected";
      if (!connected) needsAdoption = true;
      return ready && connected;
    };
    cloudSendWaitRef.current.start(chatId, {
      current,
      readiness,
      observe: changed => {
        const offCatalog = subscribeCloudWorkspaces(changed);
        const offBridge = workspaceBridge?.onWorkspaceStatusChange(folder!, changed);
        return () => { offCatalog(); offBridge?.(); };
      },
      budget: first.waitBudget ??= { elapsedMs: 0 },
      timeoutMs: 10_000,
      timeoutError: () => phase === "history"
        ? new CloudSendWaitError("Couldn't load chat history. Retry to send your message.", "history_unavailable")
        : new CloudSendWaitError("The agent didn't accept your message in time. Retry to send it.", "queued_timeout"),
      safetyTimeoutMs: 180_000 - (performance.now() - startedAt),
      safetyTimeoutError: () => new CloudSendWaitError("The workspace is still starting. Retry when it is ready.", "workspace_start_timeout"),
      attempt: async signal => {
        readiness();
        const preparing = sendQueueRef.current.get(chatId)?.[0];
        if (!preparing?.cloud) return false;
        await prepareForSend(chatId, preparing.wakeIntent ??= { id: crypto.randomUUID() });
        if (signal.aborted || !current()) return false;
        if (getStore().sessions[chatId]?.transcriptState !== "resident") {
          phase = "history";
          await hydrateCloudSendRef.current?.(chatId);
        }
        if (signal.aborted || !current()) return false;
        let fresh = getStore().sessions[chatId];
        // The first slot of a new chat names no agent; until the chat is opened with its machine ready, only the chat does.
        const agentId = fresh?.agentId ?? useWorkspaceStore.getState().chats.find(chat => chat.id === chatId)?.agentId;
        if (!fresh || !agentId) throw new CloudSendWaitError("Choose an agent to send these messages.");
        if (fresh.transcriptState !== "resident")
          throw new CloudSendWaitError("Couldn't load chat history. Retry to send your message.", "history_unavailable");
        phase = "admission";
        // A healthy-looking slot can belong to the connection that just
        // dropped. Re-adopt through normal ensureSession (never force-close a
        // provider turn) before dispatching the still-unsent message.
        if (needsAdoption && fresh.sessionId && fresh.status === "ready") {
          getStore().patchSession(chatId, { status: "reconnecting" });
          fresh = getStore().sessions[chatId]!;
        }
        needsAdoption = false;
        const env = chatComposerEnv(chatId, fresh.initialize);
        const park = sendAdmissionPark({ hasAgent: true, hasSession: !!fresh.sessionId, status: fresh.status,
          appliedChatEnvKey: fresh.appliedChatEnvKey, expectedEnvKey: env ? chatEnvDriftKey(env) : undefined });
        if (park || ["idle", "warming", "reconnecting", "failed", "auth-required"].includes(fresh.status)) {
          await ensureSessionRef.current?.(chatId, agentId, { cwd: fresh.cwd ?? undefined, env,
            ...executionActorForRecovery(fresh), ...(park === "drift-respawn" || fresh.status === "auth-required" ? { force: true } : {}) });
        }
        if (signal.aborted || !current()) return false;
        fresh = getStore().sessions[chatId];
        if (fresh?.failure && ["failed", "auth-required"].includes(fresh.status) && !isRecoverable(fresh.failure) &&
            fresh.failure.kind !== "lifecycle-superseded")
          throw new CloudSendWaitError(fresh.failure.advice ?? fresh.failure.message);
        if (fresh?.status !== "ready" && fresh?.status !== "streaming") return false;
        const head = sendQueueRef.current.get(chatId)?.[0];
        if (!head) return false;
        head.waitStartedAt ??= startedAt;
        if (head.cloudQueue) {
          const captured = head.cloudQueue, args = head.args;
          const payload = await captured.prepare(fresh.initialize?.agentCapabilities?.promptCapabilities?.image !== false);
          if (signal.aborted || !current() || sendQueueRef.current.get(chatId)?.[0] !== head || head.args !== args) return false;
          head.args = [chatId, payload.text, payload.displayText, payload.attachments, payload.bubbleAttachments, payload.segments, args[6]];
          const queuedSlot = getStore().sessions[chatId];
          if (queuedSlot) getStore().patchSession(chatId, { messages: queuedSlot.messages.map(message =>
            message.id === head.bubbleId && message.kind === "text" ? { ...message, attachments: payload.bubbleAttachments, segments: payload.segments } : message) });
        }
        if (hasPromptAttachmentReferences({ bubbleAttachments: head.args[4] }) && !(await refreshQueuedAttachments(chatId, head))) return false;
        // Admission/session/file work may outlive the first preparation. Check
        // the live peer/root again without creating another lifecycle intent.
        // A different queue head owns a new wake; the native checkpoint fence
        // still guards command submission even after this preparation returns.
        await prepareForSend(chatId, head.wakeIntent ??= { id: crypto.randomUUID() });
        return !signal.aborted && current() && !needsAdoption &&
          workspaceBridge?.statusForWorkspace(folder) === "connected" && sendQueueRef.current.get(chatId)?.[0] === head;
      },
      terminal: error => error instanceof CloudSendWaitError || error instanceof CloudWorkspaceWakeEndedError || error instanceof ControlPlaneError &&
        error.status >= 400 && error.status < 500 && ![408, 425, 429].includes(error.status),
      cancelPreparation: () => cloudSendPreparationRef.current.cancel(chatId),
      ready: () => {
        const head = sendQueueRef.current.get(chatId)?.[0];
        if (head?.cloud) head.prepared = true;
        getStore().patchSession(chatId, { cloudSendWait: undefined }); drainNextQueued(chatId);
      },
      failed: error => {
        pauseQueue(chatId, "send-failed");
        const agentId = getStore().sessions[chatId]?.agentId;
        const model = useWorkspaceStore.getState().chats.find(chat => chat.id === chatId)?.model ?? null;
        const head = sendQueueRef.current.get(chatId)?.[0];
        if (head && getStore().pendingLocalTurns[chatId] === head.bubbleId) {
          getStore().setPendingLocalTurn(chatId, null);
        }
        getStore().patchSession(chatId, { activeTurnStartedAt: null, cloudSendWait: { state: "failed", turnId: head?.bubbleId, message: redactLogSecrets(
          error instanceof Error ? error.message : "The agent could not become ready. Your messages are still queued.",
        ).slice(0, 1000) } });
        if (head) notifyAgentSendFailure({ folder, chatId, attemptId: head.queueEntryId ??= head.bubbleId, agentId, model, error,
          diagnosticAttemptId: head.failureLogId,
          reason: error instanceof CloudWorkspaceWakeEndedError || error instanceof CloudSendWaitError ? error.reason : undefined,
          onRetry: () => retryCloudQueuedPrompt(chatId, head, account, folder) });
      },
    });
  }, [bridge, cloudComputerV2, cloudPrompts, getStore, handOverToCloud, prepareForSend, drainNextQueued, pauseQueue, refreshQueuedAttachments, retryCloudQueuedPrompt]);
  beginCloudSendWaitRef.current = beginCloudSendWait;

  const cancel = useCallback<SessionsActions["cancel"]>(
    async (chatId) => {
      // First, before every early return including the bridge guard: a send still
      // awaiting a rebuild or resume has no session id to address a cancel at, so
      // recording the intent is a local counter bump.
      bumpCancelGeneration(cancelGenerationsRef.current, chatId);
      if (refuseRemoteSession(chatId, ...slotIdentities(getStore().sessions[chatId]))) return;
      // Stop publishes the entire received Local tail before marking it final.
      // The callback filters by exact chat and leaves cloud scheduling intact.
      flushLocalNotificationsRef.current(chatId);
      cloudSendPreparationRef.current.cancel(chatId);
      // Ready follow-ups prepare silently, without cloudSendWait presentation.
      // Their readiness flight is still cancelled by Stop.
      cloudSendWaitRef.current.cancel(chatId);
      const presentedStop = getStore().presentCloudStop(chatId);
      if (cloudPrompts.available(chatId)) {
        const legacy = cloudPromptHasLegacyActivity(getStore().sessions[chatId]);
        const account = cloudCatalogGeneration();
        const ownsPreparation = () => account === cloudCatalogGeneration() &&
          (!presentedStop || getStore().sessions[chatId]?.cloudStop?.operationId === presentedStop.operationId);
        // What an earlier Stop left waiting stays where it is.
        try { if (getStore().sessions[chatId]?.queuePauseReason !== "stop") await migrateCloudSends(chatId); } catch {
          if (presentedStop && ownsPreparation()) {
            getStore().rejectCloudStopPresentation(chatId, presentedStop.operationId);
            getStore().patchSession(chatId, { cloudStop: { ...presentedStop, state: "failed", preparing: false } });
          }
          return;
        }
        if (!ownsPreparation()) return;
        // Messages behind an edit didn't go along. They are stopped here.
        if (sendQueueRef.current.get(chatId)?.length) pauseQueue(chatId, "stop");
        await cloudPrompts.stop(chatId);
        if (!legacy) return;
      }
      const undispatched = getStore().sessions[chatId];
      const pendingSendId = undispatched?.cloudSendWait?.turnId;
      if (isCloudWorkspace(undispatched?.cwd) && !undispatched?.cloudStop && pendingSendId && !sendingChatsRef.current.has(chatId) &&
          undispatched.status !== "streaming" && !hasBackgroundAgentWork(undispatched) &&
          sendQueueRef.current.get(chatId)?.some(entry => entry.bubbleId === pendingSendId)) {
        // No prompt was dispatched. Stop pauses delivery; only explicit Remove
        // owns deletion. Keep the exact rich payload for an explicit Retry and
        // fence every late preparation before it can flush.
        pauseQueue(chatId, "stop");
        getStore().patchSession(chatId, { activeTurnStartedAt: null,
          cloudSendWait: { state: "failed", turnId: pendingSendId, message: "Stopped before sending. Retry when you're ready." } });
        const head = sendQueueRef.current.get(chatId)!.find(entry => entry.bubbleId === pendingSendId)!;
        notifyAgentSendFailure({ folder: undispatched.cwd, chatId, attemptId: head.queueEntryId ?? head.bubbleId,
          diagnosticAttemptId: head.failureLogId, reason: "user_stopped", agentId: undispatched.agentId });
        evictUnretainedTranscripts();
        return;
      }
      if (getStore().sessions[chatId]?.cloudSendWait) {
        getStore().patchSession(chatId, { cloudSendWait: undefined });
      }
      getStore().setPendingLocalTurn(chatId, null);
      // Stop pauses follow-ups, including messages whose steering receipt is
      // still pending. Keep their original payloads/order so they remain editable.
      pauseQueue(chatId, "stop");
      const pendingQ = sendQueueRef.current.get(chatId);
      const stoppedSlot = getStore().sessions[chatId];
      if (pendingQ?.length && stoppedSlot) {
        const activeIds = new Set(stoppedSlot.messages.filter((m) =>
          m.kind === "text" && m.queued &&
          cancelledQueuedMessageAction(m.queuedPresentation) === "preserve-as-turn",
        ).map((m) => m.id));
        sendQueueRef.current.set(chatId, pendingQ.filter((e) => !activeIds.has(e.bubbleId)));
        if (activeIds.size) getStore().patchSession(chatId, {
          messages: stoppedSlot.messages.map((m) => m.kind === "text" && activeIds.has(m.id)
            ? { ...m, queued: false, queuedPresentation: undefined, queuedEditable: undefined }
            : m),
        });
      }
      evictUnretainedTranscripts();
      const current = getStore().sessions[chatId];
      if (current && !isCloudWorkspace(current.cwd)) {
        getStore().patchSession(chatId, {
          ...loadedBackgroundTaskState(),
          // Only the owning adapter can confirm which commands survived Stop.
          ...((current.agentId === "claude" || current.agentId === "opencode") && hasRunningBackgroundCommand(current)
            ? { backgroundTasks: current.backgroundTasks } : {}),
          activeTurnStartedAt: null,
          lastStopReason: "cancelled",
        });
      }
      const cloudConversation = isCloudWorkspace(current?.cwd) && (current?.foregroundTurnId || current?.cloudStop ||
        current?.cloudPromptPending || current?.status === "reconnecting") ? parseCloudScopedId(chatId) : null;
      const originalRoute = current?.executionId ?? current?.sessionId;
      const currentExecutionId = originalRoute ??
        (cloudConversation ? cloudScopedId(cloudConversation, `conversation:${cloudConversation.id}`) : undefined);
      const cancellationAction = admissionCancellationAction({
        hasAgent: Boolean(current?.agentId),
        hasSession: Boolean(currentExecutionId),
        status: current?.status ?? "idle",
        admissionInFlight: ensureInFlightRef.current.has(chatId),
      });
      if (cancellationAction === "abort-admission" && current?.agentId) {
        // Stop the exact chat-scoped engine bind and release the renderer's
        // single-flight slot immediately. The old continuation is generation-
        // cancelled and identity-checked, so an immediate next Send can safely
        // install a fresh admission without waiting for (or being erased by)
        // the cancelled provider preparation.
        detachAdmissionFlight(
          chatId,
          ensureInFlightRef.current,
          loadFlightKeysRef.current,
          loadFlightAdoptOnlyRef.current,
        );
        getStore().patchSession(chatId, {
          status: "idle",
          error: null,
          failure: null,
          activeTurnStartedAt: null,
          lastStopReason: "cancelled",
          pendingPermission: null,
          pendingPermissions: [],
          pendingQuestions: [],
        });
        cancelStalledAdmission(current.agentId, chatId, { userStop: true });
        return;
      }
      if (!bridge || cancellationAction !== "cancel-session") return;
      if (!current?.agentId || !currentExecutionId) return;
      if (isCloudWorkspace(current.cwd)) {
        const turnId = current.foregroundTurnId ?? null, stopCwd = current.cwd, agentId = current.agentId;
        const account = cloudCatalogGeneration();
        const startedAt = current.activeTurnStartedAt;
        const operationId = current.cloudStop && current.cloudStop.turnId === turnId ? current.cloudStop.operationId : crypto.randomUUID();
        const existing = cloudStopsRef.current.get(chatId);
        if (existing?.operationId === operationId) { await existing.promise; return; }
        const ownsStop = () => {
          const slot = getStore().sessions[chatId];
          return cloudCatalogGeneration() === account && slot?.cwd === stopCwd && (slot.foregroundTurnId ?? null) === turnId && slot.cloudStop?.operationId === operationId &&
            (turnId !== null || (slot.executionId ?? slot.sessionId) === originalRoute && slot.activeTurnStartedAt === startedAt);
        };
        getStore().setCancelling(chatId, true);
        const recordedFailure = current.failure?.stage !== "cancel" ? current.failure : null;
        getStore().patchSession(chatId, { cloudStop: { operationId, turnId, state: "pending" }, error: recordedFailure?.message ?? null, failure: recordedFailure });
        const promise = (async () => {
          try {
            const response = await bridge.request({ type: "AGENT_CANCEL", agentId,
              executionId: currentExecutionId, sessionId: currentExecutionId, chatId, id: operationId }, { timeoutMs: 60_000 });
            const result = response.type === "WORKSPACE_RESPONSE" ? response.result : null;
            if (!result || typeof result !== "object" || !("conversationId" in result) || result.conversationId !== chatId ||
                !("state" in result) || !["succeeded", "failed", "cancelled"].includes(String(result.state)))
              throw new Error("Stop could not be confirmed");
            if (!ownsStop()) return false;
            const slot = getStore().sessions[chatId];
            const failure = slot.failure?.stage !== "cancel" ? slot.failure : null;
            const terminalFailure = failure ?? (result.state === "failed" ? {
              kind: "protocol-error" as const, stage: "prompt" as const, agentId, message: "The cloud turn failed.",
            } : null);
            if (turnId) getStore().recordCloudTurnEnd(chatId, turnId, { source: "native",
              status: terminalFailure ? "failed" : result.state === "cancelled" ? "cancelled" : "completed",
              stopReason: terminalFailure ? null : result.state === "cancelled" ? "cancelled" : slot.lastStopReason });
            getStore().setCancelling(chatId, false);
            getStore().patchSession(chatId, { ...loadedBackgroundTaskState(), cloudStop: undefined, cloudPromptPending: false,
              status: terminalFailure ? "failed" : "ready", error: terminalFailure?.message ?? null, failure: terminalFailure,
              lastStopReason: result.state === "cancelled" && !terminalFailure ? "cancelled" : slot.lastStopReason, activeTurnStartedAt: null,
              pendingPermission: null, pendingPermissions: [], pendingQuestions: [] });
            return true;
          } catch (error) {
            if (!ownsStop()) return false;
            const refused = definitiveCloudStopFailure(error);
            if (refused) getStore().rejectCloudStopPresentation(chatId, operationId);
            const message = refused ? "Stop was refused. Try Stop again." : "Stop could not be confirmed. Reconnect to check this turn.";
            const slot = getStore().sessions[chatId], failure = slot.failure?.stage !== "cancel" ? slot.failure : null;
            getStore().patchSession(chatId, { cloudStop: { operationId, turnId, state: refused ? "failed" : "unconfirmed" }, error: failure?.message ?? message,
              failure: failure ?? { kind: "transport-closed", stage: "cancel", agentId, message } });
            return false;
          } finally {
            if (cloudStopsRef.current.get(chatId)?.operationId === operationId) cloudStopsRef.current.delete(chatId);
          }
        })();
        cloudStopsRef.current.set(chatId, { operationId, promise });
        await promise;
        return;
      }
      // Optimistically ready for the next prompt. The flag suppresses the
      // AGENT_PROMPT_FAILED from the stopped subprocess's exit, which would
      // otherwise mark the chat failed.
      getStore().setCancelling(chatId, true);
      getStore().patchSession(chatId, {
        status: "ready",
        error: null,
        failure: null,
        lastStopReason: "cancelled",
        // No turn is active after a stop. The terminal turn_state clears this too,
        // but may never arrive, and the tail's elapsed timer anchors to it.
        activeTurnStartedAt: null,
        // The engine releases the gate on cancel; a leftover card would answer a dead
        // turn.
        pendingPermission: null,
        pendingPermissions: [],
        // Parked questions are dismissed engine-side too.
        pendingQuestions: [],
      });
      const stop = {
        type: "AGENT_CANCEL",
        agentId: current.agentId,
        executionId: currentExecutionId,
        sessionId: currentExecutionId,
      } as const;
      bridge.send(stop);
    },
    [bridge, getStore, cancelStalledAdmission, evictUnretainedTranscripts, pauseQueue, cloudPrompts, migrateCloudSends],
  );

  const recoverCloudPrompt = useCallback<SessionsActions["recoverCloudPrompt"]>(async (chatId, turnId, retry = false, resumeAs) => {
    if (resumeAs) {
      // A teammate's later message isn't among this person's receipts, so read the conversation again too.
      await reconcileChatMessagesRef.current(chatId);
      const slot = getStore().sessions[chatId];
      if (!cloudPrompts.available(chatId) || !slot || (lastUserPrompt(slot.messages, slot.leadingPrompt) ?? slot.leadingPrompt)?.id !== turnId) return true;
    }
    if (cloudPrompts.available(chatId)) return cloudPrompts.recover(chatId, turnId, retry, resumeAs);
    const original = getStore().sessions[chatId];
    if (!isCloudWorkspace(original?.cwd)) return false;
    if (!original?.agentId || !(bridge instanceof WorkspaceRuntimeClient))
      throw new Error("Reconnect to check this cloud command before retrying.");
    const account = cloudCatalogGeneration(), generation = cancelGeneration(cancelGenerationsRef.current, chatId);
    const current = () => {
      const slot = getStore().sessions[chatId];
      return cloudCatalogGeneration() === account && cancelGeneration(cancelGenerationsRef.current, chatId) === generation &&
        slot?.cwd === original.cwd && slot.agentId === original.agentId &&
        (!slot.foregroundTurnId || slot.foregroundTurnId === turnId) &&
        (lastUserPrompt(slot.messages, slot.leadingPrompt) ?? slot.leadingPrompt)?.id === turnId;
    };
    if (!current() || original.cloudStop) return true;
    const response = await bridge.recoverCloudPrompt(chatId, turnId, original.agentId);
    if (!current() || getStore().sessions[chatId]?.cloudStop) return true;
    if (response === null) return false;
    if ((response.type !== "AGENT_PROMPT_COMPLETE" && response.type !== "AGENT_PROMPT_FAILED") ||
        !("chatId" in response) || response.chatId !== chatId || "turnId" in response && response.turnId && response.turnId !== turnId)
      throw new Error("The original cloud command result could not be confirmed.");
    // Recovery can finish before the ordered transcript catches up. Reconcile
    // that same chat without creating another execution or user message.
    await reconcileChatMessagesRef.current(chatId);
    if (!current() || getStore().sessions[chatId]?.cloudStop) return true;
    const failure = response.type === "AGENT_PROMPT_FAILED"
      ? failureFromAgentError({ ...response, message: response.error } as unknown as AgentErrorMessage, "prompt") : null;
    getStore().patchSession(chatId, { status: failure ? statusForFailure(failure) : "ready", error: failure?.message ?? null,
      failure, cloudPromptPending: false, activeTurnStartedAt: null,
      lastStopReason: response.type === "AGENT_PROMPT_COMPLETE" ? response.stopReason : null });
    return true;
  }, [bridge, getStore, cloudPrompts]);

  const cloudAnswersRef = useRef(new Set<string>());
  const cloudPlanAnswersRef = useRef(new Map<string, "approve" | "reject">());
  const resolveCloudPlanReview = useCallback<SessionsActions["resolveCloudPlanReview"]>((chatId, id, decision) => {
    const generation = cloudCatalogGeneration();
    const current = () => {
      const slot = getStore().sessions[chatId];
      return cloudCatalogGeneration() === generation && slot && (!slot.cloudStop || slot.cloudStop.state === "failed") &&
        slot.transcriptState === "resident" && readParkedCloudPlan(slot.cwd, slot.messages)?.id === id;
    };
    const key = JSON.stringify([generation, chatId, id]);
    if (!current()) return;
    const pending = cloudPlanAnswersRef.current.get(key);
    if (pending) {
      if (pending !== decision) toast.error("Another answer for this plan is awaiting confirmation.", { id: `cloud-answer-${key}` });
      return;
    }
    cloudPlanAnswersRef.current.set(key, decision);
    const text = decision === "approve" ? "Approved the plan" : "Rejected the plan";
    let accepted = false;
    void cloudPrompts.send(chatId, { text }, { planReview: { id, decision }, accepted: () => { accepted = true; } })
      .then(() => {
        if (!accepted) throw new Error("The workspace couldn't confirm your answer. Try again.");
      })
      .catch((error: unknown) => {
        if (current()) toast.error("Couldn't send your answer", {
          description: error instanceof Error ? error.message : "The workspace couldn't confirm your answer. Try again.",
          id: `cloud-answer-${key}`,
        });
      })
      .finally(() => { cloudPlanAnswersRef.current.delete(key); });
  }, [cloudPrompts, getStore]);

  const answerCloudInteraction = useCallback((
    chatId: string,
    slot: AgentSessionState,
    reply: Parameters<NonNullable<typeof bridge>["request"]>[0] & { chatId?: string; executionId?: string },
    answerId: string,
    isPending: (slot: AgentSessionState) => boolean,
    accepted: (legacy: boolean) => void,
  ) => {
    const generation = cloudCatalogGeneration();
    const key = JSON.stringify([generation, chatId, reply.executionId, answerId]);
    if (cloudAnswersRef.current.has(key)) return;
    const current = () => {
      const latest = getStore().sessions[chatId];
      return latest && latest.cwd === slot.cwd && latest.sessionId === slot.sessionId &&
        latest.executionId === slot.executionId && cloudCatalogGeneration() === generation ? latest : undefined;
    };
    cloudAnswersRef.current.add(key);
    void (async () => {
      const needsReceipt = bridge?.supportsEngineCapability(CLOUD_ANSWER_RECEIPTS_FEATURE, slot.cwd ?? undefined) === true;
      try {
        if (!bridge || !reply.chatId || !reply.executionId) throw new Error("Cloud answer route is unavailable");
        if (needsReceipt) {
          const receipt = await bridge.request(reply, ANSWER_ACK_TIMEOUT_MS);
          if (receipt.type !== "WORKSPACE_RESPONSE" || receipt.op !== reply.type ||
              (receipt.result as { accepted?: boolean } | null)?.accepted !== true)
            throw new Error("Cloud answer was not accepted");
        } else if (bridge.send(reply) === false && reply.type === "AGENT_QUESTION_RESPONSE") {
          throw new Error("Cloud answer was not sent");
        }
      } catch {
        const latest = current();
        if (!latest || !(isPending(latest) || readParkedCloudPlan(latest.cwd, latest.messages)?.id === answerId)) return;
        toast.error("Couldn't send your answer", {
          description: "The workspace couldn't confirm your answer. Try again.",
          id: `cloud-answer-${key}`,
        });
        return;
      } finally {
        cloudAnswersRef.current.delete(key);
      }
      if (current()) accepted(!needsReceipt);
    })();
  }, [bridge, getStore]);

  const respondToPermission = useCallback<
    SessionsActions["respondToPermission"]
  >(
    (chatId, response, onAccepted) => {
      const current = getStore().sessions[chatId];
      const pending = current?.pendingPermission;
      if (!pending) return;
      if (refuseRemoteSession(chatId, ...slotIdentities(current), ...executionIdentities(pending.request))) return;
      const reply = {
        type: "AGENT_PERMISSION_RESPONSE",
        ...cloudReplyOwnership(current.cwd, chatId, pending.request),
        permissionId: pending.permissionId,
        response,
      } as const;
      const accepted = () => {
        const permissionOutcome = response.outcome;
        trackAgentPermissionDecided({
          chatId,
          agentId: current.agentId ?? "unknown",
          decision:
            permissionOutcome.outcome === "selected"
              ? (pending.request.options.find(
                  (option) => option.optionId === permissionOutcome.optionId,
                )?.kind ?? "selected_unknown")
              : permissionOutcome.outcome,
          toolKind: pending.request.toolCall?.kind,
        });
        promptActivityRef.current.get(chatId)?.();
        getStore().settlePendingPermission(chatId, pending.permissionId);
        onAccepted?.();
      };
      if (isCloudWorkspace(current.cwd)) {
        answerCloudInteraction(chatId, current, reply, pending.permissionId,
          slot => slot.pendingPermission?.permissionId === pending.permissionId ||
            slot.pendingPermissions.some(item => item.permissionId === pending.permissionId), accepted);
        return;
      }
      if (bridge?.send(reply)) accepted();
    },
    [answerCloudInteraction, bridge, getStore],
  );

  const respondToQuestion = useCallback<SessionsActions["respondToQuestion"]>(
    (chatId, response, options) => {
      const current = getStore().sessions[chatId];
      const head = current?.pendingQuestions?.[0];
      if (!head || !bridge) return;
      if (refuseRemoteSession(chatId, ...slotIdentities(current), ...executionIdentities(head.request))) return;
      const cloud = isCloudWorkspace(current.cwd);
      const queueOptionalAnswer = () => {
        if (head.request.blocking || response.outcome.outcome !== "answered") return;
        // Async asks have no native RPC resolver. Persist the reply through
        // the ordinary prompt queue, then steer only the entry it created.
        const answer = questionFallbackPrompt(head.request, response.outcome);
        void deliverOptionalAnswer({
          queued: () => sendQueueRef.current.get(chatId) ?? [],
          send: () => { void sendPromptRef.current?.(chatId, answer); },
          // An answer Claude didn't wait for is no Send now: its commands stay where they are.
          steer: (bubbleId) => steerQueuedRef.current?.(chatId, bubbleId, false, undefined, false),
          drain: () => drainNextQueued(chatId),
        });
      };
      // URL/OAuth elicitation is a trusted UI action. Perform it from the
      // renderer that received the user's explicit choice, never from the
      // contained provider or a headless/cloud engine. shellOpenUrl validates
      // again in Electron main; browser-only clients use a noopener window.
      for (const url of externalUrlsForQuestionResponse(
        head.request,
        response,
      )) {
        void shellOpenUrl(url).catch((error) => {
          sayInCorner({ red: true, title: "Page didn’t open", details: error instanceof Error ? error.message : undefined, main: { label: "Copy link", onClick: () => void copyToClipboardWithFallback(url) } }, () => toast.error("Couldn't open the authorization page", {
            description: error instanceof Error ? error.message : String(error),
          }));
        });
      }
      const reply = {
        type: "AGENT_QUESTION_RESPONSE",
        ...cloudReplyOwnership(current.cwd, chatId, head.request),
        questionId: head.questionId,
        response,
        // Vendor-id fallback: lets the adapter settle the ask even when its
        // questionId went stale (replay / session rebuild minted a fresh one
        // while this client deduped and kept the original).
        nativeRequestId: head.request.nativeRequestId,
      } as const;
      const accepted = (settleHere: boolean) => {
        queueOptionalAnswer();
        trackAgentQuestionAnswered({
          chatId,
          agentId: current.agentId ?? "unknown",
          outcome: response.outcome.outcome,
          source: head.request.source,
          questionCount: head.request.questions.length,
          blocking: head.request.blocking,
        });
        promptActivityRef.current.get(chatId)?.();
        if (!settleHere) return;
        // Preserve the answer in the read-only transcript and dequeue only this question.
        const toolCallId = head.request.toolCallId;
        if (toolCallId) getStore().stampQuestionAnswer(chatId, toolCallId, buildQuestionStamp(head.request, response.outcome));
        const latest = getStore().sessions[chatId];
        if (latest) getStore().patchSession(chatId, {
          pendingQuestions: latest.pendingQuestions.filter(q => q.questionId !== head.questionId),
        });
      };
      if (cloud) {
        answerCloudInteraction(chatId, current, reply, head.questionId,
          slot => slot.pendingQuestions.some(item => item.questionId === head.questionId), accepted);
        return;
      }
      if (bridge.send(reply) === false) {
        toast.error("Couldn't send your answer", {
          description: "The workspace couldn't confirm your answer. Try again.",
          id: `answer-${head.questionId}`,
        });
        return;
      }
      accepted(true);

      // Recover a lost answer invisibly. The engine echoes AGENT_QUESTION_SETTLED
      // after resolving the parked promise, so no echo means the answer never
      // landed. Miss 1 re-sends it; miss 2 releases the stuck turn and delivers the
      // answer as the next prompt. Only engines that stamp expiresAt also echo;
      // older ones would look stuck on every healthy answer.
      if (
        options?.deliveryWatchdog === false ||
        typeof head.request.expiresAt !== "number"
      ) {
        return;
      }
      const questionId = head.questionId;
      const answeredAt = Date.now();
      const armWatchdog = () => {
        const prevTimer = answerAcksRef.current.get(questionId);
        if (prevTimer) clearTimeout(prevTimer);
        const timer = setTimeout(() => {
          answerAcksRef.current.delete(questionId);
          const slot = getStore().sessions[chatId];
          // Turn already over (finished / cancelled / crashed) — the missing
          // echo doesn't matter anymore.
          if (!slot || slot.status !== "streaming") return;
          // Echo-lost-but-answer-landed guard: if the agent visibly resumed
          // (any timeline activity after the answer), the answer WAS
          // delivered and only the receipt went missing — do nothing.
          const progressed = slot.messages.some(
            (m) =>
              (m as { updatedAt?: number }).updatedAt !== undefined &&
              (m as { updatedAt: number }).updatedAt > answeredAt + 500,
          );
          if (progressed) return;
          if (!retriedAnswersRef.current.has(questionId)) {
            // Miss 1 — silent re-send over the (hopefully healed) socket.
            retriedAnswersRef.current.add(questionId);
            bridge.send(reply);
            armWatchdog();
            return;
          }
          // Miss 2 — the blocking channel is gone. Deliver the answer the
          // guaranteed way: stop the parked turn, send it as a prompt.
          retriedAnswersRef.current.delete(questionId);
          sayInChat(chatId, notes.CAME_LATE, () => toast.warning("Answer didn't reach the agent", {
            description:
              "Delivering it as a message instead — no action needed.",
          }));
          void (async () => {
            try {
              await cancel(chatId);
            } catch {
              /* best-effort — the send below still lands as the next turn */
            }
            try {
              await sendPromptRef.current?.(
                chatId,
                questionFallbackPrompt(head.request, response.outcome),
              );
            } catch {
              /* sendPrompt errors surface via session.error */
            }
          })();
        }, ANSWER_ACK_TIMEOUT_MS);
        answerAcksRef.current.set(questionId, timer);
      };
      armWatchdog();
    },
    [answerCloudInteraction, bridge, getStore, cancel, drainNextQueued],
  );

  // Browser-origin and Browser consequence approvals park the provider
  // before another pipe command can report the revoked lease. Settle
  // only that Browser question; never cancel or steer the whole turn.
  const dismissBrowserApproval = useCallback(
    (chatId: string) => {
      const head = getStore().sessions[chatId]?.pendingQuestions?.[0];
      if (head && questionRequestIsBrowserApproval(head.request)) {
        respondToQuestion(
          chatId,
          { outcome: { outcome: "dismissed" } },
          // Scoped Browser Stop must never fall through the generic answer
          // recovery path, whose final fallback intentionally interrupts the
          // whole turn. The native Browser lease is already revoked here.
          { deliveryWatchdog: false },
        );
      }
    },
    [getStore, respondToQuestion],
  );

  const stopBrowserUse = useCallback<SessionsActions["stopBrowserUse"]>(
    async (chatId, browserSessionId) => {
      let stopError: unknown;
      try {
        await nativeInvoke("browser_session_stop", { browserSessionId });
      } catch (error) {
        stopError = error;
      } finally {
        dismissBrowserApproval(chatId);
      }
      if (stopError) throw stopError;
    },
    [dismissBrowserApproval],
  );

  // The page's control bar and Esc inside the page stop the agent in main.
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void nativeListen<{ conversationId?: unknown }>(
      "browser-agent-stopped",
      (event) => {
        if (typeof event?.conversationId === "string") {
          dismissBrowserApproval(event.conversationId);
        }
      },
    ).then((dispose) => {
      if (disposed) dispose();
      else unlisten = dispose;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [dismissBrowserApproval]);

  const setMode = useCallback<SessionsActions["setMode"]>(
    async (chatId, modeId) => {
      // Before the optimistic mode flip and AGENT_SET_MODE.
      if (refuseRemoteSession(chatId, ...slotIdentities(getStore().sessions[chatId]))) return;
      if (!bridge) return;
      const current = getStore().sessions[chatId];
      if (!current?.agentId || !current.sessionId) return;
      // Optimistic flip; engine echoes back via AGENT_MODE_CHANGED or AGENT_ERROR.
      const previousModeId = current.currentModeId;
      const request = permissionModeChangesRef.current.begin(chatId, current.executionId ?? current.sessionId);
      const stillOwnsMode = () => {
        const slot = getStore().sessions[chatId];
        return request.owns(slot?.executionId ?? slot?.sessionId) && slot?.currentModeId === modeId;
      };
      const refused = (reply?: AgentErrorMessage) => {
        if (!stillOwnsMode()) return;
        getStore().patchSession(chatId, { currentModeId: previousModeId });
        const refusal = modeRefusal(isCloudWorkspace(current.cwd), reply), still = current.availableModes?.find((mode) => mode.id === previousModeId)?.name;
        sayInChat(chatId, notes.optionNotChanged("Permissions", still, isCloudWorkspace(current.cwd) ? refusal : undefined, () => setModeAgainRef.current?.(chatId, modeId)), () => toast.error(refusal));
      };
      getStore().patchSession(chatId, { currentModeId: modeId });
      // No timeline row for a mode switch: the toggle already shows the mode. The
      // engine round trip confirms or reverts the flip above.
      try {
        const resp = await bridge.request<
          AgentModeChangedMessage | AgentErrorMessage
        >(
          {
            type: "AGENT_SET_MODE",
            agentId: current.agentId,
            executionId: current.executionId ?? current.sessionId,
            sessionId: current.sessionId,
            modeId,
          },
          10_000,
        );
        if (resp.type === "AGENT_ERROR") refused(resp);
        else forgetNote(chatId, "option");
      } catch {
        refused();
      } finally {
        request.finish();
      }
    },
    [bridge, getStore],
  );
  setModeAgainRef.current = setMode;

  const openBoundaryPort = useCallback<SessionsActions["openBoundaryPort"]>(
    async (chatId, portId) => {
      if (refuseRemoteSession(chatId, ...slotIdentities(getStore().sessions[chatId]))) throw remoteUnavailableError();
      if (!bridge) throw new Error("Engine not connected");
      const slot = getStore().sessions[chatId];
      if (!slot?.executionId || !slot.agentId) {
        throw new Error("This session is not ready for previews.");
      }
      const response = await bridge.request<
        AgentBoundaryPortOpenedMessage | AgentErrorMessage
      >(
        {
          type: "AGENT_OPEN_BOUNDARY_PORT",
          agentId: slot.agentId,
          executionId: slot.executionId,
          portId,
        },
        10_000,
      );
      if (response.type === "AGENT_ERROR") {
        throw new Error(response.message || "The preview could not be opened.");
      }
      const current = getStore().sessions[chatId];
      if (
        current?.executionId !== response.executionId ||
        response.portId !== portId
      ) {
        throw new Error("The preview changed while it was opening.");
      }
      if (
        !Number.isSafeInteger(response.expiresAt) ||
        response.expiresAt <= Date.now()
      ) {
        throw new Error("preview admission expiry is invalid");
      }
      return {
        url: response.url,
        admissionUrl: response.admissionUrl,
        expiresAt: response.expiresAt,
      };
    },
    [bridge, getStore],
  );

  const setModel = useCallback<SessionsActions["setModel"]>(
    (chatId, model) => {
      if (refuseRemoteSession(chatId, ...slotIdentities(getStore().sessions[chatId]))) return;
      if (!bridge || !model) return;
      const current = getStore().sessions[chatId];
      // Only for a live session: apply the persisted model for the next turn
      // without a rebuild. Adapters without live model selection ignore it.
      if (!current?.agentId || !current.sessionId) return;
      bridge.send({
        type: "AGENT_SET_MODEL",
        agentId: current.agentId,
        executionId: current.executionId ?? current.sessionId,
        sessionId: current.sessionId,
        model,
      });
    },
    [bridge, getStore],
  );

  const compactContext = useCallback<SessionsActions["compactContext"]>(
    (chatId) => {
      if (refuseRemoteSession(chatId, ...slotIdentities(getStore().sessions[chatId]))) return;
      if (!bridge) return;
      const current = getStore().sessions[chatId];
      // Only meaningful for a LIVE session with native compaction support
      // (Codex RPC, Claude turnless /compact, or Cursor summarize).
      // Fire-and-forget: the
      // "Compacting.." → "Context compacted" row streams back through the
      // normal session-update path.
      if (!current?.agentId || !current.sessionId) return;
      bridge.send({
        type: "AGENT_COMPACT",
        agentId: current.agentId,
        executionId: current.executionId ?? current.sessionId,
        sessionId: current.sessionId,
      });
    },
    [bridge, getStore],
  );

  const stopBackgroundTask = useCallback<SessionsActions["stopBackgroundTask"]>(
    async (chatId, taskId) => {
      if (refuseRemoteSession(chatId, ...slotIdentities(getStore().sessions[chatId]))) return;
      if (!bridge) throw new Error("Engine not connected");
      const current = getStore().sessions[chatId];
      if (!taskId || !current?.agentId || !current.sessionId) return;
      const response = await bridge.request<WorkspaceResponseMessage | AgentErrorMessage>(
        {
          type: "AGENT_STOP_BACKGROUND_TASK",
          agentId: current.agentId,
          executionId: current.executionId ?? current.sessionId,
          sessionId: current.sessionId,
          taskId,
        },
        30_000,
      );
      if (response.type === "AGENT_ERROR") throw new Error(response.message || "The task could not be stopped.");
    },
    [bridge, getStore],
  );

  const updateConfig = useCallback<SessionsActions["updateConfig"]>(
    (chatId) => {
      // Before AGENT_UPDATE_CONFIG and the appliedChatEnvKey stamp.
      if (refuseRemoteSession(chatId, ...slotIdentities(getStore().sessions[chatId]))) return;
      if (!bridge) return;
      const current = getStore().sessions[chatId];
      // Only for a live session: apply the persisted config for the next turn
      // without a rebuild (Codex also updates its active turn's effort and Fast).
      // Without a session, it applies at the next creation.
      if (!current?.agentId || !current.sessionId) return;
      // Config thread (carrying model/effort/fast/dirs/permissionMode) lives in
      // the workspace store, not the sessions store that `getStore` snapshots.
      const chat = useWorkspaceStore
        .getState()
        .chats.find((c) => c.id === chatId);
      if (!chat) return;
      // Build the env with the same encoder and initialize data as session creation:
      // sendPrompt's reconcile compares against envForChat(chat, initialize), and a
      // mismatch would read as drift and close-resume the provider needlessly.
      const env = envForChat(chat, current.initialize);
      bridge.send({
        type: "AGENT_UPDATE_CONFIG",
        agentId: current.agentId,
        executionId: current.executionId ?? current.sessionId,
        sessionId: current.sessionId,
        env,
      });
      // Stamp the env as applied only when the agent applies config live; the
      // gateway silently ignores AGENT_UPDATE_CONFIG otherwise, and a stale key is
      // what makes sendPrompt respawn once at send time.
      if (!agentAppliesConfigLive(current.agentId)) return;
      getStore().patchSession(chatId, {
        appliedChatEnvKey: chatEnvDriftKey(env),
      });
    },
    [bridge, getStore],
  );

  const setConfigOption = useCallback<SessionsActions["setConfigOption"]>(
    async (chatId, configId, value) => {
      if (refuseRemoteSession(chatId, ...slotIdentities(getStore().sessions[chatId]))) return;
      try {
        await changeSessionConfigOption(bridge, getStore, chatId, configId, value);
      } finally {
        drainNextQueued(chatId);
      }
    },
    [bridge, getStore, drainNextQueued],
  );

  const setGoal = useCallback<SessionsActions["setGoal"]>(
    async (chatId, update) => {
      if (refuseRemoteSession(chatId, ...slotIdentities(getStore().sessions[chatId]))) throw remoteUnavailableError();
      if (!bridge) throw new Error("Engine not connected");
      const current = getStore().sessions[chatId];
      if (!current?.agentId || !current.sessionId) {
        throw new Error("The agent session is not ready.");
      }
      const response = await bridge.request<
        AgentGoalChangedMessage | AgentErrorMessage
      >(
        {
          type: "AGENT_GOAL_SET",
          origin: "user",
          agentId: current.agentId,
          executionId: current.executionId ?? current.sessionId,
          sessionId: current.sessionId,
          update,
        },
        30_000,
      );
      if (response.type === "AGENT_ERROR") throw new Error(response.message);
      getStore().applyGoalSnapshot(
        chatId,
        response.executionId ?? response.sessionId,
        response.goal,
      );
      if (!response.goal) throw new Error("The agent did not return a goal.");
      return response.goal;
    },
    [bridge, getStore],
  );

  const clearGoal = useCallback<SessionsActions["clearGoal"]>(
    async (chatId) => {
      if (refuseRemoteSession(chatId, ...slotIdentities(getStore().sessions[chatId]))) throw remoteUnavailableError();
      if (!bridge) throw new Error("Engine not connected");
      const current = getStore().sessions[chatId];
      if (!current?.agentId || !current.sessionId) return;
      const response = await bridge.request<
        AgentGoalChangedMessage | AgentErrorMessage
      >(
        {
          type: "AGENT_GOAL_CLEAR",
          origin: "user",
          agentId: current.agentId,
          executionId: current.executionId ?? current.sessionId,
          sessionId: current.sessionId,
        },
        30_000,
      );
      if (response.type === "AGENT_ERROR") throw new Error(response.message);
      getStore().applyGoalSnapshot(
        chatId,
        response.executionId ?? response.sessionId,
        null,
      );
    },
    [bridge, getStore],
  );

  const retrySafetyReview = useCallback<SessionsActions["retrySafetyReview"]>(
    async (chatId, retryId) => {
      if (refuseRemoteSession(chatId, ...slotIdentities(getStore().sessions[chatId]))) throw remoteUnavailableError();
      if (!bridge) throw new Error("Engine not connected");
      const current = getStore().sessions[chatId];
      if (!current?.agentId || !current.sessionId) {
        throw new Error("The agent session is not ready.");
      }
      const response = await bridge.request<
        AgentSafetyReviewRetriedMessage | AgentErrorMessage
      >(
        {
          type: "AGENT_RETRY_SAFETY_REVIEW",
          agentId: current.agentId,
          executionId: current.executionId ?? current.sessionId,
          sessionId: current.sessionId,
          retryId,
        },
        30_000,
      );
      if (response.type === "AGENT_ERROR") throw new Error(response.message);
    },
    [bridge, getStore],
  );
  // The bridge-notification flush is declared above these callbacks, so it
  // reaches them through refs (provider-reported effort adoption → live push).
  useEffect(() => {
    setModelRef.current = setModel;
    updateConfigRef.current = updateConfig;
  }, [setModel, updateConfig]);

  /** Whether the queue has let a message go for good. Those of a handover that are not on their way yet haven't. */
  const onItsWay = useCallback((chatId: string, messageId: string) => sendQueueRef.current.isSending(chatId, messageId) &&
    !cloudHandoffRef.current.mayChange(chatId, messageId), []);
  const removeQueued = useCallback<SessionsActions["removeQueued"]>(
    (chatId, messageId) => {
      const current = getStore().sessions[chatId];
      // The queue also presents a dispatched prompt until its agent accepts it.
      // Removing that row cannot retire the command or authorize a replacement.
      if (current?.cloudPromptPending && current.foregroundTurnId === messageId && isCloudWorkspace(current.cwd)) return false;
      if (onItsWay(chatId, messageId)) return false;
      // Drop the pending queued send (by its placeholder bubble id) before
      // it flushes, and remove the greyed bubble from the transcript.
      const q = sendQueueRef.current.get(chatId);
      if (q?.find((e) => e.bubbleId === messageId)?.steerRequest) return false;
      const removedCloudHead = q?.[0]?.cloud && q[0].bubbleId === messageId;
      if (removedCloudHead) {
        cloudSendWaitRef.current.cancel(chatId); cloudSendPreparationRef.current.cancel(chatId);
        getStore().patchSession(chatId, { cloudSendWait: undefined });
      }
      if (q) {
        const filtered = q.filter((e) => e.bubbleId !== messageId);
        if (filtered.length > 0) sendQueueRef.current.set(chatId, filtered);
        else {
          sendQueueRef.current.delete(chatId);
          if (getStore().sessions[chatId]?.cloudSendWait) {
            cloudSendWaitRef.current.cancel(chatId); cloudSendPreparationRef.current.cancel(chatId);
            getStore().patchSession(chatId, { cloudSendWait: undefined });
          }
        }
      }
      const slot = getStore().sessions[chatId];
      if (slot) {
        getStore().patchSession(chatId, {
          messages: slot.messages.filter((m) => m.id !== messageId),
          ...(isCloudWorkspace(slot.cwd) ? { transcriptState: slot.transcriptState,
            transcriptPresentation: slot.transcriptPresentation, transcriptDirty: slot.transcriptDirty } : {}),
        });
      }
      evictUnretainedTranscripts();
      if (removedCloudHead) beginCloudSendWaitRef.current?.(chatId);
      return true;
    },
    [getStore, evictUnretainedTranscripts, onItsWay],
  );

  /** However an edit ended, what waited for it goes on. A stopped queue stays stopped, and a handover under way goes on
   *  by itself. A closed tab takes the message along, or it would go out with its old words. One whose queue wasn't
   *  read back since the restart sends nothing, and keeps both until it is opened again. */
  const queuedEditsChanged = useCallback((next: Pick<WorkspaceState, "chats" | "queuedEdits">, previous: Pick<WorkspaceState, "chats" | "queuedEdits">): void => {
    if (next.chats !== previous.chats) for (const { id, archived } of next.chats) {
      const edit = archived && next.queuedEdits[id];
      if (edit && (localQueueReadRef.current.has(id) || !isLocalQueueChat(id))) returnQueuedEdit(id, removeQueued(id, edit.messageId));
    }
    if (next.queuedEdits === previous.queuedEdits) return;
    for (const [chatId, edit] of Object.entries(previous.queuedEdits)) {
      if (next.queuedEdits[chatId]?.messageId === edit.messageId || !next.chats.some(chat => chat.id === chatId)) continue;
      if (!cloudPrompts.available(chatId)) drainNextQueued(chatId);
      else if (!sendQueueRef.current.isPaused(chatId)) void handOverToCloud(chatId);
    }
  }, [cloudPrompts, drainNextQueued, handOverToCloud, isLocalQueueChat, removeQueued]);
  useEffect(() => useWorkspaceStore.subscribe(queuedEditsChanged), [queuedEditsChanged]);

  const takeBackQueued = useCallback<SessionsActions["takeBackQueued"]>((chatId, messageId, edit) => {
    void cloudPrompts.takeBack(chatId, messageId, edit);
  }, [cloudPrompts]);

  const getQueuedDraft = useCallback<SessionsActions["getQueuedDraft"]>((chatId, messageId) =>
    sendQueueRef.current.get(chatId)?.find(entry => entry.bubbleId === messageId)?.cloudQueue?.draft, []);

  const editQueued = useCallback<SessionsActions["editQueued"]>(
    (chatId, messageId, payload) => {
      if (onItsWay(chatId, messageId)) return false;
      const text = payload.text.trim();
      const hasAttachments =
        (payload.attachments?.length ?? 0) > 0 ||
        (payload.bubbleAttachments?.length ?? 0) > 0 ||
        (payload.segments?.length ?? 0) > 0;
      // Empty edits are a no-op — use removeQueued to cancel a pending send.
      // Attachment-only edits are valid and must replace the queued payload.
      if (!text && !hasAttachments) return false;
      const q = sendQueueRef.current.get(chatId);
      if (q?.find((e) => e.bubbleId === messageId)?.steerRequest) return false;
      if (!q?.some((e) => e.bubbleId === messageId)) return false;
      const displayText = payload.displayText ?? text;
      // Replace the pending send's full payload, built by the normal send pipeline.
      // An edited message is user-authored, so no autoAction carries over.
      sendQueueRef.current.set(
        chatId,
        q.map((e) =>
          e.bubbleId === messageId
            ? {
                ...e,
                ...(e.cloud ? { prepared: false, cloudQueue: payload.cloudQueue } : {}),
                args: [
                  e.args[0],
                  text,
                  displayText,
                  payload.attachments,
                  payload.bubbleAttachments,
                  payload.segments,
                ] as Parameters<SessionsActions["sendPrompt"]>,
              }
            : e,
        ),
      );
      // Reflect the edit in the queued placeholder bubble (the card row).
      // Attachments/segments are replaced WHOLESALE — an edit that removed
      // the last attachment must clear the stale chip row too.
      const slot = getStore().sessions[chatId];
      if (slot) {
        getStore().patchSession(chatId, {
          messages: slot.messages.map((m) =>
            m.id === messageId && m.kind === "text"
              ? {
                  ...m,
                  text: displayText,
                  attachments:
                    payload.bubbleAttachments &&
                    payload.bubbleAttachments.length > 0
                      ? payload.bubbleAttachments
                      : undefined,
                  segments:
                    payload.segments && payload.segments.length > 0
                      ? payload.segments
                      : undefined,
                }
              : m,
          ),
          ...(isCloudWorkspace(slot.cwd) ? { transcriptState: slot.transcriptState,
            transcriptPresentation: slot.transcriptPresentation, transcriptDirty: slot.transcriptDirty } : {}),
        });
      }
      return true;
    },
    [getStore, onItsWay],
  );

  const holdQueue = useCallback<SessionsActions["holdQueue"]>((chatId) => {
    queueHeldRef.current.add(chatId);
  }, []);

  const releaseQueue = useCallback<SessionsActions["releaseQueue"]>(
    (chatId) => {
      queueHeldRef.current.delete(chatId, "edit");
      // The turn may have settled while the queue was parked (the finally
      // skipped its drain) — pick the flush back up if the chat is idle.
      drainNextQueued(chatId);
      evictUnretainedTranscripts();
    },
    [drainNextQueued, evictUnretainedTranscripts],
  );

  const syncQueuedOrder = useCallback((chatId: string) => {
    const slot = getStore().sessions[chatId];
    if (!slot) return;
    const messages = queuedMessagesInSendOrder(slot.messages, sendQueueRef.current.get(chatId) ?? []);
    if (messages !== slot.messages) getStore().patchSession(chatId, {
      messages,
      ...(isCloudWorkspace(slot.cwd) ? { transcriptState: slot.transcriptState,
        transcriptPresentation: slot.transcriptPresentation, transcriptDirty: slot.transcriptDirty } : {}),
    });
  }, [getStore]);

  const prioritizeQueued = useCallback((chatId: string, messageId: string) => {
    sendQueueRef.current.prioritize(chatId, messageId);
    syncQueuedOrder(chatId);
  }, [syncQueuedOrder]);

  const reorderQueued = useCallback<SessionsActions["reorderQueued"]>((chatId, messageId, beforeId) => {
    const queue = sendQueueRef.current;
    const head = queue.get(chatId)?.[0];
    const entry = queue.get(chatId)?.find(item => item.bubbleId === messageId);
    if (!head || !entry || entry.steerRequest || queue.isSending(chatId, messageId) ||
        !queue.move(chatId, messageId, beforeId)) return false;
    syncQueuedOrder(chatId);
    const next = queue.get(chatId)![0]!;
    // A cloud readiness wait belongs to the head. Restart it for the message
    // that now sends first, keeping its clock and budget continuous.
    if (head.cloud && next !== head && next.cloud && getStore().sessions[chatId]?.cloudSendWait?.state === "waiting") {
      cloudSendWaitRef.current.cancel(chatId); cloudSendPreparationRef.current.cancel(chatId);
      next.waitStartedAt = head.waitStartedAt; next.waitDisplayStartedAt = head.waitDisplayStartedAt;
      next.waitBudget = head.waitBudget; next.waitStopVersion = head.waitStopVersion; next.failureLogId = head.failureLogId;
      head.waitStartedAt = undefined; head.waitDisplayStartedAt = undefined; head.waitBudget = undefined;
      head.waitStopVersion = undefined; head.wakeIntent = undefined; head.failureLogId = undefined;
      getStore().patchSession(chatId, { cloudSendWait: undefined });
      beginCloudSendWaitRef.current?.(chatId);
    }
    return true;
  }, [getStore, syncQueuedOrder]);

  const steerQueued = useCallback<SessionsActions["steerQueued"]>(
    async (chatId, messageId, explicit, prepareAttachments, sendNow = true) => {
      if (refuseRemoteSession(chatId, ...slotIdentities(getStore().sessions[chatId]))) return false;
      if (!bridge) return false;
      const q = sendQueueRef.current.get(chatId);
      const entry = q?.find((e) => e.bubbleId === messageId);
      if (!entry) return false;
      const restoring = entry.receiptOnly && !explicit;
      let slot = getStore().sessions[chatId];
      if (entry.cloud && !entry.steerRequest && cloudPrompts.available(chatId)) {
        // The cloud took over while this message waited behind an edit or after Stop. It goes there first.
        if (!sendQueueRef.current.isSending(chatId, messageId)) {
          entry.steer = slot?.status === "streaming" && providerFollowUpPolicy(slot) !== "queue";
          prioritizeQueued(chatId, messageId);
          resumeQueue(chatId);
        }
        // Its own edit ends right after this call.
        await Promise.resolve();
        return await handOverToCloud(chatId) && !sendQueueRef.current.get(chatId)?.some(item => item.bubbleId === messageId);
      }
      if (entry.cloud && slot?.cloudSendWait) {
        if (slot.cloudSendWait.state === "failed") {
          for (const queued of q ?? []) if (queued.cloud) { queued.waitStartedAt = undefined; queued.waitDisplayStartedAt = undefined; queued.waitBudget = undefined; queued.waitStopVersion = undefined; queued.wakeIntent = undefined; queued.failureLogId = undefined; }
          resumeQueue(chatId); beginCloudSendWaitRef.current?.(chatId);
        }
        return true;
      }
      if (!slot?.agentId || sessionOptionsBlockSend(slot) ||
          (slot.status === "streaming" && providerFollowUpPolicy(slot) === "queue")) return false;

      if (sendQueueRef.current.isSending(chatId, messageId)) return true;
      if (!entry.cloud && !entry.steerRequest && prepareAttachments) {
        const generation = cancelGeneration(cancelGenerationsRef.current, chatId);
        const args = entry.args;
        const ownsPreparation = () => {
          const current = getStore().sessions[chatId];
          return sendQueueRef.current.get(chatId)?.includes(entry) === true && entry.args === args &&
            !cancelledSince(cancelGenerationsRef.current, chatId, generation) &&
            current?.cwd === slot.cwd && current?.agentId === slot.agentId &&
            (current?.executionId ?? current?.sessionId) === (slot.executionId ?? slot.sessionId);
        };
        sendQueueRef.current.claim(chatId, messageId);
        markQueuedDelivery(chatId, messageId, "sending");
        try {
          const payload = await prepareAttachments({ attachments: args[3], bubbleAttachments: args[4], segments: args[5] });
          if (!ownsPreparation()) return false;
          entry.args = [...args];
          entry.args[3] = payload.attachments;
          entry.args[4] = payload.bubbleAttachments;
          entry.args[5] = payload.segments;
          const current = getStore().sessions[chatId]!;
          getStore().patchSession(chatId, { messages: current.messages.map(message =>
            message.kind === "text" && message.id === messageId
              ? { ...message, attachments: payload.bubbleAttachments, segments: payload.segments }
              : message) });
        } catch {
          return false;
        } finally {
          sendQueueRef.current.release(chatId, messageId);
          if (sendQueueRef.current.get(chatId)?.includes(entry)) markQueuedDelivery(chatId, messageId, undefined);
        }
      }
      if (entry.cloud && !entry.prepared && !entry.steerRequest) {
        // A cloud draft normally encodes at FIFO dispatch. Send now must run
        // that same preparation for this exact row before native steering.
        const generation = cancelGeneration(cancelGenerationsRef.current, chatId);
        const executionId = slot.executionId ?? slot.sessionId;
        const cwd = slot.cwd;
        const agentId = slot.agentId;
        const account = cloudCatalogGeneration();
        const ownsPreparation = () => {
          const current = getStore().sessions[chatId];
          return sendQueueRef.current.get(chatId)?.includes(entry) === true &&
            !cancelledSince(cancelGenerationsRef.current, chatId, generation) &&
            cloudCatalogGeneration() === account && current?.agentId === agentId &&
            current?.cwd === cwd && (current?.executionId ?? current?.sessionId) === executionId;
        };
        sendQueueRef.current.claim(chatId, messageId);
        markQueuedDelivery(chatId, messageId, "sending");
        try {
          await prepareForSend(chatId, entry.wakeIntent ??= { id: crypto.randomUUID() });
          if (!ownsPreparation()) return false;
          if (entry.cloudQueue) {
            const args = entry.args;
            const payload = await entry.cloudQueue.prepare(slot.initialize?.agentCapabilities?.promptCapabilities?.image !== false);
            if (!ownsPreparation() || entry.args !== args) return false;
            entry.args = [chatId, payload.text, payload.displayText, payload.attachments, payload.bubbleAttachments, payload.segments, args[6]];
          }
          if (hasPromptAttachmentReferences({ bubbleAttachments: entry.args[4] }) &&
              !(await refreshQueuedAttachments(chatId, entry))) return false;
          // Files may have outlived the initial admission. Reuse its wake
          // identity while rechecking the account, owner and live connection.
          await prepareForSend(chatId, entry.wakeIntent);
          if (!ownsPreparation()) return false;
          entry.prepared = true;
          slot = getStore().sessions[chatId]!;
          getStore().patchSession(chatId, { messages: slot.messages.map(message =>
            message.kind === "text" && message.id === messageId
              ? { ...message, attachments: entry.args[4], segments: entry.args[5] }
              : message) });
        } catch {
          if (ownsPreparation()) pauseQueue(chatId, "send-failed");
          return false;
        } finally {
          sendQueueRef.current.release(chatId, messageId);
          if (sendQueueRef.current.get(chatId)?.includes(entry)) markQueuedDelivery(chatId, messageId, undefined);
        }
      }
      const currentSlot = getStore().sessions[chatId];
      if (!slot.agentId || sessionOptionsBlockSend(currentSlot) ||
          (currentSlot?.status === "streaming" && providerFollowUpPolicy(currentSlot) === "queue")) return false;
      const sendNowAction = queuedSendNowAction({
        status: slot.status,
        hasLocalSend: sendingChatsRef.current.has(chatId),
      });
      if (!restoring && slot.status !== "streaming")
        prioritizeQueued(chatId, messageId);
      if (
        !entry.steerRequest &&
        (sendNowAction === "flush" ||
          (sendQueueRef.current.isPaused(chatId) &&
            slot.status !== "streaming"))
      ) {
        resumeQueue(chatId);
        if (queueHeldRef.current.waits(chatId, messageId) && sendQueueRef.current.claim(chatId, messageId)) {
          // Its own edit is saved, and ends right after this call. Until then nothing else may go.
          await Promise.resolve();
          sendQueueRef.current.release(chatId, messageId);
        }
        if (
          !sendingChatsRef.current.has(chatId) &&
          !queueHeldRef.current.waits(chatId, messageId) &&
          sendQueueRef.current.canDrain(chatId) &&
          slot.status !== "warming"
        ) {
          return flushQueuedPrompt(chatId, entry, true, explicit);
        } else drainNextQueued(chatId);
        return true;
      }
      if (!entry.steerRequest && sendNowAction === "wait") return false;
      if (!slot.sessionId && !entry.steerRequest) return false;
      if (!restoring) resumeQueue(chatId);
      const generation = cancelGeneration(cancelGenerationsRef.current, chatId);
      const stoppedLocalSteer = () => !isCloudWorkspace(slot.cwd) &&
        cancelledSince(cancelGenerationsRef.current, chatId, generation);
      // A request whose reply was lost is retried with this SAME identity. The
      // engine's receipt ledger returns its outcome without injecting again.
      const retryingReceipt = entry.steerRequest != null;
      const route = entry.steerRequest ?? {
        agentId: slot.agentId,
        sessionId: slot.executionId ?? slot.sessionId!,
        attemptId: crypto.randomUUID(),
        turnId: activeProviderTurnId(slot.messages, messageId),
      };
      sendQueueRef.current.claim(chatId, messageId);
      markQueuedDelivery(chatId, messageId, "sending");
      const ownsEntry = () =>
        sendQueueRef.current.get(chatId)?.includes(entry) === true;
      // A lost receipt must retry its original attempt even if its file has
      // since moved. New attempts refresh before acquiring a delivery identity.
      if (!entry.steerRequest && hasPromptAttachmentReferences({ bubbleAttachments: entry.args[4] })) {
        try {
          if (!(await refreshQueuedAttachments(chatId, entry)) ||
              cancelledSince(cancelGenerationsRef.current, chatId, generation)) return false;
        } catch (error) {
          if (ownsEntry() && !stoppedLocalSteer()) {
            pauseQueue(chatId, "send-failed");
            // The message stays queued, so Retry is its Send now.
            sayNotSent(chatId, notes.queuedNotSent(error, solves(chatId, "send-now", () => steerQueuedRef.current?.(chatId, messageId, true))), () => toast.error("Queued message wasn't sent", backgroundChatToast(chatId, {
              description: error instanceof Error ? error.message : String(error),
              action: { label: "Retry", onClick: () => void steerQueuedRef.current?.(chatId, messageId, true) },
            })));
          }
          return false;
        } finally {
          sendQueueRef.current.release(chatId, messageId);
          if (ownsEntry()) markQueuedDelivery(chatId, messageId, undefined);
          if (stoppedLocalSteer()) drainNextQueued(chatId);
        }
        const current = getStore().sessions[chatId];
        if (!ownsEntry() || current?.status !== "streaming" ||
            (current.executionId ?? current.sessionId) !== route.sessionId) {
          drainNextQueued(chatId);
          return false;
        }
        sendQueueRef.current.claim(chatId, messageId);
        markQueuedDelivery(chatId, messageId, "sending");
      }
      const [
        ,
        text,
        displayText,
        attachments,
        bubbleAttachments,
        segments,
        autoAction,
      ] = entry.args;
      // Same wire shape sendPrompt builds — minus the /add-dir notice, which
      // is a next-real-prompt one-shot and shouldn't burn on a steer.
      const prompt: ContentBlock[] = [
        { type: "text", text },
        ...(attachments ?? []),
      ];
      const bubble: AgentPromptBubble | undefined =
        (segments && segments.length > 0) ||
        (bubbleAttachments && bubbleAttachments.length > 0) ||
        autoAction != null ||
        (displayText != null && displayText !== text)
          ? {
              ...(displayText != null ? { displayText } : {}),
              ...(segments && segments.length > 0 ? { segments } : {}),
              ...(bubbleAttachments && bubbleAttachments.length > 0
                ? { attachments: bubbleAttachments }
                : {}),
              ...(autoAction != null ? { autoAction } : {}),
            }
          : undefined;
      let steeredTurnId: string | undefined;
      try {
        if (!retryingReceipt) {
          const modeSelection = awaitComposerMode(bridge, chatId);
          if (modeSelection) {
            await modeSelection;
            const current = getStore().sessions[chatId];
            if (!ownsEntry() || cancelledSince(cancelGenerationsRef.current, chatId, generation) ||
                current?.status !== "streaming" ||
                (current.executionId ?? current.sessionId) !== route.sessionId) return false;
          }
        }
        if (route.agentId === "codex") {
          const sibling = sendQueueRef.current.get(chatId)?.find(other => other !== entry &&
            other.steerRequest?.sessionId === route.sessionId && other.steerRequest.turnId === route.turnId);
          entry.steerBatch = sibling?.steerBatch ?? Symbol();
        }
        entry.steerRequest = route;
        if (!retryingReceipt && route.agentId === "codex") saveLocalQueue(chatId);
        const wireBubble = withoutQueueSkillMetadata(bubble);
        const resp = await bridge.request<
          AgentSteeredMessage | AgentErrorMessage
        >(
          {
            type: "AGENT_STEER",
            agentId: route.agentId,
            executionId: route.sessionId,
            sessionId: route.sessionId,
            prompt,
            userMessageId: messageId,
            attemptId: route.attemptId,
            ...(entry.receiptOnly ? { receiptOnly: true } : {}),
            ...(sendNow ? { sendNow } : {}),
            ...(wireBubble ? { bubble: wireBubble } : {}),
          },
          // This receipt waits for native consumption, which can take longer
          // than a control RPC while a tool is running. Keep the request alive
          // until the provider settles it (including Stop/disposal); an actual
          // disconnect still rejects and preserves the attempt for safe retry.
          { timeoutMs: 0 },
        );
        if (!ownsEntry()) return false;
        if (resp.type === "AGENT_ERROR") {
          // A first-attempt admission rejection is safe to edit. Rejecting a
          // receipt retry says nothing about the original delivery, so retain
          // its identity and uncertainty across access/admission failures.
          if (!retryingReceipt) delete entry.steerRequest;
          if (!stoppedLocalSteer()) pauseQueue(chatId, entry.steerRequest ? "unconfirmed" : "send-failed");
          return false;
        }
        delete entry.steerRequest;
        delete entry.receiptOnly;
        const outcome = resp.outcome ?? "delivered";
        if (outcome === "queued") {
          // Native steering was declined: honor Send now at the next turn
          // boundary. A Stop during delivery retains the original FIFO order.
          const promote = !restoring && !cancelledSince(cancelGenerationsRef.current, chatId, generation);
          if (entry.steerBatch) {
            // Move overlapping sends together. Moving each reply to the
            // front independently reverses them when the turn finishes.
            if (promote) {
              const queue = sendQueueRef.current.get(chatId)!;
              sendQueueRef.current.set(chatId, [
                ...queue.filter(row => row.steerBatch === entry.steerBatch),
                ...queue.filter(row => row.steerBatch !== entry.steerBatch),
              ]);
            }
            syncQueuedOrder(chatId);
          } else if (promote) prioritizeQueued(chatId, messageId);
          return true;
        }
        // A transport failure after submission can leave delivery uncertain.
        // Preserve that stopped attempt in the transcript, never auto-resend it.
        if (
          outcome === "interrupted" &&
          !cancelledSince(cancelGenerationsRef.current, chatId, generation)
        ) {
          pauseQueue(chatId, "unconfirmed");
          sayInChat(chatId, notes.NOT_SURE_SENT, () => toast.error("Couldn’t confirm message delivery", {
            description:
              "The instruction remains in this conversation. Review it before sending again.",
          }));
        }
        steeredTurnId =
          (resp.type === "AGENT_STEERED" ? resp.turnId : undefined) ??
          route.turnId;
      } catch {
        // The engine may still be delivering. Keep the request identity and
        // pause instead of turning an unknown acknowledgement into a duplicate.
        if (ownsEntry() && !stoppedLocalSteer()) pauseQueue(chatId, entry.steerRequest ? "unconfirmed" : "send-failed");
        return false;
      } finally {
        if (ownsEntry()) {
          sendQueueRef.current.release(chatId, messageId);
          markQueuedDelivery(
            chatId,
            messageId,
            entry.steerRequest ? "unconfirmed" : undefined,
          );
          // Deferred so a delivered row is removed before FIFO can inspect it.
          queueMicrotask(() => drainNextQueued(chatId));
        }
      }
      const remaining = sendQueueRef.current
        .get(chatId)
        ?.filter((e) => e !== entry);
      if (remaining) sendQueueRef.current.set(chatId, remaining);
      // The optimistic bubble is already visible. Confirm it in place so an
      // ACK cannot move it past output received during native consumption.
      const fresh = getStore().sessions[chatId];
      const ph = fresh?.messages.find((m) => m.id === messageId);
      if (fresh && ph && ph.kind === "text") {
        getStore().patchSession(chatId, {
          messages: fresh.messages.map(message => message === ph ? {
              ...withoutQueueSkillMetadata(ph),
              queued: false,
              queuedDelivery: undefined,
              queuedPresentation: undefined,
              queuedEditable: undefined,
              ...(steeredTurnId ? { steeredTurnId } : {}),
            } : message),
        });
      }
      return true;
    },
    [
      bridge,
      cloudPrompts,
      getStore,
      handOverToCloud,
      drainNextQueued,
      pauseQueue,
      resumeQueue,
      markQueuedDelivery,
      saveLocalQueue,
      refreshQueuedAttachments,
      flushQueuedPrompt,
      prepareForSend,
      prioritizeQueued,
      syncQueuedOrder,
    ],
  );

  steerQueuedRef.current = steerQueued;

  const reset = useCallback<SessionsActions["reset"]>(
    (chatId) => {
      prebindDirtySessionsRef.current.delete(chatId);
      clearPrebindGoalSnapshotsForChat(prebindGoalSnapshotsRef.current, chatId);
      prebindBackgroundTasksRef.current.clearChat(chatId);
      pendingHydratesRef.current.delete(chatId);
      invalidateTranscriptRequest(hydrateInFlightRef.current, chatId);
      invalidateTranscriptRequest(reconcileInFlightRef.current, chatId);
      transcriptRereadsRef.current.forget(chatId);
      sendQueueRef.current.delete(chatId);
      discardLocalQueueRef.current(chatId);
      queueHeldRef.current.delete(chatId);
      flushBubbleRef.current.delete(chatId);
      authPromptsRef.current.delete(chatId);
      turnProducedOutputRef.current.delete(chatId);
      announcedDirsRef.current.delete(chatId);
      promptActivityRef.current.delete(chatId);
      cancelGenerationsRef.current.delete(chatId);
      getStore().removeSession(chatId);
      // A reset transcript must not repaint from the Local cache.
      localTranscriptCache.forget(chatId);
      cloudTranscriptCache.forget(chatId);
      forgetFreshLocalChat(chatId);
      // Drop on-disk transcript too so a "reset" really starts clean.
      void persistClearChat(chatId).catch((err) => {
        console.warn("[Zeros agent-history] reset clear failed:", err);
      });
    },
    [getStore],
  );

  // Re-window a chat whose transcript changed on another device, independent of
  // live routing, which drops updates for unopened chats. Skips a chat streaming
  // here and no-ops when the window matches, so every nudge can call it.
  const reconcileChatMessages = useCallback(
    (chatId: string): Promise<void> => {
      if (!chatId) return Promise.resolve();
      const cloud = parseCloudScopedId(chatId);
      if (cloud && !canBackgroundSyncCloudWorkspace(cloud)) return Promise.resolve();
      const existingRequest = reconcileInFlightRef.current.get(chatId);
      if (existingRequest) return existingRequest;
      if (cloud && transcriptRereadsRef.current.waiting(chatId)) return Promise.resolve();
      let retryAfterChange = false, readFailed = false, retryDelay = 0;
      // The change notices this read can show: those counted before it starts.
      const generation = transcriptRereadsRef.current.started(chatId);
      // Assigned immediately after declaration; `let` is required because the
      // request's post-await race guard compares against its own identity.
      let request!: Promise<void>;
      // eslint-disable-next-line prefer-const
      request = (async () => {
        const store = getStore();
        const slot = store.sessions[chatId];
        if (!slot) return; // not open here → hydrates fresh when opened
        const cache = transcriptCacheFor(chatId, slot.cwd);
        const cacheEpoch = cache?.epoch;
        if (slot.transcriptState !== "resident") {
          // A DB_CHANGED nudge for an evicted chat must not pull its payload
          // back into memory. Preserve a conservative durable-history hint so
          // close can never discard a remotely-started Untitled chat; the exact
          // answer replaces it on the next retained hydrate.
          if (!slot.transcriptDirty || !slot.hasTranscript) {
            store.patchSession(chatId, {
              transcriptDirty: true,
              hasTranscript: true,
            });
          }
          return;
        }
        if (slot.status === "streaming") {
          // The live turn here is canonical. Only a cloud relay reconnect leaves a gap in it: repair that once, and only
          // on screen. A hidden chat keeps the gap and repairs when the catch-up reads it on screen.
          if (!cloud || !transcriptRereadsRef.current.streamGapOwed(chatId) || !cloudCatchUpRef.current?.onScreen(chatId)) return;
          try {
            const page = await persistMessageWindow(chatId, HYDRATE_WINDOW);
            if (cache?.epoch !== cacheEpoch || !isCurrentTranscriptRequest(reconcileInFlightRef.current, chatId, request)) return;
            const fresh = getStore().sessions[chatId];
            if (!fresh || fresh.transcriptState !== "resident") return;
            // The turn's run became known during the read, as with the first message after opening: the gap is still owed,
            // and nothing else asks for it before the turn ends.
            if (fresh.executionId !== slot.executionId || fresh.sessionId !== slot.sessionId) { retryAfterChange = true; return; }
            // The turn ended during the read: the normal read replaces the transcript.
            if (fresh.status !== "streaming") { retryAfterChange = true; return; }
            transcriptRereadsRef.current.streamGapRepaired(chatId);
            // A cut during the turn is replaced when the turn ends.
            if ((page.historyState?.revision ?? 0) !== (fresh.transcriptHistoryState?.revision ?? 0)) return;
            const merged = mergeStreamingWindow(fresh.messages, reconcileHistoryMessages(page.messages), new Set(fresh.cloudOutbox?.rows.map(row => row.id)));
            if (merged !== fresh.messages) getStore().setSession(chatId, { ...fresh, messages: merged, transcriptPresentation: null });
          } catch (err) {
            readFailed = true;
            retryDelay = cloudRetryAfterMs(err);
            if (!retryableCloudRequest(err)) console.warn("[Zeros agent-history] stream repair failed:", err);
          }
          return;
        }
        try {
          const page = await persistMessageWindow(chatId, HYDRATE_WINDOW);
          if (cache?.epoch !== cacheEpoch) return;
          const windowed = reconcileHistoryMessages(page.messages);
          // The committed deck may have evicted this chat while the DB request
          // was in flight. Eviction deletes the exact request identity; never
          // let a late result resurrect the payload.
          if (
            !isCurrentTranscriptRequest(
              reconcileInFlightRef.current,
              chatId,
              request,
            )
          ) {
            return;
          }
          const fresh = getStore().sessions[chatId];
          if (fresh && fresh.transcriptState !== "resident") {
            getStore().patchSession(chatId, {
              transcriptDirty: true,
              hasTranscript: true,
            });
            return;
          }
          if (!fresh || !canApplyTranscriptRead(slot, fresh)) {
            retryAfterChange = Boolean(fresh && fresh.transcriptState === "resident" && fresh.status !== "streaming");
            return;
          }
          if (cloud && !canReplaceCloudTranscript(fresh, page)) return;
          // An idle chat's read covers any gap its live stream had.
          if (cloud) transcriptRereadsRef.current.streamGapRepaired(chatId);
          const cur = fresh.messages;
          const historyReplaced = cloud && (fresh.transcriptReplacementPending || (page.historyState?.revision ?? 0) > (fresh.transcriptHistoryState?.revision ?? 0));
          // Merge the engine's authoritative window into the local slot: keep
          // scrolled-up history, drop a remotely-truncated tail, and don't let a
          // transient empty read wipe the slot. See mergeWindowedTail.
          const merged: AgentMessage[] = cloud && (page.complete || historyReplaced)
            ? retainMessageReferences(cur, windowed) : mergeWindowedTail(cur, windowed);
          // Local queued bubbles exist only in this renderer until they send.
          // A history read must not hide one whose payload is still queued.
          const waiting = cloud ? undefined : new Set((sendQueueRef.current.get(chatId) ?? []).map(entry => entry.bubbleId));
          const kept = waiting?.size ? cur.filter(message => message.kind === "text" && message.queued && waiting.has(message.id) &&
            !merged.some(row => row.id === message.id)) : [];
          const next = kept.length ? [...merged, ...kept] : merged;
          const hasTranscript = next.some(message => message.kind !== "text" || !message.queued);
          const leadingPrompt = next[0]?.id === windowed[0]?.id ? page.leadingPrompt ?? null : fresh.leadingPrompt;
          const leadingChanged = !messageSnapshotsEqual(fresh.leadingPrompt ? [fresh.leadingPrompt] : [], leadingPrompt ? [leadingPrompt] : []);
          if (messageSnapshotsEqual(cur, next)) {
            if (fresh.transcriptDirty || leadingChanged || cloud && (page.source !== fresh.transcriptSource ||
                page.complete && fresh.hasTranscript !== hasTranscript || historyReplaced)) {
              getStore().patchSession(chatId, { transcriptDirty: false, transcriptState: "resident", transcriptPresentation: null,
                ...(leadingChanged ? { leadingPrompt } : {}), transcriptContentSignatures: undefined,
                ...(cloud ? { transcriptHistoryState: page.historyState ?? fresh.transcriptHistoryState, transcriptReplacementPending: false } : {}),
                ...(cloud && (page.complete || historyReplaced) ? { hasTranscript } : {}),
                ...(page.source === "worker" || page.source === "control-plane" ? { transcriptSource: page.source } : {}) });
            }
            return;
          }
          getStore().setSession(chatId, {
            ...fresh,
            messages: next,
            // The window owns the front only when it replaced it; scrolled-up
            // history above the anchor keeps its own derived opening.
            leadingPrompt: leadingChanged ? leadingPrompt : fresh.leadingPrompt,
            transcriptState: "resident",
            transcriptPresentation: null,
            transcriptContentSignatures: undefined,
            transcriptDirty: false,
            ...(cloud ? { hasTranscript, transcriptHistoryState: page.historyState ?? fresh.transcriptHistoryState, transcriptReplacementPending: false } : {}),
            ...(page.source === "worker" || page.source === "control-plane" ? { transcriptSource: page.source } : {}),
          });
        } catch (err) {
          readFailed = true;
          if (cloud) retryDelay = cloudRetryAfterMs(err);
          if (!cloud || !retryableCloudRequest(err)) console.warn("[Zeros agent-history] message reconcile failed:", err);
        }
      })().finally(() => {
        const current = isCurrentTranscriptRequest(reconcileInFlightRef.current, chatId, request);
        releaseTranscriptRequest(reconcileInFlightRef.current, chatId, request);
        if (current) {
          // A failure hands the next attempt to the paced timer; a success clears only what it could have shown.
          if (readFailed) transcriptRereadsRef.current.failed(chatId, () => void Promise.resolve().then(() => reconcileChatMessagesRef.current(chatId)).catch(() => {}), retryDelay);
          else transcriptRereadsRef.current.succeeded(chatId, generation);
        }
        if (current && readFailed) return;
        // A DB nudge during the stale read shared that in-flight request. Keep
        // its waiters attached to the fresh read, so reconnect recovery cannot
        // release queued work before the missing transcript is applied.
        if (current && (retryAfterChange || transcriptRereadsRef.current.take(chatId))) return reconcileChatMessagesRef.current(chatId);
      });
      reconcileInFlightRef.current.set(chatId, request);
      return request;
    },
    [getStore],
  );
  reconcileChatMessagesRef.current = reconcileChatMessages;

  const hydrateChat = useCallback<SessionsActions["hydrateChat"]>(
    (chatId, options) => {
      // A remote conversation has no Local transcript, policy slice or queue
      // journal to read. Hydration is passive (open, hover, focus), so it
      // ends quietly; the user-facing refusal belongs to explicit actions.
      const remote = isRemoteSession(chatId, ...slotIdentities(getStore().sessions[chatId]));
      if (remote && !readsFromHost(chatId)) return Promise.resolve();
      const existingRequest = hydrateInFlightRef.current.get(chatId);
      if (existingRequest) return existingRequest;
      // Same self-identity guard as reconcileChatMessages above.
      let request!: Promise<void>;
      // eslint-disable-next-line prefer-const
      request = (async () => {
        // Refresh the device-local policy slice alongside message hydration.
        if (!remote) void getStore().hydrateChatPolicies(chatId);

        const slot = getStore().sessions[chatId];
        // A cloud chat names its workspace from its first slot on. The message outbox publishes only into a slot of the
        // message's own workspace, and the live session, which used to name it, waits until the machine is ready.
        const cloudChat = parseCloudScopedId(chatId);
        const cloudFolder = cloudChat && !slot?.cwd ? { cwd: cloudWorkspaceKey(cloudChat) } : {};
        const cache = transcriptCacheFor(chatId, slot?.cwd);
        const cacheEpoch = cache?.epoch;
        // Already populated — but it may be STALE: newer messages can land on
        // another device while this slot sits idle. Reconcile against the engine
        // (a no-op when already current; skips a live in-flight turn) instead of
        // blindly trusting the in-memory snapshot, so re-opening shows the latest.
        // Local Personal or organization-local: never a cloud-scoped id or a
        // slot bound to a cloud workspace.
        const localChat = !remote && !parseCloudScopedId(chatId) && !isCloudWorkspace(slot?.cwd);
        const rereads = transcriptRereadsRef.current;
        if (!localChat && rereads.waiting(chatId)) {
          if (!options?.retry) return;
          const retryAt = rereads.requestManualRetry(chatId);
          if (retryAt !== undefined) {
            if (slot) getStore().patchSession(chatId, { transcriptRetryAt: retryAt });
            return;
          }
        }
        if (slot?.transcriptState === "resident") {
          // A paced retry already owns this transcript's next read; hover, focus and reopen wait for it.
          if (!transcriptRereadsRef.current.waiting(chatId)) void reconcileChatMessages(chatId);
          if (!remote) void restoreLocalQueueRef.current(chatId);
          return;
        }
        if (!localChat && !slot?.hasTranscript && !slot?.messages.some(message => message.kind !== "text" || !message.queued) &&
            consumeFreshCloudChat(chatId, slot?.cwd ?? useWorkspaceStore.getState().chats.find(chat => chat.id === chatId)?.folder)) {
          getStore().setSession(chatId, { ...BLANK, ...slot, ...cloudFolder, transcriptState: "resident", hasTranscript: false });
          pendingHydratesRef.current.delete(chatId);
          return;
        }
        // A Local chat this renderer just created has no history to read.
        if (!slot && localChat && takeFreshLocalChat(chatId)) {
          getStore().setSession(chatId, { ...BLANK, transcriptState: "resident" });
          void restoreLocalQueueRef.current(chatId);
          return;
        }
        // Publish an explicit cold-read state before any await. `messages: []`
        // alone means "genuinely new chat" elsewhere in the UI; loading must
        // never flash provenance/attach affordances for an evicted conversation.
        if (slot) {
          getStore().patchSession(chatId, {
            ...cloudFolder,
            transcriptState: "loading",
            transcriptRetryAt: undefined,
            transcriptReadError: !localChat && rereads.shouldSurfaceFailure(chatId) ? slot.transcriptReadError : null,
            transcriptDirty: false,
          });
        } else {
          getStore().setSession(chatId, {
            ...BLANK,
            ...cloudFolder,
            transcriptState: "loading",
            transcriptReadError: null,
          });
        }
        // Paint the last confirmed window (memory now, disk shortly)
        // while authoritative history answers. Provisional;
        // the authoritative publish below replaces it.
        if (cache) {
          const remembered = cache.peek(chatId);
          if (remembered) presentCachedTranscript(chatId, remembered);
          // Known empty (e.g. after a restart): paint the empty state, no
          // cached window to look for.
          else if (!(localChat && presentKnownEmptyLocalTranscript(chatId))) void cache.read(chatId).then((cached) => {
            // At launch the engine is not connected yet: this hydrate parks,
            // releasing its request, before the disk read returns. A parked
            // chat still owns its presentation; eviction and reset unpark it.
            if (cached && cache.epoch === cacheEpoch && (isCurrentTranscriptRequest(hydrateInFlightRef.current, chatId, request) ||
                pendingHydratesRef.current.has(chatId)))
              presentCachedTranscript(chatId, cached);
          });
        }
        // The slot is cold, so this read DECIDES what the user sees. An empty
        // result is only trustworthy on a connected bridge — transport absence
        // and mid-respawn requests reject. Park the chat and let the
        // connected-edge drain retry, instead
        // of committing a blank transcript that nothing ever repairs.
        if (!bridge || (remote ? !remoteRouter()?.connected(chatId) : !parseCloudScopedId(chatId) && bridge.status !== "connected")) {
          pendingHydratesRef.current.add(chatId);
          return;
        }
        try {
          if (localChat) localTranscriptPerformance.markBridgeReady(chatId);
          const generation = localChat ? 0 : transcriptRereadsRef.current.started(chatId);
          const page = await persistMessageWindow(chatId, HYDRATE_WINDOW);
          if (cache?.epoch !== cacheEpoch) return;
          if (
            !isCurrentTranscriptRequest(
              hydrateInFlightRef.current,
              chatId,
              request,
            )
          ) {
            return;
          }
          // Older builds wrote replay events to disk on every reopen; collapse identical
          // consecutive messages.
          const deduped = reconcileHistoryMessages(page.messages);
          // Re-read the slot after the await — the user may have started
          // typing while we were fetching, in which case live state wins.
          const fresh = getStore().sessions[chatId];
          if (!fresh) return;
          if (
            fresh.transcriptState === "resident" &&
            fresh.messages.length > 0
          ) {
            pendingHydratesRef.current.delete(chatId);
            return;
          }
          if (fresh.transcriptState !== "loading") return;
          if (!localChat && (!canReplaceCloudTranscript(fresh, page) ||
              !fresh.transcriptReplacementPending && (page.historyState?.revision ?? 0) <= (fresh.transcriptHistoryState?.revision ?? 0) &&
              page.complete === false && deduped.length === 0 && fresh.messages.length > 0)) {
            pendingHydratesRef.current.add(chatId);
            return;
          }
          pendingHydratesRef.current.delete(chatId);
          if (!localChat) transcriptRereadsRef.current.succeeded(chatId, generation);
          const changedWhileLoading = fresh.transcriptDirty;
          const historyReplaced = !localChat && (fresh.transcriptReplacementPending || (page.historyState?.revision ?? 0) > (fresh.transcriptHistoryState?.revision ?? 0));
          const history = !localChat && page.complete === false && !historyReplaced ? mergeWindowedTail(
            fresh.messages.filter(message => message.kind !== "text" || !message.queued), deduped,
          ) : deduped;
          // A Local send made over the cached paint is still queued here; the
          // engine window must not hide it.
          const waiting = localChat ? new Set((sendQueueRef.current.get(chatId) ?? []).map(entry => entry.bubbleId)) : undefined;
          const next = cloudComputerV2 && isCloudWorkspace(fresh.cwd)
            ? [...history, ...fresh.messages.filter(message => message.kind === "text" && message.queued && !history.some(saved => saved.id === message.id))]
            : waiting?.size
              ? [...history, ...fresh.messages.filter(message => message.kind === "text" && message.queued && waiting.has(message.id) &&
                  !history.some(saved => saved.id === message.id))]
              : history;
          if (localChat) {
            localTranscriptPerformance.rememberAuthoritativeWindow(chatId, [
              ...deduped.map((message) => message.id),
              ...(page.leadingPrompt?.id ? [page.leadingPrompt.id] : []),
            ], page.historyState?.revision);
          }
          // A cached paint keeps every row the history source confirms unchanged,
          // so validation re-renders only what actually differs.
          const confirmed = fresh.transcriptPresentation
            ? retainMessageReferences(fresh.messages, next)
            : messageSnapshotsEqual(fresh.messages, next) ? fresh.messages : next;
          getStore().setSession(chatId, {
            ...BLANK,
            ...fresh,
            messages: confirmed,
            leadingPrompt: confirmed[0]?.id === deduped[0]?.id ? page.leadingPrompt ?? null : fresh.leadingPrompt,
            transcriptState: "resident",
            transcriptReadError: null,
            transcriptDirty: false,
            transcriptPresentation: null,
            transcriptContentSignatures: undefined,
            ...(page.source === "worker" || page.source === "control-plane" ? { transcriptSource: page.source } : {}),
            ...(!localChat ? { transcriptHistoryState: page.historyState ?? fresh.transcriptHistoryState, transcriptReplacementPending: false } : {}),
            // A connected authoritative empty read is the one place allowed
            // to clear the conservative hint retained across eviction.
            hasTranscript: deduped.some(
              (message) => message.kind !== "text" || !message.queued,
            ),
          });
          // A live chunk/DB nudge may have landed after the window read began.
          // Re-window once more rather than trying to merge raw deltas into a
          // partial transcript. The in-flight reconcile map dedupes nudges.
          if (changedWhileLoading) void reconcileChatMessages(chatId);
          if (localChat) drainAfterTranscript(chatId);
          if (!remote) void restoreLocalQueueRef.current(chatId);
        } catch (err) {
          if (cache?.epoch !== cacheEpoch) return;
          if (
            !isCurrentTranscriptRequest(
              hydrateInFlightRef.current,
              chatId,
              request,
            )
          ) {
            return;
          }
          // Detach or a live update may have retired this loading slot before
          // the provider's request map is pruned. Never recreate it on failure.
          if (getStore().sessions[chatId]?.transcriptState !== "loading") return;
          if (!localChat && retryableCloudRequest(err)) {
            rereads.failed(chatId, () => {
              void retryHydrateRef.current(chatId, () => !!getStore().sessions[chatId]).catch(() => {});
            }, cloudRetryAfterMs(err));
            if (rereads.shouldSurfaceFailure(chatId)) {
              getStore().patchSession(chatId, { transcriptReadError: "Chat history isn’t available yet." });
            }
            pendingHydratesRef.current.add(chatId);
            return;
          }
          // Rejected read (timeout / engine swap mid-request) — same rule as the
          // disconnected case above: retry on the next connected edge.
          // Retain an actual read failure for the visible chat's bounded
          // recovery policy; elapsed time alone is never a failure signal.
          const unreadable = !localChat && err && typeof err === "object" &&
            "code" in err && err.code === "CLOUD_CHAT_UNREADABLE";
          getStore().patchSession(chatId, { transcriptReadError: unreadable
            ? "This chat’s saved history is unreadable. Its data has been retained."
            : "Chat history isn’t available yet." });
          pendingHydratesRef.current.add(chatId);
          console.warn("[Zeros agent-history] hydrate failed:", err);
        }
      })().finally(() => {
        releaseTranscriptRequest(hydrateInFlightRef.current, chatId, request);
      });
      hydrateInFlightRef.current.set(chatId, request);
      return request;
    },
    [bridge, getStore, reconcileChatMessages, cloudComputerV2, drainAfterTranscript],
  );
  hydrateCloudSendRef.current = hydrateChat;

  const resetConversationContext = useCallback((chatId: string, editing: boolean, undoneEditId?: string): void => {
    const slot = getStore().sessions[chatId];
    if (!slot) return;
    const cloud = parseCloudScopedId(chatId);
    if (cloud ? !canBackgroundSyncCloudWorkspace(cloud) : isCloudWorkspace(slot.cwd)) return;
    // A reset is an explicit cancellation boundary, including pending bind,
    // queued-send, and history reads. All cleanup is scoped to this chat.
    bumpCancelGeneration(cancelGenerationsRef.current, chatId);
    promptAbortRef.current.get(chatId)?.abort();
    promptAbortRef.current.delete(chatId);
    sendingChatsRef.current.delete(chatId);
    ensureInFlightRef.current.delete(chatId);
    loadFlightKeysRef.current.delete(chatId);
    loadFlightAdoptOnlyRef.current.delete(chatId);
    prebindDirtySessionsRef.current.delete(chatId);
    clearPrebindGoalSnapshotsForChat(prebindGoalSnapshotsRef.current, chatId);
    prebindBackgroundTasksRef.current.clearChat(chatId);
    pendingHydratesRef.current.delete(chatId);
    invalidateTranscriptRequest(hydrateInFlightRef.current, chatId);
    invalidateTranscriptRequest(reconcileInFlightRef.current, chatId);
    transcriptRereadsRef.current.forget(chatId);
    if (!editing) {
      sendQueueRef.current.delete(chatId);
      discardLocalQueueRef.current(chatId);
      queueHeldRef.current.delete(chatId);
    } else if (undoneEditId) {
      const queue = sendQueueRef.current, entries = queue.get(chatId);
      if (entries?.some(entry => entry.bubbleId === undoneEditId))
        queue.set(chatId, entries.filter(entry => entry.bubbleId !== undoneEditId));
    }
    flushBubbleRef.current.delete(chatId);
    authPromptsRef.current.delete(chatId);
    turnProducedOutputRef.current.delete(chatId);
    announcedDirsRef.current.delete(chatId);
    promptActivityRef.current.delete(chatId);
    transcriptCacheFor(chatId, slot.cwd)?.forget(chatId);
    if (!cloud) forgetFreshLocalChat(chatId);
    getStore().setCancelling(chatId, false);
    getStore().setPendingLocalTurn(chatId, null);
    useWorkspaceStore.getState().dispatch({ type: "UPDATE_CHAT_SETTINGS", id: chatId,
      updates: { sessionId: undefined, providerBinding: undefined, providerMetadata: undefined } });
    getStore().setSession(chatId, {
      ...BLANK,
      agentId: slot.agentId,
      agentName: slot.agentName,
      agentRole: slot.agentRole,
      designDocumentId: slot.designDocumentId,
      cwd: slot.cwd,
      initialize: slot.initialize,
      currentModeId: slot.currentModeId,
      availableModes: slot.availableModes,
      ...(editing && { queuePaused: slot.queuePaused, queuePauseReason: slot.queuePauseReason }),
      messages: slot.messages,
      leadingPrompt: slot.leadingPrompt,
      hasTranscript: slot.hasTranscript,
      // A full authoritative hydrate can accept an empty reset and an Undo
      // with no overlapping rows. Tail merging deliberately cannot do either.
      transcriptState: "cold",
      transcriptDirty: true,
      ...(cloud ? { transcriptSource: slot.transcriptSource, transcriptHistoryState: slot.transcriptHistoryState, transcriptReplacementPending: true } : {}),
    });
    // Evicted views stay bounded; they'll hydrate when retained again.
    if (slot.transcriptState === "cold") return;
    const flight = hydrateChat(chatId).then(() => { if (cloud) cloudPrompts.refresh(chatId); }).finally(() => {
      if (conversationResetFlightsRef.current.get(chatId) === flight) conversationResetFlightsRef.current.delete(chatId);
    });
    conversationResetFlightsRef.current.set(chatId, flight);
  }, [getStore, hydrateChat, cloudPrompts]);

  retryHydrateRef.current = async (chatId, isCurrent) => {
    // A disconnect can reject the old request AFTER the replacement socket
    // connected. Wait for that request's finally to release its dedupe entry;
    // otherwise the retry would only adopt the already failed promise.
    await hydrateInFlightRef.current.get(chatId);
    if (!isCurrent()) return;
    const chats = useWorkspaceStore.getState().chats;
    if (!chats.some((chat) => chat.id === chatId && !chat.archived) ||
        getStore().sessions[chatId]?.transcriptState !== "loading") {
      pendingHydratesRef.current.delete(chatId);
      return;
    }
    await hydrateChat(chatId);
  };

  // The engine broadcasts DB_CHANGED for transcripts changed on another device;
  // re-window each named open chat. A running slot here ignores its own nudges.
  useEffect(() => {
    if (!bridge) return;
    const unsub = bridge.on("DB_CHANGED", (raw) => {
      const targets = chatChangeTargets(raw, Object.keys(getStore().sessions));
      // A cloud notice naming no chat (a wake, reconnect or list re-read) reads only the chats on screen.
      const catchUp = raw.type === "DB_CHANGED" && isCloudCatchUp(raw);
      for (const id of targets) {
        const cloud = parseCloudScopedId(id);
        if (cloud && !canBackgroundSyncCloudWorkspace(cloud)) continue;
        if (raw.type === "DB_CHANGED" && raw.kinds.includes("conversationContext")) {
          resetConversationContext(id, raw.kinds.includes("edit"), raw.undoneEditId);
          continue;
        }
        if (parseCloudScopedId(id) || remoteFolderForChatId(id)) pendingHydratesRef.current.nudge(id);
        if (cloud && catchUp && cloudCatchUpRef.current) {
          // A reconnect may have lost live updates: a streaming chat on screen repairs from the worker's window.
          transcriptRereadsRef.current.streamGap(id);
          cloudCatchUpRef.current.changed(id);
          continue;
        }
        // Counted first: a read in flight may predate this change (or belong to a dropped connection).
        transcriptNoticeReader(transcriptRereadsRef.current, reconcileInFlightRef.current, chat => { void reconcileChatMessages(chat); })(id);
      }
    });
    return unsub;
  }, [bridge, getStore, reconcileChatMessages, resetConversationContext]);

  // A cloud worker's agents or model lists changed (DB_CHANGED agents): re-list them and re-read open chats' models.
  useEffect(() => {
    if (!bridge) return;
    return watchCloudAgentsChanged(bridge, { sessions: () => getStore().sessions, invalidate: invalidateCloudAgentRegistry, refresh: refreshModelCatalog });
  }, [bridge, getStore, refreshModelCatalog]);

  const listSessionsFor = useCallback<SessionsActions["listSessionsFor"]>(
    async (agentId, opts) => {
      if (refuseRemoteSession(undefined, opts?.cwd)) throw remoteUnavailableError();
      if (!bridge) throw new Error("Engine not connected");
      const resp = await bridge.request<
        AgentSessionsListMessage | AgentErrorMessage
      >(
        {
          type: "AGENT_LIST_SESSIONS",
          agentId,
          cwd: opts?.cwd,
          cursor: opts?.cursor,
        },
        30_000,
      );
      if (resp.type === "AGENT_ERROR") throw new Error(resp.message);
      return {
        sessions: resp.sessions,
        nextCursor: resp.nextCursor ?? null,
      };
    },
    [bridge],
  );

  const readMemorySettings = useCallback<SessionsActions["readMemorySettings"]>(
    async (agentId) => {
      if (!bridge) throw new Error("Engine not connected");
      const response = await bridge.request<
        AgentMemorySettingsMessage | AgentErrorMessage
      >({ type: "AGENT_MEMORY_SETTINGS_READ", agentId }, 30_000);
      if (response.type === "AGENT_ERROR") throw new Error(response.message);
      return response.settings;
    },
    [bridge],
  );

  const updateMemorySettings = useCallback<
    SessionsActions["updateMemorySettings"]
  >(
    async (agentId, settings) => {
      if (!bridge) throw new Error("Engine not connected");
      const response = await bridge.request<
        AgentMemorySettingsMessage | AgentErrorMessage
      >({ type: "AGENT_MEMORY_SETTINGS_UPDATE", agentId, settings }, 30_000);
      if (response.type === "AGENT_ERROR") throw new Error(response.message);
      return response.settings;
    },
    [bridge],
  );

  const resetMemory = useCallback<SessionsActions["resetMemory"]>(
    async (agentId) => {
      if (!bridge) throw new Error("Engine not connected");
      const response = await bridge.request<
        AgentMemoryResetCompleteMessage | AgentErrorMessage
      >({ type: "AGENT_MEMORY_RESET", agentId }, 30_000);
      if (response.type === "AGENT_ERROR") throw new Error(response.message);
    },
    [bridge],
  );

  const readConfigurationProvenance = useCallback<
    SessionsActions["readConfigurationProvenance"]
  >(
    async (agentId, cwd) => {
      if (!bridge) throw new Error("Engine not connected");
      const response = await bridge.request<
        AgentConfigurationProvenanceMessage | AgentErrorMessage
      >(
        {
          type: "AGENT_CONFIGURATION_PROVENANCE_READ",
          agentId,
          cwd,
        },
        30_000,
      );
      if (response.type === "AGENT_ERROR") throw new Error(response.message);
      return response.provenance;
    },
    [bridge],
  );

  const readProviderQuota = useCallback<SessionsActions["readProviderQuota"]>(
    async (agentId) => {
      if (!bridge) throw new Error("Engine not connected");
      const response = await bridge.request<
        AgentProviderQuotaMessage | AgentErrorMessage
      >({ type: "AGENT_PROVIDER_QUOTA_READ", agentId }, 30_000);
      if (response.type === "AGENT_ERROR") throw new Error(response.message);
      return response.quota;
    },
    [bridge],
  );

  const loadIntoChat = useCallback<SessionsActions["loadIntoChat"]>(
    async (chatId, agentId, providerBinding, options) => {
      // Before the warming slot write, provider, MCP and environment-vault
      // preparation and AGENT_LOAD_SESSION. Resolves true like the no-bridge
      // path: false would read as a provider miss and clear the durable
      // binding, then fall through to ensureSession.
      const ownedCwd = getStore().sessions[chatId]?.cwd;
      if (refuseRemoteSession(chatId, options?.cwd, ...slotIdentities(getStore().sessions[chatId]), resolveSpawnCwd(chatId, options?.cwd, ownedCwd))) return true;
      if (!bridge) return true;
      // An admission is already running for this chat. A re-fired mount
      // effect (deps flip during boot) or a null-binding probe must ride it
      // rather than bump the cancel generation and supersede it mid-flight;
      // only an explicit request for a DIFFERENT binding may replace it.
      const inflightAdmission = ensureInFlightRef.current.get(chatId);
      if (inflightAdmission) {
        const activeAdoptOnly =
          loadFlightAdoptOnlyRef.current.get(chatId) === true;
        const activeKey = loadFlightKeysRef.current.get(chatId);
        const requestedKey = providerBinding
          ? `${agentId}\0${
              providerBinding.resumeId ?? providerBinding.legacySessionId ?? ""
            }`
          : null;
        if (requestedKey === null || requestedKey === activeKey) {
          await inflightAdmission;
          const settled = getStore().sessions[chatId];
          if (
            sharedAdmissionFlightAction({
              activeAdoptOnly,
              requestedAdoptOnly: options?.adoptOnly === true,
              hasLiveSession: Boolean(
                settled?.executionId ?? settled?.sessionId,
              ),
            }) === "reuse"
          ) {
            return true;
          }
        }
      }
      const bindGeneration = cancelGeneration(
        cancelGenerationsRef.current,
        chatId,
      );
      const bindCancelled = () =>
        cancelledSince(cancelGenerationsRef.current, chatId, bindGeneration);
      let bindWasSuperseded = false;
      // Preserve messages already hydrated; agents whose loadSession doesn't replay
      // (Codex, Cursor) would otherwise reopen empty. Disk is the source of truth.
      const existing = getStore().sessions[chatId];
      // Persist cwd on the slot so later rebuild paths can reuse it.
      const resolvedCwd = resolveSpawnCwd(chatId, options?.cwd, existing?.cwd);
      const executionActor = executionActorForRecovery(existing, options);
      getStore().setSession(chatId, {
        ...BLANK,
        agentId,
        agentName: options?.agentName ?? agentId,
        agentRole: executionActor.agentRole ?? "code",
        designDocumentId: executionActor.designDocumentId ?? null,
        executionId: null,
        sessionId: null,
        providerBinding: providerBinding ?? null,
        cwd: resolvedCwd,
        status: "warming",
        transcriptState: existing?.transcriptState ?? BLANK.transcriptState,
        transcriptPresentation: existing?.transcriptPresentation ?? null,
        transcriptDirty: existing?.transcriptDirty ?? false,
        hasTranscript: existing?.hasTranscript ?? false,
        messages: existing?.messages ?? [],
        ...(!isCloudWorkspace(resolvedCwd) && sendQueueRef.current.pauseState(chatId)),
        ...(existing?.cloudSendWait ? { cloudSendWait: existing.cloudSendWait } : {}),
      });
      // Share loadSession with an Enter pressed during the warming window.
      // ensureSession's existing-flight branch will await this deferred instead
      // of creating a second session and superseding the one being adopted.
      let resolveLoadFlight = () => {};
      const loadFlight = new Promise<void>((resolve) => {
        resolveLoadFlight = resolve;
      });
      ensureInFlightRef.current.set(chatId, loadFlight);
      loadFlightKeysRef.current.set(
        chatId,
        `${agentId}\0${
          providerBinding?.resumeId ?? providerBinding?.legacySessionId ?? ""
        }`,
      );
      loadFlightAdoptOnlyRef.current.set(chatId, options?.adoptOnly === true);
      try {
        const cloud = isCloudWorkspace(resolvedCwd);
        const cliBinaryOverride = cloud ? undefined : getProviderBinaryOverride(agentId);
        const resumeWorkspaceId = await resolveSpawnWorkspaceId(
          bridge,
          resolvedCwd,
        );
        if (bindCancelled()) return true;
        // Resume must honour the same Provider prefs as new sessions:
        // env injection for API-key mode + binary-path override for the
        // /Settings → Advanced disclosure.
        const presetEnv = cloud ? {} : await deriveProviderEnv(agentId);
        const mcpSecretEnv = cloud ? {} : await deriveMcpSecretEnv(bridge, resolvedCwd);
        const envVaultEnv = cloud ? {} : await deriveEnvVaultEnv(bridge, resolvedCwd);
        const mergedEnv =
          options?.env ||
          Object.keys(presetEnv).length > 0 ||
          Object.keys(mcpSecretEnv).length > 0 ||
          Object.keys(envVaultEnv).length > 0
            ? {
                ...mcpSecretEnv,
                ...envVaultEnv,
                ...presetEnv,
                ...(options?.env ?? {}),
              }
            : undefined;
        if (bindCancelled()) return true;

        if (!options?.adoptOnly && !cloud && !cliBinaryOverride && (agentId === "opencode" || agentId === "antigravity")) {
          await prepareAgentRuntime(bridge, chatId, agentId, resumeWorkspaceId, bindCancelled);
          if (bindCancelled()) return true;
        }
        const resp = await bridge.request<
          AgentSessionLoadedMessage | AgentErrorMessage
        >(
          {
            type: "AGENT_LOAD_SESSION",
            agentId,
            chatId,
            ...(providerBinding
              ? {
                  providerBinding,
                  // Protocol-v8 engines accept only this overloaded locator.
                  // The current engine ignores it as a route when a binding
                  // is present and never persists it as an execution.
                  sessionId:
                    providerBinding.legacySessionId ?? providerBinding.resumeId,
                }
              : {}),
            cwd: resolvedCwd ?? undefined,
            workspaceId: resumeWorkspaceId ?? undefined,
            env: mergedEnv,
            cliBinary: cliBinaryOverride,
            ...(options?.adoptOnly ? { adoptOnly: true } : {}),
          },
          5 * 60_000,
        );
        if (bindCancelled()) {
          if (resp.type === "AGENT_SESSION_LOADED") {
            closeLateExecution(agentId, resp.executionId ?? resp.sessionId);
          }
          return true;
        }
        if (resp.type === "AGENT_ERROR") {
          // Classify so an engine swap or expiry reconnects silently instead of showing
          // an agent error.
          const failure = failureFromAgentError(resp, "loadSession");
          if (bindFailureWasSuperseded(failure)) {
            bindWasSuperseded = true;
            return true;
          }
          // An adopt-only miss admitted nothing and learned nothing about the durable
          // binding: fall back to idle with the binding and transcript untouched, rather
          // than discarding a valid resume id on every start.
          if (options?.adoptOnly) {
            getStore().patchSession(chatId, {
              status: "idle",
              error: null,
              failure: null,
            });
            return false;
          }
          // No durable binding is an intentional probe for an engine-owned
          // execution that survived a renderer reload. A miss means the caller
          // should create a new execution; it is not a user-visible failure.
          if (!providerBinding && failure.kind === "session-expired") {
            getStore().patchSession(chatId, {
              status: "warming",
              error: null,
              failure: null,
            });
            return false;
          }
          // The provider confirmed this exact durable conversation no longer
          // exists. Let ChatView atomically forget the binding and create a
          // fresh execution now; retaining it would repeat the same failed
          // resume on every reopen. Temporary/auth failures deliberately keep
          // the binding and continue through the ordinary failure UI.
          if (providerBinding && resumeFailureInvalidatesBinding(failure)) {
            getStore().patchSession(chatId, {
              status: "warming",
              providerBinding: null,
              providerMetadata: null,
              error: null,
              failure: null,
            });
            return false;
          }
          getStore().patchSession(chatId, {
            status: statusForFailure(failure),
            error: failure.message,
            failure,
          });
          // Same reasoning as ensureSession's failure tail: a send parked during
          // this adoption has no other path back to the user.
          settleSendQueue(chatId);
          return true;
        }
        const executionId = resp.executionId ?? resp.sessionId;
        const resolvedProviderBinding =
          resp.response.providerBinding ?? providerBinding;
        const prebindGoal = takePrebindGoalSnapshot(
          prebindGoalSnapshotsRef.current,
          chatId,
          executionId,
        );
        getStore().patchSession(chatId, {
          // As on new-session bind, do not expose a sendable state until the
          // user's persisted native permission mode has reached the adapter.
          status: "warming",
          executionId,
          sessionId: executionId,
          providerBinding: resolvedProviderBinding,
          needsConversationReplay: resp.response.resumedFresh === true || existing?.needsConversationReplay === true,
          ...loadedBackgroundTaskState(prebindBackgroundTasksRef.current.take(chatId, executionId) ?? resp.response.backgroundTasks),
          providerMetadata:
            resp.response.providerMetadata ??
            existing?.providerMetadata ??
            null,
          boundary: resp.response.boundary ?? null,
          boundaryPorts: resp.response.boundaryPorts ?? null,
          ...(!cloud && resp.response.configOptions
            ? prebindConfigRef.current.bind(chatId, executionId, agentId, resp.response) : {}),
          followUpPolicy: cloud ? undefined : resp.response.followUpPolicy,
          availableModes: resp.response.modes?.availableModes ?? [],
          currentModeId: resp.response.modes?.currentModeId ?? null,
          error: null,
          failure: null,
          activeTurnStartedAt:
            resp.promptActive === true
              ? (resp.activeTurnStartedAt ?? Date.now())
              : null,
          // Settings-drift guard: same stamp as ensureSession — the chat env
          // this resumed session was actually loaded with.
          appliedChatEnvKey: chatEnvDriftKey(options?.env),
          ...(prebindGoal !== undefined ? { goal: prebindGoal } : {}),
        });
        clearPrebindGoalSnapshotsForChat(
          prebindGoalSnapshotsRef.current,
          chatId,
        );
        prebindBackgroundTasksRef.current.clearChat(chatId);
        // Re-attach prompt telemetry correlation for a still-running turn so
        // permission/finish events after reload keep the original prompt_id.
        if (resp.promptActive === true && resp.promptId) {
          adoptAgentPromptCorrelation({
            chatId,
            promptId: resp.promptId,
          });
        }
        const prebindDirtySession = prebindDirtySessionsRef.current.get(chatId);
        if (prebindDirtySession && prebindDirtySession !== executionId) {
          prebindDirtySessionsRef.current.delete(chatId);
        }
        // Re-apply the persisted permission posture on resume: the resumed session
        // starts at its own default mode, which is not part of the transcript.
        if (bridge) {
          await reconcilePermissionModeAtBind(bridge, getStore, {
            chatId,
            agentId,
            sessionId: executionId,
            availableModes: resp.response.modes?.availableModes ?? [],
            currentModeId: resp.response.modes?.currentModeId ?? null,
            bindCancelled,
          });
        }
        const cancelled = bindCancelled();
        const boundSlot = getStore().sessions[chatId];
        if (
          !bindStillOwnsSessionSlot({
            cancelled,
            expectedExecutionId: executionId,
            slotExecutionId: boundSlot?.executionId,
            slotSessionId: boundSlot?.sessionId,
          })
        ) {
          if (cancelled) closeLateExecution(agentId, executionId);
          return true;
        }
        // A Local turn can end, or the next one begin, while the mode was on its way.
        const promptActive = cloud ? resp.promptActive === true : boundSlot?.activeTurnStartedAt != null;
        getStore().patchSession(chatId, {
          status: loadedSessionStatus(promptActive),
        });
        refreshModelCatalog(chatId);
        // Recovery drain (same reasoning as ensureSession): a send parked while
        // this chat was reconnecting flushes now that loadSession restored it to
        // ready. Self-gated + lock-guarded inside drainNextQueued.
        if (!promptActive) {
          drainNextQueued(chatId);
          if (
            takePrebindDirty(
              prebindDirtySessionsRef.current,
              chatId,
              executionId,
            )
          ) {
            void reconcileChatMessages(chatId);
          }
        }
        return true;
      } catch (err) {
        if (bindCancelled()) return true;
        // Classify the raw rejection so recoverable cases show the reconnect chip.
        const failure = classifyRpcError({
          agentId,
          stage: "loadSession",
          error: err,
        });
        if (shouldCancelStalledSessionAdmission(failure.kind)) {
          cancelStalledAdmission(agentId, chatId);
        }
        if (bindFailureWasSuperseded(failure)) {
          bindWasSuperseded = true;
          return true;
        }
        // Same reasoning as the AGENT_ERROR branch: an adopt-only probe proved
        // nothing about the durable binding, so it can only fall back to idle.
        if (options?.adoptOnly) {
          getStore().patchSession(chatId, {
            status: "idle",
            error: null,
            failure: null,
          });
          return false;
        }
        // Most engine failures arrive as AGENT_ERROR responses above, but a
        // bridge implementation may reject its RPC with the same structured
        // session-expired failure. Keep both transport shapes on the identical
        // self-heal path so a dead provider locator cannot wedge every reopen.
        if (providerBinding && resumeFailureInvalidatesBinding(failure)) {
          getStore().patchSession(chatId, {
            status: "warming",
            providerBinding: null,
            providerMetadata: null,
            error: null,
            failure: null,
          });
          return false;
        }
        getStore().patchSession(chatId, {
          status: statusForFailure(failure),
          error: failure.message,
          failure,
        });
        settleSendQueue(chatId);
        return true;
      } finally {
        resolveLoadFlight();
        if (
          bindWasSuperseded &&
          ensureInFlightRef.current.get(chatId) === loadFlight
        ) {
          getStore().patchSession(chatId, {
            status: "reconnecting",
            error: null,
            failure: null,
          });
        }
        if (ensureInFlightRef.current.get(chatId) === loadFlight) {
          ensureInFlightRef.current.delete(chatId);
          loadFlightKeysRef.current.delete(chatId);
          loadFlightAdoptOnlyRef.current.delete(chatId);
        }
        evictUnretainedTranscripts();
      }
    },
    [
      bridge,
      getStore,
      drainNextQueued,
      settleSendQueue,
      closeLateExecution,
      cancelStalledAdmission,
      reconcileChatMessages,
      evictUnretainedTranscripts,
      refreshModelCatalog,
    ],
  );

  useEffect(() => {
    loadIntoChatRef.current = loadIntoChat;
    return () => {
      if (loadIntoChatRef.current === loadIntoChat) {
        loadIntoChatRef.current = null;
      }
    };
  }, [loadIntoChat]);

  /** End this chat's execution and resume the same conversation in a new one,
   *  which starts with today's MCP servers, skills, settings and environment.
   *  False only when `ifIdle` found work running: then nothing was ended. */
  const resumeInNewExecution = useCallback(
    async (chatId: string, agentId: string, providerBinding: ProviderBinding | null, { ifIdle }: { ifIdle: boolean }): Promise<boolean> => {
      if (!bridge) return true;
      const initial = getStore().sessions[chatId]!;
      const executionId = initial.executionId ?? initial.sessionId;
      // Publish a non-sendable state synchronously. If the user presses Enter
      // during the close acknowledgement window, normal sendPrompt queues it
      // and loadIntoChat drains it after the same durable thread is resumed.
      getStore().patchSession(chatId, {
        status: "warming",
        error: null,
        failure: null,
      });
      const ownsSlot = () => {
        const current = getStore().sessions[chatId];
        return !!current && current.agentId === initial.agentId &&
          (current.executionId === executionId || current.sessionId === executionId);
      };
      try {
        const closed = await bridge.request<
          AgentSessionClosedMessage | AgentErrorMessage
        >(
          {
            type: "AGENT_CLOSE_SESSION",
            agentId,
            chatId,
            ...closeRouteForSession(initial),
            ...(ifIdle ? { localCapabilityRefresh: true } : {}),
          },
          { timeoutMs: 30_000 },
        );
        if (closed.type === "AGENT_ERROR") {
          if (ifIdle && closed.localCapabilityRefreshDeferred) {
            if (ownsSlot() && getStore().sessions[chatId]?.status === "warming") {
              getStore().patchSession(chatId, { status: "ready" });
              settleSendQueue(chatId);
            }
            return false;
          }
          throw new Error(closed.message);
        }

        // A replacement lifecycle won the slot while the close was pending.
        // Never resume over it. A send queued behind our warming state keeps
        // the same execution identity and is deliberately allowed through.
        if (!ownsSlot()) return true;
        flushLocalNotificationsRef.current(chatId);

        const chat = useWorkspaceStore
          .getState()
          .chats.find((candidate) => candidate.id === chatId);
        const adopted = await loadIntoChat(chatId, agentId, providerBinding, {
          agentName: initial.agentName ?? agentId,
          cwd: initial.cwd ?? chat?.folder ?? undefined,
          env: chat ? envForChat(chat, initial.initialize) : undefined,
        });
        // A native binding that disappeared is handled by loadIntoChat's
        // existing session-expired path. Do not create a cold replacement:
        // that would violate the user's durable-conversation boundary.
        if (!adopted && providerBinding) {
          const slot = getStore().sessions[chatId];
          if (slot?.status === "warming") {
            const providerName = initial.agentName ?? agentId;
            const message = `${providerName} could not resume this conversation.`;
            getStore().patchSession(chatId, {
              status: "failed",
              error: message,
              failure: {
                kind: "session-expired",
                stage: "loadSession",
                message,
              },
            });
            settleSendQueue(chatId);
          }
        }
      } catch (error) {
        if (ownsSlot()) {
          const failure = classifyRpcError({
            agentId,
            stage: "loadSession",
            error,
          });
          getStore().patchSession(chatId, {
            status: statusForFailure(failure),
            error: failure.message,
            failure,
          });
          settleSendQueue(chatId);
        }
      }
      return true;
    },
    [bridge, settleSendQueue, getStore, loadIntoChat],
  );

  const refreshProviderCapabilities = useCallback<
    SessionsActions["refreshProviderCapabilities"]
  >(
    async (chatId) => {
      // A settings transition refreshes open sessions in the background;
      // a remote one has no Local provider to restart, so it ends quietly.
      if (isRemoteSession(chatId, ...slotIdentities(getStore().sessions[chatId]))) return null;
      const shared = capabilityRefreshInFlightRef.current.get(chatId);
      if (shared) return shared;
      if (!bridge) return null;

      const initial = getStore().sessions[chatId];
      if (!initial?.agentId || !initial.providerBinding) return true;
      const agentId = initial.agentId;
      const providerBinding = initial.providerBinding;
      const initialActivity = closeActivityForSession(initial, {
        localSendInFlight: sendingChatsRef.current.has(chatId),
        queuedCount: sendQueueRef.current.get(chatId)?.length ?? 0,
      });
      const executionId = providerCapabilityRefreshExecution({
        providerFamily: agentFamily(initial.agentId),
        agentId,
        executionId: initial.executionId,
        sessionId: initial.sessionId,
        providerBinding,
      });
      if (!executionId) return true;
      if (
        !providerCapabilityRefreshCanRun({
          status: initial.status,
          ...initialActivity,
        })
      ) {
        return false;
      }

      // The transaction was attempted and produced a visible/recoverable
      // session state. Anything but a deferral prevents a settings subscriber
      // from retrying it in a tight loop on every Zustand mutation.
      const work = resumeInNewExecution(chatId, agentId, providerBinding, {
        ifIdle: bridge.executionIdentity?.kind === "local",
      });
      capabilityRefreshInFlightRef.current.set(chatId, work);
      try {
        return await work;
      } finally {
        if (Object.is(capabilityRefreshInFlightRef.current.get(chatId), work)) {
          capabilityRefreshInFlightRef.current.delete(chatId);
        }
      }
    },
    [bridge, getStore, resumeInNewExecution],
  );

  const getSession = useCallback<SessionsActions["getSession"]>(
    (chatId) => { const slot = getStore().sessions[chatId]; return slot && projectCloudPromptSession(slot); },
    [getStore],
  );

  const getCloseActivity = useCallback(
    (chatId: string, store = getStore()) => {
      const slot = store.sessions[chatId];
      return closeActivityForSession(slot, {
        localSendInFlight: sendingChatsRef.current.has(chatId) || cloudSendPreparationRef.current.has(chatId) ||
          !!store.pendingLocalTurns[chatId] || slot?.activeTurnStartedAt != null || !!slot?.cloudStop ||
          !!slot?.cloudPromptPending || !!slot?.pendingPermission || !!slot?.pendingPermissions.length ||
          !!slot?.pendingQuestions.length,
        queuedCount: (sendQueueRef.current.get(chatId)?.length ?? 0) + (slot?.cloudOutbox?.pendingCount ?? 0),
      });
    },
    [getStore],
  );

  const restartAgent = useCallback<SessionsActions["restartAgent"]>(
    (chatId, options) => {
      const chatRow = () => useWorkspaceStore.getState().chats.find((row) => row.id === chatId);
      const slot = getStore().sessions[chatId];
      const asked = chatRow();
      const agentId = slot?.agentId ?? asked?.agentId;
      if (!bridge || !slot || !agentId || isCloudWorkspace(slot.cwd ?? asked?.folder) ||
          refuseRemoteSession(chatId, ...slotIdentities(slot), asked?.folder)) return Promise.resolve("cancelled");
      const shared = agentRestartsRef.current.get(chatId);
      if (shared) return shared;
      if (!options?.stop && getCloseActivity(chatId).running) return Promise.resolve("busy");

      const work = (async (): Promise<AgentRestartResult> => {
        // Queued follow-ups, and whatever is sent meanwhile, go to the new process.
        queueHeldRef.current.add(chatId, "restart");
        let result: AgentRestartResult = "cancelled";
        try {
          const paused = sendQueueRef.current.isPaused(chatId);
          const stopping = options?.stop ? cancel(chatId) : undefined;
          // Read after this restart's own Stop, so it moves only for a later one or a closed chat.
          const generation = cancelGeneration(cancelGenerationsRef.current, chatId);
          const sameAgent = () => chatRow()?.agentId === asked?.agentId &&
            (getStore().sessions[chatId]?.agentId ?? agentId) === agentId;
          await stopping;
          // Never replace a start or a settings refresh halfway.
          await capabilityRefreshInFlightRef.current.get(chatId)?.catch(() => {});
          await ensureInFlightRef.current.get(chatId)?.catch(() => {});
          const before = getStore().sessions[chatId], chat = chatRow();
          if (!before || !sameAgent() || cancelledSince(cancelGenerationsRef.current, chatId, generation)) return result;
          // That Stop was for the restart: the queue goes on after it.
          if (stopping && !paused) resumeQueue(chatId);
          if (!stopping && getCloseActivity(chatId).running) return result = "busy";
          const binding = before.providerBinding ??
            (chat?.providerBinding?.providerId === agentId ? chat.providerBinding : null) ??
            (chat?.sessionId ? legacyProviderBinding(agentId, chat.sessionId) : null);
          const ended = await resumeInNewExecution(chatId, agentId, binding, {
            ifIdle: !stopping && before.status === "ready" && !!(before.executionId ?? before.sessionId),
          });
          if (!ended) return result = "busy";
          if (!sameAgent()) return result;
          if (stopping) {
            // The stopped turn went with its process, even if it never answered.
            promptAbortRef.current.get(chatId)?.abort();
            promptAbortRef.current.delete(chatId);
            sendingChatsRef.current.delete(chatId);
            getStore().setCancelling(chatId, false);
          }
          if (!binding && getStore().sessions[chatId]?.status === "warming" && !ensureInFlightRef.current.has(chatId)) {
            // The agent has no conversation to resume yet, so start it fresh.
            await ensureSession(chatId, agentId, {
              force: true,
              agentName: before.agentName ?? agentId,
              cwd: before.cwd ?? chat?.folder ?? undefined,
              env: chat ? envForChat(chat, before.initialize) : undefined,
            });
          }
          const after = sameAgent() ? getStore().sessions[chatId] : undefined;
          // A new slot doesn't know yet that the person's queue is still paused.
          if (after && sendQueueRef.current.isPaused(chatId))
            getStore().patchSession(chatId, { queuePaused: true, queuePauseReason: sendQueueRef.current.pauseReason(chatId) });
          if (after?.executionId && (after.status === "ready" || after.status === "streaming")) {
            // A new slot starts empty: keep what still holds for this conversation
            // until the new process reports its own.
            getStore().patchSession(chatId, {
              usage: after.usage === BLANK.usage ? before.usage : after.usage,
              initialize: after.initialize ?? before.initialize,
              availableCommands: after.availableCommands.length ? after.availableCommands : before.availableCommands,
              availableSubagents: after.availableSubagents.length ? after.availableSubagents : before.availableSubagents,
            });
            result = "restarted";
          } else if (after?.failure) result = "failed";
          return result;
        } finally {
          queueHeldRef.current.delete(chatId, "restart");
          // A failed start keeps the queue for the person instead of dropping it.
          if (result === "failed" && sendQueueRef.current.get(chatId)?.length && !sendQueueRef.current.isPaused(chatId))
            pauseQueue(chatId, "send-failed");
          else drainNextQueued(chatId);
          evictUnretainedTranscripts();
        }
      })().finally(() => {
        if (agentRestartsRef.current.get(chatId) === work) agentRestartsRef.current.delete(chatId);
      });
      agentRestartsRef.current.set(chatId, work);
      return work;
    },
    [bridge, cancel, drainNextQueued, ensureSession, evictUnretainedTranscripts, getCloseActivity, getStore, pauseQueue, resumeInNewExecution, resumeQueue],
  );
  const getSendGeneration = useCallback((chatId: string) =>
    cancelGeneration(cancelGenerationsRef.current, chatId), []);

  const disposeAll = useCallback<SessionsActions["disposeAll"]>(() => {
    cloudSendPreparationRef.current.clear();
    cloudSendWaitRef.current.clear();
    cloudFlushRef.current.clear();
    getStore().clearAll();
    prebindDirtySessionsRef.current.clear();
    prebindGoalSnapshotsRef.current.clear();
    prebindBackgroundTasksRef.current.clear();
    pendingHydratesRef.current.clear();
    hydrateInFlightRef.current.clear();
    reconcileInFlightRef.current.clear();
    transcriptRereadsRef.current.clear();
    capabilityRefreshInFlightRef.current.clear();
    loadFlightAdoptOnlyRef.current.clear();
    authPromptsRef.current.clear();
    // Keep the disk transcript: disposeAll runs on engine respawn, and the user
    // still wants the history when chats reopen.
  }, [getStore]);

  const closeSession = useCallback<SessionsActions["closeSession"]>(
    (chatId, options) => {
      const existing = cloudClosesRef.current.get(chatId);
      if (existing) return existing;
      const slot = getStore().sessions[chatId];
      const chat = useWorkspaceStore.getState().chats.find((row) => row.id === chatId);
      const cloud = isCloudWorkspace(slot?.cwd ?? chat?.folder);
      const switchingCloudAgent = options?.reason === "agent-switch" && cloud;
      if (switchingCloudAgent) {
        const activity = getCloseActivity(chatId);
        if (!canSwitchPristineChat(chat, slot) || activity.running || activity.queuedCount > 0) return Promise.resolve(false);
      }
      const closingIdleCloudTab = options?.reason === "idle-tab" && cloud;
      if (closingIdleCloudTab) {
        const activity = getCloseActivity(chatId);
        if (activity.running || activity.queuedCount > 0) return Promise.resolve(false);
      }
      // Closing a tab has the same cancellation boundary as Stop. Record it
      // before any bridge/route guard so a prompt still awaiting create/load
      // cannot dispatch after the tab has disappeared.
      bumpCancelGeneration(cancelGenerationsRef.current, chatId);
      cloudSendPreparationRef.current.cancel(chatId);
      if (getStore().sessions[chatId]?.cloudSendWait) cloudSendWaitRef.current.cancel(chatId);
      cloudFlushRef.current.delete(chatId);
      const agentId = slot?.agentId ?? chat?.agentId;
      const release = () => {
        prebindDirtySessionsRef.current.delete(chatId);
        clearPrebindGoalSnapshotsForChat(prebindGoalSnapshotsRef.current, chatId);
        prebindBackgroundTasksRef.current.clearChat(chatId);
        pendingHydratesRef.current.delete(chatId);
        invalidateTranscriptRequest(hydrateInFlightRef.current, chatId);
        invalidateTranscriptRequest(reconcileInFlightRef.current, chatId);
        transcriptRereadsRef.current.forget(chatId);
        // Release the dedupe owner immediately. Its promise still settles behind
        // identity checks, while a fast History reopen may start a fresh bind.
        ensureInFlightRef.current.delete(chatId);
        loadFlightKeysRef.current.delete(chatId);
        loadFlightAdoptOnlyRef.current.delete(chatId);
        sendQueueRef.current.delete(chatId);
        // Before its queue is read back after a restart nobody knows what waits in it: that comes back with the chat.
        if (localQueueReadRef.current.has(chatId)) discardLocalQueueRef.current(chatId);
        else deferredLocalQueuesRef.current.delete(chatId);
        queueHeldRef.current.delete(chatId);
        flushBubbleRef.current.delete(chatId);
        authPromptsRef.current.delete(chatId);
        turnProducedOutputRef.current.delete(chatId);
        announcedDirsRef.current.delete(chatId);
        promptActivityRef.current.delete(chatId);
        getStore().detachSession(chatId);
      };
      // A remote execution is not this machine's to close: the tab detaches
      // locally (no Local journal, no bridge close), the remote run is untouched.
      if (refuseRemoteSession(chatId, ...slotIdentities(slot), chat?.folder)) { release(); return; }
      const requestClose = () => bridge!.request({ type: "AGENT_CLOSE_SESSION", agentId: agentId!, chatId,
        ...closeRouteForSession(getStore().sessions[chatId]) }, { timeoutMs: 15_000 });
      if (switchingCloudAgent || closingIdleCloudTab) {
        // Worker execution is shared. A view close must never issue durable Stop.
        if (bridge && agentId && (slot?.executionId ?? slot?.sessionId)) void requestClose().catch(() => {});
        release();
        if (switchingCloudAgent) getStore().setSession(chatId, { ...BLANK, cwd: slot?.cwd ?? chat!.folder, transcriptState: "resident" });
        return;
      }
      if (cloudPrompts.available(chatId)) {
        const account = cloudCatalogGeneration(), generation = cancelGeneration(cancelGenerationsRef.current, chatId);
        const promise = (async () => {
          try {
            await migrateCloudSends(chatId);
            if (!await cloudPrompts.confirmStop(chatId) || account !== cloudCatalogGeneration() ||
                cancelledSince(cancelGenerationsRef.current, chatId, generation)) return false;
            // During capability rollout an older bridge turn may have no
            // outbox receipt. Its empty outbox is not native retirement proof.
            if (cloudPromptHasLegacyActivity(slot)) {
              if (!bridge || !agentId) return false;
              const expectedRoute = closeRouteForSession(getStore().sessions[chatId]), response = await requestClose();
              if (account !== cloudCatalogGeneration() || cancelledSince(cancelGenerationsRef.current, chatId, generation) ||
                  response.type !== "AGENT_SESSION_CLOSED" || response.agentId !== agentId ||
                  (response.chatId !== undefined ? response.chatId !== chatId :
                    !expectedRoute.executionId || (response.executionId ?? response.sessionId) !== expectedRoute.executionId)) return false;
            }
            release(); return true;
          } catch { return false; }
        })().finally(() => { if (cloudClosesRef.current.get(chatId) === promise) cloudClosesRef.current.delete(chatId); });
        cloudClosesRef.current.set(chatId, promise); return promise;
      }
      if (isCloudWorkspace(slot?.cwd ?? chat?.folder)) {
        const account = cloudCatalogGeneration(), cwd = slot?.cwd, turnId = slot?.foregroundTurnId;
        const executionId = slot?.executionId ?? slot?.sessionId;
        let generation = cancelGeneration(cancelGenerationsRef.current, chatId);
        let queued = sendQueueRef.current.get(chatId);
        const ownsClose = () => {
          const current = getStore().sessions[chatId];
          return cloudCatalogGeneration() === account && current?.cwd === cwd &&
            cancelGeneration(cancelGenerationsRef.current, chatId) === generation && sendQueueRef.current.get(chatId) === queued &&
            current?.agentId === slot?.agentId && current?.foregroundTurnId === turnId &&
            (turnId != null || (current?.executionId ?? current?.sessionId) === executionId);
        };
        const unconfirmed = () => {
          if (ownsClose() && getStore().sessions[chatId]) {
            const current = getStore().sessions[chatId], message = "Chat close could not be confirmed. Retry closing the tab.";
            if (!current.failure || current.failure.stage === "cancel") getStore().patchSession(chatId, {
              error: message, failure: { kind: "transport-closed", stage: "cancel", agentId: agentId!, message },
            });
          }
          return false;
        };
        const promise: Promise<boolean> = (async () => {
          if (!bridge || !agentId) return unconfirmed();
          const activity = closeActivityForSession(slot, { localSendInFlight: sendingChatsRef.current.has(chatId),
            queuedCount: sendQueueRef.current.get(chatId)?.length ?? 0 });
          if (activity.running || slot?.cloudStop || slot?.cloudPromptPending || slot?.status === "reconnecting" || slot?.activeTurnStartedAt != null) {
            // Reuse Stop's exact operation and positive terminal proof. Its
            // public Promise<void> also resolves on uncertainty, so it alone
            // must never authorize detach or removal of queued payloads.
            const stopping = cancel(chatId);
            const stop = cloudStopsRef.current.get(chatId);
            generation = cancelGeneration(cancelGenerationsRef.current, chatId);
            queued = sendQueueRef.current.get(chatId);
            await stopping;
            if (!stop) return unconfirmed();
            if (!await stop.promise || !ownsClose()) return false;
          }
          if (!ownsClose()) return false;
          try {
            const expectedRoute = closeRouteForSession(getStore().sessions[chatId]);
            const response = await requestClose();
            if (!ownsClose()) return false;
            if (response.type !== "AGENT_SESSION_CLOSED" || response.agentId !== agentId ||
                (response.chatId !== undefined ? response.chatId !== chatId :
                  !expectedRoute.executionId || (response.executionId ?? response.sessionId) !== expectedRoute.executionId)) return unconfirmed();
            release();
            return true;
          } catch { return unconfirmed(); }
        })().finally(() => {
          if (cloudClosesRef.current.get(chatId) === promise) cloudClosesRef.current.delete(chatId);
        });
        cloudClosesRef.current.set(chatId, promise);
        return promise;
      }
      // A conversation-only close invalidates a provider create/load that is
      // still awaiting its execution id. When a route already exists the
      // engine also cancels and settles that exact active turn before dispose.
      if (bridge && agentId) {
        // request() gives the lifecycle transaction a correlated acknowledgement
        // while still using the bridge's bounded reconnect queue. A transient
        // socket gap must not turn tab close into "keep working invisibly".
        void requestClose().catch(() => {});
      }
      // Always detach locally — including while the bridge is disconnected or
      // before a session id exists. Otherwise explicitly closed/discarded cold
      // slots are themselves an unbounded map. Detach deliberately preserves
      // the scroll anchor and policies; only explicit reset/delete removes those.
      release();
    },
    [bridge, cancel, getStore, cloudPrompts, migrateCloudSends, getCloseActivity],
  );

  useEffect(() => {
    releaseArchivedSessionRef.current = (chatId) => {
      const { running, queuedCount } = getCloseActivity(chatId);
      if (running || queuedCount > 0) return;
      const chat = useWorkspaceStore.getState().chats.find((candidate) => candidate.id === chatId);
      if (!chat?.archived) return;
      if (isCloudWorkspace(chat.folder)) void closeSession(chatId, { reason: "idle-tab" });
      else closeSession(chatId);
    };
    // Cloud work can settle on a subscribed renderer with no local send to
    // invoke its finally block. Wait for the current store notification to
    // finish before rechecking ownership and closing the archived chat.
    return useSessionsStore.subscribe((state, previous) => {
      if (state.sessions === previous.sessions && state.pendingLocalTurns === previous.pendingLocalTurns) return;
      const ended = useWorkspaceStore.getState().chats.some(({ id, archived }) => {
        const slot = state.sessions[id], previousSlot = previous.sessions[id];
        if (!archived || !slot || slot.status === "streaming" ||
            (slot === previousSlot && state.pendingLocalTurns[id] === previous.pendingLocalTurns[id])) return false;
        const current = getCloseActivity(id, state);
        if (current.running || current.queuedCount > 0) return false;
        const before = getCloseActivity(id, previous);
        return !previousSlot || before.running || before.queuedCount > 0;
      });
      if (ended) queueMicrotask(evictUnretainedTranscripts);
    });
  }, [closeSession, evictUnretainedTranscripts, getCloseActivity]);

  // Stable across renders; consumers read sessions from the store directly.
  const actions = useMemo<SessionsActions>(
    () => ({
      getSession,
      getCloseActivity,
      getSendGeneration,
      prepareForSend,
      listAgents,
      initAgent,
      refreshModelCatalog,
      ensureSession,
      sendPrompt,
      cancel,
      recoverCloudPrompt,
      stopBrowserUse,
      stopBackgroundTask,
      openBoundaryPort,
      respondToPermission,
      respondToQuestion,
      resolveCloudPlanReview,
      setMode,
      setModel,
      compactContext,
      updateConfig,
      setConfigOption,
      setGoal,
      clearGoal,
      retrySafetyReview,
      readMemorySettings,
      updateMemorySettings,
      resetMemory,
      readConfigurationProvenance,
      readProviderQuota,
      removeQueued,
      reorderQueued,
      takeBackQueued,
      getQueuedDraft,
      editQueued,
      steerQueued,
      holdQueue,
      releaseQueue,
      reset,
      listSessionsFor,
      loadIntoChat,
      refreshProviderCapabilities,
      restartAgent,
      hydrateChat,
      setRetainedChatIds,
      closeSession,
      disposeAll,
    }),
    [
      getSession,
      getCloseActivity,
      getSendGeneration,
      listAgents,
      prepareForSend,
      initAgent,
      refreshModelCatalog,
      ensureSession,
      sendPrompt,
      cancel,
      recoverCloudPrompt,
      stopBrowserUse,
      stopBackgroundTask,
      openBoundaryPort,
      respondToPermission,
      respondToQuestion,
      resolveCloudPlanReview,
      setMode,
      setModel,
      compactContext,
      updateConfig,
      setConfigOption,
      setGoal,
      clearGoal,
      retrySafetyReview,
      readMemorySettings,
      updateMemorySettings,
      resetMemory,
      readConfigurationProvenance,
      readProviderQuota,
      removeQueued,
      reorderQueued,
      takeBackQueued,
      getQueuedDraft,
      editQueued,
      steerQueued,
      holdQueue,
      releaseQueue,
      reset,
      listSessionsFor,
      loadIntoChat,
      refreshProviderCapabilities,
      restartAgent,
      hydrateChat,
      setRetainedChatIds,
      closeSession,
      disposeAll,
    ],
  );

  // The engine persists transcripts; this only keeps presentation caches
  // current. A window leaving memory is remembered at once; a settled window is
  // remembered on an idle tick, never per streamed chunk.
  useEffect(() => {
    let prevSessions = useSessionsStore.getState().sessions;
    let prevPendingTurns = useSessionsStore.getState().pendingLocalTurns;
    const settled = new Set<string>();
    let cancelCapture: (() => void) | null = null;
    const folderFor = (chatId: string, slot: AgentSessionState) =>
      slot.cwd ??
      useWorkspaceStore.getState().chats.find((chat) => chat.id === chatId)
        ?.folder;
    const capture = () => {
      cancelCapture = null;
      const sessions = useSessionsStore.getState().sessions;
      for (const chatId of settled) {
        const slot = sessions[chatId];
        if (slot?.transcriptState === "resident" && slot.status !== "streaming") {
          rememberTranscript(chatId, slot, folderFor(chatId, slot));
        }
      }
      settled.clear();
    };

    const unsubscribe = useSessionsStore.subscribe((state) => {
      if (state.pendingLocalTurns !== prevPendingTurns) {
        // A prompt this renderer just committed shows in its folder's
        // "Add chat transcripts" row at once, before the engine reports it.
        for (const [chatId, turnId] of Object.entries(state.pendingLocalTurns)) {
          if (prevPendingTurns[chatId] === turnId) continue;
          const slot = state.sessions[chatId];
          const messages = slot?.messages ?? [];
          let prompt: AgentMessage | undefined;
          for (let index = messages.length - 1; index >= 0 && !prompt; index -= 1) {
            if (messages[index].id === turnId) prompt = messages[index];
          }
          if (!slot || prompt?.kind !== "text" || prompt.role !== "user") continue;
          const chat = useWorkspaceStore.getState().chats.find((candidate) => candidate.id === chatId);
          noteLocalChatPrompt({
            chatId,
            folder: chat?.folder ?? slot.cwd,
            text: prompt.text,
            title: chat?.title ?? null,
            agentId: chat?.agentId ?? slot.agentId,
            agentName: chat?.agentName ?? slot.agentName,
            at: prompt.createdAt,
          });
        }
        prevPendingTurns = state.pendingLocalTurns;
      }
      if (state.sessions === prevSessions) return;
      const nextSessions = state.sessions;
      for (const chatId in nextSessions) {
        const slot = nextSessions[chatId];
        const before = prevSessions[chatId];
        if (slot === before) continue;
        // Any sign of history ends the known-empty fast path at once.
        if (slot.messages.length > 0 || slot.hasTranscript) forgetEmptyLocalChat(chatId);
        if (slot.transcriptState !== "resident") {
          if (before?.transcriptState === "resident") {
            rememberTranscript(chatId, before, folderFor(chatId, before));
          }
          continue;
        }
        if (slot.status === "streaming") continue;
        if (before?.transcriptState === "resident" && before.status === slot.status &&
            before.messages === slot.messages && before.leadingPrompt === slot.leadingPrompt) continue;
        if (slot.messages.length === 0) {
          // Invalidation cannot wait for an idle write: the chat may be
          // evicted or the app closed before capture runs.
          rememberTranscript(chatId, slot, folderFor(chatId, slot));
          // Engine-confirmed empty: the next launch paints it without a read.
          if (!slot.hasTranscript && !slot.transcriptPresentation) {
            rememberEmptyLocalChat(chatId, folderFor(chatId, slot));
          }
          settled.delete(chatId);
        } else {
          settled.add(chatId);
        }
      }
      for (const chatId in prevSessions) {
        if (!(chatId in nextSessions)) {
          settled.delete(chatId);
          invalidateTranscriptRequest(hydrateInFlightRef.current, chatId);
          invalidateTranscriptRequest(reconcileInFlightRef.current, chatId);
          transcriptRereadsRef.current.forget(chatId);
          pendingHydratesRef.current.delete(chatId);
          // Closed, reset or deleted: the engine's list is the only truth now.
          forgetLocalChatPrompt(chatId);
        }
      }
      prevSessions = nextSessions;
      if (settled.size > 0 && !cancelCapture) {
        const timer = window.setTimeout(capture, 750);
        cancelCapture = () => window.clearTimeout(timer);
      }
    });

    return () => {
      unsubscribe();
      cancelCapture?.();
    };
  }, []);

  // Write pending cache copies before the window goes away.
  useEffect(() => {
    // The active Local chat's settled window paints the next launch's first
    // render. A streaming turn is left to the disk copy and the engine.
    const saveBootTranscript = () => {
      const workspace = useWorkspaceStore.getState();
      const chat = workspace.activePage === "workspace"
        ? workspace.chats.find((row) => row.id === workspace.activeChatId && row.kind !== "terminal")
        : undefined;
      const slot = chat ? useSessionsStore.getState().sessions[chat.id] : undefined;
      if (!chat || !slot || slot.status === "streaming") {
        localTranscriptCache.saveBootSnapshot(null);
        return;
      }
      rememberLocalTranscript(chat.id, slot, chat.folder ?? slot.cwd);
      localTranscriptCache.saveBootSnapshot(chat.id, {
        allowTail: useSessionsStore.getState().scrollPositions[chat.id]?.atBottom !== false,
      });
    };
    const flush = () => {
      saveBootTranscript();
      flushPersistedTranscriptSummaries();
      flushPersistedTurnRows();
      void localTranscriptCache.flush();
      void cloudTranscriptCache.flush();
    };
    const stopQuit = onNativeBeforeQuit(() => {
      saveBootTranscript();
      flushPersistedTranscriptSummaries();
      flushPersistedTurnRows();
      return Promise.all([localTranscriptCache.flush(), cloudTranscriptCache.flush()]).then(() => {});
    });
    window.addEventListener("pagehide", flush);
    return () => {
      stopQuit();
      window.removeEventListener("pagehide", flush);
    };
  }, []);

  // The single point that reports agent_failed: when a slot's failure becomes
  // newly set, deduped per chat by kind and stage and cleared on recovery.
  // Metadata only, with a hash of the technical message instead of its text.
  useEffect(() => {
    let prev = useSessionsStore.getState().sessions;
    const lastSig = new Map<string, string>();
    const unsub = useSessionsStore.subscribe((state) => {
      if (state.sessions === prev) return;
      const next = state.sessions;
      for (const [chatId, slot] of Object.entries(next)) {
        if (slot === prev[chatId]) continue;
        const f = slot.failure;
        if (f) {
          const sig = `${f.kind}:${f.stage ?? ""}`;
          if (lastSig.get(chatId) !== sig) {
            lastSig.set(chatId, sig);
            trackAgentFailed({
              agentId: slot.agentId ?? "unknown",
              failure: f,
            });
          }
        } else if (lastSig.has(chatId)) {
          lastSig.delete(chatId);
        }
      }
      // Session end: a slot present last tick is gone now (closeSession /
      // reset / dispose all call removeSession). Only count slots that
      // actually started a session; outcome from the last-known failure.
      for (const [chatId, slot] of Object.entries(prev)) {
        if (next[chatId]) continue;
        lastSig.delete(chatId);
        if (!slot.agentId || !slot.sessionId) continue;
        trackAgentSessionEnded({
          agentId: slot.agentId,
          chatId,
          outcome: slot.failure ? "error" : "completed",
        });
      }
      prev = next;
    });
    return () => unsub();
  }, []);

  return <ActionsCtx.Provider value={actions}>{children}</ActionsCtx.Provider>;
}

/** Append the just-sent bubble, preserving the per-chat cap unless the reader
 *  holds paged-in history (slot.historyExpanded). */
function capUserAppend(
  messages: AgentMessage[],
  userMessage: AgentTextMessage,
  uncapped?: boolean,
): AgentMessage[] {
  const next = [...messages, userMessage];
  if (uncapped || next.length <= MAX_MESSAGES_PER_CHAT) return next;
  return next.slice(-MAX_MESSAGES_PER_CHAT);
}

/** Replace the placeholder with userMessage at the end: a queued placeholder
 *  was appended mid-turn, and the promoted bubble must start its turn after
 *  the previous turn's tail. */
function promoteToEnd(
  messages: AgentMessage[],
  id: string,
  userMessage: AgentTextMessage,
  uncapped?: boolean,
): AgentMessage[] {
  return capUserAppend(
    messages.filter((m) => m.id !== id),
    userMessage,
    uncapped,
  );
}
