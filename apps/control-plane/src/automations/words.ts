// A copy of packages/protocol/src/automation-words.ts, held by contract.test.ts: the control plane deploys without @zeros/protocol.
/**
 * The words of Automations, as the page, the card of an agent and a run's first line say them. A trigger comes in parts, because
 * the page makes a menu of some of them. Its sentence is those parts one after the other.
 */
import {
  AUTOMATION_DEFAULTS, isGithub, isLater, isSchedule,
  type AutomationChange, type AutomationField, type AutomationProblem, type AutomationTool, type AutomationTrigger, type GithubPeople, type GithubTrigger, type Later,
  type ProblemCode, type RunReason, type RunState,
} from "./contract.js";
import { isTimeZone, readCron, scheduleProblem, scheduleShape, wallTime, WEEK, type Cron } from "./schedule.js";

export const RUN_STATE_NAMES: Readonly<Record<RunState, string>> = Object.freeze({
  waiting: "Waiting", working: "Working", needs_you: "Needs you", done: "Done", failed: "Failed", stopped: "Stopped", missed: "Missed", skipped: "Skipped",
});

/* ── Small words ────────────────────────────────────────────────── */

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const;
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"] as const;
/** "Monday and Thursday", "Monday, Wednesday and Friday". */
const and = (words: readonly string[]) => words.length < 2 ? words.join() : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;
const lower = (words: string) => words.charAt(0).toLowerCase() + words.slice(1);
const nth = (day: number) => `${day}${day % 100 >= 11 && day % 100 <= 13 ? "th" : ["th", "st", "nd", "rd"][day % 10] ?? "th"}`;
export const clockWords = (hour: number, minute: number) => `${hour}:${String(minute).padStart(2, "0")}`;
/** "9:00", by the clock in that time zone. */
export const timeWords = (at: number, zone: string) => { const { hour, minute } = wallTime(at, zone); return clockWords(hour, minute); };
/** The day of a time to come: "Today", "Tomorrow", "Friday", and from a week on "Monday 1 February". */
export function dayWords(at: number, now: number, zone: string): string {
  const then = wallTime(at, zone), today = wallTime(now, zone), weekday = WEEKDAYS[then.weekday] ?? "";
  const days = Math.round((Date.UTC(then.year, then.month - 1, then.day) - Date.UTC(today.year, today.month - 1, today.day)) / 86_400_000);
  return days === 0 ? "Today" : days === 1 ? "Tomorrow" : days > 1 && days < 7 ? weekday : `${weekday} ${then.day} ${MONTHS[then.month - 1]}`;
}

/* ── A schedule ─────────────────────────────────────────────────── */

export type TriggerChoice =
  | "hours" | "minute" | "days" | "time" | "cron"
  | "repositories" | "by" | "pullRequestBy" | "branch" | "comment" | "labels" | "change" | "review" | "result" | "workflow";
/** With `choice` it opens a menu. `empty`: nothing is chosen yet. */
export interface WordPart { text: string; choice?: TriggerChoice; empty?: true }
const pill = (choice: TriggerChoice, text: string): WordPart => ({ choice, text });

const OWN_SCHEDULE = "On a schedule of my own";
export const MINUTE_WORDS = Object.freeze({ 0: "on the hour", 15: "at quarter past", 30: "at half past", 45: "at quarter to" });
export const hoursWords = (hours: number) => hours === 1 ? "hour" : `${hours} hours`;
export function weekdayWords(weekdays: readonly number[]): string {
  const days = WEEK.filter(day => weekdays.includes(day)), key = days.join("");
  return days.length === 7 ? "day" : key === "12345" ? "weekday" : key === "60" ? "weekend day" : and(days.map(day => WEEKDAYS[day] ?? ""));
}
/**
 * What a cron says, as far as it can be read, and "On a schedule of my own" where the words aren't there. The editor says "the 1st of
 * every month", every other place "the 1st of the month".
 */
