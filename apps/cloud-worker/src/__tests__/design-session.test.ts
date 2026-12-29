import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { DESIGN_LIMITS, type DesignReply } from "@zeros/protocol/cloud-design";
import { DESIGN_ENGINE_LIMITS, type DesignEngineReply } from "@zeros/protocol/cloud-design-engine";
import { DesignSession, type DesignEngineHandler } from "../design";
import { WORKSPACE_ID } from "./worker-fixtures";

const params = { workspaceId: WORKSPACE_ID, repository: "owner/repo", directory: "Design", directoryId: "design_test", frameId: "home" };
const read = () => ({ type: "WORKSPACE_REQUEST", id: randomUUID(), op: "design.source.read", params });
const source = { revision: "a".repeat(64), source: "private" };

it("rejects malformed targets, traversal, unguarded writes and oversized input before host access", () => {
  for (const invalid of [
    ...["..", "/root", "a/../b", ".git", "a/.zeros", "D:\\folder"].map(directory => ({ ...read(), params: { ...params, directory } })),
    { ...read(), params: { ...params, workspaceId: randomUUID() } }, { ...read(), params: { ...params, path: "other" } },
    { ...read(), op: "design.source.write", params: { ...params, source: "private" } },
    { ...read(), op: "design.source.write", params: { ...params, repository: undefined, expectedRevision: source.revision, source: "private" } },
    { ...read(), op: "design.source.write", params: { ...params, expectedRevision: source.revision, source: "\ud800" } },
    { ...read(), op: "design.source.write", params: { ...params, expectedRevision: source.revision, source: "x".repeat(DESIGN_LIMITS.source + 1) } },
  ]) {
    const refuse = vi.fn(), handler = vi.fn();
    new DesignSession(WORKSPACE_ID, handler, () => true, vi.fn(), refuse).receive(invalid);
    expect(refuse).toHaveBeenCalledOnce();
    expect(handler).not.toHaveBeenCalled();
  }
});

it("bounds concurrent work and discards late results after cancellation or loss of authority", async () => {
  let authorized = true;
  const replies: (DesignReply | DesignEngineReply)[] = [];
  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const live: (() => boolean)[] = [];
  const session = new DesignSession(WORKSPACE_ID, async (_, current) => {
    live.push(current);
    await barrier;
    return source;
  }, () => authorized, async reply => { replies.push(reply); return true; }, vi.fn());
  const first = read();
  session.receive(first);
  for (let i = 1; i < DESIGN_LIMITS.pending; i++) session.receive(read());
  const overflow = read();
  session.receive(overflow);
  expect(live).toHaveLength(DESIGN_LIMITS.pending);
  session.receive({ type: "DESIGN_CANCEL", id: first.id });
  expect(live[0]!()).toBe(false);
  expect(live[1]!()).toBe(true);
  authorized = false;
  release();
  await new Promise(resolve => setImmediate(resolve));
  expect(replies).toEqual([{ type: "WORKSPACE_ERROR", requestId: overflow.id, code: "busy" }]);
});

it("never returns a worker exception or file path to the desktop", async () => {
  const send = vi.fn(async () => true);
  const session = new DesignSession(WORKSPACE_ID, async () => { throw new Error("/private/file"); }, () => true, send, vi.fn());
  const frame = read();
  session.receive(frame);
  await vi.waitFor(() => expect(send).toHaveBeenCalledWith({ type: "WORKSPACE_ERROR", requestId: frame.id, code: "unavailable" }));
});

describe("the desktop Design engine's requests (direct-design-engine-v1)", () => {
  const organizationId = "11111111-1111-4111-8111-111111111111";
  const key = `cloud://${organizationId}/${WORKSPACE_ID}`;
  const engineRead = (workspaceId = key, op = "design.snapshot") => ({ type: "DESIGN_ENGINE_REQUEST", id: randomUUID(), op, params: { workspaceId } });
  const session = (engine: DesignEngineHandler, send = vi.fn(async (_reply: DesignReply | DesignEngineReply) => true), refuse = vi.fn()) =>
    ({ send, refuse, session: new DesignSession(WORKSPACE_ID, vi.fn(), () => true, send, refuse, engine, organizationId, { id: "client", authority: "[]" }) });

  it("answers this workspace's checkouts with the engine's result", async () => {
    const engine = vi.fn<DesignEngineHandler>(async () => ({ snapshot: { directoryId: "design_a" } }));
    const { send, session: s } = session(engine);
    const frame = engineRead();
    s.receive(frame);
    s.receive({ ...engineRead(`${key}/api`), id: randomUUID() });
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    expect(send).toHaveBeenCalledWith({ type: "DESIGN_ENGINE_RESPONSE", requestId: frame.id, result: { snapshot: { directoryId: "design_a" } } });
    expect(engine.mock.calls[0]?.[3]).toEqual({ id: "client", authority: "[]" });
  });

  it("refuses another workspace's or organization's key, a non-Design operation, and an engine-less session, before the engine", () => {
    const engine = vi.fn<DesignEngineHandler>(async () => null);
    for (const frame of [engineRead(`cloud://${organizationId}/${randomUUID()}`), engineRead(`cloud://${randomUUID()}/${WORKSPACE_ID}`),
      engineRead(key, "git.status"), engineRead("/repo"), { ...engineRead(), extra: 1 }]) {
      const { refuse, session: s } = session(engine);
      s.receive(frame);
      expect(refuse).toHaveBeenCalledOnce();
    }
    // Without the workspace's organization, a key cannot be checked.
    const refuse = vi.fn();
    new DesignSession(WORKSPACE_ID, vi.fn(), () => true, vi.fn(async () => true), refuse, engine).receive(engineRead());
    expect(refuse).toHaveBeenCalledOnce();
    expect(engine).not.toHaveBeenCalled();
  });

  it("reports the engine's error code, message and remediation, and WORKSPACE_OP_FAILED for anything else", async () => {
    const coded = Object.assign(new Error("Resolve the conflict."), { code: "VALIDATION_FAILED", remediation: "Open Changes." });
    for (const [error, expected] of [
      [coded, { code: "VALIDATION_FAILED", message: "Resolve the conflict.", remediation: "Open Changes." }],
      [Object.assign(new Error("odd"), { code: "lowercase code" }), { code: "WORKSPACE_OP_FAILED", message: "odd" }],
      ["thrown text", { code: "WORKSPACE_OP_FAILED", message: "thrown text" }],
    ] as const) {
      const { send, session: s } = session(async () => { throw error; });
      const frame = engineRead();
      s.receive(frame);
      await vi.waitFor(() => expect(send).toHaveBeenCalledWith({ type: "DESIGN_ENGINE_ERROR", requestId: frame.id, ...expected }));
    }
  });

  it("answers busy past the engine's pending limit and drops a cancelled request's reply", async () => {
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const { send, session: s } = session(async () => { await barrier; return { ok: true }; });
    const frames = Array.from({ length: DESIGN_ENGINE_LIMITS.pending + 1 }, () => engineRead());
    for (const frame of frames) s.receive(frame);
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith({ type: "DESIGN_ENGINE_ERROR", requestId: frames.at(-1)!.id, code: "DESIGN_BUSY",
      message: "Design is busy. Try again." }));
    s.receive({ type: "DESIGN_CANCEL", id: frames[0]!.id });
    release();
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(DESIGN_ENGINE_LIMITS.pending));
    expect(send.mock.calls.map(([reply]) => reply.requestId)).not.toContain(frames[0]!.id);
  });
});
