// The Electron-main side of remote workspaces (gate 2.5): main decides who
// may use it (the app window's current document, for the account main holds,
// when its authorizer entitles that account), binds every command and event
// to that owner, ends all connection work when the owner is invalidated or
// the gate goes off, connects only on an explicit Connect, and keeps nothing
// a host sends for a second read.

import { randomUUID } from "node:crypto";
import { readdirSync, rmSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FULL, HOST, START, repoDestination, settle, startHarness, tempDir, uuid, workspaceDestination, type Harness,
} from "../../../src/engine/transport/__tests__/remote-host-fixtures";
import {
  denyRemoteHosts, RemoteHostsService, type RemoteHostsCaller, type RemoteHostsEvent, type RemoteHostsIdentity, type RemoteHostsOwner,
} from "../service";
import type { ConnectOptions, RemoteHostController, RemoteHostSession } from "../controller";
import { pairWithHarness, socketCarrier, testController, type CarrierScript, type TestController } from "./controller-fixtures";
import { fakePairedHost, fakeOverdue, fakeEndings, fakeReconnects } from "./fake-host";
import { createWorkspaceStorage, forgetSaved } from "../workspace-storage";
import { accountControllerRoot } from "../controller-identity";

type Frame = Record<string, unknown>;

const A = { account: "account-a", session: "session-1" };
const B = { account: "account-b", session: "session-1" };
const OWNER: RemoteHostsCaller = { contents: 1, document: 0, appWindow: true };
/** The same window after a reload: same contents, a new document. */
const RELOADED: RemoteHostsCaller = { contents: 1, document: 1, appWindow: true };
/** Another window: not the app's own window, as main identifies it. */
const SECOND: RemoteHostsCaller = { contents: 2, document: 0, appWindow: false };

const harnesses: Harness[] = [];
const sessions: RemoteHostSession[] = [];
/** Host and controller folders this suite made, removed once their resources are closed, also when a test failed. */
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

/** The service's current session for the host, to wrap a call or wait for its end. */
const sessionOf = (service: RemoteHostsService) => (service as unknown as { sessions: Map<string, RemoteHostSession> }).sessions.get(HOST)!;

async function until(check: () => boolean, what: string, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await settle(5);
  }
}

/** A fixture authorizer: entitles exactly the accounts it lists. */
const entitling = (...accounts: string[]) => ({ entitled: (identity: RemoteHostsIdentity) => accounts.includes(identity.account) });
const ownerOf = (caller: RemoteHostsCaller, identity: RemoteHostsIdentity) => ({ contents: caller.contents, document: caller.document, ...identity });

/** A paired controller over a device harness, with every frame it sends counted and results holdable. */
type SetupOptions = { expiresAt?: number; sessionCapabilities?: readonly ["agent-sessions"] | readonly [] | null; held?: Set<string> };
async function setup(options: SetupOptions = {}) {
  const hostDir = tempDir();
  roots.push(hostDir);
  const h = await startHarness(hostDir, { device: {}, sessionCapabilities: options.sessionCapabilities });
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
  // Each account's controller has its own folders in the same Electron profile; only account A paired.
  const c: TestController = await testController(carrier, { now, account: A.account });
  roots.push(c.dir);
  const host = await pairWithHarness(h, c, { web: FULL }, options.expiresAt);
  const other: TestController = await testController(carrier, { now, dir: c.dir, account: B.account, sealing: c.sealing });
  // Pairing used the carrier: what follows is counted from here.
  const opened = carrier.opened;
  sent.length = 0;
  const emitted: Array<{ owner: RemoteHostsOwner; event: RemoteHostsEvent }> = [];
  /** `probe` sees every identity read, which is how main checks the owner before it hands a result back. */
  const account = { key: A as RemoteHostsIdentity | null, probe: null as (() => void) | null };
  let built = 0;
  const builtFor: string[] = [];
  /** The accounts the authorizer entitles: a test takes one away to model a lost role. */
  const entitled = new Set([A.account, B.account]);
  const service = new RemoteHostsService({
    controller: id => {
      built += 1;
      builtFor.push(id);
      return id === A.account ? c.controller : id === B.account ? other.controller : null;
    },
    authorizer: { entitled: identity => entitled.has(identity.account) },
    identity: () => {
      account.probe?.();
      return account.key;
    },
    emit: (owner, event) => emitted.push({ owner, event }),
    now,
    // As main: whether it still holds a sign-in of the account, and the account's own folder in this profile.
    signedIn: id => options.held?.has(id) ?? true,
    forgetSaved: id => forgetSaved(accountControllerRoot(c.dir, id), id),
  });
  const events = () => emitted.map(entry => entry.event);
  return {
    h, c, other, host, carrier, sent, hold, emitted, events, account, service, entitled, builtFor, built: () => built, opened: () => carrier.opened - opened,
  };
}

const reads = (sent: Frame[], operation: string) =>
  sent.filter(frame => frame.type === "read" && (frame.request as Frame | undefined)?.operation === operation).length;

