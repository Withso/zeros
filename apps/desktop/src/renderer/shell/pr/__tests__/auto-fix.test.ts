import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AutoFixState } from "../../../../../shared/auto-fix";
import { askAutoFix, chatForAutoFix, getAutoFix, resetAutoFixForTesting, setAutoFix, startAutoFix } from "../auto-fix";

const toast = vi.hoisted(() => Object.assign(vi.fn(), { error: vi.fn() }));
vi.mock("../../../shared/ui/primitives/elements", () => ({ toast }));

function fakeBridge(kind = "local") {
  const handlers = new Set<(message: unknown) => void>(), statuses = new Set<(status: string) => void>();
  return {
    executionIdentity: { kind }, status: "connected",
    on: (_type: string, handler: (message: unknown) => void) => { handlers.add(handler); return () => handlers.delete(handler); },
    onStatusChange: (handler: (status: string) => void) => { statuses.add(handler); return () => statuses.delete(handler); },
    changed: (kind: string) => { for (const handler of handlers) handler({ type: "DB_CHANGED", kinds: [kind] }); },
    reconnect: () => { for (const handler of statuses) handler("connected"); },
  };
}
const row = (paused = false, extra: Partial<AutoFixState> = {}): AutoFixState => ({ workspaceId: "ws", prNumber: 42, chatId: "chat", paused, ...extra });
const press = (on: boolean, chatId: string | null = "chat") => setAutoFix({ workspaceId: "ws", prNumber: 42, chatId, on });
/** The engine, with its answers held back until the test lets them go. */
function engine(rows: AutoFixState[] = []) {
  const held: { answer: () => void; fail: (error: unknown) => void }[] = [];
  const calls = {
    list: vi.fn(async () => rows),
    set: vi.fn((change: { workspaceId: string; prNumber: number; chatId: string | null; on: boolean }) => new Promise<AutoFixState[]>((resolve, reject) => {
      held.push({
        answer: () => { rows = change.on ? [row(false, { chatId: change.chatId! })] : []; resolve(rows); },
        fail: reject,
      });
    })),
    again: vi.fn(async (_chatId: string) => {}),
  };
  return { calls, held, become: (next: AutoFixState[]) => { rows = next; } };
}
const flush = async () => { for (let turn = 0; turn < 20; turn++) await Promise.resolve(); };
let stop: (() => void) | undefined;
const start = async (to: ReturnType<typeof engine>, bridge = fakeBridge()) => { stop = startAutoFix(bridge as never, to.calls); await flush(); return bridge; };

beforeEach(() => { resetAutoFixForTesting(); toast.mockReset(); toast.error.mockReset(); });
afterEach(() => { stop?.(); stop = undefined; });

