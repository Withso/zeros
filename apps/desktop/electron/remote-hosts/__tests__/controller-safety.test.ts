import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { remoteHostOperationPermission, type RemoteEventCursor } from "@zeros/protocol/remote-host";
import { HOST_READ_PARAMS } from "../../../src/engine/host/operation-params";
import {
  FULL, HOST, repoDestination, settle, startHarness, tempDir, uuid, workspaceDestination, type Harness,
} from "../../../src/engine/transport/__tests__/remote-host-fixtures";
import { remoteLocalRefusal, type ConnectOptions, type RemoteHostSession } from "../controller";
import { readPrivateFile } from "../controller-identity";
import { recordSshHostPin } from "../ssh-carrier";
import {
  fixtureSealing, pairWithHarness, profileText, socketCarrier, SSH, SSH_PIN, testController, waitingOnly,
  type CarrierScript, type DropGate, type TestController,
} from "./controller-fixtures";
import { testHostKey } from "./ssh-keys";

const harnesses: Harness[] = [];
const sessions: RemoteHostSession[] = [];
it("lets every read about the whole computer go, and only to a computer", () => {
  const ask = (operation: string, destination: unknown) => remoteLocalRefusal({ grant: { grantEpoch: 1, repositories: {} }, principal: { hostId: HOST, profileId: uuid(1), controllerId: uuid(2), grantEpoch: 1 },
    operation, destination, now: 0, required: "read", repositoryOf: () => undefined });
  const asked = Object.keys(HOST_READ_PARAMS).filter(operation => remoteHostOperationPermission(operation));
  expect(asked).toEqual(expect.arrayContaining(["hostAgents.list", "hostUpdate.show", "hostSpaces.show"]));
  for (const operation of asked) expect([operation, ask(operation, { kind: "host", hostId: HOST }), ask(operation, workspaceDestination(uuid(3)))]).toEqual([operation, null, "invalid-request"]);
});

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

