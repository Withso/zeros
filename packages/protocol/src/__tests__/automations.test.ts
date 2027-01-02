import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  AUTOMATION_DEFAULTS, AutomationChangeSchema, automationOperations, automationRequests, AutomationRunSchema, AutomationSchema, AutomationSuggestionSchema,
  AutomationTriggerSchema, GITHUB_EVENTS, isLater, RUN_STATES, type AutomationOperation,
} from "../automations";

const schedule = { schedule: "0 9 * * 1-5", zone: "Europe/Berlin" }, at = "2027-01-06T09:00:00+01:00";
const automation = {
  id: "au_7Kd2", revision: 1, organizationId: "acme-1", name: "Morning triage", instructions: "Look at the issues opened in Tracker since the last run.", references: [{ kind: "tool", id: "tracker", start: 29, length: 7 }],
  trigger: [schedule], projects: ["acme/ledger"], place: "cloud", target: { type: "new", workspace: "new" }, agent: "claude", model: "opus-5.6", effort: "high",
  tools: [{ server: "tracker", tools: "read" }, { tool: "notify", when: "something" }], permissions: null, ifMissed: "run_once", timeLimit: 2,
  on: true, turnedOff: null, starts: "Every weekday at 9:00", nextRun: at, blocked: null, names: { projects: {}, tools: { tracker: "Tracker" } }, session: null,
  createdBy: { by: "agent", asker: { agent: "claude", sessionId: "session-1", name: "Split payments" } }, createdAt: at, updatedAt: at,
};
const run = {
  automationId: "au_7Kd2", runId: "run_1", name: "Morning triage", startedBy: "schedule", at, state: "done", result: "6 new issues, 3 matter today", reason: null,
  startedAt: at, endedAt: "2027-01-06T09:04:00+01:00", place: "cloud", project: { id: "acme/ledger", name: "acme/ledger" }, sessionId: "session-2", workspaceId: "workspace-2",
  link: { kind: "notification", label: "Notification" },
};
const input = <K extends AutomationOperation>(operation: K, value: unknown) => automationOperations[operation].input.parse(value);

