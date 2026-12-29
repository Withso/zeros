// Shutdown is how Electron main stops remote work when the internal gate goes
// off or its owner is invalidated: every admission in progress ends without
// another step (no SSH run, signature, store write, snapshot or callback),
// and nothing the owner must keep is lost (pairings, device keys, SSH pins,
// uncertain-send notices). A connect right after it admits afresh.

import { readdirSync, rmSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FULL, HOST, repoDestination, settle, startHarness, tempDir, type Harness } from "../../../src/engine/transport/__tests__/remote-host-fixtures";
import type { ConnectOutcome, RemoteHostSession } from "../controller";
import { readSshHostPin } from "../ssh-carrier";
import {
  pairWithHarness, socketCarrier, SSH, SSH_PIN, testController, type CarrierScript, type TestCarrier, type TestController,
} from "./controller-fixtures";

type Frame = Record<string, unknown>;

const harnesses: Harness[] = [];
const sessions: RemoteHostSession[] = [];
/** Host and controller folders this suite made, removed once their resources are closed. */
const roots: string[] = [];
afterEach(async () => {
  try {
    for (const session of sessions.splice(0)) session.close();
    for (const h of harnesses.splice(0)) {
      await h.transport.stop();
      h.pairings?.close();
      h.db.close();
    }
  } finally {
    for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
  }
});

/** A host harness in a folder the suite removes. */
async function harness(): Promise<Harness> {
  const dir = tempDir();
  roots.push(dir);
  const h = await startHarness(dir, { device: {} });
  harnesses.push(h);
  return h;
}

/** A controller on the host's own clock (so offers and grants expire when the host says), in a folder the suite removes. */
async function controllerFor(h: Harness, carrier: Parameters<typeof testController>[0], options: Parameters<typeof testController>[1] = {}) {
  const c = await testController(carrier, { ...options, now: () => h.clock.now });
  if (options.dir === undefined) roots.push(c.dir);
  return c;
}

async function until(check: () => boolean, what: string, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await settle(5);
  }
}

/** Holds the host's frames from the first one `when` matches until release(); off once `holding` is set to null. */
function holding(when: (frame: Frame) => boolean) {
  const state = { armed: true, held: 0, sent: [] as Frame[] };
  const script: CarrierScript = {
    outbound: frame => {
      state.sent.push(frame);
    },
    inbound: frame => {
      if (state.armed && (state.held > 0 || when(frame))) {
        state.held += 1;
        return "hold";
      }
      return "pass";
    },
  };
  return { state, script };
}

/** A paired controller whose runs go through `script`, and what it keeps on disk and in its keychain. */
async function paired(script: CarrierScript = {}) {
  const h = await harness();
  const carrier: TestCarrier = socketCarrier(() => h.socketPath, undefined, script);
  const c: TestController = await controllerFor(h, carrier);
  // Paired through another controller instance on the same profile, whose runs hold nothing.
  await pairWithHarness(h, await controllerFor(h, socketCarrier(() => h.socketPath), { dir: c.dir, sealing: c.sealing }), { web: FULL });
  const record = c.store.get(HOST)!;
  const kept = () => ({
    record: c.store.get(HOST),
    pin: readSshHostPin(c.profile.pins, record.pairingAlias).kind,
  });
  return { h, c, carrier, record, kept };
}

/** Everything an attempt of the old generation could still do, counted. */
function counters(c: TestController, carrier: TestCarrier) {
  const at = { launched: carrier.launched, signatures: c.keys.signatures, lastSeen: c.store.get(HOST)!.lastSeen };
  return () => ({
    launched: carrier.launched - at.launched,
    signatures: c.keys.signatures - at.signatures,
    lastSeenChanged: c.store.get(HOST)!.lastSeen !== at.lastSeen,
  });
}

const callbacks = () => {
  const seen: string[] = [];
  return { seen, options: { onEvent: () => void seen.push("event"), onSync: () => void seen.push("sync") } };
};

async function connected(c: TestController) {
  const outcome = await c.controller.connect(HOST);
  if (!outcome.ok) throw new Error(`connect failed: ${JSON.stringify(outcome.reading)}`);
  sessions.push(outcome.session);
  return outcome.session;
}

