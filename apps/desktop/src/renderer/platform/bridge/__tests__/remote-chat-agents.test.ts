import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { RemoteChatAgent } from "@zeros/protocol/remote-chat-agent";
import type { AgentMessage } from "@zeros/protocol/agent-messages";
import { RemoteChatAgents, withCompaction } from "../remote-chat-agents";

const said = (used: number, more: Partial<RemoteChatAgent> = {}): RemoteChatAgent => ({ commands: [{ name: "init", description: "Write a CLAUDE.md" }], context: { used, size: 200_000, autoCompactAt: null }, compact: null, compacting: false, ...more });
let connected: boolean, answers: (RemoteChatAgent | null)[], read: ReturnType<typeof vi.fn<(chatKey: string) => Promise<RemoteChatAgent | null>>>, compact: ReturnType<typeof vi.fn<(chatKey: string, turnId: string) => Promise<void>>>, moved: ReturnType<typeof vi.fn<(chatKey: string) => void>>, agents: RemoteChatAgents;
const settle = () => vi.advanceTimersByTimeAsync(0), used = () => agents.view("host/chat")?.context?.used;

beforeEach(() => {
  vi.useFakeTimers();
  connected = true; answers = [said(1)];
  read = vi.fn(async () => answers.length > 1 ? answers.shift()! : answers[0]!);
  compact = vi.fn(async () => {});
  moved = vi.fn();
  agents = new RemoteChatAgents({ hostOf: key => key.split("/")[0]!, connected: () => connected, read, compact, compactionMoved: moved });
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

it("shows that the agent there compacts from the press until the computer says that it is over", async () => {
  answers = [said(9, { compact: { turnId: "turn-1" }, compaction: null })];
  const stop = agents.subscribe("host/chat", () => {}); await settle();
  // Its agent takes the request at once, and only began.
  answers = [said(9, { compacting: true, compaction: "running" })];
  const pressed = agents.compact("host/chat");
  expect([agents.view("host/chat"), moved.mock.calls]).toEqual([expect.objectContaining({ compact: null, compacting: true, compaction: "running" }), [["host/chat"]]]);
  await pressed;
  expect(compact).toHaveBeenCalledExactlyOnceWith("host/chat", "turn-1");
  await agents.compact("host/chat");
  expect(compact).toHaveBeenCalledOnce();
  // Nobody looks at it any more, and the sidebar still shows that it compacts.
  stop();
  answers = [said(9, { compaction: "done" })];
  agents.event("host/chat", "queue"); await settle();
  expect([agents.view("host/chat")?.compaction, moved.mock.calls.length]).toEqual(["done", 2]);
  const before = read.mock.calls.length;
  agents.event("host/chat", "queue"); await settle();
  expect(read).toHaveBeenCalledTimes(before);
});

it("says so when the computer didn't take it", async () => {
  answers = [said(9, { compact: { turnId: "turn-1" }, compaction: null })];
  agents.subscribe("host/chat", () => {}); await settle();
  compact.mockRejectedValueOnce(new Error("refused"));
  await expect(agents.compact("host/chat")).rejects.toThrow("refused");
  expect(agents.view("host/chat")).toMatchObject({ compaction: null, compact: { turnId: "turn-1" } });
});

it("puts Local's row below the chat, until its next message", () => {
  const messages = [{ id: "m1", turnId: "t1", kind: "text", role: "user", text: "Go", createdAt: 5 }, { id: "m2", turnId: "t1", kind: "text", role: "agent", text: "Done", createdAt: 6 }] as unknown as AgentMessage[];
  for (const none of [undefined, null, said(1), said(1, { compaction: null })]) expect(withCompaction(messages, none)).toBe(messages);
  expect(withCompaction([], said(1, { compaction: "running" }))).toEqual([]);
  expect((["running", "done", "failed"] as const).map(compaction => withCompaction(messages, said(1, { compaction })).slice(2))).toEqual([["Compacting context", "in_progress"], ["Context compacted", "completed"], ["Compaction failed", "failed"]]
    .map(([title, status]) => [expect.objectContaining({ id: "m2-compaction", turnId: "t1", kind: "tool", toolKind: "compaction", title, status, rawInput: { trigger: "manual" }, createdAt: 6 })]));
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
