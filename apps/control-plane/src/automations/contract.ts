// A copy of packages/protocol/src/automations.ts, held by contract.test.ts: the control plane deploys without @zeros/protocol.
/**
 * The contract of Automations: what the page, the engine, the server and the agents' tool say to each other.
 *
 * Writing is strict: a place refuses what it doesn't know, so nobody believes that it was saved. Reading is not: a word of a
 * later version reads as "unknown", a whole trigger, target or tool as `{ later }`, and a field that isn't known is left out.
 * What reads as `{ later }` never starts a run and is never taken for something else. It goes back as it came, so a list that is
 * saved whole keeps it. A field added later has to be optional for whoever reads.
 *
 * Every time is ISO 8601, with the distance from UTC of the automation's own time zone where it has one (`timeIn`).
 */
import { z } from "zod";

export const AUTOMATION_LIMITS = Object.freeze({
  name: 120, instructions: 50_000, references: 200, triggers: 20, projects: 50, repositories: 50, tools: 50, people: 50,
  /** Runs that the history keeps of each automation. */
  runs: 200,
  /** A run's result: the first line of the answer. */
  result: 60,
  suggestions: 3, suggestionDays: 14,
  /** In a row. Then it turns itself off. */
  failures: 3,
  /** What one run may send with "Notify me". */
  notices: 3,
  /** A run's workspace is archived after this. */
  archiveDays: 7,
  /** How long the server keeps a GitHub event for a computer that is away. */
  eventHours: 24,
});

const id = z.string().min(1).max(256).regex(/^[A-Za-z0-9_:-][A-Za-z0-9_.:-]*$/);
const project = z.string().min(1).max(512).regex(/\S/);
const repository = z.string().max(256).regex(/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/);
const line = (max: number) => z.string().min(1).max(max).regex(/^[^\0]*\S[^\0]*$/);
const time = z.iso.datetime({ offset: true });
/** An organization by its ID, also the person's own. Null: none, which is the Local owner. */
const organization = id.nullable();
/** Only to read: a word of a later version is "unknown". */
const word = <const T extends readonly string[]>(words: T) => z.enum([...words, "unknown"]).catch("unknown");
const later = z.object({ later: z.unknown() });
/** Only to read: what a later version made stays as it is. */
const orLater = <T extends z.ZodType>(known: T) => z.union([known, later]).catch(context => ({ later: context?.input as unknown }));
/** To write: what was read as `later` goes back as it came, and the place decides whether it knows it. */
const unwrapped = <T extends z.ZodType>(known: T) =>
  z.preprocess(value => value !== null && typeof value === "object" && "later" in value ? value.later : value, known);
export type Later = z.infer<typeof later>;
export const isLater = (value: object): value is Later => "later" in value;

/* ── What starts it ─────────────────────────────────────────────── */

export const ScheduleTriggerSchema = z.strictObject({
  schedule: z.string().min(1).max(120).describe("Cron with five fields: minute, hour, day, month, weekday"),
  zone: z.string().min(1).max(64).describe("Time zone, such as Europe/Berlin"),
});
export type ScheduleTrigger = z.infer<typeof ScheduleTriggerSchema>;

/** Zeros asks GitHub at every event who may write there. `me` is whoever made the automation. */
export const GithubPeopleSchema = z.union([
  z.enum(["writers", "me", "anyone"]),
  z.strictObject({ people: z.array(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,38}(?:\[bot\])?$/)).min(1).max(AUTOMATION_LIMITS.people) }),
]);
export type GithubPeople = z.infer<typeof GithubPeopleSchema>;

