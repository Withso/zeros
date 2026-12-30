// Shared transcript disclosure: a compact tool name and target, followed by
// one bounded detail surface while expanded. Native/durable identity belongs
// to the adapter and caller; output or status changes never own expansion.
// File identities stay visible when open; command/query previews do not.

import { memo, useId, useMemo } from "react";
import { CircleX, Minus, Plus, Terminal } from "lucide-react";

import { cn } from "@/renderer/shared/ui/cn";
import type { AgentMessage, AgentToolMessage } from "../use-agent-session";
import {
  hasTransportTruncation,
  metaForEvent,
  statusTone,
  type EventMeta,
} from "./event-meta";
import { ToolDetailSurface } from "./tool-detail-surface";
import { FileTag } from "./file-tag";
import { TOOL_DESCRIPTION_FIT, ToolName, ToolPreview } from "./tool-label";
import type { RendererContext } from "./types";
import { DiffHoverCard } from "./diff-hover-preview";
import { ToolIdentityIcon } from "./tool-identity-icon";
import { nativeToolSurface, toolRecord } from "./native-tool-presentation";
import { pendingChecksMessage } from "./tool-pending-checks";
import { toolRowTone } from "./tool-failure";
import { useSoftAppear } from "@/renderer/shared/ui/motion/soft-motion";
import { useTurnDisclosure } from "../turn-disclosures";
import { useFindFold } from "../find/find-folds";
import { Badge, LIST_ROW_IN_GROUP, ListRow, ListRowGroup, Tooltip } from "@/renderer/shared/ui/primitives";
import { ImageHoverCard, imagePreviewMimeType } from "../image-hover-card";
import { isContextMenuKey, useChatFileLinkMenu } from "../chat-file-link-menu";
import { filePillPath, openFilePill, warmFilePill } from "@/renderer/shell/workbench/file-pill-navigation";
import { useLocalLinks } from "../local-links/context";
import { LocalLinkPill } from "../local-links/pill";
import { ToolResourceLink } from "./tool-resource-link";
import { localLinkSpans } from "../local-links/model";
import { localCliPresentation, type LocalCliTarget } from "./local-cli-presentation";

interface EventRowProps {
  message: AgentMessage;
  ctx: RendererContext;
  /** Optional override of the auto-derived meta. Used by subagent
   *  renderer to inject custom label/target. */
  meta?: EventMeta;
  /** Optional detail body. When provided + `meta.expandable`, the row
   *  is clickable to toggle the detail open/closed. */
  detail?: React.ReactNode;
  /** Optional trailing content rendered after the target — overrides
   *  `meta.trailing`. Used by EditCard for the green/red +N −M counts. */
  trailingNode?: React.ReactNode;
  /** `trailingNode` can be pressed itself, so it stands beside the row's own button. */
  trailingTarget?: boolean;
  /** Exact recorded diff shown on the file pill, independently of disclosure. */
  hoverPreview?: React.ReactNode;
  /** Seed an unseen disclosure (the exit-plan card starts open so the plan
   * is readable without a click). Later prop changes do not override the
   * user's choice, which survives regrouping within the mounted turn. Do not
   * derive the default from mutable tool status: opening a fresh transcript
   * must not depend on when a result happened to arrive. */
  defaultOpen?: boolean;
  /** Native facets of one tool (for example, files in a batch edit) own
   * independent disclosures under the same durable message. */
  disclosureKey?: string;
  /** Batched native actions share one disclosure without remounting their rows. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** Override the status-derived row tone. The question record uses "ok":
   *  its tool status is "failed" because Claude's answer is DELIVERED via a
   *  deny tool_result — a transport detail, not a failure; the red tint +
   *  destructive body ring would lie to the user. */
  toneOverride?: ReturnType<typeof statusTone>;
  /** This row in find, when one message draws several (find-message-text.ts). */
  findKey?: string;
}

// Status is conveyed by row tint, not a right-side text badge; the row tone is
// the only status signal.
const TONE_ROW_TINT: Record<ReturnType<typeof statusTone>, string> = {
  ok: "",
  fail: "text-red-text",
  run: "",
  pending: "",
};

// Collapsed-row chrome (icon, target pill) sits at `--fg3`, 12px, weight 500;
// the tool NAME stays `fg1` / 14px. Only the failed tone overrides to red.
const TONE_ICON_COLOR: Record<ReturnType<typeof statusTone>, string> = {
  ok: "text-fg3",
  fail: "text-red-text [&_*]:text-red-text!",
  run: "text-fg3",
  pending: "text-fg3",
};

/** Vertical rhythm of a working feed: 8px between every entry, at every
 *  depth (top-level stripe, nested agent bodies, multi-row commands). */
export const WORKING_FEED_GAP = "gap-y-2";

