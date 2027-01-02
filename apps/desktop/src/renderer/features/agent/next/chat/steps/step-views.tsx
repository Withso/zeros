// The lines of a run of steps, and what each of them opens.

import { createContext, memo, useContext, useMemo, type ReactNode } from "react";
import { useTurnDisclosure } from "../../../turn-disclosures";
import { useFindFold } from "../../../find/find-folds";
import { findPartKey } from "../../../find/find-text";
import { useLocalLinks } from "../../../local-links/context";
import { useComputerUseWaitText } from "../../../../agent-control/computer-use-state-store";
import { browserToolActivity, type BrowserToolActivity } from "../../../../browser/browser-tool-activity";
import { Button } from "@/renderer/shared/ui/primitives";
import { cn } from "@/renderer/shared/ui/cn";
import { useNativeAppName } from "@/renderer/platform/native-app-artwork";
import { DiffHoverPreview } from "../../../renderers/diff-hover-preview";
import { readSafetyReview, renderDetail, SafetyReviewDetail } from "../../../renderers/event-row-renderer";
import { handoverRow } from "../../../renderers/handover-presentation";
import { MessageView, sameContext } from "../../../renderers/message-view";
import { editPatch } from "../../../renderers/tool-edit";
import { toolPresentationReady } from "../../../renderers/tool-readiness";
import type { Renderer, RendererContext } from "../../../renderers/types";
import { useLocalCommandMeta } from "../../../renderers/use-local-command-meta";
import { localCommandCall, localCommandReason } from "../../../renderers/workspace-tool-presentation";
import type { AgentMessage, AgentToolMessage } from "../../../use-agent-session";
import { streamingThoughtReady } from "../../../working-group";
import { editDetail, stepDetail, stepOpens, stepRaw, surfaceDetail } from "./step-detail";
import { editSteps, type EditStep } from "./step-edit";
import { stepEnd } from "./step-end";
import type { StepIs } from "./step-is";
import { StepLine, type StepLineProps } from "./step-line";
import { StepPanel } from "./step-panel";
import { namesTask, StepsKnownContext, taskNameOf } from "./step-known";
import { planTasks, planWords, type PlanTask } from "./step-plan";
import { filesRead, knownWords, type StepRow } from "./step-rows";
import { bringsWords, surfaceAction, surfaceLine, surfaceRows } from "./step-surface";
import { capital, looksName, stepWords, thoughtWords } from "./step-words";

/** Set below a line that has the sign already. `connection`: the line names it too. */
const Below = createContext<"steps" | "connection" | "files" | null>(null);

/** Whether the turn still runs. A row isn't drawn anew only because its turn ended, but a step that never ended stops turning then. */
export const StepsLive = createContext<boolean | null>(null);
function useStepsLive(ctx: RendererContext): RendererContext {
  const live = useContext(StepsLive);
  return useMemo(() => live === null || live === ctx.isStreaming ? ctx : { ...ctx, isStreaming: live }, [live, ctx]);
}

type Line = Pick<StepLineProps, "below" | "findKey">;

/** One step of any agent. */
export const StepEvent: Renderer<AgentToolMessage> = memo(function StepEvent({ message: tool, ctx: given }) {
  const links = useLocalLinks(), below = useContext(Below), ctx = useStepsLive(given);
  if (!toolPresentationReady(tool)) return null;
  const activity = browserToolActivity(tool);
  if (activity) return <SurfaceRow ctx={ctx} row={{ kind: "surface", id: tool.id, surface: activity.surface ?? "browser", events: [tool], actions: [activity], live: ctx.isStreaming && stepEnd(tool).state === "works" }} />;
  if (tool.toolKind === "edit") return <EditRows tool={tool} ctx={ctx} />;
  const is = knownWords(tool, ctx.isStreaming, links.enabled ? links.scheme : null);
  if (is.plan) return <PlanRow events={[tool]} ctx={ctx} />;
  const line: Line = { findKey: tool.id, below: !!below };
  if (localCommandCall(tool) || handoverRow(tool)) return <PlaceStep tool={tool} ctx={ctx} is={is} {...line} />;
  if (namesTask(tool)) return <TaskStep tool={tool} ctx={ctx} {...line} />;
  return <ToolStep tool={tool} ctx={ctx} is={below === "connection" && is.connection ? { ...is, name: is.connection.tool } : below === "files" && is.files?.length ? { ...is, name: "" } : is} {...line} />;
});

