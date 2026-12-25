import { randomBytes, randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { afterEach, describe, expect, vi } from "vitest";
import { agentHandoverPrompt } from "@zeros/protocol/agent-handover";
import type { AgentHandover, RemoteAutomation } from "@zeros/protocol/agent-handover";
import { AGENT_HANDOVER_SERVER_LIMITS, agentHandoverAnswerMessage, type AgentHandoverAnswer } from "@zeros/protocol/agent-handover-server";
import type { RemotePrincipal } from "@zeros/protocol/remote-host";
import type { RemoteDeviceSigner } from "@zeros/protocol/remote-pairing";
import { operation } from "../../transport/__tests__/remote-host-fixtures";
import { generateDeviceKey } from "../device-keys";
import { RealHostEnginePort } from "../engine-port";
import { EnrolledHost } from "../enrollment";
import type { HostGitActor } from "../git-actor";
import { HostDirectory } from "../host-directory";
import { askHandoversAt, HANDOVER_PROBLEM_TEXT } from "../handover-requests";
import type { ComposedHostServices } from "../serve";
import { HostTextTurns } from "../text-turns";
import { loopbackHandovers } from "./handover-fixtures";
import { EVERYTHING, peopleOnOneHost } from "./people-fixtures";
import { itDirectHost } from "./profile-fixtures";

// A computer on which few agents run at once, so that work soon waits.
vi.mock("../turn-limits", async load => ({ ...await load<object>(), hostTurnLimits: () => ({ running: 2, open: 4 }) }));

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });
const wait = { timeout: 15_000, interval: 20 };
const MINUTE = 60_000, SKEW = AGENT_HANDOVER_SERVER_LIMITS.skewMs;
const PROMPT = agentHandoverPrompt({ text: "Run the benchmarks" });

/**
 * An enrolled computer that asks a stand-in for Zeros' server for work. Its agents look, run a tool, and say how it went once the
 * test lets them finish (`go("finish")`); with `asks`, they first ask the person, who has that many milliseconds. `installed`
 * asks as `zeros setup`'s program does, at the Zeros it was enrolled with, which serves such work there or, with `"off"`, answers 404; it writes to `said`.
 */
async function world(options: { asks?: true | number; installed?: "on" | "off" } = {}) {
  let audience!: { hostId: string; profileId: string; hostKey: string };
  const server = await loopbackHandovers(() => audience);
  cleanups.push(() => server.close());
  const started: string[] = [], authors: Array<HostGitActor | null | undefined> = [], problems: string[] = [], said: string[] = [], waiting = new Map<string, Array<() => void>>();
  const installed = new EnrolledHost({ say: line => said.push(line), removed: () => undefined, signal: new AbortController().signal });
  const step = (name: string, signal: AbortSignal) => new Promise<void>(resolve => {
    if (signal.aborted) return resolve();
    signal.addEventListener("abort", () => resolve(), { once: true });
    waiting.set(name, [...waiting.get(name) ?? [], resolve]);
  });
  const go = (name: string) => {
    for (const resolve of waiting.get(name) ?? []) resolve();
    waiting.delete(name);
  };
  /** Ends the last turn as its own time limit would, with nobody's Stop. */
  let cut: () => Promise<unknown> = async () => undefined;
  /** Making a workspace waits for this while it is set. */
  const making: { until: Promise<void> | null; asked: number } = { until: null, asked: 0 };
  const w = await peopleOnOneHost(["person", "other"], clean => cleanups.push(clean), false, {
    createPort: (repositories, emit) => {
      const port = new RealHostEnginePort(repositories, emit, Date.now, new HostTextTurns("claude", async function* (input) {
        started.push(input.prompt);
        yield "Looking. ";
        emit({ kind: "update", turnId: input.turnId, update: { sessionUpdate: "tool_call", toolCallId: randomUUID(), title: "Benchmarks", status: "completed" } });
        if (options.asks) {
          await step("ask", input.signal);
          emit({ kind: "question", turnId: input.turnId, providerRequestId: randomUUID(), prompt: "Which suite?", ...(typeof options.asks === "number" && { deadline: Date.now() + options.asks }) });
          await step("answer", input.signal);
        }
        await step("finish", input.signal);
        yield "All 12 ";
        yield "pass.";
      }, emit));
      port.answer = async () => (go("answer"), true);
      const start = port.startTurn.bind(port);
      port.startTurn = async input => (authors.push(input.gitActor), cut = () => port.cancelTurn(input), start(input));
      const create = port.createWorkspace.bind(port);
      port.createWorkspace = async input => (making.asked++, await making.until, create(input));
      Object.assign(port, { listAgents: async () => ({ checkedAt: Date.now(), agents: [
        { provider: "claude", installed: null, runtime: null, signIn: "signed-in", allowed: true, unavailable: [] },
        { provider: "codex", installed: null, runtime: null, signIn: "signed-out", allowed: true, unavailable: ["signed-out"] },
        { provider: "cursor", installed: null, runtime: null, signIn: "signed-in", allowed: false, unavailable: [] },
      ] }) });
      return port;
    },
    handovers: seen => {
      audience = seen;
      const timing = { held: 150, stuck: 50, quiet: 1_000, paused: 200, timeout: 5_000 };
      return options.installed ? { ...installed.handovers, timing } : { ask: askHandoversAt(server.origin), problem: reason => problems.push(reason), timing };
    },
    ...(options.installed === "on" ? { handoversAt: server.origin } : {}),
  });
  let running = w.running;
  const services = () => running.services as ComposedHostServices, db = (): Database.Database => running.profile.hostDb;
  const workspaceId = await w.workspace("person");
  const cloud = { at: "cloud" as const, workspaceId: randomUUID(), chatId: "lead" };
  const handover = (change: Partial<AgentHandover> = {}): AgentHandover => ({
    version: 1, handoverId: randomUUID(), sentBy: "agent", startedBy: { accountId: w.people.person.accountId, name: null, chat: cloud },
    from: { chat: cloud, title: "Benchmarks", depth: 0, mode: "ask" }, handOns: 1, personAt: Date.now(),
    to: { kind: "new-chat", at: { at: "computer", computerId: w.hostId }, projectId: "web", workspace: { kind: "existing", workspaceId },
      provider: "claude", model: null, effort: null, name: "Checks", mode: "ask" },
    text: "Run the benchmarks", ...change,
  });
  /** A person's app signs its answer for a document and this computer's number for the question. */
  const answer = (key: RemoteDeviceSigner, work: AgentHandover, challenge: string, change: Partial<AgentHandoverAnswer> = {}, signed = work): AgentHandoverAnswer => {
    const said = { decision: "yes" as const, challenge, signedAt: Date.now(), deviceKey: key.publicKey, ...change };
    return { ...said, signature: key.sign(agentHandoverAnswerMessage(said, signed)) };
  };
  const asking = async (work: AgentHandover) => {
    await vi.waitFor(() => expect(server.last(work.handoverId)?.state).toBe("asking"), wait);
    return server.last(work.handoverId)!.challenge!;
  };
  const reaches = (work: AgentHandover, state: string) => vi.waitFor(() => expect(server.last(work.handoverId)?.state).toBe(state), wait);
  const states = (work: AgentHandover) => server.reports(work.handoverId).map(report => [report.counter, report.state, report.refusedAnswer?.reason ?? report.reason]);
  /** Which app the work was started for. */
  const sender = (work: AgentHandover) => db().prepare(`SELECT s.sender_controller FROM host_handovers h JOIN host_prompt_states s USING (operation_id)
    WHERE h.handover_id = ?`).pluck().get(work.handoverId);
  const choose = async (principal: RemotePrincipal, setting: RemoteAutomation) => {
    const sent = operation(principal, "hostAutomation.set", { kind: "host", hostId: w.hostId }, { setting });
    expect(await services().adapter.operate(principal, sent.request, sent.params)).toMatchObject({ ok: true });
  };
  const always: RemoteAutomation = { agents: "always", cloud: true, computers: false, projects: [{ projectId: w.projectId, revision: 1 }] };
  /** Another app of one person, paired here, after the list named its key. */
  const pair = async (name: "person" | "other", options: { ownWorkspaces?: true } = {}) => {
    const key = generateDeviceKey().signer, listed = w.plane.facts.members.find(member => member.accountId === w.people[name].accountId)!;
    w.plane.publish({ members: w.plane.facts.members.map(member => member === listed ? { ...member, devices: [...member.devices, key.publicKey] } : member) });
    await w.heard();
    const grant = services().controllers.register({ deviceKey: key.publicKey, displayName: "Second", repositories: { web: EVERYTHING }, ...options });
    return { key, principal: { ...running.profile.identity, controllerId: grant.controllerId, grantEpoch: grant.epoch } as RemotePrincipal };
  };
  const restart = async () => {
    await running.stop();
    running = await w.boot();
    cleanups.push(() => running.stop());
  };
  /** What this person's app is shown about work from Cloud. */
  const fromCloud = async () => {
    const { person } = w.principals;
    const shown = await services().adapter.read(person, { principal: person, operation: "hostAutomation.show", destination: { kind: "host", hostId: w.hostId }, params: {} });
    return shown.ok && (shown.result as { fromServer: boolean }).fromServer;
  };
  return { ...w, server, started, authors, problems, said, fromCloud, go, cut: () => cut(), making, services, db, workspaceId, handover, answer, asking, reaches, states, sender, choose, always, pair, restart };
}