describe("what the switch shows", () => {
  it("is nothing until the engine has said what is on", async () => {
    expect(getAutoFix("ws", 42)).toBeNull();
    await start(engine());
    expect(getAutoFix("ws", 42)).toBe("off");
  });

  it("is nothing with an engine from before Auto-fix, and for a workspace of another computer or the cloud", async () => {
    const old = engine();
    old.calls.list.mockRejectedValue(new Error("Unknown workspace op"));
    await start(old);
    expect(getAutoFix("ws", 42)).toBeNull();
    stop!();
    await start(engine([row()]));
    expect(getAutoFix("ws", 42)).toBe("on");
    expect(getAutoFix("cloud://org/ws", 42)).toBeNull();
    expect(getAutoFix("remote://3f1c2a7e-0000-4000-8000-000000000001/3f1c2a7e-0000-4000-8000-000000000002", 42)).toBeNull();
    expect(getAutoFix("ws", null)).toBeNull();
  });

  it("asks only this Mac's own engine", async () => {
    const to = engine([row()]);
    await start(to, fakeBridge("cloud"));
    expect(to.calls.list).not.toHaveBeenCalled();
  });

  it("follows the engine: off after a last failed try, on again, ended by another window", async () => {
    const to = engine([row()]), bridge = await start(to);
    for (const [rows, shown] of [[[row(true)], "off"], [[row()], "on"], [[], "off"]] as const) {
      to.become([...rows]);
      bridge.changed("autoFix");
      await flush();
      expect(getAutoFix("ws", 42)).toBe(shown);
    }
  });

  it("never says a pause itself: not when it hears of it, in a second window, after a restart or on a new connection", async () => {
    const to = engine([row()]), bridge = await start(to);
    to.become([row(true)]);
    bridge.changed("autoFix");
    await flush();
    bridge.reconnect();
    await flush();
    stop!();
    resetAutoFixForTesting();
    await start(engine([row(true)]));
    expect(getAutoFix("ws", 42)).toBe("off");
    expect(toast).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("looks again after a chat or workspace went, but only while something is on", async () => {
    const to = engine(), bridge = await start(to);
    bridge.changed("chats");
    await flush();
    expect(to.calls.list).toHaveBeenCalledTimes(1);
    to.become([row()]);
    bridge.reconnect();
    await flush();
    expect(getAutoFix("ws", 42)).toBe("on");
    to.become([]);
    bridge.changed("chats");
    await flush();
    expect(getAutoFix("ws", 42)).toBe("off");
  });
});

describe("pressing the switch", () => {
  it("shows at once, and stays when it was saved", async () => {
    const to = engine();
    await start(to);
    void press(true);
    expect(getAutoFix("ws", 42)).toBe("on");
    await flush();
    to.held[0]!.answer();
    await flush();
    expect(to.calls.set.mock.calls).toEqual([[{ workspaceId: "ws", prNumber: 42, chatId: "chat", on: true }]]);
    expect(getAutoFix("ws", 42)).toBe("on");
    expect(toast.error).not.toHaveBeenCalled();
  });

  it.each([[true, "off", "Couldn't turn on Auto-fix"], [false, "on", "Couldn't turn off Auto-fix"]] as const)("goes back when it couldn't be saved (on: %s)", async (on, back, words) => {
    const to = engine(on ? [] : [row()]);
    await start(to);
    void press(on);
    await flush();
    to.held[0]!.fail(new Error("Request timeout: WORKSPACE_REQUEST"));
    await flush();
    expect(getAutoFix("ws", 42)).toBe(back);
    // The person never reads what went wrong inside.
    expect(toast.error.mock.calls).toEqual([[words, { description: undefined }]]);
  });

  it("shows what the engine really has when the answer to a save was lost", async () => {
    const to = engine();
    await start(to);
    void press(true);
    await flush();
    to.become([row()]);
    to.held[0]!.fail(new Error("Request timeout: WORKSPACE_REQUEST"));
    await flush();
    expect(getAutoFix("ws", 42)).toBe("on");
  });

  it("says why when the engine has a reason for the person", async () => {
    const to = engine();
    await start(to);
    void press(true);
    await flush();
    to.held[0]!.fail(Object.assign(new Error("Open or start a chat in this workspace first."), { code: "VALIDATION_FAILED" }));
    await flush();
    expect(toast.error.mock.calls).toEqual([["Couldn't turn on Auto-fix", { description: "Open or start a chat in this workspace first." }]]);
  });

  it("fails calmly before the engine is there", async () => {
    await press(true);
    expect(getAutoFix("ws", 42)).toBeNull();
    expect(toast.error).toHaveBeenCalledTimes(1);
  });

  it("saves the last of several presses, one after the other", async () => {
    const to = engine();
    await start(to);
    void press(true); void press(false); void press(true); void press(false);
    expect(getAutoFix("ws", 42)).toBe("off");
    await flush();
    expect(to.calls.set).toHaveBeenCalledTimes(1);
    to.held[0]!.answer();
    await flush();
    expect(getAutoFix("ws", 42)).toBe("off");
    to.held[1]!.answer();
    await flush();
    expect(to.calls.set.mock.calls.map(([change]) => change.on)).toEqual([true, false]);
    expect(getAutoFix("ws", 42)).toBe("off");
  });

  it("isn't undone by a list that was read before the save", async () => {
    const to = engine(), bridge = await start(to);
    let release!: (rows: AutoFixState[]) => void;
    to.calls.list.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    bridge.changed("autoFix");
    void press(true);
    await flush();
    to.held[0]!.answer();
    await flush();
    release([]);
    await flush();
    expect(getAutoFix("ws", 42)).toBe("on");
  });

  it("is the open chat's, and the remembered one's when a paused one is pressed without a chat", async () => {
    const to = engine([row(true, { chatId: "first" })]);
    await start(to);
    void press(true, null);
    await flush();
    expect(to.calls.set.mock.calls[0]![0].chatId).toBe("first");
    to.held[0]!.answer();
    await flush();
    void press(true, "second");
    await flush();
    expect(to.calls.set.mock.calls[1]![0].chatId).toBe("second");
    to.held[1]!.answer();
  });
});

describe("the chat that gets the notes", () => {
  const chats = [{ id: "a" }, { id: "terminal", kind: "terminal" as const }, { id: "closed", archived: true }];
  it("is the open one, if it can take a message", () => {
    expect(chatForAutoFix(chats, "a")).toBe("a");
    for (const id of ["terminal", "closed", "gone", null]) expect(chatForAutoFix(chats, id)).toBeNull();
  });
});

it("asks this Mac's engine for a note again, and says so when none is connected", async () => {
  await expect(askAutoFix("chat")).rejects.toThrow();
  const to = engine([row()]);
  await start(to);
  await askAutoFix("chat");
  expect(to.calls.again).toHaveBeenCalledExactlyOnceWith("chat");
});
