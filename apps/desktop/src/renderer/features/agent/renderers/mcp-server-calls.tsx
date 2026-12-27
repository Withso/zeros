// Consecutive calls to one MCP server fold into one row: the server, how many
// calls, and the first failure's reason. Opening it shows each call's row.

import { useMemo } from "react";
import { ChevronDown, ChevronRight, CircleX, Plug } from "lucide-react";

import { cn } from "@/renderer/shared/ui/cn";
import { ListRow } from "@/renderer/shared/ui/primitives/list-row";
import type { AgentMessage, AgentToolMessage } from "../use-agent-session";
import { useTurnDisclosure } from "../turn-disclosures";
import { useFindFold } from "../find/find-folds";
import { useShowAllSteps } from "../../settings/show-all-steps";
import { metaForEvent } from "./event-meta";
import { mcpErrorLine, type McpToolCall } from "./mcp-tool-presentation";
import { MessageView } from "./message-view";
import { TOOL_DESCRIPTION_FIT, ToolName } from "./tool-label";
import type { RendererContext } from "./types";

export interface McpServerRun { kind: "mcp-server"; id: string; call: McpToolCall; events: AgentToolMessage[] }

/** Folds runs of two or more consecutive calls to the same MCP server. Calls
 * in `keep` (awaiting the person) stay their own rows. */
export function foldMcpServerCalls<T extends { kind: string; id: string; event?: AgentMessage }>(
  items: readonly T[],
  keep: ReadonlySet<string>,
): Array<T | McpServerRun> {
  const out: Array<T | McpServerRun> = [];
  let run: { call: McpToolCall; items: T[] } | null = null;
  const flush = () => {
    if (!run) return;
    if (run.items.length < 2) out.push(...run.items);
    else out.push({ kind: "mcp-server", id: `mcp-server:${run.items[0]!.id}`, call: run.call,
      events: run.items.map((item) => item.event as AgentToolMessage) });
    run = null;
  };
  for (const item of items) {
    const event = item.kind === "event" ? item.event : undefined;
    const call = event?.kind === "tool" && !keep.has(event.id) ? metaForEvent(event).mcp : undefined;
    if (!call) { flush(); out.push(item); continue; }
    if (run && run.call.server !== call.server) flush();
    if (run) run.items.push(item);
    else run = { call, items: [item] };
  }
  flush();
  return out;
}

export function McpServerCalls({ run, ctx }: { run: McpServerRun; ctx: RendererContext }) {
  const [open, setOpen] = useTurnDisclosure<boolean>(run.events[0]!.id, "mcp-server", useShowAllSteps());
  useFindFold({ open, reveal: () => setOpen(true), holds: ({ path }) => run.events.some((event) => path.includes(event.id)) });
  const failed = run.events.filter((event) => event.status === "failed");
  const reason = failed.map(mcpErrorLine).find(Boolean) ?? null;
  const count = `${run.events.length} calls`;
  const nested = useMemo(() => ({ ...ctx, foldedMcpServer: run.call.server }), [ctx, run.call.server]);
  const Chevron = open ? ChevronDown : ChevronRight;
  const Icon = failed.length ? CircleX : Plug;
  return (
    <div className="max-w-full" data-mcp-server-calls={run.events.length}>
      <ListRow
        type="button"
        className="min-w-0 transition-colors"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        aria-label={[run.call.serverLabel, count, reason].filter(Boolean).join(", ")}
        aria-description={failed.length ? `${failed.length} failed` : undefined}
      >
        <Icon className={cn("size-3 shrink-0", failed.length ? "text-red-text" : "text-fg3")} aria-hidden="true" />
        <ToolName label={run.call.serverLabel} capped className="text-fg1" />
        <span className="text-fg2 shrink-0 text-xs tabular-nums">{count}</span>
        {reason ? <span className={cn("text-fg2 truncate text-xs", TOOL_DESCRIPTION_FIT)}>{reason}</span> : null}
        <Chevron className="text-fg3 size-3 shrink-0" aria-hidden="true" />
      </ListRow>
      {open ? (
        // The agent body's nesting: a rail on the icon column's centre.
        <div className="border-border2 mt-2 ml-1.5 flex min-w-0 flex-col gap-y-2 border-l pl-4">
          {run.events.map((event) => (
            <div key={event.id} className="empty:hidden">
              <MessageView message={event} ctx={nested} />
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}
