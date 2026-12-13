// What the controller sends and believes, checked against review 10: every
// outbound path is authorized first, every host payload is checked whole,
// a send that may have run stays visible, an unsuccessful admission closes
// its run, and pairing lifecycles never cross.

import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import type { RemoteDeviceSigner } from "@zeros/protocol/remote-pairing";
import {
  FULL, HOST, repoDestination, settle, startHarness, tempDir, uuid, workspaceDestination, type Harness,
} from "../../../src/engine/transport/__tests__/remote-host-fixtures";
import {
  RemoteHostController, type CarrierConnection, type ConnectOptions, type OpenCarrier, type RemoteHostEventView, type RemoteHostSession,
} from "../controller";
import {
  pairWithHarness, socketCarrier, SSH, SSH_PIN, testController, type CarrierScript, type DropGate, type TestController,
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

async function deviceHarness(options: { hostId?: string } = {}) {
  const h = await startHarness(tempDir(), { device: {}, ...(options.hostId ? { hostId: options.hostId } : {}) });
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

  it("asks no status with the original parameters once the grant expired or changed", async () => {
    const h = await deviceHarness();
    const clock = { now: h.clock.now };
    const gate: DropGate = { dropNext: false };
    const script = counting();
    const c = await testController(socketCarrier(() => h.socketPath, gate, script), { now: () => clock.now, timeoutMs: 400 });
    const host = await pairWithHarness(h, c, { web: FULL }, h.clock.now + 60_000);
    const session = await connected(c);
    gate.dropNext = true;
    const lost = await session.operate("workspace.create", repoDestination("web"), {});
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
    // Still shown: it was never resolved.
    expect(c.controller.uncertainSends(HOST)).toEqual([{ operationId: lost.operationId, operation: "workspace.create", status: "sent", sentAt: expect.any(Number) }]);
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
    const c = await testController(socketCarrier(() => h.socketPath, undefined, {
      outbound: frame => void (frame.type === "operate" && (operateId = String(frame.id))),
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

    // A failure the host recorded, and a refusal before any receipt, are conclusive.
    reply = { ok: false, reason: "failed", error: { code: "host-operation-failed", message: "The host could not do that." } };
    await session.operate("workspace.create", repoDestination("web"), {});
    reply = { ok: false, reason: "invalid-params" };
    await session.operate("workspace.create", repoDestination("web"), {});
    expect(c.controller.uncertainSends(HOST)).toHaveLength(2);

    // The host's receipt resolves one of them; the other stays until the owner dismisses it.
    reply = null;
    expect(await session.statusOf(refusedAfter.operationId!)).toMatchObject({ ok: true, result: { state: "succeeded" } });
    expect(c.controller.uncertainSends(HOST)).toEqual([expect.objectContaining({ operationId: bareFailure.operationId })]);
  });

  it("asks one status at a time per send, and never reads a held receipt as unconfirmed again", async () => {
    const h = await deviceHarness();
    const gate: DropGate = { dropNext: false };
    const statusIds: string[] = [];
    let holdFirst = false;
    let answer: Record<string, unknown> | null = null;
    const carrier = socketCarrier(() => h.socketPath, gate, {
      outbound: frame => void (frame.type === "status" && statusIds.push(String(frame.id))),
      inbound: frame => {
        if (frame.type !== "result" || !statusIds.includes(String(frame.id))) return "pass";
        if (holdFirst && frame.id === statusIds[0]) return "hold";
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
    await settle(80);
    // The second lookup waits for the first: its answer can never arrive before the older one's.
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
  it("teaches the controller the recovered workspace, so it can be used at once", async () => {
    const h = await deviceHarness();
    const gate: DropGate = { dropNext: false };
    const c = await testController(socketCarrier(() => h.socketPath, gate), { timeoutMs: 400 });
    await pairWithHarness(h, c, { web: FULL });
    const session = await connected(c);
    let release!: () => void;
    h.port.holdCreate = new Promise<void>(resolve => (release = resolve));
    const sent = session.operate("workspace.create", repoDestination("web"), {});
    await settle(80);
    session.close();
    const lost = await sent;
    release();
    h.port.holdCreate = null;
    await settle(60);
    // Same boot: it replays rather than resyncs, so only the status can teach it the new workspace.
    const back = await connected(c);
    expect(back.mode).toBe("replayed");
    const status = await back.statusOf(lost.operationId!) as { ok: true; result: { state: "succeeded"; result: { workspaceId: string } } };
    const { workspaceId } = status.result.result;
    expect(await back.operate("chats.upsert", workspaceDestination(workspaceId), { chat: { chatId: randomUUID() } })).toMatchObject({ ok: true });
  });
});

describe("pairing lifecycles never cross", () => {
  it("launches nothing when the pairing is cancelled while its key is being sealed", async () => {
    const h = await deviceHarness();
    const open = socketCarrier(() => h.socketPath);
    const c = await testController(open);
    let sealed!: () => void;
    const slow = new Promise<void>(resolve => (sealed = resolve));
    const controller = new RemoteHostController({
      profile: c.profile, store: c.store, notices: c.notices, open,
      keys: {
        forget: alias => c.keys.forget(alias),
        load: alias => c.keys.load(alias),
        create: async (alias): Promise<RemoteDeviceSigner> => {
          const signer = await c.keys.create(alias);
          await slow;
          return signer;
        },
      },
    });
    const abort = new AbortController();
    const pairing = controller.pair({ ssh: SSH, sshPin: SSH_PIN, controllerName: "Studio Mac", signal: abort.signal, confirmCode: async () => true });
    await settle(20);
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

  it("shows a restored notice only under the pairing that sent it", async () => {
    const h = await deviceHarness();
    const c = await testController(socketCarrier(() => h.socketPath));
    const host = await pairWithHarness(h, c, { web: FULL });
    const current = { hostId: HOST, alias: host.ssh.hostKeyAlias, controllerId: host.controllerId, operation: "workspace.create", sentAt: 1, lastStatus: "sent" as const };
    const mine = randomUUID();
    const earlier = randomUUID();
    await c.notices.record({ ...current, operationId: mine });
    // A notice left by an earlier pairing of the same host: another alias and controller.
    await c.notices.record({ ...current, operationId: earlier, alias: `zeros-${randomUUID()}`, controllerId: randomUUID() });
    const restarted = await testController(socketCarrier(() => h.socketPath), { dir: c.dir, sealing: c.sealing });
    expect(restarted.controller.uncertainSends(HOST)).toEqual([expect.objectContaining({ operationId: mine, status: "may-have-run" })]);
    // Never lost: the owner can still dismiss it.
    expect(restarted.controller.dismissUncertain(earlier)).toBe(true);
  });
});
