import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { RemoteChatAgent } from "@zeros/protocol/remote-chat-agent";
import { RemoteChatAgents } from "../remote-chat-agents";

const said = (used: number, more: Partial<RemoteChatAgent> = {}): RemoteChatAgent => ({ commands: [{ name: "init", description: "Write a CLAUDE.md" }], context: { used, size: 200_000, autoCompactAt: null }, compact: null, compacting: false, ...more });
let connected: boolean, answers: (RemoteChatAgent | null)[], read: ReturnType<typeof vi.fn<(chatKey: string) => Promise<RemoteChatAgent | null>>>, agents: RemoteChatAgents;
const settle = () => vi.advanceTimersByTimeAsync(0), used = () => agents.view("host/chat")?.context?.used;

beforeEach(() => {
  vi.useFakeTimers();
  connected = true; answers = [said(1)];
  read = vi.fn(async () => answers.length > 1 ? answers.shift()! : answers[0]!);
  agents = new RemoteChatAgents({ hostOf: key => key.split("/")[0]!, connected: () => connected, read });
});
afterEach(() => { vi.useRealTimers(); });

it("asks when a chat is shown and when a turn begins or ends, and tells whoever shows it", async () => {
  const shown = vi.fn(), stop = agents.subscribe("host/chat", shown);
  expect(agents.view("host/chat")).toBeUndefined();
  await settle();
  expect([used(), shown.mock.calls.length]).toEqual([1, 1]);
  answers = [said(2)];
  agents.event("host/chat", "message"); await settle();
  answers = [said(3)];
  agents.event("host/chat", "done"); await settle();
  expect([used(), shown.mock.calls.length, read.mock.calls.length]).toEqual([3, 3, 3]);
  // The same again tells nobody.
  agents.event("host/chat", "done"); await settle();
  expect(shown).toHaveBeenCalledTimes(3);
  stop();
  agents.event("host/chat", "done"); await settle();
  expect(read).toHaveBeenCalledTimes(4);
  // Shown again: what it was, until the answer is here.
  agents.subscribe("host/chat", shown);
  expect(used()).toBe(3);
});

it("asks now and then while the agent works, however much it writes", async () => {
  agents.subscribe("host/chat", () => {}); await settle();
  for (let n = 0; n < 50; n++) { agents.event("host/chat", "update"); await vi.advanceTimersByTimeAsync(400); }
  expect(read.mock.calls.length).toBeGreaterThanOrEqual(2);
  expect(read.mock.calls.length).toBeLessThanOrEqual(3);
  const before = read.mock.calls.length;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(read.mock.calls.length).toBeLessThanOrEqual(before + 1);
});

it("asks nothing of a chat that nobody looks at, or without a connection, and again with the next one", async () => {
  agents.event("host/other", "done"); await settle();
  expect(read).not.toHaveBeenCalled();
  connected = false;
  agents.subscribe("host/chat", () => {}); await settle();
  expect(read).not.toHaveBeenCalled();
  connected = true;
  agents.changed("host"); await settle();
  expect(used()).toBe(1);
  // What was last said stays while it can't be reached.
  connected = false;
  agents.changed("host"); await settle();
  expect(used()).toBe(1);
});

it("forgets what was said where it may not be known any more, and keeps it where the answer only got lost", async () => {
  agents.subscribe("host/chat", () => {}); await settle();
  read.mockRejectedValueOnce(new Error("lost"));
  agents.event("host/chat", "done"); await settle();
  expect(used()).toBe(1);
  answers = [null];
  agents.event("host/chat", "done"); await settle();
  expect(agents.view("host/chat")).toBeNull();
  answers = [said(5)];
  agents.event("host/chat", "done"); await settle();
  agents.forget("host");
  expect(agents.view("host/chat")).toBeUndefined();
});

it("reads once more where something happened while it was reading, and never two at a time", async () => {
  let open = 0, most = 0; const free: (() => void)[] = [];
  read.mockImplementation(async () => { most = Math.max(most, ++open); await new Promise<void>(resolve => free.push(resolve)); open--; return said(read.mock.calls.length); });
  agents.subscribe("host/chat", () => {});
  agents.event("host/chat", "message"); agents.event("host/chat", "done");
  free.shift()!(); await settle();
  free.shift()!(); await settle();
  expect([most, read.mock.calls.length, used()]).toEqual([1, 2, 2]);
});
