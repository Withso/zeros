import { describe, expect, it } from "vitest";
import { AutomationTriggerSchema, GITHUB_EVENTS, type AutomationTrigger, type GithubTrigger } from "../automations";
import {
  automationProblem, dayWords, draftProblems, happenedWords, missingFields, missingWords, reasonWords, repositoryWords, resultLine, scheduleWords, startsWords,
  timeWords, triggerParts, triggerSentence, triggerWhen,
} from "../automation-words";

const zone = "Europe/Berlin", LEDGER = ["acme/ledger"], BOTH = ["acme/ledger", "acme/ledger-web"];
const at = (schedule: string): AutomationTrigger => ({ schedule, zone });
const on = (github: string, where: object = {}, repositories = LEDGER) => AutomationTriggerSchema.parse({ github, repositories, where }) as GithubTrigger;
/** As the frames write a sentence: what opens a menu stands in brackets. */
const drawn = (trigger: AutomationTrigger) => triggerParts(trigger).map(part => part.choice ? `[${part.text}]` : part.text).join(" ");

describe("a schedule in words", () => {
  it.each([
    ["0 * * * *", "Every [hour] [on the hour]", "Every hour"], ["30 */2 * * *", "Every [2 hours] [at half past]", "Every 2 hours at half past"],
    ["0 9 * * *", "Every [day] at [9:00]", "Every day at 9:00"], ["0 9 * * 1-5", "Every [weekday] at [9:00]", "Every weekday at 9:00"],
    ["30 7 * * 1,4", "Every [Monday and Thursday] at [7:30]", "Every Monday and Thursday at 7:30"], ["0 16 * * 5", "Every [Friday] at [16:00]", "Every Friday at 16:00"],
    ["0 9 * * 6,0", "Every [weekend day] at [9:00]", "Every weekend day at 9:00"], ["5 0 * * 0,1,3", "Every [Monday, Wednesday and Sunday] at [0:05]", "Every Monday, Wednesday and Sunday at 0:05"],
    ["0 8 1 * *", "On the 1st of every month at 8:00 [0 8 1 * *]", "On the 1st of the month at 8:00"], ["*/15 * * * *", "Every 15 minutes [*/15 * * * *]", "Every 15 minutes"],
    ["0 8 2,3,11,22 * *", "On the 2nd, 3rd, 11th and 22nd of every month at 8:00 [0 8 2,3,11,22 * *]", "On the 2nd, 3rd, 11th and 22nd of the month at 8:00"],
    ["0 8 29 2 *", "On 29 February at 8:00 [0 8 29 2 *]", "On 29 February at 8:00"], ["0 9,17 * * 1-5", "Every weekday at 9:00 and 17:00 [0 9,17 * * 1-5]", "Every weekday at 9:00 and 17:00"],
  ])("%s", (schedule, editor, list) => {
    expect(drawn(at(schedule))).toBe(editor);
    expect(scheduleWords(schedule)).toBe(list);
    expect(startsWords([at(schedule)])).toBe(list);
  });
  it("says what it can of one that can't be read, and nothing that it doesn't know", () => {
    expect(triggerSentence(at("0 25 1 * *"))).toBe("On the 1st of every month at");
    for (const schedule of ["0 8 1", "*/25 * * * *", "0 8 1 * 1", "0 */5 * * *", "10 * * * *", "0 9 1-7 * *", "0 9 * 1 1"]) expect(triggerSentence(at(schedule)), schedule).toBe("On a schedule of my own");
  });
});

