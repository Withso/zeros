// Remote access to this Mac, through main's own command: over a launch, a sign-out and an engine that isn't there yet.
import { EventEmitter } from "node:events";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const native = vi.hoisted(() => ({ window: null as null | { webContents: unknown; isDestroyed(): boolean }, user: null as null | { accountId: string; sessionId: string },
  changed: [] as Array<() => void>, signOut: [] as Array<() => Promise<void>>, data: "", login: [] as boolean[], setting: undefined as undefined | (() => void), asking: undefined as undefined | (() => Promise<void>), starting: undefined as undefined | (() => void), answers: [] as Array<boolean | "machine-limit">, attached: () => {}, receive: (_: unknown) => {}, devices: [] as null | Array<{ id: string; name: string; key: string; addedAt: number; connected: boolean }>, sent: [] as Record<string, unknown>[] }));
vi.mock("../../events", () => ({ getMainWindow: () => native.window, IPC_EVENT_CHANNEL: "zeros:event", emitEvent: (name: string) => (native.window!.webContents as { send(...args: unknown[]): void }).send("zeros:event", { name }) }));
vi.mock("../auth-session", () => ({ getSessionUserForMain: () => native.user, onMainAuthSessionChanged: (l: () => void) => native.changed.push(l), onMainAuthSessionRetired: () => {}, onMainAccountsLeft: () => {},
  getValidAccessTokenForMain: async () => "synthetic-access", onBeforeMainSignOut: (l: () => Promise<void>) => native.signOut.push(l), onMainSignOutFailed: () => {} }));
vi.mock("electron", () => ({ app: { getPath: () => native.data, setLoginItemSettings: ({ openAtLogin }: { openAtLogin: boolean }) => { native.setting?.(); native.login.push(openAtLogin); }, isPackaged: false, on: () => {} },
  powerMonitor: { on: () => {}, getSystemIdleState: () => "active" }, dialog: { showMessageBox: async () => { await native.asking?.(); return { response: 0 }; } }, BrowserWindow: class {}, ipcMain: { handle() {}, on() {} } }));
vi.mock("../../../../shared/installed-dev-profile", async original => ({ ...await original<object>(), installedDevProfile: () => true }));
vi.mock("../../../workos-desktop-account", async original => ({ ...await original<object>(), controlPlaneBaseUrl: () => "https://zeros.example.test" }));
const controlPlaneBaseUrl = () => "https://zeros.example.test";
vi.mock("../app", () => ({ getAppSetting: () => null, setAppSetting: () => {} }));
vi.mock("../../../sidecar", async () => ({ attachHandovers: () => ({ write: () => false, any: () => {} }), attachMacControl: (receive: (m: unknown) => void, attached: () => void) => { native.attached = attached; native.receive = receive; return (message: Record<string, unknown>) => {
  native.sent.push(message);
  if (message.type === "host.macDevices") queueMicrotask(() => receive({ type: "engine.macDevices", id: message.id, devices: native.devices && { machineId: HOST, devices: native.devices.filter(({ id }) => id !== message.remove) } }));
  if (message.config) native.starting?.();
  const ok = message.config === null ? true : native.answers.shift() ?? true;
  if (message.type === "host.macAccess") queueMicrotask(() => receive({ type: "engine.macAccess", id: message.id, ...(typeof ok === "string" ? { ok: false, refused: ok } : { ok, projects: [], hostId: HOST }) }));
  return true; }; } }));
