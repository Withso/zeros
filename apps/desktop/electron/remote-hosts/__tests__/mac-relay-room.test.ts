import { createHash, randomBytes, randomUUID } from "node:crypto";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { beforeAll, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { claimProfile } from "../../../src/engine/profile-owner";
import { closeZerosDb, setZerosDbPathForTesting } from "../../../src/engine/db";
import { refusedMacHost, runningMacHosts } from "../../../src/engine/host/direct-registration";
import { askDirectoryAt } from "../../../src/engine/host/directory-requests";
import { MacAccess } from "../../../src/engine/host/mac-access";
import { lazyMacAccess } from "../../../src/engine/host/mac-access-loader";
import { openMacConnector } from "../../../src/engine/host/mac-connector";
import { openMacLedger } from "../../../src/engine/host/mac-ledger";
import { RelayRoutes } from "../../../src/engine/host/relay-routes";
import { startMacServing } from "../../../src/engine/host/mac-serving";
import { inviteMachine } from "../../../src/engine/host/machine-invite";
import { generateDeviceKey, nodeRemoteCrypto } from "../../../src/engine/host/device-keys";
import { loopbackDirectory } from "../../../src/engine/host/__tests__/directory-fixtures";
import { setChatWorkspaceResolver, upsertChat } from "../../../src/engine/db/chats";
import { upsertChatMessagesBulk } from "../../../src/engine/db/messages";
import { projectForRoot, upsertRepoByRoot } from "../../../src/engine/db/projects";
import { getWorkspaceByPath, insertWorkspace } from "../../../src/engine/git/state";
import { RemoteHostBridge, type RemoteHostCommands, type RemoteHostsMessage } from "../../../src/renderer/platform/bridge/remote-host-bridge";
import { setRemoteRouter } from "../../../src/renderer/platform/bridge/remote-router";
import { decodeStoredAgentMessage, type AgentMessage, type AgentTextMessage } from "@zeros/protocol/agent-messages";
import { remoteScopedId, remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { withFiles, type MessageFile } from "../../../shared/remote-attachment-contract";
import type { AppDevice } from "../../../shared/local-devices";
import { isMacMessage, MAC_REFUSALS, type MacRefusal, type MacSelection } from "../../../shared/mac-access";
import { ListedPairings } from "../reconnect-list";
import { DevControllerRelay } from "../controller-relay";
import { RemoteHostController } from "../controller";
import { controllerResources } from "../direct-controller";
import { DeviceRegistrations, type MachineRequest } from "../device-registration";
import { DesktopMacAccess } from "../mac-access";
import { MacControl } from "../mac-control";
import { ownMacDevices } from "../mac-devices";
import { RemoteNotices } from "../notices";
import { RemoteHostsService, type RemoteHostsEvent } from "../service";
import { fixtureSealing } from "./controller-fixtures";
import { localRelay } from "./recovery-fixture";

const STAGING = "https://zeros-relay-staging.example.workers.dev", BASE = "https://example.test";
const caller = { contents: 1, document: 1, appWindow: true };
let worker = "";

// The connector as the app starts it: its own process, with no environment.
// Only its check that it talks to the staging Relay is left out.
beforeAll(async () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "mac-worker-"));
  worker = join(dir, "worker.cjs");
  await build({
    stdin: { contents: `import { runMacRelay } from "./mac-relay-worker"; void runMacRelay().catch(() => process.exit(1));`,
      resolveDir: join(__dirname, "../../../src/engine/host"), loader: "ts" },
    bundle: true, platform: "node", format: "cjs", outfile: worker, logLevel: "error", conditions: ["development"],
    plugins: [{ name: "loopback", setup(plugin) {
      plugin.onLoad({ filter: /mac-relay-worker\.ts$/ }, ({ path }) => {
        const text = readFileSync(path, "utf8"), check = '!relayEndpoint({ account: { origin } }).origin.startsWith("https://")';
        if (!text.includes(check)) throw new Error("The check moved");
        return { contents: text.replace(check, "false"), loader: "ts" };
      });
    } }],
  });
  return () => rmSync(dir, { recursive: true, force: true });
});

function folder(prefix: string) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

type Relay = Awaited<ReturnType<typeof localRelay>>;
type Room = { roomId: string; slot: string };

/** One person's sign-in: Zeros signs for them and never sees what the Relay answers. */
function person({ issuer, origin }: Relay) {
  const id = randomUUID(), owner = issuer.owner(id);
  const sign = (path: string, body: Record<string, never>) => {
    if (path.endsWith("/reserve")) return { request: issuer.request("reserve", owner, body.roomId!, body.roomKey!) };
    if (path.endsWith("/remove")) return { request: issuer.request("remove", owner, body.roomId!, body.slot!) };
    return { ticket: issuer.ticket(owner, body as never), expiresAt: Number(body.issuedAt) + 600_000 };
  };
  const send = (action: "reserve" | "remove", body: object) => {
    const { request } = sign("/" + action, body as never);
    return fetch(`${origin}/issuer/${action}`, { method: "POST", body: request!.body,
      headers: { "Content-Type": "application/json", "X-Zeros-Issuer-Proof": request!.proof } });
  };
  return {
    id, sign,
    /** Another of their computers takes a room. */
    async reserve(): Promise<Room> {
      const reply = await (await send("reserve", { roomId: randomBytes(16).toString("base64url"), roomKey: generateDeviceKey().signer.publicKey })).json() as { reservation: Room };
      return reply.reservation;
    },
    async remove({ roomId, slot }: Room) { expect((await send("remove", { roomId, slot })).status).toBe(204); },
  };
}

