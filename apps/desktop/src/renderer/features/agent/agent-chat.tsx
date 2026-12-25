import { implementPlanInNewChat, loadLatestPlan, planAttachment } from "./plan-handoff";
import { latestCodexPlan, dismissCodexPlan, implementCodexPlanHere, isCodexPlanDismissed } from "./codex-plan-review";
import { subscribeProjectCatalogChanges } from "../../state/use-projects";
import { localWorkspaceOrganizationId } from "../../state/workspace-store";
import { LocalLinksProvider } from "./local-links/provider";
import { LocalTranscriptPaintProbeMount } from "./local-transcript-paint-probe";
import { localTranscriptPerformance } from "./local-transcript-performance";
import type { ImagePreviewItem } from "./image-preview-gallery";
import {
  transcriptBenchmarkRootMetadata,
  transcriptPaintBenchmarkEnabled,
} from "./transcript-benchmark-metadata";
import { layoutScrollHeight } from "@/renderer/shared/ui/motion/soft-motion";
import { editChat } from "../../state/cloud-chat-edits";
import { composerDraftHasPayload } from "../../state/composer-draft-payload";
import { MAX_PARKED_TURNS, newParkedTurnId } from "../../state/parked-turns";
import { LocalCommandChatApprovals } from "./local-command-approvals";
import { HandoutApproval, useHandoutAsks } from "../remote-hosts/handout-approval";
import { IconButton } from "@/renderer/shared/ui/primitives/icon-button";
import { AGENT_NOTICE_ACTION, AgentNotice } from "./agent-notice";
import { getFollowUpBehavior, type FollowUpBehavior } from "../settings/follow-up-behavior";
import { notifyAgentSendFailure } from "./agent-send-failure-toast";
// AgentChat keeps no message state of its own: everything it renders comes
// from useAgentSession.

import { beginChatScrollNavigation, CHAT_SCROLL_NAVIGATION_EVENT, scrollChatToBoundary } from "./chat-scroll-navigation";
import { createStepDisclosures, isToggleStepsShortcut, setActiveChatSteps, StepDisclosuresContext } from "./step-disclosures";
import { transcriptParentId } from "./transcript-parent";
import { closeCanvasComposer, escapeCanvasComposer, useCanvasComposerHost, useCanvasComposerSlot } from "./canvas-composer-slot";
import { CanvasComposerPlaceholder, withCanvasComposerSlot } from "./canvas-composer-placeholder";
import { useTranscriptHistoryStatus } from "./use-transcript-history-status";
import { presentLeadingPrompt } from "./transcript-leading-prompt";
import React, {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useOpenChatPreviewInWorkbench } from "@/renderer/shell/workbench/use-open-browser";
import { workspacePreviewAvailable } from "../../platform/cloud-workspace-access";
import { useOpenChatFileInWorkbench, warmChatFileInWorkbench } from "@/renderer/shell/workbench/use-open-file";
import { chatFileOpenCwd } from "@/renderer/shell/workbench/direct-file-open";
import {
  materializeScrollGeometryWithin,
  registerScrollRestore,
} from "@/renderer/shell/scroll-memory";
import {
  captureScrollAnchor,
  isAtChatContentBottom,
  restoreTargetTop,
  shouldCaptureChatScroll,
  type ChatScrollPosition,
} from "./chat-scroll-anchor";
import {
  canApplyHistoryPage,
  captureHistoryPageScrollPosition,
  prependHistoryPage,
  readHistoryThrough,
  scheduleHistoryPageScrollRestore,
  bottomTrimPatch,
} from "./transcript-paging";
import { useOpenPrUrlInReviewTab } from "@/renderer/shell/pr/use-open-review-tab";
import { warmWorkspaceFiles } from "@/renderer/shell/workspace-files-cache";
import { nativeInvoke, useNativeRuntime } from "@/renderer/platform/runtime";
import { ZerosSpinner } from "@/renderer/shared/ui/loading";
import { captureDeferredFocus } from "@/renderer/shared/ui/deferred-focus";
import { listenForComposerFocusRequests, scheduleComposerFocus } from "./composer-focus-handoff";
import {
  useWorkspaceStore,
  useWorkspaceDispatch,
  recordWorkspaceActivity,
  useActiveChatId,
  useChatById,
  useBrowserPickerSelection,
  usePendingChatSubmission,
  usePendingAutoSend,
  usePendingAutoSendAt,
  useParkedTurns,
  usePendingComposerAppend,
  type ChatThread,
  type ComposerDraft,
  type ParkedTurn,
  type ChatEffort,
} from "../../state/store";
import { newChatId } from "../../state/chat-id";
import { compactAndRetryAgentTurn, retryAgentTurn, warmRetryTranscript } from "./retry-agent-turn";
import { cloudPromptAccepted, cloudPromptTurnActivity } from "./cloud-prompt-presentation";
import { shouldRenderTranscriptTurnInitially } from "./transcript-content-policy";
import { promptTerminal } from "./cloud-prompt-channel";
import { useCloudFailureRecovery } from "./use-cloud-failure-recovery";
import { TurnFailureCard } from "./turn-failure-card";
import { expandMentionsInText } from "./mentions";
import {
  useComposerEditor,
  textToDoc,
  toMessageSegments,
  messageToEditorContent,
  type ComposerInitialContent,
  type ComposerSegment,
  type ComposerSerialized,
} from "./composer-editor";
import { QueuedMessagesCard } from "./queued-messages-card";
import { openBackgroundCommand } from "../../shell/workbench/open-background-command";
import { BackgroundTasksCard } from "./background-task-activity";
import { cloudQueuedPrompt } from "./cloud-queued-prompt";
import { textFileAttachment } from "./composer-editor/attachment-io";
import { chatAttachmentName, deliverReply, formatReply, replyMessage, replySendBlocker } from "./chat-selection";
import { ChatSelectionPopup, stageChatText } from "./chat-selection-popup";
import { agentActivity, chatAgentActivity } from "./agent-activity";
import { backgroundBlocksPrompt } from "./background-task-state";
import { EmbeddedTerminalCommand } from "./embedded-terminal-command";
import { AddedDirectories } from "./added-directories";
import { PermissionCard } from "./permission-card";
import { useComposerCardFocus } from "./use-composer-card-focus";
import { askPillAgentName } from "./ask-pill-label";
import {
  ComposerAskPill,
  composerAskCardClasses,
  composerAskContentClasses,
  useComposerAskMorph,
} from "@/renderer/shared/ui/composer-ask";
import {
  browserConfirmationShouldTakeComposer,
  useBrowserConfirmation,
} from "../browser/browser-confirmation-store";
import { useAgentControlConfirmation } from "../agent-control/agent-control-confirmation-store";
import {
  nativeConfirmationFailureText,
  nativeConfirmationToPermissionRequest,
  nextNativeConfirmation,
  respondToNativeConfirmation,
} from "../agent-control/native-confirmation";
import { PlanReviewCard } from "./plan-review-card";
import { GoalCard } from "./goal-card";
import { QuestionCard } from "./question-card";
import { readPlan, isPlanReviewRequest } from "./renderers/plan-body";
import { readParkedCloudPlan } from "./cloud-plan-review";
import { CLOUD_PLAN_REVIEW_FEATURE } from "@zeros/protocol/cloud-v2-prompts";
import { WorkspaceDirectoryPicker } from "./workspace-directory-picker";
import { useProjects } from "../../state/use-projects";
import { readTurnRow, turnRowCache, turnRowKey } from "../../state/read-caches";
import { useCachedRead } from "../../state/use-cached-read";
import { findProjectForFolder } from "../../state/workspace-resolution";
import { Bot, Square, ArrowLeft, Check, GitBranch } from "lucide-react";
import {
  encodeAttachments,
  reportSkippedAttachments,
} from "./encode-attachments";
import type { ComposerAttachment } from "./composer-attachments";
import { isSubmittedComposerDocument, sendClearsChatDraft } from "./composer-submission";
import { composerSubmitState, providerFollowUpPolicy } from "./composer-submit-action";
import { registerPrActionDraftOwner } from "./pr-action-draft";
import { useCloudWorkspaceAccountAccess } from "../team/cloud-workspace-account-access";
import {
  COMPOSER_DRAG_CLS,
  COMPOSER_FILE_ACCEPT,
  COMPOSER_SEND_CLS,
  COMPOSER_SURFACE_CLS,
  COMPOSER_SURFACE_RADIUS,
  ComposerDropVeil,
  TRANSCRIPT_STATUS_ROW_CLS,
} from "./composer-shell";
import { COMPOSER_DOCK_FADE } from "@/renderer/shared/ui/composer-surface";
import { ComposerAttachmentMenu } from "./composer-attachment-menu";
import { useAttachFilesShortcut } from "./use-attach-files-shortcut";
import { ComposerResizeEdge } from "./composer-resize-edge";
import { ComposerDesignFramePill, useComposerDesignFrame } from "./composer-design-frame";
import { prepareDesignFrameAttachments, withoutAutomaticDesignFrames, type DesignFrameAttachmentSelection } from "./design-frame-attachment";
import { replaceAutomaticDesignFrameAttachments } from "./refresh-prompt-attachments";
import { hasDesignFrameAttachmentSelection } from "./design-frame-selection";
import { permissionModesAvailable, turnCheckpointsAvailable } from "./chat-feature-availability";
import { trackCloudChatMutation } from "./cloud-chat-mutation";
import {
  Conversation,
  ConversationContent,
  PromptInput,
  PromptInputBody,
  PromptInputSubmit,
  PromptInputToolbar,
  PromptInputTools,
  toast,
} from "@/renderer/shared/ui/primitives/elements";
import { Tooltip } from "@/renderer/shared/ui/primitives";
import {
  registerLiveChatDraftRestorer,
  setLiveChatDraft,
} from "./composer-live-drafts";
import {
  hasPendingTextAttachmentDelivery,
  registerLiveChatTextAttachmentStager,
  waitForPendingTextAttachmentDeliveries,
} from "./composer-text-attachment-delivery";
import { registerLiveChatFileStager } from "./composer-file-attachment-delivery";
import { createForkedChat } from "./fork-chat";
import { forkIntoNewTab } from "./fork-chat-tab";
import { markSideChatSeedSent, openSideChat as openSideChatFrom, publishReplacementChat, publishSideChat, sideChatHandoffFor, useSideChatSeed, warmSideChat as warmSideChatFrom, type SideChatSource } from "./side-chat";
import { SideChatBranchBanner } from "./side-chat-banner";
import { hasParentContext } from "./add-child-session";
import { resolveComposerPlaceholder } from "./composer-placeholder";
import {
  composerCardDock,
  composerOwnsFocus,
  nextComposerFocusAction,
  OPEN_OVERLAY_SELECTOR,
  shouldReclaimComposerFocus,
} from "./composer-focus";
import { costBumpToastShown, markCostBumpToastShown } from "./device-local";
import {
  bareInlineSlashCommand,
  slashCommandKind,
} from "../../platform/bridge/agent-events";
import type { ContentBlock } from "../../platform/bridge/agent-events";
import { useSlashCommands } from "./composer-editor/use-slash-commands";
import {
  isRecoverable,
  isTransportShaped,
} from "../../platform/bridge/failure";
import type {
  AgentMessage,
  AgentSessionControls,
  AgentSessionState,
  AgentTextMessage,
  MessageContentSegment,
} from "./use-agent-session";
import type { RendererContext } from "./renderers";
import type { FileRefLocation } from "./markdown-file-path";
import { computeEditBaselines } from "./renderers/tool-edit";
import { claudeTaskChecklist, type ClaudeTaskChecklist } from "./renderers/claude-task-list";
import { Button, cn } from "../../shared/ui";
import {
  EffortPill,
  ModelPill,
  PermissionToggle,
  PlanModeFrame,
  PlanModePill,
  ComposerConcealedContext,
} from "./composer-pills";
import { ContextGauge } from "./context-gauge";
import { ComposerTools } from "./composer-tools";
import { McpChatToasts } from "./mcp-chat-toasts";
import { sessionToolQuerySchema } from "@zeros/protocol/agent-extensions";
import {
  sessionToolsResource,
  warmPreparedSessionTools,
} from "./session-tools-cache";
import { useBridge, useBridgeStatus } from "../../platform/bridge/use-bridge";
import { BoundaryPortsPill } from "./boundary-ports";
import { useCloudWorkspaceCanEdit } from "../../state/use-cloud-workspace-can-edit";
import type { ExecutionBoundaryPortStatus } from "@zeros/protocol/containment";
import { createBrowserTab } from "@/renderer/shell/workbench/tab-model";
import {
  clearPreviewRuntimeForTab,
  stagePreviewNavigation,
} from "@/renderer/features/browser/preview-navigation";
import { ChatProvenance } from "./chat-provenance";
import {
  ChatTranscriptPills,
  TranscriptPickerDialog,
} from "./chat-transcript-pills";
import {
  loadTranscriptSnapshot,
  transcriptFileName,
  transcriptPillLabel,
  transcriptSourceKey,
} from "./chat-transcript-attach";
import {
  useChatTranscriptSummaries,
  warmChatTranscriptSummaries,
} from "./use-chat-transcript-summaries";
import type { ChatSummaryWire } from "./agent-history-client";
import type { TranscriptMode } from "./transcript-format";
import {
  agentFamily,
  agentHasPermissionMenu,
  agentModeForPermission,
  coerceModeIdForModel,
  envForChat,
  permissionForAgentMode,
  permissionModeShowsFrame,
  staticModesForAgent,
} from "./model-catalog";
import {
  composerShowsStopControl,
  QUEUED_FIRST_TURN_MAX_WAIT_MS,
  queuedFirstTurnAction,
  sendPastPermission,
  sendSessionRecoveryMode,
  unreadableTranscriptSendAction,
} from "./session-reload-lifecycle";
import { RemoteChatOffline } from "../remote-hosts/remote-computer-expired";
import { useRemoteTurn } from "../remote-hosts/remote-turn";
import { useRemoteAgentSignIn } from "../remote-hosts/use-machine-page";
import { startChatTitleRequest, settledFirstPromptForTitle } from "./chat-title";
import { permissionModeIdForDisplay } from "./permission-mode-display";
import {
  newChatBornDefaults,
  rememberModelConfiguration,
  rememberPermissionMode,
} from "./new-chat-defaults";
import { resolveModelConfiguration } from "./model-preferences";
import { ProjectContextChip } from "./project-context-chip";
import {
  invalidateAgentsCache,
  loadAgents,
  refreshAgents,
} from "./agents-cache";
import { invalidateCloudAgentRegistry, useWorkspaceAgents } from "./workspace-agent-registry";
import { isRemoteDestinationValue } from "@zeros/protocol/remote-host";
import { isCloudWorkspace, parseCloudWorkspaceKey } from "../../platform/bridge/cloud-workspace-key";
import { canSwitchPristineChat } from "./pristine-chat";
import { canReadCloudWorkspace, cloudCatalogGeneration, cloudWorkspaceDocument, subscribeCloudWorkspaces } from "../../state/cloud-workspace-catalog";
import { isRunnableAgent } from "./agent-runnable";
import { requestProviderSettings, requestUserSettingsSection } from "../settings/settings-navigation";
import { isSubscriptionProvider } from "../settings/subscription-connection";
import { latestAuthenticationRecoveryTurn } from "./auth-prompt-recovery";
import { useAgentSessions } from "./sessions-hooks";
import type { LocalQueuedPrompt } from "./local-prompt-admission";
import { useStickyBottom } from "./use-sticky-bottom";
import { navigationShortcutBlocked, resolveNavigationShortcut, type MessageNavigation } from "../../shared/lib/navigation-shortcuts";
import { hasShortcutPriorityClaim } from "./shortcut-priority";
import {
  listenForStopTurnShortcut,
  STOP_TURN_ARIA_KEYSHORTCUTS,
  STOP_TURN_SHORTCUT,
} from "./stop-turn-shortcut";
import {
  groupMessagesIntoTurns,
  isProviderTurnTail,
  turnKey,
} from "./turn-container";
import { useLocalLiveTextSource } from "./local-live-text";
import { ActivityScope } from "@/renderer/shared/ui/loading/activity-scope";
import {
  TranscriptTurn,
  type TranscriptTurnActions,
  type TranscriptTurnShared,
  type TranscriptTurnTail,
} from "./transcript-turn";
import { shareMap, shareMessageBuckets, shareSet } from "./transcript-stability";
import { Tabs, TabsList, TabsTrigger } from "@/renderer/shared/ui/primitives/tabs";
import { SubagentCard } from "./renderers/tool-subagent";
import { AgentSessionOptions } from "./agent-session-options";
import { isSessionPlanMode, sessionComposerOptions } from "./session-config-options";
import { useLatestCallback } from "@/renderer/shared/lib/use-latest-callback";
import { tailTurnInFlight } from "./tail-indicators";
import { cloudPresentationRunning } from "./cloud-turn-presentation";
import { pickActiveWorkflow } from "./workflow-activity";
import { stabilizeTurns } from "./stable-turns";
import { turnFailureForCard } from "./turn-failure";
import { watchChatScrollbarReveal } from "./chat-scrollbar-reveal";
import { JumpToLatestButton } from "./jump-pills";
import {
  CheckpointRail,
  sameCheckpoints,
  type Checkpoint,
} from "./checkpoint-rail";
import { invalidateChatPromptIndex, mergePromptIndex, useChatPromptIndex } from "./chat-prompt-index";
import {
  usePendingLocalTurnId,
  useSessionsStore,
} from "./sessions-store";
import { acceptsProvisionalLocalSend } from "./local-transcript-presentation";
import { bootTimeline } from "../../platform/observability/boot-timeline";
import {
  AGENT_REGISTRY_VERIFICATION_DELAY_MS,
  canVerifyAgentRegistryInBackground,
} from "./agent-registry-verification";
import { collectPendingQuestionToolCallIds } from "./pending-question-tools";
import {
  windowOlderMessages as ipcWindowOlderMessages,
  cachedWindowOlderMessages as ipcCachedWindowOlderMessages,
  truncateMessagesFrom as ipcTruncateMessagesFrom,
  persistTranscriptRow,
  switchCloudChatAgent,
} from "./agent-history-client";
import {
  buildHarnessSwitchMessage,
  handoffContextPrefix,
  harnessSwitchTranscriptMode,
  stagedPickOnSend,
  heldSwitchSend,
  notSentComposerContents,
  appendComposerContent,
  handoffAppliesTo,
  type PendingHandoff,
  isHarnessChange,
  isPendingPick,
  commitHarnessSwitch,
  type HarnessSwitchCommit,
  pickLabel,
  type AgentModelPick,
} from "./harness-switch";

/** How long an empty chat waits for its folder's transcript list before it
 * shows the workspace rows instead of nothing. */
const TRANSCRIPT_LIST_GRACE_MS = 400;

// Plan mode is Claude's "plan" or Codex's "read-only" ("Plan only; no edits or
// commands").
const PLAN_MODE_RX = /plan|read.?only/i;

/** Read-only transcripts never pend on a question. Shared and never mutated. */
const NO_PENDING_QUESTION_TOOL_CALL_IDS = new Set<string>();

/** The queue card's rows for a chat's parked messages: `parked:<turn id>`. */
const PARKED_ROW_PREFIX = "parked:";

/** The parked turn a queue row shows, or null for a row the session queued. */
function parkedRowTurnId(rowId: string): string | null {
  return rowId.startsWith(PARKED_ROW_PREFIX) ? rowId.slice(PARKED_ROW_PREFIX.length) : null;
}

function parkedTurnContent(draft: ComposerDraft): ComposerInitialContent {
  return { json: draft.json ?? (draft.text.trim() ? textToDoc(draft.text) : null), attachments: draft.attachments };
}