const HOST = "44444444-4444-4444-8444-444444444444";
import { remoteHostsAuthorizationChanged, remoteHostsFeature, remoteHostsForTests, remoteHostsLocalDevices, remoteHostsMacAccess } from "../remote-hosts";
import { RemoteHostsEntitlements } from "../../../remote-hosts/entitlement";
import type { RemoteHostController } from "../../../remote-hosts/controller";
import { fakeOverdue, fakeEndings, fakeReconnects } from "../../../remote-hosts/__tests__/fake-host";
const ACCOUNT = "11111111-1111-4111-8111-111111111111", ORIGIN = "https://zeros-relay-staging.example.workers.dev";
vi.stubGlobal("__ZEROS_INTERNAL_RELAY_TARGET__", { account: { origin: ORIGIN } });
let app: EventEmitter & { id: number; mainFrame: object; isDestroyed(): boolean; send(): void };
const from = () => ({ sender: app, senderFrame: app.mainFrame }) as never;
const file = () => join(native.data, "personal-remote-access.json");
beforeEach(() => {
  app = Object.assign(new EventEmitter(), { id: Math.floor(Math.random() * 1e6), mainFrame: {}, isDestroyed: () => false, send: () => {} });
  native.window = Object.assign(new EventEmitter(), { webContents: app, isDestroyed: () => false });
  native.user = { accountId: ACCOUNT, sessionId: "session-1" };
  native.data = mkdtempSync(join(tmpdir(), "zmac-")); chmodSync(native.data, 0o700); native.login = []; native.answers = []; native.sent = []; native.asking = native.starting = native.setting = undefined;
  writeFileSync(file(), JSON.stringify({ account: ACCOUNT, base: controlPlaneBaseUrl(), origin: ORIGIN, selection: "all" }), { mode: 0o600 });
  remoteHostsForTests.setAuthorizationRetryDelays([]);
  remoteHostsForTests.setEntitlements(new RemoteHostsEntitlements({ lookup: async () => ({ accountId: native.user!.accountId, remoteMachines: true }), api: () => controlPlaneBaseUrl() }),
    () => ({ paired: () => [], repositoryLabels: () => ({}), status: () => ({}), shutdown: () => {}, noAccess: fakeReconnects(), addedAgain: fakeReconnects(), takenOff: fakeReconnects(), endings: fakeEndings(), reconnects: fakeReconnects(), overdue: fakeOverdue(), openHistoryCache: () => null }) as unknown as RemoteHostController);
});
afterEach(async () => {
  native.user = null;
  for (const changed of native.changed) changed();
  await settle();
  rmSync(native.data, { recursive: true, force: true });
});
const ask = (action: string) => remoteHostsMacAccess({ action } as never, from());
const settle = () => new Promise(resolve => setTimeout(resolve, 100));

it("is on after a launch whose first try failed, and can be switched off", async () => {
  native.answers = [false];
  await remoteHostsFeature({ enabled: true } as never, from());
  await settle();
  expect(await ask("read")).toMatchObject({ enabled: true, selection: "all" });
  native.attached();
  await settle();
  expect(native.sent.map(message => message.config && "on")).toEqual(["on", "on"]);
  expect(await ask("disable")).toMatchObject({ enabled: false });
  expect(existsSync(file())).toBe(false);
  expect(native.login).toEqual([false]);
});

it("tells a page that asked before the account was checked to ask again", async () => {
  rmSync(file());
  const heard: string[] = [];
  app.send = ((_channel: string, event: { name: string }) => { heard.push(event.name); }) as never;
  expect(await ask("read")).toBeNull();
  await remoteHostsFeature({ enabled: true } as never, from());
  await vi.waitFor(() => expect(heard).toContain("mac-access-changed"));
  expect(await ask("read")).toMatchObject({ enabled: false });
});

it("comes back when the same person signs in again, and not for anybody else", async () => {
  await remoteHostsFeature({ enabled: true } as never, from());
  await settle();
  for (const [accountId, sessionId, enabled] of [["22222222-2222-4222-8222-222222222222", "session-2", false], [ACCOUNT, "session-3", true]] as const) {
    native.user = null;
    for (const changed of native.changed) changed();
    await settle();
    expect(native.sent.at(-1)).toMatchObject({ config: null });
    native.user = { accountId, sessionId };
    for (const changed of native.changed) changed();
    await remoteHostsFeature({ enabled: true } as never, from());
    await settle();
    expect(await ask("read")).toMatchObject({ enabled });
  }
  expect(native.login).toEqual([]);
});

