// remote_hosts_*: main identifies each sender itself and admits only the app
// window's current document for the signed-in account its authorizer
// entitles; arguments are checked with the host's own schemas before
// anything else; the production build entitles nobody and reaches no host.

import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const native = vi.hoisted(() => ({
  window: null as null | { webContents: unknown },
  user: null as null | { accountId: string; sessionId: string },
  changed: [] as Array<() => void>,
  retired: [] as Array<() => void>,
  signOut: [] as Array<() => Promise<void>>,
}));
vi.mock("../../events", () => ({ getMainWindow: () => native.window, IPC_EVENT_CHANNEL: "zeros:event" }));
vi.mock("../auth-session", () => ({
  getSessionUserForMain: () => native.user,
  onMainAuthSessionChanged: (listener: () => void) => native.changed.push(listener),
  onMainAuthSessionRetired: (listener: () => void) => native.retired.push(listener),
  onBeforeMainSignOut: (listener: () => Promise<void>) => native.signOut.push(listener),
}));

import {
  remoteHostsAnswer, remoteHostsConnect, remoteHostsFeature, remoteHostsForTests, remoteHostsList, remoteHostsOperate,
  remoteHostsPending, remoteHostsRead, setRemoteHostsServiceForTests,
} from "../remote-hosts";
import { denyRemoteHosts, RemoteHostsService } from "../../../remote-hosts/service";
import type { RemoteHostController } from "../../../remote-hosts/controller";

const HOST = "00000000-0000-4000-8000-000000000001";
const WORKSPACE = "00000000-0000-4000-8000-000000000002";
const CHAT = "00000000-0000-4000-8000-000000000003";
const destination = { kind: "workspace", hostId: HOST, workspaceId: WORKSPACE };
const repository = { kind: "repository", hostId: HOST, repositoryId: "web" };

let nextId = 1;
/** A renderer as main sees it: its id, its top frame, the events main listens to, and what main sends it. */
function contents() {
  const emitter = new EventEmitter() as EventEmitter & {
    id: number; mainFrame: object; destroyed: boolean; sent: unknown[]; isDestroyed(): boolean; send(channel: string, payload: unknown): void;
  };
  emitter.id = nextId++;
  emitter.mainFrame = {};
  emitter.destroyed = false;
  emitter.sent = [];
  emitter.isDestroyed = () => emitter.destroyed;
  emitter.send = (_channel, payload) => void emitter.sent.push(payload);
  return emitter;
}
type Contents = ReturnType<typeof contents>;
const from = (sender: Contents, frame: object = sender.mainFrame) => ({ sender, senderFrame: frame }) as never;
const reload = (sender: Contents) => sender.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });

/** A fixture controller: one paired host, and every connect counted. */
function fixtureController() {
  const state = { connects: 0, built: 0 };
  const controller = {
    paired: () => [{ hostId: HOST, grant: { repositories: { web: ["read"] } } }],
    status: () => ({ paired: true, connected: true, reading: null }),
    connect: async () => {
      state.connects += 1;
      return { ok: true, session: { closed: false, close: () => {}, ended: new Promise(() => {}), pending: async () => ({ ok: true, result: { requests: [] } }) } };
    },
    shutdown: () => {},
  } as unknown as RemoteHostController;
  return { state, controller };
}

function entitledService(fixture = fixtureController()) {
  const service = new RemoteHostsService({
    controller: () => {
      fixture.state.built += 1;
      return fixture.controller;
    },
    authorizer: { entitled: account => account === "account-a:session-1" },
    account: remoteHostsForTests.accountKey,
    emit: remoteHostsForTests.sendToOwner,
  });
  setRemoteHostsServiceForTests(service);
  return fixture.state;
}

let app: Contents;
beforeEach(() => {
  app = contents();
  native.window = { webContents: app };
  native.user = { accountId: "account-a", sessionId: "session-1" };
});
afterEach(() => {
  // As production builds it.
  setRemoteHostsServiceForTests(new RemoteHostsService({
    controller: () => null, authorizer: denyRemoteHosts, account: remoteHostsForTests.accountKey, emit: remoteHostsForTests.sendToOwner,
  }));
});

