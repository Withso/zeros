import { expect, it, vi } from "vitest";
import { RemoteRefusedError } from "../remote-unavailable";
import type { RemoteChatQueue } from "@zeros/protocol/remote-authority";
const ask = vi.hoisted(() => vi.fn());
vi.mock("../../notify-ask", () => ({ askForNotifications: ask }));
import { changedChoice, RemoteChatQueues, type RemoteChatChoice, type RemoteChoiceChange, type RemotePromptAction } from "../remote-chat-queues";

const HOST = "host-1", CHAT = "chat-1", DEVICE = "device-1";
const id = (n: number) => `55555555-5555-4555-8555-${String(n).padStart(12, "0")}`;
const person = (n: number, name: string | null) => ({ accountId: id(100 + n), controllerId: id(200 + n), operationId: id(n), name });
type OwnMessage = { operationId: string; text: string; state: "unsent" | "uncertain" | "waiting"; files?: { attachmentId: string; name: string; mimeType: string; size: number }[] };
const own = (n: number, state: "unsent" | "uncertain" | "waiting") => ({ operationId: id(n), text: `mine ${n}`, state }) as OwnMessage;

type There = { connected: boolean; prompts: ReturnType<typeof own>[]; waiting: RemoteChatQueue["waiting"]; paused: RemoteChatQueue["paused"]; turn: string | null; choice?: RemoteChatChoice; waitsForOthers?: true; files?: Record<string, NonNullable<OwnMessage["files"]>> };
const PLAN = { attachmentId: id(400), name: "plan.png", mimeType: "image/png", size: 3 };

function setup(change: Partial<There> = {}, hasQueue = true) {
  const at: There = { connected: true, prompts: [], waiting: [], paused: null, turn: null, ...change };
  const prompts = vi.fn(async (_chat: string, _action: RemotePromptAction): Promise<unknown> => ({ prompts: at.prompts, failed: [], deviceId: DEVICE }));
  const waiting = vi.fn(async (): Promise<RemoteChatQueue | null> => !hasQueue ? Promise.reject(new Error("not-available")) : ({ chatId: id(300), waiting: [...at.waiting], paused: at.paused, ...(at.choice && { choice: at.choice }), ...(at.waitsForOthers && { waitsForOthers: true }) }));
  const resume = vi.fn(async (): Promise<unknown> => { at.paused = null; return { resumed: true }; });
  const stop = vi.fn(async (_chat: string, _turn: string) => { at.paused = { reason: "stopped", by: { accountId: null, controllerId: DEVICE, name: null } }; });
  const choose = vi.fn(async (_chat: string, change: RemoteChoiceChange) => { at.choice = changedChoice(at.choice!, change); });
  const whole = vi.fn(async (_chat: string, _operationId: string): Promise<string | null> => null);
  const keepBack = vi.fn(async (_chat: string, _operationId: string, keep: boolean) => keep);
  const files = vi.fn(async (_chat: string, ids: readonly string[]) => new Map(ids.flatMap(asked => at.files?.[asked] ? [[asked, at.files[asked]]] : [])));
  const queues = new RemoteChatQueues({ hostOf: () => HOST, connected: () => at.connected, prompts, waiting, whole, files, keepBack, resume, turn: () => at.turn, stop, choose });
  const listener = vi.fn();
  const leave = queues.subscribe(CHAT, listener);
  const shown = () => queues.view(CHAT)?.messages.map(message => `${message.text} (${message.sender ? message.sender.name : "me"}, ${message.state})`);
  const settled = () => vi.waitFor(() => expect(queues.view(CHAT)).toBeDefined());
  return { at, prompts, waiting, whole, files, keepBack, resume, stop, choose, queues, listener, leave, shown, settled };
}