it("keeps each account's own answer, and the login item until the last one is off", async () => {
  const second = "22222222-2222-4222-8222-222222222222", own = () => join(native.data, `personal-remote-access-${second}.json`);
  native.user = { accountId: second, sessionId: "session-2" };
  await remoteHostsFeature({ enabled: true } as never, from());
  expect(await ask("read")).toMatchObject({ enabled: false });
  expect(await ask("enable")).toMatchObject({ enabled: true });
  expect(JSON.parse(readFileSync(file(), "utf8"))).toMatchObject({ account: ACCOUNT, selection: "all" });
  expect(JSON.parse(readFileSync(own(), "utf8"))).toMatchObject({ account: second, selection: "all" });
  expect(await ask("disable")).toMatchObject({ enabled: false });
  expect([existsSync(own()), existsSync(file()), native.login]).toEqual([false, true, [true]]);
  native.user = { accountId: ACCOUNT, sessionId: "session-3" };
  for (const changed of native.changed) changed();
  await remoteHostsFeature({ enabled: true } as never, from());
  await settle();
  expect(await ask("read")).toMatchObject({ enabled: true });
  expect(await ask("disable")).toMatchObject({ enabled: false });
  expect([existsSync(file()), native.login]).toEqual([false, [true, false]]);
});

it("switches itself off, and tells the window, when the account's owner removed this Mac", async () => {
  await remoteHostsFeature({ enabled: true } as never, from());
  await settle();
  expect(await ask("read")).toMatchObject({ enabled: true, hostId: HOST });
  const order: unknown[] = [];
  native.starting = undefined;
  app.send = ((_channel: string, { name }: { name: string }) => { if (name === "mac-access-changed") order.push([name, existsSync(file()), native.sent.at(-1)!.config]); }) as never;
  native.receive({ type: "engine.macRemoved", account: ACCOUNT });
  await settle();
  expect(order).toEqual([["mac-access-changed", false, null]]);
  expect(native.login).toEqual([false]);
  expect(await ask("read")).toMatchObject({ enabled: false });
});

it.each([["still may", true], ["no longer may", false]] as const)("counts Allow, and shows the switch, once main has read again that this person %s", async (_name, enabled) => {
  rmSync(file());
  let remoteMachines: boolean = true, slow = 0;
  remoteHostsForTests.setEntitlements(new RemoteHostsEntitlements({ api: () => controlPlaneBaseUrl(), lookup: async () => {
    await new Promise(resolve => setTimeout(resolve, slow));
    return { accountId: native.user!.accountId, remoteMachines };
  } }));
  await remoteHostsFeature({ enabled: true } as never, from());
  await settle();
  const again = () => { remoteMachines = enabled; slow = 100; void remoteHostsAuthorizationChanged(); };
  // The question is open, and the answer comes while main asks Zeros again.
  native.asking = async () => { again(); };
  expect(await ask("enable")).toEqual(enabled ? expect.objectContaining({ enabled }) : null);
  expect(native.sent.some(message => !!message.config)).toBe(enabled);
  if (!enabled) return;
  again();
  expect(await ask("read")).toMatchObject({ enabled });
  // The same while the engine starts.
  expect(await ask("disable")).toMatchObject({ enabled: false });
  native.asking = undefined;
  native.starting = again;
  expect(await ask("enable")).toMatchObject({ enabled });
  expect(existsSync(file())).toBe(true);
});

it("goes on answering for a Mac that serves with its window closed, after what they may do may have changed", async () => {
  const answers = [true, true, false];
  remoteHostsForTests.setEntitlements(new RemoteHostsEntitlements({ api: () => controlPlaneBaseUrl(), lookup: async () => ({ accountId: native.user!.accountId, remoteMachines: answers.shift()! }) }));
  await remoteHostsFeature({ enabled: true } as never, from());
  await settle();
  app.emit("destroyed");
  const id = "33333333-3333-4333-8333-333333333333", asked = async () => {
    native.sent = [];
    native.receive({ type: "engine.macRequest", id, account: ACCOUNT, path: "/v1/remote-hosts/relay/reserve", body: { roomId: "A".repeat(22), roomKey: "A".repeat(43) } });
    await settle();
    return native.sent.map(({ type, id }) => [type, id]);
  };
  await remoteHostsAuthorizationChanged();
  expect(await asked()).toEqual([["host.macAnswer", id]]);
  // What is really gone stays gone.
  await remoteHostsAuthorizationChanged();
  expect(await asked()).toEqual([]);
});

