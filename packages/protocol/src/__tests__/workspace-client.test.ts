import { describe, expect, it } from "vitest";
import { parseBridgeMessage } from "../schemas";
import { isCompatible, PROTOCOL_VERSION } from "../version";
import { admitRemoteHello, REMOTE_PROTOCOL } from "../remote-host";
import {
  WORKSPACE_CLIENT_PROTOCOL, WorkspaceHelloSchema, WorkspaceNotificationSchema,
  WorkspaceRequestSchema, WorkspaceScopeSchema, acceptWorkspaceReply, acceptWorkspaceSession,
  checkWorkspaceRequest, negotiateWorkspaceSession, workspaceScopeKey,
  type WorkspaceCapability, type WorkspaceScope,
} from "../workspace-client";

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const common = {
  accountId: "viewer", deviceId: uuid(1), owner: "personal", ownerId: uuid(2),
  projectId: "project", repositoryId: "repo", workspaceId: uuid(3), chatId: "chat", accessRevision: "rev1",
} as const;
const local = { ...common, placement: "local", profileId: uuid(4) } as const;
const cloud = { ...common, placement: "cloud" } as const;
const remote = {
  ...common, placement: "remote", profileId: uuid(4), hostId: uuid(5), pairingId: uuid(6),
  grantEpoch: 1, bindingGeneration: 1,
} as const;
const placements: WorkspaceScope[] = [
  local, { ...local, accountId: null }, { ...local, owner: "organization" },
  cloud, { ...cloud, owner: "organization" }, remote, { ...remote, profileId: uuid(7) },
];
const capabilities: WorkspaceCapability[] = ["view", "history", "snapshot", "replay", "pending", "answer", "prompt", "status", "runtime"];
const header = { scope: remote, connectionId: uuid(8) };
const hello = { ...header, protocol: WORKSPACE_CLIENT_PROTOCOL, versions: [2, 1], capabilities };
const session = { ...header, protocol: WORKSPACE_CLIENT_PROTOCOL, version: 1 as const, capabilities };
const frame = { ...header, requestId: uuid(9) };
const operationId = uuid(10);
const cursor = { scope: remote, streamId: "boot", sequence: 3 };
const ask = { permissionId: "permission", turnId: "turn", resolverEpoch: 1, expiresAt: 500 };
const message = { id: "m", role: "user", text: "hello" };
const error = (code: string) => ({ ok: false, code });

