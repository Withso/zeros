import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { DESIGN_LIMITS, type DesignReply } from "@zeros/protocol/cloud-design";
import { DesignSession } from "../design";
import { WORKSPACE_ID } from "./worker-fixtures";

const params = { workspaceId: WORKSPACE_ID, repository: "owner/repo", directory: "Design", directoryId: "design_test", frameId: "home" };
const read = () => ({ type: "WORKSPACE_REQUEST", id: randomUUID(), op: "design.source.read", params });
const source = { revision: "a".repeat(64), source: "private" };

it("rejects malformed targets, traversal, unguarded writes and oversized input before host access", () => {
  for (const invalid of [
    ...["..", "/root", "a/../b", ".git", "a/.zeros", "D:\\folder"].map(directory => ({ ...read(), params: { ...params, directory } })),
    { ...read(), params: { ...params, workspaceId: randomUUID() } }, { ...read(), params: { ...params, path: "other" } },
    { ...read(), op: "design.source.write", params: { ...params, source: "private" } },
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
  const replies: DesignReply[] = [];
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
