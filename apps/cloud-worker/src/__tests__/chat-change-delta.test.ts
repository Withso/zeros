import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { CloudWorker } from "../worker";
import { CLIENT_A, FakeRelay, WORKSPACE_KEY, browserFrame, config } from "./worker-fixtures";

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
