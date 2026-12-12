// What an agent's Browser tab adds in the renderer: the approval card that
// points to the chat (3A), on the tab's card stack, and the control pill while
// the live page is parked under an overlay (the native pill parks with it).

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { History, MessageSquareOff } from "lucide-react";
import {
  agentControlName,
  browserControlBarCopy,
  type BrowserSessionState,
} from "@zeros/protocol/browser-tools";

import { nativeInvoke } from "../../platform/runtime";
import { openSession } from "../../state/open-session";
import { useWorkspaceDispatch } from "../../state/store";
import { Button } from "../../shared/ui";
import { EmptyState } from "../../shared/ui/layout/empty-state";
import { toast } from "../../shared/ui/primitives/elements";
import { AgentControlBar } from "../agent-control/agent-control-bar";
import { useAgentSessions } from "../agent/sessions-hooks";
import { BrowserBottomCardLayer } from "./browser-bottom-card";
import {
  browserConfirmationCategoryLabel,
  useBrowserConfirmation,
  type BrowserConfirmationEvent,
} from "./browser-confirmation-store";
import { useBrowserTabNoticeHost } from "./browser-frame-notices";
import {
  browserNoticeConversationHost,
  useBrowserNotice,
  useBrowserNoticeInset,
} from "./browser-notice-store";
import { useBrowserTabFeedback } from "./browser-tab-notices";

/** The agent's name on trusted chrome; "Agent" until the page names one. */
export function browserAgentDisplayName(
  activity: Pick<BrowserSessionState, "agent"> | null | undefined,
): string {
  return activity?.agent ? agentControlName(activity.agent) : "Agent";
}

function browserApprovalHost(origin: string): string {
  try {
    return new URL(origin).host || origin;
  } catch {
    return origin;
  }
}

/** "Claude wants to click “Continue”" over "Submitting information to an
 * external service · example.com". Host labels already phrased as a request
 * ("Allow …?") read as a plain wait instead. */
export function browserApprovalCardCopy(
  request: Pick<BrowserConfirmationEvent, "label" | "category" | "origin">,
  agentName: string,
): { title: string; description: string } {
  const label = request.label.trim().replace(/[?.]+$/u, "");
  const title =
    label && !/^allow\b/iu.test(label)
      ? `${agentName} wants to ${label.charAt(0).toLowerCase()}${label.slice(1)}`
      : `${agentName} is waiting for your approval`;
  const host = browserApprovalHost(request.origin);
  const category = browserConfirmationCategoryLabel(request.category);
  return {
    title,
    description: host ? `${category} · ${host}` : category,
  };
}

function toastError(message: string): void {
  toast.error(message);
}

/** Take over and Resume from trusted renderer chrome. Main answers with the
 * session's new state; `pending` covers the round trip. A failure goes to
 * `onError`: the tab's card stack inside a tab, a toast elsewhere. */
export function useBrowserTakeOver(
  browserSessionId: string | undefined,
  onError: (message: string) => void = toastError,
) {
  const [pending, setPending] = useState(false);
  const mounted = useRef(true);
  const reportError = useRef(onError);
  useEffect(() => {
    reportError.current = onError;
  });
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const settle = useCallback(
    (request: Promise<unknown>, failure: string) => {
      setPending(true);
      void request
        .catch(() => reportError.current(failure))
        .finally(() => {
          if (mounted.current) setPending(false);
        });
    },
    [],
  );
  // Literal command names: the preload allowlist check reads them.
  const takeOver = useCallback(() => {
    if (!browserSessionId) return;
    settle(
      nativeInvoke<boolean>("browser_session_take_over", { browserSessionId }),
      "Couldn’t take over the page.",
    );
  }, [browserSessionId, settle]);
  const resume = useCallback(() => {
    if (!browserSessionId) return;
    settle(
      nativeInvoke<boolean>("browser_session_resume", { browserSessionId }),
      "Couldn’t hand the page back.",
    );
  }, [browserSessionId, settle]);
  return { pending, takeOver, resume };
}

/** Whether trusted chrome names the agent on this page at all: it drives,
 * waits for approval, or the person has it paused. */
export function browserAgentChromeVisible(
  activity: BrowserSessionState | null | undefined,
): boolean {
  return Boolean(
    activity &&
      activity.status !== "closed" &&
      (activity.actor === "agent" || activity.paused),
  );
}

/** The space between the pill and the card stack above it. */
const PILL_GAP_PX = 8;

export const BROWSER_APPROVAL_NOTICE = "approval";

/** The tab's approval card, on its conversation's card stack, and, while the
 * live page is parked, its control pill at the bottom edge with the cards
 * above it. The stack has a band of its own below the page, so the approval
 * card no longer covers it. */
