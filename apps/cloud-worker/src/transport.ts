import type { BotReply, BotSource } from "./bot-parent";
import type { NotifyUserWorkerRequest } from "@zeros/protocol/notify-user";
import type { NotifyUserDelivery } from "./notify-user/service";
import type { CloudV2CheckoutFailure, CloudEnvironmentReport, CloudRecoveryReply, CloudRecoveryRequest, CloudRuntimeUpdateReply, CloudRuntimeUpdateRequest, CloudV2SetupStatus, CloudV2WorkerFrame, CloudV2WorkerTiming, CloudV2TurnFailure } from "@zeros/protocol/cloud-v2-relay";
import type { CommandTarget, LocalCommandInput, LocalCommandResult } from "@zeros/protocol/local-commands";
import type { LocalCommandCall } from "./local-commands/client";
import type { AgentHandoverCall } from "./handovers";
import type { McpAuthorizationRequest } from "./mcp/gateway";
import type { ReportGithubCheckout } from "./workspace/github-checkout";
import type { EnvironmentReloadReply } from "@zeros/protocol/cloud-v2-relay";

export type PromptOperation = "pull" | "ack" | "begin" | "outcome" | "stop-ack" | "stop";
export type PromptRequest = (operation: PromptOperation, body: unknown, signal?: AbortSignal, reuseContextId?: string) => Promise<unknown>;

export interface TransportHandlers {
  open(): void | Promise<void>;
  frame(raw: unknown): Promise<void>;
  close(): void;
  /** push-signals-v1: the control plane says a runtime update may be ready. */
  runtimeUpdate?(): void;
  /** github-token-hold-v2: an activity reply or a pushed configuration names this login revision, before any
   * configuration for it is read or applied. */
  loginRevision?(revision: string): void;
}

/** No offline queue: native work stays in the session store, and a fresh
 * connection backfills history. Replaying opaque prompt frames is unsafe. */
