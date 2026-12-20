import { useEffect, useRef, useState } from "react";

import {
  browserSessionIsAgentActive,
  type BrowserSessionState,
} from "../../features/browser/browser-session-activity-store";

/** How long a Browser tab's check shows after its agent finishes. */
export const BROWSER_AGENT_DONE_MS = 2_000;

/** The glyph slot of a Browser tab pill: a yellow dot while the agent waits
 * for an approval, the agent's mark while it drives, a spinner while the page
 * loads, a check for a moment after the agent finishes, and otherwise the
 * page's favicon. */
export type BrowserTabPillMark = "waiting" | "agent" | "loading" | "done" | "page";

export function browserTabPillMark(input: {
  agentWorking: boolean;
  agentWaiting?: boolean;
  loading: boolean;
  agentDone: boolean;
}): BrowserTabPillMark {
  if (input.agentWorking && input.agentWaiting) return "waiting";
  if (input.agentWorking) return "agent";
  if (input.loading) return "loading";
  if (input.agentDone) return "done";
  return "page";
}

/** The agent's browser is held on an approval in the chat. */
export function browserSessionAwaitingApproval(
  activity: BrowserSessionState | null,
): boolean {
  return Boolean(
    browserSessionIsAgentActive(activity) &&
      activity?.status === "awaiting-confirmation",
  );
}

/** The agent handed the page back by finishing its browser session (the
 * `close` tool), not by Stop or by the page closing. */
export function browserAgentFinished(
  previous: BrowserSessionState | null,
  next: BrowserSessionState | null,
): boolean {
  return Boolean(
    previous &&
      next &&
      browserSessionIsAgentActive(previous) &&
      !browserSessionIsAgentActive(next) &&
      next.browserSessionId === previous.browserSessionId &&
      next.status !== "closed" &&
      next.tool === "close",
  );
}

/** True for BROWSER_AGENT_DONE_MS after the tab's agent finishes. */
export function useBrowserAgentDone(
  activity: BrowserSessionState | null,
): boolean {
  const previous = useRef(activity);
  const [done, setDone] = useState(false);
  useEffect(() => {
    const finished = browserAgentFinished(previous.current, activity);
    previous.current = activity;
    if (finished) setDone(true);
    else if (browserSessionIsAgentActive(activity) || !activity) setDone(false);
  }, [activity]);
  useEffect(() => {
    if (!done) return;
    const timer = setTimeout(() => setDone(false), BROWSER_AGENT_DONE_MS);
    return () => clearTimeout(timer);
  }, [done]);
  return done;
}
