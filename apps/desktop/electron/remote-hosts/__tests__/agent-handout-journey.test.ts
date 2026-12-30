import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { expect, it, onTestFinished, vi } from "vitest";
import type { RemoteAutomation } from "@zeros/protocol/agent-handover";
import { agentHandoverOver } from "@zeros/protocol/agent-handover-result";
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
import { CloudHandovers } from "../cloud-handovers";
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
  return { h, hostId, name, client, principal, read, record: new HostHandovers(h.db), started: () => starts.mock.calls.map(([input]) => input),
    offers: async (names: string[], revision: number) => { const reply = await read("session.operations") as { result: { operations: { operation: string; state: string; revision: number }[] } };
      return names.every(name => reply.result.operations.some(row => row.operation === name && row.state === "available" && row.revision >= revision)); },
    operate: (name: string, destination: never, params: unknown) => { const request = operation(principal, name, destination, params); sent.set((request as { request: { operationId: string } }).request.operationId, request); return client.call("operate", request) as Promise<Reply>; },
    status: (operationId: string) => client.call("status", sent.get(operationId)!) as Promise<Reply> };
}

/** The person's app with its lines to these computers. `own`: whose they are, by Zeros' list. */
const noCloud: Pick<CloudHandovers, "row" | "deliver" | "read" | "stop"> = { row: async () => null, deliver: async () => ({ state: "failed", message: "" }), read: async () => { throw new Error(); }, stop: async () => { throw new Error(); } };
async function appOf(account: string, all: Awaited<ReturnType<typeof computer>>[], cloud = noCloud) {
  const at = (hostId: string) => all.find(row => row.hostId === hostId)!, own = { by: null as string | null, later: 0 };
  const hosts: HandoverHosts = {
    list: () => all.map(({ hostId, name }) => ({ hostId, name, online: true, repositories: { web: permissions }, labels: { web: "website" } })),
    takes: hostId => at(hostId).offers(["agent.handover", "agent.handoverApart"], 1), carries: hostId => at(hostId).offers(["agent.handover", "agent.handoverApart"], 2), findsModels: hostId => at(hostId).offers(["agent.handover", "agent.handoverApart"], 3),
    operate: (hostId, name, destination, params) => at(hostId).operate(name, destination as never, params) as never, read: (hostId, ...rest) => at(hostId).read(...rest),
    status: (hostId, operationId) => at(hostId).status(operationId), pending: hostId => at(hostId).client.call("pending", {}) as Promise<Reply>,
  };
  const cards: HandoutCard[] = [], over: string[] = [], control = new AgentHandoverControl({ cloud: cloud, entitled: () => true, any: () => {}, hosts, person: () => ({ accountId: account, name: "Priya" }), computerId: () => randomUUID(), write: () => true });
  const carrier = new HandoutCarrier({ control, hosts, person: () => ({ accountId: account }), offers: async hostId => await at(hostId).offers(["handout.open", "handout.press", "handout.answer"], 1) ? { follows: await at(hostId).offers(["handout.open"], 2), cloud: await at(hostId).offers(["handout.open"], 3), ends: await at(hostId).offers(["handout.open"], 4), goOn: await at(hostId).offers(["handout.open"], 5) } : null, dates: async hostId => await at(hostId).offers(["agent.handoverState"], 2), owners: async () => new Map(all.map(({ hostId }) => [hostId, own.by])), now: () => Date.now() + own.later,
    cards: { show: card => { cards.push(card); }, goOn: () => {}, over: id => { over.push(id); } } });
  const seen = new Map<string, number>();
  const pump = setInterval(() => { for (const { hostId, client } of all) { const { frames } = client, from = seen.get(hostId) ?? 0; seen.set(hostId, frames.length); for (const frame of frames.slice(from)) if (frame.type === "handout") carrier.frame(hostId, frame); } }, 5);
  onTestFinished(() => clearInterval(pump));
  return { carrier, cards, over, own };
}

