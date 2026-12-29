import { describe, expect, it } from "vitest";

import type { BotMessage, BotOptions, BotSummary } from "../../../platform/cloud-bots";
import { ControlPlaneError } from "../../team/control-plane";
import { AVATAR_COLORS } from "../avatar";
import {
  blockerTitle,
  botSessions,
  botsOffered,
  changeAgent,
  changeModel,
  directoryBots,
  dockKind,
  offlineLabel,
  fastHint,
  fitChoice,
  fitEffort,
  isDisconnected,
  isReallyGone,
  isRefused,
  isRevisionConflict,
  lastActiveLabel,
  liveActivity,
  modelsDiffer,
  profileModelSummary,
  queueAction,
  queueCountLabel,
  recoveryOf,
  retryableTurn,
  sendBlocker,
  shownBot,
  sidebarBots,
  sidebarWord,
  threadEntries,
  turnFailure,
  turnOutcome,
} from "../bots-model";

const avatar = { version: 1 as const, type: "clover", color: AVATAR_COLORS[0], shading: "fabric" };
const bot = (id: string, patch: Partial<BotSummary> = {}): BotSummary => ({
  id, name: id, avatar, revision: 1, updatedAt: "2026-12-18T10:00:00.000Z", lifecycle: "active", activity: "idle", ...patch,
});
const message = (id: string, patch: Partial<BotMessage> = {}): BotMessage => ({
  id, role: "bot", text: "", createdAt: "2026-12-18T10:00:00.000Z", ...patch,
});
const item = (id: string) => ({ id, text: id, revision: 1, editing: false });

const OPTIONS: BotOptions = {
  agents: [
    {
      id: "claude", defaultModel: "opus",
      models: [
        { id: "opus", label: "Claude Opus 5.5", effortLevels: ["low", "medium", "high", "max"], defaultEffort: "high", supportsFast: true },
        { id: "haiku", label: "Claude Haiku 5.5", effortLevels: ["low", "medium", "high"], defaultEffort: null, supportsFast: false },
      ],
    },
    { id: "cursor", defaultModel: "auto", models: [{ id: "auto", label: "Auto", effortLevels: [], defaultEffort: null, supportsFast: false }] },
  ],
};

describe("lists", () => {
  const bots = [bot("Scout"), bot("Atlas", { lifecycle: "archived" }), bot("Paused", { lifecycle: "paused" })];

  it("keeps archived Bots out of the sidebar", () => {
    expect(sidebarBots(bots).map((entry) => entry.id)).toEqual(["Scout", "Paused"]);
  });

  it("filters All Bots by tab and a case-insensitive name search", () => {
    expect(directoryBots(bots, "personal", "").map((entry) => entry.id)).toEqual(["Scout", "Paused"]);
    expect(directoryBots(bots, "archived", "").map((entry) => entry.id)).toEqual(["Atlas"]);
    expect(directoryBots(bots, "personal", "  sco ").map((entry) => entry.id)).toEqual(["Scout"]);
    expect(directoryBots(bots, "archived", "scout")).toEqual([]);
  });

  it("shows the chosen Bot, else the first active one, and none in All Bots", () => {
    const shown = (selected: string | null, view: "bot" | "all" = "bot", list = bots) => shownBot(list, { selected, view })?.id ?? null;
    expect(shown("Paused")).toBe("Paused");
    expect(shown("Atlas")).toBe("Atlas");
    expect(shown(null)).toBe("Scout");
    expect(shown("gone")).toBe("Scout");
    expect(shown("Paused", "all")).toBeNull();
    expect(shown(null, "bot", [bots[1]!])).toBeNull();
    expect(shown("Scout", "bot", [])).toBeNull();
    expect(shownBot(undefined, { selected: "Scout", view: "bot" })).toBeNull();
  });

  it("names only states the owner acts on in the sidebar", () => {
    expect(sidebarWord(bot("a"))).toBeNull();
    expect(sidebarWord(bot("a", { activity: "working" }))).toBeNull();
    expect(sidebarWord(bot("a", { lifecycle: "paused" }))).toEqual({ label: "Paused", tone: "fg3" });
    expect(sidebarWord(bot("a", { activity: "failed" }))).toEqual({ label: "Needs attention", tone: "red" });
  });

  it("says that the wake failed only when the service names it", () => {
    expect(sidebarWord(bot("a", { activity: "failed", failureReason: "wake_failed" }))).toEqual({ label: "Wake failed", tone: "red" });
    expect(sidebarWord(bot("a", { activity: "failed", failureReason: null }))?.label).toBe("Needs attention");
    expect(sidebarWord(bot("a", { activity: "failed", failureReason: "something_newer" }))?.label).toBe("Needs attention");
    expect(sidebarWord(bot("a", { lifecycle: "paused", activity: "failed", failureReason: "wake_failed" }))?.label).toBe("Paused");
  });

  it("labels a tile with nothing but the time, whatever the Bot does and whether it ever ran", () => {
    const now = Date.parse("2026-12-18T11:00:00.000Z");
    for (const patch of [{}, { activity: "working" }, { activity: "waking", hasRun: false }, { hasRun: false }, { hasRun: true }, { lifecycle: "paused" }] as const) {
      expect(lastActiveLabel(bot("a", patch), now)).toBe("1h ago");
      expect(lastActiveLabel(bot("a", { ...patch, updatedAt: new Date(now - 5_000).toISOString() }), now)).toBe("Just now");
    }
    expect(lastActiveLabel(bot("a", { updatedAt: new Date(now - 3 * 86_400_000).toISOString() }), now)).toBe("3d ago");
  });
});

