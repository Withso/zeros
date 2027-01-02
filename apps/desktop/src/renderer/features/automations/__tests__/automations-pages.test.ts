// @vitest-environment jsdom
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AllRuns, type AllRunsProps } from "../all-runs";
import type { Automation, AutomationRun } from "../automation-types";
import { AutomationsHome, type AutomationsHomeProps } from "../automations-home";

const at = (day: number, hour: number, minute = 0) => new Date(2027, 0, day, hour, minute).toISOString();
const NOW = Date.parse(at(5, 9, 12));
const question: AutomationRun = {
  runId: "r1",
  automationId: "fix",
  automationName: "Fix failing checks",
  state: "needs_you",
  result: "May I change the lockfile?",
  output: { kind: "pull_request", number: 47 },
  startedBy: "github",
  startedAt: at(5, 8, 47),
  sessionId: "s1",
};
const done: AutomationRun = {
  runId: "r2",
  automationId: "triage",
  automationName: "Morning triage",
  state: "done",
  result: "6 new issues, 3 matter today",
  output: { kind: "notification" },
  startedBy: "schedule",
  startedAt: at(5, 9),
  endedAt: at(5, 9, 4),
  sessionId: "s2",
};
const fix: Automation = {
  id: "fix",
  name: "Fix failing checks",
  on: true,
  trigger: ["github"],
  starts: "Checks fail on a pull request of mine, in ledger",
  place: { id: "mac", kind: "mac", name: "This Mac" },
  lastRun: question,
};
const cost: Automation = {
  id: "cost",
  name: "Monthly cost report",
  on: false,
  offAfterFailures: true,
  blocked: { message: "Billing isn’t signed in.", fix: "Sign in" },
  trigger: ["schedule"],
  starts: "On the 1st of the month at 8:00",
};
const triage: Automation = {
  id: "triage",
  name: "Morning triage",
  on: true,
  trigger: ["schedule"],
  starts: "Every weekday at 9:00",
  place: { id: "cloud", kind: "cloud", name: "Cloud" },
  lastRun: done,
  nextRun: at(6, 9),
};
const untitled: Automation = { id: "new", name: "", on: false, trigger: [], missing: ["project", "trigger", "instructions"] };
const LIST = [fix, cost, triage, untitled];

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const render = (element: ReactElement) => act(() => root.render(element));
const button = (name: string, scope: ParentNode = host) =>
  [...scope.querySelectorAll<HTMLElement>("button, [role^='menuitem']")].find(
    (item) => (item.getAttribute("aria-label") ?? item.textContent) === name,
  )!;
