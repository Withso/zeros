import { assert, describe, expect, it } from "vitest";
import {
  WORKSPACE_CLIENT_PROTOCOL, acceptWorkspaceReply, acceptWorkspaceSession, checkWorkspaceRequest,
  negotiateWorkspaceSession, workspaceScopeKey, type RemotePromptQueue, type WorkspaceCapability, type WorkspaceClientTransport,
  type WorkspaceHello, type WorkspaceReply, type WorkspaceRequest, type WorkspaceScope, type WorkspaceSession,
} from "../workspace-client";

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const remote = {
  placement: "remote", accountId: "viewer", deviceId: uuid(1), owner: "personal", ownerId: "owner",
  projectId: "project", repositoryId: "repo", workspaceId: uuid(2), chatId: "chat", accessRevision: "rev1",
  hostId: uuid(3), profileId: uuid(4), pairingId: uuid(5), grantEpoch: 1, bindingGeneration: 1,
} as const;
const capabilities: WorkspaceCapability[] = ["view", "history", "pending", "answer", "replay", "snapshot", "prompt", "status"];
const cursor = { scope: remote, streamId: "before", sequence: 8 };
const ask = { permissionId: "edit", turnId: "first", resolverEpoch: 1, expiresAt: 500 };

type Result = WorkspaceReply["result"];

function attach(scope: WorkspaceScope, connectionId: string, ...replies: (Result | Promise<Result>)[]) {
  return attachOffering(capabilities, scope, connectionId, ...replies);
}

async function attachOffering(
  offered: WorkspaceCapability[], scope: WorkspaceScope, connectionId: string, ...replies: (Result | Promise<Result>)[]
) {
  const channel = { scope, connectionId };
  const hello: WorkspaceHello = { ...channel, protocol: WORKSPACE_CLIENT_PROTOCOL, versions: [1], capabilities: offered };
  const sent: WorkspaceRequest[] = [];
  let current: WorkspaceSession | null = null;
  const transport: WorkspaceClientTransport = {
    async connect(offer) {
      const session = negotiateWorkspaceSession(offer, scope, capabilities);
      assert(session.ok);
      return session.value;
    },
    async request(request) {
      assert(current);
      const checked = checkWorkspaceRequest(current, request, 100, { scope, ...ask });
      assert(checked.ok);
      sent.push(checked.value);
      const result = await replies.shift();
      assert(result);
      return { ...channel, requestId: request.requestId, result };
    },
    close() { current = null; },
  };
  const accepted = acceptWorkspaceSession(hello, await transport.connect(hello));
  assert(accepted.ok);
  current = accepted.value;
  return {
    channel, sent, transport, session: accepted.value,
    async exchange(request: WorkspaceRequest) {
      const reply = await transport.request(request);
      return acceptWorkspaceReply(current, request, reply);
    },
  };
}

