// What the controller sends and believes, checked against review 10: every
// outbound path is authorized first, every host payload is checked whole,
// a send that may have run stays visible, an unsuccessful admission closes
// its run, and pairing lifecycles never cross.

import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RemoteDeviceSigner } from "@zeros/protocol/remote-pairing";
import {
  FULL, HOST, repoDestination, settle, startHarness, tempDir, uuid, workspaceDestination, type Harness,
} from "../../../src/engine/transport/__tests__/remote-host-fixtures";
import {
  RemoteHostController, type CarrierConnection, type ConnectOptions, type OpenCarrier, type RemoteCallResult, type RemoteHostEventView,
  type RemoteHostSession,
} from "../controller";
import { CheckoutRefused } from "../../../shared/remote-checkout-contract";
import { PairedHostStoreError } from "../paired-hosts";
import {
  hostReceipt, pairWithHarness, socketCarrier, SSH, SSH_PIN, testController, waitingOnly, type CarrierScript, type DropGate, type TestController,
} from "./controller-fixtures";

const harnesses: Harness[] = [];
const sessions: RemoteHostSession[] = [];
afterEach(async () => {
  for (const session of sessions.splice(0)) session.close();
  for (const h of harnesses.splice(0)) {
    await h.transport.stop();
    h.pairings?.close();
    h.db.close();
  }
});

async function deviceHarness(options: { hostId?: string; pairingTtlMs?: number } = {}) {
  const h = await startHarness(tempDir(), {
    device: { ...(options.pairingTtlMs ? { pairingTtlMs: options.pairingTtlMs } : {}) },
    ...(options.hostId ? { hostId: options.hostId } : {}),
  });
  harnesses.push(h);
  return h;
}

async function connected(c: TestController, options: ConnectOptions = {}) {
  const outcome = await c.controller.connect(HOST, options);
  if (!outcome.ok) throw new Error(`connect failed: ${JSON.stringify(outcome.reading)}`);
  sessions.push(outcome.session);
  return outcome.session;
}

async function until(check: () => boolean, what: string, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await settle(5);
  }
}

async function startTurn(session: RemoteHostSession) {
  const created = await session.operate("workspace.create", repoDestination("web"), {});
  if (!created.ok) throw new Error(`create refused: ${created.reason}`);
  const workspaceId = (created.result as { workspaceId: string }).workspaceId;
  const chatId = randomUUID();
  expect((await session.operate("chats.upsert", workspaceDestination(workspaceId), { chat: { chatId } })).ok).toBe(true);
  const started = await session.operate("AGENT_PROMPT", workspaceDestination(workspaceId), { chatId, prompt: "fix it" });
  if (!started.ok) throw new Error(`prompt refused: ${started.reason}`);
  return { workspaceId, chatId, turnId: (started.result as { turnId: string }).turnId };
}

/** Counts the frames the controller sends, by type. */
function counting(script: CarrierScript = {}): CarrierScript & { sent: Record<string, number> } {
  const sent: Record<string, number> = {};
  return {
    ...script,
    sent,
    outbound: frame => {
      const type = String(frame.type);
      sent[type] = (sent[type] ?? 0) + 1;
      script.outbound?.(frame);
    },
  };
}

/** Keeps every connection a carrier opened, to check that a run was closed. */
function recording(open: OpenCarrier): OpenCarrier & { connections: CarrierConnection[] } {
  const connections: CarrierConnection[] = [];
  const wrapped = ((target: Parameters<OpenCarrier>[0]) => {
    const opened = open(target);
    if (opened.ok) connections.push(opened.connection);
    return opened;
  }) as OpenCarrier & { connections: CarrierConnection[] };
  wrapped.connections = connections;
  return wrapped;
}

type Prompt = Extract<RemoteHostEventView, { kind: "permission" }>;
const allow = { decision: "allow" as const };

describe("every outbound path is authorized first", () => {
  it("sends no answer for a prompt this session was not shown exactly, on another host or workspace, or past the grant", async () => {
    const h = await deviceHarness();
    const clock = { now: h.clock.now };
    // The host caps a prompt's deadline at the grant's expiry; this one is stretched, so only the grant check can refuse it.
    const script = counting({
      inbound: frame => frame.type === "event" && (frame.event as { kind?: string }).kind === "permission"
        ? [{ ...frame, event: { ...(frame.event as object), expiresAt: h.clock.now + 3_600_000 } }] : "pass",
    });
    const c = await testController(socketCarrier(() => h.socketPath, undefined, script), { now: () => clock.now });
    await pairWithHarness(h, c, { web: FULL }, h.clock.now + 60_000);
    const events: RemoteHostEventView[] = [];
    const session = await connected(c, { onEvent: event => events.push(event) });
    const turn = await startTurn(session);
    h.port.permission(turn.turnId);
    await until(() => events.some(event => event.kind === "permission"), "the permission prompt");
    const shown = events.find(event => event.kind === "permission") as Prompt;
    const answer = {
      destination: { hostId: HOST, workspaceId: turn.workspaceId }, requestId: shown.requestId,
      resolverEpoch: shown.resolverEpoch, turnId: turn.turnId, kind: "permission" as const,
    };
    const cases: Array<[Promise<unknown>, string]> = [
      [session.answer({ ...answer, destination: { hostId: uuid(9), workspaceId: turn.workspaceId } }, allow), "wrong-host"],
      // An answer meant for another workspace never rides this one's prompt.
      [session.answer({ ...answer, destination: { hostId: HOST, workspaceId: randomUUID() } }, allow), "wrong-request"],
      [session.answer({ ...answer, requestId: randomUUID() }, allow), "wrong-request"],
      [session.answer({ ...answer, turnId: randomUUID() }, allow), "wrong-request"],
      [session.answer({ ...answer, resolverEpoch: shown.resolverEpoch + 1 }, allow), "wrong-request"],
      [session.answer({ ...answer, kind: "question" }, { text: "yes" }), "wrong-request"],
      [session.answer(answer, { text: "yes" }), "wrong-kind"],
      [session.answer({ ...answer, extra: true }, allow), "invalid-request"],
    ];
    for (const [work, reason] of cases) expect(await work, reason).toEqual({ ok: false, reason });
    expect(script.sent.answer ?? 0).toBe(0);

    clock.now = h.clock.now + 60_000;
    expect(await session.answer(answer, allow)).toEqual({ ok: false, reason: "expired" });
    expect(script.sent.answer ?? 0).toBe(0);

    clock.now = h.clock.now;
    expect(await session.answer(answer, allow)).toEqual({ ok: true, result: { answered: true } });
    expect(script.sent.answer).toBe(1);
    // Answered: no longer shown, so nothing goes out for it again.
    expect(await session.answer(answer, allow)).toEqual({ ok: false, reason: "wrong-request" });
    expect(script.sent.answer).toBe(1);
  });

  it("waits longer for a new workspace: its computer first asks GitHub what it begins from", async () => {
    const h = await deviceHarness(), c = await testController(socketCarrier(() => h.socketPath));
    await pairWithHarness(h, c, { web: FULL });
    const session = await connected(c), making = h.port.holdCreates(), waited = 300;
    const created = waitingOnly(session, waited, () => session.operate("workspace.create", repoDestination("web"), {}));
    await making.entered;
    setTimeout(making.release, waited * 2);
    expect(await created).toMatchObject({ ok: true });
  });

  it("asks no status with the original parameters once the grant expired or changed", async () => {
    const h = await deviceHarness();
    const clock = { now: h.clock.now };
    const gate: DropGate = { dropNext: false };
    const script = counting();
    const c = await testController(socketCarrier(() => h.socketPath, gate, script), { now: () => clock.now });
    const host = await pairWithHarness(h, c, { web: FULL }, h.clock.now + 60_000);
    const session = await connected(c);
    gate.dropNext = true;
    const lost = await waitingOnly(session, 400, () => session.operate("workspace.create", repoDestination("web"), {}));
    expect(lost).toMatchObject({ ok: false, reason: "uncertain" });

    clock.now = h.clock.now + 60_000;
    expect(await session.statusOf(lost.operationId!)).toEqual({ ok: false, reason: "expired" });
    expect(script.sent.status ?? 0).toBe(0);
    clock.now = h.clock.now;

    // The owner takes Create workspace away: a new grant epoch, and the session it ends.
    h.controllers.regrant(host.controllerId, { repositories: { web: ["read"] }, expiresAt: h.clock.now + 60_000 });
    await session.ended;
    const back = await connected(c);
    expect(back.principal.grantEpoch).toBeGreaterThan(session.principal.grantEpoch);
    expect(await back.statusOf(lost.operationId!)).toEqual({ ok: false, reason: "identity-changed" });
    expect(await back.retry(lost.operationId!)).toEqual({ ok: false, reason: "not-unconfirmed" });
    expect(script.sent.status ?? 0).toBe(0);
    // Still shown: it was never resolved. No host answer can come for it now, so its owner may put it away.
    expect(c.controller.uncertainSends(HOST)).toEqual([{ operationId: lost.operationId, operation: "workspace.create", status: "may-have-run", sentAt: expect.any(Number) }]);
    expect(c.controller.dismissUncertain(lost.operationId!)).toBe(true);
    expect(h.port.workspaces.size).toBe(0);
  });
});