it("shows what waits there in its order, this device's own with its whole text, and what is still only here after it", async () => {
  const w = setup({
    waiting: [{ sender: person(1, "Priya"), text: "first", cut: false }, { sender: person(2, null), text: "mine", cut: true }],
    prompts: [own(2, "waiting"), own(3, "unsent")], paused: { reason: "stopped", by: { accountId: null, controllerId: id(9), name: null } },
  });
  await vi.waitFor(() => expect(w.shown()).toEqual(["first (Priya, waiting)", "mine 2 (me, waiting)", "mine 3 (me, unsent)"]));
  expect(w.queues.view(CHAT)!.messages[1]!.cut).toBe(false);
  expect(w.queues.view(CHAT)!.paused).toMatchObject({ reason: "stopped" });
});

it("lets macOS ask about notifications when somebody sends a message, and for nothing else", async () => {
  const w = setup();
  await w.settled();
  await w.queues.act(CHAT, { do: "retry", operationId: id(1) });
  expect(ask).not.toHaveBeenCalled();
  await w.queues.act(CHAT, { do: "save", operationId: id(2), text: "hello" });
  expect(ask).toHaveBeenCalledOnce();
});

it("knows this device's own message also where it no longer keeps it", async () => {
  const w = setup({ waiting: [{ sender: { ...person(1, "Priya"), controllerId: DEVICE }, text: "mine", cut: false }, { sender: person(1, "Priya"), text: "from my other Mac", cut: false }] });
  await vi.waitFor(() => expect(w.shown()).toEqual(["mine (me, waiting)", "from my other Mac (Priya, waiting)"]));
});

it("shows other words for a waiting message in its place, also while the list still names the one before", async () => {
  const at = (n: number, text: string) => ({ sender: { ...person(n, null), controllerId: DEVICE }, text, cut: false });
  const w = setup({ waiting: [at(1, "mine 1"), at(2, "mine 2")], prompts: [own(1, "waiting"), own(2, "waiting")] });
  await vi.waitFor(() => expect(w.shown()).toEqual(["mine 1 (me, waiting)", "mine 2 (me, waiting)"]));
  w.at.prompts = [{ ...own(3, "waiting"), replaces: id(1) } as never, own(2, "waiting")];
  await w.queues.act(CHAT, { do: "change", operationId: id(1), text: "mine 3" });
  // Neither the old one nor a word that it started.
  expect(w.shown()).toEqual(["mine 3 (me, waiting)", "mine 2 (me, waiting)"]);
  w.at.waiting = [at(3, "mine 3"), at(2, "mine 2")];
  w.queues.event(CHAT, { kind: "queue" });
  await w.queues["chats"].get(CHAT)!.reading;
  expect(w.shown()).toEqual(["mine 3 (me, waiting)", "mine 2 (me, waiting)"]);
  // The turn took it: it left, and nothing of it is about to start.
  w.at.waiting = [at(3, "mine 3")]; w.at.prompts = [{ ...own(3, "waiting"), replaces: id(1) } as never];
  await w.queues.act(CHAT, { do: "steer", operationId: id(2), turnId: "t" });
  w.queues.event(CHAT, { kind: "queue" });
  await w.queues["chats"].get(CHAT)!.reading;
  expect(w.shown()).toEqual(["mine 3 (me, waiting)"]);
});