describe("workspace client compatibility", () => {
  it("keeps old bridge and paired hellos on their own parsers", () => {
    const old = { type: "CONNECTED", source: "browser", id: "old", timestamp: 1, capabilities: [] };
    for (const version of [undefined, 2, PROTOCOL_VERSION - 1, PROTOCOL_VERSION]) {
      const connected = version === undefined ? old : { ...old, protocolVersion: version };
      expect(parseBridgeMessage(connected)).toEqual(connected);
      if (version !== undefined) expect(isCompatible(version)).toBe(true);
      expect(WorkspaceHelloSchema.safeParse(connected).success).toBe(false);
    }
    const paired = { protocol: REMOTE_PROTOCOL, hostId: remote.hostId, profileId: remote.profileId, versions: [2, 3] };
    expect(admitRemoteHello(paired, remote, [2])).toEqual({ version: 2 });
    expect(admitRemoteHello(hello, remote, [1])).toEqual({ error: "invalid-hello" });
    expect(negotiateWorkspaceSession(paired, remote, capabilities)).toEqual(error("invalid-frame"));
    expect(() => parseBridgeMessage(hello)).toThrow();
  });

  it("keeps exact access, profile, account and repository boundaries with identical workspace ids", () => {
    const scopes = [...placements, ...Object.entries({
      accountId: "other", deviceId: uuid(21), ownerId: uuid(22), projectId: "other",
      repositoryId: "other", chatId: "other", accessRevision: "rev2", hostId: uuid(23),
      pairingId: uuid(24), grantEpoch: 2, bindingGeneration: 2,
    }).map(([key, value]) => ({ ...remote, [key]: value }))];
    expect(new Set(scopes.map(workspaceScopeKey)).size).toBe(scopes.length);
    for (const scope of scopes) {
      expect(negotiateWorkspaceSession({ ...hello, scope }, scope, capabilities)).toMatchObject({ ok: true, value: { scope } });
      if (scope !== remote) expect(negotiateWorkspaceSession(hello, scope, capabilities)).toEqual(error("scope-changed"));
    }
    for (const scope of [{ ...cloud, accountId: null }, { ...remote, pairingId: undefined },
      { ...local, workspaceId: "/native/checkout" }, { ...cloud, profileId: uuid(4) }]) {
      expect(WorkspaceScopeSchema.safeParse(scope).success).toBe(false);
    }
  });

  it("negotiates only offered capabilities and refuses a different connection or version", () => {
    const offer = { ...hello, capabilities: ["history", "future-feature"] };
    const accepted: typeof session = { ...session, capabilities: ["history"] };
    expect(negotiateWorkspaceSession(offer, remote, ["history", "prompt"])).toEqual({ ok: true, value: accepted });
    expect(negotiateWorkspaceSession({ ...offer, versions: [2] }, remote, capabilities)).toEqual(error("version-mismatch"));
    expect(acceptWorkspaceSession(offer, accepted)).toEqual({ ok: true, value: accepted });
    expect(acceptWorkspaceSession(offer, session)).toEqual(error("unsupported"));
    expect(acceptWorkspaceSession(offer, { ...accepted, connectionId: uuid(11) })).toEqual(error("stale-connection"));
    expect(checkWorkspaceRequest(accepted, { ...frame, method: "prompt", operationId, text: "hi" }, 1)).toEqual(error("unsupported"));
  });

  it("cannot use a snapshot to widen a narrow view", () => {
    for (const missing of ["view", "history", "pending"]) {
      const limited = capabilities.filter(name => name !== missing);
      const offered = { ...hello, capabilities: limited };
      const allowed = limited.filter(name => name !== "snapshot");
      for (const result of [negotiateWorkspaceSession(hello, remote, limited), negotiateWorkspaceSession(offered, remote, capabilities)]) {
        expect(result.ok && new Set(result.value.capabilities)).toEqual(new Set(allowed));
      }
      expect(acceptWorkspaceSession(offered, { ...session, capabilities: limited })).toEqual(error("unsupported"));
    }
  });

  it("requires status lookup before sending a prompt and keeps read-only recovery available", () => {
    const offer = { ...hello, capabilities: ["history", "prompt"] };
    const limited: typeof session = { ...session, capabilities: ["history", "prompt"] };
    for (const result of [negotiateWorkspaceSession(offer, remote, capabilities), negotiateWorkspaceSession(hello, remote, limited.capabilities)]) {
      expect(result).toEqual({ ok: true, value: { ...session, capabilities: ["history"] } });
    }
    expect(acceptWorkspaceSession(offer, limited)).toEqual(error("unsupported"));
    expect(checkWorkspaceRequest(limited, { ...frame, method: "prompt", operationId, text: "hi" }, 1)).toEqual(error("unsupported"));
    const recovery = negotiateWorkspaceSession(hello, remote, ["status"]);
    expect(recovery.ok && checkWorkspaceRequest(recovery.value, { ...frame, method: "status", operationId }, 1).ok).toBe(true);
  });

  it("requires status lookup before answering a permission", () => {
    const offer = { ...hello, capabilities: ["pending", "answer"] };
    const limited: typeof session = { ...session, capabilities: ["pending", "answer"] };
    for (const result of [negotiateWorkspaceSession(offer, remote, capabilities), negotiateWorkspaceSession(hello, remote, limited.capabilities)]) {
      expect(result).toEqual({ ok: true, value: { ...session, capabilities: ["pending"] } });
    }
    expect(acceptWorkspaceSession(offer, limited)).toEqual(error("unsupported"));
    const answer = { ...frame, method: "answer", operationId, permission: ask, decision: "deny" };
    expect(checkWorkspaceRequest(limited, answer, 1, { scope: remote, ...ask })).toEqual(error("unsupported"));
    const withStatus = negotiateWorkspaceSession({ ...offer, capabilities: ["pending", "answer", "status"] }, remote, capabilities);
    expect(withStatus.ok && withStatus.value.capabilities).toEqual(["pending", "answer", "status"]);
  });
});