describe("a suspended workspace client", () => {
  it("replaces a cached approval from a fresh snapshot after the event stream restarts", async () => {
    const first = await attach(remote, uuid(10), { method: "pending", permissions: [ask] });
    const pending = await first.exchange({ ...first.channel, requestId: uuid(11), method: "pending" });
    assert(pending.ok && pending.value.method === "pending");
    const [cached] = pending.value.permissions;
    first.transport.close();

    const refreshed = { ...ask, turnId: "second" };
    const resumed = await attach(remote, uuid(12),
      { method: "replay", streamId: "after", events: [], hasMore: false },
      { method: "snapshot", view: { revision: "new", state: "needs-answer" }, messages: [], before: null,
        cursor: { scope: remote, streamId: "after", sequence: 2 }, permissions: [refreshed] },
      { method: "replay", streamId: "after", events: [{ sequence: 3, type: "permissions-changed" }], hasMore: false },
    );
    const replay = { ...resumed.channel, method: "replay", limit: 10, cursor, requestId: uuid(13) } as const;
    expect(await resumed.exchange(replay)).toEqual({ ok: false, code: "resync-required" });
    const snapshot = await resumed.exchange({ ...resumed.channel, requestId: uuid(14), method: "snapshot" });
    assert(snapshot.ok && snapshot.value.method === "snapshot");
    const [permission] = snapshot.value.permissions;
    const live = { scope: remote, ...refreshed };
    const answer = { ...resumed.channel, method: "answer", decision: "allow-once", operationId: uuid(15), requestId: uuid(16) } as const;
    expect(checkWorkspaceRequest(resumed.session, { ...answer, permission: cached }, 200, live))
      .toEqual({ ok: false, code: "stale-request" });
    expect(checkWorkspaceRequest(resumed.session, { ...answer, permission }, 200, live).ok).toBe(true);
    expect(await resumed.exchange({ ...replay, requestId: uuid(17), cursor: snapshot.value.cursor }))
      .toMatchObject({ ok: true, value: { method: "replay", events: [{ sequence: 3 }] } });
    expect(resumed.sent.map(request => request.method)).toEqual(["replay", "snapshot", "replay"]);
    resumed.transport.close();
  });

  it("checks the original operation after losing its acknowledgement without sending the prompt again", async () => {
    const draft = { operationId: uuid(20), text: "Check the edit" };
    const cancelled = { operationId: uuid(25), text: "Cancel this one" };
    const owner = workspaceScopeKey(remote);
    const unsent = new Map([draft, cancelled].map(item => [item.operationId, item]));
    const uncertain = new Map<string, typeof draft>();
    const queue: Pick<RemotePromptQueue, "cancelUnsent" | "claimUnsent"> = {
      async cancelUnsent(scope, id) { return workspaceScopeKey(scope) === owner && unsent.delete(id); },
      async claimUnsent(scope, id) {
        const item = unsent.get(id);
        if (!item || workspaceScopeKey(scope) !== owner) return null;
        uncertain.set(id, item);
        unsent.delete(id);
        return item;
      },
    };
    expect(await queue.cancelUnsent(remote, cancelled.operationId)).toBe(true);
    expect(await queue.claimUnsent({ ...remote, deviceId: uuid(26) }, draft.operationId)).toBeNull();
    const { operationId } = draft;
    const first = await attach(remote, uuid(21), { method: "prompt", operationId, state: "accepted" });
    expect(await queue.claimUnsent(remote, cancelled.operationId)).toBeNull();
    const claimed = await queue.claimUnsent(remote, draft.operationId);
    assert(claimed);
    const prompt = { ...first.channel, method: "prompt", ...claimed, requestId: uuid(22) } as const;
    const acknowledgement = first.exchange(prompt);
    expect(first.sent).toEqual([prompt]);
    first.transport.close();
    expect(await acknowledgement).toEqual({ ok: false, code: "stale-connection" });

    const resumed = await attach(remote, uuid(23), { method: "status", operationId, state: "succeeded" });
    expect(await queue.claimUnsent(remote, operationId)).toBeNull();
    const [original] = uncertain.values();
    const status = { ...resumed.channel, method: "status", operationId: original.operationId, requestId: uuid(24) } as const;
    expect(await resumed.exchange(status)).toEqual({ ok: true, value: { method: "status", operationId, state: "succeeded" } });
    expect([...first.sent, ...resumed.sent]).toEqual([prompt, status]);
    resumed.transport.close();
  });

  it("answers a permission only when a lost acknowledgement can be checked after resuming", async () => {
    const operationId = uuid(50);
    const decision = { method: "answer", operationId, permission: ask, decision: "allow-once" } as const;
    const narrow = await attachOffering(["pending", "answer"], remote, uuid(51));
    expect(narrow.session.capabilities).toEqual(["pending"]);
    expect(checkWorkspaceRequest(narrow.session, { ...narrow.channel, ...decision, requestId: uuid(52) }, 100, { scope: remote, ...ask }))
      .toEqual({ ok: false, code: "unsupported" });
    narrow.transport.close();

    const first = await attach(remote, uuid(53), { method: "answer", operationId, state: "accepted" });
    const answer = { ...first.channel, ...decision, requestId: uuid(54) };
    const acknowledgement = first.exchange(answer);
    first.transport.close();
    expect(await acknowledgement).toEqual({ ok: false, code: "stale-connection" });

    const resumed = await attach(remote, uuid(55), { method: "status", operationId, state: "succeeded" });
    const status = { ...resumed.channel, method: "status", operationId, requestId: uuid(56) } as const;
    expect(await resumed.exchange(status)).toEqual({ ok: true, value: { method: "status", operationId, state: "succeeded" } });
    expect([...narrow.sent, ...first.sent, ...resumed.sent]).toEqual([answer, status]);
    resumed.transport.close();
  });

  it("drops pending content after revocation and keeps the old cursor and answer off another device or grant", async () => {
    let release!: (result: Result) => void;
    const held = new Promise<Result>(resolve => { release = resolve; });
    const first = await attach(remote, uuid(30), held, { method: "error", code: "revoked" });
    const pending = { ...first.channel, requestId: uuid(31), method: "pending" } as const;
    const delayed = first.transport.request(pending);
    expect(await first.exchange({ ...first.channel, requestId: uuid(32), method: "snapshot" }))
      .toEqual({ ok: false, code: "revoked" });
    first.transport.close();

    release({ method: "pending", permissions: [ask] });
    const scopes = [{ ...remote, deviceId: uuid(33) }, { ...remote, accessRevision: "rev2" }, { ...remote, grantEpoch: 2 }];
    for (const [index, scope] of scopes.entries()) {
      const resumed = await attach(scope, uuid(40 + index));
      expect(acceptWorkspaceReply(resumed.session, pending, await delayed)).toEqual({ ok: false, code: "scope-changed" });
      expect(checkWorkspaceRequest(resumed.session, { ...resumed.channel, requestId: uuid(35), method: "replay", cursor, limit: 1 }, 100))
        .toEqual({ ok: false, code: "scope-changed" });
      const answer = { ...resumed.channel, method: "answer", requestId: uuid(36), operationId: uuid(37), permission: ask, decision: "deny" };
      expect(checkWorkspaceRequest(resumed.session, answer, 100, { scope: remote, ...ask }))
        .toEqual({ ok: false, code: "stale-request" });
      expect(resumed.sent).toEqual([]);
      resumed.transport.close();
    }
  });
});
