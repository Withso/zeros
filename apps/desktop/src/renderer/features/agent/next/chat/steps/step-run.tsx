// A run of steps. Two lines or more are folded into one that says only how long
// it took, and in red how many of them failed. What was done comes on pointing.

import { memo, useMemo } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { formatElapsed, WorkingDuration } from "@/renderer/shared/ui/loading";
import { ListRow } from "@/renderer/shared/ui/primitives/list-row";
import { Tooltip } from "@/renderer/shared/ui/primitives";
import { cn } from "@/renderer/shared/ui/cn";
import { browserActivityTailClosed } from "../../../../browser/browser-tool-activity";
import { useShowAllSteps } from "../../../../settings/show-all-steps";
import { useFindFold } from "../../../find/find-folds";
import { useLocalLinks } from "../../../local-links/context";
import type { EventStripeProps } from "../../../renderers/event-stripe";
import { useStepDisclosure } from "../../../step-disclosures";
import { useTurnDisclosure, useTurnDisclosureStore } from "../../../turn-disclosures";
import { isInBetweenMessage } from "../../../turn-partition";
import type { AgentMessage } from "../../../use-agent-session";
import { gatedEventIds, workingFeedEvents, workingGroupSpan } from "../../../working-group";
import { failedSteps, isStepGroup, shownEvents, stepRows, whatRunDid } from "./step-rows";
import { STEPS_GAP, StepRowView, StepsLive } from "./step-views";

const hasThought = (event: AgentMessage): boolean => event.kind === "text" && event.role === "thought" && event.text.trim() !== "";

export const StepRun = memo(function StepRun({ events: source, ctx, live, alwaysExpanded = false, browserTailClosed = false, groupKey, tail = false, loaderEventId, now = false }: EventStripeProps) {
  const links = useLocalLinks(), all = shownEvents(workingFeedEvents(source), live);
  const group = !alwaysExpanded && isStepGroup(all);
  const [open, setOpen] = useTurnDisclosure<boolean>(groupKey ?? all[0]?.id ?? "", "group", useShowAllSteps());
  // A single step stands on the last line while it works.
  const events = group || !loaderEventId ? all : all.filter(({ id }) => id !== loaderEventId);
  const store = useTurnDisclosureStore(), thoughts = store ? events.filter(hasThought).map(({ id }) => id) : [];
  useStepDisclosure(group || thoughts.length > 0 ? {
    open: () => (!group || open) && thoughts.every((id) => store?.get(id, "details") === true),
    setOpen: (next) => {
      if (group) setOpen(next);
      for (const id of thoughts) store?.set(id, "details", next);
    },
  } : null);
  useFindFold({ open: !group || open, reveal: () => setOpen(true), holds: ({ path }) => events.some((event) => path.includes(event.id)) });
  if (events.length === 0) return null;

  // A step that waits for the person stays in sight also when the run is folded.
  const waits = gatedEventIds(events, ctx.pendingPermission?.request.toolCall.toolCallId, ctx.pendingQuestionToolCallIds);
  const shown = group && !open ? events.filter(({ id }) => waits.has(id)) : events;
  const rows = stepRows(shown, { live, closed: browserActivityTailClosed(live, browserTailClosed) || (tail && !group && !now), keep: waits, scheme: links.enabled ? links.scheme : null });
  return (
    <div className={cn(STEPS_GAP)}>
      {group && <RunHead events={events} tail={tail} open={open} onToggle={() => setOpen((value) => !value)} />}
      {rows.length > 0 && (
        <StepsLive.Provider value={ctx.isStreaming}><div data-steps="" className={cn("zeros-working-feed", STEPS_GAP)}>
          {rows.map((row) => {
            const event = row.kind === "event" ? row.event : null;
            return (
              <div key={row.id} className="empty:hidden" data-in-between={!alwaysExpanded && event && isInBetweenMessage(event) ? true : undefined}
                data-live-narration={live && !browserTailClosed && event?.kind === "text" && event.id === events.at(-1)?.id ? true : undefined}>
                <StepRowView row={row} ctx={ctx} now={now} />
              </div>
            );
          })}
        </div></StepsLive.Provider>
      )}
    </div>
  );
});

function RunHead({ events, tail, open, onToggle }: { events: AgentMessage[]; tail: boolean; open: boolean; onToggle: () => void }) {
  const span = workingGroupSpan(events), worked = formatElapsed(span?.durationMs ?? 0), Chevron = open ? ChevronDown : ChevronRight;
  const did = useMemo(() => whatRunDid(events), [events]), failed = useMemo(() => failedSteps(events), [events]);
  return (
    <Tooltip label={did} disabled={!did} className="max-w-md">
      <ListRow type="button" data-working-group={tail ? "live" : "closed"} className="min-w-0" onClick={onToggle} aria-expanded={open}
        aria-label={[tail ? "Working" : `Worked for ${worked}`, did, failed ? `${failed} failed` : ""].filter(Boolean).join(", ")}>
        <Chevron aria-hidden="true" className="text-fg2 size-3 shrink-0" />
        <span className="text-fg2 text-reading shrink-0 leading-5 whitespace-nowrap tabular-nums">
          {tail ? "Working for " : "Worked for "}
          {tail && span ? <WorkingDuration startedAt={span.startedAt} seconds className="text-reading leading-5" /> : worked}
        </span>
        {failed > 0 && <span className="text-red-text shrink-0 text-xs">{failed} failed</span>}
      </ListRow>
    </Tooltip>
  );
}