describe("controller shutdown", () => {
  it("during key loading: the attempt opens nothing, signs nothing and stores nothing, and a connect right after admits", async () => {
    const { c, carrier, kept } = await paired();
    const before = kept();
    let release!: () => void;
    const gate = new Promise<void>(resolve => (release = resolve));
    const load = c.keys.load;
    let loading = 0;
    c.keys.load = async alias => {
      loading += 1;
      if (loading === 1) await gate;
      return load(alias);
    };
    const count = counters(c, carrier);
    const { seen, options } = callbacks();
    const stale = c.controller.connect(HOST, options);
    await until(() => loading === 1, "the key load");
    c.controller.shutdown();
    // Immediate re-enable: a new attempt starts while the old one still waits for its key.
    const fresh = c.controller.connect(HOST);
    expect(fresh).not.toBe(stale);
    const admitted: ConnectOutcome = await fresh;
    expect(admitted.ok).toBe(true);
    if (admitted.ok) sessions.push(admitted.session);
    const afterFresh = count();
    release();
    expect(await stale).toEqual({ ok: false, reading: { state: "not-set-up", cause: "forgotten" } });
    // The old generation did nothing after its key arrived: only the fresh attempt launched and signed.
    expect(count()).toEqual(afterFresh);
    expect(afterFresh.launched).toBe(1);
    expect(seen).toEqual([]);
    expect(kept()).toEqual({ ...before, record: { ...before.record!, lastSeen: expect.any(Number) } });
  });

  it("during a held challenge: nothing is signed for it, the run is closed and the pairing, key and pin stay", async () => {
    const { state, script } = holding(frame => frame.type === "challenge");
    const { c, carrier, kept } = await paired(script);
    const before = kept();
    const count = counters(c, carrier);
    const { seen, options } = callbacks();
    const stale = c.controller.connect(HOST, options);
    await until(() => state.held > 0, "the held challenge");
    c.controller.shutdown();
    // The run is closed by the shutdown itself: the attempt ends with the challenge still held, not at its timeout.
    expect(await Promise.race([stale, settle(1_000).then(() => "still-open")]))
      .toEqual({ ok: false, reading: { state: "not-set-up", cause: "forgotten" } });
    carrier.release();
    expect(count()).toEqual({ launched: 1, signatures: 0, lastSeenChanged: false });
    expect(seen).toEqual([]);
    expect(kept()).toEqual(before);
    expect(c.controller.status(HOST)).toEqual({ paired: true, connected: false, reading: null });
    // The key is still loadable and admits on the next connect.
    state.armed = false;
    await connected(c);
    expect(c.keys.signatures).toBeGreaterThan(0);
  });

  it("during resync: the snapshot is never installed or published, nothing is called back, and the next connect resyncs", async () => {
    const { state, script } = holding(frame => frame.type === "result" && state.sent.some(sent => sent.type === "snapshot" && sent.id === frame.id));
    const { c, carrier } = await paired(script);
    const count = counters(c, carrier);
    const { seen, options } = callbacks();
    const stale = c.controller.connect(HOST, options);
    await until(() => state.held > 0, "the held snapshot");
    // Admission itself completed before the snapshot was asked for.
    const admitted = count();
    expect(admitted.signatures).toBe(1);
    c.controller.shutdown();
    const sentAtShutdown = state.sent.length;
    expect(await Promise.race([stale, settle(1_000).then(() => "still-open")]))
      .toEqual({ ok: false, reading: { state: "not-set-up", cause: "forgotten" } });
    carrier.release();
    expect(seen).toEqual([]);
    expect(state.sent.length).toBe(sentAtShutdown);
    expect(count()).toEqual(admitted);
    expect(c.controller.status(HOST).connected).toBe(false);
    state.armed = false;
    const session = await connected(c);
    expect(session.mode).toBe("resynced");
  });

  it("closes a published session and keeps the notice of a send it left uncertain", async () => {
    const { h, c } = await paired();
    const session = await connected(c);
    const hold = h.port.holdCreates();
    let lost: Awaited<ReturnType<RemoteHostSession["operate"]>>;
    try {
      const sent = session.operate("workspace.create", repoDestination("web"), {});
      await hold.entered;
      c.controller.shutdown();
      expect(session.closed).toBe(true);
      lost = await sent;
      expect(lost).toMatchObject({ ok: false, reason: "uncertain" });
    } finally {
      hold.release();
    }
    expect(c.controller.uncertainSends(HOST)).toEqual([expect.objectContaining({ operationId: lost.operationId })]);
    expect((await c.notices.list()).map(stored => (stored.ok ? stored.notice.operationId : null))).toEqual([lost.operationId]);
    expect(c.controller.status(HOST)).toMatchObject({ paired: true, connected: false });
    const back = await connected(c);
    expect(back).not.toBe(session);
  });

  it("stops a fresh pairing during key creation, the challenge or the code confirmation: cancelled, nothing signed after, nothing left", async () => {
    for (const stage of ["key", "challenge", "confirm"] as const) {
      const h = await harness();
      const { state, script } = holding(frame => stage === "challenge" && frame.type === "challenge");
      const carrier = socketCarrier(() => h.socketPath, undefined, script);
      const c = await controllerFor(h, carrier);
      let release!: () => void;
      const gate = new Promise<void>(resolve => (release = resolve));
      const entered = { key: false, confirm: false };
      const create = c.keys.create;
      c.keys.create = async alias => {
        entered.key = true;
        if (stage === "key") await gate;
        return create(alias);
      };
      const pairing = c.controller.pair({
        ssh: SSH, sshPin: SSH_PIN, controllerName: "Studio Mac",
        confirmCode: async () => {
          entered.confirm = true;
          await gate;
          return true;
        },
      });
      if (stage === "key") await until(() => entered.key, "the key creation");
      else if (stage === "challenge") await until(() => state.held > 0, "the held challenge");
      else await until(() => entered.confirm, "the code confirmation");
      const signed = c.keys.signatures;
      const launched = carrier.launched;
      c.controller.shutdown();
      release();
      state.armed = false;
      carrier.release();
      expect(await pairing, stage).toEqual({ ok: false, reason: "cancelled" });
        expect(c.keys.signatures, stage).toBe(signed);
      expect(carrier.launched, stage).toBe(launched);
      expect(c.controller.pendingPairings(), stage).toEqual([]);
      expect(readdirSync(c.profile.keys), stage).toEqual([]);
      expect(readdirSync(c.profile.pins), stage).toEqual([]);
      // The host never saw a confirmation: its offer, if any, was never confirmed.
      expect(h.pairings!.pending().filter(entry => entry.state === "confirmed"), stage).toEqual([]);
    }
  });

  it("stops a pairing whose code was confirmed just before shutdown: no confirmation or cancel is signed, nothing is kept", async () => {
    const h = await harness();
    const carrier = socketCarrier(() => h.socketPath);
    const c = await controllerFor(h, carrier);
    // The owner's yes is in, and shutdown lands before the pairing takes its next step.
    const paused = c.controller as unknown as { untilExpiry: (...args: unknown[]) => Promise<unknown> };
    const untilExpiry = paused.untilExpiry.bind(c.controller);
    let signed = -1;
    paused.untilExpiry = async (...args: unknown[]) => {
      const answer = await untilExpiry(...args);
      expect(answer).toBe(true);
      signed = c.keys.signatures;
      c.controller.shutdown();
      return answer;
    };
    const pairing = c.controller.pair({ ssh: SSH, sshPin: SSH_PIN, controllerName: "Studio Mac", confirmCode: async () => true });
    expect(await pairing).toEqual({ ok: false, reason: "cancelled" });
    expect(signed).toBeGreaterThan(0);
    expect(c.keys.signatures).toBe(signed);
    expect(c.controller.pendingPairings()).toEqual([]);
    expect(readdirSync(c.profile.keys)).toEqual([]);
    expect(readdirSync(c.profile.pins)).toEqual([]);
    expect(h.pairings!.pending().filter(entry => entry.state === "confirmed")).toEqual([]);
  });

  it("while a pairing waits for its verdict: the pairing stays pending with its key and pin, to be recovered later", async () => {
    const h = await harness();
    const c = await controllerFor(h, socketCarrier(() => h.socketPath, undefined, { inbound: frame => (frame.type === "pair-verdict" ? [] : "pass") }));
    const pairing = c.controller.pair({ ssh: SSH, sshPin: SSH_PIN, controllerName: "Studio Mac", confirmCode: async () => true });
    await until(() => h.pairings!.pending()[0]?.state === "confirmed", "the confirmed pairing");
    const [waiting] = c.controller.pendingPairings();
    c.controller.shutdown();
    expect(await pairing).toEqual({ ok: false, reason: "stopped", pending: waiting!.alias });
    expect(c.controller.pendingPairings()).toEqual([waiting]);
    expect(readSshHostPin(c.profile.pins, waiting!.alias)).toMatchObject({ kind: "pinned" });
    expect((await c.keys.load(waiting!.alias)).publicKey).toBe(c.store.getPending(waiting!.alias)!.controllerKey);
  });
  it("keeps a waiting pairing's key and pin when shutdown can't read its record: unknown is not gone", async () => {
    const h = await harness();
    const c = await controllerFor(h, socketCarrier(() => h.socketPath, undefined, { inbound: frame => (frame.type === "pair-verdict" ? [] : "pass") }));
    const pairing = c.controller.pair({ ssh: SSH, sshPin: SSH_PIN, controllerName: "Studio Mac", confirmCode: async () => true });
    await until(() => h.pairings!.pending()[0]?.state === "confirmed", "the confirmed pairing");
    const [waiting] = c.controller.pendingPairings();
    const getPending = c.store.getPending.bind(c.store);
    let unreadable = true;
    c.store.getPending = alias => {
      if (unreadable) throw new Error("EIO");
      return getPending(alias);
    };
    c.controller.shutdown();
    expect(await pairing).toEqual({ ok: false, reason: "stopped", pending: waiting!.alias });
    unreadable = false;
    expect(c.controller.pendingPairings()).toEqual([waiting]);
    expect(readSshHostPin(c.profile.pins, waiting!.alias)).toMatchObject({ kind: "pinned" });
    expect((await c.keys.load(waiting!.alias)).publicKey).toBe(c.store.getPending(waiting!.alias)!.controllerKey);
  });

  it("a recovery stopped by shutdown reports the pairing as still pending, not abandoned", async () => {
    const h = await harness();
    const c = await controllerFor(h, socketCarrier(() => h.socketPath, undefined, { inbound: frame => (frame.type === "pair-verdict" ? [] : "pass") }));
    const pairing = c.controller.pair({ ssh: SSH, sshPin: SSH_PIN, controllerName: "Studio Mac", confirmCode: async () => true });
    await until(() => h.pairings!.pending()[0]?.state === "confirmed", "the confirmed pairing");
    const [waiting] = c.controller.pendingPairings();
    c.controller.shutdown();
    expect(await pairing).toMatchObject({ reason: "stopped" });
    // The recovery waits for its key; shutdown lands meanwhile.
    let release!: () => void;
    const gate = new Promise<void>(resolve => (release = resolve));
    const load = c.keys.load;
    let loading = false;
    c.keys.load = async alias => {
      loading = true;
      await gate;
      return load(alias);
    };
    const recovery = c.controller.recoverPairing(waiting!.alias, "00000000-0000-4000-8000-0000000000c1");
    await until(() => loading, "the recovery's key load");
    c.controller.shutdown();
    release();
    expect(await recovery).toEqual({ ok: false, reason: "stopped", pending: waiting!.alias });
    expect(c.controller.pendingPairings()).toEqual([waiting]);
    // An abandoned pairing is gone.
    expect(c.controller.abandonPairing(waiting!.alias)).toBe(true);
    expect(await c.controller.recoverPairing(waiting!.alias, "00000000-0000-4000-8000-0000000000c1")).toEqual({ ok: false, reason: "not-pending" });
  });
});

it.each(["drop", "shutdown", "disconnect"])("records the last connection end on %s", async how => {
  const { h, c } = await paired();
  const session = await connected(c);
  h.clock.now += 15_000;
  if (how === "drop") session.close();
  else if (how === "shutdown") c.controller.shutdown();
  else c.controller.disconnect(HOST);
  await session.ended;
  expect(c.store.get(HOST)?.lastSeen).toBe(h.clock.now);
});

it("checkpoints a long connection once in five minutes and keeps the end time through a write failure", async () => {
  const { h, c } = await paired();
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  try {
    const writes = vi.spyOn(c.store, "checkpoint");
    const session = await connected(c);
    h.clock.now += 300_000;
    vi.advanceTimersByTime(299_999);
    expect(writes).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(writes).toHaveBeenCalledTimes(1);
    expect(c.store.get(HOST)?.lastSeen).toBe(h.clock.now);
    writes.mockImplementationOnce(() => { throw new Error("unavailable"); });
    h.clock.now += 60_000;
    session.close();
    await session.ended;
    expect(c.controller.paired()[0]?.lastSeen).toBe(h.clock.now);
  } finally { vi.useRealTimers(); }
});
