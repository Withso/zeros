import type { Automation, AutomationRun, RunState, StartedBy } from "./automation-types";
import { daysFromToday, dayTitle, outputWords } from "./automation-words";

/** Its row has a button: a question to answer, or something to repair. */
export function needsYou(automation: Automation): boolean {
  return automation.lastRun?.state === "needs_you" || !!automation.blocked?.fix;
}

/** Run now starts a real run, also while it's off. One by hand at a time. */
export function canRunNow({ missing, lastRun }: Automation): boolean {
  if (missing?.includes("project") || missing?.includes("instructions")) return false;
  return !(lastRun?.state === "working" && lastRun.startedBy === "hand");
}

/** What needs the person, then what works, then the next run first. Off ones are last. */
export function orderAutomations(automations: readonly Automation[]): Automation[] {
  const rank = (automation: Automation) => {
    if (needsYou(automation) || automation.offAfterFailures) return 0;
    if (automation.lastRun?.state === "working") return 1;
    return automation.on ? 2 : 3;
  };
  const next = (automation: Automation) =>
    automation.on && automation.nextRun ? Date.parse(automation.nextRun) : Number.POSITIVE_INFINITY;
  return [...automations].sort((a, b) => {
    const byRank = rank(a) - rank(b);
    if (byRank) return byRank;
    const [first, second] = [next(a), next(b)];
    return first === second ? 0 : first - second;
  });
}

export interface AutomationsFilter {
  stands: readonly ("needs_you" | "on" | "off")[];
  places: readonly string[];
  startedBy: readonly ("schedule" | "github")[];
}
export const NO_AUTOMATIONS_FILTER: AutomationsFilter = { stands: [], places: [], startedBy: [] };

export const isFiltering = (filter: object) => Object.values(filter).some((chosen) => chosen.length > 0);

const THIS_MAC = { value: "mac", label: "This Mac" };
const CLOUD = { value: "cloud", label: "Cloud" };

export function placeChoices(automations: readonly Automation[]): { value: string; label: string }[] {
  const computers = new Map<string, string>();
  for (const { place } of automations) if (place?.kind === "computer") computers.set(place.id, place.name);
  return [
    THIS_MAC,
    CLOUD,
    ...[...computers]
      .map(([value, label]) => ({ value, label }))
      .sort((a, b) => a.label.localeCompare(b.label)),
  ];
}
const placeChoice = ({ place }: Automation) => (place?.kind === "computer" ? place.id : place?.kind);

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
  automations: readonly Automation[],
  query: string,
  filter: AutomationsFilter,
): readonly Automation[] {
  if (!query.trim() && !isFiltering(filter)) return automations;
  return automations.filter((automation) => {
    const { stands, places, startedBy } = filter;
    if (
      stands.length &&
      !stands.some((choice) => (choice === "needs_you" ? needsYou(automation) : automation.on === (choice === "on")))
    )
      return false;
    if (places.length && !places.includes(placeChoice(automation) ?? "")) return false;
    if (startedBy.length && !automation.trigger.some((trigger) => startedBy.includes(trigger))) return false;
    return matches(query, [
      automation.name || "Untitled",
      automation.starts,
      automation.place?.name,
      automation.model,
      ...(automation.tools ?? []),
    ]);
  });
}

export interface RunsFilter {
  states: readonly RunState[];
  startedBy: readonly StartedBy[];
}
export const NO_RUNS_FILTER: RunsFilter = { states: [], startedBy: [] };

export function shownRuns(runs: readonly AutomationRun[], query: string, filter: RunsFilter): readonly AutomationRun[] {
  if (!query.trim() && !isFiltering(filter)) return runs;
  return runs.filter(
    (run) =>
      (!filter.states.length || filter.states.includes(run.state)) &&
      (!filter.startedBy.length || filter.startedBy.includes(run.startedBy)) &&
      matches(query, [run.automationName, run.result, run.output && outputWords(run.output)]),
  );
}

export interface RunDay {
  key: number;
  title: string;
  runs: AutomationRun[];
}

/** The runs day by day, in the order they came. What needs the person stands on top under Today,
 *  whatever day it began. */
export function runDays(runs: readonly AutomationRun[], now: number): RunDay[] {
  const days = new Map<number, AutomationRun[]>();
  const add = (key: number, run: AutomationRun) => {
    const day = days.get(key);
    if (day) day.push(run);
    else days.set(key, [run]);
  };
  for (const run of runs) if (run.state === "needs_you") add(0, run);
  for (const run of runs) if (run.state !== "needs_you") add(Math.min(0, daysFromToday(run.startedAt, now)), run);
  return [...days]
    .sort(([a], [b]) => b - a)
    .map(([key, list]) => ({
      key,
      title: key === 0 ? "Today" : dayTitle(list[0]!.startedAt, now),
      runs: list,
    }));
}
