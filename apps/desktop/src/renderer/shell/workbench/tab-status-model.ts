import {
  Bot,
  File,
  FileDiff,
  GitPullRequestArrow,
  Globe,
  MessageSquare,
  PenTool,
  Smartphone,
  Terminal,
} from "lucide-react";
import { TerminalLimitError } from "../../../../shared/remote-terminal-contract";
import { redactLogSecrets } from "@zeros/protocol/scrub";
import { isCloudWorkspace } from "../../platform/bridge/cloud-workspace-key";
import { isRemoteUnsupported, REMOTE_UNSUPPORTED_MESSAGE } from "../../platform/bridge/remote-unavailable";
import {
  CLOUD_RUNTIME_ACCESS_ERRORS,
  CloudRuntimeAccessError,
} from "../../platform/bridge/cloud-runtime-access-error";
import type { WorkbenchTab, WorkbenchTabType } from "./tab-model";
import { isLoopbackUrl, normalizeBrowserUrl } from "./tabs/localhost-url";
import {
  describeConnectionRejection,
  type ConnectionRejection,
  type ConnectionStatus,
} from "../../platform/bridge/ws-client";

type EmptyStateKind = "pending" | "retryable" | "unavailable";

/** Exhaustive: a new tab type must choose its copy and quiet empty state. */
export const WORKBENCH_STATUS_ADAPTERS = {
  files: {
    noun: "files",
    subject: "Files",
    empty: {
      pending: "Files appear when the workspace is ready.",
      retryable: "Retry to load files.",
      unavailable: "Files aren't available.",
    },
    icon: File,
  },
  changes: {
    noun: "changes",
    subject: "Changes",
    empty: {
      pending: "Changes appear when the workspace is ready.",
      retryable: "Choose another comparison or retry.",
      unavailable: "Changes aren't available.",
    },
    icon: FileDiff,
  },
  review: {
    noun: "the review",
    subject: "The review",
    empty: {
      pending: "The review appears when the workspace is ready.",
      retryable: "Retry to load the review.",
      unavailable: "The review isn't available.",
    },
    icon: GitPullRequestArrow,
  },
  agents: {
    noun: "the sessions",
    subject: "The sessions",
    empty: {
      pending: "Sessions appear when the workspace is ready.",
      retryable: "Retry to load the sessions.",
      unavailable: "Sessions aren't available.",
    },
    icon: Bot,
  },
  design: {
    noun: "Design",
    subject: "Design",
    empty: {
      pending: "Design appears when the workspace is ready.",
      retryable: "Retry to load Design.",
      unavailable: "Design isn't available.",
    },
    icon: PenTool,
  },
  browser: {
    noun: "the preview",
    subject: "The preview",
    empty: {
      pending: "The preview appears when the workspace is ready.",
      retryable: "Retry to load the preview.",
      unavailable: "The preview isn't available.",
    },
    icon: Globe,
  },
  terminal: {
    noun: "the terminal",
    subject: "The terminal",
    empty: {
      pending: "The terminal opens when the workspace is ready.",
      retryable: "Retry to reconnect the terminal.",
      unavailable: "The terminal isn't available.",
    },
    icon: Terminal,
  },
  simulator: {
    noun: "the simulator",
    subject: "The simulator",
    empty: {
      pending: "The simulator opens when the workspace is ready.",
      retryable: "Retry to load the simulator.",
      unavailable: "The simulator isn't available.",
    },
    icon: Smartphone,
  },
  chat: {
    noun: "the side chat",
    subject: "The side chat",
    empty: {
      pending: "The side chat opens when the workspace is ready.",
      retryable: "Retry to load the side chat.",
      unavailable: "The side chat isn't available.",
    },
    icon: MessageSquare,
  },
} satisfies Record<
  WorkbenchTabType,
  {
    noun: string;
    subject: string;
    empty: Record<EmptyStateKind, string>;
    icon: typeof File;
  }
>;

/** A banner action that leads to where a named condition is fixed. */
export interface WorkbenchCommand {
  label: string;
  run: () => void;
}

