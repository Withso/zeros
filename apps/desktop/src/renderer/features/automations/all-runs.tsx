import { memo, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { Bell, ChevronRight, CircleDot, GitCommitVertical, GitPullRequest, Link2, MessageSquareText } from "lucide-react";

import { RUN_STATE_NAMES } from "@zeros/protocol/automation-words";
import type { AutomationRun } from "@zeros/protocol/automations";

import { cn } from "../../shared/ui/cn";
import { Button } from "../../shared/ui/primitives/button";
import { PanelHeader } from "../../shared/ui/primitives/panel-header";
import { Pill } from "../../shared/ui/primitives/pill";
import { SkeletonLine } from "../../shared/ui/primitives/skeleton";
import { clockTime, daysFromToday, runLine, runTime, runTimeWords, tookWords } from "./automation-words";
import { AutomationsIcon } from "./automations-icon";
import { isFiltering, NO_RUNS_FILTER, runDays, shownRuns, type RunsFilter } from "./automations-model";
import { FilterMenu, focusSearch, LIST_CARD, ListLine, ROW_SURFACE, RowOpenButton, SearchField } from "./automations-parts";
import { RunStateLabel } from "./run-state";

export interface AllRunsProps {
  /** False while the page is kept but hidden: its menu closes and it reads no further. */
  active: boolean;
  /** The pages read so far, for this filter or a wider one. Undefined until the first has answered; a later read keeps the old ones. */
  runs: readonly AutomationRun[] | undefined;
  /** How the page after them stands. */
  more: "none" | "ready" | "loading" | "failed";
  /** Reads that page. It comes near the end of the list, and while a search has too little to show. */
  onMore: () => void;
  /** How many there were in the last 30 days, listed or not. Without it the title stands alone. */
  lastThirtyDays?: number;
  /** The first read failed. */
  failed: boolean;
  /** Whoever reads the runs asks only for these. */
  filter: RunsFilter;
  onFilter: (filter: RunsFilter) => void;
  now: number;
  onRetry: () => void;
  onBack: () => void;
  onOpenRun: (run: AutomationRun) => void;
  onOpenLink: (run: AutomationRun) => void;
}

const STATES = (["needs_you", "failed", "done", "stopped", "missed", "skipped"] as const).map((value) => ({
  value,
  label: RUN_STATE_NAMES[value],
}));
const STARTED_BY = [
  { value: "schedule", label: "Scheduled" },
  { value: "github", label: "GitHub" },
  { value: "person", label: "By hand" },
  { value: "agent", label: "An agent" },
];
const NONE: readonly AutomationRun[] = [];

export function AllRuns(props: AllRunsProps) {
  const { active, runs, more, onMore, lastThirtyDays, failed, filter, onFilter, now, onRetry, onBack } = props;
  const page = useRef<HTMLElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState("");
  const all = runs ?? NONE;
  const days = useMemo(() => runDays(shownRuns(all, query, filter), now), [all, query, filter, now]);
  const loading = !runs && !failed;
  const narrowed = !!query.trim() || isFiltering(filter);
  const clear = () => {
    setQuery("");
    onFilter(NO_RUNS_FILTER);
    focusSearch(page.current);
  };
  const again = (read: () => void) => () => {
    read();
    focusSearch(page.current);
  };
  return (
    <section
      ref={page}
      aria-label="All runs"
      aria-busy={loading || undefined}
      data-automations-all-runs=""
      className="flex min-h-0 min-w-0 flex-1 flex-col"
    >
      <PanelHeader as="header" size="window" className="pr-2">
        <AutomationsIcon className="text-fg3 mr-1 size-3.5 shrink-0" />
        <nav aria-label="Path" className="flex min-w-0 items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="compact"
            className="text-fg2 border-0 px-1 font-normal"
            onClick={onBack}
          >
            Automations
          </Button>
          <ChevronRight className="text-fg3 size-3 shrink-0" aria-hidden="true" />
          <span aria-current="page" className="text-fg1 truncate px-1 text-xs leading-4.5 font-medium">
            All runs
          </span>
        </nav>
      </PanelHeader>
      <div ref={scroller} className="flex min-h-0 flex-1 flex-col overflow-y-auto [scrollbar-gutter:stable_both-edges]">
        <div className="mx-auto flex w-full max-w-5xl min-w-0 flex-col gap-5 px-8 pt-8 pb-10">
          <div className="flex min-h-7 items-center justify-between gap-3">
            <div className="flex min-w-0 items-baseline gap-2.5">
              <h1 className="text-fg1 m-0 shrink-0 text-lg leading-7 font-semibold">All runs</h1>
              {lastThirtyDays ? (
                <span className="text-fg3 truncate text-xs leading-4.5">{lastThirtyDays} in the last 30 days</span>
              ) : null}
            </div>
            <div className="flex shrink-0 items-center gap-1">
              <FilterMenu
                active={active}
                onClear={() => onFilter(NO_RUNS_FILTER)}
                groups={[
                  {
                    label: "How it stands",
                    choices: STATES,
                    chosen: filter.state,
                    onChange: (state) => onFilter({ ...filter, state: state as RunsFilter["state"] }),
                  },
                  {
                    label: "Started by",
                    choices: STARTED_BY,
                    chosen: filter.startedBy,
                    onChange: (startedBy) => onFilter({ ...filter, startedBy: startedBy as RunsFilter["startedBy"] }),
                  },
                ]}
              />
              <SearchField label="Search runs" query={query} onQuery={setQuery} className="ml-1 w-56" />
            </div>
          </div>
          {!runs ? (
            failed ? (
              <ListLine alert action="Try again" onAction={again(onRetry)} className="gap-2.5">
                Couldn’t load the runs
              </ListLine>
            ) : (
              <RunsSkeleton />
            )
          ) : (
            <>
              {days.map((day) => (
                <section key={day.key} aria-labelledby={`automation-runs-${day.key}`} className="flex min-w-0 flex-col gap-2">
                  <div className="flex min-h-5 items-center px-0.5">
                    <h2 id={`automation-runs-${day.key}`} className="text-fg2 m-0 text-xs leading-4.5 font-medium">
                      {day.title}
                    </h2>
                  </div>
                  <div role="list" className={LIST_CARD}>
                    {day.runs.map((run) => (
                      <RunRow
                        key={run.runId}
                        run={run}
                        when={
                          daysFromToday(runTime(run), now) === day.key
                            ? clockTime(runTime(run))
                            : runTimeWords(runTime(run), now)
                        }
                        took={tookWords(run, now)}
                        onOpen={props.onOpenRun}
                        onOpenLink={props.onOpenLink}
                      />
                    ))}
                  </div>
                </section>
              ))}
              {more === "failed" ? (
                <ListLine alert action="Try again" onAction={again(onMore)} className="gap-2.5">
                  Couldn’t load the runs
                </ListLine>
              ) : more !== "none" ? (
                <NextPage
                  scroller={scroller}
                  after={all.length}
                  wanted={active && more === "ready"}
                  onWanted={onMore}
                />
              ) : days.length ? null : narrowed ? (
                <ListLine action="Clear" onAction={clear} className="gap-2.5">
                  No runs match
                </ListLine>
              ) : (
                <ListLine>No runs yet</ListLine>
              )}
            </>
          )}
        </div>
      </div>
    </section>
  );
}

/** Grey rows below the last one. Near the screen they ask for the page that takes their place. */
function NextPage({
  scroller,
  after,
  wanted,
  onWanted,
}: {
  scroller: RefObject<HTMLElement | null>;
  after: number;
  wanted: boolean;
  onWanted: () => void;
}) {
  const rows = useRef<HTMLDivElement>(null);
  const read = useRef(onWanted);
  read.current = onWanted;
  useEffect(() => {
    if (!wanted || !rows.current) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) read.current();
      },
      { root: scroller.current, rootMargin: "400px 0px" },
    );
    observer.observe(rows.current);
    return () => observer.disconnect();
  }, [scroller, after, wanted]);
  return (
    <div ref={rows} role="group" aria-label="More runs" aria-busy="true">
      <RunsSkeleton />
    </div>
  );
}

