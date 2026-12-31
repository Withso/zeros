// Gate 2.6b, main's side: a host's content reaches the window as one stream
// per connection, numbered by what main delivered (the sync is 0, each event
// the next number), with the host's own boot and sequence as ordering only.
// The window can ask for a resync from a snapshot, and can follow up, retry
// or dismiss an uncertain send by id; it never sees a send's parameters.

import { remoteGithubSigned } from "@zeros/protocol/remote-github";
import { nodeRemoteCrypto } from "../../../src/engine/host/device-keys";
import { HostGithubAccess, pullRequestDigest } from "../../../src/engine/host/github-access";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { REMOTE_OPERATION_CATALOG_READ } from "@zeros/protocol/remote-operation-catalog";
import { applyRemoteStream, type RemoteHostContent } from "../../../src/renderer/platform/bridge/remote-host-stream";
import { REMOTE_AUTHORITY_REFUSALS } from "@zeros/protocol/remote-authority";
import { HostDirectory } from "../../../src/engine/host/host-directory";
import { askDirectoryAt } from "../../../src/engine/host/directory-requests";
import { HostRepositories } from "../../../src/engine/host/repositories";
import { enroll, permissions } from "./shared-host-cases";
import {
  FULL, HOST, operation, repoDestination, settle, startHarness, tempDir, uuid, workspaceDestination, type Harness,
} from "../../../src/engine/transport/__tests__/remote-host-fixtures";
import { RemoteHostBridge, type RemoteHostsMessage } from "../../../src/renderer/platform/bridge/remote-host-bridge";
import { RemoteNotices, type RemoteNotice } from "../notices";
import { OverdueList } from "../reconnect-list";
import { forgetSaved } from "../workspace-storage";
import { SavedHistory } from "../saved-history";
import { randomUUID } from "node:crypto";
import type { HandoutDraft, HandoutFrame } from "../../../shared/agent-handout";
import type { HandoverComputer, HandoverSent } from "../../../shared/agent-handover";
import { HandoutCarrier } from "../handout-carrier";
import type { Standing } from "../device-registration";
import { RemoteHostsService, type RemoteHostsCaller, type RemoteHostsEvent, type RemoteHostsIdentity } from "../service";
import { RemoteHostSession } from "../controller";
import { pairWithHarness, socketCarrier, testController, type CarrierScript, type DropGate } from "./controller-fixtures";

type Frame = Record<string, unknown>;
const sessionOf = (service: RemoteHostsService) => (service as unknown as { sessions: Map<string, RemoteHostSession> }).sessions.get(HOST)!;
/** Only the open connection waits this short: connecting keeps its normal limit, however slow the machine is. */
const answerWithin = (service: RemoteHostsService, timeoutMs: number) => {
  (sessionOf(service) as unknown as { options: { timeoutMs: number } }).options.timeoutMs = timeoutMs;
};
type Delivered = Extract<RemoteHostsEvent, { kind: "event" | "sync" }>;

const A: RemoteHostsIdentity = { account: "account-a", session: "session-1" };
const OWNER: RemoteHostsCaller = { contents: 1, document: 0, appWindow: true };
const SECOND: RemoteHostsCaller = { contents: 2, document: 0, appWindow: false };

const harnesses: Harness[] = [];
afterEach(async () => {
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

async function connected(options: {
  fixedDirectoryClock?: boolean;
  timeoutMs?: number; expiresIn?: number; shared?: "enrolled" | "unenrolled"; registrations?: ConstructorParameters<typeof RemoteHostsService>[0]["registrations"];
  handouts?: (service: () => RemoteHostsService, now: () => number) => HandoutCarrier;
  github?: ConstructorParameters<typeof RemoteHostsService>[0]["github"];
  handedOn?: ConstructorParameters<typeof RemoteHostsService>[0]["handedOn"];
  cloudQuestions?: ConstructorParameters<typeof RemoteHostsService>[0]["cloudQuestions"];
  /** The computer can reach GitHub for its people. */
  publishing?: true;
} = {}) {
  const dir = tempDir();
  const enrolled = options.shared === "enrolled";
  const identity = enrolled ? { ...A, account: uuid(34) } : A;
  type Machine = { offlineHistory?: "allowed" | "prohibited"; project?: number };
  let register: ((controllerKey: string | null, caps: typeof permissions, machine?: Machine) => Promise<void>) | undefined;
  const h = await startHarness(dir, { device: {}, sharedTurns: !!options.shared,
    ...(options.publishing && { github: ({ db, signer }) => ({ github: new HostGithubAccess({ signer, deviceKey: () => undefined, ask: async () => { throw new Error("asked"); },
      project: id => (db.prepare("SELECT project FROM host_repository_github WHERE repository_id=?").get(id) as { project: string } | undefined)?.project ?? null }) }) }),
    directory: !enrolled ? undefined : async deps => {
      const repo = tempDir();
      onTestFinished(() => rmSync(repo, { recursive: true, force: true }));
      execFileSync("git", ["init", "-q", repo]);
      new HostRepositories(deps.db, { profileRoot: dir, desktopRoots: [] }).approve("web", repo);
      const plane = await enroll(deps.db, { ...deps.identity, hostKey: deps.signer.publicKey }, []);
      // Match the app's frozen clock when a test compares deadlines a few milliseconds apart.
      const at = Date.now();
      const directory = HostDirectory.open(options.fixedDirectoryClock
        ? { ...deps, clock: { wall: () => at, awake: () => 0 } }
        : deps)!;
      register = async (controllerKey, caps, { project, ...machine } = {}) => {
        plane.publish({ machine: { ...plane.facts.machine, ...machine }, members: controllerKey === null ? [] : [{
          accountId: identity.account, name: "Arun", role: "member", trusted: true, fullTerminal: false, git: null,
          projects: [{ projectId: plane.facts.projects[0]!.projectId, revision: project ?? plane.facts.revision, capabilities: caps, otherWorkspaces: true, workspaceLimit: null }],
          devices: [controllerKey],
        }] });
        const question = directory.question();
        const reply = await askDirectoryAt(plane.origin)(question.signed, AbortSignal.timeout(5_000));
        expect(directory.take(reply, question)).toMatchObject({ ok: true, fresh: true });
      };
      return directory;
    },
  });
  harnesses.push(h);
  const sent: Frame[] = [];
  /** `lose`: what is held never comes, and what follows it does. */
  const hold = { type: null as string | null, ids: new Set<string>(), held: false, lose: false };
  const script: CarrierScript = {
    outbound: frame => {
      sent.push(frame);
      if (hold.type !== null && frame.type === hold.type) hold.ids.add(String(frame.id));
    },
    inbound: frame => {
      if (frame.type === "result" && hold.ids.has(String(frame.id))) {
        hold.held = true;
        return hold.lose ? [] : "hold";
      }
      return "pass";
    },
  };
  const gate: DropGate = { dropNext: false };
  /** Set: the computer can't be reached. */
  const away = { on: false };
  const carrier = new Proxy(socketCarrier(() => h.socketPath, gate, script), {
    apply: (open, self, args) => away.on ? { ok: false, evidence: { kind: "ended", code: 255, signal: null } } : Reflect.apply(open, self, args),
  });
  const c = await testController(carrier, { now: () => h.clock.now, account: identity.account, ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}) });
  const paired = await pairWithHarness(h, c, { web: options.shared ? permissions : FULL }, options.expiresIn === undefined ? undefined : h.clock.now + options.expiresIn);
  const update = async (caps: typeof permissions, machine?: Machine) => register?.(paired.controllerKey, caps, machine);
  const tell = () => { for (const id of h.controllers.activeControllerIds()) h.controllers.accessChanged(id); };
  await update(permissions);
  const emitted: RemoteHostsEvent[] = [], alerts: RemoteNotice[] = [], open = new Set<string>();
  const service: RemoteHostsService = new RemoteHostsService({
    ...(options.handedOn && { handedOn: options.handedOn }),
    ...(options.cloudQuestions && { cloudQuestions: options.cloudQuestions }),
    ...(options.handouts && { handouts: options.handouts(() => service, () => h.clock.now) }),
    ...(options.github && { github: options.github }),
    notices: new RemoteNotices({
      show: notice => { alerts.push(notice); open.add(notice.chatId); },
      close: prefix => { for (const id of open) if (id.startsWith(prefix)) open.delete(id); },
    }, () => h.clock.now),
    controller: account => (account === identity.account ? c.controller : null),
    ...(options.registrations && { registrations: options.registrations }),
    authorizer: { entitled: () => true },
    identity: () => identity,
    emit: (_owner, event) => emitted.push(event),
    now: () => h.clock.now,
  });
  expect(service.setEnabled(OWNER, true)).toEqual({ enabled: true });
  expect(await service.connect(OWNER, HOST)).toEqual({ ok: true });
  const delivered = () => emitted.filter((event): event is Delivered => event.kind === "event" || event.kind === "sync");
  return { h, c, service, emitted, delivered, sent, hold, gate, away, carrier, alerts, open, update, tell, leave: async () => { await register!(null, permissions); tell(); } };
}

async function startTurn(service: RemoteHostsService, chatId = uuid(91)) {
  const created = await service.operate(OWNER, HOST, "workspace.create", repoDestination("web"), {});
  const workspaceId = (created.result as { workspaceId: string }).workspaceId;
  expect((await service.operate(OWNER, HOST, "chats.upsert", workspaceDestination(workspaceId), { chat: { chatId } })).ok).toBe(true);
  const started = await service.operate(OWNER, HOST, "AGENT_PROMPT", workspaceDestination(workspaceId), { chatId, prompt: "fix it" });
  return { workspaceId, chatId, turnId: (started.result as { turnId: string }).turnId };
}

describe("alerts for work on another computer", () => {
  it.each(["enrolled", "unenrolled"] as const)("come from what the host sends, close once answered, and name nothing from the chat (%s)", async shared => {
    const { service, h, alerts, open, delivered } = await connected({ shared });
    const { workspaceId, chatId, turnId } = await startTurn(service);
    await until(() => h.port.turns.has(turnId), "the provider start");
    h.port.permission(turnId);
    await until(() => alerts.length === 1, "the alert");
    const asked = delivered().flatMap(e => e.kind === "event" && e.event.kind === "permission" ? [e.event] : [])[0]!;
    expect(alerts).toEqual([{ chatId: `remote:${HOST}:${workspaceId}:${chatId}`, workspaceName: "studio.local", kind: "approval", about: asked.requestId }]);
    const { requestId, resolverEpoch } = asked;
    expect(await service.answer(OWNER, HOST, { destination: { hostId: HOST, workspaceId }, requestId, resolverEpoch, turnId, kind: "permission" } as never, { decision: "allow" })).toMatchObject({ ok: true });
    expect(open.size).toBe(0);
    h.port.text(turnId, "planted text");
    h.port.finish(turnId, "end_turn");
    await until(() => alerts.length === 2, "the end");
    expect(alerts[1]).toMatchObject({ kind: "finished", about: turnId });
    expect(JSON.stringify(alerts)).not.toMatch(/planted|fix it/);
  });

  it("close when the person is taken off the computer, and none follows", async () => {
    const { service, h, alerts, open, leave } = await connected({ shared: "enrolled" });
    const { turnId } = await startTurn(service);
    await until(() => h.port.turns.has(turnId), "the provider start");
    h.port.permission(turnId);
    await until(() => open.size === 1, "the alert");
    await leave();
    await until(() => open.size === 0, "the alert to close");
    await settle(50);
    expect(alerts).toHaveLength(1);
  });
});

it("says once in the app's log why it ended all connections, and nothing without any", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {}); onTestFinished(() => { warn.mockRestore(); });
  const { service } = await connected(), said = () => warn.mock.calls.flat();
  service.setEnabled(OWNER, false); service.setEnabled(OWNER, true); service.contentsEnded(OWNER.contents);
  expect(said()).toEqual(["[remote-hosts] connection ended here computer=all reason=turned-off"]);
});

it("says which chat there ended a turn, and each time the line is up again, for work that chats here handed on", async () => {
  const heard: unknown[] = [], computerBack = vi.fn(), cloudQuestions = { cards: () => [], elsewhere: () => [], goesOn: () => [], has: () => false, press: async () => "over" as const, seated: () => {}, listed: () => {}, computerBack };
  const { service, h } = await connected({ cloudQuestions, handedOn: { ended: (...at) => { heard.push(["ended", ...at]); }, back: hostId => { heard.push(["back", hostId]); } } });
  expect([heard, computerBack.mock.calls.length]).toEqual([[["back", HOST]], 1]);
  const { workspaceId, chatId, turnId } = await startTurn(service);
  await until(() => h.port.turns.has(turnId), "the provider start");
  h.port.text(turnId, "Working"); await settle(20);
  expect(heard).toHaveLength(1);
  h.port.finish(turnId, "end_turn");
  await until(() => heard.length === 2, "the end");
  expect(heard[1]).toEqual(["ended", HOST, workspaceId, chatId]);
  sessionOf(service).close();
  await until(() => heard.length === 3, "the new connection");
  expect([heard[2], computerBack.mock.calls.length]).toEqual([["back", HOST], 2]);
});

