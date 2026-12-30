// The redesigned sidebar row's second line (and Compact's trailing marks):
// where the workspace runs, then the agent's status word or, with none, when it
// was last updated, then its pull requests. The status word never truncates at
// rest; PR marks step from one mark per state, to one combined group, to one
// blue icon as the row narrows, and Archive never covers this line, so hover
// moves nothing.
import type { ChatUnread } from "../features/agent/chat-unread";
import { Button } from "../shared/ui/primitives/button";
import { useLayoutEffect, useRef, useState } from "react";
import { Cloud, CloudOff, GitPullRequest, Laptop, Server } from "lucide-react";
import { isCloudWorkspace } from "../platform/bridge/cloud-workspace-key";
import { isRemoteWorkspaceRow } from "../state/remote-destination";
import type { SidebarWorkspaceItem } from "./sidebar-workspace-model";
import type { Workspace } from "../platform/git";
import { shellOpenUrl } from "../platform/app";
import { Tooltip } from "../shared/ui/primitives/tooltip";
import { PrBadgeMenu } from "./pr/pr-badge-menu";
import { AWAITING_WORDS } from "../features/agent/awaiting-words";
import { formatCompactAge } from "../features/agent/format-age";
import type { StatusNote } from "../state/status-note";
import { useVisibleClockValue } from "../state/use-visible-clock";
import { cn } from "../shared/ui/cn";
import { SweepText } from "../shared/ui/loading/sweep-text";
import { ZerosSpinner } from "../shared/ui/loading/zeros-spinner";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "../shared/ui/primitives/dropdown-menu";
import { PAUSED_BY_ZEROS } from "../features/remote-hosts/remote-chat-words";
import { cloudMarkState } from "./sidebar-cloud-mark";
import {
  prMarkDisplayTone,
  prMarkGroups,
  prMarkLayout,
  prMarkTooltip,
  prMarkWidth,
  type PrMarkDisplayTone,
  type PrMarkGroup,
  type SidebarPullRequest,
  type SidebarWorkspaceSignal,
} from "./sidebar-view-model";
import "./sidebar-workspace-status.css";

/** Grey row text (time, muted status words, draft PR counts, project name):
 * fg3 meets AA only at rest, so a hovered, focused or open row lifts it to
 * fg2 on the hover fill. */
export const SIDEBAR_ROW_META_TEXT_CLS =
  "text-fg3 group-hover/workspace:text-fg2 group-has-focus-visible/workspace:text-fg2 group-data-[active=true]/workspace:text-fg2";

// Only a pull request ready to merge is green; one still waiting (on checks,
// a review or the queue) is neutral, a step above Draft.
const PR_TONE_CLS: Record<PrMarkDisplayTone, string> = {
  draft: SIDEBAR_ROW_META_TEXT_CLS,
  ready: "text-green-text",
  open: "text-fg2",
  conflicts: "text-yellow-text",
  merged: "text-violet-text",
  closed: "text-red-text",
};
const PR_TONE_LABEL: Record<PrMarkDisplayTone, string> = {
  draft: "Draft",
  ready: "Ready",
  open: "Open",
  conflicts: "Needs attention",
  merged: "Merged",
  closed: "Closed",
};

export type SidebarRowStatusTone = "attention" | "done" | "failed" | "working" | "muted";
export interface SidebarRowStatus {
  label: string;
  tone: SidebarRowStatusTone;
  /** What the colour alone would say, for an agent's own words. These can be long, so only they truncate. */
  prefix?: string;
}

/** The whole status for a screen reader and a tooltip. */
export function sidebarStatusText(status: SidebarRowStatus): string {
  return status.prefix ? `${status.prefix}: ${status.label}` : status.label;
}

export function SidebarStatusWord({ status, ...data }: { status: SidebarRowStatus } & Record<`data-${string}`, string | boolean>) {
  const Word = status.tone === "working" ? SweepText : "span";
  return (
    <Word className={cn(status.prefix ? "min-w-0 truncate" : "shrink-0 whitespace-nowrap", STATUS_TONE_CLS[status.tone])} {...data}>
      {status.prefix && <span className="sr-only">{status.prefix}: </span>}{status.label}
    </Word>
  );
}

