import { describe, expect, it } from "vitest";

import type { AutomationRow, AutomationRun } from "@zeros/protocol/automations";

import { dayTitle, lastRunWords, nextRunWords, runLine, runTimeWords, tookWords } from "../automation-words";
import { pullRequest, rowOf, runOf } from "./automation-fixtures";

const at = (month: number, day: number, hour = 0, minute = 0, year = 2027) =>
  new Date(year, month - 1, day, hour, minute).toISOString();
/** Tuesday 5 January 2027, 9:12. */
const NOW = Date.parse(at(1, 5, 9, 12));
const run = (patch: Partial<AutomationRun>) => runOf({ startedAt: at(1, 5, 9), ...patch });
const words = (patch: Partial<AutomationRun>, more: Partial<AutomationRow> = {}) => lastRunWords(rowOf("a", more), run(patch), NOW);

describe("the next run", () => {
  it.each([
    [at(1, 5, 10), "Today, 10:00"],
    [at(1, 6, 9), "Tomorrow, 9:00"],
    [at(1, 8, 16), "Friday, 16:00"],
    [at(1, 11, 7, 30), "Monday, 7:30"],
    // A week from today has today's weekday, so it is the date.
    [at(1, 12, 9), "12 January, 9:00"],
    [at(2, 1, 9), "1 February, 9:00"],
  ])("%s is %s", (next, expected) => expect(nextRunWords(next, NOW)).toBe(expected));

  it("counts days, not 24 hours, across midnight and a clock change", () => {
    expect(nextRunWords(at(1, 6, 0, 5), Date.parse(at(1, 5, 23, 55)))).toBe("Tomorrow, 0:05");
    expect(nextRunWords(at(3, 29, 9), Date.parse(at(3, 27, 23)))).toBe("Monday, 9:00");
  });
});

describe("the last run", () => {
  it.each<[Partial<AutomationRun>, string]>([
    [{ endedAt: at(1, 5, 9, 4) }, "Today at 9:00, 4 min"],
    [{ startedAt: at(1, 4, 16, 20), endedAt: at(1, 4, 16, 22) }, "Yesterday at 16:20, 2 min"],
    [{ startedAt: at(12, 18, 16, 0, 2026), endedAt: at(12, 18, 16, 1, 2026) }, "18 December, 1 min"],
    [{ state: "needs_you", result: "May I change the lockfile?", link: pullRequest(47) }, "#47: May I change the lockfile?"],
    [{ state: "working", result: "Round the total once", link: pullRequest(48) }, "#48 Round the total once"],
    [{ state: "working", startedAt: at(1, 5, 9, 8) }, "Today at 9:08, 4 min"],
    [{ state: "skipped", startedAt: null, reason: { code: "still_working" } }, "The run before was still working"],
    [{ state: "skipped", startedAt: null, reason: { code: "cloud_minutes" } }, "No Cloud minutes left"],
    [{ state: "waiting", startedAt: null, reason: { code: "run_before", about: "#48" } }, "After #48"],
    [{ state: "waiting", startedAt: null, reason: { code: "place_away", about: "Studio Mac" } }, "Runs when Studio Mac is back"],
    [{ state: "failed", result: "Codex stopped after 2 min" }, "Codex stopped after 2 min"],
    [{ state: "stopped", reason: { code: "by_person" }, startedAt: at(1, 1, 16) }, "You stopped it on Friday"],
    [{ state: "stopped", reason: { code: "by_person" }, startedAt: at(1, 4, 16) }, "You stopped it yesterday"],
    [{ state: "stopped", reason: { code: "time_limit", about: "2" } }, "Took longer than 2 hours"],
    [{ state: "missed", at: at(1, 4, 7, 30), startedAt: null, reason: { code: "computer_off", about: "Studio Linux" } }, "Yesterday, Studio Linux was off"],
    [{ state: "missed", at: at(1, 5, 2), startedAt: null, reason: { code: "closed" } }, "Today, Zeros was closed"],
    // A word of a later version of the place.
    [{ state: "unknown", reason: { code: "unknown" }, endedAt: at(1, 5, 9, 4) }, "Today at 9:00, 4 min"],
  ])("%j", (patch, expected) => expect(words(patch)).toBe(expected));

  it("says Off first when it turned itself off", () => {
    const problem = { code: "tool_signed_out", field: "tools", message: "Billing isn’t signed in." } as const;
    expect(
      words(
        { state: "failed", reason: { code: "problem", problem } },
        { on: false, turnedOff: { why: "failures", at: at(1, 1, 8), problem } },
      ),
    ).toBe("Off. Billing isn’t signed in");
  });
});

it("says why before what the place wrote, and that where no reason is known", () => {
  expect(runLine(run({ reason: { code: "asleep", about: "Studio Mac" }, result: "Asleep" }))).toBe("Studio Mac was asleep");
  expect(runLine(run({ reason: { code: "unknown" }, result: "The battery was empty" }))).toBe("The battery was empty");
  expect(runLine(run({ reason: { code: "problem" }, result: "Billing isn’t signed in" }))).toBe("Billing isn’t signed in");
  expect(runLine(run({}))).toBeUndefined();
});

describe("how long it took", () => {
  const took = (seconds: number, patch: Partial<AutomationRun> = {}) =>
    tookWords(run({ endedAt: new Date(Date.parse(at(1, 5, 9)) + seconds * 1000).toISOString(), ...patch }), NOW);
  it.each([
    [38, "1 min"],
    [108, "2 min"],
    [246, "4 min"],
    [7200, "2 h"],
  ])("%i seconds are %s", (seconds, expected) => expect(took(seconds)).toBe(expected));

  it("counts on while it works, and is silent before it began", () => {
    expect(tookWords(run({ state: "working", startedAt: at(1, 5, 9, 8) }), NOW)).toBe("4 min");
    expect(tookWords(run({ state: "working", startedAt: new Date(NOW - 25_000).toISOString() }), NOW)).toBe("25s");
    expect(tookWords(run({ state: "waiting", at: at(1, 5, 9), startedAt: null }), NOW)).toBeUndefined();
    expect(tookWords(run({ state: "missed", at: at(1, 5, 9), startedAt: null }), NOW)).toBeUndefined();
  });
});

it("names the day of a list of runs, and the day beside a run that stands elsewhere", () => {
  expect([at(1, 5, 9), at(1, 4, 9), at(1, 1, 9), at(12, 31, 9, 0, 2026)].map((day) => dayTitle(day, NOW))).toEqual([
    "Today",
    "Yesterday",
    "Friday 1 January",
    "Thursday 31 December",
  ]);
  expect([at(1, 5, 9), at(1, 4, 9), at(1, 1, 9)].map((time) => runTimeWords(time, NOW))).toEqual([
    "Today 9:00",
    "Yesterday 9:00",
    "Fri 1 Jan 9:00",
  ]);
});