export interface WorkbenchStatus {
  tone: "error" | "pending" | "neutral";
  message: string;
  diagnostic?: string;
  action?: "Retry";
  /** Replaces Retry when retrying cannot fix the condition, or follows it when retrying still may. */
  command?: WorkbenchCommand;
  /** The empty pane's line when the condition names its own next step. */
  empty?: string;
  connectionPhase?: "connecting" | "reconnecting";
}

export interface WorkspaceAvailability {
  cloud: boolean;
  /** Another computer: its row says Offline and the app connects again by itself. No banner says more, and no Retry,
   * which would reconnect this Mac's own engine. */
  remote?: boolean;
  state?: string;
  connection: ConnectionStatus;
  since: number;
  previouslyConnected?: boolean;
  rejected?: boolean;
  rejection?: ConnectionRejection;
  stopError?: { code: string; message: string } | null;
  canWake?: boolean;
  /** Cloud, ready copies: created while its organization's Cloud Computer is being prepared. */
  preparingComputer?: boolean;
  /** Cloud only: chats come from stored history and messages go over HTTPS (the prompt outbox), so neither needs the
   * live connection. Absent for workers without the prompt outbox. */
  messagesWithoutLive?: boolean;
  /** A definitive connect refusal (access, not an outage): always an error, never "connecting". */
  refused?: boolean;
  /** Cloud: the server named live_connection_unavailable after its route repair and rebuild were exhausted or
   * unsafe, so connecting has ended (chats and messages still work). */
  liveConnectionUnavailable?: boolean;
}

// Cloud gaps affect shared availability at 10s; both placements reach failure
// at 45s. Cloud frames use this only for quiet empty states. Local engine
// startup/reconnection stays quiet until its error banner becomes actionable.
export const WORKBENCH_RECONNECT_GRACE_MS = 10_000;
export const WORKBENCH_RECONNECT_ERROR_MS = 45_000;
export const WORKBENCH_SILENT_RETRY_MS = 1_500;
export const WORKBENCH_RETRY_LIMIT_MS = 30_000;

/** Cloud: the one empty state while the workspace is not ready (setting up, starting, stopped, connection down or
 * archived): the tab's icon and one line. A tab's own read failure keeps describeWorkbenchEmptyState. */
const CLOUD_NOT_READY: Partial<Record<WorkbenchTabType, string>> = {
  terminal: "Terminal appears when the workspace is ready.",
  review: "Review comments appear when the workspace is ready.",
};
export function describeCloudNotReady(type: WorkbenchTabType, singleFile = false): string {
  if (type === "files" && singleFile) return "This file appears when the workspace is ready.";
  return CLOUD_NOT_READY[type] ?? WORKBENCH_STATUS_ADAPTERS[type].empty.pending;
}

export function describeWorkbenchEmptyState(
  type: WorkbenchTabType,
  status: WorkbenchStatus | null,
  singleFile = false,
): string {
  if (status?.empty) return status.empty;
  const kind: EmptyStateKind =
    status?.tone === "pending"
      ? "pending"
      : !status || status.action === "Retry"
        ? "retryable"
        : "unavailable";
  if (type === "files" && singleFile) {
    return {
      pending: "This file appears when the workspace is ready.",
      retryable: "Retry to load this file.",
      unavailable: "This file isn't available.",
    }[kind];
  }
  if (
    type === "terminal" &&
    kind === "pending" &&
    status?.connectionPhase === "reconnecting"
  )
    return "Terminal reconnects automatically.";
  return WORKBENCH_STATUS_ADAPTERS[type].empty[kind];
}

