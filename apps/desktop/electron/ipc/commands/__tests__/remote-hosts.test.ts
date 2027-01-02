// remote_hosts_*: main identifies each sender itself and admits only the app
// window's current document for the signed-in account its authorizer
// entitles; arguments are checked with the host's own schemas before
// anything else; production entitles the accounts its server names, but its controller
// factory returns null, so an entitled account still reaches no host.

import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const native = vi.hoisted(() => ({
  window: null as null | { webContents: unknown },
  user: null as null | { accountId: string; sessionId: string },
  changed: [] as Array<() => void>,
  retired: [] as Array<(session: { accountId: string; sessionId: string }) => void>,
  signOut: [] as Array<() => Promise<void>>,
  signOutFailed: [] as Array<() => void>,
  left: [] as Array<(left: { signedOut: string } | { held: string[] }) => void>,
  events: [] as Array<[string, unknown]>,
}));
vi.mock("electron", async () => { const os = await import("node:os"); return { app: { getPath: () => os.tmpdir() } }; });
vi.mock("../../events", () => ({ getMainWindow: () => native.window, emitEvent: (name: string, payload: unknown) => { native.events.push([name, payload]); }, IPC_EVENT_CHANNEL: "zeros:event" }));
vi.mock("../../../sidecar", () => ({ attachHandovers: () => ({ write: () => false, any: () => {} }) }));
vi.mock("../app", () => ({ getAppSetting: () => null, setAppSetting: () => {} }));
vi.mock("../auth-session", () => ({
  getSessionUserForMain: () => native.user,
  onMainAuthSessionChanged: (listener: () => void) => native.changed.push(listener),
  onMainAuthSessionRetired: (listener: (session: { accountId: string; sessionId: string }) => void) => native.retired.push(listener),
  onMainAccountsLeft: (listener: (typeof native.left)[number]) => native.left.push(listener),
  getValidAccessTokenForMain: async () => (native.user ? "synthetic-access" : null),
  onBeforeMainSignOut: (listener: () => Promise<void>) => native.signOut.push(listener),
  onMainSignOutFailed: (listener: () => void) => native.signOutFailed.push(listener),
}));

import {
  installRemoteHostsLocalFixture, remoteHostsAnswer, remoteHostsAuthorizationChanged, remoteHostsAuthorizationSignal, remoteHostsConnect, remoteHostsDisconnect, remoteHostsFeature, remoteHostsHistory,
  remoteHostsForTests, remoteHostsHandout, remoteHostsList, remoteHostsMacAccess, remoteHostsOperate, remoteHostsPage, remoteHostsPending, remoteHostsWatch, remoteHostsPrompts, remoteHostsRead, setRemoteHostsServiceForTests,
  remoteHostsLocalDevices, remoteHostsForget, remoteHostsPair, remoteHostsPairAbandon, remoteHostsPairAnswer, remoteHostsPairCancel, remoteHostsPairings,
  remoteHostsPairRecover, remoteHostsSshIdentity, remoteHostsSshScan, tidyMessageFiles,
} from "../remote-hosts";
import { accountControllerRoot } from "../../../remote-hosts/controller-identity";
import { REMOTE_HOSTS_ARGS } from "../remote-hosts-args";
import { testHostKey } from "../../../remote-hosts/__tests__/ssh-keys";
import { RemoteHostsService } from "../../../remote-hosts/service";
import { RemoteHostsEntitlements } from "../../../remote-hosts/entitlement";
import type { RemoteHostController } from "../../../remote-hosts/controller";
import { fakePairedHost, fakeOverdue, fakeEndings, fakeReconnects } from "../../../remote-hosts/__tests__/fake-host";

const HOST = "00000000-0000-4000-8000-000000000001";
const WORKSPACE = "00000000-0000-4000-8000-000000000002";
const CHAT = "00000000-0000-4000-8000-000000000003";
const FILE = { attachmentId: "00000000-0000-4000-8000-000000000004", name: "a.png", mimeType: "image/png", size: 3 };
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
/** A cross-document navigation of the main frame: it starts, then commits a new document in a new frame. */
const startNavigation = (sender: Contents) => sender.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
const commitNavigation = (sender: Contents) => {
  sender.mainFrame = {};
  sender.emit("did-navigate");
  sender.emit("did-stop-loading");
};
const reload = (sender: Contents) => {
  startNavigation(sender);
  commitNavigation(sender);
};

/** A fixture controller: one paired host, and every connect counted. */
function fixtureController() {
  const state = { connects: 0, built: 0 };
  const controller = {
    paired: () => [fakePairedHost(HOST, { web: ["read"] })],
    repositoryLabels: () => ({}),
    status: () => ({ paired: true, connected: true, reading: null }),
    connect: async () => {
      state.connects += 1;
      return { ok: true, session: { closed: false, close: () => {}, watch: () => {}, ended: new Promise(() => {}), pending: async () => ({ ok: true, result: { requests: [] } }) } };
    },
    shutdown: () => {},
    noAccess: fakeReconnects(), addedAgain: fakeReconnects(), takenOff: fakeReconnects(), endings: fakeEndings(), reconnects: fakeReconnects(), overdue: fakeOverdue(),
  } as unknown as RemoteHostController;
  return { state, controller };
}