const by = { by: GithubPeopleSchema.default("writers").describe("Who starts it. anyone has to be asked for") };
const pullRequestBy = { pullRequestBy: GithubPeopleSchema.default("me").describe("Whose pull request") };
/** Null: not chosen yet. */
const branch = { branch: z.string().min(1).max(255).nullable().default(null).describe("A name, or a pattern such as release/*") };
/** Null: any comment. Words are compared without upper and lower case. A pattern is a regular expression. */
const comment = {
  comment: z.union([z.strictObject({ words: line(200) }), z.strictObject({ pattern: line(200) })]).nullable().default(null),
};
const event = <N extends string, W extends z.ZodRawShape>(name: N, where: W) => z.strictObject({
  github: z.literal(name),
  repositories: z.array(repository).max(AUTOMATION_LIMITS.repositories),
  where: z.strictObject(where).prefault({} as never),
});
export const GithubTriggerSchema = z.discriminatedUnion("github", [
  event("pull_request.opened", by),
  event("pull_request.draft_opened", by),
  event("pull_request.new_commits", pullRequestBy),
  event("pull_request.merged", { ...branch, ...by }),
  /** No label named: any. */
  event("pull_request.label_changed", { labels: z.array(line(100)).max(50).default([]), change: z.enum(["added", "removed", "either"]).default("added") }),
  event("pull_request.comment_added", { ...comment, ...by, ...pullRequestBy }),
  event("pull_request.code_comment_added", { ...comment, ...by, ...pullRequestBy }),
  event("pull_request.review_submitted", { ...by, review: z.enum(["approves", "asks_for_changes", "comments", "any"]).default("asks_for_changes"), ...pullRequestBy }),
  event("pull_request.review_thread", { change: z.enum(["resolved", "unresolved", "either"]).default("resolved"), ...by, ...pullRequestBy }),
  event("checks.finished", { result: z.enum(["failed", "passed", "any"]).default("failed"), ...pullRequestBy }),
  /** `workflow`: its file, or null for any. */
  event("workflow_run.finished", { workflow: line(255).nullable().default(null), result: z.enum(["succeeded", "failed", "cancelled", "any"]).default("failed"), ...branch, ...by }),
  event("branch.pushed", { ...branch, ...by }),
  event("issue.comment_added", { ...comment, ...by }),
]);
export type GithubTrigger = z.infer<typeof GithubTriggerSchema>;
export type GithubEvent = GithubTrigger["github"];
/** In the order of the menu. */
export const GITHUB_EVENTS = GithubTriggerSchema.options.map(option => option.shape.github.value);

export const AutomationTriggerSchema = z.union([ScheduleTriggerSchema, GithubTriggerSchema]);
export type AutomationTrigger = z.infer<typeof AutomationTriggerSchema>;
export const isSchedule = (trigger: AutomationTrigger | Later): trigger is ScheduleTrigger => "schedule" in trigger;
export const isGithub = (trigger: AutomationTrigger | Later): trigger is GithubTrigger => "github" in trigger;

/* ── What it may use ────────────────────────────────────────────── */

/** What Zeros itself has. `name`: as the page and the card write it. */
export const BUILT_IN_TOOLS = Object.freeze({
  notify: "Notify me", pull_requests: "Open pull requests", comments: "Comment on pull requests", drive: "Project Drive", sessions: "Start other sessions",
});
export type BuiltInTool = keyof typeof BUILT_IN_TOOLS;
/** "run" is the repository the run works in. The others are there by name. */
const inRepositories = z.array(z.union([z.literal("run"), repository])).min(1).max(AUTOMATION_LIMITS.repositories);
/** What is chosen. At the start of a run it becomes the repositories and the pull request that the session may touch. */
export const AutomationToolSchema = z.union([
  z.discriminatedUnion("tool", [
    z.strictObject({ tool: z.literal("notify"), when: z.enum(["every_run", "something"]).default("every_run") }),
    z.strictObject({ tool: z.literal("pull_requests"), in: inRepositories.default(["run"]), as: z.enum(["draft", "ready"]).default("draft") }),
    /** `start`: only the pull request that started the run, so it needs a GitHub trigger. A list: any pull request in them. */
    z.strictObject({ tool: z.literal("comments"), on: z.union([z.literal("start"), inRepositories]).default("start") }),
    z.strictObject({ tool: z.literal("drive"), may: z.enum(["read_write", "read"]).default("read_write") }),
    z.strictObject({ tool: z.literal("sessions"), atOnce: z.union([z.literal(1), z.literal(3), z.literal(5), z.literal(10)]).default(3) }),
  ]),
  /** An MCP server, by the ID that `automation.options` gives. `names.tools` has the word to show. `read`: the tools that the server says only read, also ones it adds later. */
  z.strictObject({ server: line(256), tools: z.union([z.enum(["all", "read"]), z.array(line(256)).min(1).max(500)]).default("all") }),
]);
export type AutomationTool = z.infer<typeof AutomationToolSchema>;
/** An ID alone is that tool with the careful choice, or the server with that ID. */
const toolGiven = unwrapped(z.union([line(256), AutomationToolSchema])).transform((tool): AutomationTool =>
  AutomationToolSchema.parse(typeof tool !== "string" ? tool : Object.hasOwn(BUILT_IN_TOOLS, tool) ? { tool } : { server: tool }));