describe("host payloads are checked whole", () => {
  it("never settles a send or unlocks a retry on a result or status that is not in its shape", async () => {
    const h = await deviceHarness();
    const ids = new Map<string, string>();
    let rewrite: ((type: string, result: Record<string, unknown>) => Record<string, unknown> | null) | null = null;
    const script: CarrierScript = {
      outbound: frame => void ids.set(String(frame.id), String(frame.type)),
      inbound: frame => {
        if (frame.type !== "result" || !rewrite) return "pass";
        const replaced = rewrite(ids.get(String(frame.id)) ?? "", frame.result as Record<string, unknown>);
        return replaced ? [{ ...frame, result: replaced }] : "pass";
      },
    };
    const c = await testController(socketCarrier(() => h.socketPath, undefined, script));
    await pairWithHarness(h, c, { web: FULL });
    let session = await connected(c);

    // A success without its result: the create may have run, so it stays uncertain and the connection ends.
    rewrite = type => (type === "operate" ? { ok: true } : null);
    const created = await session.operate("workspace.create", repoDestination("web"), {});
    expect(created).toMatchObject({ ok: false, reason: "uncertain" });
    expect(await session.ended).toMatchObject({ state: "unreachable" });
    expect(c.controller.uncertainSends(HOST)).toHaveLength(1);

    for (const bad of [
      { ok: true, result: { state: "succeeded" } },
      { ok: true, result: { state: "succeeded", result: { workspaceId: "not-a-uuid" } } },
      { ok: true, result: { state: "unconfirmed", operationId: randomUUID() } },
      { ok: true, result: { state: "accepted", extra: 1 } },
    ]) {
      session = await connected(c);
      rewrite = type => (type === "status" ? bad : null);
      expect(await session.statusOf(created.operationId!), JSON.stringify(bad)).toEqual({ ok: false, reason: "invalid-response" });
      expect(await session.ended).toMatchObject({ state: "unreachable" });
      expect(c.controller.uncertainSends(HOST)).toEqual([expect.objectContaining({ operationId: created.operationId, status: "sent" })]);
    }
    session = await connected(c);
    rewrite = null;
    expect(await session.retry(created.operationId!)).toEqual({ ok: false, reason: "not-unconfirmed" });
    // The genuine status settles it.
    expect(await session.statusOf(created.operationId!)).toMatchObject({ ok: true, result: { state: "succeeded" } });
    expect(c.controller.uncertainSends(HOST)).toEqual([]);
    expect(h.port.workspaces.size).toBe(1);

    // A read whose rows are not the host's shape reaches nobody.
    rewrite = type => (type === "read" ? { ok: true, result: { workspaces: [{ workspaceId: randomUUID(), injected: true }] } } : null);
    expect(await session.read("workspace.list")).toEqual({ ok: false, reason: "invalid-response" });
    expect(await session.ended).toMatchObject({ state: "unreachable" });
  });

  it("lists the host's agents for Run agent, with no destination, and refuses a row naming host detail", async () => {
    const h = await deviceHarness();
    const list = { checkedAt: 1, agents: [{ provider: "claude", installed: { version: "2.1.341", supported: true },
      runtime: { source: "installed", version: "2.1.341", supported: true }, signIn: "signed-in", allowed: true, unavailable: [] }] };
    let answer: unknown = list;
    const listAgents = vi.fn(async () => answer);
    Object.assign(h.port, { listAgents });
    const c = await testController(socketCarrier(() => h.socketPath));
    await pairWithHarness(h, c, { web: ["read", "run-agent"] });
    let session = await connected(c);
    expect(await session.read("agents.list", undefined, { refresh: true })).toEqual({ ok: true, result: list });
    expect(listAgents).toHaveBeenCalledWith({ refresh: true }, { free: false, last: expect.any(Function) });
    expect(await session.read("agents.list", workspaceDestination(uuid(9)))).toEqual({ ok: false, reason: "invalid-request" });
    expect(await session.read("agents.list", undefined, { refresh: "yes" })).toEqual({ ok: false, reason: "invalid-params" });
    expect(listAgents).toHaveBeenCalledTimes(1);
    answer = { ...list, agents: [{ ...list.agents[0], executable: "/usr/local/bin/claude" }] };
    // The host's own contract check refuses it before it is sent.
    expect(await session.read("agents.list")).toMatchObject({ ok: false });

    const other = await deviceHarness({ hostId: uuid(77) });
    const d = await testController(socketCarrier(() => other.socketPath));
    await pairWithHarness(other, d, { web: ["read"] });
    const outcome = await d.controller.connect(uuid(77));
    if (!outcome.ok) throw new Error("connect failed");
    sessions.push(session = outcome.session);
    // Refused before anything is sent: no repository grants Run agent.
    expect(await session.read("agents.list")).toEqual({ ok: false, reason: "capability-not-granted" });
  });

  it("ends the session on an event outside the host's shape, and delivers none of it", async () => {
    const h = await deviceHarness();
    let tamper = false;
    const c = await testController(socketCarrier(() => h.socketPath, undefined, {
      inbound: frame => (tamper && frame.type === "event" ? [{ ...frame, event: { ...(frame.event as object), html: "<b>x</b>" } }] : "pass"),
    }));
    await pairWithHarness(h, c, { web: FULL });
    const events: RemoteHostEventView[] = [];
    const session = await connected(c, { onEvent: event => events.push(event) });
    const turn = await startTurn(session);
    h.port.text(turn.turnId, "fine");
    await until(() => events.length === 1, "the first event");
    tamper = true;
    h.port.text(turn.turnId, "tampered");
    expect(await session.ended).toMatchObject({ state: "unreachable" });
    expect(events.map(event => (event as { text?: string }).text)).toEqual(["fine"]);
  });
});

