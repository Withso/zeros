// Canonical, synthetic SDK projections; engine task-runs/subagent-ownership
// regressions verify the native sequences that produce these persisted records.
import { useState } from "react";
import type { AgentMessage, AgentToolMessage } from "@zeros/protocol/agent-messages";
import { CLAUDE_ORGANIZATION_STARTUP_MESSAGES } from "@zeros/protocol/claude-startup-notice";
import { TurnEventList } from "../features/agent/turn-event-list";
import { BackgroundTasksCard } from "../features/agent/background-task-activity";
import { BackgroundTaskRecord } from "../features/agent/renderers/background-task-record";
import { SubagentCard } from "../features/agent/renderers/tool-subagent";
import { EventRowRenderer } from "../features/agent/renderers/event-row-renderer";
import { AuthenticationNotice } from "../features/agent/authentication-notice";
import { authenticationFailureMessage } from "../features/agent/auth-prompt-recovery";
import { TurnFailureCard } from "../features/agent/turn-failure-card";
import { turnFailureForCard } from "../features/agent/turn-failure";
import { agentActivity } from "../features/agent/agent-activity";
import { BLANK } from "../features/agent/sessions-store";
import { ProviderConnectionDialog } from "../features/settings/provider-connection-dialog";
import type { RendererContext } from "../features/agent/renderers/types";
import { Button } from "../shared/ui/primitives/button";

const tool = (id: string, fields: Partial<AgentToolMessage>): AgentToolMessage => ({
  id: `tool-${id}`, toolCallId: id, kind: "tool", title: "Agent", toolKind: "subagent",
  status: "completed", createdAt: 1, updatedAt: 1, ...fields,
});
const organizationNotice = (code: keyof typeof CLAUDE_ORGANIZATION_STARTUP_MESSAGES): AgentMessage => ({
  id: code, kind: "error_notice", severity: "error", recoverable: false, createdAt: 1, code,
  // Native prose remains stored while the renderer chooses known reason copy.
  message: "Native organization settings service returned an error. Try to sign in.",
  turnFailure: { turnId: "startup-prompt", kind: code === "org_config_refused" ? "auth-required" : "protocol-error" },
});
const unavailable = organizationNotice("org_config_required_unavailable");
const refused = organizationNotice("org_config_refused");
const explore = tool("explore", {
  rawInput: { description: "Review the workspace", subagentType: "Explore", model: "inherit", effort: "low" },
  rawOutput: { subagentType: "Explore", resolvedModel: "claude-sonnet-5-5[1m]", effort: "high" },
});
const plan = tool("plan", {
  parentToolId: "explore", rawInput: { description: "Plan the migration", subagentType: "Plan", model: "claude-haiku-5-5", effort: "medium" },
});
const childRead = tool("child-read", {
  parentToolId: "plan", title: "Read", toolKind: "read", rawInput: { file_path: "src/router.ts" }, rawOutput: "export const routes = [];",
});