describe("reads and changes by operation", () => {
  const change = { operation: "git.commit", params: { message: "m" } };
  const full: typeof session = { ...session, capabilities: ["operate", "status"] };
  const operate = { ...frame, method: "operate", operationId, ...change };
  const read = { ...frame, method: "read", operation: "git.log", params: {} };
  const status = { ...frame, method: "status", operationId, change };

  it("is never sent to or taken from a session that did not negotiate it", () => {
    for (const request of [operate, read, status]) {
      expect(checkWorkspaceRequest(full, request, 1).ok).toBe(true);
      expect(checkWorkspaceRequest({ ...session, capabilities: ["prompt", "status"] }, request, 1)).toEqual(error("unsupported"));
    }
    const offer = { ...hello, capabilities: ["operate"] };
    expect(negotiateWorkspaceSession(offer, remote, ["operate", "status"])).toMatchObject({ value: { capabilities: [] } });
  });

  it("refuses params that are not one plain JSON object, and keeps every key of one that is", () => {
    for (const params of [null, [], "x", { at: new Date(0) }, { n: Number.NaN }, { x: undefined }, { text: "x".repeat(4 * 1024 * 1024) }])
      expect(WorkspaceRequestSchema.safeParse({ ...operate, params }).success).toBe(false);
    const params = JSON.parse('{"__proto__":{"a":1},"b":2}') as object;
    const parsed = WorkspaceRequestSchema.parse({ ...operate, params });
    expect(parsed.method === "operate" && JSON.stringify(parsed.params)).toBe(JSON.stringify(params));
  });

  it("ties an answer to its request, and reads an outcome only from a finished change", () => {
    const answer = (result: object) => acceptWorkspaceReply(full, operate, { ...frame, result });
    const done = { method: "operate", operationId, state: "succeeded", outcome: { result: { sha: "a" } } };
    const failed = { ...done, state: "failed", outcome: { error: { code: "head-changed", message: "Moved." } } };
    for (const result of [done, failed, { ...done, state: "unknown", outcome: undefined }]) expect(answer(result).ok).toBe(true);
    for (const result of [{ ...done, state: "accepted" }, { ...failed, state: "succeeded" }, { method: "read", operation: "git.commit", value: 1 },
      { ...done, local: true }]) expect(answer(result)).toEqual(error("invalid-frame"));
    expect(answer({ ...done, operationId: uuid(77) })).toEqual(error("stale-request"));
    expect(acceptWorkspaceReply(full, status, { ...frame, result: { ...done, method: "status" } }).ok).toBe(true);
    expect(acceptWorkspaceReply(full, { ...frame, method: "status", operationId }, { ...frame, result: { ...done, method: "status" } })).toEqual(error("invalid-frame"));
    expect(acceptWorkspaceReply(full, read, { ...frame, result: { method: "read", operation: "git.status", value: 1 } })).toEqual(error("invalid-frame"));
  });

  it("says why an operation is unsupported, only for the one that was asked", () => {
    const unsupported = { operation: "git.commit", reason: "not-set-up", detail: "git-lfs" };
    const reply = { ...frame, result: { method: "unsupported", ...unsupported } };
    expect(acceptWorkspaceReply(full, operate, reply)).toEqual({ ...error("unsupported"), unsupported });
    expect(acceptWorkspaceReply(full, read, reply)).toEqual(error("invalid-frame"));
    expect(acceptWorkspaceReply(full, status, reply)).toEqual(error("invalid-frame"));
  });
});