describe("a GitHub event in words", () => {
  const cases: [GithubTrigger, string, string, string, string][] = [
    [on("pull_request.opened", {}, BOTH), "A pull request is opened in [ledger, ledger-web] by [anyone who can write]", "Pull request opened in ledger, ledger-web", "a pull request is opened", "pull request opened"],
    [on("pull_request.draft_opened"), "A draft pull request is opened in [ledger] by [anyone who can write]", "Draft pull request opened in ledger", "a draft pull request is opened", "draft pull request opened"],
    [on("pull_request.new_commits"), "New commits are pushed to [a pull request of mine] in [ledger]", "New commits on a pull request of mine, in ledger", "new commits are pushed", "new commits pushed"],
    [on("pull_request.merged", { branch: "main" }), "A pull request is merged into [main] in [ledger] by [anyone who can write]", "Pull request merged in ledger", "a pull request is merged", "pull request merged"],
    [on("pull_request.label_changed", { labels: ["needs-review"] }), "The label [needs-review] is [added to] a pull request in [ledger]", "Label needs-review added in ledger", "a label is added", "label added"],
    [on("pull_request.comment_added"), "[Any comment] by [anyone who can write] on [a pull request of mine] in [ledger]", "Comment on a pull request of mine, in ledger", "a comment is added", "comment added"],
    [on("pull_request.code_comment_added"), "[Any comment] by [anyone who can write] on the code of [a pull request of mine] in [ledger]", "Comment on the code of a pull request of mine, in ledger", "a comment on the code is added", "comment added"],
    [on("pull_request.review_submitted"), "A review by [anyone who can write] [asks for changes] on [a pull request of mine] in [ledger]", "Review asks for changes on a pull request of mine, in ledger", "a review asks for changes", "review submitted"],
    [on("pull_request.review_thread"), "A review thread is [resolved] by [anyone who can write] on [a pull request of mine] in [ledger]", "Review thread resolved on a pull request of mine, in ledger", "a review thread is resolved", "review thread changed"],
    [on("checks.finished"), "Checks [fail] on [a pull request of mine] in [ledger]", "Checks fail on a pull request of mine, in ledger", "checks fail", "checks failed"],
    [on("workflow_run.finished", { workflow: "deploy.yml", branch: "main" }), "The workflow [deploy.yml] [fails] on [main] in [ledger] after a push by [anyone who can write]", "Workflow fails on main in ledger", "a workflow fails", "workflow failed"],
    [on("branch.pushed", { branch: "main" }, ["acme/docs"]), "New commits are pushed to [main] in [docs] by [anyone who can write]", "Push to main in docs", "something is pushed to main", "pushed"],
    [on("issue.comment_added", { comment: { words: "/fix" } }), "[A comment with “/fix”] by [anyone who can write] on an issue in [ledger]", "Comment on an issue in ledger", "a comment is added to an issue", "comment added"],
  ];
  it.each(cases)("$github", (trigger, editor, list, when, then) => {
    expect([drawn(trigger), startsWords([trigger]), triggerWhen(trigger), happenedWords(trigger)]).toEqual([editor, list, when, then]);
  });
  it("has words for every event", () => expect(cases.map(([trigger]) => trigger.github)).toEqual(GITHUB_EVENTS));
  it("says every choice", () => {
    expect(drawn(on("pull_request.opened", { by: { people: ["mira-k", "jonas-w"] } }))).toContain("by [2 people]");
    expect(drawn(on("pull_request.opened", { by: "anyone" }))).toContain("by [anyone]");
    expect(drawn(on("checks.finished", { result: "passed", pullRequestBy: "anyone" }))).toBe("Checks [pass] on [any pull request] in [ledger]");
    expect(drawn(on("issue.comment_added", { comment: { pattern: "^/fix" } }))).toContain("[A comment like ^/fix]");
    expect(drawn(on("branch.pushed", {}, []))).toBe("New commits are pushed to [choose branch] in [choose repository] by [anyone who can write]");
  });
  it("names the owner only where two repositories would read the same", () => expect(repositoryWords(["acme/docs", "other/docs", "acme/ledger"])).toBe("acme/docs, other/docs, ledger"));
});

it("speaks of the first of several, of none, and of one from a later version", () => {
  expect(startsWords([at("0 9 * * 1-5"), at("0 16 * * 5")])).toBe("Every weekday at 9:00, and 1 more");
  expect(startsWords([])).toBe("No trigger yet");
  expect(triggerSentence({ later: { email: "inbox" } })).toBe("Something this version of Zeros doesn’t know");
});

it("names a day to come as its menus do", () => {
  const now = Date.parse("2027-01-05T09:12:00+01:00"), day = (time: string) => dayWords(Date.parse(time), now, zone);
  expect(["2027-01-05T10:30:00+01:00", "2027-01-06T00:00:00+01:00", "2027-01-07T07:30:00+01:00", "2027-01-11T07:30:00+01:00", "2027-01-12T07:30:00+01:00", "2027-02-01T08:00:00+01:00"].map(day))
    .toEqual(["Today", "Tomorrow", "Thursday", "Monday", "Tuesday 12 January", "Monday 1 February"]);
  expect(dayWords(Date.parse("2027-01-05T23:30:00Z"), now, zone)).toBe("Tomorrow");
  expect(timeWords(now, zone)).toBe("9:12");
});