export function ClaudeRuntimeUiFixture({ ctx, connected, openProviderSettings }: {
  ctx: RendererContext;
  connected: boolean;
  openProviderSettings: (provider?: string) => void;
}) {
  const [startedAt] = useState(() => Date.now() - 52_000);
  const [retries, setRetries] = useState(0);
  const [signIns, setSignIns] = useState(0);
  const [connectionOpen, setConnectionOpen] = useState(false);
  const [recoveryLive, setRecoveryLive] = useState(true);
  const [openedChild, setOpenedChild] = useState<string | null>(null);
  const nestedCtx = { ...ctx, openChild: setOpenedChild, subagentChildren: new Map<string, AgentMessage[]>([
    ["explore", [plan]], ["plan", [childRead]],
  ]) };
  // A normalized resumed projection keeps the launch row and retained feed.
  const resumedCtx = { ...ctx, subagentChildren: new Map<string, AgentMessage[]>([
    ["explore", [{ ...childRead, parentToolId: "explore" }]],
  ]) };
  const background = (runOrdinal: number, status: AgentToolMessage["status"]): AgentToolMessage => tool("stable-background-task", {
    title: "Background Task", toolKind: "background_task", status, createdAt: startedAt, updatedAt: startedAt,
    rawInput: { taskId: "b7k2m9", name: "pnpm dev --watch", command: "pnpm dev --watch", runOrdinal },
    rawOutput: { status: status === "completed" ? "completed" : "running" },
  });
  const runStates = [
    { id: "background-run-1", label: "Run 1 · running", ordinal: 1, status: "in_progress" as const, waiting: true },
    { id: "background-run-finished", label: "Run 1 · finished", ordinal: 1, status: "completed" as const, waiting: false },
    { id: "background-run-2", label: "Run 2 · resumed", ordinal: 2, status: "in_progress" as const, waiting: true },
    { id: "background-run-late", label: "Late run 1 event", ordinal: 2, status: "in_progress" as const, waiting: true },
  ];
  const recoveryAgents = ["Inspect workspace files", "Review Design guidance", "Check UI behavior"].map((description, index) =>
    tool(`recovery-agent-${index}`, {
      status: "in_progress", rawInput: { description, subagent_type: "Explore" },
      rawOutput: { agentId: `recovery-child-${index}`, resolvedModel: "claude-sonnet-5-5", subagentType: "Explore" },
    }));
  const usage: AgentMessage = { id: "usage-before", messageId: "claude-feedback-usage-before", kind: "text", role: "agent",
    phase: "commentary", text: "Claude is nearing its usage limit.", createdAt: 2 };
  const recoveredEvents: AgentMessage[] = [
    { id: "retry-error", kind: "error_notice", severity: "error", recoverable: false, createdAt: 1,
      message: "Claude session expired mid-turn: No conversation found with session ID: missing-fixture",
      turnFailure: { turnId: "recovery-prompt", kind: "session-expired" } },
    usage,
    ...recoveryAgents,
    ...recoveryAgents.map((agent, index) => tool(`recovery-background-${index}`, {
      title: "Background Task", toolKind: "background_task", status: "in_progress",
      rawInput: { taskId: `recovery-child-${index}`, taskType: "local_agent", subagentType: "Explore" },
    })),
    { id: "recovered-report", kind: "text", role: "agent", phase: "final_answer", text: "The conversation continued. The three agents are checking the workspace.", createdAt: 4 },
    { id: "usage-reached", kind: "error_notice", severity: "warning", recoverable: true, createdAt: 5,
      code: "claude-rate-limit:five_hour", message: "Claude has reached its included usage limit. Extra usage is available." },
  ];
  const recoveredFailure = turnFailureForCard({ events: recoveredEvents, turnId: "recovery-prompt", status: "failed" });
  return (
    <div className="flex flex-col gap-6">
      <section id="claude-transcript-recovery" className="flex flex-col gap-3" aria-label="Transcript recovery">
        <h2 className="text-fg1 text-sm font-medium">Transcript recovery</h2>
        <AuthenticationNotice name="Claude Code" resolved onSignIn={() => {}} />
        <TurnEventList events={recoveredEvents} failureTurnId="recovery-prompt" isActive isStreaming={recoveryLive} showActivity={false} ctx={ctx}
          footer={recoveredFailure ? <TurnFailureCard failure={recoveredFailure} /> : null} />
        <Button variant="secondary" className="w-fit" onClick={() => setRecoveryLive(value => !value)}>
          {recoveryLive ? "Show settled recovery" : "Show live recovery"}
        </Button>
      </section>
      <MonitorActivityFixture ctx={ctx} startedAt={startedAt} />
      <section id="claude-bedrock-failure" aria-label="Bedrock credential recovery">
        <TurnFailureCard failure={turnFailureForCard({
          events: [], turnId: "bedrock-prompt", provider: "claude", status: "failed",
          fallback: { kind: "auth-required", stage: "prompt", agentId: "claude",
            message: "Amazon Bedrock: ExpiredTokenException: The security token included in the request is expired" },
        })!} onReconnect={openProviderSettings} onRetry={() => setRetries(count => count + 1)} />
      </section>
      {([
        ["sign-in", "auth-required", "Google Cloud credentials expired or invalid · API Error: 401 Request had invalid authentication credentials."],
        ["refusal", "protocol-error", "Google Cloud authentication failed · check GCP IAM permissions and Vertex AI model access · API Error: 403 This model requires data sharing to be enabled for your project."],
        ["model", "protocol-error", "The model claude-opus-5-6 is not available on your vertex deployment. Try --model to switch to claude-opus-5."],
      ] as const).map(([id, kind, message]) => (
        <section id={`claude-vertex-${id}`} key={id} aria-label={`Google Cloud ${id}`}>
          <TurnFailureCard failure={turnFailureForCard({
            events: [], turnId: "vertex-prompt", provider: "claude", status: "failed",
            fallback: { kind, stage: "prompt", agentId: "claude", message: `Google Cloud Vertex AI: ${message}` },
          })!} onReconnect={openProviderSettings} onChooseModel={() => {}} onRetry={() => setRetries(count => count + 1)} />
        </section>
      ))}
      <section className="flex flex-col gap-3" aria-label="Background task runs">
        <h2 className="text-fg1 text-sm font-medium">Background task runs</h2>
        <div className="grid gap-4 md:grid-cols-2">
          {runStates.map(state => (
            <div id={state.id} key={state.id} className="flex min-w-0 flex-col gap-2" data-task-row-id="stable-background-task">
              <span className="text-fg3 text-xs">{state.label}</span>
              <BackgroundTaskRecord message={background(state.ordinal, state.status)} ctx={ctx} />
              <TurnEventList events={[]} activityEvents={[background(state.ordinal, state.status)]} isActive isStreaming={false}
                activityStartedAt={startedAt} ctx={{ ...ctx, activeTurnStartedAt: startedAt }} />
              <BackgroundTasksCard waiting onStop={async () => {}}
                tasks={state.waiting ? [{ taskId: "b7k2m9", name: "pnpm dev --watch", startedAt, updatedAt: startedAt }] : []} />
            </div>
          ))}
        </div>
      </section>
      <section className="flex flex-col gap-3" aria-label="Claude agents">
        <h2 className="text-fg1 text-sm font-medium">Claude agents</h2>
        <div id="claude-agent-metadata"><SubagentCard message={explore} ctx={ctx} /></div>
        <div id="claude-agent-missing-metadata"><SubagentCard message={tool("missing", { rawInput: { description: "Inspect the source" } })} ctx={ctx} /></div>
        <div id="claude-agent-nested" data-opened-child={openedChild ?? undefined}><SubagentCard message={explore} ctx={nestedCtx} /></div>
        <div id="claude-agent-resumed"><SubagentCard message={{ ...explore, status: "in_progress" }} ctx={resumedCtx} /></div>
        <div id="claude-background-agent"><BackgroundTaskRecord message={tool("background-agent", {
          title: "Background Task", toolKind: "background_task", status: "in_progress",
          rawInput: { taskId: "agent-task", name: "Audit flaky tests", subagentType: "Explore" }, rawOutput: { status: "running" },
        })} ctx={ctx} /></div>
      </section>
      <section className="flex flex-col gap-3" aria-label="Claude startup notices">
        <h2 className="text-fg1 text-sm font-medium">Claude startup notices</h2>
        <div id="claude-org-unavailable"><TurnFailureCard failure={turnFailureForCard({ events: [unavailable], turnId: "startup-prompt", status: "failed" })!}
          onRetry={() => setRetries(count => count + 1)} onRetryNewChat={() => { throw new Error("Organization settings require retry in the same conversation"); }} /></div>
        <div id="claude-org-refused"><AuthenticationNotice name="Claude Code" message={authenticationFailureMessage([refused])}
          onSignIn={() => setSignIns(count => count + 1)} /></div>
        <Button id="claude-provider-connection" variant="secondary" onClick={() => setConnectionOpen(true)}>Show Claude connection</Button>
        <ProviderConnectionDialog provider="claude" name="Claude Code" open={connectionOpen} onOpenChange={setConnectionOpen}
          method="account" onMethodChange={() => {}} connected={connected} busy={false}>
          <span className="text-fg2 text-xs">{connected ? "Claude is connected." : "Connect Claude in Settings."}</span>
        </ProviderConnectionDialog>
        <output id="claude-startup-actions" className="sr-only">{JSON.stringify({ retries, signIns, connected })}</output>
      </section>
      <section id="claude-chrome-setup" className="flex flex-col gap-3" aria-label="Claude Chrome setup">
        <h2 className="text-fg1 text-sm font-medium">Claude Chrome setup</h2>
        <EventRowRenderer message={tool("chrome-setup", { title: "Chrome setup", toolKind: "other", rawInput: { reason: "Test checkout in your browser" }, rawOutput: { outcome: "not_now" } })} ctx={ctx} />
        <EventRowRenderer message={{ id: "chrome-notice", kind: "error_notice", createdAt: 1, severity: "warning", recoverable: true,
          code: "claude-chrome-setup", message: "Set up Claude in Chrome in Settings to let Claude use your browser." }} ctx={ctx} />
      </section>
    </div>
  );
}