/** A Mac's app: Settings' switch in main, the engine behind its pipe, and the connector's own process. */
function mac(relay: Relay, owner: ReturnType<typeof person>) {
  const data = join(folder("mh-"), "data"), profileKey = randomBytes(32);
  mkdirSync(data, { mode: 0o700 });
  const writer = claimProfile(data, "service");
  onTestFinished(() => writer.release());
  let plane!: Awaited<ReturnType<typeof loopbackDirectory>>, who = owner;
  const directories = new Map<string, typeof plane>();
  const asked: string[] = [], outcomes: Array<MacRefusal | null> = [], workers = new Set<ChildProcess>();
  const state = { ports: { activeChatIds: () => [], pendingCards: () => [], liveChat: () => ({ activeTurn: null }) } as Record<string, unknown>, signedIn: true, directory: true, offline: false, full: false, deaf: false, saved: null as MacSelection | null, publishing: async () => {}, answer: async (path: string, body: Record<string, never>): Promise<object | null> => owner.sign(path, body) };
  /** What Zeros keeps of this Mac, once for each time it was added. */
  const kept: Array<{ machineId: string; hostId: string; profileId: string; key: string; removed: boolean; room: Room | null; devices: string[] }> = [];
  const latest = (hostId: string) => kept.filter(row => row.hostId === hostId).at(-1);
  const told = { devices: 0 };
  const zeros = { kept, says: undefined as [number, string] | undefined, named: 0,
    /** As another device's app does: it ends the access and frees the room. */
    /** The app's own requests: which computers the person has, and that this device is theirs. */
    deviceRequest: (async (method, path, body) => {
      if (method === "GET") return { status: 200, data: { machines: kept.filter(row => !row.removed).map(row => ({ machineId: row.machineId, kind: "personal", organizationId: null, name: "Mac",
        hostId: row.hostId, profileId: row.profileId, hostKey: row.key, lastAnsweredAt: null, administer: true, devices: row.devices })) } };
      const row = kept.find(entry => path.includes(entry.machineId)), { deviceKey } = body as { deviceKey: string };
      if (state.offline) throw new Error("Zeros doesn't answer");
      if (row && path.endsWith("/devices/remove")) {
        row.devices = row.devices.filter(key => key !== deviceKey);
        return { status: 204, data: null };
      }
      if (!row || row.removed || !path.endsWith("/devices")) return { status: 404, data: null };
      row.devices.push(deviceKey);
      return { status: 204, data: null };
    }) as MachineRequest,
    async remove(row = kept.at(-1)!, tell = true) {
      row.removed = true;
      if (tell) plane.publish({ members: plane.facts.members.map(member => ({ ...member, devices: [] })) });
      if (row.room) await owner.remove(row.room);
    } };
  planes.push(async (statement: { payload: string; signature: string }) => {
    const { hostId, room } = JSON.parse(statement.payload) as { hostId: string; room: Room | null }, row = latest(hostId);
    if (row && !nodeRemoteCrypto.verify(row.key, Buffer.from("zeros.remote.machine.v1/room\0" + statement.payload), statement.signature)) throw new Error("Not its key");
    if (!row) return undefined;
    zeros.named += 1;
    if (zeros.says) return zeros.says;
    if (row.removed) return [410, "machine_released"];
    row.room = room;
    return [204, ""];
  });
  const request = async (path: string, body: Record<string, never>) => {
    asked.push(path.split("/").at(-1)!);
    const { machine, ...rest } = body as { machine?: { hostId: string }; slot?: string; roomId?: string };
    const row = machine && latest(machine.hostId);
    if (row?.removed) return { status: 410, code: "machine_released", data: null };
    if (row && rest.slot) row.room = { roomId: rest.roomId!, slot: rest.slot };
    if (machine) body = rest as never;
    if (path !== "/v1/remote-hosts/machines") return { status: 200, data: who === owner ? await state.answer(path, body) : who.sign(path, body) };
    if (state.full) return { status: 409, code: "machine_limit", data: { error: { code: "machine_limit" } } };
    const machineId = randomUUID();
    plane = await loopbackDirectory({ hostId: body.hostId!, profileId: body.profileId!, hostKey: body.hostKey! }, {
      revision: 1, maxAgeMs: null, projects: [],
      machine: { machineId, kind: "personal", ownerId: who.id, trustedPeople: false, offlineHistory: "prohibited" },
      members: [{ accountId: who.id, name: "Owner", role: "member", trusted: false, fullTerminal: false, git: null, devices: [], projects: [] }],
    });
    directories.set(who.id, plane);
    const { close } = plane;
    onTestFinished(() => close());
    kept.push({ machineId, hostId: body.hostId!, profileId: body.profileId!, key: body.hostKey!, removed: false, room: null, devices: [] });
    return { status: 200, data: { machineId, trust: plane.trust } };
  };
  const engine = () => lazyMacAccess(data, async () => new MacAccess({ data, profileKey, ports: state.ports as never },
    options => startMacServing({ ...options, origin: relay.origin }, connector => openMacConnector(
      { ...connector,
        start: room => connector.start({ ...room, askDirectory: async (...args) => {
          if (!state.directory) throw new Error("Zeros doesn't answer");
          return askDirectoryAt(plane.origin)(...args);
        } }),
        publish: async () => { await state.publishing(); return connector.publish(); } },
      (file, args, launch) => {
        const child = spawn(file, [worker, ...args], launch);
        workers.add(child.once("exit", () => workers.delete(child)));
        return child;
      }))));
  let runtime = engine();
  onTestFinished(() => runtime.stop());
  const write = (line: string) => { const message = JSON.parse(line); if (isMacMessage(message)) void control.accept(message); };
  let control!: MacControl, access!: DesktopMacAccess;
  /** Main's side for whoever is signed in. What an engine asks reaches the newest one. */
  const signIn = (next: ReturnType<typeof person>, saved: "all" | null) => {
    who = next;
    plane = directories.get(who.id) ?? plane;
    const own: MacControl = control = new MacControl({
      account: next.id, origin: STAGING, base: BASE, current: () => state.signedIn && control === own, settled: async () => {},
      request: async (_method, path, body) => request(path, body as never) as never,
      send: message => { if (state.deaf) return false; void runtime.accept(message, write, null); return true; },
      devicesChanged: () => { told.devices += 1; }, identified: () => {}, removed: () => { void access.disable(); },
      outcome: refused => { outcomes.push(refused); access.settled(refused); },
    });
    access = new DesktopMacAccess({ apply: (selection, pressed) => own.apply(selection, pressed), login: () => {}, remember: selection => { state.saved = selection; } });
    return access.restore(saved);
  };
  void signIn(owner, null);
  return {
    owner, told, asked, outcomes, workers, state, zeros, enabled: () => access.view().enabled,
    signIn,
    off: () => access.disable(),
    /** The rows of "This Mac", after the one with this key was removed there. */
    devices: (remove?: string) => ownMacDevices(control, zeros.deviceRequest)(remove) as Promise<AppDevice[]>,
    /** The switch and the answer to the question it asks, up to what the toast would say. */
    async on() { return await access.enable(async () => true) ?? access.outcome(); },
    async quit() { await runtime.stop(); },
    async start() { runtime = engine(); await signIn(owner, state.saved as "all" | null); },
    room(who = owner) {
      const ledger = openMacLedger(data, who.id, profileKey);
      try { return ledger.room(); } finally { ledger.close(); }
    },
    /** What the control plane tells this Mac once the person's other computer has registered. */
    list(...devices: string[]) { plane.publish({ members: plane.facts.members.map(member => ({ ...member, devices })) }); },
  };
}

