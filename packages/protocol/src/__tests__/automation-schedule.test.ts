import { describe, expect, it } from "vitest";
import {
  isTimeZone, nextTimes, readCron, SCHEDULE_HOURS, SCHEDULE_MINUTES, scheduleOf, scheduleProblem, scheduleShape, smallestDistance, timeIn, WEEK, zoneName,
} from "../automation-schedule";

const BERLIN = "Europe/Berlin", NEW_YORK = "America/New_York";
/** A Tuesday, 9:12 in Berlin. */
const NOW = "2027-01-05T09:12:00+01:00";
const next = (schedule: string, from = NOW, zone = BERLIN, count = 3) => nextTimes(schedule, zone, Date.parse(from), count).map(at => timeIn(at, zone));

describe("the next times of a schedule", () => {
  it.each<[string, string, string, string, string[]]>([
    ["every weekday", "0 9 * * 1-5", NOW, BERLIN, ["2027-01-06T09:00:00+01:00", "2027-01-07T09:00:00+01:00", "2027-01-08T09:00:00+01:00"]],
    ["over the weekend", "0 9 * * 1-5", "2027-01-08T09:00:00+01:00", BERLIN, ["2027-01-11T09:00:00+01:00", "2027-01-12T09:00:00+01:00", "2027-01-13T09:00:00+01:00"]],
    ["two days of the week", "30 7 * * 1,4", NOW, BERLIN, ["2027-01-07T07:30:00+01:00", "2027-01-11T07:30:00+01:00", "2027-01-14T07:30:00+01:00"]],
    ["a time that has passed today starts tomorrow", "0 8 * * *", NOW, BERLIN, ["2027-01-06T08:00:00+01:00", "2027-01-07T08:00:00+01:00", "2027-01-08T08:00:00+01:00"]],
    ["every 2 hours at half past", "30 */2 * * *", NOW, BERLIN, ["2027-01-05T10:30:00+01:00", "2027-01-05T12:30:00+01:00", "2027-01-05T14:30:00+01:00"]],
    ["over midnight", "0 */12 * * *", NOW, BERLIN, ["2027-01-05T12:00:00+01:00", "2027-01-06T00:00:00+01:00", "2027-01-06T12:00:00+01:00"]],
    ["the 1st, through summer time", "0 8 1 * *", "2027-02-26T12:00:00+01:00", BERLIN, ["2027-03-01T08:00:00+01:00", "2027-04-01T08:00:00+02:00", "2027-05-01T08:00:00+02:00"]],
    ["the 31st only where a month has one", "0 8 31 * *", NOW, BERLIN, ["2027-01-31T08:00:00+01:00", "2027-03-31T08:00:00+02:00", "2027-05-31T08:00:00+02:00"]],
    ["the leap day", "0 8 29 2 *", NOW, BERLIN, ["2028-02-29T08:00:00+01:00", "2032-02-29T08:00:00+01:00", "2036-02-29T08:00:00+01:00"]],
    ["over the century without a leap day", "0 8 29 2 *", "2096-03-01T00:00:00Z", "UTC", ["2104-02-29T08:00:00+00:00", "2108-02-29T08:00:00+00:00", "2112-02-29T08:00:00+00:00"]],
    ["a date or a weekday, where both are named", "0 9 10 * 5", NOW, BERLIN, ["2027-01-08T09:00:00+01:00", "2027-01-10T09:00:00+01:00", "2027-01-15T09:00:00+01:00"]],
    ["names and a Sunday written as 7", "0 9 * JAN Sat,7", NOW, BERLIN, ["2027-01-09T09:00:00+01:00", "2027-01-10T09:00:00+01:00", "2027-01-16T09:00:00+01:00"]],
    ["another year", "0 0 1 1 *", NOW, BERLIN, ["2028-01-01T00:00:00+01:00", "2029-01-01T00:00:00+01:00", "2030-01-01T00:00:00+01:00"]],
    ["a zone half an hour off", "0 9 * * *", NOW, "Asia/Kolkata", ["2027-01-06T09:00:00+05:30", "2027-01-07T09:00:00+05:30", "2027-01-08T09:00:00+05:30"]],
    ["a zone that is a day ahead", "0 9 * * 3", NOW, "Pacific/Auckland", ["2027-01-06T09:00:00+13:00", "2027-01-13T09:00:00+13:00", "2027-01-20T09:00:00+13:00"]],
  ])("%s", (_, schedule, from, zone, expected) => expect(next(schedule, from, zone)).toEqual(expected));

  describe("when summer time begins and ends", () => {
    it.each<[string, string, string, string, string[]]>([
      ["9:00 stays 9:00 in spring", "0 9 * * *", "2027-03-27T12:00:00+01:00", BERLIN, ["2027-03-28T09:00:00+02:00", "2027-03-29T09:00:00+02:00"]],
      ["9:00 stays 9:00 in autumn", "0 9 * * *", "2027-10-30T12:00:00+02:00", BERLIN, ["2027-10-31T09:00:00+01:00", "2027-11-01T09:00:00+01:00"]],
      ["a time that isn't there comes an hour later", "30 2 * * *", "2027-03-27T12:00:00+01:00", BERLIN, ["2027-03-28T03:30:00+02:00", "2027-03-29T02:30:00+02:00"]],
      ["and doesn't count twice where that time is named too", "0 2,3 * * *", "2027-03-28T00:00:00+01:00", BERLIN, ["2027-03-28T03:00:00+02:00", "2027-03-29T02:00:00+02:00"]],
      ["a time that is there twice counts once", "30 2 * * *", "2027-10-30T12:00:00+02:00", BERLIN, ["2027-10-31T02:30:00+02:00", "2027-11-01T02:30:00+01:00"]],
      ["and not again after its first time", "30 2 * * *", "2027-10-31T02:31:00+02:00", BERLIN, ["2027-11-01T02:30:00+01:00", "2027-11-02T02:30:00+01:00"]],
      ["every hour is every hour in spring", "0 * * * *", "2027-03-28T00:30:00+01:00", BERLIN, ["2027-03-28T01:00:00+01:00", "2027-03-28T03:00:00+02:00", "2027-03-28T04:00:00+02:00"]],
      ["every hour is every hour in autumn", "0 * * * *", "2027-10-31T01:30:00+02:00", BERLIN, ["2027-10-31T02:00:00+02:00", "2027-10-31T02:00:00+01:00", "2027-10-31T03:00:00+01:00"]],
      ["every 15 minutes, too", "*/15 * * * *", "2027-10-31T02:40:00+02:00", BERLIN, ["2027-10-31T02:45:00+02:00", "2027-10-31T02:00:00+01:00", "2027-10-31T02:15:00+01:00"]],
      ["every 2 hours doesn't double one", "0 */2 * * *", "2027-10-31T01:30:00+02:00", BERLIN, ["2027-10-31T02:00:00+02:00", "2027-10-31T04:00:00+01:00"]],
      ["on the other dates of another zone, spring", "30 2 * * *", "2027-03-13T12:00:00-05:00", NEW_YORK, ["2027-03-14T03:30:00-04:00", "2027-03-15T02:30:00-04:00"]],
      ["on the other dates of another zone, autumn", "30 1 * * *", "2027-11-06T12:00:00-04:00", NEW_YORK, ["2027-11-07T01:30:00-04:00", "2027-11-08T01:30:00-05:00"]],
      ["where the clock changes by half an hour", "15 2 * * *", "2027-10-02T12:00:00+10:30", "Australia/Lord_Howe", ["2027-10-03T02:45:00+11:00", "2027-10-04T02:15:00+11:00"]],
      ["where it changes at midnight", "0 0 * * *", "2027-04-29T12:00:00+02:00", "Africa/Cairo", ["2027-04-30T01:00:00+03:00", "2027-05-01T00:00:00+03:00"]],
    ])("%s", (_, schedule, from, zone, expected) => expect(next(schedule, from, zone, expected.length)).toEqual(expected));
  });

  it("comes after the moment asked about, never at it", () =>
    expect(next("0 9 * * *", "2027-01-05T09:00:00+01:00")[0]).toBe("2027-01-06T09:00:00+01:00"));
  it("is the same read on from each of its times", () => {
    const all = nextTimes("20 */3 * * 1-5", BERLIN, Date.parse("2027-03-20T00:00:00Z"), 200);
    let at = Date.parse("2027-03-20T00:00:00Z");
    for (const expected of all) expect(at = nextTimes("20 */3 * * 1-5", BERLIN, at, 1)[0] ?? 0).toBe(expected);
    expect(new Set(all).size).toBe(200);
  });
  it.each(["0 25 1 * *", "0 8 1", "", "0 0 30 2 *", "0 0 31 4,6 *"])("never starts anything that can't be read: %j", schedule => expect(next(schedule)).toEqual([]));
  it("has no times in a time zone that isn't one", () => {
    expect(isTimeZone("Europe/Atlantis")).toBe(false);
    expect(nextTimes("0 9 * * *", "Europe/Atlantis", 0)).toEqual([]);
  });
});