describe("a send that may have run stays visible", () => {
  it("keeps every refusal that does not rule out a run, settles only a recorded failure or a refusal before any receipt", async () => {
    const h = await deviceHarness();
    let reply: Record<string, unknown> | null = null;
    let operateId: string | null = null;
    let rewriteParams = false;
    const c = await testController(socketCarrier(() => h.socketPath, undefined, {
      outbound: frame => {
        if (frame.type !== "operate") return;
        operateId = String(frame.id);
        return rewriteParams ? { ...frame, params: { baseBranch: "../main" } } : undefined;
      },
      inbound: frame => (reply && frame.type === "result" && frame.id === operateId ? [{ ...frame, result: reply }] : "pass"),
    }));
    await pairWithHarness(h, c, { web: FULL });
    const session = await connected(c);

    // The host ran the create and settled it, then refused delivery: access changed meanwhile.
    reply = { ok: false, reason: "expired" };
    const refusedAfter = await session.operate("workspace.create", repoDestination("web"), {});
    expect(refusedAfter).toMatchObject({ ok: false, reason: "expired" });
    // A settlement that threw after the work started reaches the controller as a bare "failed".
    reply = { ok: false, reason: "failed" };
    const bareFailure = await session.operate("workspace.create", repoDestination("web"), {});
    expect(c.controller.uncertainSends(HOST)).toEqual([
      expect.objectContaining({ operationId: refusedAfter.operationId, status: "may-have-run" }),
      expect.objectContaining({ operationId: bareFailure.operationId, status: "may-have-run" }),
    ]);
    expect(h.port.workspaces.size).toBe(2);

    // A failure the host recorded is conclusive.
    reply = { ok: false, reason: "failed", error: { code: "host-operation-failed", message: "The host could not do that." } };
    await session.operate("workspace.create", repoDestination("web"), {});
    expect(c.controller.uncertainSends(HOST)).toHaveLength(2);
    reply = null;
    expect(h.port.workspaces.size).toBe(3);

    // So is a refusal the host gives before it claims a receipt: params the host does not admit, put on the wire in place of the ones sent.
    rewriteParams = true;
    const refusedBefore = await session.operate("workspace.create", repoDestination("web"), {});
    rewriteParams = false;
    expect(refusedBefore).toMatchObject({ ok: false, reason: "invalid-params" });
    expect(h.port.workspaces.size).toBe(3);
    expect(hostReceipt(h, refusedBefore.operationId!)).toBeUndefined();
    expect(c.controller.uncertainSends(HOST)).toHaveLength(2);
    expect(fs.readdirSync(c.profile.uncertain)).not.toContain(`${refusedBefore.operationId}.json`);

    // The host's receipt resolves one of them; the other stays until the owner dismisses it.
    expect(await session.statusOf(refusedAfter.operationId!)).toMatchObject({ ok: true, result: { state: "succeeded" } });
    expect(c.controller.uncertainSends(HOST)).toEqual([expect.objectContaining({ operationId: bareFailure.operationId })]);
  });

  it("asks one status at a time per send, and never reads a held receipt as unconfirmed again", async () => {
    const h = await deviceHarness();
    const gate: DropGate = { dropNext: false };
    const statusIds: string[] = [];
    let holdFirst = false;
    let heldFirst = false;
    let answer: Record<string, unknown> | null = null;
    const carrier = socketCarrier(() => h.socketPath, gate, {
      outbound: frame => void (frame.type === "status" && statusIds.push(String(frame.id))),
      inbound: frame => {
        if (frame.type !== "result" || !statusIds.includes(String(frame.id))) return "pass";
        if (holdFirst && frame.id === statusIds[0]) {
          heldFirst = true;
          return "hold";
        }
        return answer ? [{ ...frame, result: answer }] : "pass";
      },
    });
    const c = await testController(carrier, { timeoutMs: 2_000 });
    await pairWithHarness(h, c, { web: FULL });
    const session = await connected(c);
    gate.dropNext = true;
    const lost = await session.operate("workspace.create", repoDestination("web"), {});
    holdFirst = true;
    const older = session.statusOf(lost.operationId!);
    const newer = session.statusOf(lost.operationId!);
    await until(() => heldFirst, "the first status answer, held");
    // The second lookup waits for the first: while the first answer is held, it has not been asked.
    expect(statusIds).toHaveLength(1);
    answer = { ok: true, result: { state: "accepted" } };
    holdFirst = false;
    carrier.release();
    expect(await older).toMatchObject({ ok: true, result: { state: "unconfirmed" } });
    expect(await newer).toEqual({ ok: true, result: { state: "accepted" } });
    expect(statusIds).toHaveLength(2);
    expect(c.controller.uncertainSends(HOST)).toEqual([expect.objectContaining({ status: "accepted" })]);
    expect(await session.retry(lost.operationId!)).toEqual({ ok: false, reason: "not-unconfirmed" });

    // A later unconfirmed (no receipt) never undoes a receipt the host reported, and the caller hears the receipt.
    answer = { ok: true, result: { state: "unconfirmed", operationId: lost.operationId } };
    expect(await session.statusOf(lost.operationId!)).toEqual({ ok: true, result: { state: "accepted" } });
    expect(c.controller.uncertainSends(HOST)).toEqual([expect.objectContaining({ status: "accepted" })]);
    expect(await session.retry(lost.operationId!)).toEqual({ ok: false, reason: "not-unconfirmed" });
    expect(h.port.workspaces.size).toBe(0);
  });
});