it("has the computer keep a message back before anybody changes it, and says whether it's gone or an agent wrote it", async () => {
  const w = setup({ waiting: [{ sender: person(1, "Priya"), text: "from my other Mac", cut: true }], prompts: [own(2, "waiting")] });
  await vi.waitFor(() => expect(w.shown()).toHaveLength(2));
  const [there, here] = w.queues.view(CHAT)!.messages;
  w.whole.mockResolvedValueOnce("from my other Mac, all of it");
  expect(await w.queues.beginChange(CHAT, there!)).toEqual({ text: "from my other Mac, all of it", files: [] });
  expect([await w.queues.beginChange(CHAT, here!), w.whole.mock.calls.length, w.keepBack.mock.calls]).toEqual([{ text: "mine 2", files: [] }, 1, [[CHAT, id(1), true], [CHAT, id(2), true]]]);
  // A file alone has no words.
  w.whole.mockResolvedValueOnce("");
  w.files.mockResolvedValueOnce(new Map([[id(1), [PLAN]]]));
  expect(await w.queues.beginChange(CHAT, there!)).toEqual({ text: "", files: [PLAN] });
  w.keepBack.mockRejectedValueOnce(new RemoteRefusedError("turn-not-owned"));
  expect(await w.queues.beginChange(CHAT, there!)).toBeNull();
  // It started meanwhile, and this list hears of that.
  const read = w.waiting.mock.calls.length;
  w.keepBack.mockResolvedValueOnce(false);
  await expect(w.queues.beginChange(CHAT, there!)).rejects.toMatchObject({ reason: "superseded" });
  expect(w.waiting.mock.calls.length).toBeGreaterThan(read);
  // Kept back, and then its words didn't come: nobody waits for ten minutes.
  w.keepBack.mockClear();
  w.whole.mockRejectedValueOnce(new Error("lost"));
  await expect(w.queues.beginChange(CHAT, there!)).rejects.toThrow("lost");
  expect(w.keepBack.mock.calls).toEqual([[CHAT, id(1), true], [CHAT, id(1), false]]);
  // Nor its files, which a change without them would take away.
  w.keepBack.mockClear();
  w.whole.mockResolvedValueOnce("from my other Mac, all of it");
  w.files.mockRejectedValueOnce(new Error("no files"));
  await expect(w.queues.beginChange(CHAT, there!)).rejects.toThrow("no files");
  expect(w.keepBack.mock.calls).toEqual([[CHAT, id(1), true], [CHAT, id(1), false]]);
});

it("reads the list again when a change or a removal came too late", async () => {
  const w = setup({ waiting: [{ sender: person(1, "Priya"), text: "next", cut: false }] });
  await vi.waitFor(() => expect(w.shown()).toHaveLength(1));
  w.at.waiting = [];
  w.prompts.mockRejectedValueOnce(new RemoteRefusedError("superseded"));
  await expect(w.queues.act(CHAT, { do: "change", operationId: id(1), text: "other" })).rejects.toMatchObject({ reason: "superseded" });
  expect(w.shown()).toEqual([]);
});

it("shows with which files a message of somebody else waits, and still shows it when nobody answers for them", async () => {
  const plan = PLAN, notes = { ...plan, attachmentId: id(401), name: "notes.md" };
  const w = setup({
    waiting: [{ sender: person(1, "Priya"), text: "look", cut: false }, { sender: person(2, "Tom"), text: "go on", cut: false }, { sender: { ...person(3, null), controllerId: DEVICE }, text: "mine 3", cut: false }],
    prompts: [{ ...own(3, "waiting"), files: [notes] }], files: { [id(1)]: [plan], [id(3)]: [plan] },
  });
  await vi.waitFor(() => expect(w.queues.view(CHAT)?.messages.map(message => message.files)).toEqual([[plan], undefined, [notes]]));
  expect(w.files).toHaveBeenCalledWith(CHAT, [id(1), id(2), id(3)]);
  w.files.mockRejectedValue(new Error("no answer"));
  w.queues.event(CHAT, { kind: "queue" });
  await vi.waitFor(() => expect(w.queues.view(CHAT)?.messages.map(message => message.files)).toEqual([undefined, undefined, [notes]]));
  expect(w.shown()).toHaveLength(3);
});

it("reads the host again on each event, and at most once more for a burst of them", async () => {
  const w = setup();
  await w.settled();
  await vi.waitFor(() => expect(w.waiting).toHaveBeenCalledOnce());
  w.at.waiting = [{ sender: person(1, "Priya"), text: "next", cut: false }];
  for (let n = 0; n < 20; n += 1) w.queues.event(CHAT, { kind: "message", state: "queued", turnId: null });
  w.queues.event(CHAT, { kind: "text", turnId: "t" });
  w.queues.event("another chat", { kind: "message", state: "queued" });
  await vi.waitFor(() => expect(w.shown()).toEqual(["next (Priya, waiting)"]));
  expect(w.waiting.mock.calls.length).toBeLessThanOrEqual(3);
  expect(w.queues.view(CHAT)!.turnId).toBe("t");
  const view = w.queues.view(CHAT), told = w.listener.mock.calls.length;
  w.queues.event(CHAT, { kind: "queue" });
  await w.queues["chats"].get(CHAT)!.reading;
  expect(w.queues.view(CHAT)).toBe(view);
  expect(w.listener).toHaveBeenCalledTimes(told);
});