describe("work that agents hand to this computer through Zeros' server", () => {
  itDirectHost("asks the person, and starts the work for their app only after its signed yes", async () => {
    const w = await world(), work = w.handover();
    w.server.hand(work);
    const challenge = await w.asking(work);
    expect(w.started).toEqual([]);
    w.server.answer(work.handoverId, w.answer(w.people.person.key, work, challenge));
    await w.reaches(work, "running");
    expect(w.server.last(work.handoverId)).toMatchObject({ chat: { workspaceId: w.workspaceId, chatId: work.handoverId } });
    await vi.waitFor(() => expect(w.started).toEqual([PROMPT]), wait);
    expect([w.states(work), w.sender(work)]).toEqual([[[1, "asking", null], [2, "running", null]], w.principals.person.controllerId]);
    // The person's app learns from the computer that it takes such work.
    const { person } = w.principals;
    expect(await w.services().adapter.read(person, { principal: person, operation: "hostAutomation.show", destination: { kind: "host", hostId: w.hostId }, params: {} }))
      .toMatchObject({ ok: true, result: { fromServer: true } });
  }, 60_000);

  itDirectHost("starts at once what the person always allows, also from Cloud", async () => {
    const w = await world(), work = w.handover();
    await w.choose(w.principals.person, w.always);
    w.server.hand(work);
    await w.reaches(work, "running");
    expect([w.states(work), w.sender(work)]).toEqual([[[1, "running", null]], w.principals.person.controllerId]);
  }, 60_000);

  itDirectHost("drops a document whose time is over when it arrives, without a question", async () => {
    const w = await world(), work = w.handover();
    w.server.hand(work, 0);
    await w.reaches(work, "dropped");
    expect(w.states(work)).toEqual([[1, "dropped", null]]);
    expect(w.started).toEqual([]);
  }, 60_000);

  itDirectHost("takes a yes only for this text, computer, person, paired app and time, once, and keeps asking meanwhile", async () => {
    const w = await world(), work = w.handover(), { key } = w.people.person;
    const removed = await w.pair("person"), listed = generateDeviceKey().signer;
    w.services().controllers.revoke(removed.principal.controllerId);
    w.plane.publish({ members: w.plane.facts.members.map(member => member.accountId === w.people.person.accountId ? { ...member, devices: [...member.devices, listed.publicKey] } : member) });
    await w.heard();
    w.server.hand(work);
    const challenge = await w.asking(work), other = { ...work, text: "Delete the benchmarks" };
    w.server.answer(work.handoverId, w.answer(key, other, challenge), other);
    w.server.answer(work.handoverId, w.answer(key, work, challenge, { signedAt: Date.now() - 1_000 }, other));
    w.server.answer(work.handoverId, w.answer(key, work, randomBytes(32).toString("base64url")));
    w.server.answer(work.handoverId, w.answer(w.people.other.key, work, challenge));
    w.server.answer(work.handoverId, w.answer(removed.key, work, challenge));
    w.server.answer(work.handoverId, w.answer(listed, work, challenge));
    w.server.answer(work.handoverId, w.answer(key, work, challenge, { signedAt: Date.now() + 10 * MINUTE + SKEW + MINUTE }));
    w.server.answer(work.handoverId, w.answer(key, work, challenge, { signedAt: Date.now() - SKEW - MINUTE }));
    const yes = w.answer(key, work, challenge);
    w.server.answer(work.handoverId, yes);
    await w.reaches(work, "running");
    expect(w.states(work)).toEqual([[1, "asking", null], [2, "asking", "document"], [3, "asking", "signature"], [4, "asking", "signature"],
      [5, "asking", "app"], [6, "asking", "app"], [7, "asking", "app"], [8, "asking", "time"], [9, "asking", "time"], [10, "running", null]]);
    expect(w.server.reports(work.handoverId).slice(0, 9).every(report => report.challenge === challenge)).toBe(true);
    // The same yes again, and a second one: nothing starts twice, and the computer only repeats where the work stands.
    w.server.offer([{ kind: "answer", handover: work, answer: yes }, { kind: "answer", handover: work, answer: w.answer(key, work, challenge) }]);
    await vi.waitFor(() => expect(w.server.questions.length).toBeGreaterThan(3), wait);
    const asked = w.server.questions.length;
    await new Promise(resolve => setTimeout(resolve, 1_000));
    w.server.offer([]);
    expect(w.server.questions.length - asked).toBeLessThan(8);
    await vi.waitFor(() => expect(w.started).toEqual([PROMPT]), wait);
    expect(w.states(work)).toHaveLength(10);
  }, 90_000);

  itDirectHost("ends a question nobody answered in time, and a yes after that starts nothing", async () => {
    const w = await world(), work = w.handover();
    w.server.hand(work, 1_500);
    const challenge = await w.asking(work);
    await w.reaches(work, "no-answer");
    w.server.offer([{ kind: "answer", handover: work, answer: w.answer(w.people.person.key, work, challenge) }]);
    await new Promise(resolve => setTimeout(resolve, 500));
    expect([w.states(work), w.started]).toEqual([[[1, "asking", null], [2, "no-answer", null]], []]);
  }, 60_000);

  itDirectHost("ends a question at once when the person turns such work off, and a yes after that starts nothing", async () => {
    const w = await world(), work = w.handover(), other = w.handover({ startedBy: { ...w.handover().startedBy, accountId: w.people.other.accountId } });
    w.server.hand(work);
    w.server.hand(other);
    const challenge = await w.asking(work);
    await w.reaches(other, "refused");
    await w.choose(w.principals.person, { agents: "disabled" });
    await w.reaches(work, "refused");
    expect(w.states(work)).toEqual([[1, "asking", null], [2, "refused", "disabled"]]);
    w.server.offer([{ kind: "answer", handover: work, answer: w.answer(w.people.person.key, work, challenge) }]);
    await new Promise(resolve => setTimeout(resolve, 500));
    w.server.offer([]);
    expect([w.states(work), w.started]).toEqual([[[1, "asking", null], [2, "refused", "disabled"]], []]);
  }, 60_000);

  itDirectHost("ends a question at once when an administrator turns such work off here, and asks for no new work then", async () => {
    const w = await world(), work = w.handover();
    w.server.hand(work);
    await w.asking(work);
    w.plane.publish({ machine: { ...w.plane.facts.machine, agentsFromElsewhere: false } });
    await w.heard();
    await w.reaches(work, "refused");
    expect(w.states(work)).toEqual([[1, "asking", null], [2, "refused", "administrator"]]);
    await vi.waitFor(() => expect(w.server.questions.at(-1)?.takes).toBe(false), wait);
  }, 60_000);

  itDirectHost("hears a person's no", async () => {
    const w = await world(), work = w.handover();
    w.server.hand(work);
    w.server.answer(work.handoverId, w.answer(w.people.person.key, work, await w.asking(work), { decision: "no" }));
    await w.reaches(work, "denied");
    expect(w.started).toEqual([]);
  }, 60_000);

  itDirectHost("starts work once when two apps of the person say yes at the same time", async () => {
    const w = await world(), work = w.handover(), second = await w.pair("person");
    w.server.hand(work);
    const challenge = await w.asking(work);
    w.server.offer([{ kind: "answer", handover: work, answer: w.answer(second.key, work, challenge) }, { kind: "answer", handover: work, answer: w.answer(w.people.person.key, work, challenge) }]);
    await w.reaches(work, "running");
    w.server.offer([]);
    await vi.waitFor(() => expect(w.started).toEqual([PROMPT]), wait);
    expect(w.sender(work)).toBe(second.principal.controllerId);
  }, 60_000);

  itDirectHost("asks when the app that let work from Cloud in can't see the workspace, and starts it for the app that said yes", async () => {
    const w = await world(), first = await w.pair("person", { ownWorkspaces: true }), work = w.handover();
    await w.choose(first.principal, w.always);
    w.server.hand(work);
    const challenge = await w.asking(work);
    w.server.answer(work.handoverId, w.answer(first.key, work, challenge));
    w.server.answer(work.handoverId, w.answer(w.people.person.key, work, challenge));
    await w.reaches(work, "running");
    expect([w.states(work), w.sender(work)]).toEqual([[[1, "asking", null], [2, "asking", "app"], [3, "running", null]], w.principals.person.controllerId]);
  }, 60_000);

  itDirectHost("starts nothing while Zeros paused connections, and refuses nothing for that: afterwards it goes on", async () => {
    const w = await world(), open = w.handover();
    w.server.hand(open);
    const challenge = await w.asking(open);
    await w.choose(w.principals.person, w.always);
    w.plane.pause(true);
    await vi.waitFor(async () => expect(await w.read("person", "workspace.list")).toEqual({ ok: false, reason: "remote-access-paused" }), wait);
    const work = w.handover();
    w.server.hand(work);
    w.server.answer(open.handoverId, w.answer(w.people.person.key, open, challenge));
    const asked = w.server.questions.length;
    await vi.waitFor(() => expect(w.server.questions.length).toBeGreaterThan(asked + 2), wait);
    expect([w.states(work), w.states(open), w.started]).toEqual([[], [[1, "asking", null]], []]);
    w.plane.pause(false);
    // It looks every 30 seconds whether a pause is over.
    await vi.waitFor(() => expect([work, open].map(one => w.server.last(one.handoverId)?.state)).toEqual(["running", "running"]), { timeout: 45_000, interval: 100 });
    expect([w.states(work), w.states(open)]).toEqual([[[1, "running", null]], [[1, "asking", null], [2, "running", null]]]);
  }, 90_000);

  itDirectHost("takes the yes of an app on its own clock five minutes off, and no more", async () => {
    const w = await world(), work = w.handover(), { key } = w.people.person;
    w.server.hand(work);
    const challenge = await w.asking(work), askedAt = Date.now();
    w.server.answer(work.handoverId, w.answer(key, work, challenge, { signedAt: askedAt - SKEW - 2_000 }));
    w.server.answer(work.handoverId, w.answer(key, work, challenge, { signedAt: askedAt - SKEW + 2_000 }));
    await w.reaches(work, "running");
    expect(w.states(work).map(([, , reason]) => reason)).toEqual([null, "time", null]);
  }, 60_000);

  itDirectHost("reports what it can't place as unknown, and takes the rest of an answer it partly can't read", async () => {
    const w = await world(), work = w.handover(), stranger = randomUUID();
    w.server.offer([{ kind: "later", handoverId: randomUUID() }, { kind: "handover", handover: { version: 2 }, leftMs: MINUTE }, { kind: "state", handoverId: stranger }]);
    w.server.hand(work);
    await w.asking(work);
    await vi.waitFor(() => expect(w.server.others).toEqual([{ kind: "unknown", handoverId: stranger }]), wait);
    expect(w.server.reports(stranger)).toEqual([]);
    // Offered again and again at once, it asks less and less often instead of in a loop.
    const asked = w.server.questions.length;
    await new Promise(resolve => setTimeout(resolve, 2_000));
    expect(w.server.questions.length - asked).toBeLessThan(10);
    w.server.offer([]);
  }, 60_000);

  itDirectHost("tells Zeros where work stands when it asks, and repeats nothing on its own", async () => {
    const w = await world(), work = w.handover();
    w.server.hand(work);
    await w.asking(work);
    const sent = w.server.reportsAt.length;
    w.server.ask(work.handoverId);
    await vi.waitFor(() => expect(w.server.reportsAt.length).toBe(sent + 1), wait);
    expect(w.states(work)).toEqual([[1, "asking", null]]);
  }, 60_000);
});

