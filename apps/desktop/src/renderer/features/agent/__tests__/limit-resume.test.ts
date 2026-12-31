import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentErrorNoticeMessage, AgentMessage, AgentTextMessage } from "@zeros/protocol/agent-messages";
import type { ChatThread } from "../../../state/store";
import { cloudScopedId, cloudWorkspaceKey } from "../../../platform/bridge/cloud-workspace-key";
import type { AgentSessionState } from "../use-agent-session";

const MINUTE = 60_000, HOUR = 60 * MINUTE;
const START = Date.parse("2026-12-26T02:00:00Z"), RESET = START + 2 * HOUR;
/** The last time anyone had stopped the workspace before the message was sent. */
const STOPPED = "2026-12-25T18:00:00.000Z", LATER = "2026-12-26T03:59:00.000Z";
const target = { organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222" };
const PLACES = {
  Local: { chatId: "chat", folder: "/repo" },
  "organization Local": { chatId: "org-chat", folder: "/organization/repo" },
  Cloud: { chatId: cloudScopedId(target, "chat"), folder: cloudWorkspaceKey(target) },
} as const;
type Place = keyof typeof PLACES;

const prompt = (id: string, patch: Partial<AgentTextMessage> = {}): AgentTextMessage =>
  ({ id, kind: "text", role: "user", text: "Fix the race", createdAt: START, ...patch });
const answer: AgentTextMessage = { id: "a", kind: "text", role: "agent", text: "Reading the file", createdAt: START };
/** Another chat ended while this one worked, and its note joined the running turn. */
const note = (turnId: string | undefined, id = "note"): AgentTextMessage => prompt(id, { text: "Chat finished", steeredTurnId: turnId,
  localNote: { chatId: "child", title: "Research", agentId: "codex", link: "zeros://chat/child", event: "done", status: "completed" } });
const limit = (turnId: string, resetsAt: number | undefined, at = START): AgentErrorNoticeMessage => ({
  id: `notice-${turnId}`, kind: "error_notice", severity: "error", recoverable: false, message: "Claude rate limit: You've hit your session limit",
  turnFailure: { turnId, kind: "rate-limited" }, failureKind: "rate-limited", createdAt: at, ...(resetsAt ? { limitResetsAt: resetsAt } : {}),
});

const values = new Map<string, string>();
let now = START, module: typeof import("../limit-resume"), blank: AgentSessionState;

/** One window: its chats, its clock and what it sent. Storage is shared between windows and stays over a restart. */
function window_(options: { on?: boolean } = {}) {
  const w = {
    on: options.on ?? false, reachable: true, account: "person" as string | undefined, lastStop: STOPPED as string | null | undefined, busy: new Set<string>(), closed: new Set<string>(),
    chats: new Map<string, ChatThread>(), sessions: {} as Record<string, AgentSessionState>, sent: [] as Array<{ chatId: string; turnId: string; as: string; at: number }>,
    localWait: vi.fn(),
    prepare: vi.fn(async (_chat: ChatThread, _turnId: string) => true),
    retry: vi.fn(async (chatId: string, stop: { prompt: AgentTextMessage }, as: { id: string; lastStop?: string | null }) => { w.sent.push({ chatId, turnId: stop.prompt.id, as: as.id, at: now }); }),
    resumes: undefined as unknown as InstanceType<typeof module.LimitResumes>,
    /** The chat stopped at a usage limit. */
    stop(place: Place, turnId = "turn", resetsAt: number | undefined = RESET, at = now, id: string = PLACES[place].chatId) {
      const { folder } = PLACES[place];
      w.chats.set(id, { id, folder, agentId: "claude", agentName: "Claude", model: null, effort: "high", permissionMode: "danger", title: "Fix", createdAt: 1, updatedAt: 1 } as ChatThread);
      w.show(id, [prompt(turnId), answer, limit(turnId, resetsAt, at)], turnId, folder);
      return id;
    },
    show(id: string, messages: AgentMessage[], failedTurn?: string, folder = w.chats.get(id)!.folder) {
      w.sessions = { ...w.sessions, [id]: { ...blank, agentId: "claude", cwd: folder, transcriptState: "resident", status: "ready", messages,
        ...(folder.startsWith("cloud:") ? { cloudOutbox: { rows: [], states: failedTurn ? { [failedTurn]: "failed" } : {}, pendingCount: 0, waiting: false } } : {}) } as AgentSessionState };
      w.resumes.changed([id]);
    },
    /** Time passes with the window open: a tick every fifteen seconds. */
    async until(at: number) {
      while (now < at) { now = Math.min(at, now + module.LIMIT_RESUME_TICK_MS); await w.resumes.tick(); }
    },
  };
  w.resumes = new module.LimitResumes({
    now: () => now, settingOn: () => w.on, chat: (id) => w.chats.get(id), session: (id) => w.sessions[id], sessions: () => w.sessions,
    idle: (id) => !w.busy.has(id), closed: (chat) => !!chat.archived || w.closed.has(chat.folder), account: () => w.account, lastStop: () => w.lastStop, reachable: () => w.reachable,
    localWait: w.localWait, prepare: w.prepare, retry: w.retry as never,
  }, 3_000);
  w.resumes.settingChanged();
  return w;
}
const saved = () => JSON.parse(values.get("zeros-limit-resumes-v1") ?? "{}") as { waits?: Record<string, { by: string; turnId: string; resetsAt: number }> };
const waits = () => Object.keys(saved().waits ?? {});

beforeEach(async () => {
  values.clear(); now = START;
  vi.stubGlobal("localStorage", { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key) });
  vi.resetModules();
  module = await import("../limit-resume");
  blank = (await import("../sessions-store")).BLANK;
}, 30_000); // The first import loads the whole chat store, slow on a busy machine.
afterEach(() => vi.unstubAllGlobals());

