import { clockWords, reasonWords } from "@zeros/protocol/automation-words";
import type { AutomationRow, AutomationRun } from "@zeros/protocol/automations";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

const midnight = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();

/** Whole days from today to `at`: 0 is today, -1 yesterday. */
export function daysFromToday(at: string | number, now: number): number {
  // A day with a clock change has 23 or 25 hours, so the quotient is rounded.
  return Math.round((midnight(new Date(at)) - midnight(new Date(now))) / DAY);
}

export function clockTime(at: string | number): string {
  const date = new Date(at);
  return clockWords(date.getHours(), date.getMinutes());
}

const dayAndMonth = (at: string) => {
  const date = new Date(at);
  return `${date.getDate()} ${MONTHS[date.getMonth()]}`;
};
const weekday = (at: string) => WEEKDAYS[new Date(at).getDay()];

/** "Today", "Tomorrow", "Yesterday", a weekday less than a week away, or the date. */
function dayName(at: string, now: number): string {
  const days = daysFromToday(at, now);
  if (days === 0) return "Today";
  if (days === 1) return "Tomorrow";
  if (days === -1) return "Yesterday";
  return Math.abs(days) < 7 ? weekday(at) : dayAndMonth(at);
}

/** The title of a day's runs: "Today", "Yesterday", "Friday 1 January". */
export function dayTitle(at: string, now: number): string {
  const days = daysFromToday(at, now);
  return days === 0 || days === -1 ? dayName(at, now) : `${weekday(at)} ${dayAndMonth(at)}`;
}

/** A run's time away from the title of its day: "Today 9:00", "Fri 1 Jan 9:00". */
export function runTimeWords(at: string, now: number): string {
  const days = daysFromToday(at, now);
  const day =
    days === 0 || days === -1
      ? dayName(at, now)
      : [weekday(at).slice(0, 3), new Date(at).getDate(), MONTHS[new Date(at).getMonth()].slice(0, 3)].join(" ");
  return `${day} ${clockTime(at)}`;
}

/** "Tomorrow, 9:00", "Friday, 16:00", "1 February, 9:00". */
export function nextRunWords(at: string, now: number): string {
  return `${dayName(at, now)}, ${clockTime(at)}`;
}

/** When it began, or when it was due while it hasn't. */
export const runTime = (run: AutomationRun): string => run.startedAt ?? run.at;

/** "4 min", "2 h". Seconds only while a run works: a finished one took a minute at least. */
export function tookWords({ state, startedAt, endedAt }: AutomationRun, now: number): string | undefined {
  if (!startedAt || (state !== "working" && !endedAt)) return undefined;
  const took = Math.max(0, (endedAt ? Date.parse(endedAt) : now) - Date.parse(startedAt));
  if (!endedAt && took < MINUTE) return `${Math.floor(took / 1000)}s`;
  const minutes = Math.max(1, Math.round(took / MINUTE));
  return minutes < 120 ? `${minutes} min` : `${Math.round(minutes / 6) / 10} h`;
}

/** What it found, what it asks, or why it stands so. */
export function runLine({ reason, result }: AutomationRun): string | undefined {
  const why = reason && reason.code !== "unknown" ? reasonWords({ ...reason, code: reason.code }) : "";
  return why || (result ?? undefined);
}

/** "Today at 9:00, 4 min". Older than a week it is the date alone: "18 December, 1 min". */
function whenItRan(run: AutomationRun, now: number): string {
  const time = runTime(run);
  const day = dayName(time, now);
  const at = daysFromToday(time, now) > -7 ? `${day} at ${clockTime(time)}` : day;
  const took = tookWords(run, now);
  return took ? `${at}, ${took}` : at;
}

/** The grey line below a run's state in the list of automations. */
export function lastRunWords(automation: AutomationRow, run: AutomationRun, now: number): string {
  const line = runLine(run);
  const pullRequest = run.link?.kind === "pull_request" ? run.link.label : undefined;
  const day = dayName(runTime(run), now);
  if (run.state === "stopped" && run.reason?.code === "by_person")
    return `You stopped it ${day === "Today" || day === "Yesterday" ? day.toLowerCase() : `on ${day}`}`;
  if (!line || run.state === "done") return whenItRan(run, now);
  if (run.state === "needs_you" && pullRequest) return `${pullRequest}: ${line}`;
  if (run.state === "working" && pullRequest) return `${pullRequest} ${line}`;
  if (run.state === "failed" && automation.turnedOff) return `Off. ${line}`;
  if (run.state === "missed") return `${day}, ${line}`;
  return line;
}
