import { assert, describe, expect, it, vi } from "vitest";
import { CloudV2HistoryStateSchema, CloudV2MessageRowSchema } from "../cloud-v2-relay";
import {
  WORKSPACE_CLIENT_PROTOCOL, WorkspaceRequestSchema, acceptWorkspaceReply, negotiateWorkspaceSession,
  openWorkspaceReader, type WorkspaceScope, type WorkspaceSession,
} from "../workspace-client";

const local = {
  placement: "local", accountId: null, deviceId: "device", owner: "personal", ownerId: "local",
  projectId: "project", repositoryId: "repo", workspaceId: "workspace", chatId: "chat", accessRevision: "one",
  profileId: "profile",
} as const;
const cloud = {
  placement: "cloud", accountId: "member", deviceId: "mac", owner: "organization", ownerId: crypto.randomUUID(),
  projectId: "project", repositoryId: "repo", workspaceId: crypto.randomUUID(), chatId: "chat", accessRevision: "one",
} as const;
const entry = (msgId: string) => ({ msgId, kind: "tool", payload: '{"extra": "🌱", "result": [1, 2]}', createdAt: 10 });
const opening = { ...entry("first"), kind: "text", payload: '{"role":"user","text":"start"}' };
const session: WorkspaceSession = {
  scope: cloud, connectionId: crypto.randomUUID(), protocol: WORKSPACE_CLIENT_PROTOCOL, version: 1, capabilities: ["transcript"],
};
const channel = { scope: cloud, connectionId: session.connectionId, requestId: crypto.randomUUID() };
const read = { ...channel, method: "transcript", limit: 1 };
const accept = (window: unknown, input: unknown = read) =>
  acceptWorkspaceReply(session, input, { ...channel, result: { method: "transcript", window } });