describe("work that an agent there wants to hand to another computer", () => {
  const TOWER = uuid(55), ME = uuid(34);
  const there: HandoverComputer = { computer: TOWER, name: "tower", online: true, takesWork: "asks", repositories: [], agents: [] };
  async function world() {
    const deliver = vi.fn(async (_handover: unknown, agreed: boolean): Promise<HandoverSent> => agreed ? { state: "started", workspaceId: uuid(56), chatId: uuid(57), computer: "tower" } : { state: "ask", computer: "tower", repository: "website" });
    const tower = { hostId: TOWER, name: "tower", online: true, repositories: {}, labels: { web: "website" } };
    const w = await connected({ shared: "enrolled", registrations: { start: () => {}, forget: () => {}, stop: () => {}, organizationOf: async () => undefined, owners: async () => new Map([[HOST, null], [TOWER, null]]) } as never,
      handouts: (service, now) => new HandoutCarrier({
        control: { deliver: deliver as never, computers: async () => [there], carriedCloud: () => null, mayGoOn: async () => true },
        person: () => ({ accountId: ME }), offers: host => service().handoverHosts().asks(host), dates: host => service().handoverHosts().dates(host), owners: () => service().handoverHosts().owners(),
        hosts: { list: () => { const own = service().handoverHosts().list(); return own.length ? [...own, tower] : []; }, read: (...input) => service().handoverHosts().read(...input) },
        cards: { show: card => service().handoutCards.show(card), goOn: question => service().handoutCards.goOn(question), over: askId => service().handoutCards.over(askId) }, now,
      }) });
    const { workspaceId, chatId } = await startTurn(w.service), out = w.h.handouts!;
    const draft = (): HandoutDraft => ({ handoverId: randomUUID(), beganIn: null, from: { workspaceId, chatId, title: "Benchmarks", depth: 0, mode: "ask" }, handOns: 1, personAt: 1,
      to: { kind: "new-chat", at: { at: "computer", computerId: TOWER }, projectId: "web", workspace: { kind: "new", name: null, baseBranch: null }, provider: "claude", model: null, effort: null, name: null, mode: "ask" }, text: "Run the benchmarks" });
    const cards = () => w.emitted.flatMap(event => event.kind === "handouts" ? [event.cards] : []).at(-1) ?? [];
    await vi.waitFor(async () => expect(await out.places(ME)).toHaveLength(1), 5_000);
    return { ...w, workspaceId, chatId, out, draft, deliver, cards };
  }

  it("is asked in its chat, alerts once, and goes out only with the yes of the window that main admitted", async () => {
    const w = await world(), work = w.draft(), done = w.out.send(ME, work, () => true);
    await until(() => w.cards().length === 1, "the card");
    const { askId } = w.cards()[0]!;
    expect(w.cards()).toMatchObject([{ hostId: HOST, computer: "tower", repository: "website", draft: { from: work.from, to: work.to, text: work.text } }]);
    expect(w.alerts).toEqual([{ chatId: `remote:${HOST}:${w.workspaceId}:${w.chatId}`, workspaceName: "studio.local", kind: "approval", about: askId }]);
    expect(await w.service.pressHandout(SECOND, askId, true)).toEqual({ ok: false, reason: "not-authorized" });
    expect(w.deliver.mock.calls.map(([, agreed]) => agreed)).toEqual([false]);
    // A page that asks for more than its card offers gets this one yes, and nothing is kept.
    expect(await w.service.pressHandout(OWNER, askId, true, true)).toEqual({ ok: true, result: "taken" });
    expect(await done).toEqual({ state: "started", workspaceId: uuid(56), chatId: uuid(57) });
    expect(w.deliver.mock.calls.map(([, agreed]) => agreed)).toEqual([false, true]);
    expect([w.cards(), w.open.size, await w.service.pressHandout(OWNER, askId, true)]).toEqual([[], 0, { ok: true, result: "over" }]);
  });

  it("asks in the chat there whether its agents may go on, alerts once also after a new connection, and takes back what that computer takes back", async () => {
    const w = await world(), said = vi.fn(() => true), chat = { chatId: w.chatId, workspaceId: w.workspaceId, accountId: ME, times: 50 };
    const asked = () => w.emitted.flatMap(event => event.kind === "handouts" ? [event.goOn] : []).at(-1) ?? [];
    w.out.goOn([chat], said); await until(() => asked().length === 1, "the question");
    const { askId } = asked()[0]!;
    expect(asked()).toEqual([{ askId, hostId: HOST, workspaceId: w.workspaceId, chatId: w.chatId, times: 50 }]);
    sessionOf(w.service).close(); await until(() => asked().length === 0, "the end of the line"); await until(() => asked().length === 1, "the new line");
    expect(w.alerts).toEqual([{ chatId: `remote:${HOST}:${w.workspaceId}:${w.chatId}`, workspaceName: "studio.local", kind: "approval", about: askId }]);
    expect(await w.service.pressHandout(OWNER, askId, true)).toEqual({ ok: true, result: "taken" });
    expect([said.mock.calls, w.deliver.mock.calls, asked(), w.open.size]).toEqual([[[chat, true]], [], [], 0]);
    w.out.goOn([], said); w.out.goOn([chat], said); await until(() => asked().length === 1, "the next question");
    w.out.goOn([], said); await until(() => asked().length === 0, "its end"); expect([w.alerts.length, w.open.size]).toEqual([2, 0]);
  });

  it("tells a computer that can't be read now from one that doesn't know this", async () => {
    const w = await world(), { asks, takes, carries } = w.service.handoverHosts(), read = vi.spyOn(w.service, "read");
    expect([await asks(HOST), await takes(HOST), await carries(HOST)]).toEqual([{ follows: true, cloud: true, ends: true, goOn: true }, true, true]);
    for (const reason of ["no-answer", "revalidating", "not-connected"]) {
      read.mockResolvedValue({ ok: false, reason } as never);
      expect([await asks(HOST), await takes(HOST), await carries(HOST)], reason).toEqual([undefined, null, null]);
    }
    read.mockResolvedValue({ ok: false, reason: "not-available" } as never);
    expect([await asks(HOST), await takes(HOST), await carries(HOST)]).toEqual([null, false, false]);
  });

  it("shows after a pause exactly what still waits", async () => {
    const w = await world(), stop = new AbortController();
    // Another app of the same person, which goes on while this one asks for the person's role again.
    const other = { accountId: ME, send: (frame: HandoutFrame) => { if ("ask" in frame && frame.ask.kind !== "card") queueMicrotask(() => w.out.answer(other, frame.ask.askId, frame.ask.kind === "places" ? { places: [there] } : { sent: { state: "ask" } })); } };
    w.out.open(other); await w.out.places(ME);
    const first = w.out.send(ME, w.draft(), () => true, stop.signal);
    await until(() => w.cards().length === 1, "the first card");
    const ends = w.service.suspend()!;
    stop.abort(); expect(await first).toEqual({ state: "ended" });
    await settle(20); expect(w.cards()).toHaveLength(1);
    w.service.resume(ends);
    await until(() => w.cards().length === 0, "the first card to go");
    const paused = w.service.suspend()!, second = { ...w.draft(), text: "The second" }; void w.out.send(ME, second, () => true); await settle(50);
    expect(w.cards()).toEqual([]);
    w.service.resume(paused);
    await until(() => w.cards()[0]?.draft.text === second.text, "the second card");
    expect(w.cards()).toHaveLength(1);
  });

  it("goes with the connection, and is back with it while the agent still waits", async () => {
    const w = await world(); void w.out.send(ME, w.draft(), () => true);
    await until(() => w.cards().length === 1, "the card");
    const { askId } = w.cards()[0]!;
    await w.service.disconnect(OWNER, HOST); await until(() => w.cards().length === 0, "it to go");
    expect(w.open.size).toBe(0);
    await w.service.connect(OWNER, HOST); await until(() => w.cards()[0]?.askId === askId, "it to be back");
    w.service.setEnabled(OWNER, false);
    expect(await w.service.pressHandout(OWNER, askId, true)).toMatchObject({ ok: false });
  });
});

it("takes a workspace out of the window and refuses its late answers once the person may no longer see it", async () => {
  const { c, service, emitted, hold, carrier, leave } = await connected({ shared: "enrolled" });
  const { workspaceId, chatId } = await startTurn(service);
  const window = workspaceDestination(workspaceId);
  expect(await service.openWorkspace(OWNER, HOST, workspaceId)).toMatchObject({ ok: true });
  expect(await service.devicePrompts(OWNER, { hostId: HOST, workspaceId, chatId }, { do: "list" })).toMatchObject({ ok: true });
  hold.type = "read";
  const late = service.read(OWNER, HOST, "chats.list", window, {});
  await until(() => hold.held, "the answer");
  // It arrives while the app asks again, and the news right after it: in any other order the answer is not late.
  const token = service.suspend()!;
  hold.type = null;
  hold.ids.clear();
  carrier.release();
  await leave();
  // Main hears of it at once, and tells the window only after the pause.
  await until(() => c.controller.repositoryOf(HOST, workspaceId) === undefined, "the host's news");
  expect(emitted.some(event => event.kind === "access")).toBe(false);
  service.resume(token);
  expect(await late).toEqual({ ok: false, reason: "binding-changed" });
  await until(() => emitted.some(event => event.kind === "access"), "the news");
  expect(emitted.filter(event => event.kind === "access")).toEqual([{ kind: "access", hostId: HOST, changed: [], removed: [workspaceId] }]);
  expect(await service.read(OWNER, HOST, "workspace.get", window, {})).toMatchObject({ ok: false });
  expect(await service.devicePrompts(OWNER, { hostId: HOST, workspaceId, chatId }, { do: "list" })).toMatchObject({ ok: false });
});