/** An agent's own call on that computer, in a turn that its person began there. */
async function agentOn(at: Awaited<ReturnType<typeof computer>>) {
  const done = async (reply: Promise<Reply>) => { const { ok, result } = await reply as { ok: boolean; result: never }; expect(ok).toBe(true); return result; };
  const { workspaceId } = await done(at.operate("workspace.create", { kind: "repository", hostId: at.hostId, repositoryId: "web" } as never, {})) as { workspaceId: string };
  const place = { kind: "workspace", hostId: at.hostId, workspaceId } as never, chatId = randomUUID();
  await done(at.operate("chats.upsert", place, { chat: { chatId, title: "Benchmarks" } }));
  const { turnId } = await done(at.operate("AGENT_PROMPT", place, { chatId, prompt: "Run the benchmarks on tower" })) as { turnId: string };
  const call = async (operation: string, input: object, requestId?: string) => JSON.parse(((await at.h.port.handing!.call(turnId, "CallWorkspaceTool", { operation, input, ...(requestId && { requestId }) }, new AbortController().signal)).content[0] as { text: string }).text) as { ok: boolean; data: never; error?: { message: string } };
  return { workspaceId, chatId, turnId, call };
}

it("takes an agent's work from one of the person's computers to another through their app, which asks them first", async () => {
  const account = randomUUID(), laptop = await computer(account, "laptop"), tower = await computer(account, "tower"), all = [laptop, tower];
  const { carrier, cards, over, own } = await appOf(account, all);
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
  own.by = randomUUID(); own.later = 60_000; await carrier.connected(laptop.hostId);
  const theirs = out.send(account, draft("From an organization's"), () => true); await expect.poll(() => cards.length).toBe(3);
  carrier.gone(laptop.hostId); void theirs;
  expect(tower.started()).toHaveLength(2);
}, 30_000);

it("starts an agent's work on another computer from its own tool, once its person has agreed", async () => {
  const account = randomUUID(), laptop = await computer(account, "laptop"), tower = await computer(account, "tower"), { carrier, cards } = await appOf(account, [laptop, tower]);
  const agent = await agentOn(laptop);
  expect(await agent.call("computer.list", {})).toMatchObject({ ok: false, error: { message: "Zeros has to be open on one of the person's devices to hand work over." } });
  await carrier.connected(laptop.hostId);
  const { items } = (await agent.call("computer.list", {})).data as { items: { computer: string; repositories: { repository: string }[] }[] };
  expect(items).toMatchObject([{ computer: tower.hostId, name: "tower", takesWork: "asks", repositories: [{ repository: "web", name: "website" }] }]);
  const input = { computer: tower.hostId, repository: "web", agent: "claude", text: "Run the benchmarks", name: "Numbers" }, asked = agent.call("session.create", input, "one");
  await expect.poll(() => cards.length).toBe(1);
  // The card stands in the chat whose agent asks.
  expect(cards[0]).toMatchObject({ hostId: laptop.hostId, computer: "tower", draft: { from: { workspaceId: agent.workspaceId, chatId: agent.chatId, title: "Benchmarks", depth: 0 }, text: "Run the benchmarks" } });
  expect(tower.started()).toEqual([]);
  await carrier.press(cards[0]!.askId, true);
  const { sessionId, name } = (await asked).data as { sessionId: string; name: string };
  await expect.poll(() => tower.started().length).toBe(1);
  expect([name, sessionId.startsWith(`remote:${tower.hostId}:`), (tower.started()[0] as unknown as { prompt: string }).prompt.includes("Run the benchmarks")]).toEqual(["Numbers", true, true]);
  expect(await agent.call("session.create", input, "one")).toMatchObject({ ok: true, data: { sessionId } });
  expect([cards.length, tower.started().length]).toEqual([1, 1]);
  // The live mode decides whether the agent can send, even with Full access saved.
  const running = { mode: "bypass" }; Object.assign(laptop.h.port, { chatProvider: () => "claude", chatChoice: () => ({ modeId: "bypass", modelId: null }), runningMode: () => running.mode });
  const again = agent.call("message.send", { sessionId, text: "Once more" }, "again"); await expect.poll(() => cards.length).toBe(2);
  expect(cards[1]!.draft.from).toMatchObject({ mode: "full" }); await carrier.press(cards[1]!.askId, false); expect(await again).toMatchObject({ ok: false });
  running.mode = "plan"; expect(await agent.call("message.send", { sessionId, text: "And in Plan" }, "plan")).toMatchObject({ ok: false }); expect(cards).toHaveLength(2);
  running.mode = "future";
  expect(await agent.call("message.send", { sessionId, text: "In a newer mode" }, "future")).toMatchObject({
    ok: false, error: { code: "MODE_FORBIDS", message: expect.stringContaining("default") },
  });
  expect(cards).toHaveLength(2);
  running.mode = "default";
  // The turn ends while a card is still open, and with it what its agent may do.
  const late = agent.call("session.create", { ...input, text: "And once more" }, "two"); await expect.poll(() => cards.length).toBe(3);
  laptop.h.port.finish(agent.turnId, "end_turn");
  expect(await carrier.press(cards[2]!.askId, true)).toBe("over");
  expect([(await late).ok, tower.started().length]).toEqual([false, 1]);
  await expect.poll(async () => (await agent.call("computer.list", {}).catch(() => null))?.ok ?? false).toBe(false);
}, 30_000);

