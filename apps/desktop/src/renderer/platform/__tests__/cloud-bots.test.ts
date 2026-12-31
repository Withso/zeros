import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { AVATAR_COLORS } from "../../features/bots/avatar";
import { createBot, getBot, getBotOptions, getBotMessages, getBotResult, sendBotMessage, sendBotQueueItem, performBotAction, retryBotMessage, retryBotWake, watchBot } from "../cloud-bots";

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

  const profileOf = (projectId: string | null, botId = id) => ({
    id: botId, name: "Scout", revision: 1, updatedAt: new Date().toISOString(), lifecycle: "active", activity: "sleeping",
    avatar: { version: 1 as const, type: "bean", color: AVATAR_COLORS[0], shading: "flat" },
    organizationId: org, ownerUserId: randomUUID(), projectId, instructions: null,
    agent: "claude", model: "m", effort: null, fast: false, createdAt: new Date().toISOString(),
  });

  it("reads organization-wide options and creates a Bot without a project", async () => {
    respond({ agents: [{ id: "claude", defaultModel: "m", models: [] }] });
    expect(await getBotOptions(org)).toEqual({ agents: [{ id: "claude", defaultModel: "m", models: [] }] });
    expect(request.mock.lastCall?.[0]).toBe(`/v1/cloud-v2/organizations/${org}/bots/options`);
    const input = { name: "Scout", avatar: profileOf(null).avatar, instructions: null, agent: "claude" as const, model: "m", effort: null, fast: false };
    respond({ bot: profileOf(null, randomUUID()) });
    expect((await createBot(org, input, key)).projectId).toBeNull();
    const body = request.mock.lastCall?.[2]?.body as Record<string, unknown>;
    expect(body).not.toHaveProperty("projectId");
    expect(body).not.toHaveProperty("projectRevision");
    respond({ bot: profileOf(project, randomUUID()) });
    await expect(createBot(org, input, key)).rejects.toThrow("Unexpected Bot project.");
  });

  it("keeps reading a legacy project-scoped profile", async () => {
    respond({ bot: profileOf(project) });
    expect((await getBot(org, id)).projectId).toBe(project);
    respond({ bot: profileOf(null) });
    expect((await getBot(org, id)).projectId).toBeNull();
  });

  it("names a message's model with exactly the four values the service takes, and only when there is one", async () => {
    const choice = { agent: "claude" as const, model: "m", effort: null, fast: false };
    const more = { ...choice, label: "Not for the service" };
    const receipt = { receipt: { id: randomUUID(), ordinal: 1, sentAt: new Date().toISOString() } };
    const body = () => request.mock.lastCall?.[2]?.body;
    respond(receipt); await sendBotMessage(org, id, "Hi", key, more);
    expect(body()).toEqual({ text: "Hi", choice });
    respond(receipt); await sendBotMessage(org, id, "Hi", key);
    expect(body()).toEqual({ text: "Hi" });
    respond({ ok: true }); await sendBotQueueItem(org, id, key, 3, more);
    expect(body()).toEqual({ expectedRevision: 3, choice });
    respond({ ok: true }); await sendBotQueueItem(org, id, key, 3);
    expect(body()).toEqual({ expectedRevision: 3 });
    respond({ ok: true }); await retryBotWake(org, id, 7, key, more);
    expect(body()).toEqual({ expectedRevision: 7, retryMessageId: key, choice });
    respond({ ok: true }); await retryBotWake(org, id, 7, key);
    expect(body()).toEqual({ expectedRevision: 7, retryMessageId: key });
  });

  it("reads the models of messages, and never stops at one or at a reason it doesn't know", async () => {
    const choice = { agent: "cursor", model: "default", effort: null, fast: false };
    const queued = (patch: object) => ({ id: randomUUID(), text: "Hi", revision: 1, editing: false, ...patch });
    respond({ nextAfter: null, activity: "idle", lifecycle: "active",
      messages: [{ choice }, { choice: { ...choice, agent: "newer" } }, {}].map((patch, n) => ({ id: `t${n}`, role: "user", text: "Hi", createdAt: new Date().toISOString(), ...patch })),
      queue: [queued({ choice, blockedReason: "model_unavailable" }), queued({ choice: { agent: "newer" }, blockedReason: "newer_reason" }), queued({ choice: null, blockedReason: null }), queued({})] });
    const page = await getBotMessages(org, id);
    expect(page.messages.map((entry) => entry.choice ?? null)).toEqual([choice, null, null]);
    expect(page.queue.map((entry) => [entry.choice ?? null, entry.blockedReason ?? null])).toEqual([[choice, "model_unavailable"], [null, "newer_reason"], [null, null], [null, null]]);
    respond({ modelChange: true, agentChange: true, agents: [] });
    expect(await getBotOptions(org)).toEqual({ modelChange: true, agentChange: true, agents: [] });
  });

  it("reads why a Bot failed and whether it ever ran, and accepts a service that says neither", async () => {
    const page = { messages: [{ id: "t", role: "user", text: "Hi", createdAt: new Date().toISOString(), status: "failed", failureReason: "wake_failed" }],
      nextAfter: null, queue: [], activity: "failed", lifecycle: "active", hasRun: true, failureReason: "wake_failed" };
    respond(page);
    const read = await getBotMessages(org, id);
    expect(read).toMatchObject({ hasRun: true, failureReason: "wake_failed" });
    expect(read.messages[0]).toMatchObject({ status: "failed", failureReason: "wake_failed" });
    // A reason this version doesn't know must not hide the Bot.
    respond({ bot: { ...profileOf(null), hasRun: false, failureReason: "something_newer" } });
    expect(await getBot(org, id)).toMatchObject({ hasRun: false, failureReason: "something_newer" });
    respond({ bot: profileOf(null) });
    const old = await getBot(org, id);
    expect(old.hasRun).toBeUndefined();
    expect(old.failureReason).toBeUndefined();
  });

  it("retains an unconfirmed Stop only on the message the server marks", async () => {
    const message = { id: "request", role: "user", text: "Wait", createdAt: new Date().toISOString(), status: "working" };
    respond({ messages: [{ ...message, stopPending: true }, { ...message, id: "later" }],
      nextAfter: null, queue: [], activity: "working", lifecycle: "active" });
    const read = await getBotMessages(org, id);
    expect(read.messages[0]?.stopPending).toBe(true);
    expect(read.messages[1]).not.toHaveProperty("stopPending");
  });

  it("keeps profile and conversation reads scoped to their destination", async () => {
    respond({ bot: { id: randomUUID() } });
    await expect(getBot(org, id)).rejects.toThrow();
    respond({ messages: [{ role: "tool", text: "private" }], nextAfter: null, queue: [], activity: "idle", lifecycle: "active" });
    await expect(getBotMessages(org, id)).rejects.toThrow();
    await expect(getBot(org, "../invalid")).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(2);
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

  it("names the request on a retry after a failed wake, and never on a plain Recover", async () => {
    respond({ ok: true });
    await retryBotWake(org, id, 7, key);
    expect(request.mock.lastCall?.[0]).toBe(base + "/recover");
    expect(request.mock.lastCall?.[2]).toMatchObject({ method: "POST", body: { expectedRevision: 7, retryMessageId: key } });
    await performBotAction(org, id, "recover", 7);
    expect(request.mock.lastCall?.[2]?.body).toEqual({ expectedRevision: 7 });
  });

  it("asks for one message again by its ID alone, and reads whether the service offers that", async () => {
    const receipt = { id: randomUUID(), ordinal: 4, sentAt: new Date().toISOString() };
    respond({ receipt });
    expect(await retryBotMessage(org, id, key)).toEqual(receipt);
    expect(request.mock.lastCall?.[0]).toBe(`${base}/messages/${key}/retry`);
    expect(request.mock.lastCall?.[2]).toMatchObject({ method: "POST" });
    expect(request.mock.lastCall?.[2]?.body).toEqual({});
    await expect(retryBotMessage(org, id, "../recover")).rejects.toThrow();
    const page = { messages: [], nextAfter: null, queue: [], activity: "failed", lifecycle: "active" };
    // Absent is an older service, which is not the same as none.
    for (const patch of [{}, { retryMessageId: null }, { retryMessageId: key }]) {
      respond({ ...page, ...patch });
      expect((await getBotMessages(org, id)).retryMessageId).toBe(patch.retryMessageId);
    }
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