describe("activity and the queue", () => {
  it("shows one live line only while a turn wakes or works", () => {
    expect(liveActivity({ lifecycle: "active", activity: "idle" })).toBeNull();
    expect(liveActivity({ lifecycle: "active", activity: "sleeping" })).toBeNull();
    expect(liveActivity({ lifecycle: "active", activity: "waking" })).toEqual({ phase: "waking", label: "Waking up" });
    expect(liveActivity({ lifecycle: "active", activity: "working", activityLabel: " Reading tests " }))
      .toEqual({ phase: "working", label: "Reading tests" });
    expect(liveActivity({ lifecycle: "archived", activity: "working" })).toBeNull();
  });

  it("offers Send when idle, Resume when paused and nothing while a turn runs or the Bot is archived", () => {
    expect(queueAction([], "active", "idle")).toBeNull();
    expect(queueAction([item("a")], "active", "idle")).toBe("send");
    expect(queueAction([item("a")], "active", "sleeping")).toBe("send");
    expect(queueAction([item("a")], "active", "working")).toBeNull();
    expect(queueAction([item("a")], "paused", "idle")).toBe("resume");
    expect(queueAction([item("a")], "archived", "idle")).toBeNull();
    expect(queueCountLabel(1)).toBe("1 queued message");
    expect(queueCountLabel(3)).toBe("3 queued messages");
  });
});

describe("sessions", () => {
  it("lists each child session once, newest reference first, and never Git results", () => {
    const result = (id: string, kind: "session" | "git" = "session") => ({ id, kind, title: id, repository: "acme/ledger" });
    const sessions = botSessions([
      message("1", { createdAt: "2026-12-18T09:00:00.000Z", results: [result("s1"), result("g1", "git")] }),
      message("2", { createdAt: "2026-12-18T10:00:00.000Z", results: [result("s2")] }),
      message("3", { createdAt: "2026-12-18T11:00:00.000Z", results: [result("s1")] }),
    ]);
    expect(sessions.map((session) => session.id)).toEqual(["s1", "s2"]);
  });

  it("never treats a request as a session", () => {
    expect(botSessions([message("u", { role: "user", text: "Fix checkout" })])).toEqual([]);
  });
});

