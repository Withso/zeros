import { describe, expect, it } from "vitest";
import { answerCloudV2Offline } from "./composition.js";
import type { HistoryStore } from "./history.js";
import type { CloudV2Workspace } from "./store.js";

// While the worker is between connections the relay answers history reads from the mirror, which has no parts.
const workspace = { id: "22222222-2222-4222-8222-222222222222" } as CloudV2Workspace;
const row = (msgId: string, size: number) => ({ msgId, kind: "text", createdAt: 1, payload: "x".repeat(size) });
const store = { messageWindow: async () => ({ messages: [row("a", 600_000), row("b", 600_000)] }) } as unknown as HistoryStore;
const request = (op: string, params: Record<string, unknown>) => answerCloudV2Offline(store, workspace, { type: "WORKSPACE_REQUEST", id: "read", op, params });

describe("offline answers to bounded transcript reads", () => {
  it("answers a reader that does not bound its replies as before, and sends a bounded one to HTTP even when it fits", async () => {
    expect(await request("messages.window", { chatId: "c" })).toMatchObject({ type: "WORKSPACE_RESPONSE", result: { messages: [{ msgId: "a" }, { msgId: "b" }] } });
    // Over HTTP the desktop labels the rows as the mirror's, never as the worker's.
    expect(await request("messages.window", { chatId: "c", maxBytes: 2_000_000 })).toMatchObject({ type: "WORKSPACE_ERROR", code: "history_too_large" });
  });

  it("tells a reader to read over HTTP instead of sending a window larger than its bound, or a part the worker owns", async () => {
    expect(await request("messages.window", { chatId: "c", maxBytes: 1_048_576 })).toMatchObject({ type: "WORKSPACE_ERROR", requestId: "read", code: "history_too_large" });
    expect(await request("messages.windowPart", { chatId: "c", start: 0, end: 2, epoch: "run", after: 1, maxBytes: 1_048_576 }))
      .toMatchObject({ type: "WORKSPACE_ERROR", code: "history_too_large" });
    expect(await request("messages.rowPart", { chatId: "c", msgId: "a", offset: 0, epoch: "run", after: 1, maxBytes: 1_048_576 }))
      .toMatchObject({ type: "WORKSPACE_ERROR", code: "history_too_large" });
  });
});