function cronWords(cron: Partial<Cron>, month: "every" | "the"): string {
  const { minutes, hours, days, months, weekdays, anyDay, anyWeekday } = cron;
  const allDays = days?.length === 31 && weekdays?.length === 7 && months?.length === 12;
  const step = minutes && minutes.length > 1 && hours?.length === 24 ? 60 / minutes.length : 0;
  if (step && allDays) return Number.isInteger(step) && minutes?.every((minute, index) => minute === index * step) ? `Every ${step} minutes` : OWN_SCHEDULE;
  const on = !days || !months || !weekdays ? null
    : anyDay && days.length === 31 && months.length === 12 ? `Every ${weekdayWords(weekdays)}`
      : !anyWeekday || weekdays.length < 7 || anyDay || days.length > 4 ? null
        : months.length === 12 ? `On the ${and(days.map(nth))} of ${month} month`
          : days.length * months.length <= 4 ? `On ${and(months.flatMap(name => days.map(day => `${day} ${MONTHS[name - 1]}`)))}` : null;
  if (on === null) return OWN_SCHEDULE;
  if (!minutes || !hours) return `${on} at`;
  const times = hours.flatMap(hour => minutes.map(minute => clockWords(hour, minute)));
  return times.length > 4 ? OWN_SCHEDULE : `${on} at ${and(times)}`;
}
const ofCron = (schedule: string, month: "every" | "the") => { const reading = readCron(schedule); return cronWords(reading.ok ? reading.cron : reading.readable, month); };
function scheduleParts(schedule: string): WordPart[] {
  const shape = scheduleShape(schedule);
  if (shape.every === "hours") return [{ text: "Every" }, pill("hours", hoursWords(shape.hours)), pill("minute", MINUTE_WORDS[shape.minute])];
  if (shape.every === "days") return [{ text: "Every" }, pill("days", weekdayWords(shape.weekdays)), { text: "at" }, pill("time", clockWords(shape.hour, shape.minute))];
  return [{ text: ofCron(schedule, "every") }, pill("cron", schedule)];
}

/* ── GitHub ─────────────────────────────────────────────────────── */

export const peopleWords = (who: GithubPeople) => typeof who === "string" ? { writers: "anyone who can write", me: "me", anyone: "anyone" }[who]
  : who.people.length === 1 ? who.people[0] ?? "" : `${who.people.length} people`;
export const pullRequestWords = (who: GithubPeople) => who === "me" ? "a pull request of mine" : who === "anyone" ? "any pull request" : `a pull request by ${peopleWords(who)}`;
export const REVIEW_WORDS = Object.freeze({ approves: "approves", asks_for_changes: "asks for changes", comments: "only comments", any: "says anything" });
export const CHECK_WORDS = Object.freeze({ failed: "fail", passed: "pass", any: "finish" });
export const WORKFLOW_WORDS = Object.freeze({ succeeded: "succeeds", failed: "fails", cancelled: "is cancelled", any: "finishes" });
export const LABEL_WORDS = Object.freeze({ added: "added to", removed: "removed from", either: "added to or removed from" });
export const THREAD_WORDS = Object.freeze({ resolved: "resolved", unresolved: "unresolved", either: "resolved or unresolved" });
/** Without the owner, except where two of them would read the same. */
export function repositoryWords(repositories: readonly string[]): string {
  const short = repositories.map(name => name.slice(name.indexOf("/") + 1));
  return repositories.map((name, index) => short.filter(other => other === short[index]).length > 1 ? name : short[index]).join(", ");
}

const inside = (list: readonly string[]): WordPart => list.length ? pill("repositories", repositoryWords(list)) : { choice: "repositories", text: "choose repository", empty: true };
const branchPart = (name: string | null): WordPart => name === null ? { choice: "branch", text: "choose branch", empty: true } : pill("branch", name);
const comments = (comment: Extract<GithubTrigger, { github: "issue.comment_added" }>["where"]["comment"]) =>
  pill("comment", comment === null ? "Any comment" : "words" in comment ? `A comment with “${comment.words}”` : `A comment like ${comment.pattern}`);