function ToolStep({ tool, is, ctx, ...line }: { tool: AgentToolMessage; is: StepIs; ctx: RendererContext } & Line) {
  const [open, setOpen] = useTurnDisclosure<boolean>(tool.id, "details", false);
  const review = readSafetyReview(tool), opens = !!review || stepOpens(tool, is);
  const retryId = review && ctx.safetyReviewRetries?.[tool.toolCallId];
  return (
    <StepLine is={is} ctx={ctx} open={open && opens} onToggle={opens ? () => setOpen(!open) : undefined} {...line}>
      {open && opens && (review
        ? <StepPanel label={is.name} ctx={ctx}><div className="px-3 py-2.5"><SafetyReviewDetail review={{ ...review, ...(retryId ? { retryId } : {}) }} ctx={ctx} /></div></StepPanel>
        : <StepPanel label={is.name} detail={stepDetail(tool, is)} raw={() => stepRaw(tool)} ctx={ctx} />)}
    </StepLine>
  );
}

/** A step about something in the background. It has only a number, so its name is looked up. */
function TaskStep({ tool, ctx, ...line }: { tool: AgentToolMessage; ctx: RendererContext } & Line) {
  const { started } = useContext(StepsKnownContext);
  const is = useMemo(() => stepWords(tool, { live: ctx.isStreaming, taskName: (id) => taskNameOf(started, id) }), [tool, started, ctx.isStreaming]);
  return <ToolStep tool={tool} ctx={ctx} is={is} {...line} />;
}

const WAITS = "Waiting for approval";
/** Somebody has to say yes: here, or on the device it asked. */
export const waitsFor = (trailing: string | undefined): string | undefined =>
  !trailing?.startsWith(WAITS) ? undefined : trailing === WAITS ? "needs approval" : "needs approval there";

/** A step on another computer or in another workspace. It can wait there for the person's yes. */
function PlaceStep({ tool, is, ctx, ...line }: { tool: AgentToolMessage; is: StepIs; ctx: RendererContext } & Line) {
  const meta = useLocalCommandMeta(tool, ctx.chatId, !ctx.isStreaming && !ctx.transcriptReadOnly), reason = localCommandReason(tool);
  const waits = is.state === "works" ? waitsFor(meta?.trailing) : undefined;
  const step = <ToolStep tool={tool} ctx={ctx} is={waits ? { ...is, waits } : is} {...line} />;
  return reason ? <div className="flex min-w-0 flex-col gap-0.5"><p className="text-fg3 m-0 min-w-0 truncate text-xs leading-4.5" data-local-command-reason="">{reason}</p>{step}</div> : step;
}

/** What the agent thought. Opened, the thought stands there as words. */
export const ThoughtStep: Renderer<AgentMessage> = memo(function ThoughtStep({ message, ctx }) {
  const streaming = ctx.isStreaming && ctx.lastMessageId === message.id, below = useContext(Below);
  const [open, setOpen] = useTurnDisclosure<boolean>(message.id, "details", false);
  if (streaming && !streamingThoughtReady(message)) return null;
  const opens = message.kind === "text" && !!message.text.trim();
  return (
    <StepLine is={thoughtWords(message, { streaming })} ctx={ctx} findKey={message.id} below={!!below} open={open && opens} onToggle={opens ? () => setOpen(!open) : undefined}>
      {open && opens && renderDetail(message, ctx)}
    </StepLine>
  );
});

