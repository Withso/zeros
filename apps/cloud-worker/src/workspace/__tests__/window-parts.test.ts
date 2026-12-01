import { expect, it } from "vitest";
import { ChatService } from "../chat-service";
import { SessionStore } from "../../sessions/session-store";
import { repositoryFixture } from "./repository-fixture";

type Row = { msgId: string; kind: string; payload: string; createdAt: number };
type Reply = { messages: Row[]; turnOpening?: Row; continuation?: { start: number; end: number; epoch: string; after: number }; reset?: true };

/** `size` characters of quoted JSON per row: each `"` encodes as two bytes. */
const row = (id: string, role: string, size: number): Row => ({ msgId: id, kind: "text", createdAt: 1,
  payload: JSON.stringify({ id, kind: "text", role, text: "\"".repeat(size), createdAt: 1 }) });
const encoded = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

async function setup(rows: Row[]) {
  const { state, root, scope } = await repositoryFixture();
  const store = await SessionStore.open(state, scope.key);
  const service = new ChatService(store, scope, async () => {});
  await store.upsert({ id: "c", folder: root, createdAt: 1, agentId: "codex" });
  await store.importMessages("c", rows);
  const call = (op: string, params: Record<string, unknown>) => service.handle(op, { chatId: "c", ...params }) as Promise<Reply>;
  /** Reads a whole window in parts no larger than `maxBytes`, as the desktop bridge does. */
  const assemble = async (op: string, params: Record<string, unknown>, maxBytes: number): Promise<Reply> => {
    // A part exceeds the budget only when it is one row too large for it.
    const fits = (part: Reply) => part.messages.length <= 1 || encoded(part) <= maxBytes;
    const first = await call(op, { ...params, maxBytes });
    expect(fits(first)).toBe(true);
    const parts = [first.messages];
    for (let next = first.continuation; next;) {
      const part = await call("messages.windowPart", { ...next, maxBytes });
      expect(fits(part)).toBe(true);
      if (part.reset) return { messages: [], reset: true };
      parts.unshift(part.messages);
      next = part.continuation;
    }
    const { continuation: _continuation, ...whole } = first;
    return { ...whole, messages: parts.flat() };
  };
  return { store, service, call, assemble };
}

const transcript = (count: number, size: number) =>
  [row("prompt", "user", 10), ...Array.from({ length: count }, (_, index) => row(`r${index}`, "agent", size))];

it("reads a window larger than one frame in parts that together equal the whole window", async () => {
  const { call, assemble } = await setup(transcript(19, 30_000));
  const whole = await call("messages.window", { limit: 200 });
  expect(encoded(whole)).toBeGreaterThan(500_000);
  const parts = await assemble("messages.window", { limit: 200 }, 200_000);
  expect(parts.messages.map(item => item.msgId)).toEqual(whole.messages.map(item => item.msgId));
  expect(parts.messages).toEqual(whole.messages);
  expect(parts).toMatchObject({ messageFeed: (whole as unknown as { messageFeed: unknown }).messageFeed });
});

it("answers a window that fits exactly as before, without a continuation", async () => {
  const { call } = await setup(transcript(3, 100));
  const plain = await call("messages.window", { limit: 200 });
  expect(await call("messages.window", { limit: 200, maxBytes: 1_000_000 })).toEqual(plain);
});

it("keeps the turn opening in the first part and pages an older read too", async () => {
  // A turn longer than the 1,000-row window carries its opening separately.
  const rows = [row("old", "agent", 10), row("opening", "user", 10), ...Array.from({ length: 1_050 }, (_, index) => row(`t${index}`, "agent", 300))];
  const { call, assemble } = await setup(rows);
  const whole = await call("messages.window", { limit: 1_000 });
  expect(whole.turnOpening?.msgId).toBe("opening");
  const parts = await assemble("messages.window", { limit: 1_000 }, 100_000);
  expect(parts).toMatchObject({ turnOpening: { msgId: "opening" } });
  expect(parts.messages).toEqual(whole.messages);
  const older = await call("messages.windowOlder", { beforeMsgId: "t900", limit: 500 });
  const olderParts = await assemble("messages.windowOlder", { beforeMsgId: "t900", limit: 500 }, 100_000);
  expect(olderParts.messages).toHaveLength(500);
  expect(olderParts.messages).toEqual(older.messages);
});

it("always sends at least one row, however large", async () => {
  const { assemble, call } = await setup(transcript(2, 60_000));
  const whole = await call("messages.window", { limit: 200 });
  expect((await assemble("messages.window", { limit: 200 }, 200_000)).messages).toEqual(whole.messages);
  const first = await call("messages.window", { limit: 200, maxBytes: 1_000 });
  expect(first.messages).toHaveLength(1);
});

it("restarts a read when rows were removed or the worker restarted since its first part", async () => {
  const { store, call } = await setup(transcript(10, 30_000));
  const first = await call("messages.window", { limit: 200, maxBytes: 200_000 });
  expect(first.continuation).toBeDefined();
  // An append does not move older rows: the next part is still valid.
  await store.importMessages("c", [row("appended", "agent", 10)]);
  expect((await call("messages.windowPart", { ...first.continuation, maxBytes: 200_000 })).reset).toBeUndefined();
  await store.truncateMessages("c", "r5");
  expect(await call("messages.windowPart", { ...first.continuation, maxBytes: 200_000 })).toEqual({ reset: true });
  expect(await call("messages.windowPart", { ...first.continuation, epoch: "another-run", maxBytes: 200_000 })).toEqual({ reset: true });
});