describe("what becomes of work handed over here", () => {
  const last = (w: Awaited<ReturnType<typeof world>>, work: AgentHandover) => w.server.last(work.handoverId);

  itDirectHost("says when the work waits for the person, and gives its last answer when it is done", async () => {
    const w = await world({ asks: true }), work = w.handover(), { person } = w.principals, adapter = w.services().adapter;
    await w.choose(person, w.always);
    w.server.hand(work);
    await w.reaches(work, "running");
    w.go("ask");
    await w.reaches(work, "needs_answer");
    const asked = await adapter.pendingRequests(person) as { ok: true; result: { requests: Array<{ requestId: string; turnId: string }> } };
    const [{ requestId, turnId }] = asked.result.requests as [{ requestId: string; turnId: string }];
    expect(await adapter.answer(person, { principal: person, response: { text: "All of them" },
      answer: { destination: { hostId: w.hostId, workspaceId: w.workspaceId }, requestId, resolverEpoch: 1, turnId, kind: "question" } })).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(w.states(work).at(-1)).toEqual([3, "running", null]), wait);
    w.go("finish");
    await w.reaches(work, "done");
    expect(w.states(work)).toEqual([[1, "running", null], [2, "needs_answer", null], [3, "running", null], [4, "done", null]]);
    expect(last(w, work)).toMatchObject({ chat: { workspaceId: w.workspaceId, chatId: work.handoverId }, result: { text: "All 12 pass.", cut: false }, stop: null });
  }, 60_000);

  itDirectHost("ends work its sender stops before it begins, and a yes after that starts nothing", async () => {
    const w = await world(), work = w.handover();
    w.server.hand(work);
    const challenge = await w.asking(work);
    w.server.offer([{ kind: "stop", handoverId: work.handoverId }]);
    await w.reaches(work, "stopped");
    expect(last(w, work)).toMatchObject({ counter: 2, chat: null, stop: "ended" });
    w.server.offer([{ kind: "answer", handover: work, answer: w.answer(w.people.person.key, work, challenge) }]);
    await new Promise(resolve => setTimeout(resolve, 500));
    w.server.offer([]);
    expect([w.states(work), w.started]).toEqual([[[1, "asking", null], [2, "stopped", null]], []]);
  }, 60_000);

  itDirectHost("ends work its sender stops while it waits in its chat or runs, and no person's stop holds those chats", async () => {
    const w = await world(), works = [w.handover(), w.handover(), w.handover()];
    await w.choose(w.principals.person, w.always);
    for (const work of works) w.server.hand(work);
    // Two run at most here: the third waits.
    await vi.waitFor(() => expect(works.map(work => last(w, work)?.state).sort()).toEqual(["queued", "running", "running"]), wait);
    const waiting = works.find(work => last(w, work)!.state === "queued")!, [running, going] = works.filter(work => work !== waiting) as [AgentHandover, AgentHandover];
    w.server.offer([{ kind: "stop", handoverId: waiting.handoverId }, { kind: "stop", handoverId: running.handoverId }]);
    await w.reaches(waiting, "stopped");
    await w.reaches(running, "stopped");
    w.server.offer([]);
    for (const work of [waiting, running]) expect(last(w, work)).toMatchObject({ chat: { workspaceId: w.workspaceId, chatId: work.handoverId }, stop: "ended", result: null });
    expect(w.services().adapter.handoverStanding(waiting.handoverId)).toMatchObject({ state: "stopped", senderStopped: true });
    expect([last(w, going)!.state, w.started]).toEqual(["running", [PROMPT, PROMPT]]);
    expect(w.db().prepare("SELECT count(*) FROM host_stopped_chats").pluck().get()).toBe(0);
  }, 60_000);

  itDirectHost("leaves work alone that a person wrote in since, says so, and gives its answer later", async () => {
    const w = await world(), work = w.handover();
    await w.choose(w.principals.person, w.always);
    w.server.hand(work);
    await w.reaches(work, "running");
    expect(await w.operate("person", "AGENT_PROMPT", w.workspaceId, { chatId: work.handoverId, prompt: "Also the slow ones" })).toMatchObject({ ok: true });
    w.server.offer([{ kind: "stop", handoverId: work.handoverId }]);
    await vi.waitFor(() => expect(last(w, work)).toMatchObject({ counter: 2, state: "running", stop: "person-since" }), wait);
    w.server.offer([]);
    w.go("finish");
    await w.reaches(work, "done");
    expect(last(w, work)).toMatchObject({ counter: 3, result: { text: "All 12 pass.", cut: false }, stop: "person-since" });
    await vi.waitFor(() => expect(w.started).toHaveLength(2), wait);
  }, 60_000);

  itDirectHost("takes a stop, and a yes for other work, while a workspace is being made, and the stopped work never starts there", async () => {
    const w = await world(), apart = w.handover(), other = w.handover();
    apart.to = { ...apart.to, workspace: { kind: "new", name: null, baseBranch: null } } as AgentHandover["to"];
    let made!: () => void;
    w.making.until = new Promise(resolve => { made = resolve; });
    await w.choose(w.principals.person, w.always);
    w.server.hand(apart);
    await vi.waitFor(() => expect(w.making.asked).toBe(1), wait);
    w.server.hand(other);
    await w.reaches(other, "running");
    w.server.offer([{ kind: "stop", handoverId: other.handoverId }]);
    await w.reaches(other, "stopped");
    w.server.offer([{ kind: "stop", handoverId: apart.handoverId }]);
    await w.reaches(apart, "stopped");
    w.server.offer([]);
    expect([w.states(apart), last(w, apart)]).toMatchObject([[[1, "stopped", null]], { chat: null, stop: "ended" }]);
    made();
    await vi.waitFor(() => expect(w.db().prepare("SELECT workspace_id FROM host_handovers WHERE handover_id = ?").pluck().get(apart.handoverId)).toBeTruthy(), wait);
    await new Promise(resolve => setTimeout(resolve, 500));
    expect([w.started, w.db().prepare("SELECT chat_id FROM host_handovers WHERE handover_id = ?").pluck().get(apart.handoverId), w.states(apart)])
      .toEqual([[PROMPT], null, [[1, "stopped", null]]]);
  }, 60_000);

  itDirectHost("says where work stands to whoever asks here, and tells only its number when that changes", async () => {
    const w = await world(), work = w.handover(), asked = w.handover(), adapter = w.services().adapter, told: string[] = [];
    const unwatch = adapter.watchHandovers(handoverId => told.push(handoverId)), chat = { workspaceId: w.workspaceId, chatId: work.handoverId };
    w.server.hand(asked);
    await w.asking(asked);
    expect(adapter.handoverStanding(asked.handoverId)).toEqual({ state: "asking", chat: null, reason: null, result: null, personSince: false, senderStopped: false, endedAt: null });
    // The person turns it off: the question ends, and nothing of it is left here.
    await w.choose(w.principals.person, { agents: "disabled" });
    await new Promise(resolve => setImmediate(resolve));
    expect([told, adapter.handoverStanding(asked.handoverId)]).toEqual([[asked.handoverId], null]);
    told.length = 0;
    await w.choose(w.principals.person, w.always);
    w.server.hand(work);
    await w.reaches(work, "running");
    expect([new Set(told), adapter.handoverStanding(work.handoverId)]).toEqual([new Set([work.handoverId]),
      { state: "running", chat, reason: null, result: null, personSince: false, senderStopped: false, endedAt: null }]);
    told.length = 0;
    w.go("finish");
    await w.reaches(work, "done");
    const done = { state: "done", reason: null, chat, result: { text: "All 12 pass.", cut: false }, personSince: false, senderStopped: false, endedAt: expect.any(Number) as number };
    expect([new Set(told), adapter.handoverStanding(work.handoverId), await adapter.stopHandover(work.handoverId)])
      .toEqual([new Set([work.handoverId]), done, { stop: null, standing: done }]);
    unwatch();
    expect(adapter.handoverStanding(randomUUID())).toBeNull();
  }, 60_000);

  itDirectHost("reports waiting work as dropped at once, whoever took it out: the person, an archived workspace, their Off or an administrator", async () => {
    const w = await world(), { person } = w.principals, other = await w.workspace("person");
    const state = (work: AgentHandover) => w.db().prepare("SELECT state FROM host_server_handovers WHERE handover_id = ?").pluck().get(work.handoverId);
    const queued = async (...works: AgentHandover[]) => {
      for (const work of works) w.server.hand(work);
      for (const work of works) await w.reaches(work, "queued");
    };
    // At once: before this computer's next question to Zeros could have looked.
    const atOnce = async (...works: AgentHandover[]) => {
      await new Promise(resolve => setImmediate(resolve));
      expect(works.map(state)).toEqual(works.map(() => "dropped"));
    };
    await w.choose(person, w.always);
    const running = [w.handover(), w.handover()];
    for (const work of running) w.server.hand(work);
    for (const work of running) await w.reaches(work, "running");
    // Two run at most here: what comes next waits.
    const removed = w.handover(), archived = w.handover(), off = w.handover();
    archived.to = { ...archived.to, workspace: { kind: "existing", workspaceId: other } } as AgentHandover["to"];
    await queued(removed, archived, off);
    const operationId = w.db().prepare("SELECT operation_id FROM host_handovers WHERE handover_id = ?").pluck().get(removed.handoverId);
    expect(await w.operate("person", "AGENT_UNQUEUE", w.workspaceId, { chatId: removed.handoverId, operationId })).toMatchObject({ ok: true });
    await atOnce(removed);
    const generation = w.db().prepare("SELECT generation FROM remote_workspace_bindings WHERE workspace_id = ?").pluck().get(other) as number;
    expect(w.services().admin.workspaces!.retire(other, generation)).toBe(true);
    await atOnce(archived);
    await w.choose(person, { agents: "disabled" });
    await atOnce(off);
    await w.choose(person, w.always);
    const ruled = w.handover();
    await queued(ruled);
    w.plane.publish({ machine: { ...w.plane.facts.machine, agentsFromElsewhere: false } });
    await w.heard();
    await atOnce(ruled);
    for (const work of [removed, archived, off, ruled]) await w.reaches(work, "dropped");
    expect([[removed, archived, off, ruled].map(work => last(w, work)!.chat?.chatId), w.started])
      .toEqual([[removed, archived, off, ruled].map(work => work.handoverId), [PROMPT, PROMPT]]);
  }, 90_000);

  itDirectHost("says at once what became of work in a workspace that an app archives, and starts none of it when it comes back", async () => {
    const w = await world(), other = await w.workspace("person"), there = () => {
      const work = w.handover();
      return { ...work, to: { ...work.to, workspace: { kind: "existing", workspaceId: other } } } as AgentHandover;
    };
    await w.choose(w.principals.person, w.always);
    const runs = there(), elsewhere = w.handover(), waits = there();
    for (const work of [runs, elsewhere]) { w.server.hand(work); await w.reaches(work, "running"); }
    w.server.hand(waits);
    await w.reaches(waits, "queued");
    // Only this person's own work runs there, so nothing is asked.
    expect(await w.operate("person", "workspace.archive", other, {})).toMatchObject({ ok: true, result: { workspaceId: other, archivedAt: expect.any(Number) } });
    await w.reaches(waits, "dropped");
    await w.reaches(runs, "failed");
    expect(await w.operate("person", "workspace.restore", other, {})).toMatchObject({ ok: true });
    expect([last(w, elsewhere)!.state, w.started]).toEqual(["running", [PROMPT, PROMPT]]);
  }, 60_000);

  itDirectHost("names where a person's agents may send work here and which agents can start, and nothing while they turned it off", async () => {
    const w = await world(), { person, other } = w.people, said = (requestId: string) => w.server.others.find(report => report.kind === "repositories" && report.requestId === requestId);
    const ask = async (accountId: string) => {
      const requestId = randomUUID();
      w.server.offer([{ kind: "repositories", requestId, accountId }]);
      await vi.waitFor(() => expect(said(requestId)).toBeDefined(), wait);
      w.server.offer([]);
      return said(requestId);
    };
    expect(await ask(person.accountId)).toEqual({ kind: "repositories", requestId: expect.any(String), accountId: person.accountId, disabled: false,
      repositories: [{ repositoryId: "web", name: expect.any(String), newWorkspaces: true }], agents: ["claude"] });
    w.plane.publish({ members: w.plane.facts.members.map(member => member.accountId === other.accountId
      ? { ...member, projects: member.projects.map(project => ({ ...project, capabilities: ["read", "edit"] as typeof EVERYTHING })) } : member) });
    await w.heard();
    expect(await ask(other.accountId)).toMatchObject({ disabled: false, repositories: [], agents: [] });
    w.plane.publish({ machine: { ...w.plane.facts.machine, agentsFromElsewhere: false } });
    await w.heard();
    expect(await ask(person.accountId)).toMatchObject({ disabled: false, repositories: [], agents: [] });
    w.plane.publish({ machine: { ...w.plane.facts.machine, agentsFromElsewhere: true } });
    await w.heard();
    await w.choose(w.principals.person, { agents: "disabled" });
    expect(await ask(person.accountId)).toMatchObject({ disabled: true, repositories: [], agents: [] });
  }, 60_000);
});

