import type { Automation, AutomationRun, RunOutput } from "./automation-types";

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
  return `${date.getHours()}:${String(date.getMinutes()).padStart(2, "0")}`;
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

/** "4 min", "2 h". Seconds only while a run works: a finished one took a minute at least. */
export function tookWords(run: AutomationRun, now: number): string | undefined {
  if (run.state !== "working" && !run.endedAt) return undefined;
  const took = Math.max(0, (run.endedAt ? Date.parse(run.endedAt) : now) - Date.parse(run.startedAt));
  if (!run.endedAt && took < MINUTE) return `${Math.floor(took / 1000)}s`;
  const minutes = Math.max(1, Math.round(took / MINUTE));
  return minutes < 120 ? `${minutes} min` : `${Math.round(minutes / 6) / 10} h`;
}

/** What a run's pill says: "#473", "Notification". */
export function outputWords(output: RunOutput): string {
  return output.kind === "notification" ? "Notification" : `#${output.number}`;
}

/** "Today at 9:00, 4 min". Older than a week it is the date alone: "18 December, 1 min". */
function whenItRan(run: AutomationRun, now: number): string {
  const day = dayName(run.startedAt, now);
  const at = daysFromToday(run.startedAt, now) > -7 ? `${day} at ${clockTime(run.startedAt)}` : day;
  const took = tookWords(run, now);
  return took ? `${at}, ${took}` : at;
}

const AWAY = { off: "the Mac was off", asleep: "the Mac was asleep", closed: "Zeros was closed" } as const;

/** The grey line below a run's state in the list of automations. */
export function lastRunWords(automation: Automation, run: AutomationRun, now: number): string {
  const { state, result, reason, output } = run;
  const pullRequest = output?.kind === "pull_request" ? outputWords(output) : undefined;
  const day = dayName(run.startedAt, now);
  switch (state) {
    case "needs_you":
      if (!result) break;
      return pullRequest ? `${pullRequest}: ${result}` : result;
    case "working":
      if (!result) break;
      return pullRequest ? `${pullRequest} ${result}` : result;
    case "failed":
      if (!result) break;
      return automation.offAfterFailures ? `Off. ${result}` : result;
    case "waiting":
      if (reason === "run_before") return "After the run before it";
      if (result) return result;
      break;
    case "skipped":
      if (reason === "run_before") return "The last run was still working";
      if (result) return result;
      break;
    case "stopped":
      if (reason === "by_you")
        return `You stopped it ${day === "Today" || day === "Yesterday" ? day.toLowerCase() : `on ${day}`}`;
      if (result) return result;
      break;
    case "missed":
      if (reason === "off" || reason === "asleep" || reason === "closed") return `${day}, ${AWAY[reason]}`;
      if (result) return result;
      break;
    case "done":
      break;
  }
  return whenItRan(run, now);
}