describe("remote_hosts_* arguments", () => {
  it("refuses malformed requests before admission: nothing is defaulted, and params use the host's schemas", async () => {
    const state = entitledService();
    const answer = { destination: { hostId: HOST, workspaceId: WORKSPACE }, requestId: CHAT, resolverEpoch: 1, turnId: CHAT, kind: "permission" };
    const invalid: Array<[typeof remoteHostsRead, unknown]> = [
      [remoteHostsFeature, { enabled: "yes" }],
      [remoteHostsFeature, { enabled: true, extra: 1 }],
      [remoteHostsList, { hostId: HOST }],
      [remoteHostsConnect, { hostId: "studio.local" }],
      [remoteHostsConnect, { hostId: "0000000A-0000-4000-8000-00000000000B" }],
      [remoteHostsPending, {}],
      [remoteHostsRead, { hostId: HOST, operation: "", destination, params: {} }],
      [remoteHostsRead, { hostId: HOST, operation: "git.blame", destination, params: {} }],
      [remoteHostsRead, { hostId: HOST, operation: "workspace.get", destination, params: null }],
      [remoteHostsRead, { hostId: HOST, operation: "workspace.get", destination }],
      [remoteHostsRead, { hostId: HOST, operation: "workspace.get", destination, params: { path: "/etc" } }],
      [remoteHostsRead, { hostId: HOST, operation: "workspace.get", destination: { ...destination, workspaceId: "../x" }, params: {} }],
      [remoteHostsRead, { hostId: HOST, operation: "workspace.get", params: {} }],
      [remoteHostsRead, { hostId: HOST, operation: "workspace.list", destination, params: {} }],
      [remoteHostsRead, { hostId: HOST, operation: "messages.window", destination, params: { chatId: CHAT, limit: 1_000 } }],
      [remoteHostsRead, { hostId: HOST, operation: "messages.window", destination, params: {} }],
      [remoteHostsOperate, { hostId: HOST, operation: "workspace.create", destination: repository }],
      [remoteHostsOperate, { hostId: HOST, operation: "workspace.create", destination: repository, params: null }],
      [remoteHostsOperate, { hostId: HOST, operation: "workspace.create", destination: repository, params: { prompt: 5 } }],
      [remoteHostsOperate, { hostId: HOST, operation: "workspace.create", destination, params: {} }],
      [remoteHostsOperate, { hostId: HOST, operation: "AGENT_PROMPT", destination: repository, params: { chatId: CHAT, prompt: "hi" } }],
      [remoteHostsOperate, { hostId: HOST, operation: "workspace.delete", destination, params: {} }],
      [remoteHostsOperate, { hostId: HOST, operation: "workspace.create", destination: repository, params: {}, ssh: "owner@studio" }],
      [remoteHostsAnswer, { hostId: HOST, answer: {}, response: { decision: "allow" } }],
      [remoteHostsAnswer, { hostId: HOST, answer: { ...answer, kind: "other" }, response: { decision: "allow" } }],
      [remoteHostsAnswer, { hostId: HOST, answer, response: { decision: "maybe" } }],
      [remoteHostsAnswer, { hostId: HOST, answer, response: null }],
      [remoteHostsAnswer, { hostId: HOST, answer, response: { decision: "allow" }, cwd: "/" }],
    ];
    for (const [handler, args] of invalid)
      await expect(async () => handler(args as Record<string, unknown>, from(app)), JSON.stringify(args)).rejects.toThrow("Invalid remote host request");
    // Nothing reached admission: no owner was set, no controller built, nothing connected.
    expect(state).toEqual({ connects: 0, built: 0 });
    expect(await remoteHostsList({}, from(app))).toEqual({ enabled: false, hosts: [] });
  });

  it("accepts well-formed requests in the host's shapes", async () => {
    entitledService();
    expect(await remoteHostsFeature({ enabled: true }, from(app))).toEqual({ enabled: true });
    expect(await remoteHostsConnect({ hostId: HOST }, from(app))).toEqual({ ok: true });
    expect(await remoteHostsPending({ hostId: HOST }, from(app))).toEqual({ ok: true, result: { requests: [] } });
  });
});