async function connected(c: TestController, hostId = HOST, options: ConnectOptions = {}) {
  const outcome = await c.controller.connect(hostId, options);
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

/** Creates a workspace and a chat, then starts a turn. */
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

/** A script that holds every frame from the host once `when` matches one, until release(). */
function holdFrom(when: (frame: Record<string, unknown>) => boolean): CarrierScript & { holding: boolean; held: Array<Record<string, unknown>> } {
  const script = {
    holding: false,
    held: [] as Array<Record<string, unknown>>,
    inbound(frame: Record<string, unknown>) {
      if (!script.holding && when(frame)) script.holding = true;
      if (!script.holding) return "pass" as const;
      script.held.push(frame);
      return "hold" as const;
    },
  };
  return script;
}

describe("Forget and publishing", () => {
  it("a Forget during admission ends the attempt: nothing is signed after it, stored, published or called back", async () => {
    const h = await deviceHarness();
    const script = holdFrom(frame => frame.type === "challenge");
    const carrier = socketCarrier(() => h.socketPath, undefined, script);
    const c = await testController(carrier);
    // Paired through another controller instance on the same profile, whose runs hold nothing.
    await pairWithHarness(h, await testController(socketCarrier(() => h.socketPath), { dir: c.dir, sealing: c.sealing }), { web: FULL });

    const events: unknown[] = [];
    const signatures = c.keys.signatures;
    const attempt = c.controller.connect(HOST, { onEvent: event => events.push(event), onSync: () => events.push("sync") });
    await until(() => script.held.length > 0, "the held challenge");
    c.controller.forget(HOST);
    carrier.release();
    expect(await attempt).toEqual({ ok: false, reading: { state: "not-set-up", cause: "forgotten" } });
    // Nothing was signed for the challenge that arrived after the Forget.
    expect(c.keys.signatures).toBe(signatures);
    expect(c.store.list()).toEqual([]);
    expect(events).toEqual([]);
    expect(c.controller.status(HOST)).toEqual({ paired: false, connected: false, reading: { state: "not-set-up" } });
  });

  it("a welcome delayed across a Forget and a new pairing never installs a session or touches the new record", async () => {
    const h = await deviceHarness();
    const script = holdFrom(frame => frame.type === "welcome");
    const carrier = socketCarrier(() => h.socketPath, undefined, script);
    const c = await testController(carrier);
    // Paired through another controller instance on the same profile, whose runs hold nothing.
    const first = await pairWithHarness(h, await testController(socketCarrier(() => h.socketPath), { dir: c.dir, sealing: c.sealing }), { web: FULL });

    const events: unknown[] = [];
    const stale = c.controller.connect(HOST, { onEvent: event => events.push(event), onSync: () => events.push("sync") });
    await until(() => script.held.length > 0, "the held welcome");
    c.controller.forget(HOST);
    // Paired again (through a run that holds nothing): a fresh alias and a fresh key.
    const again = await pairWithHarness(h, await testController(socketCarrier(() => h.socketPath), { dir: c.dir, sealing: c.sealing }), { web: ["read"] });
    expect(again.controllerKey).not.toBe(first.controllerKey);
    expect(again.pairingAlias).not.toBe(first.pairingAlias);
    const recordBefore = c.store.get(HOST);
    carrier.release();
    expect(await stale).toEqual({ ok: false, reading: { state: "not-set-up", cause: "forgotten" } });
    expect(events).toEqual([]);
    // The late welcome's grant (FULL) was never written over the new pairing's record.
    expect(c.store.get(HOST)).toEqual(recordBefore);
    expect(c.controller.status(HOST)).toEqual({ paired: true, connected: false, reading: null });
    // The new pairing connects normally.
    script.inbound = () => "pass";
    const session = await connected(c);
    expect(session.host.controllerKey).toBe(again.controllerKey);
  });

  it("hands out one session to concurrent connects only once its snapshot arrived", async () => {
    const h = await deviceHarness();
    let snapshotSent = false;
    const script: CarrierScript & { held: number } = {
      held: 0,
      outbound: frame => {
        if (frame.type === "snapshot") snapshotSent = true;
      },
      inbound: frame => {
        if (snapshotSent && frame.type === "result") {
          script.held += 1;
          return "hold";
        }
        return "pass";
      },
    };
    const carrier = socketCarrier(() => h.socketPath, undefined, script);
    const c = await testController(carrier);
    await pairWithHarness(h, c, { web: FULL });
    const one = c.controller.connect(HOST);
    const two = c.controller.connect(HOST);
    const settled: string[] = [];
    void one.then(() => settled.push("one"));
    void two.then(() => settled.push("two"));
    await until(() => script.held > 0, "the held snapshot");
    // Still syncing: not connected, and neither caller has a session.
    expect(settled).toEqual([]);
    expect(c.controller.status(HOST).connected).toBe(false);
    expect(carrier.launched).toBe(2);
    carrier.release();
    const [a, b] = await Promise.all([one, two]);
    if (!a.ok || !b.ok) throw new Error("not connected");
    sessions.push(a.session);
    expect(b.session).toBe(a.session);
    expect(b.reused).toBe(true);
    expect(a.session.mode).toBe("resynced");
    expect(c.controller.status(HOST).connected).toBe(true);
  });

  it("an earlier session that ends late never overwrites the state of the session that replaced it", async () => {
    const h = await deviceHarness();
    let delay: Promise<void> | null = null;
    let releaseEnd!: () => void;
    const base = socketCarrier(() => h.socketPath);
    const carrier: typeof base = Object.assign((target: Parameters<typeof base>[0]) => {
      const opened = base(target);
      if (!opened.ok || !delay) return opened;
      const held = delay;
      delay = null;
      // This run's end is reported late.
      return { ok: true as const, connection: { ...opened.connection, ended: opened.connection.ended.then(async evidence => (await held, evidence)) } };
    }, base);
    const c = await testController(carrier);
    await pairWithHarness(h, c, { web: FULL });
    delay = new Promise<void>(resolve => (releaseEnd = resolve));
    const first = await connected(c);
    first.close();
    await until(() => first.closed, "the first session closing");
    const second = await connected(c);
    expect(second).not.toBe(first);
    releaseEnd();
    expect(await first.ended).toMatchObject({ state: "unreachable" });
    await settle(20);
    expect(c.controller.status(HOST)).toEqual({ paired: true, connected: true, reading: null });
    const again = await c.controller.connect(HOST);
    expect(again.ok && again.session).toBe(second);
  });
});

describe("the expected SSH pin at pairing", () => {
  it("refuses a pairing whose pin was replaced by another valid key before ssh starts: nothing launched, nothing signed, nothing kept", async () => {
    const h = await deviceHarness();
    const base = socketCarrier(() => h.socketPath);
    const replacing: typeof base = Object.assign((target: Parameters<typeof base>[0]) => {
      // Replaced between recording and the run.
      fs.rmSync(`${target.pinDirectory}/${target.hostKeyAlias}.pin`);
      recordSshHostPin(target.pinDirectory, target.hostKeyAlias, testHostKey());
      return base(target);
    }, base);
    const c = await testController(replacing);
    const outcome = await c.controller.pair({ ssh: SSH, sshPin: SSH_PIN, controllerName: "Studio Mac", confirmCode: async () => true });
    expect(outcome).toEqual({ ok: false, reason: "carrier", reading: { state: "not-set-up", cause: "ssh-host-key-pin-mismatch" } });
    expect(base.launched).toBe(0);
    expect(c.keys.signatures).toBe(0);
    expect(fs.readdirSync(c.profile.pins)).toEqual([]);
    expect(fs.readdirSync(c.profile.keys)).toEqual([]);
    expect(h.pairings!.pending()).toEqual([]);
  });
});

describe("snapshot and event ordering", () => {
  for (const bytewise of [false, true]) {
    it(`installs a snapshot before an event that arrived with it${bytewise ? ", one byte at a time" : " in one chunk"}, and never moves the cursor back`, async () => {
      const h = await deviceHarness();
      const sealing = fixtureSealing();
      const setup = await testController(socketCarrier(() => h.socketPath), { sealing });
      await pairWithHarness(h, setup, { web: FULL });
      const turn = await startTurn(await connected(setup));

      // A restarted controller: no cursor, so it resyncs from a snapshot.
      let snapshotSent = false;
      const held: string[] = [];
      const script: CarrierScript = {
        bytewise,
        outbound: frame => {
          if (frame.type === "snapshot") snapshotSent = true;
        },
        inbound: frame => {
          if (!snapshotSent) return "pass";
          held.push(String(frame.type));
          return "hold";
        },
      };
      const carrier = socketCarrier(() => h.socketPath, undefined, script);
      const c = await testController(carrier, { dir: setup.dir, sealing });
      const order: string[] = [];
      const cursors: RemoteEventCursor[] = [];
      const attempt = c.controller.connect(HOST, {
        onSync: sync => order.push(`sync:${(sync.snapshot as { cursor: RemoteEventCursor }).cursor.sequence}`),
        onEvent: (event, cursor) => {
          order.push(`event:${cursor.sequence}`);
          cursors.push(cursor);
        },
      });
      await until(() => held.includes("result"), "the held snapshot");
      h.port.text(turn.turnId, "after the snapshot");
      await until(() => held.includes("event"), "the held event");
      carrier.release();
      const outcome = await attempt;
      if (!outcome.ok) throw new Error(JSON.stringify(outcome.reading));
      sessions.push(outcome.session);
      const snapshotSequence = (outcome.session.snapshot as { cursor: RemoteEventCursor }).cursor.sequence;
      expect(order).toEqual([`sync:${snapshotSequence}`, `event:${snapshotSequence + 1}`]);

      // The cursor kept the later event: reconnecting replays nothing again.
      outcome.session.close();
      await outcome.session.ended;
      script.inbound = () => "pass";
      const back = await connected(c, HOST, { onEvent: (_event, cursor) => order.push(`event:${cursor.sequence}`) });
      expect(back.mode).toBe("replayed");
      expect(back.replayed).toBe(0);
      expect(order.filter(entry => entry.startsWith("event:"))).toHaveLength(1);
      expect(cursors).toHaveLength(1);
    });
  }

  it("drops duplicate and stale events, and ends a session on an event from another boot", async () => {
    const h = await deviceHarness();
    let live = false;
    let previous: Record<string, unknown> | null = null;
    let foreign = false;
    const script: CarrierScript = {
      inbound: frame => {
        if (frame.type !== "event" || !live) return "pass";
        if (foreign) return [{ ...frame, cursor: { ...(frame.cursor as object), bootId: randomUUID() } }];
        // Each event twice, then the one before it again.
        const out = [frame, frame, ...(previous ? [previous] : [])];
        previous = frame;
        return out;
      },
    };
    const c = await testController(socketCarrier(() => h.socketPath, undefined, script));
    await pairWithHarness(h, c, { web: FULL });
    const seen: number[] = [];
    const session = await connected(c, HOST, { onEvent: (_event, cursor) => seen.push(cursor.sequence) });
    const turn = await startTurn(session);
    live = true;
    for (const text of ["one", "two", "three"]) h.port.text(turn.turnId, text);
    await until(() => seen.length >= 3, "three events");
    await settle(40);
    expect(new Set(seen).size).toBe(seen.length);
    expect([...seen].sort((a, b) => a - b)).toEqual(seen);

    foreign = true;
    const before = seen.length;
    h.port.text(turn.turnId, "from another boot");
    expect(await session.ended).toMatchObject({ state: "unreachable" });
    expect(seen).toHaveLength(before);
  });

  it("reads a welcome and a signed access-ended that arrive together as the access ending", async () => {
    const h = await deviceHarness();
    const script = holdFrom(frame => frame.type === "welcome");
    const carrier = socketCarrier(() => h.socketPath, undefined, script);
    const c = await testController(carrier);
    const host = await pairWithHarness(h, await testController(socketCarrier(() => h.socketPath), { dir: c.dir, sealing: c.sealing }), { web: FULL });
    const attempt = c.controller.connect(HOST);
    await until(() => script.held.length > 0, "the held welcome");
    h.controllers.revoke(host.controllerId);
    await until(() => script.held.some(frame => frame.type === "access-ended"), "the held access-ended");
    carrier.release();
    expect(await attempt).toEqual({ ok: false, reading: { state: "access-revoked" } });
    expect(c.controller.status(HOST)).toEqual({ paired: true, connected: false, reading: { state: "access-revoked" } });
  });

  it("refuses a snapshot, resume or result that is not in the host's shape, and exposes nothing of it", async () => {
    const h = await deviceHarness();
    let mode: "snapshot" | "resume" | "result" | null = null;
    let snapshotId: string | null = null;
    let resumeId: string | null = null;
    let operateId: string | null = null;
    const script: CarrierScript = {
      outbound: frame => {
        if (frame.type === "snapshot") snapshotId = String(frame.id);
        if (frame.type === "resume") resumeId = String(frame.id);
        if (frame.type === "operate") operateId = String(frame.id);
      },
      inbound: frame => {
        if (frame.type !== "result") return "pass";
        const extra = () => [{ type: "result", id: frame.id, result: { ok: true, result: { ...((frame.result as { result: object }).result), extra: "x" } } }];
        if (mode === "snapshot" && frame.id === snapshotId) return extra();
        if (mode === "resume" && frame.id === resumeId) return extra();
        if (mode === "result" && frame.id === operateId) return [{ type: "result", id: frame.id, result: { ok: "yes" } }];
        return "pass";
      },
    };
    const c = await testController(socketCarrier(() => h.socketPath, undefined, script));
    await pairWithHarness(h, c, { web: FULL });
    mode = "snapshot";
    expect(await c.controller.connect(HOST)).toEqual({ ok: false, reading: { state: "unreachable", cause: "invalid-snapshot" } });
    // A session that caught up leaves a cursor on this boot, so the next connection resumes.
    mode = null;
    const caughtUp = await connected(c);
    caughtUp.close();
    await caughtUp.ended;
    mode = "resume";
    expect(await c.controller.connect(HOST)).toEqual({ ok: false, reading: { state: "unreachable", cause: "invalid-resume" } });
    expect(resumeId).not.toBeNull();
    mode = "result";
    const session = await connected(c);
    const sent = await session.operate("workspace.create", repoDestination("web"), {});
    // A malformed result is no result: the send stays uncertain and the connection ends.
    expect(sent).toMatchObject({ ok: false, reason: "uncertain" });
    expect(await session.ended).toMatchObject({ state: "unreachable" });
    expect(c.controller.uncertainSends(HOST)).toHaveLength(1);
  });
});

describe("uncertain sends", () => {
  it("keeps a send the host reports outcome-unknown, never resends it, and settles it from the host's status", async () => {
    const h = await deviceHarness();
    let operateId: string | null = null;
    const script: CarrierScript = {
      outbound: frame => {
        if (frame.type === "operate") operateId = String(frame.id);
      },
      inbound: frame => frame.type === "result" && frame.id === operateId
        ? [{ type: "result", id: frame.id, result: { ok: false, reason: "outcome-unknown" } }] : "pass",
    };
    const c = await testController(socketCarrier(() => h.socketPath, undefined, script));
    await pairWithHarness(h, c, { web: FULL });
    const session = await connected(c);
    const sent = await session.operate("workspace.create", repoDestination("web"), {});
    expect(sent).toMatchObject({ ok: false, reason: "outcome-unknown" });
    expect(c.controller.uncertainSends(HOST)).toEqual([{ operationId: sent.operationId, operation: "workspace.create", status: "outcome-unknown", sentAt: expect.any(Number) }]);
    expect(await session.retry(sent.operationId!)).toEqual({ ok: false, reason: "not-unconfirmed" });
    expect(h.port.workspaces.size).toBe(1);
    script.inbound = () => "pass";
    expect(await session.statusOf(sent.operationId!)).toMatchObject({ ok: true, result: { state: "succeeded" } });
    expect(c.controller.uncertainSends(HOST)).toEqual([]);
    expect(fs.readdirSync(c.profile.uncertain)).toEqual([]);
    expect(h.port.workspaces.size).toBe(1);
  });

  it("resends exactly the original payload under the original id, whatever the caller changed afterwards", async () => {
    const h = await deviceHarness();
    const gate: DropGate = { dropNext: false };
    const c = await testController(socketCarrier(() => h.socketPath, gate));
    await pairWithHarness(h, c, { web: FULL });
    const session = await connected(c);
    const created = await session.operate("workspace.create", repoDestination("web"), {});
    const workspaceId = (created.result as { workspaceId: string }).workspaceId;
    const chatId = randomUUID();
    const params = { chat: { chatId, title: "original" } };
    gate.dropNext = true;
    const lost = await waitingOnly(session, 400, () => session.operate("chats.upsert", workspaceDestination(workspaceId), params));
    expect(lost).toMatchObject({ ok: false, reason: "uncertain" });
    params.chat.title = "changed afterwards";
    params.chat.chatId = randomUUID();
    expect(await session.statusOf(lost.operationId!)).toEqual({ ok: true, result: { state: "unconfirmed", operationId: lost.operationId } });
    expect(await session.retry(lost.operationId!)).toMatchObject({ ok: true, operationId: lost.operationId });
    expect(h.port.chats.get(chatId)?.title).toBe("original");
    expect(h.port.chats.has(params.chat.chatId)).toBe(false);
  });

  it("keeps a sealed notice before sending, shows it as may-have-run after a restart, and never sends it again", async () => {
    const h = await deviceHarness();
    const sealing = fixtureSealing();
    const gate: DropGate = { dropNext: false };
    // The notices on disk at the moment each operation frame leaves the controller.
    let uncertainDir = "";
    const atSend = new Map<string, string[]>();
    const c = await testController(socketCarrier(() => h.socketPath, gate, {
      outbound: frame => {
        if (frame.type === "operate") atSend.set((frame.request as { operationId: string }).operationId, fs.readdirSync(uncertainDir));
      },
    }), { sealing });
    uncertainDir = c.profile.uncertain;
    await pairWithHarness(h, c, { web: FULL });
    const session = await connected(c);
    const created = await session.operate("workspace.create", repoDestination("web"), {});
    expect(atSend.get(created.operationId!)).toEqual([`${created.operationId}.json`]);
    expect(fs.readdirSync(c.profile.uncertain)).toEqual([]);
    const workspaceId = (created.result as { workspaceId: string }).workspaceId;
    const chatId = randomUUID();
    gate.dropNext = true;
    const lost = await waitingOnly(session, 400, () => session.operate("chats.upsert", workspaceDestination(workspaceId), { chat: { chatId, title: "secret title" } }));
    expect(atSend.get(lost.operationId!)).toEqual([`${lost.operationId}.json`]);
    expect(fs.readdirSync(c.profile.uncertain)).toEqual([`${lost.operationId}.json`]);
    session.close();

    const restarted = await testController(socketCarrier(() => h.socketPath), { dir: c.dir, sealing });
    expect(restarted.controller.uncertainSends(HOST)).toEqual([
      { operationId: lost.operationId, operation: "chats.upsert", status: "may-have-run", sentAt: expect.any(Number) },
    ]);
    // Nothing of the request's content was ever kept.
    expect(profileText(c.dir)).not.toContain("secret title");
    expect(profileText(c.dir)).not.toContain(chatId);
    const back = await connected(restarted);
    expect(await back.statusOf(lost.operationId!)).toEqual({ ok: false, reason: "params-not-kept" });
    expect(await back.retry(lost.operationId!)).toEqual({ ok: false, reason: "not-unconfirmed" });
    expect(h.port.chats.has(chatId)).toBe(false);
    expect(restarted.controller.dismissUncertain(lost.operationId!)).toBe(true);
    expect(restarted.controller.uncertainSends(HOST)).toEqual([]);
    expect(fs.readdirSync(c.profile.uncertain)).toEqual([]);
  });

  it("sends nothing when the notice can't be sealed", async () => {
    const h = await deviceHarness();
    const sealing = fixtureSealing();
    let operates = 0;
    const c = await testController(socketCarrier(() => h.socketPath, undefined, { outbound: frame => void (frame.type === "operate" && (operates += 1)) }), { sealing });
    await pairWithHarness(h, c, { web: FULL });
    const session = await connected(c);
    sealing.setAvailable(false);
    expect(await session.operate("workspace.create", repoDestination("web"), {})).toEqual({ ok: false, reason: "notice-unavailable" });
    expect(operates).toBe(0);
    expect(h.port.workspaces.size).toBe(0);
    expect(c.controller.uncertainSends(HOST)).toEqual([]);
  });
});

describe("local checks before anything is sent", () => {
  it("checks the session's grant, repository, destination, expiry and operation, with Run agent needing Read", async () => {
    const h = await deviceHarness();
    let sends = 0;
    const clock = { now: h.clock.now };
    const c = await testController(socketCarrier(() => h.socketPath, undefined, {
      outbound: frame => void ((frame.type === "operate" || frame.type === "read") && (sends += 1)),
    }), { now: () => clock.now });
    await pairWithHarness(h, c, { web: FULL, docs: ["read"] }, h.clock.now + 60_000);
    const session = await connected(c);
    const created = await session.operate("workspace.create", repoDestination("web"), {});
    expect(created.ok).toBe(true);
    const workspaceId = (created.result as { workspaceId: string }).workspaceId;
    const counted = sends;
    const inWorkspace = workspaceDestination(workspaceId);
    const cases: Array<[Promise<unknown>, string]> = [
      // Edit is never implied by any other capability.
      [session.operate("git.stage", inWorkspace, { paths: ["a"] }), "capability-not-granted"],
      [session.operate("workspace.create", repoDestination("api"), {}), "repository-not-granted"],
      [session.operate("workspace.create", { kind: "repository", hostId: uuid(9), repositoryId: "web" }, {}), "wrong-host"],
      [session.operate("workspace.create", repoDestination("docs"), {}), "capability-not-granted"],
      [session.operate("not.an.operation", repoDestination("web"), {}), "unknown-operation"],
      [session.operate("chats.upsert", workspaceDestination(randomUUID()), { chat: { chatId: randomUUID() } }), "unknown-workspace"],
      [session.read("git.diff", workspaceDestination(randomUUID())), "unknown-workspace"],
      [session.read("git.stage", inWorkspace), "unknown-operation"],
      [session.read("workspace.list", inWorkspace), "invalid-request"],
    ];
    for (const [work, reason] of cases) expect(await work, reason).toEqual({ ok: false, reason });
    // The session's grant is the host's signed word, and can't be changed in memory.
    expect(Object.isFrozen(session.grant.repositories.web)).toBe(true);
    // The host never signs Run agent without Read; were a grant to name it, the controller still refuses locally.
    expect(remoteLocalRefusal({
      grant: { grantEpoch: 1, repositories: { web: ["create-workspace", "run-agent"] } }, principal: session.principal,
      operation: "AGENT_PROMPT", destination: inWorkspace, now: 0, repositoryOf: () => "web",
    })).toBe("capability-not-granted");
    // A provider sign-in, by terminal or by link, and a chat's mode and model take every grant a real agent turn does.
    for (const operation of ["AGENT_SIGN_IN", "AGENT_SIGN_IN_LINK", "AGENT_SIGN_IN_CANCEL", "agents.signIn", "AGENT_SET_MODE", "AGENT_SET_MODEL",
      "AGENT_COMPACT", "AGENT_STOP_BACKGROUND_TASK", "AGENT_BACKGROUND_TASK_OUTPUT"]) {
      for (const missing of ["read", "edit", "terminal", "run-agent"] as const) {
        expect(remoteLocalRefusal({
          grant: { grantEpoch: 1, repositories: { web: (["read", "edit", "terminal", "run-agent"] as const).filter(capability => capability !== missing) } },
          principal: session.principal, operation, destination: inWorkspace, now: 0, repositoryOf: () => "web",
        }), `${operation} ${missing}`).toBe("capability-not-granted");
      }
      expect(remoteLocalRefusal({
        grant: { grantEpoch: 1, repositories: { web: ["read", "edit", "terminal", "run-agent"] } },
        principal: session.principal, operation, destination: inWorkspace, now: 0, repositoryOf: () => "web",
      }), operation).toBeNull();
    }
    expect(sends).toBe(counted);
    expect(c.controller.uncertainSends(HOST)).toEqual([]);

    // workspace.list needs no destination, and teaches the controller which repository each workspace is in.
    const listed = await session.read("workspace.list");
    expect(listed).toMatchObject({ ok: true, result: { workspaces: [{ workspaceId }] } });

    clock.now = h.clock.now + 60_000;
    expect(await session.operate("workspace.create", repoDestination("web"), {})).toEqual({ ok: false, reason: "expired" });
    expect(await session.read("workspace.list")).toEqual({ ok: false, reason: "expired" });
    expect(sends).toBe(counted + 1);
  });
});

describe("pairing keys, cancellation and lost verdicts", () => {
  it("pairs again with a fresh key after a revocation, without touching another host's pairing", async () => {
    const one = await deviceHarness();
    const two = await deviceHarness({ hostId: uuid(9) });
    let pairingWith = one.socketPath;
    const carrier = socketCarrier(() => pairingWith);
    const c = await testController(carrier);
    const first = await pairWithHarness(one, c, { web: FULL });
    carrier.routes.set(first.pairingAlias, one.socketPath);
    pairingWith = two.socketPath;
    const other = await pairWithHarness(two, c, { web: FULL });
    carrier.routes.set(other.pairingAlias, two.socketPath);
    const otherKey = readPrivateFile(`${c.profile.keys}/${other.pairingAlias}.json`);
    expect(otherKey).not.toBeNull();

    one.controllers.revoke(first.controllerId);
    expect(await c.controller.connect(HOST)).toEqual({ ok: false, reading: { state: "access-revoked" } });
    c.controller.forget(HOST);
    pairingWith = one.socketPath;
    const again = await pairWithHarness(one, c, { web: FULL });
    expect(again.controllerKey).not.toBe(first.controllerKey);
    expect(one.controllers.deviceKey(again.controllerId)).toBe(again.controllerKey);
    carrier.routes.set(again.pairingAlias, one.socketPath);
    expect((await connected(c, HOST)).principal.controllerId).toBe(again.controllerId);

    // The other host's pairing is untouched and still admitted.
    expect(readPrivateFile(`${c.profile.keys}/${other.pairingAlias}.json`)).toBe(otherKey);
    expect(c.store.get(uuid(9))).toMatchObject({ controllerKey: other.controllerKey });
    expect((await connected(c, uuid(9))).principal.controllerId).toBe(other.controllerId);
  });

  it("tells the owner to type the code on the host, and cancels on request or at the deadline, leaving nothing", async () => {
    const h = await deviceHarness({ pairingTtlMs: 400 });
    const c = await testController(socketCarrier(() => h.socketPath), { now: () => h.clock.now });
    // At the deadline, with the owner never answering.
    const views: Array<{ instruction: string; code: string }> = [];
    const expired = await c.controller.pair({
      ssh: SSH, sshPin: SSH_PIN, controllerName: "Studio Mac",
      confirmCode: view => {
        views.push(view);
        return new Promise<boolean>(() => undefined);
      },
    });
    expect(expired).toEqual({ ok: false, reason: "expired" });
    expect(views[0]!.instruction).toContain("zeros host pairing review");
    expect(views[0]!.instruction).toContain(views[0]!.code);

    // Cancelled while waiting for the host owner's approval.
    const abort = new AbortController();
    const waiting = c.controller.pair({
      ssh: SSH, sshPin: SSH_PIN, controllerName: "Studio Mac", signal: abort.signal,
      confirmCode: async () => true,
      onWaiting: () => abort.abort(),
    });
    expect(await waiting).toEqual({ ok: false, reason: "cancelled" });
    await until(() => h.pairings!.pending().length === 0, "the host dropping the pairing");
    expect(c.store.list()).toEqual([]);
    expect(c.store.pending()).toEqual([]);
    expect(fs.readdirSync(c.profile.pins)).toEqual([]);
    expect(fs.readdirSync(c.profile.keys)).toEqual([]);
    expect(h.controllers.list()).toEqual([]);
  });

  it("signs no cancel for an owner who may no longer act: neither at the deadline nor on a stop after the confirmation left", async () => {
    const h = await deviceHarness({ pairingTtlMs: 400 });
    const c = await testController(socketCarrier(() => h.socketPath), { now: () => h.clock.now });
    // The deadline passes while the owner's authorization is read again: no cancel is signed, nothing is kept.
    let allowed = true;
    let atCode = -1;
    const expired = await c.controller.pair({
      ssh: SSH, sshPin: SSH_PIN, controllerName: "Studio Mac", mayAct: () => allowed,
      confirmCode: () => {
        allowed = false;
        atCode = c.keys.signatures;
        return new Promise<boolean>(() => undefined);
      },
    });
    expect(expired).toEqual({ ok: false, reason: "revalidating" });
    expect(c.keys.signatures).toBe(atCode);
    expect(c.store.pending()).toEqual([]);
    expect(fs.readdirSync(c.profile.keys)).toEqual([]);

    // Stopped after the confirmation left, by an owner who may no longer act: no cancel is signed and the pairing stays pending.
    allowed = true;
    let atConfirm = -1;
    const abort = new AbortController();
    const stopped = await c.controller.pair({
      ssh: SSH, sshPin: SSH_PIN, controllerName: "Studio Mac", signal: abort.signal, mayAct: () => allowed,
      confirmCode: async () => true,
      onWaiting: () => {
        allowed = false;
        atConfirm = c.keys.signatures;
        abort.abort();
      },
    });
    expect(stopped).toEqual({ ok: false, reason: "revalidating", pending: expect.stringMatching(/^zeros-/) });
    expect(c.keys.signatures).toBe(atConfirm);
    expect(c.controller.pendingPairings().map(entry => entry.alias)).toEqual([(stopped as { pending: string }).pending]);
    expect(fs.readdirSync(c.profile.keys)).toHaveLength(1);
  });

  it("keeps a pairing whose confirmation left when the waiting report throws, and it recovers", async () => {
    const h = await deviceHarness();
    let dropVerdicts = true;
    const c = await testController(socketCarrier(() => h.socketPath, undefined, {
      inbound: frame => (dropVerdicts && frame.type === "pair-verdict" ? [] : "pass"),
    }));
    const pairing = c.controller.pair({
      ssh: SSH, sshPin: SSH_PIN, controllerName: "Studio Mac",
      confirmCode: async () => true,
      onWaiting: () => {
        throw new Error("the window is gone");
      },
    });
    await until(() => h.pairings!.pending()[0]?.state === "confirmed", "the confirmed pairing");
    expect(h.pairings!.approve(h.pairings!.pending()[0]!.pairingId, { repositories: { web: FULL } }).ok).toBe(true);
    const lost = await pairing;
    expect(lost).toEqual({ ok: false, reason: "approval-unknown", pending: expect.stringMatching(/^zeros-/) });
    const alias = (lost as { pending: string }).pending;
    // The record, its pin and its key all survive.
    expect(c.controller.pendingPairings().map(entry => entry.alias)).toEqual([alias]);
    expect(fs.readdirSync(c.profile.keys)).toHaveLength(1);
    expect(fs.readdirSync(c.profile.pins).length).toBeGreaterThan(0);
    const grant = h.controllers.byDeviceKey(c.store.getPending(alias)!.controllerKey)!;
    dropVerdicts = false;
    expect(await c.controller.recoverPairing(alias, grant.controllerId)).toMatchObject({ ok: true, host: { hostId: HOST } });
    expect(c.store.pending()).toEqual([]);
  });

  it("recovers a pairing whose verdict was lost with the controller id the host shows, or abandons it", async () => {
    const h = await deviceHarness();
    let dropVerdicts = true;
    const c = await testController(socketCarrier(() => h.socketPath, undefined, {
      inbound: frame => (dropVerdicts && frame.type === "pair-verdict" ? [] : "pass"),
    }));
    const lost = await pairLost(h, c);
    expect(lost).toMatchObject({ ok: false, reason: "approval-unknown", pending: expect.stringMatching(/^zeros-/) });
    const alias = (lost as { pending: string }).pending;
    expect(c.controller.pendingPairings()).toEqual([{
      alias, hostId: HOST, name: SSH.host, hostKeyFingerprint: expect.stringMatching(/^SHA256:/),
      sshKeyFingerprint: expect.stringMatching(/^SHA256:/), startedAt: expect.any(Number), expiresAt: expect.any(Number),
    }]);
    const pending = c.store.getPending(alias)!;
    // The host approved it: its owner reads the controller id there.
    const grant = h.controllers.byDeviceKey(pending.controllerKey)!;
    expect(await c.controller.recoverPairing(alias, randomUUID())).toMatchObject({ ok: false, reason: "not-admitted", pending: alias });
    const recovered = await c.controller.recoverPairing(alias, grant.controllerId);
    expect(recovered).toMatchObject({ ok: true, host: { hostId: HOST, controllerId: grant.controllerId, controllerKey: pending.controllerKey } });
    expect(c.store.pending()).toEqual([]);
    dropVerdicts = false;
    expect((await connected(c)).principal.controllerId).toBe(grant.controllerId);

    // Another lost pairing, abandoned: its pin and key go, the paired host stays.
    const h2 = await deviceHarness({ hostId: uuid(9) });
    dropVerdicts = true;
    const c2 = await testController(socketCarrier(() => h2.socketPath, undefined, {
      inbound: frame => (dropVerdicts && frame.type === "pair-verdict" ? [] : "pass"),
    }));
    const second = await pairLost(h2, c2);
    const secondAlias = (second as { pending: string }).pending;
    expect(c2.controller.abandonPairing(secondAlias)).toBe(true);
    expect(c2.store.pending()).toEqual([]);
    expect(fs.readdirSync(c2.profile.pins)).toEqual([]);
    expect(fs.readdirSync(c2.profile.keys)).toEqual([]);
  });
});

/** Pairs with the owner approving on the host, and returns the controller's outcome whatever it is. */
async function pairLost(h: Harness, c: TestController) {
  let shown: string | null = null;
  const pairing = c.controller.pair({
    ssh: SSH, sshPin: SSH_PIN, controllerName: "Studio Mac",
    confirmCode: async view => {
      shown = view.code;
      return true;
    },
  });
  await until(() => h.pairings!.pending()[0]?.state === "confirmed", "the confirmed pairing");
  const view = h.pairings!.pending()[0]!;
  expect(view.comparisonCode).toBe(shown);
  expect(h.pairings!.approve(view.pairingId, { repositories: { web: FULL } }).ok).toBe(true);
  return pairing;
}