const click = (name: string) => act(() => button(name).click());
const type = (value: string) =>
  act(() => {
    const input = host.querySelector("input")!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
const openMenu = (name: string) =>
  act(async () => {
    button(name).dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await Promise.resolve();
  });
const choose = (name: string) => act(() => button(name, document.body).click());
const menuItems = () =>
  [...document.querySelectorAll<HTMLElement>("[role^='menuitem']")].map(
    (item) => `${item.textContent}${item.hasAttribute("data-disabled") ? " (disabled)" : ""}`,
  );
const rows = () => [...host.querySelectorAll("[data-automation]")].map((row) => row.getAttribute("data-automation"));
const cells = (id: string) =>
  [...host.querySelectorAll(`[data-automation="${id}"] > *`)].map((cell) => cell.textContent);

describe("the home page", () => {
  const props = (patch: Partial<AutomationsHomeProps> = {}): AutomationsHomeProps => ({
    active: true,
    automations: LIST,
    failed: false,
    now: NOW,
    actions: {
      open: vi.fn(),
      openRun: vi.fn(),
      fix: vi.fn(),
      edit: vi.fn(),
      runNow: vi.fn(),
      setOn: vi.fn(),
      duplicate: vi.fn(),
      remove: vi.fn(),
    },
    onRetry: vi.fn(),
    onNew: vi.fn(),
    onExample: vi.fn(),
    onAllRuns: vi.fn(),
    ...patch,
  });
  const show = (patch: Partial<AutomationsHomeProps> = {}) => {
    const value = props(patch);
    render(createElement(AutomationsHome, value));
    return value;
  };

  it("shows three examples and no search, filter or All runs without automations", () => {
    const { onExample, onNew } = show({ automations: [] });
    expect(host.querySelector("h2")?.textContent).toBe("Examples");
    expect(host.querySelector("input")).toBeNull();
    expect(button("All runs")).toBeUndefined();
    act(() => [...host.querySelectorAll("button")].at(-1)!.click());
    expect(onExample).toHaveBeenCalledWith(expect.objectContaining({ name: "Fix failing checks" }));
    click("New automation");
    expect(onNew).toHaveBeenCalledTimes(1);
  });

  it("says in each row what starts it, where, how it ended and what comes next", () => {
    show();
    expect(cells("fix")).toEqual([
      "Fix failing checksChecks fail on a pull request of mine, in ledger",
      "This Mac",
      "Needs you#47: May I change the lockfile?",
      "Answer",
      "",
    ]);
    expect(cells("triage").slice(1, 4)).toEqual(["Cloud", "DoneToday at 9:00, 4 min", "Tomorrow, 9:00"]);
    expect(cells("new")).toEqual(["UntitledNo trigger yet", "", "Never run", "Off", ""]);
  });

  it("is a table whose rows open with the keyboard", () => {
    const { actions } = show();
    expect([...host.querySelectorAll("[role=columnheader]")].map((cell) => cell.textContent)).toEqual([
      "Name",
      "Where",
      "Last run",
      "Next",
      "More",
    ]);
    const row = host.querySelector('[data-automation="triage"]')!;
    expect([...row.querySelectorAll("button")].map((item) => item.getAttribute("aria-label") ?? item.textContent)).toEqual([
      "Morning triage",
      "More for Morning triage",
    ]);
    click("Morning triage");
    expect(actions.open).toHaveBeenCalledWith(triage);
  });

  it("answers the question and repairs the sign-in from the row", () => {
    const { actions } = show();
    click("Answer Fix failing checks");
    expect(actions.openRun).toHaveBeenCalledWith(question);
    click("Sign in for Monthly cost report");
    expect(actions.fix).toHaveBeenCalledWith(cost);
    expect(actions.open).not.toHaveBeenCalled();
  });

  it("has every action in the row’s menu, and keeps what can’t be done in place", async () => {
    const { actions } = show();
    await openMenu("More for Morning triage");
    expect(menuItems()).toEqual(["Open last run", "Edit", "Run now", "Turn off", "Duplicate", "Delete"]);
    choose("Turn off");
    expect(actions.setOn).toHaveBeenCalledWith(triage, false);
    await openMenu("More for Untitled");
    expect(menuItems()).toEqual([
      "Open last run (disabled)",
      "Edit",
      "Run now (disabled)",
      "Turn on",
      "Duplicate",
      "Delete",
    ]);
  });

  it("closes its menu when the page is left", async () => {
    const value = show();
    await openMenu("More for Morning triage");
    expect(menuItems()).not.toEqual([]);
    render(createElement(AutomationsHome, { ...value, active: false }));
    expect(menuItems()).toEqual([]);
    render(createElement(AutomationsHome, value));
    expect(menuItems()).toEqual([]);
  });

  it("filters while the menu stays open, and its button stays pressed", async () => {
    show();
    expect(button("Filter").getAttribute("aria-pressed")).toBe("false");
    await openMenu("Filter");
    choose("This Mac");
    expect(rows()).toEqual(["fix"]);
    expect(button("This Mac", document.body).getAttribute("aria-checked")).toBe("true");
    expect(button("Filter").getAttribute("aria-pressed")).toBe("true");
    choose("Clear");
    expect(rows()).toHaveLength(4);
    expect(button("Filter").getAttribute("aria-pressed")).toBe("false");
  });

  it("says what it looked for, and Clear brings the list and the cursor back", () => {
    show();
    type("zebra");
    expect(host.querySelector("[role=status]")?.textContent).toBe("Nothing matches “zebra”");
    click("Clear");
    expect(rows()).toHaveLength(4);
    expect(document.activeElement).toBe(host.querySelector("input"));
  });

  it("shows grey lines only before the first answer and keeps the rows while it reads again", () => {
    show({ automations: undefined });
    expect(host.querySelector("[aria-busy=true]")).not.toBeNull();
    expect(host.querySelectorAll("[data-slot=skeleton]")).toHaveLength(12);
    const value = show();
    expect(host.querySelector("[aria-busy]")).toBeNull();
    render(createElement(AutomationsHome, { ...value, failed: true }));
    expect(rows()).toHaveLength(4);
    expect(host.querySelector("[role=alert]")).toBeNull();
  });

  it("offers another try when the first read failed", () => {
    const { onRetry } = show({ automations: undefined, failed: true });
    expect(host.querySelector("[role=alert]")?.textContent).toBe("Couldn’t load your automations");
    click("Try again");
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});

describe("all runs", () => {
  const show = (patch: Partial<AllRunsProps> = {}) => {
    const value: AllRunsProps = {
      active: true,
      runs: [done, question],
      total: 31,
      failed: false,
      now: NOW,
      onRetry: vi.fn(),
      onBack: vi.fn(),
      onOpenRun: vi.fn(),
      onOpenOutput: vi.fn(),
      ...patch,
    };
    render(createElement(AllRuns, value));
    return value;
  };
  const shown = () =>
    [...host.querySelectorAll("[data-automation-run]")].map((row) =>
      [...row.children].map((part) => part.textContent).join(", "),
    );

  it("lists the runs of a day with what needs you on top", () => {
    show();
    expect(host.querySelector("h1")?.parentElement?.textContent).toBe("All runs31 in the last 30 days");
    expect([...host.querySelectorAll("h2")].map((title) => title.textContent)).toEqual(["Today"]);
    expect(shown()).toEqual([
      "Needs you, Fix failing checks, May I change the lockfile?#47, 8:47, ",
      "Done, Morning triage, 6 new issues, 3 matter todayNotification, 9:00, 4 min",
    ]);
  });

  it("names the day of an older question that stands under Today", () => {
    show({ runs: [done, { ...question, startedAt: at(1, 8, 47) }] });
    expect(shown()[0]).toContain("Fri 1 Jan 8:47");
  });

  it("opens the run from its row, what came out of it from the pill, and goes back", () => {
    const { onOpenRun, onOpenOutput, onBack } = show();
    click("Fix failing checks");
    expect(onOpenRun).toHaveBeenCalledWith(question);
    click("#47");
    expect(onOpenOutput).toHaveBeenCalledWith(question);
    expect(onOpenRun).toHaveBeenCalledTimes(1);
    click("Automations");
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it("filters, says when none match, and clears both the filter and the search", async () => {
    show();
    await openMenu("Filter");
    choose("Failed");
    expect(shown()).toEqual([]);
    expect(host.querySelector("[role=status]")?.textContent).toBe("No runs match");
    click("Clear");
    expect(shown()).toHaveLength(2);
  });

  it("closes its filter when the page is left", async () => {
    const value = show();
    await openMenu("Filter");
    expect(menuItems()).not.toEqual([]);
    render(createElement(AllRuns, { ...value, active: false }));
    expect(menuItems()).toEqual([]);
    render(createElement(AllRuns, value));
    expect(menuItems()).toEqual([]);
  });

  it("tells loading, failing and none apart", () => {
    show({ runs: undefined });
    expect(host.querySelectorAll("[data-slot=skeleton]")).toHaveLength(9);
    show({ runs: undefined, failed: true });
    expect(host.querySelector("[role=alert]")?.textContent).toBe("Couldn’t load the runs");
    show({ runs: [], total: 0 });
    expect(host.querySelector("[role=status]")?.textContent).toBe("No runs yet");
    expect(host.textContent).not.toContain("30 days");
  });
});