describe("remote_hosts_* ownership", () => {
  it("the production build entitles nobody: the feature stays off whatever the window asks", async () => {
    expect(await remoteHostsFeature({ enabled: true }, from(app))).toEqual({ enabled: false, reason: "not-entitled" });
    expect(await remoteHostsList({}, from(app))).toEqual({ enabled: false, hosts: [] });
    expect(await remoteHostsConnect({ hostId: HOST }, from(app))).toEqual({ ok: false, reason: "feature-off" });
    expect(await remoteHostsRead({ hostId: HOST, operation: "workspace.get", destination, params: {} }, from(app))).toEqual({ ok: false, reason: "feature-off" });
    expect(app.sent).toEqual([]);
  });

  it("a second window, or a sub-frame of the app window, can neither enable nor invoke", async () => {
    const state = entitledService();
    const second = contents();
    expect(await remoteHostsFeature({ enabled: true }, from(second))).toEqual({ enabled: false, reason: "not-authorized" });
    expect(await remoteHostsFeature({ enabled: true }, from(app, {}))).toEqual({ enabled: false, reason: "not-authorized" });
    expect(await remoteHostsFeature({ enabled: true }, from(app))).toEqual({ enabled: true });
    expect(await remoteHostsConnect({ hostId: HOST }, from(second))).toEqual({ ok: false, reason: "not-authorized" });
    expect(await remoteHostsConnect({ hostId: HOST }, from(app, {}))).toEqual({ ok: false, reason: "not-authorized" });
    expect(await remoteHostsList({}, from(second))).toEqual({ enabled: false, hosts: [] });
    expect(await remoteHostsFeature({ enabled: false }, from(second))).toEqual({ enabled: false, reason: "not-authorized" });
    expect(state.connects).toBe(0);
    expect(await remoteHostsConnect({ hostId: HOST }, from(app))).toEqual({ ok: true });
    // Events go to the owner's document only.
    expect(app.sent.length).toBeGreaterThan(0);
    expect(app.sent).toContainEqual({ name: "remote-hosts", payload: expect.objectContaining({ kind: "hosts", enabled: true }) });
    expect(second.sent).toEqual([]);
  });

  it("after the app window reloads, neither its new document nor a second window holds the old admission", async () => {
    const state = entitledService();
    const second = contents();
    expect(await remoteHostsFeature({ enabled: true }, from(app))).toEqual({ enabled: true });
    expect(await remoteHostsConnect({ hostId: HOST }, from(app))).toEqual({ ok: true });
    const sent = app.sent.length;
    reload(app);
    for (const caller of [app, second]) {
      expect(await remoteHostsConnect({ hostId: HOST }, from(caller))).toEqual({ ok: false, reason: "feature-off" });
      expect(await remoteHostsPending({ hostId: HOST }, from(caller))).toEqual({ ok: false, reason: "feature-off" });
    }
    expect(await remoteHostsFeature({ enabled: true }, from(second))).toEqual({ enabled: false, reason: "not-authorized" });
    expect(app.sent.length).toBe(sent);
    expect(state.connects).toBe(1);
    // The new document must ask again, and is then the only owner.
    expect(await remoteHostsFeature({ enabled: true }, from(app))).toEqual({ enabled: true });
    expect(await remoteHostsConnect({ hostId: HOST }, from(second))).toEqual({ ok: false, reason: "not-authorized" });
    expect(await remoteHostsConnect({ hostId: HOST }, from(app))).toEqual({ ok: true });
    expect(second.sent).toEqual([]);
  });

  it("same-document navigation keeps the admission; a closed or crashed window ends it", async () => {
    entitledService();
    expect(await remoteHostsFeature({ enabled: true }, from(app))).toEqual({ enabled: true });
    app.emit("did-start-navigation", { isMainFrame: true, isSameDocument: true });
    app.emit("did-start-navigation", { isMainFrame: false, isSameDocument: false });
    expect(await remoteHostsConnect({ hostId: HOST }, from(app))).toEqual({ ok: true });
    app.emit("render-process-gone");
    expect(await remoteHostsConnect({ hostId: HOST }, from(app))).toEqual({ ok: false, reason: "feature-off" });
    expect(await remoteHostsFeature({ enabled: true }, from(app))).toEqual({ enabled: true });
    app.emit("destroyed");
    expect(await remoteHostsList({}, from(app))).toEqual({ enabled: false, hosts: [] });
  });

  it("never sends the owner's events to a window that replaced it", async () => {
    entitledService();
    expect(await remoteHostsFeature({ enabled: true }, from(app))).toEqual({ enabled: true });
    const owner = app;
    const sent = owner.sent.length;
    const replacement = contents();
    native.window = { webContents: replacement };
    native.user = { accountId: "account-b", sessionId: "session-1" };
    for (const listener of native.changed) listener();
    expect(replacement.sent).toEqual([]);
    expect(owner.sent.length).toBe(sent);
  });

  it("an account change, session retirement or sign-out ends the admission", async () => {
    entitledService();
    expect(await remoteHostsFeature({ enabled: true }, from(app))).toEqual({ enabled: true });
    native.user = { accountId: "account-b", sessionId: "session-1" };
    expect(await remoteHostsConnect({ hostId: HOST }, from(app))).toEqual({ ok: false, reason: "not-authorized" });
    for (const listener of native.changed) listener();
    expect(app.sent.at(-1)).toEqual({ name: "remote-hosts", payload: { kind: "hosts", enabled: false, hosts: [] } });
    // Another account is not entitled by this fixture.
    expect(await remoteHostsFeature({ enabled: true }, from(app))).toEqual({ enabled: false, reason: "not-entitled" });

    native.user = { accountId: "account-a", sessionId: "session-1" };
    expect(await remoteHostsFeature({ enabled: true }, from(app))).toEqual({ enabled: true });
    for (const listener of native.retired) listener();
    expect(await remoteHostsList({}, from(app))).toEqual({ enabled: false, hosts: [] });
    expect(await remoteHostsFeature({ enabled: true }, from(app))).toEqual({ enabled: true });
    await Promise.all(native.signOut.map(listener => listener()));
    expect(await remoteHostsList({}, from(app))).toEqual({ enabled: false, hosts: [] });
    native.user = null;
    expect(await remoteHostsFeature({ enabled: true }, from(app))).toEqual({ enabled: false, reason: "not-authorized" });
  });
});
