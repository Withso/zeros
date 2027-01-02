// ──────────────────────────────────────────────────────────
// sessions-context — actions context shared between provider + hooks
// ──────────────────────────────────────────────────────────
//
// Vite Fast Refresh requires that a `.tsx` file with a
// component export ONLY export components (and type-only exports).
// Mixing the `<AgentSessionsProvider>` component with the
// `useChatSession`/`useAgentSessions` hooks in the same file forced
// a full page reload on every edit instead of a hot-swap.
//
// The fix is to extract the Context object and the actions interface
// into this plain `.ts` module. Provider creates+populates the Context
// from here; hooks read from here. Both files now have a clean Fast
// Refresh boundary (provider = component-only, hooks = hooks-only).
// ──────────────────────────────────────────────────────────

import { createContext } from "react";
import type { CloudWorkspaceWakeIntent } from "../../state/cloud-workspace-wake";
import type {
  AgentConfigurationProvenance,
  ContentBlock,
  AgentGoal,
  AgentGoalStatus,
  AgentMemorySettings,
  AgentProviderQuota,
  InitializeResponse,
  QuestionResponse,
  RequestPermissionResponse,
} from "../../platform/bridge/agent-events";
import type { ListSessionsResponse } from "../../platform/bridge/agent-events";
import type { ProviderBinding } from "@zeros/protocol/identities";
import type { BridgeRegistryAgent } from "../../platform/bridge/messages";
import type { ResumedMessage } from "./limit-resume";
import type {
  AgentSessionState,
  StartSessionOptions,
} from "./use-agent-session";

/** Options accepted by `ensureSession`/`loadIntoChat`. Extends the
 *  base `StartSessionOptions` with chat-scoped fields the provider
 *  needs (cwd, force-restart). */
export interface StartForChatOptions extends StartSessionOptions {
  /** Absolute path the agent subprocess should use as cwd. */
  cwd?: string;
  /** Explicit immutable execution actor. Design surfaces must also provide the
   * exact document id; ordinary conversations omit this and stay native Code. */
  agentRole?: "code" | "design";
  designDocumentId?: string;
  /** Force the engine execution to rebuild even when one is already ready.
   *  A durable provider conversation is resumed unless replacement is
   *  explicitly requested below. Used when model/effort config drifted. */
  force?: boolean;
  /** `ensureSession` only: replace the durable provider conversation instead
   *  of resuming it. This is reserved for the cold fallback after a provider
   *  resume has already confirmed that the old conversation is unusable. */
  replaceProviderConversation?: boolean;
  /** `loadIntoChat` only: re-adopt a live engine execution but never mint one.
   *  A miss resolves `false` with the chat left `idle` (transcript intact,
   *  provider binding intact) — no boundary is admitted. Used by the lazy boot
   *  resume for surfaced-but-unfocused chats; see
   *  AgentLoadSessionMessage.adoptOnly. */
  adoptOnly?: boolean;
}

/** Full replacement payload for a still-queued send — the same pieces
 *  `sendPrompt` takes (minus chatId), built by the composer's edit flow so a
 *  queued-message edit goes through the exact send pipeline (mention
 *  expansion, attachment blocks, bubble segments). */
export interface QueuedEditPayload {
  /** Wire text (mentions expanded). */
  text: string;
  /** What the bubble shows (mention TOKENS, not their expansion).
   *  Defaults to `text`. */
  displayText?: string;
  /** Protocol content blocks appended after the text block (images /
   *  file references). */
  attachments?: ContentBlock[];
  bubbleAttachments?: import("./use-agent-session").AgentTextMessageAttachment[];
  segments?: import("./use-agent-session").MessageContentSegment[];
  /** Cloud-only, renderer-owned preparation; never serialized to the worker. */
  cloudQueue?: CloudQueuedPrompt;
}