describe("what is missing and what is wrong", () => {
  const trigger = [at("0 9 * * 1-5")], ready = { instructions: "Look at the new issues.", projects: LEDGER, trigger };
  it("names what it can't do without", () => {
    expect(missingWords(missingFields({}))).toBe("it needs a project, a trigger and instructions");
    expect(missingWords(missingFields({ ...ready, trigger: [] }))).toBe("it needs a trigger");
    expect(missingFields(ready)).toEqual([]);
    expect(missingFields({ ...ready, projects: [] })).toEqual([]);
    expect(missingFields({ ...ready, projects: null, trigger: [on("pull_request.opened")] })).toEqual([]);
    expect(missingFields({ ...ready, projects: null, trigger: [on("pull_request.opened"), ...trigger] })).toEqual(["projects"]);
    expect(missingFields({ ...ready, projects: null, target: { type: "session", sessionId: null, ifWorking: "wait" } })).toEqual(["target"]);
  });
  it("finds what can't be turned on", () => {
    const messages = (draft: Parameters<typeof draftProblems>[0], place: "cloud" | "computer" = "cloud") => draftProblems(draft, place).map(({ code, index, message }) => [code, index, message]);
    expect(messages(ready)).toEqual([]);
    expect(messages({ ...ready, trigger: [...trigger, at("*/15 * * * *"), at("0 25 * * *"), { schedule: "0 9 * * *", zone: "Mars" }] })).toEqual([
      ["too_often", 1, "In Cloud, once an hour is the most."], ["schedule", 2, "The hours go from 0 to 23."], ["schedule", 3, "There is no time zone Mars."],
    ]);
    expect(messages({ ...ready, trigger: [at("*/15 * * * *")], timeLimit: null }, "computer")).toEqual([]);
    expect(messages({ ...ready, timeLimit: null })).toEqual([["time_limit", undefined, "In Cloud, 8 hours is the most."]]);
    expect(messages({ ...ready, trigger: [on("branch.pushed", {}, [])] }).map(([, , message]) => message)).toEqual(["It needs a repository.", "It needs a branch."]);
    expect(messages({ ...ready, trigger: [{ later: {} }], tools: [{ later: {} }], target: { later: {} } }).map(([code]) => code)).toEqual(["later", "later", "later"]);
    expect(messages({ ...ready, organizationId: null }).map(([code]) => code)).toEqual(["organization_none"]);
    expect(messages({ ...ready, organizationId: null }, "computer")).toEqual([]);
  });
  it("lets it comment only where there is a pull request", () => {
    const problems = (trigger: AutomationTrigger[], where: "start" | string[]) => draftProblems({ ...ready, trigger, tools: [{ tool: "notify", when: "every_run" }, { tool: "comments", on: where }] }, "cloud");
    expect(problems(trigger, "start")).toEqual([{ code: "missing", field: "tools", index: 1, message: "It needs a repository." }]);
    expect([problems(trigger, ["run"]), problems([on("pull_request.opened")], "start"), problems([on("pull_request.opened"), ...trigger], "start")]).toEqual([[], [], []]);
  });
  it("says each of them as the page does", () => {
    expect(automationProblem("agent_signed_out", "agent", { about: "Claude", where: "on this Mac" })).toEqual({
      code: "agent_signed_out", field: "agent", about: "Claude", message: "Claude isn’t signed in on this Mac.", fix: { do: "sign_in", label: "Sign in" },
    });
    expect([
      automationProblem("tool_signed_out", "tools", { about: "Tracker" }), automationProblem("session_archived", "target", { about: "Notes for 2.16" }),
      automationProblem("usage_limit", "agent", { about: "Codex", where: "weekly" }), automationProblem("model_not_there", "model", { about: "Big Pickle", where: "in Cloud" }),
      automationProblem("tool_not_there", "tools", { about: "Handbook", where: "in Cloud" }), automationProblem("github_permission", "trigger", { about: "checks" }),
      automationProblem("project_gone", "projects", { about: "acme/ledger-web" }), automationProblem("organization_gone", "place", { about: "Acme" }),
    ].map(({ message, fix }) => `${message} ${fix?.label ?? ""}`.trim())).toEqual([
      "Tracker isn’t signed in. Sign in", "Its session “Notes for 2.16” is archived. Restore", "Codex has reached its weekly limit.",
      "Big Pickle doesn’t run in Cloud. Choose model", "Handbook isn’t set up in Cloud. Add to Cloud", "Zeros may not read checks yet. Allow on GitHub",
      "Zeros can’t see acme/ledger-web any more. Give access", "You’re no longer in Acme.",
    ]);
  });
});

it("says why a run stands as it does", () => {
  expect([
    reasonWords({ code: "place_away", about: "Studio Mac" }), reasonWords({ code: "run_before", about: "#482" }), reasonWords({ code: "time_limit", about: "2" }), reasonWords({ code: "time_limit", about: "1" }),
    reasonWords({ code: "asleep", about: "This Mac" }), reasonWords({ code: "agent_stopped", about: "Codex" }), reasonWords({ code: "problem", problem: automationProblem("tool_signed_out", "tools", { about: "Billing" }) }),
  ]).toEqual([
    "Runs when Studio Mac is back", "After #482", "Took longer than 2 hours", "Took longer than 1 hour", "This Mac was asleep", "Codex stopped and didn’t come back", "Billing isn’t signed in",
  ]);
});
it("takes the first line of an answer for the result", () => {
  expect(resultLine("\n## **6 new issues**, 3 matter today\n\nThe first one …")).toBe("6 new issues, 3 matter today");
  expect(resultLine("")).toBe("");
  expect([...resultLine("ä".repeat(80))]).toHaveLength(60);
});