// Status text sits on the sidebar surface, so it is each family's -text role
// (the -on-bg roles are for text on a tinted -bg container). Waiting on the
// user is orange, softer than a warning; Done is violet, the lifecycle's Done
// everywhere. Working shimmers instead of taking a colour.
export const STATUS_TONE_CLS: Record<SidebarRowStatusTone, string> = {
  attention: "text-orange-text",
  done: "text-violet-text",
  failed: "text-red-text",
  working: "zeros-working-shimmer",
  muted: SIDEBAR_ROW_META_TEXT_CLS,
};

/** The status dots take the same colours as the words they stand for. */
export const STATUS_DOT_CLS: Record<Exclude<SidebarRowStatusTone, "muted" | "working">, string> = {
  attention: "bg-orange-text",
  done: "bg-violet-text",
  failed: "bg-red-text",
};

/** The dot a status draws, or null for a status that has none. */
export function sidebarStatusDot(status: SidebarRowStatus | null): string | null {
  return status && status.tone !== "muted" && status.tone !== "working" ? STATUS_DOT_CLS[status.tone] : null;
}

export type SidebarRowLead = "archiving" | "working" | "status-dot" | "idle-dot" | "folder" | "design" | "logo";

/** What the row's 16px leading slot shows. The logo stays, even while an agent
 * works; the logo loader takes it while archiving. A dot lead (a child in its
 * parent's project, or any row under a repository header, where the logo
 * would only repeat the header) carries the loader, the status dot or a faint
 * idle dot instead. Folders and legacy Design workspaces keep their own mark. */
export function sidebarRowLead(args: {
  archiving: boolean;
  working: boolean;
  dotLead: boolean;
  statusDot: boolean;
  folder: boolean;
  design: boolean;
}): SidebarRowLead {
  if (args.archiving) return "archiving";
  if (args.folder) return "folder";
  if (args.design) return "design";
  // The mark follows the status word: a dot status outranks Working (another
  // chat may work while one waits on the user), else the loader, else idle.
  if (args.dotLead) return args.statusDot ? "status-dot" : args.working ? "working" : "idle-dot";
  return "logo";
}

/** The mark at the right end of line 1 (Compact: of the one line): the status
 * dot when its status outranks Working, else the agent loader. A dot lead already carries it, unless the row
 * keeps a folder or Design mark there. */
export function sidebarRowEndMark(args: {
  archiving: boolean;
  working: boolean;
  dotLead: boolean;
  statusDot: boolean;
  folder?: boolean;
  design?: boolean;
}): "loader" | "dot" | null {
  if (args.archiving || (args.dotLead && !args.folder && !args.design)) return null;
  if (args.statusDot) return "dot";
  return args.working ? "loader" : null;
}

/** Compact shows its time only when no loader or status dot speaks for it. */
export function sidebarCompactShowsTime(args: { working: boolean; statusDot: boolean }): boolean {
  return !args.working && !args.statusDot;
}

const CLOUD_ERROR = new Set(["error", "failed", "setup_failed", "unhealthy"]);

/** The status word a row shows; null leaves line 2 to the time alone. A
 * setup or run failure the user has acknowledged is passed in as false. */