describe("chats kept on this device", () => {
  const page = { method: "history" as const, messages: [{ id: "m1", role: "agent" as const, text: "private answer" }], before: null, shown: [{ msgId: "host:workspace:1:chat:2", createdAt: 7 }] };
  const allowed = { offlineHistory: "allowed", project: 5 } as const;
  type World = Pick<Awaited<ReturnType<typeof connected>>, "c" | "service">;

  async function kept(options: Parameters<typeof connected>[0] = { shared: "enrolled" }) {
    const world = await connected(options), { service, update, tell } = world;
    await update(permissions, allowed);
    tell();
    await until(() => !service.hosts(OWNER).hosts[0]!.historyProhibited, "the permission to keep chats");
    const { workspaceId, chatId } = await startTurn(service);
    const chat = { hostId: HOST, workspaceId, chatId };
    const open = async () => {
      const { scope } = (await service.openWorkspace(OWNER, HOST, workspaceId)).result as { scope: { accessRevision: string; bindingGeneration: number } };
      return { accessRevision: scope.accessRevision, bindingGeneration: scope.bindingGeneration };
    };
    const seen = await open();
    return { ...world, chat, seen, open, read: () => service.savedHistory(OWNER, chat), save: (under = seen) => service.saveHistory(OWNER, chat, under, page, names) };
  }
  const listed = (workspaceId: string, name = "zeros/fix") =>
    ({ workspaceId, name, repository: { repositoryId: "web", name: "website" }, github: "acme/web", projectId: uuid(80), status: "in-review", updatedAt: 7 });
  const names = {
    workspace: { title: "Fix it", branch: "zeros/fix", repository: { repositoryId: "web", name: "web" } },
    chat: { title: "First", agentId: "opencode", updatedAt: 7 }, github: "acme/web",
  };
  const restart = async (
    { c, carrier, h }: Pick<Awaited<ReturnType<typeof connected>>, "c" | "carrier" | "h">, account: string,
    known?: NonNullable<ConstructorParameters<typeof RemoteHostsService>[0]["registrations"]>,
  ) => {
    const again = await testController(carrier, { now: () => h.clock.now, account, dir: c.dir, sealing: c.sealing }), events: RemoteHostsEvent[] = [];
    const restarted = new RemoteHostsService({
      controller: () => again.controller, authorizer: { entitled: () => true }, identity: () => ({ ...A, account }), emit: (_owner, event) => events.push(event), now: () => h.clock.now,
      ...(known && { registrations: known }),
    });
    restarted.setEnabled(OWNER, true);
    return { restarted, events };
  };
  const registrations = (organizationId?: string) => ({
    start: async () => "later" as const, forget: () => {}, stop: () => {}, organizationOf: async () => organizationId,
  });
  const files = ({ c }: World) => readdirSync(c.profile.root).filter(name => name.startsWith("workspace-saved-history-"));
  const disconnect = async ({ service }: World) => {
    service.disconnect(OWNER, HOST);
    await until(() => !service.hosts(OWNER).hosts[0]!.connected, "the end of the connection");
  };

  it.each(["enrolled", "unenrolled"] as const)("saves from the first chat on, and opens it without a connection, also after a restart (%s)", async shared => {
    const world = await kept({ shared }), { service, c, h } = world;
    expect(service.hosts(OWNER).hosts[0]).toMatchObject({ savesHistory: true });
    expect(await world.save()).toEqual({ ok: true });
    expect(await world.read()).toEqual({ ok: true, result: page });
    await disconnect(world);
    expect(await world.save()).toEqual({ ok: false, reason: "not-connected" });
    expect(await world.read()).toEqual({ ok: true, result: page });
    expect(await service.savedHistory(OWNER, { ...world.chat, chatId: uuid(92) })).toEqual({ ok: false, reason: "not-available" });
    expect(await service.savedHistory(SECOND, world.chat)).toEqual({ ok: false, reason: "not-authorized" });

    const identity = { ...A, account: shared === "enrolled" ? uuid(34) : A.account };
    const again = await testController(world.carrier, { now: () => h.clock.now, account: identity.account, dir: c.dir, sealing: c.sealing });
    const restarted = new RemoteHostsService({
      controller: () => again.controller, authorizer: { entitled: () => true }, identity: () => identity, emit: () => {}, now: () => h.clock.now,
    });
    restarted.setEnabled(OWNER, true);
    expect(await restarted.savedHistory(OWNER, world.chat)).toEqual({ ok: true, result: page });
    expect(restarted.keepHistory(OWNER, false)).toEqual({ ok: true });
    expect(files(world)).toEqual([]);
    expect(await restarted.savedHistory(OWNER, world.chat)).toEqual({ ok: false, reason: "not-available" });
    // Off is the person's own word, also at the next start and for a computer of their own.
    const { restarted: later } = await restart(world, identity.account);
    expect(later.keepHistory(SECOND, true)).toEqual({ ok: false, reason: "not-authorized" });
    expect(await later.connect(OWNER, HOST)).toEqual({ ok: true });
    expect(later.historyState(OWNER)).toMatchObject({ result: { on: false } });
    expect(later.hosts(OWNER).hosts[0]).not.toHaveProperty("savesHistory");
    await later.openWorkspace(OWNER, HOST, world.chat.workspaceId);
    expect(await later.saveHistory(OWNER, world.chat, world.seen, page)).toEqual({ ok: false, reason: "not-available" });
    expect(later.keepHistory(OWNER, true)).toEqual({ ok: true });
    expect(later.hosts(OWNER).hosts[0]).toMatchObject({ savesHistory: true });
  });

  it("saves nothing, and nothing in the clear, while the keychain is locked", async () => {
    const world = await kept({ shared: "unenrolled" }), { service, c } = world;
    const locked = vi.spyOn(c.sealing, "available").mockResolvedValue(false);
    expect(await world.save()).toEqual({ ok: false, reason: "unavailable" });
    expect(await service.saveWorkspaces(OWNER, HOST, [listed(world.chat.workspaceId)])).toEqual({ ok: false, reason: "unavailable" });
    expect(files(world)).toEqual([]);
    for (const name of readdirSync(c.profile.root).filter(name => name.startsWith("workspace-")))
      expect(readFileSync(join(c.profile.root, name), "utf8")).not.toMatch(/private answer|zeros\/fix/);
    locked.mockRestore();
    expect(await world.save()).toEqual({ ok: true });
  });

  it("says whether chats are kept, how many and how large, and what an organization forbids", async () => {
    const world = await kept(), { service, update, tell } = world;
    expect(service.historyState(SECOND)).toEqual({ ok: false, reason: "not-authorized" });
    expect(service.historyState(OWNER)).toEqual({ ok: true, result: { on: true, count: 0, bytes: 0 } });
    await world.save();
    const [file] = files(world);
    expect(service.historyState(OWNER)).toEqual({ ok: true, result: { on: true, count: 1, bytes: statSync(`${world.c.profile.root}/${file}`).size } });
    expect(service.clearHistory(OWNER)).toEqual({ ok: true });
    expect(service.historyState(OWNER)).toEqual({ ok: true, result: { on: true, count: 0, bytes: 0 } });
    expect(service.hosts(OWNER).hosts[0]).not.toHaveProperty("historyProhibited");
    await update(permissions, { ...allowed, offlineHistory: "prohibited" });
    tell();
    await until(() => !!service.hosts(OWNER).hosts[0]!.historyProhibited, "the organization's rule");
    service.keepHistory(OWNER, false);
    expect(service.hosts(OWNER).hosts[0]).toMatchObject({ historyProhibited: true });
  });

  it("saves what the window read, and gives it back under the same ids once the computer is away", async () => {
    const world = await kept(), { service, h, chat, emitted } = world, unused = async () => { throw new Error("Unexpected window command"); };
    const turnId = [...h.port.turns.keys()][0]!;
    h.port.text(turnId, "an answer");
    h.port.finish(turnId, "end_turn");
    const view = new RemoteHostBridge({ active: () => true, commands: {
      list: async () => service.hosts(OWNER), connect: unused, disconnect: unused, operate: unused, answer: unused, handout: unused, pending: unused, resync: unused, prompts: unused, files: unused,
      uncertain: unused, checkStatus: unused, retry: unused, dismiss: unused,
      open: (...args) => service.openWorkspace(OWNER, ...args), operations: hostId => service.read(OWNER, hostId, REMOTE_OPERATION_CATALOG_READ, undefined, {}),
      read: (...args) => service.read(OWNER, ...args),
      history: async action => action.do === "read" ? service.savedHistory(OWNER, action) : action.do === "save" ? service.saveHistory(OWNER, action, action, action.page) : unused(),
    } });
    onTestFinished(() => view.close());
    await view.refresh();
    const chatId = `remote:${HOST}:${chat.workspaceId}:${chat.chatId}`;
    const { messages } = (await view.request({ type: "WORKSPACE_REQUEST", op: "messages.window", params: { chatId, limit: 200 } })).result as { messages: { msgId: string }[] };
    expect(messages.length).toBeGreaterThan(1);
    await until(() => files(world).some(name => name.endsWith(".sealed")), "the page");
    await disconnect(world);
    view.apply(emitted.filter(event => event.kind === "hosts").at(-1) as RemoteHostsMessage);
    expect((await view.savedMessages(chatId))?.map(message => message.id)).toEqual(messages.map(row => row.msgId));
  });

  it("lists after a restart what opens without a connection, and lets a message be saved for it", async () => {
    const world = await kept({ shared: "enrolled", registrations: registrations(uuid(77)) }), { service, chat } = world;
    await until(() => service.hosts(OWNER).hosts[0]!.organizationId === uuid(77), "the organization");
    await world.save();
    service.disconnect(OWNER, HOST);
    const { restarted } = await restart(world, uuid(34));
    const draft = { do: "save" as const, operationId: uuid(93), text: "later" };
    expect(await restarted.devicePrompts(OWNER, chat, draft)).toEqual({ ok: false, reason: "not-connected" });
    expect(await restarted.savedChats(SECOND)).toEqual({ ok: false, reason: "not-authorized" });
    expect(await restarted.savedChats(OWNER)).toEqual({ ok: true, result: { chats: [{ ...chat, ...names, savedAt: world.h.clock.now, organizationId: uuid(77) }] } });
    expect(await restarted.devicePrompts(OWNER, chat, draft)).toMatchObject({ ok: true, result: { prompts: [{ text: "later", state: "unsent" }] } });
    expect(await restarted.connect(OWNER, HOST)).toEqual({ ok: true });
    await expect.poll(async () => ((await restarted.devicePrompts(OWNER, chat, { do: "list" })).result as { prompts: { state: string }[] }).prompts[0]?.state).not.toBe("unsent");
    restarted.keepHistory(OWNER, false);
    expect(await restarted.savedChats(OWNER)).toEqual({ ok: true, result: { chats: [] } });
  });

  it("keeps a saved chat when the computer's list passes its limit while the chat is checked", async () => {
    const told = vi.spyOn(SavedHistory.prototype, "access");
    const world = await kept({ shared: "enrolled", registrations: registrations() }), { service, h } = world;
    await world.save();
    await disconnect(world);
    const read = RemoteHostSession.prototype.read, asked: string[] = [];
    // An empty list grants nothing, so main itself refuses what it asks after that.
    const refused = vi.spyOn(RemoteHostSession.prototype, "read").mockImplementation(async function (this: RemoteHostSession, ...args: Parameters<typeof read>) {
      if (args[0] !== "workspace.get") return read.apply(this, args);
      if (asked.push(args[0]) === 1) h.clock.now += told.mock.lastCall![1].expiresInMs!;
      return { ok: false, reason: "repository-not-granted" };
    });
    onTestFinished(() => { told.mockRestore(); refused.mockRestore(); });
    expect(await service.connect(OWNER, HOST)).toEqual({ ok: true });
    await until(() => asked.length > 0, "the check");
    await settle(20);
    refused.mockRestore();
    await disconnect(world);
    expect(await service.connect(OWNER, HOST)).toEqual({ ok: true });
    await until(() => files(world).length > 0, "the saved chat");
    expect(await world.read()).toEqual({ ok: true, result: page });
  });

  it.each([true, false])("explains the host limit on a cold start with the deadline already passed (%s)", async passed => {
    const told = vi.spyOn(SavedHistory.prototype, "access");
    onTestFinished(() => told.mockRestore());
    const world = await kept({ fixedDirectoryClock: true, shared: "enrolled" }), { service, h, chat } = world;
    expect(await world.save()).toEqual({ ok: true });
    const end = h.clock.now + told.mock.lastCall![1].expiresInMs!;
    world.away.on = true;
    await disconnect(world);
    service.contentsEnded(OWNER.contents);
    h.clock.now = passed ? end : end - 20;
    const { restarted, events } = await restart(world, uuid(34));
    expect(restarted.hosts(OWNER).hosts[0]?.expired).toBe(passed ? true : undefined);
    h.clock.now = end;
    await until(() => !!events.filter(e => e.kind === "hosts").at(-1)?.hosts[0]?.expired, "the offline deadline");
    expect(await restarted.savedChats(OWNER)).toEqual({ ok: true, result: { chats: [] } });
    expect(await restarted.savedHistory(OWNER, chat)).toEqual({ ok: false, reason: "not-available" });
    world.away.on = false;
    await world.update(permissions, allowed);
    expect(await restarted.connect(OWNER, HOST)).toEqual({ ok: true });
    expect(restarted.hosts(OWNER).hosts[0]).not.toHaveProperty("expired");
  });

  it("keeps the later host deadline without extending an older page, even after a clock change", async () => {
    const world = await kept(), { c, h, service, chat } = world;
    const alias = c.store.get(HOST)!.pairingAlias, savedAt = h.clock.now, first = c.controller.overdue.until(alias)!;
    expect(await world.save()).toEqual({ ok: true });
    // The computer answers again, but the page on disk could not be renewed.
    const cache = c.controller.openHistoryCache()!;
    const open = vi.spyOn(c.controller, "openHistoryCache").mockReturnValue(cache);
    const renew = vi.spyOn(cache, "renew").mockResolvedValue(undefined);
    onTestFinished(() => { open.mockRestore(); renew.mockRestore(); });
    h.clock.now += 6 * 60_000;
    await world.update(permissions, allowed);
    world.tell();
    await until(() => !!renew.mock.calls.length, "the later answer");
    expect(c.controller.overdue.until(alias)).toBeGreaterThan(first);
    await disconnect(world);
    service.contentsEnded(OWNER.contents);
    // An earlier restart could still list the old page, but it cannot set the host's deadline.
    h.clock.now = first - 1;
    const { restarted: before } = await restart(world, uuid(34));
    expect(await before.savedChats(OWNER)).toMatchObject({ result: { chats: [{ chatId: chat.chatId }] } });
    h.clock.now = first + 1;
    expect(before.hosts(OWNER).hosts[0]).not.toHaveProperty("expired");
    before.contentsEnded(OWNER.contents);
    const { restarted } = await restart(world, uuid(34));
    for (const now of [first + 1, savedAt - 1]) {
      h.clock.now = now;
      expect(restarted.hosts(OWNER).hosts[0]).not.toHaveProperty("expired");
      expect(await restarted.savedChats(OWNER)).toEqual({ ok: true, result: { chats: [] } });
      expect(await restarted.savedHistory(OWNER, chat)).toEqual({ ok: false, reason: "not-available" });
    }
    expect(files(world)).toHaveLength(1);
  });

  it.each(["missing", "damaged"])("stays offline with a %s host deadline and keeps the expired page closed", async state => {
    const world = await kept(), { c, h, service, chat } = world;
    await world.save();
    await disconnect(world);
    service.contentsEnded(OWNER.contents);
    const file = join(c.profile.root, "host-limits.json");
    if (state === "missing") rmSync(file);
    else writeFileSync(file, "[");
    h.clock.now += 86_400_000;
    const { restarted } = await restart(world, uuid(34));
    expect(restarted.hosts(OWNER).hosts[0]).not.toHaveProperty("expired");
    expect(await restarted.savedHistory(OWNER, chat)).toEqual({ ok: false, reason: "not-available" });
    expect(files(world)).toHaveLength(1);
  });

  it.each(["forget", "sign out"])("drops the host deadline on %s", async action => {
    const world = await kept(), { c, service } = world;
    const alias = c.store.get(HOST)!.pairingAlias;
    await disconnect(world);
    expect(new OverdueList(c.profile.root).until(alias)).toBeDefined();
    world.h.clock.now += 86_400_000;
    await service.savedChats(OWNER);
    expect(service.hosts(OWNER).hosts[0]?.expired).toBe(true);
    if (action === "forget") {
      expect(service.forget(OWNER, HOST)).toEqual({ ok: true });
      await pairWithHarness(world.h, c, { web: permissions });
      expect(c.store.get(HOST)!.pairingAlias).not.toBe(alias);
      expect(service.hosts(OWNER).hosts[0]).not.toHaveProperty("expired");
    } else {
      service.contentsEnded(OWNER.contents);
      forgetSaved(c.profile.root, uuid(34));
      const { restarted } = await restart(world, uuid(34));
      expect(restarted.hosts(OWNER).hosts[0]).not.toHaveProperty("expired");
    }
    expect(new OverdueList(c.profile.root).until(alias)).toBeUndefined();
  });

  it("drops the host deadline when the computer answers as a personal one", async () => {
    const world = await kept(), { c } = world;
    const alias = c.store.get(HOST)!.pairingAlias;
    expect(c.controller.overdue.until(alias)).toBeDefined();
    const frame = HostDirectory.prototype.frame;
    const own = vi.spyOn(HostDirectory.prototype, "frame").mockImplementation(function (this: HostDirectory, ...args) {
      return { ...frame.apply(this, args), machine: { kind: "personal", offlineHistory: "allowed" } };
    });
    onTestFinished(() => own.mockRestore());
    world.tell();
    await until(() => c.controller.overdue.until(alias) === undefined, "the personal computer");
    expect(new OverdueList(c.profile.root).until(alias)).toBeUndefined();
  });

  it("says when a computer's limit passed, also after a restart, and takes it back when the computer answers", async () => {
    const told = vi.spyOn(SavedHistory.prototype, "access");
    onTestFinished(() => told.mockRestore());
    const world = await kept({ fixedDirectoryClock: true, shared: "enrolled", registrations: registrations() }), { service, h, emitted } = world;
    const expired = (events: RemoteHostsEvent[]) => events.filter(event => event.kind === "hosts").at(-1)?.hosts[0]?.expired;
    await world.save();
    service.disconnect(OWNER, HOST);
    const { restarted, events } = await restart(world, uuid(34));
    h.clock.now += told.mock.lastCall![1].expiresInMs! - 10;
    // Near the limit both look again within milliseconds.
    for (const each of [service, restarted]) expect(await each.savedChats(OWNER)).toMatchObject({ result: { chats: [{ chatId: world.chat.chatId }] } });
    expect([expired(emitted), expired(events)]).toEqual([undefined, undefined]);
    h.clock.now += 10;
    await until(() => !!expired(emitted) && !!expired(events), "the limit");
    for (const each of [service, restarted]) expect(await each.savedChats(OWNER)).toEqual({ ok: true, result: { chats: [] } });
    expect(await service.connect(OWNER, HOST)).toEqual({ ok: true });
    expect(expired(emitted)).toBeUndefined();
    h.clock.now += 86_400_000;
    await service.savedChats(OWNER);
    expect(service.hosts(OWNER).hosts[0]).toMatchObject({ connected: true, expired: true });
  });

  it.each(["enrolled", "unenrolled"] as const)("remembers a chat limit reached without an answer across a restart (%s)", async shared => {
    const world = await kept({ shared }), { service, h, away, chat } = world;
    const limited = shared === "enrolled", account = limited ? uuid(34) : A.account;
    expect(await world.save()).toEqual({ ok: true });
    away.on = true;
    await disconnect(world);
    h.clock.now += 86_400_000;
    await service.savedChats(OWNER);
    expect(service.hosts(OWNER).hosts[0]?.expired).toBe(limited ? true : undefined);
    service.contentsEnded(OWNER.contents);

    const { restarted } = await restart(world, account);
    expect(restarted.hosts(OWNER).hosts[0]?.expired).toBe(limited ? true : undefined);
    expect(await restarted.savedHistory(OWNER, chat)).toEqual(limited ? { ok: false, reason: "not-available" } : { ok: true, result: page });
    away.on = false;
    await world.update(permissions, allowed);
    expect(await restarted.connect(OWNER, HOST)).toEqual({ ok: true });
    expect(restarted.hosts(OWNER).hosts[0]).not.toHaveProperty("expired");
    await disconnect({ ...world, service: restarted });
    restarted.contentsEnded(OWNER.contents);
    const { restarted: later } = await restart(world, account);
    expect(later.hosts(OWNER).hosts[0]).not.toHaveProperty("expired");
  });

  it("keeps a computer's chats closed after it said it can't tell who may use it, until it answers", async () => {
    const world = await kept(), { service } = world;
    await world.save();
    const refusal = vi.spyOn(HostDirectory.prototype, "refusal").mockReturnValue("directory-expired");
    onTestFinished(() => refusal.mockRestore());
    await disconnect(world);
    expect(await service.connect(OWNER, HOST)).toEqual({ ok: false, reason: "directory-expired" });
    expect(await world.read()).toEqual({ ok: false, reason: "not-available" });

    const { restarted } = await restart(world, uuid(34));
    const closed = async () => {
      expect(restarted.hosts(OWNER).hosts[0]).toMatchObject({ expired: true });
      expect(await restarted.savedChats(OWNER)).toEqual({ ok: true, result: { chats: [] } });
      expect(await restarted.savedHistory(OWNER, world.chat)).toEqual({ ok: false, reason: "not-available" });
    };
    await closed();
    // Not reaching it is no answer.
    world.gate.dropNext = true;
    expect(await restarted.connect(OWNER, HOST)).toMatchObject({ ok: false });
    await closed();
    refusal.mockRestore();
    expect(await restarted.connect(OWNER, HOST)).toEqual({ ok: true });
    expect(restarted.hosts(OWNER).hosts[0]).not.toHaveProperty("expired");
    restarted.disconnect(OWNER, HOST);
    expect(await restarted.savedHistory(OWNER, world.chat)).toMatchObject({ ok: true });
  });

  it.each([
    ["remote-access-paused", true], ["not-connected", false],
  ] as const)("ends the connection while Zeros has paused connections, keeps what is saved here, and connects again by itself: %s", async (reason, known) => {
    const world = await kept(), { service, tell } = world, words = REMOTE_AUTHORITY_REFUSALS as Record<string, string>, text = words["remote-access-paused"]!;
    // An app from before the word.
    if (!known) delete words["remote-access-paused"];
    onTestFinished(() => { words["remote-access-paused"] = text; });
    await world.save();
    const refusal = vi.spyOn(HostDirectory.prototype, "refusal").mockReturnValue("remote-access-paused");
    onTestFinished(() => refusal.mockRestore());
    tell();
    await until(() => !service.hosts(OWNER).hosts[0]!.connected, "the end of the connection");
    expect(await service.connect(OWNER, HOST)).toEqual({ ok: false, reason });
    expect(service.hosts(OWNER).hosts[0]).toMatchObject({ connected: false, reconnects: true, savesHistory: true });
    expect(service.hosts(OWNER).hosts[0]!.paused).toBe(true);
    expect(await world.read()).toEqual({ ok: true, result: page });
    refusal.mockRestore();
    await until(() => service.hosts(OWNER).hosts[0]!.connected, "the next try");
    expect(service.hosts(OWNER).hosts[0]).not.toHaveProperty("paused");
    expect(await world.read()).toEqual({ ok: true, result: page });
  });

  it("says no longer that Zeros paused a computer once the person leaves it, since nothing would ask again", async () => {
    const { service, tell } = await kept();
    const refusal = vi.spyOn(HostDirectory.prototype, "refusal").mockReturnValue("remote-access-paused");
    onTestFinished(() => refusal.mockRestore());
    tell();
    await until(() => service.hosts(OWNER).hosts[0]!.paused === true, "the pause");
    service.disconnect(OWNER, HOST);
    expect(service.hosts(OWNER).hosts[0]).not.toHaveProperty("paused");
    expect(service.hosts(OWNER).hosts[0]).not.toHaveProperty("reconnects");
  });

  it("drops nothing of a workspace named again under the access it already had", async () => {
    const world = await kept(), { service, chat, emitted, tell } = world, unknown = uuid(95);
    await world.save();
    const frame = HostDirectory.prototype.frame;
    const named = vi.spyOn(HostDirectory.prototype, "frame").mockImplementationOnce(function (this: HostDirectory, controllerId, moved) {
      return frame.call(this, controllerId, { removed: [], ...moved, changed: [{ workspaceId: chat.workspaceId, accessRevision: world.seen.accessRevision }, { workspaceId: unknown, accessRevision: "f".repeat(64) }] });
    });
    onTestFinished(() => named.mockRestore());
    tell();
    await until(() => emitted.some(event => event.kind === "access"), "the news");
    expect(emitted.filter(event => event.kind === "access")).toEqual([{ kind: "access", hostId: HOST, changed: [unknown], removed: [], listed: [chat.workspaceId] }]);
    expect(files(world)).toHaveLength(1);
    expect(await world.save()).toEqual({ ok: true });
    expect(await world.read()).toMatchObject({ ok: true });
  });

  it("removes a chat whose access moved, and refuses to save what was read before", async () => {
    const world = await kept(), { service, update, tell } = world;
    await world.save();
    expect(files(world)).toHaveLength(1);
    await update(permissions, { ...allowed, project: 6 });
    tell();
    await until(() => files(world).length === 0, "the removal");
    expect(await world.save()).toEqual({ ok: false, reason: "host-changed" });
    const seen = await world.open();
    expect(seen.accessRevision).not.toBe(world.seen.accessRevision);
    expect(await world.save(seen)).toEqual({ ok: true });
    await world.leave();
    await until(() => files(world).length === 0, "the second removal");
    expect(await world.read()).toMatchObject({ ok: false });
  });

  it("stops a page still being saved when access ends", async () => {
    const world = await kept(), { service, c } = world;
    let finish!: () => void, started!: () => void;
    const held = new Promise<void>(resolve => { finish = resolve; }), entered = new Promise<void>(resolve => { started = resolve; });
    const seal = c.sealing.seal.bind(c.sealing);
    vi.spyOn(c.sealing, "seal").mockImplementationOnce(async text => { started(); await held; return seal(text); });
    const saving = world.save();
    await entered;
    await world.leave();
    await until(() => world.emitted.some(event => event.kind === "access" && event.removed.length > 0), "the news");
    finish();
    await saving;
    expect(files(world)).toEqual([]);
  });

  it("asks about every saved chat after a connection, and removes one whose access moved while this device was away", async () => {
    const world = await kept(), { service, update } = world;
    await world.save();
    await disconnect(world);
    expect(await service.connect(OWNER, HOST)).toEqual({ ok: true });
    expect(await world.read()).toMatchObject({ ok: true });
    await disconnect(world);
    await update(permissions, { ...allowed, project: 9 });
    expect(await world.read()).toMatchObject({ ok: true });
    expect(await service.connect(OWNER, HOST)).toEqual({ ok: true });
    await until(() => files(world).length === 0, "the removal");
    expect(await world.read()).toMatchObject({ ok: false });
  });

  it("removes everything and closes the window's workspaces when the computer says this person is no longer a member", async () => {
    const world = await kept(), { service, emitted } = world;
    await world.save();
    await disconnect(world);
    await world.leave();
    emitted.length = 0;
    expect(await service.connect(OWNER, HOST)).toMatchObject({ ok: false });
    expect(files(world)).toEqual([]);
    expect(emitted.filter(event => event.kind === "access")).toEqual([{ kind: "access", hostId: HOST, changed: [], removed: [world.chat.workspaceId] }]);
  });

  it("follows an organization: pages stop opening at its limit, and go when it forbids them", async () => {
    const world = await kept(), { service, h, update, tell } = world;
    await world.save();
    await disconnect(world);
    h.clock.now += 86_400_000 - 60_000;
    expect(await world.read()).toMatchObject({ ok: true });
    h.clock.now += 60_000;
    expect(await world.read()).toEqual({ ok: false, reason: "not-available" });
    expect(files(world)).toHaveLength(1);
    expect(await service.connect(OWNER, HOST)).toEqual({ ok: true });
    // Confirmed again, so it opens for as long as the computer now says.
    expect(await world.read()).toMatchObject({ ok: true });
    await disconnect(world);
    expect(await world.read()).toMatchObject({ ok: true });
    expect(await service.connect(OWNER, HOST)).toEqual({ ok: true });
    await update(permissions, { offlineHistory: "prohibited", project: 5 });
    tell();
    await until(() => files(world).length === 0, "the removal");
    expect(service.hosts(OWNER).hosts[0]).not.toHaveProperty("savesHistory");
    expect(await world.save()).toEqual({ ok: false, reason: "not-available" });
  });

  describe("and the names of its workspaces", () => {
    const nameFiles = ({ c }: World) => readdirSync(c.profile.root).filter(name => /^workspace-names-.*\.sealed$/.test(name));
    const zeros = (answer: Partial<Standing> | null) => {
      const says = { answer };
      return { says, standing: vi.fn(async () => {
        if (!says.answer) throw new Error("offline");
        return { gone: [], confirmed: [], projects: {}, names: {}, ...says.answer };
      }) };
    };
    const shown = async (service: RemoteHostsService) => (await service.savedWorkspaces(OWNER)).result as { hosts: { hostId: string; organizationId?: string | null; workspaces: { workspaceId: string }[] }[] };
    const save = ({ service }: World, ...workspaces: ReturnType<typeof listed>[]) => service.saveWorkspaces(OWNER, HOST, workspaces);

    it("are there after a restart before any connection, also with saving off and where an organization forbids it", async () => {
      const world = await kept({ shared: "enrolled", registrations: registrations(uuid(77)) }), { service, update, tell, chat } = world;
      await until(() => service.hosts(OWNER).hosts[0]!.organizationId === uuid(77), "the organization");
      service.keepHistory(OWNER, false);
      await update(permissions, { ...allowed, offlineHistory: "prohibited" });
      tell();
      await until(() => !!service.hosts(OWNER).hosts[0]!.historyProhibited, "the organization's rule");
      const row = listed(chat.workspaceId, "From a first message");
      expect(await save(world, row, listed(uuid(96)), { ...row, repository: { repositoryId: "other", name: "web" } })).toEqual({ ok: true });
      service.disconnect(OWNER, HOST);
      expect(await save(world, row)).toEqual({ ok: false, reason: "not-connected" });
      const { restarted } = await restart(world, uuid(34));
      // Only what the computer listed itself.
      expect(await restarted.savedWorkspaces(OWNER)).toEqual({ ok: true, result: { hosts: [{ hostId: HOST, organizationId: uuid(77), savedAt: world.h.clock.now, workspaces: [row] }] } });
      expect(await restarted.savedChats(OWNER)).toEqual({ ok: true, result: { chats: [] } });
      expect(await restarted.savedWorkspaces(SECOND)).toEqual({ ok: false, reason: "not-authorized" });
      const { restarted: other } = await restart(world, uuid(35));
      expect(await shown(other)).toEqual({ hosts: [] });
    });

    it("hide past the computer's limit, and come back once Zeros lists this device's own key there, when nothing else of it opens", async () => {
      const { says, standing } = zeros({}), world = await kept({ shared: "enrolled", registrations: { ...registrations(uuid(77)), standing } }), { service, h, chat } = world;
      await world.save();
      await save(world, listed(chat.workspaceId));
      await disconnect(world);
      h.clock.now += 86_400_000;
      service.reconnect();
      service.disconnect(OWNER, HOST);
      // Its administrator is given the computer too, also without being one of its people.
      await until(() => standing.mock.calls.length > 0, "the question");
      await settle(20);
      expect(service.hosts(OWNER).hosts[0]).toMatchObject({ expired: true, unconfirmed: true });
      expect(await shown(service)).toEqual({ hosts: [] });
      expect(nameFiles(world)).toHaveLength(1);
      says.answer = { confirmed: [HOST] };
      service.reconnect();
      service.disconnect(OWNER, HOST);
      await until(() => !service.hosts(OWNER).hosts[0]!.unconfirmed, "Zeros' word");
      expect((await shown(service)).hosts[0]!.workspaces).toHaveLength(1);
      expect(service.hosts(OWNER).hosts[0]).toMatchObject({ expired: true });
      expect(await service.savedChats(OWNER)).toEqual({ ok: true, result: { chats: [] } });
      // Only names were renewed. The host's own limit still passed while offline.
      const { restarted } = await restart(world, uuid(34));
      expect((await shown(restarted)).hosts[0]!.workspaces).toHaveLength(1);
      expect(restarted.hosts(OWNER).hosts[0]).toMatchObject({ expired: true });
      expect(await restarted.savedChats(OWNER)).toEqual({ ok: true, result: { chats: [] } });
      h.clock.now += 86_400_000;
      expect(await shown(restarted)).toEqual({ hosts: [] });
    });

    it("ask Zeros before the limit passes, so they never go and come back", async () => {
      const { standing } = zeros({ confirmed: [HOST] }), world = await kept({ shared: "enrolled", registrations: { ...registrations(uuid(77)), standing } }), { service, h, chat } = world;
      await save(world, listed(chat.workspaceId));
      await disconnect(world);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        service.keepHistory(OWNER, true);
        standing.mockClear();
        for (let hour = 0; hour < 48; hour++) {
          h.clock.now += 3_600_000;
          await vi.advanceTimersByTimeAsync(60_000);
          for (let turn = 0; turn < 5; turn++) await new Promise(resolve => setImmediate(resolve));
          expect(service.hosts(OWNER).hosts[0]).not.toHaveProperty("unconfirmed");
        }
        expect(standing.mock.calls.length).toBeLessThan(5);
      } finally {
        vi.useRealTimers();
      }
    });

    it("go one by one as the computer takes them away, while connected and from its next list", async () => {
      const world = await kept(), { service, chat, leave } = world;
      const second = ((await service.operate(OWNER, HOST, "workspace.create", repoDestination("web"), {})).result as { workspaceId: string }).workspaceId;
      await save(world, listed(chat.workspaceId), listed(second));
      expect((await shown(service)).hosts[0]!.workspaces.map(row => row.workspaceId)).toEqual([chat.workspaceId, second]);
      await disconnect(world);
      expect(await service.connect(OWNER, HOST)).toEqual({ ok: true });
      await save(world, listed(second));
      expect((await shown(service)).hosts[0]!.workspaces.map(row => row.workspaceId)).toEqual([second]);
      // Gone from the computer while this device was away.
      await disconnect(world);
      world.h.port.workspaces.delete([...world.h.port.workspaces.keys()].at(-1)!);
      expect(await service.connect(OWNER, HOST)).toEqual({ ok: true });
      await expect.poll(async () => (await shown(service)).hosts.flatMap(host => host.workspaces)).toEqual([]);
      await save(world, listed(chat.workspaceId));
      await leave();
      await expect.poll(async () => (await shown(service)).hosts.flatMap(host => host.workspaces)).toEqual([]);
    });

    it("go with Forget, and once the computer says this person is no longer a member, also after a restart", async () => {
      const world = await kept(), { service, chat, leave } = world;
      await save(world, listed(chat.workspaceId));
      await disconnect(world);
      const { restarted, events } = await restart(world, uuid(34));
      expect((await shown(restarted)).hosts).toHaveLength(1);
      await leave();
      expect(await restarted.connect(OWNER, HOST)).toMatchObject({ ok: false });
      expect(nameFiles(world)).toEqual([]);
      expect(events.filter(event => event.kind === "access")).toEqual([{ kind: "access", hostId: HOST, changed: [], removed: [chat.workspaceId] }]);

      const own = await kept({ shared: "unenrolled" });
      await save(own, listed(own.chat.workspaceId));
      expect(nameFiles(own)).toHaveLength(1);
      expect(own.service.forget(OWNER, HOST)).toEqual({ ok: true });
      expect(nameFiles(own)).toEqual([]);
    });

    it("go with its chats once Zeros no longer lists the computer for this person, and stay when Zeros gives no answer", async () => {
      const world = await kept(), { service, chat } = world;
      await world.save();
      await save(world, listed(chat.workspaceId));
      await disconnect(world);
      const { says, standing } = zeros(null), { restarted, events } = await restart(world, uuid(34), { ...registrations(), standing });
      await until(() => standing.mock.calls.length > 0, "the question");
      await settle(20);
      expect((await shown(restarted)).hosts).toHaveLength(1);
      says.answer = { gone: [HOST] };
      restarted.reconnect();
      await until(() => events.some(event => event.kind === "access"), "the news");
      expect(events.filter(event => event.kind === "access")).toEqual([{ kind: "access", hostId: HOST, changed: [], removed: [chat.workspaceId] }]);
      expect([...nameFiles(world), ...files(world)]).toEqual([]);
      expect(await shown(restarted)).toEqual({ hosts: [] });
    });

    it.each([["it had named it there before", true], ["it never had", false]])("go with its chats once Zeros names the computer without this device's own key, where %s", async (_, before) => {
      const world = await kept(), { chat, c } = world;
      await world.save();
      await save(world, listed(chat.workspaceId));
      await disconnect(world);
      const { says, standing } = zeros(before ? { confirmed: [HOST] } : {}), { restarted } = await restart(world, uuid(34), { ...registrations(), standing });
      await until(() => standing.mock.calls.length > 0, "the question");
      await settle(20);
      expect((await shown(restarted)).hosts).toHaveLength(1);
      says.answer = {};
      restarted.reconnect();
      await until(() => standing.mock.calls.length > 1, "the next question");
      await settle(20);
      expect([nameFiles(world).length > 0, files(world).length > 0, restarted.hosts(OWNER).hosts[0]!.state === "access-revoked"]).toEqual([!before, !before, before]);
      expect(c.store.get(HOST)).toBeDefined();
    });

    it("go with the chats of a project Zeros says this person no longer has there, and stay when it doesn't say", async () => {
      const { says, standing } = zeros({ confirmed: [HOST] }), world = await kept({ shared: "enrolled", registrations: { ...registrations(uuid(77)), standing } }), { service, chat } = world;
      const second = ((await service.operate(OWNER, HOST, "workspace.create", repoDestination("web"), {})).result as { workspaceId: string }).workspaceId;
      await world.save();
      await save(world, listed(chat.workspaceId), { ...listed(second), projectId: uuid(81) });
      await disconnect(world);
      const { restarted, events } = await restart(world, uuid(34), { ...registrations(uuid(77)), standing });
      const ids = async () => (await shown(restarted)).hosts.flatMap(host => host.workspaces.map(row => row.workspaceId));
      const ask = async () => {
        const before = standing.mock.calls.length;
        restarted.reconnect();
        await until(() => standing.mock.calls.length > before, "the question");
        await settle(20);
      };
      restarted.disconnect(OWNER, HOST);
      await ask();
      expect(await ids()).toEqual([chat.workspaceId, second]);
      says.answer = { confirmed: [HOST], projects: { [HOST]: [uuid(81)] } };
      await ask();
      await expect.poll(ids).toEqual([second]);
      expect(await restarted.savedChats(OWNER)).toEqual({ ok: true, result: { chats: [] } });
      expect(events.filter(event => event.kind === "access")).toEqual([{ kind: "access", hostId: HOST, changed: [], removed: [chat.workspaceId] }]);
      says.answer = { confirmed: [HOST], projects: { [HOST]: [] } };
      await ask();
      await expect.poll(ids).toEqual([]);
    });

    it("learn their organization when it is known only later", async () => {
      let tellOrganization!: (id: string) => void;
      const organization = new Promise<string>(resolve => { tellOrganization = resolve; });
      const world = await kept({ shared: "enrolled", registrations: { ...registrations(), organizationOf: () => organization } }), { service, chat } = world;
      await save(world, listed(chat.workspaceId));
      expect((await shown(service)).hosts[0]).not.toHaveProperty("organizationId");
      tellOrganization(uuid(77));
      await expect.poll(async () => (await shown(service)).hosts[0]!.organizationId).toBe(uuid(77));
    });
  });
});