// ── changes ──────────────────────────────────────────────
const MOST_FILES = 50;
function EditRows({ tool, ctx }: { tool: AgentToolMessage; ctx: RendererContext }) {
  const baseline = ctx.editBaselines.get(tool.toolCallId);
  const steps = useMemo(() => editSteps(tool, baseline, ctx.isStreaming), [tool, baseline, ctx.isStreaming]);
  const [all, setAll] = useTurnDisclosure<boolean>(tool.id, "all-edit-files", false);
  const shown = all ? steps : steps.slice(0, MOST_FILES);
  useFindFold({
    open: shown.length === steps.length,
    reveal: () => setAll(true),
    holds: ({ key }) => steps.some((_, index) => index >= shown.length && key === findPartKey(tool.id, index)),
  });
  const rows = shown.map((step, index) => <EditRow key={`${step.path}:${index}`} tool={tool} step={step} alone={steps.length === 1} ctx={ctx}
    disclosure={step.source ? JSON.stringify(["edit", step.source.path, index]) : "details"} findKey={steps.length > 1 ? findPartKey(tool.id, index) : tool.id} />);
  if (steps.length === 1) return rows[0];
  return (
    <div className={STEPS_GAP}>
      {rows}
      {shown.length < steps.length && <Button variant="ghost" className="self-start" onClick={() => setAll(true)}>Show {steps.length - shown.length} more files</Button>}
    </div>
  );
}

const EditRow = memo(function EditRow({ tool, step, alone, ctx, disclosure, findKey }: { tool: AgentToolMessage; step: EditStep; alone: boolean; ctx: RendererContext; disclosure: string; findKey: string }) {
  const [open, setOpen] = useTurnDisclosure<boolean>(tool.id, disclosure, false), { source, is, counts } = step;
  const below = useContext(Below) !== null;
  const change = source && !source.missingDiff && (source.patch || source.before !== source.after) ? source : null;
  const opens = !!change || editDetail(tool, step, alone) !== null;
  const detail = open && opens ? editDetail(tool, step, alone) : null;
  return (
    <StepLine is={is} ctx={ctx} findKey={findKey} below={below} counts={counts} to="changes" open={!!detail} onToggle={opens ? () => setOpen(!open) : undefined}
      preview={change && is.state === "done" ? <ChangePreview source={change} /> : undefined}>
      {detail && <StepPanel label={is.name} detail={detail} raw={() => change ? editPatch(change) : stepRaw(tool)} ctx={ctx} />}
    </StepLine>
  );
});

/** Only drawn while somebody points at the file, and its patch is made then. */
const ChangePreview = ({ source }: { source: NonNullable<EditStep["source"]> }) => <DiffHoverPreview path={source.path} patch={editPatch(source)} compact />;

// ── several in one line ──────────────────────────────────
/** Opens the line when find has a match in one of its steps. */
function useFold(events: readonly AgentToolMessage[], disclosure: string): [boolean, () => void] {
  const [open, setOpen] = useTurnDisclosure<boolean>(events[0]!.id, disclosure, false);
  useFindFold({ open, reveal: () => setOpen(true), holds: ({ path }) => events.some((event) => path.includes(event.id)) });
  return [open, () => setOpen(!open)];
}

const Each = ({ events, ctx, as }: { events: readonly AgentToolMessage[]; ctx: RendererContext; as: "steps" | "connection" | "files" }) =>
  <Below.Provider value={as}>{events.map((event) => <MessageView key={event.id} message={event} ctx={ctx} />)}</Below.Provider>;

/** `now`: more of it can still come, and nothing else says that the agent works. */
type Row<Kind extends StepRow["kind"]> = { row: Extract<StepRow, { kind: Kind }>; ctx: RendererContext; now?: boolean };

