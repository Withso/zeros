// A delegated conversation is an unboxed nested feed. The group owns the
// disclosure; each child tool retains its own bounded detail card.
import { memo, useId, useLayoutEffect, useMemo, useRef } from "react";
import { ArrowUpRight, Bot, ChevronDown, ChevronRight, MessageSquare } from "lucide-react";
import { useTurnSequence } from "../use-turn-sequence";
import { useTurnDisclosure } from "../turn-disclosures";
import { useFindFold } from "../find/find-folds";
import { findPartKey } from "../find/find-text";
import { MessageView } from "./message-view";
import type { AgentMessage, AgentToolMessage } from "../use-agent-session";
import type { RendererContext } from "./types";
import { IconButton } from "@/renderer/shared/ui/primitives/icon-button";
import { Tooltip } from "@/renderer/shared/ui/primitives/tooltip";
import { agentReportText, matchSubagent } from "./subagent";
import { EventStripe } from "./event-stripe";
import { renderDetail } from "./event-row-renderer";
import { renderMarkdown } from "../markdown";
import { LocalLinkHtml } from "../local-links/text";
import { LocalLinkPill } from "../local-links/pill";
import { useLocalLinks } from "../local-links/context";
import { localLinkSpans } from "../local-links/model";
import { displayNameForModelValue, effortLabel, familyForModelValue } from "../model-catalog";
import type { ChatEffort } from "../../../state/store";
import { cn } from "@/renderer/shared/ui/cn";
import { ZerosSpinner } from "@/renderer/shared/ui/loading";
import { toolCompletionUnreported } from "./raw-output";
import { toolRecord } from "./native-tool-presentation";
import { placeholderTitle, toolPresentationReady } from "./tool-readiness";
import { ToolDetailSurface } from "./tool-detail-surface";
import { TOOL_DESCRIPTION_FIT, ToolName } from "./tool-label";
import { LIST_ROW_IN_GROUP, ListRow, ListRowGroup } from "@/renderer/shared/ui/primitives/list-row";

const NO_CHILDREN: AgentMessage[] = [];

