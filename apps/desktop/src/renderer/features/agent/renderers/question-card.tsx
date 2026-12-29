// ──────────────────────────────────────────────────────────
// QuestionRecordCard — READ-ONLY transcript record of an ask
// ──────────────────────────────────────────────────────────
//
// Claude AskUserQuestion (and future ask-user tools) still emit a tool_call
// into the timeline. This card is the READ-ONLY record of it, with four
// states:
//
//   • AWAITING RESPONSE — the question is still queued (matched through
//     nativeToolCallId / toolCallId against ctx.pendingQuestionToolCallIds).
//     A plain row, NOT expandable: the only interactive surface is the
//     composer-slot card, and previewing the questions here would duplicate
//     it.
//   • ANSWERED — the user submitted. Expandable; the body pairs each question
//     with the user's answer (options are not re-listed).
//   • SKIPPED — dismissed or timed out; the agent proceeded with its default.
//     Expandable; the body shows the questions + their options so the record
//     of what was asked survives, with no phantom answer.
//   • STOPPED — the agent was stopped with the question open. Expands as
//     SKIPPED does.
//
// Rendered ON TOP OF EventRow (2026-07-04 consistency pass): same 12px icon
// cell with the hover +/- swap, same 14px label tier, same expanded-detail
// container (`bg-bg2/60` rounded box) as every other tool row — the question
// record must not read as a different surface.
//
// The INTERACTIVE surface is separate: a composer-slot <QuestionCard>
// (apps/desktop/src/renderer/features/agent/question-card.tsx) driven by the
// blocking QuestionRequest.
// ──────────────────────────────────────────────────────────

import { memo, useMemo } from "react";
import { CircleX, Clock, MessageSquare, SkipForward, Square } from "lucide-react";
import { Badge } from "@/renderer/shared/ui/primitives";
import { cn } from "@/renderer/shared/ui/cn";
import { DETAIL_BODY_CLS } from "./tool-detail-surface";
import { QuestionMarkdown } from "../question-markdown";

import type { AgentToolMessage } from "../use-agent-session";
import type { Renderer } from "./types";
import { readQuestionStamp } from "../sessions-store";
import { EventRow, type EventMeta } from "./event-row";

interface ParsedOption {
  label: string;
  description?: string;
}

interface ParsedQuestion {
  question: string;
  options: ParsedOption[];
}

/** The status chip next to the "User input" label — same recipe as the
 *  composer-card chip (mono, uppercase, bordered). */
function StatusChip({
  icon,
  children,
}: {
  icon?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <Badge variant="outline">
      {icon}
      {children}
    </Badge>
  );
}

