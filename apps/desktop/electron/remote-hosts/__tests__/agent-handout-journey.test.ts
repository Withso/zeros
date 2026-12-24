import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { expect, it, onTestFinished, vi } from "vitest";
import type { RemoteAutomation } from "@zeros/protocol/agent-handover";
import type { HostAutomation } from "@zeros/protocol/remote-host-automation";
import { REMOTE_PROTOCOL } from "@zeros/protocol/remote-host";
import { REMOTE_DEVICE_KEY_VERSIONS, signRemoteAdmission, verifyRemoteWelcome, type RemoteIntroduction } from "@zeros/protocol/remote-pairing";
import type { HandoutCard, HandoutDraft } from "../../../shared/agent-handout";
import { generateDeviceKey, newRemoteNonce, nodeRemoteCrypto } from "../../../src/engine/host/device-keys";
import { askDirectoryAt } from "../../../src/engine/host/directory-requests";
import { HostDirectory } from "../../../src/engine/host/host-directory";
import { HostHandovers } from "../../../src/engine/host/handovers";
import { HostRepositories } from "../../../src/engine/host/repositories";
import { Client, operation, PROFILE, startHarness, tempDir } from "../../../src/engine/transport/__tests__/remote-host-fixtures";
import { AgentHandoverControl, type HandoverHosts } from "../agent-handover-control";
import { HandoutCarrier } from "../handout-carrier";
import { enroll, permissions } from "./shared-host-cases";

type Reply = Awaited<ReturnType<HandoverHosts["read"]>>;

/** A computer with the person's signed list, and one app's authenticated line to it. */
async function computer(account: string, name: string) {
  const dir = tempDir(), repo = tempDir(), key = generateDeviceKey().signer, hostId = randomUUID();
  execFileSync("git", ["init", "-q", repo]);
  const h = await startHarness(dir, { hostId, device: {}, sharedTurns: true, async directory(deps) {
    new HostRepositories(deps.db, { profileRoot: dir, desktopRoots: [] }).approve("web", repo);
    const plane = await enroll(deps.db, { ...deps.identity, hostKey: deps.signer.publicKey }, [{ accountId: account, controllerKey: key.publicKey }]);
    const directory = HostDirectory.open(deps)!, question = directory.question();
    expect(directory.take(await askDirectoryAt(plane.origin)(question.signed, AbortSignal.timeout(5_000)), question)).toMatchObject({ ok: true });
    return directory;
  } });
  const { controllerId } = h.controllers.register({ deviceKey: key.publicKey, displayName: "Desktop", repositories: { web: permissions } }), client = await Client.connect(h.socketPath);
  onTestFinished(async () => { await client.close(); await h.transport.stop(); h.db.close(); for (const made of [dir, repo]) rmSync(made, { recursive: true, force: true }); });
  const audience = { hostId, profileId: PROFILE, hostKey: h.hostSigner!.publicKey };
  const intro: RemoteIntroduction = { type: "introduce", protocol: REMOTE_PROTOCOL, mode: "admit", versions: [...REMOTE_DEVICE_KEY_VERSIONS], nonce: newRemoteNonce() };
  client.send(intro);
  const signed = signRemoteAdmission(nodeRemoteCrypto, key, intro, await client.waitFor(frame => frame.type === "challenge"), audience, controllerId);
  if (!signed.ok) throw new Error(signed.reason);
  client.send(signed.hello);
  const welcome = verifyRemoteWelcome(nodeRemoteCrypto, audience, signed.transcript, controllerId, await client.waitFor(frame => frame.type === "welcome"));
  if (!welcome.ok) throw new Error(welcome.reason);
  const { principal } = welcome, starts = vi.spyOn(h.port, "startTurn"), sent = new Map<string, ReturnType<typeof operation>>();
  const read = (operation: string, destination?: object, params: object = {}) => client.call("read", { request: { principal, operation, ...(destination && { destination }), params } }) as Promise<Reply>;
  await read("session.capabilities", undefined, { announce: ["authority", "agent-sessions", "operation-catalog"] });
  await client.call("resume", {});
  return { h, hostId, name, client, read, record: new HostHandovers(h.db), started: () => starts.mock.calls.map(([input]) => input),
    offers: async (names: string[], revision: number) => { const reply = await read("session.operations") as { result: { operations: { operation: string; state: string; revision: number }[] } };
      return names.every(name => reply.result.operations.some(row => row.operation === name && row.state === "available" && row.revision >= revision)); },
    operate: (name: string, destination: never, params: unknown) => { const request = operation(principal, name, destination, params); sent.set((request as { request: { operationId: string } }).request.operationId, request); return client.call("operate", request) as Promise<Reply>; },
    status: (operationId: string) => client.call("status", sent.get(operationId)!) as Promise<Reply> };
}