it("knows that what waits there waits for other agents, until it runs", async () => {
  const w = setup({ waiting: [{ sender: person(1, "Priya"), text: "next", cut: false }] });
  await vi.waitFor(() => expect(w.shown()).toHaveLength(1));
  expect(w.queues.view(CHAT)).not.toHaveProperty("waitsForOthers");
  w.at.waitsForOthers = true;
  w.queues.event(CHAT, { kind: "queue" });
  await vi.waitFor(() => expect(w.queues.view(CHAT)?.waitsForOthers).toBe(true));
  // Before the next read is here.
  w.queues.event(CHAT, { kind: "text", turnId: "t" });
  expect(w.queues.view(CHAT)).not.toHaveProperty("waitsForOthers");
});

it("goes on after a pause, and says so once the host does", async () => {
  const w = setup({ paused: { reason: "away" } });
  await vi.waitFor(() => expect(w.queues.view(CHAT)?.paused).toEqual({ reason: "away" }));
  expect(await w.queues.resume(CHAT)).toBe(true);
  await vi.waitFor(() => expect(w.queues.view(CHAT)?.paused).toBeNull());
  w.resume.mockResolvedValueOnce({ resumed: "yes" });
  await expect(w.queues.resume(CHAT)).rejects.toMatchObject({ code: "REMOTE_REFUSED" });
});

it("keeps this device's own while the computer can't be reached, and nothing it can't know", async () => {
  const w = setup({ waiting: [{ sender: person(1, "Priya"), text: "hers", cut: false }], prompts: [own(2, "waiting")] });
  await vi.waitFor(() => expect(w.shown()).toHaveLength(2));
  w.at.connected = false;
  w.queues.changed(HOST);
  expect(w.shown()).toEqual(["mine 2 (me, waiting)"]);
  await w.queues.act(CHAT, { do: "save", operationId: id(5), text: "later" });
  expect(w.prompts).toHaveBeenLastCalledWith(CHAT, { do: "save", operationId: id(5), text: "later" });
  w.queues.device(CHAT, { prompts: [own(2, "waiting"), own(5, "unsent")], failed: [{ operationId: id(6), text: "back" }], problem: "queue-full", deviceId: DEVICE });
  expect(w.queues.view(CHAT)).toMatchObject({ failed: [{ text: "back" }], problem: "queue-full" });
  w.at.connected = true;
  w.queues.changed(HOST);
  await vi.waitFor(() => expect(w.shown()).toEqual(["hers (Priya, waiting)", "mine 2 (me, waiting)", "mine 5 (me, unsent)"]));
});

it("knows the files of this device's own messages, wherever they are, and of one that came back", async () => {
  const files = [{ attachmentId: id(9), name: "plan.png", mimeType: "image/png", size: 12 }];
  const w = setup({
    waiting: [{ sender: person(1, "Priya"), text: "first", cut: false }, { sender: person(2, null), text: "mine 2", cut: false }],
    prompts: [{ ...own(2, "waiting"), files }, { ...own(5, "unsent"), text: "", files }],
  });
  await vi.waitFor(() => expect(w.queues.view(CHAT)?.messages.map(({ text, files }) => [text, files?.length])).toEqual([["first", undefined], ["mine 2", 1], ["", 1]]));
  w.queues.device(CHAT, { prompts: [], failed: [{ operationId: id(6), text: "", files }], deviceId: DEVICE });
  expect(w.queues.view(CHAT)?.failed).toEqual([{ operationId: id(6), text: "", files }]);
});

