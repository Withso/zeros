// The Electron-main side of remote workspaces (gate 2.5): main decides who
// may use it (the app window's current document, for the account main holds,
// when its authorizer entitles that account), binds every command and event
// to that owner, ends all connection work when the owner is invalidated or
// the gate goes off, connects only on an explicit Connect, and keeps nothing
// a host sends for a second read.

import { afterEach, describe, expect, it } from "vitest";
import {
  FULL, HOST, START, repoDestination, settle, startHarness, tempDir, uuid, workspaceDestination, type Harness,
} from "../../../src/engine/transport/__tests__/remote-host-fixtures";
import {
  denyRemoteHosts, RemoteHostsService, type RemoteHostsCaller, type RemoteHostsEvent, type RemoteHostsOwner,
} from "../service";
import type { ConnectOptions, RemoteHostController, RemoteHostSession } from "../controller";
import { pairWithHarness, socketCarrier, testController, type CarrierScript, type TestController } from "./controller-fixtures";

type Frame = Record<string, unknown>;

const ACCOUNT = "account-a:session-1";
const OWNER: RemoteHostsCaller = { contents: 1, document: 0, appWindow: true };
/** The same window after a reload: same contents, a new document. */
const RELOADED: RemoteHostsCaller = { contents: 1, document: 1, appWindow: true };
/** Another window: not the app's own window, as main identifies it. */
const SECOND: RemoteHostsCaller = { contents: 2, document: 0, appWindow: false };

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

async function until(check: () => boolean, what: string, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await settle(5);
  }
}

/** A fixture authorizer: entitles exactly the accounts it lists. */
const entitling = (...accounts: string[]) => ({ entitled: (account: string) => accounts.includes(account) });

/** A paired controller over a device harness, with every frame it sends counted and results holdable. */
async function setup(options: { expiresAt?: number } = {}) {
  const h = await startHarness(tempDir(), { device: {} });
  harnesses.push(h);
  const sent: Frame[] = [];
  /** Holds the result of a request of `type`, or the host's first frame of type `inbound`, and everything after it. */
  const hold = { type: null as string | null, inbound: null as string | null, ids: new Set<string>(), held: false };
  const script: CarrierScript = {
    outbound: frame => {
      sent.push(frame);
      if (hold.type !== null && frame.type === hold.type) hold.ids.add(String(frame.id));
    },
    inbound: frame => {
      if ((frame.type === "result" && hold.ids.has(String(frame.id))) || (hold.inbound !== null && frame.type === hold.inbound)) {
        hold.held = true;
        return "hold";
      }
      return "pass";
    },
  };
  const now = () => h.clock.now;
  const carrier = socketCarrier(() => h.socketPath, undefined, script);
  const c: TestController = await testController(carrier, { now });
  const host = await pairWithHarness(h, c, { web: FULL }, options.expiresAt);
  // Pairing used the carrier: what follows is counted from here.
  const opened = carrier.opened;
  sent.length = 0;
  const emitted: Array<{ owner: RemoteHostsOwner; event: RemoteHostsEvent }> = [];
  const account = { key: ACCOUNT as string | null };
  let built = 0;
  const service = new RemoteHostsService({
    controller: () => {
      built += 1;
      return c.controller;
    },
    authorizer: entitling(ACCOUNT, "account-b:session-1"),
    account: () => account.key,
    emit: (owner, event) => emitted.push({ owner, event }),
    now,
  });
  const events = () => emitted.map(entry => entry.event);
  return { h, c, host, carrier, sent, hold, emitted, events, account, service, built: () => built, opened: () => carrier.opened - opened };
}

const reads = (sent: Frame[], operation: string) =>
  sent.filter(frame => frame.type === "read" && (frame.request as Frame | undefined)?.operation === operation).length;