export function sidebarRowStatus(args: {
  folded?: FoldedStatus;
  archiving: boolean;
  setupFailed: boolean;
  /** A run action failed since the user last saw it (run-failure-store). */
  runFailed?: boolean;
  cloudStatus: string | null;
  awaiting: "plan" | "input" | "approval" | null;
  working: boolean;
  /** A chat's context compaction is running: Working says Compacting. */
  compacting?: boolean;
  /** A queued message is being changed, and waits to be saved. */
  editing?: boolean;
  unread: ChatUnread;
  /** The agent's own words (useStatusNotes). */
  note?: StatusNote | null;
}): SidebarRowStatus | null {
  if (args.archiving) return { label: "Archiving", tone: "muted" };
  // The cloud catalog maps a machine error to a failed setup, so a cloud
  // error names itself first; only its own setup_failed is a setup failure.
  const cloudError = !!args.cloudStatus && CLOUD_ERROR.has(args.cloudStatus);
  if (cloudError && args.cloudStatus !== "setup_failed") return { label: "Cloud error", tone: "failed" };
  if (args.setupFailed || args.folded?.setupFailed) return { label: "Setup failed", tone: "failed" };
  if (cloudError) return { label: "Cloud error", tone: "failed" };
  if (args.awaiting) return { label: AWAITING_WORDS[args.awaiting], tone: "attention" };
  if (args.note?.waiting) return { label: args.note.text, tone: "attention", prefix: "Waits for you" };
  if (args.folded?.tone === "attention" || args.folded?.tone === "failed") return args.folded;
  if (args.runFailed) return { label: "Run failed", tone: "failed" };
  // Callers pass `working` already following the cloud lifecycle (cloudWorkspaceAsleep, cloudSendInFlight).
  if (args.working) return args.note && !args.compacting
    ? { label: args.note.text, tone: "working", prefix: "Working" }
    : { label: args.compacting ? "Compacting" : "Working", tone: "working" };
  if (args.folded?.tone === "working" && args.unread !== "failed") return args.folded;
  const cloud = args.cloudStatus ? cloudMarkState(args.cloudStatus) : null;
  if (cloud === "starting") return { label: "Waking", tone: "muted" };
  if (args.editing) return { label: "Editing", tone: "attention" };
  if (args.unread === "failed") return { label: "Failed", tone: "failed" };
  if (args.unread) return { label: "Done", tone: "done" };
  if (cloud === "stopped") return { label: "Asleep", tone: "muted" };
  return null;
}

export type FoldedStatus = SidebarRowStatus & { setupFailed?: boolean };

/** Display only. The Dock and filters count the actual workspaces, including hidden ones. */
export function foldedStatus(
  item: Extract<SidebarWorkspaceItem, { kind: "workspace" }>,
  signalOf: (workspace: Workspace) => SidebarWorkspaceSignal,
): FoldedStatus | undefined {
  if (!item.folded) return;
  const local = (row: Workspace) => row.placement !== "cloud" && !isCloudWorkspace(row.path) && !isRemoteWorkspaceRow(row);
  if (!local(item.workspace)) return;
  let best: SidebarRowStatus | undefined;
  for (const row of item.folded) {
    if (!local(row) || (row.organizationId ?? null) !== (item.workspace.organizationId ?? null)) continue;
    const signal = signalOf(row);
    const status = sidebarRowStatus({
      ...signal, archiving: false, cloudStatus: null, setupFailed: !!signal.setupFailed,
      note: signal.note?.waiting ? signal.note : null, editing: false, unread: signal.unread === "failed" ? "failed" : false,
    });
    if (!status) continue;
    if (signal.setupFailed) return { ...status, setupFailed: true };
    if (!best || status.tone === "attention" || (status.tone === "failed" && best.tone === "working")) best = status;
  }
  return best;
}

/** Whether a cloud catalog status reads as an error the user must see. */
export function cloudStatusIsError(status: string | null | undefined): boolean {
  return !!status && CLOUD_ERROR.has(status);
}

function openPull(pull: SidebarPullRequest) {
  if (pull.url) void shellOpenUrl(pull.url).catch(() => {});
}

/** One PR mark (or group) as a menu of its pull requests; a lone PR with a URL
 * opens directly. The row underneath never sees the click. */
