import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ArrowRight } from "lucide-react";
import { agentControlName, isAgentControlFamily } from "@zeros/protocol/browser-tools";
import { Button } from "@/renderer/shared/ui/primitives/button";
import {
  AgentNotice,
  AgentNoticeText,
  agentNoticeAction,
} from "./agent-notice";
import { customBinaryNote, customBinarySettingsLabel, turnFailureDisplay, WORKSPACE_START_FAILED, type TurnFailure } from "./turn-failure";
import { isCloudWorkspace, parseCloudWorkspaceKey } from "../../platform/bridge/cloud-workspace-key";
import { cloudStartOperation, toastCloudLifecycleFailure } from "../../shell/cloud-workspace-stop";
import { cloudWorkspaceDocument, manageCloudWorkspace, subscribeCloudWorkspaces } from "../../state/cloud-workspace-catalog";
import { cloudStartFailureReason } from "../../state/cloud-wake-rules";
import { memberName, useOrganizationRoster } from "../../state/organization-roster";
import { openReassignDialog } from "../../platform/reassign-dialog-signal";
import { openClaudeTermsReview } from "./claude-terms-review";
import type { LimitResumeActions } from "./use-limit-resume";

/** 3B: whether this viewer may reassign the chat's cloud workspace (for a no-Creator refusal's action). */
function useCanReassign(folder: string | null | undefined, needed: boolean) {
  const target = needed ? parseCloudWorkspaceKey(folder ?? undefined) : null;
  const read = () => (target ? cloudWorkspaceDocument(target)?.sharing?.ownership?.canReassign === true : false);
  return { target, allowed: useSyncExternalStore(subscribeCloudWorkspaces, read, read) };
}

/** Creator pays: the cloud workspace's current Creator's name, only when a failure names the Creator. */
function useCreatorName(folder: string | null | undefined, needed: boolean): string | null {
  const target = needed ? parseCloudWorkspaceKey(folder ?? undefined) : null;
  const read = () => (target ? cloudWorkspaceDocument(target)?.ownerUserId ?? null : null);
  const creator = useSyncExternalStore(subscribeCloudWorkspaces, read, read);
  const roster = useOrganizationRoster(creator ? target?.organizationId : null, !!creator);
  return creator ? memberName(roster, creator) : null;
}