describe("an unsuccessful admission closes its run", () => {
  it("closes the run when recording the host as seen fails, or a sync callback throws", async () => {
    const h = await deviceHarness();
    const open = recording(socketCarrier(() => h.socketPath));
    const c = await testController(open);
    await pairWithHarness(h, c, { web: FULL });
    const seen = c.store.seen.bind(c.store);
    c.store.seen = () => {
      throw new Error("disk full");
    };
    expect(await c.controller.connect(HOST)).toEqual({ ok: false, reading: { state: "unreachable", cause: "store-unavailable" } });
    expect(open.connections.at(-1)!.stream.destroyed).toBe(true);
    c.store.seen = seen;

    expect(await c.controller.connect(HOST, {
      onSync: () => {
        throw new Error("renderer gone");
      },
    })).toEqual({ ok: false, reading: { state: "unreachable", cause: "sync-failed" } });
    expect(open.connections.at(-1)!.stream.destroyed).toBe(true);
    expect(c.controller.status(HOST).connected).toBe(false);
    expect((await connected(c)).closed).toBe(false);
  });

  it("delivers nothing that arrives after a signed access-ended in the same chunk", async () => {
    const h = await deviceHarness();
    let lastEvent: Record<string, unknown> | null = null;
    const c = await testController(socketCarrier(() => h.socketPath, undefined, {
      inbound: frame => {
        if (frame.type === "event") lastEvent = frame;
        if (frame.type !== "access-ended" || !lastEvent) return "pass";
        const cursor = lastEvent.cursor as { sequence: number };
        // An event that would otherwise be in order, right behind the end of access.
        return [frame, { ...lastEvent, cursor: { ...cursor, sequence: cursor.sequence + 1 } }];
      },
    }));
    const host = await pairWithHarness(h, c, { web: FULL });
    const events: RemoteHostEventView[] = [];
    const session = await connected(c, { onEvent: event => events.push(event) });
    const turn = await startTurn(session);
    h.port.text(turn.turnId, "before");
    await until(() => events.length === 1, "the first event");
    h.controllers.revoke(host.controllerId);
    expect(await session.ended).toEqual({ state: "access-revoked" });
    await settle(40);
    expect(events).toHaveLength(1);
  });
});

describe("a create resolved through its status", () => {
  it.each([false, true])("settles a lost create without restoring a retired workspace (retired %s)", async retired => {
    const h = await deviceHarness();
    const gate: DropGate = { dropNext: false };
    const c = await testController(socketCarrier(() => h.socketPath, gate));
    await pairWithHarness(h, c, { web: FULL });
    const session = await connected(c);
    const hold = h.port.holdCreates();
    let lost: Awaited<ReturnType<RemoteHostSession["operate"]>>;
    try {
      const sent = session.operate("workspace.create", repoDestination("web"), {});
      // The host is creating when the connection drops.
      await hold.entered;
      session.close();
      lost = await sent;
    } finally {
      hold.release();
    }
    await vi.waitFor(() => expect(hostReceipt(h, lost.operationId!)?.state).toBe("succeeded"));
    const back = await connected(c);
    expect(back.mode).toBe("replayed");
    if (retired) {
      const [binding] = h.bindings.list(HOST, back.principal.profileId);
      expect(h.bindings.retire(binding!)).toBe(true);
      expect(await back.read("workspace.list")).toEqual({ ok: true, result: { workspaces: [] } });
    }
    const status = await back.statusOf(lost.operationId!) as { ok: true; result: { state: "succeeded"; result: { workspaceId: string } } };
    const { workspaceId } = status.result.result;
    expect(status.result.state).toBe("succeeded");
    expect(c.controller.uncertainSends(HOST)).toEqual([]);
    expect(c.controller.repositoryOf(HOST, workspaceId)).toBe(retired ? undefined : "web");
    expect(await back.operate("chats.upsert", workspaceDestination(workspaceId), { chat: { chatId: randomUUID() } }))
      .toMatchObject(retired ? { ok: false, reason: "unknown-workspace" } : { ok: true });
  });
});

describe("pairing lifecycles never cross", () => {
  it("launches nothing when the pairing is cancelled while its key is being sealed", async () => {
    const h = await deviceHarness();
    const open = socketCarrier(() => h.socketPath);
    const c = await testController(open);
    let sealed!: () => void;
    let sealing!: () => void;
    const slow = new Promise<void>(resolve => (sealed = resolve));
    const inCreate = new Promise<void>(resolve => (sealing = resolve));
    const controller = new RemoteHostController({
      profile: c.profile, store: c.store, notices: c.notices, open,
      keys: {
        forget: alias => c.keys.forget(alias),
        load: alias => c.keys.load(alias),
        create: async (alias): Promise<RemoteDeviceSigner> => {
          const signer = await c.keys.create(alias);
          sealing();
          await slow;
          return signer;
        },
      },
    });
    const abort = new AbortController();
    const pairing = controller.pair({ ssh: SSH, sshPin: SSH_PIN, controllerName: "Studio Mac", signal: abort.signal, confirmCode: async () => true });
    // Cancelled while the key is being made, not before.
    await inCreate;
    abort.abort();
    sealed();
    expect(await pairing).toEqual({ ok: false, reason: "cancelled" });
    expect(open.opened).toBe(0);
    expect(c.store.pending()).toEqual([]);
  });

  it("a recovery in flight can't complete a pairing abandoned meanwhile", async () => {
    const h = await deviceHarness();
    let dropVerdicts = true;
    let holdWelcome = false;
    const held: Array<Record<string, unknown>> = [];
    const carrier = socketCarrier(() => h.socketPath, undefined, {
      inbound: frame => {
        if (dropVerdicts && frame.type === "pair-verdict") return [];
        if (holdWelcome && (frame.type === "welcome" || held.length)) {
          held.push(frame);
          return "hold";
        }
        return "pass";
      },
    });
    const c = await testController(carrier, { timeoutMs: 2_000 });
    const pairing = c.controller.pair({ ssh: SSH, sshPin: SSH_PIN, controllerName: "Studio Mac", confirmCode: async () => true });
    await until(() => h.pairings!.pending()[0]?.state === "confirmed", "the confirmed pairing");
    expect(h.pairings!.approve(h.pairings!.pending()[0]!.pairingId, { repositories: { web: FULL } }).ok).toBe(true);
    const lost = await pairing as { pending: string };
    const pending = c.store.getPending(lost.pending)!;
    const grant = h.controllers.byDeviceKey(pending.controllerKey)!;
    dropVerdicts = false;
    holdWelcome = true;
    const recovery = c.controller.recoverPairing(lost.pending, grant.controllerId);
    await until(() => held.length > 0, "the held welcome");
    expect(c.controller.abandonPairing(lost.pending)).toBe(true);
    carrier.release();
    expect(await recovery).toEqual({ ok: false, reason: "abandoned" });
    expect(c.store.list()).toEqual([]);
    expect(c.store.pending()).toEqual([]);
  });

  it("restores the SSH identity and only its own notices across v1 migration", async () => {
    const h = await deviceHarness();
    const c = await testController(socketCarrier(() => h.socketPath));
    const host = await pairWithHarness(h, c, { web: FULL });
    const current = { hostId: HOST, alias: host.pairingAlias, controllerId: host.controllerId, operation: "workspace.create", sentAt: 1, lastStatus: "sent" as const };
    const mine = randomUUID();
    const earlier = randomUUID();
    await c.notices.record({ ...current, operationId: mine });
    // A notice left by an earlier pairing of the same host: another alias and controller.
    await c.notices.record({ ...current, operationId: earlier, alias: `zeros-${randomUUID()}`, controllerId: randomUUID() });
    const { pairingAlias, carriers, hostId, profileId, hostKey, controllerKey, controllerId, grant, pairedAt, lastSeen } = host;
    const { sshPin, ...target } = carriers.ssh!;
    const old = { hostId, profileId, hostKey, controllerKey, controllerId, grant, pairedAt, lastSeen, ssh: { ...target, hostKeyAlias: pairingAlias }, sshPin };
    fs.writeFileSync(c.profile.hosts, JSON.stringify({ version: 1, hosts: [old], pending: [] }));
    const restarted = await testController(socketCarrier(() => h.socketPath), { dir: c.dir, sealing: c.sealing });
    expect(restarted.controller.uncertainSends(HOST)).toEqual([expect.objectContaining({ operationId: mine, status: "may-have-run" })]);
    const connected = await restarted.controller.connect(hostId);
    if (!connected.ok) throw new Error("migration lost SSH admission");
    expect(connected.session.principal.controllerId).toBe(controllerId);
    connected.session.close();
    await connected.session.ended;
    // Never lost: the owner can still dismiss it.
    expect(restarted.controller.dismissUncertain(earlier)).toBe(true);
  });
});

