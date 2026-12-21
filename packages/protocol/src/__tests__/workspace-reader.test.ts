import { assert, describe, expect, it, vi } from "vitest";
import { negotiateWorkspaceSession, openWorkspaceReader, type WorkspaceClientTransport, type WorkspaceRequest, type WorkspaceScope } from "../workspace-client";

const common = {
  accountId: "viewer", owner: "personal", ownerId: crypto.randomUUID(), projectId: "p", deviceId: crypto.randomUUID(),
  repositoryId: "repo", workspaceId: crypto.randomUUID(), chatId: crypto.randomUUID(), accessRevision: "r1",
} as const;
const local = { ...common, placement: "local", profileId: "local" } as const;
const cloud = { ...common, placement: "cloud" } as const;
const remote = {
  ...common, placement: "remote", profileId: crypto.randomUUID(), hostId: crypto.randomUUID(),
  pairingId: crypto.randomUUID(), grantEpoch: 1, bindingGeneration: 1,
} as const;
const scopes: WorkspaceScope[] = [
  { ...local, accountId: null }, { ...local, owner: "organization" }, cloud, { ...cloud, owner: "organization" }, remote,
];

function fixture(scope: WorkspaceScope) {
  const seen: WorkspaceRequest[] = [];
  const transport: WorkspaceClientTransport = {
    async connect(hello) {
      const negotiated = negotiateWorkspaceSession(hello, scope, ["pending", "answer", "prompt", "status"]);
      assert(negotiated.ok);
      return negotiated.value;
    },
    async request(request) {
      seen.push(request);
      return reply(request);
    },
    close: vi.fn(),
  };
  return { transport, seen };
}

function reply({ scope, connectionId, requestId }: WorkspaceRequest) {
  return { scope, connectionId, requestId, result: { method: "pending", permissions: [] } };
}