function entitledService(fixture = fixtureController(), sessions = ["session-1"]) {
  const service = new RemoteHostsService({
    controller: () => {
      fixture.state.built += 1;
      return fixture.controller;
    },
    authorizer: { entitled: identity => identity.account === "account-a" && sessions.includes(identity.session) },
    identity: remoteHostsForTests.identity,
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
/** The `/v1/me` reads the production entitlement makes, and what Zeros says for each account. */
const lookups = {
  count: 0, may: new Map<string, boolean>(), hold: null as Promise<void> | null,
  /** Answers as this account instead of the one signed in, or fails the read. */
  answerAs: null as string | null, fail: false,
  /** The next this many reads fail, then reads answer again. */
  failures: 0,
};
function productionService() {
  // As production builds it, over a counted /v1/me.
  remoteHostsForTests.setEntitlements(new RemoteHostsEntitlements({
    lookup: async () => {
      lookups.count += 1;
      const user = native.user;
      await lookups.hold;
      if (!user) throw new Error("signed out");
      if (lookups.fail) throw new Error("network");
      const accountId = lookups.answerAs ?? user.accountId;
      return { accountId, remoteMachines: lookups.may.get(accountId) ?? false };
    },
    api: () => "https://control-plane.test",
  }));
}
/** The production entitlement, read through the counted /v1/me, over the fixture controller. */
function entitledServiceOverEntitlements(fixture = fixtureController()) {
  const entitlements = new RemoteHostsEntitlements({
    lookup: async () => {
      lookups.count += 1;
      const user = native.user;
      await lookups.hold;
      if (!user) throw new Error("signed out");
      if (lookups.fail) throw new Error("network");
      if (lookups.failures > 0) {
        lookups.failures -= 1;
        throw new Error("network");
      }
      return { accountId: user.accountId, remoteMachines: lookups.may.get(user.accountId) ?? false };
    },
    api: () => "https://control-plane.test",
  });
  remoteHostsForTests.setEntitlements(entitlements, () => fixture.controller);
  return fixture.state;
}
beforeEach(() => {
  lookups.count = 0;
  lookups.may = new Map();
  lookups.hold = null;
  lookups.answerAs = null;
  lookups.fail = false;
  lookups.failures = 0;
  remoteHostsForTests.setAuthorizationRetryDelays([]);
  productionService();
});

it("lets only the admitted window's own document drive a page, and only as the list of steps says", async () => {
  entitledService();
  const asks = (args: unknown, event = from(app)) => remoteHostsPage(args as never, event), tab = "zeros-browser-a";
  const show = { do: "show", tab, bounds: { x: 0, y: 0, width: 10, height: 10 }, scale: 1 };
  expect(await asks({ do: "closing", tab })).toBe(false);
  await remoteHostsFeature({ enabled: true }, from(app));
  expect(await asks({ do: "closing", tab })).toBe(true);
  expect([await asks({ do: "reload", tab }), await asks({ do: "picture", tab }), await asks({ do: "still", tab, than: 0 }), await asks({ do: "trust", tab }), await asks({ do: "say", tab, message: { type: "zeros:picker:activate" } }), await asks({ do: "part", tab, rect: show.bounds, fit: false, still: 1 })]).toEqual([false, null, null, false, false, {}]);
  // A page in the window, another window, and the same window after it loaded anew.
  expect([await asks({ do: "closing", tab }, from(app, {})), await asks({ do: "closing", tab }, from(contents()))]).toEqual([false, false]);
  for (const args of [
    { do: "open", tab, hostId: HOST, workspaceId: WORKSPACE }, { do: "open", tab, hostId: "studio", workspaceId: WORKSPACE, url: "http://localhost/" },
    { ...show, scale: 0 }, { ...show, more: true }, { do: "script", tab }, { do: "reload" }, { do: "color", tab, to: "red" },
    { do: "say", tab }, { do: "say", tab, message: { type: "other" } }, { do: "part", tab, rect: { x: 0, y: 0, width: 1 }, fit: false }, { do: "part", tab, rect: show.bounds },
    { do: "picture", tab, than: 1 }, { do: "still", tab, drawn: true }, { do: "still", tab, than: -1 }, { do: "still", tab, than: 0.5 }, { do: "part", tab, rect: show.bounds, fit: true, still: "1" },
  ]) await expect(asks(args)).rejects.toThrow("Invalid remote host request");
  reload(app);
  expect(await asks({ do: "closing", tab })).toBe(false);
});

it("forgets what a signed-out account saved here although no window has asked for any computer, as when a lost Mac is opened again", async () => {
  vi.resetModules();
  const heard = native.retired.length, fresh = await import("../remote-hosts"), forgotten: string[] = [];
  fresh.setRemoteHostsServiceForTests(new RemoteHostsService({ controller: () => null, authorizer: { entitled: () => false }, identity: () => null, emit: () => {},
    signedIn: account => account === "stays", forgetSaved: account => forgotten.push(account) }) as never);
  for (const account of ["gone", "stays"]) for (const listener of native.retired.slice(heard)) listener({ accountId: account, sessionId: "session" });
  expect(forgotten).toEqual(["gone"]);
});

describe("the files of messages that wait for other computers", () => {
  const FILES = "message-files", DAY = 24 * 60 * 60_000;
  let userData = "";
  const at = (account: string) => join(accountControllerRoot(userData, account), FILES);
  const kept = (...accounts: string[]) => accounts.filter(account => readdirSync(at(account)).length > 0);
  beforeEach(() => {
    userData = mkdtempSync(join(tmpdir(), "zeros-left-files-"));
    vi.stubEnv("TMPDIR", userData);
    native.events.length = 0;
    for (const account of ["one", "two", "three"]) {
      mkdirSync(at(account), { recursive: true, mode: 0o700 });
      writeFileSync(join(at(account), `${"a".repeat(24)}-${FILE.attachmentId}.sealed`), "sealed", { mode: 0o600 });
    }
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); rmSync(userData, { recursive: true, force: true }); });
  const left = (who: { signedOut: string } | { held: string[] }) => native.left[0]!(who);

  it("go with a click on Sign out or another account's sign-in, and stay when a sign-in only ran out", () => {
    for (const listener of native.retired) listener({ accountId: "one", sessionId: "session" });
    expect(kept("one", "two", "three")).toEqual(["one", "two", "three"]);
    left({ signedOut: "one" });
    expect(kept("one", "two", "three")).toEqual(["two", "three"]);
    left({ held: ["three", "four"] });
    expect(kept("one", "two", "three")).toEqual(["three"]);
    // The window drops what was picked in Create in the same way.
    expect(native.events).toEqual([["message-files-left", { signedOut: "one" }], ["message-files-left", { held: ["three", "four"] }]]);
  });

  it("go after thirty days, for every account, at the app's start and while it stays open", () => {
    vi.useFakeTimers({ toFake: ["setInterval", "Date"] });
    tidyMessageFiles();
    vi.advanceTimersByTime(29 * DAY);
    expect(kept("one", "two", "three")).toEqual(["one", "two", "three"]);
    // One that only came now has its own thirty days.
    writeFileSync(join(at("two"), `${"b".repeat(24)}-${FILE.attachmentId}.sealed`), "sealed", { mode: 0o600 });
    vi.advanceTimersByTime(DAY);
    expect(["one", "two", "three"].map(account => readdirSync(at(account)))).toEqual([[], [expect.stringMatching(/^b/)], []]);
  });

  it("are looked for without making a folder where nobody ever used another computer", () => {
    const empty = mkdtempSync(join(tmpdir(), "zeros-no-files-"));
    vi.stubEnv("TMPDIR", empty);
    vi.useFakeTimers({ toFake: ["setInterval"] });
    tidyMessageFiles();
    left({ signedOut: "one" });
    left({ held: [] });
    expect(readdirSync(empty)).toEqual([]);
  });
});

describe("remote_hosts_* arguments", () => {
  it("refuses malformed requests before admission: nothing is defaulted, and params use the host's schemas", async () => {
    const state = entitledService();
    const answer = { destination: { hostId: HOST, workspaceId: WORKSPACE }, requestId: CHAT, resolverEpoch: 1, turnId: CHAT, kind: "permission" };
    const invalid: Array<[typeof remoteHostsRead, unknown]> = [
      [remoteHostsFeature, { enabled: "yes" }],
      [remoteHostsFeature, { enabled: true, extra: 1 }],
      [remoteHostsList, { hostId: HOST }],
      [remoteHostsMacAccess, { action: "enable", approved: true }],
      [remoteHostsMacAccess, { action: "select", selection: ["local"] }],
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
      ...[
        { do: "send" }, { do: "list", operationId: CHAT }, { do: "cancel" }, { do: "retry", operationId: "../x" },
        { do: "save", operationId: CHAT }, { do: "save", operationId: CHAT, text: "" }, { do: "save", operationId: CHAT, text: "go", modeId: "any" }, { do: "save", operationId: CHAT, text: "go", modelId: "opus", speed: "slow" },
        { do: "save", operationId: CHAT, text: "go", modelId: "opus", effort: "very hard" },
        { do: "save", operationId: CHAT, text: "go", sender: { accountId: CHAT } },
        { do: "change", operationId: CHAT }, { do: "change", operationId: CHAT, text: "go", replaces: CHAT }, { do: "change", operationId: CHAT, text: "", files: [] }, { do: "change", operationId: CHAT, text: "go", files: [FILE, FILE] }, { do: "steer", operationId: CHAT }, { do: "steer", operationId: CHAT, turnId: "../x" },
        // Nothing at all, a file whose name is a path, one named twice, and one with its content.
        { do: "save", operationId: CHAT, text: "", files: [] }, { do: "save", operationId: CHAT, text: "go", files: [{ ...FILE, name: "../a.png" }] },
        { do: "save", operationId: CHAT, text: "go", files: [FILE, FILE] }, { do: "save", operationId: CHAT, text: "go", files: [{ ...FILE, base64: "AAAA" }] },
        { do: "keep-draft", text: "go", files: [{ ...FILE, attachmentId: "a.png" }] },
      ].map((action): [typeof remoteHostsRead, unknown] => [remoteHostsPrompts, { hostId: HOST, workspaceId: destination.workspaceId, chatId: CHAT, action }]),
      [remoteHostsDisconnect, { hostId: "studio" }],
      [remoteHostsDisconnect, { hostId: HOST, forget: true }],
      [remoteHostsPrompts, { hostId: HOST, workspaceId: "/etc", chatId: CHAT, action: { do: "list" } }],
      ...[
        { do: "keep" }, { do: "keep", on: "yes" }, { do: "clear", hostId: HOST }, { do: "read", hostId: HOST, workspaceId: "../x", chatId: CHAT },
        { do: "read", hostId: HOST, workspaceId: WORKSPACE, chatId: CHAT, path: "/etc" },
        { do: "save", hostId: HOST, workspaceId: WORKSPACE, chatId: CHAT, accessRevision: "1", bindingGeneration: 1 },
        { do: "save", hostId: HOST, workspaceId: WORKSPACE, chatId: CHAT, accessRevision: "1", bindingGeneration: 0, page: { rows: [], hasOlder: false } },
      ].map((args): [typeof remoteHostsRead, unknown] => [remoteHostsHistory, args]),
      [remoteHostsLocalDevices, { hostId: HOST }],
      [remoteHostsLocalDevices, { controllerId: HOST, consent: "full-terminal", allowed: true }],
      [remoteHostsLocalDevices, { key: "a".repeat(64), consent: "untracked-files", allowed: true, account: "owner" }],
      [remoteHostsOperate, { hostId: HOST, operation: "workspace.create", destination: repository }],
      [remoteHostsOperate, { hostId: HOST, operation: "workspace.create", destination: repository, params: null }],
      [remoteHostsOperate, { hostId: HOST, operation: "workspace.create", destination: repository, params: { prompt: 5 } }],
      [remoteHostsOperate, { hostId: HOST, operation: "workspace.create", destination, params: {} }],
      [remoteHostsOperate, { hostId: HOST, operation: "AGENT_PROMPT", destination: repository, params: { chatId: CHAT, prompt: "hi" } }],
      [remoteHostsOperate, { hostId: HOST, operation: "workspace.delete", destination, params: {} }],
      [remoteHostsOperate, { hostId: HOST, operation: "workspace.create", destination: repository, params: {}, ssh: "owner@studio" }],
      [remoteHostsOperate, { hostId: HOST, operation: "repository.prepare", destination: repository, params: { source: "https://git.example/web" } }],
      [remoteHostsOperate, { hostId: HOST, operation: "repository.prepare", destination, params: { source: "https://git.example/web" } }],
      [remoteHostsOperate, { hostId: HOST, operation: "repository.prepare", destination: { kind: "host", hostId: HOST }, params: { source: "https://user:pass@git.example/web" } }],
      [remoteHostsOperate, { hostId: HOST, operation: "workspace.create", destination: { kind: "host", hostId: HOST }, params: {} }],
      [remoteHostsAnswer, { hostId: HOST, answer: {}, response: { decision: "allow" } }],
      [remoteHostsAnswer, { hostId: HOST, answer: { ...answer, kind: "other" }, response: { decision: "allow" } }],
      [remoteHostsAnswer, { hostId: HOST, answer, response: { decision: "maybe" } }],
      [remoteHostsAnswer, { hostId: HOST, answer, response: null }],
      [remoteHostsAnswer, { hostId: HOST, answer, response: { decision: "allow" }, cwd: "/" }],
      [remoteHostsHandout, { askId: "../x", yes: true }],
      [remoteHostsHandout, { askId: CHAT, yes: "yes" }],
      [remoteHostsHandout, { askId: CHAT, yes: true, draft: { text: "other work" } }],
      // Only main speaks to a computer about work that it hands on.
      [remoteHostsRead, { hostId: HOST, operation: "handout.open", destination: { kind: "host", hostId: HOST }, params: {} }],
      [remoteHostsRead, { hostId: HOST, operation: "handout.press", destination: { kind: "host", hostId: HOST }, params: { askId: CHAT, yes: true } }],
      [remoteHostsRead, { hostId: HOST, operation: "agent.handoverState", destination: { kind: "host", hostId: HOST }, params: { handoverId: CHAT, from: HOST, known: null, waitMs: 0 } }],
      [remoteHostsRead, { hostId: HOST, operation: "agent.handoverStop", destination: { kind: "host", hostId: HOST }, params: { handoverId: CHAT, from: HOST } }],
      // And only main opens pages there.
      [remoteHostsRead, { hostId: HOST, operation: "previews.open", destination: { kind: "host", hostId: HOST }, params: { version: 1 } }],
      // A prompt with a file is refused whole, never sent without it.
      [remoteHostsPrompts, { hostId: HOST, workspaceId: destination.workspaceId, chatId: CHAT, action: { do: "save", operationId: CHAT, text: "look", attachments: [{ path: "a.png" }] } }],
      [remoteHostsOperate, { hostId: HOST, operation: "AGENT_PROMPT", destination, params: { chatId: CHAT, prompt: "look", attachments: [{ path: "a.png" }] } }],
    ];
    for (const [handler, args] of invalid)
      await expect(async () => handler(args as Record<string, unknown>, from(app)), JSON.stringify(args)).rejects.toThrow("Invalid remote host request");
    // Nothing reached admission: no owner was set, no controller built, nothing connected.
    expect(state).toEqual({ connects: 0, built: 0 });
    expect(await remoteHostsList({}, from(app))).toEqual({ enabled: false, hosts: [] });
  });

  it("has the rule for every command where the rehearsals find it", async () => {
    const { listCommandNames } = await import("../../router");
    const { checkArguments } = await import("../../../remote-hosts/__tests__/fixtures/main-arguments");
    expect(Object.keys(REMOTE_HOSTS_ARGS).sort()).toEqual(listCommandNames().filter(name => name.startsWith("remote_hosts_")).sort());
    expect(() => checkArguments("remote_hosts_consent_answer", { id: HOST, allowed: true })).not.toThrow();
    expect(() => checkArguments("remote_hosts_consent_answer", { id: HOST })).toThrow("Invalid remote host request");
    expect(() => checkArguments("remote_hosts_new", {})).toThrow("no entry");
  });

  it("lets a window name the project of a fetch or push, and never the intent only main may sign", async () => {
    const sha = "a".repeat(40), intent = { payload: "{}", deviceKey: "k", signature: "s" };
    const ask = (operation: string, params: object) => remoteHostsOperate({ hostId: HOST, operation, destination, params }, from(app));
    // Push fetches first when it does not know GitHub's side, and Pull always does.
    for (const [operation, params] of [["git.fetch", { project: "acme/web" }], ["git.fetch", {}],
      ["git.push", { project: "acme/web", expectedHead: sha, expectedRemote: null }]] as const)
      expect(await ask(operation, params), operation).toMatchObject({ ok: false, reason: "feature-off" });
    for (const params of [{ project: "acme/web", intent }, { intent }, { project: "https://git.example/acme/web" }, { project: "acme/web", force: true }])
      await expect(async () => ask("git.fetch", params), JSON.stringify(params)).rejects.toThrow("Invalid remote host request");
  });

  it("accepts inventory only as a host read, with admission still required", async () => {
    const read = { hostId: HOST, operation: "agents.list", params: { refresh: true, models: true } };
    expect(await remoteHostsRead(read, from(app))).toEqual({ ok: false, reason: "feature-off" });
    await expect(async () => remoteHostsRead({ ...read, destination }, from(app))).rejects.toThrow("Invalid remote host request");
  });

  it("asks a host what it supports only of the host itself, with admission still required", async () => {
    const read = { hostId: HOST, operation: "session.operations", params: {} };
    expect(await remoteHostsRead(read, from(app))).toEqual({ ok: false, reason: "feature-off" });
    for (const other of [{ ...read, destination }, { ...read, params: { all: true } }, { ...read, hostId: "x" }])
      await expect(async () => remoteHostsRead(other, from(app))).rejects.toThrow("Invalid remote host request");
  });

  it("accepts a computer's agents only on the host itself, as reads and as changes", async () => {
    const hostId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", here = { kind: "host", hostId }, there = { kind: "workspace", hostId, workspaceId: hostId };
    const read = REMOTE_HOSTS_ARGS.remote_hosts_read!, operate = REMOTE_HOSTS_ARGS.remote_hosts_operate!;
    expect(read.safeParse({ hostId, operation: "hostAgents.list", destination: here, params: {} }).success).toBe(true);
    expect(operate.safeParse({ hostId, operation: "hostAgents.allow", destination: here, params: { provider: "codex", allowed: false } }).success).toBe(true);
    for (const destination of [there, undefined]) {
      expect(read.safeParse({ hostId, operation: "hostAgents.list", destination, params: {} }).success).toBe(false);
      expect(operate.safeParse({ hostId, operation: "hostAgents.allow", destination, params: { provider: "codex", allowed: false } }).success).toBe(false);
    }
    expect(read.safeParse({ hostId, operation: "agents.signIn", destination: here, params: { signInId: hostId } }).success).toBe(false);
  });

  it("accepts preparing a repository only on the host itself, with admission still required", async () => {
    const host = { kind: "host", hostId: HOST };
    for (const [operation, params] of [["repository.prepare", { source: "https://git.example/web" }], ["repository.cancelPrepare", { operationId: CHAT }]] as const)
      expect(await remoteHostsOperate({ hostId: HOST, operation, destination: host, params }, from(app))).toEqual({ ok: false, reason: "feature-off" });
  });

  it("lets a message and a half-written one name their files, also without a word", async () => {
    for (const action of [
      { do: "save", operationId: CHAT, text: "look", files: [FILE] }, { do: "save", operationId: CHAT, text: "", files: [FILE] },
      { do: "keep-draft", text: "", files: [FILE] }, { do: "keep-draft", text: "" },
    ]) expect(await remoteHostsPrompts({ hostId: HOST, workspaceId: WORKSPACE, chatId: CHAT, action }, from(app))).toEqual({ ok: false, reason: "feature-off" });
  });

  it("accepts well-formed requests in the host's shapes", async () => {
    entitledService();
    expect(await remoteHostsFeature({ enabled: true }, from(app))).toEqual({ enabled: true });
    expect(await remoteHostsConnect({ hostId: HOST }, from(app))).toEqual({ ok: true });
    expect(await remoteHostsPending({ hostId: HOST }, from(app))).toEqual({ ok: true, result: { requests: [] } });
    expect(await remoteHostsWatch({ hostIds: [HOST] }, from(app))).toEqual({ ok: true });
    expect(await remoteHostsWatch({ hostIds: [HOST] }, from(contents()))).toEqual({ ok: false, reason: "not-authorized" });
    expect(() => remoteHostsWatch({ hostIds: ["studio"] }, from(app))).toThrow("Invalid remote host request");
  });
});

describe("remote_hosts_* ownership", () => {
  it("production entitles no account that its server does not name: the feature stays off whatever the window asks", async () => {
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
    for (const listener of native.retired) listener({ accountId: "account-a", sessionId: "session-1" });
    expect(await remoteHostsList({}, from(app))).toEqual({ enabled: false, hosts: [] });
    expect(await remoteHostsFeature({ enabled: true }, from(app))).toEqual({ enabled: true });
    await Promise.all(native.signOut.map(listener => listener()));
    expect(await remoteHostsList({}, from(app))).toEqual({ enabled: false, hosts: [] });
    native.user = null;
    expect(await remoteHostsFeature({ enabled: true }, from(app))).toEqual({ enabled: false, reason: "not-authorized" });
  });
});

describe("remote_hosts_* committed documents", () => {
  it("the outgoing document cannot enable while its navigation runs, nor its late messages after the next one committed", async () => {
    const state = entitledService();
    expect(await remoteHostsFeature({ enabled: true }, from(app))).toEqual({ enabled: true });
    const outgoing = app.mainFrame;
    startNavigation(app);
    // The admission ended as the navigation started; the outgoing document still runs and asks again.
    expect(await remoteHostsList({}, from(app))).toEqual({ enabled: false, hosts: [] });
    expect(await remoteHostsFeature({ enabled: true }, from(app))).toEqual({ enabled: false, reason: "not-authorized" });
    expect(await remoteHostsConnect({ hostId: HOST }, from(app))).toEqual({ ok: false, reason: "feature-off" });
    commitNavigation(app);
    // A message the outgoing document sent, arriving after the commit, comes from its own frame: not the app window's now.
    expect(await remoteHostsFeature({ enabled: true }, from(app, outgoing))).toEqual({ enabled: false, reason: "not-authorized" });
    expect(await remoteHostsList({}, from(app))).toEqual({ enabled: false, hosts: [] });
    // The committed document asks for itself.
    expect(await remoteHostsFeature({ enabled: true }, from(app))).toEqual({ enabled: true });
    expect(await remoteHostsConnect({ hostId: HOST }, from(app, outgoing))).toEqual({ ok: false, reason: "not-authorized" });
    expect(await remoteHostsConnect({ hostId: HOST }, from(app))).toEqual({ ok: true });
    expect(state.connects).toBe(1);
  });

  it("a navigation that never commits leaves the same document, which must enable again", async () => {
    entitledService();
    expect(await remoteHostsFeature({ enabled: true }, from(app))).toEqual({ enabled: true });
    startNavigation(app);
    app.emit("did-stop-loading");
    expect(await remoteHostsList({}, from(app))).toEqual({ enabled: false, hosts: [] });
    expect(await remoteHostsFeature({ enabled: true }, from(app))).toEqual({ enabled: true });
    expect(await remoteHostsConnect({ hostId: HOST }, from(app))).toEqual({ ok: true });
  });

  it("a turn-on sent before a navigation that never committed is refused; the surviving document must ask again", async () => {
    lookups.may.set("account-a", true);
    let release!: () => void;
    lookups.hold = new Promise(resolve => (release = resolve));
    const before = remoteHostsFeature({ enabled: true }, from(app));
    startNavigation(app);
    app.emit("did-stop-loading");
    release();
    expect(await before).toEqual({ enabled: false, reason: "not-authorized" });
    expect(await remoteHostsList({}, from(app))).toEqual({ enabled: false, hosts: [] });
    expect(await remoteHostsFeature({ enabled: true }, from(app))).toEqual({ enabled: true });
  });
});

describe("remote_hosts_* account sessions", () => {
  it("signing out a parked account leaves the active owner connected", async () => {
    entitledService();
    expect(await remoteHostsFeature({ enabled: true }, from(app))).toEqual({ enabled: true });
    expect(await remoteHostsConnect({ hostId: HOST }, from(app))).toEqual({ ok: true });
    const sent = app.sent.length;
    for (const listener of native.retired) listener({ accountId: "account-b", sessionId: "session-9" });
    expect(await remoteHostsList({}, from(app))).toMatchObject({ enabled: true });
    expect(await remoteHostsPending({ hostId: HOST }, from(app))).toEqual({ ok: true, result: { requests: [] } });
    expect(app.sent.length).toBe(sent);
  });

  it("refuses re-admission while the owner's sign-out runs", async () => {
    entitledService(fixtureController(), ["session-1", "session-2"]);
    expect(await remoteHostsFeature({ enabled: true }, from(app))).toEqual({ enabled: true });
    await Promise.all(native.signOut.map(listener => listener()));
    expect(await remoteHostsList({}, from(app))).toEqual({ enabled: false, hosts: [] });
    // Main still holds the session until the sign-out clears it: the window cannot turn it back on meanwhile.
    expect(await remoteHostsFeature({ enabled: true }, from(app))).toEqual({ enabled: false, reason: "signing-out" });
    for (const listener of native.retired) listener({ accountId: "account-a", sessionId: "session-1" });
    native.user = null;
    for (const listener of native.changed) listener();
    // Signed in again: a new session of the same account is admitted.
    native.user = { accountId: "account-a", sessionId: "session-2" };
    for (const listener of native.changed) listener();
    expect(await remoteHostsFeature({ enabled: true }, from(app))).toEqual({ enabled: true });
  });

  it("a sign-out that failed with the session still held ends the block; the admission it ended stays ended", async () => {
    lookups.may.set("account-a", true);
    expect(await remoteHostsFeature({ enabled: true }, from(app))).toEqual({ enabled: true });
    await Promise.all(native.signOut.map(listener => listener()));
    expect(await remoteHostsFeature({ enabled: true }, from(app))).toEqual({ enabled: false, reason: "signing-out" });
    for (const listener of native.signOutFailed) listener();
    expect(await remoteHostsList({}, from(app))).toEqual({ enabled: false, hosts: [] });
    // Enabled again only by a fresh request (the sign-out forgot the role, which was read again before this).
    expect(await remoteHostsFeature({ enabled: true }, from(app))).toEqual({ enabled: true });
  });

  it("a failed sign-out of another session does not lift this session's block", async () => {
    lookups.may.set("account-a", true);
    expect(await remoteHostsFeature({ enabled: true }, from(app))).toEqual({ enabled: true });
    await Promise.all(native.signOut.map(listener => listener()));
    // Main moved to another session before the failure was reported: that session was never blocked, the old one stays blocked.
    native.user = { accountId: "account-a", sessionId: "session-2" };
    for (const listener of native.signOutFailed) listener();
    native.user = { accountId: "account-a", sessionId: "session-1" };
    expect(await remoteHostsFeature({ enabled: true }, from(app))).toEqual({ enabled: false, reason: "signing-out" });
  });
});

describe("remote_hosts_* entitlement", () => {
  it("reads what the server says once per account session, shared by concurrent requests, and never per command", async () => {
    lookups.may.set("account-a", true);
    let release!: () => void;
    lookups.hold = new Promise(resolve => (release = resolve));
    const first = remoteHostsFeature({ enabled: true }, from(app));
    const second = remoteHostsFeature({ enabled: true }, from(app));
    release();
    // One read for both; the newer request is the one that decides.
    expect(await first).toEqual({ enabled: false, reason: "superseded" });
    expect(await second).toEqual({ enabled: true });
    expect(lookups.count).toBe(1);
    // Production has no controller: an entitled account sees no hosts and reaches none.
    expect(await remoteHostsList({}, from(app))).toEqual({ enabled: true, hosts: [] });
    expect(await remoteHostsConnect({ hostId: HOST }, from(app))).toEqual({ ok: false, reason: "not-available" });
    expect(await remoteHostsFeature({ enabled: false }, from(app))).toEqual({ enabled: false });
    expect(await remoteHostsFeature({ enabled: true }, from(app))).toEqual({ enabled: true });
    expect(lookups.count).toBe(1);
  });

  it("forgets the role on a session change and an authorization change, and ends an owner that lost it", async () => {
    lookups.may.set("account-a", true);
    expect(await remoteHostsFeature({ enabled: true }, from(app))).toEqual({ enabled: true });
    native.user = { accountId: "account-a", sessionId: "session-2" };
    for (const listener of native.changed) listener();
    expect(app.sent.at(-1)).toEqual({ name: "remote-hosts", payload: { kind: "hosts", enabled: false, hosts: [] } });
    expect(await remoteHostsFeature({ enabled: true }, from(app))).toEqual({ enabled: true });
    expect(lookups.count).toBe(2);
    // Still entitled after an authorization change: the owner keeps the feature.
    await remoteHostsAuthorizationChanged();
    expect(lookups.count).toBe(3);
    expect(await remoteHostsList({}, from(app))).toMatchObject({ enabled: true });
    // The role was taken away.
    lookups.may.set("account-a", false);
    await remoteHostsAuthorizationChanged();
    expect(await remoteHostsList({}, from(app))).toEqual({ enabled: false, hosts: [] });
    expect(await remoteHostsFeature({ enabled: true }, from(app))).toEqual({ enabled: false, reason: "not-entitled" });
  });

  it("a read that fails after an authorization change is retried while commands stay held; a later yes keeps the owner", async () => {
    remoteHostsForTests.setAuthorizationRetryDelays([0, 0]);
    lookups.may.set("account-a", true);
    const state = entitledServiceOverEntitlements();
    expect(await remoteHostsFeature({ enabled: true }, from(app))).toEqual({ enabled: true });
    expect(await remoteHostsConnect({ hostId: HOST }, from(app))).toEqual({ ok: true });
    // The first two reads fail; the third answers.
    lookups.failures = 2;
    let release!: () => void;
    lookups.hold = new Promise(resolve => (release = resolve));
    const count = lookups.count;
    const change = remoteHostsAuthorizationChanged();
    // Held while the role is unknown: the list is "revalidating", not empty, and commands are refused.
    expect(await remoteHostsList({}, from(app))).toEqual({ enabled: true, revalidating: true, hosts: [] });
    expect(await remoteHostsPending({ hostId: HOST }, from(app))).toEqual({ ok: false, reason: "revalidating" });
    release();
    await change;
    expect(lookups.count).toBe(count + 3);
    expect(await remoteHostsList({}, from(app))).toMatchObject({ enabled: true });
    expect(await remoteHostsPending({ hostId: HOST }, from(app))).toEqual({ ok: true, result: { requests: [] } });
    expect(state.connects).toBe(1);
  });

  it("ends the admission once every retry of a failed read failed", async () => {
    remoteHostsForTests.setAuthorizationRetryDelays([0]);
    lookups.may.set("account-a", true);
    entitledServiceOverEntitlements();
    expect(await remoteHostsFeature({ enabled: true }, from(app))).toEqual({ enabled: true });
    lookups.fail = true;
    const count = lookups.count;
    await remoteHostsAuthorizationChanged();
    expect(lookups.count).toBe(count + 2);
    expect(await remoteHostsList({}, from(app))).toEqual({ enabled: false, hosts: [] });
  });

  it("learns nothing from a read that answered for another account, with A still signed in", async () => {
    lookups.may.set("account-a", true);
    lookups.may.set("account-b", true);
    // A stays signed in, but the read answers for account B, which may: nothing is learned for A.
    lookups.answerAs = "account-b";
    expect(await remoteHostsFeature({ enabled: true }, from(app))).toEqual({ enabled: false, reason: "entitlement-unknown" });
    expect(await remoteHostsList({}, from(app))).toEqual({ enabled: false, hosts: [] });
    // A fresh read that answers for A decides.
    lookups.answerAs = null;
    const count = lookups.count;
    expect(await remoteHostsFeature({ enabled: true }, from(app))).toEqual({ enabled: true });
    expect(lookups.count).toBe(count + 1);
  });

  it("fails closed when the read fails, says the role is unknown (not a no), and a fresh read can enable", async () => {
    lookups.may.set("account-a", true);
    lookups.fail = true;
    expect(await remoteHostsFeature({ enabled: true }, from(app))).toEqual({ enabled: false, reason: "entitlement-unknown" });
    expect(await remoteHostsList({}, from(app))).toEqual({ enabled: false, hosts: [] });
    lookups.fail = false;
    expect(await remoteHostsFeature({ enabled: true }, from(app))).toEqual({ enabled: true });
    // A read that says nothing is a no.
    expect(await remoteHostsFeature({ enabled: false }, from(app))).toEqual({ enabled: false });
    lookups.may.set("account-a", false);
    await remoteHostsAuthorizationChanged();
    expect(await remoteHostsFeature({ enabled: true }, from(app))).toEqual({ enabled: false, reason: "not-entitled" });
    native.user = null;
    expect(await remoteHostsFeature({ enabled: true }, from(app))).toEqual({ enabled: false, reason: "not-authorized" });
  });

  it("a gate-off while a turn-on waits for the role supersedes it; an immediate re-enable shares the read and wins", async () => {
    lookups.may.set("account-a", true);
    let release!: () => void;
    lookups.hold = new Promise(resolve => (release = resolve));
    const first = remoteHostsFeature({ enabled: true }, from(app));
    expect(await remoteHostsFeature({ enabled: false }, from(app))).toEqual({ enabled: false });
    release();
    expect(await first).toEqual({ enabled: false, reason: "superseded" });
    expect(await remoteHostsList({}, from(app))).toEqual({ enabled: false, hosts: [] });
    // Again, with a re-enable right after the gate-off: the newest request decides, over the one shared read.
    await remoteHostsAuthorizationChanged();
    const count = lookups.count;
    lookups.hold = new Promise(resolve => (release = resolve));
    const held = remoteHostsFeature({ enabled: true }, from(app));
    expect(await remoteHostsFeature({ enabled: false }, from(app))).toEqual({ enabled: false });
    const again = remoteHostsFeature({ enabled: true }, from(app));
    release();
    expect(await held).toEqual({ enabled: false, reason: "superseded" });
    expect(await again).toEqual({ enabled: true });
    expect(lookups.count).toBe(count + 1);
  });

  it("with the feature off, an authorization change forgets the role without reading it", async () => {
    lookups.may.set("account-a", true);
    await remoteHostsAuthorizationChanged();
    expect(lookups.count).toBe(0);
    expect(await remoteHostsFeature({ enabled: true }, from(app))).toEqual({ enabled: true });
    expect(await remoteHostsFeature({ enabled: false }, from(app))).toEqual({ enabled: false });
    await remoteHostsAuthorizationChanged();
    expect(lookups.count).toBe(1);
    // Forgotten: the next turn-on reads it afresh.
    expect(await remoteHostsFeature({ enabled: true }, from(app))).toEqual({ enabled: true });
    expect(lookups.count).toBe(2);
  });

  it("stops the owner's commands at once while the role is read again, and only the newest read decides", async () => {
    // Each read waits for the test to answer it, with the role as of that answer.
    const reads: Array<(may: boolean) => void> = [];
    remoteHostsForTests.setEntitlements(new RemoteHostsEntitlements({
      lookup: () => new Promise(resolve => reads.push(remoteMachines => resolve({ accountId: "account-a", remoteMachines }))),
      api: () => "https://control-plane.test",
    }));
    const enabling = remoteHostsFeature({ enabled: true }, from(app));
    reads[0]!(true);
    expect(await enabling).toEqual({ enabled: true });
    // The production service has no controller: "not-available" means a command got past the suspension.
    expect(await remoteHostsConnect({ hostId: HOST }, from(app))).toEqual({ ok: false, reason: "not-available" });

    // A delayed older read must not decide: it says the role is still there, the newer one says it was taken away.
    const older = remoteHostsAuthorizationChanged();
    expect(await remoteHostsConnect({ hostId: HOST }, from(app))).toEqual({ ok: false, reason: "revalidating" });
    const newer = remoteHostsAuthorizationChanged();
    reads[1]!(true);
    await older;
    expect(await remoteHostsConnect({ hostId: HOST }, from(app))).toEqual({ ok: false, reason: "revalidating" });
    reads[2]!(false);
    await newer;
    expect(app.sent.at(-1)).toEqual({ name: "remote-hosts", payload: { kind: "hosts", enabled: false, hosts: [] } });
    expect(await remoteHostsConnect({ hostId: HOST }, from(app))).toEqual({ ok: false, reason: "feature-off" });

    // The other order: the newer read answers first and keeps the role; the older one's downgrade arrives late and is ignored.
    // The role is given back; with the feature off, that change is only forgotten, never read.
    await remoteHostsAuthorizationChanged();
    expect(reads).toHaveLength(3);
    const again = remoteHostsFeature({ enabled: true }, from(app));
    reads[3]!(true);
    expect(await again).toEqual({ enabled: true });
    const late = remoteHostsAuthorizationChanged();
    const current = remoteHostsAuthorizationChanged();
    reads[5]!(true);
    await current;
    expect(await remoteHostsConnect({ hostId: HOST }, from(app))).toEqual({ ok: false, reason: "not-available" });
    reads[4]!(false);
    await late;
    expect(await remoteHostsList({}, from(app))).toMatchObject({ enabled: true });
  });

  it("a parked account retiring while the owner's role is read again leaves that read, and the admission, standing", async () => {
    const reads: Array<(may: boolean) => void> = [];
    remoteHostsForTests.setEntitlements(new RemoteHostsEntitlements({
      lookup: () => new Promise(resolve => reads.push(remoteMachines => resolve({ accountId: "account-a", remoteMachines }))),
      api: () => "https://control-plane.test",
    }));
    const enabling = remoteHostsFeature({ enabled: true }, from(app));
    reads[0]!(true);
    expect(await enabling).toEqual({ enabled: true });
    const revalidating = remoteHostsAuthorizationChanged();
    expect(await remoteHostsConnect({ hostId: HOST }, from(app))).toEqual({ ok: false, reason: "revalidating" });
    // Account B, parked, is signed out while A's read is out.
    for (const listener of native.retired) listener({ accountId: "account-b", sessionId: "session-9" });
    reads[1]!(true);
    await revalidating;
    expect(reads).toHaveLength(2);
    expect(await remoteHostsList({}, from(app))).toMatchObject({ enabled: true });
    // Past the suspension: the production service has no controller.
    expect(await remoteHostsConnect({ hostId: HOST }, from(app))).toEqual({ ok: false, reason: "not-available" });
    // The owner's own session retiring still forgets its role and ends the admission.
    for (const listener of native.retired) listener({ accountId: "account-a", sessionId: "session-1" });
    expect(await remoteHostsList({}, from(app))).toEqual({ enabled: false, hosts: [] });
  });

  it("treats the security monitor's authorization event and a changed reconciliation snapshot as authorization changes", () => {
    expect(remoteHostsAuthorizationSignal("auth-security-event", { kind: "account.authorization_changed" })).toBe(true);
    // The reconciliation found the account's revision moved: an event the stream missed is recovered here.
    expect(remoteHostsAuthorizationSignal("auth-security-event", { kind: "snapshot.changed", organizationId: null, accountRevisionChanged: true }))
      .toBe(true);
    // Only organization or workspace data moved: no role read and no interruption.
    expect(remoteHostsAuthorizationSignal("auth-security-event", { kind: "snapshot.changed", organizationId: null, accountRevisionChanged: false }))
      .toBe(false);
    expect(remoteHostsAuthorizationSignal("auth-security-event", { kind: "snapshot.changed", organizationId: null })).toBe(false);
    expect(remoteHostsAuthorizationSignal("auth-security-event", { kind: "workspace.data_changed" })).toBe(false);
    expect(remoteHostsAuthorizationSignal("account-stream", { kind: "account.authorization_changed" })).toBe(false);
    expect(remoteHostsAuthorizationSignal("auth-security-event", null)).toBe(false);
  });

  it("accepts the Local development fixture only in the Local development launch", () => {
    expect(() => installRemoteHostsLocalFixture({
      identity: { account: "local", session: "local" }, authorizer: { entitled: () => true }, controller: () => null,
    })).toThrow("Remote host fixtures run only in the Local development launch.");
  });
});

describe("remote_hosts_* Add a Mac", () => {
  const PIN = testHostKey();
  const SSH = { user: "owner", host: "studio.local", port: 22, identityFile: "/Users/owner/.ssh/zeros_controller_ed25519.pub" };
  const PAIR = { ssh: SSH, sshPin: PIN, controllerName: "Studio Mac" };
  const ALIAS = "zeros-00000000-0000-4000-8000-000000000009";

  /** A fixture controller whose pairing waits until the test answers it. */
  function pairingService(discoverLocalProfile: () => string | null = () => null) {
    const calls = { pairs: [] as unknown[], forgot: [] as string[], abandoned: [] as string[], recovered: [] as string[] };
    const controller = {
      paired: () => [fakePairedHost(HOST, { web: ["read"] })],
      repositoryLabels: () => ({}),
      status: () => ({ paired: true, connected: false, reading: null }),
      pendingPairings: () => [],
      pendingRelayPairings: () => [],
      discoverLocalProfile,
      pair: (input: unknown) => {
        calls.pairs.push(input);
        return new Promise(() => {});
      },
      recoverPairing: async (alias: string) => {
        calls.recovered.push(alias);
        return { ok: false, reason: "not-pending" };
      },
      abandonPairing: (alias: string) => {
        calls.abandoned.push(alias);
        return false;
      },
      forget: (hostId: string) => void calls.forgot.push(hostId),
      clearFiles: () => {},
      shutdown: () => {},
      noAccess: fakeReconnects(), addedAgain: fakeReconnects(), takenOff: fakeReconnects(), endings: fakeEndings(), reconnects: fakeReconnects(), overdue: fakeOverdue(),
    } as unknown as RemoteHostController;
    setRemoteHostsServiceForTests(new RemoteHostsService({
      controller: () => controller,
      authorizer: { entitled: identity => identity.account === "account-a" },
      identity: remoteHostsForTests.identity,
      emit: remoteHostsForTests.sendToOwner,
    }));
    return calls;
  }

  it("discovers a Local profile only for the enabled owner and pairs against the exact selected ID", async () => {
    const discover = vi.fn((): string | null => HOST);
    const calls = pairingService(discover);
    const request = { carrier: "local", discover: true, controllerName: "Desktop" };
    expect(await remoteHostsPair(request, from(app))).toEqual({ ok: false, reason: "feature-off" });
    await remoteHostsFeature({ enabled: true }, from(app));
    expect(await remoteHostsPair(request, from(contents()))).toMatchObject({ ok: false });
    for (const extra of [{ profileId: HOST }, { path: "/tmp/host" }, { socket: "/tmp/socket" }, { discover: false }])
      await expect(async () => remoteHostsPair({ ...request, ...extra }, from(app))).rejects.toThrow("Invalid remote host request");
    expect(discover).not.toHaveBeenCalled();
    expect(calls.pairs).toEqual([]);
    discover.mockReturnValueOnce(null);
    expect(await remoteHostsPair(request, from(app))).toEqual({ ok: false, reason: "profile-required" });
    expect(calls.pairs).toEqual([]);
    const result = await remoteHostsPair(request, from(app));
    expect(result).toMatchObject({ ok: true });
    expect(JSON.stringify(result)).not.toContain(HOST);
    expect(calls.pairs).toMatchObject([{ carrier: "local", profileId: HOST, controllerName: "Desktop" }]);
    expect(discover).toHaveBeenCalledTimes(2);
  });

  it("accepts an explicit profile ID for same-machine pairing with the same owner gate", async () => {
    const calls = pairingService();
    const request = { carrier: "local", profileId: HOST, controllerName: "Desktop" };
    expect(await remoteHostsPair(request, from(app))).toEqual({ ok: false, reason: "feature-off" });
    await remoteHostsFeature({ enabled: true }, from(app));
    for (const extra of [{ profileId: "/tmp/profile" }, { path: "/tmp/profile" }, { ssh: SSH }, { socket: "controller.sock" }])
      await expect(async () => remoteHostsPair({ ...request, ...extra }, from(app))).rejects.toThrow("Invalid remote host request");
    expect(calls.pairs).toHaveLength(0);
    expect(await remoteHostsPair(request, from(app))).toMatchObject({ ok: true });
    expect(calls.pairs).toMatchObject([request]);
  });

  it("refuses malformed pairing requests before admission: SSH values that could read as options, keys that are not keys", async () => {
    const calls = pairingService();
    await remoteHostsFeature({ enabled: true }, from(app));
    const invalid: Array<[typeof remoteHostsPair, unknown]> = [
      [remoteHostsPair, { ...PAIR, ssh: { ...SSH, host: "-oProxyCommand=sh" } }],
      [remoteHostsPair, { ...PAIR, ssh: { ...SSH, host: "studio.local studio2" } }],
      [remoteHostsPair, { ...PAIR, ssh: { ...SSH, user: "-l" } }],
      [remoteHostsPair, { ...PAIR, ssh: { ...SSH, port: 0 } }],
      [remoteHostsPair, { ...PAIR, ssh: { ...SSH, port: "22" } }],
      [remoteHostsPair, { ...PAIR, ssh: { ...SSH, identityFile: "/Users/owner/.ssh/id_ed25519" } }],
      [remoteHostsPair, { ...PAIR, ssh: { ...SSH, identityFile: "relative.pub" } }],
      [remoteHostsPair, { ...PAIR, ssh: { ...SSH, proxyCommand: "sh" } }],
      [remoteHostsPair, { ...PAIR, sshPin: { algorithm: "ssh-rsa", key: PIN.key } }],
      [remoteHostsPair, { ...PAIR, sshPin: { algorithm: PIN.algorithm, key: PIN.key.slice(0, 40) } }],
      [remoteHostsPair, { ...PAIR, controllerName: "" }],
      [remoteHostsPair, { ...PAIR, controllerName: "Studio\nMac" }],
      [remoteHostsPair, { ...PAIR, extra: 1 }],
      [remoteHostsPair, { carrier: "relay", resume: ALIAS, controllerName: "Studio Mac" }],
      [remoteHostsPairAnswer, { pairingId: CHAT, go: "yes" }],
      [remoteHostsPairAnswer, { pairingId: "not-an-id", go: true }],
      [remoteHostsPairCancel, {}],
      [remoteHostsPairings, { all: true }],
      [remoteHostsPairRecover, { alias: "studio", controllerId: CHAT }],
      [remoteHostsPairRecover, { alias: ALIAS, controllerId: "x" }],
      [remoteHostsPairAbandon, { alias: "../keys" }],
      [remoteHostsForget, { hostId: "studio.local" }],
      [remoteHostsSshScan, { host: "--", port: 22 }],
      [remoteHostsSshScan, { host: "studio.local" }],
      [remoteHostsSshIdentity, { identityFile: "/Users/owner/.ssh/id_ed25519" }],
    ];
    for (const [handler, args] of invalid)
      await expect(async () => handler(args as Record<string, unknown>, from(app)), JSON.stringify(args)).rejects.toThrow("Invalid remote host request");
    expect(calls).toEqual({ pairs: [], forgot: [], abandoned: [], recovered: [] });
  });

  it("accepts well-formed requests from the owner only, and the starting document alone may answer", async () => {
    const calls = pairingService();
    const second = contents();
    expect(await remoteHostsPair(PAIR, from(app))).toEqual({ ok: false, reason: "feature-off" });
    expect(await remoteHostsFeature({ enabled: true }, from(app))).toEqual({ enabled: true });
    expect(await remoteHostsPair(PAIR, from(second))).toEqual({ ok: false, reason: "not-authorized" });
    const started = await remoteHostsPair(PAIR, from(app)) as { ok: boolean; pairingId: string };
    expect(started).toEqual({ ok: true, pairingId: expect.any(String) });
    expect(calls.pairs).toHaveLength(1);
    expect(await remoteHostsPairAnswer({ pairingId: started.pairingId, go: true }, from(second))).toEqual({ ok: false, reason: "not-authorized" });
    expect(await remoteHostsPairAnswer({ pairingId: started.pairingId, go: true }, from(app))).toEqual({ ok: false, reason: "not-asked" });
    expect(await remoteHostsPairings({}, from(app))).toEqual({
      ok: true, result: { active: [{ pairingId: started.pairingId, progress: { step: "connecting" } }], pending: [] },
    });
    expect(await remoteHostsPairCancel({ pairingId: started.pairingId }, from(app))).toEqual({ ok: true });
    expect(await remoteHostsPairRecover({ alias: ALIAS, controllerId: CHAT }, from(app))).toEqual({ ok: false, reason: "not-pending" });
    expect(await remoteHostsPairAbandon({ alias: ALIAS }, from(app))).toEqual({ ok: false, reason: "not-pending" });
    expect(await remoteHostsForget({ hostId: HOST }, from(second))).toEqual({ ok: false, reason: "not-authorized" });
    expect(await remoteHostsForget({ hostId: HOST }, from(app))).toEqual({ ok: true });
    expect(calls.forgot).toEqual([HOST]);
    // A reload ends the admission: the new document answers nothing of the old one's pairing.
    reload(app);
    expect(await remoteHostsPairAnswer({ pairingId: started.pairingId, go: true }, from(app))).toEqual({ ok: false, reason: "feature-off" });
  });

  it("production has no controller: pairing, scanning and the SSH identity are not available even to an entitled owner", async () => {
    setRemoteHostsServiceForTests(new RemoteHostsService({
      controller: () => null, authorizer: { entitled: () => true }, identity: remoteHostsForTests.identity, emit: remoteHostsForTests.sendToOwner,
      scanSshHost: async () => {
        throw new Error("no scan may run");
      },
    }));
    expect(await remoteHostsFeature({ enabled: true }, from(app))).toEqual({ enabled: true });
    expect(await remoteHostsPair(PAIR, from(app))).toEqual({ ok: false, reason: "not-available" });
    expect(await remoteHostsSshScan({ host: "studio.local", port: 22 }, from(app))).toEqual({ ok: false, reason: "not-available" });
    expect(await remoteHostsSshIdentity({ identityFile: SSH.identityFile }, from(app))).toEqual({ ok: false, reason: "not-available" });
    expect(await remoteHostsPairings({}, from(app))).toEqual({ ok: false, reason: "not-available" });
  });
});
