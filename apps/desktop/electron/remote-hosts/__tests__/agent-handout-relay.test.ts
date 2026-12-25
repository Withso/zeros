import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { expect, it, onTestFinished, vi } from "vitest";
import type { ComputerHandoutCard } from "../../../shared/agent-handout";
import { askDirectoryAt } from "../../../src/engine/host/directory-requests";
import { HostDirectory } from "../../../src/engine/host/host-directory";
import { HostRepositories } from "../../../src/engine/host/repositories";
import { tempDir } from "../../../src/engine/transport/__tests__/remote-host-fixtures";
import { AgentHandoverControl } from "../agent-handover-control";
import { RemoteHostController } from "../controller";
import { DevControllerRelay } from "../controller-relay";
import { HandoutCarrier } from "../handout-carrier";
import { RemoteHostsService } from "../service";
import { pairWithHarness, socketCarrier, testController } from "./controller-fixtures";
import { relayFixture } from "./relay-fixture";
import { enroll, permissions, result } from "./shared-host-cases";

/** A computer with the person's signed list and a Relay room of its own. */
async function computer(accountId: string) {
  const hostId = randomUUID(), repo = tempDir(), profileRoot = tempDir();
  execFileSync("git", ["init", "-q", repo]);
  onTestFinished(() => { for (const made of [repo, profileRoot]) rmSync(made, { recursive: true, force: true }); });
  let list!: (device: string) => Promise<void>;
  const room = await relayFixture(false, { hostId, sharedTurns: true, async directory(deps) {
    new HostRepositories(deps.db, { profileRoot, desktopRoots: [] }).approve("web", repo);
    const plane = await enroll(deps.db, { ...deps.identity, hostKey: deps.signer.publicKey }, [{ accountId, controllerKey: "A".repeat(43) }]), directory = HostDirectory.open(deps)!;
    const read = async () => { const question = directory.question(); expect(directory.take(await askDirectoryAt(plane.origin)(question.signed, AbortSignal.timeout(5_000)), question)).toMatchObject({ ok: true }); };
    await read();
    list = async device => { plane.publish({ members: plane.facts.members.map(member => ({ ...member, devices: [device] })) }); await read(); };
    return directory;
  } });
  const starts = vi.spyOn(room.h.port, "startTurn");
  return { ...room, hostId, started: () => starts.mock.calls.map(([input]) => input),
    paired: () => list(room.h.db.prepare("SELECT device_key FROM host_controllers").pluck().get() as string) };
}