describe("the window's stream of a host's content", () => {
  it.each(["enrolled", "unenrolled"] as const)("applies every shared stream frame and reconnects with a permission open (%s)", async shared => {
    const { service, h, delivered, emitted } = await connected({ shared });
    const { workspaceId, chatId, turnId } = await startTurn(service);
    await until(() => h.port.turns.has(turnId), "the provider start");
    h.port.permission(turnId);
    const dest = workspaceDestination(workspaceId);
    expect(await service.operate(OWNER, HOST, "AGENT_PROMPT", dest, { chatId, prompt: "later" }))
      .toMatchObject({ result: { state: "queued" } });
    await until(() => delivered().some(e => e.kind === "event" && e.event.kind === "permission"), "the permission");
    expect(await service.resync(OWNER, HOST)).toEqual({ ok: true });
    expect(await service.operate(OWNER, HOST, "AGENT_CANCEL", dest, { chatId, turnId })).toMatchObject({ result: { cancelled: true } });
    await until(() => delivered().some(e => e.kind === "event" && e.event.kind === "queue"), "the pause");
    const unused = async () => { throw new Error("Unexpected window command"); };
    const view = new RemoteHostBridge({ active: () => true, commands: {
      list: async () => service.hosts(OWNER), connect: unused, disconnect: unused, operate: unused, answer: unused, handout: unused, pending: unused,
      open: (...args) => service.openWorkspace(OWNER, ...args), operations: hostId => service.read(OWNER, hostId, REMOTE_OPERATION_CATALOG_READ, undefined, {}), read: (...args) => service.read(OWNER, ...args), resync: unused, prompts: unused, files: unused, history: unused, uncertain: unused, checkStatus: unused, retry: unused, dismiss: unused,
    } });
    let content: RemoteHostContent | null = null;
    let snapshots = 0;
    for (const frame of delivered()) {
      const next = applyRemoteStream(content, frame);
      expect(next.outcome, frame.kind === "sync" ? "sync" : frame.event.kind).toEqual({ kind: "applied" });
      content = next.content!;
      if (frame.kind === "sync" && ++snapshots === 2) {
        expect(Object.values(content.prompts)).toMatchObject([{ turnId, kind: "permission" }]);
        expect(content.workspaces[workspaceId]?.access !== undefined).toBe(shared === "enrolled");
        expect(content.transcripts[chatId]?.entries[0]).toMatchObject({ kind: "user", sender: { accountId: shared === "enrolled" ? uuid(34) : null } });
      }
    }
    expect(snapshots).toBe(2);
    expect(delivered().some(e => e.kind === "event" && e.event.kind === "message")).toBe(true);
    for (const event of emitted) view.apply(event as RemoteHostsMessage);
    const [listed] = await view.workspaces(HOST);
    const { access, ...workspace } = listed!;
    expect(access).toEqual(shared === "enrolled" ? { owner: { accountId: uuid(34), name: "Arun" }, visibility: "private" } : undefined);
    expect(await view.workspace(workspace.key)).toEqual(workspace);
    const [chat] = await view.chats(workspace.key);
    const history = await view.messages(chat!.key);
    const search = await view.searchMessages(workspace.key, "fix");
    expect(search.hits[0]).toMatchObject({ sender: expect.objectContaining({ accountId: shared === "enrolled" ? uuid(34) : null }) });
    expect(history.entries[0]).toMatchObject({ sender: search.hits[0]!.sender, text: "fix it" });
  });

  it("numbers what main delivered on each connection, the sync first, with the host's order but none of its cursor ids", async () => {
    const { h, c, service, delivered } = await connected();
    const [sync] = delivered();
    expect(sync).toMatchObject({ kind: "sync", hostId: HOST, seq: 0, mode: "resynced", stream: expect.any(String) });
    const view = (sync as Extract<Delivered, { kind: "sync" }>).snapshot!;
    expect(view).toEqual({
      order: { bootId: expect.any(String), sequence: expect.any(Number) },
      workspaces: [], requests: [], transcripts: [], transcriptsTruncated: false, workspacesTruncated: false,
    });
    const { turnId } = await startTurn(service);
    h.port.text(turnId, "first");
    h.port.text(turnId, "second");
    await until(() => delivered().filter(event => event.kind === "event").length >= 2, "the events");
    const events = delivered().filter((event): event is Extract<Delivered, { kind: "event" }> => event.kind === "event");
    expect(events.map(event => event.seq)).toEqual(events.map((_, index) => index + 1));
    expect(new Set(events.map(event => event.stream))).toEqual(new Set([sync!.stream]));
    const sequences = events.map(event => event.order.sequence);
    expect([...sequences].sort((a, b) => a - b)).toEqual(sequences);
    // Ordering only: the cursor's controller, profile and grant ids never reach the window.
    const principal = (await c.controller.connect(HOST)) as { ok: true; session: RemoteHostSession };
    const wire = JSON.stringify(delivered());
    expect(wire).not.toContain(principal.session.principal.controllerId);
    expect(wire).not.toContain(principal.session.principal.profileId);
  });

  it("starts a new stream after a lost connection, which goes on where the window's ended", async () => {
    const { h, c, service, delivered } = await connected();
    const { turnId } = await startTurn(service);
    h.port.text(turnId, "first");
    await until(() => delivered().some(event => event.kind === "event"), "an event");
    const first = delivered()[0]!.stream;
    const live = (await c.controller.connect(HOST)) as { ok: true; session: RemoteHostSession };
    live.session.close();
    await until(() => !c.controller.status(HOST).connected, "the connection to end");
    const before = delivered().length;
    h.port.text(turnId, "while away");
    expect(await service.connect(OWNER, HOST)).toEqual({ ok: true });
    await until(() => JSON.stringify(delivered().slice(before)).includes("while away"), "what happened meanwhile");
    const next = delivered().slice(before);
    expect(next[0]).toMatchObject({ kind: "sync", seq: 0, mode: "replayed", snapshot: null });
    expect(next[0]!.stream).not.toBe(first);
    expect(next.slice(1).map(event => [event.stream, event.seq])).toEqual(next.slice(1).map((_, index) => [next[0]!.stream, index + 1]));
  });

  it("comes back by itself after its connection drops, and stays away after Disconnect", async () => {
    const { service, delivered } = await connected();
    sessionOf(service).close();
    await until(() => service.hosts(OWNER).hosts[0]!.connected && delivered().filter(event => event.kind === "sync").length === 2, "the connection");
    service.disconnect(OWNER, HOST);
    await settle(100);
    expect(service.hosts(OWNER).hosts[0]).toMatchObject({ connected: false });
  });

  // As after sleep: nothing says it ended, and nothing comes back over it.
  const dead = async (timeoutMs: number) => {
    const c = await connected();
    answerWithin(c.service, timeoutMs);
    const lost = sessionOf(c.service);
    c.hold.type = "read";
    const back = async () => {
      await until(() => c.hold.held, "the question");
      c.hold.type = null;
      c.hold.ids.clear();
      await until(() => lost.closed && c.service.hosts(OWNER).hosts[0]!.connected && sessionOf(c.service) !== lost, "the new connection");
      expect(await c.service.read(OWNER, HOST, "workspace.list", undefined, {})).toMatchObject({ ok: true });
    };
    return { ...c, lost, back };
  };

  it("leaves a connection that died without closing once this Mac wakes", async () => {
    const { service, back } = await dead(150);
    service.reconnect();
    await back();
  });

  it("leaves a connection that died without closing once a request gets no answer", async () => {
    const { service, back } = await dead(150);
    expect(await service.read(OWNER, HOST, "workspace.list", undefined, {})).toMatchObject({ ok: false });
    await back();
  });

  describe("one the window looks at", () => {
    const seconds = async (count: number) => {
      for (let second = 0; second < count; second++) {
        await vi.advanceTimersByTimeAsync(1_000);
        for (let hop = 0; hop < 10; hop++) await new Promise(resolve => setImmediate(resolve));
      }
    };
    const timers = () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "Date"] });
      onTestFinished(() => { vi.useRealTimers(); });
    };
    /** On the test's own clock from its first frame. */
    const during = async <T>(work: Promise<T>): Promise<T> => {
      let done = false;
      void work.catch(() => {}).finally(() => { done = true; });
      while (!done) {
        await vi.advanceTimersByTimeAsync(5);
        await new Promise(resolve => setImmediate(resolve));
      }
      return work;
    };
    const asked = (sent: Frame[]) => sent.filter(frame => frame.type === "read" && (frame.request as Frame).operation === REMOTE_OPERATION_CATALOG_READ).length;

    it("is offline by itself within 50 seconds when it falls silent in a turn, and has the whole answer once it is back", async () => {
      timers();
      const { h, service, hold, delivered } = await during(connected({ timeoutMs: 20_000 }));
      const { turnId } = await during(startTurn(service)), lost = sessionOf(service);
      await during(until(() => h.port.turns.has(turnId), "the provider start"));
      expect(service.watch(OWNER, [HOST])).toEqual({ ok: true });
      h.port.text(turnId, "one ");
      await seconds(1);
      hold.type = "read";
      const silentSince = performance.now();
      let offlineAfter = 0;
      void lost.ended.then(() => { offlineAfter = performance.now() - silentSince; });
      await seconds(43);
      expect(lost.closed).toBe(false);
      await seconds(8);
      expect(offlineAfter).toBeGreaterThan(44_000);
      expect(offlineAfter).toBeLessThanOrEqual(50_100);
      h.port.text(turnId, "two");
      hold.type = null;
      hold.ids.clear();
      await seconds(60);
      expect(sessionOf(service)).not.toBe(lost);
      const texts = delivered().flatMap(event => JSON.stringify(event).match(/"(one |two)"/g) ?? []);
      expect(texts).toEqual(['"one "', '"two"']);
    });

    it("tries again by itself when no answer comes to what this app speaks, and the chat works", async () => {
      timers();
      const { h, service, hold, delivered } = await during(connected({ timeoutMs: 20_000 }));
      Object.assign(hold, { type: "read", lose: true });
      sessionOf(service).close();
      await during(until(() => hold.ids.size === 2, "both announcements"));
      hold.type = null;
      await seconds(19);
      // Not half connected meanwhile.
      expect(service.hosts(OWNER).hosts[0]).toMatchObject({ connected: false });
      await seconds(1);
      hold.ids.clear();
      await seconds(3);
      expect(service.hosts(OWNER).hosts[0]).toMatchObject({ connected: true });
      // Only a connection that both sides agreed on has this list.
      expect(await during(service.read(OWNER, HOST, REMOTE_OPERATION_CATALOG_READ, undefined, {}))).toMatchObject({ ok: true });
      const { turnId } = await during(startTurn(service));
      await during(until(() => h.port.turns.has(turnId), "the provider start"));
      h.port.text(turnId, "written there");
      await during(until(() => JSON.stringify(delivered()).includes("written there"), "its text"));
    });

    it("stays online for five quiet minutes, asked only as often as needed", async () => {
      timers();
      const { service, sent } = await during(connected({ timeoutMs: 20_000 })), live = sessionOf(service);
      service.watch(OWNER, [HOST]);
      const before = asked(sent);
      await seconds(300);
      expect(sessionOf(service)).toBe(live);
      expect(live.closed).toBe(false);
      expect(asked(sent) - before).toBe(6);
    });

    it("isn't asked while its turn writes", async () => {
      timers();
      const { h, service, sent } = await during(connected({ timeoutMs: 20_000 })), { turnId } = await during(startTurn(service));
      await during(until(() => h.port.turns.has(turnId), "the provider start"));
      service.watch(OWNER, [HOST]);
      const before = asked(sent);
      for (let half = 0; half < 4; half++) {
        h.port.text(turnId, `${half}`);
        await seconds(30);
      }
      expect(asked(sent)).toBe(before);
    });

    it("isn't asked once the window is hidden, and only the app's own window decides", async () => {
      timers();
      const { service, sent } = await during(connected({ timeoutMs: 20_000 }));
      service.watch(OWNER, [HOST]);
      await seconds(30);
      service.watch(OWNER, []);
      expect(service.watch(SECOND, [HOST])).toEqual({ ok: false, reason: "not-authorized" });
      const before = asked(sent);
      await seconds(300);
      expect(asked(sent)).toBe(before);
    });

    it("is looked at again after it comes back", async () => {
      timers();
      const { service, sent } = await during(connected({ timeoutMs: 20_000 })), first = sessionOf(service);
      service.watch(OWNER, [HOST]);
      first.close();
      await seconds(10);
      expect(sessionOf(service)).not.toBe(first);
      const before = asked(sent);
      await seconds(50);
      expect(asked(sent)).toBe(before + 1);
    });
  });

  it("keeps a connection that something comes back over", async () => {
    const { h, service, sent, gate } = await connected();
    const live = sessionOf(service), { turnId } = await startTurn(service);
    answerWithin(service, 150);
    const asked = sent.length;
    service.reconnect();
    await until(() => sent.length > asked, "the question");
    await settle(300);
    expect(live.closed).toBe(false);
    // The question itself is lost, but the turn goes on.
    gate.dropNext = true;
    service.reconnect();
    await until(() => !gate.dropNext, "the lost question");
    h.port.text(turnId, "still here");
    await settle(300);
    expect(live.closed).toBe(false);
    expect(sessionOf(service)).toBe(live);
  });

  describe("as the window shows it, while a connection drops", () => {
    async function shown(shared?: "enrolled" | "unenrolled") {
      const c = await connected({ shared }), { service, emitted } = c;
      const resync = vi.fn(async () => ({ ok: true })), told: string[] = [];
      const unused = async () => ({ ok: false, reason: "not-available" });
      const view = new RemoteHostBridge({ active: () => true, commands: {
        list: async () => service.hosts(OWNER), connect: unused, disconnect: unused, open: async () => ({ ok: false, reason: "not-available" }), operations: unused, read: unused,
        operate: unused, answer: unused, handout: unused, pending: unused, resync, prompts: unused, files: unused, history: unused, uncertain: unused, checkStatus: unused, retry: unused, dismiss: unused,
      } as never });
      const show = () => { for (const event of emitted.splice(0)) {
        if (event.kind === "sync") told.push(event.mode);
        if (event.kind === "access") told.push(`${event.changed.length} changed, ${event.removed.length} removed`);
        view.apply(event as RemoteHostsMessage);
      } };
      show();
      const turn = await startTurn(service), says = (text: string) => JSON.stringify(view.content(HOST)).includes(text);
      const text = async (value: string) => {
        c.h.port.text(turn.turnId, value);
        await until(() => { show(); return says(value); }, value);
      };
      await text("first");
      // As the window's own list does.
      await service.read(OWNER, HOST, "workspace.list", undefined, {});
      const drop = async (meanwhile?: () => unknown) => {
        c.away.on = true;
        sessionOf(service).close();
        await until(() => emitted.some(event => event.kind === "hosts" && event.hosts.some(host => !host.connected)), "the lost connection's report");
        show();
        await meanwhile?.();
        told.length = 0;
        c.away.on = false;
        expect(await service.connect(OWNER, HOST)).toEqual({ ok: true });
      };
      return { ...c, ...turn, view, show, says, text, told, resync, drop };
    }

    it.each(["enrolled", "unenrolled"] as const)("keeps what it has, and is given only what it missed (%s)", async shared => {
      const w = await shown(shared), hellos = () => w.sent.filter(frame => frame.type === "hello").length, before = hellos();
      await w.drop(() => {
        expect(w.says("first")).toBe(true);
        expect(w.view.connected(`remote://${HOST}/${w.workspaceId}`)).toBe(false);
        w.h.port.text(w.turnId, "while away");
      });
      await until(() => { w.show(); return w.says("while away"); }, "what it missed");
      expect(w.told).toEqual(["replayed"]);
      expect(w.says("first")).toBe(true);
      expect(hellos() - before).toBe(1);
      expect(w.resync).not.toHaveBeenCalled();
      await w.text("and on");
    });

    it("takes a snapshot when it missed more than its computer still has", async () => {
      const w = await shown();
      await w.drop(() => { for (let n = 0; n < 1_100; n += 1) w.h.port.text(w.turnId, `${n} `); });
      w.show();
      expect(w.told).toEqual(["resynced"]);
      expect(w.says("1099")).toBe(true);
      expect(w.resync).not.toHaveBeenCalled();
    });

    it("loses a workspace this person lost meanwhile, before anything else is shown", async () => {
      const w = await shown("enrolled");
      await w.drop(() => w.h.port.workspaces.clear());
      w.show();
      expect(w.told[0]).toBe("0 changed, 1 removed");
      expect(w.says("first")).toBe(false);
    });

    it("takes a snapshot when this person's access moved, or a workspace was added", async () => {
      const moved = await shown("enrolled");
      await moved.drop(() => moved.update(permissions, { project: 2 }));
      moved.show();
      expect(moved.told).toEqual(["1 changed, 0 removed", "resynced"]);

      const added = await shown();
      const { principal } = sessionOf(added.service);
      await added.drop(async () => {
        const { request, params } = operation(principal, "workspace.create", repoDestination("web"), {});
        expect(await added.h.adapter.operate(principal, request, params)).toMatchObject({ ok: true });
      });
      added.show();
      expect(added.told).toEqual(["resynced"]);
    });

    it("takes the snapshot it was due when the connection drops again while it catches up", async () => {
      const w = await shown(), { principal } = sessionOf(w.service);
      w.away.on = true;
      sessionOf(w.service).close();
      await until(() => w.emitted.some(event => event.kind === "hosts" && event.hosts.some(host => !host.connected)), "the lost connection's report");
      const { request, params } = operation(principal, "workspace.create", repoDestination("web"), {});
      expect(await w.h.adapter.operate(principal, request, params)).toMatchObject({ ok: true });
      w.show();
      w.told.length = 0;
      w.away.on = false;
      w.hold.type = "snapshot";
      const attempt = w.service.connect(OWNER, HOST);
      await until(() => w.hold.held, "the snapshot");
      w.hold.type = null;
      w.hold.ids.clear();
      w.carrier.drop();
      expect((await attempt).ok).toBe(false);
      expect(await w.service.connect(OWNER, HOST)).toEqual({ ok: true });
      w.show();
      expect(w.told).toEqual(["resynced"]);
      expect(w.says("first")).toBe(true);
    });

    it("goes on with an agent in one workspace after another was lost", async () => {
      const w = await shown("enrolled"), lost = await startTurn(w.service, uuid(92));
      w.h.port.text(lost.turnId, "private");
      await until(() => { w.show(); return w.says("private"); }, "the other chat");
      await w.service.read(OWNER, HOST, "workspace.list", undefined, {});
      await w.drop(() => { w.h.port.workspaces.delete([...w.h.port.workspaces.keys()].at(-1)!); w.h.port.text(w.turnId, "while away"); });
      await until(() => { w.show(); return w.says("while away"); }, "what it missed");
      expect(w.told).toEqual(["0 changed, 1 removed", "replayed"]);
      expect([w.says("first"), w.says("private")]).toEqual([true, false]);
      await w.text("and on");
    });

    it("goes on when the person's role was read again meanwhile, as after changing the organization and back", async () => {
      const w = await shown();
      await w.drop(async () => {
        for (let turn = 0; turn < 2; turn += 1) w.service.resume(w.service.suspend()!);
        w.show();
        expect(w.says("first")).toBe(true);
        w.h.port.text(w.turnId, "while away");
      });
      await until(() => { w.show(); return w.says("while away"); }, "what it missed");
      expect(w.told).toEqual(["replayed"]);
      expect(w.says("first")).toBe(true);
    });

    it("drops it at once after Disconnect, and when its computer turns this person away", async () => {
      const left = await shown();
      left.service.disconnect(OWNER, HOST);
      left.show();
      expect(left.view.content(HOST)).toBeNull();

      const refused = await shown("enrolled");
      await expect(refused.drop(() => refused.leave())).rejects.toThrow();
      refused.show();
      expect(refused.view.content(HOST)).toBeNull();
      expect(refused.told).not.toContain("replayed");
    });
  });

  it("resyncs from a fresh snapshot when the window asks, only for a host it connected, and only for the owner", async () => {
    const { c, service, delivered } = await connected();
    expect(await service.resync(SECOND, HOST)).toEqual({ ok: false, reason: "not-authorized" });
    const before = delivered().length;
    expect(await service.resync(OWNER, HOST)).toEqual({ ok: true });
    const next = delivered().slice(before);
    expect(next).toEqual([expect.objectContaining({ kind: "sync", seq: 0, mode: "resynced", snapshot: expect.objectContaining({ order: expect.any(Object) }) })]);
    expect(next[0]!.stream).not.toBe(delivered()[0]!.stream);
    expect(c.controller.status(HOST).connected).toBe(true);
    // Never an admission of its own: a host not connected is refused.
    service.disconnect(OWNER, HOST);
    expect(await service.resync(OWNER, HOST)).toEqual({ ok: false, reason: "not-connected" });
  });
});

