import { sayInCorner } from "./next/around/corner";
import { filesLeft, NOT_UNDONE, warnResetFiles } from "./edit-undo";
import { triggerGitRefresh } from "@/renderer/shell/use-git-refresh-key";
import type { AgentTextMessage } from "@zeros/protocol/agent-messages";
import { TurnUsageCard } from "./turn-usage-card";
import type { CloudV2PromptState } from "@zeros/protocol/cloud-v2-prompts";
import type { CloudTurnEnding, CloudTurnStopCause } from "./cloud-turn-presentation";
import { readParkedCloudPlan } from "./cloud-plan-review";
// ──────────────────────────────────────────────────────────
// TurnFooter — the footer below a settled turn's answer
// ──────────────────────────────────────────────────────────
//
// The last turn shows its recorded changes; historical turns disclose them
// from aggregate counts beside the copy/actions toolbar. Four rows show initially; expanding
// reveals the rest in a ten-row scroll surface. Review opens the exact turn
// in Changes, and each row retains its historical file diff navigation.
//
// Local reads the engine's recorded turn row; cloud uses its mirrored summary.
// Duration falls back to message timestamps when a turn predates recording or
// the chat isn't a git repo.
// ──────────────────────────────────────────────────────────

import { memo, useCallback, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  Copy,
  Check,
  GitFork,
  Laptop,
  MessageCircle,
  MoreHorizontal,
  Play,
  RotateCcw,
  Undo2,
} from "lucide-react";