async function connectedService(options: { expiresAt?: number } = {}) {
  const s = await setup(options);
  expect(s.service.setEnabled(OWNER, true)).toEqual({ enabled: true });
  expect(await s.service.connect(OWNER, HOST)).toEqual({ ok: true });
  return s;
}

async function workspace(service: RemoteHostsService, caller = OWNER) {
  const created = await service.operate(caller, HOST, "workspace.create", repoDestination("web"), {});
  if (!created.ok) throw new Error(`create refused: ${created.reason}`);
  return (created.result as { workspaceId: string }).workspaceId;
}

describe("main owns admission", () => {
  it("refuses everything, opens nothing and builds no controller while the gate is off", async () => {
    const { service, opened, built, sent } = await setup();
    const destination = workspaceDestination(uuid(90));
    const answer = { destination: { hostId: HOST, workspaceId: uuid(90) } };
    expect(service.hosts(OWNER)).toEqual({ enabled: false, hosts: [] });
    expect(await service.connect(OWNER, HOST)).toEqual({ ok: false, reason: "feature-off" });
    expect(await service.read(OWNER, HOST, "workspace.get", destination, {})).toEqual({ ok: false, reason: "feature-off" });
    expect(await service.operate(OWNER, HOST, "workspace.create", repoDestination("web"), {})).toEqual({ ok: false, reason: "feature-off" });
    expect(await service.answer(OWNER, HOST, answer, {})).toEqual({ ok: false, reason: "feature-off" });
    expect(await service.pending(OWNER, HOST)).toEqual({ ok: false, reason: "feature-off" });
    expect(opened()).toBe(0);
    expect(built()).toBe(0);
    expect(sent).toEqual([]);
  });

  it("decides entitlement itself: production entitles nobody, and the renderer's request alone never turns it on", async () => {
    const controller = () => {
      throw new Error("no controller may be built");
    };
    const signedIn = new RemoteHostsService({ controller, authorizer: denyRemoteHosts, account: () => ACCOUNT, emit: () => {} });
    expect(signedIn.setEnabled(OWNER, true)).toEqual({ enabled: false, reason: "not-entitled" });
    expect(signedIn.hosts(OWNER)).toEqual({ enabled: false, hosts: [] });
    const signedOut = new RemoteHostsService({ controller, authorizer: entitling(ACCOUNT), account: () => null, emit: () => {} });
    expect(signedOut.setEnabled(OWNER, true)).toEqual({ enabled: false, reason: "not-authorized" });
    const other = new RemoteHostsService({ controller, authorizer: entitling(ACCOUNT), account: () => "account-c:session-1", emit: () => {} });
    expect(other.setEnabled(OWNER, true)).toEqual({ enabled: false, reason: "not-entitled" });
  });

  it("reports not-available, and reaches nothing, where the build has no controller", async () => {
    const emitted: RemoteHostsEvent[] = [];
    const service = new RemoteHostsService({
      controller: () => null, authorizer: entitling(ACCOUNT), account: () => ACCOUNT, emit: (_owner, event) => emitted.push(event),
    });
    expect(service.setEnabled(OWNER, true)).toEqual({ enabled: true });
    expect(service.hosts(OWNER)).toEqual({ enabled: true, hosts: [] });
    expect(await service.connect(OWNER, HOST)).toEqual({ ok: false, reason: "not-available" });
    expect(await service.read(OWNER, HOST, "workspace.get", workspaceDestination(uuid(90)), {})).toEqual({ ok: false, reason: "not-available" });
    expect(emitted).toEqual([{ kind: "hosts", enabled: true, hosts: [] }]);
  });

  it("a second window can neither enable, invoke, list, receive events nor turn it off", async () => {
    const { service, opened, sent, emitted, events } = await setup();
    expect(service.setEnabled(SECOND, true)).toEqual({ enabled: false, reason: "not-authorized" });
    expect(service.active).toBe(false);
    expect(service.setEnabled(OWNER, true)).toEqual({ enabled: true });
    const before = opened();
    expect(service.setEnabled(SECOND, true)).toEqual({ enabled: false, reason: "not-authorized" });
    expect(service.hosts(SECOND)).toEqual({ enabled: false, hosts: [] });
    expect(await service.connect(SECOND, HOST)).toEqual({ ok: false, reason: "not-authorized" });
    expect(await service.pending(SECOND, HOST)).toEqual({ ok: false, reason: "not-authorized" });
    expect(await service.read(SECOND, HOST, "workspace.list", undefined, {})).toEqual({ ok: false, reason: "not-authorized" });
    expect(await service.operate(SECOND, HOST, "workspace.create", repoDestination("web"), {})).toEqual({ ok: false, reason: "not-authorized" });
    expect(service.setEnabled(SECOND, false)).toEqual({ enabled: false, reason: "not-authorized" });
    expect(service.active).toBe(true);
    expect(opened()).toBe(before);
    expect(sent).toEqual([]);
    // Every event went to the owner's document.
    expect(emitted.map(entry => entry.owner)).toEqual(emitted.map(() => ({ contents: OWNER.contents, document: OWNER.document, account: ACCOUNT })));
    expect(events().every(event => event.kind === "hosts")).toBe(true);
  });

  it("a reload of the owner's window ends the admission: the old session closes, and neither document nor another window is admitted", async () => {
    const { service, c, opened, emitted } = await connectedService();
    expect(c.controller.status(HOST).connected).toBe(true);
    const told = emitted.length;
    service.contentsEnded(OWNER.contents);
    expect(c.controller.status(HOST).connected).toBe(false);
    // A reloaded or closed document is not told anything.
    expect(emitted.length).toBe(told);
    const before = opened();
    for (const caller of [OWNER, RELOADED, SECOND]) {
      expect(await service.connect(caller, HOST)).toEqual({ ok: false, reason: "feature-off" });
      expect(service.hosts(caller)).toEqual({ enabled: false, hosts: [] });
    }
    // The second window cannot take the admission the reload left open.
    expect(service.setEnabled(SECOND, true)).toEqual({ enabled: false, reason: "not-authorized" });
    // The old document is not the owner any more, even once the new one enabled.
    expect(service.setEnabled(RELOADED, true)).toEqual({ enabled: true });
    expect(await service.connect(OWNER, HOST)).toEqual({ ok: false, reason: "not-authorized" });
    expect(await service.connect(SECOND, HOST)).toEqual({ ok: false, reason: "not-authorized" });
    expect(opened()).toBe(before);
    expect(await service.connect(RELOADED, HOST)).toEqual({ ok: true });
    expect(emitted.at(-1)!.owner).toEqual({ contents: 1, document: 1, account: ACCOUNT });
  });

  it("an account change or sign-out ends the admission and tells the owner it is off", async () => {
    const { service, c, account, events } = await connectedService();
    service.accountChanged();
    expect(service.active).toBe(true);
    account.key = "account-b:session-1";
    // Checked on every command, before main hears of the change.
    expect(await service.pending(OWNER, HOST)).toEqual({ ok: false, reason: "not-authorized" });
    service.accountChanged();
    expect(service.active).toBe(false);
    expect(c.controller.status(HOST).connected).toBe(false);
    expect(events().at(-1)).toEqual({ kind: "hosts", enabled: false, hosts: [] });

    expect(service.setEnabled(OWNER, true)).toEqual({ enabled: true });
    expect(await service.connect(OWNER, HOST)).toEqual({ ok: true });
    service.accountChanged(true);
    expect(service.active).toBe(false);
    expect(c.controller.status(HOST).connected).toBe(false);
  });

  it("lists paired hosts with their grant and nothing about keys or SSH", async () => {
    const { service, c } = await setup();
    service.setEnabled(OWNER, true);
    const listed = service.hosts(OWNER);
    expect(listed).toEqual({ enabled: true, hosts: [{ hostId: HOST, connected: false, state: null, grant: { repositories: { web: [...FULL] } } }] });
    const text = JSON.stringify(listed);
    for (const secret of ["studio.local", "identityFile", "owner", c.controller.paired()[0]!.ssh.hostKeyAlias]) expect(text).not.toContain(secret);
  });
});