describe("model choices", () => {
  it("keeps a supported effort, else the model default, else High, else the first level", () => {
    const [opus, haiku] = OPTIONS.agents[0]!.models;
    expect(fitEffort(opus, "max")).toBe("max");
    expect(fitEffort(haiku, "max")).toBe("high");
    expect(fitEffort({ ...haiku!, effortLevels: ["low", "medium"] }, "max")).toBe("low");
    expect(fitEffort(OPTIONS.agents[1]!.models[0], "high")).toBeNull();
  });

  it("fits defaults and drops Fast and effort a new model cannot run", () => {
    const start = fitChoice(OPTIONS)!;
    expect(start).toEqual({ agent: "claude", model: "opus", effort: "high", fast: false });
    const fast = { ...start, effort: "max", fast: true };
    expect(changeModel(OPTIONS, fast, "haiku")).toEqual({ agent: "claude", model: "haiku", effort: "high", fast: false });
    expect(changeAgent(OPTIONS, fast, "cursor")).toEqual({ agent: "cursor", model: "auto", effort: null, fast: false });
  });

  it("says beside Fast which models have it, by family when all of a family do", () => {
    const model = (label: string, supportsFast: boolean) => ({ id: label, label, effortLevels: [], defaultEffort: null, supportsFast });
    const hint = (claude: ReturnType<typeof model>[], cursor: ReturnType<typeof model>[] = [], agent: "claude" | "cursor" = "claude") => fastHint({
      agents: [
        { id: "claude", defaultModel: "", models: claude },
        { id: "cursor", defaultModel: "", models: cursor },
      ],
    }, agent);
    const opus = model("Claude Opus 5.5", true), older = model("Claude Opus 5", true), sonnet = model("Claude Sonnet 5.5", false);
    expect(hint([opus, sonnet])).toBe("Opus only");
    expect(hint([opus, older, sonnet])).toBe("Opus only");
    expect(hint([opus, model("Claude Opus 5", false), sonnet])).toBe("Opus 5.5 only");
    // The chosen agent's own models come first; another agent's only when it has none.
    expect(hint([opus, sonnet], [model("Auto", true)])).toBe("Opus only");
    expect(hint([opus, sonnet], [model("Auto", false)], "cursor")).toBe("Opus only");
    expect(hint([model("Claude Fable 5.2", true), model("Claude Fable 5", false), opus, older, sonnet])).toBe("Fable 5.2 and Opus only");
    // Too many to say in a menu row, or none at all: the described reason remains.
    expect(hint([model("A 1", true), model("B 1", true), model("C 1", true)])).toBeNull();
    expect(hint([sonnet])).toBeNull();
  });

  it("tells a disconnected agent from one without a model, and minds only the agents that count", () => {
    const only = { ...OPTIONS, agents: OPTIONS.agents.filter((entry) => entry.id === "cursor") };
    const on = (...providers: string[]) => ["claude", "cursor"].map((provider) => ({ provider, connected: providers.includes(provider) }));
    expect(isDisconnected(only, on("cursor"), "claude")).toBe(true);
    expect(isDisconnected(only, [], "claude")).toBe(true);
    expect(isDisconnected(only, on("claude", "cursor"), "claude")).toBe(false);
    expect(isDisconnected(OPTIONS, on("cursor"), "claude")).toBe(false);
    expect(modelsDiffer(OPTIONS, on("claude"))).toBe(true);
    expect(modelsDiffer(OPTIONS, on("claude"), ["claude"])).toBe(false);
    expect(modelsDiffer(only, on("claude"), ["claude"])).toBe(true);
    expect(modelsDiffer(only, on("claude"), [])).toBe(false);
  });

  it("calls a held message's model gone only when its agent is there without it", () => {
    const opus = { agent: "claude" as const, model: "opus" }, auto = { agent: "cursor" as const, model: "auto" };
    const only = (id: string) => ({ ...OPTIONS, agents: OPTIONS.agents.filter((entry) => entry.id === id) });
    expect(isReallyGone(OPTIONS, opus, "claude")).toBe(false);
    expect(isReallyGone(OPTIONS, { ...opus, model: "older" }, "claude")).toBe(true);
    // The Bot's own agent has its line. Another one has none, so the card has to say it.
    expect(isReallyGone(only("cursor"), opus, "claude")).toBe(false);
    expect(isReallyGone(only("claude"), auto, "claude")).toBe(true);
    // Not read yet: the service's word stands.
    expect(isReallyGone(undefined, opus, "claude")).toBe(true);
  });

  it("names a saved Bot's model in the catalog's words", () => {
    expect(profileModelSummary("claude", "not-in-catalog", "medium", false)).toBe("not-in-catalog Medium");
    expect(profileModelSummary("claude", "claude-opus-5-5[1m]", "medium", false)).not.toContain("claude-opus");
  });
});

