import { describe, expect, it, vi } from "vitest";
import { executeWorkspaceTool, type WorkspaceBackend } from "../workspace-tools";

describe.each(["local", "cloud"] as const)("%s workspace tools", placement => {
  const backend = (writable = true): WorkspaceBackend => ({
    placement, writable, sessionId: "s",
    run: vi.fn(async () => ({ sessionId: "t", messageId: "m", delivery: "queued" })),
  });

  it("discovers typed operations with placement, permissions and presentation before a call", async () => {
    const host = backend(false);
    const result = await executeWorkspaceTool(host, { operation: "catalog", input: { name: "message.send" } });
    expect(result).toMatchObject({ ok: true, version: 1, placement, data: { operations: [{
      name: "message.send", writable: true, available: false, requestId: true, presentation: "message",
      inputSchema: { type: "object", additionalProperties: false }, outputSchema: { type: "object" },
    }] } });
    expect(host.run).not.toHaveBeenCalled();
  });

  it("validates the entire request and refuses forged authority and unsupported delivery before I/O", async () => {
    const host = backend();
    const send = { operation: "message.send", input: { sessionId: "t", text: "hello" }, requestId: "first" };
    for (const raw of [
      { ...send, version: 2 }, { ...send, operation: "__proto__" }, { ...send, requestId: undefined },
      { ...send, owner: "another" }, { ...send, input: { ...send.input, actor: "user" } },
      { ...send, input: { ...send.input, sessionId: ".." } }, { ...send, input: { ...send.input, text: " " } },
      { ...send, input: { ...send.input, delivery: placement === "cloud" ? "steer" : "steer_or_queue" } },
    ]) expect(await executeWorkspaceTool(host, raw)).toMatchObject({ ok: false });
    expect(await executeWorkspaceTool(backend(false), send)).toMatchObject({ ok: false, error: { code: "MODE_FORBIDS" } });
    expect(host.run).not.toHaveBeenCalled();
    expect(await executeWorkspaceTool(host, send)).toMatchObject({ ok: true, placement, data: { messageId: "m", delivery: "queued" } });
    expect(host.run).toHaveBeenCalledTimes(1);
  });

  it("fails closed on an invalid backend receipt and never echoes raw provider errors", async () => {
    const host = backend();
    host.run = vi.fn().mockResolvedValueOnce({ messageId: "bad" }).mockRejectedValueOnce(Error("private body"));
    for (const _ of [1, 2]) {
      const result = await executeWorkspaceTool(host, { operation: "session.status", input: { sessionId: "t" } });
      expect(result.ok).toBe(false);
      expect(JSON.stringify(result)).not.toContain("private body");
    }
  });
});

it("makes the input and result schema of every operation discoverable", async () => {
  const host: WorkspaceBackend = { placement: "local", writable: true, run: vi.fn() };
  const response = await executeWorkspaceTool(host, { operation: "catalog" });
  if (!response.ok || !("operations" in response.data)) throw new Error("missing catalog");
  for (const { name } of response.data.operations) {
    const described = await executeWorkspaceTool(host, { operation: "catalog", input: { name } });
    expect(described, name).toMatchObject({ ok: true, data: { operations: [{ name, inputSchema: { type: "object" }, outputSchema: { type: "object" } }] } });
  }
  expect(host.run).not.toHaveBeenCalled();
});

it("refuses a send before reading the source when the Cloud worker lacks prompt delivery", async () => {
  const host: WorkspaceBackend = { placement: "cloud", promptDelivery: false, writable: true, run: vi.fn() };
  const request = { operation: "message.forward", requestId: "forward",
    input: { sessionId: "child", sourceSessionId: "parent", messageId: "m" } };
  expect(await executeWorkspaceTool(host, request)).toMatchObject({ ok: false, error: { code: "UNAVAILABLE" } });
  expect(host.run).not.toHaveBeenCalled();
});

it("never forwards a truncated or mismatched message or data after cancellation", async () => {
  const controller = new AbortController();
  const row = { messageId: "m", text: "Original", role: "user", createdAt: 1, senderSessionId: null, truncated: false };
  const request = { operation: "message.forward", requestId: "id", input: { sourceSessionId: "one", messageId: "m", sessionId: "two" } };
  for (const update of [{ truncated: true }, { messageId: "other" }, {}]) {
    const run = vi.fn(async () => {
      if (!Object.keys(update).length) controller.abort();
      return { ...row, ...update };
    });
    const result = await executeWorkspaceTool({ placement: "cloud", writable: true, run }, request, controller.signal);
    expect(result.ok).toBe(false);
    expect(run).toHaveBeenCalledTimes(1);
  }
});
