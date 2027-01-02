// A copy of packages/protocol/src/automation-schedule.ts, held by contract.test.ts: the control plane deploys without @zeros/protocol.
/**
 * When an automation's schedule comes next. A schedule is always cron and a time zone, also where the page shows it as
 * "Every weekday at 9:00": the page's two choices are read from the cron and written back to it, so a person and an agent make
 * the same thing.
 *
 * Times are those of the clock in the time zone. When that clock changes:
 * - A time the clock jumps over comes as much later as the clock jumps: 2:30 is then 3:30.
 * - A time the clock shows twice counts once, the first time. Only a schedule for every hour also takes the second.
 */

/** Minutes between two starts, at least. */
export const SCHEDULE_DISTANCE = Object.freeze({ cloud: 60, computer: 15 });
/** What "Every hour" can be instead. Each divides the day, so it starts at the same hours every day. */
export const SCHEDULE_HOURS = [1, 2, 3, 4, 6, 12] as const;
export const SCHEDULE_MINUTES = [0, 15, 30, 45] as const;
/** Cron's numbers for the days, in the order of the week. */
export const WEEK = [1, 2, 3, 4, 5, 6, 0] as const;

const MINUTE = 60_000, DAY = 86_400_000;
/** Cron's five fields. "of" says what its numbers are, in the words of the menu. */
const FIELDS = [
  { of: "minutes", from: 0, to: 59, names: "" },
  { of: "hours", from: 0, to: 23, names: "" },
  { of: "days", from: 1, to: 31, names: "" },
  { of: "months", from: 1, to: 12, names: "jan feb mar apr may jun jul aug sep oct nov dec" },
  { of: "weekdays", from: 0, to: 7, names: "sun mon tue wed thu fri sat" },
] as const;
const COUNT = ["No", "One", "Two", "Three", "Four", "Five"] as const;

export interface Cron {
  minutes: readonly number[];
  hours: readonly number[];
  days: readonly number[];
  months: readonly number[];
  /** 0 is Sunday. */
  weekdays: readonly number[];
  /** The field begins with a star. With both the days and the weekdays named, either one is enough, as in every cron. */
  anyDay: boolean;
  anyWeekday: boolean;
}
export type CronField = (typeof FIELDS)[number]["of"];
/** `readable`: the fields that could be read by themselves, for the words beside the mistake. */
export type CronReading = { ok: true; cron: Cron } | { ok: false; problem: string; readable: Partial<Cron> };

/** The numbers of one field. A string says what is wrong with it. */
function numbers(text: string, { of, from, to, names }: (typeof FIELDS)[number]): number[] | string {
  const unreadable = `The ${of} can’t be read.`, outside = `The ${of} go from ${from} to ${to}.`;
  const known: readonly string[] = names.split(" ").filter(Boolean);
  const number = (word: string) => /^\d{1,4}$/.test(word) ? Number(word) : known.includes(word.toLowerCase()) ? known.indexOf(word.toLowerCase()) + from : null;
  const found = new Set<number>();
  for (const part of text.split(",")) {
    const match = /^(\*|[0-9a-z]+)(?:-([0-9a-z]+))?(?:\/(\d{1,4}))?$/i.exec(part);
    if (!match) return unreadable;
    const [, begin = "", finish, every] = match, star = begin === "*";
    const first = star ? from : number(begin), last = finish !== undefined ? number(finish) : star ? to : first;
    const step = every === undefined ? 1 : Number(every);
    // "5/15" means different things to different crons.
    if (first === null || last === null || (star && finish !== undefined) || (every !== undefined && !star && finish === undefined)) return unreadable;
    if (first < from || last > to || step > to) return outside;
    if (step < 1 || first > last) return unreadable;
    for (let value = first; value <= last; value += step) found.add(of === "weekdays" ? value % 7 : value);
  }
  return [...found].sort((a, b) => a - b);
}