describe("send blockers", () => {
  it("maps refusals to their one action and unknown receipts to a same-key check", () => {
    expect(sendBlocker(new ControlPlaneError(409, "agent_login_required", "", "claude"))).toEqual({ kind: "reconnect", agent: "claude" });
    expect(sendBlocker(new ControlPlaneError(409, "project_changed", ""))).toEqual({ kind: "project" });
    expect(sendBlocker(new ControlPlaneError(409, "bot_delivery_unavailable", "")).kind).toBe("unavailable");
    expect(sendBlocker(new ControlPlaneError(502, "bad_gateway", "")).kind).toBe("unconfirmed");
    expect(sendBlocker(new TypeError("fetch failed")).kind).toBe("unconfirmed");
    expect(sendBlocker(new ControlPlaneError(400, "invalid", "Message too long")))
      .toEqual({ kind: "failed", message: "Message too long" });
    expect(blockerTitle({ kind: "reconnect", agent: "claude" })).toBe("Claude is disconnected");
  });

  it("recognises refused access and stale revisions", () => {
    expect(isRefused(new ControlPlaneError(403, "github_cloud_access_denied", ""))).toBe(true);
    // A sign-in that ended says nothing about access, and 404 is also the answer to someone who was removed.
    expect(isRefused(new ControlPlaneError(401, "session_revoked", ""))).toBe(false);
    expect(isRefused(new ControlPlaneError(403, "pro_required", ""))).toBe(false);
    expect(isRefused(new ControlPlaneError(404, "not_found", ""))).toBe(false);
    expect(isRevisionConflict(new ControlPlaneError(409, "bot_revision_conflict", ""))).toBe(true);
    expect(isRevisionConflict(new ControlPlaneError(409, "bot_busy", ""))).toBe(false);
  });
});