it("stays off and says why when the account can't have another computer", async () => {
  rmSync(file());
  native.answers = ["machine-limit"];
  await remoteHostsFeature({ enabled: true } as never, from());
  expect(await ask("enable")).toMatchObject({ enabled: false, refused: "machine-limit" });
  expect([existsSync(file()), native.login]).toEqual([false, []]);
  expect(await ask("enable")).toEqual({ enabled: true, selection: "all", projects: [], hostId: HOST });
});

it.each(["disable", "enable"])("takes the login item away at the next start when it was killed while macOS changed it: %s", async action => {
  if (action === "enable") rmSync(file());
  const again = async (sessionId: string) => {
    native.user = null;
    for (const changed of native.changed) changed();
    await settle();
    native.user = { accountId: ACCOUNT, sessionId };
    for (const changed of native.changed) changed();
    await remoteHostsFeature({ enabled: true } as never, from());
    await settle();
  };
  await again("session-1");
  const killed = mkdtempSync(join(tmpdir(), "zmac-"));
  native.setting = () => { cpSync(native.data, killed, { recursive: true }); native.setting = undefined; };
  await ask(action);
  // What a kill at that moment leaves on the disk.
  rmSync(native.data, { recursive: true, force: true });
  [native.data, native.login] = [killed, []];
  await again("session-2");
  expect(await ask("read")).toMatchObject({ enabled: false });
  expect([native.login, readdirSync(native.data)]).toEqual([[false], []]);
  // One that somebody sets by hand afterwards stays.
  await again("session-3");
  expect(native.login).toEqual([false]);
});

it("still goes off, and stays off, when the note about the login item can't be written", async () => {
  await remoteHostsFeature({ enabled: true } as never, from());
  await settle();
  mkdirSync(join(native.data, "remote-access-login-item"));
  expect(await ask("disable")).toMatchObject({ enabled: false });
  expect([existsSync(file()), native.login]).toEqual([false, [false]]);
});

it("lists this Mac's own devices only for whoever may use remote access here, and says so when one can't be removed", async () => {
  const id = "55555555-5555-4555-8555-555555555555", key = Buffer.alloc(32, 7).toString("base64url");
  native.devices = [{ id, name: "Air", key, addedAt: 1, connected: true }];
  const devices = (request = {}) => remoteHostsLocalDevices(request as never, from()) as Promise<Array<{ key: string }>>;
  expect(await devices()).toEqual([]);
  await remoteHostsFeature({ enabled: true } as never, from());
  const [row] = await devices();
  expect(row).toEqual({ key: expect.stringMatching(/^[a-f0-9]{64}$/), name: "Air", addedAt: 1, connected: true });
  expect(await devices({ key: row!.key, remove: true })).toEqual([]);
  expect(native.sent.at(-1)).toMatchObject({ type: "host.macDevices", account: ACCOUNT, remove: id });
  native.devices = null;
  expect(await devices()).toEqual([]);
  await expect(devices({ key: row!.key, remove: true })).rejects.toThrow();
  const { sent } = native, asked = sent.length;
  native.user = { accountId: "22222222-2222-4222-8222-222222222222", sessionId: "session-2" };
  for (const changed of native.changed) changed();
  expect(await devices()).toEqual([]);
  await expect(devices({ key: row!.key, remove: true })).rejects.toThrow();
  expect(sent.slice(asked).filter(message => message.type === "host.macDevices")).toEqual([]);
});
