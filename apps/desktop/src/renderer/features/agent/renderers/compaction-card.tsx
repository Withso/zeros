// ──────────────────────────────────────────────────────────
// CompactionRecordCard — the compaction tool-call row
// ──────────────────────────────────────────────────────────
//
// Context compaction renders like any other thing the agent does — a line
// in the working stripe with exactly two states:
//
//   • running  — Stream-run (ZerosSpinner) + "Compacting.."
//   • settled  — lucide `CircleCheckBig` + "Context compacted" + a no-icon
//                "Done" StatusChip (same recipe as the question record's
//                ANSWERED chip: border1, mono 10px uppercase, over bg1)
//
// No banners, no colored pills, no third state — a failed compaction just
// settles the row and the normal error surfaces handle the rest. Codex
// streams both states from the `contextCompaction` item lifecycle; Claude's
// `compact_boundary` arrives at the boundary, so its row appears directly
// settled. Rendered ON TOP OF EventRow (same 12px icon cell + detail
// container as every tool row). The row never opens by itself: what the agent
// kept is there only for the person who expands it.
// ──────────────────────────────────────────────────────────

import { sayInCorner } from "../next/around/corner";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { Check, CircleCheckBig, CircleDot, CircleSlash, Copy } from "lucide-react";
import { CLAUDE_COMPACTION_ID_PREFIX } from "@zeros/protocol/claude-compaction";

import { ZerosSpinner } from "@/renderer/shared/ui/loading";
import { copyToClipboardWithFallback } from "@/renderer/shared/lib/clipboard";
import { Badge, IconButton, Tooltip } from "@/renderer/shared/ui/primitives";
import { toast } from "@/renderer/shared/ui/primitives/elements";
import { cn } from "@/renderer/shared/ui/cn";
import { DETAIL_BODY_CLS } from "./tool-detail-surface";

import type { AgentToolMessage } from "../use-agent-session";
import type { Renderer } from "./types";
import { EventRow, type EventMeta } from "./event-row";
import { renderDetail } from "./event-row-renderer";
import { renderMarkdown } from "../markdown";
import { LocalLinkHtml } from "../local-links/text";

/** Leading indicator for the live compaction row — Stream-run at
 *  the row-icon size (12px), slotted through EventMeta's Icon. Compaction
 *  is infrastructure loading, not the agent producing output, so it takes
 *  the default logo variant (not the agent wave). */
function CompactingIcon({ className }: { className?: string }) {
  return <ZerosSpinner size={12} label="Compacting" className={className} />;
}

/** The record's status: the shared outline Badge, as the question record's. */
function DoneChip() {
  return <Badge variant="outline">Done</Badge>;
}

/** Optional detail: adapters may stamp rawInput with {trigger, preTokens}
 *  (Claude's compact_boundary carries both). Absent → generic tool details. */
function readDetail(
  input: unknown,
): { trigger?: string; preTokens?: number } | null {
  if (typeof input !== "object" || input === null) return null;
  const o = input as { trigger?: unknown; preTokens?: unknown };
  const trigger = typeof o.trigger === "string" ? o.trigger : undefined;
  const preTokens = typeof o.preTokens === "number" ? o.preTokens : undefined;
  return trigger || preTokens !== undefined ? { trigger, preTokens } : null;
}

/** A failed compaction's reason, stamped by the Claude translator from the
 *  CLI's compact_error ("Not enough messages to compact."). */
function readError(output: unknown): string | null {
  if (typeof output !== "object" || output === null) return null;
  const err = (output as { error?: unknown }).error;
  return typeof err === "string" && err.trim().length > 0 ? err : null;
}

