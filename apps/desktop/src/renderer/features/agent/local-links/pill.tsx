import { memo, type MouseEvent } from "react";
import { Building2, Folder, Lock, Server } from "lucide-react";
import { formatParsedLocalLink } from "@zeros/protocol/local-orchestration";
import type { LocalMessageChatRef } from "@zeros/protocol/agent-messages";
import { Button } from "../../../shared/ui/primitives/button";
import { Tooltip } from "../../../shared/ui/primitives/tooltip";
import { cn } from "../../../shared/ui/cn";
import { WorkspaceGlyph } from "../../../shell/workspace-glyph";
import { AgentIcon } from "../agent-icon";
import { useChatWaits } from "../chat-awaits";
import {
  COMPOSER_PILL_SPACING,
  PILL_METRICS,
  PILL_SHELL,
} from "../composer-editor/pill-views";
import { useLocalLinks } from "./context";
import { useCloudLinkLabel } from "./cloud";
import { useComputerLinkLabel } from "./computer";
import { chipLink, chipLinkInScope, isCloudChipLink, isComputerChipLink } from "./model";

const TINTS = {
  chat: "hover:border-(--pill-hover-border) hover:bg-(--pill-hover-bg) hover:text-fg1",
  workspace:
    "bg-(--pill-link-bg) text-accent-on-bg hover:bg-accent-bg-hover hover:text-accent-on-bg",
  // A target that is gone: no fill on any ground, a dashed edge and fg3,
  // which passes on every bare ground (the Pill primitive's gone tone).
  muted: "border border-dashed border-border3 bg-transparent text-fg3 hover:text-fg2",
} as const;

/** The caret's selection in the composer: a fill, never a ring. The workspace
 * pill keeps its blue, one step up. */
const SELECTED = {
  chat: "bg-selected-bg hover:bg-selected-bg",
  workspace: "bg-accent-bg-hover",
  muted: "bg-selected-bg hover:bg-selected-bg",
} as const;

/** A sender line's text holds its tone hovered too: only the name's fill
 * changes. A target that is gone reads fg3. */
const SENDER = {
  chat: "text-fg1 hover:text-fg1",
  workspace: "text-fg1 hover:text-fg1",
  muted: "text-fg3 hover:text-fg3",
} as const;

