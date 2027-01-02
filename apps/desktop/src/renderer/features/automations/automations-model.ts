import type { AutomationRow, AutomationRun, RunStart, RunState } from "@zeros/protocol/automations";

import { daysFromToday, dayTitle, runLine, runTime } from "./automation-words";

/** Its row has a button: a question to answer, or something to repair. */
export function needsYou({ lastRun, blocked }: AutomationRow): boolean {
  return lastRun?.state === "needs_you" || !!blocked?.fix;
}

/** It lacks something without which it can't be turned on. */
const isUnfinished = ({ startsBy, blocked }: AutomationRow) => !startsBy.length || blocked?.code === "missing";

/** Run now starts a real run, also while it's off. One by hand at a time. */
export function canRunNow(automation: AutomationRow): boolean {
  const { lastRun } = automation;
  return !isUnfinished(automation) && !(lastRun?.state === "working" && lastRun.startedBy === "person");
}

/** What a click on its row is for. */
export function rowOpens(automation: AutomationRow): "run" | "editor" | "page" {
  const { lastRun } = automation;
  if (lastRun?.sessionId && ["needs_you", "failed", "working"].includes(lastRun.state)) return "run";
  return isUnfinished(automation) ? "editor" : "page";
}

/** What needs the person or turned itself off, what works, the scheduled ones by their next run, those that GitHub starts,
 *  and the ones that are off. */
export function orderAutomations(automations: readonly AutomationRow[]): AutomationRow[] {
  const rank = (automation: AutomationRow) => {
    if (needsYou(automation) || automation.turnedOff) return 0;
    if (automation.lastRun?.state === "working") return 1;
    if (!automation.on) return 4;
    return automation.startsBy.includes("schedule") ? 2 : 3;
  };
  const next = ({ nextRun }: AutomationRow) => (nextRun ? Date.parse(nextRun) : Number.MAX_SAFE_INTEGER);
  return automations
    .map((automation) => ({ automation, rank: rank(automation) }))
    .sort((a, b) => a.rank - b.rank || (a.rank === 2 ? next(a.automation) - next(b.automation) : 0))
    .map(({ automation }) => automation);
}

export interface AutomationsFilter {
  stands: readonly ("needs_you" | "on" | "off")[];
  places: readonly string[];
  startedBy: readonly ("schedule" | "github")[];
}
export const NO_AUTOMATIONS_FILTER: AutomationsFilter = { stands: [], places: [], startedBy: [] };

export const isFiltering = (filter: object) => Object.values(filter).some((chosen) => chosen.length > 0);

export interface PlaceOfAutomation {
  id: string;
  kind: "mac" | "cloud" | "computer";
  name: string;
}
export function placeOf({ place, names }: Pick<AutomationRow, "place" | "names">): PlaceOfAutomation {
  if (place === "mac") return { id: place, kind: "mac", name: "This Mac" };
  if (place === "cloud") return { id: place, kind: "cloud", name: "Cloud" };
  return { id: place, kind: "computer", name: names.place ?? "Another computer" };
}

export function placeChoices(automations: readonly AutomationRow[]): { value: string; label: string }[] {
  const computers = new Map<string, string>();
  for (const automation of automations) {
    const { id, kind, name } = placeOf(automation);
    if (kind === "computer") computers.set(id, name);
  }
  return [
    { value: "mac", label: "This Mac" },
    { value: "cloud", label: "Cloud" },
    ...[...computers]
      .map(([value, label]) => ({ value, label }))
      .sort((a, b) => a.label.localeCompare(b.label)),
  ];
}

/** Every word of the query, in any order, anywhere in `texts`. */
function matches(query: string, texts: readonly (string | undefined)[]): boolean {
  const text = texts.filter(Boolean).join("\n").toLowerCase();
  return query
    .toLowerCase()
    .split(/\s+/)
    .every((word) => text.includes(word));
}

/** One of each group that has a choice, and the query. Keeps the order. */
export function shownAutomations(
  automations: readonly AutomationRow[],
  query: string,
  filter: AutomationsFilter,
): readonly AutomationRow[] {
  if (!query.trim() && !isFiltering(filter)) return automations;
  return automations.filter((automation) => {
    const { stands, places, startedBy } = filter;
    if (
      stands.length &&
      !stands.some((choice) => (choice === "needs_you" ? needsYou(automation) : automation.on === (choice === "on")))
    )
      return false;
    if (places.length && !places.includes(automation.place)) return false;
    if (startedBy.length && !startedBy.some((start) => automation.startsBy.includes(start))) return false;
    return matches(query, [
      automation.name || "Untitled",
      automation.starts,
      placeOf(automation).name,
      automation.model ?? undefined,
      ...Object.values(automation.names.tools),
    ]);
  });
}

/** As `automation.runs` takes it. */
export interface RunsFilter {
  state: readonly RunState[];
  startedBy: readonly RunStart[];
}
export const NO_RUNS_FILTER: RunsFilter = { state: [], startedBy: [] };

export function shownRuns(runs: readonly AutomationRun[], query: string, filter: RunsFilter): readonly AutomationRun[] {
  if (!query.trim() && !isFiltering(filter)) return runs;
  const states: readonly string[] = filter.state;
  const starts: readonly string[] = filter.startedBy;
  return runs.filter(
    (run) =>
      (!states.length || states.includes(run.state)) &&
      (!starts.length || starts.includes(run.startedBy)) &&
      matches(query, [run.name || "Untitled", runLine(run), run.link?.label]),
  );
}

export interface RunDay {
  key: number;
  title: string;
  runs: AutomationRun[];
}

const ON_TOP: readonly string[] = ["needs_you", "working", "waiting"];

/** What needs the person, works or waits stands first under Today, whatever day it began. The rest goes day by day. */
export function runDays(runs: readonly AutomationRun[], now: number): RunDay[] {
  const days = new Map<number, AutomationRun[]>();
  const add = (key: number, run: AutomationRun) => {
    const day = days.get(key);
    if (day) day.push(run);
    else days.set(key, [run]);
  };
  const newest = [...runs].sort((a, b) => Date.parse(runTime(b)) - Date.parse(runTime(a)));
  for (const state of ON_TOP) for (const run of newest) if (run.state === state) add(0, run);
  for (const run of newest) if (!ON_TOP.includes(run.state)) add(Math.min(0, daysFromToday(runTime(run), now)), run);
  return [...days]
    .sort(([a], [b]) => b - a)
    .map(([key, list]) => ({ key, title: key === 0 ? "Today" : dayTitle(runTime(list[0]!), now), runs: list }));
}