/** Local time of a provider reset: the clock today, the date otherwise. */
export function resetTimeLabel(at: number, now = Date.now()): string {
  const when = new Date(at);
  return when.toDateString() === new Date(now).toDateString()
    ? when.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
    : when.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/** True until `at`; one timer flips it, so the card re-renders once. */
function useBefore(at: number | undefined): boolean {
  const [before, setBefore] = useState(() => at !== undefined && at > Date.now());
  useEffect(() => {
    if (at === undefined || at <= Date.now()) { setBefore(false); return; }
    setBefore(true);
    // setTimeout overflows past 2^31-1 ms; a later reset re-arms on re-render.
    const timer = setTimeout(() => setBefore(at > Date.now()), Math.min(at - Date.now() + 50, 2_147_483_647));
    return () => clearTimeout(timer);
  }, [at]);
  return before;
}

export function TurnFailureCard({
  failure,
  providerName,
  readOnly = false,
  onRetry,
  onRetryNewChat,
  onRetryNewChatIntent,
  onReconnect,
  onStartNewSession,
  onChooseModel,
  resume,
  folder,
  continueTurn = false,
  outlined = false,
}: {
  failure: TurnFailure;
  /** Send the message again when its usage limit resets. */
  resume?: LimitResumeActions;
  /** Retry continues the provider's saved turn (Cursor Local) instead of
   *  resending: label it so, on the grey notice. */
  continueTurn?: boolean;
  /** In a Bot's conversation: the thin border of its cards, as wide as its words
   *  need, and no live region of its own. The log around it reads it out once. */
  outlined?: boolean;
  providerName?: string;
  /** The chat's workspace key. */
  folder?: string | null;
  readOnly?: boolean;
  onRetry?: () => Promise<void> | void;
  onRetryNewChat?: () => Promise<void> | void;
  onRetryNewChatIntent?: () => void;
  onReconnect?: (provider?: string) => void;
  onStartNewSession?: () => Promise<void> | void;
  onChooseModel?: () => void;
}) {
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [retryError, setRetryError] = useState<string | null>(null);
  const retry = async (action: () => Promise<void> | void) => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setRetryError(null);
    try {
      await action();
    } catch (error) {
      setRetryError(
        error instanceof Error
          ? error.message
          : "Could not retry. Please try again.",
      );
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };
  const reason = failure.cloud?.source === "provider" ? failure.cloud.reason : undefined;
  const tone = outlined ? "outline" : failure.tone ?? (continueTurn ? "neutral" : "accent");
  const action = agentNoticeAction(tone);
  const waiting = useBefore(failure.retryAt);
  const beforeReset = useBefore(failure.limitResetsAt);
  const creatorName = useCreatorName(folder, failure.cloud?.source === "provider" && failure.cloud.loginRequiredFrom === "creator");
  const reassignable = useCanReassign(folder, failure.kind === "creator-required" || (failure.cloud?.source === "provider" && failure.cloud.reason === "creator-required"));
  const localSignIn = failure.remedy === "sign-in" && !failure.cloud;
  const localProviderName = isAgentControlFamily(failure.provider) ? agentControlName(failure.provider) : providerName;
  const display = turnFailureDisplay(failure, creatorName, reassignable.allowed, localProviderName, isCloudWorkspace(folder));
  const target = failure.kind === WORKSPACE_START_FAILED ? parseCloudWorkspaceKey(folder) : null;
  const readWorkspace = () => target ? cloudWorkspaceDocument(target) : undefined;
  const workspace = useSyncExternalStore(subscribeCloudWorkspaces, readWorkspace, readWorkspace);
  const failed = workspace?.status === "failed" ? workspace : undefined;
  const retryAction = !readOnly && display.retry && (!failed || failed.capabilities.canStart) ? onRetry : undefined;
  const startAndRetry = async () => {
    if (!target || !failed || !retryAction) return;
    const operation = cloudStartOperation(failed);
    try {
      await manageCloudWorkspace(target, operation);
      // Recovery may finish an interrupted stop first. A newer Stop by a person wins over this send.
      const current = readWorkspace();
      if (!current?.capabilities.canWrite || (current.personStoppedAt ?? null) !== (failed.personStoppedAt ?? null)) return;
      if (!["waking", "provisioning", "setting_up", "ready", "busy", "stopping"].includes(current.status))
        throw new Error(current.error?.message ?? "Try again.");
    } catch (error) {
      toastCloudLifecycleFailure(operation, error);
      return;
    }
    await retryAction();
  };
  const resumeAction = retryAction && failure.limitResetsAt !== undefined && (beforeReset || resume?.waiting) ? resume : undefined;
  const newChatAction = !failed && !readOnly && failure.newChatAllowed && (!reason || reason === "session-expired")
    ? reason === "session-expired" ? onStartNewSession ?? onRetryNewChat : onRetryNewChat : undefined;
  const reconnectAction = !readOnly && display.reconnect ? onReconnect : undefined;
  const modelAction = !readOnly && (reason === "model-unavailable" || failure.remedy === "model" || failure.remedy === "vertex-model") ? onChooseModel : undefined;
  const binaryNote = customBinaryNote(failure, isCloudWorkspace(folder));
  const binaryProvider = binaryNote ? failure.customBinary?.provider : undefined;
  const binaryAction = !readOnly && binaryProvider && onReconnect ? () => onReconnect(binaryProvider) : undefined;
  const statusPage = readOnly ? undefined : failure.outage?.statusPage;
  // A cloud VM's terminal isn't the person's own Claude sign-in; offer the web.
  const termsAction = readOnly || !failure.terms ? undefined
    : failure.terms === "terminal" && folder && !isCloudWorkspace(folder) ? "terminal" : "web";
  // The turn lane (turn-event-list.tsx) stacks this card between the output
  // and the footer row with no gap, so it keeps an 8px margin of its own —
  // except as the lane's first child, where TurnContainer's gap-4 already
  // separates it from the prompt.
  return (
    <AgentNotice
      message={failed ? cloudStartFailureReason(failed) || (failed.capabilities.canStart
        ? "This workspace couldn't start. Start it to try again." : "This cloud workspace is unavailable.") : display.message}
      heading={failed ? "This message wasn't sent." : display.message === failure.message ? failure.title : undefined}
      data-turn-failure-card
      tone={tone}
      role={outlined ? undefined : "status"}
      className={outlined ? "w-fit max-w-7/8" : "my-2 first:mt-0"}
    >
      {binaryNote && <p className="text-fg2 m-0 mt-1 text-xs">{binaryNote}</p>}
      {resumeAction?.waiting ? <>
        <p className="text-fg2 m-0 mt-1 text-xs">Resumes at {resetTimeLabel(failure.limitResetsAt!)}. Keep Zeros open.</p>
        <div className="mt-1 flex flex-wrap items-center gap-3">
          <Button type="button" variant="ghost" onClick={resumeAction.cancel} className={action}>Cancel</Button>
        </div>
      </> : (retryAction || newChatAction || reconnectAction || modelAction || termsAction || binaryAction || statusPage || (!readOnly && display.reassign)) && (
        <div className="mt-1 flex flex-wrap items-center gap-3">
          {termsAction && <Button type="button" variant="ghost" disabled={busy}
            onClick={() => void retry(() => openClaudeTermsReview(termsAction, folder))} className={action}>
            {termsAction === "terminal" ? "Open in Terminal" : "Review on claude.ai"} <ArrowRight className="size-3.5" aria-hidden="true" />
          </Button>}
          {!readOnly && display.reassign && reassignable.target && <Button type="button" variant="ghost" disabled={busy}
            onClick={() => openReassignDialog(reassignable.target!)} className={action}>
            Reassign… <ArrowRight className="size-3.5" aria-hidden="true" />
          </Button>}
          {modelAction && <Button type="button" variant="ghost" disabled={busy}
            onClick={modelAction} className={action}>
            Choose another model <ArrowRight className="size-3.5" aria-hidden="true" />
          </Button>}
          {reconnectAction && <Button type="button" variant={localSignIn ? "primary" : "ghost"} disabled={busy}
            onClick={() => reconnectAction(failure.provider ?? (failure.cloud?.source === "provider" ? failure.cloud.provider : undefined))} className={localSignIn ? undefined : action}>
            {display.reconnectLabel}
            <ArrowRight className="size-3.5" aria-hidden="true" />
          </Button>}
          {resumeAction ? (
            <Button type="button" variant="ghost" disabled={busy} onClick={() => void retry(resumeAction.start)} className={action}>
              Resume at {resetTimeLabel(failure.limitResetsAt!)} <ArrowRight className="size-3.5" aria-hidden="true" />
            </Button>
          ) : retryAction && (
            <Button
              type="button"
              variant="ghost"
              disabled={busy || waiting}
              onClick={() => void retry(failed ? startAndRetry : retryAction)}
              className={reconnectAction || modelAction || termsAction ? "text-fg2 hover:bg-transparent hover:text-fg1 -mx-1.5 -mb-1" : action}
            >
              {failed ? "Start and send again" : waiting && failure.retryAt !== undefined ? `Retry at ${resetTimeLabel(failure.retryAt)}`
                : continueTurn ? "Continue turn" : "Retry"}{" "}
              <ArrowRight className="size-3.5" aria-hidden="true" />
            </Button>
          )}
          {newChatAction && (
            <Button
              type="button"
              variant="ghost"
              disabled={busy}
              onPointerEnter={onRetryNewChatIntent}
              onFocus={onRetryNewChatIntent}
              onClick={() => void retry(newChatAction)}
              className={action}
            >
              {reason === "session-expired" ? "Start a new session" : "Retry in new chat"}{" "}
              <ArrowRight className="size-3.5" aria-hidden="true" />
            </Button>
          )}
          {statusPage && (
            <Button asChild variant="ghost" className={action}>
              <a href={statusPage.url} target="_blank" rel="noopener noreferrer">
                Check {statusPage.company}’s status <ArrowRight className="size-3.5" aria-hidden="true" />
              </a>
            </Button>
          )}
          {binaryAction && (
            <Button type="button" variant="ghost" disabled={busy} onClick={binaryAction}
              className="text-fg2 hover:bg-transparent hover:text-fg1 -mx-1.5 -mb-1">
              {customBinarySettingsLabel(failure)} <ArrowRight className="size-3.5" aria-hidden="true" />
            </Button>
          )}
        </div>
      )}
      {!retryAction && (waiting || beforeReset) && <p className="text-fg2 m-0 mt-1 text-xs">
        Resets at {resetTimeLabel((beforeReset ? failure.limitResetsAt : failure.retryAt)!)}.
      </p>}
      {retryError && (!outlined || retryAction) && (
        <div role="alert" className="mt-2">
          <AgentNoticeText message={retryError} />
        </div>
      )}
    </AgentNotice>
  );
}