/** The person's other computer: the app's own service over its own files. */
function laptop(relay: Relay, account: string, request?: MachineRequest) {
  const files = folder("ml-"), sealing = fixtureSealing();
  const launch = () => {
    const resources = controllerResources(files, account, sealing), created: string[] = [];
    const keys = { ...resources.keys, create: async (alias: string) => {
      const signer = await resources.keys.create(alias);
      created.push(signer.publicKey);
      return signer;
    } };
    const controller = new RemoteHostController({ ...resources, keys, localOwner: undefined, timeoutMs: 15_000,
      relay: new DevControllerRelay({ account: { origin: relay.origin }, enabled: true, keys, store: resources.store, sealing }) });
    const steps: Extract<RemoteHostsEvent, { kind: "pairing" }>[] = [];
    const alerts = new Set<string>(), notices = new RemoteNotices({ show: notice => { alerts.add(notice.about); }, close: () => { alerts.clear(); } });
    const named = { now: "Laptop" };
    const service = new RemoteHostsService({ controller: () => controller, deviceName: async () => named.now, identity: () => ({ account, session: "session" }), notices,
      ...(request && { registrations: new DeviceRegistrations({ request, identity: () => ({ account, session: "session" }) }) }),
      authorizer: { entitled: () => true }, emit: (_, event) => {
        if (event.kind === "pairing") steps.push(event);
        setImmediate(() => window.apply(structuredClone(event) as RemoteHostsMessage));
      } });
    const window = new RemoteHostBridge({ active: () => true, commands: {
      list: async () => service.hosts(caller), connect: id => service.connect(caller, id), resync: id => service.resync(caller, id),
      open: (...args) => service.openWorkspace(caller, ...args), operations: id => service.read(caller, id, "session.operations", undefined, {}),
      read: (...args) => service.read(caller, ...args), pending: id => service.pending(caller, id),
    } as Partial<RemoteHostCommands> as RemoteHostCommands });
    expect(service.setEnabled(caller, true)).toEqual({ enabled: true });
    const quit = () => { window.close(); controller.shutdown(); };
    onTestFinished(quit);
    return { controller, service, named, window, created, alerts, steps, quit };
  };
  /** Whether it holds the pass that outlives the Relay's room. */
  const recovers = () => readdirSync(files, { recursive: true }).some(name => /recovery-[^/]*\.sealed$/.test(String(name)));
  return { launch, recovers };
}
/** Zeros' side of each Mac in this test, asked in turn whether the room is one of its own. */
const planes: Array<(statement: { payload: string; signature: string }) => Promise<[number, string] | undefined>> = [];
beforeEach(() => {
  planes.length = 0;
  const real = fetch;
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input) !== BASE + "/v1/remote-hosts/room") return real(input, init);
    for (const plane of planes) {
      const answer = await plane(JSON.parse(String(init!.body)));
      if (answer) return answer[0] === 204 ? new Response(null, { status: 204 }) : Response.json({ error: { code: answer[1] } }, { status: answer[0] });
    }
    throw new Error("No such Mac");
  });
  const home = folder("mhome-");
  vi.stubEnv("HOME", home);
  setZerosDbPathForTesting(join(home, "zeros.db"));
  onTestFinished(() => { closeZerosDb(); setZerosDbPathForTesting(null); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
});

const connected = (device: { controller: RemoteHostController; service: RemoteHostsService }) => {
  const [host] = device.service.hosts(caller).hosts;
  return host?.connected === true;
};

/** Pairs as people do: `zeros host invite` on the Mac, its line and code on the other computer. */
async function pair(m: ReturnType<typeof mac>, device: ReturnType<ReturnType<typeof laptop>["launch"]>, name = "Laptop", ...others: string[]) {
  const said: string[] = [];
  let code!: Promise<string>;
  const answer = async () => {
    await vi.waitFor(() => expect(device.steps.at(-1)?.progress.step).toMatch(/confirm-code|failed/), { timeout: 10_000 });
    const { pairingId, progress } = device.steps.at(-1)!;
    if (progress.step !== "confirm-code") throw new Error(JSON.stringify(progress));
    m.list(...others, device.created.at(-1)!);
    expect(device.service.answerPairing(caller, pairingId, true)).toEqual({ ok: true });
    return progress.code.code;
  };
  device.steps.length = 0;
  const done = await inviteMachine(["--app"], { err: line => said.push(line), prompt: () => code, out: line => {
    device.named.now = name;
    expect(device.service.startPairing(caller, { carrier: "relay", invitation: JSON.parse(line).invitation, label: "Mac", source: "copied-text" })).toMatchObject({ ok: true });
    code = answer();
  } });
  expect([done, said.at(-1)]).toEqual([0, "Device approved."]);
  await vi.waitFor(() => expect(device.steps.at(-1)?.progress.step).toBe("approved"), { timeout: 10_000 });
  return device.service.hosts(caller).hosts[0]!.hostId;
}

it("comes online by itself once a room is free, with one word about it, also to zeros host invite", { timeout: 60_000 }, async () => {
  const relay = await localRelay(), owner = person(relay), spent = person(relay), m = mac(relay, owner);
  for (let n = 0; n < 30; n += 1) await spent.remove(await spent.reserve());
  let turn = 0;
  const { answer } = m.state;
  // The first reservation meets an account that has used its hour, the next one this account's own.
  m.state.answer = (path, body) => path.endsWith("/reserve") && !turn++ ? Promise.resolve(spent.sign(path, body)) : answer(path, body);
  expect(await m.on()).toBe("ticket-limit");
  const said: string[] = [];
  expect(await inviteMachine(["--app"], { out: line => said.push(line), err: line => said.push(line), prompt: async () => "" })).toBe(1);
  expect(said).toEqual([MAC_REFUSALS["ticket-limit"]]);
  await vi.waitFor(() => expect(runningMacHosts()).toHaveLength(1), { timeout: 20_000 });
  expect([m.asked, m.outcomes]).toEqual([["machines", "reserve", "reserve", "ticket"], ["ticket-limit"]]);
});

it("lets the eleventh computer in once another was switched off", { timeout: 60_000 }, async () => {
  const relay = await localRelay(), owner = person(relay), first = mac(relay, owner), next = mac(relay, owner);
  for (let n = 1; n < 10; n += 1) await owner.reserve();
  expect(await first.on()).toBeNull();
  expect(await next.on()).toBe("room-limit");
  await first.off();
  await vi.waitFor(() => expect(runningMacHosts()).toHaveLength(1), { timeout: 20_000 });
  expect(next.asked.at(-1)).toBe("ticket");
  expect(next.outcomes).toEqual(["room-limit"]);
});

it("says so when the account can't have another computer, and goes on once one was released", { timeout: 60_000 }, async () => {
  const relay = await localRelay(), m = mac(relay, person(relay));
  m.state.full = true;
  expect(await m.on()).toBe("machine-limit");
  expect([m.asked, m.workers.size, runningMacHosts()]).toEqual([["machines"], 0, []]);
  m.state.full = false;
  expect(await m.on()).toBeNull();
  expect(m.asked).toEqual(["machines", "machines", "reserve", "ticket"]);
});

/** A Mac that is on and another computer that is connected and holds the pass that outlives the room. */
async function paired() {
  const relay = await localRelay(), owner = person(relay), m = mac(relay, owner), files = laptop(relay, owner.id, m.zeros.deviceRequest), device = files.launch();
  expect(await m.on()).toBeNull();
  const hostId = await pair(m, device);
  await vi.waitFor(async () => expect(await device.service.connect(caller, hostId)).toEqual({ ok: true }), { timeout: 10_000, interval: 500 });
  await vi.waitFor(() => expect(files.recovers()).toBe(true), { timeout: 5_000 });
  return { relay, m, files, device, hostId };
}

it("brings a paired device back by itself, without a code, after off and on at once", { timeout: 60_000 }, async () => {
  const { m, device } = await paired();
  await m.off();
  expect(m.workers.size).toBe(0);
  expect(await m.on()).toBeNull();
  await vi.waitFor(() => expect(connected(device)).toBe(true), { timeout: 30_000 });
  expect(m.asked).toEqual(["machines", "reserve", "ticket", "remove", "reserve", "ticket"]);
});

