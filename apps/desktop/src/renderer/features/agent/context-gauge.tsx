// ──────────────────────────────────────────────────────────
// ContextGauge — the context ring + breakdown popover
// ──────────────────────────────────────────────────────────
//
// One small ring beside Send, in every chat. It quietly fills as the
// conversation grows and has EXACTLY TWO visual states: calm `fg2` chrome its
// whole life, `red-text` at ≥90% — the
// "about to hit the wall" signal. No yellow, no green, no spinner; the
// compaction progress lives in the transcript row (CompactionRecordCard),
// not here. The arc animates on change so a post-compaction drop is
// visible motion.
//
// Click → the Context popover (standard bg3 recipe): title + fraction,
// one monochrome bar, "Free space" first, then per-category rows where
// the agent supplies them (Claude via getContextUsage; Codex Used/Free
// only), and a footer with the Compact-now action for agents that have a
// real compaction trigger.
//
// A reading without a confirmed window (a Cursor model Zeros has no size
// for) shows the used tokens and no percentage, on the empty track, rather
// than a made-up fill.
//
// The ring is ALWAYS present: before the first
// message it renders the empty track with "Send a message to see context
// usage." as tooltip + popover body — it never pops in and out of the
// toolbar. The no-data popover (pre-first-message) shows the message, no
// "Context" title and no footer, then the plan block (plan-usage.tsx), which
// never waits for a first message.
// ──────────────────────────────────────────────────────────

import { memo, useId, useMemo, useState } from "react";
import { ChevronRight } from "lucide-react";

import { cn } from "@/renderer/shared/ui/cn";
import {
  Button,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Tooltip,
} from "@/renderer/shared/ui/primitives";
import type { AgentUsage } from "./use-agent-session";
import { contextGaugeData, type ContextGaugeRow, type ContextGaugeServer } from "./context-usage";
import { PlanUsage } from "./plan-usage";

const RADIUS = 6;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS; // ≈ 37.70

/** 48200 → "48.2k", 1_000_000 → "1.0M", 900 → "900". */
export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 100_000) return `${Math.round(n / 1000)}k`;
  if (n >= 1_000) return `${(n / 1000).toFixed(1)}k`;
  return String(Math.max(0, Math.round(n)));
}

function ServerRow({ server }: { server: ContextGaugeServer }) {
  return (
    <div className="text-fg2 flex items-center justify-between gap-2 px-1.5 py-1 text-xs leading-4.5">
      <Tooltip label={server.name}>
        <span className="min-w-0 truncate">{server.name}</span>
      </Tooltip>
      <span className="shrink-0 font-mono tabular-nums">
        {(server.percentageTenths / 10).toFixed(1)}%
      </span>
    </div>
  );
}

function McpServersRow({ row }: { row: ContextGaugeRow & { servers: ContextGaugeServer[] } }) {
  const [expanded, setExpanded] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const serversId = useId(), moreId = useId();
  const remaining = row.servers.slice(3);
  const remainingPercentage = remaining.reduce((sum, server) => sum + server.percentageTenths, 0);
  return (
    <div>
      <Button
        variant="ghost"
        size="compact"
        className="hover:bg-bg3-hover text-fg2 w-full justify-between px-1.5 font-normal"
        aria-label="MCP servers"
        aria-expanded={expanded}
        aria-controls={serversId}
        onClick={() => setExpanded(value => !value)}
      >
        <span className="flex items-center gap-1">
          <ChevronRight aria-hidden="true" className={cn("size-3", expanded && "rotate-90")} />
          MCP servers
        </span>
        <span className="font-mono tabular-nums">{((row.percentageTenths ?? 0) / 10).toFixed(1)}%</span>
      </Button>
      {expanded && (
        <div id={serversId} className="pl-4">
          {row.servers.slice(0, 3).map(server => <ServerRow key={server.key} server={server} />)}
          {remaining.length > 0 && (
            <>
              {showAll && (
                <div id={moreId}>
                  {remaining.map(server => <ServerRow key={server.key} server={server} />)}
                </div>
              )}
              <Button
                variant="ghost"
                size="compact"
                className="hover:bg-bg3-hover text-fg2 w-full justify-between px-1.5 font-normal"
                aria-label={showAll ? "Show fewer MCP servers" : `${remaining.length} more MCP servers`}
                aria-expanded={showAll}
                aria-controls={moreId}
                onClick={() => setShowAll(value => !value)}
              >
                <span>{showAll ? "Show fewer" : `${remaining.length} more`}</span>
                {!showAll && <span className="font-mono tabular-nums">{(remainingPercentage / 10).toFixed(1)}%</span>}
              </Button>
            </>
          )}
        </div>
      )}
    </div>
  );
}

function Ring({
  fraction,
  disabled,
}: {
  fraction: number;
  disabled?: boolean;
}) {
  const clamped = Math.min(1, Math.max(0, fraction));
  const critical = clamped >= 0.9;
  return (
    <svg
      className="size-4 -rotate-90"
      viewBox="0 0 16 16"
      role="img"
      aria-label={
        disabled
          ? "Context usage unavailable"
          : `Context ${Math.round(clamped * 100)}% used`
      }
    >
      <circle
        cx="8"
        cy="8"
        r={RADIUS}
        fill="none"
        strokeWidth="2"
        className="stroke-border3"
      />
      {!disabled && (
        <circle
          cx="8"
          cy="8"
          r={RADIUS}
          fill="none"
          strokeWidth="2"
          strokeLinecap="round"
          strokeDasharray={`${clamped * CIRCUMFERENCE} ${CIRCUMFERENCE}`}
          className={cn(
            "transition-[stroke-dasharray] duration-slow ease-out",
            critical ? "stroke-red-text" : "stroke-fg2",
          )}
        />
      )}
    </svg>
  );
}