function githubParts(trigger: GithubTrigger): WordPart[] {
  const words = (text: string): WordPart => ({ text }), repositories = inside(trigger.repositories);
  const who = (people: GithubPeople) => pill("by", peopleWords(people)), whose = (people: GithubPeople) => pill("pullRequestBy", pullRequestWords(people));
  switch (trigger.github) {
    case "pull_request.opened": return [words("A pull request is opened in"), repositories, words("by"), who(trigger.where.by)];
    case "pull_request.draft_opened": return [words("A draft pull request is opened in"), repositories, words("by"), who(trigger.where.by)];
    case "pull_request.new_commits": return [words("New commits are pushed to"), whose(trigger.where.pullRequestBy), words("in"), repositories];
    case "pull_request.merged": return [words("A pull request is merged into"), branchPart(trigger.where.branch), words("in"), repositories, words("by"), who(trigger.where.by)];
    case "pull_request.label_changed": {
      const { labels, change } = trigger.where, label = labels.length ? [words("The label"), pill("labels", labels.join(", "))] : [pill("labels", "Any label")];
      return [...label, words("is"), pill("change", LABEL_WORDS[change]), words("a pull request in"), repositories];
    }
    case "pull_request.comment_added": return [comments(trigger.where.comment), words("by"), who(trigger.where.by), words("on"), whose(trigger.where.pullRequestBy), words("in"), repositories];
    case "pull_request.code_comment_added": return [comments(trigger.where.comment), words("by"), who(trigger.where.by), words("on the code of"), whose(trigger.where.pullRequestBy), words("in"), repositories];
    case "pull_request.review_submitted": return [words("A review by"), who(trigger.where.by), pill("review", REVIEW_WORDS[trigger.where.review]), words("on"), whose(trigger.where.pullRequestBy), words("in"), repositories];
    case "pull_request.review_thread": return [words("A review thread is"), pill("change", THREAD_WORDS[trigger.where.change]), words("by"), who(trigger.where.by), words("on"), whose(trigger.where.pullRequestBy), words("in"), repositories];
    case "checks.finished": return [words("Checks"), pill("result", CHECK_WORDS[trigger.where.result]), words("on"), whose(trigger.where.pullRequestBy), words("in"), repositories];
    case "workflow_run.finished": {
      const { workflow, result, branch, by } = trigger.where, name = workflow === null ? [pill("workflow", "Any workflow")] : [words("The workflow"), pill("workflow", workflow)];
      return [...name, pill("result", WORKFLOW_WORDS[result]), words("on"), branchPart(branch), words("in"), repositories, words("after a push by"), who(by)];
    }
    case "branch.pushed": return [words("New commits are pushed to"), branchPart(trigger.where.branch), words("in"), repositories, words("by"), who(trigger.where.by)];
    case "issue.comment_added": return [comments(trigger.where.comment), words("by"), who(trigger.where.by), words("on an issue in"), repositories];
  }
}
/** `fact`: on a row and a page. `when`: after "starts when". `then`: before the time at which it happened. */
function githubWords(trigger: GithubTrigger): { fact: string; when: string; then: string } {
  switch (trigger.github) {
    case "pull_request.opened": return { fact: "Pull request opened", when: "a pull request is opened", then: "pull request opened" };
    case "pull_request.draft_opened": return { fact: "Draft pull request opened", when: "a draft pull request is opened", then: "draft pull request opened" };
    case "pull_request.new_commits": return { fact: `New commits on ${pullRequestWords(trigger.where.pullRequestBy)}`, when: "new commits are pushed", then: "new commits pushed" };
    case "pull_request.merged": return { fact: "Pull request merged", when: "a pull request is merged", then: "pull request merged" };
    case "pull_request.label_changed": {
      const { labels, change } = trigger.where, done = { added: "added", removed: "removed", either: "changed" }[change];
      return { fact: [labels.length ? `Label ${labels.join(", ")}` : "Any label", done].join(" "), when: `a label is ${done}`, then: `label ${done}` };
    }
    case "pull_request.comment_added": return { fact: `Comment on ${pullRequestWords(trigger.where.pullRequestBy)}`, when: "a comment is added", then: "comment added" };
    case "pull_request.code_comment_added": return { fact: `Comment on the code of ${pullRequestWords(trigger.where.pullRequestBy)}`, when: "a comment on the code is added", then: "comment added" };
    case "pull_request.review_submitted": {
      const review = REVIEW_WORDS[trigger.where.review];
      return { fact: `Review ${review} on ${pullRequestWords(trigger.where.pullRequestBy)}`, when: `a review ${review}`, then: "review submitted" };
    }
    case "pull_request.review_thread": {
      const thread = THREAD_WORDS[trigger.where.change];
      return { fact: `Review thread ${thread} on ${pullRequestWords(trigger.where.pullRequestBy)}`, when: `a review thread is ${thread}`, then: "review thread changed" };
    }
    case "checks.finished": {
      const { result, pullRequestBy } = trigger.where;
      return { fact: `Checks ${CHECK_WORDS[result]} on ${pullRequestWords(pullRequestBy)}`, when: `checks ${CHECK_WORDS[result]}`, then: `checks ${result === "any" ? "finished" : result}` };
    }
    case "workflow_run.finished": {
      const { result, branch } = trigger.where;
      return { fact: `Workflow ${WORKFLOW_WORDS[result]}${branch === null ? "" : ` on ${branch}`}`, when: `a workflow ${WORKFLOW_WORDS[result]}`, then: `workflow ${result === "any" ? "finished" : result}` };
    }
    case "branch.pushed": return { fact: trigger.where.branch === null ? "Push" : `Push to ${trigger.where.branch}`, when: `something is pushed${trigger.where.branch === null ? "" : ` to ${trigger.where.branch}`}`, then: "pushed" };
    case "issue.comment_added": return { fact: "Comment on an issue", when: "a comment is added to an issue", then: "comment added" };
  }
}

