// Remote access to this Mac, through main's own command: over a launch, a sign-out and an engine that isn't there yet.
import { EventEmitter } from "node:events";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const native = vi.hoisted(() => ({ window: null as null | { webContents: unknown; isDestroyed(): boolean }, user: null as null | { accountId: string; sessionId: string },
  changed: [] as Array<() => void>, signOut: [] as Array<() => Promise<void>>, data: "", login: [] as boolean[], answers: [] as Array<boolean | "other-account">, attached: () => {}, sent: [] as Record<string, unknown>[] }));
vi.mock("../../events", () => ({ getMainWindow: () => native.window, IPC_EVENT_CHANNEL: "zeros:event" }));
vi.mock("../auth-session", () => ({ getSessionUserForMain: () => native.user, onMainAuthSessionChanged: (l: () => void) => native.changed.push(l), onMainAuthSessionRetired: () => {},
  getValidAccessTokenForMain: async () => "synthetic-access", onBeforeMainSignOut: (l: () => Promise<void>) => native.signOut.push(l), onMainSignOutFailed: () => {} }));
vi.mock("electron", () => ({ app: { getPath: () => native.data, setLoginItemSettings: ({ openAtLogin }: { openAtLogin: boolean }) => native.login.push(openAtLogin), isPackaged: false, on: () => {} },
  powerMonitor: { on: () => {}, getSystemIdleState: () => "active" }, dialog: { showMessageBox: async () => ({ response: 0 }) }, BrowserWindow: class {}, ipcMain: { handle() {}, on() {} } }));
vi.mock("../../../../shared/installed-dev-profile", async original => ({ ...await original<object>(), installedDevProfile: () => true }));
vi.mock("../../../workos-desktop-account", async original => ({ ...await original<object>(), controlPlaneBaseUrl: () => "https://zeros.example.test" }));
const controlPlaneBaseUrl = () => "https://zeros.example.test";
vi.mock("../../../sidecar", async () => ({ attachMacControl: (receive: (m: unknown) => void, attached: () => void) => { native.attached = attached; return (message: Record<string, unknown>) => {
  native.sent.push(message);
  const ok = message.config === null ? true : native.answers.shift() ?? true;
  if (message.type === "host.macAccess") queueMicrotask(() => receive({ type: "engine.macAccess", id: message.id, ...(ok === "other-account" ? { ok: false, otherAccount: true } : { ok, projects: [] }) }));
  return true; }; } }));
import { remoteHostsFeature, remoteHostsForTests, remoteHostsMacAccess } from "../remote-hosts";
import { RemoteHostsEntitlements } from "../../../remote-hosts/entitlement";
import type { RemoteHostController } from "../../../remote-hosts/controller";
import { fakeOverdue, fakeReconnects } from "../../../remote-hosts/__tests__/fake-host";
const ACCOUNT = "11111111-1111-4111-8111-111111111111", ORIGIN = "https://zeros-relay-staging.example.workers.dev";
vi.stubGlobal("__ZEROS_INTERNAL_RELAY_TARGET__", { account: { origin: ORIGIN } });
let app: EventEmitter & { id: number; mainFrame: object; isDestroyed(): boolean; send(): void };
const from = () => ({ sender: app, senderFrame: app.mainFrame }) as never;
const file = () => join(native.data, "personal-remote-access.json");
beforeEach(() => {
  app = Object.assign(new EventEmitter(), { id: Math.floor(Math.random() * 1e6), mainFrame: {}, isDestroyed: () => false, send: () => {} });
  native.window = Object.assign(new EventEmitter(), { webContents: app, isDestroyed: () => false });
  native.user = { accountId: ACCOUNT, sessionId: "session-1" };
  native.data = mkdtempSync(join(tmpdir(), "zmac-")); chmodSync(native.data, 0o700); native.login = []; native.answers = []; native.sent = [];
  writeFileSync(file(), JSON.stringify({ account: ACCOUNT, base: controlPlaneBaseUrl(), origin: ORIGIN, selection: "all" }), { mode: 0o600 });
  remoteHostsForTests.setAuthorizationRetryDelays([]);
  remoteHostsForTests.setEntitlements(new RemoteHostsEntitlements({ lookup: async () => ({ accountId: native.user!.accountId, staffRole: "developer" }), api: () => controlPlaneBaseUrl() }),
    () => ({ paired: () => [], repositoryLabels: () => ({}), status: () => ({}), shutdown: () => {}, reconnects: fakeReconnects(), overdue: fakeOverdue(), openHistoryCache: () => null }) as unknown as RemoteHostController);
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

it("says whose this Mac is to a second account, which leaves the first one's as it was", async () => {
  native.user = { accountId: "22222222-2222-4222-8222-222222222222", sessionId: "session-2" };
  native.answers = ["other-account"];
  await remoteHostsFeature({ enabled: true } as never, from());
  expect(await ask("enable")).toMatchObject({ enabled: false, refused: "other-account" });
  expect(await ask("read")).toEqual({ enabled: false, selection: "all", projects: [] });
  expect(JSON.parse(readFileSync(file(), "utf8"))).toMatchObject({ account: ACCOUNT, selection: "all" });
  expect(native.login).toEqual([]);
});