export function AgentBrowserTabCards({
  conversationId,
  activity,
  parked,
}: {
  conversationId: string;
  activity: BrowserSessionState | null;
  /** The native page is detached under an overlay, so its own pill is too. */
  parked: boolean;
}) {
  const dispatch = useWorkspaceDispatch();
  const sessions = useAgentSessions();
  const confirmation = useBrowserConfirmation(conversationId);
  const feedback = useBrowserTabFeedback();
  const browserSessionId =
    activity && activity.status !== "closed"
      ? activity.browserSessionId
      : undefined;
  const { pending, takeOver, resume } = useBrowserTakeOver(
    browserSessionId,
    feedback.error,
  );
  const [stopping, setStopping] = useState(false);
  const agentName = browserAgentDisplayName(activity);
  const approval =
    confirmation && confirmation.browserSessionId === browserSessionId
      ? confirmation
      : null;
  useBrowserNotice(
    browserNoticeConversationHost(conversationId),
    approval
      ? {
          id: BROWSER_APPROVAL_NOTICE,
          tone: "warn",
          ...browserApprovalCardCopy(approval, agentName),
          actions: [
            {
              label: "Open chat",
              onClick: () => openSession(dispatch, conversationId),
            },
          ],
          closable: false,
        }
      : null,
  );
  const showPill = parked && browserAgentChromeVisible(activity);
  const copy =
    showPill && activity
      ? browserControlBarCopy({
          agentName,
          state: activity,
          paused: activity.paused === true,
        })
      : null;
  const pillShown = copy !== null;
  const pillRef = useRef<HTMLDivElement | null>(null);
  const [pillHeight, setPillHeight] = useState(0);
  useLayoutEffect(() => {
    const pill = pillRef.current;
    if (!pillShown || !pill) {
      setPillHeight(0);
      return;
    }
    const measure = () => setPillHeight(Math.ceil(pill.getBoundingClientRect().height));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(pill);
    return () => observer.disconnect();
  }, [pillShown]);
  useBrowserNoticeInset(
    useBrowserTabNoticeHost(),
    pillShown && pillHeight > 0 ? pillHeight + PILL_GAP_PX : null,
  );
  if (!copy) return null;
  const stop = () => {
    if (!browserSessionId) return;
    setStopping(true);
    void sessions
      .stopBrowserUse(conversationId, browserSessionId)
      .catch(() => feedback.error("Couldn’t stop the agent."))
      .finally(() => setStopping(false));
  };
  return (
    <BrowserBottomCardLayer>
      <div ref={pillRef} className="flex max-w-full justify-center">
        <AgentControlBar
          variant="pill"
          className="pointer-events-auto"
          title={copy.title}
          detail={copy.detail}
          stopLabel={`Stop ${agentName}`}
          stopping={stopping}
          onStop={stop}
          waiting={copy.mode === "waiting"}
          takeOver={copy.takeOver ? { onTakeOver: takeOver, pending } : undefined}
          onResume={copy.mode === "paused" ? resume : undefined}
          resuming={pending}
        />
      </div>
    </BrowserBottomCardLayer>
  );
}

/** 10A: after a relaunch the agent's page is gone. The tab asks before it
 * opens the last address again instead of loading it on its own. */
export function AgentBrowserReopenPrompt({
  url,
  pending,
  onReopen,
}: {
  url: string;
  pending: boolean;
  onReopen: () => void;
}) {
  let host = url;
  try {
    host = new URL(url).host || url;
  } catch {
    // The caller passes a canonical address; keep it as written otherwise.
  }
  return (
    <EmptyState
      icon={History}
      title={`Reopen ${host}?`}
      action={
        <Button size="compact" variant="secondary" loading={pending} onClick={onReopen}>
          Reopen page
        </Button>
      }
    >
      The page closed when Zeros quit.
    </EmptyState>
  );
}

/** 11A: the chat that owns this tab was archived, so its browser can't
 * open again. A deleted chat's tab closes with it (the chat list prunes it),
 * and a tab whose chat is still loading or lives in the cloud keeps its usual
 * start page. */
export function AgentBrowserArchivedChat({ onClose }: { onClose: () => void }) {
  return (
    <EmptyState
      icon={MessageSquareOff}
      title="This chat was archived"
      action={
        <Button size="compact" variant="secondary" onClick={onClose}>
          Close tab
        </Button>
      }
    >
      Its browser can’t open again.
    </EmptyState>
  );
}

/** Whether the tab shows the archived-chat state: never over a live page. */
export function agentBrowserChatArchived(input: {
  hasPage: boolean;
  chat: { archived?: boolean } | undefined;
}): boolean {
  return !input.hasPage && input.chat?.archived === true;
}