describe("handed over work across lost messages and restarts", () => {
  itDirectHost("loses each kind of message once and still starts the work once", async () => {
    const w = await world(), work = w.handover(), { faults } = w.server;
    const lose = async (list: typeof faults.question, fault: (typeof faults.question)[number], then = () => {}) => {
      list.push(fault);
      then();
      await vi.waitFor(() => expect(list).toEqual([]), wait);
    };
    // A question, and the reply that carried the document.
    await lose(faults.question, "lost");
    await lose(faults.question, "lost-after", () => w.server.hand(work));
    // The report that asks, and the reply to the report that the work began.
    await lose(faults.report, "lost");
    const challenge = await w.asking(work);
    await lose(faults.report, "lost-after", () => w.server.answer(work.handoverId, w.answer(w.people.person.key, work, challenge)));
    await w.reaches(work, "running");
    await vi.waitFor(() => expect(w.db().prepare("SELECT sent FROM host_server_handovers WHERE handover_id = ?").pluck().get(work.handoverId)).toBe(2), wait);
    await vi.waitFor(() => expect(w.started).toEqual([PROMPT]), wait);
    expect(w.states(work)).toEqual([[1, "asking", null], [2, "running", null]]);
    // Once for each time the line went down, never for each attempt.
    expect(new Set(w.problems)).toEqual(new Set(["not-answered"]));
    expect(w.problems.length).toBeLessThanOrEqual(4);
  }, 90_000);

  itDirectHost("decides after a restart the work that arrived but wasn't decided", async () => {
    const w = await world(), work = w.handover();
    const crashed = vi.spyOn(w.services().adapter, "passedOn").mockImplementation(async () => ({ state: "unavailable" }));
    w.server.hand(work);
    await vi.waitFor(() => expect(crashed).toHaveBeenCalled(), wait);
    expect(w.db().prepare("SELECT counter FROM host_server_handovers WHERE handover_id = ?").pluck().get(work.handoverId)).toBe(0);
    await w.restart();
    w.server.answer(work.handoverId, w.answer(w.people.person.key, work, await w.asking(work)));
    await w.reaches(work, "running");
    expect(w.states(work)).toEqual([[1, "asking", null], [2, "running", null]]);
  }, 90_000);

  itDirectHost("sends after a restart a report it saved but couldn't send, with the same number for the question", async () => {
    const w = await world(), work = w.handover();
    w.server.faults.report.push(...Array<"lost">(50).fill("lost"));
    w.server.hand(work);
    const saved = () => w.db().prepare("SELECT counter, sent, challenge FROM host_server_handovers WHERE handover_id = ?").get(work.handoverId) as { counter: number; sent: number; challenge: string } | undefined;
    await vi.waitFor(() => expect(saved()).toMatchObject({ counter: 1, sent: 0 }), wait);
    const { challenge } = saved()!;
    await w.restart();
    w.server.faults.report.length = 0;
    expect(await w.asking(work)).toBe(challenge);
    w.server.answer(work.handoverId, w.answer(w.people.person.key, work, challenge));
    await w.reaches(work, "running");
    expect(w.states(work)).toEqual([[1, "asking", null], [2, "running", null]]);
  }, 90_000);

  itDirectHost("starts after a restart the work whose yes arrived but which hadn't begun", async () => {
    const w = await world(), work = w.handover();
    w.server.hand(work);
    const challenge = await w.asking(work), adapter = w.services().adapter;
    const crashed = vi.spyOn(adapter, "passedOn").mockImplementation(async () => ({ state: "unavailable" }));
    w.server.answer(work.handoverId, w.answer(w.people.person.key, work, challenge));
    await vi.waitFor(() => expect(crashed).toHaveBeenCalled(), wait);
    await w.restart();
    await w.reaches(work, "running");
    await vi.waitFor(() => expect(w.started).toEqual([PROMPT]), wait);
    expect(w.states(work)).toEqual([[1, "asking", null], [2, "running", null]]);
  }, 90_000);

  itDirectHost("keeps its sender's stop across a restart on both ways, so a yes from the person's second app starts nothing", async () => {
    const w = await world(), served = w.handover(), computer = { at: "computer" as const, computerId: randomUUID(), workspaceId: randomUUID(), chatId: "lead" };
    const carried = w.handover({ startedBy: { accountId: w.people.person.accountId, name: null, chat: computer }, from: { chat: computer, title: "Benchmarks", depth: 0, mode: "ask" } });
    // As one of the person's apps carries work from another of their computers here.
    const carry = (principal: RemotePrincipal, agreed: boolean) => {
      const sent = operation(principal, "agent.handover", { kind: "workspace", hostId: w.hostId, workspaceId: w.workspaceId }, { handover: carried, agreed });
      return w.services().adapter.operate(principal, sent.request, sent.params);
    };
    w.server.hand(served);
    const challenge = await w.asking(served);
    expect(await carry(w.principals.person, false)).toMatchObject({ ok: true, result: { state: "ask" } });
    w.server.offer([{ kind: "stop", handoverId: served.handoverId }]);
    await w.reaches(served, "stopped");
    w.server.offer([]);
    expect(await w.services().adapter.stopHandover(carried.handoverId)).toEqual({ stop: "ended", standing: { state: "stopped", chat: null, reason: null, result: null, personSince: false, senderStopped: true, endedAt: expect.any(Number) } });
    const second = await w.pair("person");
    await w.restart();
    w.server.offer([{ kind: "answer", handover: served, answer: w.answer(second.key, served, challenge) }]);
    // Neither a yes nor the same document again: nobody is asked.
    expect([await carry(second.principal, true), await carry(second.principal, false)]).toMatchObject([{ ok: false }, { ok: false }]);
    await new Promise(resolve => setTimeout(resolve, 500));
    w.server.offer([]);
    expect([w.started, w.states(served), w.services().adapter.handoverStanding(carried.handoverId)?.state]).toEqual([[], [[1, "asking", null], [2, "stopped", null]], "stopped"]);
  }, 90_000);

  itDirectHost("says that work failed which this computer's own restart cut off, and that only a person's Stop stopped it", async () => {
    const w = await world(), [cut, stopped] = [w.handover(), w.handover()], { person } = w.principals;
    await w.choose(person, w.always);
    w.server.hand(cut);
    await w.reaches(cut, "running");
    await w.restart();
    await w.reaches(cut, "failed");
    w.server.hand(stopped);
    await w.reaches(stopped, "running");
    const { turnId } = w.db().prepare("SELECT turn_id AS turnId FROM host_transcript WHERE chat_id = ?").get(stopped.handoverId) as { turnId: string };
    const sent = operation(person, "AGENT_CANCEL", { kind: "workspace", hostId: w.hostId, workspaceId: w.workspaceId }, { chatId: stopped.handoverId, turnId });
    expect(await w.services().adapter.operate(person, sent.request, sent.params)).toMatchObject({ ok: true });
    await w.reaches(stopped, "stopped");
  }, 60_000);

  itDirectHost("starts nothing twice after a restart between beginning the work and telling Zeros", async () => {
    const w = await world(), work = w.handover();
    w.server.hand(work);
    const challenge = await w.asking(work);
    w.server.faults.report.push(...Array<"lost">(50).fill("lost"));
    w.server.answer(work.handoverId, w.answer(w.people.person.key, work, challenge));
    await vi.waitFor(() => expect(w.db().prepare("SELECT counter, state FROM host_server_handovers WHERE handover_id = ?").get(work.handoverId)).toEqual({ counter: 2, state: "running" }), wait);
    await vi.waitFor(() => expect(w.started).toEqual([PROMPT]), wait);
    w.go("finish");
    await vi.waitFor(() => expect(w.db().prepare("SELECT counter, state FROM host_server_handovers WHERE handover_id = ?").get(work.handoverId)).toEqual({ counter: 3, state: "done" }), wait);
    await w.restart();
    w.server.faults.report.length = 0;
    await w.reaches(work, "done");
    expect([w.states(work), w.started]).toEqual([[[1, "asking", null], [3, "done", null]], [PROMPT]]);
  }, 90_000);
});