describe("a portable read connection", () => {
  it.each(scopes)("negotiates a narrow $placement read for $owner and sends only supported reads", async scope => {
    const { transport, seen } = fixture(scope);
    const opened = await openWorkspaceReader(transport, scope, ["pending", "runtime"]);
    assert(opened.ok);
    const reader = opened.value;
    expect(reader.capabilities).toEqual(["pending"]);
    expect(await reader.read({ method: "pending" })).toEqual({ ok: true, value: { method: "pending", permissions: [] } });
    expect(await reader.read({ method: "runtime" })).toEqual({ ok: false, code: "unsupported" });
    expect(await reader.read({ method: "prompt", operationId: crypto.randomUUID(), text: "no" } as never)).toMatchObject({ ok: false });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.scope).toEqual(scope);
    reader.close();
    expect(await reader.read({ method: "pending" })).toEqual({ ok: false, code: "stale-connection" });
    expect(transport.close).toHaveBeenCalledTimes(1);
  });

  it("refuses an untyped request to negotiate a write", async () => {
    const { transport, seen } = fixture(remote);
    const connect = vi.spyOn(transport, "connect");
    expect(await openWorkspaceReader(transport, remote, ["prompt" as never, "status"])).toMatchObject({ ok: false });
    expect(connect).not.toHaveBeenCalled();
    expect(transport.close).toHaveBeenCalledTimes(1);
    expect(seen).toEqual([]);
  });

  it("does not reopen or forward data after a connection fails to close cleanly", async () => {
    const { transport } = fixture(cloud);
    transport.close = vi.fn(() => { throw new Error("closed socket"); });
    transport.request = vi.fn(async () => { throw new Error("failed read"); });
    const opened = await openWorkspaceReader(transport, cloud, ["pending"]);
    assert(opened.ok);
    expect(await opened.value.read({ method: "pending" })).toEqual({ ok: false, code: "offline" });
    expect(await opened.value.read({ method: "pending" })).toEqual({ ok: false, code: "stale-connection" });
    expect(transport.request).toHaveBeenCalledTimes(1);
    expect(transport.close).toHaveBeenCalledTimes(1);
  });

  it("rejects a substituted destination during negotiation and releases the channel", async () => {
    const { transport } = fixture(remote);
    transport.connect = async hello => ({
      protocol: hello.protocol, scope: { ...hello.scope, projectId: "other" },
      connectionId: hello.connectionId, capabilities: ["pending"], version: 1,
    });
    expect(await openWorkspaceReader(transport, remote, ["pending"])).toEqual({ ok: false, code: "scope-changed" });
    expect(transport.close).toHaveBeenCalledTimes(1);
  });

  it("never sends another account's envelope, cursor or operation ID to a new reader", async () => {
    const { transport, seen } = fixture(cloud);
    const opened = await openWorkspaceReader(transport, cloud, ["pending", "status"]);
    assert(opened.ok);
    const operationId = crypto.randomUUID();
    const previous: WorkspaceRequest = {
      scope: { ...cloud, accountId: "other" }, connectionId: crypto.randomUUID(), requestId: crypto.randomUUID(),
      method: "status", operationId,
    };
    for (const retained of [
      previous, { scope: previous.scope, method: "pending" }, { requestId: previous.requestId, method: "pending" },
      { connectionId: previous.connectionId, method: "pending" },
      { ...previous, method: "history", limit: 1, before: "old" },
    ]) {
      expect(await opened.value.read(retained as never)).toEqual({ ok: false, code: "invalid-frame" });
    }
    expect(seen).toEqual([]);
    opened.value.close();
  });

  it("retires immediately even if transport cleanup rejects asynchronously", async () => {
    const { transport } = fixture(cloud);
    let closes = 0;
    transport.close = async () => { closes++; throw new Error("already closed"); };
    transport.request = () => new Promise(() => {});
    const life = new AbortController();
    const opened = await openWorkspaceReader(transport, cloud, ["pending"], life.signal);
    assert(opened.ok);
    const held = opened.value.read({ method: "pending" });
    life.abort();
    expect(await held).toEqual({ ok: false, code: "stale-connection" });
    opened.value.close();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(closes).toBe(1);
  });

  it("separates simultaneous reads and a replacement connection for the same chat", async () => {
    const first = fixture(remote);
    const opened = await openWorkspaceReader(first.transport, remote, ["pending"]);
    assert(opened.ok);
    await Promise.all([opened.value.read({ method: "pending" }), opened.value.read({ method: "pending" })]);
    const [a, b] = first.seen;
    expect(a!.requestId).not.toEqual(b!.requestId);
    first.transport.request = async () => reply(a!);
    expect(await opened.value.read({ method: "pending" })).toEqual({ ok: false, code: "stale-request" });
    opened.value.close();

    const next = fixture(remote);
    next.transport.request = async request => ({ ...reply(request), connectionId: a!.connectionId });
    const newSession = await openWorkspaceReader(next.transport, remote, ["pending"]);
    assert(newSession.ok);
    expect(await newSession.value.read({ method: "pending" })).toEqual({ ok: false, code: "stale-connection" });
    expect(next.transport.close).toHaveBeenCalledTimes(1);
  });

  it.each(["connect", "request"] as const)("resolves a suspended %s even if the transport never settles", async stage => {
    const { transport } = fixture(cloud);
    transport[stage] = () => new Promise(() => {});
    const life = new AbortController();
    const opening = openWorkspaceReader(transport, cloud, ["pending"], life.signal);
    const reading = async () => {
      const opened = await opening;
      assert(opened.ok);
      const result = opened.value.read({ method: "pending" });
      life.abort();
      return result;
    };
    if (stage === "connect") life.abort();
    expect(await (stage === "connect" ? opening : reading())).toEqual({ ok: false, code: "stale-connection" });
    expect(transport.close).toHaveBeenCalledTimes(1);
  });

  it("closes concurrent reads on revocation and does not forward a late result", async () => {
    const { transport } = fixture(remote);
    const opened = await openWorkspaceReader(transport, remote, ["pending"]);
    assert(opened.ok);
    let release!: () => void;
    transport.request = request => new Promise(resolve => { release = () => resolve(reply(request)); });
    const held = opened.value.read({ method: "pending" });
    transport.request = async request => ({ ...reply(request), result: { method: "error", code: "revoked" } });
    expect(await opened.value.read({ method: "pending" })).toEqual({ ok: false, code: "revoked" });
    release();
    expect(await held).toEqual({ ok: false, code: "stale-connection" });
    expect(transport.close).toHaveBeenCalledTimes(1);
  });

  it("keeps the original scope and request identity across transport callbacks", async () => {
    const { transport } = fixture(remote);
    transport.request = async request => {
      request.scope.accessRevision = "other";
      return reply(request);
    };
    const opened = await openWorkspaceReader(transport, remote, ["pending"]);
    assert(opened.ok);
    expect(await opened.value.read({ method: "pending" })).toEqual({ ok: false, code: "scope-changed" });
    expect(remote.accessRevision).toEqual("r1");
    expect(transport.close).toHaveBeenCalledTimes(1);
  });
});
