import { beforeEach, describe, expect, it, vi } from "vitest";

import type { TurnInfo } from "../../platform/turns";

function installStorage(): Map<string, string> {
  const values = new Map<string, string>();
  (globalThis as Record<string, unknown>).localStorage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, String(value)),
    removeItem: (key: string) => void values.delete(key),
    clear: () => values.clear(),
  };
  return values;
}

function row(chatId: string, turnId: string, extra: Partial<TurnInfo> = {}): TurnInfo {
  return {
    chatId, turnId, workspaceId: "/repo/ws", folder: "/repo/ws", agentId: "claude", ord: 1,
    summary: "Updated the banner", startedAt: 10, endedAt: 20, stopReason: "end_turn", status: "completed",
    preSnapshot: "a".repeat(40), postSnapshot: "b".repeat(40),
    files: [{ path: "ui.css", status: "modified", additions: 9, deletions: 4 }],
    usage: { inputTokens: 1, outputTokens: 2 } as TurnInfo["usage"],
    ...extra,
  };
}

async function freshModules() {
  vi.resetModules();
  const persistence = await import("../turn-row-persistence");
  const caches = await import("../read-caches");
  return { ...persistence, ...caches };
}

beforeEach(() => {
  installStorage();
});

// A Local chat's "Files Changed" card reads its recorded turn row. Rows were
// memory-only, so after a restart every card waited for the engine and then
// popped in under the transcript. A settled row is engine-immutable, so a
// saved copy may paint the first frame while the engine revalidates it.
describe("turn row persistence", () => {
  it("paints a settled Local turn row on the first read after a restart", async () => {
    const first = await freshModules();
    const key = first.turnRowKey("chat-1", "turn-1");
    first.rememberTurnRow(key, row("chat-1", "turn-1"));
    first.flushPersistedTurnRows();

    const reopened = await freshModules();
    const snapshot = reopened.turnRowCache.getSnapshot(key);
    expect(snapshot.loading).toBe(false);
    expect(snapshot.data).toEqual(row("chat-1", "turn-1"));
    // Paint-only: the first mount still confirms it with the engine.
    expect(snapshot.updatedAt).toBe(0);
  });

  it("does not save a running turn, a cloud chat, or an oversized file list", async () => {
    const first = await freshModules();
    const running = first.turnRowKey("chat-1", "running");
    const cloudChat = "cloud:00000000-0000-4000-8000-000000000001:00000000-0000-4000-8000-000000000002:chat";
    const cloud = first.turnRowKey(cloudChat, "turn");
    const huge = first.turnRowKey("chat-1", "huge");
    first.rememberTurnRow(running, row("chat-1", "running", { status: "running", endedAt: null }));
    first.rememberTurnRow(cloud, row(cloudChat, "turn"));
    first.rememberTurnRow(huge, row("chat-1", "huge", {
      files: Array.from({ length: 1_000 }, (_, index) => ({ path: `f${index}`, status: "added" as const, additions: 1, deletions: 0 })),
    }));
    first.flushPersistedTurnRows();

    const reopened = await freshModules();
    for (const key of [running, cloud, huge]) expect(reopened.turnRowCache.getSnapshot(key).data).toBeUndefined();
  });

  it("forgets a row the engine no longer has and rejects corrupt storage", async () => {
    const first = await freshModules();
    const key = first.turnRowKey("chat-1", "turn-1");
    first.rememberTurnRow(key, row("chat-1", "turn-1"));
    first.rememberTurnRow(key, null);
    first.flushPersistedTurnRows();
    expect((await freshModules()).turnRowCache.getSnapshot(key).data).toBeUndefined();

    localStorage.setItem("zeros-turn-rows:v1", JSON.stringify({ version: 1, entries: [
      { key, row: { ...row("chat-1", "turn-1"), files: [{ path: 3 }] } },
      { key: "other\u0000turn", row: row("chat-2", "turn-2") },
    ] }));
    const corrupt = await freshModules();
    expect(corrupt.turnRowCache.getSnapshot(key).data).toBeUndefined();
    // A row stored under another chat's key is not that chat's row.
    expect(corrupt.turnRowCache.getSnapshot("other\u0000turn").data).toBeUndefined();
  });

  it("keeps the most recently used rows within the bound", async () => {
    const first = await freshModules();
    const { maxRows } = first.turnRowPersistenceLimits;
    for (let index = 0; index <= maxRows; index += 1)
      first.rememberTurnRow(first.turnRowKey("chat-1", `turn-${index}`), row("chat-1", `turn-${index}`));
    first.flushPersistedTurnRows();
    const reopened = await freshModules();
    expect(reopened.turnRowCache.getSnapshot(reopened.turnRowKey("chat-1", "turn-0")).data).toBeUndefined();
    expect(reopened.turnRowCache.getSnapshot(reopened.turnRowKey("chat-1", `turn-${maxRows}`)).data).toBeDefined();
  });
});