/* ── A trigger ──────────────────────────────────────────────────── */

const FROM_LATER = "Something this version of Zeros doesn’t know";
/** The sentence of the editor, in parts. */
export const triggerParts = (trigger: AutomationTrigger | Later): WordPart[] =>
  isSchedule(trigger) ? scheduleParts(trigger.schedule) : isGithub(trigger) ? githubParts(trigger) : [{ text: FROM_LATER }];
/** The same as one sentence. A cron stands beside its words, not in them. */
export const triggerSentence = (trigger: AutomationTrigger | Later): string => triggerParts(trigger).filter(part => part.choice !== "cron").map(part => part.text).join(" ");

/** "Every weekday at 9:00", "On the 1st of the month at 8:00", "Every 2 hours at half past". */
export function scheduleWords(schedule: string): string {
  const shape = scheduleShape(schedule);
  if (shape.every !== "hours") return ofCron(schedule, "the");
  return `Every ${hoursWords(shape.hours)}${shape.minute === 0 ? "" : ` ${MINUTE_WORDS[shape.minute]}`}`;
}
/** What starts it, without the repositories: "Pull request opened". */
export const triggerFact = (trigger: AutomationTrigger | Later): string =>
  isSchedule(trigger) ? scheduleWords(trigger.schedule) : isGithub(trigger) ? githubWords(trigger).fact : FROM_LATER;
/** After "starts when", and after "When" on a card: "checks fail". For a schedule "every weekday at 9:00". */
export const triggerWhen = (trigger: AutomationTrigger | Later): string =>
  isSchedule(trigger) ? lower(scheduleWords(trigger.schedule)) : isGithub(trigger) ? githubWords(trigger).when : lower(FROM_LATER);
/** Above a run's message, before the time: "pull request opened". */
export const happenedWords = (trigger: GithubTrigger): string => githubWords(trigger).then;
/** What starts an automation, on its row in the list. */
export function startsWords(triggers: readonly (AutomationTrigger | Later)[]): string {
  const [first] = triggers;
  if (!first) return "No trigger yet";
  const fact = triggerFact(first), more = triggers.length - 1;
  const where = isGithub(first) && first.repositories.length ? `${"pullRequestBy" in first.where ? "," : ""} in ${repositoryWords(first.repositories)}` : "";
  return `${fact}${where}${more ? `, and ${more} more` : ""}`;
}

/* ── What is missing, and what is wrong ─────────────────────────── */