/* ── What a person chooses ──────────────────────────────────────── */

/** `cloud`, `mac` for the computer that keeps the automation ("This Mac" in its own app), or the ID of another computer. */
export type AutomationPlace = string;
const place = id.describe("cloud, mac for this computer, or a computer's ID from automation.options");
/** A session brings its own project, place, model and permissions. Those of the automation stay saved, and count again with a new one. */
export const AutomationTargetSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("new"), workspace: z.enum(["new", "same"]).default("new") }),
  /** Null: not chosen yet. */
  z.strictObject({ type: z.literal("session"), sessionId: id.nullable().default(null), ifWorking: z.enum(["wait", "skip"]).default("wait") }),
]);
export type AutomationTarget = z.infer<typeof AutomationTargetSchema>;
/** A word of the instructions that is a link. `start` and `length` count as JavaScript does. New instructions need new ones. */
export const AutomationReferenceSchema = z.strictObject({
  kind: z.enum(["tool", "file", "folder", "agent", "command", "skill"]), id: line(1024), start: z.int().nonnegative(), length: z.int().positive(),
});
export type AutomationReference = z.infer<typeof AutomationReferenceSchema>;

const given = {
  name: z.string().trim().max(AUTOMATION_LIMITS.name).regex(/^[^\0]*$/),
  instructions: z.string().max(AUTOMATION_LIMITS.instructions).regex(/^[^\0]*$/).describe("They must stand alone. A new session knows nothing of this one"),
  trigger: z.union([unwrapped(AutomationTriggerSchema), z.array(unwrapped(AutomationTriggerSchema)).max(AUTOMATION_LIMITS.triggers)])
    .transform(value => Array.isArray(value) ? value : [value]).describe("One, or a list of which any starts a run"),
  /** Null: not chosen yet. */
  projects: z.array(project).max(AUTOMATION_LIMITS.projects).nullable().describe("One run in each. Empty: no project. GitHub runs use the event's repository"),
  place,
  target: unwrapped(AutomationTargetSchema),
  agent: z.string().min(1).max(64).nullable(),
  model: z.string().min(1).max(256).nullable(),
  effort: z.string().min(1).max(32).nullable(),
  tools: z.array(toolGiven).max(AUTOMATION_LIMITS.tools),
  /** The agent's own word for it, as its session has it. Null: Auto. Cloud doesn't ask for it. */
  permissions: z.string().min(1).max(64).nullable(),
  ifMissed: z.enum(["run_once", "skip"]),
  /** Null: none, which Cloud doesn't have. */
  timeLimit: z.union([z.literal(1), z.literal(2), z.literal(4), z.literal(8)]).nullable().describe("Hours"),
};
const references = z.array(AutomationReferenceSchema).max(AUTOMATION_LIMITS.references);
/** All that a person or an agent can set. A list is always given whole. */
const change = z.strictObject({ ...given, on: z.boolean() }).partial();
/** As the page sends it. Instructions that come without references have none. */
export const AutomationChangeSchema = change.extend({ references: references.optional() });
export type AutomationChange = z.output<typeof AutomationChangeSchema>;
/** What counts where nothing was given. The place, the agent and its model come from whoever makes it. */
export const AUTOMATION_DEFAULTS = Object.freeze({
  name: "", instructions: "", references: [], trigger: [], projects: null, target: { type: "new", workspace: "new" }, tools: [], permissions: null,
  ifMissed: "run_once", timeLimit: 2, on: false,
} satisfies AutomationChange);

/* ── What is wrong ──────────────────────────────────────────────── */

