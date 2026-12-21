import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { WorkspaceScope, WorkspaceSession } from "../workspace-client";
import { createWorkspaceDelegation, type TaskDestination, type TaskDispatch } from "../workspace-delegation";

const scope = (placement: WorkspaceScope["placement"]): WorkspaceScope => {
  const base = { accountId: "initiator", deviceId: randomUUID(), owner: "organization" as const, ownerId: randomUUID(),
    projectId: "web", repositoryId: "app", workspaceId: randomUUID(), chatId: "chat", accessRevision: "r1" };
  if (placement === "cloud") return { ...base, placement };
  if (placement === "local") return { ...base, placement, profileId: randomUUID() };
  return { ...base, placement, hostId: randomUUID(), profileId: randomUUID(), pairingId: "paired", grantEpoch: 1, bindingGeneration: 1 };
};

function fixture(from: WorkspaceScope["placement"] = "local", to: WorkspaceScope["placement"] = "remote", capacity = 2,
  prepare?: (source: WorkspaceScope, target: WorkspaceScope) => void) {
  const source = scope(from), target = scope(to);
  prepare?.(source, target);
  const session: WorkspaceSession = { protocol: "zeros.workspace", version: 1, scope: target,
    connectionId: randomUUID(), capabilities: ["prompt", "status"] };
  const destination: TaskDestination = { session, sessionKey: "destination", workspaceOwner: "owner",
    providerOwner: "owner", providerRevision: "login1", policyRevision: "p1", approvedProjects: [] };
  const approve = vi.fn(async () => true);
  let active = true;
  const cancellation = new AbortController();
  const send = vi.fn(async ({ request }: TaskDispatch): Promise<unknown> => ({
    connectionId: request.connectionId, scope: request.scope, requestId: request.requestId,
    result: { method: request.method, operationId: request.operationId, state: "succeeded" },
  }));
  const lookup = vi.fn((_scope: WorkspaceScope) => destination);
  const dispatch = createWorkspaceDelegation({
    source, sessionKey: "root", parentTaskId: randomUUID(), deadline: Date.now() + 30_000,
    maxTasks: 3, maxConcurrent: capacity, maxDepth: capacity, budgetMicros: 20,
  }, { signal: cancellation.signal, active: () => active, destination: lookup, approve, send });
  const task = () => ({ destination: target, operationId: randomUUID(), text: "review this", budgetMicros: 10 });
  return { dispatch, lookup, approve, send, source, target, destination, task, cancellation, revoke: () => { active = false; }, restore: () => { active = true; } };
}

describe.each(["local", "remote", "cloud"] as const)("delegation from %s", from => {
  it.each(["local", "remote", "cloud"] as const)("binds the signed-in actor, original device and separate payer on %s", async to => {
    const h = fixture(from, to);
    const task = h.task();
    expect(await h.dispatch(task)).toMatchObject({ state: "succeeded", operationId: task.operationId });
    expect(h.approve).toHaveBeenCalledOnce();
    expect(h.send).toHaveBeenCalledWith(expect.objectContaining({
      actor: expect.objectContaining({ accountId: "initiator", deviceId: h.source.deviceId, gitActor: "initiator",
        providerOwner: "owner", budgetMicros: 10 }),
      request: expect.objectContaining({ method: "prompt", text: task.text, scope: h.target, operationId: task.operationId }),
    }));
    expect(await h.dispatch(task)).toMatchObject({ state: "denied" });
    expect(h.send).toHaveBeenCalledOnce();
  });
});

it("refuses changed authority, stale approvals, cycles and indirect attempts to choose the Git actor", async () => {
  const h = fixture();
  h.approve.mockImplementationOnce(async () => { h.destination.policyRevision = "p2"; return true; });
  expect((await h.dispatch(h.task())).state).toBe("denied");
  expect((await h.dispatch({ ...h.task(), gitActor: "somebody" })).state).toBe("denied");
  h.destination.sessionKey = "root";
  expect((await h.dispatch(h.task())).state).toBe("denied");
  h.destination.sessionKey = "other";
  h.destination.policy = "disabled";
  expect((await h.dispatch(h.task())).state).toBe("denied");
  expect(h.send).not.toHaveBeenCalled();
});

it("limits Always to the authorized project and rechecks the source during an outstanding request", async () => {
  const h = fixture();
  h.destination.policy = "always";
  expect((await h.dispatch(h.task())).state).toBe("denied");
  h.destination.approvedProjects = [h.target.projectId];
  h.send.mockImplementationOnce(async job => {
    expect(job.authorized()).toBe(true);
    h.revoke();
    expect(job.authorized()).toBe(false);
    throw new Error("no reply");
  });
  const task = h.task();
  expect((await h.dispatch(task)).state).toBe("unknown");
  expect(h.approve).not.toHaveBeenCalled();
  expect((await h.dispatch(task)).state).toBe("denied");
  expect(h.send).toHaveBeenCalledOnce();
});