function CompactFooter({ onCompactNow, disabled }: { onCompactNow: () => void; disabled?: boolean }) {
  return (
    <div className="border-border2 mt-2 border-t pt-2">
      <Button
        variant="ghost"
        size="compact"
        disabled={disabled}
        onClick={onCompactNow}
        className="hover:bg-bg3-hover text-fg2 hover:text-fg1 w-full justify-start px-1.5"
      >
        Compact now
      </Button>
    </div>
  );
}

export interface ContextGaugeProps {
  /** Session token accounting (sessions-store). `size`/`used` come from
   *  usage_update; `categories` from Claude's getContextUsage. */
  usage: Pick<AgentUsage, "size" | "used" | "categories" | "autoCompactAt"> | null | undefined;
  /** Run a real compaction (Codex thread/compact/start; Claude /compact).
   *  Absent → no footer action (agent has no compaction trigger). */
  onCompactNow?: () => void;
  /** Disable the Compact-now action (e.g. while a turn is streaming — the
   *  gate mirrors the composer's own canSend). */
  compactDisabled?: boolean;
  /** The chat's agent: its plan block sits below Context (a local chat only;
   *  a cloud workspace runs on its own account, so it shows none). */
  planAgentId?: string | null;
}

export const ContextGauge = memo(function ContextGauge({
  usage,
  onCompactNow,
  compactDisabled,
  planAgentId,
}: ContextGaugeProps) {
  const [open, setOpen] = useState(false);
  const data = useMemo(() => contextGaugeData(usage), [usage]);

  // No usage yet (no message sent, or a freshly swapped session) invites
  // the first send. The ring stays put: it never pops in and out of the
  // toolbar.
  const noDataMessage = "Send a message to see context usage.";

  const fraction = data?.fraction ?? 0;
  const usedOnly = !data && usage?.size === 0 && typeof usage.used === "number" &&
    Number.isFinite(usage.used) && usage.used > 0 ? usage.used : null;
  const tooltip = data
    ? `Context · ${Math.round(Math.min(1, fraction) * 100)}% used`
    : usedOnly !== null ? `Context · ${formatTokens(usedOnly)} used` : noDataMessage;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip label={tooltip}>
        <PopoverTrigger asChild>
          <button
            type="button"
            aria-label={tooltip}
            className={cn(
              "hover:bg-selected-bg text-fg2 hover:text-fg1 flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md border-0 bg-transparent p-0 transition-colors",
              !data && usedOnly === null && "text-fg3",
            )}
          >
            <Ring fraction={fraction} disabled={!data} />
          </button>
        </PopoverTrigger>
      </Tooltip>
      {/* The shared 12px popover inset; every row's text starts 6px in. */}
      <PopoverContent align="end" side="top" className="w-75">
        {/* The pre-first-message popover carries the message and the plan — no
        "Context" title, no bar, no footer. */}
        {usedOnly !== null ? (
          <>
            <div className="flex items-baseline justify-between">
              <span className="text-fg1 text-xs leading-4.5 font-medium">Context</span>
              <span className="text-fg2 font-mono text-xs tabular-nums">{formatTokens(usedOnly)} used</span>
            </div>
            <PlanUsage agentId={planAgentId} open={open} />
            {onCompactNow && <CompactFooter onCompactNow={onCompactNow} disabled={compactDisabled} />}
          </>
        ) : data ? (
          <>
            <div className="flex items-baseline justify-between">
              <span className="text-fg1 text-xs leading-4.5 font-medium">Context</span>
              <span className="text-fg2 font-mono text-xs">
                {formatTokens(data.used)} / {formatTokens(data.size)}
              </span>
            </div>
            <div className="relative mt-2.5">
              <div className="bg-bg4 h-1.5 overflow-hidden rounded-full">
                <div
                  className="bg-fg1 h-full rounded-full transition-[width] duration-slow ease-out"
                  style={{ width: `${Math.min(100, fraction * 100)}%` }}
                />
              </div>
              {data.autoCompactAt !== undefined && (
                <span
                  aria-hidden="true"
                  data-auto-compact-mark
                  className="bg-fg2 absolute -top-0.5 h-2.5 w-px"
                  style={{ left: `${(data.autoCompactAt / data.size) * 100}%` }}
                />
              )}
            </div>
            <div className="mt-2 flex flex-col">
              {data.rows.map(r => r.servers ? (
                <McpServersRow key={r.id} row={{ ...r, servers: r.servers }} />
              ) : (
                <div
                  key={r.id ?? `${r.kind}:${r.name}`}
                  className="flex items-center justify-between px-1.5 py-1 text-xs leading-4.5"
                >
                  <span className="text-fg2">{r.name}</span>
                  <span
                    className={cn(
                      "font-mono text-xs tabular-nums",
                      r.kind === "free" ? "text-fg1" : "text-fg2",
                    )}
                  >
                    {`${((r.tokens / data.size) * 100).toFixed(1)}%`}
                  </span>
                </div>
              ))}
            </div>
            {data.autoCompactAt !== undefined && (
              <div className="flex items-center justify-between px-1.5 py-1 text-xs leading-4.5">
                <span className="text-fg2">Auto-compacts at</span>
                <span className="text-fg2 font-mono text-xs tabular-nums">{formatTokens(data.autoCompactAt)}</span>
              </div>
            )}
            <PlanUsage agentId={planAgentId} open={open} />
            {onCompactNow && <CompactFooter onCompactNow={onCompactNow} disabled={compactDisabled} />}
          </>
        ) : (
          <>
            <p className="text-fg2 text-xs leading-4.5">{noDataMessage}</p>
            <PlanUsage agentId={planAgentId} open={open} />
          </>
        )}
      </PopoverContent>
    </Popover>
  );
});
