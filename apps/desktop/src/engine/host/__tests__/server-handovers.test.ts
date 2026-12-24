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
import { askHandoversAt } from "../handover-requests";
import type { ComposedHostServices } from "../serve";
import { HostTextTurns } from "../text-turns";
import { loopbackHandovers } from "./handover-fixtures";
import { EVERYTHING, peopleOnOneHost } from "./people-fixtures";
import { itDirectHost } from "./profile-fixtures";

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });
const wait = { timeout: 15_000, interval: 20 };
const MINUTE = 60_000, SKEW = AGENT_HANDOVER_SERVER_LIMITS.skewMs;
const PROMPT = agentHandoverPrompt({ text: "Run the benchmarks" });

/** An enrolled computer that asks a stand-in for Zeros' server for work, with agents that only say they are done. */
async function world() {
  let audience!: { hostId: string; profileId: string; hostKey: string };
  const server = await loopbackHandovers(() => audience);
  cleanups.push(() => server.close());
  const started: string[] = [], problems: string[] = [];
  const w = await peopleOnOneHost(["person", "other"], clean => cleanups.push(clean), false, {
    createPort: (repositories, emit) => new RealHostEnginePort(repositories, emit, Date.now, new HostTextTurns("claude", async function* (input) {
      started.push(input.prompt);
      yield "done";
    }, emit)),
    handovers: seen => {
      audience = seen;
      return { ask: askHandoversAt(server.origin), problem: reason => problems.push(reason), timing: { held: 150, stuck: 50, quiet: 1_000, paused: 200, timeout: 5_000 } };
    },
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
  return { ...w, server, started, problems, services, db, workspaceId, handover, answer, asking, reaches, states, sender, choose, always, pair, restart };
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

  itDirectHost("a yes stays refused while the app may not run agents there, and the question stays open for when it may", async () => {
    const w = await world(), work = w.handover(), { key } = w.people.person;
    const listed = w.plane.facts.members, person = (capabilities: typeof EVERYTHING) => listed.map(member => member.accountId === w.people.person.accountId
      ? { ...member, projects: member.projects.map(project => ({ ...project, capabilities })) } : member);
    w.server.hand(work);
    const challenge = await w.asking(work);
    w.plane.publish({ members: person(["read", "edit"]) });
    await w.heard();
    w.server.answer(work.handoverId, w.answer(key, work, challenge));
    await vi.waitFor(() => expect(w.states(work).at(-1)).toEqual([2, "asking", "app"]), wait);
    w.plane.publish({ members: person(EVERYTHING) });
    await w.heard();
    w.server.answer(work.handoverId, w.answer(key, work, challenge));
    await w.reaches(work, "running");
    // Without the right before it arrives, nobody can be asked.
    const late = w.handover();
    w.plane.publish({ members: person(["read"]) });
    await w.heard();
    w.server.hand(late);
    await w.reaches(late, "refused");
    expect(w.states(late)).toEqual([[1, "refused", "no-access"]]);
  }, 90_000);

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

  itDirectHost("starts nothing twice after a restart between beginning the work and telling Zeros", async () => {
    const w = await world(), work = w.handover();
    w.server.hand(work);
    const challenge = await w.asking(work);
    w.server.faults.report.push(...Array<"lost">(50).fill("lost"));
    w.server.answer(work.handoverId, w.answer(w.people.person.key, work, challenge));
    await vi.waitFor(() => expect(w.db().prepare("SELECT counter, state FROM host_server_handovers WHERE handover_id = ?").get(work.handoverId)).toEqual({ counter: 2, state: "running" }), wait);
    await vi.waitFor(() => expect(w.started).toEqual([PROMPT]), wait);
    await w.restart();
    w.server.faults.report.length = 0;
    await w.reaches(work, "running");
    await vi.waitFor(() => expect(w.started).toEqual([PROMPT]), wait);
    expect(w.states(work)).toEqual([[1, "asking", null], [2, "running", null]]);
  }, 90_000);
});