it.each(["by itself", "with Connect"])("brings a device that tried while there was no room back %s", { timeout: 90_000 }, async how => {
  const { m, files, device, hostId } = await paired();
  await m.off();
  await vi.waitFor(() => expect(m.room()).toMatchObject({ expired: true }), { timeout: 5_000 });
  // A try the Relay doesn't answer in time says so, and the next one says what is true.
  await vi.waitFor(async () => {
    expect(await device.service.connect(caller, hostId)).toMatchObject({ ok: false });
    expect(device.controller.status(hostId).reading).toMatchObject({ cause: "relay-room-expired" });
  }, { timeout: 20_000, interval: 500 });
  // Its tries end with the app.
  if (how === "with Connect") await device.quit();
  expect(await m.on()).toBeNull();
  if (how === "by itself") return vi.waitFor(() => expect(connected(device)).toBe(true), { timeout: 60_000 });
  const later = files.launch();
  await vi.waitFor(async () => expect(await later.service.connect(caller, hostId)).toEqual({ ok: true }), { timeout: 30_000, interval: 10_000 });
});

it("gives a device that was removed in Zeros nothing for its old pass after off and on", { timeout: 60_000 }, async () => {
  const { m, files, device, hostId } = await paired();
  m.list();
  await vi.waitFor(async () => expect(await device.service.read(caller, hostId, "workspace.list", undefined, {})).toMatchObject({ ok: false }), { timeout: 5_000 });
  await device.quit();
  await m.off();
  expect(await m.on()).toBeNull();
  expect(m.asked).toEqual(["machines", "reserve", "ticket", "remove", "reserve", "ticket"]);
  const again = files.launch();
  for (let n = 0; n < 3; n += 1) {
    expect(await again.service.connect(caller, hostId)).toMatchObject({ ok: false });
    await new Promise(resolve => setTimeout(resolve, 2_000));
  }
  expect(again.controller.status(hostId).reading).toMatchObject({ cause: "not-a-member" });
});

it("keeps the room while a paired device would need a new code without it, as one from an older app", { timeout: 60_000 }, async () => {
  const relay = await localRelay(), owner = person(relay), m = mac(relay, owner), device = laptop(relay, owner.id).launch();
  expect(await m.on()).toBeNull();
  const hostId = await pair(m, device);
  expect((await device.controller.connect(hostId, { announce: ["authority", "agent-sessions"] })).ok).toBe(true);
  await m.off();
  expect(await m.on()).toBeNull();
  await vi.waitFor(async () => expect((await device.controller.connect(hostId, { announce: ["authority", "agent-sessions"] })).ok).toBe(true), { timeout: 20_000, interval: 3_000 });
  expect(m.asked).toEqual(["machines", "reserve", "ticket"]);
});

it.each(["reached Relay", "never got there"])("costs no reservation when the removal's answer is lost and it %s", { timeout: 60_000 }, async kind => {
  const relay = await localRelay(), m = mac(relay, person(relay)), real = fetch;
  expect(await m.on()).toBeNull();
  const lost = vi.fn();
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    if (!String(input).endsWith("/issuer/remove")) return real(input, init);
    if (kind === "reached Relay") await real(input, init);
    lost();
    throw new Error("Connection lost");
  });
  await m.off();
  await vi.waitFor(() => expect(lost).toHaveBeenCalledOnce());
  m.asked.length = 0;
  expect(await m.on()).toBeNull();
  expect(m.asked).toEqual(kind === "reached Relay" ? ["reserve", "ticket"] : ["reserve"]);
});

it("is off at once while Zeros doesn't answer, and then goes on with the room it had", { timeout: 60_000 }, async () => {
  const relay = await localRelay(), m = mac(relay, person(relay));
  expect(await m.on()).toBeNull();
  const { answer } = m.state;
  m.state.answer = (path, body) => path.endsWith("/remove") ? new Promise(() => {}) : answer(path, body);
  const from = Date.now();
  await m.off();
  expect(Date.now() - from).toBeLessThan(2_000);
  expect([m.workers.size, runningMacHosts()]).toEqual([0, []]);
  await vi.waitFor(() => expect(m.asked).toContain("remove"));
  m.asked.length = 0;
  expect(await m.on()).toBeNull();
  expect(m.asked).toEqual([]);
});

it("keeps its room when the app quits or its person signs out", { timeout: 60_000 }, async () => {
  const relay = await localRelay(), m = mac(relay, person(relay));
  expect(await m.on()).toBeNull();
  await m.quit();
  expect(m.asked).toEqual(["machines", "reserve", "ticket"]);
  await m.start();
  await vi.waitFor(() => expect(runningMacHosts()).toHaveLength(1), { timeout: 20_000 });
  m.state.signedIn = false;
  await m.off();
  await m.quit();
  expect(m.room()).toMatchObject({ registered: true });
  expect(m.asked).toEqual(["machines", "reserve", "ticket"]);
});

it("gives its room back at the next start when the app ended right after it was switched off", { timeout: 60_000 }, async () => {
  const relay = await localRelay(), m = mac(relay, person(relay)), { answer } = m.state;
  expect(await m.on()).toBeNull();
  m.state.answer = (path, body) => path.endsWith("/remove") ? new Promise(() => {}) : answer(path, body);
  await m.off();
  await m.quit();
  expect(m.room()).toMatchObject({ registered: true });
  m.state.answer = answer;
  m.asked.length = 0;
  await m.start();
  // Readable once the engine is done with it.
  await vi.waitFor(() => expect(m.room()).toMatchObject({ registered: false, expired: true }), { timeout: 15_000 });
  expect(m.asked).toEqual(["remove"]);
});

it("comes online soon after a Relay that couldn't read the first signatures yet", { timeout: 60_000 }, async () => {
  const relay = await localRelay(), m = mac(relay, person(relay)), { answer } = m.state;
  let bad = 3;
  m.state.answer = async (path, body) => {
    const signed = await answer(path, body) as { request?: { body: string; proof: string } };
    return path.endsWith("/reserve") && bad-- > 0 ? { request: { ...signed.request!, proof: "A".repeat(86) } } : signed;
  };
  expect(await m.on()).toBe("other");
  await vi.waitFor(() => expect(runningMacHosts()).toHaveLength(1), { timeout: 20_000 });
  expect(m.asked).toEqual(["machines", "reserve", "reserve", "reserve", "reserve", "ticket"]);
});

it("ends for somebody else who signs in here, and is back with its room for its own person", { timeout: 60_000 }, async () => {
  const relay = await localRelay(), owner = person(relay), m = mac(relay, owner);
  expect(await m.on()).toBeNull();
  await m.signIn(person(relay), null);
  expect([m.workers.size, runningMacHosts()]).toEqual([0, []]);
  // Readable once the engine is done with it.
  await vi.waitFor(() => expect(m.room()).toMatchObject({ registered: true }), { timeout: 15_000 });
  await m.signIn(owner, "all");
  await vi.waitFor(() => expect(runningMacHosts()).toHaveLength(1), { timeout: 20_000 });
  expect(m.asked).toEqual(["machines", "reserve", "ticket"]);
});