const LINK_ICON: Record<NonNullable<AutomationRun["link"]>["kind"], typeof Bell> = {
  notification: Bell,
  pull_request: GitPullRequest,
  comment: MessageSquareText,
  issue: CircleDot,
  commit: GitCommitVertical,
  unknown: Link2,
};

const RunRow = memo(function RunRow({
  run,
  when,
  took,
  onOpen,
  onOpenLink,
}: {
  run: AutomationRun;
  when: string;
  took: string | undefined;
  onOpen: (run: AutomationRun) => void;
  onOpenLink: (run: AutomationRun) => void;
}) {
  const { link } = run;
  const LinkIcon = link && LINK_ICON[link.kind];
  return (
    <div
      role="listitem"
      data-automation-run={run.runId}
      className={cn("flex min-h-10 min-w-0 items-center gap-3 px-3.5 text-xs leading-4.5", ROW_SURFACE)}
    >
      <RunStateLabel state={run.state} className="w-23" />
      <span className="flex w-44 min-w-28">
        <RowOpenButton className="max-w-full font-normal" onClick={() => onOpen(run)}>
          {run.name || "Untitled"}
        </RowOpenButton>
      </span>
      <span className="flex min-w-40 flex-1 items-center gap-2">
        <span className="text-fg2 min-w-0 truncate">{runLine(run)}</span>
        {link && LinkIcon ? (
          <Pill className="relative max-w-72" onClick={() => onOpenLink(run)}>
            <LinkIcon strokeWidth={1.5} aria-hidden="true" />
            <span>{link.label}</span>
          </Pill>
        ) : null}
      </span>
      <time dateTime={runTime(run)} className="text-fg3 w-32 min-w-fit shrink-[8] text-right whitespace-nowrap tabular-nums">
        {when}
      </time>
      <span className="text-fg3 w-14 shrink-0 text-right tabular-nums">{took}</span>
    </div>
  );
});

function RunsSkeleton() {
  return (
    <div aria-hidden className={LIST_CARD}>
      {["w-32", "w-24", "w-28"].map((width) => (
        <div key={width} className="flex min-h-10 items-center gap-3 px-3.5">
          <SkeletonLine className="w-16" />
          <span className="w-2 shrink-0" />
          <SkeletonLine className={width} />
          <SkeletonLine className="ml-auto w-16" />
        </div>
      ))}
    </div>
  );
}