function PrMark({ pulls, label, className, children }: { pulls: readonly SidebarPullRequest[]; label: string; className?: string; children: React.ReactNode }) {
  const stop = (event: React.SyntheticEvent) => event.stopPropagation();
  const cls = cn(
    "pointer-events-auto h-4 shrink-0 gap-0.5 rounded-sm px-0.5 py-0 text-3xxs font-normal tabular-nums",
    className,
  );
  const tooltip = prMarkTooltip(pulls);
  if (pulls.length === 1 && pulls[0]!.url) {
    return (
      <Tooltip label={tooltip} className="whitespace-pre-line">
        <PrBadgeMenu pulls={pulls}>
          <Button type="button" variant="ghost" size="compact" className={cls} aria-label={label} data-pr-mark
            onClick={(event) => { stop(event); openPull(pulls[0]!); }} onKeyDown={stop} onPointerDown={stop}>
            {children}
          </Button>
        </PrBadgeMenu>
      </Tooltip>
    );
  }
  return (
    <DropdownMenu>
      <Tooltip label={tooltip} className="whitespace-pre-line">
        <PrBadgeMenu pulls={pulls}>
          <DropdownMenuTrigger asChild>
            <Button type="button" variant="ghost" size="compact" className={cls} aria-label={label} data-pr-mark onClick={stop} onKeyDown={stop} onPointerDown={stop}>
              {children}
            </Button>
          </DropdownMenuTrigger>
        </PrBadgeMenu>
      </Tooltip>
      <DropdownMenuContent align="start" className="w-56" onClick={stop}>
        <DropdownMenuLabel className="text-fg3 text-3xxs font-medium">Pull requests</DropdownMenuLabel>
        {pulls.map((pull) => (
          <DropdownMenuItem key={`${pull.repository ?? ""}#${pull.number}`} disabled={!pull.url} onSelect={() => openPull(pull)}>
            <GitPullRequest strokeWidth={1.5} className={cn("size-3.5", PR_TONE_CLS[prMarkDisplayTone(pull)])} />
            <span className="min-w-0 flex-1 truncate">{pull.repository ? `${pull.repository} #${pull.number}` : `#${pull.number}`}</span>
            <span className="text-fg3 text-3xxs">{PR_TONE_LABEL[prMarkDisplayTone(pull)]}</span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function SidebarPrMarks({ groups, layout }: { groups: readonly PrMarkGroup[]; layout: ReturnType<typeof prMarkLayout> }) {
  const all = groups.flatMap((group) => group.pulls);
  if (all.length === 0) return null;
  const total = all.length;
  if (layout === "single") {
    return (
      <PrMark pulls={all} label={`${total} pull requests`} className="text-accent-text">
        <GitPullRequest strokeWidth={1.5} className="size-3" />
        <span>{total}</span>
      </PrMark>
    );
  }
  if (layout === "combined") {
    return (
      <PrMark pulls={all} label={`${total} pull requests`} className="gap-1">
        <span className="inline-flex items-center gap-1">
          {groups.map((group) => (
            <GitPullRequest key={group.tone} strokeWidth={1.5} className={cn("size-3", PR_TONE_CLS[group.tone])} />
          ))}
        </span>
        <span className="text-fg2">{total}</span>
      </PrMark>
    );
  }
  return (
    <span className="inline-flex shrink-0 items-center gap-1.5">
      {groups.map((group) => (
        <PrMark key={group.tone} pulls={group.pulls} className={PR_TONE_CLS[group.tone]}
          label={`${group.pulls.length} ${PR_TONE_LABEL[group.tone].toLowerCase()} pull request${group.pulls.length === 1 ? "" : "s"}`}>
          <GitPullRequest strokeWidth={1.5} className="size-3" />
          <span>{group.pulls.length}</span>
        </PrMark>
      ))}
    </span>
  );
}

/** The sidebar's PR marks as plain text for rows that are one control (the
 * command palette): one tone-coloured icon and number per pull request. */
export function StaticPrMarks({ pulls, className }: { pulls: readonly SidebarPullRequest[]; className?: string }) {
  if (pulls.length === 0) return null;
  return (
    <span className={cn("text-3xxs inline-flex shrink-0 items-center gap-1.5 tabular-nums", className)}>
      {pulls.map((pull) => (
        <span key={`${pull.repository ?? ""}#${pull.number}`} className={cn("inline-flex items-center gap-0.5", PR_TONE_CLS[prMarkDisplayTone(pull)])}
          title={`${pull.repository ? `${pull.repository} ` : ""}#${pull.number} · ${PR_TONE_LABEL[prMarkDisplayTone(pull)]}`}>
          <GitPullRequest strokeWidth={1.5} className="size-3 text-inherit" aria-hidden="true" />
          <span className="sr-only">{PR_TONE_LABEL[prMarkDisplayTone(pull)]} pull request</span>
          <span>#{pull.number}</span>
        </span>
      ))}
    </span>
  );
}

/** Measures a line's width so PR marks pick the step that fits. */
function useWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    // A hidden row reports 0; keep the last width so it does not re-render.
    const observer = new ResizeObserver(([entry]) => {
      const next = Math.round(entry?.contentRect.width ?? 0);
      if (next > 0) setWidth(next);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  return [ref, width] as const;
}

/** Why another computer's row says no time. Null while it is connected. */
export const machineAway = (machine?: { connected: boolean; paused?: true; recovering?: true }) =>
  !machine || machine.connected || machine.recovering ? null : machine.paused ? PAUSED_BY_ZEROS : "Offline";

export function SidebarPlacementIcon({ cloud, cloudStatus, machine }: { cloud: boolean; cloudStatus: string | null; machine?: boolean }) {
  if (machine) return <Server strokeWidth={1.5} className="size-3 shrink-0" aria-label="Another computer" role="img" />;
  if (!cloud) return <Laptop strokeWidth={1.5} className="size-3 shrink-0" aria-label="This Mac" role="img" />;
  const state = cloudMarkState(cloudStatus);
  if (state === "starting") return <ZerosSpinner size={12} label="Cloud workspace, starting" />;
  if (cloudStatus && CLOUD_ERROR.has(cloudStatus)) {
    return <CloudOff strokeWidth={1.5} className="text-red-text size-3 shrink-0" aria-label="Cloud workspace, error" role="img" data-cloud-mark="error" />;
  }
  return state === "stopped"
    ? <CloudOff strokeWidth={1.5} className="size-3 shrink-0" aria-label="Cloud workspace, stopped" role="img" data-cloud-mark={state} />
    : <Cloud strokeWidth={1.5} className="size-3 shrink-0" aria-label="Cloud workspace" role="img" data-cloud-mark={state} />;
}

const STATUS_CHAR_PX = 6.5;

/** Line 2: placement, the status word or (with none) the time, then PR marks. */
export function SidebarWorkspaceRowMeta({
  workspace,
  machine,
  pulls,
  status,
  cloud,
  cloudStatus,
  updatedAt,
  active = true,
}: {
  workspace: Pick<Workspace, "id">;
  machine?: { name: string; connected: boolean; paused?: true };
  pulls: readonly SidebarPullRequest[];
  status: SidebarRowStatus | null;
  cloud: boolean;
  cloudStatus: string | null;
  /** Null: a computer that doesn't say when. */
  updatedAt: number | null;
  /** The sidebar is shown: only then does the time age on the display clock. */
  active?: boolean;
}) {
  const [ref, width] = useWidth<HTMLSpanElement>();
  const groups = prMarkGroups(pulls);
  const offline = machineAway(machine);
  const age = useSidebarRowAge(updatedAt ?? 0, active && !offline && updatedAt !== null);
  const time = offline ?? (updatedAt === null ? "" : age);
  const words = (status ? status.label : time).length * STATUS_CHAR_PX + 8;
  // An agent's words give way to the pull requests' smallest mark.
  const statusPx = status?.prefix && groups.length ? Math.min(words, Math.max(0, width - 20 - prMarkWidth(groups, "single"))) : words;
  const available = Math.max(0, width - 20 - statusPx);
  const layout = width === 0 ? "separate" : prMarkLayout(groups, available);
  const fits = width === 0 || prMarkWidth(groups, layout) <= available || layout === "single";
  return (
    <span ref={ref} className={cn(SIDEBAR_ROW_META_TEXT_CLS, "flex h-4 min-w-0 items-center gap-1.5 text-3xxs leading-4")} data-sidebar-row-meta={workspace.id}>
      <span className="inline-flex size-3 shrink-0 items-center justify-center">
        {machine
          ? <Server strokeWidth={1.5} className="size-3 shrink-0" aria-hidden />
          : <SidebarPlacementIcon cloud={cloud} cloudStatus={cloudStatus} />}
      </span>
      {machine && <><span className="truncate">{machine.name}</span>{(time || (status && !offline)) && <span aria-hidden>·</span>}</>}
      {status && !offline
        ? <SidebarStatusWord status={status} data-sidebar-status-word />
        : <span className="shrink-0 tabular-nums" data-sidebar-row-time>{time}</span>}
      {groups.length > 0 && fits && (
        <>
          <span aria-hidden="true">·</span>
          <SidebarPrMarks groups={groups} layout={layout} />
        </>
      )}
    </span>
  );
}

/** A row's age label, aged by the shared display clock while the sidebar is shown; a row re-renders when its label
 * changes, not on every tick. */
export function useSidebarRowAge(updatedAt: number, active: boolean): string {
  return useVisibleClockValue(now => formatCompactAge(updatedAt, now), active);
}

export function SidebarRowAge({ updatedAt, active, className }: { updatedAt: number; active: boolean; className?: string }) {
  return <span className={className}>{useSidebarRowAge(updatedAt, active)}</span>;
}