it("reserves budget before concurrent sends and keeps a lost reply uncertain", async () => {
  const h = fixture("remote", "remote");
  h.send.mockImplementation(async () => { throw new Error("lost"); });
  const results = await Promise.all([h.dispatch(h.task()), h.dispatch(h.task()), h.dispatch(h.task())]);
  expect(results.map(r => r.state)).toEqual(["unknown", "unknown", "denied"]);
  expect((await h.dispatch(h.task())).state).toBe("denied");
  expect(h.send).toHaveBeenCalledTimes(2);
});

it("times out an unresponsive destination without silently falling back or retrying", async () => {
  vi.useFakeTimers();
  try {
    const h = fixture();
    h.send.mockImplementation(async () => new Promise(() => {}));
    const pending = h.dispatch(h.task());
    await vi.advanceTimersByTimeAsync(30_001);
    expect((await pending).state).toBe("unknown");
    expect(h.send.mock.calls[0]![0].signal.aborted).toBe(true);
    expect(h.send).toHaveBeenCalledOnce();
  } finally { vi.useRealTimers(); }
});

it("rechecks the original caller along a two-hop chain and cancels descendants on return", async () => {
  const h = fixture("local", "remote", 3);
  const cloud = fixture("remote", "cloud");
  cloud.destination.sessionKey = "child";
  h.lookup.mockImplementation(scope => scope.placement === "cloud" ? cloud.destination : h.destination);
  const first = h.task();
  const second = cloud.task();
  const cycle = h.task();
  h.send.mockImplementationOnce(async job => {
    const receipt = await job.delegate(second);
    expect(receipt.state).toBe("succeeded");
    return { ...job.request, result: { method: "prompt" } };
  }).mockImplementationOnce(async job => {
    expect(job.actor).toMatchObject({ parentTaskId: first.operationId, gitActor: "initiator", deviceId: h.source.deviceId });
    expect(job.source).toEqual(h.target);
    expect((await job.delegate({ ...cycle, budgetMicros: 0 })).state).toBe("denied");
    return { requestId: job.request.requestId, scope: job.request.scope, connectionId: job.request.connectionId,
      result: { method: "prompt", operationId: second.operationId, state: "succeeded" } };
  });
  expect((await h.dispatch(first)).state).toBe("unknown");
  expect(h.approve).toHaveBeenCalledTimes(2);
  expect(h.send).toHaveBeenCalledTimes(2);
  const parent = h.send.mock.calls[0]![0];
  expect(parent.authorized()).toBe(false);
  expect((await parent.delegate({ ...cloud.task(), budgetMicros: 0 })).state).toBe("denied");
  expect(h.send.mock.results).toHaveLength(2);
  for (const result of h.send.mock.results) await expect(result.value).resolves.toBeDefined();
});

it("rejects a stale session, missing status capability, wrong account or Cloud payer before approval", async () => {
  const h = fixture("local", "cloud");
  h.destination.providerOwner = "initiator";
  expect((await h.dispatch(h.task())).state).toBe("denied");
  h.destination.providerOwner = "owner";
  h.destination.session.capabilities = ["prompt"];
  expect((await h.dispatch(h.task())).state).toBe("denied");
  h.destination.session.capabilities = ["status", "prompt"];
  h.destination.session.scope = scope("cloud");
  expect((await h.dispatch(h.task())).state).toBe("denied");
  const other = fixture();
  other.target.accountId = "another";
  expect((await other.dispatch(other.task())).state).toBe("denied");
  expect(other.approve).not.toHaveBeenCalled();
  expect(h.approve).not.toHaveBeenCalled();
  expect(h.send).not.toHaveBeenCalled();
});

it("does not permit substitution of the approved text, connection or operation", async () => {
  const h = fixture();
  const task = h.task();
  const pending = h.dispatch(task);
  task.text = "substituted";
  expect((await pending).state).toBe("succeeded");
  expect(h.send.mock.calls[0]![0].request.text).toBe("review this");
  h.approve.mockImplementationOnce(async () => { h.destination.session.connectionId = randomUUID(); return true; });
  expect((await h.dispatch(h.task())).state).toBe("denied");
  h.send.mockImplementationOnce(async ({ request }) => ({
    requestId: request.requestId, scope: request.scope, connectionId: request.connectionId,
    result: { method: "prompt", operationId: randomUUID(), state: "succeeded" },
  }));
  expect((await h.dispatch(h.task())).state).toBe("unknown");
});

it("bounds forwarded text and spend, including after a declined request", async () => {
  const h = fixture();
  expect((await h.dispatch({ ...h.task(), text: "a".repeat(16_385) })).state).toBe("denied");
  expect((await h.dispatch({ ...h.task(), budgetMicros: 21 })).state).toBe("denied");
  h.approve.mockResolvedValueOnce(false);
  expect((await h.dispatch(h.task())).state).toBe("denied");
  expect((await h.dispatch({ ...h.task(), budgetMicros: 20 })).state).toBe("succeeded");
  expect(h.send).toHaveBeenCalledOnce();
});


function response(job: TaskDispatch, state: string) {
  const { requestId, operationId, scope, connectionId } = job.request;
  return { requestId, scope, connectionId, result: { method: "prompt", operationId, state } };
}