it("shows only this device's own on a computer that keeps no queue, and nothing after everyone left", async () => {
  const w = setup({ prompts: [own(1, "unsent")] }, false);
  await vi.waitFor(() => expect(w.shown()).toEqual(["mine 1 (me, unsent)"]));
  w.leave();
  expect(w.queues.view(CHAT)).toBeUndefined();
  w.queues.event(CHAT, { kind: "message", state: "queued", turnId: null });
  expect(() => w.queues.device(CHAT, { prompts: "no" })).toThrow();
});

it("knows the running turn from its first event to its last, and stops that one", async () => {
  const w = setup({ turn: "turn-0", waiting: [{ sender: person(1, "Priya"), text: "hers", cut: false }] });
  await w.settled();
  expect(w.queues.view(CHAT)!.turnId).toBe("turn-0");
  w.queues.event(CHAT, { kind: "message", state: "running", turnId: "turn-1" });
  w.queues.event(CHAT, { kind: "done", turnId: "turn-0" });
  expect(w.queues.view(CHAT)!.turnId).toBe("turn-1");
  await w.queues.stop(CHAT);
  expect(w.stop).toHaveBeenCalledExactlyOnceWith(CHAT, "turn-1", []);
  expect(w.queues.view(CHAT)!.turnId).toBeNull();
  await vi.waitFor(() => expect(w.queues.view(CHAT)).toMatchObject({ paused: { reason: "stopped" }, pausedHere: true }));
  await w.queues.stop(CHAT);
  expect(w.stop).toHaveBeenCalledOnce();

  w.queues.event(CHAT, { kind: "message", state: "running", turnId: "turn-2" });
  w.stop.mockRejectedValueOnce(new Error("no answer"));
  await expect(w.queues.stop(CHAT)).rejects.toThrow("no answer");
  expect(w.queues.view(CHAT)!.turnId).toBe("turn-2");
  // As the stream has it: kept while the app connects again, gone once the computer is left.
  for (const turn of ["turn-2", null]) {
    Object.assign(w.at, { connected: false, turn });
    w.queues.changed(HOST);
    expect(w.queues.view(CHAT)!.turnId).toBe(turn);
  }
});

it("names with Stop what this device had sent that may still be on its way", async () => {
  const w = setup({ turn: "turn-1", prompts: [own(1, "waiting"), own(2, "unsent"), own(3, "uncertain"), { ...own(4, "unsent"), held: "pairing-changed" } as never] });
  await w.settled();
  let saved!: () => void;
  w.prompts.mockImplementationOnce(() => new Promise(resolve => { saved = () => resolve({ prompts: [own(5, "waiting")], failed: [], deviceId: DEVICE }); }));
  const saving = w.queues.act(CHAT, { do: "save", operationId: id(5), text: "sent a moment ago" });
  await w.queues.stop(CHAT);
  expect(w.stop).toHaveBeenLastCalledWith(CHAT, "turn-1", [id(5), id(2)]);
  saved();
  await saving;
  w.queues.event(CHAT, { kind: "message", state: "running", turnId: "turn-2" });
  await w.queues.stop(CHAT);
  expect(w.stop).toHaveBeenLastCalledWith(CHAT, "turn-2", []);
});

const DEFAULTS: RemoteChatChoice = { modeId: null, modelId: null };

it("shows a chosen mode at once, sends only the last of several, and keeps what the host then says", async () => {
  const w = setup({ choice: DEFAULTS });
  await vi.waitFor(() => expect(w.queues.view(CHAT)?.choice).toEqual(DEFAULTS));
  let answer!: () => void;
  w.choose.mockImplementationOnce(() => new Promise<void>(resolve => { answer = resolve; }));
  const first = w.queues.choose(CHAT, { modeId: "plan" });
  expect(w.queues.view(CHAT)!.choice).toEqual({ modeId: "plan", modelId: null });
  void w.queues.choose(CHAT, { modeId: "default" });
  void w.queues.choose(CHAT, { modeId: "plan" });
  void w.queues.choose(CHAT, { modeId: "default" });
  void w.queues.choose(CHAT, { modelId: "opus" });
  // Another device's message makes the host be read while the choice is on its way.
  w.queues.event(CHAT, { kind: "message", state: "queued" });
  await w.queues["chats"].get(CHAT)!.reading;
  expect(w.queues.view(CHAT)!.choice).toEqual({ modeId: "default", modelId: "opus" });
  answer();
  await first;
  expect(w.choose.mock.calls).toEqual([[CHAT, { modeId: "plan" }], [CHAT, { modeId: "default" }], [CHAT, { modelId: "opus" }]]);
  await vi.waitFor(() => expect(w.queues["chats"].get(CHAT)!.reading).toBeUndefined());
  expect(w.queues.view(CHAT)!.choice).toEqual({ modeId: "default", modelId: "opus" });
  w.at.choice = { modeId: "plan", modelId: null };
  w.queues.event(CHAT, { kind: "queue" });
  await vi.waitFor(() => expect(w.queues.view(CHAT)!.choice).toEqual({ modeId: "plan", modelId: null }));
});