describe.each(Object.keys(PLACES) as Place[])("a chat that stopped at a usage limit (%s)", (place) => {
  it("confirms only saved Local waits for the failed turn", () => {
    const w = window_({ on: true });
    const id = w.stop(place);
    if (place === "Cloud") expect(w.localWait).not.toHaveBeenCalled();
    else expect(w.localWait).toHaveBeenCalledWith(w.chats.get(id), "turn", RESET);
  });

  it("sends the message again once, a few seconds after the reset, when the person asked for it", async () => {
    const w = window_(), id = w.stop(place);
    await w.until(START + MINUTE);
    expect(waits()).toEqual([]);
    expect(w.resumes.wait(id)).toBe(true);
    await w.until(RESET);
    expect(w.sent).toEqual([]);
    await w.until(RESET + 26 * HOUR);
    expect(w.sent).toEqual([{ chatId: id, turnId: "turn", as: "resume-1-turn", at: expect.any(Number) }]);
    expect(w.sent[0]!.at).toBeGreaterThanOrEqual(RESET + 5_000);
    expect(w.sent[0]!.at).toBeLessThanOrEqual(RESET + 30_000);
    expect(waits()).toEqual([]);
  });

  it("never waits without a click while the setting is off, and never without a known reset", async () => {
    const off = window_(), id = off.stop(place);
    await off.until(RESET + HOUR);
    expect(off.sent).toEqual([]);
    expect(off.resumes.wait(id)).toBe(false);
    const on = window_({ on: true });
    module.noteCloudMessageSent(id, "later", STOPPED);
    on.stop(place, "later", 0);
    expect(on.resumes.wait(id)).toBe(false);
    await on.until(RESET + 3 * HOUR);
    expect(on.sent).toEqual([]);
  });

  it("waits by itself with the setting on, but not after Cancel", async () => {
    const w = window_({ on: true });
    now += MINUTE;
    module.noteCloudMessageSent(PLACES[place].chatId, "turn", STOPPED);
    const id = w.stop(place);
    expect(saved().waits?.[id]).toMatchObject({ by: "setting", turnId: "turn", resetsAt: RESET });
    w.resumes.cancel(id);
    await w.until(RESET + HOUR);
    expect(w.sent).toEqual([]);
    module.noteCloudMessageSent(id, "next", STOPPED);
    const next = RESET + 6 * HOUR;
    w.stop(place, "next", next);
    await w.until(next + MINUTE);
    expect(w.sent.map((sent) => sent.turnId)).toEqual(["next"]);
  });

  it.each(["a click", "the setting"])("sends the person's own message again when another chat's note joined the turn (%s)", async (how) => {
    const w = window_({ on: how === "the setting" });
    now += MINUTE;
    module.noteCloudMessageSent(PLACES[place].chatId, "turn", STOPPED);
    const id = w.stop(place);
    w.show(id, [prompt("turn"), answer, note("turn"), limit("turn", RESET, now)], "turn");
    if (how === "a click") expect(w.resumes.wait(id)).toBe(true);
    expect(saved().waits?.[id]).toMatchObject({ turnId: "turn" });
    await w.until(RESET + HOUR);
    expect(w.sent).toMatchObject([{ chatId: id, turnId: "turn" }]);
    expect(waits()).toEqual([]);
  });

  it("leaves chats alone that stopped before the setting was turned on, and drops its own waits when it is turned off", async () => {
    const w = window_(), id = w.stop(place);
    module.noteCloudMessageSent(id, "turn", STOPPED);
    now += MINUTE; w.on = true; w.resumes.settingChanged();
    await w.until(now + 5 * MINUTE);
    expect(waits()).toEqual([]);
    module.noteCloudMessageSent(id, "newer", STOPPED);
    w.stop(place, "newer");
    expect(waits()).toEqual([id]);
    w.on = false; w.resumes.settingChanged();
    expect(waits()).toEqual([]);
    expect(w.resumes.wait(id)).toBe(true);
    w.on = true; w.resumes.settingChanged(); w.on = false; w.resumes.settingChanged();
    expect(saved().waits?.[id]?.by).toBe("person");
  });

  it.each([
    ["a new message", (w: ReturnType<typeof window_>, id: string) => w.show(id, [...w.sessions[id]!.messages, prompt("new")])],
    ["another agent", (w: ReturnType<typeof window_>, id: string) => w.chats.set(id, { ...w.chats.get(id)!, agentId: "codex" })],
    ["another folder", (w: ReturnType<typeof window_>, id: string) => w.chats.set(id, { ...w.chats.get(id)!, folder: "/elsewhere" })],
    ["closing the chat", (w: ReturnType<typeof window_>, id: string) => w.chats.set(id, { ...w.chats.get(id)!, archived: true })],
    ["archiving the workspace", (w: ReturnType<typeof window_>) => w.closed.add(PLACES[place].folder)],
    ["Cancel", (w: ReturnType<typeof window_>, id: string) => w.resumes.cancel(id)],
  ])("is given up by %s", async (_name, change) => {
    const w = window_(), id = w.stop(place);
    w.resumes.wait(id);
    change(w, id);
    await w.until(START + HOUR);
    expect(waits()).toEqual([]);
    await w.until(RESET + HOUR);
    expect(w.sent).toEqual([]);
  });

  it("keeps the wait over a restart, sends within a day of the reset, and gives up after it", async () => {
    const before = window_(), id = before.stop(place);
    before.resumes.wait(id);
    vi.resetModules(); module = await import("../limit-resume");
    now = RESET + 23 * HOUR;
    const soon = window_(); soon.stop(place, "turn", RESET, START);
    expect(soon.sent).toEqual([]);
    await soon.until(now + MINUTE);
    expect(soon.sent.map((sent) => sent.turnId)).toEqual(["turn"]);

    values.clear(); now = START; vi.resetModules(); module = await import("../limit-resume");
    const again = window_(); again.stop(place); again.resumes.wait(id);
    vi.resetModules(); module = await import("../limit-resume");
    now = RESET + 25 * HOUR;
    const late = window_(); late.stop(place, "turn", RESET, START);
    await late.until(now + HOUR);
    expect(late.sent).toEqual([]);
    expect(waits()).toEqual([]);
  });

  it("sends after the computer slept past the reset, once the network had a moment", async () => {
    const w = window_(), id = w.stop(place);
    w.resumes.wait(id);
    await w.until(START + MINUTE);
    now = RESET + 3 * HOUR;
    await w.resumes.tick();
    expect(w.sent).toEqual([]);
    await w.until(now + MINUTE);
    expect(w.sent).toHaveLength(1);
  });

  it("waits for a connection instead of using up its tries", async () => {
    const w = window_(), id = w.stop(place);
    w.resumes.wait(id); w.reachable = false;
    await w.until(RESET + 2 * HOUR);
    expect(w.prepare).not.toHaveBeenCalled();
    w.reachable = true;
    await w.until(now + MINUTE);
    expect(w.sent).toHaveLength(1);
  });

  it("never sends into a chat that runs or has messages waiting, or for a chat this window doesn't know", async () => {
    const w = window_(), id = w.stop(place);
    w.resumes.wait(id); w.busy.add(id);
    await w.until(RESET + HOUR);
    expect(w.sent).toEqual([]);
    expect(waits()).toEqual([id]);
    w.busy.clear();
    await w.until(now + 2 * MINUTE);
    expect(w.sent).toHaveLength(1);

    values.clear(); now = START;
    const other = window_(); other.stop(place); other.resumes.wait(id); other.chats.clear();
    await other.until(RESET + HOUR);
    expect(other.sent).toEqual([]);
  });

  it("stops after a few failed starts and leaves the plain Retry", async () => {
    const w = window_(), id = w.stop(place);
    w.prepare.mockRejectedValue(new Error("The agent isn't ready."));
    w.resumes.wait(id);
    await w.until(RESET + HOUR);
    expect(w.prepare).toHaveBeenCalledTimes(5);
    expect(w.sent).toEqual([]);
    expect(waits()).toEqual([]);
  });

  it("is not held up for good by a chat that never gets ready", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const w = window_(), id = w.stop(place);
      w.prepare.mockImplementationOnce(() => new Promise(() => {}));
      w.resumes.wait(id);
      now = RESET + MINUTE; void w.resumes.tick(); now += MINUTE; void w.resumes.tick();
      await vi.advanceTimersByTimeAsync(3 * MINUTE);
      await w.until(now + 3 * MINUTE);
      expect(w.sent).toHaveLength(1);
    } finally { vi.useRealTimers(); }
  });

  it("does not send what was cancelled, answered or already sent while it was getting ready", async () => {
    for (const during of ["cancelled", "handled", "newer"] as const) {
      values.clear(); now = START;
      const w = window_(), id = w.stop(place);
      w.prepare.mockImplementation(async () => {
        if (during === "cancelled") w.resumes.cancel(id);
        if (during === "newer") w.show(id, [...w.sessions[id]!.messages, prompt("new"), limit("new", RESET + HOUR)], "new");
        return during !== "handled";
      });
      w.resumes.wait(id);
      await w.until(RESET + HOUR);
      expect(w.sent, during).toEqual([]);
      expect(waits(), during).toEqual([]);
    }
  });

  it("sends nothing when the wait can't be ended in storage first", async () => {
    const w = window_(), id = w.stop(place);
    w.resumes.wait(id);
    vi.stubGlobal("localStorage", { getItem: (key: string) => values.get(key) ?? null, setItem: () => { throw new Error("full"); }, removeItem: () => {} });
    await w.until(RESET + 10 * MINUTE);
    expect(w.sent).toEqual([]);
  });
});