describe("a notice that can't be removed", () => {
  it("never hides a confirmed result, and keeps a dismissal retryable until its notice is gone", async () => {
    const h = await deviceHarness();
    const gate: DropGate = { dropNext: false };
    const c = await testController(socketCarrier(() => h.socketPath, gate));
    await pairWithHarness(h, c, { web: FULL });
    const session = await connected(c);
    const remove = c.notices.remove.bind(c.notices);
    let removable = false;
    c.notices.remove = operationId => {
      if (!removable) throw new Error("EIO");
      remove(operationId);
    };
    const created = await session.operate("workspace.create", repoDestination("web"), {});
    expect(created).toMatchObject({ ok: true, result: { workspaceId: expect.any(String) } });
    // Learned from the confirmed result: usable at once.
    const workspaceId = (created.result as { workspaceId: string }).workspaceId;
    expect(await session.operate("chats.upsert", workspaceDestination(workspaceId), { chat: { chatId: randomUUID() } })).toMatchObject({ ok: true });
    expect(c.controller.uncertainSends(HOST)).toEqual([]);
    expect(fs.readdirSync(c.profile.uncertain)).toHaveLength(2);
    // The cleanup failure is reported on its own, apart from the results.
    expect(c.controller.noticeCleanupPending()).toHaveLength(2);
    // This controller knows they settled: their leftover notices never come back as uncertain.
    await c.controller.restoreUncertain();
    expect(c.controller.uncertainSends(HOST)).toEqual([]);
    expect(c.controller.unreadableNotices()).toEqual([]);

    gate.dropNext = true;
    const lost = await waitingOnly(session, 400, () => session.operate("chats.upsert", workspaceDestination(workspaceId), { chat: { chatId: randomUUID() } }));
    expect(lost).toMatchObject({ ok: false, reason: "uncertain" });
    expect(() => c.controller.dismissUncertain(lost.operationId!)).toThrow("EIO");
    expect(c.controller.uncertainSends(HOST)).toEqual([expect.objectContaining({ operationId: lost.operationId })]);
    removable = true;
    expect(c.controller.dismissUncertain(lost.operationId!)).toBe(true);
    expect(c.controller.uncertainSends(HOST)).toEqual([]);
    // The next settle removes the notices left before.
    expect(await session.operate("chats.upsert", workspaceDestination(workspaceId), { chat: { chatId: randomUUID() } })).toMatchObject({ ok: true });
    expect(fs.readdirSync(c.profile.uncertain)).toEqual([]);
    expect(c.controller.noticeCleanupPending()).toEqual([]);
  });
});

