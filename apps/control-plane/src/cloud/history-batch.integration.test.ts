import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { executionFixture, type ExecutionFixture } from "./execution/test-fixture.js";
import { CLOUD_V2_MAX_FRAME_BYTES } from "./contract.js";
// The real worker is a test oracle; the deployed control plane stays standalone.
import { SessionStore } from "../../../cloud-worker/src/sessions/session-store.js";
import { HistoryMirror } from "../../../cloud-worker/src/sessions/history-mirror.js";
import type { Transport } from "../../../cloud-worker/src/transport.js";

const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const digest = "b".repeat(64);
const row = (id: string) => ({ msgId: id, kind: "text", payload: JSON.stringify({ text: id }), createdAt: 1 });

suite("history-batch-v1: frames from several chats in one request and one transaction", () => {
  let pool: pg.Pool, f: ExecutionFixture;
  const cleanups: Array<() => Promise<void>> = [];
  const capabilities = (batch = true) => `${f.features},history-replace-v1,history-digest-v1,chat-edit-v1${batch ? ",history-batch-v1" : ""}`;
  const batch = (sequence: number, frames: object[], batchFeature = true) =>
    f.worker("history/batch", { bootId: f.boot, sequence, frames }, { features: capabilities(batchFeature) });
  const window = async (chatId: string) => (await f.cp.store.windowMessages(f.workspace.id, chatId, 100)).map(value => value.msgId).sort();
  const historySequence = async () => Number((await pool.query("SELECT worker_history_sequence FROM cloud_v2_workspaces WHERE id=$1", [f.workspace.id])).rows[0].worker_history_sequence);

  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8 }); });
  afterAll(async () => pool.end());
  beforeEach(async () => {
    f = await executionFixture(pool, { teamOwnership: true });
    await f.login(); await f.activate();
    const hello = await f.hello(capabilities());
    expect(hello.status).toBe(200);
    expect((await hello.json()).config.historyBatch).toBe(1);
  });
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    await f?.close();
    await f?.cp.teamSharing.signals.close();
    vi.restoreAllMocks();
  });

  it("writes two chats' rows in one request, advancing the sequence by the frame count; a replay changes nothing", async () => {
    const frames = [{ chats: [{ id: "a" }, { id: "b" }] }, { messages: { chatId: "a", rows: [row("a1"), row("a2")] } },
      { messages: { chatId: "b", rows: [row("b1")] } }];
    const response = await batch(1, frames);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ sequence: 3 });
    expect(await historySequence()).toBe(3);
    expect(await window("a")).toEqual(["a1", "a2"]);
    expect(await window("b")).toEqual(["b1"]);
    const replay = await batch(1, frames);
    expect(replay.status).toBe(200);
    expect(await historySequence()).toBe(3);
  });

  it("keeps a settled step in a later chunk of a legacy replacement but drops absent steps after the digest", async () => {
    const chatId = "split";
    const step = { ...row("step"), kind: "tool", payload: JSON.stringify({ toolCallId: "native" }) };
    const saved = { ...step, result: { reason: "answered" as const, replyId: "winner" }, permission: { state: "allowed" as const } };
    const read = async () => (await pool.query("SELECT interaction_result FROM cloud_v2_messages WHERE workspace_id=$1 AND chat_id=$2 AND msg_id='step'",
      [f.workspace.id, chatId])).rows[0]?.interaction_result;
    await f.cp.store.writeHistory(f.workspace.id, { chats: [{ id: chatId }], messages: { chatId, rows: [saved] } });
    const start = [{ chats: [{ id: chatId }] }, { messages: { chatId, replace: true, historyState: { revision: 0 }, rows: [row("first")] } }];
    expect((await batch(1, start)).status).toBe(200);
    expect((await batch(3, [{ messages: { chatId, rows: [step], digest } }])).status).toBe(200);
    expect(await read()).toEqual({ result: saved.result, permission: saved.permission });
    expect((await batch(4, [...start, { messages: { chatId, rows: [], digest } }])).status).toBe(200);
    expect((await batch(7, [{ messages: { chatId, rows: [step] } }])).status).toBe(200);
    expect(await read()).toBeNull();
  });

  it.each(["restart", "ack", "restart with ack"])("recovers a later decision after a split replacement (%s)", async mode => {
    const chatId = "interrupted";
    const step = { ...row("step"), kind: "tool", payload: JSON.stringify({ toolCallId: "native" }) };
    const decision = { result: { reason: "answered" as const, replyId: "winner" }, permission: { state: "allowed" as const } };
    const chat = { chats: [{ id: chatId }] };
    await f.cp.store.writeHistory(f.workspace.id, { ...chat, messages: { chatId, rows: [{ ...step, ...decision }] } });
    const first = { messages: { chatId, replace: true, historyState: { revision: 0 }, rows: [row("first")] } };
    let sequence = 1;
    const send = async (...frames: object[]) => {
      expect((await batch(sequence, frames)).status).toBe(200);
      sequence += frames.length;
    };
    if (mode.startsWith("restart")) await send(chat, first);
    const ack = mode.includes("ack");
    await send({ ...chat, ...(ack ? { chatEditAcks: [{ chatId, version: "1" }] } : {}) }, first);
    expect(await window(chatId)).toEqual(["first"]);
    // A replacement carrying an edit acknowledgement has no final digest.
    await send({ messages: { chatId, rows: [step], ...(!ack ? { digest } : {}) } });
    const read = async () => (await pool.query("SELECT interaction_result FROM cloud_v2_messages WHERE workspace_id=$1 AND chat_id=$2 AND msg_id='step'",
      [f.workspace.id, chatId])).rows[0]?.interaction_result;
    expect(await read()).toEqual(decision);
    await send(chat, first);
    await send({ chatDeletions: [chatId] });
    await send(chat, first, { messages: { chatId, rows: [step], digest } });
    expect(await read()).toBeNull();
  });

  it("keeps a replacement chain's digest rule inside one batch", async () => {
    const response = await batch(1, [{ chats: [{ id: "native" }] },
      { messages: { chatId: "native", replace: true, historyState: { revision: 0 }, rows: [row("first")], digest } }]);
    expect(response.status).toBe(200);
    const digests = await f.worker("history/digests", {}, { features: capabilities() });
    expect(await digests.json()).toEqual({ chats: [{ chatId: "native", digest }] });
  });

  it("commits all or nothing: a failing frame rolls back the frames before it", async () => {
    const response = await batch(1, [{ chats: [{ id: "a" }] }, { messages: { chatId: "a", rows: [row("a1")] } },
      { chatEditAcks: [{ chatId: "missing", version: "1" }] }]);
    expect(response.ok).toBe(false);
    expect(await historySequence()).toBe(0);
    expect(await window("a")).toEqual([]);
  });

  it("stamps each chat's digest when several replacements share one batch", async () => {
    const other = "c".repeat(64);
    expect((await batch(1, [{ chats: [{ id: "x" }] }, { messages: { chatId: "x", replace: true, historyState: { revision: 0 }, rows: [row("x1")], digest } },
      { chats: [{ id: "y" }] }, { messages: { chatId: "y", replace: true, historyState: { revision: 0 }, rows: [row("y1")], digest: other } }])).status).toBe(200);
    const digests = await (await f.worker("history/digests", {}, { features: capabilities() })).json();
    expect(digests.chats).toEqual(expect.arrayContaining([{ chatId: "x", digest }, { chatId: "y", digest: other }]));
  });

  it("refuses a batch when the worker did not advertise history-batch-v1, and a gap in the sequence", async () => {
    expect((await batch(1, [{ chats: [{ id: "a" }] }], false)).status).toBe(404);
    expect((await batch(1, [{ chats: [{ id: "a" }] }])).status).toBe(200);
    expect((await batch(5, [{ chats: [{ id: "b" }] }])).status).toBe(409);
  });

  it("history-gzip-v1: the same batches gzipped store exactly what plain batches store", async () => {
    const payload = (id: string) => JSON.stringify({ id, kind: "text", role: "assistant", text: `Reading ${createHash("sha256").update(id).digest("hex")} and editing ${id}. `.repeat(3), createdAt: 1 });
    const batches = [
      [{ chats: [{ id: "a" }, { id: "b" }] }, { messages: { chatId: "a", replace: true, historyState: { revision: 0 }, digest, rows: [{ ...row("a1"), payload: payload("a1") }] } }],
      [{ messages: { chatId: "a", rows: Array.from({ length: 12 }, (_, i) => ({ ...row(`a${i + 2}`), payload: payload(`a${i + 2}`) })) } },
        { messages: { chatId: "b", rows: [{ ...row("b1"), payload: payload("b1") }] } }],
      [{ chatDeletions: ["b"] }],
    ];
    const replies: unknown[] = [];
    let sequence = 1;
    for (const frames of batches) {
      const plain = await batch(sequence, frames);
      expect(plain.status).toBe(200);
      replies.push(await plain.json());
      // A lost reply's replay is idempotent either way.
      expect((await batch(sequence, frames)).status).toBe(200);
      sequence += frames.length;
    }
    const stored = async (workspaceId: string) => ({
      messages: (await pool.query("SELECT chat_id, msg_id, kind, payload, created_at_ms FROM cloud_v2_messages WHERE workspace_id=$1 ORDER BY chat_id, msg_id", [workspaceId])).rows,
      chats: (await pool.query("SELECT chat_id, row, history_digest, deleted_at IS NOT NULL AS deleted FROM cloud_v2_chats WHERE workspace_id=$1 ORDER BY chat_id", [workspaceId])).rows,
      cache: (await pool.query("SELECT chat_id, revision, resync_revision, message_count FROM cloud_v2_history_cache WHERE workspace_id=$1 ORDER BY chat_id", [workspaceId])).rows,
      changes: (await pool.query("SELECT chat_id, msg_id, revision FROM cloud_v2_history_changes WHERE workspace_id=$1 ORDER BY chat_id, msg_id", [workspaceId])).rows,
      sequence: Number((await pool.query("SELECT worker_history_sequence FROM cloud_v2_workspaces WHERE id=$1", [workspaceId])).rows[0].worker_history_sequence),
    });
    const plain = await stored(f.workspace.id);
    // Not offered (the flag is off for this control plane): a gzip body is refused, so the worker resends plain.
    expect((await f.worker("history/batch", { bootId: f.boot, sequence, frames: [{ chats: [{ id: "c" }] }] },
      { features: `${capabilities()},history-gzip-v1`, gzip: true })).status).toBe(415);
    expect(await stored(f.workspace.id)).toEqual(plain);
    // A second workspace, on a control plane with the flag on.
    const gzip = await executionFixture(pool, { teamOwnership: true, historyGzip: true });
    cleanups.push(async () => { await gzip.close(); await gzip.cp.teamSharing.signals.close(); });
    await gzip.login(); await gzip.activate();
    const features = `${capabilities()},history-gzip-v1`;
    expect((await (await gzip.hello(features)).json()).config.historyGzip).toBe(1);
    sequence = 1;
    for (const [index, frames] of batches.entries()) {
      const compressed = await gzip.worker("history/batch", { bootId: gzip.boot, sequence, frames }, { features, gzip: true });
      expect(compressed.status).toBe(200);
      expect(await compressed.json()).toEqual(replies[index]);
      expect((await gzip.worker("history/batch", { bootId: gzip.boot, sequence, frames }, { features, gzip: true })).status).toBe(200);
      sequence += frames.length;
    }
    const compressed = await stored(gzip.workspace.id);
    // Chat b's row went with its deletion.
    expect(plain.messages.map(message => message.msg_id)).toEqual(["a1", "a10", "a11", "a12", "a13", "a2", "a3", "a4", "a5", "a6", "a7", "a8", "a9"]);
    expect(compressed).toEqual(plain);
    // A bomb past the frame cap is refused before any row; plain bodies stay accepted from the same worker.
    const bomb = await gzip.app.request("/v2/cloud/worker/history/batch", { method: "POST", body: gzipSync(Buffer.alloc(CLOUD_V2_MAX_FRAME_BYTES + 1, 0x20)),
      headers: { authorization: `Bearer ${gzip.token}`, "x-zeros-worker-boot": gzip.boot, "x-zeros-worker-features": features, "content-encoding": "gzip", "content-type": "application/json" } });
    expect(bomb.status).toBe(413);
    expect(await stored(gzip.workspace.id)).toEqual(compressed);
  });

  it("a real worker mirror with batching leaves the control plane equal to the VM store", async () => {
    const directory = await mkdtemp(join(tmpdir(), "history-batch-integration-"));
    const key = `cloud://${f.organizationId}/${f.workspace.id}`;
    const store = await SessionStore.open(directory, key);
    for (let chat = 0; chat < 4; chat++) {
      await store.upsert({ id: `chat-${chat}`, folder: key, title: `Chat ${chat}` });
      await store.importMessages(`chat-${chat}`, Array.from({ length: 3 }, (_, index) => ({ msgId: `row-${index}`, kind: "text", createdAt: index,
        payload: JSON.stringify({ id: `row-${index}`, kind: "text", role: "assistant", text: `${chat}/${index}`, createdAt: index }) })));
    }
    let sequence = 0, requests = 0;
    const transport: Transport = {
      start() {}, async dispose() {},
      historyDigests: async () => (await f.worker("history/digests", {}, { features: capabilities() })).json(),
      send: async () => { throw new Error("batched mirror sent a single frame"); },
      sendHistoryBatch: async frames => {
        requests++;
        const response = await batch(sequence + 1, frames.map(({ t: _t, ...frame }) => frame));
        if (!response.ok) return false;
        sequence += frames.length;
        return true;
      },
    };
    const mirror = new HistoryMirror(store, transport, () => true, value => value, { enabled: () => true, restored: () => false }, () => true);
    cleanups.push(async () => { mirror.disconnect(); await mirror.dispose(); await store.flush(); await rm(directory, { recursive: true, force: true }); });
    mirror.connect();
    expect(await mirror.flush()).toBe(true);
    // Four chats' full replacements (8 frames) in one request.
    expect(requests).toBe(1);
    for (let chat = 0; chat < 4; chat++) expect(await window(`chat-${chat}`)).toEqual(["row-0", "row-1", "row-2"]);
  });
});