describe("thread", () => {
  it("stamps each day once and marks the last message of each run", () => {
    const now = Date.parse("2026-12-18T12:00:00.000Z");
    const entries = threadEntries([
      message("u1", { role: "user", createdAt: "2026-12-17T10:00:00.000Z" }),
      message("b1", { createdAt: "2026-12-17T10:01:00.000Z" }),
      message("b2", { createdAt: "2026-12-18T10:00:00.000Z" }),
    ], now);
    expect(entries.filter((entry) => entry.kind === "stamp")).toHaveLength(2);
    const runs = entries.flatMap((entry) => (entry.kind === "message" ? [[entry.key, entry.lastOfRun]] : []));
    expect(runs).toEqual([["u1", true], ["b1", false], ["b2", true]]);
  });

  it("tells an error from what isn't one, as history reports it on the request", () => {
    const cards = (patch: Partial<BotMessage>) => turnFailure(message("u", { role: "user", ...patch }), "claude");
    const line = (patch: Partial<BotMessage>) => turnOutcome(message("u", { role: "user", ...patch }));
    expect(cards({ status: "failed" })).toMatchObject({ kind: "protocol-error", message: "The agent could not complete this request." });
    expect(cards({ status: "interrupted" })).toMatchObject({ kind: "transport-closed", message: "The worker restarted before this turn finished." });
    for (const status of ["failed", "interrupted"] as const) expect(line({ status })).toBeNull();
    for (const status of ["answered", "working", "waking"] as const) expect([cards({ status }), line({ status })]).toEqual([null, null]);
    expect([cards({ status: "cancelled" }), line({ status: "cancelled" })]).toEqual([null, "Stopped"]);
    // The machine never started: its own card says so, and these words stay where that one isn't.
    for (const failureReason of ["wake_failed", "start_failed"])
      expect([cards({ status: "failed", failureReason }), line({ status: "failed", failureReason })]).toEqual([null, "No answer"]);
    // An older shape with the status on a bot reply.
    expect(turnFailure(message("b", { status: "failed" }), "claude")).not.toBeNull();
    expect(turnFailure(message("b", { status: "failed", text: "Partial" }), "claude")).toBeNull();
  });

  it("asks to sign in to the agent that this message went to", () => {
    const cursor = { agent: "cursor" as const, model: "default", effort: null, fast: false };
    const refused = (patch: Partial<BotMessage>) => turnFailure(message("u", { role: "user", status: "failed", failureReason: "auth-required", ...patch }), "claude");
    expect(refused({ choice: cursor })).toMatchObject({ provider: "cursor", remedy: "sign-in", cloud: { provider: "cursor", reason: "auth-required" } });
    expect(refused({})).toMatchObject({ provider: "claude" });
    // Stopped or interrupted, whatever the reason says.
    expect(refused({ status: "cancelled" })).toBeNull();
    expect(refused({ status: "interrupted" })?.remedy).toBeUndefined();
  });
});