export const LocalLinkPill = memo(function LocalLinkPill({
  href,
  fallback,
  selected = false,
  appearance = "pill",
  hint,
  chatId,
  waits = appearance === "pill",
  className,
}: {
  href: string;
  fallback?: Pick<LocalMessageChatRef, "title" | "agentId">;
  /** The composer's node selection is on this pill. */
  selected?: boolean;
  /** `sender`: the line above a message another chat sent, as in a chat app:
   *  the name, then a 16px logo, with no pill. On hover only the name takes
   *  the bg1-hover fill (the pane's own hover), with no border. */
  appearance?: "pill" | "sender";
  /** Instead of the link's own address, for a chat that no such link leads to. */
  hint?: string;
  /** Such a chat's id, as this app names it. */
  chatId?: string;
  /** Says what the chat waits for from the person. Not above a message, and not in the box, where a person writes. */
  waits?: boolean;
  className?: string;
}) {
  const context = useLocalLinks();
  const parsed = chipLink(href, context.scheme);
  const chip = parsed && chipLinkInScope(parsed, context) ? parsed : null;
  const there = useComputerLinkLabel(chip && isComputerChipLink(chip) ? chip : null);
  const link = chip && !isComputerChipLink(chip) ? chip : null;
  const cloud = link !== null && isCloudChipLink(link);
  const cloudTarget = useCloudLinkLabel(cloud ? link : null);
  const kind = there?.kind ?? link?.kind;
  const target = there ?? cloudTarget ?? (
    kind === "chat" ? context.index?.chats : context.index?.workspaces
  )?.get(link?.id ?? "");
  const available = target?.available === true;
  const waiting = useChatWaits(!waits || kind !== "chat" || !available ? null : chatId ?? (chip && isComputerChipLink(chip) ? chip.destination : cloudTarget ? cloudTarget.chatId ?? null : link!.id));
  if (!kind) return <>{href}</>;
  const label =
    (available || there || cloudTarget ? target?.label : fallback?.title) ||
    (kind === "chat" ? "Chat" : "Workspace");
  const organization = available ? cloudTarget?.organizationName : null;
  const locked = available && cloudTarget?.private === true;
  const agentId = available ? target.agentId : fallback?.agentId;
  const tone = !available
    ? "muted"
    : kind === "workspace"
      ? "workspace"
      : "chat";
  const navigate = (event: MouseEvent) => {
    if (event.type === "auxclick" && event.button !== 1) return;
    event.preventDefault();
    event.stopPropagation();
    // A copied page opens through the same numbered link as the desktop's.
    context.navigate(cloud ? formatParsedLocalLink(link!) : href);
  };
  const sender = appearance === "sender";
  const glyphSize = sender ? 16 : 13;
  const glyph = (
    <span
      className="inline-flex size-4 shrink-0 items-center justify-center"
      aria-hidden="true"
    >
      {kind === "chat" ? (
        <AgentIcon agentId={agentId} iconUrl={null} size={glyphSize} />
      ) : there ? (
        <Server size={glyphSize} />
      ) : cloud ? (
        <Building2 size={glyphSize} />
      ) : link!.id.startsWith("folder:") ? (
        <Folder size={glyphSize} />
      ) : (
        <WorkspaceGlyph
          seed={target?.glyphSeed ?? link!.id}
          size={glyphSize}
          className="text-inherit"
        />
      )}
    </span>
  );
  const name = (
    <span
      data-local-link-label=""
      className={cn(
        "max-w-[16rem] truncate",
        sender && "group-hover/sender:bg-bg1-hover rounded-sm px-1 py-px",
      )}
    >
      {label}
    </span>
  );
  const lock = locked ? (
    <Lock aria-hidden="true" data-local-link-private="" className="shrink-0" />
  ) : null;
  return (
    <Tooltip
      label={
        hint ?? (there ? (available ? `${label} on ${there.computerName}` : `Unavailable ${kind}`) : available
          ? `${[label, organization, locked && "Private"].filter(Boolean).join(" · ")} — ${href}`
          : `Unavailable ${kind} — ${href}`)
      }
    >
      <Button
        variant="ghost"
        type="button"
        data-local-link-pill={kind}
        data-local-link-href={href}
        data-local-link-appearance={sender ? "sender" : undefined}
        data-local-link-agent={agentId ?? undefined}
        data-local-link-available={available}
        aria-label={`Open ${kind}: ${label}${locked ? ", private" : ""}${waiting ? `, ${waiting.toLowerCase()}` : ""}`}
        onMouseDown={(event) => event.preventDefault()}
        onClick={navigate}
        onAuxClick={navigate}
        className={cn(
          sender
            ? [
                "group/sender min-w-0 shrink-0 items-center gap-0.5 rounded-sm border-0 bg-transparent p-0 font-normal hover:bg-transparent",
                "focus-visible:ring-accent focus-visible:ring-1 [&_svg]:size-4",
                SENDER[tone],
              ]
            : [
                kind === "chat" ? PILL_SHELL : `${PILL_METRICS} border-0`,
                // The workspace glyph sits closer to its name than a chat logo.
                kind === "chat" ? COMPOSER_PILL_SPACING : "gap-1 px-1.5",
                "focus-visible:ring-accent min-w-0 shrink-0 py-0 font-normal focus-visible:ring-1 [&_svg]:size-[13px]",
                TINTS[tone],
                selected && SELECTED[tone],
              ],
          className,
        )}
      >
        {sender ? (
          <>
            {name}
            {glyph}
          </>
        ) : (
          <>
            {glyph}
            {name}
            {lock}
            {waiting && <span data-local-link-waits="" className="text-orange-text shrink-0">{waiting}</span>}
          </>
        )}
      </Button>
    </Tooltip>
  );
});
