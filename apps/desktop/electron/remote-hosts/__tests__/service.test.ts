// The Electron-main gate for remote workspaces (gate 2.5): nothing reaches a
// host unless the renderer's effective gate is on, a host must be paired,
// granted and on this host, switching the gate off closes sessions and drops
// late results, and nothing the host sends is kept for a second read.

import { afterEach, describe, expect, it } from "vitest";
import {
  FULL, HOST, START, repoDestination, settle, startHarness, tempDir, uuid, workspaceDestination, type Harness,
} from "../../../src/engine/transport/__tests__/remote-host-fixtures";
import { RemoteHostsService, type RemoteHostsEvent } from "../service";
import type { ConnectOptions, RemoteHostController, RemoteHostSession } from "../controller";
import { pairWithHarness, socketCarrier, testController, type CarrierScript, type TestController } from "./controller-fixtures";

type Frame = Record<string, unknown>;

const harnesses: Harness[] = [];
const services: RemoteHostsService[] = [];
afterEach(async () => {
  for (const service of services.splice(0)) service.setEnabled(false);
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

/** A paired controller over a device harness, with every frame it sends counted and results holdable. */
async function setup(options: { expiresAt?: number; now?: () => number } = {}) {
  const h = await startHarness(tempDir(), { device: {} });
  harnesses.push(h);
  const sent: Frame[] = [];
  const hold = { type: null as string | null, ids: new Set<string>(), held: false };
  const script: CarrierScript = {
    outbound: frame => {
      sent.push(frame);
      if (hold.type !== null && frame.type === hold.type) hold.ids.add(String(frame.id));
    },
    inbound: frame => {
      if (frame.type === "result" && hold.ids.has(String(frame.id))) {
        hold.held = true;
        return "hold";
      }
      return "pass";
    },
  };
  const carrier = socketCarrier(() => h.socketPath, undefined, script);
  const c: TestController = await testController(carrier, options.now ? { now: options.now } : {});
  await pairWithHarness(h, c, { web: FULL }, options.expiresAt);
  // Pairing used the carrier: what follows is counted from here.
  const opened = carrier.opened;
  sent.length = 0;
  const events: RemoteHostsEvent[] = [];
  let built = 0;
  const service = new RemoteHostsService({
    controller: () => {
      built += 1;
      return c.controller;
    },
    emit: event => events.push(event),
    ...(options.now ? { now: options.now } : {}),
  });
  services.push(service);
  return { h, c, carrier, sent, hold, events, service, built: () => built, opened: () => carrier.opened - opened };
}

const reads = (sent: Frame[], operation: string) =>
  sent.filter(frame => frame.type === "read" && (frame.request as Frame | undefined)?.operation === operation).length;

async function workspace(service: RemoteHostsService) {
  const created = await service.operate(HOST, "workspace.create", repoDestination("web"), {});
  if (!created.ok) throw new Error(`create refused: ${created.reason}`);
  return (created.result as { workspaceId: string }).workspaceId;
}

describe("the main-process gate", () => {
  it("refuses everything, opens nothing and builds no controller while the gate is off", async () => {
    const { service, opened, built, sent } = await setup();
    const destination = workspaceDestination(uuid(90));
    expect(service.hosts()).toEqual({ enabled: false, hosts: [] });
    expect(await service.connect(HOST)).toEqual({ ok: false, reason: "feature-off" });
    expect(await service.read(HOST, "workspace.get", destination, {})).toEqual({ ok: false, reason: "feature-off" });
    expect(await service.operate(HOST, "workspace.create", repoDestination("web"), {})).toEqual({ ok: false, reason: "feature-off" });
    expect(await service.answer(HOST, {}, {})).toEqual({ ok: false, reason: "feature-off" });
    expect(await service.pending(HOST)).toEqual({ ok: false, reason: "feature-off" });
    expect(opened()).toBe(0);
    expect(built()).toBe(0);
    expect(sent).toEqual([]);
  });

  it("reports not-available, and reaches nothing, where the build has no controller (live admission disabled)", async () => {
    const events: RemoteHostsEvent[] = [];
    const service = new RemoteHostsService({ controller: () => null, emit: event => events.push(event) });
    service.setEnabled(true);
    expect(service.hosts()).toEqual({ enabled: true, hosts: [] });
    expect(await service.connect(HOST)).toEqual({ ok: false, reason: "not-available" });
    expect(await service.read(HOST, "workspace.get", workspaceDestination(uuid(90)), {})).toEqual({ ok: false, reason: "not-available" });
    expect(events).toEqual([{ kind: "hosts", enabled: true, hosts: [] }]);
    service.setEnabled(false);
  });

  it("lists paired hosts with their grant and nothing about keys or SSH", async () => {
    const { service, c } = await setup();
    service.setEnabled(true);
    const listed = service.hosts();
    expect(listed).toEqual({ enabled: true, hosts: [{ hostId: HOST, connected: false, state: null, grant: { repositories: { web: [...FULL] } } }] });
    const text = JSON.stringify(listed);
    for (const secret of ["studio.local", "identityFile", "owner", c.controller.paired()[0]!.ssh.hostKeyAlias]) expect(text).not.toContain(secret);
  });

  it("refuses a host that is not paired, and a destination on another host, before sending anything", async () => {
    const { service, sent, opened } = await setup();
    service.setEnabled(true);
    const other = uuid(77);
    expect(await service.connect(other)).toEqual({ ok: false, reason: "not-paired" });
    const elsewhere = { kind: "workspace" as const, hostId: other, workspaceId: uuid(90) };
    expect(await service.read(HOST, "workspace.get", elsewhere, {})).toEqual({ ok: false, reason: "wrong-host" });
    expect(await service.operate(HOST, "workspace.create", { kind: "repository", hostId: other, repositoryId: "web" }, {}))
      .toEqual({ ok: false, reason: "wrong-host" });
    expect(opened()).toBe(0);
    expect(sent).toEqual([]);
  });

  it("refuses a host whose grant has expired, before connecting", async () => {
    let now = START;
    const { service, opened } = await setup({ expiresAt: START + 60_000, now: () => now });
    service.setEnabled(true);
    now += 120_000;
    expect(await service.connect(HOST)).toEqual({ ok: false, reason: "expired" });
    expect(opened()).toBe(0);
  });

  it("reads content from the host every time: nothing is kept for the next read", async () => {
    const { service, sent } = await setup();
    service.setEnabled(true);
    const workspaceId = await workspace(service);
    const destination = workspaceDestination(workspaceId);
    const first = await service.read(HOST, "workspace.get", destination, {});
    const second = await service.read(HOST, "workspace.get", destination, {});
    expect(first.ok && second.ok).toBe(true);
    expect((first.result as { workspaceId: string }).workspaceId).toBe(workspaceId);
    expect(second.result).toEqual(first.result);
    expect(reads(sent, "workspace.get")).toBe(2);
    expect(service.hosts().hosts[0]!.connected).toBe(true);
  });

  it("closes every session it opened when the gate goes off, and a later on opens a fresh one", async () => {
    const { service, c, events, built } = await setup();
    service.setEnabled(true);
    await workspace(service);
    expect(c.controller.status(HOST).connected).toBe(true);
    service.setEnabled(false);
    // Closed synchronously, so an immediate re-enable cannot reuse it.
    expect(c.controller.status(HOST).connected).toBe(false);
    expect(events.at(-1)).toEqual({ kind: "hosts", enabled: false, hosts: [] });
    expect(service.hosts()).toEqual({ enabled: false, hosts: [] });
    service.setEnabled(true);
    await workspace(service);
    expect(built()).toBe(2);
    expect(c.controller.status(HOST).connected).toBe(true);
  });

  it("drops a result that arrives after the gate went off", async () => {
    const { service, hold, carrier } = await setup();
    service.setEnabled(true);
    const workspaceId = await workspace(service);
    hold.type = "read";
    const pending = service.read(HOST, "workspace.get", workspaceDestination(workspaceId), {});
    await until(() => hold.held, "the read result to be held");
    service.setEnabled(false);
    carrier.release();
    expect(await pending).toEqual({ ok: false, reason: "feature-off" });
  });

  it("drops events a session still delivers after the gate went off, even one that never closed", async () => {
    // A session whose close does not stop it: only the service's own check stands between it and the window.
    let options: ConnectOptions = {};
    const session = { close: () => {}, closed: false } as unknown as RemoteHostSession;
    const controller = {
      paired: () => [{ hostId: HOST, grant: { repositories: { web: [...FULL] } } }],
      status: () => ({ paired: true, connected: true, reading: null }),
      connect: async (_hostId: string, given: ConnectOptions = {}) => {
        options = given;
        return { ok: true, session };
      },
    } as unknown as RemoteHostController;
    const events: RemoteHostsEvent[] = [];
    const service = new RemoteHostsService({ controller: () => controller, emit: event => events.push(event) });
    service.setEnabled(true);
    expect(await service.connect(HOST)).toEqual({ ok: true });
    options.onEvent?.({ kind: "text" } as never, {} as never);
    expect(events.filter(event => event.kind === "event")).toHaveLength(1);
    service.setEnabled(false);
    options.onEvent?.({ kind: "text" } as never, {} as never);
    options.onSync?.({ mode: "replayed", requests: [] } as never);
    service.setEnabled(true);
    options.onEvent?.({ kind: "text" } as never, {} as never);
    options.onSync?.({ mode: "replayed", requests: [] } as never);
    expect(events.filter(event => event.kind !== "hosts")).toHaveLength(1);
  });

  it("forwards host events only while the gate is on", async () => {
    const { h, service, events } = await setup();
    service.setEnabled(true);
    const workspaceId = await workspace(service);
    const chatId = uuid(91);
    expect((await service.operate(HOST, "chats.upsert", workspaceDestination(workspaceId), { chat: { chatId } })).ok).toBe(true);
    const started = await service.operate(HOST, "AGENT_PROMPT", workspaceDestination(workspaceId), { chatId, prompt: "fix it" });
    expect(started.ok).toBe(true);
    const turnId = (started.result as { turnId: string }).turnId;
    h.port.text(turnId, "first");
    await until(() => events.some(event => event.kind === "event"), "the first event");
    service.setEnabled(false);
    const before = events.length;
    h.port.text(turnId, "second");
    await settle(60);
    expect(events.slice(before)).toEqual([]);
  });
});