const sentence = (text: string) => /[.!?]$/.test(text) ? text : `${text}.`;
type Words = { message: (about: string, where: string) => string; fix?: AutomationProblem["fix"] };
const fix = (action: NonNullable<AutomationProblem["fix"]>["do"], label: string) => ({ do: action, label });
/** `about` is a name: an agent, a server, a repository, a session, a computer or an organization. `where` is "on this Mac", "in Cloud" or nothing. For a limit it is which one: "weekly". */
const PROBLEMS: Record<Exclude<ProblemCode, "missing" | "schedule" | "too_often">, Words> = {
  time_limit: { message: () => "In Cloud, 8 hours is the most." },
  later: { message: () => "A newer version of Zeros made this.", fix: fix("update", "Update") },
  agent_signed_out: { message: (about, where) => `${about} isn’t signed in${where && ` ${where}`}.`, fix: fix("sign_in", "Sign in") },
  no_agent: { message: () => "No agent yet.", fix: fix("set_up_agent", "Set one up") },
  model_not_there: { message: (about, where) => `${about} doesn’t run ${where}.`, fix: fix("choose_model", "Choose model") },
  usage_limit: { message: (about, where) => `${about} has reached its ${where && `${where} `}limit.` },
  tool_signed_out: { message: about => `${about} isn’t signed in.`, fix: fix("sign_in", "Sign in") },
  tool_no_answer: { message: about => `${about} doesn’t answer.`, fix: fix("try_again", "Try again") },
  tool_not_there: { message: (about, where) => `${about} isn’t set up ${where}.`, fix: fix("add_to_cloud", "Add to Cloud") },
  project_gone: { message: about => `Zeros can’t see ${about} any more.`, fix: fix("give_access", "Give access") },
  project_not_there: { message: (about, where) => `${about} isn’t ${where}.`, fix: fix("add_project", "Add it") },
  session_gone: { message: () => "This session is gone." },
  session_archived: { message: about => `Its session “${about}” is archived.`, fix: fix("restore", "Restore") },
  computer_gone: { message: about => `${about} isn’t added any more.` },
  computer_off: { message: about => `${about} is off.`, fix: fix("try_again", "Try again") },
  computer_old: { message: about => `${about} needs an update.`, fix: fix("update", "Update") },
  computer_paused: { message: about => `${about} is paused by Zeros.` },
  computer_refuses: { message: about => `Agents from elsewhere is off on ${about}.`, fix: fix("open_settings", "Open Settings") },
  organization_gone: { message: about => `You’re no longer in ${about}.` },
  organization_none: { message: () => "It was made without an organization, and Cloud needs one." },
  cloud_plan: { message: () => "Cloud needs the Pro plan.", fix: fix("see_plans", "See plans") },
  cloud_not_set_up: { message: () => "Cloud isn’t set up yet.", fix: fix("set_up_cloud", "Set up") },
  cloud_minutes: { message: () => "No Cloud minutes left.", fix: fix("see_plans", "See plans") },
  signed_out: { message: () => "Sign in to Zeros, so that GitHub can reach you.", fix: fix("sign_in", "Sign in") },
  github_not_connected: { message: () => "GitHub isn’t connected.", fix: fix("connect_github", "Connect") },
  github_permission: { message: about => `Zeros may not read ${about} yet.`, fix: fix("allow_on_github", "Allow on GitHub") },
};
/** A problem with its sentence and its one click. Whoever can't use the click leaves it out. */
export function automationProblem(code: keyof typeof PROBLEMS, field: AutomationField, { about, where = "", ...more }: { about?: string; where?: string; index?: number; until?: string } = {}): AutomationProblem {
  const { message, fix: repair } = PROBLEMS[code];
  return { code, field, message: message(about ?? "", where), ...(about === undefined ? {} : { about }), ...(repair ? { fix: repair } : {}), ...more };
}

/** Why the place can't be changed now: where it is can't be reached, so nobody could be sure that it's off there. */
export const placeWaitsWords = (computer: string) => `${computer} is off. The place can be changed when it’s back.`;