it("takes an agent's work from one of the person's computers to another through their app, which asks them first", async () => {
  const account = randomUUID(), laptop = await computer(account, "laptop"), tower = await computer(account, "tower"), all = [laptop, tower], at = (hostId: string) => all.find(row => row.hostId === hostId)!;
  let owner: string | null = null, later = 0;
  const hosts: HandoverHosts = {
    list: () => all.map(({ hostId, name }) => ({ hostId, name, online: true, repositories: { web: permissions }, labels: { web: "website" } })),
    takes: hostId => at(hostId).offers(["agent.handover", "agent.handoverApart"], 1), carries: hostId => at(hostId).offers(["agent.handover", "agent.handoverApart"], 2),
    operate: (hostId, name, destination, params) => at(hostId).operate(name, destination as never, params) as never, read: (hostId, ...rest) => at(hostId).read(...rest),
    status: (hostId, operationId) => at(hostId).status(operationId), pending: hostId => at(hostId).client.call("pending", {}) as Promise<Reply>,
  };
  const cards: HandoutCard[] = [], over: string[] = [], control = new AgentHandoverControl({ cloud: { row: async () => null, deliver: async () => ({ state: "failed", message: "" }), read: async () => { throw new Error(); }, stop: async () => { throw new Error(); } }, entitled: () => true, any: () => {}, hosts, person: () => ({ accountId: account, name: "Priya" }), computerId: () => randomUUID(), write: () => true });
  const carrier = new HandoutCarrier({ control, hosts, person: () => ({ accountId: account }), offers: hostId => at(hostId).offers(["handout.open", "handout.press", "handout.answer"], 1), owners: async () => new Map(all.map(({ hostId }) => [hostId, owner])), now: () => Date.now() + later,
    cards: { show: card => { cards.push(card); }, over: id => { over.push(id); } } });
  let seen = 0;
  const pump = setInterval(() => { for (const frame of laptop.client.frames.slice(seen)) { seen++; if (frame.type === "handout") carrier.frame(laptop.hostId, frame); } }, 5);
  onTestFinished(() => clearInterval(pump));
  await carrier.connected(laptop.hostId);
  const out = laptop.h.handouts!;

  // The agent's computer sees the other one and not itself.
  expect(await out.places(account)).toMatchObject([{ computer: tower.hostId, name: "tower", online: true, takesWork: "asks", repositories: [{ repository: "web", name: "website", newWorkspaces: true }] }]);
  const draft = (text: string, change: Partial<HandoutDraft> = {}): HandoutDraft => ({ handoverId: randomUUID(), beganIn: null, from: { workspaceId: randomUUID(), chatId: randomUUID(), title: "Benchmarks", depth: 1, mode: "ask" }, handOns: 3, personAt: Date.now() - 1_000,
    to: { kind: "new-chat", at: { at: "computer", computerId: tower.hostId }, projectId: "web", workspace: { kind: "new", name: null, baseBranch: null }, provider: "claude", model: null, effort: null, name: null, mode: "ask" }, text, ...change });
  const work = draft("Run the benchmarks"), done = out.send(account, work, () => true);
  await expect.poll(() => cards.length).toBe(1);
  expect(cards[0]).toMatchObject({ hostId: laptop.hostId, computer: "tower", repository: "website", draft: { from: work.from, to: work.to, text: work.text } });
  expect(tower.started()).toEqual([]);
  await carrier.press(cards[0]!.askId, true);
  const begun = await done;
  expect(begun).toMatchObject({ state: "started", chatId: work.handoverId });
  await expect.poll(() => tower.started().length).toBe(1);
  expect(tower.started()[0]).toMatchObject({ prompt: expect.stringMatching(/^\[Zeros\] From agent .*\n\nRun the benchmarks$/s) });
  // The other computer knows whose work it is, where it came from, and how far down.
  expect([tower.record.sentBy(work.handoverId, laptop.hostId, account), over]).toEqual([true, [cards[0]!.askId]]);
  expect(tower.h.db.prepare("SELECT depth, hand_ons, sent_from FROM host_handovers WHERE handover_id = ?").get(work.handoverId)).toEqual({ depth: 2, hand_ons: 3, sent_from: laptop.hostId });

  // "Always" there covers what the person's app hands over itself. For their other computers it needs its own switch, and an organization's never counts.
  const place = { kind: "host", hostId: tower.hostId } as const, { projects } = ((await tower.read("hostAutomation.show", place)) as { result: HostAutomation }).result;
  const choose = async (computers: boolean) => { const setting: RemoteAutomation = { agents: "always", cloud: false, computers, projects: projects.map(({ projectId, revision }) => ({ projectId, revision })) };
    expect(await tower.operate("hostAutomation.set", place as never, { setting })).toMatchObject({ ok: true }); };
  await choose(false);
  const asked = out.send(account, draft("Still asks"), () => true); await expect.poll(() => cards.length).toBe(2);
  await carrier.press(cards[1]!.askId, false); expect(await asked).toEqual({ state: "declined" });
  await choose(true);
  expect(await out.places(account)).toMatchObject([{ takesWork: "yes" }]);
  expect((await out.send(account, draft("Without a question"), () => true)).state).toBe("started");
  expect(cards).toHaveLength(2);
  owner = randomUUID(); later = 60_000; await carrier.connected(laptop.hostId);
  const theirs = out.send(account, draft("From an organization's"), () => true); await expect.poll(() => cards.length).toBe(3);
  carrier.gone(laptop.hostId); void theirs;
  expect(tower.started()).toHaveLength(2);
}, 30_000);