function LooksRow({ row: { id, look, events }, ctx, now }: Row<"looks">) {
  const [open, toggle] = useFold(events, "looks"), live = ctx.isStreaming;
  const first = knownWords(events[0]!, live), files = look === "read" ? filesRead(events, live) : [];
  const state = now || events.some((event) => knownWords(event, live).state === "works") ? "works" as const : "done" as const;
  const is: StepIs = files.length === 1 && events.every((event) => knownWords(event, live).files?.length) ? { ...first, state }
    : { Icon: first.Icon, name: looksName(look, files.length || events.length, state), state };
  return <StepLine is={is} ctx={ctx} findKey={`${id}:looks`} folds open={open} onToggle={toggle}>{open && <Each events={events} ctx={ctx} as={look === "read" ? "files" : "steps"} />}</StepLine>;
}

function CallsRow({ row: { id, name, events }, ctx, now }: Row<"calls">) {
  const [open, toggle] = useFold(events, "mcp-server"), known = events.map((event) => knownWords(event, ctx.isStreaming));
  const broke = known.filter(({ state }) => state === "failed").length;
  const is: StepIs = { Icon: known[0]!.Icon, name, state: now || known.some(({ state }) => state === "works") ? "works" : broke ? "failed" : "done", ...(broke && { why: `${broke} of ${events.length} failed` }) };
  return <StepLine is={is} ctx={ctx} findKey={`${id}:calls`} folds open={open} onToggle={toggle} calls={capital([...new Set(known.map(({ connection }) => connection!.tool))].join(", "))}>
    {open && <Each events={events} ctx={ctx} as="connection" />}
  </StepLine>;
}

// ── the plan ─────────────────────────────────────────────
function PlanRow({ events, ctx, now }: { events: readonly AgentToolMessage[]; ctx: RendererContext; now?: boolean }) {
  const { plan: calls } = useContext(StepsKnownContext), below = useContext(Below);
  const tasks = useMemo(() => planTasks(events, calls), [events, calls]);
  const said = planWords(events, tasks, ctx.isStreaming), is = now && said.state === "done" ? { ...said, state: "works" as const } : said, [open, setOpen] = useTurnDisclosure<boolean>(events[0]!.id, "details", false);
  const opens = tasks.length > 0 && is.state !== "failed";
  return (
    <StepLine is={is} ctx={ctx} findKey={events.at(-1)!.id} below={below !== null} open={open && opens} onToggle={opens ? () => setOpen(!open) : undefined}>
      {open && opens && <StepPanel label="Plan" ctx={ctx}><PlanList tasks={tasks} /></StepPanel>}
    </StepLine>
  );
}

const SAID: Record<PlanTask["is"], string> = { done: "Done", now: "Running", open: "Open" };
export const PlanList = ({ tasks }: { tasks: readonly PlanTask[] }) => (
  <ul className="m-0 flex list-none flex-col gap-1 px-3 py-2.5 text-xs leading-4.5">
    {tasks.map(({ say, is, more }, index) => (
      <li key={index} className="flex gap-2">
        <span aria-hidden="true" className="mt-0.5 shrink-0 pt-px">
          <span className={cn("flex size-3 items-center justify-center rounded-full border", is === "done" ? "border-fg3 bg-fg3" : is === "now" ? "border-fg1" : "border-border3")}>
            {is === "done" ? <svg viewBox="0 0 12 12" className="text-bg1 size-3"><path d="m3.500 6.200 1.700 1.700 3.300-3.600" fill="none" stroke="currentColor" strokeWidth="1.400" /></svg>
              : is === "now" && <span className="bg-fg1 size-1 rounded-full" />}
          </span>
        </span>
        <span className="sr-only">{SAID[is]}</span>
        <span className={cn("min-w-0 wrap-anywhere", is === "now" ? "text-fg1" : "text-fg2")}>{say}{is === "now" && more && <span className="text-fg3 block">{more}</span>}</span>
      </li>
    ))}
  </ul>
);