it("lets the asking chat go on by itself once that work is over, also when that only waited for more work", async () => {
  const account = randomUUID(), laptop = await computer(account, "laptop"), tower = await computer(account, "tower"), { carrier, cards } = await appOf(account, [laptop, tower]);
  const agent = await agentOn(laptop); await carrier.connected(laptop.hostId); await carrier.connected(tower.hostId);
  const send = async (from: { call: typeof agent.call }, computerId: string, requestId: string) => { const open = cards.length + 1, sent = from.call("session.create", { computer: computerId, repository: "web", agent: "claude", text: "Run the benchmarks" }, requestId);
    await expect.poll(() => cards.length).toBe(open); await carrier.press(cards.at(-1)!.askId, true); return ((await sent).data as { sessionId: string }).sessionId; };
  const turnOn = async (at: typeof laptop, count: number) => { await expect.poll(() => at.started().length).toBe(count); return at.started()[count - 1] as unknown as { turnId: string; prompt: string; chatId: string }; };
  const session = await send(agent, tower.hostId, "one"); laptop.h.port.finish(agent.turnId, "end_turn");
  // The agent there hands on to the first computer, and ends its turn: its work isn't over yet.
  const there = await turnOn(tower, 1), back = await send({ call: async (operation, input, requestId) => JSON.parse(((await tower.h.port.handing!.call(there.turnId, "CallWorkspaceTool", { operation, input, requestId }, new AbortController().signal)).content[0] as { text: string }).text) }, laptop.hostId, "two");
  tower.h.port.finish(there.turnId, "end_turn"); const deep = await turnOn(laptop, 2);
  const look = async () => { await carrier.again(laptop.hostId); await carrier.again(tower.hostId); await new Promise(resolve => setTimeout(resolve, 200)); };
  await look(); expect([laptop.started().length, tower.started().length]).toEqual([2, 1]);
  laptop.h.port.finish(deep.turnId, "end_turn"); await look();
  const told = await turnOn(tower, 2); expect([told.chatId, told.prompt]).toEqual([there.chatId, agentHandoverOver([{ sessionId: back, ended: "completed" }])]);
  await look(); expect(laptop.started()).toHaveLength(2);
  tower.h.port.finish(told.turnId, "end_turn"); await look();
  const last = await turnOn(laptop, 3); expect([last.chatId, last.prompt]).toEqual([agent.chatId, agentHandoverOver([{ sessionId: session, ended: "completed" }])]);
  laptop.h.port.finish(last.turnId, "end_turn"); await look(); expect([laptop.started().length, tower.started().length, cards.length]).toEqual([3, 2, 2]);
}, 30_000);