describe("a cron that can't be", () => {
  it.each([
    ["0 25 1 * *", "The hours go from 0 to 23."], ["60 8 * * *", "The minutes go from 0 to 59."], ["0 8 0 * *", "The days go from 1 to 31."],
    ["0 8 * 13 *", "The months go from 1 to 12."], ["0 8 * * 8", "The weekdays go from 0 to 7."], ["*/90 * * * *", "The minutes go from 0 to 59."],
    ["0 8 1", "Two fields are missing."], ["0 8 1 *", "One field is missing."], ["0", "Four fields are missing."], ["  ", "Five fields are missing."],
    ["0 8 * * * *", "There are only five fields."], ["x 8 * * *", "The minutes can’t be read."], ["0 9-5 * * *", "The hours can’t be read."],
    ["0/15 * * * *", "The minutes can’t be read."], ["*/0 * * * *", "The minutes can’t be read."], ["0 8 , * *", "The days can’t be read."], ["0 8 L * *", "The days can’t be read."],
    ["0 0 30 2 *", "That day never comes."],
  ])("%j: %s", (schedule, problem) => {
    expect(readCron(schedule)).toMatchObject({ ok: false, problem });
    expect(scheduleProblem(schedule, "computer")).toBe(problem);
  });
});

describe("how often it may start", () => {
  it.each<[string, number]>([
    ["*/15 * * * *", 15], ["*/5 * * * *", 5], ["0 * * * *", 60], ["0 9 * * *", 1440], ["0 9 * * 1", 7 * 1440], ["0,50 9 * * *", 50],
    ["50 23,0 * * *", 60], ["0 0,23 * * *", 60], ["30 0,23 * * *", 60], ["0,30 0,23 * * 1", 30], ["*/20 23 * * *", 20], ["0 8 29 2 *", 1461 * 1440],
  ])("%s: %i minutes", (schedule, minutes) => {
    const reading = readCron(schedule);
    expect(reading.ok && smallestDistance(reading.cron)).toBe(minutes);
  });
  it("sees two times on either side of midnight, and only where both days are meant", () => {
    const distance = (schedule: string) => { const reading = readCron(schedule); return reading.ok ? smallestDistance(reading.cron) : 0; };
    expect(distance("0,50 0,23 * * *")).toBe(10);
    expect(distance("10 0,23 * * *")).toBe(60);
    expect(distance("10 0,23 * * 1")).toBe(23 * 60);
    expect(distance("10 0,23 29,1 2,3 *")).toBe(60);
  });
  it("is once an hour in Cloud and every 15 minutes on a computer", () => {
    expect(scheduleProblem("*/15 * * * *", "cloud")).toBe("In Cloud, once an hour is the most.");
    expect(scheduleProblem("*/15 * * * *", "computer")).toBeNull();
    expect(scheduleProblem("*/10 * * * *", "computer")).toBe("Every 15 minutes is the most.");
    expect(scheduleProblem("0 * * * *", "cloud")).toBeNull();
  });
});