describe("pairing records the store replaced but could not sync", () => {
  it("acts on what the store shows: a completed pairing is paired, a forgotten host and an abandoned pairing lose their pin and key", async () => {
    const h = await deviceHarness();
    const c = await testController(socketCarrier(() => h.socketPath));
    const complete = c.store.completePending.bind(c.store);
    c.store.completePending = (alias, record) => {
      complete(alias, record);
      throw new PairedHostStoreError("sync failed", true);
    };
    const host = await pairWithHarness(h, c, { web: FULL });
    expect(c.store.get(HOST)).toEqual(host);
    expect(c.controller.pendingPairings()).toEqual([]);

    const forget = c.store.forget.bind(c.store);
    c.store.forget = hostId => {
      forget(hostId);
      throw new PairedHostStoreError("sync failed", true);
    };
    c.controller.forget(HOST);
    expect(c.store.list()).toEqual([]);
    expect(fs.readdirSync(c.profile.pins)).toEqual([]);
    expect(fs.readdirSync(c.profile.keys)).toEqual([]);
  });

  it("keeps a pairing recoverable when completing it replaced nothing, and abandons one whose removal replaced the file", async () => {
    const h = await deviceHarness();
    const carrier = socketCarrier(() => h.socketPath, undefined, { inbound: frame => (frame.type === "pair-verdict" ? [] : "pass") });
    const c = await testController(carrier, { timeoutMs: 2_000 });
    const pairing = c.controller.pair({ ssh: SSH, sshPin: SSH_PIN, controllerName: "Studio Mac", confirmCode: async () => true });
    await until(() => h.pairings!.pending()[0]?.state === "confirmed", "the confirmed pairing");
    expect(h.pairings!.approve(h.pairings!.pending()[0]!.pairingId, { repositories: { web: FULL } }).ok).toBe(true);
    const lost = await pairing as { pending: string };
    const controllerId = h.controllers.byDeviceKey(c.store.getPending(lost.pending)!.controllerKey)!.controllerId;
    const complete = c.store.completePending.bind(c.store);
    c.store.completePending = () => {
      throw new PairedHostStoreError("disk full");
    };
    expect(await c.controller.recoverPairing(lost.pending, controllerId)).toEqual({ ok: false, reason: "store-unavailable", pending: lost.pending });
    expect(c.controller.pendingPairings()).toEqual([expect.objectContaining({ alias: lost.pending })]);
    c.store.completePending = complete;

    const removePending = c.store.removePending.bind(c.store);
    c.store.removePending = alias => {
      removePending(alias);
      throw new PairedHostStoreError("sync failed", true);
    };
    expect(c.controller.abandonPairing(lost.pending)).toBe(true);
    expect(c.store.pending()).toEqual([]);
    expect(fs.readdirSync(c.profile.pins)).toEqual([]);
    expect(fs.readdirSync(c.profile.keys)).toEqual([]);
  });

  it("removes a forgotten pairing's key even when its pin can't be removed, and removes the pin on the next try", async () => {
    const h = await deviceHarness();
    const c = await testController(socketCarrier(() => h.socketPath));
    const host = await pairWithHarness(h, c, { web: FULL });
    const pinFile = path.join(c.profile.pins, `${host.pairingAlias}.pin`);
    // A pin name unlink refuses: a folder with something in it.
    fs.rmSync(pinFile);
    fs.mkdirSync(pinFile, { mode: 0o700 });
    fs.writeFileSync(path.join(pinFile, "inside"), "", { mode: 0o600, flag: "wx" });
    c.controller.forget(HOST);
    expect(c.store.list()).toEqual([]);
    expect(fs.readdirSync(c.profile.keys)).toEqual([]);
    expect(fs.readdirSync(c.profile.pins)).toEqual([`${host.pairingAlias}.pin`]);

    fs.rmSync(pinFile, { recursive: true });
    fs.writeFileSync(pinFile, "pin", { mode: 0o600, flag: "wx" });
    expect(c.controller.abandonPairing(`zeros-${randomUUID()}`)).toBe(false);
    expect(fs.readdirSync(c.profile.pins)).toEqual([]);
  });
});

describe("pairing deadlines and abandonment", () => {
  it("never hands back an alias abandoned while its first attempt waits for the verdict", async () => {
    const h = await deviceHarness();
    const carrier = socketCarrier(() => h.socketPath, undefined, { inbound: frame => (frame.type === "pair-verdict" ? [] : "pass") });
    const c = await testController(carrier, { timeoutMs: 2_000 });
    const pairing = c.controller.pair({ ssh: SSH, sshPin: SSH_PIN, controllerName: "Studio Mac", confirmCode: async () => true });
    await until(() => h.pairings!.pending()[0]?.state === "confirmed", "the confirmed pairing");
    const [waiting] = c.controller.pendingPairings();
    expect(c.controller.abandonPairing(waiting!.alias)).toBe(true);
    expect(await pairing).toEqual({ ok: false, reason: "abandoned" });
    expect(c.store.pending()).toEqual([]);
    expect(fs.readdirSync(c.profile.pins)).toEqual([]);
    expect(fs.readdirSync(c.profile.keys)).toEqual([]);
  });

  it("cancels when the owner's answer is processed after the deadline, and confirms nothing", async () => {
    const h = await deviceHarness({ pairingTtlMs: 60_000 });
    const script = counting();
    const c = await testController(socketCarrier(() => h.socketPath, undefined, script), { now: () => h.clock.now });
    const outcome = await c.controller.pair({
      ssh: SSH, sshPin: SSH_PIN, controllerName: "Studio Mac",
      confirmCode: async view => {
        // The owner answered, but the answer is handled only at the deadline.
        h.clock.now = view.expiresAt;
        return true;
      },
    });
    expect(outcome).toEqual({ ok: false, reason: "expired" });
    expect(script.sent["pair-confirm"] ?? 0).toBe(0);
    expect(script.sent["pair-cancel"]).toBe(1);
    expect(c.store.pending()).toEqual([]);
  });
});

