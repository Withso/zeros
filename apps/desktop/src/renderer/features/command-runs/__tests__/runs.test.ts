// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const engine = vi.hoisted(() => ({ asked: [] as { sessionId: string; command: object }[], killed: [] as string[], online: true, answer: { output: "" } as object }));
vi.mock("../../../platform/pty", () => ({
  onPtyData: async () => () => {}, onPtyExit: async () => () => {},
  ptyCommand: async (args: { sessionId: string; command: object }) => { engine.asked.push(args); return { sessionId: args.sessionId, state: engine.answer }; },
}));
vi.mock("../../../platform/bridge/pty-bridge", async original => ({ ...await original<object>(), bridgePtyEnd: async (_bridge: unknown, { sessionId }: { sessionId: string }) => { engine.killed.push(sessionId); return true; } }));
vi.mock("../../../platform/bridge/active-bridge", async original => ({ ...await original<object>(), getActiveBridge: () => ({}) }));
vi.mock("../place", () => ({ placeOnline: () => engine.online, placeGone: () => false, followPlace: () => () => {}, terminalIn: (_cwd: string, name: string) => name, wakePlace: async () => true }));

/** One browser, whose pages come and go. A page holds its locks until it is gone. */
const locks = new Map<string, () => void>();
class Page {
  private readonly held: string[] = [];
  static async open() {
    const page = new Page();
    Object.defineProperty(navigator, "locks", { configurable: true, value: {
      request: async (name: string, { signal }: { signal?: AbortSignal }, act: () => Promise<never>) => {
        if (locks.has(name)) await new Promise<void>((resolve, reject) => { signal?.addEventListener("abort", () => reject(new Error("aborted"))); locks.set(name, resolve); });
        locks.set(name, () => {});
        page.held.push(name);
        return act();
      },
      query: async () => ({ held: [...locks.keys()].map(name => ({ name })) }),
    } });
    vi.resetModules();
    const module = await import("../runs"), deleted = await import("../../../state/deleted-chats"), terminals = await import("../../../shell/terminal/terminal-store");
    module.startCommandRuns();
    await vi.advanceTimersByTimeAsync(0);
    return Object.assign(page, { runs: module.commandRuns, ...deleted, ...terminals });
  }
  leave() { for (const name of this.held) { const next = locks.get(name); locks.delete(name); next?.(); } }
}
const block = { source: "chat", part: "reply", index: 0, text: "pnpm dev" }, place = { folder: "/repo", cwd: "/repo" }, key = JSON.stringify(["chat", "reply", 0, "pnpm dev"]);
const asked = () => engine.asked.splice(0).map(({ command }) => command), start = async (page: Awaited<ReturnType<typeof Page.open>>) => {
  page.runs.start(block, place, { cols: 80, rows: 18 });
  await vi.advanceTimersByTimeAsync(0);
  return page.runs.get(key)!.sessionId!;
};

beforeEach(() => { vi.useFakeTimers(); window.localStorage.clear(); window.sessionStorage.clear(); locks.clear(); Object.assign(engine, { asked: [], killed: [], online: true, answer: { output: "ready\n" } }); });
afterEach(() => { vi.useRealTimers(); Reflect.deleteProperty(navigator, "locks"); });

it("picks a running command up again after a reload, without starting it a second time", async () => {
  const before = await Page.open(), sessionId = await start(before);
  expect(asked()).toEqual([{ run: "pnpm dev" }]);
  before.leave();
  const after = await Page.open();
  expect(asked()).toEqual([{ attach: true }]);
  expect(after.runs.get(key)).toMatchObject({ sessionId, phase: "running" });
  expect(after.runs.output(key)?.read().data).toBe("ready\n");
  await vi.advanceTimersByTimeAsync(20_000);
  expect(engine.killed).toEqual([]);
});

it("starts plain after the app started again, and ends what the window that is gone had running", async () => {
  const before = await Page.open(), sessionId = await start(before);
  before.leave();
  window.sessionStorage.clear();
  asked();
  const after = await Page.open();
  expect([after.runs.get(key), asked(), engine.killed]).toEqual([undefined, [], []]);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(engine.killed).toEqual([sessionId]);
  expect(window.localStorage.length).toBe(0);
});

it("leaves alone what another open window has, also one that copied this window's storage", async () => {
  const first = await Page.open(), sessionId = await start(first);
  asked();
  const copied = await Page.open();
  await vi.advanceTimersByTimeAsync(20_000);
  expect([copied.runs.get(key), asked(), engine.killed]).toEqual([undefined, [], []]);
  expect(first.runs.get(key)).toMatchObject({ sessionId, phase: "running" });
});

it("ends the hidden terminals of a deleted chat and of a folder that is cleared", async () => {
  const page = await Page.open(), first = await start(page);
  page.noteChatsDeleted(chatId => chatId === "another");
  expect(page.runs.get(key)).toBeDefined();
  page.noteChatsDeleted(chatId => chatId === "chat");
  expect([page.runs.get(key), engine.killed.splice(0)]).toEqual([undefined, [first]]);
  const second = await start(page);
  page.clearTerminalFolders(["/another"]);
  expect(page.runs.get(key)).toBeDefined();
  page.clearTerminalFolders(["/repo"]);
  expect([page.runs.get(key), engine.killed]).toEqual([undefined, [second]]);
});

it("keeps a terminal that the person opened when its chat goes", async () => {
  const page = await Page.open();
  await start(page);
  page.runs.open(key);
  page.noteChatsDeleted(() => true);
  expect([page.runs.get(key), engine.killed]).toEqual([undefined, []]);
});