const off = (m: ReturnType<typeof mac>) => vi.waitFor(() => expect([m.enabled(), m.state.saved, m.workers.size, runningMacHosts()]).toEqual([false, null, 0, []]), { timeout: 20_000 });

it.each([["while Zeros reaches it", true], ["while Zeros doesn't", false]])("goes off by itself when its owner removes it %s, and comes back as new only by a press", { timeout: 90_000 }, async (_, reached) => {
  const { m, device, hostId } = await paired();
  const [first] = m.zeros.kept;
  expect(first!.devices).toHaveLength(1);
  expect(first!.room).toMatchObject({ roomId: m.zeros.kept[0]!.room!.roomId });
  m.asked.length = 0;
  await m.zeros.remove(first, reached);
  await off(m);
  expect(m.asked).not.toContain("machines");
  expect(m.asked).not.toContain("ticket");
  await vi.waitFor(() => expect(connected(device)).toBe(false), { timeout: 10_000 });
  await m.quit();
  await m.start();
  await off(m);
  expect(m.zeros.kept).toHaveLength(1);

  expect(await m.on()).toBeNull();
  expect(m.zeros.kept.map(row => row.removed)).toEqual([true, false]);
  expect(m.zeros.kept[1]!.room).toEqual({ roomId: first!.room!.roomId, slot: m.zeros.kept[1]!.room!.slot });
  // The other computer's old key doesn't go back on Zeros' list by itself, so what it's told holds.
  for (let n = 0; n < 2; n += 1) expect(await device.service.connect(caller, hostId)).toEqual({ ok: false, reason: "access-revoked" });
  expect(m.zeros.kept[1]!.devices).toEqual([]);
  expect(await pair(m, device)).toBe(hostId);
  expect(device.service.hosts(caller).hosts).toHaveLength(1);
  await vi.waitFor(() => expect(m.zeros.kept[1]!.devices).toEqual([device.created.at(-1)]), { timeout: 5_000 });
  await vi.waitFor(() => expect(connected(device)).toBe(true), { timeout: 10_000 });
});

it("is added again by the first press when the app was killed before its old pairings ended, and by nothing else", { timeout: 60_000 }, async () => {
  const { m } = await paired();
  m.state.directory = false;
  await m.quit();
  m.zeros.kept[0]!.removed = true;
  // Main writes down "off", and the engine never hears of it.
  await m.start();
  m.state.deaf = true;
  await off(m);
  await m.quit();
  m.state.deaf = false;
  m.state.directory = true;
  await m.start();
  expect([m.enabled(), m.zeros.kept.length]).toEqual([false, 1]);
  expect(await m.on()).toBeNull();
  expect(m.zeros.kept).toHaveLength(2);
});

it.each([["doesn't know it any more", [403, "machine_proof_invalid"], true], ["finds its clock wrong", [409, "machine_clock_wrong"], false], ["refuses it for another reason", [403, "forbidden"], false],
  ["can't answer", [503, "unavailable"], false], ["is older", [404, ""], false]] as const)("goes off at a start only where Zeros took its access away, not when it %s", { timeout: 60_000 }, async (_, says, goes) => {
  const relay = await localRelay(), m = mac(relay, person(relay));
  expect(await m.on()).toBeNull();
  await m.quit();
  m.zeros.says = [...says];
  await m.start();
  if (goes) return off(m);
  await vi.waitFor(() => expect(runningMacHosts()).toHaveLength(1), { timeout: 20_000 });
  expect([m.enabled(), m.state.saved]).toEqual([true, "all"]);
});

it("asks for a room without its name where Zeros is older", { timeout: 60_000 }, async () => {
  const relay = await localRelay(), m = mac(relay, person(relay));
  m.zeros.says = [404, ""];
  expect(await m.on()).toBeNull();
  expect([m.asked, m.zeros.kept[0]!.room]).toEqual([["machines", "reserve", "ticket"], null]);
});

it("takes a new slot and names it when a removal signed before it came back reaches Relay late", { timeout: 60_000 }, async () => {
  const relay = await localRelay(), owner = person(relay), m = mac(relay, owner);
  expect(await m.on()).toBeNull();
  const row = m.zeros.kept[0]!, before = row.room!;
  await owner.remove(before);
  await vi.waitFor(() => expect(row.room!.slot).not.toBe(before.slot), { timeout: 20_000 });
  expect(row.room!.roomId).toBe(before.roomId);
  await vi.waitFor(() => expect(runningMacHosts()).toHaveLength(1), { timeout: 20_000 });
  await owner.remove(row.room!);
});

it("keeps each account's own remote access on one Mac, with only the signed-in one reachable", { timeout: 90_000 }, async () => {
  const relay = await localRelay(), owner = person(relay), other = person(relay), m = mac(relay, owner);
  expect(await m.on()).toBeNull();
  const [first] = runningMacHosts();
  await m.signIn(other, null);
  expect(await m.on()).toBeNull();
  const [second] = runningMacHosts();
  expect([runningMacHosts().length, second!.hostId === first!.hostId]).toEqual([1, false]);
  await m.signIn(owner, "all");
  await vi.waitFor(() => expect(runningMacHosts()).toMatchObject([{ hostId: first!.hostId }]), { timeout: 20_000 });
  await m.off();
  expect(m.enabled()).toBe(false);
});

it.each(["for the first time", "again"])("goes on trying when it loses Relay just as it comes online %s", { timeout: 60_000 }, async when => {
  const relay = await localRelay(), m = mac(relay, person(relay));
  if (when === "again") {
    expect(await m.on()).toBeNull();
    await relay.stop();
    await relay.start();
  }
  let lost = 0;
  m.state.publishing = async () => { if (!lost++) await relay.stop(); };
  const on = when === "again" ? null : m.on();
  await vi.waitFor(() => expect(lost).toBe(1), { timeout: 20_000 });
  await relay.start();
  await vi.waitFor(() => expect(lost).toBe(2), { timeout: 20_000 });
  expect(await on).toBeNull();
  expect([m.workers.size, runningMacHosts().length]).toEqual([1, 1]);
});

it("goes on trying while Zeros doesn't say whose Mac it is", { timeout: 60_000 }, async () => {
  const relay = await localRelay(), m = mac(relay, person(relay));
  m.state.directory = false;
  let tries = 0;
  m.state.publishing = async () => { m.state.directory = ++tries > 1; };
  expect(await m.on()).toBeNull();
  expect([tries, m.workers.size, runningMacHosts().length]).toEqual([2, 1, 1]);
});