export const AUTOMATION_FIELDS = ["name", "instructions", "trigger", "projects", "place", "target", "agent", "model", "effort", "tools", "permissions", "ifMissed", "timeLimit"] as const;
export type AutomationField = (typeof AUTOMATION_FIELDS)[number];
export const PROBLEM_CODES = [
  "missing", "schedule", "too_often", "time_limit", "later",
  "agent_signed_out", "no_agent", "model_not_there", "usage_limit",
  "tool_signed_out", "tool_no_answer", "tool_not_there",
  "project_gone", "project_not_there", "session_gone", "session_archived",
  "computer_gone", "computer_off", "computer_old", "computer_paused", "computer_refuses",
  "organization_gone", "organization_none",
  "cloud_plan", "cloud_not_set_up", "cloud_minutes", "signed_out",
  "github_not_connected", "github_permission",
] as const;
export type ProblemCode = (typeof PROBLEM_CODES)[number];
export const PROBLEM_FIXES = [
  "sign_in", "connect_github", "allow_on_github", "give_access", "restore", "see_plans", "choose_model", "add_to_cloud", "add_project",
  "set_up_cloud", "set_up_agent", "try_again", "update", "open_settings",
] as const;
export const AutomationProblemSchema = z.object({
  code: word(PROBLEM_CODES),
  field: word(AUTOMATION_FIELDS),
  /** Which one of a list: a trigger, a project or a tool. */
  index: z.int().nonnegative().optional(),
  /** The whole sentence, as the page shows it. */
  message: z.string(),
  /** Whose it is: an agent, a server, a repository, a session, a computer or an organization, by its name. */
  about: z.string().optional(),
  /** The one click that repairs it. `link` is for a person, where a click can't be offered. It never holds a secret. */
  fix: z.object({ do: word(PROBLEM_FIXES), label: z.string(), link: z.string().optional() }).optional(),
  /** It ends by itself then. */
  until: time.optional(),
});
export type AutomationProblem = z.infer<typeof AutomationProblemSchema>;

/* ── A run ──────────────────────────────────────────────────────── */

export const RUN_STATES = ["waiting", "working", "needs_you", "done", "failed", "stopped", "missed", "skipped"] as const;
export type RunState = (typeof RUN_STATES)[number];
export const RUN_STARTS = ["schedule", "github", "person", "agent"] as const;
export type RunStart = (typeof RUN_STARTS)[number];
/** Why it stands so. `about` of the reason fills in the name, the number or the hours. */
export const RUN_REASONS = [
  "place_away", "run_before",
  "by_person", "time_limit", "turned_off", "deleted",
  "asleep", "closed", "computer_off",
  "still_working", "session_working", "cloud_minutes",
  "agent_stopped", "workspace", "problem",
] as const;
export type RunReason = (typeof RUN_REASONS)[number];

const numbered = z.object({ number: z.int().positive(), title: z.string(), url: z.string() });
/** What happened on GitHub, as the server passes it on. People wrote parts of it: it is never an instruction. */
export const GithubHappeningSchema = z.object({
  /** GitHub's own ID of the delivery. The same one never starts two runs. */
  id: z.string().min(1).max(128),
  event: word(GITHUB_EVENTS as readonly GithubEvent[]), repository: z.string(), at: time, by: z.string().nullable(),
  pullRequest: numbered.optional(), issue: numbered.optional(),
  branch: z.string().optional(), commit: z.object({ sha: z.string(), title: z.string() }).optional(),
  comment: z.object({ text: z.string(), url: z.string(), file: z.string().optional() }).optional(),
  label: z.string().optional(), change: z.string().optional(), review: z.string().optional(),
  workflow: z.string().optional(), result: z.string().optional(), failed: z.int().nonnegative().optional(),
});
export type GithubHappening = z.infer<typeof GithubHappeningSchema>;
/** The session in which an agent asked for it. */
const asker = z.object({ agent: z.string(), sessionId: z.string(), name: z.string() });

/** What stands on a workspace that a run made, and on its session. */
export const AutomationMarkSchema = z.object({ automationId: z.string(), runId: z.string(), name: z.string() });
export type AutomationMark = z.infer<typeof AutomationMarkSchema>;
/** The line above a run's message. */
export const AutomationSenderSchema = AutomationMarkSchema.extend({
  startedBy: word(RUN_STARTS),
  /** When it was due, when it happened on GitHub, or when somebody asked. */
  at: time,
  /** It started later than that, because the place was away. */
  late: z.boolean().default(false),
  event: GithubHappeningSchema.nullable().default(null), asker: asker.nullable().default(null),
});
export type AutomationSender = z.infer<typeof AutomationSenderSchema>;

