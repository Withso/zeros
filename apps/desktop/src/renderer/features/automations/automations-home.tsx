import { useMemo, useRef, useState } from "react";
import { Clock, History, Plus } from "lucide-react";

import type { AutomationRow } from "@zeros/protocol/automations";

import { GithubIcon } from "../../shared/ui/github-icon";
import { Button } from "../../shared/ui/primitives/button";
import { Tile } from "../../shared/ui/primitives/tile";
import { AutomationsList, AutomationsListSkeleton, type AutomationActions } from "./automations-list";
import {
  NO_AUTOMATIONS_FILTER,
  orderAutomations,
  placeChoices,
  shownAutomations,
  type AutomationsFilter,
} from "./automations-model";
import { FilterMenu, focusSearch, ListLine, SearchField } from "./automations-parts";

export interface AutomationExample {
  id: string;
  name: string;
  what: string;
  starts: string;
  trigger: "schedule" | "github";
}

export const AUTOMATION_EXAMPLES: readonly AutomationExample[] = [
  {
    id: "morning-triage",
    name: "Morning triage",
    what: "Sorts the new issues and names the three that matter today.",
    starts: "Every weekday at 9:00",
    trigger: "schedule",
  },
  {
    id: "review-pull-requests",
    name: "Review pull requests",
    what: "Comments on what would break, and says so if nothing does.",
    starts: "A pull request is opened",
    trigger: "github",
  },
  {
    id: "fix-failing-checks",
    name: "Fix failing checks",
    what: "Finds out why a check is red and pushes the repair.",
    starts: "My checks fail",
    trigger: "github",
  },
];

export interface AutomationsHomeProps {
  /** False while the page is kept but hidden: its menus close. */
  active: boolean;
  /** Undefined until the first read has answered; a later read keeps the old ones. */
  automations: readonly AutomationRow[] | undefined;
  /** The first read failed. */
  failed: boolean;
  now: number;
  actions: AutomationActions;
  onRetry: () => void;
  onNew: () => void;
  onExample: (example: AutomationExample) => void;
  onAllRuns: () => void;
}

export function AutomationsHome(props: AutomationsHomeProps) {
  const { automations, failed, onNew } = props;
  const loading = !automations && !failed;
  return (
    <section
      aria-label="Automations"
      aria-busy={loading || undefined}
      data-automations-home=""
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto [scrollbar-gutter:stable_both-edges]"
    >
      <div className="mx-auto flex w-full max-w-5xl min-w-0 flex-col gap-5 px-8 pt-10 pb-10">
        <div className="flex items-start justify-between gap-6">
          <div className="flex min-w-0 flex-col gap-0.5">
            <h1 className="text-fg1 m-0 text-lg leading-7 font-semibold">Automations</h1>
            <p className="text-fg2 m-0 text-xs leading-4.5">
              Agents that start on their own, at a set time or when something happens on GitHub.
            </p>
          </div>
          <Button type="button" variant="primary" onClick={onNew}>
            <Plus strokeWidth={1.5} />
            New automation
          </Button>
        </div>
        {automations?.length === 0 ? <Examples onExample={props.onExample} /> : <Listed {...props} />}
      </div>
    </section>
  );
}

function Examples({ onExample }: { onExample: (example: AutomationExample) => void }) {
  return (
    <section aria-labelledby="automations-examples" className="flex flex-col gap-2">
      <h2 id="automations-examples" className="text-fg2 m-0 text-xs leading-4.5 font-medium">
        Examples
      </h2>
      <div className="grid grid-cols-3 gap-3">
        {AUTOMATION_EXAMPLES.map((example) => (
          <Tile
            key={example.id}
            onClick={() => onExample(example)}
            className="flex min-w-0 flex-col gap-3 p-3.5"
          >
            <span className="flex min-w-0 flex-col gap-0.5">
              <span className="text-xs leading-4.5 font-medium">{example.name}</span>
              <span className="text-fg2 text-xs leading-4.5">{example.what}</span>
            </span>
            <span className="text-fg3 mt-auto inline-flex items-center gap-1.5 text-3xxs leading-4 [&_svg]:size-3">
              {example.trigger === "github" ? (
                <GithubIcon strokeWidth={1.5} />
              ) : (
                <Clock strokeWidth={1.5} aria-hidden="true" />
              )}
              {example.starts}
            </span>
          </Tile>
        ))}
      </div>
    </section>
  );
}

const STANDS = [
  { value: "needs_you", label: "Needs you" },
  { value: "on", label: "On" },
  { value: "off", label: "Off" },
];
const STARTED_BY = [
  { value: "schedule", label: "Scheduled" },
  { value: "github", label: "GitHub" },
];
const NONE: readonly AutomationRow[] = [];

function Listed({ active, automations, failed, now, actions, onRetry, onAllRuns }: AutomationsHomeProps) {
  const part = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<AutomationsFilter>(NO_AUTOMATIONS_FILTER);
  const all = useMemo(() => orderAutomations(automations ?? NONE), [automations]);
  const shown = useMemo(() => shownAutomations(all, query, filter), [all, query, filter]);
  const places = useMemo(() => placeChoices(all), [all]);
  const clear = () => {
    setQuery("");
    setFilter(NO_AUTOMATIONS_FILTER);
    focusSearch(part.current);
  };
  const retry = () => {
    onRetry();
    focusSearch(part.current);
  };
  return (
    <div ref={part} className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-3">
        <SearchField label="Search automations" query={query} onQuery={setQuery} className="w-64" />
        <div className="flex shrink-0 items-center gap-1">
          <Button type="button" variant="ghost" className="text-fg2 font-normal" onClick={onAllRuns}>
            <History strokeWidth={1.5} />
            All runs
          </Button>
          <FilterMenu
            active={active}
            onClear={() => setFilter(NO_AUTOMATIONS_FILTER)}
            groups={[
              {
                label: "How it stands",
                choices: STANDS,
                chosen: filter.stands,
                onChange: (stands) => setFilter({ ...filter, stands: stands as AutomationsFilter["stands"] }),
              },
              {
                label: "Where",
                choices: places,
                chosen: filter.places,
                onChange: (chosen) => setFilter({ ...filter, places: chosen }),
              },
              {
                label: "Started by",
                choices: STARTED_BY,
                chosen: filter.startedBy,
                onChange: (startedBy) =>
                  setFilter({ ...filter, startedBy: startedBy as AutomationsFilter["startedBy"] }),
              },
            ]}
          />
        </div>
      </div>
      {!automations ? (
        failed ? (
          <ListLine alert action="Try again" onAction={retry}>
            Couldn’t load your automations
          </ListLine>
        ) : (
          <AutomationsListSkeleton />
        )
      ) : shown.length ? (
        <AutomationsList active={active} automations={shown} now={now} actions={actions} />
      ) : (
        <ListLine action="Clear" onAction={clear}>
          {query.trim() ? `Nothing matches “${query.trim()}”` : "No automations match"}
        </ListLine>
      )}
    </div>
  );
}