export function describeWorkspaceAvailability(
  input: WorkspaceAvailability,
  now: number,
): WorkbenchStatus | null {
  if (input.remote) return null;
  const workspace = input.cloud ? "cloud workspace" : "Zeros engine";
  switch (input.state) {
    case "creating":
    case "provisioning":
    case "setting_up":
      return {
        tone: "pending",
        message: input.cloud && input.preparingComputer
          ? "Preparing the Cloud Computer… This workspace starts as soon as it is ready."
          : `This ${workspace} is still setting up.`,
      };
    case "starting":
    case "waking":
    case "restoring":
      return { tone: "pending", message: `Starting the ${workspace}…` };
    case "stopped":
    case "sleeping":
      if (input.cloud && input.stopError) return { tone: "error", message: workbenchFailureDiagnostic(input.stopError.message) };
      if (input.cloud) return { tone: "pending", message: input.canWake === false
        ? "This cloud workspace is sleeping." : "Sleeping — resumes when you continue" };
      return { tone: "pending", message: `This ${workspace} is stopped.` };
    case "stopping":
      return { tone: "pending", message: `Stopping the ${workspace}…` };
    case "archived":
      return { tone: "neutral", message: `This ${workspace} is archived.` };
    case "failed":
    case "error":
      return {
        tone: "error",
        message: `Can't reach the ${workspace}.`,
        action: "Retry",
      };
  }
  if (input.rejection) {
    const copy = describeConnectionRejection(input.rejection);
    return {
      tone: "error",
      message: copy.headline,
      diagnostic: workbenchFailureDiagnostic(copy.description),
      action: "Retry",
    };
  }
  const elapsed = now - input.since;
  // Messages and stored chats do not depend on the live connection, so a running workspace whose connection keeps
  // failing (and is being retried or rebuilt) stays connecting; only a definitive refusal is an error.
  const running = ["ready", "busy"].includes(input.state ?? "");
  const named = input.cloud && running && !!input.liveConnectionUnavailable && input.connection !== "connected";
  const keepsConnecting = input.cloud && !!input.messagesWithoutLive && !input.refused && running && !named;
  if (named || !keepsConnecting && (
    input.rejected ||
    (input.connection !== "connected" &&
      elapsed >= WORKBENCH_RECONNECT_ERROR_MS)
  ))
    return {
      tone: "error",
      message: `Can't reach the ${input.cloud ? "workspace" : "Zeros engine"}.`,
      action: "Retry",
    };
  if (input.connection === "connected") return null;
  // Local transport startup is on-device housekeeping, not a workspace
  // loading state. Keep its content in place without a connection banner.
  if (!input.cloud) return null;
  if (elapsed < WORKBENCH_RECONNECT_GRACE_MS) return null;
  return {
    tone: "pending",
    message: !input.previouslyConnected
      ? "Connecting…"
      : "Reconnecting to the workspace…",
    connectionPhase: input.previouslyConnected ? "reconnecting" : "connecting",
  };
}

/** Compact runtime status and workbench fallbacks share one availability
 * decision and calm clock, without another connection timer. */
export function describeWorkspaceRuntimeStatus(input: WorkspaceAvailability, now: number): string {
  const status = describeWorkspaceAvailability(input, now);
  if (status?.tone === "error") return "Needs attention";
  if (["stopped", "sleeping"].includes(input.state ?? "")) return "Sleeping";
  if (input.state === "stopping") return "Stopping";
  if (input.cloud && status?.connectionPhase)
    return status.connectionPhase === "reconnecting" ? "Reconnecting…" : "Connecting…";
  if (status?.tone === "pending") return "Starting";
  if (input.state === "archived") return "Archived";
  // Running means agents can run. The server reports a VM running at the
  // worker's hello; its engine connection is ready only after worker setup.
  if (input.cloud && input.connection !== "connected" && !input.previouslyConnected) return "Starting";
  return "Running";
}

