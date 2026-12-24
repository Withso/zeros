import { describe, expect, it, vi } from "vitest";
import type { WorkspaceScope } from "../workspace-client";
import { openWorkspaceOperations, type WorkspaceOperationSends } from "../workspace-operations";

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const remote = {
  placement: "remote", accountId: "arun", deviceId: uuid(1), owner: "personal", ownerId: "arun", projectId: "project",
  repositoryId: "web", workspaceId: uuid(2), chatId: uuid(3), accessRevision: "r1", pairingId: uuid(4),
  hostId: uuid(5), profileId: uuid(6), grantEpoch: 1, bindingGeneration: 1,
} as const satisfies WorkspaceScope;
type Frame = Record<string, unknown> & { requestId: string; method: string; operation: string; operationId?: string };
type Answer = Record<string, unknown>;

const available = (...operations: string[]) => ({ operations: operations.map(operation => ({ operation, revision: 1, state: "available" })) });

/** A host that answers from `reply`; `null` loses the answer after the request arrived. */
function host(catalog: unknown, reply: (frame: Frame) => Answer | null | Promise<Answer | null> = () => ({}), capabilities = ["status", "operate"]) {
  const seen: Frame[] = [];
  return {
    seen,
    catalog: async () => catalog,
    close: vi.fn(),
    connect: async (hello: unknown) => {
      const { protocol, scope, connectionId } = hello as Record<string, unknown>;
      return { protocol, scope, connectionId, version: 1, capabilities };
    },
    request: async (input: unknown) => {
      const frame = input as Frame;
      seen.push(frame);
      const answer = await reply(frame);
      if (!answer) throw new Error("connection lost");
      const { scope, connectionId, requestId } = frame;
      return { scope, connectionId, requestId, result: answer };
    },
  };
}
const ran = (value: unknown) => (frame: Frame): Answer => frame.method === "read"
  ? { method: "read", operation: frame.operation, value } : { method: frame.method, operationId: frame.operationId, state: "succeeded", outcome: { result: value } };
async function open(transport: ReturnType<typeof host>, options: { scope?: WorkspaceScope; sends?: WorkspaceOperationSends } = {}) {
  const opened = await openWorkspaceOperations(transport, options.scope ?? remote, options);
  if (!opened.ok) throw new Error(opened.code);
  return opened.value;
}

describe("supported operations", () => {
  it("reads and changes through the one destination it was opened for", async () => {
    const h = host(available("git.status", "git.commit"), ran({ clean: true }));
    const client = await open(h);
    expect(await client.read("git.status", {})).toEqual({ ok: true, value: { clean: true } });
    expect(await client.operate("git.commit", { message: "m" })).toMatchObject({ ok: true, value: { clean: true }, operationId: h.seen[1]!.operationId });
    expect(h.seen.map(({ method, operation, params }) => ({ method, operation, params }))).toEqual([
      { method: "read", operation: "git.status", params: {} }, { method: "operate", operation: "git.commit", params: { message: "m" } },
    ]);
  });

  it.each([
    ["git.rebase", 1, { reason: "not-in-this-version" }], ["turns.list", 1, { reason: "not-in-this-version" }],
    ["git.merge", 2, { reason: "not-in-this-version" }], ["git.push", 1, { reason: "not-set-up", detail: "publishing" }],
    ["AGENT_LOAD_SESSION", 1, { reason: "not-on-this-placement" }],
  ])("refuses %s at revision %i with a reason and sends nothing", async (operation, revision, reason) => {
    const h = host({ operations: [
      { operation: "git.merge", revision: 1, state: "available" },
      { operation: "git.push", revision: 1, state: "unavailable", reason: "not-set-up", detail: "publishing" },
      { operation: "AGENT_LOAD_SESSION", revision: 1, state: "unavailable", reason: "not-on-this-placement" },
    ] }, ran(null));
    const client = await open(h);
    expect(await client.operate(operation, {}, { revision })).toEqual({ ok: false, code: "unsupported", unsupported: { operation, ...reason } });
    expect(client.supports(operation, revision)).toMatchObject(reason);
    expect(h.seen).toEqual([]);
    expect(client.sends()).toEqual([]);
  });

  it("gives an older host its fixed set, and passes on its own refusal", async () => {
    const h = host(null, ({ operation }) => ({ method: "unsupported", operation, reason: "not-set-up" }));
    const client = await open(h);
    expect(await client.operate("git.stashDrop", {})).toMatchObject({ code: "unsupported", unsupported: { reason: "not-in-this-version" } });
    expect(await client.operate("AGENT_CLOSE_SESSION", {})).toMatchObject({ code: "unsupported", unsupported: { reason: "not-on-this-placement" } });
    expect(h.seen).toEqual([]);
    expect(await client.operate("git.push", {})).toEqual({ ok: false, code: "unsupported", unsupported: { operation: "git.push", reason: "not-set-up" } });
    expect(client.sends()).toEqual([]);
  });

  it("never sends a change as a read, or a read as a change", async () => {
    const h = host(available("git.status", "git.commit", "PTY_LIST"), ran([]));
    const client = await open(h);
    expect(await client.read("git.commit", {})).toEqual({ ok: false, code: "invalid-frame" });
    expect(await client.operate("git.status", {})).toEqual({ ok: false, code: "invalid-frame" });
    expect(await client.read("PTY_LIST", {})).toEqual({ ok: true, value: [] });
    expect(h.seen).toHaveLength(1);
  });

  it.each([{ operations: [{ operation: "git.status", revision: 0, state: "available" }] }, { operations: "all" }, undefined,
    { operations: [...available("git.log", "git.log").operations] }])("does not open on an unreadable list %#", async catalog => {
    const h = host(catalog);
    expect(await openWorkspaceOperations(h, remote)).toEqual({ ok: false, code: "invalid-frame" });
    expect(h.close).toHaveBeenCalled();
  });

  it("picks up what the host supports after it changes", async () => {
    let list = available("git.status");
    const h = { ...host(null, ran(1)), catalog: async () => list };
    const client = await open(h);
    expect(client.supports("git.log")).toMatchObject({ reason: "not-in-this-version" });
    list = available("git.log");
    expect(await client.refresh()).toEqual({ ok: true, value: undefined });
    expect(client.supports("git.log")).toBeUndefined();
  });
});