describe("the program that zeros setup starts", () => {
  itDirectHost("asks the Zeros it was enrolled with right after it starts, also after a restart, and takes work from there", async () => {
    const w = await world({ installed: "on" });
    await vi.waitFor(() => expect(w.server.questions.length).toBeGreaterThan(0), wait);
    const before = Date.now();
    await w.restart();
    await vi.waitFor(() => expect(w.server.questions.some(question => question.receivedAt >= before)).toBe(true), { timeout: 2_000, interval: 10 });
    const work = w.handover();
    w.server.hand(work);
    const challenge = await w.asking(work);
    w.server.answer(work.handoverId, w.answer(w.people.person.key, work, challenge));
    await vi.waitFor(() => expect(w.started).toEqual([PROMPT]), wait);
    expect([await w.fromCloud(), w.said]).toEqual([true, []]);
  }, 60_000);

  itDirectHost("asks a Zeros without such work once an hour, writes nothing about it, and offers no Cloud until Zeros takes its question", async () => {
    const w = await world({ installed: "off" });
    // Its first question goes at its start, and the list that it hears then wakes it once more.
    await vi.waitFor(() => expect(w.plane.handoversAsked.length).toBeGreaterThanOrEqual(4), wait);
    const asked = w.plane.handoversAsked.slice(1, 4);
    expect([asked[1]! - asked[0]!, asked[2]! - asked[1]!].every(gap => gap >= 950)).toBe(true);
    expect([await w.fromCloud(), w.said, w.server.questions]).toEqual([false, [], []]);
    // Zeros' switch goes on. The next signed list wakes the computer at once.
    w.plane.handovers(w.server.origin);
    w.plane.publish({});
    await vi.waitFor(async () => expect(await w.fromCloud()).toBe(true), wait);
    expect(w.said).toEqual([]);
  }, 60_000);

  itDirectHost("goes on with chats, files, choices and its list of people while its record of such work can't be read, and says so once", async () => {
    const w = await world({ installed: "on" });
    await vi.waitFor(() => expect(w.server.questions.length).toBeGreaterThan(0), wait);
    w.db().exec("ALTER TABLE host_server_handovers RENAME TO host_server_handovers_lost");
    w.server.hand(w.handover());
    await vi.waitFor(() => expect(w.said).toEqual([HANDOVER_PROBLEM_TEXT.broken]), wait);
    const chatId = randomUUID();
    expect(await w.operate("person", "chats.upsert", w.workspaceId, { chat: { chatId } })).toMatchObject({ ok: true });
    expect(await w.operate("person", "AGENT_PROMPT", w.workspaceId, { chatId, prompt: "Look at the tests" })).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(w.started).toEqual([expect.stringContaining("Look at the tests")]), wait);
    expect(await w.read("person", "checkout.read", w.workspaceId, { path: "README.md" })).toMatchObject({ ok: true, result: { text: "shared\n" } });
    await w.choose(w.principals.other, { agents: "disabled" });
    const { machine } = w.plane.facts;
    w.plane.publish({ machine: { ...machine, agentsFromElsewhere: false } });
    await w.heard();
    expect(w.services().adapter.takesHandovers()).toBe(false);
    expect(w.said).toEqual([HANDOVER_PROBLEM_TEXT.broken]);
  }, 60_000);

  itDirectHost("ends a person's own turn for their app also while the record of handed over work can't be read", async () => {
    const w = await world({ installed: "on" }), told = vi.spyOn(w.services().transport, "publish"), chatId = randomUUID();
    expect(await w.operate("person", "chats.upsert", w.workspaceId, { chat: { chatId } })).toMatchObject({ ok: true });
    expect(await w.operate("person", "AGENT_PROMPT", w.workspaceId, { chatId, prompt: "Look at the tests" })).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(w.started).toHaveLength(1), wait);
    w.db().pragma("legacy_alter_table = ON");
    w.db().exec("ALTER TABLE host_handovers RENAME TO host_handovers_lost");
    w.go("finish");
    await vi.waitFor(() => expect(told.mock.calls.map(([, event]) => event)).toContainEqual(expect.objectContaining({ kind: "done", stopReason: "end_turn" })), wait);
    expect(w.services().adapter.hasTurnIn(w.native(w.workspaceId))).toBe(false);
  }, 60_000);
});