export function readCron(text: string): CronReading {
  const words = text.trim().split(/\s+/).filter(Boolean), readable: Partial<Cron> = {};
  if (words.length > FIELDS.length) return { ok: false, problem: "There are only five fields.", readable };
  if (words.length < FIELDS.length) {
    const missing = FIELDS.length - words.length;
    return { ok: false, problem: `${COUNT[missing]} field${missing === 1 ? " is" : "s are"} missing.`, readable };
  }
  let problem: string | null = null;
  FIELDS.forEach((field, index) => {
    const word = words[index] ?? "", values = numbers(word, field);
    if (typeof values === "string") { problem ??= values; return; }
    readable[field.of] = values;
    if (field.of === "days") readable.anyDay = word.startsWith("*");
    if (field.of === "weekdays") readable.anyWeekday = word.startsWith("*");
  });
  if (problem !== null) return { ok: false, problem, readable };
  const cron = readable as Cron;
  if ((cron.anyDay || cron.anyWeekday) && !cron.months.some(month => cron.days.some(day => day <= longest(month))))
    return { ok: false, problem: "That day never comes.", readable };
  return { ok: true, cron };
}

const longest = (month: number) => month === 2 ? 29 : [4, 6, 9, 11].includes(month) ? 30 : 31;
/** A day of the calendar, counted from 1970. It has no time zone. */
const dayNumber = (year: number, month: number, day: number) => Date.UTC(year, month - 1, day) / DAY;
const weekdayOf = (day: number) => (((day + 4) % 7) + 7) % 7;
function fits(cron: Cron, day: number, weekday: number): boolean {
  const a = cron.days.includes(day), b = cron.weekdays.includes(weekday);
  return cron.anyDay || cron.anyWeekday ? a && b : a || b;
}
/** The days it falls on from `start`, in order. It ends after the 40 years that hold every pair of a date and a weekday. */
function* daysFrom(cron: Cron, start: number): Generator<number> {
  const first = new Date(start * DAY);
  for (let index = first.getUTCMonth(), year = first.getUTCFullYear(), left = 40 * 12; left > 0; index += 1, left -= 1) {
    const month = (index % 12) + 1, at = year + Math.floor(index / 12);
    if (!cron.months.includes(month)) continue;
    const begin = dayNumber(at, month, 1), length = new Date(Date.UTC(at, month, 0)).getUTCDate();
    for (let day = 1; day <= length; day += 1) {
      const number = begin + day - 1;
      if (number >= start && fits(cron, day, weekdayOf(number))) yield number;
    }
  }
}

const clocks = new Map<string, Intl.DateTimeFormat>();
function clock(zone: string): Intl.DateTimeFormat {
  let found = clocks.get(zone);
  if (!found) {
    found = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" });
    clocks.set(zone, found);
  }
  return found;
}
export function isTimeZone(zone: string): boolean {
  try { clock(zone); return true; } catch { return false; }
}

export interface WallTime { year: number; month: number; day: number; hour: number; minute: number; weekday: number }
/** What the clock in that time zone shows. */
export function wallTime(at: number, zone: string): WallTime {
  const part: Record<string, number> = {};
  for (const { type, value } of clock(zone).formatToParts(at)) if (type !== "literal") part[type] = Number(value);
  const { year = 0, month = 1, day = 1, hour = 0, minute = 0 } = part;
  return { year, month, day, hour, minute, weekday: weekdayOf(dayNumber(year, month, day)) };
}
/** How far that clock is ahead of UTC, in milliseconds. */
function ahead(at: number, zone: string): number {
  const { year, month, day, hour, minute } = wallTime(at, zone);
  return Date.UTC(year, month - 1, day, hour, minute) - Math.floor(at / MINUTE) * MINUTE;
}
/** The time with the clock's own distance from UTC, as an agent can read it aloud: 2027-01-06T09:00:00+01:00. */
export function timeIn(at: number, zone: string): string {
  const offset = Math.round(ahead(at, zone) / MINUTE), two = (value: number) => String(value).padStart(2, "0");
  return `${new Date(at + offset * MINUTE).toISOString().slice(0, 19)}${offset < 0 ? "-" : "+"}${two(Math.floor(Math.abs(offset) / 60))}:${two(Math.abs(offset) % 60)}`;
}
/** "GMT+1", once above the triggers. */
export function zoneName(at: number, zone: string): string {
  if (!isTimeZone(zone)) return zone;
  const offset = ahead(at, zone) / MINUTE, hours = Math.floor(Math.abs(offset) / 60), minutes = Math.abs(offset) % 60;
  return offset === 0 ? "GMT" : `GMT${offset < 0 ? "-" : "+"}${hours}${minutes ? `:${String(minutes).padStart(2, "0")}` : ""}`;
}