interface AgentChatProps {
  /** The session hook keeps append-only Local prose in its live message. */
  liveTextUpdates?: boolean;
  /** Saved workspace history shares the transcript, with all writing disabled. */
  readOnly?: boolean;
  composerReplacement?: React.ReactNode;
  /** The chat shows in an unfocused split pane, so its composer is the Ask
   *  pill (shared/ui/composer-ask.tsx). */
  composerCollapsed?: boolean;
  session: AgentSessionState &
    AgentSessionControls & { hydrateChat(options?: { retry?: boolean }): Promise<void> };
  onBack: () => void;
  /** Optional right-aligned header slot; when provided it replaces the default back button. */
  headerActions?: React.ReactNode;
  /** The backing ChatThread enables the composer's persisted model, effort and
   *  permission pills. Without it the composer is minimal. */
  chatId?: string;
  /** False for a retained chat whose complete DOM is currently off-screen. */
  surfaceActive?: boolean;
  /** The chat's exact prepared cwd has not been published by workspace.create.
   * The composer remains interactive, but Send becomes an exact-chat intent
   * that drains only after provisioning and session readiness. */
  workspaceProvisioning?: boolean;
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

/** One older page before `cursor`: a provisional cloud copy reads the native
 * cache it was painted from, anything else reads history over the bridge. */
async function readOlderHistoryPage(chatId: string, slot: AgentSessionState, cursor: string, limit: number) {
  const cached = slot.transcriptState === "loading" && isCloudWorkspace(slot.cwd) ? slot.transcriptPresentation?.cloudCache : undefined;
  if (!cached) return { older: await ipcWindowOlderMessages(chatId, limit, cursor), cachedPage: null };
  const cachedPage = await ipcCachedWindowOlderMessages(chatId, limit, cursor, cached);
  return { older: cachedPage?.messages ?? [], cachedPage };
}

export function AgentChat(props: AgentChatProps) {
  const chat = useChatById(props.chatId);
  const cwd = chat?.folder ?? props.session.cwd;
  return <LocalLinksProvider cwd={cwd} active={props.surfaceActive ?? true}>
    <ActivityScope.Provider value={cwd && !isCloudWorkspace(cwd) ? props.surfaceActive ?? true : undefined}>
      <AgentChatBody {...props} />
    </ActivityScope.Provider>
  </LocalLinksProvider>;
}

function AgentChatBody({
  liveTextUpdates = false,
  readOnly = false,
  composerReplacement,
  composerCollapsed = false,
  session,
  onBack,
  headerActions,
  chatId,
  surfaceActive: hostSurfaceActive = true,
  workspaceProvisioning = false,
}: AgentChatProps) {
  const execution = session.executionId ?? session.sessionId;
  const childScope = session.cwd;
  const childTabId = useId();
  const childTabTriggerRef = useRef<HTMLButtonElement>(null);
  const focusChildTab = useRef(false);
  const [childTab, setChildTab] = useState<{
    chatId: typeof chatId; cwd: typeof childScope; execution: typeof execution; toolId: string; nativeId?: string; selected: boolean;
  } | null>(null);
  const openChild = useCallback((toolId: string, nativeId?: string) => {
    if (!hostSurfaceActive) return;
    focusChildTab.current = true;
    setChildTab({ chatId, cwd: childScope, execution, toolId, nativeId, selected: true });
  }, [chatId, childScope, execution, hostSurfaceActive]);
  const childTool = useMemo(() => {
    if (!childTab || childTab.chatId !== chatId || childTab.cwd !== childScope || childTab.execution !== execution) return undefined;
    return session.messages.find((message): message is import("./use-agent-session").AgentToolMessage =>
      message.kind === "tool" && message.toolKind === "subagent" &&
      message.toolCallId === childTab.toolId && (childTab.nativeId === undefined || message.childSessionId === childTab.nativeId));
  }, [chatId, childScope, childTab, execution, session.messages]);
  const childActive = Boolean(childTool && childTab?.selected);
  useLayoutEffect(() => {
    if (!focusChildTab.current || !childActive || !hostSurfaceActive) return;
    focusChildTab.current = false;
    childTabTriggerRef.current?.focus({ preventScroll: true });
  }, [childActive, childTool?.id, hostSurfaceActive]);
  const surfaceActive = hostSurfaceActive && !childActive;
  const interactive = surfaceActive && !readOnly;
  // Hoisted so the draft seeding below can read state on first render.
  const dispatch = useWorkspaceDispatch();
  const activeChatId = useActiveChatId();
  const transcriptActive = surfaceActive && activeChatId === chatId;
  // Ask agent on the Design canvas hosts this composer over the canvas.
  useCanvasComposerHost(chatId, interactive);
  const canvasComposerSlot = useCanvasComposerSlot(interactive ? chatId : null);
  const canvasComposerSlotRef = useRef(canvasComposerSlot);
  canvasComposerSlotRef.current = canvasComposerSlot;
  const transcriptBenchmarkEnabled = transcriptPaintBenchmarkEnabled;
  const transcriptWindowVersion = transcriptBenchmarkEnabled ? localTranscriptPerformance.windowVersion(chatId) : undefined;
  const transcriptAcceptedRevision = transcriptBenchmarkEnabled ? localTranscriptPerformance.acceptedRevision(chatId) : null;
  const transcriptBenchmarkMetadata = transcriptBenchmarkRootMetadata(
    transcriptBenchmarkEnabled,
    transcriptWindowVersion,
    transcriptAcceptedRevision,
  );
  const browserPickerSelection = useBrowserPickerSelection();
  const pendingChatSubmission = usePendingChatSubmission();
  const pendingAutoSend = usePendingAutoSend(chatId);
  // The stamp, not just the flag: the park's release site bounds its own wait
  // (see queuedFirstTurnAction).
  const pendingAutoSendAt = usePendingAutoSendAt(chatId);
  // The parked messages: queue rows in send order, sent from here rather than
  // the composer.
  const parkedTurns = useParkedTurns(chatId);
  /** Why the parked rows didn't send, shown on them until they are re-armed. */
  const [parkedNotSentReason, setParkedNotSentReason] = useState<string | null>(null);
  // The row going out now. The arm is consumed when the rows start to send;
  // they are not "not sent" meanwhile.
  const [parkedSendingId, setParkedSendingId] = useState<string | null>(null);
  /** True while the parked rows go out one by one (drainParkedTurns). */
  const parkedDrainingRef = useRef(false);
  const pendingComposerAppend = usePendingComposerAppend();
  const chatThread = useChatById(chatId);
  // A cached window (cloud restore cache or the Local boot cache) paints while
  // the authoritative read is pending. It is read-only presentation until then.
  const provisionalTranscript = session.transcriptState === "loading" && !!session.transcriptPresentation;
  const transcriptReadOnly = readOnly || provisionalTranscript;
  const liveTextSource = useLocalLiveTextSource(liveTextUpdates && !transcriptReadOnly, chatId,
    session.cwd, session.executionId ?? session.sessionId);
  // A Local chat known to be empty shows its empty state while the engine
  // confirms it (e.g. right after a restart), never a blank pane.
  const emptyStateReady = session.transcriptState === "resident" ||
    provisionalTranscript && session.transcriptPresentation?.empty === true && session.messages.length === 0;
  // Cloud agents expose no native goals.
  const goalsAvailable = !isCloudWorkspace(chatThread?.folder);
  const browserConfirmation = useBrowserConfirmation(chatId);
  const agentControlConfirmation = useAgentControlConfirmation(chatId);
  const workflows = session.workflows;
  const activeWorkflow = useMemo(
    () => pickActiveWorkflow(workflows),
    [workflows],
  );
  const nativeReady = useNativeRuntime().ready;
  // Seed once per chat so each retained editor starts from its own persisted draft.
  const seededDraft = chatId
    ? useWorkspaceStore.getState().chatComposerDrafts[chatId]
    : undefined;
  // The editor's JSON is the draft's source of truth; seed it once.
  const initialContentRef = useRef<ComposerInitialContent | null>(
    seededDraft
      ? {
          json:
            seededDraft.json ??
            (seededDraft.text ? textToDoc(seededDraft.text) : null),
          attachments: seededDraft.attachments,
        }
      : null,
  );
  // Latest live-draft snapshot for the sidebar's synchronous read + the
  // unmount persist. Seeded so a remount before any edit keeps the draft.
  const composerLiveRef = useRef<{
    text: string;
    attachments: ComposerAttachment[];
    json: object | null;
  }>({
    text: seededDraft?.text ?? "",
    attachments: seededDraft?.attachments ?? [],
    json: seededDraft?.json ?? null,
  });
  // Indirections so the once-built editor + early keybind handlers reach the
  // current handlers (which are defined below the editor hook).
  const submitRef = useRef<(recordActivity?: boolean) => void>(() => {});
  const updateLiveDraftRef = useRef<() => void>(() => {});
  const composerFocusRef = useRef<() => void>(() => {});
  const modelPickerCloseFocusRef = useRef<() => void>(() => {});
  const composerCardRef = useRef<HTMLDivElement>(null);
  const composerDockRef = useRef<HTMLDivElement>(null);
  const askPillRef = useRef<HTMLButtonElement>(null);
  const askLabelRef = useRef<HTMLSpanElement>(null);
  const navigateFailureRecovery = useCallback((page: "settings" | "customize") => {
    dispatch({ type: "SET_ACTIVE_PAGE", page });
  }, [dispatch]);
  const manageMcpInCustomize = useCallback(() => dispatch({ type: "SET_ACTIVE_PAGE", page: "customize" }), [dispatch]);
  const chooseModel = useCallback(() => {
    const composer = composerCardRef.current;
    if (!composer || composer.closest("[inert], [hidden]") || getComputedStyle(composer).display === "none") return;
    const trigger = composer.querySelector("[data-model-pill-label]")?.closest("button");
    if (!trigger || trigger.disabled) return;
    trigger.focus();
    if (trigger.getAttribute("aria-expanded") !== "true") trigger.click();
  }, []);
  const showComposerTools = useCallback(() => {
    const composer = composerCardRef.current;
    if (!composer || composer.closest("[inert], [hidden]") || getComputedStyle(composer).display === "none") return;
    const trigger = composer.querySelector<HTMLButtonElement>("[data-composer-tools-trigger]");
    if (!trigger || trigger.disabled) return;
    trigger.focus();
    if (trigger.getAttribute("aria-expanded") !== "true") trigger.click();
  }, []);
  const startFreshSession = useCallback(() => {
    if (chatThread) dispatch({ type: "ADD_CHAT", chat: createForkedChat(chatThread) });
  }, [chatThread, dispatch]);
  const retrySessionPreparation = useLatestCallback(() => prepareSessionTools());
  const { openProvider: openCloudProvider, openMcpConnection, openModelPicker,
    startNewSession, retryPreparation } = useCloudFailureRecovery({
    folder: chatThread?.folder ?? session.cwd, chatId,
    executionId: session.executionId ?? session.sessionId,
    active: interactive && !transcriptReadOnly, navigate: navigateFailureRecovery, chooseModel,
    startNewSession: chatThread ? startFreshSession : undefined, retryPreparation: retrySessionPreparation,
  });
  const openCustomizeForMcp = useCallback(() => navigateFailureRecovery("customize"), [navigateFailureRecovery]);
  const mcpToastSessionQuery = useMemo(() => {
    const parsed = sessionToolQuerySchema.safeParse({ agentId: session.agentId ?? chatThread?.agentId, sessionId: session.executionId,
      workspaceId: session.cwd ?? chatThread?.folder });
    return parsed.success ? parsed.data : null;
  }, [session.agentId, session.executionId, session.cwd, chatThread?.agentId, chatThread?.folder]);
  // activeTurnStartedAt is the last user message's createdAt; turn-scoped
  // chrome compares against it.
  const activeTurnStartedAt = useMemo(() => {
    for (let i = session.messages.length - 1; i >= 0; i--) {
      const m = session.messages[i];
      if (m.kind === "text" && (m as AgentTextMessage).role === "user") {
        return m.createdAt;
      }
    }
    return 0;
  }, [session.messages]);
  // Subagent children render inside their parent's SubagentCard and are hidden
  // from the top level. Edits are never merged; each renders as its own row.
  const { visibleMessages, subagentChildren, editBaselines, queuedMessages } =
    useMemo(() => {
      const shadowed = new Set<string>();
      const subagentChildren = new Map<
        string,
        import("./use-agent-session").AgentMessage[]
      >();
      // Cloud queue acceptance and provider acceptance are different facts.
      // Keep every unaccepted cloud message in the composer queue, including
      // a dispatched command whose provider turn has not started yet.
      const cloud = isCloudWorkspace(session.cwd);
      const queuedMessages: AgentTextMessage[] = [];
      // Tool calls present in THIS window. A child is only shadowed when its
      // parent SubagentCard is here to render it — the hydrate window (or a
      // truncation) can cut between a parent and its children, and shadowing
      // an orphan made that content silently unreachable (blank turn).
      const presentToolIds = new Set<string>();
      for (const m of session.messages) {
        if (m.kind === "tool") {
          presentToolIds.add(
            (m as import("./use-agent-session").AgentToolMessage).toolCallId,
          );
        }
      }
      for (const m of session.messages) {
        const awaitingAgent = cloud && session.cloudPromptPending && m.id === session.foregroundTurnId;
        if (m.kind === "text" && (awaitingAgent || m.queued &&
            (cloud || m.queuedPresentation !== "active-turn" && m.queuedDelivery !== "sending"))) {
          // The original message and payload stay owned by the in-flight RPC.
          // This projection cannot edit, remove or resend an ambiguous command.
          queuedMessages.push(awaitingAgent ? { ...m, queued: true, queuedDelivery: "sending", queuedEditable: false } : m);
          shadowed.add(m.id);
          continue;
        }
        const parentId = transcriptParentId(m);
        if (!parentId || !presentToolIds.has(parentId)) continue;
        const bucket = subagentChildren.get(parentId) ?? [];
        bucket.push(m);
        subagentChildren.set(parentId, bucket);
        shadowed.add(m.id);
      }
      const visible =
        shadowed.size === 0
          ? session.messages
          : session.messages.filter((m) => !shadowed.has(m.id));
      // Pre-edit baselines so a Write that overwrites a file the agent already
      // wrote this session shows what changed, not the whole file as additions.
      const editBaselines = computeEditBaselines(session.messages);
      return {
        visibleMessages: visible,
        subagentChildren,
        editBaselines,
        queuedMessages,
      };
    }, [session.messages, session.cwd, session.cloudPromptPending, session.foregroundTurnId]);
  // Messages parked before their chat could run them dock as the first queue
  // rows, one per Send and in send order, ahead of anything the session itself
  // queued.
  const parkedTurnRows = useMemo((): AgentTextMessage[] => (parkedTurns ?? []).filter(composerDraftHasPayload).map((turn) => {
    const attachments = turn.attachments.map((attachment) => ({
      name: attachment.name,
      mimeType: attachment.mimeType,
      kind: attachment.kind === "image" || attachment.kind === "text" ? attachment.kind : "file" as const,
    }));
    return {
      id: `${PARKED_ROW_PREFIX}${turn.id}`, kind: "text", role: "user", text: turn.text, createdAt: 0, queued: true,
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(parkedSendingId === turn.id ? { queuedDelivery: "sending" as const, queuedEditable: false } : {}),
    };
  }), [parkedTurns, parkedSendingId]);
  const dockQueue = useMemo(
    () => parkedTurnRows.length > 0 ? [...parkedTurnRows, ...queuedMessages] : queuedMessages,
    [parkedTurnRows, queuedMessages],
  );
  const parkedTurnNotSent = !readOnly && parkedTurnRows.length > 0 && !pendingAutoSend && parkedSendingId === null;
  // Rebuilt per streamed chunk; the context sees a new list only when a
  // task's subject or state, or the latest task row, changes.
  const taskChecklistKey = useMemo(() => {
    const list = claudeTaskChecklist(visibleMessages);
    return list ? JSON.stringify(list) : "";
  }, [visibleMessages]);
  const taskChecklist = useMemo<ClaudeTaskChecklist | null>(
    () => (taskChecklistKey ? JSON.parse(taskChecklistKey) : null),
    [taskChecklistKey],
  );
  const livePendingLocalTurnId = usePendingLocalTurnId(chatId);
  const pendingLocalTurnId = readOnly || isCloudWorkspace(session.cwd) && session.cloudPromptPending ? null : livePendingLocalTurnId;
  const activity = readOnly ? null : agentActivity(session, pendingLocalTurnId);
  const backgroundContinuationActive = agentFamily(session.agentId) === "claude" && activity !== null && session.status !== "streaming";
  const waitingForBackgroundTasks = activity === "waiting";
  const untitled = chatThread?.title === "Untitled" || chatThread?.title === "New chat";
  // Recomputed per streamed chunk, but the request below re-arms only when
  // the chosen prompt itself changes.
  const titleCandidate = useMemo(
    () => (untitled ? settledFirstPromptForTitle({ status: session.status, messages: session.messages,
      ...(isCloudWorkspace(session.cwd) ? { accepted: (id: string) => cloudPromptAccepted(session.cloudOutbox, id) } : {}) }) : null),
    [untitled, session.status, session.messages, session.cwd, session.cloudOutbox],
  );
  const titleMessageId = titleCandidate?.messageId ?? null;
  const titlePrompt = titleCandidate?.prompt ?? null;
  const seededTitle = chatThread?.title ?? null;
  useEffect(() => {
    if (
      readOnly ||
      !surfaceActive ||
      !chatId ||
      !seededTitle ||
      backgroundContinuationActive ||
      !titleMessageId ||
      !titlePrompt
    )
      return;
    return startChatTitleRequest({
      chatId,
      messageId: titleMessageId,
      prompt: titlePrompt,
      expectedTitle: seededTitle,
      dispatch,
    });
  }, [
    readOnly,
    backgroundContinuationActive,
    surfaceActive,
    chatId,
    seededTitle,
    dispatch,
    titleMessageId,
    titlePrompt,
  ]);
  const remoteTurn = useRemoteTurn(chatId, session.messages, surfaceActive, session.leadingPrompt);
  const isStreaming = remoteTurn.running || (
    !readOnly &&
    !(isCloudWorkspace(session.cwd) && session.cloudPromptPending) &&
    (agentFamily(session.agentId) === "claude"
      ? activity === "running"
      : chatAgentActivity(session) === "running"));
  const respondToQuestion = useCallback(
    (text: string) => {
      if (transcriptReadOnly) return;
      if (chatThread?.folder) recordWorkspaceActivity(chatThread.folder);
      session.sendPrompt(text, text).catch(() => {
        /* error surfaces via session.error */
      });
    },
    [chatThread?.folder, session, transcriptReadOnly],
  );
  // The global PermissionBar and each tool card's inline Allow/Deny share this call.
  const respondToPermission = useCallback(
    (
      response: import("../../platform/bridge/agent-events").RequestPermissionResponse,
      onAccepted?: () => void,
    ) => {
      if (transcriptReadOnly) return;
      if (chatThread?.folder) recordWorkspaceActivity(chatThread.folder);
      session.respondToPermission(response, onAccepted);
    },
    [chatThread?.folder, session, transcriptReadOnly],
  );
  // Bound to this chat so inline permission controls need not know which chat
  // they are in.
  const policyChatId = chatId;
  const recordPolicy = useCallback(
    (rule: import("./policies").PolicyRule) => {
      if (transcriptReadOnly || !policyChatId) return;
      useSessionsStore.getState().addPolicy(policyChatId, rule);
    },
    [policyChatId, transcriptReadOnly],
  );
  const setModeForCtx = useMemo(
    () =>
      !transcriptReadOnly && session.setMode
        ? (modeId: string) => {
            void session.setMode!(modeId);
          }
        : null,
    [session, transcriptReadOnly],
  );
  // The rail publishes its scroll-spy pass here so the scroll-restore layout
  // effect can light the right tick before first paint.
  const checkpointRecomputeRef = useRef<(() => void) | null>(null);
  const checkpointNavigateRef = useRef<((direction: MessageNavigation) => boolean) | null>(null);
  const checkpointJumpRef = useRef<((id: string) => void) | null>(null);
  // A prompt paged in from the rail's index, jumped to once its turn renders.
  const pendingCheckpointJumpRef = useRef<string | null>(null);
  // A count, not a flag: several queued sends can await their turn, and each new
  // last checkpoint consumes one (see the last-checkpoint effect below).
  const pendingSendScrollCountRef = useRef(0);

  // Editing a past prompt truncates history at that message and resends it. It
  // never reverts files on disk; that is a separate operation.
  // The canvas hook and bridge are declared below; read them at submission time.
  const cloudFrameCaptureRef = useRef<ReturnType<typeof useComposerDesignFrame>["captureCloud"]>(() => undefined);
  const designFrameCaptureRef = useRef<() => DesignFrameAttachmentSelection | null>(() => null);
  const capabilitiesBridgeRef = useRef<ReturnType<typeof useBridge>>(null);
  const editAndResubmit = useCallback(
    async (
      messageId: string,
      editedText: string,
      // ALL staged attachments (reconstructed originals + new), inline.
      attachments: ComposerAttachment[],
      segments?: ComposerSegment[],
    ) => {
      const trimmed = editedText.trim();
      if (transcriptReadOnly || !chatId) return;
      if (trimmed.length === 0 && attachments.length === 0) {
        return;
      }
      const folder = chatThread?.folder ?? session.cwd;
      const cloud = isCloudWorkspace(folder), action = trackCloudChatMutation(chatId, folder);
      try {
        if (!action.isCurrent()) return false;
        if (chatThread?.folder) recordWorkspaceActivity(chatThread.folder);
        if (!cloud && session.status === "streaming") {
          try { await session.cancel?.(); } catch { /* Local cancellation remains best-effort. */ }
        }
        const editedDesignFrame = cloud ? null : designFrameCaptureRef.current();
        const bridge = capabilitiesBridgeRef.current;
        if (editedDesignFrame && !bridge) throw new Error("The frame context connection is unavailable.");
        const designAttachments = cloud ? await cloudFrameCaptureRef.current()?.() ?? []
          : editedDesignFrame ? await prepareDesignFrameAttachments(bridge!, editedDesignFrame) : [];
        if (!action.isCurrent()) return false;
        const { blocks: newBlocks, bubbleAttachments: newBubbleMeta, bubbleAttachmentById, skipped: skippedOnEdit } = await encodeAttachments([...attachments, ...designAttachments], {
          supportsImage: session.initialize?.agentCapabilities?.promptCapabilities?.image !== false,
          cwd: session.cwd || null, chatId, agentId: session.agentId,
        });
        if (!action.isCurrent()) return false;
        reportSkippedAttachments(skippedOnEdit, toast.warning);
        if (skippedOnEdit.length > 0) return false;
        const messageSegments = toMessageSegments(segments ?? [], attachments, bubbleAttachmentById);
        for (const attachment of designAttachments) {
          messageSegments.push(...toMessageSegments([{ type: "attachment", attachmentId: attachment.id,
            name: attachment.name, mimeType: attachment.mimeType, kind: attachment.kind }], [attachment], bubbleAttachmentById));
        }
        if (!cloud) useSessionsStore.getState().truncateMessagesFromInMemory(chatId, messageId);
        try { await ipcTruncateMessagesFrom(chatId, messageId); }
        catch {
          if (cloud) {
            if (action.isCurrent()) toast.error("Couldn’t edit the message", { description: "The history change could not be confirmed. Your edit has been kept." });
            return false;
          }
          // The Local browser fixture has no persistence transport.
        }
        if (!action.isCurrent()) return false;
        if (cloud) useSessionsStore.getState().truncateMessagesFromInMemory(chatId, messageId);
        pendingSendScrollCountRef.current += 1;
        session.sendPrompt(trimmed, trimmed, newBlocks.length > 0 ? newBlocks : undefined,
          newBubbleMeta.length > 0 ? newBubbleMeta : undefined, messageSegments.length > 0 ? messageSegments : undefined)
          .catch(() => { /* The session surfaces send failures. */ });
      } finally { action.dispose(); }
    },
    [chatId, chatThread?.folder, session, transcriptReadOnly],
  );

  // The composer hook below defines openPreview; read it through a ref so
  // messageCtx stays stable.
  const openPreviewRef = useRef<((src: string) => void) | null>(null);
  const previewImageThroughRef = useCallback((src: string) => {
    openPreviewRef.current?.(src);
  }, []);
  const openPreviewGalleryRef = useRef<((items: readonly ImagePreviewItem[], index: number) => void) | null>(null);
  const previewImagesThroughRef = useCallback((items: readonly ImagePreviewItem[], index: number) => {
    openPreviewGalleryRef.current?.(items, index);
  }, []);
  // Read through refs: the cwd resolves later and the open helper's identity
  // changes, but messageCtx must stay stable.
  const chatCwdRef = useRef<string | undefined>(undefined);
  const openChatFile = useOpenChatFileInWorkbench();
  const openChatFileRef = useRef(openChatFile);
  useEffect(() => {
    openChatFileRef.current = openChatFile;
  }, [openChatFile]);
  // A chat on another computer has its own composer, so it is read-only here. Its workspace is still open beside it.
  const opensFiles = !readOnly || isRemoteDestinationValue(chatThread?.folder);
  const warmFileThroughRef = useCallback(
    (path: string) => {
      if (opensFiles) warmChatFileInWorkbench(chatCwdRef.current, path);
    },
    [opensFiles],
  );
  const openChatPreview = useOpenChatPreviewInWorkbench();
  const chatPreviewRef = useRef({ chatId: chatId ?? "", executionId: session.executionId ?? undefined, ports: session.boundaryPorts ?? undefined });
  chatPreviewRef.current = { chatId: chatId ?? "", executionId: session.executionId ?? undefined, ports: session.boundaryPorts ?? undefined };
  const openPreviewUrlThroughRef = useCallback((url: string) => openChatPreview(chatCwdRef.current, url, chatPreviewRef.current), [openChatPreview]);
  const openFileThroughRef = useCallback(
    (path: string, location?: FileRefLocation) => {
      if (opensFiles) openChatFileRef.current(chatCwdRef.current, path, location);
    },
    [opensFiles],
  );
  // A link to the active workspace's PR opens its Review tab. Read through a ref
  // to keep messageCtx stable.
  const openPrUrl = useOpenPrUrlInReviewTab();
  const openPrUrlRef = useRef(openPrUrl);
  useEffect(() => {
    openPrUrlRef.current = openPrUrl;
  }, [openPrUrl]);
  const openPrUrlThroughRef = useCallback(
    (url: string) => openPrUrlRef.current(url),
    [],
  );
  // Keep pending records inspectable; only blocking asks pause live activity.
  const hasBlockingQuestion = session.pendingQuestions.some((question) => question.request.blocking);
  const pendingQuestionToolCallIds = useMemo(() => {
    return collectPendingQuestionToolCallIds(
      session.pendingQuestions,
      session.messages,
    );
  }, [session.pendingQuestions, session.messages]);
  const retrySafetyReviewRef = useRef(session.retrySafetyReview);
  retrySafetyReviewRef.current = session.retrySafetyReview;
  const retrySafetyReviewThroughRef = useCallback((retryId: string) => {
    if (transcriptReadOnly) return Promise.resolve();
    const retry = retrySafetyReviewRef.current;
    return retry
      ? retry(retryId)
      : Promise.reject(new Error("Safety retry is unavailable."));
  }, [transcriptReadOnly]);
  const openBrowserSettings = useCallback(() => {
    if (!interactive) return;
    requestUserSettingsSection("browser-use");
    dispatch({ type: "SET_ACTIVE_PAGE", page: "settings" });
  }, [dispatch, interactive]);
  // Every streamed chunk re-renders AgentChat with a new session object and
  // re-derives these collections from the whole message list. Share unchanged
  // collections and route session-bound handlers through their newest closure,
  // so the renderer context (and every memoized turn reading it) stays
  // referentially stable while another message streams. Only a committed
  // render becomes the sharing baseline.
  const sharedCtxRef = useRef<{
    subagentChildren?: Map<string, AgentMessage[]>;
    editBaselines?: Map<string, string>;
    pendingQuestionToolCallIds?: Set<string>;
  }>({});
  const stableSubagentChildren = useMemo(
    () => shareMessageBuckets(sharedCtxRef.current.subagentChildren, subagentChildren),
    [subagentChildren],
  );
  const stableEditBaselines = useMemo(
    () => shareMap(sharedCtxRef.current.editBaselines, editBaselines),
    [editBaselines],
  );
  const stablePendingQuestionToolCallIds = useMemo(
    () => shareSet(sharedCtxRef.current.pendingQuestionToolCallIds, pendingQuestionToolCallIds),
    [pendingQuestionToolCallIds],
  );
  useLayoutEffect(() => {
    sharedCtxRef.current = {
      subagentChildren: stableSubagentChildren,
      editBaselines: stableEditBaselines,
      pendingQuestionToolCallIds: stablePendingQuestionToolCallIds,
    };
  }, [stableSubagentChildren, stableEditBaselines, stablePendingQuestionToolCallIds]);
  const respondToQuestionThroughRef = useLatestCallback(respondToQuestion);
  const respondToPermissionThroughRef = useLatestCallback(respondToPermission);
  const editAndResubmitThroughRef = useLatestCallback(editAndResubmit);
  const setModeThroughRef = useLatestCallback((modeId: string) => {
    setModeForCtx?.(modeId);
  });
  const setModeAvailable = setModeForCtx !== null;
  // A plan row's hand-off; handPlanToNewChat is declared with the plan review.
  const implementPlanThroughRef = useLatestCallback((planText: string) => { handPlanToNewChat(planText); });
  const planHandoffAvailable = interactive && !readOnly && !transcriptReadOnly && !!chatThread;
  // Turns read this context; each TurnEventList derives its own isStreaming
  // and lastMessageId, so those two never re-render settled turns.
  const { slashCommands: sentSlashCommands } = useSlashCommands({
    cwd: readOnly ? null : session.cwd ?? chatThread?.folder ?? null,
    agentId: session.agentId ?? chatThread?.agentId ?? null,
    availableCommands: session.availableCommands,
    active: surfaceActive,
  });
  const transcriptCtx: RendererContext = useMemo(
    () => ({
      transcriptReadOnly,
      openChild,
      isStreaming: false,
      lastMessageId: null,
      activeTurnStartedAt,
      subagentChildren: stableSubagentChildren,
      claudeTaskChecklist: taskChecklist,
      editBaselines: stableEditBaselines,
      respondToQuestion: respondToQuestionThroughRef,
      pendingQuestionToolCallIds: transcriptReadOnly
        ? NO_PENDING_QUESTION_TOOL_CALL_IDS
        : stablePendingQuestionToolCallIds,
      hasBlockingQuestion: remoteTurn.asking || (!transcriptReadOnly && hasBlockingQuestion),
      offline: remoteTurn.offline,
      pendingPermission: transcriptReadOnly ? null : session.pendingPermission,
      respondToPermission: respondToPermissionThroughRef,
      retrySafetyReview: retrySafetyReviewThroughRef,
      safetyReviewRetries: transcriptReadOnly ? undefined : session.safetyReviewRetries,
      recordPolicy,
      chatId: chatId ?? null,
      setMode: setModeAvailable ? setModeThroughRef : null,
      editAndResubmit: editAndResubmitThroughRef,
      previewImage: previewImageThroughRef,
      previewImages: readOnly ? undefined : previewImagesThroughRef,
      attachmentCwd: chatThread?.folder ?? session.cwd ?? null,
      slashCommands: sentSlashCommands,
      attachmentImagesActive: surfaceActive,
      liveTextSource,
      openFile: openFileThroughRef,
      warmFile: warmFileThroughRef,
      openPrUrl: readOnly ? undefined : openPrUrlThroughRef,
      openPreviewUrl: readOnly ? undefined : openPreviewUrlThroughRef,
      openBrowserSettings: interactive ? openBrowserSettings : undefined,
      openMcpConnection,
      implementPlanInNewChat: planHandoffAvailable ? implementPlanThroughRef : undefined,
    }),
    [
      openChild,
      planHandoffAvailable,
      implementPlanThroughRef,
      openBrowserSettings,
      openMcpConnection,
      interactive,
      activeTurnStartedAt,
      stableSubagentChildren,
      taskChecklist,
      stableEditBaselines,
      respondToQuestionThroughRef,
      stablePendingQuestionToolCallIds,
      hasBlockingQuestion,
      remoteTurn.asking,
      remoteTurn.offline,
      session.pendingPermission,
      respondToPermissionThroughRef,
      retrySafetyReviewThroughRef,
      session.safetyReviewRetries,
      recordPolicy,
      chatId,
      setModeAvailable,
      setModeThroughRef,
      editAndResubmitThroughRef,
      previewImageThroughRef,
      previewImagesThroughRef,
      chatThread?.folder,
      session.cwd,
      sentSlashCommands,
      surfaceActive,
      liveTextSource,
      readOnly,
      transcriptReadOnly,
      openFileThroughRef,
      warmFileThroughRef,
      openPrUrlThroughRef,
      openPreviewUrlThroughRef,
    ],
  );

  // State, not refs, so the hooks that need these elements re-run when they mount.
  const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null);
  // Mirrors scrollEl for imperative readers.
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const organizationLocal = useSyncExternalStore(subscribeProjectCatalogChanges,
    () => !!localWorkspaceOrganizationId(chatThread?.folder ?? null));
  const agentsList = useWorkspaceAgents(chatThread?.folder, interactive);
  const agentSessions = useAgentSessions();
  const cloudComputerV2 = useCloudWorkspaceAccountAccess(parseCloudWorkspaceKey(chatThread?.folder)?.organizationId);
  const cloudChatTarget = cloudComputerV2 ? parseCloudWorkspaceKey(chatThread?.folder) : null;
  const cloudWorkspaceExists = useSyncExternalStore(
    subscribeCloudWorkspaces,
    () => cloudChatTarget ? canReadCloudWorkspace(cloudWorkspaceDocument(cloudChatTarget)) : undefined,
    () => cloudChatTarget ? false : undefined,
  );
  const retryTurn = useCallback(
    (prompt: AgentTextMessage, events: AgentMessage[], newChat: boolean) => {
      if (!chatId || !interactive) return Promise.resolve();
      return retryAgentTurn({ chatId, prompt, events, newChat }, {
        sessions: agentSessions,
        getChat: (id) => useWorkspaceStore.getState().chats.find((chat) => chat.id === id),
        publishChat: (chat) => dispatch({ type: "ADD_CHAT", chat }),
      }).catch((error) => {
        // The source card is hidden after navigation to the fresh chat.
        if (newChat) toast.error(error instanceof Error ? error.message : "Could not retry in a new chat.");
        throw error;
      });
    },
    [agentSessions, chatId, dispatch, interactive],
  );
  const compactAndRetryTurn = useCallback(
    (prompt: AgentTextMessage, events: AgentMessage[]) => {
      if (!chatId || !interactive) return Promise.resolve();
      return compactAndRetryAgentTurn({ chatId, prompt, events }, {
        sessions: agentSessions,
        getChat: (id) => useWorkspaceStore.getState().chats.find((chat) => chat.id === id),
        publishChat: (chat) => dispatch({ type: "ADD_CHAT", chat }),
      });
    },
    [agentSessions, chatId, dispatch, interactive],
  );
  const capabilitiesBridge = useBridge();
  capabilitiesBridgeRef.current = capabilitiesBridge;
  const preparationOwner = JSON.stringify([
    chatId,
    session.agentId ?? chatThread?.agentId,
    chatThread?.folder,
    interactive,
  ]);
  const preparationOwnerRef = useRef<string | null>(preparationOwner);
  preparationOwnerRef.current = preparationOwner;
  useEffect(() => {
    preparationOwnerRef.current = preparationOwner;
    return () => { preparationOwnerRef.current = null; };
  }, [preparationOwner]);
  const prepareSessionTools = useCallback(async () => {
    const agentId = session.agentId ?? chatThread?.agentId;
    if (!chatId || !agentId || workspaceProvisioning || !interactive) return;
    // The normal admission path owns auth, boundaries, env and single-flight
    // startup. Opening Tools prepares that same chat without adding a prompt.
    await agentSessions
      .ensureSession(chatId, agentId, {
        cwd: session.cwd ?? chatThread?.folder ?? undefined,
        env: chatThread ? envForChat(chatThread, session.initialize) : undefined,
      })
      .catch(() => {
        // Admission publishes its failure on the chat's session state.
      });
  }, [
    agentSessions,
    chatId,
    chatThread,
    session.agentId,
    session.cwd,
    session.initialize,
    workspaceProvisioning,
    interactive,
  ]);
  const prepareSessionCommands = useCallback(() => {
    const agentId = session.agentId ?? chatThread?.agentId;
    if (
      !chatId || agentId !== "claude" || !interactive ||
      workspaceProvisioning || capabilitiesBridge?.status !== "connected"
    ) return;
    void warmPreparedSessionTools(
      sessionToolsResource(capabilitiesBridge),
      prepareSessionTools,
      () => {
        if (preparationOwnerRef.current !== preparationOwner) return null;
        const current = useSessionsStore.getState().sessions[chatId];
        if (
          current?.agentId !== agentId || !current.executionId || !current.cwd ||
          !["ready", "streaming"].includes(current.status)
        ) return null;
        return {
          agentId,
          sessionId: current.executionId,
          workspaceId: current.cwd,
        };
      },
    ).catch(() => {
      // Admission failures are already in session state. Keep confirmed
      // commands; another picker open or Tools refresh can retry discovery.
    });
  }, [
    chatId,
    session.agentId,
    chatThread?.agentId,
    interactive,
    workspaceProvisioning,
    capabilitiesBridge,
    prepareSessionTools,
    preparationOwner,
  ]);

  // Verify auth in the background only after this session settles: the probes
  // run provider subprocesses that would compete with a cold resume or first
  // turn. loadAgents (TTL-bound, unlike refreshAgents) coalesces mount storms.
  useEffect(() => {
    if (
      !session.agentId ||
      isCloudWorkspace(chatThread?.folder) ||
      !interactive ||
      !canVerifyAgentRegistryInBackground(session.status)
    ) {
      return;
    }
    const timer = setTimeout(() => {
      const latestStatus = chatId
        ? useSessionsStore.getState().sessions[chatId]?.status
        : session.status;
      if (!latestStatus || !canVerifyAgentRegistryInBackground(latestStatus)) {
        return;
      }
      void loadAgents((force) => agentSessions.listAgents(force)).catch(() => {
        /* Keep the last confirmed registry during background revalidation. */
      });
    }, AGENT_REGISTRY_VERIFICATION_DELAY_MS);
    return () => clearTimeout(timer);
  }, [agentSessions, chatId, chatThread?.folder, session.agentId, session.status, interactive]);

  const signInAgentId = session.agentId ?? chatThread?.agentId ?? null;
  const signInThere = useRemoteAgentSignIn(chatId, signInAgentId, surfaceActive);
  const handleSignIn = useCallback((provider = signInAgentId) => {
    if (signInThere) return signInThere();
    if (!interactive || !isSubscriptionProvider(provider)) return;
    if (isCloudWorkspace(chatThread?.folder ?? session.cwd)) { openCloudProvider(provider); return; }
    requestProviderSettings(provider);
    dispatch({ type: "SET_ACTIVE_PAGE", page: "settings" });
  }, [dispatch, signInAgentId, signInThere, interactive, chatThread?.folder, session.cwd, openCloudProvider]);
  // Keep the ref the chat file-open closure reads in sync with the chat's
  // workspace owner. The session cwd is only a pre-hydration fallback: if an
  // engine ever reports a nested cwd, its file link still belongs to the
  // Workbench slice keyed by the chat's bound folder.
  useEffect(() => {
    const cwd = chatFileOpenCwd(chatThread?.folder, session.cwd);
    chatCwdRef.current = cwd;
    // Prime the workspace file list so the FIRST file-chip click resolves
    // synchronously (instant open) instead of waiting on git ls-files.
    if (!readOnly && (surfaceActive || !isCloudWorkspace(cwd))) warmWorkspaceFiles(cwd);
  }, [session.cwd, chatThread?.folder, readOnly, surfaceActive]);
  const updateChatSettings = useCallback(
    (
      updates: Partial<
        Pick<
          ChatThread,
          | "model"
          | "effort"
          | "fast"
          | "speed"
          | "additionalDirectories"
          | "permissionMode"
          | "lastModeId"
          | "prePlanModeId"
          | "agentId"
          | "agentName"
          // Cleared (set undefined) by the fresh-chat in-place agent switch —
          // the old agent's engine session id must not resume under the new.
          | "sessionId"
        >
      >,
    ) => {
      if (readOnly || !chatId) return;
      dispatch({ type: "UPDATE_CHAT_SETTINGS", id: chatId, updates });
    },
    [chatId, dispatch, readOnly],
  );

  // Lifted here so opening one turn's edit composer closes any other; null means
  // none.
  const [editingMessageId, setEditingMessageId] = useState<string | null>(null);

  // Cloud modes require the exact session's acknowledgement. Local retains
  // its static vocabulary before binding.
  const cloudModes = isCloudWorkspace(chatThread?.folder ?? session.cwd);
  const effectiveModes = useMemo(
    () =>
      cloudModes && chatThread?.agentId && session.agentId !== chatThread.agentId
        ? []
        : cloudModes || session.availableModes.length > 0
        ? session.availableModes
        : staticModesForAgent(session.agentId ?? chatThread?.agentId ?? null),
    [cloudModes, session.availableModes, session.agentId, chatThread?.agentId],
  );

  const chatAgentId = chatThread?.agentId ?? session.agentId ?? null;
  // A Local provider may advertise fewer modes than its static vocabulary
  // (Codex under managed policy). Only the bound agent's own list applies.
  const advertisedModes =
    !cloudModes && session.agentId === chatAgentId ? session.availableModes : undefined;

  const planAgentModeId =
    effectiveModes.find((m) => PLAN_MODE_RX.test(m.id))?.id ?? "plan";
  const isPlanMode = session.currentModeId
    ? PLAN_MODE_RX.test(session.currentModeId)
    : chatThread?.lastModeId
      ? PLAN_MODE_RX.test(chatThread.lastModeId)
      : chatThread?.permissionMode === "plan";
  // The agent's own default/ask mode id — where we land when EXITING plan with
  // nothing remembered, or when a posture resolves to "no explicit target".
  const defaultAgentModeId =
    effectiveModes.find((m) => cloudModes ? /^(bypass|full-access|agent)$/.test(m.id) : /default|^ask$/i.test(m.id))?.id ?? "default";

  // The "Auto" (safe default) native mode id for this agent — where a chat that
  // leaves Plan with nothing remembered lands (e.g. a born-in-plan chat), so it
  // matches the new-chat default posture rather than the prompting mode.
  const autoAgentModeId =
    agentModeForPermission("auto", effectiveModes, chatAgentId)?.id ??
    defaultAgentModeId;

  // Selecting a mode both switches the live session and persists the exact
  // native id to chat.lastModeId, so it survives a force-respawn (see
  // reconcilePermissionModeAtBind).

  // Enter Plan mode: remember the EXACT current mode so exiting returns to THAT
  // mode (e.g. Auto), then switch to the agent's plan/read-only mode.
  const enterPlan = useCallback(
    () => {
      if (!chatThread || cloudModes && !effectiveModes.some(mode => mode.id === planAgentModeId)) return;
      const currentId =
        session.currentModeId ?? chatThread.lastModeId ?? autoAgentModeId;
      void session.setMode?.(planAgentModeId);
      rememberPermissionMode(chatAgentId, planAgentModeId);
      updateChatSettings({
        lastModeId: planAgentModeId,
        permissionMode: "plan",
        ...(currentId && !PLAN_MODE_RX.test(currentId) && (!cloudModes || effectiveModes.some(mode => mode.id === currentId))
          ? { prePlanModeId: currentId }
          : {}),
      });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      chatThread,
      session.setMode,
      session.currentModeId,
      planAgentModeId,
      autoAgentModeId,
      cloudModes,
      effectiveModes,
      updateChatSettings,
    ],
  );

  // Leave Plan for the exact mode used before it. Approving Claude's
  // ExitPlanMode must call this, or the toggle stays on Plan and the next turn
  // re-plans.
  // Resolves false when the chat cannot leave Plan (a cloud mode list without
  // the return mode); a rejected switch rejects.
  const exitPlanMode = useCallback(async (): Promise<boolean> => {
    if (!chatThread) return false;
    if (!isPlanMode) return true;
    const backId = chatThread.prePlanModeId && (!cloudModes || effectiveModes.some(mode => mode.id === chatThread.prePlanModeId))
      ? chatThread.prePlanModeId : autoAgentModeId;
    if (cloudModes && !effectiveModes.some(mode => mode.id === backId)) return false;
    const switching = session.setMode?.(backId);
    rememberPermissionMode(chatAgentId, backId);
    updateChatSettings({
      lastModeId: backId,
      permissionMode: permissionForAgentMode(backId, chatAgentId),
      prePlanModeId: undefined,
    });
    await switching;
    return true;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    chatThread,
    isPlanMode,
    autoAgentModeId,
    cloudModes,
    effectiveModes,
    session.setMode,
    chatAgentId,
    updateChatSettings,
  ]);

