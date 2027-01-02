// Stand-in for the shared contract (packages/protocol/src/automations.ts).
// Field names follow the automation.* operations, so it can be swapped for it.

export type RunState =
  | "waiting"
  | "working"
  | "needs_you"
  | "done"
  | "failed"
  | "stopped"
  | "missed"
  | "skipped";

export type StartedBy = "schedule" | "github" | "hand" | "agent";

/** Why a run never started or ended early, where a page words it by itself. */
export type RunReason = "run_before" | "by_you" | "off" | "asleep" | "closed";

/** What came out of a run, or what it is about. At most one. */
export type RunOutput =
  | { kind: "notification" }
  | { kind: "pull_request" | "comment"; number: number };

export interface AutomationRun {
  runId: string;
  automationId: string;
  automationName: string;
  state: RunState;
  /** The first line of the answer, the question it asks, or why it ended. */
  result?: string;
  reason?: RunReason;
  output?: RunOutput;
  startedBy: StartedBy;
  startedAt: string;
  endedAt?: string;
  sessionId?: string;
}

export interface AutomationPlace {
  id: string;
  kind: "mac" | "cloud" | "computer";
  name: string;
}

export interface Automation {
  id: string;
  /** Empty until it has one; the pages then say Untitled. */
  name: string;
  on: boolean;
  /** What starts it. Empty until one is chosen. */
  trigger: readonly ("schedule" | "github")[];
  /** The triggers in words. */
  starts?: string;
  place?: AutomationPlace;
  /** The newest run, or an older one that still waits for an answer. */
  lastRun?: AutomationRun;
  nextRun?: string;
  /** It turned itself off after three failures in a row. */
  offAfterFailures?: boolean;
  /** What keeps it from running, with the words of the button that helps. */
  blocked?: { message: string; fix?: string };
  /** What it still needs before it can be turned on. */
  missing?: readonly ("project" | "trigger" | "instructions")[];
  /** Only for the search. */
  model?: string;
  tools?: readonly string[];
}