export const SubagentCard = memo(
  function SubagentCard({ message: tool, ctx, inTab = false }: {
    message: AgentToolMessage;
    ctx: RendererContext;
    inTab?: boolean;
  }) {
    const links = useLocalLinks();
    const output = toolRecord(tool.rawOutput);
    const { headerText, modelLabel, effortText, label, prompt } = subagentHeader(tool);
    const children = ctx.subagentChildren.get(tool.toolCallId) ?? NO_CHILDREN;
    const result = agentReportText(tool);
    const resultInChildren = reportInChildren(result, children);
    const promptHtml = useMemo(
      () => (prompt ? renderMarkdown(prompt, { workspaceImages: true }) : ""),
      [prompt],
    );
    const resultHtml = useMemo(
      () => (result ? renderMarkdown(result, { workspaceImages: true }) : ""),
      [result],
    );
    const unreported = toolCompletionUnreported(tool.rawOutput);
    const running =
      (tool.status === "pending" || tool.status === "in_progress") &&
      !unreported;
    const failed = tool.status === "failed";
    const stopped = tool.status === "completed" && output._zerosToolCompletion === "stopped";
    const status = stopped && <span className="shrink-0 text-xs text-fg2">Stopped</span>;
    const sequence = useTurnSequence(children, running, ctx.chatId);
    const tailId = sequence.at(-1)?.events.at(-1)?.id ?? null;
    const childCtx = useMemo(
      () => ({ ...ctx, isStreaming: running, lastMessageId: tailId }),
      [ctx, running, tailId],
    );
    const [open, setOpen] = useTurnDisclosure<boolean>(tool.id, "agent", false);
    const [promptOpen, setPromptOpen] = useTurnDisclosure<boolean>(tool.id, "prompt", false);
    const promptKey = findPartKey(tool.id, "prompt");
    const resultKey = findPartKey(tool.id, "result");
    useFindFold({ open: open || inTab, reveal: () => setOpen(true), holds: ({ key, path }) => key !== tool.id && path.includes(tool.id) });
    useFindFold({ open: promptOpen, reveal: () => setPromptOpen(true), holds: ({ key }) => key === promptKey });
    const bodyId = useId();
    const promptId = useId();
    const headerRef = useRef<HTMLButtonElement>(null);
    const foldedFromRail = useRef(false);
    // Folding from the bottom of a long feed would leave the reader below
    // the card; bring its header back into view.
    useLayoutEffect(() => {
      if (open || !foldedFromRail.current) return;
      foldedFromRail.current = false;
      headerRef.current?.scrollIntoView({ block: "nearest" });
    }, [open]);
    const Chevron = open ? ChevronDown : ChevronRight;
    const headerLinks = useMemo(() => links.enabled
      ? [...new Set(localLinkSpans(headerText, links.scheme).map((span) => span.href))]
      : [], [links.enabled, links.scheme, headerText]);
    const linkedHeader = headerLinks.length > 0;
    if (!toolPresentationReady(tool)) return null;
    const toggleOpen = () => setOpen((value) => !value);
    const header = (
        <ListRow
          ref={headerRef}
          type="button"
          data-find-row={linkedHeader ? undefined : tool.id}
          data-list-row-disclosure=""
          // With links in its header, the ListRowGroup around the pills draws
          // the row, so the header hovers and focuses like every feed row.
          className={cn("min-w-0 transition-colors", linkedHeader ? LIST_ROW_IN_GROUP : "group/subagent-row")}
          onClick={toggleOpen}
          aria-label={`Agent ${headerText}`.trim()}
          aria-description={[failed ? "Agent failed" : stopped ? "Stopped" : undefined, modelLabel, effortText].filter(Boolean).join(" · ") || undefined}
          aria-expanded={open}
          aria-controls={bodyId}
        >
          <span
            data-agent-icon=""
            className={cn(
              // The 12px icon column every feed row shares; the child rail
              // sits on its centre (the 14px glass square overhangs it by 1px).
              "relative inline-flex size-3 shrink-0 items-center justify-center",
              failed ? "text-red-text" : "text-fg2",
            )}
          >
            <span className="inline-flex group-hover/subagent-row:invisible group-focus-visible/subagent-row:invisible group-has-[[data-list-row-disclosure]:focus-visible]/subagent-row:invisible">
              {running && !ctx.offline ? (
                <ZerosSpinner
                  size={14}
                  variant="glass"
                  label="Agent working"
                  className="shrink-0"
                />
              ) : (
                <Bot className="size-3 shrink-0" />
              )}
            </span>
            <Chevron
              aria-hidden="true"
              className="absolute inset-0 hidden size-3 group-hover/subagent-row:block group-focus-visible/subagent-row:block group-has-[[data-list-row-disclosure]:focus-visible]/subagent-row:block"
            />
          </span>
          <ToolName
            data-agent-label=""
            label={effortText ? `${label} ${effortText}` : label}
            // No 22ch cap beside the description: it would hide the model
            // and effort even when the full label fits.
            capped={false}
            className={failed ? "text-red-text" : "text-fg1"}
          >
            {label}
            {effortText ? <span data-agent-effort="" className={cn("text-fg2 text-xs opacity-80", failed && "text-red-text")}>{` ${effortText}`}</span> : null}
          </ToolName>
          {!linkedHeader && <span
            data-tool-preview=""
            data-find-part=""
            className={cn(
              "truncate text-xs",
              TOOL_DESCRIPTION_FIT,
              failed ? "text-red-text" : "text-fg2",
            )}
          >
            {headerText}
          </span>}
          {!linkedHeader && status}
        </ListRow>
    );
    const headerWithLinks = linkedHeader ? (
      <ListRowGroup data-find-row={tool.id} className="group/subagent-row flex-wrap" onToggle={toggleOpen}>
        {header}
        {headerLinks.map((href) => <LocalLinkPill key={href} href={href} />)}
        <span data-tool-preview="" data-find-part="" className={cn("truncate text-xs", TOOL_DESCRIPTION_FIT, failed ? "text-red-text" : "text-fg2")}>{headerText}</span>
        {status}
      </ListRowGroup>
    ) : header;
    // Local binds a native child session; cloud has the child's transcript
    // rows. Either is enough for the child tab to render.
    const binding = tool.childSessionId;
    const canOpenChild = !inTab && tool.toolKind === "subagent" && !!ctx.openChild &&
      (!!binding || children.length > 0);
    return (
      <div className="flex min-w-0 flex-col" data-agent-group="">
        {inTab ? null : canOpenChild ? (
          <div className="group/agent-head flex min-w-0 items-center gap-1">
            {headerWithLinks}
            <Tooltip label="Open in tab">
              <IconButton
                label="Open in tab"
                data-agent-open-child=""
                className="opacity-0 group-hover/agent-head:opacity-100 focus-visible:opacity-100"
                onClick={() => ctx.openChild?.(tool.toolCallId, binding)}
              >
                <ArrowUpRight />
              </IconButton>
            </Tooltip>
          </div>
        ) : headerWithLinks}
        {(open || inTab) && (
          <div
            id={bodyId}
            data-agent-children=""
            // Same 8px rhythm as the working feed (WORKING_FEED_GAP) between
            // the prompt row, each working segment, and the output.
            className={cn(
              "border-border2 relative mt-2 ml-1.5 flex min-w-0 flex-col gap-y-2 border-l pl-4",
              !inTab && "duration-fast ease-standard transition-colors has-[>[data-agent-rail]:hover]:border-fg3",
            )}
          >
            {!inTab && (
              // A pointer shortcut over the line; the header stays the
              // keyboard and screen reader toggle.
              <div
                data-agent-rail=""
                aria-hidden="true"
                className="absolute inset-y-0 -left-1.5 w-3 cursor-pointer"
                onClick={() => {
                  foldedFromRail.current = true;
                  setOpen(false);
                }}
              />
            )}
            {promptHtml && (
              <div className="flex min-w-0 flex-col">
                <ListRow
                  type="button"
                  onClick={() => setPromptOpen((value) => !value)}
                  aria-expanded={promptOpen}
                  aria-controls={promptId}
                >
                  <MessageSquare className="text-fg2 size-3 shrink-0" />
                  <span className="text-fg1 text-reading leading-5">Prompt</span>
                </ListRow>
                {promptOpen && (
                  <div data-find-row={promptKey}>
                    <LocalLinkHtml
                      id={promptId}
                      className="zeros-agent-md py-2"
                      html={promptHtml}
                      workspaceCwd={ctx.attachmentCwd}
                      workspaceActive={ctx.attachmentImagesActive}
                    />
                  </div>
                )}
              </div>
            )}
            {sequence.map((segment, index) =>
              segment.kind === "working" ? (
                <EventStripe
                  key={JSON.stringify([ctx.chatId, segment.kind, segment.key])}
                  events={segment.events}
                  ctx={childCtx}
                  live={running}
                  alwaysExpanded
                  browserTailClosed={
                    index < sequence.length - 1 || !!resultHtml
                  }
                />
              ) : (
                <div key={JSON.stringify([ctx.chatId, segment.kind, segment.key])} data-agent-output="">
                  <MessageView message={segment.events[0]} ctx={childCtx} />
                </div>
              ),
            )}
            {resultHtml && !resultInChildren && (
              <div data-find-row={resultKey}>
                {failed ? (
                  <ToolDetailSurface label="Agent error" failed>
                    <LocalLinkHtml
                      className="zeros-agent-md px-3 py-2"
                      html={resultHtml}
                      workspaceCwd={ctx.attachmentCwd}
                      workspaceActive={ctx.attachmentImagesActive}
                    />
                  </ToolDetailSurface>
                ) : (
                  <LocalLinkHtml
                    className="zeros-agent-md"
                    html={resultHtml}
                    workspaceCwd={ctx.attachmentCwd}
                    workspaceActive={ctx.attachmentImagesActive}
                  />
                )}
              </div>
            )}
            {!running &&
              !resultHtml &&
              children.length === 0 &&
              output.status !== "async_launched" && (
                <ToolDetailSurface label="Agent details" failed={failed}>
                  <div data-find-row={resultKey}>{renderDetail(tool, ctx)}</div>
                </ToolDetailSurface>
              )}
          </div>
        )}
      </div>
    );
  },
);