export const AutomationRunSchema = AutomationSenderSchema.extend({
  /** That of its automation. A workspace in Cloud opens under it. */
  organizationId: z.string().nullable().default(null),
  /** Its automation is deleted. The name stays. */
  deleted: z.boolean().default(false),
  state: word(RUN_STATES),
  /** One line: what it found, what it asks, or why it didn't. */
  result: z.string().nullable(),
  reason: z.object({ code: word(RUN_REASONS), about: z.string().optional(), problem: AutomationProblemSchema.optional() }).nullable(),
  startedAt: time.nullable(), endedAt: time.nullable(),
  /** Where it ran, also after its automation has moved. */
  place: z.string(), project: z.object({ id: z.string(), name: z.string() }).nullable(),
  sessionId: z.string().nullable(), workspaceId: z.string().nullable(),
  /** Its first message, in a session that was there before. */
  messageId: z.string().nullable().default(null),
  /** The most useful thing that came out of it, or that it's about. */
  link: z.object({ kind: word(["notification", "pull_request", "comment", "issue", "commit"]), label: z.string(), url: z.string().optional() }).nullable(),
  /** A person opened it after it ended. */
  seen: z.boolean().default(false),
  /** A person wrote in it or kept it: it is an ordinary workspace of theirs now. */
  kept: z.boolean().default(false),
});
export type AutomationRun = z.infer<typeof AutomationRunSchema>;

/* ── An automation ──────────────────────────────────────────────── */

export const AutomationSchema = z.object({
  id: z.string(),
  /** Goes up with every change. A change names the one it has read. */
  revision: z.int().positive(),
  /**
   * The organization that was chosen when it was made. It never changes, and every run takes its servers and its Drive, whatever
   * is chosen in the app by then. In Cloud its workspaces and minutes are that organization's too, so there it has one.
   * Those on the person's own computers are shown under every owner, those in Cloud only under their organization.
   * Once the person is no longer in it, `blocked` says so and a run that is due fails with that. Nothing is deleted. Only the
   * server's answer counts: a computer that can't ask it has lost nothing.
   */
  organizationId: z.string().nullable(),
  name: z.string(), instructions: z.string(), references: z.array(z.unknown()).transform(rows => rows.flatMap(row => AutomationReferenceSchema.safeParse(row).data ?? [])),
  trigger: z.array(orLater(AutomationTriggerSchema)), projects: z.array(z.string()).nullable(), place: z.string(), target: orLater(AutomationTargetSchema),
  agent: z.string().nullable(), model: z.string().nullable(), effort: z.string().nullable(),
  tools: z.array(orLater(AutomationToolSchema)), permissions: z.string().nullable(), ifMissed: word(["run_once", "skip"]), timeLimit: z.number().nullable(),
  on: z.boolean(),
  /** Why it turned itself off. Null where a person did. */
  turnedOff: z.object({ why: word(["failures", "computer_gone"]), at: time, problem: AutomationProblemSchema.nullable() }).nullable(),
  /** Its trigger in words. */
  starts: z.string(),
  /** Null: off, or only GitHub starts it. */
  nextRun: time.nullable(),
  /** The one thing that matters most of what keeps it from running. */
  blocked: AutomationProblemSchema.nullable(),
  /** It is on its way to another place, and off here until that is over. */
  moving: z.object({ moveId: z.string(), to: z.string(), at: time }).nullable().default(null),
  /** What an ID in it is called, also while its place is away or after it is gone. `place` is the computer's name. */
  names: z.object({ place: z.string().optional(), organization: z.string().optional(), projects: z.record(z.string(), z.string()).default({}), tools: z.record(z.string(), z.string()).default({}) }),
  /** The chosen session, with what it brings. Null: none is chosen, or it is gone. */
  session: z.object({
    sessionId: z.string(), name: z.string(), archived: z.boolean(), project: z.object({ id: z.string(), name: z.string() }).nullable(), place: z.string(),
    agent: z.string().nullable(), model: z.string().nullable(), effort: z.string().nullable(),
  }).nullable(),
  createdBy: z.object({ by: word(["person", "agent"]), asker: asker.nullable() }), createdAt: time, updatedAt: time,
});
export type Automation = z.infer<typeof AutomationSchema>;
/** One row of the list. */
export const AutomationRowSchema = AutomationSchema.pick({
  id: true, organizationId: true, name: true, on: true, turnedOff: true, starts: true, projects: true, place: true, agent: true, model: true, effort: true, nextRun: true, blocked: true, moving: true,
  names: true,
}).extend({
  startsBy: z.array(word(["schedule", "github"])),
  /** The run that matters most: one that needs you, then one that works, then the newest. */
  lastRun: AutomationRunSchema.nullable(),
});
export type AutomationRow = z.infer<typeof AutomationRowSchema>;