  const permissionCycleRef = useRef<(() => boolean) | null>(null);
  // A plan-shaped id goes through enterPlan so the pre-plan mode is remembered;
  // any other mode is set live and persisted.
  const selectNativeMode = useCallback(
    (modeId: string) => {
      if (cloudModes && !effectiveModes.some(mode => mode.id === modeId)) return;
      if (PLAN_MODE_RX.test(modeId)) {
        if (!isPlanMode) enterPlan();
        return;
      }
      void session.setMode?.(modeId);
      rememberPermissionMode(chatAgentId, modeId);
      updateChatSettings({
        lastModeId: modeId,
        permissionMode: permissionForAgentMode(modeId, chatAgentId),
        prePlanModeId: undefined,
      });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [isPlanMode, enterPlan, session.setMode, chatAgentId, updateChatSettings, cloudModes, effectiveModes],
  );

  // Prefer the live mode, then the persisted id, then the posture default,
  // coerced to a mode this model offers. The persisted mode is untouched, so
  // switching back to a capable model restores it.
  const fallbackPermissionModeId =
    agentModeForPermission(
      chatThread?.permissionMode ?? "auto",
      effectiveModes,
      chatAgentId,
    )?.id ?? null;
  const currentPermissionModeId: string | null = coerceModeIdForModel(
    chatAgentId,
    chatThread?.model ?? null,
    permissionModeIdForDisplay({
      status: session.status,
      liveModeId: session.currentModeId,
      persistedModeId: chatThread?.lastModeId ?? null,
      fallbackModeId: fallbackPermissionModeId,
    }),
    session.boundary,
    cloudModes ? effectiveModes : undefined,
    advertisedModes,
  );

  const permissionModes = permissionModesAvailable(chatThread?.folder ?? session.cwd, effectiveModes);
  const showPermissionToggle = permissionModes && agentHasPermissionMenu(
    chatAgentId,
    chatThread?.model ?? null,
    cloudModes ? effectiveModes : undefined,
    advertisedModes,
  );

  // Dashed composer frame for the guarded "propose, don't act" modes — Claude
  // Plan, Codex Ask for approval, and Cursor Ask.
  const nativeComposerGuarded = permissionModes && permissionModeShowsFrame(
    chatAgentId,
    currentPermissionModeId,
  );

  // In-memory messages or a promoted title (which survives a respawn) mean the
  // chat has started.
  const hasSessionMessages = useSessionsStore((s) => {
    if (!chatId) return false;
    const slot = s.sessions[chatId];
    return !!slot && (slot.hasTranscript || slot.messages.length > 0);
  });
  // Which turn (if any) this renderer has an unsettled prompt for. The tail's
  // liveness is derived from this rather than from session status, so a chat
  // being REOPENED — a tab switch, a workspace switch, an app reload, all of
  // which warm a session — never repaints a finished turn as working.
  const conversationStarted = useSessionsStore((s) => !!chatThread &&
    !canSwitchPristineChat(chatThread, chatId ? s.sessions[chatId] : undefined));

  // The prompt cache is keyed by model and effort, so a mid-conversation change
  // re-reads the whole conversation at full price. Warn once per workspace, and
  // only when real messages exist.
  const maybeShowCostBumpToast = useCallback(
    (what: "model" | "effort") => {
      if (!chatId || !hasSessionMessages) return;
      const workspaceKey = session.cwd ?? chatThread?.folder ?? chatId;
      if (costBumpToastShown(workspaceKey)) return;
      markCostBumpToastShown(workspaceKey);
      toast.info(what === "model" ? "Model changed" : "Effort changed", {
        description:
          "Changing the model or effort re-reads the conversation — your next reply is slower and costs more.",
      });
    },
    [chatId, hasSessionMessages, session.cwd, chatThread?.folder],
  );

  // A started chat stages agent/model picks; the next send applies them, so a
  // pick never interrupts the running turn.
  const [stagedPickState, setStagedPickState] = useState<{ chatId: string; pick: AgentModelPick } | null>(null);
  const stagedPick = stagedPickState && stagedPickState.chatId === chatId && chatThread &&
    isPendingPick(stagedPickState.pick, chatThread) ? stagedPickState.pick : null;
  const stagePick = useCallback(
    (pick: AgentModelPick) => {
      if (!chatId) return;
      setStagedPickState({ chatId, pick });
    },
    [chatId],
  );

  const returnNotSentRef = useRef<() => boolean>(() => false);
  const switchAgentModel = useCallback(
    function selectAgentModel(sel: AgentModelPick): boolean | Promise<boolean> {
      if (!chatThread || !chatId) return false;
      if (sendInFlightRef.current) {
        toast.info("Chat is getting ready. Choose an agent or model again when it’s ready.");
        return false;
      }
      const { effort, fast, speed } = sel.configuration ?? resolveModelConfiguration(sel.agentId, sel.model, null);
      if (!isHarnessChange(chatThread.agentId, sel.agentId)) {
        updateChatSettings({ model: sel.model, effort, fast, speed });
        return true;
      }

      const { navigationVersion, activeChatId } = useWorkspaceStore.getState();
      const isCurrent = () => {
        const state = useWorkspaceStore.getState();
        const current = state.chats.find((row) => row.id === chatId);
        return current && !current.archived && current.folder === chatThread.folder &&
          current.agentId === chatThread.agentId && current.updatedAt === chatThread.updatedAt &&
          state.navigationVersion === navigationVersion && state.activeChatId === activeChatId;
      };
      const apply = () => {
        if (!isCurrent()) return false;
        const born = newChatBornDefaults(sel.agentId, chatThread.folder);
        updateChatSettings({
          agentId: sel.agentId,
          agentName: sel.agentName || null,
          model: sel.model,
          effort,
          fast, speed,
          permissionMode: born.permissionMode,
          lastModeId: born.lastModeId,
          prePlanModeId: undefined,
          sessionId: undefined,
        });
        return true;
      };
      const cloud = isCloudWorkspace(chatThread.folder);
      const select = () => {
        if (!isCurrent()) return false;
        if (agentSessions.getCloseActivity(chatId).queuedCount > 0) returnNotSentRef.current();
        const slot = useSessionsStore.getState().sessions[chatId];
        const activity = agentSessions.getCloseActivity(chatId);
        if (!canSwitchPristineChat(chatThread, slot) || activity.running || activity.queuedCount > 0) {
          stagePick(sel);
          return false;
        }
        const closing = cloud
          ? agentSessions.closeSession(chatId, { reason: "agent-switch" })
          : agentSessions.closeSession(chatId);
        return closing ? closing.then((confirmed) => confirmed && apply()) : apply();
      };
      const slot = useSessionsStore.getState().sessions[chatId];
      const selection = cloud && slot && slot.transcriptState !== "resident"
        ? agentSessions.hydrateChat(chatId).then(() => select())
        : select();
      if (typeof selection === "boolean") return selection;
      // A held first send can become ready during the history read.
      sendInFlightRef.current = true;
      setSendPreparing(true);
      return selection.catch(() => false).finally(() => {
        sendInFlightRef.current = false;
        setSendPreparing(false);
      });
    },
    [chatThread, chatId, agentSessions, stagePick, updateChatSettings],
  );

  const applyModelInPlace = useCallback(
    (v: string | null, override?: { effort: ChatEffort; fast: boolean }) => {
      if (!chatThread) return;
      if (chatId) {
        const store = useSessionsStore.getState();
        store.patchSession(chatId, { modelSelectionRevision: (store.sessions[chatId]?.modelSelectionRevision ?? 0) + 1 });
      }
      const configuration = resolveModelConfiguration(
        chatThread.agentId,
        v,
        session.initialize,
      );
      updateChatSettings({ model: v, ...configuration, ...override });
      // Apply to the LIVE session too, so the change takes effect on the
      // next turn instead of only on a rebuild.
      if (v) session.setModel?.(v);
      // After setModel: updateConfig pushes the whole env, carrying the effort and
      // Fast resets and stamping appliedChatEnvKey so sendPrompt does not respawn.
      session.updateConfig?.();
      // Once per chat, a mid-conversation model change is a
      // cache miss on the next reply (slower + more tokens).
      if (v && v !== chatThread.model) maybeShowCostBumpToast("model");
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [chatThread, chatId, session.initialize, session.setModel, session.updateConfig, updateChatSettings, maybeShowCostBumpToast],
  );

  const cloudChat = isCloudWorkspace(chatThread?.folder);
  const liveOptions = !isCloudWorkspace(session.cwd) && !cloudChat && session.agentId === chatThread?.agentId
    ? session.configOptions : undefined;
  const { modelOption, effortOption, modeOption, permissionOption, otherOptions } = useMemo(
    () => sessionComposerOptions(liveOptions), [liveOptions],
  );
  const composerGuarded = liveOptions ? isSessionPlanMode(modeOption) : nativeComposerGuarded;
  const sessionOptionsDisabled = !interactive || !execution || !!session.pendingConfigOption ||
    session.status !== "ready";
  const applySessionOption = useLatestCallback(async (id: string, value: string | boolean) => {
    if (sessionOptionsDisabled || sendInFlightRef.current) return;
    try {
      await session.setConfigOption?.(id, value);
    } catch (error) {
      if (chatId && useWorkspaceStore.getState().activeChatId !== chatId) return;
      toast.error("Session option was not changed", {
        description: error instanceof Error ? error.message : undefined,
      });
    }
  });
  // A send that waits for the running turn before it changes harness, then the
  // send the new harness receives with its handoff once the chat names it.
  const heldSwitchSendRef = useRef<{ chatId: string; generation: number | undefined } | null>(null);
  // Kept until a prompt carrying it is accepted, so a slash command or a failed
  // send doesn't drop the conversation.
  const switchedSendRef = useRef<PendingHandoff | null>(null);
  const [switchSendTick, setSwitchSendTick] = useState(0);

  const recordSwitchRow = useCallback(
    (targetChatId: string, row: ReturnType<typeof buildHarnessSwitchMessage>, durable: boolean) => {
      const store = useSessionsStore.getState();
      const slot = store.sessions[targetChatId];
      if (slot && !slot.messages.some((message) => message.id === row.id)) {
        store.patchSession(targetChatId, { messages: [...slot.messages, row] });
      }
      if (!durable || !capabilitiesBridge) return Promise.resolve();
      return persistTranscriptRow(capabilitiesBridge, targetChatId, row).catch((error) => {
        console.warn("[Zeros] agent switch row was not saved:", error);
      });
    },
    [capabilitiesBridge],
  );

  const switchHarness = useCallback(async (pick: AgentModelPick): Promise<string | null> => {
    if (!chatThread || !chatId) return null;
    const from = { agentId: chatThread.agentId, model: chatThread.model };
    const row = buildHarnessSwitchMessage({
      id: `harness-switch-${crypto.randomUUID()}`,
      from,
      to: pick,
      now: Date.now(),
    });
    const sourceLabel = transcriptPillLabel({ title: chatThread.title, summary: "" });
    const transcript = loadTranscriptSnapshot({
      chatId,
      mode: harnessSwitchTranscriptMode(),
      lastMessageAt: Date.now(),
      meta: { title: sourceLabel, folder: chatThread.folder },
    });
    const born = newChatBornDefaults(pick.agentId, chatThread.folder);
    const { effort, fast, speed } = pick.configuration ?? resolveModelConfiguration(pick.agentId, pick.model, null);
    const snapshot = await transcript.catch((error) => {
      console.error("[Zeros] agent switch transcript failed:", error);
      return null;
    });
    if (!snapshot) {
      toast.error("Couldn't read the conversation for the new agent.");
      return null;
    }
    const stillCurrent = () => {
      const current = useWorkspaceStore.getState().chats.find((candidate) => candidate.id === chatId);
      return !!current && !current.archived && current.folder === chatThread.folder &&
        (current.agentId === from.agentId && current.model === from.model ||
          cloudChat && current.agentId === pick.agentId);
    };
    const activity = agentSessions.getCloseActivity(chatId);
    if (!stillCurrent()) return null;
    if (activity.running || activity.queuedCount > 0) {
      toast.info("Chat started working while preparing the switch. Try again when it finishes.");
      return null;
    }
    let committed: HarnessSwitchCommit;
    try {
      committed = await commitHarnessSwitch({
        cloud: cloudChat,
        switchCloudAgent: () => capabilitiesBridge
          ? switchCloudChatAgent(capabilitiesBridge, {
            chatId, fromAgentId: from.agentId ?? "", agentId: pick.agentId, model: pick.model, effort, fast, speed, message: row,
          })
          : Promise.reject(new Error("Not connected to the cloud workspace yet.")),
        recordRow: () => recordSwitchRow(chatId, row, !cloudChat),
        closeSession: () => cloudChat
          ? agentSessions.closeSession(chatId, { reason: "idle-tab" })
          : agentSessions.closeSession(chatId),
        stillCurrent,
        updateSettings: () => updateChatSettings({
          agentId: pick.agentId,
          agentName: pick.agentName || null,
          model: pick.model,
          effort,
          fast, speed,
          permissionMode: born.permissionMode,
          lastModeId: born.lastModeId,
          prePlanModeId: undefined,
          sessionId: undefined,
        }),
      });
    } catch (error) {
      console.error("[Zeros] agent switch failed:", error);
      toast.error(error instanceof Error && error.message ? error.message : "Couldn't switch agent.");
      return null;
    }
    if (committed === "unsupported") toast.error("This cloud workspace does not support switching agents in this chat.");
    if (committed === "stale" && stillCurrent()) {
      const current = agentSessions.getCloseActivity(chatId);
      if (current.running || current.queuedCount > 0) {
        toast.info("Chat started working while preparing the switch. Try again when it finishes.");
      }
    }
    if (committed !== "switched") return null;
    if (snapshot.count === 0) return "";
    return handoffContextPrefix({
      fromLabel: pickLabel({ agentId: from.agentId ?? "", agentName: chatThread.agentName, model: from.model }),
      text: snapshot.text,
      complete: snapshot.complete,
    });
  }, [chatThread, chatId, cloudChat, agentSessions, recordSwitchRow, updateChatSettings, capabilitiesBridge]);

  /** A same-harness pick changes the model in place, mid-turn included. */
  const applyModelPick = useCallback((pick: AgentModelPick) => {
    if (!chatThread || !chatId) return;
    const row = buildHarnessSwitchMessage({
      id: `harness-switch-${crypto.randomUUID()}`,
      from: { agentId: chatThread.agentId, model: chatThread.model },
      to: pick,
      now: Date.now(),
    });
    applyModelInPlace(pick.model, pick.configuration);
    void recordSwitchRow(chatId, row, true);
  }, [chatThread, chatId, applyModelInPlace, recordSwitchRow]);

  // Shared with TurnPromptHeader's edit mode so editing a past prompt has the
  // same pills.
  const editToolbarPills = useMemo(() => {
    if (!chatThread) return null;
    // A staged pick shows the target model's own settings, as send applies them.
    const stagedConfiguration = stagedPick
      ? stagedPick.configuration ?? resolveModelConfiguration(
        stagedPick.agentId,
        stagedPick.model,
        isHarnessChange(chatThread.agentId, stagedPick.agentId) ? null : session.initialize,
      )
      : null;
    return (
      <>
        <ModelPill
          onCloseFocus={() => modelPickerCloseFocusRef.current()}
          agents={agentsList}
          agentsPending={cloudChat && agentsList === null}
          organizationLocal={organizationLocal}
          agentId={stagedPick?.agentId ?? chatThread.agentId}
          initialize={stagedPick && isHarnessChange(chatThread.agentId, stagedPick.agentId) ? null : session.initialize}
          onRefreshModels={isCloudWorkspace(chatThread.folder) ? session.refreshModelCatalog : undefined}
          value={stagedPick ? stagedPick.model : chatThread.model}
          liveModel={stagedPick ? undefined : modelOption}
          disabled={!!liveOptions && sessionOptionsDisabled}
          discoveryCwd={cloudChat ? undefined : chatThread.folder}
          active={interactive}
          effort={stagedConfiguration?.effort ?? chatThread.effort}
          speed={stagedConfiguration ? stagedConfiguration.speed : chatThread.speed}
          fast={stagedConfiguration ? stagedConfiguration.fast : !!chatThread.fast}
          onSelectAgentModel={(sel) => {
            if (!conversationStarted) {
              switchAgentModel(sel);
              return;
            }
            if (
              chatId && stagedPick &&
              isHarnessChange(chatThread.agentId, stagedPick.agentId) &&
              !isHarnessChange(chatThread.agentId, sel.agentId) &&
              agentFamily(sel.agentId) === "claude"
            ) {
              const slot = useSessionsStore.getState().sessions[chatId];
              const activity = agentSessions.getCloseActivity(chatId);
              if (slot?.status === "ready" && !activity.running && activity.queuedCount === 0) {
                setStagedPickState(null);
                if (sel.model === chatThread.model) applyModelInPlace(sel.model);
                else applyModelPick(sel);
                return;
              }
            }
            stagePick(sel);
          }}
          onConfigure={({ effort, fast, speed }) => {
            // A staged pick's settings wait for it; the running harness keeps its own.
            if (stagedPick) {
              stagePick({ ...stagedPick, configuration: { effort, fast, speed } });
              return;
            }
            const effortChanged = effort !== chatThread.effort;
            updateChatSettings({ effort, fast, speed });
            session.updateConfig?.();
            if (effortChanged) maybeShowCostBumpToast("effort");
          }}
          onChange={(v) => {
            if (session.configOptions && !stagedPick && modelOption && v !== null) {
              void applySessionOption(modelOption.id, v);
              return;
            }
            if (conversationStarted && v && chatThread.agentId) {
              const slot = chatId ? useSessionsStore.getState().sessions[chatId] : undefined;
              const activity = chatId ? agentSessions.getCloseActivity(chatId) : null;
              if (
                agentFamily(chatThread.agentId) === "claude" &&
                (!stagedPick || !isHarnessChange(chatThread.agentId, stagedPick.agentId)) &&
                slot?.status === "ready" &&
                activity && !activity.running && activity.queuedCount === 0
              ) {
                if (stagedPick) setStagedPickState(null);
                if (v === chatThread.model) applyModelInPlace(v);
                else applyModelPick({ agentId: chatThread.agentId, agentName: chatThread.agentName, model: v });
                return;
              }
              stagePick(stagedPick
                ? { agentId: stagedPick.agentId, agentName: stagedPick.agentName, model: v }
                : { agentId: chatThread.agentId, agentName: chatThread.agentName, model: v });
            } else {
              applyModelInPlace(v);
            }
          }}
        />
        {showPermissionToggle && liveOptions === undefined && (
          <PermissionToggle
            agentId={chatAgentId}
            model={chatThread.model}
            boundary={session.boundary}
            availableModes={cloudModes ? effectiveModes : undefined}
            advertisedModes={advertisedModes}
            currentModeId={currentPermissionModeId}
            onSelectMode={selectNativeMode}
            cycleRef={permissionCycleRef}
          />
        )}
        {session.setConfigOption && !stagedPick && liveOptions && (
          <>
            {effortOption && <EffortPill option={effortOption} onChange={applySessionOption} pending={sessionOptionsDisabled} />}
            {modeOption && <PlanModePill option={modeOption} onChange={applySessionOption} pending={sessionOptionsDisabled} />}
            {permissionOption && <PermissionToggle option={permissionOption} onChange={applySessionOption} pending={sessionOptionsDisabled} />}
            <AgentSessionOptions options={otherOptions} onChange={applySessionOption} pending={sessionOptionsDisabled} />
          </>
        )}
      </>
    );
    // Depends on the session slices read above, not the whole session object.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    chatId,
    chatThread,
    interactive,
    session.initialize,
    session.boundary,
    session.setModel,
    session.updateConfig,
    updateChatSettings,
    switchAgentModel,
    conversationStarted,
    agentsList,
    organizationLocal,
    cloudChat,
    agentSessions,
    stagePick,
    stagedPick,
    applyModelPick,
    applyModelInPlace,
    chatAgentId,
    showPermissionToggle,
    cloudModes,
    effectiveModes,
    advertisedModes,
    currentPermissionModeId,
    selectNativeMode,
    maybeShowCostBumpToast,
    liveOptions,
    modelOption,
    effortOption,
    modeOption,
    permissionOption,
    otherOptions,
    applySessionOption,
    sessionOptionsDisabled,
    session.setConfigOption,
  ]);

  const openBoundaryPort = session.openBoundaryPort;
  const cloudPreviewsEnabled = useCloudWorkspaceAccountAccess(parseCloudWorkspaceKey(chatThread?.folder)?.organizationId);
  const cloudCanEdit = useCloudWorkspaceCanEdit(chatThread?.folder);
  const cloudPreviewsActive = cloudPreviewsEnabled && cloudCanEdit;
  const warmBoundaryPreview = useCallback(() => {}, []);
  const openBoundaryPreview = useCallback(
    (port: ExecutionBoundaryPortStatus) => {
      if (!workspacePreviewAvailable(chatThread?.folder ?? "")) return;
      if (isCloudWorkspace(chatThread?.folder)) {
        if (!cloudPreviewsActive || !chatId || !session.executionId) return;
        dispatch({ type: "ADD_WORKBENCH_TAB", scope: chatThread?.folder, tab: createBrowserTab({
          url: `http://localhost:${port.port}/`, title: `localhost:${port.port}`,
          previewSource: { chatId, port: port.port, executionId: session.executionId, portId: port.id },
        }) });
        return;
      }
      void (async () => {
        try {
          if (!openBoundaryPort) {
            throw new Error("preview opening is unavailable");
          }
          const opened = await openBoundaryPort(port.id);
          const tab = createBrowserTab({
            url: opened.url,
            title: `localhost:${port.port}`,
            ...(chatId ? { previewSource: { chatId, port: port.port } } : {}),
          });
          const staged = stagePreviewNavigation(tab.id, opened);
          if (nativeReady && staged.volatileOrigin) {
            try {
              const authorized = await nativeInvoke<{ ok: boolean }>(
                "browser:authorize-preview-origin",
                {
                  frameName: `zeros-browser-${tab.id}`,
                  origin: staged.runtimeOrigin,
                  expiresAt: staged.expiresAt,
                },
              );
              if (!authorized.ok) {
                throw new Error("preview origin was not authorized");
              }
            } catch (error) {
              clearPreviewRuntimeForTab(tab.id);
              throw error;
            }
          }
          dispatch({
            type: "ADD_WORKBENCH_TAB",
            ...(chatThread?.folder ? { scope: chatThread.folder } : {}),
            tab,
          });
        } catch {
          toast.error("Preview could not be opened", {
            description: "Restart the server or session, then try again.",
          });
        }
      })();
    },
    [chatId, chatThread?.folder, dispatch, nativeReady, openBoundaryPort, cloudPreviewsActive, session.executionId],
  );

  const chatFolder = chatThread?.folder || undefined;
  // Resolve the chat's repo origin so the #-PR picker can list PRs.
  const { projects } = useProjects();
  const composerOriginUrl =
    findProjectForFolder(chatFolder ?? null, projects)?.originUrl ?? null;

  // Composer @-mention, slash and #-PR pickers, shared with the edit composer.
  // /add-dir and "Link workspaces" grant Claude another directory on the next
  // respawn.
  const [workspacePickerOpen, setWorkspacePickerOpen] = useState(false);
  // The composer "+" → "Attach chat transcript" picker. Ephemeral: it is a
  // transient dialog, not a durable selection.
  const [transcriptPickerOpen, setTranscriptPickerOpen] = useState(false);
  const [goalEditorOpen, setGoalEditorOpen] = useState(false);

  // Grant access to a directory (a worktree path or a Browse… pick). Appends
  // de-duped, skipping the cwd (already accessible).
  const linkDirectory = useCallback(
    (dir: string) => {
      if (!chatThread || !dir) return;
      const current = chatThread.additionalDirectories ?? [];
      if (dir === chatThread.folder || current.includes(dir)) return;
      updateChatSettings({ additionalDirectories: [...current, dir] });
      // Apply to the LIVE session too (Claude SDK additionalDirectories), so
      // the new dir is accessible on the next turn instead of only on a rebuild.
      session.updateConfig?.();
    },
    [chatThread, updateChatSettings, session],
  );

  const removeDirectory = useCallback(
    (dir: string) => {
      if (!chatThread) return;
      const current = chatThread.additionalDirectories ?? [];
      updateChatSettings({
        additionalDirectories: current.filter((d) => d !== dir),
      });
      // Apply to the LIVE session too (Claude SDK additionalDirectories), so
      // the removal takes effect on the next turn instead of only on a rebuild.
      session.updateConfig?.();
    },
    [chatThread, updateChatSettings, session],
  );

  // Shared by the slash picker and bare-command submit.
  const runInlineSlashCommand = useCallback(
    (name: string): boolean => {
      if (!chatThread) return false;
      if (slashCommandKind(chatThread.agentId, name) !== "inline") return false;
      switch (name) {
        case "mcp":
          showComposerTools();
          return true;
        case "model":
          chooseModel();
          return true;
        case "plan": {
          if (isPlanMode) exitPlanMode();
          else enterPlan();
          return true;
        }
        case "fast": {
          const fast = !chatThread.fast;
          const speed = fast ? "fast" : "off";
          rememberModelConfiguration(chatThread.agentId, chatThread.model, {
            fast, speed,
          });
          updateChatSettings({ fast, speed });
          // Apply to the LIVE session too (Claude SDK), so the change takes
          // effect on the next turn instead of only on a rebuild.
          session.updateConfig?.();
          return true;
        }
        case "ultracode":
          rememberModelConfiguration(chatThread.agentId, chatThread.model, {
            effort: "ultracode",
          });
          updateChatSettings({ effort: "ultracode" });
          // Apply to the LIVE session too (Claude SDK), so the change takes
          // effect on the next turn instead of only on a rebuild.
          session.updateConfig?.();
          return true;
        case "add-dir":
          setWorkspacePickerOpen(true);
          return true;
        case "compact":
          // Compaction is not a prompt: no "/compact" bubble lands in the transcript, and
          // it narrates itself as an agent-output row.
          void session.compactContext?.();
          return true;
        case "goal":
          if(!goalsAvailable){toast.error("Goals are unavailable for this cloud chat.");return true;}
          setGoalEditorOpen(true);
          return true;
        case "clear": {
          // Close this chat and open a fresh one on the same agent, model and workspace.
          // The old transcript stays reopenable from History.
          if (!chatId) return false;
          const fresh: ChatThread = {
            id: newChatId(chatThread.folder),
            folder: chatThread.folder,
            kind: chatThread.kind,
            agentId: chatThread.agentId,
            agentName: chatThread.agentName,
            model: chatThread.model,
            effort: chatThread.effort,
            fast: chatThread.fast, speed: chatThread.speed,
            additionalDirectories: chatThread.additionalDirectories,
            permissionMode: chatThread.permissionMode,
            lastModeId: chatThread.lastModeId,
            prePlanModeId: chatThread.prePlanModeId,
            title: "Untitled",
            createdAt: Date.now(),
            updatedAt: Date.now(),
          };
          const { navigationVersion, activeChatId } = useWorkspaceStore.getState();
          // ADD_CHAT also sets the new chat active → navigation. Archiving the
          // old chat AFTERWARD leaves it non-active, so focus stays on the new
          // one (no replacement-neighbor selection like the tab-close path).
          const finish = (deferred = false) => {
            const state = useWorkspaceStore.getState(), current = state.chats.find((row) => row.id === chatId);
            if (!current || current.archived || current.folder !== chatThread.folder || current.agentId !== chatThread.agentId) return;
            if (!deferred || state.navigationVersion === navigationVersion && state.activeChatId === activeChatId)
              publishReplacementChat(dispatch, chatThread, fresh);
            editChat(dispatch, chatId, { archived: true });
          };
          const closing = agentSessions.closeSession(chatId);
          if (closing) void closing.then((confirmed) => { if (confirmed) finish(true); }).catch(() => {});
          else finish();
          return true;
        }
        default:
          return false;
      }
    },
    [
      chatThread,
      chatId,
      session,
      enterPlan,
      exitPlanMode,
      dispatch,
      agentSessions,
      updateChatSettings,
      isPlanMode,
      goalsAvailable,
      chooseModel,
      showComposerTools,
    ],
  );

  const saveGoal = useCallback(
    async (objective: string) => {
      if (!session.setGoal) throw new Error("Goals are unavailable.");
      try {
        await session.setGoal({ objective });
      } catch (error) {
        toast.error("Couldn't save the goal", {
          description: error instanceof Error ? error.message : String(error),
        });
        throw error;
      }
    },
    [session],
  );

  const setGoalStatus = useCallback(
    async (status: "active" | "paused") => {
      if (!session.setGoal) throw new Error("Goals are unavailable.");
      try {
        await session.setGoal({ status });
      } catch (error) {
        toast.error(
          `Couldn't ${status === "paused" ? "pause" : "resume"} the goal`,
          {
            description: error instanceof Error ? error.message : String(error),
          },
        );
        throw error;
      }
    },
    [session],
  );

  const deleteGoal = useCallback(async () => {
    if (!session.clearGoal) throw new Error("Goals are unavailable.");
    try {
      await session.clearGoal();
      setGoalEditorOpen(false);
    } catch (error) {
      toast.error("Couldn't delete the goal", {
        description: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }, [session]);

  // Embedded-terminal commands (Claude /mcp, /login, …): the picked command
  // name (without slash) while its banner/terminal is mounted above the
  // composer. null = nothing open. Cleared by the command's own close/dispose.
  const [terminalCommand, setTerminalCommand] = useState<string | null>(null);
  const terminalCwd = session.cwd ?? chatThread?.folder ?? null;
  const terminalAgentId = session.agentId ?? chatThread?.agentId ?? null;

  // Returns true when it took ownership, so the caller strips the token instead
  // of sending text. Without a cwd it falls through to text.
  const openTerminalCommand = useCallback(
    (name: string): boolean => {
      if (name === "login" && isSubscriptionProvider(terminalAgentId)) {
        handleSignIn();
        return true;
      }
      if (slashCommandKind(terminalAgentId, name) !== "terminal") return false;
      if (!terminalCwd) return false;
      setTerminalCommand(name);
      return true;
    },
    [terminalAgentId, terminalCwd, handleSignIn],
  );

  // Mid-turn sends park in the queue card above the composer. Its ↑/↓ selection
  // is virtual: the composer keeps DOM focus.
  const [queueCollapsed, setQueueCollapsed] = useState(false);
  const [queueSelectedId, setQueueSelectedId] = useState<string | null>(null);
  const [editingQueuedId, setEditingQueuedId] = useState<string | null>(null);
  const [copiedQueuedId, setCopiedQueuedId] = useState<string | null>(null);
  useEffect(() => {
    if (!copiedQueuedId) return;
    const timer = window.setTimeout(() => setCopiedQueuedId(null), 1500);
    return () => window.clearTimeout(timer);
  }, [copiedQueuedId]);
  const queueSelectedRef = useRef<string | null>(null);
  queueSelectedRef.current = queueSelectedId;
  const designFrameContext = useComposerDesignFrame({
    cwd: chatThread?.folder ?? session.cwd ?? undefined,
    messageOwner: JSON.stringify([chatId, editingQueuedId]),
    active: Boolean(chatId && capabilitiesBridge && interactive && !readOnly),
  });
  designFrameCaptureRef.current = designFrameContext.capture;
  cloudFrameCaptureRef.current = designFrameContext.captureCloud;
  const editingQueuedRef = useRef<string | null>(null);
  editingQueuedRef.current = editingQueuedId;
  /** The draft that was in the composer when a queued-message edit began —
   *  restored on cancel/save/target-vanish so the user's typing survives. */
  const queueStashRef = useRef<ComposerInitialContent | null>(null);
  /** Re-entrancy latch for saveQueuedEdit (a second Enter while attachment
   *  encoding awaits would double-apply the edit). */
  const queueSaveInFlightRef = useRef(false);
  const queueEditGenerationRef = useRef(0);
  const queueKeysRef = useRef({
    arrowUp: (): boolean => false,
    arrowDown: (): boolean => false,
    deleteKey: (): boolean => false,
    move: (_direction: -1 | 1): boolean => false,
    copy: (): boolean => false,
    modEnter: (): boolean => false,
    escape: (): boolean => false,
  });

  const composer = useComposerEditor({
    agentId: session.agentId ?? chatThread?.agentId ?? null,
    agentName: session.agentName ?? session.agentId ?? null,
    agentSupportsImage:
      session.initialize?.agentCapabilities?.promptCapabilities?.image !==
      false,
    modelId: chatThread?.model ?? null,
    cwd: readOnly ? null : session.cwd ?? chatThread?.folder ?? null,
    stageIntoContextGraph: !readOnly,
    attachmentImagesActive: interactive,
    originUrl: composerOriginUrl,
    availableCommands: session.availableCommands,
    availableSubagents: session.availableSubagents,
    placeholder: resolveComposerPlaceholder(conversationStarted),
    onSubmit: () => submitRef.current(),
    onEscape: () => queueKeysRef.current.escape(),
    onModEnter: () => queueKeysRef.current.modEnter(),
    onArrowUp: () => queueKeysRef.current.arrowUp(),
    onArrowDown: () => queueKeysRef.current.arrowDown(),
    onDeleteKey: () => queueKeysRef.current.deleteKey(),
    onMoveUp: () => queueKeysRef.current.move(-1),
    onMoveDown: () => queueKeysRef.current.move(1),
    onCopy: () => queueKeysRef.current.copy(),
    onShiftTab: () => permissionCycleRef.current?.() ?? false,
    onSlashCommand: runInlineSlashCommand,
    onSlashOpen: prepareSessionCommands,
    onTerminalCommand: openTerminalCommand,
    onChange: () => {
      // Typing hands the virtual focus back to the composer.
      if (queueSelectedRef.current && !editingQueuedRef.current) {
        setQueueSelectedId(null);
      }
      // Live-draft persistence PAUSES while a queued message is loaded for
      // editing — the editor holds the queued text, and snapshotting it
      // would clobber the stashed draft the edit restores on exit.
      if (editingQueuedRef.current) return;
      updateLiveDraftRef.current();
    },
    // History keeps this editor mounted through recovery. Seed its parked
    // draft once, including attachment bytes; readOnly gates editing, staging
    // and persistence until the same composer becomes available again.
    initialContent: initialContentRef.current,
  });
  const {
    editor: composerEditor,
    isEmpty: composerEmpty,
    serialize: serializeComposerState,
    serializeContent: serializeComposerContent,
    insertFiles: addFiles,
    hasPendingAttachmentReads: composerAttachmentsReading,
    waitForAttachmentReads: waitForComposerAttachmentReads,
    insertTextAttachment: stageTextAttachment,
    removeAttachmentBySourceKey: unstageAttachment,
    stagedSourceKeys,
    clear: clearComposerEditor,
    setContent: setComposerContent,
    appendText: appendComposerText,
    focus: focusComposer,
    editorContent: composerEditorContent,
    suggestionPopup: composerSuggestionPopup,
    imagePreviewOverlay,
    openPreview,
    openPreviewGallery,
    dragActive,
    dragHandlers,
  } = composer;
  const clearComposer = clearComposerEditor;
  const queuedEditHasContent = !composerEmpty || Boolean(editingQueuedId && cloudComputerV2 && isCloudWorkspace(chatThread?.folder) && session.getQueuedDraft?.(editingQueuedId)?.prepareAdditional);
  composerFocusRef.current = focusComposer;
  // Opening Ask agent moves the composer onto the canvas and puts the caret in it.
  // A card above the composer that holds the keyboard keeps it.
  useEffect(() => {
    if (canvasComposerSlot && !cardHoldsKeyboardRef.current) queueMicrotask(() => focusComposer());
  }, [canvasComposerSlot, focusComposer]);
  // The composer stays editable in every session state, because sending from a
  // failed chat is the retry. Only saved history is read-only.
  useEffect(() => {
    composerEditor?.setEditable(!readOnly);
  }, [composerEditor, readOnly]);

  // A fork publishes its new tab before the transcript read settles. Register
  // only while THIS retained surface is active. Delivery is background work:
  // keep the current focus, and let a hidden destination queue the chip.
  useEffect(() => {
    if (!chatId || !interactive || !composerEditor) return;
    return registerLiveChatTextAttachmentStager(chatId, (input) => {
      const staged = stageTextAttachment(input, { focus: false });
      if (staged && !staged.ok) {
        toast.warning(
          `Attached "${input.name}", but it won't be sent — ${staged.reason ?? "it exceeds this model's attachment budget"}.`,
        );
      }
      return staged !== null;
    });
  }, [chatId, composerEditor, interactive, stageTextAttachment]);

  // Browser element selections arrive as Files and take the paste/drop path,
  // so validation, workspace staging (local or cloud) and draft persistence
  // match user-added pills. Same active-only gate as above: a hidden or
  // read-only composer leaves the delivery queued for this exact chat.
  useEffect(() => {
    if (!chatId || !interactive || readOnly || !composerEditor) return;
    return registerLiveChatFileStager(chatId, ({ files, groupName }, { focus }) => {
      if (composerEditor.isDestroyed) return false;
      // A queued delivery may drain after the user has moved to another input.
      // Append without moving its focus or the parked composer's caret.
      if (focus) focusComposer();
      void addFiles(files, { focus, atEnd: true, groupName });
      return true;
    });
  }, [addFiles, chatId, composerEditor, focusComposer, interactive, readOnly]);

  // Attach another chat's transcript. The read runs only while this chat is
  // interactive (hidden retained chats stay inert) and a consumer shows it: the
  // empty-chat row or the "+" picker. The menu warms it on pointer or focus.
  const transcriptRowLive =
    emptyStateReady &&
    session.messages.length === 0 &&
    !session.error &&
    !!chatThread?.folder;
  const historyFolder = chatThread?.folder ?? session.cwd;
  const historyConnection = useBridgeStatus(historyFolder);
  const transcriptHistoryStatus = useTranscriptHistoryStatus({
    identity: JSON.stringify([chatThread?.folder ?? session.cwd, chatId]),
    active: surfaceActive,
    hasMessages: session.messages.length > 0,
    hasTranscript: session.hasTranscript,
    resident: session.transcriptState === "resident",
    error: session.transcriptReadError,
    // Cloud history reads the control-plane mirror even while its VM sleeps.
    connected: isCloudWorkspace(historyFolder) || historyConnection === "connected",
    retry: session.hydrateChat,
  });
  const transcriptLoadingVisible = transcriptHistoryStatus === "loading";
  const { summaries: transcriptSummaries, loaded: transcriptsLoaded } =
    useChatTranscriptSummaries(
      chatThread?.folder,
      chatId,
      interactive && (transcriptRowLive || transcriptPickerOpen),
    );
  const warmTranscriptPicker = useCallback(() => {
    warmChatTranscriptSummaries(chatThread?.folder, chatId);
  }, [chatThread?.folder, chatId]);
  // If the engine is busy or starting, show the workspace rows after a short
  // grace; the transcript row replaces them when the list lands. The timer runs
  // only for the visible empty chat.
  const [transcriptWaitExpiredFor, setTranscriptWaitExpiredFor] = useState<string | null>(null);
  useEffect(() => {
    if (!chatId || !interactive || !transcriptRowLive || transcriptsLoaded) return;
    const timer = window.setTimeout(() => setTranscriptWaitExpiredFor(chatId), TRANSCRIPT_LIST_GRACE_MS);
    return () => window.clearTimeout(timer);
  }, [chatId, interactive, transcriptRowLive, transcriptsLoaded]);
  // null means "not known yet", the third answer provenanceBlockShape depends on.
  // Derived from the rendered array, so the rows never yield to an empty row.
  const hasTranscripts = transcriptsLoaded
    ? transcriptSummaries.length > 0
    : transcriptWaitExpiredFor === chatId
      ? false
      : null;

  // Source chats whose transcript read is in flight. A pill in here is still
  // clickable — the click cancels (see cancelTranscriptAttach).
  const [pendingTranscriptIds, setPendingTranscriptIds] = useState<
    ReadonlySet<string>
  >(() => new Set());
  // Chats whose in-flight attach the user has called off. A ref, not state:
  // the resolving promise must read the CURRENT answer, not the one captured
  // when it started.
  const transcriptCancelRef = useRef<Set<string>>(new Set());
  // Every in-flight attach, so handleSend can wait for the ones the user
  // asked for rather than sending without them. See the top of handleSend.
  const transcriptAttachesRef = useRef<Set<Promise<void>>>(new Set());
  // True while a send is being prepared. A cold transcript read or session
  // rebuild can re-enter with the composer still full, and each re-entry would
  // otherwise send the same composer again (see handleSend).
  const sendInFlightRef = useRef(false);
  // The visible half of sendInFlightRef: a send parked on a cold read or rebuild
  // can take tens of seconds, so the submit button shows its spinner meanwhile.
  const [sendPreparing, setSendPreparing] = useState(false);

  // Derived from the composer document, never a second list, so removing a chip
  // un-adds its pill with one direction of data flow.
  const attachedTranscriptChatIds = useMemo(() => {
    const ids = new Set<string>();
    for (const key of stagedSourceKeys) {
      if (key.startsWith("transcript:"))
        ids.add(key.slice("transcript:".length));
    }
    return ids;
  }, [stagedSourceKeys]);

  const attachTranscript = useCallback(
    (summary: ChatSummaryWire, mode: TranscriptMode) => {
      const mayFocus = captureDeferredFocus(composerEditor?.view.dom ?? null);
      const label = transcriptPillLabel(summary);
      const sourceId = summary.chatId;
      // A fresh attach clears any standing cancel for this chat, so
      // click → cancel → click actually re-attaches.
      transcriptCancelRef.current.delete(sourceId);
      setPendingTranscriptIds((prev) => {
        if (prev.has(sourceId)) return prev;
        const next = new Set(prev);
        next.add(sourceId);
        return next;
      });
      const settle = () => {
        transcriptCancelRef.current.delete(sourceId);
        setPendingTranscriptIds((prev) => {
          if (!prev.has(sourceId)) return prev;
          const next = new Set(prev);
          next.delete(sourceId);
          return next;
        });
      };
      // The click handler must not await I/O; the preceding hover has usually warmed
      // the cache. handleSend waits on transcriptAttachesRef for the cold case.
      const run = (async () => {
        try {
          const snap = await loadTranscriptSnapshot({
            chatId: sourceId,
            mode,
            lastMessageAt: summary.lastMessageAt,
            // No exportedAt: meta is not part of the cache key, so a timestamp would make
            // the hover preview and the attachment differ depending on who missed first.
            meta: { title: summary.title, folder: summary.folder },
          });
          // A second click while the read is in flight means stop, not attach again.
          if (transcriptCancelRef.current.has(sourceId)) return;
          if (snap.count === 0) {
            // Everything was filtered out (for example a chat whose only turn never
            // answered); say so instead of attaching an empty file.
            toast.info(
              mode === "concise"
                ? "No answers in that chat yet — try the full transcript."
                : "That chat has nothing to attach yet.",
            );
            return;
          }
          const staged = stageTextAttachment({
            sourceKey: transcriptSourceKey(sourceId),
            name: transcriptFileName(label, mode),
            text: snap.text,
            // Frozen here: the chip's hover header describes the file, not the live chat.
            preview: {
              agentId: summary.agentId,
              agentName: summary.agentName,
              userMessageCount: summary.userMessageCount,
              lastMessageAt: summary.lastMessageAt,
            },
          }, { focus: surfaceActiveRef.current && mayFocus() });
          // An over-budget attachment is excluded at send, so this is the only place to
          // say so; otherwise the pill would show a check for a file the agent never gets.
          if (staged && !staged.ok) {
            toast.warning(
              `Attached "${label}", but it won't be sent — ${staged.reason ?? "it exceeds this model's attachment budget"}.`,
            );
          } else if (snap.truncated || !snap.complete) {
            // A truncated document or an incomplete history walk is a partial record, and
            // the user must be told, as the copy action does.
            toast.warning(
              `Attached the most recent part of "${label}" — the full history was too large to read.`,
            );
          }
        } catch (err) {
          if (transcriptCancelRef.current.has(sourceId)) return;
          // Beyond not-connected, these are transport strings that tell the user nothing
          // actionable.
          console.error("[Zeros] transcript attach failed:", err);
          toast.error("Couldn't read that transcript — try again in a moment.");
        } finally {
          settle();
        }
      })();
      transcriptAttachesRef.current.add(run);
      void run.finally(() => transcriptAttachesRef.current.delete(run));
    },
    [composerEditor, stageTextAttachment],
  );

  const attachPlan = useCallback(
    (summary: ChatSummaryWire) => {
      const mayFocus = captureDeferredFocus(composerEditor?.view.dom ?? null);
      const run = (async () => {
        try {
          const plan = await loadLatestPlan(summary.chatId);
          if (!plan) {
            toast.info("That chat has no plan yet.");
            return;
          }
          const staged = stageTextAttachment(planAttachment(summary.chatId, plan), { focus: surfaceActiveRef.current && mayFocus() });
          if (staged && !staged.ok) {
            toast.warning(`Attached the plan, but it won't be sent — ${staged.reason ?? "it exceeds this model's attachment budget"}.`);
          }
        } catch (err) {
          console.error("[Zeros] plan attach failed:", err);
          toast.error("Couldn't read that chat's plan — try again in a moment.");
        }
      })();
      transcriptAttachesRef.current.add(run);
      void run.finally(() => transcriptAttachesRef.current.delete(run));
    },
    [composerEditor, stageTextAttachment],
  );

  const removeTranscript = useCallback(
    (sourceChatId: string) => {
      unstageAttachment(transcriptSourceKey(sourceChatId));
    },
    [unstageAttachment],
  );

  const readForkTranscript = useCallback(
    (throughMessageId: string, promptFallback: string) => {
      if (!chatId || !chatThread) return null;
      const sourceLabel = transcriptPillLabel({
        title: chatThread.title,
        summary: promptFallback,
      });
      return {
        sourceLabel,
        promise: loadTranscriptSnapshot({
          chatId,
          mode: "concise",
          lastMessageAt: chatThread.updatedAt,
          throughMessageId,
          meta: { title: sourceLabel, folder: chatThread.folder },
        }),
      };
    },
    [chatId, chatThread],
  );

  const openSideChat = useCallback(
    (from: SideChatSource) => {
      if (!chatThread) return;
      openSideChatFrom(chatThread, from, {
        publishChat: (chat) => publishSideChat(dispatch, chat),
      });
    },
    [chatThread, dispatch],
  );
  const warmSideChat = useCallback(
    (from: SideChatSource) => {
      if (chatThread) warmSideChatFrom(chatThread, from);
    },
    [chatThread],
  );
  const sideChatSeed = useSideChatSeed(chatId);

  /** Menu hover/focus pays the exact-key transcript read ahead of the click.
   * Preview errors stay silent; selecting the action is the point at which a
   * real read failure becomes user-visible. */
  const warmForkToNewTab = useCallback(
    (throughMessageId: string, promptFallback: string) => {
      void readForkTranscript(throughMessageId, promptFallback)?.promise.catch(
        () => {},
      );
    },
    [readForkTranscript],
  );

  const forkToNewTab = useCallback(
    (throughMessageId: string, promptFallback: string) => {
      if (!chatThread) return;
      const transcript = readForkTranscript(throughMessageId, promptFallback);
      if (!transcript) return;

      // Route + destination publish in one synchronous transition. The native
      // provider binding, execution id, messages, queues, and drafts are not
      // copied; only Zeros-owned chat settings and source lineage cross.
      forkIntoNewTab(dispatch, chatThread, transcript.sourceLabel, transcript.promise);
    },
    [chatThread, dispatch, readForkTranscript],
  );

  /** A second click on a pill whose read hasn't landed: abandon the attach and
   *  drop its pending state on the same frame. */
  const cancelTranscriptAttach = useCallback((sourceChatId: string) => {
    transcriptCancelRef.current.add(sourceChatId);
    setPendingTranscriptIds((prev) => {
      if (!prev.has(sourceChatId)) return prev;
      const next = new Set(prev);
      next.delete(sourceChatId);
      return next;
    });
  }, []);

  /** "Open this chat" from a pill's menu. The list includes closed chats, so
   *  unarchive first: a bare SET_ACTIVE_CHAT on an archived id shows nothing and
   *  the selection keeper bounces it. UNARCHIVE_CHAT is a no-op for open chats. */
  const openTranscriptChat = useCallback(
    (sourceChatId: string) => {
      editChat(dispatch, sourceChatId, { archived: false });
      dispatch({ type: "SET_ACTIVE_CHAT", id: sourceChatId });
    },
    [dispatch],
  );

  // Turns render with content-visibility:auto, so a hidden chat's scrollTop
  // drifts by the size estimates. Positions are saved as an anchor turn, offset
  // and at-bottom flag (chat-scroll-anchor.ts), and restores re-measure the
  // anchor for a few frames.
  const setScrollPosition = useSessionsStore((s) => s.setScrollPosition);
  /** Mirrors surfaceActive for the save gate: a hidden chat's collapse-clamp
   *  scroll events must never overwrite the saved reading position. */
  const surfaceActiveRef = useRef(surfaceActive);
  surfaceActiveRef.current = surfaceActive;
  /** A saved position waiting for the cold-boot hydrate, which lands after mount;
   *  the layout effect after useStickyBottom applies it once messages exist. */
  const pendingHydrateRestoreRef = useRef<ChatScrollPosition | null>(null);
  /** True from the first programmatic restore write through its final settle
   * pass. Scroll/fade/paging listeners must not reinterpret those correction
   * events as reader intent and overwrite the durable anchor. */
  const restoreInProgressRef = useRef(false);
  /** Latest reader-owned position, including a pre-detach synchronous capture.
   * The pane can reattach in the same commit, before a store render occurs. */
  const lastScrollPositionRef = useRef<ChatScrollPosition | undefined>(
    chatId ? useSessionsStore.getState().scrollPositions[chatId] : undefined,
  );
  /** Read by the capture callback declared before the spacer state below. */
  const checkpointSpacerPxRef = useRef(0);

  // One assignment is not enough: content-visibility renders the turns near the
  // target for real only in later frames, so each pass re-measures the anchor.
  // A user gesture cancels at once.
  const SETTLE_FRAMES = 4;
  const settleCancelRef = useRef<() => void>(() => {});
  const settleEpochRef = useRef(0);
  useEffect(() => () => settleCancelRef.current(), []);
  const settleScroll = useCallback(
    (el: HTMLElement, computeTarget: () => number, onFinished?: () => void, follow = false) => {
      beginChatScrollNavigation(el, { follow, target: computeTarget() });
      settleCancelRef.current();
      const epoch = settleEpochRef.current + 1;
      settleEpochRef.current = epoch;
      restoreInProgressRef.current = true;
      let raf = 0;
      let remaining = SETTLE_FRAMES;
      let finished = false;
      const apply = () => {
        const target = Math.max(0, computeTarget());
        if (Math.abs(el.scrollTop - target) > 1) el.scrollTop = target;
      };
      const finish = () => {
        if (finished) return;
        finished = true;
        if (raf) cancelAnimationFrame(raf);
        raf = 0;
        el.removeEventListener(CHAT_SCROLL_NAVIGATION_EVENT, finish);
        el.removeEventListener("wheel", finish);
        el.removeEventListener("touchstart", finish);
        el.removeEventListener("pointerdown", finish);
        el.removeEventListener("keydown", finish);
        if (settleEpochRef.current === epoch) {
          restoreInProgressRef.current = false;
        }
        onFinished?.();
      };
      const tick = () => {
        raf = 0;
        remaining -= 1;
        apply();
        if (remaining <= 0) {
          finish();
          return;
        }
        raf = requestAnimationFrame(tick);
      };
      apply();
      el.addEventListener(CHAT_SCROLL_NAVIGATION_EVENT, finish);
      el.addEventListener("wheel", finish, { passive: true });
      el.addEventListener("touchstart", finish, { passive: true });
      el.addEventListener("pointerdown", finish, { passive: true });
      el.addEventListener("keydown", finish);
      raf = requestAnimationFrame(tick);
      settleCancelRef.current = finish;
      return finish;
    },
    [],
  );
  /** Land on a saved position: the anchor turn's live top plus offset, or raw
   *  pixels when the anchor is gone. The rail recompute runs before paint. */
  const restoreToPosition = useCallback(
    (el: HTMLElement, pos: ChatScrollPosition) => {
      const anchor = pos.anchorId
        ? (Array.from(
            el.querySelectorAll<HTMLElement>("[data-checkpoint-id]"),
          ).find(
            (candidate) =>
              candidate.getAttribute("data-checkpoint-id") === pos.anchorId,
          ) ?? null)
        : null;
      materializeScrollGeometryWithin(el, anchor);
      lastScrollPositionRef.current = pos;
      settleScroll(el, () => restoreTargetTop(el, pos));
      checkpointRecomputeRef.current?.();
    },
    [settleScroll],
  );
  /** Land on the tail; the target re-derives from scrollHeight each frame, so
   *  content that re-expands still ends flush at the bottom. */
  const restoreToBottom = useCallback(
    (el: HTMLElement) => {
      // Tail-following needs no historical turns materialized; skip the full layout
      // of a cold 200-message transcript.
      settleScroll(el, () => layoutScrollHeight(el) - el.clientHeight, undefined, true);
      checkpointRecomputeRef.current?.();
    },
    [settleScroll],
  );

  // Snap to the bottom by default, or restore the saved position when a chat
  // joins the retained deck or cold-boots. Before paint, so a chat restored above
  // the bottom lights the right rail tick on the first frame.
  useLayoutEffect(() => {
    if (!scrollEl) return;
    pendingHydrateRestoreRef.current = null;
    if (chatId) {
      const saved = useSessionsStore.getState().scrollPositions[chatId];
      if (saved) {
        // Transcript not hydrated yet (cold boot) — apply best-effort now,
        // re-apply from the post-hydrate effect once messages exist.
        const slotMessages =
          useSessionsStore.getState().sessions[chatId]?.messages;
        if ((slotMessages?.length ?? 0) === 0) {
          pendingHydrateRestoreRef.current = saved;
        }
        if (saved.atBottom) restoreToBottom(scrollEl);
        else restoreToPosition(scrollEl, saved);
        return;
      }
    }
    // No saved position OR no chatId (picker/beta flows) → snap to
    // bottom so the user sees the latest message immediately.
    scrollEl.scrollTop = layoutScrollHeight(scrollEl) - scrollEl.clientHeight;
    checkpointRecomputeRef.current?.();
  }, [scrollEl, chatId, restoreToPosition, restoreToBottom]);

  const captureCurrentPosition = useCallback(
    (el: HTMLElement, force = false) => {
      if (!chatId) return;
      if (
        !shouldCaptureChatScroll({
          force,
          surfaceActive: surfaceActiveRef.current,
          restoreInProgress: restoreInProgressRef.current,
          connected: el.isConnected,
          clientHeight: el.clientHeight,
          pendingHydrate: pendingHydrateRestoreRef.current !== null,
        })
      ) {
        return;
      }
      const pos: ChatScrollPosition = {
        top: el.scrollTop,
        ...(captureScrollAnchor(el) ?? {}),
      };
      const spacer = checkpointSpacerPxRef.current;
      // A checkpoint spacer is deliberate blank navigation room. Being at its
      // max scroll is still "reading this checkpoint", not following latest.
      if (
        isAtChatContentBottom({
          // In layout: a live tail mid-glide is still at the bottom.
          scrollHeight: layoutScrollHeight(el),
          scrollTop: el.scrollTop,
          clientHeight: el.clientHeight,
          bottomInset: spacer,
        })
      ) {
        pos.atBottom = true;
      }
      lastScrollPositionRef.current = pos;
      setScrollPosition(chatId, pos);
    },
    [chatId, setScrollPosition],
  );

  // rAF-coalesced; the trailing frame records the resting position. Never save
  // from a hidden surface, a detached or zero-height scroller, or while a
  // cold-boot restore is pending.
  useEffect(() => {
    if (!scrollEl || !chatId) return;
    let raf = 0;
    const capture = () => {
      raf = 0;
      captureCurrentPosition(scrollEl);
    };
    const onScroll = () => {
      if (restoreInProgressRef.current || !surfaceActiveRef.current) return;
      if (!raf) raf = requestAnimationFrame(capture);
    };
    // The reader taking over before the hydrate lands wins: drop the pending
    // target so their scrolling is saved normally instead of being yanked
    // back when messages arrive.
    const onUserGesture = () => {
      pendingHydrateRestoreRef.current = null;
      settleCancelRef.current();
    };
    scrollEl.addEventListener("scroll", onScroll, { passive: true });
    scrollEl.addEventListener("wheel", onUserGesture, { passive: true });
    scrollEl.addEventListener("touchstart", onUserGesture, { passive: true });
    scrollEl.addEventListener("pointerdown", onUserGesture, { passive: true });
    return () => {
      if (raf) cancelAnimationFrame(raf);
      scrollEl.removeEventListener("scroll", onScroll);
      scrollEl.removeEventListener("wheel", onUserGesture);
      scrollEl.removeEventListener("touchstart", onUserGesture);
      scrollEl.removeEventListener("pointerdown", onUserGesture);
    };
  }, [scrollEl, chatId, captureCurrentPosition]);

  // Extra scroll room at the tail so clicking a late checkpoint can still land
  // its prompt at the top of the viewport. CheckpointRail sizes it; it renders
  // here so scrollHeight includes it, and above useStickyBottom, which reads it.
  const [checkpointSpacerPx, setCheckpointSpacerPx] = useState(0);
  checkpointSpacerPxRef.current = checkpointSpacerPx;

  // Sticky-bottom auto-scroll (use-sticky-bottom.ts). The checkpoint spacer is
  // blank room, not content: while it is active the auto-snap pauses and "at
  // bottom" means the content bottom. Seed at-bottom from the saved position: a
  // chat mounted hidden is never measured, and a true seed would snap a
  // mid-transcript restore to the bottom on reveal.
  const initialAtBottomRef = useRef<boolean | null>(null);
  if (initialAtBottomRef.current === null) {
    const saved = chatId
      ? useSessionsStore.getState().scrollPositions[chatId]
      : undefined;
    initialAtBottomRef.current = saved ? saved.atBottom === true : true;
  }
  const { isAtBottom, jumpToBottom } = useStickyBottom(
    scrollEl,
    [session.messages, session.pendingPermission, session.status],
    // Freeze measurement while hidden: the content-visibility clamp would mark
    // every hidden chat "at bottom".
    {
      bottomInsetPx: checkpointSpacerPx,
      enabled: surfaceActive,
      initialAtBottom: initialAtBottomRef.current,
    },
  );
  // Declared after useStickyBottom on purpose: its layout effect may snap to the
  // bottom of the pre-hydrate transcript first, and this re-applies the saved
  // target in the same commit.
  useLayoutEffect(() => {
    const pending = pendingHydrateRestoreRef.current;
    if (pending === null || !scrollEl) return;
    if (session.messages.length === 0) return;
    pendingHydrateRestoreRef.current = null;
    if (pending.atBottom) restoreToBottom(scrollEl);
    else restoreToPosition(scrollEl, pending);
  }, [session.messages, scrollEl, restoreToPosition, restoreToBottom]);

  // A Home, repository or settings round trip keeps the pane host connected, so
  // restore on every hidden-to-active transition too.
  const previousSurfaceActiveRef = useRef(surfaceActive);
  useLayoutEffect(() => {
    const wasActive = previousSurfaceActiveRef.current;
    previousSurfaceActiveRef.current = surfaceActive;
    if (wasActive || !surfaceActive || !scrollEl) return;
    const saved =
      lastScrollPositionRef.current ??
      (chatId
        ? useSessionsStore.getState().scrollPositions[chatId]
        : undefined);
    if (saved?.atBottom || !saved) restoreToBottom(scrollEl);
    else restoreToPosition(scrollEl, saved);
  }, [surfaceActive, scrollEl, chatId, restoreToPosition, restoreToBottom]);

  // A workspace switch detaches the pane host, and Chromium zeroes scrollers in
  // a detached subtree. ChatPane calls this after reparenting; capture is
  // registered beside it so ChatPane can flush the final position first.
  useEffect(() => {
    if (!scrollEl) return;
    return registerScrollRestore(
      scrollEl,
      () => {
        const saved =
          lastScrollPositionRef.current ??
          (chatId
            ? useSessionsStore.getState().scrollPositions[chatId]
            : undefined);
        if (saved?.atBottom || !saved) {
          restoreToBottom(scrollEl);
          return;
        }
        restoreToPosition(scrollEl, saved);
      },
      () => captureCurrentPosition(scrollEl, true),
    );
  }, [
    scrollEl,
    chatId,
    captureCurrentPosition,
    restoreToPosition,
    restoreToBottom,
  ]);

  // Hydration loads the latest 200 messages; older history pages in as the
  // reader nears the top. loadOlder keeps an anchor so tail growth is not
  // mistaken for the prepend's height.
  const LOAD_OLDER_PAGE = 200;
  // A jump to an indexed prompt reads at most this many pages (20,000 rows).
  const LOAD_THROUGH_MAX_PAGES = 100;
  const [loadingOlder, setLoadingOlder] = useState(false);
  const olderPageRequestRef = useRef<object | null>(null);
  const olderPageEpochRef = useRef(0);
  const olderPageFailureRef = useRef<{
    epoch: number;
    cursor: string;
    executionId: AgentSessionState["executionId"];
    sessionId: AgentSessionState["sessionId"];
  } | null>(null);
  const olderScrollCancelRef = useRef<() => void>(() => {});
  // Retiring a surface invalidates its read and correction before the next
  // paint. A late finally must not clear a replacement surface's loading state.
  useLayoutEffect(() => {
    setLoadingOlder(false);
    olderPageFailureRef.current = null;
    return () => {
      olderPageEpochRef.current += 1;
      olderPageRequestRef.current = null;
      pendingCheckpointJumpRef.current = null;
      olderScrollCancelRef.current();
    };
  }, [
    chatId,
    scrollEl,
    surfaceActive,
    session.executionId,
    session.sessionId,
    session.transcriptState,
    session.transcriptPresentation?.cloudCache?.owner,
    session.transcriptPresentation?.cloudCache?.epoch,
    session.transcriptPresentation?.cloudCache?.revision,
  ]);
  // Probe SQLite once with a one-row read so a brand-new chat never loads.
  const [hasOlder, setHasOlder] = useState(false);
  // Far enough out that the next page usually arrives before the edge, close
  // enough that a chat parked mid-transcript never pages in unrequested history.
  const NEAR_TOP_PX = 600;
  const [nearTop, setNearTop] = useState(false);
  useEffect(() => {
    if (!scrollEl || !surfaceActive) return;
    const onScroll = () => {
      if (!surfaceActiveRef.current || restoreInProgressRef.current) return;
      // Retry a failed cursor only after the reader leaves this paging band.
      if (scrollEl.scrollTop > NEAR_TOP_PX) olderPageFailureRef.current = null;
      setNearTop(scrollEl.scrollTop <= NEAR_TOP_PX);
    };
    setNearTop(scrollEl.scrollTop <= NEAR_TOP_PX);
    scrollEl.addEventListener("scroll", onScroll, { passive: true });
    return () => scrollEl.removeEventListener("scroll", onScroll);
  }, [scrollEl, surfaceActive]);

  // The scrollbar shows only while the reader scrolls; streaming's own scrolls
  // to the tail never reveal it.
  useEffect(() => {
    if (!scrollEl) return;
    return watchChatScrollbarReveal(
      scrollEl,
      () => surfaceActiveRef.current && !restoreInProgressRef.current,
    );
  }, [scrollEl]);

  // Re-probe when the oldest message id changes too: a rebuild can insert a
  // resume marker before the user prompt.
  const hasAnyMessages = session.messages.length > 0;
  const oldestMsgId = session.messages[0]?.id;
  useEffect(() => {
    if (!chatId || !hasAnyMessages) {
      setHasOlder(false);
      return;
    }
    if (!surfaceActive) return;
    let cancelled = false;
    const probe = async () => {
      const slot = useSessionsStore.getState().sessions[chatId];
      const oldest = slot?.messages[0];
      if (!oldest) {
        if (!cancelled) setHasOlder(false);
        return;
      }
      try {
        const cached = slot.transcriptState === "loading" && isCloudWorkspace(slot.cwd) ? slot.transcriptPresentation?.cloudCache : undefined;
        const rows = cached ? (await ipcCachedWindowOlderMessages(chatId, 1, oldest.id, cached))?.messages ?? []
          : await ipcWindowOlderMessages(chatId, 1, oldest.id);
        if (cancelled) return;
        const current = useSessionsStore.getState().sessions[chatId];
        if (!canApplyHistoryPage(slot, current)) return;
        if (rows.length === 0) {
          setHasOlder(false);
          return;
        }
        // Deduplicate against memory: in-memory order can differ from SQLite's arrival
        // order (a resume marker inserted before the prompt), so the probe could
        // report a message that is already loaded.
        const present = new Set(current.messages.map((m) => m.id));
        const hasGenuineOlder = rows.some((r) => !present.has(r.id));
        setHasOlder(hasGenuineOlder);
      } catch {
        // SQLite/IPC unavailable (browser harness) — leave hasOlder
        // at false; loadOlder is a no-op there anyway.
        if (
          !cancelled &&
          canApplyHistoryPage(slot, useSessionsStore.getState().sessions[chatId])
        ) {
          setHasOlder(false);
        }
      }
    };
    void probe();
    return () => {
      cancelled = true;
    };
  }, [
    chatId,
    hasAnyMessages,
    oldestMsgId,
    surfaceActive,
    session.executionId,
    session.sessionId,
    session.transcriptState,
    session.transcriptPresentation?.cloudCache?.owner,
    session.transcriptPresentation?.cloudCache?.epoch,
    session.transcriptPresentation?.cloudCache?.revision,
  ]);
  const loadOlder = useCallback(async () => {
    if (!chatId || !surfaceActiveRef.current) return;
    if (loadingOlder || olderPageRequestRef.current) return;
    const slot = useSessionsStore.getState().sessions[chatId];
    const oldest = slot?.messages[0];
    if (!oldest || !canApplyHistoryPage(slot, slot)) return;
    const epoch = olderPageEpochRef.current;
    const failure = olderPageFailureRef.current;
    // Clearing loading state must not retry the same failed read on each
    // render. Live appends leave this execution/session/cursor unchanged.
    if (
      failure?.epoch === epoch &&
      failure.cursor === oldest.id &&
      failure.executionId === slot.executionId &&
      failure.sessionId === slot.sessionId
    ) return;
    const request = {};
    let awaitingRestore = false;
    const finishRequest = () => {
      if (olderPageRequestRef.current !== request) return;
      olderPageRequestRef.current = null;
      if (scrollEl?.isConnected && surfaceActiveRef.current) {
        setNearTop(scrollEl.scrollTop <= NEAR_TOP_PX);
      }
      setLoadingOlder(false);
    };
    olderPageRequestRef.current = request;
    setLoadingOlder(true);
    try {
      const { older, cachedPage } = await readOlderHistoryPage(chatId, slot, oldest.id, LOAD_OLDER_PAGE);
      if (
        olderPageRequestRef.current !== request ||
        !surfaceActiveRef.current
      ) return;
      const current = useSessionsStore.getState().sessions[chatId];
      if (!canApplyHistoryPage(slot, current)) return;
      if (older.length === 0) {
        setHasOlder(false);
        return;
      }
      const messages = prependHistoryPage(current.messages, older);
      if (messages === current.messages) {
        // SQLite returned only messages already in memory — treat as no-more.
        setHasOlder(false);
        return;
      }
      olderScrollCancelRef.current();
      if (scrollEl?.isConnected && !restoreInProgressRef.current) {
        const position = captureHistoryPageScrollPosition(scrollEl);
        const applied = { ...current, messages };
        const restoreEpoch = settleEpochRef.current;
        olderScrollCancelRef.current = scheduleHistoryPageScrollRestore(
          scrollEl,
          position,
          {
            isCurrent: () =>
              surfaceActiveRef.current &&
              olderPageEpochRef.current === epoch &&
              canApplyHistoryPage(applied, useSessionsStore.getState().sessions[chatId]),
            allowHeightFallback: () =>
              useSessionsStore.getState().sessions[chatId]?.messages === messages,
            restore: (computeTarget, onFinished) => {
              if (
                restoreInProgressRef.current ||
                settleEpochRef.current !== restoreEpoch
              ) return;
              const cancel = settleScroll(scrollEl, computeTarget, onFinished);
              checkpointRecomputeRef.current?.();
              return cancel;
            },
            onFinished: finishRequest,
            requestFrame: (callback) => window.requestAnimationFrame(callback),
            cancelFrame: (frame) => window.cancelAnimationFrame(frame),
          },
        );
        awaitingRestore = true;
      }
      useSessionsStore.getState().patchSession(chatId, {
        messages,
        // Message patches default to confirmed history unless provenance is explicit.
        ...(cachedPage ? { leadingPrompt: cachedPage.leadingPrompt,
          transcriptState: current.transcriptState, transcriptPresentation: current.transcriptPresentation,
          transcriptDirty: current.transcriptDirty } : {}),
        // Suspend the live-append trim (MAX_MESSAGES_PER_CHAT) while the
        // reader holds expanded history — see the re-arm effect below.
        historyExpanded: true,
      });
      if (older.length < LOAD_OLDER_PAGE) setHasOlder(false);
    } catch (err) {
      if (
        olderPageRequestRef.current === request &&
        olderPageEpochRef.current === epoch &&
        surfaceActiveRef.current &&
        canApplyHistoryPage(slot, useSessionsStore.getState().sessions[chatId])
      ) {
        olderPageFailureRef.current = {
          epoch,
          cursor: oldest.id,
          executionId: slot.executionId,
          sessionId: slot.sessionId,
        };
        console.warn("[Zeros] load-older failed:", err);
      }
      if (awaitingRestore) olderScrollCancelRef.current();
    } finally {
      // React may publish the prepend before the correction frame. Keep the
      // synchronous lock through settling so auto-paging cannot overtake it.
      if (!awaitingRestore) finishRequest();
    }
  }, [chatId, loadingOlder, scrollEl, settleScroll]);
  // Selecting a prompt the rail lists from the index pages history in through
  // it, publishes the pages at once and then jumps there. It holds loadOlder's
  // request lock and fences, so auto-paging cannot interleave with it.
  const loadThroughCheckpoint = useCallback(async (id: string) => {
    if (!chatId || !surfaceActiveRef.current || olderPageRequestRef.current) return;
    const slot = useSessionsStore.getState().sessions[chatId];
    const oldest = slot?.messages[0];
    if (!oldest || !canApplyHistoryPage(slot, slot)) return;
    const request = {};
    const epoch = olderPageEpochRef.current;
    const current = () =>
      olderPageRequestRef.current === request && olderPageEpochRef.current === epoch && surfaceActiveRef.current;
    olderPageRequestRef.current = request;
    setLoadingOlder(true);
    try {
      const read = await readHistoryThrough(
        (cursor) => readOlderHistoryPage(chatId, slot, cursor, LOAD_OLDER_PAGE),
        { cursor: oldest.id, targetId: id, pageSize: LOAD_OLDER_PAGE, maxPages: LOAD_THROUGH_MAX_PAGES, isCurrent: current },
      );
      if (!read) return;
      const { found, exhausted, cachedPage } = read;
      const latest = useSessionsStore.getState().sessions[chatId];
      if (!canApplyHistoryPage(slot, latest)) return;
      if (exhausted) setHasOlder(false);
      if (!found) {
        // The index named a prompt history no longer holds (an edit since the read).
        invalidateChatPromptIndex(chatId);
        return;
      }
      const messages = prependHistoryPage(latest.messages, read.older);
      if (messages === latest.messages) {
        checkpointJumpRef.current?.(id);
        return;
      }
      pendingCheckpointJumpRef.current = id;
      useSessionsStore.getState().patchSession(chatId, {
        messages,
        ...(cachedPage ? { leadingPrompt: cachedPage.leadingPrompt,
          transcriptState: latest.transcriptState, transcriptPresentation: latest.transcriptPresentation,
          transcriptDirty: latest.transcriptDirty } : {}),
        historyExpanded: true,
      });
    } catch (err) {
      if (current()) console.warn("[Zeros] load-through-checkpoint failed:", err);
    } finally {
      if (olderPageRequestRef.current === request) {
        olderPageRequestRef.current = null;
        setLoadingOlder(false);
      }
    }
  }, [chatId]);
  // Auto-page older history near the top. Each prepend pushes the viewport down,
  // and the next scroll event re-evaluates nearTop, so loading chains only while
  // the reader keeps pulling up.
  useEffect(() => {
    if (
      !surfaceActive ||
      !scrollEl ||
      restoreInProgressRef.current ||
      scrollEl.scrollTop > NEAR_TOP_PX ||
      !nearTop ||
      !hasOlder ||
      loadingOlder
    ) {
      return;
    }
    void loadOlder();
  }, [surfaceActive, scrollEl, nearTop, hasOlder, loadingOlder, loadOlder]);
  // Back at the bottom, trim to the live window again and clear
  // historyExpanded; scrolling up pages the trimmed rows back in from disk.
  useEffect(() => {
    if (!chatId || !isAtBottom) return;
    const slot = useSessionsStore.getState().sessions[chatId];
    if (!slot?.historyExpanded) return;
    useSessionsStore.getState().patchSession(chatId, bottomTrimPatch(slot));
  }, [chatId, isAtBottom]);

  // Older builds persisted mode_switch rows; drop them before grouping so they
  // neither render as unknown rows nor form an empty leading turn.
  const stableTurnsRef = useRef<ReturnType<typeof groupMessagesIntoTurns>>([]);
  // A Local window can begin inside one long turn; its opening prompt travels
  // beside the window (transcript-leading-prompt.ts) so the turn keeps its
  // prompt bubble, checkpoint and footer.
  const leadingPrompt = session.leadingPrompt ?? null;
  const turns = useMemo(
    () =>
      stabilizeTurns(
        stableTurnsRef.current,
        groupMessagesIntoTurns(
          presentLeadingPrompt(
            visibleMessages.filter((m) => (m.kind as string) !== "mode_switch"),
            leadingPrompt,
          ),
        ),
      ),
    [visibleMessages, leadingPrompt],
  );
  const authenticationRecoveredAt = useMemo(() => latestAuthenticationRecoveryTurn(turns), [turns]);
  // Only a committed render becomes the baseline. Mutating this ref inside
  // useMemo lets an abandoned concurrent render influence the next pass.
  useLayoutEffect(() => {
    stableTurnsRef.current = turns;
  }, [turns]);
  const initialAnchorTurnIndex = useMemo(() => {
    if (!chatId) return -1;
    const saved = useSessionsStore.getState().scrollPositions[chatId];
    return saved && !saved.atBottom
      ? turns.findIndex(turn => turn.userPrompt?.id === saved.anchorId)
      : -1;
  }, [chatId, turns]);

  // Hold the previous array while prompt ids and previews are unchanged: turns
  // rebuild on every streamed chunk, and a fresh array would re-fire
  // CheckpointRail's layout recompute for every checkpoint on each chunk.
  const stableCheckpointsRef = useRef<Checkpoint[]>([]);
  const checkpoints = useMemo(() => {
    const next = turns.flatMap((t) =>
      t.userPrompt ? [{ id: t.userPrompt.id, text: t.userPrompt.text }] : [],
    );
    if (sameCheckpoints(stableCheckpointsRef.current, next)) {
      return stableCheckpointsRef.current;
    }
    stableCheckpointsRef.current = next;
    return next;
  }, [turns]);
  const promptIndex = useChatPromptIndex(chatId ?? null, surfaceActive && hasOlder, checkpoints[0]?.id);
  const railCheckpoints = useMemo(() => mergePromptIndex(promptIndex, checkpoints), [promptIndex, checkpoints]);
  // The rail's own list-change effect runs first (child effects precede this
  // one), so the jump's pin is not cleared by the prepend it follows.
  useEffect(() => {
    const id = pendingCheckpointJumpRef.current;
    if (!id || !checkpoints.some((checkpoint) => checkpoint.id === id)) return;
    pendingCheckpointJumpRef.current = null;
    checkpointJumpRef.current?.(id);
  }, [checkpoints]);

  // A send only guarantees the prompt is seen: when the new turn renders out of
  // view, scroll to the bottom. Keyed on the last checkpoint id, not the count,
  // because history paging prepends and an edit can change the id alone. Each id
  // change consumes one pending send.
  const prevLastCheckpointIdRef = useRef<string | null>(null);
  useEffect(() => {
    const lastId =
      checkpoints.length > 0 ? checkpoints[checkpoints.length - 1].id : null;
    const prevLastId = prevLastCheckpointIdRef.current;
    prevLastCheckpointIdRef.current = lastId;
    if (pendingSendScrollCountRef.current <= 0) return;
    if (lastId === null || lastId === prevLastId) return;
    pendingSendScrollCountRef.current -= 1;
    const el = scrollRef.current;
    if (!el) return;
    // Any sliver over 32px in the viewport counts as seen, including a long prompt
    // whose top is above it.
    const turnEl = el.querySelector<HTMLElement>(
      `[data-checkpoint-id="${CSS.escape(lastId)}"]`,
    );
    if (turnEl) {
      const containerTop = el.getBoundingClientRect().top;
      const rect = turnEl.getBoundingClientRect();
      const top = rect.top - containerTop;
      const bottom = rect.bottom - containerTop;
      if (top < el.clientHeight - 32 && bottom > 32) return;
    }
    jumpToBottom(true);
  }, [checkpoints, jumpToBottom]);

  const setScrollContainer = useCallback((node: HTMLDivElement | null) => {
    scrollRef.current = node;
    setScrollEl(node);
  }, []);

  // Message shortcuts use the checkpoint rail; panel shortcuts reach the
  // scroll boundaries. Capture reaches the rich composer; DOM ownership keeps
  // retained chats and other columns from reacting to the focused pane's key.
  useEffect(() => {
    if (!surfaceActive) return;
    const handler = (e: KeyboardEvent) => {
      if (hasShortcutPriorityClaim() || navigationShortcutBlocked(e)) return;
      const shortcut = resolveNavigationShortcut(e);
      if (shortcut?.kind !== "message" && shortcut?.kind !== "agent-panel-scroll") return;
      if (chatId) {
        const workspaceState = useWorkspaceStore.getState();
        if (
          workspaceState.activePage !== "workspace" ||
          workspaceState.activeChatId !== chatId
        ) {
          return;
        }
      }
      const el = scrollRef.current;
      if (!el) return;
      const owner = el.closest("[data-pane-root]") ?? el.closest(".zeros-agent-surface");
      if (!(e.target instanceof Node) || !owner?.contains(e.target)) return;
      if (shortcut.kind === "agent-panel-scroll") {
        e.preventDefault();
        e.stopPropagation();
        pendingHydrateRestoreRef.current = null;
        scrollChatToBoundary(el, shortcut.direction);
        return;
      }
      if (checkpointNavigateRef.current?.(shortcut.direction)) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    window.addEventListener("keydown", handler, true);
    return () => window.removeEventListener("keydown", handler, true);
  }, [chatId, surfaceActive]);

  // ⌃O opens or folds every step in this chat. Unlike the scroll keys it also
  // works with nothing focused, the usual state after reading the transcript.
  const [steps] = useState(createStepDisclosures);
  useEffect(() => {
    if (transcriptActive) return setActiveChatSteps(steps);
  }, [transcriptActive, steps]);
  useEffect(() => {
    if (!transcriptActive) return;
    const handler = (e: KeyboardEvent) => {
      if (!isToggleStepsShortcut(e) || hasShortcutPriorityClaim() || navigationShortcutBlocked(e)) return;
      if (useWorkspaceStore.getState().activePage !== "workspace") return;
      const owner = scrollRef.current?.closest("[data-pane-root]") ?? scrollRef.current?.closest(".zeros-agent-surface");
      const target = e.target;
      const unfocused = target === document.body || target === document.documentElement;
      // Ask agent portals this chat's composer onto the Design canvas.
      const inSlot = target instanceof Node && Boolean(canvasComposerSlotRef.current?.contains(target));
      if (!owner || !(target instanceof Node) || (!unfocused && !inSlot && !owner.contains(target))) return;
      if (!steps.toggle()) return;
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener("keydown", handler, true);
    return () => window.removeEventListener("keydown", handler, true);
  }, [transcriptActive, steps]);

  const fileInputRef = useRef<HTMLInputElement>(null);
  openPreviewRef.current = openPreview;
  openPreviewGalleryRef.current = openPreviewGallery;
  // The editor's onChange mirrors the composer into composerLiveRef, which the
  // sidebar's "+ New Agent" reads synchronously; parking and unmount publish it
  // to the store.
  const updateLiveDraft = useCallback(() => {
    if (readOnly || !chatId) return;
    const s = serializeComposerState();
    if (!s || s.isEmpty) {
      composerLiveRef.current = { text: "", attachments: [], json: null };
      setLiveChatDraft(chatId, composerLiveRef.current);
      return;
    }
    const draft = {
      text: s.displayText,
      attachments: s.attachments,
      json: s.json,
    };
    composerLiveRef.current = draft;
    setLiveChatDraft(chatId, { ...draft });
  }, [chatId, serializeComposerState, readOnly]);
  updateLiveDraftRef.current = updateLiveDraft;
  const persistComposerDraft = useCallback(() => {
    if (readOnly || !chatId) return;
    const { text, attachments: atts, json } = composerLiveRef.current;
    if (text.trim() === "" && atts.length === 0) {
      dispatch({ type: "CLEAR_CHAT_DRAFT", chatId });
      return;
    }
    dispatch({
      type: "SET_CHAT_DRAFT",
      chatId,
      draft: { text, attachments: atts, json },
    });
  }, [chatId, dispatch, readOnly]);
  useEffect(() => {
    if (readOnly || !chatId) return;
    return registerLiveChatDraftRestorer(chatId, (draft) => {
      // A queued-message edit or newer typing owns the editor now. The live
      // draft coordinator also checks its keystroke-fresh mirror, while this
      // final editor read covers imperative content that deliberately paused
      // live persistence.
      if (editingQueuedRef.current) return false;
      const current = serializeComposerState();
      if (current && !current.isEmpty) return false;
      setComposerContent({
        json: draft.json ?? (draft.text.trim() ? textToDoc(draft.text) : null),
        attachments: draft.attachments,
      });
      composerLiveRef.current = {
        text: draft.text,
        attachments: draft.attachments,
        json: draft.json ?? null,
      };
      return true;
    });
  }, [chatId, serializeComposerState, setComposerContent, readOnly]);
  const { sent: resetFrameDismissal, capture: capturePrDesignFrame } = designFrameContext;
  useEffect(() => {
    if (readOnly || !chatId) return;
    return registerPrActionDraftOwner(chatId, {
      read: () => {
        if (sendInFlightRef.current) return null;
        if (editingQueuedRef.current) throw new Error("Finish editing the queued message before sending a PR action.");
        if (composerAttachmentsReading()) throw new Error("Wait for the draft attachments to finish loading.");
        return serializeComposerState();
      },
      captureFrame: capturePrDesignFrame,
      clear: (snapshot) => {
        if (editingQueuedRef.current ||
            !isSubmittedComposerDocument(snapshot.json, serializeComposerState()?.json)) return false;
        clearComposerEditor();
        composerLiveRef.current = { text: "", attachments: [], json: null };
        resetFrameDismissal();
        return true;
      },
    });
  }, [chatId, capturePrDesignFrame, resetFrameDismissal, clearComposerEditor, composerAttachmentsReading, readOnly, serializeComposerState]);
  useEffect(() => {
    return () => {
      if (readOnly || !chatId) return;
      persistComposerDraft();
      // Hand off to the parked snapshot before releasing the live owner.
      setLiveChatDraft(chatId, null);
    };
  }, [chatId, persistComposerDraft, readOnly]);

  const isErrorState =
    (session.status === "failed" || session.status === "auth-required") &&
    !(cloudComputerV2 && isCloudWorkspace(chatThread?.folder) && session.cloudSendWait?.state === "waiting");

  // Real authentication rejections invalidate the exact registry once. Mount,
  // reveal and routine lifecycle failures must not fan out probes or toasts.
  const lastErrorObservationRef = useRef({ chatId, folder: chatThread?.folder,
    account: cloudCatalogGeneration(), agentId: session.agentId, failure: session.failure,
    error: session.error, status: session.status });
  useEffect(() => {
    const previous = lastErrorObservationRef.current;
    const current = { chatId, folder: chatThread?.folder, account: cloudCatalogGeneration(),
      agentId: session.agentId, failure: session.failure, error: session.error, status: session.status };
    lastErrorObservationRef.current = current;
    if (!interactive || !isErrorState || previous.chatId !== current.chatId || previous.folder !== current.folder ||
        previous.account !== current.account || previous.agentId !== current.agentId) return;
    const sameFailure = previous.failure === current.failure || !!previous.failure && !!current.failure &&
      (["kind", "message", "stage", "agentId", "advice"] as const).every(key => previous.failure![key] === current.failure![key]) &&
      previous.failure.exit?.code === current.failure.exit?.code && previous.failure.exit?.signal === current.failure.exit?.signal &&
      previous.failure.exit?.stderrTail === current.failure.exit?.stderrTail;
    if (sameFailure && previous.error === current.error && previous.status === current.status) return;
    if (cloudComputerV2 && isCloudWorkspace(chatThread?.folder) && session.cloudSendWait) return;
    if (session.failure?.kind === "lifecycle-superseded" || session.failure?.kind === "transport-closed") return;
    const detail = session.failure?.message ?? session.error ?? undefined;
    // A transport message is not evidence of rejected credentials.
    if (isTransportShaped(detail)) {
      return;
    }
    const isAuth =
      session.status === "auth-required" ||
      session.failure?.kind === "auth-required";
    // Refresh cached provider state only when the CLI explicitly rejects
    // authentication; protocol, transport and Design-protection failures are not
    // auth evidence and must not fan out probes.
    if (isAuth) {
      if (current.folder && isCloudWorkspace(current.folder)) {
        invalidateCloudAgentRegistry(current.folder);
      } else {
        invalidateAgentsCache();
        void refreshAgents((force) => agentSessions.listAgents(force)).catch(() => {
          /* Retain the last confirmed Local registry until it can refresh. */
        });
      }
    }
  }, [
    isErrorState,
    session.failure,
    session.status,
    session.error,
    session.agentName,
    session.agentId,
    agentSessions,
    chatId,
    interactive,
    cloudComputerV2,
    chatThread?.folder,
    session.cloudSendWait,
  ]);
  // Use the footer's exact cached row to decide whether it can present this
  // failure. Completed/cancelled history cannot own a later startup failure.
  // Local notification turns have a recorded ID without a user prompt.
  // The read is shared with that footer and remains inert on hidden surfaces.
  const preparationTurn = turns.at(-1);
  const preparationTurnRead = useCachedRead(
    turnRowCache,
    !readOnly && !provisionalTranscript && chatId && turnCheckpointsAvailable(chatId) && preparationTurn?.recordedTurnId &&
      session.status === "failed" && session.failure?.stage !== "prompt"
      ? turnRowKey(chatId, preparationTurn.recordedTurnId)
      : null,
    (key) => {
      const [ownerChatId, turnId] = key.split("\u0000");
      return readTurnRow(ownerChatId, turnId);
    },
    { maxAgeMs: 30_000, enabled: surfaceActive },
  );
  const preparationTurnFailure = !provisionalTranscript && chatId && preparationTurn?.recordedTurnId &&
    session.status === "failed" && session.failure?.stage !== "prompt"
    ? turnFailureForCard({
        events: preparationTurn.providerEvents,
        turnId: preparationTurn.recordedTurnId,
        fallback: session.failure,
        recoveryFailure: preparationTurn.userPrompt?.recoveryFailure,
        status: preparationTurnRead.data?.status,
        stopReason: session.lastStopReason ?? preparationTurnRead.data?.stopReason,
        live: tailTurnInFlight({ sessionStreaming: isStreaming,
          pendingLocalTurn: pendingLocalTurnId === preparationTurn.userPrompt?.id,
          hasEvents: preparationTurn.events.length > 0 }),
        retrying: pendingLocalTurnId === preparationTurn.userPrompt?.id,
      }) : null;
  // Keep terminal startup failures in this chat exactly once, while normal
  // reconnects and superseded preparation stay quiet.
  const cloudPreparationAuth = isCloudWorkspace(chatThread?.folder ?? session.cwd) &&
    session.failure?.cloud?.source === "provider" && session.failure.cloud.reason === "auth-required" &&
    !preparationTurn?.userPrompt;
  const preparationFailure = !readOnly && (session.status === "failed" ||
      session.status === "auth-required" && cloudPreparationAuth) &&
    session.failure && session.failure.stage !== "prompt" &&
    !preparationTurnFailure &&
    !(cloudComputerV2 && isCloudWorkspace(chatThread?.folder) && session.cloudSendWait) &&
    (session.failure.kind !== "auth-required" || cloudPreparationAuth) &&
    (session.failure.kind !== "cloud-credentials-unavailable" || session.failure.cloud) &&
    session.failure.kind !== "lifecycle-superseded" &&
    !isRecoverable(session.failure) && (session.failure.cloud || !isTransportShaped(session.failure.message))
      ? session.failure : null;
  const cloudPreparationFailure = preparationFailure?.cloud ? turnFailureForCard({
    events: [], turnId: "", fallback: preparationFailure, status: "failed",
  }) : null;
  // Plan review is not a permission gate: the user can approve, copy, or type a
  // follow-up to refine it. isPlanReviewRequest (plan-body.ts) detects it from
  // the ExitPlanMode title or a plan body, not the kind; Codex's bodiless
  // switch_mode escalation is a real gate.
  const planReview = useMemo(() => {
    const p = session.pendingPermission;
    if (!p) return null;
    return isPlanReviewRequest(p.request) ? p : null;
  }, [session.pendingPermission]);
  const restoredPlanReview = useMemo(() => {
    const parked = readParkedCloudPlan(session.cwd, session.messages);
    return planReview && parked?.id !== planReview.permissionId ? null : parked;
  }, [planReview, session.cwd, session.messages]);
  const [dismissedPlanReview, setDismissedPlanReview] = useState<string | null>(null);
  const olderPlanWorker = restoredPlanReview && historyFolder && session.cwd === historyFolder && historyConnection === "connected" &&
    capabilitiesBridge?.supportsEngineCapability(CLOUD_PLAN_REVIEW_FEATURE, historyFolder) !== true;
  const parkedPlanReview = olderPlanWorker || restoredPlanReview?.id === dismissedPlanReview ? null : restoredPlanReview;
  const planMessage = useMemo(() => agentFamily(chatThread?.agentId ?? session.agentId) === "codex" && session.status !== "streaming"
    ? latestCodexPlan(session.messages) : null, [chatThread?.agentId, session.agentId, session.status, session.messages]);
  const codexPlanKey = planMessage && chatThread ? JSON.stringify([chatThread.folder, chatThread.id, planMessage.messageId]) : null;
  const codexPlan = codexPlanKey && dismissedPlanReview !== codexPlanKey && !isCodexPlanDismissed(codexPlanKey) ? planMessage : null;
  const planAction = useRef<string | null>(null);
  const claudeReviewPlan = parkedPlanReview?.text ?? readPlan(planReview?.request.toolCall.rawInput);
  const dismissPlan = (key: string) => {
    dismissCodexPlan(key);
    setDismissedPlanReview(key);
  };
  // The new chat implements, so it starts in the mode Plan was entered from.
  const handPlanToNewChat = useLatestCallback((planText: string) => {
    if (!chatThread || !interactive || transcriptReadOnly) return null;
    const mode = isPlanMode ? chatThread.prePlanModeId ?? autoAgentModeId : chatThread.lastModeId;
    const parent = { ...chatThread, ...(mode ? { lastModeId: mode, permissionMode: permissionForAgentMode(mode, chatThread.agentId) } : {}), prePlanModeId: undefined };
    return implementPlanInNewChat(parent, planText, {
      publishChat: (chat, draft) => {
        dispatch({ type: "SET_CHAT_DRAFT", chatId: chat.id, draft: { text: draft, attachments: [] } });
        dispatch({ type: "ADD_CHAT", chat });
      },
      send: chatId => dispatch({ type: "REQUEST_AUTO_SEND", chatId }),
    });
  });

  // Approve the plan → allow the gate, then leave Plan mode (else the Plan pill
  // stays stuck on and the next turn re-plans instead of executing).
  const approvePlan = useCallback(() => {
    if (!interactive || transcriptReadOnly) return;
    if (chatId && parkedPlanReview) {
      agentSessions.resolveCloudPlanReview(chatId, parkedPlanReview.id, "approve");
      return;
    }
    const p = planReview;
    if (!p) return;
    const opt =
      p.request.options.find((o) => o.kind === "allow_once") ??
      p.request.options.find((o) => o.kind === "allow_always");
    if (!opt) return;
    respondToPermission({
      outcome: { outcome: "selected", optionId: opt.optionId },
    }, exitPlanMode);
  }, [agentSessions, chatId, exitPlanMode, interactive, parkedPlanReview, planReview, respondToPermission, transcriptReadOnly]);

  // Typing a follow-up during plan review = "don't approve as-is." Deny the
  // gate WITHOUT interrupt (the adapter keeps Claude planning, doesn't kill the
  // turn), so the follow-up handleSend queues next lands as revision context.
  const denyPlanReview = useCallback(() => {
    const p = planReview;
    if (!p) return;
    const opt =
      p.request.options.find((o) => o.kind === "reject_once") ??
      p.request.options.find((o) => o.kind === "reject_always");
    respondToPermission(
      opt
        ? { outcome: { outcome: "selected", optionId: opt.optionId } }
        : { outcome: { outcome: "cancelled" } },
    );
  }, [planReview, respondToPermission]);

  // Approve with note: the composer's text goes out as the first follow-up
  // once this exact review has left the chat, so the send never reads as a
  // revision of the plan it just approved.
  const [noteAfterPlan, setNoteAfterPlan] = useState<string | null>(null);
  const reviewId = parkedPlanReview?.id ?? planReview?.permissionId ?? null;
  const approvePlanWithNote = useCallback(() => {
    if (!interactive || transcriptReadOnly) return;
    if (!composerEmpty && reviewId) setNoteAfterPlan(reviewId);
    approvePlan();
  }, [approvePlan, composerEmpty, interactive, reviewId, transcriptReadOnly]);
  const sendPlanNote = useLatestCallback(() => { void handleSend(); });
  useEffect(() => {
    if (!noteAfterPlan || noteAfterPlan === reviewId) return;
    setNoteAfterPlan(null);
    sendPlanNote();
  }, [noteAfterPlan, reviewId, sendPlanNote]);

  const rejectPlan = useCallback(() => {
    if (!interactive || transcriptReadOnly) return;
    if (chatId && parkedPlanReview) agentSessions.resolveCloudPlanReview(chatId, parkedPlanReview.id, "reject");
    else denyPlanReview();
  }, [agentSessions, chatId, denyPlanReview, interactive, parkedPlanReview, transcriptReadOnly]);

  // During plan review the turn is PAUSED on the user, so the composer reads as
  // idle (Send a follow-up / Approve) rather than streaming (Stop).
  // A scheduled wake-up can keep its transcript card while Send is available.
  const continuationBlocksComposer = backgroundContinuationActive &&
    (activity !== "waiting" || backgroundBlocksPrompt(session));
  const composerStreaming = cloudPresentationRunning(session, pendingLocalTurnId) ?? (Boolean(isCloudWorkspace(session.cwd) && (session.cloudStop || session.cloudOutbox?.pendingCount && !session.cloudOutbox.waiting)) || !(isCloudWorkspace(session.cwd) && (session.cloudSendWait || session.cloudPromptPending)) && composerShowsStopControl({
    status: continuationBlocksComposer ? "streaming" : session.status,
    hasPendingLocalTurn: pendingLocalTurnId !== null,
    planReview: Boolean(planReview || parkedPlanReview),
  }));

  // Mid-turn steering is advertised per session; an unsupported harness disables
  // "Send now" while a turn runs.
  const followUpPolicy = providerFollowUpPolicy(session);
  const steeringSupported = followUpPolicy === "queue" ? false :
    followUpPolicy === "steer" ? true : session.initialize?.agentCapabilities?.steering;
  const steeringAgentName =
    session.agentName ??
    chatThread?.agentName ??
    session.agentId ??
    "This agent";

  // Cursor (SDK 1.4+) reports each model call's prompt size; Compact now
  // uses its Local summarize. Cloud workers have no Cursor compaction.
  const gaugeFamily = agentFamily(chatThread?.agentId ?? session.agentId);
  const cursorCompaction = gaugeFamily === "cursor" && !isCloudWorkspace(session.cwd ?? chatThread?.folder);
  const handleCompactNow = useCallback(() => {
    if (gaugeFamily === "claude" || gaugeFamily === "codex" || cursorCompaction) {
      void session.compactContext?.();
    }
  }, [cursorCompaction, gaugeFamily, session]);
  const supportsCompactNow =
    gaugeFamily === "claude" || gaugeFamily === "codex" || cursorCompaction;

  // One card docks above the composer for a pending Allow/Deny, except Claude's
  // plan review, which is not a gate.
  const nativeConfirmation = nextNativeConfirmation(
    browserConfirmation,
    agentControlConfirmation,
  );
  const nativePermissionCardActive = browserConfirmationShouldTakeComposer({
    browserPending: Boolean(nativeConfirmation),
    providerPermissionPending: Boolean(session.pendingPermission),
    providerIsPlanReview: Boolean(planReview),
  });
  const providerPermissionCardActive =
    !!session.pendingPermission && !planReview && !nativePermissionCardActive;
  // Native confirmations are main-process gates owned by the exact chat that
  // started the browser session or asked to control an app or simulator. They
  // reuse this existing card instead of a global dialog. A provider-native
  // hard permission remains ahead of them; non-blocking plan review yields so
  // asynchronous browser work cannot stall with no visible decision surface.
  const permissionCardActive =
    providerPermissionCardActive || nativePermissionCardActive;
  // One of the person's computers asks about this cloud agent's work: a permission too, after the session's own.
  const asksForComputer = useHandoutAsks(isCloudWorkspace(session.cwd) ? chatId : null) && surfaceActive && !permissionCardActive;
  const permissionRequest = useMemo(
    () =>
      nativePermissionCardActive && nativeConfirmation
        ? nativeConfirmationToPermissionRequest(nativeConfirmation)
        : (session.pendingPermission?.request ?? null),
    [
      nativeConfirmation,
      nativePermissionCardActive,
      session.pendingPermission,
    ],
  );
  const respondToVisiblePermission = useCallback(
    (
      response: import("../../platform/bridge/agent-events").RequestPermissionResponse,
    ) => {
      if (nativePermissionCardActive && nativeConfirmation) {
        void respondToNativeConfirmation(nativeConfirmation, response).catch(
          () => {
            toast.error(nativeConfirmationFailureText(nativeConfirmation));
          },
        );
        return;
      }
      if (session.pendingPermission) session.respondToPermission(response);
    },
    [nativeConfirmation, nativePermissionCardActive, session],
  );

  // Permissions take priority over questions. Every card sits above the
  // still-usable composer: the agent may be working meanwhile, and a message
  // typed below queues behind the turn (Send now steers it in). A blocking
  // card holds the keyboard, so its shortcuts work until the user clicks into
  // the composer (see composerCardDock).
  const pendingQuestion = session.pendingQuestions?.[0] ?? null;
  const questionCardActive = !!pendingQuestion && !permissionCardActive && !asksForComputer;
  const blockingQuestionActive = questionCardActive && pendingQuestion?.request.blocking === true;
  const { concealed: composerConcealed, cardHoldsKeyboard } = composerCardDock({
    interactive,
    permissionCardActive: permissionCardActive || asksForComputer,
    blockingQuestionActive,
  });
  // The same pills also sit in a past prompt's edit card, which owns its own
  // editor; a permission card or blocking question keeps the keyboard too.
  modelPickerCloseFocusRef.current = () => {
    if (editingMessageId !== null) return;
    if (!composerOwnsFocus({ chatId, activeChatId, composerConcealed, cardHoldsKeyboard })) return;
    composerFocusRef.current();
  };
  // A non-interactive chat's composer is display:none, not unmounted, so the
  // draft survives. Popovers anchored to it must close, or Radix re-parks them at
  // the viewport's corner. The refs mirror state for the focus guardian.
  const composerConcealedRef = useRef(composerConcealed);
  composerConcealedRef.current = composerConcealed;
  const cardHoldsKeyboardRef = useRef(cardHoldsKeyboard);
  cardHoldsKeyboardRef.current = cardHoldsKeyboard;
  useComposerCardFocus(
    composerCardRef,
    cardHoldsKeyboard && interactive && (!chatId || activeChatId === chatId),
  );

  // In an unfocused split pane the composer is its Ask pill. Every card above
  // it stays; pressing the pill, dropping files on it or any click in the pane
  // makes this the active chat, which focuses the pane and expands it.
  const askCollapsed = interactive && composerCollapsed && !canvasComposerSlot;
  const askAgentName = askPillAgentName(
    chatThread?.agentId ?? session.agentId,
    chatThread?.agentName ?? session.agentName,
  );
  const activateAskPane = useCallback(() => {
    if (chatId && useWorkspaceStore.getState().activeChatId !== chatId) {
      dispatch({ type: "SET_ACTIVE_CHAT", id: chatId });
    }
  }, [chatId, dispatch]);
  useComposerAskMorph({
    cardRef: composerCardRef,
    columnRef: composerDockRef,
    labelRef: askLabelRef,
    pillRef: askPillRef,
    collapsed: askCollapsed,
    revealed: surfaceActive,
    onPillFocusHandoff: () => composerFocusRef.current(),
    mountKey: canvasComposerSlot,
  });

  // Focus this chat's composer when it becomes the active chat (new tab, tab or
  // pane switch, History open, a card resolving). Only the global active chat
  // pulls focus, and never away from another input, dialog or the workbench
  // (composer-focus.ts).
  const acquiredComposerFocusRef = useRef(false);
  useEffect(() => {
    const action = nextComposerFocusAction({
      owns: composerOwnsFocus({
        chatId,
        activeChatId,
        composerConcealed,
        cardHoldsKeyboard,
      }),
      hasAcquired: acquiredComposerFocusRef.current,
      editorReady: !!composerEditor,
    });
    if (action === "release") {
      // Lost ownership (switched away / a card took the slot) — clear the latch
      // so returning to this chat focuses again.
      acquiredComposerFocusRef.current = false;
      return;
    }
    if (action !== "focus") return;
    acquiredComposerFocusRef.current = true;
    if (!composerEditor) return;
    return scheduleComposerFocus(composerEditor.view.dom, () => composerOwnsFocus({
      chatId,
      activeChatId: useWorkspaceStore.getState().activeChatId,
      composerConcealed: composerConcealedRef.current,
      cardHoldsKeyboard: cardHoldsKeyboardRef.current,
    }), () => composerFocusRef.current());
  }, [chatId, activeChatId, composerConcealed, cardHoldsKeyboard, composerEditor]);

  // An explicit request (hiding the side panel that held focus) hands the keyboard to the active
  // chat's composer under the same rules.
  useEffect(() => {
    if (!composerEditor) return;
    return listenForComposerFocusRequests(composerEditor.view.dom, () => composerOwnsFocus({
      chatId,
      activeChatId: useWorkspaceStore.getState().activeChatId,
      composerConcealed: composerConcealedRef.current,
      cardHoldsKeyboard: cardHoldsKeyboardRef.current,
    }), () => composerFocusRef.current());
  }, [chatId, composerEditor]);

  // A click inside the active window that blurs the composer returns focus to it,
  // except for the workbench, other panes, text selection and real inputs,
  // menus or dialogs (shouldReclaimComposerFocus). The re-check is a macrotask:
  // a microtask would run before the click's own handlers and race Radix
  // triggers mid-open.
  useEffect(() => {
    if (!interactive || !composerEditor) return;
    const composerDom = composerEditor.view.dom as HTMLElement;
    const onClick = (e: MouseEvent) => {
      // Keyboard/programmatic clicks (detail 0) don't yank focus — keyboard
      // users keep the tab-nav target they deliberately moved to.
      if (e.detail === 0) return;
      const target = e.target as Element | null;
      const paneRoot = composerDom.closest("[data-pane-root]");
      const interactionInsidePane =
        !!paneRoot && !!target && paneRoot.contains(target);
      // Cheap early-out before scheduling: a click outside this window is never
      // ours (workbench, another pane, the top bar).
      if (!interactionInsidePane) return;
      const mayFocus = captureDeferredFocus(composerDom);
      setTimeout(() => {
        if (!surfaceActiveRef.current || !mayFocus()) return;
        const selection = window.getSelection();
        if (
          shouldReclaimComposerFocus({
            owns: composerOwnsFocus({
              chatId,
              activeChatId: useWorkspaceStore.getState().activeChatId,
              composerConcealed: composerConcealedRef.current,
              cardHoldsKeyboard: cardHoldsKeyboardRef.current,
            }),
            interactionInsidePane,
            composerHasFocus: composerDom.contains(document.activeElement),
            hasTextSelection:
              !!selection && selection.rangeCount > 0 && !selection.isCollapsed,
            // A just-opened popover/menu/dialog mounts synchronously during
            // the click dispatch, but receives FOCUS only after this
            // microtask — probe the DOM, not activeElement, or the reclaim
            // rips focus out of the opening overlay and Radix dismisses it.
            hasOpenOverlay: !!document.querySelector(OPEN_OVERLAY_SELECTOR),
            activeElement: document.activeElement,
            paneRoot,
          })
        ) {
          composerFocusRef.current();
        }
      });
    };
    document.addEventListener("click", onClick, true);
    return () => document.removeEventListener("click", onClick, true);
  }, [interactive, composerEditor, chatId]);

  // failed and auth-required do not disable Send: sending is the retry, one
  // rebuild per explicit send. The button keeps its error tint.
  // A cold Local chat accepts a send over its cached paint: the prompt shows
  // at once and waits for the engine window (see acceptsProvisionalLocalSend).
  const provisionalLocalSend = !!chatId && acceptsProvisionalLocalSend(chatId, session, chatThread?.folder);
  const sendAvailable = session.transcriptState === "resident" || provisionalLocalSend ||
    cloudComputerV2 && isCloudWorkspace(chatThread?.folder);
  const canSend = sendAvailable && !composerEmpty;
  // Launch milestones for the chat on screen (platform/observability/boot-timeline.ts).
  const transcriptOnScreen = session.messages.length > 0 || emptyStateReady;
  useLayoutEffect(() => {
    if (!transcriptActive || readOnly) return;
    if (transcriptOnScreen) bootTimeline.markPainted("transcript");
    if (sendAvailable) bootTimeline.markPainted("send-ready");
  }, [transcriptActive, readOnly, transcriptOnScreen, sendAvailable]);
  const optionsBlockSend = !!session.pendingConfigOption || !!session.rejectedConfigOption;
  const composerSubmit = composerSubmitState({
    streaming: composerStreaming,
    hasDraft: !composerEmpty,
    editingQueuedMessage: Boolean(editingQueuedId),
    followUpPolicy,
  });
  const composerSendLabel =
    composerSubmit.primary === "save"
      ? "Save message"
      : sendPreparing
        ? "Submitting"
        : composerSubmit.primary === "queue"
          ? "Queue message"
          : composerSubmit.followUpBehaviorOverride === "steer" ? "Steer agent" : "Send message";
  const composerSendShortcut = composerSubmit.primary === "queue" || sendPreparing ? undefined : "Enter";

  // ⇧⌘⌫ follows the Stop button: attached only while it shows in this chat's
  // visible, expanded composer, and it calls the same cancel (Local and cloud).
  const stopShortcutLive = interactive && !askCollapsed && composerReplacement == null && composerSubmit.stop;
  const cancelTurnRef = useRef(session.cancel);
  cancelTurnRef.current = session.cancel;
  useEffect(() => {
    if (!stopShortcutLive) return;
    return listenForStopTurnShortcut({
      // The dock stays in the pane while Ask agent shows the card on the canvas.
      owner: () => {
        const dock = composerDockRef.current ?? composerCardRef.current;
        return dock?.closest("[data-pane-root]") ?? dock?.closest(".zeros-agent-surface") ?? null;
      },
      also: () => canvasComposerSlotRef.current,
      canStop: () => {
        if (!chatId) return true;
        const { activePage, activeChatId } = useWorkspaceStore.getState();
        return activePage === "workspace" && activeChatId === chatId;
      },
      stop: () => void cancelTurnRef.current(),
    });
  }, [chatId, stopShortcutLive]);

  // Attach-time staging has normally completed already. Await the final
  // persistence check for every kind before publishing a reference to an agent.
  const encodeComposerAttachments = async (
    localAttachments: ComposerAttachment[],
  ) => {
    if (localAttachments.length > 0) setSendPreparing(true);
    return encodeAttachments(localAttachments, {
      supportsImage:
        session.initialize?.agentCapabilities?.promptCapabilities?.image !== false,
      cwd: chatThread?.folder || null,
      chatId: chatId ?? null,
      agentId: session.agentId ?? chatThread?.agentId ?? null,
    }).finally(() => {
      if (localAttachments.length > 0) setSendPreparing(false);
    });
  };

  /** The chat whose send is parked on an unreadable transcript: one automatic
   *  retry, then no park-drain cycling. Cleared when the transcript reads. */
  const transcriptParkedChatRef = useRef<string | null>(null);

  /** Move the composer's message into its own parked row, after any rows
   *  already waiting there, and free the composer. True when this armed a new
   *  park. */
  const parkComposerTurn = (parkChatId: string, snapshot: ComposerSerialized): boolean => {
    const state = useWorkspaceStore.getState();
    if ((state.parkedTurns[parkChatId]?.length ?? 0) >= MAX_PARKED_TURNS) {
      toast.warning("Too many queued messages", {
        description: `Up to ${MAX_PARKED_TURNS} messages can wait for this chat. Yours is still in the composer.`,
        id: `workspace-message-queue-full-${parkChatId}`,
      });
      return false;
    }
    dispatch({ type: "PARK_TURN", chatId: parkChatId, turn: {
      id: newParkedTurnId(), text: snapshot.displayText, attachments: snapshot.attachments, json: snapshot.json,
    } });
    clearComposerEditor();
    updateLiveDraftRef.current();
    return state.pendingAutoSend[parkChatId] === undefined;
  };

  /** Park a send whose transcript cannot be read: keep the exact document as the
   *  parked turn and arm its one-shot auto-send for the readiness drain. Always
   *  tell the user. */
  const parkUnreadableTranscriptSend = (
    parkChatId: string,
    override?: string,
  ): void => {
    const snapshot = override === undefined ? serializeComposerState() : null;
    const action = unreadableTranscriptSendAction({
      hasPayload: snapshot
        ? !snapshot.isEmpty
        : (override ?? "").trim().length > 0,
      payloadInComposer: snapshot !== null,
      alreadyRetried: transcriptParkedChatRef.current === parkChatId,
      status: session.status,
    });
    if (action === "ignore") return;
    const alreadyArmed =
      useWorkspaceStore.getState().pendingAutoSend[parkChatId] !== undefined;
    if (action === "report" || !snapshot) {
      if (!alreadyArmed) {
        toast.warning("Couldn’t send yet", {
          description:
            "This chat is still reconnecting. Your message is in the composer — send it again in a moment.",
          id: `chat-send-transcript-unavailable-${parkChatId}`,
        });
      }
      return;
    }
    transcriptParkedChatRef.current = parkChatId;
    if (!parkComposerTurn(parkChatId, snapshot) || alreadyArmed) return;
    toast.info("Message queued", {
      description: "It will send as soon as this chat reconnects.",
      id: `workspace-message-queued-${parkChatId}`,
    });
  };

  const runSend = async (
    override?: string,
    extras?: {
      followUpBehavior?: FollowUpBehavior;
      /** The override is sent beside the composer, not from it: keep the
       *  chat's saved draft, which still matches what the composer shows. */
      keepDraft?: boolean;
      /** Called once the message is durable (the cloud outbox holds it) or
       *  handed to the local session. A failure after this is retried by its
       *  owner, so the caller must not send the same text again. */
      onCommitted?: () => void;
      /** Called once the cloud outbox holds the message, without changing how
       *  the send settles. */
      onDurable?: () => void;
      /** The previous harness's conversation, prepended to the wire text only. */
      handoffContext?: string;
      /** Summary imports from prior chats, prepended as <from_previous_chat> blocks. */
      imports?: import("../../state/store").SummaryImport[];
      /** Attachments from another surface (browser capture), encoded like paste and
       *  drop so persistence and metadata match. */
      stagedAttachments?: ComposerAttachment[];
      /** Pre-built ContentBlocks (for example images queued in the EmptyComposer),
       *  appended after the local attachments. */
      extraAttachments?: ContentBlock[];
      /** Chip metadata the EmptyComposer already computed, so the seeded bubble
       *  matches what the user saw. */
      bubbleAttachments?: import("./use-agent-session").AgentTextMessageAttachment[];
      /** Ordered bubble segments (text + inline pills) for the EmptyComposer
       *  hand-off path; the direct-send path derives them from the editor. */
      bubbleSegments?: MessageContentSegment[];
      /** Send this parked row instead of the composer, which keeps the next
       *  message. */
      parked?: { turn: ParkedTurn; snapshot: ComposerSerialized };
    },
    recordActivity = true,
    submittedDesignFrame: DesignFrameAttachmentSelection | null = null,
    cloudSelection?: () => Promise<ComposerAttachment[]>,
  ) => {
    const parked = extras?.parked;
    const fromComposer = override === undefined && !parked;
    // The parked row leaves the queue card once its message is accepted.
    const releaseParked = () => {
      if (parked && chatId) dispatch({ type: "CLEAR_PARKED_TURN", chatId, id: parked.turn.id });
    };
    // A transcript click returns before its read lands, so a fast Enter after a
    // cold click would send without the chip and then stage it into the next
    // message. Send is the commit, so it waits for explicitly staged reads; the
    // single-flight guard makes that await safe.
    const cloudSubmission = cloudComputerV2 && !!chatId && isCloudWorkspace(chatThread?.folder);
    const sendGeneration = chatId ? agentSessions.getSendGeneration(chatId) : undefined;
    const hydrateNeeded = !cloudSubmission && session.transcriptState !== "resident" &&
      !(chatId && acceptsProvisionalLocalSend(chatId, useSessionsStore.getState().sessions[chatId], chatThread?.folder));
    const forkAttachmentPending = chatId
      ? hasPendingTextAttachmentDelivery(chatId)
      : false;
    // Same for a dropped video whose key frames are still being read: they
    // go with the video rather than into the next message.
    const attachmentReadsPending = fromComposer && composerAttachmentsReading();
    if (
      hydrateNeeded ||
      transcriptAttachesRef.current.size > 0 ||
      forkAttachmentPending ||
      attachmentReadsPending
    ) {
      setSendPreparing(true);
      try {
        if (hydrateNeeded) await session.hydrateChat();
        await Promise.allSettled([...transcriptAttachesRef.current]);
        if (chatId) await waitForPendingTextAttachmentDeliveries(chatId);
        if (attachmentReadsPending) await waitForComposerAttachmentReads();
      } finally {
        setSendPreparing(false);
      }
    }
    // An unreadable transcript never gets a new bubble appended. A chat with no
    // slot is a provisioning workspace and falls through to its queue below; any
    // other unreadable state parks the send for the reconnect drain instead of
    // silently doing nothing.
    {
      const storeSlot = chatId ? useSessionsStore.getState().sessions[chatId] : undefined;
      const storeTranscriptState = chatId ? storeSlot?.transcriptState : "resident";
      if (
        chatId &&
        !cloudSubmission &&
        storeTranscriptState !== "resident" &&
        !acceptsProvisionalLocalSend(chatId, storeSlot, chatThread?.folder) &&
        !(storeTranscriptState === undefined && workspaceProvisioning)
      ) {
        if (!parked) parkUnreadableTranscriptSend(chatId, override);
        else if (transcriptParkedChatRef.current !== chatId) {
          // The same single automatic retry; after it, the row offers Retry.
          transcriptParkedChatRef.current = chatId;
          dispatch({ type: "REQUEST_AUTO_SEND", chatId });
        }
        return;
      }
      // Readable again — re-arm the single automatic retry above.
      transcriptParkedChatRef.current = null;
    }
    const snapshot = parked?.snapshot ?? (override === undefined ? serializeComposerState() : null);
    const localAttachments: ComposerAttachment[] = snapshot?.attachments ?? [];
    const attachmentsToEncode = [
      ...localAttachments,
      ...(extras?.stagedAttachments ?? []),
    ];
    const rawText = override ?? snapshot?.displayText ?? "";
    const displayText = rawText.trim();
    // A permission gate holds the turn but not the composer: the send queues behind
    // it. During plan review a typed follow-up denies the review (Claude keeps
    // planning) and becomes the next prompt.
    const permissionSend = sendPastPermission({
      permissionPending: !!session.pendingPermission,
      planReview: !!planReview,
      status: session.status,
    });
    if (permissionSend === "hold") return;
    if (permissionSend === "revise-plan") denyPlanReview();
    // A bare /plan, /fast, /ultracode or /compact runs its action instead of
    // sending; a terminal command (/mcp, /login) opens the embedded terminal.
    const importCount = extras?.imports?.length ?? 0;
    const extraAttachCount =
      (extras?.extraAttachments?.length ?? 0) +
      (extras?.stagedAttachments?.length ?? 0);
    const commandHasAttachments =
      localAttachments.length > 0 || importCount > 0 || extraAttachCount > 0;
    const bareCommand = displayText.match(/^\/([A-Za-z0-9_-]+)$/);
    const inlineCommand = bareInlineSlashCommand(
      session.agentId ?? chatThread?.agentId,
      displayText,
      commandHasAttachments,
    );
    if (inlineCommand && runInlineSlashCommand(inlineCommand)) {
      if (parked) releaseParked();
      else if (override === undefined) {
        clearComposer();
        if (chatId) dispatch({ type: "CLEAR_CHAT_DRAFT", chatId });
      }
      return;
    }
    if (
      displayText.length === 0 &&
      localAttachments.length === 0 &&
      importCount === 0 &&
      extraAttachCount === 0
    ) {
      return;
    }
    const cloudTarget = cloudComputerV2 && chatId ? parseCloudWorkspaceKey(chatThread?.folder) : null;
    const waitForCloudWorkspace = cloudTarget && workspaceProvisioning &&
      override === undefined && !canReadCloudWorkspace(cloudWorkspaceDocument(cloudTarget));
    // A Send while parked rows still wait to go out (armed, or going out now)
    // becomes the last row, so nothing arrives out of order.
    const joinParkedTurn = fromComposer && !!chatId && !!useWorkspaceStore.getState().parkedTurns[chatId]?.length &&
      (parkedDrainingRef.current || useWorkspaceStore.getState().pendingAutoSend[chatId] !== undefined);
    if (cloudSubmission && chatId && !waitForCloudWorkspace && !joinParkedTurn) {
      if (!cloudTarget) throw new Error("The cloud workspace identity is unavailable. Reopen this workspace to send.");
      if (recordActivity && chatThread?.folder) recordWorkspaceActivity(chatThread.folder);
      const wakeIntent = bareCommand && !commandHasAttachments ? { id: crypto.randomUUID() } : undefined;
      if (bareCommand && !commandHasAttachments) {
        await agentSessions.prepareForSend(chatId, wakeIntent);
        if (agentSessions.getSendGeneration(chatId) !== sendGeneration) return;
        if (openTerminalCommand(bareCommand[1])) {
          if (parked) releaseParked();
          else if (override === undefined) {
            clearComposer(); dispatch({ type: "CLEAR_CHAT_DRAFT", chatId });
          }
          return;
        }
      }
      const prefix = (extras?.handoffContext ?? "") + (extras?.imports ?? []).map(s => `<from_previous_chat name="${(s.title || "prior chat").replace(/"/g, "'")}"${s.agentId ? ` agent="${s.agentId}"` : ""}>\n${s.summary}\n</from_previous_chat>`).join("\n\n");
      const queued = cloudQueuedPrompt({ cwd: chatThread!.folder, chatId, agentId: session.agentId ?? chatThread?.agentId,
        text: (prefix ? `${prefix}\n\n` : "") + expandMentionsInText(displayText, browserPickerSelection), displayText, snapshot,
        prepareAdditional: cloudSelection, stagedAttachments: extras?.stagedAttachments, extraAttachments: extras?.extraAttachments,
        bubbleAttachments: extras?.bubbleAttachments, segments: extras?.bubbleSegments,
      });
      let composerReleased = false;
      const releaseSubmittedComposer = () => {
        if (composerReleased) return;
        composerReleased = true;
        if (parkedPlanReview) setDismissedPlanReview(parkedPlanReview.id);
        extras?.onDurable?.();
        extras?.onCommitted?.();
        const unchanged = fromComposer && snapshot && isSubmittedComposerDocument(snapshot.json, serializeComposerState()?.json);
        if (unchanged) {
          clearComposerEditor();
        }
        if (parked) releaseParked();
        else if (sendClearsChatDraft({ override: override !== undefined, keepDraft: !!extras?.keepDraft, submittedUnchanged: !!unchanged }))
          dispatch({ type: "CLEAR_CHAT_DRAFT", chatId });
      };
      await session.sendPrompt(queued.text, queued.displayText, queued.attachments, queued.bubbleAttachments, queued.segments, releaseSubmittedComposer, queued.cloudQueue, wakeIntent,
        extras?.followUpBehavior ?? getFollowUpBehavior(), releaseSubmittedComposer);
      pendingSendScrollCountRef.current += 1;
      return true;
    }
    // A prepared worktree has an identity but no usable cwd yet. Park the exact
    // rich document for only this chat, so rapid creates keep independent first
    // messages and none spawns into a missing path. Each Send waits as its own
    // queue row ("Waiting for workspace") and the composer is free for the next.
    if ((joinParkedTurn || (cloudSubmission ? waitForCloudWorkspace : workspaceProvisioning)) && chatId && override === undefined && snapshot) {
      if (parked) {
        // Still setting up: the row stays and waits again.
        dispatch({ type: "REQUEST_AUTO_SEND", chatId });
        return;
      }
      if (recordActivity && chatThread?.folder) {
        recordWorkspaceActivity(chatThread.folder);
      }
      parkComposerTurn(chatId, snapshot);
      return;
    }
    // Terminal-backed slash commands need the same real-cwd guarantee as an
    // agent turn. During provisioning they were queued above; once the path is
    // published, execute the action instead of sending its literal text.
    if (
      bareCommand &&
      !commandHasAttachments &&
      openTerminalCommand(bareCommand[1])
    ) {
      if (parked) releaseParked();
      else if (override === undefined) {
        clearComposer();
        if (chatId) dispatch({ type: "CLEAR_CHAT_DRAFT", chatId });
      }
      return;
    }
    // Check availability here; sendPrompt owns authentication so it can retain
    // the original message and attachments for explicit continuation.
    if (agentsList && !isCloudWorkspace(chatThread?.folder)) {
      const targetAgentId = session.agentId ?? chatThread?.agentId;
      const targetAgent = targetAgentId
        ? agentsList.find((a) => a.id === targetAgentId)
        : undefined;
      if (targetAgentId && !targetAgent) {
        // The registry is loaded but no longer knows this agent (a retired adapter).
        // Don't spawn; AgentRemovedPanel offers the switch.
        toast.error(`${targetAgentId}: Agent no longer available`, {
          description:
            "This agent was removed from Zeros. Switch this chat to an available agent to continue.",
        });
        return;
      }
      if (
        targetAgent &&
        !targetAgent.installed &&
        !isRunnableAgent(targetAgent)
      ) {
        toast.error(`${targetAgent.name}: Not installed`, {
          description: `Open Settings → Providers to install ${targetAgent.name}.`,
        });
        return;
      }
    }

    // A validated prompt is a deliberate workspace action. Record it before
    // any admission/attachment await so a slow send cannot jump ahead of work
    // the user performs elsewhere in the meantime. Provisioning sends record
    // above when they are accepted into the exact-chat queue.
    if (recordActivity && chatThread?.folder) {
      recordWorkspaceActivity(chatThread.folder);
    }
    // Only a chat that ended badly (failed, auth-required) blocks here for a
    // rebuild, one attempt per explicit send: the user fixed a key or environment
    // and sends again. A chat that merely has no session yet starts one in the
    // background and falls through, so the send is accepted at once.
    const recoveryMode =
      session.status === "auth-required"
        ? null
        : sendSessionRecoveryMode(session.status);
    if (recoveryMode === "park") {
      const targetAgentId = session.agentId ?? chatThread?.agentId;
      if (!targetAgentId) return;
      // Deliberately NOT awaited. ensureSession publishes `warming` before its
      // first await, so the sendPrompt below already sees a warming chat.
      // Failures are published on the slot (and release the parked queue), so
      // there is nothing to catch here that the chat does not already show.
      void session
        .startSession(targetAgentId, {
          env: chatThread
            ? envForChat(chatThread, session.initialize)
            : undefined,
        })
        .catch(() => {
          /* surfaces via session.error / the parked-turn release */
        });
    } else if (recoveryMode === "await") {
      const targetAgentId = session.agentId ?? chatThread?.agentId;
      if (!targetAgentId) return;
      setSendPreparing(true);
      try {
        // ensureSession already rebuilds unhealthy sessions. Pass the composer env: an
        // empty applied-env key would make sendPrompt respawn the session again.
        await session.startSession(targetAgentId, {
          env: chatThread
            ? envForChat(chatThread, session.initialize)
            : undefined,
        });
      } catch {
        return;
      } finally {
        setSendPreparing(false);
      }
    }
    // Serialize each summary import into a <from_previous_chat>
    // block. The block lives in the wire text only — the user's visible
    // bubble shows just what they typed, so imports are silent context.
    const importPrefix =
      extras?.imports && extras.imports.length > 0
        ? extras.imports
            .map((s) => {
              const nameAttr = (s.title || "prior chat").replace(/"/g, "'");
              const agentAttr = s.agentId ? ` agent="${s.agentId}"` : "";
              return `<from_previous_chat name="${nameAttr}"${agentAttr}>\n${s.summary}\n</from_previous_chat>`;
            })
            .join("\n\n") + "\n\n"
        : "";
    const wireText =
      (extras?.handoffContext ?? "") + importPrefix + expandMentionsInText(displayText, browserPickerSelection);
    let submittedDesignAttachments: ComposerAttachment[] = [];
    if (submittedDesignFrame) {
      if (!capabilitiesBridge) throw new Error("The frame context connection is unavailable.");
      setSendPreparing(true);
      try {
        submittedDesignAttachments = await prepareDesignFrameAttachments(capabilitiesBridge, submittedDesignFrame);
        attachmentsToEncode.push(...submittedDesignAttachments);
      } finally {
        setSendPreparing(false);
      }
    }
    const {
      blocks: localImageBlocks,
      bubbleAttachments: localBubbleAttachments,
      bubbleAttachmentById: localBubbleAttachmentById,
      skipped: skippedAttachments,
    } = await encodeComposerAttachments(attachmentsToEncode);
    // The sent bubble renders every staged segment, so a dropped attachment would
    // look delivered. Say so.
    reportSkippedAttachments(skippedAttachments, toast.warning);
    if (skippedAttachments.length > 0) return;
    const extraBlocks: ContentBlock[] = [
      ...localImageBlocks,
      ...((extras?.extraAttachments as ContentBlock[] | undefined) ?? []),
    ];
    const bubbleAttachments = [
      ...localBubbleAttachments,
      ...(extras?.bubbleAttachments ?? []),
    ];
    const messageSegments: MessageContentSegment[] | undefined =
      override === undefined && snapshot
        ? toMessageSegments(
            snapshot.segments,
            localAttachments,
            localBubbleAttachmentById,
            !isCloudWorkspace(chatThread?.folder ?? session.cwd),
          )
        : extras?.bubbleSegments;
    // The generated frame attachment is outside the editable TipTap document;
    // carry its display metadata alongside the ordered file reference.
    if (submittedDesignFrame && messageSegments) {
      for (const attachment of submittedDesignAttachments) {
        messageSegments.push(...toMessageSegments([{
          type: "attachment", attachmentId: attachment.id, name: attachment.name,
          mimeType: attachment.mimeType, kind: attachment.kind,
        }], [attachment], localBubbleAttachmentById));
      }
    }
    const configAtSend = chatId ? useSessionsStore.getState().sessions[chatId] : session;
    if (configAtSend?.pendingConfigOption || configAtSend?.rejectedConfigOption) return false;
    const submit = (onAccepted?: () => void) => session.sendPrompt(
      wireText, displayText, extraBlocks,
      bubbleAttachments.length > 0 ? bubbleAttachments : undefined,
      messageSegments && messageSegments.length > 0 ? messageSegments : undefined,
      () => { if (fromComposer) resetFrameDismissal(); releaseParked(); onAccepted?.(); },
      undefined,
      undefined,
      extras?.followUpBehavior ?? getFollowUpBehavior(),
    );
    const submittedDraftUnchanged = fromComposer && snapshot &&
      isSubmittedComposerDocument(snapshot.json, serializeComposerState()?.json);
    if (submittedDraftUnchanged) {
      clearComposerEditor();
    }
    // Drop any stashed draft for this chat —
    // the user just sent it. Defensive against the cleanup-on-unmount
    // path racing the post-send empty state. A parked row leaves once the
    // session accepts it (submit), so a refused one keeps its row and Retry.
    if (!parked && chatId && sendClearsChatDraft({ override: override !== undefined, keepDraft: !!extras?.keepDraft, submittedUnchanged: !!submittedDraftUnchanged })) {
      dispatch({ type: "CLEAR_CHAT_DRAFT", chatId });
    }
    // Arm the send-jump after every early return, so slash commands and refused
    // sends never leave a stale count.
    pendingSendScrollCountRef.current += 1;
    const onCommitted = extras?.onCommitted;
    if (!onCommitted) {
      submit().catch(() => {
        /* error surfaces via session.error */
      });
      return true;
    }
    // A caller that holds the only copy of the text (a transcript reply) waits
    // until the session retains the prompt. A send that settles without being
    // retained (no bridge yet) leaves the text with that caller.
    return new Promise<boolean>((resolve) => {
      let retained = false;
      submit(() => {
        retained = true;
        onCommitted();
        resolve(true);
      }).then(() => resolve(retained), () => resolve(retained));
    });
  };

  /** Single-flight entry point for every send. runSend clears the composer only
   *  at its end, after I/O that can take tens of seconds, and each re-entry
   *  would send the same text again. Dropping a re-entry is safe: the composer
   *  is untouched, so it holds the message already being sent. */
  const handleSend = async (
    override?: string,
    extras?: Parameters<typeof runSend>[1],
    recordActivity = true,
  ): Promise<boolean> => {
    if (readOnly) return false;
    if (sendInFlightRef.current) {
      // A Send while a parked row is going out becomes the last row rather
      // than being dropped.
      const snapshot = chatId && parkedDrainingRef.current && override === undefined && !extras?.parked
        ? serializeComposerState() : null;
      if (chatId && snapshot && !snapshot.isEmpty) parkComposerTurn(chatId, snapshot);
      return false;
    }
    const configAtSend = chatId ? useSessionsStore.getState().sessions[chatId] : session;
    if (configAtSend?.pendingConfigOption || configAtSend?.rejectedConfigOption) return false;
    const folder = chatThread?.folder ?? session.cwd;
    const attemptId = `send-${crypto.randomUUID()}`;
    sendInFlightRef.current = true;
    const generation = chatId ? agentSessions.getSendGeneration(chatId) : undefined;
    try {
      // True once the message is handed to the session; every refusal returns
      // early, after saying why.
      const selection = override === undefined && !extras?.parked && !isCloudWorkspace(folder) ? designFrameContext.capture() : null;
      const cloudSelection = override === undefined && !extras?.parked && isCloudWorkspace(folder) ? designFrameContext.captureCloud?.() : undefined;
      const sideChatContext = await sideChatHandoffFor(chatId, folder);
      const sent = (await runSend(
        override,
        sideChatContext && chatId
          ? { ...extras, handoffContext: sideChatContext + (extras?.handoffContext ?? ""), onDurable: () => markSideChatSeedSent(chatId) }
          : extras,
        recordActivity,
        hasDesignFrameAttachmentSelection(selection) ? selection : null,
        cloudSelection,
      )) === true;
      if (sent && sideChatContext && chatId) markSideChatSeedSent(chatId);
      return sent;
    } catch (error) {
      if (chatId && generation !== agentSessions.getSendGeneration(chatId)) return false;
      if (chatId && isCloudWorkspace(folder)) {
        notifyAgentSendFailure({ folder, chatId, attemptId, agentId: chatThread?.agentId ?? session.agentId, model: chatThread?.model, error });
        return false;
      }
      // A composer send that failed before it cleared the editor still holds
      // the message, so Retry is the same Send.
      let draftReady = false;
      if (override === undefined && !extras?.parked) {
        try {
          const draft = serializeComposerState();
          draftReady = !!draft && (!!draft.displayText.trim() || draft.attachments.length > 0);
        } catch { /* the editor itself failed; nothing to resend */ }
      }
      // A parked turn keeps its row, which offers the same Retry.
      if (extras?.parked) setParkedNotSentReason(error instanceof Error ? error.message : String(error));
      toast.error("Message wasn't sent", {
        description: error instanceof Error ? error.message : String(error),
        ...(draftReady ? { action: { label: "Retry", onClick: () => submitRef.current() } } : {}),
      });
      return false;
    } finally {
      sendInFlightRef.current = false;
    }
  };

  const submitComposer = async (
    extras?: Parameters<typeof runSend>[1],
    recordActivity = true,
  ): Promise<boolean> => {
    const handoff = switchedSendRef.current;
    if (handoffAppliesTo(handoff, chatId, chatThread?.agentId)) {
      return sendWithHandoff(handoff, extras, recordActivity);
    }
    if (!readOnly && !sendInFlightRef.current && stagedPick && chatId) {
      const pick = stagedPick;
      const composer = serializeComposerState();
      const activity = agentSessions.getCloseActivity(chatId);
      const pending = useWorkspaceStore.getState().pendingAutoSend[chatId];
      const hasDraft = !!composer && (!!composer.displayText.trim() || composer.attachments.length > 0);
      const action = stagedPickOnSend({
        harnessChanged: isHarnessChange(chatThread?.agentId, pick.agentId),
        hasDraft,
        queuedCount: Math.max(activity.queuedCount, queuedMessages.length),
        running: composerStreaming || activity.running,
      });
      if (action === "model") applyModelPick(pick);
      if (action === "blocked") {
        if (returnNotSentRef.current()) {
          toast.info("Your message that wasn't sent is back in the composer", {
            description: `Review it, then send it to ${pickLabel(pick)}.`,
          });
          return false;
        }
        toast.warning("Send or remove queued messages before switching agent.");
        return false;
      }
      if (action === "hold") {
        heldSwitchSendRef.current = { chatId, generation: agentSessions.getSendGeneration(chatId) };
        setSwitchSendTick((n) => n + 1);
        toast.info(`Sends to ${pickLabel(pick)} when this turn finishes.`, { id: `switch-held-${chatId}` });
        return false;
      }
      if (action === "switch") {
        if (pending !== undefined && canSwitchPristineChat(chatThread, useSessionsStore.getState().sessions[chatId])) {
          return switchAgentModel(pick);
        }
        sendInFlightRef.current = true;
        setSendPreparing(true);
        try {
          const handoff = await switchHarness(pick);
          if (handoff === null) return false;
          if (pending !== undefined && useWorkspaceStore.getState().pendingAutoSend[chatId] === pending) {
            dispatch({ type: "CONSUME_AUTO_SEND", chatId });
          }
          switchedSendRef.current = { chatId, agentId: pick.agentId, handoff, auto: true };
          setSwitchSendTick((n) => n + 1);
        } finally {
          sendInFlightRef.current = false;
          setSendPreparing(false);
        }
        return true;
      }
    }
    return handleSend(undefined, extras, recordActivity);
  };

  const sendWithHandoff = async (
    handoff: PendingHandoff,
    extras?: Parameters<typeof runSend>[1],
    recordActivity = true,
  ): Promise<boolean> => {
    const sent = await handleSend(undefined, { ...extras, handoffContext: handoff.handoff }, recordActivity);
    if (sent && switchedSendRef.current === handoff) switchedSendRef.current = null;
    return sent;
  };

  // A switch waits for the running turn, so the previous agent is never cut
  // off. Stop cancels the held send with the turn.
  useEffect(() => {
    const held = heldSwitchSendRef.current;
    if (!chatId || !held) return;
    const step = heldSwitchSend(held, {
      chatId, running: composerStreaming || agentSessions.getCloseActivity(chatId).running, generation: agentSessions.getSendGeneration(chatId),
    });
    if (step === "wait") return;
    heldSwitchSendRef.current = null;
    if (step === "send") void submitComposer();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chatId, composerStreaming, session, sendPreparing, switchSendTick]);

  // The new harness's first prompt goes once the chat row names it, carrying
  // the conversation hidden in the prompt.
  useEffect(() => {
    const pending = switchedSendRef.current;
    if (!pending?.auto || !handoffAppliesTo(pending, chatId, chatThread?.agentId)) return;
    pending.auto = false;
    void sendWithHandoff(pending);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [switchSendTick, chatId, chatThread?.agentId]);

  /** Leave queued-edit mode. Restores the stashed pre-edit draft, releases
   *  the provider-side queue hold, and hands focus back to the composer. */
  const exitQueuedEdit = (releaseQueue = true) => {
    if (editingQueuedRef.current == null) return;
    queueEditGenerationRef.current++;
    editingQueuedRef.current = null;
    setEditingQueuedId(null);
    setQueueSelectedId(null);
    setComposerContent(
      queueStashRef.current ?? { json: null, attachments: [] },
    );
    queueStashRef.current = null;
    if (releaseQueue) session.releaseQueue?.();
    // setContent doesn't emit an editor change — re-sync the live draft to
    // the restored content explicitly.
    updateLiveDraftRef.current();
    if (interactive) queueMicrotask(() => focusComposer());
  };

  /** Send the parked rows now, in order (the drain, Send now or Retry). The
   *  first starts the session; each next one goes only once the previous one
   *  is accepted, and queues behind it, so none can reorder or send twice. The
   *  arm is consumed first, so a re-render can't start a second drain. A row
   *  that doesn't send stops the drain: it and the rows after it stay, unarmed,
   *  with Retry. */
  const drainParkedTurns = async (recordActivity = true): Promise<void> => {
    if (!chatId || readOnly || parkedDrainingRef.current || sendInFlightRef.current) return;
    parkedDrainingRef.current = true;
    try {
      for (let index = 0; ; index++) {
        const state = useWorkspaceStore.getState();
        const turn = state.parkedTurns[chatId]?.[0];
        // Null until the editor mounts; the drain re-runs then.
        const snapshot = turn ? serializeComposerContent(parkedTurnContent(turn)) : null;
        if (!turn || !snapshot) return;
        if (state.pendingAutoSend[chatId] !== undefined) dispatch({ type: "CONSUME_AUTO_SEND", chatId });
        if (snapshot.isEmpty) {
          dispatch({ type: "CLEAR_PARKED_TURN", chatId, id: turn.id });
          continue;
        }
        setParkedNotSentReason(null);
        setParkedSendingId(turn.id);
        const sent = await handleSend(undefined, {
          parked: { turn, snapshot },
          // Resolve once the message is accepted, so the next can follow it.
          onCommitted: () => {},
          ...(index > 0 ? { followUpBehavior: "queue" as const } : {}),
        }, recordActivity && index === 0);
        if (!sent || useWorkspaceStore.getState().parkedTurns[chatId]?.some(row => row.id === turn.id)) return;
      }
    } finally {
      parkedDrainingRef.current = false;
      setParkedSendingId(null);
    }
  };

  /** Edit returns this parked row to the composer, ahead of anything typed
   *  since, and cancels only its send. */
  const editParkedTurn = (turnId: string) => {
    const turn = parkedTurns?.find(row => row.id === turnId);
    if (!chatId || readOnly || !turn || parkedSendingId === turnId || editingQueuedRef.current) return;
    const current = serializeComposerState();
    setComposerContent(appendComposerContent(parkedTurnContent(turn),
      current && !current.isEmpty ? [{ json: current.json, attachments: current.attachments }] : []));
    dispatch({ type: "CLEAR_PARKED_TURN", chatId, id: turnId });
    // setContent emits no editor change, so persist the combined draft explicitly.
    updateLiveDraftRef.current();
    setQueueSelectedId(null);
    if (interactive) queueMicrotask(() => focusComposer());
  };

  /** Load a queued message into the composer for editing. Stash the current
   *  draft and hold the queue so a settling turn cannot flush the target. */
  const startQueuedEdit = (id: string) => {
    const parkedId = parkedRowTurnId(id);
    if (parkedId !== null) {
      editParkedTurn(parkedId);
      return;
    }
    const target = queuedMessages.find((m) => m.id === id);
    if (!target || target.queuedEditable === false || target.queuedDelivery) return;
    if (editingQueuedRef.current === id) return;
    if (editingQueuedRef.current == null) {
      // First entry into edit mode — stash the in-progress draft. Switching
      // targets mid-edit keeps the ORIGINAL stash (the queued text in the
      // editor is never worth stashing).
      const s = serializeComposerState();
      queueStashRef.current =
        s && !s.isEmpty ? { json: s.json, attachments: s.attachments } : null;
      session.holdQueue?.();
    }
    queueEditGenerationRef.current++;
    editingQueuedRef.current = id;
    setEditingQueuedId(id);
    setQueueSelectedId(id);
    setQueueCollapsed(false);
    setComposerContent(
      (cloudComputerV2 && isCloudWorkspace(chatThread?.folder) ? session.getQueuedDraft?.(id) : undefined) ?? messageToEditorContent(withoutAutomaticDesignFrames(target)),
    );
    queueMicrotask(() => focusComposer());
  };

  /** Save the composer back onto the queued entry through the same pipeline as a
   *  send, so nothing degrades through an edit. */
  const saveQueuedEdit = async (releaseQueue = true): Promise<boolean> => {
    const id = editingQueuedRef.current;
    if (!id || queueSaveInFlightRef.current) return false;
    const generation = queueEditGenerationRef.current;
    const submittedDesignFrame = isCloudWorkspace(chatThread?.folder ?? session.cwd) ? null : designFrameContext.capture();
    const cloudSelection = cloudComputerV2 && isCloudWorkspace(chatThread?.folder) ? designFrameContext.captureCloud?.() : undefined;
    queueSaveInFlightRef.current = true;
    try {
      while (composerAttachmentsReading()) {
        await waitForComposerAttachmentReads();
        if (editingQueuedRef.current !== id || queueEditGenerationRef.current !== generation) return false;
      }
      const s = serializeComposerState();
      const displayText = (s?.displayText ?? "").trim();
      const localAttachments = s?.attachments ?? [];
      const existing = cloudComputerV2 && isCloudWorkspace(chatThread?.folder) ? session.getQueuedDraft?.(id)?.prepareAdditional : undefined;
      const prepareAdditional = existing && !("automaticDesign" in existing) ? existing : cloudSelection;
      if (displayText.length === 0 && localAttachments.length === 0 && !prepareAdditional) return false;
      const wireText = expandMentionsInText(
        displayText,
        browserPickerSelection,
      );
      if (cloudComputerV2 && chatId && s && isCloudWorkspace(chatThread?.folder)) {
        const queued = cloudQueuedPrompt({ cwd: chatThread!.folder, chatId, agentId: session.agentId,
          text: wireText, displayText, snapshot: s, prepareAdditional });
        session.editQueued?.(id, queued);
        exitQueuedEdit(releaseQueue); return true;
      }
      if (submittedDesignFrame && !capabilitiesBridge) throw new Error("The frame context connection is unavailable.");
      const designAttachments = submittedDesignFrame
        ? await prepareDesignFrameAttachments(capabilitiesBridge!, submittedDesignFrame) : [];
      const { blocks, bubbleAttachments, bubbleAttachmentById, skipped } =
        await encodeComposerAttachments([...localAttachments, ...designAttachments]);
      // Upload completion belongs to this edit instance and document only.
      // Keep newer typing (or a different/reopened edit) intact, including
      // when this save was initiated by Send now.
      if (
        editingQueuedRef.current !== id ||
        queueEditGenerationRef.current !== generation
      ) return false;
      if (!s || !isSubmittedComposerDocument(s.json, serializeComposerState()?.json)) {
        toast.error("Queued message changed while saving", {
          description: "Your changes are still in the editor. Save again to include them.",
        });
        return false;
      }
      // The queued row renders every segment too, and this is the last moment the
      // user can act on an excluded attachment.
      reportSkippedAttachments(skipped, toast.warning);
      if (skipped.length > 0) return false;
      const segments = toMessageSegments(
        s?.segments ?? [],
        localAttachments,
        bubbleAttachmentById,
        !isCloudWorkspace(chatThread?.folder ?? session.cwd),
      );
      for (const attachment of designAttachments) {
        segments.push(...toMessageSegments([{ type: "attachment", attachmentId: attachment.id,
          name: attachment.name, mimeType: attachment.mimeType, kind: attachment.kind }], [attachment], bubbleAttachmentById));
      }
      session.editQueued?.(id, {
        text: wireText,
        displayText,
        attachments: blocks.length > 0 ? blocks : undefined,
        bubbleAttachments:
          bubbleAttachments.length > 0 ? bubbleAttachments : undefined,
        segments: segments.length > 0 ? segments : undefined,
      });
    } catch (error) {
      if (cloudComputerV2 && isCloudWorkspace(chatThread?.folder)) {
        notifyAgentSendFailure({ folder: chatThread?.folder, chatId: chatId!, attemptId: id, agentId: session.agentId,
          model: chatThread?.model, error });
        return false;
      }
      toast.error("Queued message wasn't saved", {
        description: error instanceof Error ? error.message : String(error),
      });
      return false;
    } finally {
      queueSaveInFlightRef.current = false;
    }
    exitQueuedEdit(releaseQueue);
    return true;
  };

  const deleteQueued = (id: string) => {
    const parkedId = parkedRowTurnId(id);
    if (parkedId !== null) {
      if (parkedSendingId === parkedId) return;
      if (chatId) dispatch({ type: "CLEAR_PARKED_TURN", chatId, id: parkedId });
      if (queueSelectedRef.current === id) {
        const idx = dockQueue.findIndex((m) => m.id === id);
        setQueueSelectedId(dockQueue[idx + 1]?.id ?? dockQueue[idx - 1]?.id ?? null);
      }
      return;
    }
    const idx = queuedMessages.findIndex((m) => m.id === id);
    if (queuedMessages[idx]?.queuedDelivery) return;
    // Remove while the edit hold still owns the queue. Releasing first can
    // dispatch this very message if the running turn finished during editing.
    session.removeQueued?.(id);
    if (editingQueuedRef.current === id) exitQueuedEdit();
    // Deleting the message withdraws the prompt, not its files from the
    // append-only context graph (context-graph-staging.ts). Keep the selection on
    // the neighbouring row so repeated ⌫ walks the list.
    if (queueSelectedRef.current === id) {
      const next =
        queuedMessages[idx + 1]?.id ?? queuedMessages[idx - 1]?.id ?? null;
      setQueueSelectedId(next === id ? null : next);
    }
  };

  /** Copies a queued row's full text, not its one-line preview. */
  const copyQueued = (id: string) => {
    const text = dockQueue.find((m) => m.id === id)?.text;
    if (text === undefined) return;
    void navigator.clipboard.writeText(text.trimEnd()).then(
      () => setCopiedQueuedId(id),
      () => { /* clipboard may be blocked under some sandbox configs */ },
    );
  };

  /** Messages whose send failed never reached an agent, so they don't hold the agent where it is: an agent switch
   *  moves them, with their attachments, back into the composer and removes them from the queue. Sends nothing. */
  const returnNotSentToComposer = (): boolean => {
    const removeQueued = session.removeQueued;
    if (readOnly || !chatId || !removeQueued || editingQueuedRef.current) return false;
    const cloud = isCloudWorkspace(chatThread?.folder ?? session.cwd);
    const restored = notSentComposerContents({
      notSent: session.queuePaused === true && session.queuePauseReason === "send-failed" || cloud && session.cloudSendWait?.state === "failed",
      queuedCount: agentSessions.getCloseActivity(chatId).queuedCount,
      messages: queuedMessages,
      content: (message) => (cloudComputerV2 && cloud ? session.getQueuedDraft?.(message.id) : undefined) ??
        messageToEditorContent(withoutAutomaticDesignFrames(message)),
    });
    if (!restored) return false;
    const current = serializeComposerState();
    setComposerContent(appendComposerContent(current && !current.isEmpty ? current : null, restored));
    for (const message of [...queuedMessages]) removeQueued(message.id);
    // setContent emits no editor change, so persist the combined draft explicitly.
    updateLiveDraftRef.current();
    return true;
  };
  returnNotSentRef.current = returnNotSentToComposer;

  /** "Send now": steer the running turn, or flush when idle. An edited row is
   *  saved first, so what is sent is what the composer shows. */
  const sendNowQueued = async (id: string) => {
    // Any parked row sends the rows in order, from the first.
    if (parkedRowTurnId(id) !== null) {
      await drainParkedTurns();
      return;
    }
    if (optionsBlockSend || (composerStreaming && followUpPolicy === "queue")) return;
    if (queuedMessages.find((message) => message.id === id)?.queuedDelivery === "sending") return;
    const submittedDesignFrame = isCloudWorkspace(chatThread?.folder ?? session.cwd) ? null : designFrameContext.capture();
    const wasEditing = editingQueuedRef.current === id;
    if (wasEditing && !(await saveQueuedEdit(false))) return;
    let delivery: Promise<boolean> | undefined;
    try {
      // Select the edited message before releasing the hold, otherwise an
      // idle queue can drain its earlier head (or this row) before Send now.
      delivery = session.steerQueued?.(id, wasEditing ? undefined : async payload => {
        if (submittedDesignFrame && !capabilitiesBridge) throw new Error("The frame context connection is unavailable.");
        const designAttachments = submittedDesignFrame
          ? await prepareDesignFrameAttachments(capabilitiesBridge!, submittedDesignFrame) : [];
        const encoded = await encodeComposerAttachments(designAttachments);
        reportSkippedAttachments(encoded.skipped, toast.warning);
        if (encoded.skipped.length) throw new Error("The selected frame context could not be prepared.");
        const segments = designAttachments.flatMap(attachment => toMessageSegments([{
          type: "attachment", attachmentId: attachment.id, name: attachment.name,
          mimeType: attachment.mimeType, kind: attachment.kind,
        }], [attachment], encoded.bubbleAttachmentById));
        return replaceAutomaticDesignFrameAttachments(payload, { attachments: encoded.blocks,
          bubbleAttachments: encoded.bubbleAttachments, segments });
      });
    } finally {
      if (wasEditing) session.releaseQueue?.();
    }
    const ok = await delivery;
    if (ok === true) resetFrameDismissal();
    if (ok === false) {
      toast.error("Couldn't send now", {
        description:
          "The message stays queued. Choose Send now to retry delivery.",
      });
    }
    if (queueSelectedRef.current === id) setQueueSelectedId(null);
  };

  // ↑/↓/⌫/⌘↵/Esc from inside the editor — the queued card's virtual
  // selection. Reassigned every render so the once-built keymap always sees
  // fresh state through queueKeysRef.
  queueKeysRef.current = {
    arrowUp: () => {
      if (editingQueuedRef.current) return false;
      if (dockQueue.length === 0) return false;
      const selected = queueSelectedRef.current;
      if (selected == null) {
        // Capture ↑ only when the caret has nowhere further up to go —
        // multi-line drafts keep native line navigation.
        const ed = composerEditor;
        if (!ed) return false;
        const sel = ed.state.selection;
        if (!sel.empty || sel.from > 1) return false;
        setQueueCollapsed(false);
        setQueueSelectedId(dockQueue[dockQueue.length - 1].id);
        return true;
      }
      const idx = dockQueue.findIndex((m) => m.id === selected);
      if (idx > 0) setQueueSelectedId(dockQueue[idx - 1].id);
      return true;
    },
    arrowDown: () => {
      if (editingQueuedRef.current) return false;
      const selected = queueSelectedRef.current;
      if (selected == null) return false;
      const idx = dockQueue.findIndex((m) => m.id === selected);
      if (idx === -1 || idx === dockQueue.length - 1) {
        setQueueSelectedId(null);
      } else {
        setQueueSelectedId(dockQueue[idx + 1].id);
      }
      return true;
    },
    deleteKey: () => {
      if (editingQueuedRef.current) return false;
      const selected = queueSelectedRef.current;
      if (selected == null) return false;
      deleteQueued(selected);
      return true;
    },
    move: (direction) => {
      if (editingQueuedRef.current) return false;
      const selected = queueSelectedRef.current;
      const idx = queuedMessages.findIndex((m) => m.id === selected);
      if (selected == null || idx === -1) return false;
      // The selected row has the keyboard: consume the key even at an edge.
      const neighbour = queuedMessages[idx + direction];
      if (!queuedMessages[idx]!.queuedDelivery && neighbour && !neighbour.queuedDelivery) {
        session.reorderQueued?.(selected, direction < 0 ? neighbour.id : queuedMessages[idx + 2]?.id ?? null);
      }
      return true;
    },
    copy: () => {
      if (editingQueuedRef.current) return false;
      const selected = queueSelectedRef.current;
      // A text selection in the composer keeps the native copy.
      if (selected == null || composerEditor?.state.selection.empty === false) return false;
      copyQueued(selected);
      return true;
    },
    modEnter: () => {
      if (editingQueuedRef.current) return false;
      const selected = queueSelectedRef.current;
      if (selected != null) void sendNowQueued(selected);
      else void submitComposer({
        followUpBehavior: getFollowUpBehavior() === "queue" ? "steer" : "queue",
      });
      return true;
    },
    escape: () => {
      if (editingQueuedRef.current) {
        exitQueuedEdit();
        return true;
      }
      if (queueSelectedRef.current) {
        setQueueSelectedId(null);
        return true;
      }
      return escapeCanvasComposer(chatId);
    },
  };

  // The edit target / selection can vanish underneath the card — Stop
  // discards the queue, a remote surface removes the message. Exit edit
  // mode (restoring the stashed draft) and drop the dangling selection.
  useEffect(() => {
    if (
      editingQueuedId &&
      !queuedMessages.some((m) => m.id === editingQueuedId)
    ) {
      exitQueuedEdit();
    } else if (
      queueSelectedId &&
      !dockQueue.some((m) => m.id === queueSelectedId)
    ) {
      setQueueSelectedId(null);
    }
    // exitQueuedEdit is a per-render closure by design (it reaches current
    // composer/session state); the ids + list are the real triggers.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queuedMessages, dockQueue, editingQueuedId, queueSelectedId]);

  // A retained chat no longer unmounts on every switch. Leaving its surface
  // must still exit queued-edit mode and release the provider hold; otherwise
  // an invisible editor could park that provider queue indefinitely.
  const releaseQueueRef = useRef<(() => void) | undefined>(undefined);
  releaseQueueRef.current = readOnly ? undefined : session.releaseQueue;
  const exitQueuedEditRef = useRef(exitQueuedEdit);
  exitQueuedEditRef.current = exitQueuedEdit;
  const wasSurfaceActiveRef = useRef(interactive);
  useEffect(() => {
    const wasActive = wasSurfaceActiveRef.current;
    wasSurfaceActiveRef.current = interactive;
    // Intent pre-rendering mounts a chat inactive. Only a real visible→parked
    // transition owns queue release/draft persistence; otherwise a hover would
    // publish a redundant global store write before the user even selects it.
    if (interactive || !wasActive) return;
    if (editingQueuedRef.current != null) exitQueuedEditRef.current();
    else releaseQueueRef.current?.();
    // exitQueuedEdit restores the pre-edit stash synchronously; persist only
    // afterward so a parked chat can never save queued-message text as its
    // ordinary composer draft.
    persistComposerDraft();
  }, [persistComposerDraft, interactive]);
  // Bounded-deck eviction and application shutdown retain the old unmount
  // guarantee as a final idempotent safety net.
  useEffect(() => {
    const editGeneration = queueEditGenerationRef;
    return () => {
      editGeneration.current++;
      releaseQueueRef.current?.();
    };
  }, []);

  // The editor's Enter keymap calls this through a ref (handleSend is defined
  // after the editor hook). Enter routes by mode: save the queued edit →
  // open the selected queued row → send the draft.
  submitRef.current = (recordActivity = true) => {
    if (editingQueuedRef.current) {
      void saveQueuedEdit();
      return;
    }
    const selected = queueSelectedRef.current;
    if (selected) {
      startQueuedEdit(selected);
      return;
    }
    void submitComposer(undefined, recordActivity);
  };

  // InlineEdit, the feedback pill and the empty-state composer send through this
  // chat once its session is ready.
  const pendingSub = pendingChatSubmission;
  useEffect(() => {
    if (!interactive) return;
    if (!pendingSub) return;
    if (!chatId) return;
    // The store routes by activeChatId at enqueue time; this guard stops a double
    // send if two chats are ever mounted together.
    if (activeChatId !== chatId) return;
    if (!(cloudWorkspaceExists ?? session.status === "ready") || session.pendingPermission ||
        session.pendingConfigOption || session.rejectedConfigOption) return;
    // A send is already being prepared, so handleSend would drop this one — and
    // the consume below would still retire it, losing the submission. Wait: this
    // effect re-runs when `sendPreparing` clears.
    if (sendInFlightRef.current) return;
    // Thread the EmptyComposer's summary imports + image
    // attachments + bubble metadata through to the first send. Without
    // this, the user's imported context chips were dropped on the way
    // to the new chat AND the user-bubble's chip row was missing on
    // the seeded message.
    const consume = () => dispatch({ type: "CONSUME_CHAT_SUBMISSION", id: pendingSub.id });
    const sending = handleSend(pendingSub.text, {
      imports: pendingSub.imports,
      stagedAttachments: pendingSub.composerAttachments as
        | ComposerAttachment[]
        | undefined,
      extraAttachments: pendingSub.attachments as ContentBlock[] | undefined,
      bubbleAttachments: pendingSub.bubbleAttachments as
        | import("./use-agent-session").AgentTextMessageAttachment[]
        | undefined,
      bubbleSegments: pendingSub.segments as
        | MessageContentSegment[]
        | undefined,
      ...(cloudWorkspaceExists ? { onCommitted: consume } : {}),
    });
    if (cloudWorkspaceExists) void sending.then(sent => { if (sent) consume(); });
    else consume();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    pendingSub,
    session.status,
    session.pendingPermission,
    optionsBlockSend,
    cloudWorkspaceExists,
    chatId,
    activeChatId,
    interactive,
    // Re-arm once a send that was being prepared has finished, so a submission
    // that arrived during that window still goes out.
    sendPreparing,
  ]);

  // A dispatcher-seeded or typed first message waits for checkout as a queue
  // row. Once the exact lifecycle publishes, send it through the Cloud outbox or
  // the ready Local session. A terminal spawn or an overlong wait keeps the row,
  // unarmed, with Retry.
  useEffect(() => {
    if (readOnly || !chatId || pendingAutoSendAt === null) return;
    if (!parkedTurns?.some(composerDraftHasPayload)) {
      // Nothing parked to send: retire the arm silently.
      dispatch({ type: "CONSUME_AUTO_SEND", chatId });
      return;
    }
    setParkedNotSentReason(null);
    const decide = (): "wait" | "send" | "release" =>
      queuedFirstTurnAction({
        status: session.status,
        provisioning: workspaceProvisioning,
        cloudWorkspaceExists,
        hasPermissionGate: !!session.pendingPermission,
        payloadEmpty: false,
        // Don't retire the intent into a send that handleSend would drop
        // because another one is mid-preparation; this effect re-runs when
        // that clears.
        sendInFlight: sendInFlightRef.current,
        armedForMs: Date.now() - pendingAutoSendAt,
      });
    const apply = (action: "wait" | "send" | "release"): void => {
      if (action === "wait") return;
      if (action === "release") {
        dispatch({ type: "CONSUME_AUTO_SEND", chatId });
        setParkedNotSentReason("This chat couldn’t start.");
        toast.warning("A queued message wasn’t sent", {
          description: "This chat couldn’t start. Your message is still queued — choose Retry once the chat is ready.",
          id: `workspace-message-queued-released-${chatId}`,
        });
        return;
      }
      // The original click was already recorded when this exact send was
      // queued during provisioning. Its later automatic drain is not a new
      // action.
      void drainParkedTurns(false);
    };
    const action = decide();
    if (action !== "wait") {
      apply(action);
      return;
    }
    // A session that never settles produces no further status transition, so
    // re-running on state alone can't notice it. Re-check once the bound
    // elapses — the only way the wait becomes reportable at all.
    const remaining =
      QUEUED_FIRST_TURN_MAX_WAIT_MS - (Date.now() - pendingAutoSendAt) + 250;
    const timer = window.setTimeout(
      () => {
        // Re-read live state: this fires minutes later, and only the store
        // knows whether the park is still armed by then.
        if (
          useWorkspaceStore.getState().pendingAutoSend[chatId] !==
          pendingAutoSendAt
        ) {
          return;
        }
        apply(decide());
      },
      Math.max(remaining, 0),
    );
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    readOnly,
    pendingAutoSendAt,
    parkedTurns,
    // The parked rows are serialized with the composer's schema.
    composerEditor,
    workspaceProvisioning,
    cloudWorkspaceExists,
    session.status,
    session.pendingPermission,
    chatId,
    sendPreparing,
  ]);

  // ⌥+click in the browser element picker appends context without sending.
  const pendingAppend = pendingComposerAppend;
  useEffect(() => {
    if (readOnly || !pendingAppend) return;
    // On a cold mount the editor arrives a render later; consuming before it
    // exists would drop the append. The effect runs again once it does.
    if (!chatId || !composerEditor) return;
    // Append only targets this chat. (chatId null = EmptyComposer
    // case, handled separately in EmptyComposer.tsx.)
    if (pendingAppend.chatId !== chatId) return;
    const focus = !pendingAppend.preserveFocus;
    if (pendingAppend.text) appendComposerText(`\n\n${pendingAppend.text}`, { focus });
    const attachments = pendingAppend.attachments ?? [];
    const refused = attachments.filter((attachment, index) => {
      const staged = stageTextAttachment(attachment, {
        focus: focus && index === attachments.length - 1,
        atEnd: true,
      });
      return staged !== null && !staged.ok;
    });
    if (refused.length)
      toast.warning(
        refused.length === 1
          ? `Added "${refused[0]!.name}", but it won't be sent with this model.`
          : `Added ${refused.length} comments that won't be sent with this model.`,
      );
    dispatch({ type: "CONSUME_COMPOSER_APPEND", id: pendingAppend.id });
    if (interactive && focus) queueMicrotask(() => focusComposer());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingAppend, chatId, interactive, readOnly, composerEditor]);

  const handleAttachFiles = useCallback(
    () => fileInputRef.current?.click(),
    [],
  );
  useAttachFilesShortcut(
    composerCardRef,
    interactive && !askCollapsed && editingMessageId === null &&
      composerOwnsFocus({ chatId, activeChatId, composerConcealed, cardHoldsKeyboard }),
    handleAttachFiles,
  );
  const openTranscriptPicker = useCallback(
    () => setTranscriptPickerOpen(true),
    [],
  );
  const openWorkspacePicker = useCallback(
    () => setWorkspacePickerOpen(true),
    [],
  );
  const handleFileInput = async (files: FileList | null) => {
    await addFiles(files);
    if (fileInputRef.current) fileInputRef.current.value = "";
  };

  // Everything below stays equal while the live turn streams, so React skips
  // every settled turn (transcript-turn.tsx). Tail-only state reaches only the
  // visual tail.
  const retryTurnThroughRef = useLatestCallback(retryTurn);
  const compactAndRetryTurnThroughRef = useLatestCallback(compactAndRetryTurn);
  const warmRetryTranscriptThroughRef = useLatestCallback(
    (prompt: AgentTextMessage, events: AgentMessage[]) => {
      if (chatThread) warmRetryTranscript(chatThread, prompt, events);
    },
  );
  const continueTurnThroughRef = useLatestCallback(() => {
    void handleSend("Continue");
  });
  const forkToNewTabThroughRef = useLatestCallback(forkToNewTab);
  const warmForkToNewTabThroughRef = useLatestCallback(warmForkToNewTab);
  const openSideChatThroughRef = useLatestCallback(openSideChat);
  const warmSideChatThroughRef = useLatestCallback(warmSideChat);
  const signInThroughRef = useLatestCallback(handleSignIn);
  const chooseModelThroughRef = useLatestCallback(() => openModelPicker?.());
  const stopBackgroundTask = session.stopBackgroundTask;
  // The workflow snapshot shows whether Stop took effect.
  const stopWorkflow = useCallback(
    (taskId: string) => void stopBackgroundTask(taskId).catch(() => {}),
    [stopBackgroundTask],
  );
  const openCommandOutput = useCallback((taskId: string) => {
    const folder = chatThread?.folder ?? session.cwd;
    if (folder && chatId) openBackgroundCommand(folder, chatId, taskId);
  }, [chatThread?.folder, session.cwd, chatId]);
  const transcriptActions = useMemo<TranscriptTurnActions>(
    () => ({
      editAndResubmit: editAndResubmitThroughRef,
      retryTurn: retryTurnThroughRef,
      compactAndRetryTurn: compactAndRetryTurnThroughRef,
      warmRetryTranscript: warmRetryTranscriptThroughRef,
      continueTurn: continueTurnThroughRef,
      forkToNewTab: forkToNewTabThroughRef,
      warmForkToNewTab: warmForkToNewTabThroughRef,
      openSideChat: openSideChatThroughRef,
      warmSideChat: warmSideChatThroughRef,
      signIn: signInThroughRef,
      chooseModel: chooseModelThroughRef,
      stopWorkflow,
    }),
    [
      editAndResubmitThroughRef,
      retryTurnThroughRef,
      compactAndRetryTurnThroughRef,
      warmRetryTranscriptThroughRef,
      continueTurnThroughRef,
      forkToNewTabThroughRef,
      warmForkToNewTabThroughRef,
      openSideChatThroughRef,
      warmSideChatThroughRef,
      signInThroughRef,
      chooseModelThroughRef,
      stopWorkflow,
    ],
  );
  const transcriptFolder = chatThread?.folder ?? session.cwd;
  const transcriptAgentName =
    session.agentName ?? chatThread?.agentName ?? signInAgentId ?? "Agent";
  const transcriptHasChatThread = !!chatThread;
  const transcriptDesignRole = session.agentRole === "design";
  const transcriptShared = useMemo<TranscriptTurnShared>(
    () => ({
      chatId,
      folder: transcriptFolder,
      agentDisplayName: transcriptAgentName,
      signInAgentId,
      surfaceActive,
      deferContent: true,
      provisionalTranscript,
      scrollRoot: scrollEl,
      readOnly,
      transcriptReadOnly,
      interactive,
      hasChatThread: transcriptHasChatThread,
      designRole: transcriptDesignRole,
      compactionAvailable: supportsCompactNow,
      setEditingMessageId,
      ctx: transcriptCtx,
      actions: transcriptActions,
    }),
    [
      chatId,
      transcriptFolder,
      transcriptAgentName,
      signInAgentId,
      surfaceActive,
      provisionalTranscript,
      scrollEl,
      readOnly,
      transcriptReadOnly,
      interactive,
      transcriptHasChatThread,
      transcriptDesignRole,
      supportsCompactNow,
      setEditingMessageId,
      transcriptCtx,
      transcriptActions,
    ],
  );
  const tailBackgroundStartedAt =
    session.backgroundActivity?.startedAt ?? session.backgroundTasksWaitingSince;
  const transcriptTail = useMemo<TranscriptTurnTail>(
    () => ({
      failure: session.failure,
      failureKind: signInThere ? "auth-required" : session.failure?.kind,
      sessionStreaming: session.status === "streaming" && !session.cloudPromptPending,
      lastStopReason: session.lastStopReason,
      activeTurnStartedAt: session.activeTurnStartedAt,
      backgroundContinuationActive,
      backgroundStartedAt: tailBackgroundStartedAt,
      workflow: activeWorkflow,
    }),
    [
      signInThere,
      session.failure,
      session.status,
      session.cloudPromptPending,
      session.lastStopReason,
      session.activeTurnStartedAt,
      backgroundContinuationActive,
      tailBackgroundStartedAt,
      activeWorkflow,
    ],
  );

  // A reply sent at once, beside the composer's draft rather than with it.
  const sendChatReply = async (quote: string, reply: string): Promise<boolean> => {
    const blocker = replySendBlocker({
      sendInFlight: sendInFlightRef.current,
      provisioning: workspaceProvisioning,
      permission: sendPastPermission({ permissionPending: !!session.pendingPermission, planReview: !!planReview, status: session.status }),
    });
    if (blocker) {
      toast.info(blocker.title, { description: blocker.description });
      return false;
    }
    const message = replyMessage(quote, reply);
    // A refused send keeps the reply open with its text, so nothing is lost.
    return deliverReply((onCommitted) => handleSend(message.text, {
      keepDraft: true,
      onCommitted,
      ...(message.attachQuote ? { stagedAttachments: [textFileAttachment(chatAttachmentName("selection"), quote)] } : {}),
    }));
  };

  const childTabs = childTool && (
    <Tabs value={childActive ? "child" : "parent"} onValueChange={(tab) => {
      setChildTab((current) => current && { ...current, selected: tab === "child" });
    }}>
      <TabsList variant="chrome" aria-label="Conversation tabs">
        <TabsTrigger variant="chrome" value="parent" id={`${childTabId}-parent-tab`} aria-controls={`${childTabId}-parent`}>Conversation</TabsTrigger>
        <TabsTrigger variant="chrome" value="child" id={`${childTabId}-child-tab`} aria-controls={`${childTabId}-child`} ref={childTabTriggerRef}>
          <span className="max-w-60 truncate">{childTool.title || "Agent"}</span>
        </TabsTrigger>
      </TabsList>
    </Tabs>
  );

  return (
    <div
      // Runtime-generated markdown and scrollbars require this style scope.
      // Own it here so saved history matches chats mounted through ChatDeck.
      data-zeros-root=""
      data-composer-pane=""
      className="zeros-agent-surface text-fg1 [container-type:inline-size] flex h-full min-h-0 flex-col bg-transparent text-sm [container-name:agent-chat]"
    >
      {childTabs}
      {/* The Conversation pane passes headerActions (even an empty fragment) and
          hides this header; the legacy agent-mode surface keeps it. */}
      {headerActions === undefined && (
        <header className="border-border1 flex h-11 shrink-0 items-center gap-2 border-b px-3">
          <Tooltip label="Back to agents">
            <IconButton
              size="standard"
              type="button"
              onClick={onBack}
              label="Back to agents"
            >
              <ArrowLeft className="size-3.5" />
            </IconButton>
          </Tooltip>
          <Bot className="text-fg2 size-4 shrink-0" />
          <div className="flex min-w-0 flex-1 items-baseline gap-2">
            <div className="text-fg1 truncate text-sm font-medium tracking-tight">
              {chatThread?.title ??
                session.agentName ??
                session.agentId ??
                "Agent"}
            </div>
          </div>
          <ProjectContextChip
            agentId={session.agentId ?? chatThread?.agentId ?? null}
            cwd={chatFolder ?? null}
          />
        </header>
      )}

      {childTool && <section id={`${childTabId}-child`} role="tabpanel" aria-labelledby={`${childTabId}-child-tab`}
        className={childActive ? "flex min-h-0 flex-1 flex-col" : "hidden"}>
        {childActive && hostSurfaceActive && <>
          <div className="zeros-agent-scrollbar min-h-0 flex-1 overflow-y-auto">
            <div className="mx-auto w-full max-w-(--chat-column) px-7 py-6">
              <SubagentCard inTab message={childTool} ctx={{ ...transcriptCtx, attachmentImagesActive: true }} />
            </div>
          </div>
          {permissionCardActive && permissionRequest && !readOnly && (
            <div className="mx-auto w-full max-w-(--chat-column) px-7 pb-4">
              <PermissionCard request={permissionRequest} onRespond={respondToVisiblePermission}
                onRecordPolicy={recordPolicy} chatId={chatId} cwd={session.cwd ?? chatThread?.folder ?? null} />
            </div>
          )}
        </>}
      </section>}

      {/* --chat-column is the chat's single width: the --chat-lane text column
          (Settings → Appearance → Chat width) inside px-7 gutters, shared with the
          composer and the read-only history bar. It is a maximum, so narrower panes
          shrink without fixed gutters. */}
      {/* Keeps the top mask outside the scroller, pinned to the viewport top. */}
      <div
        id={childTool ? `${childTabId}-parent` : undefined}
        role={childTool ? "tabpanel" : undefined}
        aria-labelledby={childTool ? `${childTabId}-parent-tab` : undefined}
        className={childActive ? "hidden" : "relative flex min-h-0 flex-1 flex-col"}
        {...(childActive ? { inert: "" } : {})}
      >
        {/* `zeros-agent-body` and `zeros-agent-messages` are hooks for
            styles/global/scrollbars.css and the UI smoke drivers. */}
        <Conversation
          ref={setScrollContainer}
          data-agent-diff-collision-boundary=""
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
            {...transcriptBenchmarkMetadata}
            data-local-transcript-benchmark-active={transcriptBenchmarkEnabled && transcriptActive ? "true" : undefined}
          >
            {transcriptBenchmarkEnabled && (
              <LocalTranscriptPaintProbeMount
                enabled
                chatId={chatId}
                folder={transcriptFolder}
                active={transcriptActive}
                scrollRoot={scrollEl}
                transcriptState={session.transcriptState}
                transcriptPresentation={session.transcriptPresentation}
                windowVersion={transcriptWindowVersion ?? 0}
                acceptedRevision={transcriptAcceptedRevision}
              />
            )}
            {/* Older history auto-pages in via the nearTop effect above, with
              no visible affordance: scrolling back should show everything. */}
            {transcriptLoadingVisible && (
              <div className={TRANSCRIPT_STATUS_ROW_CLS}>
                <ZerosSpinner
                  size={14}
                  label="Loading conversation"
                  className="shrink-0"
                />
                <span aria-hidden="true">Loading conversation…</span>
              </div>
            )}
            {/* Waiting reads exactly like loading, so the hand-off never jumps. */}
            {transcriptHistoryStatus === "waiting" && (
              <div role="status" aria-label="Waiting for conversation" className={TRANSCRIPT_STATUS_ROW_CLS}>
                <span aria-hidden="true" className="inline-flex shrink-0">
                  <ZerosSpinner size={14} label="Waiting" />
                </span>
                Loading conversation…
              </div>
            )}
            {transcriptHistoryStatus === "unavailable" && (
              <div role="status" aria-label="Chat history unavailable" className={TRANSCRIPT_STATUS_ROW_CLS}>
                <span>{session.transcriptReadError ?? "Chat history isn’t available yet."}</span>
                <TranscriptRetryButton retryAt={surfaceActive ? session.transcriptRetryAt : undefined}
                  retry={() => { void session.hydrateChat({ retry: true }).catch(() => {}); }} />
              </div>
            )}
            {chatThread && transcriptHistoryStatus === "none" && session.messages.length === 0 && <RemoteChatOffline chat={chatThread} />}
            {/* Describes the workspace, not the session, so it is not gated on status
                and a respawn cannot make it blink. Hidden on error. */}
            {readOnly &&
              session.transcriptState === "resident" &&
              session.messages.length === 0 && (
                <p className={TRANSCRIPT_STATUS_ROW_CLS}>No chat history.</p>
              )}
            {/* A side chat opens on its branch banner, above Add chat
                transcripts; after the first send only the banner remains, as
                the transcript's first item, so it scrolls away with it. */}
            {sideChatSeed && <SideChatBranchBanner seed={sideChatSeed} active={surfaceActive} />}
            {!readOnly &&
              emptyStateReady &&
              session.messages.length === 0 &&
              !session.error && (
                <ChatProvenance
                  folder={chatThread?.folder}
                  hasTranscripts={hasTranscripts}
                >
                  {/* The transcript pills replace the workspace rows when a transcript is on
                      offer (provenanceBlockShape), and disappear after the first send. */}
                  <ChatTranscriptPills
                    summaries={transcriptSummaries}
                    attachedChatIds={attachedTranscriptChatIds}
                    pendingChatIds={pendingTranscriptIds}
                    onAttach={attachTranscript}
                    onAttachPlan={attachPlan}
                    onRemove={removeTranscript}
                    onCancel={cancelTranscriptAttach}
                    onOpenChat={openTranscriptChat}
                  />
                </ChatProvenance>
              )}
            {!sideChatSeed && hasParentContext(chatThread) && (
              <p className={TRANSCRIPT_STATUS_ROW_CLS} data-parent-context-banner="">
                <GitBranch className="size-3.5 shrink-0" strokeWidth={1.5} aria-hidden="true" />
                Includes context from parent
              </p>
            )}
            <StepDisclosuresContext.Provider value={steps}>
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
              const editing = !!turn.userPrompt && turn.userPrompt.id === editingMessageId;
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
                  editToolbarPills={editing ? editToolbarPills : undefined}
                  editAgentContext={
                    editing && chatThread
                      ? {
                          agentId: chatThread.agentId,
                          agentName: chatThread.agentName,
                          agentSupportsImage:
                            session.initialize?.agentCapabilities
                              ?.promptCapabilities?.image !== false,
                          modelId: chatThread.model,
                          availableCommands: session.availableCommands,
                          availableSubagents: session.availableSubagents,
                          cwd: session.cwd ?? chatThread.folder ?? null,
                          originUrl: composerOriginUrl,
                        }
                      : undefined
                  }
                  shared={transcriptShared}
                  tail={receipt.current ? transcriptTail : null}
                />
              );
            })}
            </StepDisclosuresContext.Provider>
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
            {preparationFailure && (
              cloudPreparationFailure ? <TurnFailureCard failure={cloudPreparationFailure} folder={session.cwd ?? chatThread?.folder ?? null}
                readOnly={!interactive || transcriptReadOnly} onReconnect={handleSignIn} onChooseModel={openModelPicker}
                onStartNewSession={startNewSession} onRetry={retryPreparation} /> : <AgentNotice
                data-agent-preparation-notice
                message={preparationFailure.advice ?? preparationFailure.message}
              />
            )}
            {/* -mt-5 cancels the column's gap-5 so the spacer adds exactly its height
                to scrollHeight, which the rail's reach math assumes. */}
            {checkpointSpacerPx > 0 && (
              <div
                aria-hidden="true"
                className="-mt-5 flex-none"
                style={{ height: checkpointSpacerPx }}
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
          active={interactive}
          ownsKeyboard={interactive && !!chatId && activeChatId === chatId}
          onAddSelection={(markdown, label) => stageChatText(stageTextAttachment, "selection", markdown, label)}
          onAddReply={(quote, reply) => stageChatText(stageTextAttachment, "reply", formatReply(quote, reply), reply)}
          onSendReply={sendChatReply}
        />
        {/* A sibling of the scroller so the rail stays pinned; z-2 paints above
            the top mask. */}
        <CheckpointRail
          active={surfaceActive}
          scrollEl={scrollEl}
          checkpoints={railCheckpoints}
          bottomSpacerPx={checkpointSpacerPx}
          onBottomSpacerChange={setCheckpointSpacerPx}
          recomputeRef={checkpointRecomputeRef}
          navigateRef={checkpointNavigateRef}
          onLoadCheckpoint={loadThroughCheckpoint}
          jumpRef={checkpointJumpRef}
        />
      </div>

      {/* relative so Jump to latest anchors to the composer's top edge, outside
          the scroll container; the padding keeps the composer clear of a
          docked summary island. */}
      <div className="relative shrink-0 pr-(--chat-aside-inset)">
        <JumpToLatestButton
          isAtBottom={isAtBottom}
          jumpToBottom={jumpToBottom}
        />
        {/* The same column as the transcript band above, so they stay in lock-step. */}
        {readOnly || composerReplacement != null ? composerReplacement : (
        <div ref={composerDockRef} className="relative mx-auto box-border flex w-full max-w-(--chat-column) min-w-0 shrink-0 flex-col gap-2 border-t-0 bg-transparent px-7 pt-0 pb-4">
          {/* pt-0 puts the column's top on its topmost card, so this one fade
              sits on the composer alone or on the highest docked card.
              Portaled pickers carry their own. */}
          <div aria-hidden="true" data-composer-dock-fade="" className={COMPOSER_DOCK_FADE} />
          {/* MCP toasts float above the dock, centred in the chat column
              (B17); clear of Jump to latest while it shows. */}
          <McpChatToasts
            chatId={chatId ?? null}
            active={surfaceActive && interactive && !transcriptReadOnly && !childActive}
            cloud={isCloudWorkspace(chatThread?.folder ?? session.cwd)}
            running={isStreaming}
            folder={chatThread?.folder ?? session.cwd ?? null}
            messages={session.messages}
            sessionQuery={mcpToastSessionQuery}
            openMcpConnection={openMcpConnection}
            openCustomize={openCustomizeForMcp}
            className={cn("absolute inset-x-7 bottom-full z-2", isAtBottom ? "mb-2" : "mb-12")}
          />
          {/* Docked cards and the composer stand 8px apart; queued messages
              are a card of their own rather than tucked under the composer. */}
          {/* Embedded-terminal command (Claude /mcp, /login, …): a banner →
            inline ephemeral PTY mounted directly above the composer. Only
            present while a terminal command is active; requires a cwd. */}
          {terminalCommand && terminalCwd && terminalAgentId && (
            <EmbeddedTerminalCommand
              // Key by command so switching to a different command (e.g. /mcp →
              // /login) remounts fresh — the old instance's unmount effect reaps
              // its ephemeral PTY rather than stranding it under a stale label.
              key={terminalCommand}
              command={terminalCommand}
              cwd={terminalCwd}
              agentId={terminalAgentId}
              onClose={() => setTerminalCommand(null)}
            />
          )}
          {goalsAvailable && <GoalCard
            goal={session.goal}
            editing={goalEditorOpen}
            onEditingChange={setGoalEditorOpen}
            onSave={saveGoal}
            onStatus={setGoalStatus}
            onDelete={deleteGoal}
          />}
          <BackgroundTasksCard
            key={chatId}
            tasks={session.backgroundTasks}
            waiting={waitingForBackgroundTasks}
            cloud={isCloudWorkspace(session.cwd)}
            active={surfaceActive}
            onStop={stopBackgroundTask}
            onOpen={openCommandOutput}
          />
          {/* Sends typed mid-turn dock here as a card above the permission or
              question card. ↑ from the composer walks the list. */}
          <QueuedMessagesCard
            messages={dockQueue}
            selectedId={queueSelectedId}
            editingId={editingQueuedId}
            collapsed={queueCollapsed}
            onToggleCollapsed={() => setQueueCollapsed((c) => !c)}
            onSelect={setQueueSelectedId}
            onEdit={startQueuedEdit}
            onSaveEdit={() => void saveQueuedEdit()}
            saveDisabled={!queuedEditHasContent}
            onDelete={deleteQueued}
            onSendNow={(id) => void sendNowQueued(id)}
            onCopy={copyQueued}
            copiedId={copiedQueuedId}
            onMove={session.reorderQueued && parkedTurnRows.length === 0 ? (id, beforeId) => session.reorderQueued?.(id, beforeId) : undefined}
            steeringSupported={steeringSupported}
            streaming={composerStreaming && (isCloudWorkspace(session.cwd) || session.status === "streaming" || pendingLocalTurnId !== null)}
            mayReplaceBackgroundProcess={!isCloudWorkspace(session.cwd) && session.status === "ready" &&
              (!!session.backgroundTasks?.length || queuedMessages.some(message => (message as LocalQueuedPrompt).localBackgroundRestart))}
            paused={session.queuePaused}
            pauseReason={session.queuePauseReason}
            waiting={isCloudWorkspace(session.cwd) && (session.cloudSendWait?.state === "waiting" || session.cloudPromptPending || queuedMessages.some(message => message.queuedDelivery === "sending"))}
            waitingForWorkspace={!readOnly && pendingAutoSend && workspaceProvisioning}
            notSent={parkedTurnNotSent || isCloudWorkspace(session.cwd) && session.cloudSendWait?.state === "failed"}
            statusMessage={parkedTurnNotSent ? parkedNotSentReason ?? "It didn’t send automatically."
              : isCloudWorkspace(session.cwd) ? session.cloudSendWait?.state === "failed"
              ? session.cloudSendWait.message
              : session.cloudSendWait?.phase === "starting-workspace" ? "Starting workspace…" : undefined : undefined}
            statusStartedAt={isCloudWorkspace(session.cwd) && session.cloudSendWait?.state === "waiting" && session.cloudSendWait.phase === "starting-workspace"
              ? session.cloudSendWait.startedAt : undefined}
            active={surfaceActive}
            agentName={steeringAgentName}
          />
          {/* The only permission gate: it docks above the still-usable composer.
              Claude's plan review is not a gate and uses PlanReviewCard. */}
          {!childActive && permissionCardActive && permissionRequest && (
            <PermissionCard
              request={permissionRequest}
              onRespond={respondToVisiblePermission}
              onRecordPolicy={recordPolicy}
              chatId={chatId}
              cwd={session.cwd ?? chatThread?.folder ?? null}
            />
          )}
          {/* A cloud agent's command for this Mac; main holds the decision. */}
          <LocalCommandChatApprovals chatId={chatId} active={surfaceActive} />
          {chatId && isCloudWorkspace(session.cwd) &&
            <HandoutApproval chatId={chatId} active={surfaceActive && !permissionCardActive && !questionCardActive} />}
          {/* Shared question card. Blocking asks resolve a parked turn;
            optional answers follow the ordinary prompt/steering path. */}
          {!childActive && questionCardActive && pendingQuestion && (
            <QuestionCard
              key={pendingQuestion.questionId}
              request={pendingQuestion.request}
              onRespond={(response) => session.respondToQuestion(response)}
            />
          )}
          {/* Plan review (Claude's ExitPlanMode): a standalone card above the
            still-live composer. Approve allows the gate + exits
            Plan mode; typing a follow-up below refines the plan (see
            handleSend's plan-review branch). */}
          {!childActive && interactive && !transcriptReadOnly && !composerStreaming && !nativePermissionCardActive && !asksForComputer && !pendingQuestion &&
            codexPlan && codexPlanKey && chatThread && agentFamily(chatThread.agentId) === "codex" && (
              <PlanReviewCard codex planText={codexPlan.text} withNote={!composerEmpty}
                onReject={() => dismissPlan(codexPlanKey)}
                onApprove={async () => {
                  if (planAction.current === codexPlanKey) return;
                  planAction.current = codexPlanKey;
                  try {
                    await implementCodexPlanHere({
                      exitPlanMode,
                      stillActive: () => useWorkspaceStore.getState().activeChatId === chatThread.id,
                      // With a note, the composer is the message and the
                      // instruction leads it on the wire.
                      send: () => composerEmpty
                        ? handleSend("Implement the approved plan.", { keepDraft: true, onCommitted: () => dismissPlan(codexPlanKey) })
                        : handleSend(undefined, { handoffContext: "Implement the approved plan.\n\n", onCommitted: () => dismissPlan(codexPlanKey) }),
                      failed: message => toast.error(message),
                    });
                  } finally { planAction.current = null; }
                }}
                onImplementInNewChat={() => {
                  if (planAction.current === codexPlanKey) return;
                  planAction.current = codexPlanKey;
                  if (handPlanToNewChat(codexPlan.text)) dismissPlan(codexPlanKey);
                  planAction.current = null;
                }} />
            )}
          {!childActive && (planReview || parkedPlanReview) && !nativePermissionCardActive && !asksForComputer && (
            <PlanReviewCard
              planText={claudeReviewPlan}
              withNote={!composerEmpty}
              onApprove={approvePlanWithNote}
              onReject={rejectPlan}
              onImplementInNewChat={claudeReviewPlan ? () => handPlanToNewChat(claudeReviewPlan) : undefined}
            />
          )}
          {/* Provider (not a DOM wrapper): tells popover-bearing pills inside
            the card (ModelPill) to close while the composer is concealed —
            their portaled content would otherwise strand at the viewport
            origin once this card goes display:none. */}
          {canvasComposerSlot ? <CanvasComposerPlaceholder onBringBack={() => {
            closeCanvasComposer();
            queueMicrotask(() => focusComposer());
          }} /> : null}
          {withCanvasComposerSlot(canvasComposerSlot, <ComposerConcealedContext.Provider value={composerConcealed || askCollapsed}>
            <div
              ref={composerCardRef}
              data-composer-ask={askCollapsed ? "pill" : "composer"}
              className={cn(
                "relative flex w-full min-w-0 flex-col border px-3.5 py-3",
                // bg1-raised + composer-border, shared with Create, user
                // messages and the cards docked above; focusing or typing
                // changes nothing.
                COMPOSER_SURFACE_CLS,
                COMPOSER_SURFACE_RADIUS,
                composerAskCardClasses(askCollapsed),
                dragActive && COMPOSER_DRAG_CLS,
                // Guarded modes (Claude Plan / Codex Ask / Cursor Ask): hide the
                // solid border; the SVG dotted frame below provides the visible
                // edge (spaced round dots, --border4). The pill keeps its edge.
                composerGuarded && !dragActive && !askCollapsed && "!border-transparent",
                // Hidden only while the chat isn't interactive; cards dock
                // above it instead. hidden (not unmount) so the typed draft +
                // attachments survive.
                composerConcealed && "hidden",
              )}
              {...(askCollapsed && dragHandlers
                ? { ...dragHandlers, onDrop: (event: React.DragEvent) => { dragHandlers.onDrop(event); activateAskPane(); } }
                : (dragHandlers ?? {}))}
            >
              {/* Guarded-mode dotted frame (spaced round dots) — overlays the
              card edge; anchors to this relative card. */}
              {composerGuarded && !dragActive && !askCollapsed && <PlanModeFrame />}
              <ComposerResizeEdge enabled={interactive && !composerConcealed && !askCollapsed} />
              {/* Slash / @ / # pickers anchor to THIS card (position: relative)
              so the popover matches the composer width,
              not the full-width wrapper above. */}
              {!askCollapsed && composerSuggestionPopup}
              {dragActive && !askCollapsed && <ComposerDropVeil />}
              <ComposerAskPill
                agent={askAgentName}
                collapsed={askCollapsed}
                onActivate={activateAskPane}
                buttonRef={askPillRef}
                labelRef={askLabelRef}
              />
              <div className={composerAskContentClasses(askCollapsed)} {...(askCollapsed ? { inert: "" } : {})}>
              <PromptInput
                onSubmit={(e) => {
                  e.preventDefault();
                  // Enter is handled by the editor keymap; this is the visible action.
                  if (composerSubmit.primary === "save") {
                    void saveQueuedEdit();
                    return;
                  }
                  void submitComposer(
                    composerSubmit.followUpBehaviorOverride
                      ? { followUpBehavior: composerSubmit.followUpBehaviorOverride }
                      : undefined,
                  );
                }}
              >
                <PromptInputBody className="items-stretch rounded-none border-0 bg-transparent p-0 shadow-none has-[[data-slot=input-group-control]:focus-visible]:ring-0">
                  {session.rejectedConfigOption && modelOption?.id === session.rejectedConfigOption && (
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <span role="status" className="text-red-text">Model change failed</span>
                      <Button type="button" variant="ghost" disabled={sessionOptionsDisabled}
                        onClick={() => void applySessionOption(modelOption.id, modelOption.currentValue)}>Keep current model</Button>
                    </div>
                  )}
                  {/* Queued-edit banner: the composer is temporarily holding a
                  QUEUED message (see startQueuedEdit). Cancel restores the
                  stashed draft; Enter / the tick below saves back onto the
                  queue entry. */}
                  {/* A 32px row whose text sits on the editor's 14px column. */}
                  {editingQueuedId && (
                    <div className="bg-bg1-raised-hover text-fg1 -mx-2 mb-1 flex min-h-8 items-center justify-between gap-2 rounded-lg pr-1 pl-2 text-xs leading-4.5">
                      <span>Editing queued message</span>
                      <Button
                        type="button"
                        variant="ghost"
                        size="compact"
                        onClick={() => exitQueuedEdit()}
                        className="shrink-0"
                      >
                        Cancel
                      </Button>
                    </div>
                  )}
                  {/* `/add-dir` context pills — extra directories Claude can access
                  beyond the cwd. INSIDE the card (bg-bg1 chips); renders
                  nothing when there are none. */}
                  {chatThread && (
                    <AddedDirectories
                      dirs={chatThread.additionalDirectories ?? []}
                      onRemove={removeDirectory}
                    />
                  )}
                  {composerEditorContent}
                  <ComposerDesignFramePill context={designFrameContext} cwd={chatThread?.folder ?? session.cwd} />
                  <PromptInputToolbar
                    data-permission-feedback-boundary=""
                    className="min-w-0 flex-nowrap gap-1.5 pt-1 pr-0 pb-1 pl-0"
                  >
                    {/* Primary action is 28px; other actions stay compact. */}
                    <PromptInputTools className="min-w-0 flex-nowrap gap-1">
                      {/* The locally stateful menu opens without re-rendering
                      AgentChat. Modal/file actions remain deferred past Radix
                      focus restoration inside the island. */}
                      <ComposerAttachmentMenu
                        concealed={composerConcealed || askCollapsed}
                        onAttachFiles={handleAttachFiles}
                        onAttachTranscript={openTranscriptPicker}
                        onLinkWorkspace={openWorkspacePicker}
                        onIntent={warmTranscriptPicker}
                      />
                      <input
                        ref={fileInputRef}
                        type="file"
                        accept={COMPOSER_FILE_ACCEPT}
                        multiple
                        style={{ display: "none" }}
                        onChange={(e) => void handleFileInput(e.target.files)}
                      />
                      {editToolbarPills}
                      {workspacePreviewAvailable(chatFolder ?? "") && (!isCloudWorkspace(chatFolder) || cloudPreviewsActive) && <BoundaryPortsPill
                        snapshot={session.boundaryPorts}
                        onOpenPort={openBoundaryPreview}
                        onIntent={warmBoundaryPreview}
                      />}
                    </PromptInputTools>
                    <div
                      data-composer-toolbar-actions=""
                      className="flex shrink-0 items-center gap-1"
                    >
                      {/* Always present: an empty ring before the first turn, and a disabled ring
                          for Cursor, whose SDK reports no context fill. */}
                      <ComposerTools
                        ownerId={chatId}
                        cloudWorkspace={isCloudWorkspace(chatThread?.folder)}
                        onManageMcp={manageMcpInCustomize}
                        agentId={session.agentId ?? chatThread?.agentId ?? null}
                        sessionId={session.executionId}
                        workspaceId={session.cwd ?? chatThread?.folder ?? null}
                        concealed={composerConcealed || askCollapsed || !surfaceActive}
                        onPrepare={prepareSessionTools}
                        preparing={
                          workspaceProvisioning || session.status === "warming"
                        }
                        preparationError={
                          session.status === "auth-required"
                            ? "Sign in to this agent in Settings, then refresh tools."
                            : session.status === "failed"
                              ? "The agent could not start. Refresh tools to retry."
                              : undefined
                        }
                      />
                      <ContextGauge
                        usage={session.usage}
                        planAgentId={
                          isCloudWorkspace(chatThread?.folder)
                            ? null
                            : (session.agentId ?? chatThread?.agentId ?? null)
                        }
                        onCompactNow={
                          supportsCompactNow ? handleCompactNow : undefined
                        }
                        compactDisabled={composerStreaming || session.status !== "ready" || !session.sessionId}
                      />
                      {/* Queued-edit save tick. Send doubles as Save while editing;
                    the tick stays for a consistent affordance, left of Stop so
                    Send keeps the right-most slot. */}
                      {editingQueuedId && (
                        <Button
                          type="button"
                          onClick={() => void saveQueuedEdit()}
                          disabled={!queuedEditHasContent}
                          aria-label="Save queued message"
                          aria-keyshortcuts="Enter"
                          className="disabled:bg-bg2-hover disabled:text-fg2 size-8 shrink-0 rounded-sm p-0 disabled:opacity-100"
                        >
                          <Check className="size-4" />
                        </Button>
                      )}
                      {composerSubmit.stop && (
                        <Tooltip label="Stop" shortcut={STOP_TURN_SHORTCUT}>
                          <IconButton
                            type="button"
                            size="compact"
                            label="Stop agent"
                            aria-keyshortcuts={STOP_TURN_ARIA_KEYSHORTCUTS}
                            onClick={() => void session.cancel()}
                          >
                            <Square className="size-3" />
                          </IconButton>
                        </Tooltip>
                      )}
                      <Tooltip label={composerSendLabel} shortcut={composerSendShortcut && "↵"}>
                        <PromptInputSubmit
                          aria-label={composerSendLabel}
                          aria-keyshortcuts={composerSendShortcut}
                          // submitted: parked on a cold read or a rebuild with the text still in the
                          // composer. Without the spinner the button looked dead and people kept
                          // pressing Enter.
                          status={isErrorState ? "error" : sendPreparing ? "submitted" : "ready"}
                          disabled={
                            sendPreparing || (composerSubmit.primary !== "save" && optionsBlockSend)
                              ? true
                              : composerSubmit.primary === "save"
                                ? !queuedEditHasContent
                                : composerSubmit.primary === "queue"
                                  ? composerEmpty
                                  : !canSend
                          }
                          className={COMPOSER_SEND_CLS}
                        />
                      </Tooltip>
                    </div>
                  </PromptInputToolbar>
                </PromptInputBody>
              </PromptInput>
              </div>
            </div>
          </ComposerConcealedContext.Provider>)}
          {/* Keeps the same height as EmptyComposer's toolbar so the chrome doesn't
              jump between them. */}
        </div>
        )}
      </div>
      {imagePreviewOverlay}

      {!readOnly && chatThread && (
        <WorkspaceDirectoryPicker
          open={workspacePickerOpen}
          onOpenChange={setWorkspacePickerOpen}
          linkedDirs={chatThread.additionalDirectories ?? []}
          cwd={chatThread.folder}
          onLink={linkDirectory}
          onUnlink={removeDirectory}
        />
      )}
      <TranscriptPickerDialog
        open={transcriptPickerOpen}
        onOpenChange={setTranscriptPickerOpen}
        summaries={transcriptSummaries}
        attachedChatIds={attachedTranscriptChatIds}
        onAttach={attachTranscript}
        onRemove={removeTranscript}
        onClose={() => setTranscriptPickerOpen(false)}
      />
    </div>
  );
}