describe("what an agent sends", () => {
  const first = {
    name: "Morning triage", instructions: "Look at the issues opened in Tracker since …", trigger: schedule, projects: ["acme/ledger"], place: "cloud",
    agent: "claude", model: "opus-5.6", effort: "high", tools: ["tracker", "notify"],
  };
  it("is read as it stands in the reference", () => {
    const expected = { ...first, trigger: [schedule], tools: [{ server: "tracker", tools: "all" }, { tool: "notify", when: "every_run" }] };
    expect(input("automation.check", first)).toEqual(expected);
    expect(input("automation.create", first)).toEqual({ ...expected, on: true });
  });
  it("starts with the careful choice where one is left out", () => {
    const trigger = (github: string, where?: object) => AutomationTriggerSchema.parse({ github, repositories: ["acme/ledger"], ...(where && { where }) });
    expect(trigger("pull_request.opened")).toEqual({ github: "pull_request.opened", repositories: ["acme/ledger"], where: { by: "writers" } });
    expect(trigger("pull_request.opened", { by: "writers" })).toEqual(trigger("pull_request.opened"));
    expect(trigger("issue.comment_added")).toMatchObject({ where: { by: "writers", comment: null } });
    for (const event of GITHUB_EVENTS) expect(JSON.stringify(trigger(event)), event).not.toContain("anyone");
    expect(input("automation.update", { automationId: "au_7Kd2", revision: 1, tools: ["pull_requests", "comments"] })).toEqual({
      automationId: "au_7Kd2", revision: 1, tools: [{ tool: "pull_requests", in: ["run"], as: "draft" }, { tool: "comments", on: "start" }],
    });
  });
  it("may name the repositories to comment in, as for pull requests", () => {
    const comments = (on: unknown) => automationOperations["automation.check"].input.safeParse({ tools: [{ tool: "comments", on }] }).success;
    expect([["run"], ["run", "acme/docs"], ["acme/docs"], "start"].map(comments)).toEqual([true, true, true, true]);
    expect([[], "repository", ["start"], ["docs"]].map(comments)).toEqual([false, false, false, false]);
  });
  it("names a server by the ID it was given, whatever that looks like", () => {
    const tools = (...given: unknown[]) => automationOperations["automation.check"].input.parse({ tools: given }).tools;
    expect(tools("My tracker", { server: "0d1f:tracker/eu", tools: ["List issues"] })).toEqual([{ server: "My tracker", tools: "all" }, { server: "0d1f:tracker/eu", tools: ["List issues"] }]);
  });
  it("may say why, where somebody could have to be asked later", () => {
    const why = "Four issues have waited since before Christmas.", one = { automationId: "au_7Kd2", revision: 1 };
    const given: [AutomationOperation, object][] = [["automation.create", first], ["automation.update", { ...one, on: true }], ["automation.delete", one]];
    for (const [operation, value] of given) expect(input(operation, { ...value, why }), operation).toMatchObject({ why });
    expect(automationOperations["automation.run"].input.safeParse({ automationId: "au_7Kd2", why }).success).toBe(false);
  });
  it("leaves alone what isn't given", () => expect(input("automation.update", { automationId: "au_7Kd2", revision: 3, on: false })).toEqual({ automationId: "au_7Kd2", revision: 3, on: false }));
  it.each<[string, AutomationOperation, unknown]>([
    ["a field nobody knows", "automation.create", { ...first, budget: 3 }], ["a filter that the event doesn't have", "automation.check", { trigger: { github: "pull_request.opened", repositories: ["acme/ledger"], where: { branch: "main" } } }],
    ["an event nobody knows", "automation.check", { trigger: { github: "release.published", repositories: ["acme/ledger"] } }], ["a change without the revision", "automation.update", { automationId: "au_7Kd2", on: true }],
    ["a repository that isn't one", "automation.check", { trigger: { github: "branch.pushed", repositories: ["ledger"] } }], ["a target that comes later", "automation.check", { target: { type: "bot", bot: "ops" } }],
    ["a limit that no menu has", "automation.check", { timeLimit: 3 }], ["a pull request without its repository", "automation.run", { automationId: "au_7Kd2", pullRequest: "482" }],
    ["which words are links", "automation.check", { references: [] }], ["whose it is", "automation.create", { ...first, organizationId: "acme-1" }],
  ])("can't be %s", (_, operation, value) => expect(automationOperations[operation].input.safeParse(value).success).toBe(false));
  it("may be a cron that can't be read: the check says what is wrong with it", () =>
    expect(input("automation.check", { trigger: { schedule: "0 25 * * *", zone: "Europe/Berlin" } })).toMatchObject({ trigger: [{ schedule: "0 25 * * *" }] }));
});