export const QuestionRecordCard: Renderer<AgentToolMessage> = memo(
  function QuestionRecordCard({ message, ctx }) {
    const questions = useMemo(
      () => parseQuestions(message.rawInput),
      [message.rawInput],
    );

    // Durable resolution record: the answer/skip path stamps rawOutput (see
    // stampQuestionAnswer). Null while awaiting / for legacy records.
    const stamp = readQuestionStamp(message.rawOutput);

    // Still queued → the composer card owns answering. This row retains the
    // question and options for read-only inspection. The pending set holds
    // the VENDOR's id (QuestionRequest.toolCallId), which matches this row's
    // nativeToolCallId; toolCallId is checked too for adapters where the two
    // are the same id.
    const awaiting =
      !stamp &&
      ((!!message.toolCallId &&
        ctx.pendingQuestionToolCallIds.has(message.toolCallId)) ||
        (!!message.nativeToolCallId &&
          ctx.pendingQuestionToolCallIds.has(message.nativeToolCallId)));

    const meta: EventMeta = {
      Icon: MessageSquare,
      label: "User input",
      expandable: true,
    };

    const chip = awaiting ? (
      <StatusChip icon={<Clock className="size-2.5" aria-hidden="true" />}>
        Awaiting response
      </StatusChip>
    ) : stamp?.outcome === "answered" ? (
      <StatusChip>Answered</StatusChip>
    ) : stamp?.outcome === "declined" ? (
      <StatusChip icon={<CircleX className="size-2.5" aria-hidden="true" />}>
        Declined
      </StatusChip>
    ) : stamp?.stopped ? (
      <StatusChip icon={<Square className="size-2.5" aria-hidden="true" />}>
        Stopped
      </StatusChip>
    ) : stamp?.outcome === "skipped" ? (
      <StatusChip
        icon={<SkipForward className="size-2.5" aria-hidden="true" />}
      >
        Skipped
      </StatusChip>
    ) : null;

    // The detail body — the shared plain body inside the one detail card.
    const detail = (
      <div className={cn(DETAIL_BODY_CLS, "gap-3")}>
        {stamp?.outcome === "skipped" && stamp.summary ? (
          <div className="text-fg3 text-xs">{stamp.summary}</div>
        ) : null}
        {stamp?.outcome === "answered" ? (
          // Question ↔ answer pairs only — no scope tags, no option list.
          (stamp.answers && stamp.answers.length > 0
            ? stamp.answers
            : questions.map((q) => ({ prompt: q.question, value: "" }))
          ).map((a, i) => (
            <div key={i} className="flex flex-col gap-0.5">
              <QuestionMarkdown text={a.prompt} className="text-fg1" workspaceCwd={ctx.attachmentCwd} />
              {a.value ? (
                <div className="text-fg2">
                  <span data-find-skip="" className="text-fg3">Answered: </span>
                  {a.value}
                </div>
              ) : null}
            </div>
          ))
        ) : questions.length === 0 ? (
          <div data-find-skip="" className="text-fg2 text-xs">
            The agent asked a question here.
          </div>
        ) : (
          // Skipped (or a legacy un-stamped record): what was asked —
          // questions + options, no answers.
          questions.map((q, i) => (
            <div key={i} className="flex flex-col gap-1">
              <QuestionMarkdown text={q.question} className="text-fg1" workspaceCwd={ctx.attachmentCwd} />
              {q.options.length > 0 ? (
                <ul className="flex flex-col gap-0.5 pl-1">
                  {q.options.map((o, oi) => (
                    <li key={oi} className="text-fg2 text-xs">
                      <span data-find-skip="" className="text-fg3 mr-1.5 font-mono">
                        {oi + 1}
                      </span>
                      {o.label}
                      {o.description ? (
                        <span className="text-fg3"> — {o.description}</span>
                      ) : null}
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          ))
        )}
      </div>
    );

    return (
      <EventRow
        message={message}
        ctx={ctx}
        meta={meta}
        detail={detail}
        trailingNode={chip}
        // The tool status is "failed" for Claude (the answer rides a deny
        // tool_result — a delivery mechanism, not an error); never tint the
        // question record red.
        toneOverride="ok"
      />
    );
  },
);

export function parseQuestions(input: unknown): ParsedQuestion[] {
  if (!isObj(input)) return [];
  const arr = Array.isArray(input.questions) ? input.questions : null;
  if (!arr) return [];
  const out: ParsedQuestion[] = [];
  for (const q of arr) {
    if (!isObj(q)) continue;
    const text = typeof q.question === "string" ? q.question : null;
    if (!text) continue;
    const options: ParsedOption[] = Array.isArray(q.options)
      ? q.options.flatMap((o: unknown) => {
          if (typeof o === "string") return [{ label: o }];
          if (isObj(o) && typeof o.label === "string") {
            return [
              {
                label: o.label,
                description:
                  typeof o.description === "string" ? o.description : undefined,
              },
            ];
          }
          return [];
        })
      : [];
    out.push({ question: text, options });
  }
  return out;
}

function isObj(x: unknown): x is Record<string, unknown> {
  return !!x && typeof x === "object" && !Array.isArray(x);
}
