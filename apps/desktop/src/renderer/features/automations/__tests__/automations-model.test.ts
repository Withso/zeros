import { describe, expect, it } from "vitest";

import type { Automation, AutomationRun } from "../automation-types";
import {
  canRunNow,
  NO_AUTOMATIONS_FILTER,
  NO_RUNS_FILTER,
  orderAutomations,
  placeChoices,
  runDays,
  shownAutomations,
  shownRuns,
} from "../automations-model";

const at = (day: number, hour: number) => new Date(2027, 0, day, hour).toISOString();
const NOW = Date.parse(at(5, 10));
const run = (runId: string, patch: Partial<AutomationRun> = {}): AutomationRun => ({
  runId,
  automationId: "a",
  automationName: "Morning triage",
  state: "done",
  startedBy: "schedule",
  startedAt: at(5, 9),
  ...patch,
});
const automation = (id: string, patch: Partial<Automation> = {}): Automation => ({
  id,
  name: id,
  on: true,
  trigger: ["schedule"],
  ...patch,
});
const mac = { id: "mac", kind: "mac", name: "This Mac" } as const;
const cloud = { id: "cloud", kind: "cloud", name: "Cloud" } as const;
const studio = { id: "c1", kind: "computer", name: "Studio Mac" } as const;
const ids = (list: readonly Automation[]) => list.map(({ id }) => id);

it("puts what needs you first, then what works, then the next run first, and off ones last", () => {
  const list = [
    automation("off", { on: false, nextRun: at(5, 11) }),
    automation("friday", { nextRun: at(8, 16) }),
    automation("working", { lastRun: run("1", { state: "working" }) }),
    automation("tomorrow", { nextRun: at(6, 9) }),
    automation("turned itself off", { on: false, offAfterFailures: true }),
    automation("asks", { lastRun: run("2", { state: "needs_you" }) }),
    automation("when it happens", { trigger: ["github"] }),
  ];
  expect(ids(orderAutomations(list))).toEqual([
    "turned itself off",
    "asks",
    "working",
    "tomorrow",
    "friday",
    "when it happens",
    "off",
  ]);
});

describe("the search and the filter", () => {
  const list = [
    automation("fix", { trigger: ["github"], starts: "Checks fail in ledger", place: mac, lastRun: run("1", { state: "needs_you" }) }),
    automation("cost", { on: false, blocked: { message: "Billing isn’t signed in.", fix: "Sign in" }, place: mac }),
    automation("triage", { starts: "Every weekday at 9:00", place: cloud, model: "Opus 5.6", tools: ["Tracker"] }),
    automation("updates", { starts: "Every Monday at 7:30", place: studio }),
    automation("", { id: "new", on: false, trigger: [] }),
  ];
  const find = (query: string, filter = {}) => ids(shownAutomations(list, query, { ...NO_AUTOMATIONS_FILTER, ...filter }));

  it("finds the name, the trigger, the place, and the model and tools the list doesn’t show", () => {
    expect(find("TRIAGE")).toEqual(["triage"]);
    expect(find("monday")).toEqual(["updates"]);
    expect(find("studio")).toEqual(["updates"]);
    expect(find("opus")).toEqual(["triage"]);
    expect(find("tracker 9:00")).toEqual(["triage"]);
    expect(find("untitled")).toEqual(["new"]);
    expect(find("zebra")).toEqual([]);
  });

  it("takes any choice of one group and needs every group", () => {
    expect(find("", { stands: ["needs_you"] })).toEqual(["fix", "cost"]);
    expect(find("", { stands: ["off"] })).toEqual(["cost", "new"]);
    expect(find("", { places: ["mac", "c1"] })).toEqual(["fix", "cost", "updates"]);
    expect(find("", { places: ["mac"], startedBy: ["github"] })).toEqual(["fix"]);
    expect(find("ledger", { stands: ["off"] })).toEqual([]);
  });

  it("returns the same list while nothing is searched or filtered", () => {
    expect(shownAutomations(list, "  ", NO_AUTOMATIONS_FILTER)).toBe(list);
  });

  it("offers This Mac, Cloud and each computer once", () => {
    expect(placeChoices([...list, automation("again", { place: studio })]).map(({ label }) => label)).toEqual([
      "This Mac",
      "Cloud",
      "Studio Mac",
    ]);
  });
});

it("can’t run without a project or instructions, or beside a run by hand", () => {
  expect(canRunNow(automation("a", { on: false, missing: ["trigger"] }))).toBe(true);
  expect(canRunNow(automation("a", { missing: ["instructions"] }))).toBe(false);
  expect(canRunNow(automation("a", { missing: ["project"] }))).toBe(false);
  expect(canRunNow(automation("a", { lastRun: run("1", { state: "working" }) }))).toBe(true);
  expect(canRunNow(automation("a", { lastRun: run("1", { state: "working", startedBy: "hand" }) }))).toBe(false);
});

describe("all runs", () => {
  const runs = [
    run("working", { state: "working" }),
    run("done"),
    run("yesterday", { startedAt: at(4, 9), result: "Two comments", output: { kind: "comment", number: 47 } }),
    run("asked", { state: "needs_you", startedAt: at(4, 8) }),
    run("friday", { startedAt: at(1, 9), state: "failed", startedBy: "hand" }),
  ];

  it("goes day by day in the order given, with what needs you on top of today", () => {
    expect(runDays(runs, NOW).map(({ title, runs: day }) => [title, ...day.map(({ runId }) => runId)])).toEqual([
      ["Today", "asked", "working", "done"],
      ["Yesterday", "yesterday"],
      ["Friday 1 January", "friday"],
    ]);
  });

  it("searches what a row says and filters by how it ended and who started it", () => {
    const find = (query: string, filter = {}) => shownRuns(runs, query, { ...NO_RUNS_FILTER, ...filter }).map(({ runId }) => runId);
    expect(find("#47")).toEqual(["yesterday"]);
    expect(find("comments triage")).toEqual(["yesterday"]);
    expect(find("", { states: ["failed", "needs_you"] })).toEqual(["asked", "friday"]);
    expect(find("", { startedBy: ["hand"] })).toEqual(["friday"]);
    expect(shownRuns(runs, "", NO_RUNS_FILTER)).toBe(runs);
  });
});