/** What a sub-agent's row says: its kind, model, effort and task. */
export function subagentHeader(tool: AgentToolMessage) {
  const input = toolRecord(tool.rawInput);
  const output = toolRecord(tool.rawOutput);
  const info = matchSubagent(tool);
  const headerText =
    readString(info?.description) ??
    readString(input.description) ??
    readString(input.prompt) ??
    readString(input.task) ??
    readString(input.agentPath)?.split("/").at(-1) ??
    // A placeholder title ("Agent", "spawnAgent") is never a description.
    (placeholderTitle(tool.title) ? "" : tool.title);
  const model = readString(output.resolvedModel) ?? readString(input.model);
  const modelLabel =
    model && model !== "inherit" ? agentModelLabel(model) : undefined;
  const subagentType = readString(info?.subagentType);
  // Resolved metadata survives native launch acknowledgements and resumes.
  const nativeCodexEffort = readString(input.reasoningEffort);
  const effort = nativeCodexEffort
    ? nativeCodexEffort === "none" ? "None"
      : nativeCodexEffort === "minimal" ? "Minimal"
        : effortLabel("codex", (nativeCodexEffort === "ultra" ? "ultracode" : nativeCodexEffort) as ChatEffort)
    : readString(output.effort) ?? readString(input.effort);
  const effortText = effort && (nativeCodexEffort ? effort : effortLabel("claude", effort as ChatEffort));
  const label = ["Agent", subagentType, modelLabel].filter(Boolean).join(" · ");
  const prompt = readString(input.prompt) ?? readString(input.task);
  return { headerText, modelLabel, effortText, label, prompt };
}

/** Native child final output already appears in the nested conversation. A
 * tool-result copy of that same report is redundant, not another message. */
export function reportInChildren(result: string, children: readonly AgentMessage[]): boolean {
  return children.some((child) =>
    child.kind === "text" && child.role === "agent" && child.text.trim() === result.trim());
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

/** Retired Claude model slugs still occur in saved transcripts. Format only
 * the version encoded in a native slug; custom model IDs stay verbatim. */
function agentModelLabel(model: string): string {
  const curated = displayNameForModelValue(familyForModelValue(model) || null, model);
  if (curated !== model) return curated;
  const claude =
    /^claude-(opus|sonnet|haiku)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?(?:\[1m\])?$/.exec(
      model,
    );
  if (claude)
    return `${claude[1][0].toUpperCase()}${claude[1].slice(1)} ${claude[2]}${claude[3] ? `.${claude[3]}` : ""}`;
  return /^(opus|sonnet|haiku)$/.test(model)
    ? model[0].toUpperCase() + model.slice(1)
    : model;
}