describe("a resync only under the admission it began with", () => {
  it("never reconnects after the gate went off and on again while the old connection ended", async () => {
    const { c, service, carrier, delivered } = await connected();
    // The try each turn-on makes by itself is another matter (service.test.ts).
    c.controller.reconnects.set(c.store.get(HOST)!.pairingAlias, false, []);
    const opened = carrier.opened;
    const before = delivered().length;
    const asked = service.resync(OWNER, HOST);
    service.setEnabled(OWNER, false);
    expect(service.setEnabled(OWNER, true)).toEqual({ enabled: true });
    expect(await asked).toEqual({ ok: false, reason: "feature-off" });
    await settle(20);
    expect(carrier.opened).toBe(opened);
    expect(delivered().slice(before)).toEqual([]);
    // A fresh explicit Connect still works.
    expect(await service.connect(OWNER, HOST)).toEqual({ ok: true });
  });

  it("never reconnects to a pairing that replaced the one it began with", async () => {
    const { c, service, carrier } = await connected();
    const opened = carrier.opened;
    const record = c.store.get(HOST)!;
    const asked = service.resync(OWNER, HOST);
    c.store.forget(HOST);
    c.store.add({ ...record, pairingAlias: `zeros-${uuid(77)}` });
    expect(await asked).toEqual({ ok: false, reason: "not-paired" });
    await settle(20);
    expect(carrier.opened).toBe(opened);
  });

  it("never reconnects under a grant that lapsed while the old connection ended: an explicit Connect decides", async () => {
    const { h, service, carrier } = await connected({ expiresIn: 60_000 });
    const opened = carrier.opened;
    const asked = service.resync(OWNER, HOST);
    h.clock.now += 120_000;
    expect(await asked).toEqual({ ok: false, reason: "expired" });
    await settle(20);
    expect(carrier.opened).toBe(opened);
  });

  it("refuses for an account main no longer holds", async () => {
    let identity: RemoteHostsIdentity = A;
    const { c, service } = await connected();
    // Rebuilt with a switchable identity on the same controller.
    const switching = new RemoteHostsService({
      controller: account => (account === A.account ? c.controller : null),
      authorizer: { entitled: () => true },
      identity: () => identity,
      emit: () => undefined,
    });
    switching.setEnabled(OWNER, true);
    service.setEnabled(OWNER, false);
    expect(await switching.connect(OWNER, HOST)).toEqual({ ok: true });
    const asked = switching.resync(OWNER, HOST);
    identity = { account: "account-b", session: "session-9" };
    expect(await asked).toEqual({ ok: false, reason: "not-authorized" });
  });

  it("waits for the Connect its sync came from, so a window with no baseline is not left empty", async () => {
    const h = await startHarness(tempDir(), { device: {} });
    harnesses.push(h);
    const carrier = socketCarrier(() => h.socketPath);
    const c = await testController(carrier, { now: () => h.clock.now, account: A.account });
    await pairWithHarness(h, c, { web: FULL });
    const emitted: RemoteHostsEvent[] = [];
    let asked: Promise<unknown> | null = null;
    const service: RemoteHostsService = new RemoteHostsService({
      controller: account => (account === A.account ? c.controller : null),
      authorizer: { entitled: () => true },
      identity: () => A,
      // The window asks the moment the sync arrives, before main has published the connection.
      emit: (_owner, event) => {
        emitted.push(event);
        if (event.kind === "sync" && asked === null) asked = service.resync(OWNER, HOST);
      },
      now: () => h.clock.now,
    });
    service.setEnabled(OWNER, true);
    expect(await service.connect(OWNER, HOST)).toEqual({ ok: true });
    expect(await asked).toEqual({ ok: true });
    const syncs = emitted.filter(event => event.kind === "sync");
    expect(syncs).toHaveLength(2);
    expect(syncs[1]).toMatchObject({ mode: "resynced", snapshot: expect.any(Object) });
    expect(c.controller.status(HOST).connected).toBe(true);
  });
});