export function workbenchFailureDiagnostic(error: unknown): string {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "Workspace read failed";
  return Array.from(
    redactLogSecrets(raw).replace(
      /\bBearer\s+[^\s"'<>]+/gi,
      "Bearer [redacted]",
    ),
  )
    .map((character) =>
      character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127
        ? " "
        : character,
    )
    .join("")
    .replace(/\s+at\s+.*/s, "")
    .slice(0, 1024);
}

/** A read failure whose owner can name the condition the user has to fix, such
 * as a refused GitHub connection. Its message is the banner copy; the cause
 * stays diagnostic. */
export class WorkbenchConditionError extends Error {
  readonly command?: WorkbenchCommand;
  /** Keep Retry beside the command. */
  readonly retry?: boolean;
  readonly empty?: string;
  constructor(
    message: string,
    options?: { cause?: unknown; command?: WorkbenchCommand; retry?: boolean; empty?: string },
  ) {
    super(message, options);
    this.name = "WorkbenchConditionError";
    if (options?.command) this.command = options.command;
    if (options?.retry) this.retry = true;
    if (options?.empty) this.empty = options.empty;
  }
}

/** Raw transport text is diagnostic only; visible copy belongs to the tab. */
export function describeWorkbenchFailure(
  type: WorkbenchTabType,
  error: unknown,
  singleFile = false,
): WorkbenchStatus {
  if (type === "terminal" && error instanceof TerminalLimitError)
    return { tone: "error", message: error.message, diagnostic: workbenchFailureDiagnostic(error), action: "Retry" };
  if (error instanceof WorkbenchConditionError)
    return {
      tone: "error",
      message: error.message,
      diagnostic: workbenchFailureDiagnostic(error.cause ?? error),
      ...(error.command ? { command: error.command } : {}),
      ...(!error.command || error.retry ? { action: "Retry" as const } : {}),
      ...(error.empty ? { empty: error.empty } : {}),
    };
  const diagnostic = workbenchFailureDiagnostic(error);
  const state =
    /(?:cloud workspace|Zeros engine) (?:is )?(creating|setting_up|starting|waking|stopping|stopped|sleeping|archived)\b/i
      .exec(diagnostic)?.[1]
      ?.toLowerCase();
  if (state) {
    const status = describeWorkspaceAvailability(
      {
        cloud: /cloud/i.test(diagnostic),
        state,
        connection: "disconnected",
        since: 0,
      },
      0,
    )!;
    return { ...status, diagnostic };
  }
  const adapter = WORKBENCH_STATUS_ADAPTERS[type];
  const subject =
    type === "files" && singleFile ? "This file" : adapter.subject;
  const noun = type === "files" && singleFile ? "this file" : adapter.noun;
  return {
    tone: "error",
    message:
      /time[ -]?out|timed out|took too long|didn't respond in time/i.test(
        diagnostic,
      )
        ? `${subject} took too long to load.`
        : `Couldn't load ${noun}.`,
    diagnostic,
    action: "Retry",
  };
}

/** Whether the workspace's engine or machine state concerns this tab. A
 * Browser tab needs it for a local page, a preview, or its start page (which
 * lists the workspace's local servers); a public site loads the same whether
 * or not the engine is reachable. */
export function workbenchTabUsesWorkspaceRuntime(tab: WorkbenchTab): boolean {
  if (tab.type !== "browser") return true;
  if (tab.previewSource) return true;
  const url = normalizeBrowserUrl(tab.url ?? "");
  return !url || isLoopbackUrl(url);
}

export function workbenchStatusKey(
  folder: string,
  tab: WorkbenchTab,
  target?: string,
): string {
  return JSON.stringify([
    folder,
    tab.type,
    tab.type === "files" ? tab.filePath : undefined,
    tab.diffScope,
    tab.diffSha,
    tab.diffHistory,
    tab.turnChatId,
    tab.turnId,
    tab.reviewSubtab,
    tab.terminalId,
    tab.url,
    tab.browserConversationId,
    target,
    ...(tab.type === "simulator"
      ? [tab.simulatorPlatform, tab.simulatorDeviceId]
      : []),
  ]);
}

export interface WorkbenchNotice {
  tone: "neutral";
  message: string;
  action?: {
    label: string;
    busyLabel: string;
    busy: boolean;
    run: () => void | Promise<unknown>;
  };
}

export interface WorkbenchSource {
  error?: unknown;
  pending: boolean;
  primary?: boolean;
  hasContent?: boolean;
  /** `explicit`: the person pressed Retry, rather than the single silent retry after a first failure. A read that
   * remembers a permanent failure retries it only then. */
  retry?: (request?: { explicit: boolean }) => void | Promise<unknown>;
  /** Equivalent mounted consumers identify the same exact read, even when
   * their retry closures or failure publication times differ. */
  retryKey?: string;
  /** Known transport gaps pause the silent retry; an offline attempt does not
   * turn a transient disconnect into a persistent read failure on recovery. */
  retryAvailable?: boolean;
  active?: boolean;
  /** Informational state, below every availability/read failure. */
  notice?: WorkbenchNotice;
}