describe("a change whose answer is lost", () => {
  it("follows the original id and never sends again by itself", async () => {
    let lose = true;
    const h = host(available("git.commit"), frame => frame.method === "operate" && lose ? null : ran("done")(frame));
    const client = await open(h);
    const sent = await client.operate("git.commit", { message: "m" });
    expect(sent).toEqual({ ok: false, code: "uncertain", operationId: h.seen[0]!.operationId });
    lose = false;
    const again = await open(h, { sends: client.sends() });
    if (sent.ok || !("operationId" in sent)) throw new Error("expected an operation id");
    expect(await again.retry(sent.operationId)).toEqual({ ok: false, code: "uncertain", operationId: sent.operationId });
    expect(await again.status(sent.operationId)).toMatchObject({ ok: true, value: "done" });
    expect(h.seen.map(frame => [frame.method, frame.operationId])).toEqual([["operate", sent.operationId], ["status", sent.operationId]]);
    expect(h.seen[1]!.change).toEqual({ operation: "git.commit", params: { message: "m" } });
    expect(again.sends()).toEqual([]);
  });

  it("repeats the exact original only when the host never received it and the person asks", async () => {
    let state = "accepted", lose = true;
    const h = host(available("git.commit"), frame => frame.method === "operate"
      ? lose ? null : ran("done")(frame) : { method: "status", operationId: frame.operationId, state });
    const first = await open(h);
    const params = { message: "m" };
    await first.operate("git.commit", params);
    params.message = "changed later";
    const client = await open(h, { sends: first.sends() });
    const { operationId } = h.seen[0]! as { operationId: string };
    lose = false;
    for (state of ["accepted", "unknown"]) {
      expect(await client.status(operationId)).toEqual({ ok: false, code: "uncertain", operationId, state });
      expect(await client.retry(operationId)).toMatchObject({ code: "uncertain" });
    }
    state = "unconfirmed";
    expect(await client.status(operationId)).toEqual({ ok: false, code: "uncertain", operationId, state });
    expect(h.seen.filter(frame => frame.method === "operate")).toHaveLength(1);
    const [one, two] = await Promise.all([client.retry(operationId), client.retry(operationId)]);
    expect(one).toMatchObject({ ok: true, value: "done" });
    expect(two).toMatchObject({ code: "uncertain" });
    const sent = h.seen.filter(frame => frame.method === "operate");
    expect(sent.map(frame => [frame.operationId, frame.params])).toEqual([[operationId, { message: "m" }], [operationId, { message: "m" }]]);
  });

  it("offers no status or retry where no receipt is kept", async () => {
    const h = host({ operations: [{ operation: "git.commit", revision: 1, state: "available", receipt: "none" }] }, () => null);
    const first = await open(h);
    const { operationId } = await first.operate("git.commit", {}) as { operationId: string };
    const client = await open(h, { sends: first.sends() });
    expect(await client.status(operationId)).toEqual({ ok: false, code: "uncertain", operationId });
    expect(await client.retry(operationId)).toEqual({ ok: false, code: "uncertain", operationId });
    expect(h.seen).toHaveLength(1);
    client.dismiss(operationId);
    expect(client.sends()).toEqual([]);
  });

  it("keeps a send in flight uncertain when the attachment closes, and drops a late reading", async () => {
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const h = host(available("git.commit", "git.status"), async frame => { await held; return ran("late")(frame); });
    const client = await open(h);
    const sending = client.operate("git.commit", {}), reading = client.read("git.status", {});
    client.close();
    release();
    expect(await sending).toMatchObject({ ok: false, code: "uncertain" });
    expect(await reading).toEqual({ ok: false, code: "stale-connection" });
    expect(await client.read("git.status", {})).toEqual({ ok: false, code: "stale-connection" });
    expect(client.sends()).toHaveLength(1);
  });

  it("keeps an unconfirmed change when its retry is refused, and never opens a peer without operations", async () => {
    let answer: Answer | null = null;
    const h = host(available("git.commit"), ({ operationId }) => answer && { ...answer, ...(answer.state ? { operationId } : {}) });
    const first = await open(h);
    const { operationId } = await first.operate("git.commit", {}) as { operationId: string };
    const client = await open(h, { sends: first.sends() });
    answer = { method: "status", state: "unconfirmed" };
    await client.status(operationId);
    answer = { method: "error", code: "denied" };
    expect(await client.retry(operationId)).toEqual({ ok: false, code: "denied" });
    expect(client.sends()).toHaveLength(1);
    expect(await openWorkspaceOperations(host(null, undefined, ["status"]), remote)).toEqual({ ok: false, code: "unsupported" });
  });

  it("says the connection failed, and only then that it is gone", async () => {
    const h = host(available("git.log"), () => null);
    const client = await open(h);
    expect(await client.read("git.log", {})).toEqual({ ok: false, code: "offline" });
    expect(await client.read("git.log", {})).toEqual({ ok: false, code: "stale-connection" });
    for (const part of ["connect", "catalog"]) {
      const dead = { ...host(null), [part]: async () => { throw new Error("refused"); } };
      expect(await openWorkspaceOperations(dead, remote)).toEqual({ ok: false, code: "offline" });
      expect(dead.close).toHaveBeenCalledTimes(1);
    }
  });

  it("does not follow a send in another workspace, chat, pairing or account", async () => {
    const h = host(available("git.commit"), frame => frame.method === "operate" ? null : ran(1)(frame));
    const first = await open(h);
    const { operationId } = await first.operate("git.commit", {}) as { operationId: string };
    for (const change of [{ workspaceId: uuid(9) }, { hostId: uuid(9) }, { chatId: uuid(9) }, { pairingId: uuid(9) }, { accountId: "other" }]) {
      const other = await open(h, { scope: { ...remote, ...change }, sends: first.sends() });
      expect(await other.status(operationId)).toEqual({ ok: false, code: "stale-request" });
    }
    const same = await open(h, { scope: { ...remote, accessRevision: "r2" }, sends: first.sends() });
    expect(await same.status(operationId)).toMatchObject({ ok: true });
  });
});