export interface CloudQueuedPrompt {
  draft: CloudQueuedDraft;
  prepare(supportsImage: boolean): Promise<QueuedEditPayload>;
  /** Wait for any new file transfers, then journal only confirmed references. */
  prepareDurable?(): Promise<QueuedEditPayload>;
}
export type CloudQueuedDraft = import("./composer-editor").ComposerInitialContent & {
  prepareAdditional?: () => Promise<import("./composer-attachments").ComposerAttachment[]>;
};

/** "failed" already shows in the chat. "cancelled": the chat was closed or
 * stopped meanwhile, or its agent isn't Zeros' to restart. */
export type AgentRestartResult = "restarted" | "busy" | "failed" | "cancelled";

/** Bridge-connected actions. The context value contains ONLY these —
 *  no session data — so the value is stable and downstream consumers
 *  using `useContext(ActionsCtx)` don't re-render on every token. */
export interface SessionsActions {
  getSession(chatId: string): AgentSessionState | undefined;
  /** Cancellation/close epoch for explicit retry preparation before send. */
  getSendGeneration(chatId: string): number;
  /** Explicit send only: obtain fresh cloud admission before session work.
   * Local and gated-off callers need no preparation. Stop/close cancels it. */
  prepareForSend(chatId: string, wakeIntent?: CloudWorkspaceWakeIntent): Promise<void> | null;
  /** Fresh close-boundary work snapshot. Includes local sends still awaiting a
   * route, adopted provider turns, active background work, and queued prompts. */
  getCloseActivity(chatId: string): {
    running: boolean;
    queuedCount: number;
  };
  listAgents(force?: boolean): Promise<BridgeRegistryAgent[]>;
  initAgent(agentId: string): Promise<InitializeResponse>;
  /** Metadata only; the owning runtime caches discovery for the selected key. */
  refreshModelCatalog(chatId: string): void;
  ensureSession(
    chatId: string,
    agentId: string,
    options?: StartForChatOptions,
  ): Promise<void>;
  sendPrompt(
    chatId: string,
    text: string,
    displayText?: string,
    attachments?: ContentBlock[],
    /** Metadata stamped on the user-message bubble so the timeline shows the
     *  same chip row the user saw
     *  in the composer. Optional — callers without attachments
     *  omit it. */
    bubbleAttachments?: import("./use-agent-session").AgentTextMessageAttachment[],
    /** Ordered composer content (text + inline pills) for the sent bubble. */
    segments?: import("./use-agent-session").MessageContentSegment[],
    /** Set when Zeros auto-sends this prompt on the user's behalf (PR island
     *  buttons) — the action kind stamped on the user bubble so it renders
     *  with the "sent by Zeros" treatment (icon + blue bubble, copy-only). */
    autoAction?: string,
    /** The provider now owns a pending message/queue entry; not turn completion. */
    onAccepted?: (sequence?: string) => void,
    cloudQueue?: CloudQueuedPrompt,
    /** Retains lifecycle identity when a cloud action prepared before enqueueing. */
    wakeIntent?: CloudWorkspaceWakeIntent,
    /** Explicit composer intent; queued flushes retain Queue semantics. */
    followUpBehavior?: import("../settings/follow-up-behavior").FollowUpBehavior,
    /** Durable cloud journal committed and its bubble published; not HTTPS acceptance. */
    onCommitted?: () => void,
    admitEdit?: () => Promise<string>,
    localResumeId?: string,
  ): Promise<void>;
  cancel(chatId: string): Promise<void>;
  /** Observe the original cloud command before an explicit Retry. False means
   * its durable terminal receipt already permits a separate user attempt.
   * `resumeAs`: Zeros sends it by itself, only while it is still the chat's
   * last message, under an id every device would choose. */
  recoverCloudPrompt(chatId: string, turnId: string, retry?: boolean, resumeAs?: ResumedMessage): Promise<boolean>;
  /** Revoke only the active native Browser lease. If the official Browser
   * plugin is parked on an approval, dismiss that approval so Codex can
   * observe the stopped tool and continue the surrounding chat turn. */
  stopBrowserUse(chatId: string, browserSessionId: string): Promise<void>;
  /** Stop one background task while leaving the foreground turn and sibling
   * tasks alone. Fire-and-forget; the next provider snapshot removes it. */
  /** Resolves once the agent accepted Stop; the task leaves with its next snapshot. */
  stopBackgroundTask(chatId: string, taskId: string): Promise<void>;
  openBoundaryPort(
    chatId: string,
    portId: string,
  ): Promise<{ url: string; admissionUrl: string; expiresAt: number }>;
  respondToPermission(
    chatId: string,
    response: RequestPermissionResponse,
    onAccepted?: () => void,
    /** The request the answer was given to. Another one in its place stays open. */
    permissionId?: string,
  ): void;
  respondToQuestion(
    chatId: string,
    response: QuestionResponse,
    options?: { deliveryWatchdog?: boolean; questionId?: string },
  ): void;
  resolveCloudPlanReview(chatId: string, id: string, decision: "approve" | "reject"): void;
  setMode(chatId: string, modeId: string): Promise<void>;
  /** Change a live session's model without rebuilding it. Fire-and-forget:
   *  the chat's persisted model is already updated via the store; this just
   *  applies it to the running session (Claude SDK → query.setModel) so the
   *  change takes effect on the next turn instead of only on a rebuild. */
  setModel(chatId: string, model: string): void;
  /** Run a real context compaction on the live session through
   *  Codex `thread/compact/start`). Fire-and-forget: progress streams back
   *  as the agent's contextCompaction item (the two-state transcript row).
   *  Triggered by `/compact` in a Codex chat and the gauge's Compact now. */
  compactContext(chatId: string): void;
  /** Apply a live session's config change (effort / fast / ultracode /
   *  additionalDirectories / allow-deny / maxTurns) without rebuilding it.
   *  Fire-and-forget: the chat's persisted config is already updated via the
   *  store; this just applies the full composer env to the running session so
   *  the change takes effect on the next turn instead of only on a rebuild. */
  updateConfig(chatId: string): void;
  setConfigOption(chatId: string, configId: string, value: string | boolean): Promise<void>;
  setGoal(
    chatId: string,
    update: {
      objective?: string;
      status?: AgentGoalStatus;
      tokenBudget?: number | null;
    },
  ): Promise<AgentGoal>;
  clearGoal(chatId: string): Promise<void>;
  retrySafetyReview(chatId: string, retryId: string): Promise<void>;
  readMemorySettings(agentId: string): Promise<AgentMemorySettings>;
  updateMemorySettings(
    agentId: string,
    settings: Partial<
      Pick<
        AgentMemorySettings,
        "localMemoriesEnabled" | "toolAssistedGenerationEnabled"
      >
    >,
  ): Promise<AgentMemorySettings>;
  resetMemory(agentId: string): Promise<void>;
  readConfigurationProvenance(
    agentId: string,
    cwd?: string,
  ): Promise<AgentConfigurationProvenance>;
  readProviderQuota(agentId: string): Promise<AgentProviderQuota | null>;
  /** Drop a still-pending queued send (by its placeholder message id) and
   *  remove its greyed bubble, before it flushes. False: it is on its way and stays. */
  removeQueued(chatId: string, messageId: string): boolean;
  /** Move a waiting follow-up before `beforeId` (null = last). The new order
   *  is the send order, so Local saves and the cloud hand-off keep it. A row
   *  that is already being delivered never moves. */
  reorderQueued(chatId: string, messageId: string, beforeId: string | null): boolean;
  takeBackQueued(chatId: string, messageId: string, edit: boolean): void;
  getQueuedDraft(chatId: string, messageId: string): CloudQueuedDraft | undefined;
  /** Replace a still-pending queued send's payload in place (before it
   *  flushes). Updates both the queued bubble and the prompt that will be
   *  sent. The payload is built by the composer's normal send pipeline
   *  (wire text with mentions expanded + display text + attachments), so
   *  editing mention-bearing sends is safe. False: it is on its way, gone,
   *  or not read back yet. */
  editQueued(
    chatId: string,
    messageId: string,
    payload: QueuedEditPayload,
  ): boolean;
  /** "Send now" for a queued message. While a turn is RUNNING and the agent
   *  supports steering, injects it into the running turn (AGENT_STEER) and
   *  promotes its bubble into the transcript; while idle (queue parked),
   *  flushes it out of FIFO order as a normal send. Resolves false when the
   *  steer was refused/failed — the message then STAYS queued. `sendNow`
   *  false joins the turn without moving a command that Claude waits for. */
  steerQueued(chatId: string, messageId: string, explicit?: boolean, prepareAttachments?: (payload: import("./refresh-prompt-attachments").PromptAttachments) => Promise<import("./refresh-prompt-attachments").PromptAttachments>, sendNow?: boolean): Promise<boolean>;
  /** The user has a queued message open for editing on screen: a turn that
   *  fails meanwhile leaves the queue in place. The message itself waits for
   *  as long as its edit is kept (queued-edits.ts), on screen or not. */
  holdQueue(chatId: string): void;
  /** Undo `holdQueue` and drain the next queued send if the chat
   *  is idle+ready. Idempotent. */
  releaseQueue(chatId: string): void;
  reset(chatId: string): void;
  listSessionsFor(
    agentId: string,
    opts?: { cwd?: string; cursor?: string | null },
  ): Promise<ListSessionsResponse>;
  loadIntoChat(
    chatId: string,
    agentId: string,
    providerBinding: ProviderBinding | null,
    options?: StartForChatOptions,
  ): Promise<boolean>;
  /** Restart one idle native provider execution and resume the same durable
   * thread. Codex Browser registration and Claude's Chrome CLI flags are
   * boot-scoped, so a settings transition needs this narrow refresh to become
   * effective without replacing the conversation. Returns false while work is
   * active so the caller can retry after the slot settles. */
  /** Null when there is no bridge to refresh through. */
  refreshProviderCapabilities(chatId: string): Promise<boolean | null>;
  /** End this chat's Local agent process and resume the same conversation in a
   * new one. Messages queued before or sent meanwhile go out afterwards. Work
   * that is running makes it "busy" and ends nothing, unless `stop` is set. */
  restartAgent(chatId: string, options?: { stop?: boolean }): Promise<AgentRestartResult>;
  /** Load an explicitly cold transcript from disk. Idempotent and shared per
   *  exact chat; resident slots only receive a background reconcile, while a
   *  retained cold slot publishes `loading` until its authoritative window is
   *  ready. */
  hydrateChat(chatId: string, options?: { retry?: boolean }): Promise<void>;
  /** Publish the exact bounded chat-view deck after React commits it. Slots
   *  outside this set may release only their heavyweight transcript payload;
   *  live session routing and control state remain resident. */
  setRetainedChatIds(chatIds: readonly string[]): void;
  /** Stop this chat's current work, discard queued follow-ups, and tear down
   * its execution (subprocess / server child / hook token / session dir).
   * Conversation history and the provider binding remain durable, so restoring
   * an archived chat can resume into a fresh execution. Safe before a route has
   * been published: the conversation id invalidates an in-flight bind. */
  // agent-switch retires only an untouched cloud view. It must never Stop a
  // turn, and preserves the confirmed empty transcript during rebinding.
  closeSession(chatId: string, options?: { reason: "agent-switch" | "idle-tab" }): void | Promise<boolean>;
  disposeAll(): void;
}

/** Public alias for the context type — kept under its old name so
 *  `useAgentSessions(): SessionsCtx` consumers don't need to update. */
export type SessionsCtx = SessionsActions;

/** Internal React context. The provider sets the value; hooks
 *  consume it. Null when used outside the provider — hooks throw. */
export const ActionsCtx = createContext<SessionsActions | null>(null);
