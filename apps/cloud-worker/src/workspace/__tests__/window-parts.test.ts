import { expect, it } from "vitest";
import { ChatService } from "../chat-service";
import { SessionStore } from "../../sessions/session-store";
import { repositoryFixture } from "./repository-fixture";

type Row = { msgId: string; kind: string; payload: string; createdAt: number };
type Stub = Omit<Row, "payload"> & { payload: ""; payloadLength: number };
type Cursor = { start: number; end: number; epoch: string; after: number };
type Reply = { messages: (Row | Stub)[]; turnOpening?: Row | Stub; continuation?: Cursor; at?: { epoch: string; after: number }; reset?: true };

/** `size` characters of quoted JSON per row: each `"` encodes as four bytes in a reply. */
const row = (id: string, role: string, size: number, char = "\""): Row => ({ msgId: id, kind: "text", createdAt: 1,
  payload: JSON.stringify({ id, kind: "text", role, text: char.repeat(size), createdAt: 1 }) });
const encoded = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

async function setup(rows: Row[]) {
  const { state, root, scope } = await repositoryFixture();
  const store = await SessionStore.open(state, scope.key);
  const service = new ChatService(store, scope, async () => {});
  await store.upsert({ id: "c", folder: root, createdAt: 1, agentId: "codex" });
  await store.importMessages("c", rows);
  const call = <T = Reply>(op: string, params: Record<string, unknown>) => service.handle(op, { chatId: "c", ...params }) as Promise<T>;
  const replies: number[] = [];
  /** Reads a whole window in replies no larger than `maxBytes`, as the desktop bridge does; null when it must
   * start over. `between` runs after the first reply. */
  const assemble = async (op: string, params: Record<string, unknown>, maxBytes: number, between?: () => Promise<void>) => {
    const send = async <T>(name: string, values: Record<string, unknown>) => {
      const reply = await call<T>(name, { ...values, maxBytes });
      replies.push(encoded(reply));
      return reply;
    };
    const first = await send<Reply>(op, params);
    await between?.();
    const parts = [first.messages];
    let at = first.at ?? first.continuation;
    for (let next = first.continuation; next;) {
      const part = await send<Reply>("messages.windowPart", { ...next });
      if (part.reset) return null;
      parts.unshift(part.messages);
      at ??= part.at;
      next = part.continuation;
    }
    const fill = async (item: Row | Stub | undefined): Promise<Row | undefined> => {
      if (!item || !("payloadLength" in item)) return item as Row | undefined;
      let payload = "";
      for (;;) {
        const part = await send<{ chunk: string; done: boolean; reset?: true }>("messages.rowPart",
          { msgId: item.msgId, offset: payload.length, epoch: at!.epoch, after: at!.after });
        if (part.reset) throw new Error("reset");
        payload += part.chunk;
        if (part.done) break;
      }
      expect(payload).toHaveLength(item.payloadLength);
      const { payloadLength: _length, ...rest } = item;
      return { ...rest, payload };
    };
    const { continuation: _continuation, at: _at, ...whole } = first;
    const turnOpening = await fill(first.turnOpening);
    return { ...whole, messages: await Promise.all(parts.flat().map(fill)), ...(turnOpening ? { turnOpening } : {}) };
  };
  return { store, call, assemble, replies };
}

const transcript = (count: number, size: number) =>
  [row("prompt", "user", 10), ...Array.from({ length: count }, (_, index) => row(`r${index}`, "agent", size))];

it("reads a window larger than one reply in parts that together equal the whole window, each within budget", async () => {
  const { call, assemble, replies } = await setup(transcript(19, 30_000));
  const whole = await call("messages.window", { limit: 200 });
  expect(encoded(whole)).toBeGreaterThan(2_000_000);
  expect(await assemble("messages.window", { limit: 200 }, 200_000)).toEqual(whole);
  expect(replies.length).toBeGreaterThan(5);
  expect(Math.max(...replies)).toBeLessThanOrEqual(200_000);
});

it("answers a reader that does not bound its replies exactly as before", async () => {
  const { call } = await setup(transcript(3, 100));
  expect(await call("messages.window", { limit: 200, maxBytes: 1_000_000 })).toEqual(await call("messages.window", { limit: 200 }));
});