it.each(["while connected", "before it is ready"])("brings this Mac and a paired device back by themselves when the connector's process is killed %s", { timeout: 60_000 }, async when => {
  const { m, device } = await paired();
  const kill = () => { for (const worker of m.workers) worker.kill("SIGKILL"); };
  kill();
  await vi.waitFor(() => expect(m.workers.size).toBe(0));
  await vi.waitFor(() => expect(connected(device)).toBe(false), { timeout: 10_000 });
  expect([refusedMacHost(), runningMacHosts()]).toEqual(["other", []]);
  if (when === "before it is ready") {
    await vi.waitFor(() => expect(m.workers.size).toBe(1), { timeout: 5_000, interval: 1 });
    kill();
  }
  await vi.waitFor(() => expect(connected(device)).toBe(true), { timeout: 40_000 });
  expect(runningMacHosts()).toHaveLength(1);
  expect([m.asked, m.outcomes]).toEqual([["machines", "reserve", "ticket"], [null]]);
});

/** A chat of this Mac's own, with what its agent says in it. */
function ownChat(repoRoot = folder("mrepo-"), path = folder("mspace-")) {
  const id = "ws_123abc-notes", chatId = "chat-notes", workspaceId = randomUUID();
  setChatWorkspaceResolver(at => getWorkspaceByPath(at)?.id ?? null);
  onTestFinished(() => setChatWorkspaceResolver(null));
  upsertRepoByRoot({ repoRoot });
  insertWorkspace({ id, canonicalId: workspaceId, repoRoot, repoSlug: "notes", path, organizationId: null, placement: "local", agentId: "opencode",
    branch: "work", baseBranch: "main", status: "in-progress", archivedAt: null, createdAt: 1, prNumber: null, prState: null, prUrl: null, stashRef: null, lastActiveAt: null });
  expect(projectForRoot(repoRoot)).toBeTruthy();
  upsertChat({ id: chatId, folder: path, agentId: "opencode", model: null, agentName: "OpenCode", title: "Notes", effort: "medium", fast: false, permissionMode: "default",
    lastModeId: null, prePlanModeId: null, additionalDirectories: [], createdAt: 1, updatedAt: 2, sessionId: null, pinned: false, archived: false, sourceChatId: null, kind: null });
  return { workspaceId, say: (msgId: string, text: string) => upsertChatMessagesBulk(chatId, [{ msgId, kind: "text", createdAt: 1,
    payload: JSON.stringify({ id: msgId, kind: "text", role: "agent", createdAt: 1, text }) }]) };
}
const texts = (messages: AgentMessage[] | null) => messages?.map(message => (message as { text?: string }).text) ?? null;

it.each(["restart", "access off and on", "access off across restart"])("reports a Mac restart through the relay only for a reply still under remote access: %s", { timeout: 90_000 }, async how => {
  const { workspaceId, say } = ownChat();
  let complete!: () => void;
  const { m, device: { service, window }, hostId } = await paired();
  const target = { hostId, workspaceId }, destination = { kind: "workspace", ...target } as const;
  const listed = await service.read(caller, hostId, "chats.list", destination, {});
  const chatId = (listed.result as { chats: { chatId: string }[] }).chats[0]!.chatId;
  const latest = async () => (await window.panelHost(remoteWorkspaceKey(target)).latest(chatId)).messages;
  Object.assign(m.state.ports, {
    agentConnection: () => ({ connected: true }),
    startTurn: async ({ turnId: id }: { turnId: string }, claim: { dispatch(): boolean; settled(state: "completed"): void }) => {
      if (!claim.dispatch()) return { kind: "failed" };
      complete = () => claim.settled("completed");
      upsertChatMessagesBulk("chat-notes", [{ msgId: id, kind: "text", createdAt: 1,
        payload: JSON.stringify({ id, kind: "text", role: "user", text: "Go", createdAt: 1 }) }]);
      return { kind: "accepted", turnId: id, executionId: "session" };
    },
  });
  expect(await service.operate(caller, hostId, "AGENT_PROMPT", destination, { chatId, prompt: "Go" })).toMatchObject({ ok: true });
  await vi.waitFor(async () => expect(texts(await latest())).toEqual(["Go"]), { timeout: 10_000 });
  if (how === "restart") await m.quit();
  else await m.off();
  await vi.waitFor(() => expect(window.host(hostId)?.connected).toBe(false), { timeout: 20_000 });
  if (how !== "restart") {
    say("a1", "Finished");
    try { complete(); } catch { /* Local tolerates a host that has already closed its ledger. */ }
    if (how === "access off across restart") {
      await m.quit();
      await m.start();
    }
    expect(await m.on()).toBeNull();
    await vi.waitFor(async () => expect(texts(await latest())).toEqual(["Go", "Finished"]), { timeout: 60_000, interval: 500 });
    expect((await latest())[0]).not.toHaveProperty("turnSummary.remoteInterruption");
    return;
  }
  await m.start();
  await vi.waitFor(async () => expect(await latest()).toMatchObject([
    { text: "Go", turnSummary: { remoteInterruption: "restart" } },
  ]), { timeout: 60_000, interval: 500 });
});

it("takes a file from the other computer over the relay, also when access was off halfway, and shows it in the chat there", { timeout: 90_000 }, async () => {
  const repoRoot = folder("mrepo-"), workspaces = folder("mspaces-"), path = join(workspaces, "ws_123abc-notes");
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: repoRoot, stdio: "ignore" });
  git("init", "-b", "main");
  git("commit", "--allow-empty", "-m", "base");
  git("worktree", "add", "-b", "work", path);
  vi.stubEnv("ZEROS_WORKSPACES_DIR", workspaces);
  const { workspaceId } = ownChat(repoRoot, path);
  const { m, device: { service, window }, hostId } = await paired();
  const target = { hostId, workspaceId }, destination = { kind: "workspace", ...target } as const;
  const listed = await service.read(caller, hostId, "chats.list", destination, {}), { chatId } = (listed.result as { chats: { chatId: string }[] }).chats[0]!;
  const starts: { text: string; presentation?: { displayText: string; files?: readonly MessageFile[] } }[] = [];
  Object.assign(m.state.ports, {
    agentConnection: () => ({ connected: true }),
    startTurn: async (input: (typeof starts)[number] & { turnId: string }, claim: { dispatch(): boolean }) => {
      if (!claim.dispatch()) return { kind: "failed" };
      starts.push(input);
      const row = withFiles({ id: input.turnId, kind: "text" as const, role: "user" as const, text: input.presentation!.displayText, createdAt: 1 }, input.presentation!.files);
      upsertChatMessagesBulk("chat-notes", [{ msgId: input.turnId, kind: "text", createdAt: 1, payload: JSON.stringify(row) }]);
      return { kind: "accepted", turnId: input.turnId, executionId: "session" };
    },
  });
  const bytes = randomBytes(700_000), half = 400_000;
  const file: MessageFile = { attachmentId: randomUUID(), name: "plan.png", mimeType: "image/png", size: bytes.length }, lies = join(path, ".context/attachments", file.attachmentId, "plan.png");
  const send = (from: number, to: number) => service.operate(caller, hostId, "chats.attach", destination, { ...file, digest: createHash("sha256").update(bytes).digest("hex"),
    offset: from, encoding: "base64", base64: bytes.subarray(from, to).toString("base64") });
  expect(await send(0, half)).toMatchObject({ ok: true, result: { state: "receiving", received: half } });
  await m.off();
  await vi.waitFor(() => expect(window.host(hostId)?.connected).toBe(false), { timeout: 20_000 });
  expect((await send(half, bytes.length)).ok).toBe(false);
  expect(await m.on()).toBeNull();
  // What had arrived is gone with the access, so the other computer begins again.
  await vi.waitFor(async () => expect(await send(half, bytes.length)).toMatchObject({ ok: true, result: { state: "restart" } }), { timeout: 60_000, interval: 500 });
  expect(await send(0, half)).toMatchObject({ ok: true, result: { state: "receiving" } });
  expect(existsSync(lies)).toBe(false);
  expect(await send(half, bytes.length)).toMatchObject({ ok: true, result: { state: "attached" } });
  expect(readFileSync(lies).equals(bytes)).toBe(true);

  expect(await service.operate(caller, hostId, "AGENT_PROMPT", destination, { chatId, prompt: "What is this?", attachments: [file.attachmentId] })).toMatchObject({ ok: true });
  await vi.waitFor(() => expect(starts).toMatchObject([{ presentation: { displayText: "What is this?", files: [file] } }]), { timeout: 10_000 });
  expect(starts[0]!.text).toContain(`.context/attachments/${file.attachmentId}/plan.png`);
  const latest = async () => (await window.panelHost(remoteWorkspaceKey(target)).latest(chatId)).messages as AgentTextMessage[];
  await vi.waitFor(async () => expect(await latest()).toMatchObject([{ text: "What is this?", attachments: [{ name: "plan.png", attachmentId: file.attachmentId, size: bytes.length }] }]), { timeout: 10_000 });
  const back = await service.read(caller, hostId, "chats.attachment", destination, { attachmentId: file.attachmentId, offset: half, maxBytes: 1000 });
  expect((back.result as { base64: string }).base64).toBe(bytes.subarray(half, half + 1000).toString("base64"));
});