const NEEDS = { projects: "a project", trigger: "a trigger", instructions: "instructions", target: "a session" } as const;
type Needed = keyof typeof NEEDS;
type Draft = Pick<AutomationChange, "instructions" | "projects"> & {
  trigger?: readonly (AutomationTrigger | Later)[] | undefined; target?: AutomationChange["target"] | Later; tools?: readonly (AutomationTool | Later)[] | undefined;
};
/** What it can't do without, in the order of the page. Tools are never needed. */
export function missingFields({ projects, trigger = [], instructions = "", target = AUTOMATION_DEFAULTS.target }: Draft): Needed[] {
  const session = !isLater(target) && target.type === "session", onlyGithub = trigger.length > 0 && trigger.every(isGithub);
  return [
    ...(projects || session || onlyGithub ? [] : ["projects" as const]), ...(trigger.length ? [] : ["trigger" as const]),
    ...(instructions.trim() ? [] : ["instructions" as const]), ...(session && target.sessionId === null ? ["target" as const] : []),
  ];
}
/** "it needs a project, a trigger and instructions". */
export const missingWords = (fields: readonly Needed[]) => `it needs ${and(fields.map(field => NEEDS[field]))}`;
/** What is wrong with it by itself, wherever it runs. While there is one it can't be turned on. */
export function draftProblems(draft: Draft & { timeLimit?: number | null | undefined; organizationId?: string | null | undefined }, place: "cloud" | "computer"): AutomationProblem[] {
  const problems: AutomationProblem[] = missingFields(draft).map(field => ({ code: "missing", field, message: sentence(`It needs ${NEEDS[field]}`) }));
  draft.trigger?.forEach((trigger, index) => {
    const at = { field: "trigger", index } as const;
    if (isLater(trigger)) problems.push(automationProblem("later", "trigger", { index }));
    else if (isSchedule(trigger)) {
      const message = isTimeZone(trigger.zone) ? scheduleProblem(trigger.schedule, place) : `There is no time zone ${trigger.zone}.`;
      if (message) problems.push({ code: isTimeZone(trigger.zone) && readCron(trigger.schedule).ok ? "too_often" : "schedule", ...at, message });
    } else {
      if (!trigger.repositories.length) problems.push({ code: "missing", ...at, message: "It needs a repository." });
      if ("branch" in trigger.where && trigger.where.branch === null) problems.push({ code: "missing", ...at, message: "It needs a branch." });
    }
  });
  if (draft.target && isLater(draft.target)) problems.push(automationProblem("later", "target"));
  draft.tools?.forEach((tool, index) => {
    if (isLater(tool)) problems.push(automationProblem("later", "tools", { index }));
    else if ("tool" in tool && tool.tool === "comments" && tool.on === "start" && draft.trigger?.length && draft.trigger.every(isSchedule))
      problems.push({ code: "missing", field: "tools", index, message: "It needs a repository." });
  });
  if (place === "cloud" && draft.organizationId === null) problems.push(automationProblem("organization_none", "place"));
  if (place === "cloud" && draft.timeLimit === null) problems.push(automationProblem("time_limit", "timeLimit"));
  return problems;
}

/* ── Why a run stands as it does ────────────────────────────────── */

const REASONS: Record<Exclude<RunReason, "problem">, (about: string) => string> = {
  place_away: about => `Runs when ${about} is back`,
  run_before: about => `After ${about}`,
  by_person: () => "Stopped by you",
  time_limit: about => `Took longer than ${about} hour${about === "1" ? "" : "s"}`,
  turned_off: () => "Turned off before it began",
  deleted: () => "Stopped because its automation was deleted",
  asleep: about => `${about} was asleep`,
  closed: () => "Zeros was closed",
  computer_off: about => `${about} was off`,
  still_working: () => "The run before was still working",
  session_working: () => "Its session was still working",
  cloud_minutes: () => "No Cloud minutes left",
  agent_stopped: about => `${about} stopped and didn’t come back`,
  workspace: () => "The workspace didn’t start",
};
/** The line beside its state. `about`: a computer, an agent, the run before it ("#482"), or the hours of its limit. */
export const reasonWords = (reason: { code: RunReason; about?: string | undefined; problem?: AutomationProblem | undefined }): string =>
  reason.code === "problem" ? reason.problem?.message.replace(/\.$/, "") ?? "" : REASONS[reason.code](reason.about ?? "");
/** The first line of an answer, as long as a row has room for. */
export function resultLine(answer: string, longest = 60): string {
  const words = answer.split("\n").map(row => row.replace(/^[#>\-*\s]+/, "").replace(/[*_`]/g, "").trim()).find(Boolean) ?? "", letters = [...words];
  return letters.length <= longest ? words : `${letters.slice(0, longest - 1).join("").trimEnd()}…`;
}