it("keeps a model with its effort and speed, whatever else is chosen meanwhile", async () => {
  const w = setup({ choice: { modeId: null, modelId: "opus", effort: "max", speed: "fast" } });
  await vi.waitFor(() => expect(w.queues.view(CHAT)?.choice).toBeDefined());
  let answer!: () => void;
  w.choose.mockImplementationOnce(() => new Promise<void>(resolve => { answer = resolve; }));
  const first = w.queues.choose(CHAT, { modeId: "plan" });
  void w.queues.choose(CHAT, { modelId: "opus", effort: "low", speed: "fast" });
  void w.queues.choose(CHAT, { modelId: "opus", effort: null, speed: "off" });
  expect(w.queues.view(CHAT)!.choice).toEqual({ modeId: "plan", modelId: "opus" });
  answer();
  await first;
  // What was turned off is said too: its computer fills in the chat's own for what isn't.
  expect(w.choose.mock.calls).toEqual([[CHAT, { modeId: "plan" }], [CHAT, { modelId: "opus", effort: null, speed: "off" }]]);
  await w.queues.choose(CHAT, { modelId: "opus", effort: "high", speed: "ultrafast" });
  await w.queues.choose(CHAT, { modeId: null });
  expect(w.queues.view(CHAT)!.choice).toEqual({ modeId: null, modelId: "opus", effort: "high", speed: "ultrafast" });
  // Another model starts without them.
  await w.queues.choose(CHAT, { modelId: null });
  expect(w.queues.view(CHAT)!.choice).toEqual({ modeId: null, modelId: null });
});

it("goes back to what the host has when it refuses a choice, or its answer is lost", async () => {
  const w = setup({ choice: DEFAULTS });
  await vi.waitFor(() => expect(w.queues.view(CHAT)?.choice).toEqual(DEFAULTS));
  w.choose.mockRejectedValueOnce(new Error("refused"));
  await expect(w.queues.choose(CHAT, { modelId: "gone" })).rejects.toThrow("refused");
  expect(w.queues.view(CHAT)!.choice).toEqual(DEFAULTS);
  w.choose.mockImplementationOnce(async (_chat, change) => { w.at.choice = changedChoice(DEFAULTS, change); throw new Error("no answer"); });
  await expect(w.queues.choose(CHAT, { modeId: "plan" })).rejects.toThrow("no answer");
  await vi.waitFor(() => expect(w.queues.view(CHAT)!.choice).toEqual({ modeId: "plan", modelId: null }));
});

it("keeps the last known choice without a connection, and offers none where the host names none", async () => {
  const w = setup({ choice: { modeId: "plan", modelId: null } });
  await vi.waitFor(() => expect(w.queues.view(CHAT)?.choice).toBeDefined());
  w.at.connected = false;
  w.queues.changed(HOST);
  expect(w.queues.view(CHAT)!.choice).toEqual({ modeId: "plan", modelId: null });
  await expect(w.queues.choose(CHAT, { modeId: "default" })).resolves.toBeUndefined();
  expect(w.choose).not.toHaveBeenCalled();
  w.at.connected = true;
  w.at.choice = undefined;
  w.queues.changed(HOST);
  await vi.waitFor(() => expect(w.queues.view(CHAT)!.choice).toBeUndefined());
});