it.each(["the network", "remote access"])("keeps this Mac's open chat on the other computer while %s is off, and then has what was written meanwhile", { timeout: 90_000 }, async what => {
  const notes = ownChat();
  notes.say("a1", "Look");
  const { relay, m, device: { service, window }, hostId } = await paired();
  // The type graph of these includes browser components.
  const { bridgeMessageWindowSnapshot } = await vi.importActual<{ bridgeMessageWindowSnapshot(client: object, chat: string, limit: number): Promise<{ messages: never[] }> }>(
    "../../../src/renderer/platform/bridge/workspace-bridge");
  const { WorkspaceRuntimeClient } = await vi.importActual<{ WorkspaceRuntimeClient: new (cloud: object) => { dispose(): void } }>(
    "../../../src/renderer/platform/bridge/workspace-runtime-client");
  setRemoteRouter(window);
  const client = new WorkspaceRuntimeClient({ open: async () => { throw new Error("cloud"); }, workspaces: () => [] });
  onTestFinished(() => { setRemoteRouter(null); client.dispose(); });
  const listed = await service.read(caller, hostId, "chats.list", { kind: "workspace", hostId, workspaceId: notes.workspaceId } as never, {});
  const chat = remoteScopedId({ hostId, workspaceId: notes.workspaceId }, (listed as { result: { chats: { chatId: string }[] } }).result.chats[0]!.chatId);
  const read = async () => texts((await bridgeMessageWindowSnapshot(client, chat, 200)).messages.map(row => decodeStoredAgentMessage(row, "local")));
  await vi.waitFor(async () => expect(await read()).toEqual(["Look"]), { timeout: 10_000, interval: 500 });

  if (what === "the network") await relay.stop();
  else await m.off();
  await vi.waitFor(() => expect(window.host(hostId)?.connected).toBe(false), { timeout: 20_000 });
  notes.say("a1", "Looking");
  notes.say("a2", "Done");
  expect(texts(await window.savedMessages(chat))).toEqual(["Look"]);

  if (what === "the network") await relay.start();
  else expect(await m.on()).toBeNull();
  await vi.waitFor(async () => expect(await read()).toEqual(["Looking", "Done"]), { timeout: 60_000, interval: 500 });
});

it("takes a request away on the other computer, whether it was answered there or on this Mac", { timeout: 60_000 }, async () => {
  const notes = ownChat();
  notes.say("a1", "Look");
  const { m, device: { service, window, alerts }, hostId } = await paired();
  const request = (id: string, command: string) => ({ id, turnId: "t1", type: "permission", chatId: "chat-notes", executionId: "e1", agentId: "opencode",
    expiresAt: Date.now() + 600_000, permission: { sessionId: "e1", toolCall: { toolCallId: id, title: "Run command", kind: "execute", rawInput: { command } },
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }] } });
  let cards = [request("c1", "pnpm test")];
  Object.assign(m.state.ports, { activeChatIds: () => ["chat-notes"], pendingCards: () => cards,
    liveChat: () => ({ executionId: "e1", activeTurn: { turnId: "t1", startedAt: 5, cancelled: false } }),
    answerPermission: () => { cards = []; return true; } });
  const shown = () => Object.values(window.content(hostId)?.prompts ?? {}) as { title: string; requestId: string; resolverEpoch: number; turnId: string; workspaceId: string; kind: string }[];
  await vi.waitFor(() => expect(shown()).toHaveLength(1), { timeout: 10_000, interval: 200 });
  const [{ requestId, resolverEpoch, turnId, workspaceId, kind }] = shown() as [ReturnType<typeof shown>[number]];
  expect(await service.answer(caller, hostId, { destination: { hostId, workspaceId }, requestId, resolverEpoch, turnId, kind } as never, { decision: "allow" })).toMatchObject({ ok: true });
  await vi.waitFor(() => expect(shown()).toEqual([]), { timeout: 1_000 });

  // Its chat is open, so what is written in it is heard of.
  const { result } = await service.read(caller, hostId, "chats.list", { kind: "workspace", hostId, workspaceId } as never, {}) as { result: { chats: { chatId: string }[] } };
  expect(await service.read(caller, hostId, "chats.history", { kind: "workspace", hostId, workspaceId } as never, { chatId: result.chats[0]!.chatId, limit: 50 })).toMatchObject({ ok: true });
  cards = [request("c2", "pnpm build")];
  await vi.waitFor(() => expect(shown().map(prompt => prompt.title)).toEqual([expect.stringContaining("pnpm build")]), { timeout: 10_000, interval: 200 });
  // Its agent writes on while it still waits.
  notes.say("a2", "Building");
  await new Promise(resolve => setTimeout(resolve, 2_000));
  expect(shown()).toHaveLength(1);
  cards = [];
  notes.say("a2", "Built");
  await vi.waitFor(() => expect([shown(), alerts.size]).toEqual([[], 0]), { timeout: 5_000 });

  // This one is known from a new connection, and nothing is written after it is refused on the Mac.
  cards = [request("c3", "pnpm publish")];
  await vi.waitFor(() => expect(shown()).toHaveLength(1), { timeout: 10_000, interval: 200 });
  expect(await service.resync(caller, hostId)).toMatchObject({ ok: true });
  expect([shown().length, alerts.size]).toEqual([1, 1]);
  cards = [];
  await vi.waitFor(() => expect([shown(), alerts.size]).toEqual([[], 0]), { timeout: 15_000, interval: 200 });
});