describe("following up an uncertain send from the window", () => {
  it("lists what and where, never the parameters, and dismisses only this host's send", async () => {
    const { c, service, hold, carrier } = await connected();
    hold.type = "operate";
    const created = service.operate(OWNER, HOST, "workspace.create", repoDestination("web"), { prompt: "secret prompt" });
    await until(() => hold.held, "the result to be held");
    const live = (await c.controller.connect(HOST)) as { ok: true; session: RemoteHostSession };
    live.session.close();
    const outcome = await created;
    hold.type = null;
    hold.ids.clear();
    carrier.release();
    expect(outcome).toMatchObject({ ok: false, reason: "uncertain" });
    const listed = service.uncertain(OWNER, HOST);
    expect(listed).toEqual({
      ok: true,
      result: {
        sends: [{ operationId: outcome.operationId, operation: "workspace.create", status: "sent", sentAt: expect.any(Number), destination: repoDestination("web") }],
        unreadable: 0,
        pairing: expect.stringMatching(/^[0-9a-f]{32}$/),
      },
    });
    expect(JSON.stringify(listed)).not.toContain("secret prompt");
    expect(service.uncertain(SECOND, HOST)).toEqual({ ok: false, reason: "not-authorized" });
    expect(service.dismiss(OWNER, uuid(404), outcome.operationId!)).toEqual({ ok: false, reason: "unknown-operation" });
    expect(service.dismiss(OWNER, HOST, uuid(405))).toEqual({ ok: false, reason: "unknown-operation" });
    expect(service.dismiss(OWNER, HOST, outcome.operationId!)).toEqual({ ok: true });
    expect(service.uncertain(OWNER, HOST)).toMatchObject({ ok: true, result: { sends: [] } });
  });

  it("checks the status of a send that ran, which settles it; a retry of anything but an unconfirmed send is refused", async () => {
    const { c, service, hold, carrier } = await connected();
    hold.type = "operate";
    const created = service.operate(OWNER, HOST, "workspace.create", repoDestination("web"), {});
    await until(() => hold.held, "the result to be held");
    const live = (await c.controller.connect(HOST)) as { ok: true; session: RemoteHostSession };
    live.session.close();
    const { operationId } = await created;
    hold.type = null;
    hold.ids.clear();
    carrier.release();
    expect(await service.checkStatus(OWNER, HOST, operationId!)).toEqual({ ok: false, reason: "not-connected" });
    expect(await service.connect(OWNER, HOST)).toEqual({ ok: true });
    expect(await service.retry(OWNER, HOST, operationId!)).toMatchObject({ ok: false, reason: "not-unconfirmed" });
    expect(await service.checkStatus(OWNER, HOST, operationId!)).toMatchObject({ ok: true, result: { state: "succeeded" } });
    expect(service.uncertain(OWNER, HOST)).toMatchObject({ ok: true, result: { sends: [] } });
    expect(await service.checkStatus(OWNER, HOST, operationId!)).toEqual({ ok: false, reason: "unknown-operation" });
  });

  it("keeps a status lookup's operation id and receipt state, and only that, when the connection ended while it was out", async () => {
    for (const result of [
      { state: "succeeded", result: { workspaceId: uuid(30) } },
      { state: "failed", error: { code: "x", message: "host text" } },
      { state: "accepted" },
      { state: "unknown" },
    ]) {
      const { service, gate } = await connected();
      answerWithin(service, 400);
      gate.dropNext = true;
      const lost = await service.operate(OWNER, HOST, "workspace.create", repoDestination("web"), {});
      expect(lost).toMatchObject({ ok: false, reason: "uncertain" });
      const session = sessionOf(service);
      let release!: () => void;
      session.statusOf = () => new Promise(resolve => (release = () => resolve({ ok: true, result })));
      const checking = service.checkStatus(OWNER, HOST, lost.operationId!);
      await until(() => release !== undefined, "the lookup");
      session.close();
      await session.ended;
      release();
      expect(await checking, result.state).toEqual({ ok: true, operationId: lost.operationId, result: { state: result.state } });
    }
  });

  it("retries an unconfirmed send under its original id and request, once the host reports it unconfirmed", async () => {
    const { service, gate, sent } = await connected();
    answerWithin(service, 400);
    gate.dropNext = true;
    const lost = await service.operate(OWNER, HOST, "workspace.create", repoDestination("web"), {});
    expect(lost).toMatchObject({ ok: false, reason: "uncertain" });
    answerWithin(service, 5_000);
    expect(await service.checkStatus(OWNER, HOST, lost.operationId!)).toMatchObject({ ok: true, result: { state: "unconfirmed" } });
    expect(service.uncertain(OWNER, HOST)).toMatchObject({ ok: true, result: { sends: [{ operationId: lost.operationId, status: "unconfirmed" }] } });
    const retried = await service.retry(OWNER, HOST, lost.operationId!);
    expect(retried).toMatchObject({ ok: true, operationId: lost.operationId, result: { workspaceId: expect.any(String) } });
    const operations = sent.filter(frame => frame.type === "operate").map(frame => (frame.request as Frame).operationId);
    expect(operations).toEqual([lost.operationId, lost.operationId]);
    expect(service.uncertain(OWNER, HOST)).toMatchObject({ ok: true, result: { sends: [] } });
  });
});