describe("a resumed message that stops at a limit again", () => {
  it("asks again after a click, and waits for a clearly later reset with the setting on", async () => {
    const byHand = window_(), id = byHand.stop("Local");
    byHand.resumes.wait(id);
    await byHand.until(RESET + MINUTE);
    byHand.stop("Local", "second", RESET + 5 * HOUR);
    await byHand.until(RESET + 6 * HOUR);
    expect(byHand.sent).toHaveLength(1);

    values.clear(); now = START;
    const w = window_({ on: true }); w.stop("Local", "one");
    await w.until(RESET + MINUTE);
    expect(w.sent).toHaveLength(1);
    // A provider that names a reset only minutes away must not make a loop.
    for (let turn = 0; turn < 20; turn++) { w.stop("Local", `loop-${turn}`, now + MINUTE); await w.until(now + 2 * MINUTE); if (now > RESET + 14 * MINUTE) break; }
    expect(w.sent).toHaveLength(1);
    w.stop("Local", "later", RESET + 5 * HOUR);
    await w.until(RESET + 6 * HOUR);
    expect(w.sent.map((sent) => sent.turnId)).toEqual(["one", "later"]);
  });

  it("counts on from the last resumed id, so every device picks the same one", () => {
    expect(module.resumedMessageId("turn")).toBe("resume-1-turn");
    expect(module.resumedMessageId("resume-1-turn")).toBe("resume-2-turn");
    expect(module.resumedMessageId("resume-9-turn")).toBe("resume-10-turn");
  });
});