import { cn } from "@/renderer/shared/ui/cn";
import {
  Button,
  Checkbox,
  Dialog,
  DialogContent,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Tooltip,
  TruncateStart,
} from "@/renderer/shared/ui/primitives";
import { toast } from "@/renderer/shared/ui/primitives/elements";
import { openTurnChanges, warmTurnChanges } from "@/renderer/shell/workbench/open-turn-changes";
import {
  turnReset,
  turnUndoReset,
  type TurnInfo,
} from "@/renderer/platform/turns";
import {
  invalidateTurnRows,
  readTurnRow,
  turnRowCache,
  turnRowKey,
} from "@/renderer/state/read-caches";
import { useCachedRead } from "@/renderer/state/use-cached-read";
import { FileTypeIcon } from "./composer-editor/file-type-icon";
import { partitionTurn } from "./turn-partition";
import type { RemoteInterruption } from "../../platform/bridge/remote-transcripts";
import { RemoteInterruptionNotice } from "../remote-hosts/remote-interruption";
import { AgentNoticeText } from "./agent-notice";
import { LimitAwareFailureCard } from "./limit-aware-failure-card";
import { ContextFullCard } from "./context-full-card";
import { LOCAL_INTERRUPTION_PREFIX } from "../../../../shared/turn-failure";
import { latestTerminalNotice, turnFailureForCard, turnFailureRecovered, WORKSPACE_START_FAILED, type TurnFailure } from "./turn-failure";
import { openCodeCommandCompletionLabel } from "./transcript-notices";
import { useSessionsStore } from "./sessions-store";
import { latestForkableTurn, turnInFlight } from "./fork-chat-tab";
import { useForkToWorkspace } from "./fork-to-workspace";
import { useWorkspaceStore } from "@/renderer/state/workspace-store";
import { filesFromTurnOnward, resetFilesLabel } from "./turn-reset-files";
import { useResetFileCount } from "./use-reset-file-count";
import { useAgentSessions } from "./sessions-hooks";
import type { AgentFailure } from "../../platform/bridge/failure";
import type { AgentMessage } from "./use-agent-session";
import {
  DiffHoverCard,
  DiffHoverPreview,
} from "./renderers/diff-hover-preview";
import {
  prefetchWorkspaceFileDiff,
  useWorkspaceFileDiffSnapshot,
  type WorkspaceFileDiffQuery,
} from "@/renderer/shell/workspace-file-data-cache";
import { IconButton } from "@/renderer/shared/ui/primitives/icon-button";
import { Badge } from "@/renderer/shared/ui/primitives";
import { turnCheckpointsAvailable } from "./chat-feature-availability";
import { trackCloudChatMutation } from "./cloud-chat-mutation";
import { cloudWorkspaceKey, isCloudWorkspace, parseCloudScopedId } from "@/renderer/platform/bridge/cloud-workspace-key";
import { PROVIDER_OUTAGE_CODE } from "@zeros/protocol/provider-notice-policy";
import { parseRemoteScopedId, remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { agentFamily } from "./model-catalog";
import { turnProducedWork } from "./retry-agent-turn";
import { useNextChat } from "./next/next-chat";
import { TurnEnding } from "./next/around/turn-ending";
import type { TurnSummary } from "@zeros/protocol/turns";

const COLLAPSED_FILE_COUNT = 4;

/** Turn completion, reset/undo and late usage invalidate the exact key.
 *  This freshness window exists to
 *  catch out-of-band edits (another device, retention nulling an old snapshot
 *  oid) without making the common case pay for them. */
const TURN_ROW_MAX_AGE_MS = 30_000;
/** React 18 types omit `inert`; the DOM attribute is what makes the row inert. */
// Presentation only: inert and out of the accessibility tree until the engine
// copy confirms the turn, so a cached row exposes no usage or action controls.
const PROVISIONAL_FOOTER_ATTRIBUTES = { inert: "", "aria-hidden": "true", "data-turn-footer-provisional": "true" } as Record<string, string>;
/** Older turns keep duration, Copy, Side chat and more actions transparent
 * until their turn (TurnContainer's `group/turn`) is hovered, tapped or holds
 * focus, like the message hover bar. An open usage card or menu keeps its
 * trigger in view. Hidden actions take no pointer events, so a first tap
 * reveals the row instead of acting. Keyboard focus reveals without a fade. */
const OLDER_TURN_ACTIONS_REVEAL =
  "pointer-events-none opacity-0 transition-opacity duration-fast ease-standard motion-reduce:transition-none group-hover/turn:pointer-events-auto group-hover/turn:opacity-100 group-focus-within/turn:pointer-events-auto group-focus-within/turn:opacity-100 group-focus-within/turn:transition-none has-[[data-state=open]]:pointer-events-auto has-[[data-state=open]]:opacity-100";

export function isInterruptedTurn(
  turn: Pick<TurnInfo, "status" | "stopReason"> | null,
  fallbackStopReason?: string | null,
): boolean {
  return (
    fallbackStopReason === "cancelled" ||
    turn?.status === "cancelled" ||
    turn?.stopReason === "cancelled"
  );
}

/** A cloud turn the control plane stopped on its own names why, never a person's Stop. */
const CLOUD_STOP_CAUSE_LABELS: Record<CloudTurnStopCause, string> = {
  worker_silent: "CLOUD COMPUTER STOPPED RESPONDING",
  idle_stop: "CLOUD COMPUTER WENT TO SLEEP",
};

// Named endings use text-only pills with no severity dot, so every terminal
// state reads in one glance from the label alone.
// budget_exhausted is deliberately ABSENT — its "Turn stopped · BUDGET" tool
// call sits right above the footer and already names the ending.
const STOP_REASON_LABELS: Record<string, string> = {
  max_tokens: "TOKEN LIMIT — ANSWER TRUNCATED",
  blocking_limit: "BLOCKED BY USAGE LIMIT",
  prompt_too_long: "PROMPT TOO LONG",
};

/** The one compact in-transcript label for a classified prompt failure. Raw
 * containment/provider diagnostics never belong in this surface. */
export function turnFooterFailureLabel(
  failure: AgentFailure | null,
): string | null {
  if (!failure || failure.stage !== "prompt") return null;
  if (failure.cloud?.source === "provider") {
    if (failure.cloud.reason === "model-unavailable") return "MODEL UNAVAILABLE";
    if (failure.cloud.reason === "provider-unavailable") return "PROVIDER UNAVAILABLE";
  }
  if (failure.providerCode === PROVIDER_OUTAGE_CODE) return "PROVIDER UNAVAILABLE";
  if (
    failure.kind === "protocol-error" &&
    /agent response failure/i.test(failure.message)
  ) {
    return "AGENT RESPONSE FAILURE";
  }
  switch (failure.kind) {
    case "design-protection-failed":
      return "AGENT STOPPED - DESIGN PROTECTION FAILED";
    case "auth-required":
      return "SIGN IN REQUIRED";
    case "verification-required":
      return "VERIFICATION REQUIRED";
    case "cloud-credentials-unavailable":
      return "CLOUD CREDENTIALS UNAVAILABLE";
    case "subprocess-exited":
      return "AGENT EXITED";
    case "session-expired":
      return "SESSION EXPIRED";
    case "timeout":
      return "AGENT RESPONSE TIMEOUT";
    case "transport-closed":
      return "CONNECTION LOST";
    case "rate-limited":
      return "RATE LIMITED";
    case "protocol-error":
      return "AGENT RESPONSE FAILURE";
    default:
      return null;
  }
}

/** Chat banner policy for a settled turn failure. The card, with its recovery
 *  actions, belongs to the latest turn while nothing newer has started. Once
 *  the agent works on a newer turn the card retires to the footer's one-line
 *  status, so history stays honest without stacking banners. */
export function settledTurnFailurePresentation(
  failure: TurnFailure | null,
  isLatestTurn: boolean,
): { card: TurnFailure | null; label: string | null } {
  if (!failure) return { card: null, label: null };
  if (isLatestTurn) return { card: failure, label: null };
  if (failure.contextFull) return { card: null, label: "PROMPT TOO LONG" };
  if (failure.outage) return { card: null, label: "PROVIDER UNAVAILABLE" };
  if (failure.kind === WORKSPACE_START_FAILED) return { card: null, label: "WORKSPACE FAILED TO START" };
  const label = turnFooterFailureLabel({
    kind: failure.kind as AgentFailure["kind"],
    stage: "prompt",
    message: failure.message,
    ...(failure.cloud ? { cloud: failure.cloud } : {}),
  });
  return { card: null, label: label ?? "AGENT STOPPED" };
}

/** The turn ended because the conversation no longer fits the model's
 *  context: Claude's prompt_too_long stop or Codex's contextWindowExceeded. */
export function contextFullEnding(
  stopReasons: readonly (string | null | undefined)[],
  failure: TurnFailure | null,
): boolean {
  return stopReasons.includes("prompt_too_long") || !!failure?.contextFull;
}

/** Recoverable endings that get a one-click Continue on
 *  their own row below the footer. Returns the resolved stop reason when it
 *  is continuable, else null. */
export function continuableStopReason(
  turn: Pick<TurnInfo, "stopReason"> | null,
  fallbackStopReason?: string | null,
): "max_tokens" | "budget_exhausted" | null {
  const reason = turn?.stopReason ?? fallbackStopReason;
  return reason === "max_tokens" || reason === "budget_exhausted"
    ? reason
    : null;
}

export function turnFooterStatusLabel(
  turn: (Pick<TurnInfo, "status" | "stopReason"> & { stopCause?: CloudTurnStopCause }) | null,
  fallbackStopReason?: string | null,
  fallbackStatusLabel?: string | null,
  retrying?: boolean,
  recovered?: boolean,
): string | null {
  if (isInterruptedTurn(turn, fallbackStopReason))
    return turn?.stopCause ? CLOUD_STOP_CAUSE_LABELS[turn.stopCause] : "STOPPED BY USER";
  // A named stop reason beats the generic failure labels: these
  // turns SETTLED (with a named cause), they didn't fail.
  const named =
    STOP_REASON_LABELS[turn?.stopReason ?? ""] ??
    STOP_REASON_LABELS[fallbackStopReason ?? ""];
  if (named) return named;
  if (recovered) return null;
  if (fallbackStatusLabel) return fallbackStatusLabel;
  // A turn whose recorded row settled "failed" with no live failure to show:
  // the crash was swallowed by a recovery path (most often the duplicate-turn
  // guard — the agent died mid-answer AFTER streaming content, so the resend
  // was skipped and the chat flipped back to ready). Without this pill the
  // truncated answer reads as a completed turn. `retrying` suppresses it
  // while an auto-rebuild is re-running this same turn (the row reads
  // "failed" until the retry re-begins it — a flash, not a settled state).
  if (!retrying && turn?.status === "failed") return "AGENT STOPPED";
  return null;
}

/** Disk-authoritative file changes. A missing row or an authoritative empty row
 *  both render no files; raw tool previews are intentionally not an input. */
export function turnFooterFiles(
  turn: Pick<TurnInfo, "files"> | null,
): TurnInfo["files"] {
  return turn?.files ?? [];
}

/** Metadata-only rows (most commonly a pure rename) do not promise a textual
 * hunk. Every persisted line-changing row can warm and show its exact patch. */
export function canPreviewTurnFileDiff(
  file: Pick<TurnInfo["files"][number], "additions" | "deletions">,
): boolean {
  return file.additions > 0 || file.deletions > 0;
}

/** A fork snapshot must describe a terminal turn, never a moving stream. */
export function canForkTurn(live: boolean, outputText: string): boolean {
  return !live && outputText.trim().length > 0;
}

/** A path's last three folders; "…/" stands for the ones before them. */
function lastFolders(path: string): string {
  const folders = path.split("/").slice(0, -1);
  return (folders.length > 3 ? ["…", ...folders.slice(-3)] : folders).join("/");
}

function baseName(p: string): string {
  const i = p.lastIndexOf("/");
  return i >= 0 ? p.slice(i + 1) : p;
}

function lastEventTime(events: AgentMessage[]): number {
  let t = 0;
  for (const e of events) {
    const c = (e as { createdAt?: number }).createdAt ?? 0;
    const u = (e as { updatedAt?: number }).updatedAt ?? 0;
    t = Math.max(t, c, u);
  }
  return t;
}

/** Parent continuation output can outlive the engine's first settled send.
 * Ignore child and tool bookkeeping when extending that recorded duration. */
export function turnFooterDuration(
  turn: { startedAt: number; endedAt?: number | null } | null | undefined,
  events: AgentMessage[],
  startedAt: number,
): number {
  const parentOutput = events.filter(
    (e) => e.kind === "text" && e.role === "agent" && !e.parentToolId && !e.wakeupNotice,
  );
  const end = Math.max(
    turn?.endedAt ?? 0,
    lastEventTime(turn?.endedAt != null ? parentOutput : events),
  );
  return Math.max(0, end - (turn?.startedAt ?? startedAt));
}
interface TurnFileRowProps {
  /** Persisted file delta for this exact turn. */
  file: TurnInfo["files"][number];
  /** Exact turn owner for the historical patch request. */
  chatId: string;
  /** Exact turn identity for the historical patch request. */
  turnId: string;
  /** Workspace cache owner; null is recovered with a chat-scoped stable key. */
  workspaceId: string | null;
  /** Opens this turn-scoped diff in the retained workbench viewer. */
  onOpen: (path: string) => void;
  previewEnabled?: boolean;
}

interface TurnFileDiffHoverPreviewProps {
  path: string;
  diffQuery: WorkspaceFileDiffQuery;
}

/** Radix mounts hover-card content only while it is open. Keeping the shared
 * cache hook in this content-owned child means unopened transcript history
 * creates neither empty cache entries nor immortal listeners. */
const TurnFileDiffHoverPreview = memo(function TurnFileDiffHoverPreview({
  path,
  diffQuery,
}: TurnFileDiffHoverPreviewProps) {
  const diffSnapshot = useWorkspaceFileDiffSnapshot(diffQuery);
  return (
    <DiffHoverPreview
      path={path}
      patch={diffSnapshot.data}
      loading={diffSnapshot.loading}
      error={diffSnapshot.error}
      showPath
      compact
    />
  );
});

/** One footer file row. Pointer/focus intent warms the immutable turn patch;
 * clicking remains an urgent navigation-only action. */
export const TurnFileRow = memo(function TurnFileRow({
  file,
  chatId,
  turnId,
  workspaceId,
  onOpen,
  previewEnabled = true,
}: TurnFileRowProps) {
  const previewable = canPreviewTurnFileDiff(file);
  const diffQuery = useMemo<WorkspaceFileDiffQuery>(
    () => ({
      // Historical turn reads do not actually require workspaceId at the
      // transport boundary. The fallback preserves an exact, non-empty cache
      // owner for older recorded rows that predate workspace attribution.
      workspaceId: workspaceId ?? `turn:${chatId}`,
      path: file.path,
      diffScope: "turn",
      turnChatId: chatId,
      turnId,
    }),
    [workspaceId, chatId, file.path, turnId],
  );
  const warmPreview = useCallback(() => {
    if (previewable && previewEnabled) prefetchWorkspaceFileDiff(diffQuery);
  }, [diffQuery, previewable, previewEnabled]);

  const folder = lastFolders(file.path);
  const row = (
    <Button
      type="button"
      onPointerEnter={warmPreview}
      onFocus={warmPreview}
      onClick={() => onOpen(file.path)}
      variant="ghost"
      aria-label={`${file.path}, +${file.additions} −${file.deletions}`}
      data-turn-file={file.path}
      className="group/turn-file text-fg2 hover:bg-bg1-hover hover:text-fg1 flex h-7 w-full min-w-0 justify-start gap-2 rounded-sm px-2 py-1 text-left font-normal"
    >
      <FileTypeIcon name={file.path} size={13} className="shrink-0" />
      {/* The name, then its folder, which gives way first and keeps its deepest part. */}
      <span className="flex min-w-0 flex-1 gap-2">
        <span className="max-w-full shrink-0 truncate">{baseName(file.path)}</span>
        {folder && <TruncateStart className="text-fg3 group-hover/turn-file:text-fg2">{folder}</TruncateStart>}
      </span>
      {/* Both halves render whenever the file changed at all — "+5 −0",
          not a lone "+5" — mirroring the edit rows' badge exactly. */}
      {previewable && (
        <span className="shrink-0 tabular-nums">
          <span className="text-green-text">+{file.additions}</span>
          <span className="text-red-text ml-1">−{file.deletions}</span>
        </span>
      )}
    </Button>
  );

  if (!previewable || !previewEnabled) return <Tooltip label={file.path}>{row}</Tooltip>;

  return (
    <DiffHoverCard trigger={row}>
      <TurnFileDiffHoverPreview path={file.path} diffQuery={diffQuery} />
    </DiffHoverCard>
  );
});

export const TurnChangesCard = memo(function TurnChangesCard({
  id, files, chatId, turnId, workspaceId, onOpen, onReview, onReviewIntent,
  previewEnabled = true,
}: {
  id?: string;
  files: TurnInfo["files"];
  chatId: string;
  turnId: string;
  workspaceId: string | null;
  onOpen: (path: string) => void;
  onReview: () => void;
  onReviewIntent?: () => void;
  previewEnabled?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const listId = useId();
  const listRef = useRef<HTMLDivElement>(null);
  const focusExpandedRef = useRef(false);
  useLayoutEffect(() => {
    if (!expanded || !focusExpandedRef.current) return;
    focusExpandedRef.current = false;
    listRef.current?.querySelectorAll<HTMLButtonElement>("[data-turn-file]")[COLLAPSED_FILE_COUNT]?.focus({ preventScroll: true });
  }, [expanded]);
  if (!files.length) return null;
  const shown = expanded ? files : files.slice(0, COLLAPSED_FILE_COUNT);
  return (
    <section id={id} data-turn-changes aria-label="Turn changes" className="border-border2 bg-bg1-raised text-fg2 mt-2 min-w-0 rounded-lg border p-1.5 text-xs">
      <div className="flex min-w-0 items-center justify-between gap-2 pl-2">
        <span>{`${files.length} ${files.length === 1 ? "File" : "Files"} Changed`}</span>
        <Button type="button" variant="ghost" onClick={onReview} onPointerEnter={onReviewIntent} onFocus={onReviewIntent} className="text-fg2 hover:bg-bg1-hover font-normal">
          Review
        </Button>
      </div>
      {/* Ten standard 28px rows; only this list scrolls, keeping Review visible. */}
      <div id={listId} ref={listRef} className="max-h-[280px] overflow-y-auto overscroll-contain" data-turn-files>
        {shown.map((file) => (
          <TurnFileRow key={file.path} file={file} chatId={chatId} turnId={turnId} workspaceId={workspaceId} onOpen={onOpen} previewEnabled={previewEnabled} />
        ))}
      </div>
      {!expanded && files.length > COLLAPSED_FILE_COUNT && (
        <Button type="button" variant="ghost" aria-expanded={false} aria-controls={listId} onClick={(event) => {
          // The disclosure disappears; keep keyboard users at the first new row.
          focusExpandedRef.current = event.detail === 0;
          setExpanded(true);
        }} className="text-fg3 hover:bg-bg1-hover w-full justify-start gap-2 px-2 font-normal">
          <MoreHorizontal className="size-3.5" />
          {`Show ${files.length - COLLAPSED_FILE_COUNT} more`}
        </Button>
      )}
    </section>
  );
});

/** Mounted only while the menu is open, so its workspace reads cost nothing at
 * rest. The files are today's, so only the latest finished answer offers it. */
function ForkToWorkspaceItem({ chatId, promptId }: { chatId: string; promptId: string }) {
  const chat = useWorkspaceStore((state) => state.chats.find((candidate) => candidate.id === chatId));
  const item = useForkToWorkspace(chat);
  const messages = useSessionsStore.getState().sessions[chatId]?.messages ?? [];
  if (!item || latestForkableTurn(messages, turnInFlight(chatId)) !== promptId) return null;
  return (
    <DropdownMenuItem
      disabled={item.disabled}
      disabledReason={item.disabledReason}
      onPointerEnter={item.warm}
      onFocus={item.warm}
      onSelect={item.fork}
    >
      <Laptop className="size-3.5" />
      Fork to new workspace
    </DropdownMenuItem>
  );
}

interface TurnFooterProps {
  /** Painted from a cached, not yet validated transcript: shows only cached
   * turn metadata, reads nothing, and is inert. */
  provisional?: boolean;
  folder?: string | null;
  recordedSummary?: TurnSummary & { remoteInterruption?: RemoteInterruption };
  /** Archived/missing workspaces expose saved metadata and copy only. */
  readOnly?: boolean;
  /** In a chat that is read-only here: this person may take this turn back on the computer it runs on, which keeps no picture of the files. */
  rewinds?: boolean;
  surfaceActive?: boolean;
  chatId: string;
  /** Opening user-message id = the turn id. */
  turnId: string;
  /** Identity of the thread's actual tail, including a new turn with no edits.
   * A successor closes every manually disclosed historical card. */
  threadTailKey: string | null;
  /** The turn's events (for the copy text + duration fallback). */
  events: AgentMessage[];
  /** Turn start (the user prompt's createdAt). */
  startedAt: number;
  /** True while this turn is still streaming. */
  live: boolean;
  /** Immediate renderer-side fallback before the persisted turn row is fetched. */
  fallbackStopReason?: string | null;
  /** Active-turn terminal status before the persisted turn row is fetched. */
  fallbackStatusLabel?: string | null;
  failure?: AgentFailure | null;
  provider?: string | null;
  providerName?: string;
  recoveryFailure?: AgentTextMessage["recoveryFailure"];
  durablePrompt?: boolean;
  receiptState?: CloudV2PromptState;
  presentation?: CloudTurnEnding;
  onRetry?: () => Promise<void>;
  /** Compacts the provider's context, then retries this turn. Absent when the
   *  agent has no compaction; a full-context ending then offers Retry. */
  onCompactAndRetry?: () => Promise<void>;
  onRetryNewChat?: () => Promise<void>;
  onRetryNewChatIntent?: () => void;
  onReconnect?: (provider?: string) => void;
  onStartNewSession?: () => void;
  onChooseModel?: () => void;
  /** True while an auto-rebuild is re-running this chat's last turn — hides
   *  the "AGENT STOPPED" pill for a failed row that's about to be retried. */
  retrying?: boolean;
  /** Continue renders only on the chat's last settled turn (a
   *  mid-history Continue would fork the conversation). */
  isLastTurn?: boolean;
  /** One-click resume after a recoverable stop: sends "Continue"
   *  to the same session (full context kept). Provided by the chat shell. */
  onContinue?: (reason: "max_tokens" | "budget_exhausted") => void;
  /** Zeros-native branch: opens a fresh conversation and stages this turn's
   * concise transcript. Provider sessions are never cloned by this action. */
  onFork?: () => void;
  /** Warm the exact historical transcript when the menu item gains intent. */
  onForkIntent?: () => void;
  /** This turn's prompt. The latest finished turn also forks to a new workspace. */
  promptId?: string;
  /** Only the new agent chat: the message itself, and whether it waits for a sign-in. */
  prompt?: AgentTextMessage | null;
  signIn?: "sign-in" | "stopped" | "signed-in" | null;
  /** Opens a side chat branched at this turn's answer. */
  onSideChat?: () => void;
  onSideChatIntent?: () => void;
}

export const TurnFooter = memo(function TurnFooter({
  provisional = false,
  readOnly = false,
  rewinds = false,
  surfaceActive = true,
  chatId,
  turnId,
  threadTailKey,
  folder,
  recordedSummary,
  events,
  startedAt,
  live,
  fallbackStopReason,
  fallbackStatusLabel,
  failure,
  provider,
  providerName,
  recoveryFailure,
  durablePrompt = false,
  receiptState,
  presentation,
  onRetry,
  onCompactAndRetry,
  onRetryNewChat,
  onRetryNewChatIntent,
  onReconnect,
  onStartNewSession,
  onChooseModel,
  retrying,
  isLastTurn,
  onContinue,
  onFork,
  onForkIntent,
  promptId,
  prompt,
  signIn = null,
  onSideChat,
  onSideChatIntent,
}: TurnFooterProps) {
  const nextChat = useNextChat();
  // Stable actions context — identity doesn't change on store mutations, so
  // reading it here doesn't defeat this component's memo. Used to cancel an
  // in-flight turn before a reset spans it.
  const sessions = useAgentSessions();
  const [copied, setCopied] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  // Resetting rewinds the chat only, unless files are asked for each time.
  const [resetFiles, setResetFiles] = useState(false);
  const [resetScope, setResetScope] = useState<ReturnType<typeof filesFromTurnOnward>>({ count: 0 });
  const resetCount = useResetFileCount(confirmOpen && !rewinds, chatId, turnId, resetScope.count);
  const resettable = !readOnly || rewinds;
  const forkSelectedRef = useRef(false);
  const changesId = useId();
  const changesKey = JSON.stringify([chatId, folder, turnId, threadTailKey]);
  const [expandedChangesKey, setExpandedChangesKey] = useState<string | null>(null);
  // Reset synchronously: no frame of stale disclosure on Send or owner/turn
  // replacement, and returning to an earlier tail cannot revive an old click.
  if (expandedChangesKey !== null && expandedChangesKey !== changesKey) setExpandedChangesKey(null);
  const changesExpanded = !!isLastTurn || expandedChangesKey === changesKey;

  // The recorded turn (authoritative duration, status/stop reason, usage,
  // authored files) as keyed server state: a remount — every chat-tab switch,
  // workspace switch, and app reload rebuilds this transcript — paints the last
  // confirmed row synchronously and revalidates behind it. Read from a local
  // `useState(null)` + fetch-on-mount before, which meant a reopened chat's
  // stopped turn rendered as a plain settled turn (no STOPPED BY USER pill)
  // until the bridge answered.
  //
  // `enabled` keeps a LIVE turn from reading a row that is still being written;
  // the fetch runs as soon as it settles. A missing row (null) is a legitimate
  // value — turns predating recording, or non-git chats.
  const checkpoints = turnCheckpointsAvailable(chatId);
  const turnRead = useCachedRead(
    turnRowCache,
    turnId && checkpoints ? turnRowKey(chatId, turnId) : null,
    () => readTurnRow(chatId, turnId),
    { maxAgeMs: TURN_ROW_MAX_AGE_MS, enabled: !live && surfaceActive && checkpoints && !provisional },
  );
  // Sleeping cloud history already contains this summary, and so does a chat on another computer. Never mount a turn
  // read that would connect to or wake its worker just to paint the footer.
  const turn = useMemo(() => {
    const cloudOwner = parseCloudScopedId(chatId), remote = parseRemoteScopedId(chatId);
    const owner = cloudOwner ? cloudWorkspaceKey(cloudOwner) : remote && remoteWorkspaceKey(remote);
    return owner && recordedSummary ? {
      ...recordedSummary, chatId, turnId, folder: owner, workspaceId: owner,
      preSnapshot: null, postSnapshot: null,
    } : turnRead.data ? { ...turnRead.data, folder: folder ?? turnRead.data.folder } : null;
  }, [chatId, turnId, recordedSummary, turnRead.data, folder]);

  // The agent's concluding answer text (what the copy button copies).
  const outputText = useMemo(() => {
    const { finalOutput } = partitionTurn(events);
    return finalOutput
      .map((m) => (m.kind === "text" ? m.text : ""))
      .join("\n\n")
      .trim();
  }, [events]);
  const forkEnabled = canForkTurn(live, outputText);

  const onCopy = useCallback(async () => {
    if (!outputText) return;
    try {
      await navigator.clipboard.writeText(outputText);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1200);
    } catch {
      /* clipboard may be blocked in some sandbox configs */
    }
  }, [outputText]);

  // A click publishes the complete turn-scoped viewer identity immediately;
  // pointer/focus warming is owned by TurnFileRow and never awaited here.
  const onOpenTurnFile = useCallback(
    (path: string) => { if (turn && surfaceActive) openTurnChanges(turn, path); },
    [turn, surfaceActive],
  );

  // Undo a reset by its id: restores the files AND re-inserts the truncated
  // conversation (messages, tool calls, outputs). When the transcript comes
  // back, re-window the chat so it renders here immediately.
  const doUndo = useCallback(
    async (resetId: string) => {
      const action = trackCloudChatMutation(chatId, folder);
      try {
        if (!action.isCurrent()) return;
        const res = await turnUndoReset({ resetId });
        if (!action.isCurrent()) return;
        // Rows come back (and the target's status changes) — every cached row
        // for this chat is now suspect.
        invalidateTurnRows();
        const n = res.restored.filter(
          (o) =>
            o.result === "restored" ||
            o.result === "deleted" ||
            o.result === "merged",
        ).length;
        if (folder && n) triggerGitRefresh(folder);
        // Divergence-guarded undo: a file edited after the reset that couldn't
        // be merged is left as-is, never overwritten — say so, minimally.
        const kept = res.restored.filter(
          (o) => o.result === "conflict" || o.result === "skipped",
        ).length;
        const keptNote =
          kept > 0
            ? ` ${kept} file${kept === 1 ? "" : "s"} left as-is (edited after the reset).`
            : "";
        if (res.transcriptRestored && n === 0 && kept === 0) {
          await sessions.hydrateChat(chatId);
          sayInCorner({ sign: Undo2, title: "Chat is back" }, () => toast.success("Undid reset — conversation restored", {
            description: `${res.messagesRestored} message${res.messagesRestored === 1 ? "" : "s"} brought back.`,
          }));
        } else if (res.transcriptRestored) {
          await sessions.hydrateChat(chatId);
          sayInCorner({ sign: Undo2, title: n > 0 ? "Chat and files are back" : "Chat is back", more: kept ? filesLeft(kept) : undefined }, () => toast.success("Undid reset — files + conversation restored", {
            description: `${n} file${n === 1 ? "" : "s"} restored, ${res.messagesRestored} message${res.messagesRestored === 1 ? "" : "s"} brought back.${keptNote}`,
          }));
        } else {
          sayInCorner({ sign: Undo2, title: "Only the files are back", more: kept ? `The chat went on, ${filesLeft(kept)}` : "The chat went on since" }, () => toast.success(
            `Undid reset — ${n} file${n === 1 ? "" : "s"} restored`,
            {
              description: `Files were restored; the conversation wasn’t — this chat was continued past the reset.${keptNote}`,
            },
          ));
        }
      } catch (err) {
        if (!action.isCurrent()) return;
        sayInCorner({ ...NOT_UNDONE, details: err instanceof Error ? err.message : undefined }, () => toast.error("Couldn’t undo the reset", {
          description: err instanceof Error ? err.message : String(err),
        }));
      } finally { action.dispose(); }
    },
    [chatId, folder, sessions],
  );

  // Run the reset (only reached AFTER the confirm dialog). Reports the outcome
  // through the toast surface — restored / conflicted / skipped counts — with an
  // Undo action, so a snapshot-less reset that only rolls back the transcript is
  // never silent.
  const runReset = useCallback(async () => {
    setConfirmOpen(false);
    if (resetting || !resettable) return;
    setResetting(true);
    const action = trackCloudChatMutation(chatId, folder);
    try {
      if (!action.isCurrent()) return;
      // If a LATER turn is still streaming, this reset truncates it too — abort
      // the in-flight turn FIRST so the agent stops emitting into a timeline
      // we're about to delete (otherwise its trailing chunks re-persist as
      // zombie rows). Mirrors the edit-&-resubmit guard; a no-op when idle.
      if (
        !parseCloudScopedId(chatId) && useSessionsStore.getState().sessions[chatId]?.status === "streaming"
      ) {
        try {
          await sessions.cancel(chatId);
        } catch {
          /* best-effort — proceed with the reset regardless */
        }
      }
      const res = await turnReset({ chatId, turnId, mode: resetFiles ? "filesAndTranscript" : "transcriptOnly" });
      if (!action.isCurrent()) return;
      if (!res) {
        sayInCorner({ red: true, title: "Chat not reset", more: "Zeros is still connecting" }, () => toast.error("Couldn’t reset — engine unavailable."));
        return;
      }
      if (resetFiles && folder && res.applied.length) triggerGitRefresh(folder);
      // This turn's row and every later one just changed (truncated / restored
      // files), so no cached row survives the reset.
      invalidateTurnRows();
      // Reflect the rollback immediately on THIS device. turns.reset already
      // truncated the chat's messages in SQLite; this is the in-memory half
      // (the same primitive the edit-&-resubmit flow uses). Without it the
      // turn-owning renderer keeps showing the now-deleted turns, its footer
      // lingers, and a second reset would hit "unknown turn". The global toast
      // below survives this footer unmounting.
      useSessionsStore.getState().truncateMessagesFromInMemory(chatId, turnId);
      const restored = res.applied.length;
      const conflicts = res.conflicts.length;
      const skipped = res.skipped.length;
      // Undo is always offered — it restores the transcript even when there was
      // no file snapshot to revert (e.g. a non-git chat).
      const undo = res.resetId
        ? { label: "Undo", onClick: () => void doUndo(res.resetId) }
        : undefined;
      if (conflicts > 0 || skipped > 0) {
        warnResetFiles(res, undo);
      } else {
        sayInCorner({ sign: RotateCcw, title: "Chat reset", more: restored > 0 ? `${restored} ${restored === 1 ? "file" : "files"} put back` : undefined, also: undo }, () => toast.success(
          restored > 0
            ? `Reset chat — ${restored} file${restored === 1 ? "" : "s"} restored`
            : "Reset chat",
          { action: undo },
        ));
      }
    } catch (err) {
      if (!action.isCurrent()) return;
      sayInCorner({ red: true, title: "Chat not reset", details: err instanceof Error ? err.message : undefined }, () => toast.error("Couldn’t reset the chat", {
        description: err instanceof Error ? err.message : String(err),
      }));
    } finally {
      action.dispose();
      setResetting(false);
    }
  }, [chatId, turnId, folder, resetting, resettable, resetFiles, doUndo, sessions]);

  // While the turn is still streaming, render nothing: the working group's
  // ActivityShimmer already shows the live elapsed timer (grey, text-fg2) at the
  // tail. A second timer here would duplicate it.
  // The footer appears once the turn settles.
  if (live) return null;
  const durationStart = presentation?.startedAt ?? turn?.startedAt ?? startedAt;
  const durationMs = presentation ? Math.max(0, presentation.endedAt - durationStart) : turnFooterDuration(turn, events, startedAt);
  // File changes are deliberately disk-authoritative. A rendered tool call is a
  // proposal, not proof that anything landed (permission may be denied, a tool
  // may fail, or an edit may be a no-op). Only the engine's persisted
  // pre/post-snapshot diff may produce a row. Missing records show no card.
  const files = readOnly ? [] : turnFooterFiles(turn);
  const additions = files.reduce((sum, file) => sum + file.additions, 0);
  const deletions = files.reduce((sum, file) => sum + file.deletions, 0);
  const recovered = turnFailureRecovered(events, turnId);
  const localInterruption = !live && !recovered && (failure || !isLastTurn) &&
    latestTerminalNotice(events, turnId)?.id.startsWith(LOCAL_INTERRUPTION_PREFIX);
  const cardFailure = turnFailureForCard({
    // A reconnect can load the startup notice while this window already shows the failure.
    events: localInterruption && failure ? [] : events,
    turnId,
    fallback: failure,
    provider,
    recoveryFailure,
    live,
    retrying,
    status: presentation?.status ?? receiptState ?? turn?.status,
    stopReason: fallbackStopReason ?? turn?.stopReason,
  });
  // A failure card belongs to the latest turn; older turns keep one line.
  const settledFailure = settledTurnFailurePresentation(cardFailure, !!isLastTurn || durablePrompt);
  const footerTurn = presentation ? { status: presentation.status, stopReason: presentation.stopReason ?? null, stopCause: presentation.stopCause } : turn;
  const commandCompletionLabel = !retrying && !turn?.usage &&
    (!turn?.agentId || turn.agentId === "opencode") &&
    (!footerTurn || footerTurn.status === "completed" && (!footerTurn.stopReason || footerTurn.stopReason === "end_turn")) &&
    (!fallbackStopReason || fallbackStopReason === "end_turn")
    ? openCodeCommandCompletionLabel(events, turnId)
    : undefined;
  // The worker can cancel the provider call during sleep while preserving the review.
  const parkedCancellation = isInterruptedTurn(footerTurn, fallbackStopReason) &&
    presentation?.source !== "stop" && readParkedCloudPlan(folder ?? null, events);
  const interruption = recordedSummary?.remoteInterruption;
  const remote = interruption && parseRemoteScopedId(chatId);
  const statusLabel = remote || parkedCancellation ? null : turnFooterStatusLabel(
    footerTurn,
    fallbackStopReason,
    fallbackStatusLabel ?? (localInterruption && settledFailure.label ? "AGENT STOPPED" : settledFailure.label),
    retrying,
    recovered,
  );
  // Cursor Local continues its own saved turn (resumeTurn) when Retry
  // follows a turn that already did work; other providers resend.
  const continueTurn = !!settledFailure.card && agentFamily(turn?.agentId ?? provider ?? null) === "cursor" &&
    !isCloudWorkspace(folder ?? undefined) && turnProducedWork(events);
  // A full context ends the last turn with one recovery card instead of the
  // failure card or the PROMPT TOO LONG pill.
  const contextFull = !readOnly && !!isLastTurn && !retrying && (!!onCompactAndRetry || !!onRetry) &&
    contextFullEnding([footerTurn?.stopReason, fallbackStopReason], cardFailure);
  // The below-footer Continue row (last turn only).
  const continueReason =
    !readOnly && isLastTurn && onContinue
      ? continuableStopReason(turn, fallbackStopReason)
      : null;
  const footer = (
    <>
      {nextChat && (
        <TurnEnding chatId={chatId} turnId={turnId} folder={folder} events={events} prompt={prompt} turn={turn} agentId={provider} active={surfaceActive && !provisional}
          reads={readOnly || provisional} last={!!isLastTurn} live={live} retrying={retrying} failure={failure ?? null} recoveryFailure={recoveryFailure} signIn={signIn}
          durablePrompt={durablePrompt} receiptState={receiptState} presentation={presentation} fallbackStopReason={fallbackStopReason} interruption={interruption}
          onRetry={onRetry} onRetryNewChat={onRetryNewChat} onCompactAndRetry={onCompactAndRetry} onStartNewSession={onStartNewSession} onChooseModel={onChooseModel} onContinue={onContinue} />
      )}
      {!nextChat && remote && interruption && (
        <RemoteInterruptionNotice key={turnId} chatId={chatId} turnId={turnId} target={remote} interruption={interruption}
          provider={provider} active={surfaceActive && !provisional} last={!!isLastTurn} />
      )}
      {!nextChat && !remote && settledFailure.card && !contextFull && (
        <LimitAwareFailureCard
          resumeChatId={isLastTurn ? chatId : undefined}
          failure={settledFailure.card}
          providerName={providerName}
          folder={folder}
          onRetry={!readOnly && (isLastTurn || durablePrompt) ? onRetry : undefined}
          onRetryNewChat={!readOnly && isLastTurn ? onRetryNewChat : undefined}
          onRetryNewChatIntent={onRetryNewChatIntent}
          onReconnect={!readOnly && isLastTurn ? onReconnect : undefined}
          onStartNewSession={!readOnly && isLastTurn ? onStartNewSession : undefined}
          onChooseModel={!readOnly && isLastTurn ? onChooseModel : undefined}
          continueTurn={continueTurn}
        />
      )}
      <div className="mt-1 flex flex-wrap items-center gap-x-0.5 gap-y-1.5 text-xs">
        {!nextChat && statusLabel && !settledFailure.card && !contextFull && (
          <div className="basis-full">
            <Badge variant="outline">{statusLabel}</Badge>
          </div>
        )}
        {!nextChat && commandCompletionLabel && !statusLabel && !settledFailure.card && (
          <div className="text-fg2 min-w-0 basis-full" role="status">
            <AgentNoticeText message={commandCompletionLabel} />
          </div>
        )}
        <div data-turn-footer-actions="" className={cn("flex shrink-0 items-center gap-x-0.5", !isLastTurn && OLDER_TURN_ACTIONS_REVEAL)}>
          <TurnUsageCard agentId={turn?.agentId} usage={turn?.usage} run={turn?.run}
            startedAt={durationStart} endedAt={durationStart + durationMs}
            durationMs={durationMs} enabled={surfaceActive && !provisional} />
          <Tooltip label={copied ? "Copied" : "Copy output"}>
            <IconButton
              type="button"
              onClick={onCopy}
              disabled={!outputText}
              label={copied ? "Copied" : "Copy output"}
              className={cn("flex shrink-0", !outputText && "cursor-default")}
            >
              {copied ? <Check strokeWidth={2} /> : <Copy strokeWidth={2} />}
            </IconButton>
          </Tooltip>
          {!readOnly && onSideChat && (
            <Tooltip label="Side chat from here">
              <IconButton
                type="button"
                onClick={onSideChat}
                onPointerEnter={onSideChatIntent}
                onFocus={onSideChatIntent}
                disabled={live}
                label="Side chat from here"
                className="flex shrink-0"
              >
                <MessageCircle strokeWidth={2} />
              </IconButton>
            </Tooltip>
          )}
          {resettable && (onFork || turnId) && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <IconButton
                  type="button"
                  label="Turn actions"
                  className="flex shrink-0"
                >
                  <MoreHorizontal strokeWidth={2} />
                </IconButton>
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="start"
                className="w-52"
                onCloseAutoFocus={(event) => {
                  if (!forkSelectedRef.current) return;
                  forkSelectedRef.current = false;
                  // The trigger belongs to the source tab, which the fork action
                  // just hid. Keep Radix from returning focus to that inert tree;
                  // the freshly active chat owns the next composer focus pass.
                  event.preventDefault();
                }}
              >
                {onFork && (
                  <DropdownMenuItem
                    disabled={!forkEnabled}
                    onPointerEnter={onForkIntent}
                    onFocus={onForkIntent}
                    onSelect={() => {
                      forkSelectedRef.current = true;
                      onFork();
                    }}
                  >
                    <GitFork className="size-3.5" />
                    Fork to new tab
                  </DropdownMenuItem>
                )}
                {onFork && promptId && <ForkToWorkspaceItem chatId={chatId} promptId={promptId} />}
                {turnId && (
                  <DropdownMenuItem
                    disabled={resetting}
                    onSelect={() => {
                      // Defer so the menu finishes closing (and returns focus) before
                      // the dialog mounts and traps focus — avoids the Radix
                      // menu→dialog race that would otherwise dismiss the dialog.
                      window.setTimeout(() => {
                        setResetFiles(false);
                        setResetScope(filesFromTurnOnward(chatId, turnId,
                          useSessionsStore.getState().sessions[chatId]?.messages ?? []));
                        setConfirmOpen(true);
                      }, 0);
                    }}
                  >
                    <RotateCcw className="size-3.5" />
                    Reset chat
                  </DropdownMenuItem>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>
        {!isLastTurn && files.length > 0 && (
          <Button
            type="button"
            variant="ghost"
            size="compact"
            data-turn-changes-toggle
            aria-label={`${changesExpanded ? "Hide" : "Show"} turn changes, ${files.length} ${files.length === 1 ? "file" : "files"}, +${additions} −${deletions}`}
            aria-expanded={changesExpanded}
            aria-controls={changesId}
            onClick={() => setExpandedChangesKey(changesExpanded ? null : changesKey)}
            className="hover:bg-bg1-hover focus-visible:ring-accent h-5 shrink-0 rounded-sm px-1 py-0 font-normal tabular-nums focus-visible:ring-1"
          >
            <span className="text-green-text">+{additions}</span>
            <span className="text-red-text">−{deletions}</span>
          </Button>
        )}
      </div>
      {changesExpanded && files.length > 0 && turn && (
        <TurnChangesCard
          key={changesKey}
          id={changesId}
          files={files}
          chatId={chatId}
          turnId={turnId}
          workspaceId={turn.workspaceId}
          onOpen={onOpenTurnFile}
          onReview={() => openTurnChanges(turn)}
          onReviewIntent={() => warmTurnChanges(turn)}
          previewEnabled={surfaceActive && checkpoints}
        />
      )}

      {!nextChat && contextFull && (
        <ContextFullCard onCompactAndRetry={onCompactAndRetry} onRetry={onRetry} />
      )}

      {/* Turn-end action on its OWN row below the footer, only for the
        recoverable stops on the last turn. */}
      {!nextChat && continueReason && (
        <div className="mt-1.5 flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="secondary"
            size="compact"
            onClick={() => onContinue?.(continueReason)}
          >
            <Play strokeWidth={2} />
            Continue
          </Button>
          <span className="text-fg3 text-3xxs leading-4">
            {continueReason === "max_tokens"
              ? "Resumes in the same session with full context."
              : "Starts a new turn under a new cap."}
          </span>
        </div>
      )}

      {resettable && confirmOpen && (
        <Dialog open onOpenChange={(o) => !o && setConfirmOpen(false)}>
          <DialogContent
            className="max-w-md"
            onSubmitShortcut={() => void runReset()}
            submitDisabled={resetting}
          >
            <DialogHeader>
              <DialogTitle>Reset chat?</DialogTitle>
            </DialogHeader>
            <DialogBody>
              <DialogDescription>
                Removes this turn onward. You can undo.{rewinds && " Files stay as they are."}
              </DialogDescription>
              {!rewinds && <Checkbox
                className="mt-3"
                checked={resetFiles}
                disabled={resetting}
                onChange={() => setResetFiles((on) => !on)}
                label={resetFilesLabel(resetCount)}
                hint={resetScope.hint}
              />}
            </DialogBody>
            <DialogFooter>
              <Button
                variant="secondary"
                autoFocus
                onClick={() => setConfirmOpen(false)}
              >
                Cancel
              </Button>
              <Tooltip label="Reset chat" shortcut="⌘↩">
                <Button
                  variant="destructive"
                  onClick={runReset}
                  disabled={resetting}
                  aria-keyshortcuts="Meta+Enter Control+Enter"
                >
                  Reset chat
                </Button>
              </Tooltip>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </>
  );
  // `contents` keeps the cached row in the same layout as the live one.
  return provisional ? (
    <div className="contents" {...PROVISIONAL_FOOTER_ATTRIBUTES}>{footer}</div>
  ) : footer;
});