/** What a run that nobody watched would like to have. It waits until a person says yes or no, or until it expires. */
export const AutomationSuggestionSchema = z.object({
  suggestionId: z.string(),
  change: z.union([
    z.object({ do: z.literal("create"), automation: AutomationSchema.pick({ name: true, instructions: true, starts: true }) }),
    z.object({ do: z.literal("update"), automationId: z.string(), name: z.string(), starts: z.string().optional(), startsAfter: z.string().optional(), fields: z.array(word(AUTOMATION_FIELDS)) }),
    z.object({ do: z.literal("delete"), automationId: z.string(), name: z.string() }),
    later,
  ]).catch(context => ({ later: context?.input as unknown })),
  /** In the agent's words. */
  why: z.string().nullable(),
  from: AutomationMarkSchema.extend({ sessionId: z.string().nullable() }), createdAt: time, expiresAt: time,
});
export type AutomationSuggestion = z.infer<typeof AutomationSuggestionSchema>;

/* ── What can be asked ──────────────────────────────────────────── */

export const OPTION_KINDS = ["project", "place", "model", "trigger", "tool", "session"] as const;
export const AutomationOptionSchema = z.object({
  id: z.string(), name: z.string(), ready: z.boolean(),
  /** Why it isn't ready. */
  reason: AutomationProblemSchema.optional(),
  /** For a model. */
  agent: z.string().optional(), efforts: z.array(z.string()).optional(),
  /** For a project: its repository on GitHub, by which another place has the same one, and whether everybody can see that, so that "anyone" means strangers. */
  repository: z.string().optional(), public: z.boolean().optional(),
  /** For a server: its tools. `reads`: the server says that it only reads. */
  tools: z.array(z.object({ id: z.string(), name: z.string(), reads: z.boolean() })).optional(),
  /** For a session. */
  project: z.string().optional(), place: z.string().optional(), usedAt: time.optional(),
});
export type AutomationOption = z.infer<typeof AutomationOptionSchema>;