describe("after an update from a version that took a joined note for the last message", () => {
  /** The app starts again with what the earlier version had saved. */
  const updated = async (earlier: object, options: { on?: boolean } = {}) => {
    const { chats } = (() => { const w = window_(); w.stop("Local"); return w; })();
    values.set("zeros-limit-resumes-v1", JSON.stringify(earlier));
    vi.resetModules();
    module = await import("../limit-resume");
    const w = window_(options);
    w.chats = chats;
    w.show("chat", [prompt("turn"), answer, note("turn"), limit("turn", RESET)]);
    return w;
  };

  it("keeps the wait, and sends the person's own message", async () => {
    const w = await updated({ waits: { chat: { turnId: "note", resetsAt: RESET, by: "person", agentId: "claude", folder: "/repo" } } });
    expect(waits()).toEqual(["chat"]);
    await w.until(RESET + HOUR);
    expect(w.sent).toMatchObject([{ chatId: "chat", turnId: "turn" }]);
  });

  it("keeps the Cancel", async () => {
    const w = await updated({ onSince: START - HOUR, cancelled: ["note"] }, { on: true });
    await w.until(RESET + HOUR);
    expect([w.sent, waits()]).toEqual([[], []]);
  });
});

it("starts chats that were due together one after another", async () => {
  const w = window_(), ids = ["a", "b", "c"].map((id) => w.stop("Local", `turn-${id}`, RESET, START, id));
  for (const id of ids) expect(w.resumes.wait(id)).toBe(true);
  // A Local turn ends much later; the next chat doesn't wait for it.
  w.retry.mockImplementation((chatId, stop, as) => { w.sent.push({ chatId, turnId: stop.prompt.id, as: as.id, at: now }); return new Promise(() => {}); });
  await w.until(RESET + 5 * MINUTE);
  expect(w.sent.map((sent) => sent.chatId).sort()).toEqual(ids);
  const times = w.sent.map((sent) => sent.at);
  expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(10_000);
  expect(times[2]! - times[1]!).toBeGreaterThanOrEqual(10_000);
});