it("retains capacity after acceptance until the destination confirms a terminal result", async () => {
  const h = fixture("remote", "local", 1);
  h.send.mockImplementationOnce(async job => response(job, "accepted"));
  expect((await h.dispatch(h.task())).state).toBe("accepted");
  const job = h.send.mock.calls[0]![0];
  expect(job.authorized()).toBe(true);
  expect((await h.dispatch(h.task())).state).toBe("denied");
  expect(job.settle({ ...response(job, "succeeded"), requestId: randomUUID() })).toBe(false);
  expect(job.settle(response(job, "accepted"))).toBe(false);
  expect(job.settle(response(job, "succeeded"))).toBe(true);
  expect(job.authorized()).toBe(false);
  expect((await h.dispatch(h.task())).state).toBe("succeeded");
});

it("permanently fences an observed revocation even if the original access returns", async () => {
  const h = fixture();
  h.send.mockImplementationOnce(async job => {
    h.revoke();
    job.authorized();
    h.restore();
    return response(job, "succeeded");
  });
  expect((await h.dispatch(h.task())).state).toBe("unknown");
  expect(h.send.mock.calls[0]![0].signal.aborted).toBe(true);
  expect((await h.dispatch(h.task())).state).toBe("denied");
});

it("cancels a pending descendant when the original session ends", async () => {
  const h = fixture();
  const child = fixture("remote", "cloud");
  child.destination.sessionKey = "leaf";
  h.lookup.mockImplementation(scope => scope.placement === "cloud" ? child.destination : h.destination);
  h.send.mockImplementationOnce(async job => {
    await job.delegate(child.task());
    return response(job, "succeeded");
  }).mockImplementationOnce(async job => {
    h.cancellation.abort();
    return response(job, "succeeded");
  });
  expect((await h.dispatch(h.task())).state).toBe("unknown");
  expect(h.send.mock.calls.map(([job]) => job.signal.aborted)).toEqual([true, true]);
});

it("binds the chosen provider revision even if the same owner changes logins", async () => {
  const h = fixture("remote", "cloud");
  h.approve.mockImplementationOnce(async () => { h.destination.providerRevision = "login2"; return true; });
  expect((await h.dispatch(h.task())).state).toBe("denied");
  expect(h.send).not.toHaveBeenCalled();
});

it("keeps a lost receipt counted and stops downstream delegation", async () => {
  const h = fixture("remote", "local", 1);
  h.send.mockImplementationOnce(async () => { throw new Error("connection lost"); });
  expect((await h.dispatch(h.task())).state).toBe("unknown");
  expect(h.send.mock.calls[0]![0].authorized()).toBe(false);
  expect((await h.dispatch(h.task())).state).toBe("denied");
});

describe("Local Personal without a signed-in account", () => {
  const personal = { accountId: null, owner: "personal", ownerId: "local" };
  const signedOut = (to: WorkspaceScope["placement"], change: (target: WorkspaceScope, source: WorkspaceScope) => void = () => {}) =>
    fixture("local", to, 2, (source, target) => {
      Object.assign(source, personal);
      Object.assign(target, personal);
      if (target.placement === "local" && source.placement === "local")
        Object.assign(target, { deviceId: source.deviceId, profileId: source.profileId });
      change(target, source);
    });

  it("delivers to a session on the same Local engine as the person there, paid by its own sign-in", async () => {
    const h = signedOut("local");
    const task = { ...h.task(), budgetMicros: 0 };
    expect(await h.dispatch(task)).toMatchObject({ state: "succeeded", operationId: task.operationId });
    expect(h.send.mock.calls[0]![0].actor).toEqual(expect.objectContaining({
      accountId: null, gitActor: null, deviceId: h.source.deviceId, workspaceOwner: "owner", providerOwner: "owner", budgetMicros: 0,
    }));
  });

  it.each<[string, WorkspaceScope["placement"], (target: WorkspaceScope, source: WorkspaceScope) => void]>([
    ["a Remote host", "remote", () => {}],
    ["a Cloud workspace", "cloud", () => {}],
    ["another Local engine", "local", target => Object.assign(target, { deviceId: randomUUID() })],
    ["another Local profile", "local", target => Object.assign(target, { profileId: randomUUID() })],
    ["a signed-in session on the same engine", "local", target => Object.assign(target, { accountId: "someone" })],
    ["an organization-local session", "local", target => Object.assign(target, { owner: "organization" })],
    ["another owner", "local", target => Object.assign(target, { ownerId: "elsewhere" })],
    ["any session from an organization source", "local", (target, source) => Object.assign(source, { owner: "organization" })],
  ])("refuses %s before lookup, approval or dispatch", async (_name, to, change) => {
    const h = signedOut(to, change);
    expect((await h.dispatch(h.task())).state).toBe("denied");
    expect(h.lookup).not.toHaveBeenCalled();
    expect(h.approve).not.toHaveBeenCalled();
    expect(h.send).not.toHaveBeenCalled();
  });
});