const automationId = id, runId = id, revision = z.int().positive();
const paged = { offset: z.int().min(0).max(1_000_000).optional(), limit: z.int().min(1).max(100).optional() };
const rows = <T extends z.ZodType>(row: T) => z.object({ items: z.array(row), hasMore: z.boolean() });
const listed = z.strictObject({ ...paged, state: z.enum(["on", "off", "needs_you", "failed"]).optional() });
const optionsOf = { kind: z.enum(OPTION_KINDS), ...paged }, optionRows = rows(AutomationOptionSchema);
const checked = z.object({ ok: z.boolean(), starts: z.string(), nextRuns: z.array(time).max(3), problems: z.array(AutomationProblemSchema) });
const removed = z.object({ automationId: z.string(), runs: z.int().nonnegative() });
const pullRequest = z.string().max(300).regex(/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+#[1-9]\d{0,9}$/).describe("For a GitHub trigger, such as acme/ledger#482");
const started = AutomationRunSchema.pick({ runId: true, sessionId: true, state: true });
/** Nobody could be asked, so it waits for a person. */
const suggested = z.object({ suggested: z.literal(true), suggestionId: z.string() });
/** Nobody sees it unless the change becomes a suggestion. */
const why = { why: line(300).optional().describe("One sentence for the person, in case nobody is there to ask") };
const full = AutomationSchema.pick({
  id: true, revision: true, name: true, instructions: true, trigger: true, projects: true, place: true, target: true, agent: true, model: true, effort: true,
  tools: true, permissions: true, ifMissed: true, timeLimit: true, on: true, nextRun: true, blocked: true,
});

/**
 * The nine operations as an agent has them. `asks`: whether a person is asked first. `turning_on`: always, except to turn it off.
 * Where nobody can be asked, create, update and delete become a suggestion, and run is refused with the reason.
 * The organization is the one whose servers its session has: an agent can't name another.
 * Each answer is a part of what the page gets for the same question, so a place answers once for both.
 */
export const automationOperations = {
  "automation.list": {
    description: "List automations with their state and next run.", effect: "read", asks: "never", input: listed,
    output: rows(AutomationRowSchema.pick({ id: true, name: true, on: true, starts: true, place: true, nextRun: true })
      .extend({ lastRun: AutomationRunSchema.pick({ runId: true, state: true, result: true, startedAt: true }).nullable() })),
  },
  "automation.get": {
    description: "Read one automation in full, with its revision.", effect: "read", asks: "never", input: z.strictObject({ automationId }), output: full,
  },
  "automation.options": {
    description: "List what an automation can use here: projects, places, models, triggers, tools and sessions.", effect: "read", asks: "never",
    input: z.strictObject(optionsOf), output: optionRows,
  },
  "automation.check": {
    description: "Check a new or changed automation without saving it.", effect: "read", asks: "never",
    input: change.extend({ automationId: automationId.optional() }), output: checked,
  },
  "automation.create": {
    description: "Create an automation from instructions that stand alone. Check it first.", effect: "receipt", asks: "always",
    input: change.required({ name: true, instructions: true, trigger: true }).extend({ on: z.boolean().default(true), ...why }),
    output: z.union([z.object({ automationId: z.string(), revision, on: z.boolean(), starts: z.string(), nextRun: time.nullable() }), suggested]),
  },
  "automation.update": {
    description: "Change only the fields given. Read the automation first and pass its revision.", effect: "write", asks: "turning_on",
    input: change.extend({ automationId, revision, ...why }), output: z.union([full, suggested]),
  },
  "automation.run": {
    description: "Start one run now with the saved settings, also while it’s off.", effect: "receipt", asks: "always",
    input: z.strictObject({ automationId, pullRequest: pullRequest.optional() }),
    /** `others`: with several projects, the runs in the rest of them. */
    output: started.extend({ others: z.array(started).optional() }),
  },
  "automation.runs": {
    description: "List runs, newest first, with how each ended and why.", effect: "read", asks: "never",
    input: z.strictObject({ automationId: automationId.optional(), state: z.enum(RUN_STATES).optional(), ...paged }),
    output: rows(AutomationRunSchema.pick({ runId: true, state: true, result: true, startedBy: true, startedAt: true, endedAt: true, sessionId: true })),
  },
  "automation.delete": {
    description: "Delete an automation. Its runs stay as sessions.", effect: "receipt", asks: "always",
    input: z.strictObject({ automationId, revision, ...why }), output: z.union([removed, suggested]),
  },
} as const;
export type AutomationOperation = keyof typeof automationOperations;

/** What the page may be about: a new one of the chosen organization, or one that is there. */
const chosen = { organizationId: organization }, known = { automationId };
const moveId = id, ofRun = { owner: "its", input: z.strictObject({ runId }), output: AutomationRunSchema } as const;
/**
 * What the page asks the engine, another computer or the server: the same nine with all that it shows, and what only a person does.
 *
 * `owner`: how the place knows whose it is. The person is the one who is signed in there, or who uses this computer.
 * - `given`: the request names the chosen organization, or the automation that has one.
 * - `its`: that of the automation, the run or the suggestion it names.
 * - `all`: a computer answers with everything of this person, whichever organization it has, because the page shows that under every owner.
 * Cloud has the organization in the address of each of them, /v1/cloud-v2/organizations/:org/…: it asks every time whether the
 * person is in it, refuses another one in the request, and finds nothing of another one.
 */
export const automationRequests = {
  "automation.list": {
    owner: "all", input: listed,
    /** `notice`: what all of them there wait for, such as Cloud minutes. Without a fix, this person can't repair it. */
    output: rows(AutomationRowSchema).extend({ notice: AutomationProblemSchema.nullable().default(null) }),
  },
  "automation.get": { owner: "its", input: z.strictObject({ automationId }), output: AutomationSchema },
  "automation.options": { owner: "given", input: z.union([z.strictObject({ ...optionsOf, ...chosen }), z.strictObject({ ...optionsOf, ...known })]), output: optionRows },
  "automation.check": { owner: "given", input: z.union([AutomationChangeSchema.extend(chosen), AutomationChangeSchema.extend(known)]), output: checked },
  "automation.create": { owner: "given", input: AutomationChangeSchema.extend(chosen), output: AutomationSchema },
  /** Another `place` is refused here: that is a move. */
  "automation.update": { owner: "its", input: AutomationChangeSchema.extend({ automationId, revision }), output: AutomationSchema },
  /** `again`: a run whose time or event starts the new one. */
  "automation.run": { owner: "its", input: z.strictObject({ automationId, pullRequest: pullRequest.optional(), again: runId.optional() }), output: z.object({ items: z.array(AutomationRunSchema) }) },
  "automation.runs": {
    owner: "all", input: z.strictObject({ automationId: automationId.optional(), state: z.array(z.enum(RUN_STATES)).optional(), startedBy: z.array(z.enum(RUN_STARTS)).optional(), ...paged }),
    /** `total` and `since` are those of the whole history, whatever the filter. `last30Days`: how many of them have their `at` in the 30 times 24 hours before the answer. */
    output: rows(AutomationRunSchema).extend({ total: z.int().nonnegative(), since: time.nullable(), last30Days: z.int().nonnegative().optional() }),
  },
  "automation.delete": { owner: "its", input: z.strictObject({ automationId, revision }), output: removed },
  "automation.run.stop": ofRun, "automation.run.see": ofRun, "automation.run.keep": ofRun,
  "automation.suggestions": { owner: "all", input: z.strictObject({}), output: z.object({ items: z.array(AutomationSuggestionSchema) }) },
  /** `accept` does it, and turns a new one on. `open` makes a new one that is off. `dismiss`: it isn't suggested again. */
  "automation.suggestion.answer": {
    owner: "its", input: z.strictObject({ suggestionId: id, answer: z.enum(["accept", "open", "dismiss"]) }), output: z.object({ automationId: z.string().nullable() }),
  },
  /**
   * Changing the place: `leave` at the old one, `arrive` at the new one, `end` at the old one. It keeps its ID and its history. The
   * three share a `moveId`, and each may be sent again and then answers the same. From `leave` on it is off at the old place, and
   * only `end` changes that, so it is never on in two places, wherever the move breaks off. While the old place can't be reached
   * nothing moves. Until `end`, `moving` at the old place tells the page to go on.
   * `on`: what it was before.
   */
  "automation.move.leave": { owner: "its", input: z.strictObject({ moveId, automationId, revision, to: place }), output: z.object({ automation: AutomationSchema, on: z.boolean() }) },
  /**
   * `automation` as it should be there, with the projects and tools as this place calls them. The history comes with `automation.runs`
   * and may take several of these. It is off until the one without `more`, and stays off if something is wrong with it here.
   */
  "automation.move.arrive": {
    owner: "its", input: z.strictObject({ moveId, automation: AutomationSchema, on: z.boolean(), runs: z.array(AutomationRunSchema).max(100), more: z.boolean().default(false) }), output: AutomationSchema,
  },
  /** At the old place it is gone then. `back` gives up instead: first at the new place, which drops what came and takes nothing more of this move, then at the old one. */
  "automation.move.end": { owner: "its", input: z.strictObject({ moveId, automationId, back: z.boolean().default(false) }), output: z.object({ automationId: z.string() }) },
} as const;
export type AutomationRequest = keyof typeof automationRequests;
export type AutomationRequestInput<K extends AutomationRequest> = z.input<(typeof automationRequests)[K]["input"]>;
export type AutomationRequestOutput<K extends AutomationRequest> = z.output<(typeof automationRequests)[K]["output"]>;
/** Something is different there, and whoever shows it reads it again. Nothing named: anything. */
export const AutomationsChangedSchema = z.object({ automationId: z.string().nullable(), runId: z.string().nullable() });
export type AutomationsChanged = z.infer<typeof AutomationsChangedSchema>;