export const EventRow = memo(function EventRow({
  message,
  ctx,
  meta: metaOverride,
  detail,
  trailingNode,
  trailingTarget,
  hoverPreview,
  defaultOpen,
  disclosureKey = "details",
  toneOverride,
  open: controlledOpen,
  onOpenChange,
  findKey = message.id,
}: EventRowProps) {
  const links = useLocalLinks();
  const localCli = useMemo(() => links.enabled && message.kind === "tool" ? localCliPresentation(message, links.scheme) : null, [message, links.enabled, links.scheme]);
  const streaming = ctx.isStreaming && ctx.lastMessageId === message.id;
  const meta = useMemo(() => {
    const computed = metaOverride ?? metaForEvent(message, { streaming });
    const original = computed.mcp && computed.mcp.server === ctx.foldedMcpServer
      ? { ...computed, label: computed.mcp.toolLabel, target: computed.target === computed.mcp.description ? computed.target : computed.target && computed.mcp.toolLabel }
      : computed;
    return localCli ? { ...original, Icon: Terminal, label: localCli.label, target: localCli.preview, targetFile: false } : original;
  }, [metaOverride, message, localCli, streaming, ctx.foldedMcpServer]);
  const previewAppear = useSoftAppear(!!meta.target);
  const [localOpen, setLocalOpen] = useTurnDisclosure<boolean>(message.id, disclosureKey, defaultOpen ?? false);
  const open = controlledOpen ?? localOpen;
  const detailId = useId();
  const isThinking = message.kind === "text" && message.role === "thought";
  const isTool = message.kind === "tool";
  const transportTruncated =
    isTool && hasTransportTruncation(message as AgentToolMessage);
  const pendingChecks = isTool ? pendingChecksMessage(message) : null;
  const sTone =
    toneOverride ?? (isTool ? toolRowTone(message as AgentToolMessage, meta) : meta.tone);
  const expandable = meta.expandable && detail !== undefined && detail !== null;
  const Icon = sTone === "fail" ? CircleX : meta.Icon;
  const SecondIcon = sTone === "fail" ? undefined : meta.SecondIcon;
  const surface = isTool
    ? nativeToolSurface(message as AgentToolMessage)
    : null;
  const artwork = isTool
    ? toolRecord((message as AgentToolMessage).rawInput)._zerosToolArtwork
    : undefined;
  const iconTone = sTone ? TONE_ICON_COLOR[sTone] : "text-fg3";
  const rowTint = sTone ? TONE_ROW_TINT[sTone] : "";

  const accessibleTarget = meta.targetFile ? meta.target?.replace(/\/+$/, "").split("/").pop() : meta.target;
  const fileRow = !!(meta.target && meta.targetFile);
  const localTargets = useMemo<LocalCliTarget[]>(() => {
    if (!links.enabled) return [];
    if (localCli) return localCli.targets;
    const hrefs = [meta.label, fileRow ? "" : meta.target ?? ""]
      .flatMap((text) => localLinkSpans(text, links.scheme).map((span) => span.href));
    return [...new Set(hrefs)].map((href) => ({ href }));
  }, [links.enabled, links.scheme, localCli, meta, fileRow]);
  const separateTargets = !!trailingTarget || (fileRow || !!localCli || !!meta.link || localTargets.length > 0);
  const active = ctx.attachmentImagesActive !== false;
  const destination = isTool && message.toolKind === "edit" ? "changes" : "file";
  const path = meta.filePath;
  const canOpen = active && !!path && !!filePillPath(ctx.attachmentCwd, path);
  const fileMenu = useChatFileLinkMenu(ctx.attachmentCwd, active);
  const warmFile = () => {
    if (canOpen && path) warmFilePill(ctx.attachmentCwd, path, destination);
  };
  let filePill: React.ReactNode = fileRow ? (
    <FileTag
      name={path ?? meta.target!}
      kind={meta.targetKind}
      data-file-path={path}
      aria-label={`Open ${accessibleTarget}`}
      aria-disabled={!canOpen || undefined}
      onPointerEnter={warmFile}
      onFocus={warmFile}
      onClick={() => { if (canOpen && path) openFilePill(ctx.attachmentCwd, path, destination); }}
      onContextMenu={event => { fileMenu.open(event, path); }}
      onKeyDown={event => { if (isContextMenuKey(event)) fileMenu.open(event, path); }}
      className={cn(TOOL_DESCRIPTION_FIT, sTone === "fail" && "border-red-text/25 bg-red-bg text-red-on-bg hover:bg-red-bg [&_*]:text-red-on-bg!")}
    />
  ) : null;
  if (filePill && hoverPreview) {
    filePill = <DiffHoverCard trigger={filePill as React.ReactElement} enabled={!open && active}>{hoverPreview}</DiffHoverCard>;
  } else if (filePill && path && destination === "file" && imagePreviewMimeType(path)) {
    filePill = <ImageHoverCard name={path} path={path} cwd={ctx.attachmentCwd} enabled={active && !open}>{filePill as React.ReactElement}</ImageHoverCard>;
  } else if (filePill) {
    // The tag shows the base name; the shared hint carries the hidden path.
    filePill = <Tooltip label={path ?? meta.target ?? ""}>{filePill as React.ReactElement}</Tooltip>;
  }
  const trailing = <span className="contents" data-find-skip="">
    {trailingNode ?? (meta.trailing ? <span className="text-fg2 shrink-0 text-xs tabular-nums">{meta.trailing}</span> : null)}
    {transportTruncated && <Tooltip label="The provider truncated this tool payload"><Badge variant="warning" className="shrink-0">Truncated</Badge></Tooltip>}
  </span>;
  const preview = meta.target && !open ? (
    <ToolPreview
      previewRef={previewAppear}
      mono={!!localCli && sTone !== "fail"}
      className={sTone === "fail" && meta.targetTone !== "neutral" ? "bg-red-bg text-red-on-bg" : undefined}
    >{meta.target}</ToolPreview>
  ) : null;
  const toggle = () => {
    if (!expandable) return;
    if (controlledOpen === undefined) setLocalOpen(!open);
    onOpenChange?.(!open);
  };
  useFindFold({ open: open || !expandable, reveal: toggle, holds: (target) => target.key === findKey && target.part === "body" });
  const disclosure = (
    <ListRow
      data-list-row-disclosure=""
      // Width hugs the content (`w-fit`) and never exceeds the lane
      // (`max-w-full`): the hover tint then wraps exactly the row's content
      // instead of painting the empty space out to the right edge.
      className={cn(
        // A 28px row with 6px corners and the bg1-hover fill.
        "-ml-2 flex min-h-7 w-fit max-w-full min-w-0 items-center gap-2 rounded-md px-2 py-1 text-left transition-colors",
        !separateTargets && "group/event-row",
        expandable ? "hover:bg-bg1-hover cursor-pointer" : "cursor-default",
        // Beside its targets the button is only the icon and name; the
        // ListRowGroup around them draws the row.
        separateTargets && LIST_ROW_IN_GROUP,
        rowTint,
      )}
      onClick={toggle}
      aria-label={[meta.label, accessibleTarget, meta.trailing].filter(Boolean).join(" ")}
      aria-description={pendingChecks ?? (sTone === "fail" ? "Tool failed" : undefined)}
      aria-controls={expandable && open ? detailId : undefined}
      aria-expanded={expandable ? open : undefined}
      disabled={!expandable}
    >
      {/* Leading icon with hover swap to +/- when expandable. The cell IS
          the icon — 12px (size-3) with NO larger wrapper box around it. The
          size-3 inline-flex just stacks Icon / Plus / Minus in one
          spot so only the active one shows. `[&_svg]:size-3` sizes every
          descendant icon to 12×12. */}
      <span
        className={cn(
          "relative inline-flex size-3 shrink-0 items-center justify-center [&_svg]:size-3",
          // Two glyphs side by side (a local command): 12 + 4 + 12px.
          SecondIcon && "w-7 justify-start",
          iconTone,
        )}
        aria-hidden="true"
      >
        <span
          className={cn(
            "inline-flex",
            SecondIcon && "gap-1",
            expandable && "group-hover/event-row:hidden",
          )}
        >
          <ToolIdentityIcon
            artwork={sTone === "fail" || localCli ? undefined : artwork}
            appId={
              sTone !== "fail" && surface?.kind === "computer"
                ? surface.appId
                : undefined
            }
            fallback={Icon}
            active={ctx.attachmentImagesActive !== false}
            className={cn("size-3", meta.iconClassName)}
          />
          {SecondIcon && <SecondIcon className={cn("size-3", meta.iconClassName)} />}
        </span>
        {expandable && (
          <>
            <Plus
              className={cn(
                "hidden size-3",
                open ? "" : "group-hover/event-row:inline",
              )}
            />
            <Minus
              className={cn(
                "hidden size-3",
                open ? "group-hover/event-row:inline" : "",
              )}
            />
          </>
        )}
      </span>

      <ToolName
        label={sTone === "fail" ? "Error" : meta.label}
        capped={!!(filePill || preview || localTargets.length)}
        className={sTone === "fail" ? "text-red-text" : "text-fg1"}
      />

      {!separateTargets && preview}
      {!separateTargets && trailing}
    </ListRow>
  );

  return (
    <div className="flex flex-col" data-find-row={findKey}>
      {separateTargets ? <ListRowGroup
        interactive={expandable}
        onToggle={toggle}
        className={cn("group/event-row", !fileRow && "flex-wrap", rowTint)}
      >
        {disclosure}
        {filePill}
        {meta.link && <ToolResourceLink uri={meta.link.url} label={meta.link.text} ctx={ctx} className="text-accent-text text-reading shrink-0 leading-5 hover:underline" />}
        {localTargets.map((target) => <LocalLinkPill key={target.href} href={target.href} fallback={target.fallback} />)}
        {!fileRow && preview}
        {trailing}
      </ListRowGroup> : disclosure}
      {fileMenu.menu}
      {expandable && open && (
        <div id={detailId} data-find-body="" className={cn("min-w-0 pr-2", isThinking ? "py-1" : "pt-1.5 pb-2")}>
          {isThinking ? (
            detail
          ) : (
            <ToolDetailSurface
              label={`${meta.label} details`}
              failed={sTone === "fail"}
            >
              {detail}
            </ToolDetailSurface>
          )}
        </div>
      )}
    </div>
  );
});

// Re-export so callers can type meta overrides.
export type { EventMeta };