function MonitorActivityFixture({ ctx, startedAt }: { ctx: RendererContext; startedAt: number }) {
  const [state, setState] = useState("two");
  const tasks = ["Checks", "Baseline comparison"].slice(0, state === "two" ? 2 : state === "one" ? 1 : 0)
    .map((name) => ({ taskId: name, name, startedAt, updatedAt: startedAt }));
  const activity = agentActivity({
    ...BLANK, agentId: "claude", status: "streaming", backgroundTasks: tasks,
    backgroundActivity: { state: state === "resumed" ? "running" : "idle", startedAt },
    waitingForBackgroundTasks: tasks.length > 0,
  });
  const states = [
    ["two", "Two checks running"], ["one", "One check running"],
    ["watcher", "Only watcher remains"], ["resumed", "Claude resumes"],
  ];
  return (
    <section id="claude-monitor-activity" className="flex flex-col gap-3" aria-label="Monitor activity" data-activity={activity ?? "idle"}>
      <h2 className="text-fg1 text-sm font-medium">Two checks and a passive watcher</h2>
      <div className="flex flex-wrap gap-2">
        {states.map(([value, label]) => <Button key={value} variant="secondary" aria-pressed={state === value} onClick={() => setState(value)}>{label}</Button>)}
      </div>
      <TurnEventList events={[{
        id: "monitor-report", kind: "text", role: "agent", phase: "final_answer", createdAt: startedAt,
        text: state === "two" ? "Two checks are running. I’ll report when they finish."
          : state === "one" ? "One check has finished. The remaining check is still running."
          : state === "watcher" ? "Both checks have finished." : "The watcher reported the results. I’m reviewing them.",
      }]} isActive isStreaming={activity === "running"} activityStartedAt={startedAt}
        ctx={{ ...ctx, activeTurnStartedAt: startedAt }} />
      <BackgroundTasksCard tasks={tasks} waiting={activity === "waiting"} onStop={async () => {}} />
    </section>
  );
}
