import { beforeEach, describe, expect, it } from "vitest";
import { vi } from "vitest";
import { acceptChatSenders, chatKeyFor, chatSender, clearChatSenders, keepHistorySenders } from "../chat-senders";
import { lookupChatSender, resetChatSenderLookupsForTests } from "../chat-senders-lookup";

const alex = "44444444-4444-4444-8444-444444444444";
beforeEach(() => { clearChatSenders(); resetChatSenderLookupsForTests(); });
const target = { organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222" };

describe("chat senders (team sharing phase 2, slice A)", () => {
  it("keeps who sent each user message per chat, a known-unknown null, and ignores malformed entries", () => {
    acceptChatSenders("chat-a", { m1: { userId: alex, extra: 1 }, m2: null, m3: { userId: "nope" }, m4: "x" });
    expect([chatSender("chat-a", "m1"), chatSender("chat-a", "m2"), chatSender("chat-a", "m3"), chatSender("chat-a", "m4")]).toEqual([alex, null, undefined, undefined]);
    expect(chatSender("chat-b", "m1")).toBeUndefined();
    acceptChatSenders("chat-a", ["not", "a", "map"]);
    expect(chatSender("chat-a", "m1")).toBe(alex);
    clearChatSenders();
    expect(chatSender("chat-a", "m1")).toBeUndefined();
  });

  it("stays bounded: 2,000 messages per chat and 64 chats, oldest first", () => {
    acceptChatSenders("chat-a", Object.fromEntries(Array.from({ length: 2_100 }, (_, index) => [`m${index}`, { userId: alex }])));
    expect(chatSender("chat-a", "m0")).toBeUndefined();
    expect(chatSender("chat-a", "m2099")).toBe(alex);
    for (let index = 0; index < 70; index++) acceptChatSenders(`chat-${index}`, { m: { userId: alex } });
    expect(chatSender("chat-0", "m")).toBeUndefined();
    expect(chatSender("chat-69", "m")).toBe(alex);
  });

  it("keeps a history reply's sender map for the chat it was read for, and passes the reply through", async () => {
    const read = keepHistorySenders(async () => ({ messages: [], senders: { "msg-1": { userId: alex } } }));
    expect(await read(target, "messages.window", { chatId: "chat-7", limit: 100 })).toMatchObject({ messages: [] });
    expect(chatSender(chatKeyFor(target, "chat-7"), "msg-1")).toBe(alex);
    expect(chatSender(chatKeyFor(target, "chat-8"), "msg-1")).toBeUndefined();
  });

  it("asks messages.senders for unattributed messages in one batch per chat, each id once, at most 200 per request", async () => {
    vi.useFakeTimers();
    try {
      const calls: Array<{ op: string; params: Record<string, unknown> }> = [];
      const read = vi.fn(async (_target: unknown, op: string, params: Record<string, unknown>) => {
        calls.push({ op, params });
        return { senders: Object.fromEntries((params.userMessageIds as string[]).map(id => [id, id === "m0" ? { userId: alex } : null])) };
      });
      for (let index = 0; index < 250; index++) lookupChatSender(target, "chat-7", `m${index}`, read as never);
      lookupChatSender(target, "chat-7", "m0", read as never);
      lookupChatSender(target, "chat-7", "x".repeat(257), read as never);
      await vi.advanceTimersByTimeAsync(200);
      expect(calls.map(call => [call.op, call.params.chatId, (call.params.userMessageIds as string[]).length])).toEqual([["messages.senders", "chat-7", 200], ["messages.senders", "chat-7", 50]]);
      expect(chatSender(chatKeyFor(target, "chat-7"), "m0")).toBe(alex);
      expect(chatSender(chatKeyFor(target, "chat-7"), "m1")).toBeNull();
      lookupChatSender(target, "chat-7", "m1", read as never);
      await vi.advanceTimersByTimeAsync(200);
      expect(calls).toHaveLength(2);   // answered (null): never asked again
    } finally { vi.useRealTimers(); }
  });
});

describe("chat senders across an account change", () => {
  const key = chatKeyFor(target, "chat-7");
  const held = () => {
    let release!: (value: { senders: unknown }) => void;
    const reply = new Promise<{ senders: unknown }>(resolve => { release = resolve; });
    return { reply, release: () => release({ senders: { "msg-1": { userId: alex } } }) };
  };

  it("drops a history reply's senders when the account changed while it was read, A → B → A included", async () => {
    for (const clears of [1, 2]) {
      const { reply, release } = held();
      const read = keepHistorySenders(async () => ({ messages: [], ...(await reply) }));
      const pending = read(target, "messages.window", { chatId: "chat-7", limit: 100 });
      for (let index = 0; index < clears; index++) clearChatSenders();
      release();
      // The reply still reaches the caller, whose own account fence decides whether to use it.
      expect(await pending).toMatchObject({ senders: { "msg-1": { userId: alex } } });
      expect(chatSender(key, "msg-1")).toBeUndefined();
    }
    await keepHistorySenders(async () => ({ messages: [], senders: { "msg-1": { userId: alex } } }))(target, "messages.window", { chatId: "chat-7" });
    expect(chatSender(key, "msg-1")).toBe(alex);
  });

  it("drops a sender lookup answered after the account changed and asks again for the next account", async () => {
    vi.useFakeTimers();
    try {
      const replies: Array<ReturnType<typeof held>> = [];
      const read = vi.fn(() => { const next = held(); replies.push(next); return next.reply; });
      lookupChatSender(target, "chat-7", "msg-1", read as never);
      await vi.advanceTimersByTimeAsync(200);
      expect(read).toHaveBeenCalledOnce();
      clearChatSenders();
      replies[0]!.release();
      await vi.advanceTimersByTimeAsync(0);
      expect(chatSender(key, "msg-1")).toBeUndefined();
      // The previous account's retry cooldown does not hold back this account's lookup.
      lookupChatSender(target, "chat-7", "msg-1", read as never);
      await vi.advanceTimersByTimeAsync(200);
      expect(read).toHaveBeenCalledTimes(2);
      replies[1]!.release();
      await vi.advanceTimersByTimeAsync(0);
      expect(chatSender(key, "msg-1")).toBe(alex);
    } finally { vi.useRealTimers(); }
  });

  it("does not send a lookup batch queued before the account changed", async () => {
    vi.useFakeTimers();
    try {
      const read = vi.fn(async () => ({ senders: { "msg-1": { userId: alex } } }));
      lookupChatSender(target, "chat-7", "msg-1", read as never);
      clearChatSenders();
      await vi.advanceTimersByTimeAsync(200);
      expect(read).not.toHaveBeenCalled();
      expect(chatSender(key, "msg-1")).toBeUndefined();
    } finally { vi.useRealTimers(); }
  });
});