// ── a browser, the computer, a phone ─────────────────────
function SurfaceRow({ row, ctx }: Row<"surface">) {
  const [open, toggle] = useFold(row.events, "browser"), { events, actions } = row;
  // Another chat can hold the computer. Then it says whose turn it is.
  const waits = useComputerUseWaitText(row.surface === "computer" ? ctx.chatId : undefined);
  return (
    <StepLine is={surfaceLine(row, waits)} ctx={ctx} findKey={`${row.id}:surface`} folds open={open} onToggle={toggle}>
      {open && surfaceRows(actions).map(({ from, count, name }) => {
        const of = events.slice(from, from + count), each = of.map((event, index) => <ActionRow key={event.id} tool={event} activity={actions[from + index]!} ctx={ctx} />);
        return name ? <MovesRow key={of[0]!.id} events={of} name={name} ctx={ctx}>{each}</MovesRow> : each;
      })}
    </StepLine>
  );
}

/** "Scrolled 27 times". A click shows each of them. */
function MovesRow({ events, name, ctx, children }: { events: readonly AgentToolMessage[]; name: NonNullable<ReturnType<typeof surfaceRows>[number]["name"]>; ctx: RendererContext; children: ReactNode }) {
  const [open, toggle] = useFold(events, "moves"), ends = events.map((event) => stepEnd(event, ctx.isStreaming)), broke = ends.filter(({ state }) => state === "failed").length;
  const state = ends.some(({ state }) => state === "works") ? "works" as const : broke === ends.length ? "failed" as const : "done" as const;
  return <StepLine is={{ Icon: NoSign, name: name(state), state: broke ? "failed" : state, ...(broke && { why: `${broke} of ${ends.length} failed` }) }} ctx={ctx} findKey={`${events[0]!.id}:moves`} below folds open={open} onToggle={toggle}>{open && children}</StepLine>;
}
const NoSign = () => null;

function ActionRow({ tool, activity, ctx }: { tool: AgentToolMessage; activity: BrowserToolActivity; ctx: RendererContext }) {
  const active = ctx.attachmentImagesActive !== false, [open, setOpen] = useTurnDisclosure<boolean>(tool.id, "details", false);
  const appName = useNativeAppName(activity.rowTarget && activity.rowTarget === activity.appId ? activity.appId : undefined, active);
  const is = surfaceAction(tool, activity, { live: ctx.isStreaming, appName }), detail = surfaceDetail(tool, bringsWords(activity));
  return (
    <StepLine is={is} ctx={ctx} findKey={tool.id} below open={open && !!detail} onToggle={detail ? () => setOpen(!open) : undefined}>
      {open && detail && <StepPanel label={is.name} detail={detail} ctx={ctx} />}
    </StepLine>
  );
}

/** The space between two steps. */
export const STEPS_GAP = "flex min-w-0 flex-col gap-y-1";

/** One line of a run. */
export const StepRowView = memo(function StepRowView({ row, ctx, now }: Row<StepRow["kind"]>) {
  switch (row.kind) {
    case "event": return <MessageView message={row.event} ctx={ctx} />;
    case "looks": return <LooksRow row={row} ctx={ctx} now={now} />;
    case "calls": return <CallsRow row={row} ctx={ctx} now={now} />;
    case "plan": return <PlanRow events={row.events} ctx={ctx} now={now} />;
    case "surface": return <SurfaceRow row={row} ctx={ctx} />;
  }
}, (before, after) => before.now === after.now && sameRow(before.row, after.row) && before.ctx.isStreaming === after.ctx.isStreaming && sameContext(before.ctx, after.ctx)
  && (before.row.kind !== "event" || before.ctx === after.ctx));

/** The rows are read anew with every word of the answer, and most of them hold the same steps. */
function sameRow(before: StepRow, after: StepRow): boolean {
  if (before.kind === "event" || after.kind === "event") return before.kind === after.kind && before.id === after.id && (before as { event?: unknown }).event === (after as { event?: unknown }).event;
  return before.kind === after.kind && before.id === after.id && before.events.length === after.events.length && before.events.every((event, index) => event === after.events[index])
    && (before.kind !== "surface" || before.live === (after as typeof before).live);
}