it("keeps a message that starts until its row can be in the chat, whoever wrote it, and lets go of one whose row never comes", async () => {
  const w = setup({ waiting: [{ sender: person(1, "Priya"), text: "first", cut: false }], prompts: [own(2, "waiting"), own(3, "unsent"), own(4, "unsent")] });
  await vi.waitFor(() => expect(w.shown()).toHaveLength(4));
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  try {
    const starts = (n: number, state = "running") => w.queues.event(CHAT, { kind: "message", state, turnId: "t" + n, sender: person(n, null) });
    // The host's list no longer has it.
    w.at.waiting = [];
    starts(1);
    await w.queues["chats"].get(CHAT)!.reading;
    expect(w.shown()).toEqual(["first (Priya, starting)", "mine 2 (me, waiting)", "mine 3 (me, unsent)", "mine 4 (me, unsent)"]);
    // The answer to this device's own send comes before the event.
    w.at.prompts = [own(3, "unsent"), own(4, "unsent")];
    w.queues.device(CHAT, { prompts: w.at.prompts, failed: [], deviceId: DEVICE });
    const both = ["first (Priya, starting)", "mine 2 (me, starting)", "mine 3 (me, unsent)", "mine 4 (me, unsent)"];
    expect(w.shown()).toEqual(both);
    starts(2);
    expect(w.shown()).toEqual(both);
    // Dropped there after all.
    starts(2, "dropped");
    expect(w.shown()).toEqual(["first (Priya, starting)", "mine 3 (me, unsent)", "mine 4 (me, unsent)"]);
    // Taken back here, and one that came back.
    w.at.prompts = [own(4, "unsent")];
    await w.queues.act(CHAT, { do: "cancel", operationId: id(3) });
    expect(w.shown()).toEqual(["first (Priya, starting)", "mine 4 (me, unsent)"]);
    w.queues.device(CHAT, { prompts: [], failed: [{ operationId: id(4), text: "mine 4" }], deviceId: DEVICE });
    expect(w.shown()).toEqual(["first (Priya, starting)"]);
    vi.advanceTimersByTime(10_000);
    expect(w.shown()).toEqual([]);
    // One nobody saw waiting is not drawn here first.
    starts(7);
    expect(w.shown()).toEqual([]);
  } finally { vi.useRealTimers(); }
});

it("shows the choice from before the app's start, keeps it when an answer is lost, and saves what the host says", async () => {
  const at = { connected: false, waiting: vi.fn(async (): Promise<RemoteChatQueue | null> => { throw new Error("no answer"); }) }, plan = { modeId: "plan", modelId: null }, keepChoice = vi.fn();
  const queues = new RemoteChatQueues({ hostOf: () => HOST, connected: () => at.connected, prompts: async () => ({ prompts: [], failed: [], deviceId: DEVICE }), waiting: at.waiting, whole: async () => null, files: async () => new Map(), keepBack: async () => false,
    resume: async () => {}, turn: () => null, stop: async () => {}, choose: async () => {}, lastChoice: () => plan, keepChoice });
  expect(queues.choice(CHAT)).toEqual(plan);
  queues.subscribe(CHAT, () => {});
  expect(queues.choice(CHAT)).toEqual(plan);
  await vi.waitFor(() => expect(queues.view(CHAT)?.choice).toEqual(plan));
  at.connected = true;
  queues.changed(HOST);
  await vi.waitFor(() => expect(at.waiting).toHaveBeenCalled());
  await queues["chats"].get(CHAT)!.reading;
  expect(queues.view(CHAT)!.choice).toEqual(plan);
  expect(keepChoice).not.toHaveBeenCalled();
  at.waiting.mockResolvedValueOnce({ chatId: id(300), waiting: [], paused: null, choice: DEFAULTS });
  queues.changed(HOST);
  await vi.waitFor(() => expect(queues.view(CHAT)!.choice).toEqual(DEFAULTS));
  expect(keepChoice).toHaveBeenCalledExactlyOnceWith(CHAT, DEFAULTS);
});