describe("gate-off cancels admission in progress", () => {
  it("during key loading: the old generation opens nothing, and an immediate re-enable connects fresh", async () => {
    const { service, c, opened, events } = await setup();
    service.setEnabled(OWNER, true);
    let release!: () => void;
    const gate = new Promise<void>(resolve => (release = resolve));
    const load = c.keys.load;
    let loads = 0;
    c.keys.load = async alias => {
      loads += 1;
      if (loads === 1) await gate;
      return load(alias);
    };
    const stale = service.connect(OWNER, HOST);
    await until(() => loads === 1, "the key load");
    service.setEnabled(OWNER, false);
    expect(service.setEnabled(OWNER, true)).toEqual({ enabled: true });
    expect(await service.connect(OWNER, HOST)).toEqual({ ok: true });
    const signatures = c.keys.signatures;
    release();
    expect(await stale).toEqual({ ok: false, reason: "feature-off" });
    await settle(40);
    expect(opened()).toBe(1);
    expect(c.keys.signatures).toBe(signatures);
    expect(events().filter(event => event.kind === "sync")).toHaveLength(1);
  });

  it("during a held challenge or resync: nothing more is signed, stored or published, and an immediate re-enable connects", async () => {
    for (const held of ["challenge", "snapshot"] as const) {
      const { service, c, h, hold, carrier, events, opened } = await setup();
      service.setEnabled(OWNER, true);
      if (held === "challenge") hold.inbound = "challenge";
      else hold.type = "snapshot";
      const before = { signatures: c.keys.signatures, lastSeen: c.store.get(HOST)!.lastSeen };
      h.clock.now += 1_000;
      const attempt = service.connect(OWNER, HOST);
      await until(() => hold.held, `the held ${held}`);
      const signed = c.keys.signatures;
      const seen = c.store.get(HOST)!.lastSeen;
      service.setEnabled(OWNER, false);
      // Ended by the gate-off itself, with the frame still held.
      expect(await attempt).toEqual({ ok: false, reason: "feature-off" });
      hold.inbound = null;
      hold.type = null;
      hold.ids.clear();
      carrier.release();
      await settle(40);
      expect(c.keys.signatures).toBe(signed);
      expect(c.store.get(HOST)!.lastSeen).toBe(seen);
      if (held === "challenge") expect({ signatures: signed, lastSeen: seen }).toEqual(before);
      expect(events().filter(event => event.kind === "sync" || event.kind === "event")).toEqual([]);
      expect(c.controller.status(HOST).connected).toBe(false);
      expect(service.setEnabled(OWNER, true)).toEqual({ enabled: true });
      expect(await service.connect(OWNER, HOST)).toEqual({ ok: true });
      expect(opened()).toBe(2);
      expect(c.controller.paired()).toHaveLength(1);
    }
  });

  it("closes the session when the gate goes off, and drops a read result that arrives after it", async () => {
    const { service, hold, carrier, c } = await connectedService();
    const workspaceId = await workspace(service);
    hold.type = "read";
    const pending = service.read(OWNER, HOST, "workspace.get", workspaceDestination(workspaceId), {});
    await until(() => hold.held, "the read result to be held");
    service.setEnabled(OWNER, false);
    expect(c.controller.status(HOST).connected).toBe(false);
    carrier.release();
    expect(await pending).toEqual({ ok: false, reason: "feature-off" });
  });

  it("drops events a session still delivers after the gate went off, even one that never closed", async () => {
    // A session whose close does not stop it: only the service's own check stands between it and the window.
    let options: ConnectOptions = {};
    const session = { close: () => {}, closed: false, ended: new Promise(() => {}) } as unknown as RemoteHostSession;
    const controller = {
      paired: () => [{ hostId: HOST, grant: { repositories: { web: [...FULL] } } }],
      status: () => ({ paired: true, connected: true, reading: null }),
      connect: async (_hostId: string, given: ConnectOptions = {}) => {
        options = given;
        return { ok: true, session };
      },
      shutdown: () => {},
    } as unknown as RemoteHostController;
    const emitted: RemoteHostsEvent[] = [];
    const service = new RemoteHostsService({
      controller: () => controller, authorizer: entitling(ACCOUNT), account: () => ACCOUNT, emit: (_owner, event) => emitted.push(event),
    });
    service.setEnabled(OWNER, true);
    expect(await service.connect(OWNER, HOST)).toEqual({ ok: true });
    options.onEvent?.({ kind: "text" } as never, {} as never);
    expect(emitted.filter(event => event.kind === "event")).toHaveLength(1);
    const stale = options;
    service.setEnabled(OWNER, false);
    stale.onEvent?.({ kind: "text" } as never, {} as never);
    stale.onSync?.({ mode: "replayed", requests: [] } as never);
    service.setEnabled(OWNER, true);
    stale.onEvent?.({ kind: "text" } as never, {} as never);
    stale.onSync?.({ mode: "replayed", requests: [] } as never);
    expect(emitted.filter(event => event.kind !== "hosts")).toHaveLength(1);
  });
});

