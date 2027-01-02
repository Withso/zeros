// This Mac leaves its person's account, through main's own command: against an engine and a Zeros that stop at any point.
import { EventEmitter } from "node:events";
import { chmodSync, cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const native = vi.hoisted(() => ({ window: null as null | { webContents: unknown; isDestroyed(): boolean }, user: null as null | { accountId: string; sessionId: string },
  changed: [] as Array<() => void>, data: "", atLogin: true, attached: () => {}, receive: (_: unknown) => {}, heard: [] as string[],
  engine: (_: Record<string, unknown>): object | undefined => undefined, zeros: async (_method: string, _path: string): Promise<Response> => new Response(null, { status: 503 }) }));
vi.mock("node:timers/promises", () => ({ setTimeout: (ms: number, value: unknown) => new Promise(resolve => setTimeout(() => resolve(value), ms / 100)) }));
vi.mock("../../events", () => ({ getMainWindow: () => native.window, IPC_EVENT_CHANNEL: "zeros:event", emitEvent: (name: string) => { native.heard.push(name); } }));
vi.mock("../auth-session", () => ({ getSessionUserForMain: () => native.user, onMainAuthSessionChanged: (l: () => void) => native.changed.push(l), onMainAuthSessionRetired: () => {}, onMainAccountsLeft: () => {},
  getValidAccessTokenForMain: async () => native.user && "synthetic-access", onBeforeMainSignOut: () => {}, onMainSignOutFailed: () => {} }));
vi.mock("electron", () => ({ app: { getPath: () => native.data, getLoginItemSettings: () => ({ openAtLogin: native.atLogin }), setLoginItemSettings: ({ openAtLogin }: { openAtLogin: boolean }) => { native.atLogin = openAtLogin; }, isPackaged: false, on: () => {} },
  powerMonitor: { on: () => {}, getSystemIdleState: () => "active" }, dialog: { showMessageBox: async () => ({ response: 0 }) }, BrowserWindow: class {}, ipcMain: { handle() {}, on() {} } }));
vi.mock("../../../../shared/installed-dev-profile", async original => ({ ...await original<object>(), installedDevProfile: () => true }));
vi.mock("../../../workos-desktop-account", async original => ({ ...await original<object>(), controlPlaneBaseUrl: () => "https://zeros.example.test" }));
vi.mock("../../../control-plane-fetch", () => ({ controlPlaneFetch: (url: string, init: RequestInit) => native.zeros(init.method!, url.replace("https://zeros.example.test/v1/remote-hosts/machines/", "")) }));
vi.mock("../app", () => ({ getAppSetting: () => null, setAppSetting: () => {} }));
vi.mock("../../../sidecar", () => ({ attachHandovers: () => ({ write: () => false, any: () => {} }), attachMacControl: (receive: (m: unknown) => void, attached: () => void) => {
  native.attached = attached;
  native.receive = receive;
  return (message: Record<string, unknown>) => {
    const answer = native.engine(message);
    if (answer) queueMicrotask(() => receive({ id: message.id, ...answer }));
    return true;
  };
} }));
import { remoteHostsFeature, remoteHostsForTests, remoteHostsMacAccess, remoteHostsMacLeave, remoteHostsReachable } from "../remote-hosts";
import { RemoteHostsEntitlements } from "../../../remote-hosts/entitlement";
import type { RemoteHostController } from "../../../remote-hosts/controller";
import { fakeOverdue, fakeReconnects } from "../../../remote-hosts/__tests__/fake-host";

const ACCOUNT = "11111111-1111-4111-8111-111111111111", OTHER = "22222222-2222-4222-8222-222222222222", HOST = "44444444-4444-4444-8444-444444444444";
const ORIGIN = "https://zeros-relay-staging.example.workers.dev", soon = globalThis.setTimeout;
const AIR = { id: "55555555-5555-4555-8555-555555555555", name: "Air", key: Buffer.alloc(32, 7).toString("base64url"), addedAt: 1, connected: false };

/** What the Mac's own database holds, and how its engine behaves. */
let engine: { machineId: string | null; devices: typeof AIR[]; serving: boolean; knowsAll: boolean; silent: "never" | "always" | "once it is off"; said: unknown[] };
/** The account's computers at Zeros, by number. */
let zeros: { listed: string[]; rooms: string[]; up: boolean; older: boolean; slow: number; asked: string[] };
const machines = () => zeros.listed;

function engineAnswers(message: Record<string, unknown>) {
  if (message.type !== "host.macAccess" && message.type !== "host.macDevices") return undefined;
  engine.said.push(message.type === "host.macAccess" ? message.config ? "on" : "off" : message.remove ?? "list");
  if (engine.silent === "always" || engine.silent === "once it is off" && !engine.serving) return undefined;
  if (message.type === "host.macAccess") {
    const config = message.config as { pressed?: true } | null;
    engine.serving = !!config;
    if (config?.pressed && !(engine.machineId && zeros.listed.includes(engine.machineId))) {
      if (engine.machineId) engine.devices = [];
      // Zeros gives a Mac that is still in the account the number it has.
      engine.machineId = zeros.listed[0] ?? randomUUID();
      if (!zeros.listed.length) zeros.listed.push(engine.machineId);
    }
    return { type: "engine.macAccess", ok: true, projects: [], hostId: HOST };
  }
  if (message.remove === "all") {
    if (!engine.knowsAll) return undefined;
    if (engine.serving) return { type: "engine.macDevices", devices: null };
    Object.assign(engine, { machineId: null, devices: [] });
  } else if (message.remove) engine.devices = engine.devices.filter(({ id }) => id !== message.remove);
  return { type: "engine.macDevices", devices: { machineId: engine.machineId, devices: engine.devices } };
}

async function zerosAnswers(method: string, path: string): Promise<Response> {
  const [id, action] = path.split("/") as [string, string | undefined];
  zeros.asked.push(`${method} ${id}`);
  if (!zeros.up) throw new Error("offline");
  if (action && zeros.older) return Response.json({}, { status: 404 });
  const { slow } = zeros;
  if (slow) {
    // It arrives there, and its answer comes too late.
    soon(() => { zeros.listed = zeros.listed.filter(other => other !== id); }, slow);
    throw new Error("timeout");
  }
  const known = zeros.listed.includes(id);
  zeros.listed = zeros.listed.filter(other => other !== id);
  if (!action) return new Response(null, { status: known ? 204 : 404 });
  return Response.json({ removal: zeros.rooms.includes(id) ? { body: "{}", proof: "A".repeat(86) } : null });
}

let window: EventEmitter & { id: number; mainFrame: object; isDestroyed(): boolean; send(): void };
const from = () => ({ sender: window, senderFrame: window.mainFrame }) as never;
const accessFile = () => join(native.data, "personal-remote-access.json"), noteFile = (account = ACCOUNT) => join(native.data, `leaving-computers-${account}.json`);
const noted = () => existsSync(noteFile()) ? JSON.parse(readFileSync(noteFile(), "utf8")) as string[] : [];
const ask = (action: string) => remoteHostsMacAccess({ action } as never, from()) as Promise<{ enabled: boolean }>;
const leave = () => remoteHostsMacLeave({} as never, from()) as Promise<string>;
const settle = (ms = 120) => new Promise(resolve => soon(resolve, ms));
/** `account` opens the app, whoever had it open before. */
async function start(accountId = ACCOUNT) {
  native.user = null;
  for (const changed of native.changed) changed();
  await settle(20);
  native.user = { accountId, sessionId: randomUUID() };
  for (const changed of native.changed) changed();
  await remoteHostsFeature({ enabled: true } as never, from());
  await settle();
}
/** The app ends now, and with it all it knew. What is on the disk, in the engine's database and at Zeros stays. */
function ends() {
  const disk = mkdtempSync(join(tmpdir(), "zleft-")), kept = structuredClone({ machineId: engine.machineId, devices: engine.devices }), listed = [...zeros.listed];
  cpSync(native.data, disk, { recursive: true });
  return async () => {
    native.user = null;
    for (const changed of native.changed) changed();
    await settle();
    rmSync(native.data, { recursive: true, force: true });
    native.data = disk;
    Object.assign(engine, kept, { serving: false, silent: "never", said: [] });
    Object.assign(zeros, { listed, up: true });
    await start();
  };
}

beforeEach(async () => {
  // Nobody here waits for an engine that says nothing.
  vi.stubGlobal("setTimeout", (run: () => void, ms = 0, ...rest: []) => soon(run, ms >= 5_000 ? ms / 100 : ms, ...rest));
  vi.stubGlobal("__ZEROS_INTERNAL_RELAY_TARGET__", { account: { origin: ORIGIN } });
  vi.stubGlobal("fetch", async (url: string) => {
    expect(url).toBe(ORIGIN + "/issuer/remove");
    zeros.rooms = [];
    return new Response(null, { status: 204 });
  });
  window = Object.assign(new EventEmitter(), { id: Math.floor(Math.random() * 1e6), mainFrame: {}, isDestroyed: () => false, send: () => {} });
  native.window = Object.assign(new EventEmitter(), { webContents: window, isDestroyed: () => false });
  native.data = mkdtempSync(join(tmpdir(), "zleave-")); chmodSync(native.data, 0o700);
  Object.assign(native, { atLogin: true, engine: engineAnswers, zeros: zerosAnswers, heard: [] });
  const machineId = randomUUID();
  engine = { machineId, devices: [AIR], serving: false, knowsAll: true, silent: "never", said: [] };
  zeros = { listed: [machineId], rooms: [machineId], up: true, older: false, slow: 0, asked: [] };
  writeFileSync(accessFile(), JSON.stringify({ account: ACCOUNT, base: "https://zeros.example.test", origin: ORIGIN, selection: "all" }), { mode: 0o600 });
  remoteHostsForTests.setAuthorizationRetryDelays([]);
  remoteHostsForTests.setEntitlements(new RemoteHostsEntitlements({ lookup: async () => ({ accountId: native.user!.accountId, remoteMachines: true }), api: () => "https://zeros.example.test" }),
    () => ({ paired: () => [], repositoryLabels: () => ({}), status: () => ({}), shutdown: () => {}, reconnect: () => {}, noAccess: fakeReconnects(), addedAgain: fakeReconnects(), takenOff: fakeReconnects(), reconnects: fakeReconnects(), overdue: fakeOverdue(), openHistoryCache: () => null }) as unknown as RemoteHostController);
  await start();
  expect(engine.serving).toBe(true);
});
afterEach(async () => {
  native.user = null;
  for (const changed of native.changed) changed();
  await settle();
  rmSync(native.data, { recursive: true, force: true });
  vi.unstubAllGlobals();
});
const off = async () => {
  expect([engine.serving, engine.devices, existsSync(accessFile()), native.atLogin]).toEqual([false, [], false, false]);
  expect(await ask("read")).toMatchObject({ enabled: false });
};

it("is off here, and gone from the account with its room", async () => {
  native.heard = [];
  expect(await leave()).toBe("gone");
  await off();
  expect(native.heard).toEqual(expect.arrayContaining(["mac-access-changed", "mac-devices-changed"]));
  expect(machines()).toEqual([]);
  await vi.waitFor(() => expect(zeros.rooms).toEqual([]));
  expect(noted()).toEqual([]);
  // Added again, it is a new one that nobody else may open yet.
  expect(await ask("enable")).toMatchObject({ enabled: true });
  expect([machines(), engine.devices]).toEqual([[engine.machineId], []]);
});

it.each(["the next start", "the connection", "the same press again"])("is off at once without Zeros, and gone with %s", async when => {
  zeros.up = false;
  expect(await leave()).toBe("follows");
  await off();
  expect([machines(), noted()]).toEqual([zeros.listed, zeros.listed]);
  zeros.up = true;
  if (when === "the next start") await start();
  else if (when === "the connection") remoteHostsReachable();
  else expect(await leave()).toBe("gone");
  await vi.waitFor(() => expect([machines(), noted()]).toEqual([[], []]));
  await off();
});

it("keeps what is added again while Zeros was slow", async () => {
  zeros.slow = 150;
  expect(await leave()).toBe("follows");
  zeros.slow = 0;
  expect(await ask("enable")).toMatchObject({ enabled: true });
  const added = machines();
  expect(added).toHaveLength(1);
  await settle(300);
  expect([machines(), noted(), engine.machineId]).toEqual([added, [], added[0]]);
});

it("stays off without an answer from Zeros, and keeps the note", async () => {
  zeros.up = false;
  expect(await leave()).toBe("follows");
  await expect(ask("enable")).rejects.toThrow();
  await off();
  expect(noted()).toEqual(machines());
  zeros.up = true;
  expect(await ask("enable")).toMatchObject({ enabled: true });
  expect(noted()).toEqual([]);
});

it.each(["it was written down", "it is off", "every device has ended", "Zeros has done it"])("is off and gone after the next start when the app ended once %s", async point => {
  let again: undefined | (() => Promise<void>);
  if (point === "it was written down") {
    writeFileSync(noteFile(), JSON.stringify(machines()), { mode: 0o600 });
    again = ends();
    rmSync(noteFile());
  }
  native.engine = message => {
    const answer = engineAnswers(message);
    if (point === "it is off" && message.type === "host.macAccess" && !message.config || point === "every device has ended" && message.remove === "all") again ??= ends();
    return answer;
  };
  native.zeros = async (method, path) => {
    const answer = await zerosAnswers(method, path);
    if (point === "Zeros has done it") again ??= ends();
    return answer;
  };
  await leave();
  expect(again).toBeDefined();
  await again!();
  await vi.waitFor(() => expect([machines(), noted()]).toEqual([[], []]));
  await off();
});

it("waits for a start that is just adding this Mac", async () => {
  await ask("disable");
  zeros.listed = [];
  Object.assign(engine, { machineId: null, devices: [] });
  let added!: () => void;
  native.engine = message => {
    if (!message.config) return engineAnswers(message);
    added = () => { native.receive({ id: message.id, ...engineAnswers(message) }); };
    return undefined;
  };
  const on = ask("enable");
  await vi.waitFor(() => expect(added).toBeDefined());
  const left = leave();
  await settle(50);
  added();
  expect(await on).toMatchObject({ enabled: true });
  expect(await left).toBe("gone");
  expect([machines(), zeros.asked]).toEqual([[], [expect.stringMatching(/^POST /)]]);
  await off();
});

it("ends the devices one by one where the engine is still the one from before an update", async () => {
  engine.knowsAll = false;
  engine.devices = [AIR, { ...AIR, id: "66666666-6666-4666-8666-666666666666" }];
  const { machineId } = engine;
  expect(await leave()).toBe("gone");
  await off();
  expect(machines()).not.toContain(machineId);
  expect(engine.said.slice(-5)).toEqual(["off", "all", "list", AIR.id, "66666666-6666-4666-8666-666666666666"]);
});

it("says so, and changes nothing, when the engine doesn't even name this Mac's number", async () => {
  engine.silent = "always";
  const before = structuredClone([engine.devices, machines()]);
  await expect(leave()).rejects.toThrow();
  engine.silent = "never";
  native.attached();
  await settle();
  expect([engine.devices, machines()]).toEqual(before);
  expect([engine.serving, existsSync(accessFile()), native.atLogin, noted(), zeros.asked]).toEqual([true, true, true, [], []]);
  expect(await ask("read")).toMatchObject({ enabled: true });
});

it.each(["it didn't hear that it is off", "it is off"] as const)("stays off when the engine says nothing any more, and goes on when it does: %s", async when => {
  const listed = [...machines()];
  if (when === "it is off") engine.silent = "once it is off";
  else native.engine = message => {
    if (message.type === "host.macAccess" && !message.config) engine.silent = "always";
    return engineAnswers(message);
  };
  expect(await leave()).toBe("closing");
  expect([existsSync(accessFile()), native.atLogin, machines(), noted(), zeros.asked]).toEqual([false, false, listed, listed, []]);
  expect(await ask("read")).toMatchObject({ enabled: false });
  native.engine = engineAnswers;
  engine.silent = "never";
  // The same engine, or a new one.
  if (when === "it is off") native.attached(); else remoteHostsReachable();
  await vi.waitFor(() => expect([machines(), noted()]).toEqual([[], []]));
  await off();
});

it("is never called gone while Zeros lists it, when every device has ended and the engine's answer got lost", async () => {
  const listed = [...machines()];
  native.engine = message => {
    const answer = engineAnswers(message);
    if (message.remove === "all") engine.silent = "always";
    return engine.silent === "always" ? undefined : answer;
  };
  expect(await leave()).toBe("closing");
  await off();
  expect([engine.machineId, machines(), noted()]).toEqual([null, listed, listed]);
  native.engine = engineAnswers;
  engine.silent = "never";
  zeros.up = false;
  const answers: string[] = [];
  // The step that got no answer still waits for one.
  await vi.waitFor(async () => {
    answers.push(await leave());
    expect(answers.at(-1)).toBe("follows");
  }, { timeout: 3_000 });
  expect(answers).not.toContain("gone");
  expect([machines(), noted()]).toEqual([listed, listed]);
  zeros.up = true;
  remoteHostsReachable();
  await vi.waitFor(() => expect([machines(), noted()]).toEqual([[], []]));
  await off();
});

it("keeps the note of an earlier press when the engine doesn't answer the next one", async () => {
  const listed = [...machines()];
  zeros.up = false;
  expect(await leave()).toBe("follows");
  engine.silent = "always";
  expect(await leave()).toBe("closing");
  expect([machines(), noted()]).toEqual([listed, listed]);
  engine.silent = "never";
  zeros.up = true;
  native.attached();
  await vi.waitFor(() => expect([machines(), noted()]).toEqual([[], []]));
  await off();
});

it("doesn't wait for a Zeros that hangs, and says when it is through", async () => {
  const listed = [...machines()];
  let answers!: () => void;
  const through = new Promise<void>(resolve => { answers = resolve; });
  let asked = 0;
  native.zeros = async (method, path) => {
    asked++;
    await through;
    return zerosAnswers(method, path);
  };
  expect(await leave()).toBe("follows");
  await off();
  // Pressed again meanwhile, it waits for the same answer.
  expect(await leave()).toBe("follows");
  expect([machines(), noted(), asked]).toEqual([listed, listed, 1]);
  native.heard = [];
  answers();
  await vi.waitFor(() => expect([machines(), noted()]).toEqual([[], []]));
  await vi.waitFor(() => expect(native.heard).toEqual(expect.arrayContaining(["mac-access-changed", "mac-devices-changed"])));
});

it("only closes a Mac that was never added, and is done", async () => {
  await ask("disable");
  zeros.listed = [];
  Object.assign(engine, { machineId: null, devices: [] });
  expect(await leave()).toBe("gone");
  expect(zeros.asked).toEqual([]);
  await off();
  // There is nothing in the account to go on with.
  let named = false;
  native.engine = message => {
    if (named) return undefined;
    named = message.type === "host.macDevices";
    return engineAnswers(message);
  };
  await expect(leave()).rejects.toThrow();
  expect([noted(), zeros.asked]).toEqual([[], []]);
});

it("leaves an older Zeros, which keeps no rooms", async () => {
  zeros.older = true;
  expect(await leave()).toBe("gone");
  expect(machines()).toEqual([]);
});

it("waits for its own account after a sign-out, and nobody else's sign-in goes on with it", async () => {
  zeros.up = false;
  expect(await leave()).toBe("follows");
  zeros.up = true;
  zeros.asked = [];
  await start(OTHER);
  remoteHostsReachable();
  await settle();
  expect([zeros.asked, noted(), existsSync(noteFile(OTHER))]).toEqual([[], machines(), false]);
  await start();
  await vi.waitFor(() => expect([machines(), noted()]).toEqual([[], []]));
});

it("keeps the note when the person signs out in the middle of it", async () => {
  native.engine = message => {
    const answer = engineAnswers(message);
    if (message.type === "host.macAccess" && !message.config) { native.user = null; for (const changed of native.changed) changed(); }
    return answer;
  };
  expect(await leave()).toBe("closing");
  native.engine = engineAnswers;
  expect([noted(), existsSync(accessFile())]).toEqual([machines(), false]);
  await start();
  await vi.waitFor(() => expect([machines(), noted()]).toEqual([[], []]));
  await off();
});

it("changes nothing about plain off and on", async () => {
  const { machineId } = engine;
  expect(await ask("disable")).toMatchObject({ enabled: false });
  expect(await ask("enable")).toMatchObject({ enabled: true });
  expect([engine.machineId, engine.devices, machines(), zeros.asked]).toEqual([machineId, [AIR], [machineId], []]);
});

it("is only for the app's own window, for somebody who may use computers", async () => {
  await expect(remoteHostsMacLeave({} as never, { sender: window, senderFrame: {} } as never)).rejects.toThrow();
  expect(() => remoteHostsMacLeave({ machineId: machines()[0] } as never, from())).rejects.toThrow();
  native.user = null;
  await expect(leave()).rejects.toThrow();
  expect([engine.serving, machines().length, zeros.asked]).toEqual([true, 1, []]);
});