describe("the choices of a sentence", () => {
  it("come back from the cron they were written to", () => {
    for (const hours of SCHEDULE_HOURS) for (const minute of SCHEDULE_MINUTES) {
      const shape = { every: "hours", hours, minute } as const;
      expect(scheduleShape(scheduleOf(shape))).toEqual(shape);
    }
    for (let days = 1; days < 128; days += 1) {
      const shape = { every: "days", weekdays: WEEK.filter((_, index) => days & (1 << index)), hour: 7, minute: 30 } as const;
      expect(scheduleShape(scheduleOf(shape))).toEqual(shape);
    }
  });
  it.each([
    [{ every: "hours", hours: 1, minute: 0 }, "0 * * * *"], [{ every: "hours", hours: 2, minute: 30 }, "30 */2 * * *"],
    [{ every: "days", weekdays: [1, 2, 3, 4, 5], hour: 9, minute: 0 }, "0 9 * * 1-5"], [{ every: "days", weekdays: [6, 0], hour: 9, minute: 0 }, "0 9 * * 0,6"],
    [{ every: "days", weekdays: [...WEEK], hour: 9, minute: 0 }, "0 9 * * *"],
  ] as const)("%j is %s", (shape, schedule) => expect(scheduleOf(shape)).toBe(schedule));
  it.each(["0 8 1 * *", "*/15 * * * *", "10 * * * *", "0 */5 * * *", "0 9,17 * * *", "0 9 * 1 *", "0 */2 * * 1-5", "0 9 1-31 * 1", "0 25 * * *", "0 8 1"])("has none for %s", schedule =>
    expect(scheduleShape(schedule)).toEqual({ every: "cron" }));
});

it("says the time zone once, as its distance from GMT", () => {
  const winter = Date.parse(NOW), summer = Date.parse("2027-07-01T12:00:00Z");
  expect([zoneName(winter, BERLIN), zoneName(summer, BERLIN), zoneName(winter, "Asia/Kolkata"), zoneName(winter, "UTC"), zoneName(winter, "America/St_Johns")]).toEqual(["GMT+1", "GMT+2", "GMT+5:30", "GMT", "GMT-3:30"]);
});