it("lets that agent wait for its work, read what came of it, send more and stop it, and nobody else's agent", async () => {
  const account = randomUUID(), laptop = await computer(account, "laptop"), tower = await computer(account, "tower"), { carrier, cards } = await appOf(account, [laptop, tower]);
  const agent = await agentOn(laptop), other = await agentOn(laptop); await carrier.connected(laptop.hostId);
  const agreed = async (work: Promise<{ data: never }>) => { const open = cards.length + 1; await expect.poll(() => cards.length).toBe(open); await carrier.press(cards.at(-1)!.askId, true); return (await work).data as { sessionId: string; delivery?: string }; };
  const { sessionId } = await agreed(agent.call("session.create", { computer: tower.hostId, repository: "web", agent: "claude", text: "Run the benchmarks" }, "one"));
  await expect.poll(() => tower.started().length).toBe(1);
  const turn = (at: number) => (tower.started()[at] as { turnId: string }).turnId, waiting = agent.call("session.wait", { sessionId, timeoutMs: 1_000 });
  expect(await agent.call("session.status", { sessionId })).toMatchObject({ data: { state: "working" } });
  expect(await agent.call("message.list", { sessionId })).toMatchObject({ data: { items: [] } });
  // A question there, and its answer, are part of the work.
  tower.h.port.permission(turn(0));
  await expect.poll(async () => (await agent.call("session.status", { sessionId })).data).toMatchObject({ state: "needs_answer" });
  const { event } = await tower.client.waitFor(frame => frame.type === "event" && (frame.event as { kind?: string }).kind === "permission");
  const { workspaceId, requestId, resolverEpoch, turnId } = event as { [K in "workspaceId" | "requestId" | "resolverEpoch" | "turnId"]: string };
  expect(await tower.client.call("answer", { request: { principal: tower.principal, answer: { destination: { hostId: tower.hostId, workspaceId }, requestId, resolverEpoch, turnId, kind: "permission" }, response: { decision: "allow" } } })).toMatchObject({ ok: true });
  await expect.poll(async () => (await agent.call("session.status", { sessionId })).data).toMatchObject({ state: "working" });
  tower.h.port.text(turn(0), "The slowest takes 12 ms."); tower.h.port.finish(turn(0), "end_turn");
  // Told at once, not at the end of the time it may wait.
  expect(await waiting).toMatchObject({ ok: true, computer: tower.hostId, data: { sessionId, state: "idle", timedOut: false } });
  const { items } = (await agent.call("message.list", { sessionId })).data as { items: { messageId: string }[] };
  expect(items).toMatchObject([{ role: "agent", text: "The slowest takes 12 ms.", truncated: false, senderSessionId: sessionId }]);
  for (const operation of ["session.status", "message.list", "session.cancel"]) expect(await other.call(operation, { sessionId })).toMatchObject({ ok: false, error: { message: "That session isn't visible from this chat." } });

  expect(await agreed(agent.call("message.send", { sessionId, text: "And on battery" }, "two"))).toMatchObject({ sessionId, delivery: "starting" });
  await expect.poll(() => tower.started().length).toBe(2);
  expect(await agent.call("message.list", { sessionId, after: items[0]!.messageId })).toMatchObject({ data: { items: [], hasMore: false } });
  expect(await agent.call("session.cancel", { sessionId })).toMatchObject({ ok: true, data: { sessionId, outcome: "stopped" } });
  expect(tower.h.port.cancels).toEqual([turn(1)]);
  expect(await agent.call("session.wait", { sessionId, timeoutMs: 1_000 })).toMatchObject({ data: { state: "error", timedOut: false } });
  expect(await agent.call("message.list", { sessionId, after: items[0]!.messageId })).toMatchObject({ data: { items: [{ role: "notice", text: "This work was stopped before it was done." }] } });
  expect(await agent.call("session.cancel", { sessionId })).toMatchObject({ data: { outcome: "already-ended" } });
}, 30_000);

