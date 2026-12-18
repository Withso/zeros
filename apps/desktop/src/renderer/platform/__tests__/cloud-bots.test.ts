import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { getBot, getBotOptions, getBotMessages, getBotResult, sendBotMessage, performBotAction, watchBot } from "../cloud-bots";

const request = vi.hoisted(() => vi.fn());
vi.mock("../cloud-workspaces", () => ({ cloudAccountRequest: request }));
const org = randomUUID(), id = randomUUID(), key = randomUUID(), project = randomUUID();
const base = `/v1/cloud-v2/organizations/${org}/bots/${id}`;
describe("owner Bot requests", () => {
  beforeEach(() => request.mockReset());
  afterEach(() => { vi.useRealTimers(); });
  function respond(body: unknown) {
    request.mockImplementationOnce(async (_path: string, schema: z.ZodType) => schema.parse(body));
  }

  it("routes retries to the same conversation with the original key and only owner text", async () => {
    const result = { receipt: { id: randomUUID(), ordinal: 1, sentAt: new Date().toISOString() } };
    for (let n = 0; n < 2; n++) {
      respond(result);
      expect(await sendBotMessage(org, id, "Review", key)).toEqual(result);
      expect(request.mock.lastCall?.[0]).toBe(base + "/messages");
      expect(request.mock.lastCall?.[2]).toMatchObject({ body: { text: "Review" }, idempotencyKey: key });
    }
  });

  it("keeps profile, picker and conversation reads scoped to their destination", async () => {
    respond({ projectId: randomUUID(), projectRevision: "a".repeat(64), repositories: [], agents: [] });
    await expect(getBotOptions(org, project)).rejects.toThrow();
    respond({ bot: { id: randomUUID() } });
    await expect(getBot(org, id)).rejects.toThrow();
    respond({ messages: [{ role: "tool", text: "private" }], nextAfter: null, queue: [], activity: "idle", lifecycle: "active" });
    await expect(getBotMessages(org, id)).rejects.toThrow();
    await expect(getBot(org, "../invalid")).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(3);
  });

  it("offers recovery only for a machine the server identifies as recoverable", async () => {
    const page = { messages: [], nextAfter: null, queue: [], activity: "failed", lifecycle: "active" };
    respond(page);
    expect((await getBotMessages(org, id)).recovery).toBeNull();
    for (const recovery of ["restart", "replace", null]) {
      respond({ ...page, recovery });
      expect((await getBotMessages(org, id)).recovery).toBe(recovery);
    }
    respond({ ...page, recovery: "unknown" });
    await expect(getBotMessages(org, id)).rejects.toThrow();
  });

  it("restricts Git destinations and uses the profile revision for lifecycle changes", async () => {
    respond({ kind: "git", url: "https://example.test/other" });
    await expect(getBotResult(org, id, key)).rejects.toThrow();
    respond({ ok: true });
    await performBotAction(org, id, "delete", 3);
    expect(request.mock.lastCall?.[0]).toBe(base);
    expect(request.mock.lastCall?.[2]).toMatchObject({ method: "DELETE", body: { expectedRevision: 3 } });
  });

  it("cancels a subscription at its owner and ignores a late notification", async () => {
    const listener = vi.fn();
    let resolve!: (value: unknown) => void;
    request.mockImplementationOnce(() => new Promise(r => { resolve = r; }));
    const stop = watchBot(org, id, listener);
    const signal = request.mock.calls[0]?.[3].signal;
    expect(signal.aborted).toBe(false);
    stop();
    resolve({ cursor: "b".repeat(64) });
    await Promise.resolve();
    expect(signal.aborted).toBe(true);
    expect(listener).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledOnce();
  });
});
