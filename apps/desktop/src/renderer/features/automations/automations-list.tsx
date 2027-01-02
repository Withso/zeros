import { memo, useEffect, useState, type ReactNode } from "react";
import {
  CircleDashed,
  Clock,
  Cloud,
  Copy,
  Ellipsis,
  ExternalLink,
  Laptop,
  Pencil,
  Play,
  Power,
  Server,
  Trash2,
} from "lucide-react";

import type { AutomationRow, AutomationRun } from "@zeros/protocol/automations";

import { cn } from "../../shared/ui/cn";
import { GithubIcon } from "../../shared/ui/github-icon";
import { Button } from "../../shared/ui/primitives/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../../shared/ui/primitives/dropdown-menu";
import { IconButton } from "../../shared/ui/primitives/icon-button";
import { SkeletonLine } from "../../shared/ui/primitives/skeleton";
import { lastRunWords, nextRunWords } from "./automation-words";
import { canRunNow, placeOf, rowOpens } from "./automations-model";
import { LIST_CARD, ROW_SURFACE, RowOpenButton } from "./automations-parts";
import { RunStateLabel } from "./run-state";

const PLACE_ICON = { mac: Laptop, cloud: Cloud, computer: Server } as const;

// The last three columns keep their width until the name has too little room.
const COLUMNS =
  "grid grid-cols-[minmax(10rem,1fr)_minmax(0,8rem)_minmax(0,14.5rem)_minmax(4.5rem,8.5rem)_1.5rem] items-center gap-4 px-3.5";

/** Keep it stable: every row is memoized on it. */
export interface AutomationActions {
  open: (automation: AutomationRow) => void;
  openRun: (run: AutomationRun) => void;
  /** Repairs what keeps it from running, such as an ended sign-in. */
  fix: (automation: AutomationRow) => void;
  edit: (automation: AutomationRow) => void;
  runNow: (automation: AutomationRow) => void;
  setOn: (automation: AutomationRow, on: boolean) => void;
  duplicate: (automation: AutomationRow) => void;
  remove: (automation: AutomationRow) => void;
}

export function AutomationsList({
  active,
  automations,
  now,
  actions,
}: {
  active: boolean;
  automations: readonly AutomationRow[];
  now: number;
  actions: AutomationActions;
}) {
  const [menu, setMenu] = useState<string | null>(null);
  useEffect(() => {
    if (!active) setMenu(null);
  }, [active]);
  return (
    <div role="table" aria-label="Automations" className={LIST_CARD}>
      <div role="row" className={cn(COLUMNS, "text-fg3 h-8 text-3xxs leading-4")}>
        <span role="columnheader" className="truncate pl-6">
          Name
        </span>
        <span role="columnheader" className="truncate">
          Where
        </span>
        <span role="columnheader" className="min-w-0">
          <BelowState>Last run</BelowState>
        </span>
        <span role="columnheader" className="truncate">
          Next
        </span>
        <span role="columnheader">
          <span className="sr-only">More</span>
        </span>
      </div>
      {automations.map((automation) => (
        <Row
          key={automation.id}
          automation={automation}
          now={now}
          actions={actions}
          menuOpen={active && menu === automation.id}
          onMenu={setMenu}
        />
      ))}
    </div>
  );
}

const Row = memo(function Row({
  automation,
  now,
  actions,
  menuOpen,
  onMenu,
}: {
  automation: AutomationRow;
  now: number;
  actions: AutomationActions;
  menuOpen: boolean;
  onMenu: (id: string | null) => void;
}) {
  const { lastRun, startsBy, on, turnedOff } = automation;
  const name = automation.name || "Untitled";
  const place = placeOf(automation);
  const PlaceIcon = PLACE_ICON[place.kind];
  const open = () => {
    const opens = rowOpens(automation);
    if (opens === "run" && lastRun) actions.openRun(lastRun);
    else if (opens === "editor") actions.edit(automation);
    else actions.open(automation);
  };
  return (
    <div role="row" data-automation={automation.id} className={cn(COLUMNS, ROW_SURFACE, "min-h-14 py-2")}>
      <div role="rowheader" className="flex min-w-0 items-start gap-2.5">
        <span aria-hidden className="text-fg2 mt-0.5 inline-flex size-3.5 shrink-0 [&_svg]:size-3.5">
          {startsBy.includes("github") ? (
            <GithubIcon strokeWidth={1.5} />
          ) : startsBy.includes("schedule") ? (
            <Clock strokeWidth={1.5} />
          ) : (
            <CircleDashed strokeWidth={1.5} />
          )}
        </span>
        <div className="flex min-w-0 flex-col">
          <RowOpenButton
            className={cn("max-w-full", !on && !turnedOff && "text-fg2 hover:text-fg2")}
            onClick={open}
          >
            {name}
          </RowOpenButton>
          <span className="text-fg3 truncate text-xs leading-4.5">{automation.starts}</span>
        </div>
      </div>
      <span role="cell" className="text-fg2 inline-flex min-w-0 items-center gap-1.5 text-xs leading-4.5">
        {startsBy.length ? (
          <>
            <PlaceIcon strokeWidth={1.5} aria-hidden="true" className="size-3.5 shrink-0" />
            <span className="truncate">{place.name}</span>
          </>
        ) : null}
      </span>
      <div role="cell" className="flex min-w-0 flex-col">
        {lastRun ? (
          <>
            <RunStateLabel state={lastRun.state} />
            <BelowState className="text-fg3 text-xs leading-4.5">{lastRunWords(automation, lastRun, now)}</BelowState>
          </>
        ) : (
          <BelowState className="text-fg3 text-xs leading-4.5">Never run</BelowState>
        )}
      </div>
      <div role="cell" className="text-fg2 flex min-w-0 items-center text-xs leading-4.5">
        <Next automation={automation} name={name} now={now} actions={actions} />
      </div>
      <span role="cell" className="relative inline-flex">
        <DropdownMenu open={menuOpen} onOpenChange={(open) => onMenu(open ? automation.id : null)}>
          <DropdownMenuTrigger asChild>
            <IconButton label={`More for ${name}`} size="compact" className="text-fg3">
              <Ellipsis strokeWidth={1.5} />
            </IconButton>
          </DropdownMenuTrigger>
          <RowMenu automation={automation} actions={actions} />
        </DropdownMenu>
      </span>
    </div>
  );
});