it("resumes on time after the clock jumped ahead and was put right", async () => {
  const w = window_(), id = w.stop("Local");
  w.resumes.wait(id);
  now = RESET + 8 * HOUR; await w.resumes.tick();
  now = START + MINUTE;
  await w.until(RESET + MINUTE);
  expect(w.sent).toHaveLength(1);
});

it("says in the log why a message did not go out", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {}), w = window_(), id = w.stop("Local"), failure = new Error("An attachment is gone.");
  w.retry.mockRejectedValue(failure);
  w.resumes.wait(id);
  await w.until(RESET + HOUR);
  expect(w.retry).toHaveBeenCalledOnce();
  expect(warn).toHaveBeenCalledExactlyOnceWith(expect.any(String), failure);
  warn.mockRestore();
});

it("sends one wait once with two windows open", async () => {
  const first = window_(), second = window_(), id = first.stop("Local");
  second.stop("Local");
  first.resumes.wait(id);
  now = RESET + MINUTE;
  await Promise.all([first.resumes.tick(), second.resumes.tick()]);
  now += MINUTE;
  await Promise.all([first.resumes.tick(), second.resumes.tick()]);
  now += MINUTE;
  await Promise.all([first.resumes.tick(), second.resumes.tick()]);
  expect(first.sent.length + second.sent.length).toBe(1);
});