describe("what a session learns and delivers", () => {
  it("finds a create that completes after a newer empty list", async () => {
    const h = await deviceHarness();
    const c = await testController(socketCarrier(() => h.socketPath));
    await pairWithHarness(h, c, { web: FULL });
    const session = await connected(c);
    const hold = h.port.holdCreates();
    const created = session.operate("workspace.create", repoDestination("web"), {});
    await hold.entered;
    try {
      expect(await session.read("workspace.list")).toEqual({ ok: true, result: { workspaces: [] } });
    } finally {
      hold.release();
    }
    const reply = await created;
    expect(reply.ok).toBe(true);
    const { workspaceId } = reply.result as { workspaceId: string };
    expect(c.controller.repositoryOf(HOST, workspaceId)).toBe("web");
    expect(h.port.workspaces.size).toBe(1);
  });

  it("keeps a workspace it created while an older list was out", async () => {
    const h = await deviceHarness();
    const c = await testController(socketCarrier(() => h.socketPath));
    await pairWithHarness(h, c, { web: FULL });
    const session = await connected(c);
    const first = await session.operate("workspace.create", repoDestination("web"), {});
    expect(first.ok).toBe(true);
    const hold = h.port.holdGets();
    let list: Promise<RemoteCallResult>;
    let created: Awaited<ReturnType<RemoteHostSession["operate"]>>;
    try {
      list = session.read("workspace.list");
      // The host read its bindings and waits on the workspace: a create now is newer than this list.
      await hold.entered;
      created = await session.operate("workspace.create", repoDestination("web"), {});
      expect(created.ok).toBe(true);
    } finally {
      hold.release();
    }
    const listed = await list as { ok: true; result: { workspaces: Array<{ workspaceId: string }> } };
    const workspaceId = (created.result as { workspaceId: string }).workspaceId;
    expect(listed.result.workspaces.map(row => row.workspaceId)).not.toContain(workspaceId);
    expect(await session.operate("chats.upsert", workspaceDestination(workspaceId), { chat: { chatId: randomUUID() } })).toMatchObject({ ok: true });
  });

  it("lets a consumer answer a prompt from inside the event callback", async () => {
    const h = await deviceHarness();
    const c = await testController(socketCarrier(() => h.socketPath));
    await pairWithHarness(h, c, { web: FULL });
    let answered: Promise<RemoteCallResult> | null = null;
    const session: RemoteHostSession = await connected(c, {
      onEvent: event => {
        if (event.kind !== "permission" || answered) return;
        answered = session.answer({
          destination: { hostId: HOST, workspaceId: event.workspaceId }, requestId: event.requestId,
          resolverEpoch: event.resolverEpoch, turnId: event.turnId, kind: "permission",
        }, { decision: "allow" });
      },
    });
    const turn = await startTurn(session);
    h.port.permission(turn.turnId);
    await until(() => answered !== null, "the permission prompt");
    expect(await answered).toEqual({ ok: true, result: { answered: true } });
    expect(h.port.answers).toHaveLength(1);
  });

  it("shows a permission title the host cut to fit, and stays connected", async () => {
    const h = await deviceHarness();
    const c = await testController(socketCarrier(() => h.socketPath));
    await pairWithHarness(h, c, { web: FULL });
    const events: RemoteHostEventView[] = [];
    const session = await connected(c, { onEvent: event => events.push(event) });
    const turn = await startTurn(session);
    h.port.permission(turn.turnId, "x".repeat(5_000));
    await until(() => events.some(event => event.kind === "permission"), "the permission prompt");
    const shown = events.find(event => event.kind === "permission") as { title: string };
    expect(shown.title).toHaveLength(4096);
    expect(shown.title.endsWith("\u2026")).toBe(true);
    expect(session.closed).toBe(false);
    const pending = await session.pending() as { ok: true; result: { requests: Array<{ title?: string }> } };
    expect(pending.result.requests[0]?.title).toBe(shown.title);
  });

  it("accepts a diff whose binary files have no line counts", async () => {
    const h = await deviceHarness();
    let diffId: string | null = null;
    const diff = { files: [{ path: "logo.png", additions: null, deletions: null }, { path: "README.md", additions: 1, deletions: 1 }], patch: "", truncated: false };
    const c = await testController(socketCarrier(() => h.socketPath, undefined, {
      outbound: frame => void (frame.type === "read" && (frame.request as { operation: string }).operation === "git.diff" && (diffId = String(frame.id))),
      inbound: frame => (frame.type === "result" && frame.id === diffId ? [{ ...frame, result: { ok: true, result: diff } }] : "pass"),
    }));
    await pairWithHarness(h, c, { web: FULL });
    const session = await connected(c);
    const created = await session.operate("workspace.create", repoDestination("web"), {});
    const workspaceId = (created.result as { workspaceId: string }).workspaceId;
    expect(await session.read("git.diff", workspaceDestination(workspaceId))).toEqual({ ok: true, result: diff });
    expect(session.closed).toBe(false);
  });

  it.each([undefined, 16])("rejects a valid binary reply beyond the requested limit %s", async maxBytes => {
    const h = await deviceHarness();
    const bytes = Buffer.alloc((maxBytes ?? 512 * 1024) + 1);
    const result = { path: "logo.png", encoding: "base64", base64: bytes.toString("base64"),
      digest: createHash("sha256").update(bytes).digest("hex") };
    let readId: unknown;
    const c = await testController(socketCarrier(() => h.socketPath, undefined, {
      outbound: frame => { if (frame.type === "read") readId = frame.id; },
      inbound: frame => frame.type === "result" && frame.id === readId ? [{ ...frame, result: { ok: true, result } }] : "pass",
    }));
    await pairWithHarness(h, c, { web: FULL });
    const session = await connected(c);
    const created = await session.operate("workspace.create", repoDestination("web"), {});
    const dest = workspaceDestination((created.result as { workspaceId: string }).workspaceId);
    const params = { path: result.path, encoding: result.encoding, ...(maxBytes === undefined ? {} : { maxBytes }) };
    expect(await session.read("checkout.read", dest, params)).toEqual({ ok: false, reason: "invalid-response" });
    expect(session.closed).toBe(true);
  });

  it.each([
    ["is accepted", {}, true],
    ["names another offset", { offset: 4 }, false],
    ["is shorter than the rest of the file", { base64: Buffer.alloc(3).toString("base64") }, false],
    ["is longer than asked", { base64: Buffer.alloc(5).toString("base64"), size: 12 }, false],
    ["has no size", { size: undefined }, false],
  ])("a ranged chunk that %s", async (_, change, accepted) => {
    const h = await deviceHarness();
    const result = { path: "logo.png", encoding: "base64", base64: Buffer.alloc(4).toString("base64"), digest: "a".repeat(64),
      offset: 0, size: 10, ...change };
    let readId: unknown;
    const c = await testController(socketCarrier(() => h.socketPath, undefined, {
      outbound: frame => { if (frame.type === "read") readId = frame.id; },
      inbound: frame => frame.type === "result" && frame.id === readId ? [{ ...frame, result: { ok: true, result } }] : "pass",
    }));
    await pairWithHarness(h, c, { web: FULL });
    const session = await connected(c);
    const created = await session.operate("workspace.create", repoDestination("web"), {});
    const dest = workspaceDestination((created.result as { workspaceId: string }).workspaceId);
    const read = await session.read("checkout.read", dest, { path: "logo.png", encoding: "base64", offset: 0, maxBytes: 4 });
    expect(read).toEqual(accepted ? { ok: true, result: JSON.parse(JSON.stringify(result)) } : { ok: false, reason: "invalid-response" });
    expect(session.closed).toBe(!accepted);
  });

  it.each([
    ["another upload", { uploadId: randomUUID(), state: "receiving", received: 4 }, false],
    ["fewer bytes than the chunk ends at", { state: "receiving", received: 3 }, false],
    ["a file written before its last byte", { state: "written", path: "big.bin", digest: "b".repeat(64) }, false],
    ["the bytes received", { state: "receiving", received: 4 }, true],
    ["a restart", { state: "restart" }, true],
  ])("an upload reply naming %s", async (_, reply, accepted) => {
    const h = await deviceHarness();
    const uploadId = randomUUID();
    let operateId: unknown;
    const c = await testController(socketCarrier(() => h.socketPath, undefined, {
      outbound: frame => {
        if (frame.type === "operate" && (frame.request as { operation: string }).operation === "checkout.upload") operateId = frame.id;
      },
      inbound: frame => frame.type === "result" && frame.id === operateId
        ? [{ ...frame, result: { ok: true, result: { uploadId, ...reply } } }] : "pass",
    }));
    await pairWithHarness(h, c, { web: [...FULL, "edit"] });
    const session = await connected(c);
    const created = await session.operate("workspace.create", repoDestination("web"), {});
    const dest = workspaceDestination((created.result as { workspaceId: string }).workspaceId);
    const params = { uploadId, path: "big.bin", size: 10, digest: "b".repeat(64), offset: 0, encoding: "base64",
      base64: Buffer.alloc(4).toString("base64") };
    const sent = await session.operate("checkout.upload", dest, params);
    expect(sent.ok).toBe(accepted);
    expect(session.closed).toBe(!accepted);
  });

  const head = "1".repeat(40), target = "2".repeat(40), merge = "3".repeat(40), index = "4".repeat(64);
  const stopped = { state: "conflicted", sha: head, conflicts: ["shared.txt"], truncated: false };
  const untracked = { state: "untracked", sha: head, paths: [".env"], truncated: false };
  it.each([
    ["git.merge", { mode: "merge", includeUntracked: true }, untracked, true],
    ["git.merge", { mode: "ff-only", includeUntracked: true }, { ...untracked, paths: [], truncated: true }, true],
    ["git.merge", { mode: "ff-only", includeUntracked: true }, { state: "dirty", sha: head }, true],
    ["git.merge", { mode: "merge" }, untracked, false],
    ["git.merge", { mode: "merge", includeUntracked: true }, { ...untracked, sha: target }, false],
    ["git.merge", { mode: "merge", includeUntracked: true }, { ...untracked, paths: [] }, false],
    ["git.merge", { mode: "merge" }, { state: "merged", sha: merge }, true],
    ["git.merge", { mode: "ff-only" }, { state: "merged", sha: merge }, false],
    ["git.merge", { mode: "merge" }, stopped, true],
    ["git.merge", { mode: "merge" }, { ...stopped, sha: target }, false],
    ["git.merge", { mode: "ff-only" }, stopped, false],
    ["git.merge", { mode: "merge" }, { state: "diverged", sha: head }, false],
    ["git.merge", { mode: "ff-only" }, { state: "diverged", sha: head }, true],
    ["git.continue", {}, { state: "merged", sha: merge }, true],
    ["git.continue", {}, stopped, true],
    ["git.continue", { kind: "rebase" }, { state: "continued", sha: merge }, true],
    ["git.continue", { kind: "revert" }, { state: "merged", sha: merge }, false],
    ["git.rebase", {}, { state: "dirty", sha: target }, false],
    ["git.cherryPick", {}, { state: "picked", sha: merge }, true],
    ["git.revert", {}, { state: "picked", sha: merge }, false],
    ["git.reset", { mode: "mixed" }, { sha: head }, false],
    ["git.reset", { mode: "soft" }, { sha: target }, true],
    ["git.abort", { kind: "merge" }, { state: "aborted", kind: "merge", sha: head }, true],
    ["git.abort", { kind: "merge" }, { state: "aborted", kind: "revert", sha: head }, false],
  ] as const)("a %s reply to %j: %j", async (operation, change, reply, accepted) => {
    const h = await deviceHarness();
    let operateId: unknown;
    const c = await testController(socketCarrier(() => h.socketPath, undefined, {
      outbound: frame => {
        if (frame.type === "operate" && (frame.request as { operation: string }).operation === operation) operateId = frame.id;
      },
      inbound: frame => frame.type === "result" && frame.id === operateId ? [{ ...frame, result: { ok: true, result: reply } }] : "pass",
    }));
    await pairWithHarness(h, c, { web: [...FULL, "edit", "commit-local"] });
    const session = await connected(c);
    const created = await session.operate("workspace.create", repoDestination("web"), {});
    const dest = workspaceDestination((created.result as { workspaceId: string }).workspaceId);
    const base: Record<string, unknown> = operation === "git.merge" ? { expectedHead: head, expectedTarget: target }
      : operation === "git.continue" || operation === "git.abort"
        ? { kind: "merge", expectedTarget: target, expectedIndexFingerprint: index }
        : { expectedHead: head, expectedTarget: target, expectedIndexFingerprint: index };
    const params = { ...base, ...change };
    expect((await session.operate(operation, dest, params)).ok).toBe(accepted);
    expect(session.closed).toBe(!accepted);
  });

  it("settles a merge the host refused for a missing Git identity, with its reason", async () => {
    const h = await deviceHarness();
    Object.assign(h.port, { changeCheckout: async () => { throw new CheckoutRefused("git-identity-missing"); } });
    const c = await testController(socketCarrier(() => h.socketPath));
    await pairWithHarness(h, c, { web: [...FULL, "edit", "commit-local"] });
    const session = await connected(c);
    const created = await session.operate("workspace.create", repoDestination("web"), {});
    const dest = workspaceDestination((created.result as { workspaceId: string }).workspaceId);
    const refused = await session.operate("git.continue", dest, { kind: "merge", expectedTarget: target, expectedIndexFingerprint: index });
    expect(refused).toMatchObject({
      ok: false, reason: "failed", error: { code: "git-identity-missing", message: "Git has no name and email on that computer. Set them there, then try again." },
    });
    expect(c.controller.uncertainSends(HOST)).toEqual([]);
    expect(session.closed).toBe(false);
  });

  const status = { indexFingerprint: index, files: [{ path: "shared.txt", index: "U", worktree: "U" }], truncated: false };
  const side = { path: "shared.txt", text: "ours\n", digest: createHash("sha256").update("ours\n").digest("hex") };
  it.each([
    ["git.status", { includeOperation: true }, { ...status, operation: { kind: "merge", target } }, true],
    ["git.status", { includeOperation: true }, status, false],
    ["git.status", {}, { ...status, operation: null }, false],
    ["git.show", { stage: 2, path: "shared.txt" }, { ...side, stage: 2 }, true],
    ["git.show", { stage: 2, path: "shared.txt" }, { ...side, stage: 3 }, false],
    ["git.show", { stage: 2, path: "shared.txt" }, { ...side, sha: head }, false],
  ] as const)("a %s reply to %j: %j", async (operation, params, reply, accepted) => {
    const h = await deviceHarness();
    let readId: unknown;
    const c = await testController(socketCarrier(() => h.socketPath, undefined, {
      outbound: frame => { if (frame.type === "read") readId = frame.id; },
      inbound: frame => frame.type === "result" && frame.id === readId ? [{ ...frame, result: { ok: true, result: reply } }] : "pass",
    }));
    await pairWithHarness(h, c, { web: FULL });
    const session = await connected(c);
    const created = await session.operate("workspace.create", repoDestination("web"), {});
    const dest = workspaceDestination((created.result as { workspaceId: string }).workspaceId);
    expect((await session.read(operation, dest, params)).ok).toBe(accepted);
    expect(session.closed).toBe(!accepted);
  });

  it("tells a caller that joins a live connection that its options were not registered", async () => {
    const h = await deviceHarness();
    const c = await testController(socketCarrier(() => h.socketPath));
    await pairWithHarness(h, c, { web: FULL });
    const first = await c.controller.connect(HOST);
    expect(first.ok && first.reused).toBeUndefined();
    if (first.ok) sessions.push(first.session);
    const again = await c.controller.connect(HOST, { onEvent: () => undefined });
    expect(again).toMatchObject({ ok: true, reused: true });
    expect(again.ok && first.ok && again.session === first.session).toBe(true);
  });
});