/** Words in line with a run's state, past its sign. */
function BelowState({ className, children }: { className?: string; children: ReactNode }) {
  return (
    <span className={cn("block truncate", className)}>
      <span aria-hidden className="mr-2 inline-block w-3.5" />
      {children}
    </span>
  );
}

function Next({
  automation,
  name,
  now,
  actions,
}: {
  automation: AutomationRow;
  name: string;
  now: number;
  actions: AutomationActions;
}) {
  const { lastRun, blocked, on, nextRun } = automation;
  if (lastRun?.state === "needs_you")
    return (
      <Button
        type="button"
        size="compact"
        className="relative"
        aria-label={`Answer ${name}`}
        onClick={() => actions.openRun(lastRun)}
      >
        Answer
      </Button>
    );
  if (blocked?.fix)
    return (
      <Button
        type="button"
        size="compact"
        className="relative max-w-full"
        aria-label={`${blocked.fix.label} for ${name}`}
        onClick={() => actions.fix(automation)}
      >
        <span className="truncate">{blocked.fix.label}</span>
      </Button>
    );
  if (on && nextRun) return <span className="truncate">{nextRunWords(nextRun, now)}</span>;
  return <span className="text-fg3 truncate">{on ? "When it happens" : "Off"}</span>;
}

function RowMenu({ automation, actions }: { automation: AutomationRow; actions: AutomationActions }) {
  const { lastRun, on } = automation;
  return (
    <DropdownMenuContent align="end" className="w-46">
      <DropdownMenuItem disabled={!lastRun?.sessionId} onSelect={() => lastRun && actions.openRun(lastRun)}>
        <ExternalLink strokeWidth={1.5} />
        Open last run
      </DropdownMenuItem>
      <DropdownMenuItem onSelect={() => actions.edit(automation)}>
        <Pencil strokeWidth={1.5} />
        Edit
      </DropdownMenuItem>
      <DropdownMenuItem disabled={!canRunNow(automation)} onSelect={() => actions.runNow(automation)}>
        <Play strokeWidth={1.5} />
        Run now
      </DropdownMenuItem>
      <DropdownMenuItem onSelect={() => actions.setOn(automation, !on)}>
        <Power strokeWidth={1.5} />
        {on ? "Turn off" : "Turn on"}
      </DropdownMenuItem>
      <DropdownMenuItem onSelect={() => actions.duplicate(automation)}>
        <Copy strokeWidth={1.5} />
        Duplicate
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      <DropdownMenuItem variant="destructive" onSelect={() => actions.remove(automation)}>
        <Trash2 strokeWidth={1.5} />
        Delete
      </DropdownMenuItem>
    </DropdownMenuContent>
  );
}

export function AutomationsListSkeleton() {
  return (
    <div aria-hidden className={LIST_CARD}>
      <SkeletonRow name="w-32" starts="w-56" />
      <SkeletonRow name="w-40" starts="w-44" />
    </div>
  );
}

function SkeletonRow({ name, starts }: { name: string; starts: string }) {
  return (
    <div className={cn(COLUMNS, "min-h-14")}>
      <div className="flex min-w-0 flex-col gap-2 overflow-hidden pl-6">
        <SkeletonLine className={name} />
        <SkeletonLine className={starts} />
      </div>
      <SkeletonLine className="w-16 max-w-full" />
      <div className="flex min-w-0 gap-2">
        <span className="w-3.5 shrink-0" />
        <div className="flex min-w-0 flex-col gap-2 overflow-hidden">
          <SkeletonLine className="w-14" />
          <SkeletonLine className="w-32" />
        </div>
      </div>
      <SkeletonLine className="w-20 max-w-full" />
    </div>
  );
}