describe("the nine operations", () => {
  it("are those of the reference, and say when a person is asked", () => {
    expect(Object.entries(automationOperations).map(([name, { effect, asks }]) => [name, effect, asks])).toEqual([
      ["automation.list", "read", "never"], ["automation.get", "read", "never"], ["automation.options", "read", "never"], ["automation.check", "read", "never"],
      ["automation.create", "receipt", "always"], ["automation.update", "write", "turning_on"], ["automation.run", "receipt", "always"], ["automation.runs", "read", "never"],
      ["automation.delete", "receipt", "always"],
    ]);
  });
  it("can be described to an agent", () => {
    for (const { input, output } of Object.values(automationOperations)) {
      expect(z.toJSONSchema(input, { io: "input" })).toHaveProperty("type", "object");
      expect(z.toJSONSchema(output)).toBeTruthy();
    }
    expect(JSON.stringify(z.toJSONSchema(automationOperations["automation.create"].input, { io: "input" }))).toContain('"required":["name","instructions","trigger"]');
  });
  it("answer an agent with a part of what the page gets", () => {
    const row = { ...automation, startsBy: ["schedule"], lastRun: run };
    expect(automationRequests["automation.list"].output.parse({ items: [row], hasMore: false }).items[0]).toMatchObject({ model: "opus-5.6", lastRun: { workspaceId: "workspace-2" } });
    expect(automationOperations["automation.list"].output.parse({ items: [row], hasMore: false })).toEqual({ hasMore: false, items: [{
      id: "au_7Kd2", name: "Morning triage", on: true, starts: "Every weekday at 9:00", place: "cloud", nextRun: at, lastRun: { runId: "run_1", state: "done", result: run.result, startedAt: at },
    }] });
    expect(automationOperations["automation.runs"].output.parse({ items: [run], hasMore: false }).items).toEqual([{
      runId: "run_1", state: "done", result: run.result, startedBy: "schedule", startedAt: at, endedAt: run.endedAt, sessionId: "session-2",
    }]);
    const whole = automationOperations["automation.get"].output.parse(automation);
    expect(whole).not.toHaveProperty("createdBy");
    const { id: _, revision: _revision, nextRun: _nextRun, blocked: _blocked, ...again } = whole;
    expect(automationOperations["automation.create"].input.safeParse(again).success).toBe(true);
  });
  it("say when nobody could be asked", () => {
    const answer = { suggested: true, suggestionId: "suggestion-1" };
    for (const operation of ["automation.create", "automation.update", "automation.delete"] as const) expect(automationOperations[operation].output.parse(answer)).toEqual(answer);
  });
});

describe("what a later version writes", () => {
  const email = { email: "inbox", from: "anyone" };
  it("doesn't keep an older one from reading the rest", () => {
    const read = AutomationSchema.parse({
      ...automation, trigger: [schedule, email, { ...schedule, except: ["2027-12-25"] }], target: { type: "bot", bot: "ops" }, tools: [...automation.tools, { tool: "browser" }], ifMissed: "ask",
      references: [...automation.references, { kind: "person", id: "mira-k", start: 0, length: 4 }], turnedOff: { why: "budget", at, problem: null }, blocked: { code: "weather", field: "sky", message: "It rains.", fix: { do: "wait", label: "Wait" } }, color: "blue",
    });
    expect(read.trigger).toEqual([schedule, { later: email }, { later: { ...schedule, except: ["2027-12-25"] } }]);
    expect(read.tools.at(-1)).toEqual({ later: { tool: "browser" } });
    expect(read).toMatchObject({ target: { later: { type: "bot", bot: "ops" } }, ifMissed: "unknown", references: automation.references, turnedOff: { why: "unknown" }, blocked: { code: "unknown", field: "unknown", message: "It rains.", fix: { do: "unknown", label: "Wait" } } });
    expect(read).not.toHaveProperty("color");
  });
  it("never reads as a filter that is wider than it was", () => {
    const narrower = { github: "pull_request.opened", repositories: ["acme/ledger"], where: { by: "writers", title: "fix" } };
    const [trigger] = AutomationSchema.parse({ ...automation, trigger: [narrower] }).trigger;
    expect(trigger && isLater(trigger)).toBe(true);
  });
  it("goes back as it came, and only a place that knows it takes it", () => {
    const { trigger, tools } = AutomationSchema.parse({ ...automation, trigger: [schedule, email], tools: [{ tool: "browser" }] });
    expect(AutomationChangeSchema.safeParse({ trigger }).success).toBe(false);
    expect(AutomationChangeSchema.safeParse({ tools }).success).toBe(false);
    expect(AutomationChangeSchema.parse({ trigger: [{ later: schedule }], tools: [{ later: { tool: "drive", may: "read" } }] })).toEqual({ trigger: [schedule], tools: [{ tool: "drive", may: "read" }] });
  });
  it("leaves a run readable", () => {
    expect(AutomationRunSchema.parse({ ...run, state: "paused", startedBy: "email", reason: { code: "weather" }, link: { kind: "film", label: "Film" }, mood: "good" }))
      .toMatchObject({ state: "unknown", startedBy: "unknown", reason: { code: "unknown" }, link: { kind: "unknown", label: "Film" }, late: false, deleted: false, seen: false, kept: false });
  });
  it("leaves a suggestion readable", () => {
    const suggestion = { suggestionId: "suggestion-1", why: null, from: { automationId: "au_7Kd2", runId: "run_1", name: "Morning triage", sessionId: null }, createdAt: at, expiresAt: at };
    expect(AutomationSuggestionSchema.parse({ ...suggestion, change: { do: "merge" } }).change).toEqual({ later: { do: "merge" } });
  });
});