/** Every moment of one day, in order. */
function momentsOf(cron: Cron, day: number, zone: string): number[] {
  const before = ahead(day * DAY - DAY, zone), after = ahead(day * DAY + 2 * DAY, zone), moments = new Set<number>();
  for (const hour of cron.hours) for (const minute of cron.minutes) {
    const shown = day * DAY + (hour * 60 + minute) * MINUTE;
    if (before === after) { moments.add(shown - before); continue; }
    const real = [shown - before, shown - after].filter(at => ahead(at, zone) === shown - at).sort((a, b) => a - b);
    const [first = shown - before, second] = real;
    moments.add(first);
    if (second !== undefined && cron.hours.length === 24 && second - first >= 60 * MINUTE) moments.add(second);
  }
  return [...moments].sort((a, b) => a - b);
}

/** The next times after `after`. None for a schedule that can't be read, so it never starts anything. */
export function nextTimes(schedule: string, zone: string, after: number, count = 3): number[] {
  const reading = readCron(schedule), found: number[] = [];
  if (!reading.ok || !isTimeZone(zone) || count < 1) return found;
  const today = wallTime(after, zone);
  for (const day of daysFrom(reading.cron, dayNumber(today.year, today.month, today.day) - 1)) {
    for (const at of momentsOf(reading.cron, day, zone)) if (at > after && found.push(at) === count) return found;
  }
  return found;
}

/** The fewest minutes between two of its times. A day at which the clock changes doesn't count. */
export function smallestDistance(cron: Cron): number {
  const times = cron.hours.flatMap(hour => cron.minutes.map(minute => hour * 60 + minute));
  const [first = 0] = times, last = times.at(-1) ?? 0;
  const within = times.slice(1).reduce((least, time, index) => Math.min(least, time - (times[index] ?? 0)), Infinity);
  const overnight = 24 * 60 - last + first;
  if (overnight >= within) return within;
  let previous = -Infinity, nights = Infinity, seen = 0;
  for (const day of daysFrom(cron, dayNumber(2024, 1, 1))) {
    nights = Math.min(nights, day - previous);
    previous = day;
    // Four years, with a leap day, hold every pair of days that can follow each other.
    if (nights === 1 || (seen += 1) > 1_500) break;
  }
  return Math.min(within, (nights - 1) * 24 * 60 + overnight);
}

/** What is wrong with it, as the menu says it, or null. */
export function scheduleProblem(schedule: string, place: keyof typeof SCHEDULE_DISTANCE): string | null {
  const reading = readCron(schedule);
  if (!reading.ok) return reading.problem;
  if (smallestDistance(reading.cron) >= SCHEDULE_DISTANCE[place]) return null;
  return place === "cloud" ? "In Cloud, once an hour is the most." : "Every 15 minutes is the most.";
}

/** The choices of its sentence. `cron`: it has none, and the sentence ends with the cron itself. */
export type ScheduleShape =
  | { every: "hours"; hours: (typeof SCHEDULE_HOURS)[number]; minute: (typeof SCHEDULE_MINUTES)[number] }
  | { every: "days"; weekdays: readonly number[]; hour: number; minute: number }
  | { every: "cron" };

export function scheduleShape(schedule: string): ScheduleShape {
  const reading = readCron(schedule), custom = { every: "cron" } as const;
  if (!reading.ok) return custom;
  const { minutes, hours, days, months, weekdays, anyDay } = reading.cron, [minute = 0] = minutes, [hour = 0] = hours;
  if (minutes.length !== 1 || months.length !== 12 || !anyDay || days.length !== 31) return custom;
  if (hours.length === 1) return { every: "days", weekdays: WEEK.filter(day => weekdays.includes(day)), hour, minute };
  const step = SCHEDULE_HOURS.find(each => hours.length === 24 / each && hours.every((value, index) => value === index * each));
  const quarter = SCHEDULE_MINUTES.find(each => each === minute);
  return weekdays.length === 7 && step !== undefined && quarter !== undefined ? { every: "hours", hours: step, minute: quarter } : custom;
}

/** The schedule for these choices. */
export function scheduleOf(shape: Exclude<ScheduleShape, { every: "cron" }>): string {
  if (shape.every === "hours") return `${shape.minute} ${shape.hours === 1 ? "*" : `*/${shape.hours}`} * * *`;
  const days = [...new Set(shape.weekdays)].sort((a, b) => a - b);
  const named = days.length === 7 || days.length === 0 ? "*" : days.join() === "1,2,3,4,5" ? "1-5" : days.join();
  return `${shape.minute} ${shape.hour} * * ${named}`;
}