/** A second computer of the same person next to the first. */
async function twoPaired() {
  const first = await paired(), { relay, m, device, hostId } = first;
  await vi.waitFor(async () => expect(await rows(m)).toEqual([["Laptop", true]]), { timeout: 5_000 });
  const files = laptop(relay, m.owner.id, m.zeros.deviceRequest), second = files.launch();
  const keys = [device.created.at(-1)!];
  await new Promise(resolve => setTimeout(resolve, 1_500));
  const { devices } = m.told;
  await pair(m, second, "Tower", ...keys);
  keys.push(second.created.at(-1)!);
  await vi.waitFor(async () => expect(await second.service.connect(caller, hostId)).toEqual({ ok: true }), { timeout: 10_000, interval: 500 });
  await vi.waitFor(() => expect(files.recovers()).toBe(true), { timeout: 5_000 });
  await vi.waitFor(() => expect(m.zeros.kept[0]!.devices).toEqual(keys), { timeout: 5_000 });
  // The page is told that one was added.
  await vi.waitFor(() => expect(m.told.devices).toBeGreaterThan(devices), { timeout: 5_000 });
  return { ...first, second, keys };
}
const rows = async (m: ReturnType<typeof mac>) => (await m.devices()).map(({ name, connected }) => [name, connected]);

it("lists who may open this Mac, and cuts the one removed there off at once and for good", { timeout: 90_000 }, async () => {
  const from = Date.now(), { m, device, second, hostId, keys } = await twoPaired(), [first] = await m.devices();
  expect(await rows(m)).toEqual([["Laptop", true], ["Tower", true]]);
  expect(first!.addedAt).toBeGreaterThanOrEqual(from);
  expect(JSON.stringify(await m.devices())).not.toContain(keys[0]!);
  expect((await m.devices(first!.key)).map(row => row.name)).toEqual(["Tower"]);
  await vi.waitFor(() => expect(connected(device)).toBe(false), { timeout: 1_000 });
  await vi.waitFor(() => expect(m.zeros.kept[0]!.devices).toEqual([keys[1]]), { timeout: 1_000 });
  // Its first try can begin in the moment in which the Relay drops its lines. That one just fails.
  await expect.poll(() => device.service.connect(caller, hostId), { timeout: 5_000 }).toEqual({ ok: false, reason: "access-revoked" });
  expect(await device.service.connect(caller, hostId)).toEqual({ ok: false, reason: "access-revoked" });
  expect(connected(second)).toBe(true);
  // A second press on a row that is already gone changes nothing.
  expect((await m.devices(first!.key)).map(row => row.name)).toEqual(["Tower"]);

  expect(await pair(m, device, "Laptop", keys[1]!)).toBe(hostId);
  await vi.waitFor(() => expect(connected(device)).toBe(true), { timeout: 10_000 });
  expect(connected(second)).toBe(true);
});

it("says that access ended also while the Relay still takes the removed device's pass", { timeout: 60_000 }, async () => {
  const { m, device, hostId } = await paired(), [row] = await m.devices();
  let tell!: () => void;
  const told = new Promise<void>(resolve => { tell = resolve; });
  const routes = RelayRoutes.prototype as unknown as { drain(): Promise<void> }, { drain } = routes;
  vi.spyOn(routes, "drain").mockImplementation(async function (this: typeof routes) { await told; return drain.call(this); });
  onTestFinished(() => { tell(); vi.restoreAllMocks(); });
  expect(await m.devices(row!.key)).toEqual([]);
  await vi.waitFor(() => expect(connected(device)).toBe(false), { timeout: 1_000 });
  await vi.waitFor(() => expect(m.zeros.kept[0]!.devices).toEqual([]), { timeout: 1_000 });
  expect(await device.service.connect(caller, hostId)).toEqual({ ok: false, reason: "access-revoked" });
  tell();
  expect(await device.service.connect(caller, hostId)).toEqual({ ok: false, reason: "access-revoked" });
});

it("says each time that access ended, also when Zeros hasn't named the removed device yet", { timeout: 60_000 }, async () => {
  const { m, device, hostId } = await paired(), [row] = await m.devices();
  vi.spyOn(ListedPairings.prototype, "has").mockReturnValue(false);
  onTestFinished(() => { vi.restoreAllMocks(); });
  expect(await m.devices(row!.key)).toEqual([]);
  await vi.waitFor(() => expect(connected(device)).toBe(false), { timeout: 1_000 });
  await vi.waitFor(() => expect(m.zeros.kept[0]!.devices).toEqual([]), { timeout: 1_000 });
  for (let n = 0; n < 2; n += 1) expect(await device.service.connect(caller, hostId)).toEqual({ ok: false, reason: "access-revoked" });
  expect(device.service.hosts(caller).hosts[0]).toMatchObject({ connected: false });
});

it.each(["remote access is off", "Zeros doesn't answer"])("keeps a device out that was removed while %s, and lets the other one back in", { timeout: 90_000 }, async kind => {
  const { m, device, second, hostId, keys } = await twoPaired(), off = kind === "remote access is off";
  if (off) {
    await m.off();
    expect(await rows(m)).toEqual([["Laptop", false], ["Tower", false]]);
  } else m.state.offline = true;
  const [lost] = await m.devices();
  expect((await m.devices(lost!.key)).map(row => row.name)).toEqual(["Tower"]);
  if (off) expect(await m.on()).toBeNull();
  else expect(m.zeros.kept[0]!.devices).toEqual(keys);
  const only = async () => {
    await vi.waitFor(() => expect(connected(device)).toBe(false), { timeout: 1_000 });
    await vi.waitFor(() => expect(connected(second)).toBe(true), { timeout: 40_000 });
    expect(await device.service.connect(caller, hostId)).toMatchObject({ ok: false });
    expect(await rows(m)).toEqual([["Tower", true]]);
  };
  await only();
  await m.quit();
  await m.start();
  await only();
});

it("shows nobody else who signs in here the first person's devices", { timeout: 60_000 }, async () => {
  const { relay, m } = await paired(), [row] = await m.devices();
  await m.signIn(person(relay), null);
  expect([await m.devices(), await m.devices(row!.key)]).toEqual([[], []]);
  await m.signIn(m.owner, null);
  expect(await rows(m)).toEqual([["Laptop", false]]);
});

it("shows no device that Zeros no longer lists, also while remote access is off", { timeout: 60_000 }, async () => {
  const { m, device, hostId } = await paired();
  await vi.waitFor(async () => expect(await rows(m)).toEqual([["Laptop", true]]), { timeout: 5_000 });
  m.list();
  await vi.waitFor(async () => expect(await rows(m)).toEqual([]), { timeout: 5_000 });
  expect(await device.service.read(caller, hostId, "workspace.list", undefined, {})).toEqual({ ok: false, reason: "not-a-member" });
  await m.off();
  expect(await rows(m)).toEqual([]);
});