describe("the people for whom agents hand work over", () => {
  type World = Awaited<ReturnType<typeof world>>;
  /** Their list without this person, or with these rights alone. Gives back what gives them everything again. */
  const takeAway = async (w: World, name: "person" | "other", capabilities?: typeof EVERYTHING) => {
    const { members } = w.plane.facts, { accountId } = w.people[name];
    w.plane.publish({ members: members.flatMap(member => member.accountId !== accountId ? [member]
      : capabilities ? [{ ...member, projects: member.projects.map(project => ({ ...project, capabilities })) }] : []) });
    await w.heard();
    return async () => {
      w.plane.publish({ members });
      await w.heard();
    };
  };
  const inWorkspace = (work: AgentHandover, workspaceId: string): AgentHandover => ({ ...work, to: { ...work.to, workspace: { kind: "existing", workspaceId } } as AgentHandover["to"] });
  const from = (w: World, name: "person" | "other", change: Partial<AgentHandover> = {}) => {
    const work = w.handover(change);
    return { ...work, startedBy: { ...work.startedBy, accountId: w.people[name].accountId } };
  };
  const last = (w: World, work: AgentHandover) => w.server.last(work.handoverId);
  /** Whose name a commit of that turn gets. */
  const author = (w: World, name: "person" | "other") => ({ accountId: w.people[name].accountId, name, email: `${name}@users.noreply.github.com` });
  const settled = () => new Promise(resolve => setTimeout(resolve, 500));

  itDirectHost("says at every stage that a person lost access, and ends nothing of anybody else's", async () => {
    const w = await world(), { person, other } = w.principals, open = w.handover(), works = [w.handover(), w.handover(), w.handover()];
    const theirs = inWorkspace(from(w, "other"), await w.workspace("other"));
    w.server.hand(open);
    const challenge = await w.asking(open);
    await w.choose(person, w.always);
    await w.choose(other, w.always);
    for (const work of [...works, theirs]) w.server.hand(work);
    await vi.waitFor(() => expect(works.map(work => last(w, work)?.state).sort()).toEqual(["queued", "running", "running"]), wait);
    await w.reaches(theirs, "running");
    await vi.waitFor(() => expect(w.started).toHaveLength(3), wait);
    const queued = works.find(work => last(w, work)!.state === "queued")!, running = works.filter(work => work !== queued);

    const giveBack = await takeAway(w, "person");
    for (const work of [open, queued]) await w.reaches(work, "refused");
    for (const work of running) await w.reaches(work, "failed");
    expect(w.states(open)).toEqual([[1, "asking", null], [2, "refused", "no-access"]]);
    expect(w.states(queued)).toEqual([[1, "queued", null], [2, "refused", "no-access"]]);
    for (const work of running) {
      expect(w.states(work)).toEqual([[1, "running", null], [2, "failed", "no-access"]]);
      expect(last(w, work)).toMatchObject({ chat: { workspaceId: w.workspaceId, chatId: work.handoverId }, result: { text: "Looking. ", cut: false }, stop: null });
    }
    expect(w.states(theirs)).toEqual([[1, "running", null]]);

    // Given back a little later, nothing of it goes on. What they let agents do is gone, so new work asks.
    await giveBack();
    expect(await w.read("person", "workspace.list")).toMatchObject({ ok: true });
    w.server.offer([{ kind: "answer", handover: open, answer: w.answer(w.people.person.key, open, challenge) }]);
    await settled();
    w.server.offer([]);
    expect([open, queued, ...running].map(work => w.states(work).length)).toEqual([2, 2, 2, 2]);
    const again = w.handover();
    w.server.hand(again);
    w.server.answer(again.handoverId, w.answer(w.people.person.key, again, await w.asking(again)));
    await w.reaches(again, "running");
    expect(w.started).toHaveLength(4);

    await w.restart();
    const standing = (work: AgentHandover) => w.services().adapter.handoverStanding(work.handoverId);
    expect(standing(queued)).toMatchObject({ state: "refused", reason: "no-access", result: null });
    for (const work of running) expect(standing(work)).toMatchObject({ state: "failed", reason: "no-access", result: { text: "Looking. ", cut: false } });
  }, 90_000);

  itDirectHost("ends a question for good once its person may no longer run agents there, and asks nobody who may not when it arrives", async () => {
    const w = await world(), work = w.handover(), { key } = w.people.person;
    w.server.hand(work);
    const challenge = await w.asking(work), giveBack = await takeAway(w, "person", ["read", "edit"]);
    await w.reaches(work, "refused");
    const late = w.handover();
    w.server.hand(late);
    await w.reaches(late, "refused");
    await giveBack();
    w.server.offer([{ kind: "answer", handover: work, answer: w.answer(key, work, challenge) }]);
    await settled();
    w.server.offer([]);
    expect([w.states(work), w.states(late), w.started]).toEqual([[[1, "asking", null], [2, "refused", "no-access"]], [[1, "refused", "no-access"]], []]);
  }, 60_000);

  itDirectHost("ends a question about a colleague's workspace once they no longer share it", async () => {
    const w = await world(), theirs = await w.workspace("other"), work = inWorkspace(w.handover(), theirs);
    await w.share("other", theirs, "project");
    w.server.hand(work);
    await w.asking(work);
    await w.share("other", theirs, "private");
    await w.reaches(work, "refused");
    expect(w.states(work)).toEqual([[1, "asking", null], [2, "refused", "no-access"]]);
  }, 60_000);

  itDirectHost("keeps a question open during a pause, with a list that is too old, and while its person has no app here", async () => {
    const w = await world(), work = w.handover(), look = () => w.services().adapter.expirePending();
    w.server.hand(work);
    // Neither decides who may work here, not even by a list that names them no more.
    const challenge = await w.asking(work), old = vi.spyOn(HostDirectory.prototype, "expired", "get").mockReturnValue(true), unnamed = vi.spyOn(HostDirectory.prototype, "mayRunAgents").mockReturnValue(false);
    expect(await w.read("person", "workspace.list")).toEqual({ ok: false, reason: "directory-expired" });
    await look();
    old.mockRestore();
    unnamed.mockRestore();
    w.services().controllers.revoke(w.principals.person.controllerId);
    await look();
    const second = await w.pair("person"), read = () => w.services().adapter.read(second.principal, { principal: second.principal, operation: "workspace.list" });
    w.plane.pause(true);
    await vi.waitFor(async () => expect(await read()).toEqual({ ok: false, reason: "remote-access-paused" }), wait);
    await look();
    await settled();
    expect(w.states(work)).toEqual([[1, "asking", null]]);
    w.plane.pause(false);
    w.server.answer(work.handoverId, w.answer(second.key, work, challenge));
    // It looks every 30 seconds whether a pause is over.
    await vi.waitFor(() => expect(last(w, work)?.state).toBe("running"), { timeout: 45_000, interval: 100 });
  }, 90_000);

  itDirectHost("says that nobody answered the agent's question in time, with what it had written", async () => {
    const w = await world({ asks: 1_000 }), work = w.handover();
    await w.choose(w.principals.person, w.always);
    w.server.hand(work);
    await w.reaches(work, "running");
    w.go("ask");
    await w.reaches(work, "needs_answer");
    await vi.waitFor(async () => {
      await w.services().adapter.expirePending();
      expect(last(w, work)?.state).toBe("failed");
    }, wait);
    expect(w.states(work).at(-1)).toEqual([expect.any(Number), "failed", "unanswered"]);
    expect(last(w, work)).toMatchObject({ result: { text: "Looking. ", cut: false }, stop: null });
  }, 60_000);

  itDirectHost.each(["lost the app it ran for", "ran out of its time"])("never calls work stopped that only %s", async why => {
    const w = await world(), work = w.handover();
    await w.choose(w.principals.person, w.always);
    w.server.hand(work);
    await w.reaches(work, "running");
    await vi.waitFor(() => expect(w.started).toHaveLength(1), wait);
    if (why.startsWith("lost")) w.services().controllers.revoke(w.principals.person.controllerId);
    else await w.cut();
    await w.reaches(work, "failed");
    expect(w.states(work)).toEqual([[1, "running", null], [2, "failed", null]]);
    expect(last(w, work)).toMatchObject({ result: { text: "Looking. ", cut: false } });
  }, 60_000);

  itDirectHost("leaves a chat alone in which a colleague wrote, and tells the sender only of its own work", async () => {
    const w = await world(), work = w.handover();
    await w.share("person", w.workspaceId, "project");
    await w.choose(w.principals.person, w.always);
    w.server.hand(work);
    await w.reaches(work, "running");
    expect(await w.operate("other", "AGENT_PROMPT", w.workspaceId, { chatId: work.handoverId, prompt: "Also the slow ones" })).toMatchObject({ ok: true });
    w.server.offer([{ kind: "stop", handoverId: work.handoverId }]);
    await vi.waitFor(() => expect(last(w, work)).toMatchObject({ state: "running", stop: "person-since" }), wait);
    w.server.offer([]);
    w.go("finish");
    await w.reaches(work, "done");
    await vi.waitFor(() => expect(w.started).toEqual([PROMPT, "Also the slow ones"]), wait);
    w.go("finish");
    expect(w.authors).toMatchObject([author(w, "person"), author(w, "other")]);
    await settled();
    expect(w.states(work)).toEqual([[1, "running", null], [2, "running", null], [3, "done", null]]);
  }, 60_000);

  itDirectHost("commits for the person who began it, also in a colleague's workspace", async () => {
    const w = await world(), theirs = await w.workspace("other"), work = inWorkspace(w.handover(), theirs);
    await w.share("other", theirs, "project");
    await w.choose(w.principals.person, w.always);
    w.server.hand(work);
    await w.reaches(work, "running");
    expect([last(w, work)!.chat!.workspaceId, w.authors]).toMatchObject([theirs, [author(w, "person")]]);
  }, 60_000);

  itDirectHost("keeps two people's work in one repository apart", async () => {
    const w = await world(), apart = { workspace: { kind: "new" as const, name: null, baseBranch: null } };
    const works = (["person", "other"] as const).map(name => { const work = from(w, name); return { ...work, to: { ...work.to, ...apart } as AgentHandover["to"] }; });
    const [mine, theirs] = works as [AgentHandover, AgentHandover];
    for (const work of works) w.server.hand(work);
    const challenges = [await w.asking(mine), await w.asking(theirs)] as const;
    // One person's yes answers nothing of the other's.
    w.server.answer(theirs.handoverId, w.answer(w.people.person.key, theirs, challenges[1]));
    await vi.waitFor(() => expect(w.states(theirs).at(-1)).toEqual([2, "asking", "app"]), wait);
    w.server.answer(mine.handoverId, w.answer(w.people.person.key, mine, challenges[0]));
    w.server.answer(theirs.handoverId, w.answer(w.people.other.key, theirs, challenges[1]));
    for (const work of works) await w.reaches(work, "running");
    const places = works.map(work => last(w, work)!.chat!.workspaceId), seen = async (name: "person" | "other") =>
      (await w.must<{ workspaces: { workspaceId: string }[] }>(w.read(name, "workspace.list"))).workspaces.map(row => row.workspaceId);
    expect(new Set(places).size).toBe(2);
    expect([(await seen("person")).filter(id => places.includes(id)), (await seen("other")).filter(id => places.includes(id))]).toEqual([[places[0]], [places[1]]]);
    // Another person's number says nothing of their work.
    expect(await w.services().adapter.passedOn(randomUUID(), { ...theirs, startedBy: mine.startedBy, to: mine.to }, w.principals.person, true)).toEqual({ state: "refused", reason: "other-person" });
    w.server.offer([{ kind: "stop", handoverId: mine.handoverId }]);
    await w.reaches(mine, "stopped");
    w.server.offer([]);
    expect(last(w, theirs)?.state).toBe("running");
  }, 90_000);
});