it("takes an agent's work from one computer to another when the person's app reaches both only over Relay", async () => {
  const account = randomUUID(), laptop = await computer(account), tower = await computer(account), all = [laptop, tower];
  let at = laptop;
  const open = socketCarrier(() => at.h.socketPath), c = await testController(open, { account }), { profile, keys, store, notices, sealing } = c;
  const controller = c.controller = new RemoteHostController({ profile, store, keys, notices, open, account, timeoutMs: 5_000,
    relay: new DevControllerRelay({ enabled: true, port: laptop.port, store, sealing, keys }) });
  onTestFinished(() => { controller.shutdown(); rmSync(c.dir, { recursive: true, force: true }); });
  for (at of all) {
    const host = await pairWithHarness(at.h, c, { web: permissions });
    await at.paired();
    const direct = await controller.connect(at.hostId, { announce: ["authority"] });
    if (!direct.ok) throw new Error(direct.reading.cause);
    expect(await direct.session.enableRelay()).toBe(true);
    expect(controller.selectCarrier(at.hostId, host.pairingAlias, "relay")).toBe(true);
  }
  const overSsh = open.opened;

  // The app as it is put together in main, with its own lines to its computers.
  const cards: ComputerHandoutCard[] = [], owner = { contents: 1, document: 0, appWindow: true }, person = () => ({ accountId: account, name: "Priya" });
  const hosts = () => service.handoverHosts();
  const control = new AgentHandoverControl({ hosts: { list: () => hosts().list(), takes: id => hosts().takes(id), carries: id => hosts().carries(id), findsModels: id => hosts().findsModels(id), pending: id => hosts().pending(id),
    operate: (...input) => hosts().operate(...input), read: (...input) => hosts().read(...input), status: (...input) => hosts().status(...input) },
    person, computerId: () => randomUUID(), entitled: () => true, any() {}, write: () => true,
    cloud: { row: async () => null, deliver: async () => ({ state: "failed", message: "" }), read: async () => { throw new Error(); }, stop: async () => { throw new Error(); } } });
  const handouts = new HandoutCarrier({ control, person, hosts: { list: () => hosts().list(), read: (...input) => hosts().read(...input) }, offers: id => hosts().asks(id), dates: id => hosts().dates(id),
    owners: async () => new Map(all.map(({ hostId }) => [hostId, null])), cards: { show: card => { cards.push(card); service.handoutCards.show(card); }, goOn: question => service.handoutCards.goOn(question), over: askId => service.handoutCards.over(askId) } });
  const service: RemoteHostsService = new RemoteHostsService({ controller: () => controller, identity: () => ({ account, session: "s" }), authorizer: { entitled: () => true }, emit() {}, handouts });
  expect(service.setEnabled(owner, true)).toEqual({ enabled: true });
  for (const { hostId } of all) expect(await service.connect(owner, hostId)).toMatchObject({ ok: true });
  onTestFinished(() => { service.setEnabled(owner, false); });
  const lines = () => service.hosts(owner).hosts.map(({ carrier, connected }) => `${carrier} ${connected}`);
  expect(lines()).toEqual(["relay true", "relay true"]);

  // An agent at work on the laptop.
  const { workspaceId } = result<{ workspaceId: string }>(await service.operate(owner, laptop.hostId, "workspace.create", { kind: "repository", hostId: laptop.hostId, repositoryId: "web" }, {}));
  const place = { kind: "workspace", hostId: laptop.hostId, workspaceId } as const, chatId = randomUUID();
  result(await service.operate(owner, laptop.hostId, "chats.upsert", place, { chat: { chatId, title: "Benchmarks" } }));
  const { turnId } = result<{ turnId: string }>(await service.operate(owner, laptop.hostId, "AGENT_PROMPT", place, { chatId, prompt: "Run the benchmarks on tower" }));
  const agent = async (operation: string, input: object, requestId?: string) => JSON.parse(((await laptop.h.port.handing!.call(turnId, "CallWorkspaceTool", { operation, input, ...(requestId && { requestId }) },
    new AbortController().signal)).content[0] as { text: string }).text) as { ok: boolean; data: never; error?: object };

  await expect.poll(async () => (await agent("computer.list", {})).ok).toBe(true);
  expect(await agent("computer.list", {})).toMatchObject({ data: { items: [{ computer: tower.hostId, takesWork: "asks", repositories: [{ repository: "web" }] }] } });
  const asked = agent("session.create", { computer: tower.hostId, repository: "web", agent: "claude", text: "Run the benchmarks" }, "one");
  await expect.poll(() => cards.length).toBe(1);
  expect(cards[0]).toMatchObject({ hostId: laptop.hostId, draft: { from: { workspaceId, chatId }, text: "Run the benchmarks" } });
  expect(tower.started()).toEqual([]);
  expect(await service.pressHandout(owner, cards[0]!.askId, true)).toMatchObject({ ok: true });
  const { sessionId } = (await asked).data as { sessionId: string };
  await expect.poll(() => tower.started().length).toBe(1);

  // What came of it, told at once.
  const turn = (n: number) => (tower.started()[n] as { turnId: string }).turnId, waiting = agent("session.wait", { sessionId, timeoutMs: 20_000 });
  tower.h.port.text(turn(0), "The slowest takes 12 ms."); tower.h.port.finish(turn(0), "end_turn");
  expect(await waiting).toMatchObject({ ok: true, data: { sessionId, state: "idle", timedOut: false } });
  expect(await agent("message.list", { sessionId })).toMatchObject({ data: { items: [{ role: "agent", text: "The slowest takes 12 ms." }] } });

  // More for it, and an end to that.
  const more = agent("message.send", { sessionId, text: "And on battery" }, "two");
  await expect.poll(() => cards.length).toBe(2);
  expect(await service.pressHandout(owner, cards[1]!.askId, true)).toMatchObject({ ok: true });
  expect(await more).toMatchObject({ ok: true, data: { sessionId } });
  await expect.poll(() => tower.started().length).toBe(2);
  expect(await agent("session.cancel", { sessionId })).toMatchObject({ ok: true, data: { outcome: "stopped" } });
  expect(tower.h.port.cancels).toEqual([turn(1)]);

  // Nothing of it ended a line, and nothing went another way.
  expect([lines(), open.opened]).toEqual([["relay true", "relay true"], overSsh]);
}, 60_000);