it("lets go of a message at once when the running turn took it, whoever sent it and however late", async () => {
  const mine = { sender: { ...person(2, null), controllerId: DEVICE }, text: "mine 2", cut: false }, hers = { sender: person(1, "Priya"), text: "first", cut: false };
  const w = setup({ turn: "t", waiting: [mine, hers], prompts: [own(2, "waiting")] });
  await vi.waitFor(() => expect(w.shown()).toEqual(["mine 2 (me, waiting)", "first (Priya, waiting)"]));
  w.at.prompts = [{ ...own(2, "waiting"), joins: "t" } as never];
  await w.queues.act(CHAT, { do: "steer", operationId: id(2), turnId: "t" });
  expect(w.queues.view(CHAT)!.messages[0]).toMatchObject({ operationId: id(2), joins: true });
  // Its command ended. In the chat it stands under another number, so nothing there would take this row away.
  w.at.waiting = [];
  for (const { sender } of [mine, hers]) w.queues.event(CHAT, { kind: "message", state: "running", turnId: "t", sender } as never);
  w.at.prompts = [];
  await w.queues.act(CHAT, { do: "list" });
  await w.queues["chats"].get(CHAT)!.reading;
  expect(w.shown()).toEqual([]);
});

it("also when the app was closed meanwhile, and still keeps the row of one that begins a turn until it's in the chat", async () => {
  const mine = (n: number) => ({ sender: { ...person(n, null), controllerId: DEVICE }, text: `mine ${n}`, cut: false });
  const w = setup({ turn: "t", waiting: [mine(1), mine(2)], prompts: [own(1, "waiting"), own(2, "waiting")] });
  await vi.waitFor(() => expect(w.shown()).toHaveLength(2));
  const runs = async (n: number, turnId: string) => {
    w.at.waiting = w.at.waiting.filter(({ sender }) => sender.operationId !== id(n));
    w.queues.event(CHAT, { kind: "message", state: "running", turnId, sender: mine(n).sender } as never);
    w.at.prompts = w.at.prompts.filter(({ operationId }) => operationId !== id(n));
    await w.queues.act(CHAT, { do: "list" });
    await w.queues["chats"].get(CHAT)!.reading;
  };
  await runs(1, "t");
  expect(w.shown()).toEqual(["mine 2 (me, waiting)"]);
  w.queues.event(CHAT, { kind: "done", turnId: "t" } as never);
  await runs(2, "u");
  expect(w.shown()).toEqual(["mine 2 (me, starting)"]);
});

it("allows Continue only with an idle, known queue and updates it when another device sends", async () => {
  const w = setup();
  const available = () => w.queues.canContinue(CHAT);
  expect(available()).toBe(false);
  await vi.waitFor(() => expect(available()).toBe(true));
  w.at.waiting = [{ sender: person(1, "Priya"), text: "go on", cut: false }];
  w.queues.event(CHAT, { kind: "message", state: "queued", sender: person(1, "Priya") });
  expect(available()).toBe(false);
  await vi.waitFor(() => expect(w.shown()).toHaveLength(1));
  expect(available()).toBe(false);
  w.at.waiting = [];
  w.queues.event(CHAT, { kind: "message", state: "running", turnId: id(2), sender: person(1, "Priya") });
  await vi.waitFor(() => expect(w.shown()).toEqual(["go on (Priya, starting)"]));
  expect(available()).toBe(false);
  w.queues.event(CHAT, { kind: "done", turnId: id(2) });
  expect(available()).toBe(false);
  w.queues.event(CHAT, { kind: "message", state: "dropped", sender: person(1, "Priya") });
  await vi.waitFor(() => expect(available()).toBe(true));
  w.at.connected = false;
  w.queues.changed(HOST);
  expect(available()).toBe(true);
  w.queues.device(CHAT, { prompts: [own(2, "unsent")], failed: [], deviceId: DEVICE });
  expect(available()).toBe(false);
  w.leave();
  expect(available()).toBe(false);
});