export interface Transport {
  start(handlers: TransportHandlers): void;
  send(frame: CloudV2WorkerFrame, options?: { timeoutMs: number }): Promise<boolean>;
  dispose(): Promise<void>;
  /** push-signals-v1 accepted: the activity pulse and busy repeat move to every 5 min. */
  setPushSignals?(on: boolean): void;
  /** turn-events-v1 (with historyBatch): prompt outcomes and context retirements ride in history batches. */
  setTurnEvents?(on: boolean): void;
  /** live-waiting-v1 (config.liveWaiting): activity reports may carry the waiting set. */
  setLiveWaiting?(on: boolean): void;
  reportPlanUsage?(reading: import("@zeros/protocol/cloud-v2-relay").CloudPlanObservation): void;
  /** history-gzip-v1 (config.historyGzip, with historyBatch): history batches may go gzipped. */
  setHistoryGzip?(on: boolean): void;
  /** The chats whose running turn waits for a person, whole. Reported once per change; `report: false` lets the idle
   * frame that follows carry it. */
  setWaiting?(chats: readonly string[], report?: boolean): void;
  /** Durable explicit work has its own typed/idempotent HTTPS channel. */
  promptRequest?: PromptRequest;
  /** Server time, compared only with the server's receipt, never a VM or app clock. */
  readonly firstWordsUntil?: number;
  reportProgramActivity?(): void;
  reportAgentProgress?(deliveryId: string): void;
  reportFirstWords?(deliveryId: string): void;
  botSource?(body: BotSource, signal: AbortSignal): Promise<unknown>;
  botReply?(body: BotReply, signal: AbortSignal): Promise<void>;
  mcpAuthorization?: McpAuthorizationRequest;
  /** mcp-always-allow-v1: sets one tool of one of a turn's servers to Allow, as that turn's person (`contextId`). */
  mcpAlwaysAllow?(request: { contextId: string; serverId: string; tool: string; readOnly: boolean }, signal?: AbortSignal): Promise<void>;
  /** local-commands-v1: one RunLocalCommand through the control plane to the
   * requester's Mac. The control plane chooses the Mac; the worker only names the chat. */
  localCommand?(request: { chatId: string; executionId: string; input: LocalCommandInput; contextId?: string }, signal: AbortSignal): Promise<{ result: LocalCommandResult; acknowledge(): Promise<void> }>;
  /** device-commands-v1: the chat's command targets (the control plane lists them for the chat's latest sender). */
  localCommandTargets?(request: { chatId: string; contextId?: string }, signal: AbortSignal): Promise<readonly CommandTarget[]>;
  /** workspace-commands-v1: one call of the worker that runs a command approved for this workspace. */
  workspaceCommand?: LocalCommandCall;
  /** agent-handovers-v1: one call for work that a chat's agent hands to the person's computer. */
  agentHandover?: AgentHandoverCall;
  /** Before dispatching a legacy relay prompt or steer: a narrow secondary fence; never restores authority. */
  retireLocalCommandSender?(request: { chatId: string; executionId: string }): Promise<void>;
  /** Pending local commands fence runtime replacement until they settle. */
  readonly localCommandsPending?: number;
  reportGithubCheckout?: ReportGithubCheckout;
  /** The agent's `gh pr create` made a PR in this repository (one after the first, by name): the control plane runs its
   * own lookup. `retry`: not taken yet (429, 5xx, network); `refused`: any other answer, an older control plane's 404 too. */
  reportGithubPullRequest?(value: { repository?: string; contextId?: string }): Promise<"delivered" | "retry" | "refused">;
  reportCheckoutFailure?: (cause?: CloudV2CheckoutFailure) => Promise<void>;
  reportEnvironment?: (report: CloudEnvironmentReport, signal?: AbortSignal) => Promise<void>;
  environmentUpdates?: (known: readonly string[], waitMs: number, signal: AbortSignal) => Promise<EnvironmentReloadReply["updates"]>;
  /** workspace-repositories-v1: a repository after the first reports its own seeding; it never stops the workspace. */
  reportRepositoryEnvironment?: (repository: string, report: CloudEnvironmentReport, signal?: AbortSignal) => Promise<void>;
  /** notify-user-v1: POST notifications (202); 409 already_notified and 429 are answers, not failures. */
  driveTicket?: import('./drive').RequestTicket;
  notifyUser?(request: NotifyUserWorkerRequest, signal?: AbortSignal): Promise<NotifyUserDelivery>;
  /** setup-status-v1: POST setup, 204. Best effort; the next hello reports again. */
  reportSetup?: (status: CloudV2SetupStatus) => Promise<void>;
  /** workspace-repositories-v1: a repository after the first reports its own setup. Best effort, like reportSetup. */
  reportRepositorySetup?: (repository: string, status: CloudV2SetupStatus) => Promise<void>;
  /** history-digest-v1: each chat's stored digest (one read on reconnect). */
  historyDigests?: () => Promise<unknown>;
  /** history-batch-v1: several history frames in one request (accepted only when the configuration offers historyBatch). */
  sendHistoryBatch?: (frames: Array<Extract<CloudV2WorkerFrame, { t: "history" }>>) => Promise<boolean>;
  /** Set when the control plane no longer serves history/batch; the mirror then sends single frames. */
  readonly historyBatchRefused?: boolean;
  runtimeUpdate?: (request: CloudRuntimeUpdateRequest, signal?: AbortSignal) => Promise<CloudRuntimeUpdateReply>;
  /** recovery-quiesce-v1 (outbound): seal or confirm a recovery binding. */
  recovery?: (request: CloudRecoveryRequest, signal?: AbortSignal) => Promise<CloudRecoveryReply>;
  readyRuntime?: () => Promise<void>;
  /** Team sharing slice B (acting-user-v1): POST /v2/cloud/worker/<path> for leases, renew and retirement.
   * A refusal throws with `status` and the closed `contextCode` from its body. */
  contextRequest?(path: string, body: unknown): Promise<unknown>;
  /** sync-context-v1: the worker's execution contexts for the direct sync socket's handle. */
  setDesignHandler?(handler: import("./design").DesignHandler): void;
  setDesignEngine?(engine: import("./inbound-bridge").DesignEngineHost): void;
  setSyncContexts?(contexts: import("./inbound-bridge").SyncContexts): void;
  /** sync-repositories-v1: the repositories a sync grant may name, after each accepted configuration. */
  setSyncLayout?(layout: import("./inbound-bridge").SyncLayout): void;
  /** Best-effort diagnostics, independent of strict authority/history frames. */
  reportTiming?: (record: CloudV2WorkerTiming) => void;
  /** Best effort: one closed record for each failed turn. */
  reportTurnFailure?: (failure: CloudV2TurnFailure) => void;
}