it("looks at a computer's repositories again after an Allow at Push, which counts for programs there too, and not after a Cancel", async () => {
  const github = { connected: vi.fn(async () => {}), used: vi.fn(async () => {}), first: vi.fn(async () => []), shown: vi.fn(async () => {}) };
  const { service, h } = await connected({ shared: "enrolled", github }), { workspaceId } = await startTurn(service), project = "owner/web";
  h.db.prepare("INSERT INTO host_repository_github VALUES ('web', ?, 0)").run(project);
  await until(() => github.connected.mock.calls.length > 0, "the connection");
  github.connected.mockClear();
  for (const [allowed, looks] of [[false, 0], [true, 1], [true, 1]] as const) {
    await service.operate(OWNER, HOST, "git.push", workspaceDestination(workspaceId), { project, expectedHead: "a".repeat(40), expectedRemote: null }, async () => allowed);
    expect(github.connected).toHaveBeenCalledTimes(looks);
  }
});

it("asks once for simultaneous window pushes, remembers only Allow and never delivers a declined transfer", async () => {
  const { service, h, sent, c } = await connected({ shared: "enrolled" });
  const { workspaceId } = await startTurn(service);
  const dest = workspaceDestination(workspaceId);
  const project = "owner/web", push = { project, expectedHead: "a".repeat(40), expectedRemote: null };
  h.db.prepare("INSERT INTO host_repository_github VALUES ('web', ?, 0)").run(project);
  let answer!: (allowed: boolean) => void;
  const pending = new Promise<boolean>(resolve => { answer = resolve; });
  const ask = vi.fn(() => pending);
  const transfers = () => sent.filter(frame => frame.type === "operate" &&
    ["git.push", "git.fetch"].includes((frame.request as { operation: string }).operation));
  const send = () => service.operate(OWNER, HOST, "git.push", dest, push, ask);
  expect((await service.operate(SECOND, HOST, "git.push", dest, push, ask)).ok).toBe(false);
  expect(ask).not.toHaveBeenCalled();
  const both = Promise.all([send(), send()]);
  await until(() => ask.mock.calls.length > 0, "the GitHub question");
  expect(ask).toHaveBeenCalledWith(c.controller.paired()[0]!.label, c.controller.repositoryLabels(HOST).web ?? "web", project, false);
  await settle(50);
  expect(ask).toHaveBeenCalledOnce();
  answer(false);
  for (const reply of await both) expect(reply).toMatchObject({ ok: false, reason: "github-declined",
    error: { message: "You chose not to use this GitHub repository. Nothing was pushed or fetched." } });
  expect(transfers()).toHaveLength(0);
  expect(c.controller.uncertainSends(HOST)).toEqual([]);
  ask.mockResolvedValue(true);
  await service.operate(OWNER, HOST, "git.fetch", dest, { branch: "fix-login" }, ask);
  await send();
  expect(ask).toHaveBeenCalledTimes(2);
  expect(transfers().map(frame => frame.params)).toMatchObject([{ project, branch: "fix-login" }, push]);
  h.db.prepare("UPDATE host_repository_github SET project='other/web'").run();
  ask.mockResolvedValue(false);
  expect(await service.operate(OWNER, HOST, "git.fetch", dest, {}, ask)).toMatchObject({ reason: "github-declined" });
  expect(ask).toHaveBeenCalledTimes(3);
  expect(transfers()).toHaveLength(2);
});