describe("a cloud chat", () => {
  it("is resumed by the setting only on the device that sent the message", async () => {
    const w = window_({ on: true }), id = PLACES.Cloud.chatId;
    w.stop("Cloud", "from-the-phone");
    expect(waits()).toEqual([]);
    module.noteCloudMessageSent(id, "from-here", STOPPED);
    w.stop("Cloud", "from-here");
    expect(waits()).toEqual([id]);
  });

  it("is not resumed under another account, and waits only for a message the server calls failed", async () => {
    const w = window_(), id = w.stop("Cloud");
    w.show(id, w.sessions[id]!.messages);
    expect(w.resumes.wait(id)).toBe(false);
    w.stop("Cloud");
    expect(w.resumes.wait(id)).toBe(true);
    w.account = "somebody-else";
    await w.until(RESET + HOUR);
    expect(w.sent).toEqual([]);
    w.account = "person";
    await w.until(now + 2 * MINUTE);
    expect(w.sent).toHaveLength(1);
  });
});

describe("a person stopping the cloud workspace, on any device", () => {
  const id = PLACES.Cloud.chatId;
  /** A click, or the setting. */
  const waiting = (how: string) => {
    const w = window_({ on: how === "the setting" });
    module.noteCloudMessageSent(id, "turn", STOPPED);
    w.stop("Cloud");
    if (how === "a click") w.resumes.wait(id);
    expect(waits()).toEqual([id]);
    return w;
  };
  it.each(["a click", "the setting"])("ends a wait started by %s, also for the window opened after it", async (how) => {
    const w = waiting(how);
    await w.until(RESET - 1_000);
    w.lastStop = LATER; w.resumes.workspacesChanged();
    expect(waits()).toEqual([]);
    await w.until(RESET + HOUR);
    const later = window_({ on: w.on }); later.lastStop = LATER;
    later.stop("Cloud", "turn", RESET, START);
    await later.until(RESET + 2 * HOUR);
    expect([w.sent, later.sent, waits()]).toEqual([[], [], []]);
  });
  it.each(["a click", "the setting"])("ends one that is getting ready (%s)", async (how) => {
    const w = waiting(how);
    w.prepare.mockImplementationOnce(async () => { w.lastStop = LATER; return true; });
    await w.until(RESET + HOUR);
    expect(w.prepare).toHaveBeenCalledOnce();
    expect([w.sent, waits()]).toEqual([[], []]);
  });
  it("names the Stop it knew of with the message, and none for Local", async () => {
    const w = waiting("a click"); w.stop("Local"); w.resumes.wait(PLACES.Local.chatId);
    await w.until(RESET + 2 * MINUTE);
    expect(new Map(w.retry.mock.calls.map(([chatId, , message]) => [chatId, message]))).toEqual(new Map<string, unknown>([
      [id, { id: "resume-1-turn", lastStop: STOPPED }], [PLACES.Local.chatId, { id: "resume-1-turn" }]]));
  });
  it("leaves Local alone, and waits again for a message sent afterwards", async () => {
    const w = window_({ on: true });
    w.stop("Local");
    module.noteCloudMessageSent(id, "turn", STOPPED); w.stop("Cloud");
    w.lastStop = LATER; w.resumes.workspacesChanged();
    expect(waits()).toEqual([PLACES.Local.chatId]);
    module.noteCloudMessageSent(id, "new", LATER); w.stop("Cloud", "new");
    expect(waits()).toContain(id);
    await w.until(RESET + 2 * MINUTE);
    expect(w.sent.map((sent) => sent.turnId).sort()).toEqual(["new", "turn"]);
  });
  it("still lets the person ask for a resume afterwards", async () => {
    const w = waiting("a click");
    w.lastStop = LATER; w.resumes.workspacesChanged();
    expect(w.resumes.wait(id)).toBe(true);
    await w.until(RESET + 2 * MINUTE);
    expect(w.sent).toHaveLength(1);
  });
  it("never waits where the server doesn't say when that was, and holds a wait back until it says it again", async () => {
    const w = window_({ on: true });
    w.lastStop = undefined;
    module.noteCloudMessageSent(id, "turn", undefined); w.stop("Cloud");
    expect([waits(), w.resumes.wait(id)]).toEqual([[], false]);
    w.lastStop = null;
    expect(w.resumes.wait(id)).toBe(true);
    w.lastStop = undefined;
    await w.until(RESET + HOUR);
    expect([w.sent, waits()]).toEqual([[], [id]]);
    w.lastStop = null;
    await w.until(now + 2 * MINUTE);
    expect(w.sent).toHaveLength(1);
  });
});

