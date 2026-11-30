import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { CloudWorker } from "../worker";
import { CLIENT_A, CLIENT_B, FakeRelay, WORKSPACE_KEY, browserFrame, config } from "./worker-fixtures";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

it("carries the changed chat row in its change notification, exactly as chats.list returns it", async () => {
  const directory = await mkdtemp(join(tmpdir(), "worker-chat-delta-")), relay = new FakeRelay();
  const worker = new CloudWorker({ directory, transport: relay, prepareCheckout: async () => {} });
  cleanups.push(async () => { await worker.dispose(); await rm(directory, { force: true, recursive: true }); });
  worker.start(); await relay.receive(config); await relay.receive({ t: "open", clientId: CLIENT_A });
  const changes = () => relay.bridge("DB_CHANGED").map(entry => entry.frame as unknown as { kinds: string[]; chats?: unknown[]; chatDeletions?: string[] });

  await relay.request(CLIENT_A, browserFrame("WORKSPACE_REQUEST", { op: "chats.upsert", params: { chat: { id: "chat", folder: WORKSPACE_KEY, agentId: "codex", title: "First", updatedAt: 5 } } }));
  const listing = browserFrame("WORKSPACE_REQUEST", { op: "chats.list", params: {} });
  await relay.request(CLIENT_A, listing);
  const listed = (relay.response(listing.id) as unknown as { result: { chats: unknown[] } }).result.chats;
  await expect.poll(() => changes().filter(change => change.chats).length).toBe(1);
  expect(changes().find(change => change.chats)).toMatchObject({ kinds: ["chats"], chats: listed });

  await relay.request(CLIENT_A, browserFrame("WORKSPACE_REQUEST", { op: "chats.delete", params: { id: "chat" } }));
  await expect.poll(() => changes().some(change => change.chatDeletions)).toBe(true);
  expect(changes().find(change => change.chatDeletions)).toMatchObject({ kinds: expect.arrayContaining(["chats"]), chatDeletions: ["chat"] });
});

it("numbers each chat change, and answers what changed after a number with the current rows", async () => {
  const directory = await mkdtemp(join(tmpdir(), "worker-chat-feed-")), relay = new FakeRelay();
  const worker = new CloudWorker({ directory, transport: relay, prepareCheckout: async () => {} });
  cleanups.push(async () => { await worker.dispose(); await rm(directory, { force: true, recursive: true }); });
  worker.start(); await relay.receive(config); await relay.receive({ t: "open", clientId: CLIENT_A });
  type Feed = { epoch: string; sequence: number };
  const feeds = () => relay.bridge("DB_CHANGED").flatMap(entry => (entry.frame as unknown as { chatFeed?: Feed }).chatFeed ?? []);
  const op = async (name: string, params: Record<string, unknown>) => {
    const frame = browserFrame("WORKSPACE_REQUEST", { op: name, params });
    await relay.request(CLIENT_A, frame);
    return (relay.response(frame.id) as unknown as { result: Record<string, unknown> & { chatFeed?: Feed; chats?: Array<{ id: string; title?: string }>; chatDeletions?: string[]; reset?: boolean } }).result;
  };
  const upsert = (id: string, title: string, updatedAt: number) => op("chats.upsert", { chat: { id, folder: WORKSPACE_KEY, agentId: "codex", title, updatedAt } });

  await upsert("a", "A1", 1);
  const listed = await op("chats.list", {});
  const base = listed.chatFeed!;
  // An older Mac keeps chatFeed inside its list copy and compares copies: with no chat change, reads stay identical.
  await op("messages.import", { chatId: "a", messages: [{ msgId: "m", kind: "text", createdAt: 1, payload: JSON.stringify({ id: "m", kind: "text", role: "user", text: "hi", createdAt: 1 }) }] });
  expect(await op("chats.list", {})).toEqual(listed);
  expect(base).toEqual({ epoch: expect.any(String), sequence: expect.any(Number) });
  await upsert("b", "B1", 2); await upsert("a", "A2", 3); await op("chats.delete", { id: "b" });
  await expect.poll(() => feeds().length).toBe(base.sequence + 3);
  // One number per change, in order, all in the same epoch.
  expect(feeds().map(feed => feed.sequence)).toEqual(Array.from({ length: base.sequence + 3 }, (_, index) => index + 1));
  expect(new Set(feeds().map(feed => feed.epoch))).toEqual(new Set([base.epoch]));

  const changed = await op("chats.changes", { epoch: base.epoch, after: base.sequence });
  expect(changed.reset).toBeUndefined();
  expect(changed.chatFeed).toEqual({ epoch: base.epoch, sequence: base.sequence + 3 });
  // The current row of each chat changed since, once, and the deletion.
  expect(changed.chats!.map(chat => [chat.id, chat.title])).toEqual([["a", "A2"]]);
  expect(changed.chatDeletions).toEqual(["b"]);
  expect(await op("chats.changes", { epoch: base.epoch, after: base.sequence + 3 })).toMatchObject({ chats: [], chatDeletions: [] });

  // Another worker run, or a number this one never issued, cannot be answered from the log.
  expect(await op("chats.changes", { epoch: "other", after: base.sequence })).toMatchObject({ reset: true, chatFeed: { epoch: base.epoch } });
  expect(await op("chats.changes", { epoch: base.epoch, after: base.sequence + 4 })).toMatchObject({ reset: true });
});

it("tells a client re-opened after a carrier drop where chats are, so it catches up without its own reconnect", async () => {
  const directory = await mkdtemp(join(tmpdir(), "worker-chat-resync-")), relay = new FakeRelay();
  const worker = new CloudWorker({ directory, transport: relay, prepareCheckout: async () => {} });
  cleanups.push(async () => { await worker.dispose(); await rm(directory, { force: true, recursive: true }); });
  worker.start(); await relay.receive(config); await relay.receive({ t: "open", clientId: CLIENT_A });
  await relay.request(CLIENT_A, browserFrame("WORKSPACE_REQUEST", { op: "chats.upsert", params: { chat: { id: "chat", folder: WORKSPACE_KEY, agentId: "codex", title: "First", updatedAt: 5 } } }));
  type Notice = { kinds: string[]; chatFeed?: { epoch: string; sequence: number }; chats?: unknown[] };
  const syncPoints = (clientId: string) => relay.bridge("DB_CHANGED").filter(entry => entry.clientId === clientId)
    .map(entry => entry.frame as unknown as Notice).filter(frame => frame.chatFeed && !frame.chats);
  expect(syncPoints(CLIENT_A)).toEqual([]);
  // The carrier drops and the relay redials, re-opening the desktop whose own socket never closed.
  relay.disconnect();
  await relay.reconnect();
  await relay.receive(config);
  await relay.receive({ t: "open", clientId: CLIENT_A });
  await relay.receive({ t: "open", clientId: CLIENT_B });
  await expect.poll(() => syncPoints(CLIENT_A).length).toBe(1);
  expect(syncPoints(CLIENT_A)[0]).toMatchObject({ kinds: expect.arrayContaining(["chats", "messages"]), chatFeed: { sequence: expect.any(Number) } });
  // A client opening for the first time reads everything anyway.
  expect(syncPoints(CLIENT_B)).toEqual([]);
});