async function connectedService(options: SetupOptions = {}) {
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

describe("paired transcript delivery", () => {
  async function conversation(options: SetupOptions = {}) {
    const fixture = await connectedService(options);
    const { service, h } = fixture;
    const workspaceId = await workspace(service);
    const chatId = uuid(313), destination = workspaceDestination(workspaceId);
    expect(await service.operate(OWNER, HOST, "chats.upsert", destination, { chat: { chatId } })).toMatchObject({ ok: true });
    const turn = await service.operate(OWNER, HOST, "AGENT_PROMPT", destination, { chatId, prompt: "one" });
    const { turnId } = turn.result as { turnId: string };
    h.port.emit({ kind: "text", turnId, text: "answer" });
    h.port.emit({ kind: "done", turnId, stopReason: "end_turn" });
    fixture.sent.length = 0;
    const page = (before?: number) => service.read(OWNER, HOST, "messages.window", destination, {
      chatId, limit: 1, ...(before !== undefined && { before }),
    });
    return { ...fixture, workspaceId, chatId, page };
  }

  it.each([
    ["messages.window", "deleted"], ["chats.titleSeeds", "deleted"], ["chats.summariesForFolder", "deleted"],
    ["messages.window", "remapped"], ["chats.titleSeeds", "remapped"], ["chats.summariesForFolder", "remapped"],
  ])("drops a held %s when the binding is %s", async (operation, change) => {
    const { service, workspaceId, chatId, h, carrier, hold, sent, page } = await conversation();
    hold.type = "read";
    const pending = operation === "messages.window" ? page() :
      service.read(OWNER, HOST, operation, workspaceDestination(workspaceId), operation === "chats.titleSeeds" ? { chatIds: [chatId] } : {});
    await until(() => hold.held, "the history reply");
    expect(reads(sent, operation)).toBe(1);
    if (change === "deleted") h.port.chats.delete(chatId);
    else {
      const binding = h.bindings.get(workspaceId)!;
      h.bindings.remap(workspaceId, binding.generation, { repositoryId: "web", nativeWorkspaceId: binding.nativeWorkspaceId });
    }
    hold.type = null;
    carrier.release();
    expect(await pending).toEqual({ ok: false, reason: change === "deleted" ? "invalid-request" : "binding-changed" });
    expect(reads(sent, operation)).toBe(1);
  });

  it("does not let a delayed confirmation replace a newer repository observation", async () => {
    const { c, h, page, workspaceId } = await conversation();
    const gate = h.port.holdGets();
    const pending = page();
    await gate.entered;
    c.controller.learnWorkspaces(HOST, [], true);
    gate.release();
    expect(await pending).toEqual({ ok: false, reason: "binding-changed" });
    expect(c.controller.repositoryOf(HOST, workspaceId)).toBeUndefined();
  });

  it.each(["workspace.list", "workspace.get"])("rejects a delayed %s after a newer empty list", async operation => {
    const { c, service, h, workspaceId } = await conversation();
    const gate = h.port.holdGets();
    const pending = service.read(OWNER, HOST, operation,
      operation === "workspace.get" ? workspaceDestination(workspaceId) : undefined, {});
    await gate.entered;
    try {
      vi.spyOn(h.port, "getWorkspace").mockResolvedValueOnce(null);
      expect(await service.read(OWNER, HOST, "workspace.list", undefined, {}))
        .toEqual({ ok: true, result: { workspaces: [] } });
    } finally {
      gate.release();
    }
    expect(await pending).toEqual({ ok: false, reason: "binding-changed" });
    expect(c.controller.repositoryOf(HOST, workspaceId)).toBeUndefined();
  });

  it.each([
    { operation: "workspace.list", empty: true },
    { operation: "workspace.list", empty: false },
    { operation: "messages.window", empty: false },
  ])("checks $operation again after account revalidation (empty $empty)", async ({ operation, empty }) => {
    const { c, service, h, page, workspaceId } = await conversation();
    if (empty) vi.spyOn(h.port, "getWorkspace").mockResolvedValueOnce(null);
    const session = sessionOf(service);
    const read = session.read.bind(session);
    let token: number | null = null;
    session.read = async (...args) => {
      const result = await read(...args);
      if (args[0] === operation && result.ok) token = service.suspend();
      return result;
    };
    const pending = operation === "workspace.list" ? service.read(OWNER, HOST, operation, undefined, {}) : page();
    await until(() => token !== null, "the authorized result");
    c.controller.learnWorkspaces(HOST, empty ? [{ workspaceId, repository: { repositoryId: "web" } }] : [], true);
    service.resume(token!);
    expect(await pending).toEqual({ ok: false, reason: "binding-changed" });
    expect(c.controller.repositoryOf(HOST, workspaceId)).toBe(empty ? "web" : undefined);
  });

  it("accepts no binding hint from a window and sends no confirmation after sign-out", async () => {
    const { service, workspaceId, chatId, hold, sent, account, carrier, page } = await conversation();
    expect(await service.read(OWNER, HOST, "messages.window", workspaceDestination(workspaceId), {
      chatId, includeTranscriptBinding: true,
    })).toEqual({ ok: false, reason: "invalid-params" });
    expect(reads(sent, "messages.window")).toBe(0);
    hold.type = "read";
    const pending = page();
    await until(() => hold.held, "the transcript reply");
    account.key = null;
    hold.type = null;
    carrier.release();
    expect(await pending).toMatchObject({ ok: false });
    expect(reads(sent, "workspace.get")).toBe(0);
  });

  it.each([true, false])("keeps numeric paging and the caller's reply shape (binding confirmation %s)", async confirmed => {
    const { page, chatId, sent } = await conversation(confirmed ? {} : { sessionCapabilities: ["agent-sessions"] });
    expect(await page()).toEqual({ ok: true, result: { chatId, hasOlder: true, entries: [expect.objectContaining({ kind: "done", seq: 3 })] } });
    expect(await page(3)).toEqual({ ok: true, result: { chatId, hasOlder: true, entries: [expect.objectContaining({ text: "answer", seq: 2 })] } });
    expect(await page(2)).toEqual({ ok: true, result: { chatId, hasOlder: false, entries: [expect.objectContaining({ text: "one", seq: 1 })] } });
    expect(reads(sent, "workspace.get")).toBe(confirmed ? 3 : 0);
  });
});

describe("opening a workspace for the window's panels", () => {
  it("names the host's binding, this pairing and this grant, with and without a chat", async () => {
    const { service, c } = await connectedService();
    const workspaceId = await workspace(service);
    const [host] = c.controller.paired();
    const scope = {
      placement: "remote", accountId: A.account, owner: "personal", ownerId: A.account, projectId: "web", repositoryId: "web",
      hostId: HOST, workspaceId, chatId: workspaceId, pairingId: host!.pairingAlias, profileId: host!.profileId,
      deviceId: host!.controllerId, grantEpoch: host!.grant.grantEpoch, bindingGeneration: 1, accessRevision: `grant-${host!.grant.grantEpoch}`,
    };
    const opened = { ok: true, result: { scope, workspace: expect.objectContaining({ workspaceId, repository: expect.objectContaining({ repositoryId: "web" }) }) } };
    expect(await service.openWorkspace(OWNER, HOST, workspaceId)).toEqual(opened);
    await service.operate(OWNER, HOST, "chats.upsert", workspaceDestination(workspaceId), { chat: { chatId: uuid(313) } });
    const again = await service.openWorkspace(OWNER, HOST, workspaceId);
    expect(again).toEqual(opened);
    expect((again.result as { workspace: object }).workspace).not.toHaveProperty("promptTarget");
  });

  it("refuses an unknown workspace, a host that is not connected and another window", async () => {
    const { service } = await connectedService();
    const workspaceId = await workspace(service);
    expect(await service.openWorkspace(OWNER, HOST, uuid(999))).toMatchObject({ ok: false });
    expect(await service.openWorkspace(RELOADED, HOST, workspaceId)).toMatchObject({ ok: false });
    service.setEnabled(OWNER, false);
    expect(await service.openWorkspace(OWNER, HOST, workspaceId)).toEqual({ ok: false, reason: "feature-off" });
  });

  it("hands out no scope once the session it was read on was replaced", async () => {
    const { service, h } = await connectedService();
    const workspaceId = await workspace(service);
    const gate = h.port.holdGets();
    const opening = service.openWorkspace(OWNER, HOST, workspaceId);
    await gate.entered;
    const resync = service.resync(OWNER, HOST);
    gate.release();
    expect(await opening).toMatchObject({ ok: false });
    expect(await resync).toMatchObject({ ok: true });
  });
});

describe("main-process draft attachments", () => {
  async function open(options: SetupOptions = {}) {
    const c = await connectedService(options);
    const workspaceId = await workspace(c.service);
    const chatId = uuid(313);
    expect(await c.service.operate(OWNER, HOST, "chats.upsert", workspaceDestination(workspaceId), { chat: { chatId } }))
      .toMatchObject({ ok: true });
    const view = {
      hostId: HOST, workspaceId, chatId, accountId: A.account, owner: "personal" as const,
      ownerId: A.account, projectId: "project", repositoryId: "web", accessRevision: "one",
    };
    const current = () => view;
    const drafts = await c.service.openPromptQueue(OWNER, current);
    if (!drafts) throw new Error("missing chat attachment");
    const draft = { operationId: uuid(412), text: "message for this binding" };
    expect(await drafts.putUnsent(draft)).toEqual({ ok: true });
    return { ...c, current, view, drafts, draft };
  }

  it("retires attached readers and drafts when main loses the host repository mapping", async () => {
    const { c, current, drafts, service, sent } = await open();
    const reader = await service.openChatReader(OWNER, current);
    if (!reader) throw new Error("missing reader");
    const count = sent.length;
    c.controller.learnWorkspaces(HOST, [], true);
    expect(await drafts.list()).toBeNull();
    expect(await reader.read({ method: "transcript", limit: 1 })).toEqual({ ok: false, code: "scope-changed" });
    expect(sent).toHaveLength(count);
    reader.close();
  });

  it("refuses attachment without contacting the host when the membership lookup fails", async () => {
    const { service, sent } = await connectedService();
    const count = sent.length;
    await expect(service.openPromptQueue(OWNER, () => { throw new Error("directory unavailable"); })).resolves.toBeNull();
    expect(sent).toHaveLength(count);
  });

  it("refuses a pending attachment if the chat disappears during the workspace lookup", async () => {
    const { service, h, view, current } = await open();
    const gate = h.port.holdGets();
    const next = service.openPromptQueue(OWNER, current);
    await gate.entered;
    h.port.chats.delete(view.chatId);
    gate.release();
    expect(await next).toBeNull();
    expect(await service.openPromptQueue(OWNER, current)).toBeNull();
  });

  it("keeps a draft when the document closes during cancellation", async () => {
    const { c, service, drafts, draft, current } = await open();
    const read = c.sealing.unseal.bind(c.sealing);
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const unseal = vi.spyOn(c.sealing, "unseal").mockImplementationOnce(async input => { await held; return read(input); });
    const remove = drafts.cancelUnsent(draft.operationId);
    await until(() => unseal.mock.calls.length > 0, "cancellation to open the queue");
    service.contentsEnded(OWNER.contents);
    release();
    expect(await remove).toBe(false);
    expect(service.setEnabled(RELOADED, true)).toMatchObject({ enabled: true });
    expect(await service.connect(RELOADED, HOST)).toMatchObject({ ok: true });
    const next = await service.openPromptQueue(RELOADED, current);
    expect(await next?.list()).toEqual([{ ...draft, state: "unsent" }]);
  });

  it.each(["edit", "claim"] as const)("abandons a draft %s if resync retires its attachment during sealing", async action => {
    const { c, h, service, drafts, draft, current } = await open();
    const write = c.sealing.seal.bind(c.sealing);
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const seal = vi.spyOn(c.sealing, "seal").mockImplementationOnce(async value => { await held; return write(value); });
    const editing = action === "edit" ? drafts.putUnsent({ ...draft, text: "obsolete" }) : drafts.deliver();
    await until(() => seal.mock.calls.length > 0, "draft update to reach sealing");
    expect(await service.resync(OWNER, HOST)).toMatchObject({ ok: true });
    release();
    expect(await editing).toMatchObject({ ok: false });
    const next = await service.openPromptQueue(OWNER, current);
    expect(await next?.list()).toEqual([{ ...draft, state: "unsent" }]);
    expect(h.port.turns.size).toBe(0);
  });

  it("does not return a permission retired while its binding is confirmed", async () => {
    const { service, h, view, current, events } = await open();
    const turn = await service.operate(OWNER, HOST, "AGENT_PROMPT", workspaceDestination(view.workspaceId),
      { chatId: view.chatId, prompt: "edit" });
    const { turnId } = turn.result as { turnId: string };
    h.port.permission(turnId);
    await expect.poll(async () => ((await service.pending(OWNER, HOST)).result as { requests: unknown[] }).requests.length).toBe(1);
    const reader = await service.openChatReader(OWNER, current);
    if (!reader) throw new Error("missing permission reader");
    const gate = h.port.holdGets();
    const pending = reader.read({ method: "pending" });
    await gate.entered;
    h.port.finish(turnId);
    await until(() => events().some(e => e.kind === "event" && e.event.kind === "done"), "the end of the turn");
    gate.release();
    expect(await pending).toEqual({ ok: true, value: { method: "pending", permissions: [] } });
  });

  it("limits the portable permission list to the current chat and refuses a retired binding", async () => {
    const { service, h, current, view } = await open();
    const destination = workspaceDestination(view.workspaceId);
    const ask = async (chatId: string) => {
      const turn = await service.operate(OWNER, HOST, "AGENT_PROMPT", destination, { chatId, prompt: "edit" });
      const { turnId } = turn.result as { turnId: string };
      h.port.permission(turnId);
      return turnId;
    };
    const turnId = await ask(view.chatId);
    const other = uuid(314);
    expect(await service.operate(OWNER, HOST, "chats.upsert", destination, { chat: { chatId: other } })).toMatchObject({ ok: true });
    await ask(other);
    await expect.poll(async () => ((await service.pending(OWNER, HOST)).result as { requests: unknown[] }).requests.length).toBe(2);
    const reader = await service.openChatReader(OWNER, current);
    if (!reader) throw new Error("missing portable reader");
    expect(await reader.read({ method: "pending" })).toEqual({
      ok: true, value: { method: "pending", permissions: [
        { turnId, permissionId: expect.any(String), expiresAt: expect.any(Number), resolverEpoch: expect.any(Number) },
      ] },
    });
    expect(await reader.read({ method: "status", operationId: uuid(34) })).toEqual({ ok: false, code: "unsupported" });
    const old = h.bindings.get(view.workspaceId)!;
    h.bindings.remap(view.workspaceId, old.generation, { repositoryId: view.repositoryId, nativeWorkspaceId: old.nativeWorkspaceId });
    expect(await reader.read({ method: "pending" })).toEqual({ ok: false, code: "scope-changed" });
    expect(await reader.read({ method: "pending" })).toEqual({ ok: false, code: "stale-connection" });
  });

  it.each([{ sessionCapabilities: null }, { sessionCapabilities: [] as const }])(
    "keeps the legacy read without advertising structured history when agent sessions are unavailable ($sessionCapabilities)", async options => {
      const { service, current, sent, view } = await open(options);
      const reader = await service.openChatReader(OWNER, current);
      if (!reader) throw new Error("missing chat reader");
      expect(reader.capabilities).toEqual(["pending"]);
      const count = sent.length;
      expect(await reader.read({ method: "transcript", limit: 2 })).toEqual({ ok: false, code: "unsupported" });
      expect(sent).toHaveLength(count);
      expect(await service.read(OWNER, HOST, "messages.window", workspaceDestination(view.workspaceId), { chatId: view.chatId }))
        .toMatchObject({ ok: true, result: { chatId: view.chatId, entries: [] } });
      reader.close();
    });

  it("pages only the selected host transcript and refuses foreign or invalid cursors before dispatch", async () => {
    const { service, h, current, view, sent } = await open();
    const destination = workspaceDestination(view.workspaceId);
    const result = await service.operate(OWNER, HOST, "AGENT_PROMPT", destination, { chatId: view.chatId, prompt: "one" });
    const { turnId } = result.result as { turnId: string };
    h.port.emit({ kind: "text", turnId, text: "answer" });
    h.port.emit({ kind: "done", turnId, stopReason: "end_turn" });
    const reader = await service.openChatReader(OWNER, current);
    if (!reader) throw new Error("missing chat reader");
    const page = async (beforeMsgId?: string) => {
      const reply = await reader.read({ method: "transcript", limit: 1, beforeMsgId });
      if (!reply.ok || reply.value.method !== "transcript") throw new Error("missing transcript");
      return reply.value.window.messages;
    };
    const [done] = await page();
    expect(JSON.parse(done!.payload)).toMatchObject({ kind: "done", turnId, stopReason: "end_turn" });
    const [answer] = await page(done!.msgId);
    expect(JSON.parse(answer!.payload)).toMatchObject({ kind: "text", turnId, text: "answer" });
    const [user] = await page(answer!.msgId);
    expect(JSON.parse(user!.payload)).toMatchObject({ kind: "user", turnId, text: "one" });
    expect(await page(user!.msgId)).toEqual([]);
    const count = sent.length;
    for (const beforeMsgId of [done!.msgId.replace(view.chatId, uuid(123)), done!.msgId + "e1", "0", "../other"]) {
      expect(await reader.read({ method: "transcript", limit: 1, beforeMsgId })).toMatchObject({ ok: false });
    }
    expect(sent).toHaveLength(count);
    const old = h.bindings.get(view.workspaceId)!;
    h.bindings.remap(view.workspaceId, old.generation, { repositoryId: view.repositoryId, nativeWorkspaceId: old.nativeWorkspaceId });
    expect(await reader.read({ method: "transcript", limit: 10 })).toEqual({ ok: false, code: "scope-changed" });
    expect(await reader.read({ method: "transcript", limit: 1 })).toEqual({ ok: false, code: "stale-connection" });
  });

  it("discards an in-flight transcript after the controller loses its view", async () => {
    const { service, current, hold, carrier, view } = await open();
    const reader = await service.openChatReader(OWNER, current);
    if (!reader) throw new Error("missing chat reader");
    hold.type = "read";
    const pending = reader.read({ method: "transcript", limit: 2 });
    await until(() => hold.held, "the history response");
    view.accessRevision = "two";
    hold.type = null;
    carrier.release();
    expect(await pending).toEqual({ ok: false, code: "scope-changed" });
    expect(await reader.read({ method: "transcript", limit: 2 })).toEqual({ ok: false, code: "stale-connection" });
  });

  it("refuses incomplete or unordered host history and bounds the request at the host limit", async () => {
    const { service, current, view } = await open();
    const reader = await service.openChatReader(OWNER, current);
    if (!reader) throw new Error("missing chat reader");
    const read = vi.spyOn(sessionOf(service), "read");
    const page = { chatId: view.chatId, entries: [], hasOlder: false };
    read.mockResolvedValueOnce({ ok: true, result: { ...page, unrecorded: 1 } });
    expect(await reader.read({ method: "transcript", limit: 1000 })).toEqual({ ok: false, code: "resync-required" });
    expect(read).toHaveBeenCalledWith("messages.window", workspaceDestination(view.workspaceId), { chatId: view.chatId, limit: 200 });
    const entry = { kind: "text", text: "partial", seq: 2, turnId: uuid(340), recordedAt: 1 };
    read.mockResolvedValueOnce({ ok: true, result: { ...page, entries: [entry, { ...entry, seq: 1 }] } });
    expect(await reader.read({ method: "transcript", limit: 2 })).toEqual({ ok: false, code: "invalid-frame" });
    read.mockRestore();
    reader.close();
  });

  it.each(["membership", "suspension"] as const)("drops a late portable read after a %s change", async change => {
    const { service, carrier, current, view, hold } = await open();
    const reader = await service.openChatReader(OWNER, current);
    if (!reader) throw new Error("missing portable reader");
    hold.type = "pending";
    const reply = reader.read({ method: "pending" });
    await until(() => hold.held, "the pending list");
    if (change === "membership") view.accessRevision = "two";
    else service.resume(service.suspend()!);
    hold.type = null;
    carrier.release();
    expect(await reply).toMatchObject({ ok: false });
    expect(await reader.read({ method: "pending" })).toEqual({ ok: false, code: "stale-connection" });
    expect((await service.pending(OWNER, HOST)).ok).toBe(true);
  });

  it("holds a draft written for the previous binding after a fresh sync until it is saved again", async () => {
    const { service, h, drafts, draft, view, current } = await open();
    const old = h.bindings.get(view.workspaceId)!;
    h.bindings.remap(view.workspaceId, old.generation, { repositoryId: view.repositoryId, nativeWorkspaceId: old.nativeWorkspaceId });
    expect(await service.resync(OWNER, HOST)).toMatchObject({ ok: true });
    const next = await service.openPromptQueue(OWNER, current);
    if (!next) throw new Error("missing new binding");
    expect(await next.list()).toEqual([{ ...draft, state: "unsent", held: "workspace-changed" }]);
    expect(await next.deliver()).toMatchObject({ ok: false, reason: "binding-changed" });
    expect(await drafts.list()).toBeNull();
    expect(await drafts.deliver()).toMatchObject({ ok: false });
    expect(h.port.turns.size).toBe(0);
    expect(await next.putUnsent(draft)).toEqual({ ok: true });
    expect(await next.deliver()).toMatchObject({ ok: true });
    expect(h.port.turns.size).toBe(1);
  });

  it("reconciles the original receipt after the document closes before the reply arrives", async () => {
    const { service, h, drafts, draft, hold, sent, current, carrier } = await open();
    hold.type = "operate";
    const send = drafts.deliver();
    await until(() => hold.held, "a queued send to be accepted");
    service.contentsEnded(OWNER.contents);
    await send;
    hold.type = null;
    // The next connection counts its request ids from the start.
    hold.ids.clear();
    carrier.release();
    expect(await drafts.list()).toBeNull();
    expect(service.setEnabled(RELOADED, true)).toMatchObject({ enabled: true });
    expect(await service.connect(RELOADED, HOST)).toMatchObject({ ok: true });
    const next = await service.openPromptQueue(RELOADED, current);
    if (!next) throw new Error("missing reopened queue");
    await expect.poll(() => next.list()).toEqual([]);
    expect(await next.failedDrafts()).toEqual([]);
    expect(sent.filter(f => f.type === "operate" && (f.request as Frame).operationId === draft.operationId)).toHaveLength(1);
    expect(h.port.turns.size).toBe(1);
  });

  it("drops a sealed draft read when the grant is revoked", async () => {
    const { drafts, h, c, host, draft, service } = await open();
    h.controllers.revoke(host.controllerId);
    await until(() => c.controller.status(HOST).reading?.state === "access-revoked", "the controller revocation");
    expect(await drafts.list()).toBeNull();
    expect(await drafts.putUnsent(draft)).toEqual({ ok: false, reason: "superseded" });
    expect(await drafts.deliver()).toMatchObject({ ok: false });
    await h.transport.stop();
    expect(await service.connect(OWNER, HOST)).toMatchObject({ ok: false });
    expect(await drafts.list()).toBeNull();
    expect(h.port.turns.size).toBe(0);
  });

  it("tells the window why a draft was not saved", async () => {
    const { c, drafts } = await open();
    const add = (text: string) => drafts.putUnsent({ operationId: randomUUID(), text });
    let last = await add("x".repeat(90_000));
    for (let i = 0; i < 20 && last.ok; i++) last = await add("x".repeat(90_000));
    expect(last).toEqual({ ok: false, reason: "full" });
    vi.spyOn(c.sealing, "available").mockResolvedValue(false);
    expect(await add("short")).toEqual({ ok: false, reason: "storage-locked" });
  });

  it("withdraws draft access during revalidation and on account change", async () => {
    const { service, drafts, draft, account } = await open();
    const token = service.suspend()!;
    expect(await drafts.list()).toBeNull();
    expect(await drafts.cancelUnsent(draft.operationId)).toBe(false);
    service.resume(token);
    expect(await drafts.list()).toEqual([{ ...draft, state: "unsent" }]);
    account.key = B;
    expect(await drafts.list()).toBeNull();
    expect(await drafts.cancelUnsent(draft.operationId)).toBe(false);
  });
});

describe("main owns admission", () => {
  it("delivers provider updates and failed turns to the owning document and its transcript", async () => {
    const { service, events, sent, h } = await connectedService();
    const destination = workspaceDestination(await workspace(service));
    const chatId = uuid(82);
    expect(await service.operate(OWNER, HOST, "chats.upsert", destination, { chat: { chatId } })).toMatchObject({ ok: true });
    const result = await service.operate(OWNER, HOST, "AGENT_PROMPT", destination, { chatId, prompt: "go" });
    const { turnId } = result.result as { turnId: string };
    const update = { sessionUpdate: "tool_call", toolCallId: "x", title: "Read", kind: "read" } as const;
    h.port.emit({ kind: "update", turnId, update });
    h.port.emit({ kind: "done", turnId, stopReason: "failed" });
    await expect.poll(() => events().filter(frame => frame.kind === "event")).toHaveLength(2);
    expect(events().filter(frame => frame.kind === "event")).toMatchObject([
      { seq: 1, event: { kind: "update", turnId, update } },
      { seq: 2, event: { kind: "done", turnId, stopReason: "failed" } },
    ]);
    expect(reads(sent, "session.capabilities")).toBe(2);
    expect(await service.read(SECOND, HOST, "messages.window", destination, { chatId })).toMatchObject({ ok: false });
    expect(await service.read(OWNER, HOST, "messages.window", destination, { chatId })).toMatchObject({
      ok: true, result: { entries: expect.arrayContaining([expect.objectContaining({ kind: "update", update })]) },
    });
  });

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

  it("decides entitlement itself: under a deny-all authorizer the renderer's request alone never turns it on", async () => {
    const controller = () => {
      throw new Error("no controller may be built");
    };
    const signedIn = new RemoteHostsService({ controller, authorizer: denyRemoteHosts, identity: () => A, emit: () => {} });
    expect(signedIn.setEnabled(OWNER, true)).toEqual({ enabled: false, reason: "not-entitled" });
    expect(signedIn.hosts(OWNER)).toEqual({ enabled: false, hosts: [] });
    const signedOut = new RemoteHostsService({ controller, authorizer: entitling(A.account), identity: () => null, emit: () => {} });
    expect(signedOut.setEnabled(OWNER, true)).toEqual({ enabled: false, reason: "not-authorized" });
    const other = new RemoteHostsService({ controller, authorizer: entitling(A.account), identity: () => ({ account: "account-c", session: "session-1" }), emit: () => {} });
    expect(other.setEnabled(OWNER, true)).toEqual({ enabled: false, reason: "not-entitled" });
  });

  it("reports not-available, and reaches nothing, where the build has no controller", async () => {
    const emitted: RemoteHostsEvent[] = [];
    const service = new RemoteHostsService({
      controller: () => null, authorizer: entitling(A.account), identity: () => A, emit: (_owner, event) => emitted.push(event),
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
    expect(emitted.map(entry => entry.owner)).toEqual(emitted.map(() => ownerOf(OWNER, A)));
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
    expect(emitted.at(-1)!.owner).toEqual(ownerOf(RELOADED, A));
  });

  it("an account change ends the admission and tells the owner it is off", async () => {
    const { service, c, account, events } = await connectedService();
    service.accountChanged();
    expect(service.active).toBe(true);
    account.key = B;
    // Checked on every command, before main hears of the change.
    expect(await service.pending(OWNER, HOST)).toEqual({ ok: false, reason: "not-authorized" });
    service.accountChanged();
    expect(service.active).toBe(false);
    expect(c.controller.status(HOST).connected).toBe(false);
    expect(events().at(-1)).toEqual({ kind: "hosts", enabled: false, hosts: [] });
    // A new sign-in of the same account is a new session: the admission ends, its pairings stay.
    account.key = A;
    expect(service.setEnabled(OWNER, true)).toEqual({ enabled: true });
    expect(await service.connect(OWNER, HOST)).toEqual({ ok: true });
    account.key = { ...A, session: "session-2" };
    service.accountChanged();
    expect(service.active).toBe(false);
    expect(c.controller.status(HOST).connected).toBe(false);
    expect(service.setEnabled(OWNER, true)).toEqual({ enabled: true });
    expect(service.hosts(OWNER).hosts.map(host => host.hostId)).toEqual([HOST]);
  });

  it("keeps each account's pairings to itself: B sees none of A's hosts or notices and cannot reach A's host; A gets them back", async () => {
    const { service, c, other, account, opened, sent, builtFor } = await setup();
    await c.controller.noteSend({
      hostId: HOST, alias: c.store.get(HOST)!.pairingAlias, controllerId: c.store.get(HOST)!.controllerId,
      operationId: uuid(60), operation: "workspace.create", sentAt: START, lastStatus: "sent",
    });
    expect(service.setEnabled(OWNER, true)).toEqual({ enabled: true });
    expect(await service.connect(OWNER, HOST)).toEqual({ ok: true });
    account.key = B;
    service.accountChanged();
    expect(service.setEnabled(OWNER, true)).toEqual({ enabled: true });
    expect(service.hosts(OWNER)).toEqual({ enabled: true, hosts: [] });
    const before = { opened: opened(), sent: sent.length };
    expect(await service.connect(OWNER, HOST)).toEqual({ ok: false, reason: "not-paired" });
    expect(await service.read(OWNER, HOST, "workspace.list", undefined, {})).toEqual({ ok: false, reason: "not-paired" });
    expect(await service.operate(OWNER, HOST, "workspace.create", repoDestination("web"), {})).toEqual({ ok: false, reason: "not-paired" });
    expect({ opened: opened(), sent: sent.length }).toEqual(before);
    // B's controller is over B's own folders: none of A's records, keys, pins or notices are there.
    expect(other.profile.root).not.toBe(c.profile.root);
    expect(other.controller.paired()).toEqual([]);
    expect(other.controller.uncertainSends(HOST)).toEqual([]);
    expect(await other.notices.list()).toEqual([]);
    expect(readdirSync(other.profile.keys)).toEqual([]);
    expect(readdirSync(other.profile.pins)).toEqual([]);
    // Back to A: its pairing, notice and host are there again.
    account.key = A;
    service.accountChanged();
    expect(service.setEnabled(OWNER, true)).toEqual({ enabled: true });
    expect(service.hosts(OWNER).hosts.map(host => host.hostId)).toEqual([HOST]);
    expect((await c.notices.list()).map(stored => (stored.ok ? stored.notice.operationId : null))).toEqual([uuid(60)]);
    expect(await service.connect(OWNER, HOST)).toEqual({ ok: true });
    expect(builtFor).toEqual([A.account, B.account, A.account]);
  });

  it("retiring a parked account leaves the active owner connected; retiring the owner's session ends it", async () => {
    const { service, c, events } = await connectedService();
    const told = events().length;
    service.sessionRetired(B);
    service.sessionRetired({ ...A, session: "session-0" });
    expect(service.active).toBe(true);
    expect(c.controller.status(HOST).connected).toBe(true);
    expect(events().length).toBe(told);
    expect((await service.pending(OWNER, HOST)).ok).toBe(true);
    service.sessionRetired(A);
    expect(service.active).toBe(false);
    expect(c.controller.status(HOST).connected).toBe(false);
    expect(events().at(-1)).toEqual({ kind: "hosts", enabled: false, hosts: [] });
  });

  it("forgets what an account saved of other computers' chats and workspaces once no sign-in of it is left, and keeps its pairings, keys and unsent messages", async () => {
    const held = new Set([A.account, B.account]), { service, c, other } = await connectedService({ held });
    const page = { method: "history" as const, messages: [{ id: "m1", role: "agent" as const, text: "kept answer" }], before: null };
    const workspaces = { pairingId: "pairing", enrolled: false, organizationId: null, workspaces: [{
      workspaceId: uuid(81), name: "zeros/web", github: null, updatedAt: 1, repository: { repositoryId: "web", name: "web" } }] };
    const saved = (t: TestController, accountId: string) => {
      const storage = createWorkspaceStorage(t.profile.root, t.sealing), scope = {
        accountId, deviceId: uuid(82), owner: "personal", ownerId: uuid(83), projectId: "web", repositoryId: "web", workspaceId: uuid(81), chatId: "chat-1",
        accessRevision: "v1", placement: "remote", pairingId: uuid(84), hostId: HOST, profileId: uuid(85), grantEpoch: 1, bindingGeneration: 1,
      } as const;
      return {
        write: async () => {
          await storage.cache.store(scope, page);
          await storage.names.update({ accountId, hostId: HOST }, () => workspaces);
          await storage.queue.putUnsent(scope, { operationId: uuid(86), text: "not sent yet" });
        },
        read: async () => ({ chat: !!await storage.cache.read(scope), names: (await storage.names.list(accountId)).length, unsent: (await storage.queue.list(scope)).length }),
      };
    };
    const a = saved(c, A.account), b = saved(other, B.account), everything = { chat: true, names: 1, unsent: 1 }, unsentOnly = { chat: false, names: 0, unsent: 1 };
    await a.write();
    await b.write();
    const pairingsAndKeys = () => [c.controller.paired().map(host => host.hostId), readdirSync(c.profile.keys).length > 0];
    const pairedBefore = pairingsAndKeys();
    // A new sign-in of the same account retires the old one: the account is still here, and so is what it saved.
    const retires = (identity: RemoteHostsIdentity) => { service.sessionRetired(identity); service.forgetSavedOf(identity.account); };
    retires({ ...A, session: "session-0" });
    expect([await a.read(), await b.read()]).toEqual([everything, everything]);
    // Another account, parked, goes: only its own saved chats and names go.
    held.delete(B.account);
    retires(B);
    expect([await a.read(), await b.read()]).toEqual([everything, unsentOnly]);
    // The owner signs out, here or elsewhere, or its sign-in isn't renewed: main announces each the same way.
    held.delete(A.account);
    retires(A);
    expect([await a.read(), await b.read()]).toEqual([unsentOnly, unsentOnly]);
    expect(pairingsAndKeys()).toEqual(pairedBefore);
    expect(pairedBefore).toEqual([[HOST], true]);
  });

  it("forgets nothing of an account that never kept anything here, and makes no folder for it", () => {
    const userData = tempDir("zfs-");
    roots.push(userData);
    forgetSaved(accountControllerRoot(userData, "account-c"), "account-c");
    expect(readdirSync(userData)).toEqual([]);
  });

  it("signing out ends the admission at once and refuses re-admission for that session until main holds another", async () => {
    const { service, c, account } = await connectedService();
    service.signingOut();
    expect(service.active).toBe(false);
    expect(c.controller.status(HOST).connected).toBe(false);
    // The session is still the one main holds while its sign-out runs: no window can turn the feature back on for it.
    expect(service.setEnabled(OWNER, true)).toEqual({ enabled: false, reason: "signing-out" });
    expect(service.setEnabled(RELOADED, true)).toEqual({ enabled: false, reason: "signing-out" });
    // Signed out: the session is retired. A new sign-in of the account is admitted again.
    service.sessionRetired(A);
    account.key = null;
    expect(service.setEnabled(OWNER, true)).toEqual({ enabled: false, reason: "not-authorized" });
    account.key = { ...A, session: "session-2" };
    expect(service.setEnabled(OWNER, true)).toEqual({ enabled: true });
  });

  it("drops host events and sync for an owner whose account changed before main announced it, and then ends the admission", async () => {
    let options: ConnectOptions = {};
    const session = { close: () => {}, watch: () => {}, closed: false, ended: new Promise(() => {}) } as unknown as RemoteHostSession;
    let shutdowns = 0;
    const controller = {
      paired: () => [fakePairedHost(HOST, { web: [...FULL] })],
      repositoryLabels: () => ({}),
      status: () => ({ paired: true, connected: true, reading: null }),
      connect: async (_hostId: string, given: ConnectOptions = {}) => {
        options = given;
        return { ok: true, session };
      },
      shutdown: () => void (shutdowns += 1),
      noAccess: fakeReconnects(), takenOff: fakeReconnects(), endings: fakeEndings(), addedAgain: fakeReconnects(), reconnects: fakeReconnects(), overdue: fakeOverdue(),
    } as unknown as RemoteHostController;
    const emitted: RemoteHostsEvent[] = [];
    let identity: RemoteHostsIdentity = A;
    const service = new RemoteHostsService({
      controller: () => controller, authorizer: entitling(A.account, B.account), identity: () => identity, emit: (_owner, event) => emitted.push(event),
    });
    service.setEnabled(OWNER, true);
    expect(await service.connect(OWNER, HOST)).toEqual({ ok: true });
    options.onEvent?.({ kind: "text" } as never, {} as never);
    expect(emitted.filter(event => event.kind === "event")).toHaveLength(1);
    // Main's auth listener has not run yet: the account under the owner is already B.
    identity = B;
    // Refused by throwing, so the controller keeps its cursor before them and A's next Connect replays them.
    expect(() => options.onEvent?.({ kind: "text" } as never, {} as never)).toThrow("revalidating");
    expect(() => options.onSync?.({ mode: "replayed", requests: [] } as never)).toThrow("revalidating");
    expect(emitted.filter(event => event.kind !== "hosts")).toHaveLength(1);
    await until(() => !service.active, "the unannounced account change to end the admission");
    expect(service.active).toBe(false);
    expect(shutdowns).toBe(1);
  });

  it("lists paired hosts with their name, fingerprints and grant, and no key, SSH user, identity path or alias", async () => {
    const { service, c } = await setup();
    service.setEnabled(OWNER, true);
    const listed = service.hosts(OWNER);
    expect(listed).toEqual({
      enabled: true,
      hosts: [{
        hostId: HOST, name: expect.any(String), hostKeyFingerprint: expect.stringMatching(/^SHA256:/),
        sshKeyFingerprint: expect.stringMatching(/^SHA256:/), lastSeen: expect.any(Number), repositoryLabels: {},
        connected: false, state: null, savesHistory: true, grant: { repositories: { web: [...FULL] } },
        pairing: expect.stringMatching(/^[0-9a-f]{32}$/),
      }],
    });
    const text = JSON.stringify(listed);
    const stored = c.controller.paired()[0]!;
    expect(listed.hosts[0]!.name).toBe(stored.label);
    for (const secret of ["identityFile", "owner", stored.pairingAlias, stored.hostKey, stored.controllerKey, stored.carriers.ssh!.sshPin.key]) {
      expect(text).not.toContain(secret);
    }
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
    const session = { close: () => {}, watch: () => {}, closed: false, ended: new Promise(() => {}) } as unknown as RemoteHostSession;
    const controller = {
      paired: () => [fakePairedHost(HOST, { web: [...FULL] })],
      repositoryLabels: () => ({}),
      status: () => ({ paired: true, connected: true, reading: null }),
      connect: async (_hostId: string, given: ConnectOptions = {}) => {
        options = given;
        return { ok: true, session };
      },
      shutdown: () => {},
      noAccess: fakeReconnects(), takenOff: fakeReconnects(), endings: fakeEndings(), addedAgain: fakeReconnects(), reconnects: fakeReconnects(), overdue: fakeOverdue(),
    } as unknown as RemoteHostController;
    const emitted: RemoteHostsEvent[] = [];
    const service = new RemoteHostsService({
      controller: () => controller, authorizer: entitling(A.account), identity: () => A, emit: (_owner, event) => emitted.push(event),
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

describe("an authorization change being revalidated", () => {
  it("refuses commands, and ends a connection rather than deliver an event; a matching yes resumes and the next Connect replays it", async () => {
    const { h, c, service, events } = await connectedService();
    const workspaceId = await workspace(service);
    const chatId = uuid(91);
    expect((await service.operate(OWNER, HOST, "chats.upsert", workspaceDestination(workspaceId), { chat: { chatId } })).ok).toBe(true);
    const started = await service.operate(OWNER, HOST, "AGENT_PROMPT", workspaceDestination(workspaceId), { chatId, prompt: "fix it" });
    const turnId = (started.result as { turnId: string }).turnId;
    h.port.text(turnId, "first");
    await until(() => JSON.stringify(events()).includes('"first"'), "the first event");
    const token = service.suspend()!;
    expect(await service.operate(OWNER, HOST, "chats.upsert", workspaceDestination(workspaceId), { chat: { chatId: uuid(92) } }))
      .toEqual({ ok: false, reason: "revalidating" });
    expect(await service.read(OWNER, HOST, "workspace.list", undefined, {})).toEqual({ ok: false, reason: "revalidating" });
    expect(await service.connect(OWNER, HOST)).toEqual({ ok: false, reason: "revalidating" });
    // Unknown, not off: the window keeps the list it last had.
    expect(service.hosts(OWNER)).toEqual({ enabled: true, revalidating: true, hosts: [] });
    const before = events().length;
    h.port.text(turnId, "second");
    // Not delivered: the controller ends the connection without moving past it.
    await until(() => !c.controller.status(HOST).connected, "the connection to end");
    expect(events().slice(before)).toEqual([]);
    service.resume(token);
    expect(service.suspended).toBe(false);
    expect(events().at(-1)).toMatchObject({ kind: "hosts", enabled: true, hosts: [{ hostId: HOST, connected: false }] });
    expect(await service.connect(OWNER, HOST)).toEqual({ ok: true });
    await until(() => JSON.stringify(events()).includes('"second"'), "the replayed event");
  });

  it.each([true, false])("checks the completed create after revalidation (entitled %s)", async allowed => {
    const { service, h, c, sent, entitled } = await connectedService();
    const hold = h.port.holdCreates();
    const pending = service.operate(OWNER, HOST, "workspace.create", repoDestination("web"), {});
    await hold.entered;
    expect(await service.read(OWNER, HOST, "workspace.list", undefined, {})).toEqual({ ok: true, result: { workspaces: [] } });
    const listed = reads(sent, "workspace.list");
    const token = service.suspend()!;
    hold.release();
    await until(() => c.controller.uncertainSends(HOST).length === 0, "the create receipt");
    expect(reads(sent, "workspace.list")).toBe(listed);
    if (!allowed) entitled.delete(A.account);
    service.resume(token);
    const reply = await pending;
    if (!allowed) {
      expect(reply).toEqual({ ok: false, reason: "feature-off" });
      expect(reads(sent, "workspace.list")).toBe(listed);
      return;
    }
    expect(reply.ok).toBe(true);
    const { workspaceId } = reply.result as { workspaceId: string };
    expect(await service.operate(OWNER, HOST, "chats.upsert", workspaceDestination(workspaceId), { chat: { chatId: uuid(800) } }))
      .toMatchObject({ ok: true });
    expect(h.port.workspaces.size).toBe(1);
  });

  it("holds work in flight until the decision: a matching yes hands its result back, a no drops it and ends the admission", async () => {
    for (const verdict of ["yes", "no"] as const) {
      const { service, hold, carrier, entitled, events } = await connectedService();
      const workspaceId = await workspace(service);
      hold.type = "read";
      let landed = false;
      // Signals once the session handed the result to the service: from then on only the service's own barrier holds it.
      const session = sessionOf(service);
      const read0 = session.read.bind(session);
      let returned = false;
      session.read = async (...args: Parameters<RemoteHostSession["read"]>) => {
        const result = await read0(...args);
        returned = true;
        return result;
      };
      const read = service.read(OWNER, HOST, "workspace.get", workspaceDestination(workspaceId), {}).finally(() => (landed = true));
      await until(() => hold.held, "the read result to be held");
      const token = service.suspend()!;
      hold.type = null;
      hold.ids.clear();
      carrier.release();
      await until(() => returned, "the session to hand the result to the service");
      await Promise.resolve();
      expect(landed, verdict).toBe(false);
      if (verdict === "no") entitled.delete(A.account);
      service.resume(token);
      if (verdict === "yes") {
        expect(await read).toMatchObject({ ok: true, result: { workspaceId } });
        expect(service.active).toBe(true);
      } else {
        expect(await read).toEqual({ ok: false, reason: "feature-off" });
        expect(service.active).toBe(false);
        expect(events().at(-1)).toEqual({ kind: "hosts", enabled: false, hosts: [] });
      }
    }
  });

  it("a second revalidation that starts while a held read result is handed off: no owner check runs under it, and a downgrade drops the result", async () => {
    // Depth 0 starts the second revalidation before the held read resumes; each further depth starts it one microtask later.
    for (const depth of [0, 1, 2, 3, 4]) {
      const { service, hold, carrier, entitled, account } = await connectedService();
      const workspaceId = await workspace(service);
      hold.type = "read";
      const session = sessionOf(service);
      const read0 = session.read.bind(session);
      let returned = false;
      session.read = async (...args: Parameters<RemoteHostSession["read"]>) => {
        const result = await read0(...args);
        returned = true;
        return result;
      };
      let landed: unknown = null;
      const read = service.read(OWNER, HOST, "workspace.get", workspaceDestination(workspaceId), {}).then(result => (landed = result));
      await until(() => hold.held, "the read result to be held");
      const first = service.suspend()!;
      hold.type = null;
      hold.ids.clear();
      carrier.release();
      await until(() => returned, "the session to hand the result to the service");
      await settle(5);
      expect(landed, `depth ${depth}`).toBeNull();
      const checkedWhileSuspended: boolean[] = [];
      account.probe = () => checkedWhileSuspended.push(service.suspended);
      let second: number | null = null;
      const startSecond = (left: number): void => {
        if (left === 0) second = service.suspend();
        else queueMicrotask(() => startSecond(left - 1));
      };
      service.resume(first);
      startSecond(depth);
      await settle(5);
      expect(second, `depth ${depth}`).not.toBeNull();
      account.probe = null;
      expect(checkedWhileSuspended, `depth ${depth}`).not.toContain(true);
      entitled.delete(A.account);
      service.resume(second!);
      await read;
      // Handed back only if main decided before the second revalidation began; otherwise the downgrade drops it.
      if (depth === 0) expect(landed, `depth ${depth}`).toEqual({ ok: false, reason: "feature-off" });
      else expect((landed as { ok: boolean }).ok || (landed as { reason?: string }).reason === "feature-off", `depth ${depth}`).toBe(true);
    }
  });

  it("only the newest revalidation decides, and a Connect that saw one start is never handed out", async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => (release = resolve));
    let closed = 0;
    const session = { close: () => void (closed += 1), watch: () => {}, closed: false, ended: new Promise(() => {}) } as unknown as RemoteHostSession;
    const controller = {
      paired: () => [fakePairedHost(HOST, { web: [...FULL] })],
      repositoryLabels: () => ({}),
      status: () => ({ paired: true, connected: true, reading: null }),
      connect: async () => {
        await gate;
        return { ok: true, session };
      },
      shutdown: () => {},
      noAccess: fakeReconnects(), takenOff: fakeReconnects(), endings: fakeEndings(), addedAgain: fakeReconnects(), reconnects: fakeReconnects(), overdue: fakeOverdue(),
    } as unknown as RemoteHostController;
    const service = new RemoteHostsService({ controller: () => controller, authorizer: entitling(A.account), identity: () => A, emit: () => {} });
    service.setEnabled(OWNER, true);
    const connecting = service.connect(OWNER, HOST);
    const older = service.suspend()!;
    const newer = service.suspend()!;
    // The older read finishing never resumes: the newer one is still out.
    service.resume(older);
    expect(service.suspended).toBe(true);
    service.resume(newer);
    expect(service.suspended).toBe(false);
    release();
    expect(await connecting).toEqual({ ok: false, reason: "revalidating" });
    expect(closed).toBe(1);
    expect(await service.connect(OWNER, HOST)).toEqual({ ok: true });
  });

  it("sends nothing that waited on its notice while the role was read again: no frame and no notice for it, and a send already out stays uncertain", async () => {
    for (const verdict of ["yes", "no"] as const) {
      const { service, c, sent, hold, entitled } = await connectedService();
      // Already out before the revalidation: its result is held, so it stays in flight.
      hold.type = "operate";
      const transmitted = service.operate(OWNER, HOST, "workspace.create", repoDestination("web"), {});
      await until(() => hold.held, "the first operation result to be held");
      // The next one waits while its notice is sealed.
      const record = c.notices.record.bind(c.notices);
      let reached!: () => void;
      const sealing = new Promise<void>(resolve => (reached = resolve));
      let release!: () => void;
      const gate = new Promise<void>(resolve => (release = resolve));
      let recorded = false;
      c.notices.record = async notice => {
        reached();
        await gate;
        await record(notice);
        recorded = true;
      };
      const waiting = service.operate(OWNER, HOST, "workspace.create", repoDestination("web"), {});
      await sealing;
      const token = service.suspend()!;
      if (verdict === "no") entitled.delete(A.account);
      release();
      // Sealed, then held back at dispatch: its notice is removed again, leaving only the first one's.
      await until(() => recorded && readdirSync(c.profile.uncertain).length === 1, "the held send to be refused at dispatch");
      service.resume(token);
      expect(await waiting, verdict).toEqual({ ok: false, reason: verdict === "yes" ? "revalidating" : "feature-off" });
      // Only the first operation ever left.
      expect(sent.filter(frame => frame.type === "operate"), verdict).toHaveLength(1);
      const kept = c.controller.uncertainSends(HOST);
      expect(kept, verdict).toHaveLength(1);
      expect(readdirSync(c.profile.uncertain), verdict).toHaveLength(1);
      if (verdict === "no") {
        // The admission ended: the first one's result never came back, and it stays uncertain.
        expect(await transmitted).toEqual({ ok: false, reason: "feature-off" });
        expect(kept[0]!.status).toBe("sent");
      }
    }
  });

  it("installs no snapshot it held across a revalidation: the next Connect syncs it again", async () => {
    const { service, sent, hold, carrier, events } = await setup();
    expect(service.setEnabled(OWNER, true)).toEqual({ enabled: true });
    hold.type = "snapshot";
    const connecting = service.connect(OWNER, HOST);
    await until(() => hold.held, "the snapshot to be held");
    const token = service.suspend()!;
    hold.type = null;
    hold.ids.clear();
    carrier.release();
    expect(await connecting).toEqual({ ok: false, reason: "revalidating" });
    expect(events().filter(event => event.kind === "sync")).toEqual([]);
    service.resume(token);
    expect(service.active).toBe(true);
    expect(await service.connect(OWNER, HOST)).toEqual({ ok: true });
    // Not resumed from the refused snapshot's cursor: a second snapshot, delivered this time.
    expect(sent.filter(frame => frame.type === "snapshot")).toHaveLength(2);
    expect(events().filter(event => event.kind === "sync")).toEqual([expect.objectContaining({ kind: "sync", hostId: HOST, mode: "resynced" })]);
  });

  it("sends nothing that waited on its notice while main's account changed unannounced: no frame and no notice", async () => {
    const { service, c, sent, account } = await connectedService();
    const record = c.notices.record.bind(c.notices);
    let reached!: () => void;
    const sealing = new Promise<void>(resolve => (reached = resolve));
    let release!: () => void;
    const gate = new Promise<void>(resolve => (release = resolve));
    let recorded = false;
    c.notices.record = async notice => {
      reached();
      await gate;
      await record(notice);
      recorded = true;
    };
    const before = sent.filter(frame => frame.type === "operate").length;
    const waiting = service.operate(OWNER, HOST, "workspace.create", repoDestination("web"), {});
    await sealing;
    // Main now holds B; its auth listener has not run, so the service was never told.
    account.key = B;
    release();
    expect(await waiting).toEqual({ ok: false, reason: "feature-off" });
    expect(recorded).toBe(true);
    expect(sent.filter(frame => frame.type === "operate").length - before).toBe(0);
    expect(c.controller.uncertainSends(HOST)).toEqual([]);
    expect(readdirSync(c.profile.uncertain)).toEqual([]);
  });

  it("installs no snapshot held across a revalidation that already ended well; a Connect meanwhile admits afresh", async () => {
    const { service, sent, hold, carrier, events, c } = await setup();
    expect(service.setEnabled(OWNER, true)).toEqual({ enabled: true });
    hold.type = "snapshot";
    const stale = service.connect(OWNER, HOST);
    await until(() => hold.held, "the snapshot to be held");
    // Suspended and resumed with a matching yes while the snapshot is still out.
    service.resume(service.suspend()!);
    expect(service.suspended).toBe(false);
    // A fresh Connect while the invalidated one is still pending must not join it.
    const fresh = service.connect(OWNER, HOST);
    hold.type = null;
    hold.ids.clear();
    carrier.release();
    expect(await stale).toEqual({ ok: false, reason: "revalidating" });
    expect(await fresh).toEqual({ ok: true });
    // The invalidated attempt published no sync and moved no cursor: the fresh one took a snapshot of its own.
    expect(sent.filter(frame => frame.type === "snapshot")).toHaveLength(2);
    expect(sent.filter(frame => frame.type === "resume")).toHaveLength(0);
    expect(events().filter(event => event.kind === "sync")).toEqual([expect.objectContaining({ kind: "sync", hostId: HOST, mode: "resynced" })]);
    expect(c.controller.status(HOST).connected).toBe(true);
  });

  it("signs nothing for a challenge held across a revalidation, and sends no catch-up for a held snapshot or replay", async () => {
    for (const held of ["challenge", "snapshot", "resume"] as const) {
      const { service, c, sent, hold, carrier, events } = await setup();
      expect(service.setEnabled(OWNER, true)).toEqual({ enabled: true });
      if (held !== "challenge") {
        // A lost connection first, so that this one follows a session that worked.
        expect(await service.connect(OWNER, HOST)).toEqual({ ok: true });
        const first = (await c.controller.connect(HOST)) as { ok: true; session: RemoteHostSession };
        first.session.close();
        await until(() => !c.controller.status(HOST).connected, "the first session to end");
        if (held === "snapshot") c.controller.requireSnapshot(HOST);
        hold.type = held;
      } else {
        hold.inbound = "challenge";
      }
      const syncs = events().filter(event => event.kind === "sync").length;
      const signatures = c.keys.signatures;
      const pendings = sent.filter(frame => frame.type === "pending").length;
      const attempt = service.connect(OWNER, HOST);
      await until(() => hold.held, `the held ${held}`);
      const token = service.suspend()!;
      hold.inbound = null;
      hold.type = null;
      hold.ids.clear();
      carrier.release();
      expect(await attempt, held).toEqual({ ok: false, reason: "revalidating" });
      if (held === "challenge") expect(c.keys.signatures, held).toBe(signatures);
      expect(sent.filter(frame => frame.type === "pending").length - pendings, held).toBe(0);
      expect(events().filter(event => event.kind === "sync").length, held).toBe(syncs);
      service.resume(token);
      expect(await service.connect(OWNER, HOST), held).toEqual({ ok: true });
    }
  });

  it("opens no SSH for a key load that outlived the owner's right to act: suspended, or another account in main", async () => {
    for (const change of ["suspend", "account"] as const) {
      const { service, c, sent, account, opened } = await setup();
      expect(service.setEnabled(OWNER, true)).toEqual({ enabled: true });
      let reached!: () => void;
      const loading = new Promise<void>(resolve => (reached = resolve));
      let release!: () => void;
      const gate = new Promise<void>(resolve => (release = resolve));
      const load = c.keys.load;
      c.keys.load = async alias => {
        reached();
        await gate;
        return load(alias);
      };
      const signatures = c.keys.signatures;
      const attempt = service.connect(OWNER, HOST);
      await loading;
      if (change === "suspend") service.suspend();
      // Main now holds B; its auth listener has not run, so the service was never told.
      else account.key = B;
      release();
      expect((await attempt).ok, change).toBe(false);
      expect(opened(), change).toBe(0);
      expect(sent.filter(frame => frame.type === "introduce"), change).toEqual([]);
      expect(c.keys.signatures, change).toBe(signatures);
    }
  });

  it("never lets a Connect queued behind an invalidated one connect after the gate went off and on; a new Connect does", async () => {
    const { service, hold, carrier, c } = await setup();
    expect(service.setEnabled(OWNER, true)).toEqual({ enabled: true });
    hold.type = "snapshot";
    const first = service.connect(OWNER, HOST);
    await until(() => hold.held, "the snapshot to be held");
    // Revalidated with a matching yes while the first admission is still out.
    service.resume(service.suspend()!);
    // Queued: it waits for the invalidated first attempt.
    // An async call runs up to its first wait at once: it is already waiting on the first attempt.
    const queued = service.connect(OWNER, HOST);
    service.setEnabled(OWNER, false);
    expect(service.setEnabled(OWNER, true)).toEqual({ enabled: true });
    hold.type = null;
    hold.ids.clear();
    carrier.release();
    expect((await first).ok).toBe(false);
    expect(await queued).toEqual({ ok: false, reason: "feature-off" });
    expect(c.controller.status(HOST).connected).toBe(false);
    expect(await service.connect(OWNER, HOST)).toEqual({ ok: true });
    expect(c.controller.status(HOST).connected).toBe(true);
  });

  it("keeps the host's last reading when a sync is refused only because the owner is being revalidated", async () => {
    const { c } = await setup();
    const first = await c.controller.connect(HOST);
    if (!first.ok) throw new Error("first connect failed");
    first.session.close();
    // The ended session's reading is recorded after it stops counting as connected: waited for, so there is one to keep.
    await until(() => c.controller.status(HOST).reading !== null, "the disconnected reading");
    const before = c.controller.status(HOST).reading;
    expect(before).not.toBeNull();
    expect(before?.state === "unreachable" && before.cause === "sync-failed").toBe(false);
    let mayAct = true;
    const refused = await c.controller.connect(HOST, {
      onSync: () => {
        // The revalidation starts while the snapshot is handed over: the consumer refuses it.
        mayAct = false;
        throw new Error("revalidating");
      },
      mayDispatch: () => mayAct,
    });
    expect(refused.ok).toBe(false);
    expect(c.controller.status(HOST).reading).toEqual(before);
    expect(c.controller.status(HOST).connected).toBe(false);
  });

  it("lists the owner's hosts as revalidating, not as off or empty, while its role is read again", async () => {
    const { service } = await connectedService();
    const token = service.suspend()!;
    expect(service.hosts(OWNER)).toEqual({ enabled: true, revalidating: true, hosts: [] });
    // Anyone else is simply refused.
    expect(service.hosts(SECOND)).toEqual({ enabled: false, hosts: [] });
    service.resume(token);
    expect(service.hosts(OWNER)).toMatchObject({ enabled: true, hosts: [expect.objectContaining({ hostId: HOST, connected: true })] });
  });

  it("releases work held for a revalidation even when the host list can't be published after it", async () => {
    const { service, c } = await connectedService();
    const session = sessionOf(service);
    const pending0 = session.pending.bind(session);
    let reached!: () => void;
    const atService = new Promise<void>(resolve => (reached = resolve));
    let releaseGate!: () => void;
    const gate = new Promise<void>(resolve => (releaseGate = resolve));
    let returned = false;
    // The host answered; the session hands the result back only once a revalidation has started.
    session.pending = async () => {
      const result = await pending0();
      reached();
      await gate;
      returned = true;
      return result;
    };
    const held = service.pending(OWNER, HOST);
    await atService;
    const token = service.suspend()!;
    releaseGate();
    await until(() => returned, "the session to hand the result back");
    // One turn of the event loop: the service takes the result and parks it on the revalidation.
    await new Promise(resolve => setImmediate(resolve));
    const paired = c.controller.paired.bind(c.controller);
    c.controller.paired = () => {
      throw new Error("EIO");
    };
    expect(() => service.resume(token)).toThrow("EIO");
    c.controller.paired = paired;
    // The waiter is released and decides for itself: the same owner and generation, so its result is handed back.
    expect(await held).toMatchObject({ ok: true });
  });

  it("has nothing to suspend while the feature is off", () => {
    const service = new RemoteHostsService({ controller: () => null, authorizer: entitling(A.account), identity: () => A, emit: () => {} });
    expect(service.suspend()).toBeNull();
    expect(service.suspended).toBe(false);
  });
});

describe("feature requests", () => {
  it("a turn-on superseded by a later request from the app window, or by another account session, never enables", () => {
    let identity: RemoteHostsIdentity = A;
    const service = new RemoteHostsService({ controller: () => null, authorizer: entitling(A.account, B.account), identity: () => identity, emit: () => {} });
    const waiting = service.request(OWNER);
    // The gate went off while the turn-on waited for main's entitlement read.
    expect(service.setEnabled(OWNER, false)).toEqual({ enabled: false });
    expect(service.setEnabled(OWNER, true, waiting)).toEqual({ enabled: false, reason: "superseded" });
    expect(service.active).toBe(false);
    // Another window's request supersedes nothing.
    const mine = service.request(OWNER);
    service.request(SECOND);
    expect(service.setEnabled(OWNER, true, mine)).toEqual({ enabled: true });
    service.setEnabled(OWNER, false);
    const before = service.request(OWNER);
    identity = B;
    expect(service.setEnabled(OWNER, true, before)).toEqual({ enabled: false, reason: "superseded" });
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

  it("publishes the verified state when a session ends, and refuses calls until it is connected again", async () => {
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
    // It comes back by itself: this Connect joins that try.
    expect(await service.connect(OWNER, HOST)).toEqual({ ok: true });
    expect(opened()).toBe(2);
  });

  it("drops a read result once the host session it ran on ended", async () => {
    const { service, hold, carrier, c } = await connectedService();
    const workspaceId = await workspace(service);
    hold.type = "read";
    const read = service.read(OWNER, HOST, "workspace.get", workspaceDestination(workspaceId), {});
    await until(() => hold.held, "the read result to be held");
    // The host session ends (a disconnect, or a revoked grant) while the result is in flight; the feature stays on.
    const live = (await c.controller.connect(HOST)) as { ok: true; session: RemoteHostSession };
    live.session.close();
    hold.type = null;
    hold.ids.clear();
    carrier.release();
    expect(await read).toEqual({ ok: false, reason: "host-changed" });
    expect(service.active).toBe(true);
    // A pending read whose session was replaced by a distinct one is dropped the same way, and the replacement stays.
    expect(await service.connect(OWNER, HOST)).toEqual({ ok: true });
    const original = sessionOf(service);
    const pending0 = original.pending.bind(original);
    let reached!: () => void;
    const atService = new Promise<void>(resolve => (reached = resolve));
    let releasePending!: () => void;
    const pendingGate = new Promise<void>(resolve => (releasePending = resolve));
    original.pending = async () => {
      const result = await pending0();
      reached();
      await pendingGate;
      return result;
    };
    const pending = service.pending(OWNER, HOST);
    await atService;
    original.close();
    await original.ended;
    expect(await service.connect(OWNER, HOST)).toEqual({ ok: true });
    const replacement = sessionOf(service);
    expect(replacement).not.toBe(original);
    releasePending();
    expect(await pending).toEqual({ ok: false, reason: "host-changed" });
    expect(replacement.closed).toBe(false);
    expect(service.hosts(OWNER).hosts).toEqual([expect.objectContaining({ hostId: HOST, connected: true })]);
  });

  it("hands back only the outcome of an operation the host confirmed after its session changed: no content to open", async () => {
    const { service, c } = await connectedService();
    const live = (await c.controller.connect(HOST)) as { ok: true; session: RemoteHostSession };
    const operate = live.session.operate.bind(live.session);
    // The host confirms the operation, and its session ends before main hands the result back.
    live.session.operate = async (...args: Parameters<RemoteHostSession["operate"]>) => {
      const result = await operate(...args);
      expect(result).toMatchObject({ ok: true, result: { workspaceId: expect.any(String) } });
      live.session.close();
      return result;
    };
    expect(await service.operate(OWNER, HOST, "workspace.create", repoDestination("web"), {})).toEqual({ ok: true, operationId: expect.any(String) });
    // A fact on the host: nothing is left uncertain for it.
    expect(c.controller.uncertainSends(HOST)).toEqual([]);
  });

  it("keeps an operation whose result never arrived uncertain, with its id to follow it up", async () => {
    const { service, hold, carrier, c } = await connectedService();
    hold.type = "operate";
    const created = service.operate(OWNER, HOST, "workspace.create", repoDestination("web"), {});
    await until(() => hold.held, "the operation result to be held");
    // The connection ends with the result still in flight.
    const live = (await c.controller.connect(HOST)) as { ok: true; session: RemoteHostSession };
    live.session.close();
    const outcome = await created;
    hold.type = null;
    hold.ids.clear();
    carrier.release();
    expect(outcome).toEqual({ ok: false, reason: "uncertain", operationId: expect.any(String) });
    expect(c.controller.uncertainSends(HOST)).toEqual([expect.objectContaining({ operationId: outcome.operationId })]);
  });

  it("refuses a read or pending list whose grant lapsed while it was out, with nothing else changing", async () => {
    const { service, hold, carrier, h } = await connectedService({ expiresAt: START + 60_000 });
    const workspaceId = await workspace(service);
    for (const type of ["read", "pending"] as const) {
      hold.type = type;
      hold.held = false;
      const call = type === "read" ? service.read(OWNER, HOST, "workspace.get", workspaceDestination(workspaceId), {}) : service.pending(OWNER, HOST);
      await until(() => hold.held, `the ${type} result to be held`);
      h.clock.now = START + 120_000;
      hold.type = null;
      hold.ids.clear();
      carrier.release();
      expect(await call, type).toEqual({ ok: false, reason: "expired" });
      h.clock.now = START;
    }
  });

  it("never forwards a snapshot whose grant lapsed while it was held, and keeps the cursor so a renewed Connect syncs it", async () => {
    const { service, hold, carrier, h, events } = await setup({ expiresAt: START + 60_000 });
    expect(service.setEnabled(OWNER, true)).toEqual({ enabled: true });
    hold.type = "snapshot";
    const attempt = service.connect(OWNER, HOST);
    await until(() => hold.held, "the snapshot to be held");
    h.clock.now = START + 120_000;
    hold.type = null;
    hold.ids.clear();
    carrier.release();
    expect((await attempt).ok).toBe(false);
    expect(events().filter(event => event.kind === "sync")).toEqual([]);
  });

  it("hands back only the outcome of an operation whose grant lapsed while it was out, with nothing else changing", async () => {
    const { service, hold, carrier, h, c } = await connectedService({ expiresAt: START + 60_000 });
    hold.type = "operate";
    const created = service.operate(OWNER, HOST, "workspace.create", repoDestination("web"), {});
    await until(() => hold.held, "the operation result to be held");
    h.clock.now = START + 120_000;
    hold.type = null;
    hold.ids.clear();
    carrier.release();
    // Confirmed on the host, so a success; the workspace it made is not handed out under the lapsed grant.
    expect(await created).toEqual({ ok: true, operationId: expect.any(String) });
    expect(c.controller.uncertainSends(HOST)).toEqual([]);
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
    const session = sessionOf(service);
    service.setEnabled(OWNER, false);
    const before = events().length;
    h.port.text(turnId, "second");
    // Once the session's run has ended nothing more can arrive from it.
    await session.ended;
    expect(events().slice(before)).toEqual([]);
  });
});

describe("connecting again by itself", () => {
  const listed = (service: RemoteHostsService) => service.hosts(OWNER).hosts[0]!.reconnects === true;
  /** The app closed and opened again: a new admission over the same folders. */
  const restart = (service: RemoteHostsService) => {
    service.setEnabled(OWNER, false);
    expect(service.setEnabled(OWNER, true)).toEqual({ enabled: true });
  };

  it("keeps a paired computer after a temporary Relay refusal and tries again with growing pauses", async () => {
    const { service, c } = await setup();
    service.setEnabled(OWNER, true);
    const connect = vi.spyOn(c.controller, "connect").mockResolvedValue({
      ok: false, reading: { state: "unreachable", cause: "relay-unavailable" },
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      expect(await service.connect(OWNER, HOST)).toEqual({ ok: false, reason: "not-connected" });
      for (const [before, pause] of [[1, 2000], [2, 10_000], [3, 30_000]] as const) {
        await vi.advanceTimersByTimeAsync(pause - 1);
        expect(connect).toHaveBeenCalledTimes(before);
        await vi.advanceTimersByTimeAsync(1);
        expect(connect).toHaveBeenCalledTimes(before + 1);
      }
      expect(listed(service)).toBe(true);
    } finally {
      service.disconnect(OWNER, HOST);
      vi.useRealTimers();
      connect.mockRestore();
    }
  });

  it("connects what the person left connected, and nothing they only paired", async () => {
    const { service, opened } = await setup();
    service.setEnabled(OWNER, true);
    restart(service);
    await settle(20);
    expect([opened(), listed(service)]).toEqual([0, false]);
    expect(await service.connect(OWNER, HOST)).toEqual({ ok: true });
    expect(listed(service)).toBe(true);
    restart(service);
    await until(() => service.hosts(OWNER).hosts[0]!.connected, "the connection the app made by itself");
    expect(opened()).toBe(2);
  });

  it("stops at Disconnect, which keeps the pairing, until the next Connect", async () => {
    const { service, opened, events, c } = await connectedService();
    const session = sessionOf(service);
    expect(service.disconnect(SECOND, HOST)).toEqual({ ok: false, reason: "not-authorized" });
    expect(session.closed).toBe(false);
    expect(service.disconnect(OWNER, HOST)).toEqual({ ok: true });
    await session.ended;
    expect(events().at(-1)).toMatchObject({ kind: "hosts", hosts: [{ hostId: HOST, connected: false, state: null }] });
    expect(await service.read(OWNER, HOST, "workspace.list", undefined, {})).toEqual({ ok: false, reason: "not-connected" });
    expect(c.controller.paired()).toHaveLength(1);
    restart(service);
    await settle(20);
    expect([opened(), listed(service)]).toEqual([1, false]);
    expect(await service.connect(OWNER, HOST)).toEqual({ ok: true });
    expect(listed(service)).toBe(true);
  });

  it("ends a connection still being made, and hands out none", async () => {
    for (const held of ["challenge", "snapshot"] as const) {
      const { service, hold, carrier, events, c } = await setup();
      service.setEnabled(OWNER, true);
      if (held === "challenge") hold.inbound = "challenge";
      else hold.type = "snapshot";
      const attempt = service.connect(OWNER, HOST);
      await until(() => hold.held, `the held ${held}`);
      expect(service.disconnect(OWNER, HOST)).toEqual({ ok: true });
      expect(await attempt).toEqual({ ok: false, reason: "not-connected" });
      hold.inbound = null;
      hold.type = null;
      hold.ids.clear();
      carrier.release();
      expect(events().filter(event => event.kind === "sync")).toEqual([]);
      expect([c.controller.status(HOST).connected, listed(service)]).toEqual([false, false]);
      expect(service.hosts(OWNER).hosts[0]!.state).toBeNull();
      expect(await service.connect(OWNER, HOST)).toEqual({ ok: true });
    }
  });

  it("does not take a fresh snapshot for the window after a Disconnect", async () => {
    const { service, opened } = await connectedService();
    const again = service.resync(OWNER, HOST);
    expect(service.disconnect(OWNER, HOST)).toEqual({ ok: true });
    expect(await again).toEqual({ ok: false, reason: "not-connected" });
    expect(opened()).toBe(1);
  });

  it("stops for a computer that turned the person away, while connected or when tried", async () => {
    const live = await connectedService();
    live.h.controllers.revoke(live.host.controllerId);
    await until(() => !listed(live.service), "the end of the access");
    expect(live.service.hosts(OWNER).hosts[0]).toMatchObject({ connected: false, state: "access-revoked" });

    const away = await connectedService();
    away.service.setEnabled(OWNER, false);
    away.h.controllers.revoke(away.host.controllerId);
    away.service.setEnabled(OWNER, true);
    await until(() => !listed(away.service), "the refusal");
    restart(away.service);
    await settle(20);
    expect(away.opened()).toBe(2);
  });

  it("keeps one that is only switched off, which can still be told to stop", async () => {
    const { service, h, opened } = await connectedService();
    await h.transport.stop();
    await until(() => opened() === 2 && !service.hosts(OWNER).hosts[0]!.connected, "the try after the drop");
    restart(service);
    await until(() => opened() === 3, "the try at the start");
    await settle(20);
    expect([opened(), listed(service)]).toEqual([3, true]);
    expect(service.disconnect(OWNER, HOST)).toEqual({ ok: true });
    restart(service);
    await settle(20);
    expect([opened(), listed(service)]).toEqual([3, false]);
  });

  it("says when a Disconnect could not be kept, and still ends the connection", async () => {
    const { service, c } = await connectedService();
    const { set } = c.controller.reconnects;
    c.controller.reconnects.set = () => { throw new Error("disk full"); };
    expect(service.disconnect(OWNER, HOST)).toEqual({ ok: false, reason: "unavailable" });
    expect(service.hosts(OWNER).hosts[0]).toMatchObject({ connected: false, reconnects: true });
    c.controller.reconnects.set = set;
    expect(service.disconnect(OWNER, HOST)).toEqual({ ok: true });
    expect(listed(service)).toBe(false);
  });
});

it("keeps the last view across fast switches and pauses only after the screen stays locked or hidden", async () => {
  const { service, events, sent, hold, carrier } = await connectedService();
  const a = { hostId: HOST, workspaceId: crypto.randomUUID(), chatId: crypto.randomUUID() };
  const b = { ...a, chatId: crypto.randomUUID() };
  const focus = () => events().filter(e => e.kind === "focus").map(e => e.chats);
  const address = ({ workspaceId, chatId }: typeof a) => ({ workspaceId, chatId });
  expect(sent.some(f => f.type === "chat-focus")).toBe(false);
  service.watch(OWNER, [HOST], [a]);
  await until(() => focus().length === 1, "first view");
  hold.type = "chat-focus";
  service.watch(OWNER, [HOST], [b]);
  await until(() => hold.held, "second view");
  service.watch(OWNER, [HOST], [a]);
  hold.type = null;
  carrier.release();
  await until(() => focus().length === 3, "back to the first");
  expect(focus()).toEqual([[address(a)], [address(b)], [address(a)]]);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    service.watch(OWNER, [], [a], true);
    vi.advanceTimersByTime(1500);
    service.watch(OWNER, [HOST], [a]);
    vi.advanceTimersByTime(2000);
    service.locked(true);
    vi.advanceTimersByTime(1999);
    expect(sent.filter(f => f.type === "chat-focus")).toHaveLength(3);
    vi.advanceTimersByTime(1);
  } finally { vi.useRealTimers(); }
  await until(() => focus().length === 4, "locked");
  service.watch(OWNER, [], [a], true);
  service.locked(false);
  service.watch(OWNER, [HOST], [a]);
  await until(() => focus().length === 5, "visible again");
  service.watch(OWNER, [HOST]);
  await until(() => focus().length === 6, "disabled");
  expect(focus().slice(3)).toEqual([[], [address(a)], null]);
});
