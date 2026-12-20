// A turn that ended because the chat no longer fits the model's context, with
// its real footer: Compact & retry where the agent can compact, Retry alone
// where it cannot, and a compaction that fails. No provider IO.
import "../../../../../styles/zeros-tokens.css";
import "../../../../../styles/semantic-tokens.css";
import "../../../../../styles/globals.css";
import { useMemo, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import type { AgentMessage } from "@zeros/protocol/agent-messages";
import { TurnEventList } from "../features/agent/turn-event-list";
import { TurnFooter } from "../features/agent/turn-footer";
import { ActionsCtx } from "../features/agent/sessions-context";
import type { RendererContext } from "../features/agent/renderers/types";
import { TooltipProvider } from "../shared/ui/primitives/tooltip";

const NOW = Date.now();
const ago = (ms: number) => NOW - ms;
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const events: AgentMessage[] = [
  { kind: "text", id: "m1", role: "agent", text: "Reading the logs, oldest first.", createdAt: ago(190_000), phase: "commentary" },
  { kind: "tool", id: "r1", toolCallId: "r1", title: "Read", toolKind: "read", status: "completed", rawInput: { path: "logs/2026-12-01.log" },
    rawOutput: [{ type: "text", text: "…" }], createdAt: ago(185_000), updatedAt: ago(184_000), settledAt: ago(184_000) },
  { kind: "tool", id: "r2", toolCallId: "r2", title: "Read", toolKind: "read", status: "completed", rawInput: { path: "logs/2026-12-02.log" },
    rawOutput: [{ type: "text", text: "…" }], createdAt: ago(120_000), updatedAt: ago(119_000), settledAt: ago(119_000) },
];

const context: RendererContext = {
  isStreaming: false, lastMessageId: null, activeTurnStartedAt: 1, editBaselines: new Map(), pendingPermission: null,
  pendingQuestionToolCallIds: new Set(), chatId: null, setMode: null, subagentChildren: new Map(),
  respondToQuestion: () => {}, respondToPermission: () => {}, retrySafetyReview: async () => {}, recordPolicy: () => {}, editAndResubmit: () => {},
};

function Frame({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <figure id={id} data-frame="" className="border-border2 bg-bg1 m-0 flex w-[680px] flex-col gap-3 rounded-lg border p-5">
      <figcaption className="text-fg3 text-3xxs">{title}</figcaption>
      <div className="flex w-[640px] flex-col">{children}</div>
    </figure>
  );
}

function FullTurn({ id, compact, failCompaction = false }: { id: string; compact: boolean; failCompaction?: boolean }) {
  const ctx = useMemo<RendererContext>(() => ({ ...context, chatId: `context-full-${id}` }), [id]);
  const compactAndRetry = async () => {
    await wait(1_500);
    if (failCompaction) throw new Error("Not enough messages to compact.");
  };
  return (
    <ActionsCtx.Provider value={{} as never}>
      <TurnEventList events={events} isActive isStreaming={false} activityStartedAt={ago(190_000)} ctx={ctx}
        footer={<TurnFooter chatId={`context-full-${id}`} turnId={`full-${id}`} threadTailKey={`full-${id}`} events={events}
          startedAt={ago(190_000)} live={false} isLastTurn fallbackStopReason="prompt_too_long"
          onRetry={() => wait(1_500)} onCompactAndRetry={compact ? compactAndRetry : undefined} />} />
    </ActionsCtx.Provider>
  );
}

function Harness() {
  return (
    <TooltipProvider delayDuration={100}>
      <main data-Zeros-root="" className="bg-bg1 text-fg1 flex min-h-screen flex-wrap content-start gap-4 p-6">
        <Frame id="compact" title="Claude or Codex: compaction, then the same turn again"><FullTurn id="compact" compact /></Frame>
        <Frame id="retry" title="No compaction (Cursor in cloud): Retry"><FullTurn id="retry" compact={false} /></Frame>
        <Frame id="failed" title="A compaction that fails"><FullTurn id="failed" compact failCompaction /></Frame>
      </main>
    </TooltipProvider>
  );
}

createRoot(document.getElementById("root")!).render(<Harness />);
