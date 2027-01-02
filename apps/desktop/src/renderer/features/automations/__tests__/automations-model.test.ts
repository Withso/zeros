import { describe, expect, it } from "vitest";

import type { AutomationRow } from "@zeros/protocol/automations";

import {
  canRunNow,
  NO_AUTOMATIONS_FILTER,
  NO_RUNS_FILTER,
  orderAutomations,
  placeChoices,
  rowOpens,
  runDays,
  shownAutomations,
  shownRuns,
} from "../automations-model";
import { missing, rowOf, runOf } from "./automation-fixtures";

const at = (day: number, hour: number) => new Date(2027, 0, day, hour).toISOString();
const NOW = Date.parse(at(5, 10));
const run = (runId: string, patch: Parameters<typeof runOf>[0] = {}) => runOf({ runId, startedAt: at(5, 9), ...patch });
const studio = { place: "c1", names: { place: "Studio Mac" } };
const ids = (list: readonly AutomationRow[]) => list.map(({ id }) => id);

it("puts what needs you first, then what works, the next run, what GitHub starts, and off ones last", () => {
  const list = [
    rowOf("off", { on: false, nextRun: at(5, 11) }),
    rowOf("when it happens", { startsBy: ["github"] }),
    rowOf("friday", { nextRun: at(8, 16) }),
    rowOf("both", { startsBy: ["github", "schedule"], nextRun: at(7, 9) }),
    rowOf("working", { lastRun: run("1", { state: "working" }), nextRun: at(9, 9) }),
    rowOf("tomorrow", { nextRun: at(6, 9) }),
    rowOf("turned itself off", { on: false, turnedOff: { why: "failures", at: at(4, 9), problem: null } }),
    rowOf("asks", { lastRun: run("2", { state: "needs_you" }), nextRun: at(5, 11) }),
    rowOf("signed out", { blocked: { code: "tool_signed_out", field: "tools", message: "", fix: { do: "sign_in", label: "Sign in" } } }),
  ];
  expect(ids(orderAutomations(list))).toEqual([
    "turned itself off",
    "asks",
    "signed out",
    "working",
    "tomorrow",
    "both",
    "friday",
    "when it happens",
    "off",
  ]);
  expect(ids(list)[0]).toBe("off");
});

it("opens the run that needs you, failed or works, the editor of an unfinished one, and else its page", () => {
  const opens = (patch: Parameters<typeof rowOf>[1]) => rowOpens(rowOf("a", patch));
  for (const state of ["needs_you", "failed", "working"] as const) expect(opens({ lastRun: run("1", { state }) })).toBe("run");
  for (const state of ["done", "waiting", "stopped", "missed", "skipped"] as const)
    expect(opens({ lastRun: run("1", { state }) })).toBe("page");
  expect(opens({})).toBe("page");
  // Nothing to open: its workspace never began.
  expect(opens({ lastRun: run("1", { state: "failed", sessionId: null }) })).toBe("page");
  expect(opens({ on: false, startsBy: [], blocked: missing("projects") })).toBe("editor");
  expect(opens({ on: false, blocked: missing("instructions") })).toBe("editor");
  expect(opens({ on: false, blocked: missing("instructions"), lastRun: run("1", { state: "failed" }) })).toBe("run");
});

describe("the search and the filter", () => {
  const list = [
    rowOf("fix", { startsBy: ["github"], starts: "Checks fail in ledger", lastRun: run("1", { state: "needs_you" }) }),
    rowOf("cost", { on: false, blocked: { code: "tool_signed_out", field: "tools", message: "", fix: { do: "sign_in", label: "Sign in" } } }),
    rowOf("triage", { place: "cloud", model: "gpt-5", names: { tools: { t: "Tracker" } } }),
    rowOf("updates", { starts: "Every Monday at 7:30", ...studio }),
    rowOf("new", { name: "", on: false, startsBy: [], starts: "No trigger yet", place: "cloud" }),
  ];
  const find = (query: string, filter = {}) => ids(shownAutomations(list, query, { ...NO_AUTOMATIONS_FILTER, ...filter }));

  it("finds the name, the trigger, the place, and the model and tools the list doesn’t show", () => {
    expect(find("TRIAGE")).toEqual(["triage"]);
    expect(find("monday")).toEqual(["updates"]);
    expect(find("studio")).toEqual(["updates"]);
    expect(find("gpt")).toEqual(["triage"]);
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
    expect(placeChoices([...list, rowOf("again", studio)]).map(({ label }) => label)).toEqual([
      "This Mac",
      "Cloud",
      "Studio Mac",
    ]);
  });
});

it("can’t run while something is missing, or beside a run by hand", () => {
  expect(canRunNow(rowOf("a", { on: false }))).toBe(true);
  expect(canRunNow(rowOf("a", { startsBy: [] }))).toBe(false);
  expect(canRunNow(rowOf("a", { blocked: missing("instructions") }))).toBe(false);
  expect(canRunNow(rowOf("a", { lastRun: run("1", { state: "working" }) }))).toBe(true);
  expect(canRunNow(rowOf("a", { lastRun: run("1", { state: "working", startedBy: "person" }) }))).toBe(false);
});

describe("all runs", () => {
  const runs = [
    run("done"),
    run("waiting", { state: "waiting", at: at(5, 9), startedAt: null }),
    run("working", { state: "working" }),
    run("friday", { startedAt: at(1, 9), state: "failed", startedBy: "person" }),
    run("yesterday", { startedAt: at(4, 9), result: "Two comments", link: { kind: "comment", label: "#47" } }),
    run("missed", { state: "missed", at: at(4, 10), startedAt: null }),
    run("asked", { state: "needs_you", startedAt: at(4, 8) }),
  ];

  it("puts what needs you, works and waits on top of today, and goes day by day, newest first", () => {
    expect(runDays(runs, NOW).map(({ title, runs: day }) => [title, ...day.map(({ runId }) => runId)])).toEqual([
      ["Today", "asked", "working", "waiting", "done"],
      ["Yesterday", "missed", "yesterday"],
      ["Friday 1 January", "friday"],
    ]);
  });

  it("searches what a row says and filters by how it ended and who started it", () => {
    const find = (query: string, filter = {}) => shownRuns(runs, query, { ...NO_RUNS_FILTER, ...filter }).map(({ runId }) => runId);
    expect(find("#47")).toEqual(["yesterday"]);
    expect(find("comments triage")).toEqual(["yesterday"]);
    expect(find("", { state: ["failed", "needs_you"] })).toEqual(["friday", "asked"]);
    expect(find("", { startedBy: ["person"] })).toEqual(["friday"]);
    expect(shownRuns(runs, "", NO_RUNS_FILTER)).toBe(runs);
  });
});