describe("recovery and retry", () => {
  const healthy = { lifecycle: "active" as const, activity: "idle" as const, queueLength: 0, recovery: null, pending: false };
  // Wire shape (cloud/bot-conversations.ts history): the failed request carries
  // the status and has no reply.
  const failedTurn: BotMessage[] = [
    message("t0", { role: "user", text: "Earlier question", status: "answered" }),
    message("t0:reply", { text: "Earlier answer" }),
    message("t1", { role: "user", text: "Why did checkout fail?", status: "failed" }),
  ];

  it("reads only the recoveries history names", () => {
    expect(recoveryOf({ recovery: "replace" })).toBe("replace");
    expect(recoveryOf({ recovery: "restart" })).toBe("restart");
    expect(recoveryOf({ recovery: null })).toBeNull();
    expect(recoveryOf({ recovery: "other" })).toBeNull();
    expect(recoveryOf(undefined)).toBeNull();
  });

  it("shows one surface: Restore, then Recover, then a blocked send, then the queue, then Paused", () => {
    const base = { lifecycle: "active" as const, blocked: false, recovery: null, queueLength: 0 };
    expect(dockKind(base)).toBeNull();
    expect(dockKind({ ...base, lifecycle: "archived", blocked: true, recovery: "replace", queueLength: 2 })).toBe("restore");
    expect(dockKind({ ...base, blocked: true })).toBe("blocker");
    // An unconfirmed Stop blocks every send; only an archived Bot has nothing to say about it.
    expect(dockKind({ ...base, lifecycle: "paused", stopUnconfirmed: true, blocked: true, recovery: "restart", wakeFailed: true, queueLength: 2 })).toBe("stop");
    expect(dockKind({ ...base, lifecycle: "archived", stopUnconfirmed: true })).toBe("restore");
    // A lost machine refuses every send: nothing replaces Recover, and a held send joins its card.
    expect(dockKind({ ...base, blocked: true, recovery: "replace" })).toBe("recovery");
    // Recover shows with a queue, and the card keeps the queued messages.
    expect(dockKind({ ...base, recovery: "restart", queueLength: 2 })).toBe("recovery");
    // A failed wake says so and offers the same machine again; a machine that is gone still needs a new one.
    expect(dockKind({ ...base, wakeFailed: true, recovery: "restart", blocked: true, queueLength: 1 })).toBe("wake");
    expect(dockKind({ ...base, wakeFailed: true })).toBe("wake");
    expect(dockKind({ ...base, wakeFailed: true, recovery: "replace" })).toBe("recovery");
    expect(dockKind({ ...base, wakeFailed: true, lifecycle: "paused" })).toBe("paused");
    expect(dockKind({ ...base, queueLength: 2, lifecycle: "paused" })).toBe("queue");
    expect(dockKind({ ...base, lifecycle: "paused" })).toBe("paused");
    // Paused: nothing replaces Resume. A held send joins the queue under it.
    expect(dockKind({ ...base, lifecycle: "paused", blocked: true })).toBe("queue");
    expect(dockKind({ ...base, lifecycle: "paused", recovery: "restart" })).toBe("paused");
    expect(dockKind({ ...base, lifecycle: "paused", recovery: "replace", queueLength: 1 })).toBe("queue");
  });

  it("never offers Recover for an ordinary failed turn", () => {
    expect(dockKind({ lifecycle: "active", blocked: false, recovery: recoveryOf({ recovery: null }), queueLength: 0 })).toBeNull();
  });

  it("offers Retry of the request on a failed or interrupted newest turn on a healthy machine with nothing queued", () => {
    expect(retryableTurn(failedTurn, healthy)).toEqual({ messageId: "t1", text: "Why did checkout fail?" });
    const interrupted = [...failedTurn.slice(0, 2), message("t1", { role: "user", text: "Again", status: "interrupted" })];
    expect(retryableTurn(interrupted, healthy)).toEqual({ messageId: "t1", text: "Again" });
    // Older unsuccessful requests keep their note only; the newest answered one offers nothing.
    const later = [...failedTurn, message("t2", { role: "user", text: "Next", status: "answered" }), message("t2:reply", { text: "Done" })];
    expect(retryableTurn(later, healthy)).toBeNull();
    expect(retryableTurn([...failedTurn, message("t2", { role: "user", text: "Next", status: "working" })], healthy)).toBeNull();
    expect(retryableTurn([message("t1", { role: "user", text: "Stop it", status: "cancelled" })], healthy)).toBeNull();
    // An older shape with the status on a bot reply still works.
    expect(retryableTurn([message("u1", { role: "user", text: "Why?" }), message("b1", { status: "failed" })], healthy)?.messageId).toBe("b1");
    expect(retryableTurn(failedTurn, { ...healthy, queueLength: 1 })).toBeNull();
    expect(retryableTurn(failedTurn, { ...healthy, recovery: "replace" })).toBeNull();
    expect(retryableTurn(failedTurn, { ...healthy, pending: true })).toBeNull();
    expect(retryableTurn(failedTurn, { ...healthy, activity: "working" })).toBeNull();
    expect(retryableTurn(failedTurn, { ...healthy, lifecycle: "paused" })).toBeNull();
  });
});

describe("who is offered Bots", () => {
  it("keeps Alpha and Production to engineers with the Internal switch on", () => {
    for (const channel of ["alpha", "stable"] as const) {
      expect(botsOffered(channel, true, true)).toBe(true);
      expect(botsOffered(channel, true, false)).toBe(false);
      expect(botsOffered(channel, false, false)).toBe(false);
    }
  });

  it("lets a Dev build follow its control plane, and an engineer's switch still turn Bots off", () => {
    expect(botsOffered("dev", false, false)).toBe(true);
    expect(botsOffered("dev", true, true)).toBe(true);
    expect(botsOffered("dev", true, false)).toBe(false);
  });
});

it("dates an offline conversation only when it isn't from today", () => {
  const now = new Date(2026, 11, 27, 18, 0).getTime();
  const at = (day: number) => offlineLabel(new Date(2026, 11, day, 10, 24).getTime(), now);
  expect(at(27)).toMatch(/^Offline · history from 10:24( AM)?$/);
  expect(at(26)).toMatch(/^Offline · history from yesterday at 10:24/);
  expect(at(24)).toMatch(/^Offline · history from \D*24\D* at 10:24/);
});