describe("connection lifecycle", () => {
  it("never connects implicitly: reads, operations, answers and pending need an explicit Connect", async () => {
    const { service, opened, sent } = await setup();
    service.setEnabled(OWNER, true);
    const destination = workspaceDestination(uuid(90));
    const answer = { destination: { hostId: HOST, workspaceId: uuid(90) } };
    expect(await service.read(OWNER, HOST, "workspace.get", destination, {})).toEqual({ ok: false, reason: "not-connected" });
    expect(await service.read(OWNER, HOST, "workspace.list", undefined, {})).toEqual({ ok: false, reason: "not-connected" });
    expect(await service.operate(OWNER, HOST, "workspace.create", repoDestination("web"), {})).toEqual({ ok: false, reason: "not-connected" });
    expect(await service.answer(OWNER, HOST, answer, {})).toEqual({ ok: false, reason: "not-connected" });
    expect(await service.pending(OWNER, HOST)).toEqual({ ok: false, reason: "not-connected" });
    expect(opened()).toBe(0);
    expect(sent).toEqual([]);
    expect(await service.connect(OWNER, HOST)).toEqual({ ok: true });
    expect(opened()).toBe(1);
    expect((await service.pending(OWNER, HOST)).ok).toBe(true);
    expect(opened()).toBe(1);
  });

  it("refuses a host that is not paired, and a destination or answer on another host, before sending anything", async () => {
    const { service, sent, opened } = await setup();
    service.setEnabled(OWNER, true);
    const other = uuid(77);
    expect(await service.connect(OWNER, other)).toEqual({ ok: false, reason: "not-paired" });
    const elsewhere = { kind: "workspace" as const, hostId: other, workspaceId: uuid(90) };
    expect(await service.read(OWNER, HOST, "workspace.get", elsewhere, {})).toEqual({ ok: false, reason: "wrong-host" });
    expect(await service.operate(OWNER, HOST, "workspace.create", { kind: "repository", hostId: other, repositoryId: "web" }, {}))
      .toEqual({ ok: false, reason: "wrong-host" });
    expect(await service.answer(OWNER, HOST, { destination: { hostId: other } }, {})).toEqual({ ok: false, reason: "wrong-host" });
    expect(opened()).toBe(0);
    expect(sent).toEqual([]);
  });

  it("publishes the verified state when a session ends, and the next call needs a new Connect", async () => {
    const { service, c, events, opened } = await connectedService();
    expect(service.hosts(OWNER).hosts[0]!.connected).toBe(true);
    const session = (await c.controller.connect(HOST)) as { ok: true; session: RemoteHostSession };
    const published = events().length;
    session.session.close();
    await until(() => events().length > published, "the ended session's state");
    expect(events().at(-1)).toEqual({
      kind: "hosts", enabled: true,
      hosts: [expect.objectContaining({ hostId: HOST, connected: false, state: expect.any(String) })],
    });
    expect(await service.pending(OWNER, HOST)).toEqual({ ok: false, reason: "not-connected" });
    expect(opened()).toBe(1);
    expect(await service.connect(OWNER, HOST)).toEqual({ ok: true });
    expect(opened()).toBe(2);
  });

  it("reads content from the host every time: nothing is kept for the next read", async () => {
    const { service, sent } = await connectedService();
    const workspaceId = await workspace(service);
    const destination = workspaceDestination(workspaceId);
    const first = await service.read(OWNER, HOST, "workspace.get", destination, {});
    const second = await service.read(OWNER, HOST, "workspace.get", destination, {});
    expect(first.ok && second.ok).toBe(true);
    expect((first.result as { workspaceId: string }).workspaceId).toBe(workspaceId);
    expect(second.result).toEqual(first.result);
    expect(reads(sent, "workspace.get")).toBe(2);
  });

  it("keeps workspace work blocked under an expired grant, while an explicit Connect discovers the renewed one", async () => {
    const { service, h, host } = await connectedService({ expiresAt: START + 60_000 });
    await workspace(service);
    h.clock.now = START + 120_000;
    expect(await service.operate(OWNER, HOST, "workspace.create", repoDestination("web"), {})).toEqual({ ok: false, reason: "expired" });
    expect(await service.read(OWNER, HOST, "workspace.list", undefined, {})).toEqual({ ok: false, reason: "expired" });
    expect(await service.pending(OWNER, HOST)).toEqual({ ok: false, reason: "expired" });
    // Connect is allowed under the expired grant; the host still refuses it, and work stays blocked.
    expect(await service.connect(OWNER, HOST)).toMatchObject({ ok: false });
    expect(service.hosts(OWNER).hosts[0]).toMatchObject({ connected: false, grant: { expiresAt: START + 60_000 } });
    expect(await service.operate(OWNER, HOST, "workspace.create", repoDestination("web"), {})).toEqual({ ok: false, reason: "expired" });
    // The owner renews the grant on the host; the next explicit Connect learns it.
    h.controllers.regrant(host.controllerId, { repositories: { web: [...FULL] }, expiresAt: START + 3_600_000 });
    expect(await service.connect(OWNER, HOST)).toEqual({ ok: true });
    expect(service.hosts(OWNER).hosts[0]!.grant.expiresAt).toBe(START + 3_600_000);
    expect((await service.operate(OWNER, HOST, "workspace.create", repoDestination("web"), {})).ok).toBe(true);
  });

  it("forwards host events to the owner only while the gate is on", async () => {
    const { h, service, events } = await connectedService();
    const workspaceId = await workspace(service);
    const chatId = uuid(91);
    expect((await service.operate(OWNER, HOST, "chats.upsert", workspaceDestination(workspaceId), { chat: { chatId } })).ok).toBe(true);
    const started = await service.operate(OWNER, HOST, "AGENT_PROMPT", workspaceDestination(workspaceId), { chatId, prompt: "fix it" });
    expect(started.ok).toBe(true);
    const turnId = (started.result as { turnId: string }).turnId;
    h.port.text(turnId, "first");
    await until(() => events().some(event => event.kind === "event"), "the first event");
    service.setEnabled(OWNER, false);
    const before = events().length;
    h.port.text(turnId, "second");
    await settle(60);
    expect(events().slice(before)).toEqual([]);
  });
});