interface StatusSnapshot {
  failure: unknown | null;
  hasContent: boolean;
  busy: boolean;
  pending: boolean;
  notice: WorkbenchNotice | null;
}

interface StatusSource extends WorkbenchSource {
  failurePhase?: "waiting" | "retrying" | "persistent";
  failedAt?: number;
}

/** One frame owns its exact target's sources. Old callbacks hold the old
 * instance, so late results cannot set or clear a new owner's banner. */
// The cloud worker answers reads it doesn't serve yet (turns, review hunks,
// setup and run logs, pull requests) with CLOUD_V2_UNSUPPORTED. That is a
// missing feature, not a failed read: Retry can't change it.
const CLOUD_UNAVAILABLE = /\b(?:is not|isn't|are not|aren't) available in cloud workspaces\b/i;
const CLOUD_UNAVAILABLE_NOTICE: WorkbenchNotice = { tone: "neutral", message: "This isn't available in cloud workspaces yet." };

const REMOTE_UNAVAILABLE_NOTICE: WorkbenchNotice = { tone: "neutral", message: REMOTE_UNSUPPORTED_MESSAGE };

/** Neither the cloud worker nor a paired computer offers it: Retry can't change that. */
export const isUnavailableHere = (error: unknown): boolean => isCloudUnavailable(error) || isRemoteUnsupported(error);

export function isCloudUnavailable(error: unknown): boolean {
  if (!error) return false;
  if (typeof error === "object" && (error as { code?: unknown }).code === "CLOUD_V2_UNSUPPORTED") return true;
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return CLOUD_UNAVAILABLE.test(message);
}

// Some read adapters retain only error.message. Match the connection boundary's
// closed copy as well as its typed errors; a Git/network/read timeout by itself
// is still a tab failure and must remain actionable.
const CLOUD_CONNECTION_MESSAGES = new Set([
  ...Object.values(CLOUD_RUNTIME_ACCESS_ERRORS).map(error => error.message),
  "The cloud workspace did not start in time",
  "Cloud connection cancelled",
  "Cloud connection returned a different workspace",
  "Cloud connection changed while the request was running",
  "Cloud connection cancelled or changed while connecting",
  "Cloud account changed while connecting",
  "Cloud account changed before dispatch",
  "Cloud account changed before the response arrived",
  "Cloud workspace open cancelled",
  "Cloud workspace did not confirm its checkout",
  "Cloud workspace generation changed during admission",
  "Cloud workspace transport is busy",
  "Cloud workspace access has not been confirmed for this account",
  "Runtime execution identity changed while connecting",
  "Runtime connection rejected",
  "Client disposed",
  "Engine swapping — request aborted",
  "Workspace connections are closed",
  "Too many cloud workspace connections are open. Reopen Zeros to reconnect the workspaces you need.",
]);
function isCloudConnectionFailure(error: unknown): boolean {
  if (error instanceof CloudRuntimeAccessError) return true;
  const message = (error instanceof Error ? error.message : typeof error === "string" ? error : "")
    .replace(/^Error:\s*/, "").trim();
  return CLOUD_CONNECTION_MESSAGES.has(message) ||
    /^(?:(?:This|The) )?cloud workspace (?:is )?(?:still )?(?:creating|provisioning|setting[_ ]up|starting|waking|restoring|stopping|stopped|sleeping|archived|failed|deleting|deleted|disconnected)\b/i.test(message) ||
    /^Request timeout: (?:engine disconnected|[A-Z_]+ \((?:reconnecting|queue full)\))$/.test(message);
}