describe("answers", () => {
  it("settles a failed or refused change without calling it uncertain", async () => {
    const error = { code: "head-changed", message: "The branch moved." };
    let answer: Answer = {};
    const h = host(available("git.commit"), ({ operationId }) => answer.method === "error" ? answer : { ...answer, operationId });
    const client = await open(h);
    answer = { method: "operate", state: "failed", outcome: { error } };
    expect(await client.operate("git.commit", {})).toMatchObject({ ok: false, code: "failed", error });
    answer = { method: "error", code: "denied" };
    expect(await client.operate("git.commit", {})).toEqual({ ok: false, code: "denied" });
    expect(client.sends()).toEqual([]);
  });

  it.each([
    ["another operation id", (f: Frame) => ({ method: "operate", operationId: uuid(99), state: "succeeded", outcome: { result: f.operation } })],
    ["a read's answer", () => ({ method: "read", operation: "git.commit", value: 1 })],
    ["extra fields", (f: Frame) => ({ method: "operate", operationId: f.operationId, state: "succeeded", local: true })],
  ])("treats %s as no answer to a change", async (_, reply) => {
    const client = await open(host(available("git.commit"), reply));
    expect(await client.operate("git.commit", {})).toMatchObject({ ok: false, code: "uncertain" });
    expect(client.sends()).toHaveLength(1);
  });

  it("closes when access ends and refuses params that are not plain JSON", async () => {
    const h = host(available("git.commit", "git.log"), () => ({ method: "error", code: "revoked" }));
    const client = await open(h);
    for (const params of [{ at: new Date() }, { run: () => 1 }, [], null, { big: "x".repeat(4 * 1024 * 1024) }])
      expect(await client.operate("git.commit", params as Record<string, unknown>)).toEqual({ ok: false, code: "invalid-frame" });
    expect(h.seen).toEqual([]);
    expect(await client.read("git.log", {})).toEqual({ ok: false, code: "revoked" });
    expect(h.close).toHaveBeenCalledTimes(1);
    expect(await client.operate("git.commit", {})).toEqual({ ok: false, code: "stale-connection" });
  });
});