describe("existing Local and Cloud transcript windows", () => {
  it("keeps the deployed Cloud mirror row and replacement boundaries", () => {
    const largest = { ...entry("x".repeat(256)), kind: "k".repeat(64), payload: "p".repeat(1_000_000) };
    for (const [row, mirror, live] of [
      [largest, true, true], [{ ...largest, msgId: "" }, false, false], [{ ...largest, kind: largest.kind + "x" }, false, false],
      [{ ...largest, payload: largest.payload + "x" }, false, true], [{ ...opening, extra: true }, false, false],
    ] as const) {
      expect(CloudV2MessageRowSchema.safeParse(row).success).toBe(mirror);
      expect(accept({ messages: [row] }).ok).toBe(live);
    }
    for (const [beforeEpoch, valid] of [["0", true], ["01", false], ["9\n", false], ["9223372036854775807", false]] as const) {
      const historyState = { revision: 1, beforeEpoch };
      expect(CloudV2HistoryStateSchema.safeParse(historyState).success).toBe(valid);
      expect(accept({ messages: [], historyState }).ok).toBe(valid);
    }
  });

  it("preserves a live tool result larger than the mirror limit and bounds the total UTF-8 payload", () => {
    const large = { ...entry("large"), payload: "🌱".repeat(5 * 1024 * 256) };
    expect(CloudV2MessageRowSchema.safeParse(large).success).toBe(false);
    const result = accept({ messages: [large] });
    assert(result.ok && result.value.method === "transcript");
    expect(result.value.window.messages[0]!.payload).toEqual(large.payload);
    const messages = [large, { ...large, msgId: "b" }, { ...large, msgId: "c" }];
    expect(accept({ messages }).ok).toBe(true);
    expect(accept({ messages, turnOpening: { ...large, msgId: "d" } })).toEqual({ ok: false, code: "invalid-frame" });
  });

  it("keeps shared Cloud senders with the matching rows and the separate turn opening", () => {
    const known = { userId: crypto.randomUUID() };
    const window = {
      messages: [{ ...opening, msgId: "next" }, entry("tool")], turnOpening: opening,
      senders: { first: known, next: null },
    };
    expect(accept(window)).toEqual({ ok: true, value: { method: "transcript", window } });
    for (const senders of [{ unrelated: known }, { first: { userId: "" } }, { next: { ...known, other: true } }])
      expect(accept({ ...window, senders })).toEqual({ ok: false, code: "invalid-frame" });
    expect(acceptWorkspaceReply({ ...session, scope: local }, { ...read, scope: local },
      { ...channel, scope: local, result: { method: "transcript", window } })).toEqual({ ok: false, code: "invalid-frame" });
  });

  it("preserves sender keys that are also object property names", () => {
    const ids = ["__proto__", "constructor", "toString"];
    const senders = Object.fromEntries(ids.map(id => [id, { userId: crypto.randomUUID() }]));
    const messages = ids.map(msgId => ({ ...opening, msgId }));
    const delivered = accept({ messages, senders });
    assert(delivered.ok && delivered.value.method === "transcript");
    expect(Object.entries(delivered.value.window.senders!)).toEqual(Object.entries(senders));
    expect(accept({ messages, senders: [] })).toEqual({ ok: false, code: "invalid-frame" });
    expect(accept({ messages: messages.slice(1), senders })).toEqual({ ok: false, code: "invalid-frame" });
  });

  it.each([local, cloud] as WorkspaceScope[])("preserves a $placement opening, opaque payload and contiguous page separately", async scope => {
    const window = {
      turnOpening: opening, messages: [entry("next:2"), entry("last:3")],
      ...(scope.placement === "cloud" ? { messageFeed: { epoch: "feed", sequence: 7 }, historyState: { revision: 2, beforeEpoch: "1" } } : {}),
    };
    const opened = await openWorkspaceReader({
      async connect(hello) {
        const accepted = negotiateWorkspaceSession(hello, scope, ["transcript"]);
        assert(accepted.ok);
        return accepted.value;
      },
      async request({ connectionId, requestId }) {
        return { scope, connectionId, requestId, result: { method: "transcript", window } };
      },
      close() {},
    }, scope, ["transcript"]);
    assert(opened.ok);
    expect(await opened.value.read({ method: "transcript", limit: 1 }))
      .toEqual({ ok: true, value: { method: "transcript", window } });
    opened.value.close();
  });

  it("does not request a transcript from a peer with only text history", async () => {
    const request = vi.fn();
    const opened = await openWorkspaceReader({
      async connect(hello) {
        const welcome = negotiateWorkspaceSession(hello, cloud, ["history"]);
        assert(welcome.ok);
        return welcome.value;
      },
      request, close() {},
    }, cloud, ["history", "transcript"]);
    assert(opened.ok);
    expect(opened.value.capabilities).toEqual(["history"]);
    expect(await opened.value.read({ method: "transcript", limit: 1 })).toEqual({ ok: false, code: "unsupported" });
    expect(request).not.toHaveBeenCalled();
    opened.value.close();
  });

  it("requires older pages to progress from a message ID and respect the requested size", () => {
    const older = { ...read, beforeMsgId: "cursor:5" };
    expect(accept({ messages: [entry("earlier:4")] }, older).ok).toBe(true);
    expect(accept({ messages: [] }, older).ok).toBe(true);
    for (const window of [
      { messages: [entry("cursor:5")] }, { messages: [entry("one"), entry("two")] },
      { messages: [entry("one")], turnOpening: opening }, { messages: [], messageFeed: { epoch: "e", sequence: 9 } },
    ]) expect(accept(window, older)).toEqual({ ok: false, code: "invalid-frame" });
    for (const invalid of [{ limit: 0 }, { limit: 1001 }, { beforeMsgId: "" }, { before: 1 }])
      expect(WorkspaceRequestSchema.safeParse({ ...read, ...invalid }).success).toBe(false);
  });

  it("does not silently trim, merge or coerce the original rows", () => {
    const max = Array.from({ length: 1000 }, (_, i) => entry(String(i)));
    expect(accept({ messages: max, turnOpening: opening }).ok).toBe(true);
    for (const window of [
      { messages: [...max, entry("overflow")] }, { messages: [opening], turnOpening: opening },
      { messages: [], turnOpening: opening }, { messages: [entry("same"), entry("same")] },
      { messages: [{ ...opening, payload: { text: "not serialized" } }] },
      { messages: [entry("one")], historyState: { revision: -1 } },
      { messages: [entry("one")], unknownMetadata: 1 },
    ]) expect(accept(window)).toEqual({ ok: false, code: "invalid-frame" });
  });
});