it("sends a person's word for one fetch with a new workspace on an organization's computer, only where they said yes to GitHub before", async () => {
  const { service, h, sent } = await connected({ shared: "enrolled", publishing: true }), { workspaceId } = await startTurn(service), project = "owner/web";
  h.db.prepare("INSERT INTO host_repository_github VALUES ('web', ?, 0)").run(project);
  const ask = vi.fn(async () => true), own = sessionOf(service).principal;
  const create = async (params: object = {}) => {
    const before = sent.length, reply = await service.operate(OWNER, HOST, "workspace.create", repoDestination("web"), params, ask);
    return { reply, frames: sent.slice(before).filter(frame => frame.type === "operate") as { request: { operationId: string }; params: { github?: { project: string; intent: { payload: string; deviceKey: string; signature: string } } } }[] };
  };
  const plain = await create();
  expect(plain).toMatchObject({ reply: { ok: true }, frames: [{ params: {} }] });
  expect(plain.frames[0]!.params.github).toBeUndefined();
  expect(ask).not.toHaveBeenCalled();
  await service.operate(OWNER, HOST, "git.push", workspaceDestination(workspaceId), { project, expectedHead: "a".repeat(40), expectedRemote: null }, ask);
  expect(ask).toHaveBeenCalledOnce();
  const { reply, frames: [frame] } = await create({ baseBranch: "next" }), { github } = frame!.params;
  expect([reply.ok, frame!.params, github!.project]).toEqual([true, { baseBranch: "next", github }, project]);
  expect(nodeRemoteCrypto.verify(github!.intent.deviceKey, remoteGithubSigned("intent", github!.intent.payload), github!.intent.signature)).toBe(true);
  expect(JSON.parse(github!.intent.payload)).toEqual({ format: 1, hostId: HOST, profileId: own.profileId, operationId: frame!.request.operationId, at: h.clock.now, project, use: "fetch" });
  // A window can't bring one of its own.
  expect(await create({ github })).toMatchObject({ reply: { ok: false, reason: "invalid-params" }, frames: [] });
  // Under another name they didn't agree yet, and nothing asks them.
  h.db.prepare("UPDATE host_repository_github SET project='other/web'").run();
  expect((await create()).frames[0]!.params).toEqual({});
  expect(ask).toHaveBeenCalledOnce();
});

it("creates on a computer that can't say what its repositories are called on GitHub, without a word", async () => {
  const { service, sent } = await connected({ shared: "enrolled" });
  expect(await sessionOf(service).read("hostGithub.projects", { kind: "host", hostId: HOST })).toEqual({ ok: false, reason: "not-available" });
  await startTurn(service);
  expect(sent.filter(frame => frame.type === "operate")[0]!.params).toEqual({});
});

it("waits as long for a new workspace from a picked branch as for a Pull, which nothing on that computer can stand in for", async () => {
  const { service } = await connected({ shared: "enrolled", timeoutMs: 20_000 }), call = vi.spyOn(sessionOf(service) as unknown as { call(kind: string, body: object, timeout?: number): Promise<unknown> }, "call");
  for (const params of [{ baseBranch: "next" }, { continues: { branch: "ada/fix", target: "main" } }]) await service.operate(OWNER, HOST, "workspace.create", repoDestination("web"), params);
  expect(call.mock.calls.filter(([kind]) => kind === "operate").map(([, , timeout]) => timeout)).toEqual([60_000, 100_000]);
});

it("signs an agent's pull request exactly as its person saw it, once they agreed to the repository", async () => {
  const { service, h, sent, delivered } = await connected({ shared: "enrolled" });
  const { workspaceId, turnId } = await startTurn(service), project = "owner/web";
  await until(() => h.port.turns.has(turnId), "the provider start");
  h.db.prepare("INSERT INTO host_repository_github VALUES ('web', ?, 0)").run(project);
  const pullRequest = { head: "zeros/" + workspaceId, base: "main", title: "Fix the login", body: "Closes #7.", draft: false };
  const files = { committed: 1, added: { count: 1, names: ["a.ts"] }, leftOut: { count: 0, names: [] } };
  const facts = { head: "a".repeat(40), changes: "c".repeat(64), files: 1, base: "main", added: ["a.ts"], leftOut: [] };
  h.adapter.onAgentEvent({ kind: "permission", turnId, providerRequestId: "call-1", title: "Open pull request: Fix the login",
    publish: { request: { project, pullRequest, files }, facts } });
  const card = () => delivered().flatMap(e => e.kind === "event" && e.event.kind === "permission" ? [e.event] : [])[0]!;
  await until(() => !!card(), "the card");
  expect(card().publish).toEqual({ project, pullRequest, files });
  const { requestId, resolverEpoch } = card(), ask = vi.fn(async () => false), answers = () => sent.filter(frame => frame.type === "answer");
  const press = (response: object) => service.answer(OWNER, HOST, { destination: { hostId: HOST, workspaceId }, requestId, resolverEpoch, turnId, kind: "permission" } as never, response, ask);
  expect(await press({ decision: "allow" })).toMatchObject({ ok: false, reason: "github-declined" });
  // A window can't bring a signature of its own.
  expect(await press({ decision: "allow", publish: {} })).toMatchObject({ ok: false, reason: "invalid-request" });
  expect(answers()).toEqual([]);
  ask.mockResolvedValue(true);
  await press({ decision: "allow" });
  const { publish } = (answers()[0]!.request as { response: { publish: Record<"push" | "pullRequest", { payload: string; deviceKey: string; signature: string }> } }).response;
  const own = sessionOf(service).principal;
  for (const [signed, use] of [[publish.push, "push"], [publish.pullRequest, "pull-request"]] as const) {
    expect(nodeRemoteCrypto.verify(signed.deviceKey, remoteGithubSigned("intent", signed.payload), signed.signature)).toBe(true);
    expect(JSON.parse(signed.payload)).toEqual({ format: 1, hostId: HOST, profileId: own.profileId, operationId: expect.any(String), at: h.clock.now, project, use,
      ...(use === "pull-request" && { pullRequest: pullRequestDigest(pullRequest) }) });
  }
  expect(JSON.parse(publish.push.payload).operationId).not.toBe(JSON.parse(publish.pullRequest.payload).operationId);
  // A branch under its own name, which the card then says.
  const named = { ...pullRequest, head: "fix-login" };
  h.adapter.onAgentEvent({ kind: "permission", turnId, providerRequestId: "call-2", title: "Open pull request: Fix the login", publish: { request: { project, pullRequest: named, files }, facts } });
  const second = () => delivered().flatMap(e => e.kind === "event" && e.event.kind === "permission" ? [e.event] : [])[1];
  await until(() => !!second(), "the second card");
  expect(second()!.publish!.pullRequest.head).toBe("fix-login");
  await service.answer(OWNER, HOST, { destination: { hostId: HOST, workspaceId }, requestId: second()!.requestId, resolverEpoch, turnId, kind: "permission" } as never, { decision: "allow" }, ask);
  expect(JSON.parse((answers()[1]!.request as { response: { publish: { pullRequest: { payload: string } } } }).response.publish.pullRequest.payload).pullRequest).toBe(pullRequestDigest(named));
  // Saying no needs no word about GitHub.
  await press({ decision: "deny" });
  expect((answers().at(-1)!.request as { response: object }).response).toEqual({ decision: "deny" });
  expect(ask).toHaveBeenCalledTimes(2);
});

it("counts a message as work in its repository, and nothing that the computer does by itself", async () => {
  const github = { connected: vi.fn(async () => {}), used: vi.fn(async () => {}), first: vi.fn(async () => []), shown: vi.fn(async () => {}) };
  const { service } = await connected({ shared: "enrolled", github }), { workspaceId, chatId } = await startTurn(service), chat = { hostId: HOST, workspaceId, chatId };
  await until(() => github.connected.mock.calls.length > 0, "the connection");
  expect(await service.openWorkspace(OWNER, HOST, workspaceId)).toMatchObject({ ok: true });
  github.used.mockClear();
  expect(await service.devicePrompts(OWNER, chat, { do: "list" })).toMatchObject({ ok: true });
  expect(github.used).not.toHaveBeenCalled();
  expect(await service.devicePrompts(OWNER, chat, { do: "save", operationId: uuid(93), text: "later" })).toMatchObject({ ok: true });
  expect(github.used.mock.calls).toEqual([[HOST, "web"]]);
});

it("reports a connection ending during GitHub consent without blaming the person or sending a push", async () => {
  const { service, h, c, sent } = await connected({ shared: "enrolled" });
  const { workspaceId } = await startTurn(service);
  const project = "owner/web";
  h.db.prepare("INSERT INTO host_repository_github VALUES ('web', ?, 0)").run(project);
  const session = sessionOf(service);
  const result = await service.operate(OWNER, HOST, "git.push", workspaceDestination(workspaceId),
    { project, expectedHead: "a".repeat(40), expectedRemote: null }, async () => {
      session.close();
      await session.ended;
      return true;
    });
  expect(result).toMatchObject({ ok: false, reason: "not-connected" });
  expect(c.controller.uncertainSends(HOST)).toEqual([]);
  expect(sent.some(frame => frame.type === "operate" && (frame.request as { operation: string }).operation === "git.push")).toBe(false);
});

it.each(["git.push", "git.fetch", "chats.upsert"] as const)("waits 100 seconds only for Git transfers through the service (%s)", async operation => {
  const { service, h, hold, carrier } = await connected({ shared: "unenrolled", timeoutMs: 20_000 });
  const { workspaceId, chatId } = await startTurn(service);
  const dest = workspaceDestination(workspaceId);
  const sha = "a".repeat(40), project = "owner/web";
  const changeCheckout = vi.fn(async () => ({
    state: operation === "git.push" ? "published" : "fetched", project, sha, branch: "zeros/" + workspaceId,
  }));
  Object.assign(h.port, { publishingEnabled: true, changeCheckout });
  const params = operation === "git.push" ? { project, expectedHead: sha, expectedRemote: null }
    : operation === "git.fetch" ? {} : { chat: { chatId, title: "changed" } };
  hold.type = "operate";
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  try {
    let settled = false;
    const delayed = service.operate(OWNER, HOST, operation, dest, params).finally(() => { settled = true; });
    await vi.waitFor(() => expect(hold.held).toBe(true));
    await vi.advanceTimersByTimeAsync(21_000);
    if (operation === "chats.upsert") {
      expect(await delayed).toMatchObject({ ok: false, reason: "uncertain" });
      return;
    }
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(78_000);
    expect(settled).toBe(false);
    carrier.release();
    expect(await delayed).toMatchObject({ ok: true, result: { sha } });
    expect(changeCheckout).toHaveBeenCalledOnce();
    expect(service.uncertain(OWNER, HOST)).toMatchObject({ result: { sends: [] } });
    hold.held = false;
    const unanswered = service.operate(OWNER, HOST, operation, dest, params);
    await vi.waitFor(() => expect(hold.held).toBe(true));
    await vi.advanceTimersByTimeAsync(100_000);
    expect(await unanswered).toMatchObject({ ok: false, reason: "uncertain" });
  } finally {
    vi.useRealTimers();
    carrier.release();
  }
});

it("settles directory refusals before a claim but keeps the card for a Git write that lost access while running", async () => {
  const { service, h, update } = await connected({ shared: "enrolled" });
  const { workspaceId, chatId } = await startTurn(service);
  const dest = workspaceDestination(workspaceId);
  const readOnly = permissions.filter(capability => capability === "read");
  const params = { paths: ["README.md"] };
  const write = vi.fn(async () => { await update(readOnly); return params; });
  Object.assign(h.port, { changeCheckout: write });
  await update(readOnly);
  for (const [name, body] of [["AGENT_PROMPT", { chatId, prompt: "not allowed" }], ["git.stage", params]] as const) {
    const reply = await service.operate(OWNER, HOST, name, dest, body);
    expect.soft(reply).toMatchObject({ ok: false, reason: "capability-not-granted", started: false });
    expect(h.db.prepare("SELECT 1 FROM remote_receipts WHERE operation_id = ?").get(reply.operationId)).toBeUndefined();
  }
  expect.soft(service.uncertain(OWNER, HOST)).toMatchObject({ result: { sends: [] } });
  expect(write).not.toHaveBeenCalled();
  await update(permissions);
  const after = await service.operate(OWNER, HOST, "git.stage", dest, params);
  expect(after).toMatchObject({ ok: false, reason: "capability-not-granted" });
  expect(after).not.toHaveProperty("started");
  expect(write).toHaveBeenCalledOnce();
  expect(service.uncertain(OWNER, HOST)).toMatchObject({
    result: { sends: [{ operationId: after.operationId, status: "may-have-run" }] },
  });
});