it("sends a row larger than a reply, such as one streamed natively, in pieces", async () => {
  // Over the one-million-character limit on imported rows, as a streamed answer can be; multibyte text.
  const { store, call, assemble, replies } = await setup([row("prompt", "user", 10)]);
  for (let index = 0; index < 3; index++)
    await store.fold("c", { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", messageId: "answer", content: { type: "text", text: "語".repeat(400_000) } } });
  await store.flush();
  const whole = await call("messages.window", { limit: 200 });
  expect(encoded(whole)).toBeGreaterThan(3_000_000);
  expect(await assemble("messages.window", { limit: 200 }, 256 * 1024)).toEqual(whole);
  expect(Math.max(...replies)).toBeLessThanOrEqual(256 * 1024);
});

it("keeps a turn's separate opening, sending it in pieces when it is large, and pages an older read too", async () => {
  // A turn longer than the 1,000-row window carries its opening separately.
  const rows = [row("old", "agent", 10), row("opening", "user", 100_000), ...Array.from({ length: 1_050 }, (_, index) => row(`t${index}`, "agent", 300))];
  const { call, assemble, replies } = await setup(rows);
  const whole = await call("messages.window", { limit: 1_000 });
  expect(whole.turnOpening?.msgId).toBe("opening");
  expect(await assemble("messages.window", { limit: 1_000 }, 100_000)).toEqual(whole);
  const older = await call("messages.windowOlder", { beforeMsgId: "t900", limit: 500 });
  expect(await assemble("messages.windowOlder", { beforeMsgId: "t900", limit: 500 }, 100_000)).toEqual(older);
  expect(Math.max(...replies)).toBeLessThanOrEqual(100_000);
});

it("restarts a read when a row it has not yet sent changed, and continues past appends and edits it already sent", async () => {
  const rows = transcript(10, 30_000);
  const { store, assemble, call } = await setup(rows);
  // The newest row (sent in the first reply) changes and a row is appended: still consistent.
  expect(await assemble("messages.window", { limit: 200 }, 200_000, async () => {
    await store.importMessages("c", [{ ...rows.at(-1)!, payload: rows.at(-1)!.payload.replace("agent", "agent ") }, row("appended", "agent", 10)]);
  })).not.toBeNull();
  // One import changes both an unsent row and a sent one: the read starts over instead of mixing them.
  expect(await assemble("messages.window", { limit: 200 }, 200_000, async () => {
    await store.importMessages("c", [{ ...rows[1]!, payload: rows[1]!.payload.replace("agent", "agent ") }, row("appended-2", "agent", 10)]);
  })).toBeNull();
  // Another worker run starts over too.
  const first = await call("messages.window", { limit: 200, maxBytes: 200_000 });
  expect(await call("messages.windowPart", { ...first.continuation, epoch: "another-run", maxBytes: 200_000 })).toEqual({ reset: true });
});

it("sends a row's pieces from the version its stub was taken from, and resets only without one", async () => {
  const { store, call } = await setup([row("prompt", "user", 10), row("big", "agent", 200_000)]);
  const original = (await call("messages.window", { limit: 200 })).messages.find(item => item.msgId === "big") as Row;
  const first = await call("messages.window", { limit: 200, maxBytes: 100_000 });
  const stub = first.messages.find(item => item.msgId === "big") as Stub;
  expect(stub.payloadLength).toBe(original.payload.length);
  let payload = "";
  for (;;) {
    await store.importMessages("c", [row("big", "agent", 200_001 + payload.length)]);
    const piece = await call<{ chunk: string; done: boolean }>("messages.rowPart", { msgId: "big", offset: payload.length, ...first.at, maxBytes: 100_000 });
    payload += piece.chunk;
    if (piece.done) break;
  }
  expect(payload).toBe(original.payload);
  // A position no read kept a version for (another worker run) resets.
  expect(await call("messages.rowPart", { msgId: "big", offset: 0, ...first.at, epoch: "another-run", maxBytes: 100_000 })).toEqual({ reset: true });
});

it("finishes a read of an answer that keeps streaming, with the version its first part saw", async () => {
  const { store, call } = await setup([row("prompt", "user", 10)]);
  const stream = (text: string) => store.fold("c", { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", messageId: "answer", content: { type: "text", text } } });
  await stream("語".repeat(400_000));
  const first = await call("messages.window", { limit: 200, maxBytes: 256 * 1024 });
  const stub = first.messages.find(item => "payloadLength" in item) as Stub;
  let payload = "";
  for (;;) {
    // The answer grows between every piece.
    await stream("more");
    const piece = await call<{ chunk: string; done: boolean; reset?: true }>("messages.rowPart",
      { msgId: stub.msgId, offset: payload.length, ...first.at, maxBytes: 256 * 1024 });
    expect(piece.reset).toBeUndefined();
    expect(encoded(piece)).toBeLessThanOrEqual(256 * 1024);
    payload += piece.chunk;
    if (piece.done) break;
  }
  expect(payload).toHaveLength(stub.payloadLength);
  expect(JSON.parse(payload).text).toBe("語".repeat(400_000));
});

it("answers a transcript delta larger than the reader's bound with a reset, so it reads the window in parts", async () => {
  const { store, call } = await setup(transcript(2, 10));
  const { messageFeed } = await call<{ messageFeed: { epoch: string; sequence: number } }>("messages.window", { limit: 200 });
  await store.importMessages("c", Array.from({ length: 5 }, (_, index) => row(`big${index}`, "agent", 100_000)));
  const after = { epoch: messageFeed.epoch, after: messageFeed.sequence, limit: 200 };
  expect(await call("messages.changes", { ...after, maxBytes: 256 * 1024 })).toMatchObject({ reset: true });
  expect(await call("messages.changes", after)).toMatchObject({ ids: expect.any(Array) });
});

it("resets a row's pieces when the transcript is cut, even though its version was kept for streaming", async () => {
  const { store, call } = await setup([row("prompt", "user", 10), row("big", "agent", 200_000)]);
  const first = await call("messages.window", { limit: 200, maxBytes: 100_000 });
  const piece = await call<{ chunk: string; done: boolean }>("messages.rowPart", { msgId: "big", offset: 0, ...first.at, maxBytes: 100_000 });
  expect(piece.done).toBe(false);
  await store.truncateMessages("c", "prompt");
  expect(await call("messages.rowPart", { msgId: "big", offset: piece.chunk.length, ...first.at, maxBytes: 100_000 })).toEqual({ reset: true });
});