it("hands an agent's work on that computer to Cloud, once its person has agreed, and only for that computer's organization", async () => {
  const account = randomUUID(), organization = randomUUID(), project = `${organization}/${randomUUID()}`, workspaceId = randomUUID(), paths: string[] = [], given: { agreed: boolean; organization?: string; handover: { handoverId: string; to: object; from: object; text: string } }[] = [];
  let state = "working", said = [{ id: "1", content: { id: "1", kind: "text", role: "user", text: "Run the benchmarks" }, createdAt: new Date(1_000).toISOString() }];
  // Zeros' server, as far as this needs it.
  const cloud = new CloudHandovers(async (method, path, body) => {
    paths.push(`${method} ${path.replace("/v1/cloud-v2/agent-handovers", "")}`);
    if (path.includes("/places")) return { status: 200, data: { organizations: [{ id: organization, name: "Acme", personal: false, agents: ["claude"], projects: [{ projectId: project, name: "web" }] }] } } as never;
    if (path.includes("/stop")) { const over = state !== "working"; state = "idle"; return { status: 200, data: { result: over ? "over" : "ended" } } as never; }
    if (path.includes("/messages")) return { status: 200, data: { data: said, hasMore: false } } as never;
    if (method === "GET") return { status: 200, data: { state, revision: String(said.length) } } as never;
    const asked = body as (typeof given)[number]; given.push(asked);
    return { status: 200, data: asked.agreed ? { state: "started", organizationId: organization, workspaceId, chatId: given[0]!.handover.handoverId } : { state: "ask", organization: { id: organization, name: "Acme", personal: false } } } as never;
  });
  const office = await computer(account, "office"), { carrier, cards, own } = await appOf(account, [office], cloud); own.by = organization;
  await carrier.connected(office.hostId);
  const agent = await agentOn(office), { items } = (await agent.call("computer.list", {})).data as { items: object[] };
  expect(items).toMatchObject([{ computer: "cloud", name: "Cloud", takesWork: "asks", repositories: [{ repository: project, name: "web" }], agents: ["claude"], note: expect.stringContaining("GitHub") }]);

  const asked = agent.call("session.create", { computer: "cloud", repository: project, agent: "claude", text: "Run the benchmarks", name: "Numbers" }, "one");
  await expect.poll(() => cards.length).toBe(1);
  expect(cards[0]).toMatchObject({ computer: "Cloud", repository: "web", owner: "Acme", draft: { text: "Run the benchmarks" } });
  expect(given.map(({ agreed }) => agreed)).not.toContain(true);
  await carrier.press(cards[0]!.askId, true);
  const begun = await asked, { sessionId } = begun.data as { sessionId: string };
  expect(begun).toMatchObject({ ok: true, computer: "cloud", operation: "session.create", data: { sessionId: `cloud:${organization}:${workspaceId}:${given[0]!.handover.handoverId}`, workspaceId, name: "Numbers", agent: "claude" } });
  // One piece of work under one number, for that organization alone, from that computer.
  expect(new Set(given.map(({ handover: { handoverId }, organization: within }) => `${handoverId} ${within}`))).toEqual(new Set([`${given[0]!.handover.handoverId} ${organization}`]));
  expect(given.at(-1)).toMatchObject({ agreed: true, handover: { to: { at: { at: "cloud" }, projectId: project }, from: { chat: { computerId: office.hostId, chatId: agent.chatId } } } });

  expect((await agent.call("session.status", { sessionId })).data).toMatchObject({ sessionId, state: "working" });
  said = [...said, { id: "2", content: { id: "2", kind: "text", role: "agent", text: "All pass." }, createdAt: new Date(2_000).toISOString() }];
  expect((await agent.call("message.list", { sessionId, after: "1" })).data).toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ messageId: "2", role: "agent", text: "All pass.", senderSessionId: sessionId, truncated: false })]), hasMore: false });
  expect((await agent.call("session.cancel", { sessionId })).data).toEqual({ sessionId, outcome: "stopped" });
  expect((await agent.call("session.cancel", { sessionId })).data).toEqual({ sessionId, outcome: "already-ended", note: "That work had already ended. Read the chat for its answer." });
  expect((await agent.call("session.wait", { sessionId, timeoutMs: 1_000 })).data).toMatchObject({ state: "idle", timedOut: false });
  expect(await agent.call("session.status", { sessionId: `cloud:${organization}:${randomUUID()}:${randomUUID()}` })).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
  // Every question names the organization, and each about that work the computer that sent it. Only whether results may start
  // anything is asked for the person alone.
  expect(paths.filter(path => path !== "POST " && path !== "GET /places" && !path.includes(`organization=${organization}${path.includes("/places") ? "" : `&computer=${office.hostId}`}`))).toEqual([]);
}, 30_000);