function fmtTokens(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k` : String(n);
}

function textBlocks(content: AgentToolMessage["content"]): string[] {
  return (content ?? []).flatMap((item) =>
    item.type === "content" && item.content.type === "text" && item.content.text.trim() ? [item.content.text] : []);
}

/** What the row says, which find reads too. */
export function readCompaction(message: AgentToolMessage) {
  const running = message.status === "pending" || message.status === "in_progress";
  // A failed compaction (Claude compact_result:"failed" — e.g. "Not
  // enough messages to compact.") settles honestly: "Compaction failed",
  // no Done chip, the CLI's reason in the expandable detail. Still
  // neutral-toned — the failure costs nothing and the reason says why.
  const failed = message.status === "failed";
  const info = readDetail(message.rawInput);
  const fallback = !!message.rawOutput && typeof message.rawOutput === "object" &&
    (message.rawOutput as { fallback?: unknown }).fallback === true;
  // Another agent's text without a trigger or size keeps the generic detail.
  const claude = message.toolCallId.startsWith(CLAUDE_COMPACTION_ID_PREFIX);
  const blocks = message.status === "completed" && !fallback && (claude || info !== null) ? textBlocks(message.content) : [];
  const facts = running || failed || !info ? [] : [
    ...(info.trigger ? [{ name: "Trigger", value: info.trigger }] : []),
    ...(info.preTokens !== undefined ? [{ name: "Context before", value: `${fmtTokens(info.preTokens)} tokens` }] : []),
  ];
  return {
    running,
    failed,
    label: running ? "Compacting.." : failed ? "Compaction failed" : "Context compacted",
    facts,
    note: failed ? readError(message.rawOutput)
      : !running && fallback ? "Cursor saved a trimmed transcript because it could not generate a summary." : null,
    summary: blocks.length > 0 ? { label: claude ? "What Claude kept" : "What the agent kept", blocks } : null,
  };
}

export const compactionHtml = (block: string) => renderMarkdown(block, { breaks: true, images: false });

/** What the agent goes on with. Each saved block is its own Markdown. */
function CompactionSummary({ blocks, label, divided, workspaceCwd }: {
  blocks: string[];
  label: string;
  divided: boolean;
  workspaceCwd?: string | null;
}) {
  const html = useMemo(() => blocks.map(compactionHtml), [blocks]);
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | null>(null);
  useEffect(() => () => {
    if (timer.current) window.clearTimeout(timer.current);
  }, []);
  const copy = () => {
    void copyToClipboardWithFallback(blocks.join("\n\n")).then((ok) => {
      if (!ok) {
        sayInCorner({ red: true, title: "Summary not copied" }, () => toast.error("Couldn’t copy the summary"));
        return;
      }
      setCopied(true);
      if (timer.current) window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setCopied(false), 1500);
    });
  };
  return (
    <div className={cn(DETAIL_BODY_CLS, divided && "border-border1 border-t")}>
      <div className="flex items-center gap-2">
        <span className="text-fg3 min-w-0 flex-1 truncate">{label}</span>
        <Tooltip label={copied ? "Copied" : "Copy summary"}>
          <IconButton onClick={copy} label={copied ? "Copied" : "Copy summary"}>
            {copied ? <Check /> : <Copy />}
          </IconButton>
        </Tooltip>
      </div>
      {html.map((block, index) => (
        <LocalLinkHtml key={index} className="zeros-agent-md zeros-agent-md--compact" html={block} workspaceCwd={workspaceCwd} />
      ))}
    </div>
  );
}

export const CompactionRecordCard: Renderer<AgentToolMessage> = memo(
  function CompactionRecordCard({ message, ctx }) {
    const { running, failed, label, facts, note, summary } = useMemo(() => readCompaction(message), [message]);
    const meta: EventMeta = {
      Icon: running ? (ctx.offline ? CircleDot : CompactingIcon) : failed ? CircleSlash : CircleCheckBig,
      label,
      expandable: true,
    };
    const detail = facts.length > 0 || note ? (
      <div className={cn(DETAIL_BODY_CLS, !failed && "gap-0.5")}>
        {facts.map(({ name, value }) => (
          <div key={name}>
            <span className="text-fg3">{name}: </span>
            {value}
          </div>
        ))}
        {note && <div>{note}</div>}
      </div>
    ) : undefined;

    return (
      <EventRow
        message={message}
        ctx={ctx}
        meta={meta}
        detail={summary ? (
          <>
            {detail}
            <CompactionSummary
              {...summary}
              divided={detail !== undefined}
              workspaceCwd={ctx.attachmentCwd}
            />
          </>
        ) : detail ?? renderDetail(message, ctx)}
        trailingNode={running || failed ? null : <DoneChip />}
        // Never tint red: a failed compaction costs nothing — the row label
        // + detail carry the reason.
        toneOverride="ok"
      />
    );
  },
);