describe("limitStop", () => {
  const session = (messages: AgentMessage[], patch: Partial<AgentSessionState> = {}) =>
    ({ ...blank, transcriptState: "resident", status: "ready", messages, ...patch }) as AgentSessionState;
  it("reads only the last message's own, final usage limit", () => {
    const stopped = [prompt("turn"), answer, limit("turn", RESET)];
    expect(module.limitStop(session(stopped))).toMatchObject({ prompt: { id: "turn" }, events: [answer, limit("turn", RESET)], resetsAt: RESET, at: START });
    // Written on after the notice, stopped by the person, still running, another failure, or not read yet.
    expect(module.limitStop(session([...stopped, answer]))).toBeNull();
    expect(module.limitStop(session(stopped, { lastStopReason: "cancelled" }))).toBeNull();
    expect(module.limitStop(session(stopped, { status: "streaming" }))).toBeNull();
    expect(module.limitStop(session([prompt("turn"), limit("turn", undefined)]))).toBeNull();
    expect(module.limitStop(session([...stopped, prompt("next")]))).toBeNull();
    expect(module.limitStop(session(stopped, { transcriptState: "loading" }))).toBeNull();
    expect(module.limitStop(session([prompt("turn"), { ...limit("turn", RESET), parentToolId: "sub" }]))).toBeNull();
    // The chat moved to another agent, whose limit this is not. Claude's own change of mode leaves a similar row.
    const row = (rawInput: object) => ({ id: "row", kind: "tool", toolCallId: "row", title: "Switched", toolKind: "harness_switch", status: "completed", rawInput, createdAt: START, updatedAt: START }) as AgentMessage;
    expect(module.limitStop(session([...stopped, row({ fromAgentId: "claude", toAgentId: "codex", harnessChanged: true })]))).toBeNull();
    expect(module.limitStop(session([...stopped, row({ provider: "claude", fromModeId: "auto", toModeId: "default" })]))).toMatchObject({ resetsAt: RESET });
    // A message that still waits in the queue is not the last one.
    expect(module.limitStop(session([...stopped, prompt("queued", { queued: true })]))).toMatchObject({ prompt: { id: "turn" } });
    // A note about a failed check that joined the turn doesn't take its place.
    const check = prompt("note", { localNote: { chatId: "chat", title: "Fix", agentId: "claude", link: "zeros://chat/chat", event: "check" } });
    expect(module.limitStop(session([prompt("turn"), answer, { ...check, steeredTurnId: "turn" }, limit("turn", RESET)]))).toMatchObject({ prompt: { id: "turn" } });
    expect(module.limitStop(session([...stopped, check, limit("note", RESET)]))).toMatchObject({ prompt: { id: "note" } });
    expect(module.limitStop(session([...stopped, check, note("note", "other"), limit("note", RESET)]))).toMatchObject({ prompt: check });
    // A note that joined the turn isn't the person's message. One that opened its own turn, or joined such a turn, is all there is.
    expect(module.limitStop(session([prompt("turn"), answer, note("turn"), limit("turn", RESET)]))).toMatchObject({ prompt: { id: "turn" }, events: [answer, limit("turn", RESET)] });
    expect(module.limitStop(session([...stopped, note(undefined, "own"), limit("own", RESET)]))).toMatchObject({ prompt: { id: "own" } });
    expect(module.limitStop(session([...stopped, note(undefined, "own"), note("own"), limit("own", RESET)]))).toMatchObject({ prompt: { id: "note" } });
    expect(module.limitStop(session([answer, note("turn"), limit("turn", RESET)], { leadingPrompt: prompt("turn") as never }))).toMatchObject({ prompt: { id: "turn" } });
    // The opening of a long turn can lie outside the loaded window.
    expect(module.limitStop(session([answer, limit("turn", RESET)], { leadingPrompt: prompt("turn") as never }))).toMatchObject({ prompt: { id: "turn" } });
  });
});