export class WorkbenchStatusSources {
  constructor(private readonly cloud = false) {}
  private sources = new Map<string, StatusSource>();
  private listeners = new Set<() => void>();
  private flight: Promise<void> | null = null;
  private flightSettled: (() => void) | null = null;
  private silentFlight = false;
  private automaticTimer: ReturnType<typeof setTimeout> | undefined;
  private value: StatusSnapshot = {
    failure: null,
    hasContent: false,
    busy: false,
    pending: false,
    notice: null,
  };
  snapshot = (): StatusSnapshot => this.value;
  get unused(): boolean {
    return this.listeners.size === 0 && this.sources.size === 0 && !this.flight;
  }
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  update(id: string, reported: WorkbenchSource): void {
    // A feature this workspace doesn't have yet is absent beside other content,
    // and a neutral note when it is the tab's own read.
    const source: WorkbenchSource = isUnavailableHere(reported.error)
      ? { ...reported, error: undefined, ...(reported.primary && !reported.hasContent
        ? { notice: reported.notice ?? (isRemoteUnsupported(reported.error) ? REMOTE_UNAVAILABLE_NOTICE : CLOUD_UNAVAILABLE_NOTICE) } : {}) }
      : reported;
    const previous = this.sources.get(id);
    const error = source.error || (source.pending ? previous?.error : null);
    // One failed read is transient until its single silent, exact-key retry
    // settles. Successful revalidation ends that episode; recurring failures
    // get a new allowance. Explicit states/rejections bypass this in availability.
    this.sources.set(id, {
      ...source,
      error,
      failurePhase: error
        ? !source.retry && previous?.failurePhase === "waiting"
          ? "persistent"
          : previous?.failurePhase ?? (source.retry ? "waiting" : "persistent")
        : undefined,
      failedAt: error ? previous?.failedAt ?? Date.now() : undefined,
    });
    this.publish();
  }
  remove(id: string): void {
    this.sources.delete(id);
    this.publish();
  }
  private publish(): void {
    const sources = [...this.sources.values()].filter(
      (source) => source.active !== false,
    );
    const failures = sources.filter(
      (source) => source.failurePhase === "persistent" &&
        (!this.cloud || !isCloudConnectionFailure(source.error)),
    );
    const failure =
      failures.find((source) => source.primary && source.error)?.error ??
      failures.find((source) => source.error)?.error ??
      null;
    const hasContent = sources.some(
      (source) => source.primary && source.hasContent,
    );
    const busy = this.flight !== null && !this.silentFlight;
    const pending = sources.some(
      (source) => source.pending ||
        source.failurePhase === "waiting" || source.failurePhase === "retrying",
    );
    // Information is persistent, so it has no grace/retry delay. Preserve its
    // lowest priority even while a first failure is still being retried quietly.
    const notice = sources.some(source => source.error)
      ? null
      : sources.find(source => source.notice)?.notice ?? null;
    this.scheduleAutomaticRetry();
    if (
      this.value.failure === failure &&
      this.value.hasContent === hasContent &&
      this.value.busy === busy &&
      this.value.pending === pending &&
      this.value.notice === notice
    ) {
      this.flightSettled?.();
      return;
    }
    this.value = { failure, hasContent, busy, pending, notice };
    for (const listener of this.listeners) listener();
    this.flightSettled?.();
  }
  private scheduleAutomaticRetry(): void {
    clearTimeout(this.automaticTimer);
    this.automaticTimer = undefined;
    if (this.flight) return;
    const waiting = [...this.sources.values()].filter((source) =>
      source.active !== false && source.retryAvailable !== false &&
        !source.pending && source.retry && source.failurePhase === "waiting",
    );
    if (!waiting.length) return;
    const deadline = Math.min(
      ...waiting.map((source) => source.failedAt! + WORKBENCH_SILENT_RETRY_MS),
    );
    this.automaticTimer = setTimeout(() => {
      this.automaticTimer = undefined;
      const elapsed = waiting.filter(
        (source) => source.failedAt! + WORKBENCH_SILENT_RETRY_MS <= Date.now(),
      );
      const due = waiting.filter((source) => elapsed.some((ready) =>
        source === ready || source.retry === ready.retry ||
        (source.retryKey !== undefined && source.retryKey === ready.retryKey),
      ));
      for (const source of due) source.failurePhase = "retrying";
      void this.startRetry(due, undefined, true);
    }, Math.max(0, deadline - Date.now()));
  }
  retry(reconnect?: () => Promise<unknown>): Promise<void> {
    if (this.flight) return this.flight;
    const selected = [...this.sources.values()].filter(
      (source) => source.active !== false && (reconnect || source.error),
    );
    for (const source of selected)
      if (source.error) source.failurePhase = "persistent";
    return this.startRetry(selected, reconnect, false);
  }
  private startRetry(
    selected: StatusSource[],
    reconnect: (() => Promise<unknown>) | undefined,
    silent: boolean,
  ): Promise<void> {
    if (this.flight) return this.flight;
    clearTimeout(this.automaticTimer);
    this.automaticTimer = undefined;
    const hadSources = this.sources.size > 0;
    // Snapshot the current sources. Navigating during retry cannot start reads
    // against another key through a caller's newly installed closure.
    const callbacks: NonNullable<WorkbenchSource["retry"]>[] = [];
    const seen = new Set<string | WorkbenchSource["retry"]>();
    for (const source of selected) {
      if (!source.retry) continue;
      const key = source.retryKey ?? source.retry;
      if (seen.has(key)) continue;
      seen.add(key);
      callbacks.push(source.retry);
    }
    let resolve!: () => void;
    const flight = new Promise<void>((done) => {
      resolve = done;
    });
    let ended = false;
    let completed = false;
    const finish = () => {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      if (this.flight === flight) {
        this.flight = null;
        this.flightSettled = null;
        for (const source of this.sources.values())
          if (source.failurePhase === "retrying")
            source.failurePhase = source.retryAvailable === false ? "waiting" : "persistent";
        this.publish();
      }
      resolve();
    };
    const deadline = Date.now() + WORKBENCH_RETRY_LIMIT_MS;
    let timer: ReturnType<typeof setTimeout> | undefined = setTimeout(finish, WORKBENCH_RETRY_LIMIT_MS);
    const settled = () => {
      const visible = [...this.sources.values()].some(source => source.active !== false);
      // Hiding cannot turn an unfinished read into a second failure. Keep its
      // exact-key flight, pause only the timer, and retain the original bound
      // on reveal. Removing every source still releases the abandoned flight.
      if (silent && this.sources.size && !visible && !completed) {
        clearTimeout(timer);
        timer = undefined;
        return;
      }
      if (silent && visible && timer === undefined && !ended)
        timer = setTimeout(finish, Math.max(0, deadline - Date.now()));
      if (
        (silent && ![...this.sources.values()].some(
          (source) => source.active !== false && source.retryAvailable !== false,
        )) ||
        (completed && ![...this.sources.values()].some(
          (source) => source.active !== false && source.pending,
        )) ||
        (hadSources &&
          ![...this.sources.values()].some((source) => source.active !== false))
      )
        finish();
    };
    this.flightSettled = settled;
    this.flight = flight;
    this.silentFlight = silent;
    this.publish();
    void Promise.resolve()
      .then(async () => {
        if (ended) return;
        if (reconnect) await reconnect();
        if (ended) return;
        await Promise.allSettled(
          callbacks.map((callback) => Promise.resolve().then(() => callback({ explicit: !silent }))),
        );
        completed = true;
        settled();
      })
      .catch(finish);
    return flight;
  }
}

const sourceStores = new Map<string, WorkbenchStatusSources>();
/** Frames and portal-owned terminal sources share one bounded exact-key store. */
export function workbenchSourcesFor(key: string, folder: string): WorkbenchStatusSources {
  let source = sourceStores.get(key);
  if (!source) {
    source = new WorkbenchStatusSources(isCloudWorkspace(folder));
    sourceStores.set(key, source);
  }
  for (const [oldKey, old] of sourceStores) {
    if (sourceStores.size <= 64) break;
    if (oldKey !== key && old.unused) sourceStores.delete(oldKey);
  }
  return source;
}