describe("bounded client operations", () => {
  it("checks history window size, method and correlation even on errors", () => {
    const req = { ...frame, method: "history", limit: 1 };
    const response = { ...frame, result: { method: "history", messages: [message], before: null } };
    expect(acceptWorkspaceReply(session, req, response)).toEqual({ ok: true, value: response.result });
    expect(acceptWorkspaceReply(session, req, { ...response, result: { ...response.result, messages: [message, message] } })).toEqual(error("invalid-frame"));
    expect(acceptWorkspaceReply(session, req, { ...frame, result: { method: "pending", permissions: [] } })).toEqual(error("invalid-frame"));
    expect(acceptWorkspaceReply(session, req, { ...frame, requestId: uuid(19), result: { method: "error", code: "denied" } })).toEqual(error("stale-request"));
    for (const limit of [-1, 0, 0.5, 101]) expect(WorkspaceRequestSchema.safeParse({ ...req, limit }).success).toBe(false);
  });

  it("keeps the original approval deadline and rejects arbitrary response choices", () => {
    const answer = { ...frame, method: "answer", operationId, permission: ask, decision: "allow-once" };
    const live = { scope: remote, ...ask };
    expect(checkWorkspaceRequest(session, answer, 499, live)).toEqual({ ok: true, value: answer });
    expect(checkWorkspaceRequest(session, answer, 500, live)).toEqual(error("expired"));
    expect(checkWorkspaceRequest(session, answer, 499)).toEqual(error("stale-request"));
    for (const change of [{ turnId: "new" }, { expiresAt: 490 }, { scope: local }])
      expect(checkWorkspaceRequest(session, answer, 480, { ...live, ...change })).toEqual(error("stale-request"));
    expect(checkWorkspaceRequest(session, { ...answer, decision: "allow-all" }, 100)).toEqual(error("invalid-frame"));
  });

  it("rejects a reissued permission even when its turn and deadline are unchanged", () => {
    const answer = { ...frame, method: "answer", operationId, permission: ask, decision: "allow-once" };
    const reissued = { ...ask, scope: remote, resolverEpoch: 2 };
    expect(checkWorkspaceRequest(session, answer, 499, reissued)).toEqual(error("stale-request"));
  });

  it("rejects a history continuation without forward progress", () => {
    const request = { ...frame, method: "history", before: "page2", limit: 10 };
    for (const messages of [[], [message]]) {
      const result = { method: "history", messages, before: request.before };
      expect(acceptWorkspaceReply(session, request, { ...frame, result })).toEqual(error("invalid-frame"));
    }
    const end = { method: "history", messages: [], before: null };
    expect(acceptWorkspaceReply(session, request, { ...frame, result: end })).toEqual({ ok: true, value: end });
  });

  it("reports provider setup separately from credentials and account authority", () => {
    const request = { ...frame, method: "runtime" };
    const agent = { provider: "codex", allowed: false, installed: null, runtime: null,
      signIn: "signed-out", unavailable: ["not-installed"] };
    const provider = { agent, setup: ["verified-install", "remote-sign-in", "host-terminal", "rollback"],
      logins: ["machine", "personal-cloud", "organization-cloud"] };
    const result = { method: "runtime", providers: [provider] };
    expect(acceptWorkspaceReply(session, request, { ...frame, result })).toEqual({ ok: true, value: result });
    for (const providers of [[provider, provider], [{ ...provider, token: "private" }], [{ ...provider, logins: ["automatic"] }]]) {
      expect(acceptWorkspaceReply(session, request, { ...frame, result: { ...result, providers } })).toEqual(error("invalid-frame"));
    }
  });

  it("requires a snapshot after a replay gap, stream change or foreign cursor", () => {
    const req = { ...frame, method: "replay", cursor, limit: 5 };
    const event = { type: "changed", sequence: 4 };
    const check = (events: unknown[], streamId = "boot") =>
      acceptWorkspaceReply(session, req, { ...frame, result: { method: "replay", streamId, events, hasMore: false } });
    expect(check([event, { ...event, sequence: 5 }]).ok).toBe(true);
    expect(check([event, event])).toEqual(error("resync-required"));
    expect(check([{ ...event, sequence: 5 }])).toEqual(error("resync-required"));
    expect(check([], "next")).toEqual(error("resync-required"));
    expect(checkWorkspaceRequest(session, { ...req, cursor: { ...cursor, scope: local } }, 1)).toEqual(error("scope-changed"));
  });

  it("reports uncertain operations by their original id and rejects content in notifications", () => {
    const request = { ...frame, method: "status", operationId };
    for (const state of ["unconfirmed", "unknown", "accepted", "succeeded", "failed"]) {
      const result = { method: "status", operationId, state };
      expect(acceptWorkspaceReply(session, request, { ...frame, result })).toEqual({ ok: true, value: result });
      expect(acceptWorkspaceReply(session, request, { ...frame, result: { ...result, operationId: uuid(25) } })).toEqual(error("stale-request"));
    }
    const notification = { scope: remote, type: "permission", expiresAt: 500 };
    expect(WorkspaceNotificationSchema.safeParse(notification).success).toBe(true);
    for (const extra of [{ text: "prompt" }, { credential: "private" }, { url: "file:///native" }]) {
      expect(WorkspaceNotificationSchema.safeParse({ ...notification, ...extra }).success).toBe(false);
    }
  });
});