describe("whose it is", () => {
  const asks = <K extends keyof typeof automationRequests>(request: K, value: unknown) => automationRequests[request].input.safeParse(value).success;
  it("is said when it's made, and never again", () => {
    expect(asks("automation.create", {})).toBe(false);
    for (const organizationId of ["acme-1", null]) expect(asks("automation.create", { organizationId })).toBe(true);
    expect(asks("automation.update", { automationId: "au_7Kd2", revision: 1, organizationId: "acme-2" })).toBe(false);
  });
  it("is known to every request in one of three ways", () => {
    const known = (by: string) => Object.entries(automationRequests).filter(([, { owner }]) => owner === by).map(([name]) => name);
    expect(known("given")).toEqual(["automation.options", "automation.check", "automation.create"]);
    expect(known("all")).toEqual(["automation.list", "automation.runs", "automation.suggestions"]);
    for (const request of ["automation.options", "automation.check"] as const) {
      const rest = request === "automation.options" ? { kind: "tool" } : { name: "Morning triage" };
      expect([{}, { organizationId: null }, { automationId: "au_7Kd2" }, { organizationId: "acme-1", automationId: "au_7Kd2" }].map(owner => asks(request, { ...rest, ...owner })), request).toEqual([false, true, true, false]);
    }
  });
  it("stands on its row and its runs", () => {
    expect(automationRequests["automation.list"].output.parse({ items: [{ ...automation, startsBy: ["schedule"], lastRun: { ...run, organizationId: "acme-1" } }], hasMore: false }).items[0])
      .toMatchObject({ organizationId: "acme-1", moving: null, lastRun: { organizationId: "acme-1" } });
    expect(AutomationRunSchema.parse(run).organizationId).toBeNull();
  });
});

it("moves to another place with its ID, its history and what an older app can't read", () => {
  const later = { email: "inbox" };
  const { automation: left, on } = automationRequests["automation.move.leave"].output.parse({ automation: { ...automation, on: false, trigger: [schedule, later], moving: { moveId: "move-1", to: "cloud", at } }, on: true });
  const arrived = automationRequests["automation.move.arrive"].input.parse({ moveId: "move-1", automation: { ...left, place: "cloud", moving: null }, on, runs: [run] });
  expect(arrived).toMatchObject({ on: true, more: false, automation: { id: "au_7Kd2", on: false, trigger: [schedule, { later }] }, runs: [{ runId: "run_1" }] });
  expect(automationRequests["automation.move.end"].input.parse({ moveId: "move-1", automationId: "au_7Kd2" })).toEqual({ moveId: "move-1", automationId: "au_7Kd2", back: false });
});
it("says how many runs the last 30 days had, where the place counts them", () => {
  const { output } = automationRequests["automation.runs"], history = { items: [], hasMore: false, total: 412, since: "2026-03-02T09:00:00+01:00" };
  expect(output.parse({ ...history, last30Days: 31 })).toMatchObject({ total: 412, last30Days: 31 });
  expect(output.parse(history).last30Days).toBeUndefined();
});

it("knows the eight states of a run", () => {
  expect(RUN_STATES).toEqual(["waiting", "working", "needs_you", "done", "failed", "stopped", "missed", "skipped"]);
  for (const state of RUN_STATES) expect(AutomationRunSchema.parse({ ...run, state }).state).toBe(state);
});
it("starts a new one off, with a limit of two hours, and once after it was missed", () =>
  expect(AutomationChangeSchema.parse(AUTOMATION_DEFAULTS)).toMatchObject({ on: false, timeLimit: 2, ifMissed: "run_once", projects: null, permissions: null }));
