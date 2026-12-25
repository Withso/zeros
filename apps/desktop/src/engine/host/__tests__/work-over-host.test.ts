import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, vi } from "vitest";
import type { AgentHandover } from "@zeros/protocol/agent-handover";
import { agentHandoverOver } from "@zeros/protocol/agent-handover-result";
import { parseRemoteScopedId, type RemotePrincipal } from "@zeros/protocol/remote-host";
import type { HandoutAsk, HandoutEnd } from "../../../../shared/agent-handout";
import type { HostEnginePort } from "../adapter";
import { generateDeviceKey } from "../device-keys";
import { RealHostEnginePort } from "../engine-port";
import type { ComposedHostServices } from "../serve";
import { HostTextTurns } from "../text-turns";
import { HostWorkOver, RESULT_ROUNDS } from "../work-over";
import { operation } from "../../transport/__tests__/remote-host-fixtures";
import { EVERYTHING, peopleOnOneHost } from "./people-fixtures";
import { itDirectHost } from "./profile-fixtures";

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });
const wait = { timeout: 15_000, interval: 20 }, TOWER = randomUUID();
type Turn = { turnId: string; prompt: string; say(text: string): void };

/** An enrolled computer whose agent does what the test says: it hands work to another computer through its person's app, and ends its turn. */
async function world() {
  const turns: Turn[] = [], modes: (string | null | undefined)[] = [], exact: (boolean | undefined)[] = [], kept: boolean[] = [], chat = { modeId: "default" };
  let handing!: Parameters<NonNullable<HostEnginePort["offerHanding"]>>[0];
  const w = await peopleOnOneHost(["person", "other"], clean => cleanups.push(clean), false, {
    createPort: (repositories, emit) => {
      const port = new RealHostEnginePort(repositories, emit, Date.now, new HostTextTurns("claude", async function* (input) {
        const said = await new Promise<string>(resolve => {
          turns.push({ turnId: input.turnId, prompt: input.prompt, say: resolve });
          input.signal.addEventListener("abort", () => resolve(""), { once: true });
        });
        yield said;
      }, emit));
      port.offerHanding = offered => { handing = offered; };
      port.chatChoice = () => ({ ...chat, modelId: null });
      Object.defineProperty(port, "forgetSession", { value: () => true });
      const start = port.startTurn.bind(port);
      port.startTurn = async input => { modes.push(input.choice?.modeId); exact.push(input.exactModel); kept.push(!!input.approvals); return start(input); };
      return port;
    },
  });
  let running = w.running;
  const services = () => running.services as ComposedHostServices, adapter = () => services().adapter, db = () => running.profile.hostDb, { person } = w.principals;
  const native = () => db().prepare("SELECT native_workspace_id FROM remote_workspace_bindings WHERE workspace_id = ?").pluck().get(workspaceId) as string;
  const workspaceId = await w.workspace("person"), chatId = randomUUID();
  await w.must(w.operate("person", "chats.upsert", workspaceId, { chat: { chatId, agentId: "claude" } }));
  const there = new Map<string, HandoutEnd["ended"]>(), sent: string[] = [];
  /** The person's app opens, which asks for everything that is over. `goOn`: it also shows whether agents may go on, in `asked`. */
  const app = async (person: RemotePrincipal = w.principals.person, goOn = false) => {
    const asked = new Map<string, HandoutAsk>(), show = (ask: HandoutAsk) => { asked.set(ask.askId, ask); };
    const line = adapter().openHandouts(person, frame => { if ("over" in frame) asked.delete(frame.over); else if (frame.ask.kind === "goOn") show(frame.ask); else setImmediate(() => answer(frame.ask)); })!;
    const read = (operation: string, params: object) => line.read({ principal: person, operation, destination: { kind: "host", hostId: w.hostId }, params });
    const answer = (ask: HandoutAsk) => {
      const say = (value: object) => read("handout.answer", { askId: ask.askId, answer: value });
      if (ask.kind === "places") say({ places: [{ computer: TOWER, name: "tower", online: true, takesWork: "asks", repositories: [], agents: [] }] });
      if (ask.kind === "send") { sent.push(ask.draft.handoverId); say({ sent: { state: "started", workspaceId: randomUUID(), chatId: ask.draft.handoverId } }); }
      if (ask.kind === "over") say({ over: ask.work.map(({ handoverId }) => ({ handoverId, ended: there.get(handoverId) ?? null, endedAt: there.get(handoverId) ? Date.now() : null })) });
    };
    const opened = read("handout.open", { follows: true, ends: true, ...(goOn && { goOn: true }) }) as { ok: true; result: { asks: HandoutAsk[] } };
    expect([opened.ok, opened.result.asks.filter(ask => !goOn || ask.kind !== "goOn")]).toEqual([true, []]); opened.result.asks.forEach(show);
    await settled();
    return { ...line, asked, press: (askId: string, yes: boolean) => read("handout.press", { askId, yes }) };
  };
  /** From here on, agents have passed work on 50 times since the person wrote. */
  const tooOften = () => db().prepare(`INSERT INTO host_results_told (operation_id, chat_id, account_id, hand_ons, person_at, told_at)
    SELECT ?, chat_id, account_id, ?, wrote_at, ? FROM host_chat_people WHERE chat_id = ? AND account_id = ?`).run(randomUUID(), 2 * RESULT_ROUNDS, Date.now(), chatId, w.people.person.accountId);
  /** Many short waits, not one: a machine that stands still for a moment would let a single one end before anything else ran. */
  const settled = async () => { for (let at = 0; at < 10; at++) await new Promise(resolve => setTimeout(resolve, 15)); };
  /** The next turn, once the agent has begun it. */
  const turn = async (count: number) => { await vi.waitFor(() => expect(turns.map(row => row.prompt)).toHaveLength(count), wait); return turns[count - 1]!; };
  /** This turn's agent hands work on. Its session's ID. */
  const handOn = async ({ turnId }: Turn) => {
    const reply = await handing.call(turnId, "UseWorkspaceTool", { operation: "session.create", requestId: randomUUID(), input: { computer: TOWER, repository: "web", agent: "claude", text: "Run it" } }, new AbortController().signal);
    const said = JSON.parse((reply.content as { text: string }[])[0]!.text) as { ok: boolean; data: { sessionId: string } };
    expect(said.ok).toBe(true);
    return said.data.sessionId;
  };
  const prompt = (text: string, chat = chatId) => {
    const { request, params } = operation(person, "AGENT_PROMPT", { kind: "workspace", hostId: w.hostId, workspaceId }, { chatId: chat, prompt: text });
    return w.must(adapter().operate(person, request, params));
  };
  const stop = ({ turnId }: Turn, chat: string = chatId) => w.must(w.operate("person", "AGENT_CANCEL", workspaceId, { chatId: chat, turnId }));
  const over = async (ended: HandoutEnd["ended"] = "completed", device?: RemotePrincipal, work: string | string[] = sent.at(-1)!) => { for (const id of [work].flat()) there.set(id, ended); (await app(device)).close(); };
  /** Another device of the same person. */
  const second = async (): Promise<RemotePrincipal> => {
    const key = generateDeviceKey().signer;
    w.plane.publish({ members: w.plane.facts.members.map(member => member.accountId === w.people.person.accountId ? { ...member, devices: [...member.devices, key.publicKey] } : member) }); await w.heard();
    const grant = services().controllers.register({ deviceKey: key.publicKey, displayName: "Second", repositories: { web: EVERYTHING } });
    return { ...running.profile.identity, controllerId: grant.controllerId, grantEpoch: grant.epoch };
  };
  const ends = async (one: Turn, text: string) => { one.say(text); await vi.waitFor(() => expect(adapter().hasTurnIn(native())).toBe(false), wait); await settled(); };
  /** Work from elsewhere that begins here in a chat of its own. */
  const arrive = async () => {
    const from = { at: "computer" as const, computerId: TOWER, workspaceId: randomUUID(), chatId: randomUUID() };
    const work: AgentHandover = { version: 1, handoverId: randomUUID(), sentBy: "agent", startedBy: { accountId: w.people.person.accountId, name: null, chat: from }, from: { chat: from, title: null, depth: 0, mode: "ask" }, handOns: 1, personAt: Date.now(),
      to: { kind: "new-chat", at: { at: "computer", computerId: w.hostId }, projectId: "web", workspace: { kind: "existing", workspaceId }, provider: "claude", model: null, effort: null, name: "Checks", mode: "ask" }, text: "Check it" };
    expect([(await adapter().passedOn(randomUUID(), work, person, false)).state, (await adapter().passedOn(randomUUID(), work, person, true)).state]).toEqual(["ask", "started"]);
    return { handoverId: work.handoverId, standing: () => { const { state, result, endedAt } = adapter().handoverStanding(work.handoverId)!; return [state, result?.text ?? null, endedAt !== null]; } };
  };
  const restart = async () => { await running.stop(); running = await w.boot(); cleanups.push(() => running.stop()); };
  /** What their person lets agents from elsewhere do here. */
  const elsewhere = async (agents: "ask" | "disabled") => {
    const { request, params } = operation(person, "hostAutomation.set", { kind: "host", hostId: w.hostId }, { setting: { agents } });
    await w.must(adapter().operate(person, request, params));
  };
  return { ...w, workspaceId, chatId, chat, turns, modes, exact, kept, elsewhere, sent, services, adapter, db, app, turn, handOn, prompt, stop, over, ends, arrive, settled, second, tooOften, nativeId: native, restart };
}
const over = (sessionId: string, ended: "completed" | "failed" = "completed") => agentHandoverOver([{ sessionId, ended }]);

describe("a chat on this computer whose work elsewhere is over", () => {
  itDirectHost("goes on by itself once, as its person's device and in the mode it has now, also after a restart", async () => {
    const w = await world(), line = await w.app(); await w.prompt("Go");
    const first = await w.turn(1), session = await w.handOn(first);
    expect(parseRemoteScopedId(session)).toMatchObject({ hostId: TOWER, id: w.sent[0] });
    await w.ends(first, "I sent it."); line.close();
    w.chat.modeId = "plan";
    const serves = vi.spyOn(HostWorkOver.prototype, "start"); await w.restart(); expect([w.turns.length, serves.mock.calls.length]).toEqual([1, 1]); serves.mockRestore();
    await w.over();
    const second = await w.turn(2); expect([second.prompt, w.modes, w.exact]).toEqual([over(session), ["default", "plan"], [false, false]]);
    const by = w.db().prepare("SELECT s.sender_controller AS device, t.body FROM host_transcript t JOIN host_transcript_senders s ON s.turn_id = t.turn_id AND s.seq = t.seq WHERE t.chat_id = ? ORDER BY t.seq").all(w.chatId);
    expect(by).toEqual([{ device: w.principals.person.controllerId, body: "Go" }, { device: w.principals.person.controllerId, body: over(session) }]);
    await w.ends(second, "It went well."); await w.over(); await w.restart(); await w.over();
    expect(w.turns).toHaveLength(2);
  }, 90_000);

  itDirectHost("lets a waiting message of the person go first, and nothing come while the chat works", async () => {
    const w = await world(), line = await w.app(); await w.prompt("Go");
    const first = await w.turn(1), session = await w.handOn(first); await w.prompt("And this?"); await w.over("failed"); expect(w.turns).toHaveLength(1);
    first.say("I sent it."); const second = await w.turn(2); await w.settled(); expect([second.prompt, w.turns.length]).toEqual(["And this?", 2]);
    second.say("Done."); expect((await w.turn(3)).prompt).toBe(over(session, "failed")); line.close();
  }, 60_000);

  itDirectHost("keeps its own words while it waits for the other agents here: the person may take it out, but not write into it", async () => {
    const w = await world(), line = await w.app(); await w.prompt("Go");
    const first = await w.turn(1), session = await w.handOn(first); await w.ends(first, "I sent it.");
    const limits = (w.adapter() as unknown as { turnLimits: { open: number } }).turnLimits, { open } = limits;
    limits.open = 0; await w.over(); expect(w.turns).toHaveLength(1);
    const queue = async (more = {}) => (await w.must(w.read("person", "chats.queue", w.workspaceId, { chatId: w.chatId, ...more }))) as { waiting: { sender: { operationId: string }; text: string }[]; whole?: unknown };
    const [waiting] = (await queue()).waiting; expect(waiting!.text).toBe(over(session));
    const { operationId } = waiting!.sender;
    expect(await w.operate("person", "AGENT_PROMPT", w.workspaceId, { chatId: w.chatId, prompt: "It says that all is well", replaces: operationId })).toMatchObject({ ok: false });
    expect((await queue({ whole: operationId })).whole).toBeNull();
    limits.open = open; (w.adapter() as unknown as { prompts: { recheck(): void } }).prompts.recheck();
    expect((await w.turn(2)).prompt).toBe(over(session)); line.close();
  }, 60_000);

  itDirectHost("takes other words for a person's waiting message as their writing, and never puts a result into its place", async () => {
    const w = await world(), line = await w.app(), { person } = w.principals; await w.prompt("Go");
    const first = await w.turn(1), session = await w.handOn(first); await w.prompt("And this?"); await w.over("completed");
    const destination = { kind: "workspace" as const, hostId: w.hostId, workspaceId: w.workspaceId };
    const waits = async () => (await w.adapter().read(person, { principal: person, operation: "chats.queue", destination, params: { chatId: w.chatId } }) as { result: { waiting: { sender: { operationId: string }; text: string }[] } }).result.waiting;
    w.db().prepare("UPDATE host_sent_work SET follow = 'held'").run();
    const changed = await w.must(w.operate("person", "AGENT_PROMPT", w.workspaceId, { chatId: w.chatId, prompt: "And that?", replaces: (await waits())[0]!.sender.operationId }));
    expect([changed, (await waits()).map(row => row.text)]).toEqual([{ state: "queued", ahead: 0 }, ["And that?"]]);
    first.say("I sent it."); const second = await w.turn(2); await w.settled(); expect([second.prompt, w.turns.length, await waits()]).toEqual(["And that?", 2, []]);
    second.say("Done."); expect((await w.turn(3)).prompt).toBe(over(session)); line.close();
  }, 60_000);

  itDirectHost("starts nothing after the person's Stop, not even once they write there again", async () => {
    const w = await world(), line = await w.app(); await w.prompt("Go");
    const first = await w.turn(1); await w.handOn(first); await w.stop(first); await w.settled(); await w.over(); expect(w.turns).toHaveLength(1);
    await w.prompt("Something else"); await w.ends(await w.turn(2), "Done."); await w.over(); expect(w.turns).toHaveLength(2); line.close();
  }, 60_000);

  itDirectHost("tries again once the person writes, when nothing could begin before", async () => {
    const w = await world(), line = await w.app(); await w.prompt("Go");
    const first = await w.turn(1), session = await w.handOn(first); await w.over("completed");
    w.db().prepare("UPDATE host_sent_work SET follow = 'held'").run(); await w.ends(first, "I sent it."); expect(w.turns).toHaveLength(1);
    await w.prompt("And?"); (await w.turn(2)).say("Not yet."); expect((await w.turn(3)).prompt).toBe(over(session)); line.close();
  }, 60_000);

  itDirectHost.each(["is gone", "may only read"])("starts nothing once the device that last wrote there %s, though another one of its person's may run agents", async now => {
    const w = await world(), line = await w.app(), other = await w.second(); await w.prompt("Go");
    const first = await w.turn(1); await w.handOn(first); await w.ends(first, "I sent it."); line.close();
    const { controllers } = w.services(), { controllerId } = w.principals.person;
    if (now === "is gone") controllers.revoke(controllerId); else controllers.regrant(controllerId, { repositories: { web: ["read"] } });
    await w.over("completed", other); expect(w.turns).toHaveLength(1);
    expect(w.db().prepare("SELECT follow FROM host_sent_work").pluck().get()).toBe("closed");
  }, 60_000);
});

describe("a chat on this computer whose agents have gone on too often without its person", () => {
  itDirectHost("asks them in both of their apps, of which a yes in each starts one turn, and nobody else who may write in that chat", async () => {
    const w = await world(); await w.share("person", w.workspaceId, "shared", ["other"]); const theirs = await w.app(w.principals.other, true), mine = await w.app(undefined, true), second = await w.app(await w.second(), true); await w.prompt("Go");
    const first = await w.turn(1), session = await w.handOn(first); await w.ends(first, "I sent it.");
    await w.must(w.operate("other", "AGENT_PROMPT", w.workspaceId, { chatId: w.chatId, prompt: "How is it?" })); await w.ends(await w.turn(2), "It runs.");
    w.tooOften(); await w.over(); expect(w.turns).toHaveLength(2);
    const [ask] = [...mine.asked.values()]; expect(ask).toEqual({ askId: expect.any(String), kind: "goOn", workspaceId: w.workspaceId, chatId: w.chatId, times: RESULT_ROUNDS });
    expect([[...second.asked.values()], [...theirs.asked.values()], [...(await w.app(w.principals.other, true)).asked.values()]]).toEqual([[ask], [], []]);
    expect([theirs.press(ask!.askId, true), theirs.press(ask!.askId, false)]).toEqual(Array(2).fill({ ok: true, result: { go: false } })); await w.settled(); expect([w.turns.length, mine.asked.size]).toEqual([2, 1]);
    expect([mine.press(ask!.askId, true), second.press(ask!.askId, true)]).toEqual([{ ok: true, result: { go: true } }, { ok: true, result: { go: false } }]);
    const third = await w.turn(3); await w.settled(); expect([third.prompt, w.turns.length, mine.asked.size, second.asked.size]).toEqual([over(session), 3, 0, 0]);
    // The count began anew: it hands work on again, and goes on by itself.
    const next = await w.handOn(third); await w.ends(third, "I sent more."); await w.over(); expect([(await w.turn(4)).prompt, mine.asked.size]).toEqual([over(next), 0]);
  }, 90_000);

  itDirectHost("asks again after a restart, not on a device that may only read there, and after a no starts nothing for it any more", async () => {
    const w = await world(), before = await w.app(undefined, true), reads = await w.second(); await w.prompt("Go");
    const first = await w.turn(1); await w.handOn(first); await w.ends(first, "I sent it."); w.tooOften(); await w.over(); expect(before.asked.size).toBe(1);
    w.services().controllers.regrant(reads.controllerId, { repositories: { web: ["read"] } }); await w.restart();
    // It may run agents in another repository, so it has such a line.
    const own = w.adapter() as unknown as { automationOf(session: RemotePrincipal): object | undefined }, automationOf = own.automationOf.bind(own);
    own.automationOf = session => automationOf(session) ?? (session.controllerId === reads.controllerId ? { accountId: w.people.person.accountId } : undefined);
    const mine = await w.app(undefined, true), other = await w.app({ ...reads, grantEpoch: w.services().controllers.grant(reads.controllerId)!.epoch }, true), [askId] = [...mine.asked.keys()];
    expect([mine.asked.size, other.asked.size, before.asked.has(askId!), other.press(askId!, true)]).toEqual([1, 0, false, { ok: true, result: { go: false } }]);
    mine.press(askId!, false); await w.settled(); expect([w.turns.length, mine.asked.size]).toEqual([1, 0]);
    await w.prompt("Something else"); await w.ends(await w.turn(2), "Done."); await w.over(); expect([w.turns.length, mine.asked.size]).toEqual([2, 0]);
  }, 90_000);
});

describe("work that came here and waits for work of its own", () => {
  itDirectHost("goes on for whoever sent it until the turn that this result begins is over, whose answer it has", async () => {
    const w = await world(), line = await w.app(), work = await w.arrive(), heard: string[] = [];
    const first = await w.turn(1), session = await w.handOn(first); expect(work.standing()).toEqual(["running", null, false]);
    await w.ends(first, "I sent it on."); expect(work.standing()).toEqual(["running", null, false]); line.close();
    await w.restart(); expect(work.standing()).toEqual(["running", null, false]);
    w.adapter().watchHandovers(id => { heard.push(id); }); await w.over();
    const second = await w.turn(2); expect([second.prompt, work.standing()]).toEqual([over(session), ["running", null, false]]);
    // It is still the work whose model its sender named, and for which no lasting yes of its person counts.
    expect([w.exact, w.kept]).toEqual([[true, true], [false, false]]);
    await w.ends(second, "All 12 pass."); expect(work.standing()).toEqual(["done", "All 12 pass.", true]); expect(new Set(heard)).toEqual(new Set([work.handoverId]));
  }, 90_000);

  itDirectHost("is over with its own answer when nothing can come of that work any more", async () => {
    const w = await world(), line = await w.app(), work = await w.arrive(), first = await w.turn(1), heard: string[] = [];
    await w.handOn(first); await w.ends(first, "I sent it on."); w.adapter().watchHandovers(id => { heard.push(id); });
    await w.over("nothing"); expect([work.standing(), heard, w.turns.length]).toEqual([["done", "I sent it on.", true], [work.handoverId], 1]); line.close();
  }, 60_000);

  itDirectHost("ends with its sender's stop, or the person's, and no result starts it again", async () => {
    const w = await world(), line = await w.app(), work = await w.arrive(), first = await w.turn(1);
    await w.handOn(first); await w.ends(first, "I sent it on.");
    expect(await w.adapter().stopHandover(work.handoverId)).toMatchObject({ stop: "ended", standing: { state: "stopped" } }); await w.over(); expect(w.turns).toHaveLength(1);
    const again = await w.arrive(), second = await w.turn(2); await w.handOn(second); await w.stop(second, again.handoverId); await w.settled();
    expect(again.standing()).toEqual(["stopped", null, true]); await w.over(); expect(w.turns).toHaveLength(2); line.close();
  }, 60_000);

  itDirectHost("begins no further turn of it once its person has turned work from elsewhere off, but goes on with their own chats", async () => {
    const w = await world(), line = await w.app(), work = await w.arrive(), first = await w.turn(1); await w.handOn(first); await w.ends(first, "I sent it on.");
    await w.elsewhere("disabled"); await w.over(); expect([w.turns.length, work.standing()]).toEqual([1, ["done", "I sent it on.", true]]);
    await w.prompt("Go"); const own = await w.turn(2), session = await w.handOn(own); await w.ends(own, "I sent it."); await w.over();
    expect([(await w.turn(3)).prompt, w.kept.slice(1)]).toEqual([over(session), [true, true]]); line.close();
  }, 60_000);

  itDirectHost("also ends in the turn that a result began", async () => {
    const w = await world(), line = await w.app(), work = await w.arrive(), first = await w.turn(1);
    await w.handOn(first); await w.ends(first, "I sent it on."); await w.over(); await w.turn(2);
    expect(await w.adapter().stopHandover(work.handoverId)).toMatchObject({ stop: "ended" }); await w.settled(); expect([work.standing()[0], w.adapter().hasTurnIn(w.nativeId())]).toEqual(["stopped", false]); line.close();
  }, 60_000);
});

describe("work that a message handed on before a person took it back", () => {
  /** Two messages of the person, each of whose turns handed work on. */
  async function handedOn() {
    const w = await world(), line = await w.app(), sessions: string[] = [];
    for (const [at, text] of ["Go", "And this"].entries()) {
      await w.prompt(text);
      const turn = await w.turn(at + 1);
      sessions.push(await w.handOn(turn));
      await w.ends(turn, "I sent it.");
    }
    line.close();
    const seqs = () => w.db().prepare("SELECT seq FROM host_transcript WHERE chat_id = ? AND kind = 'user' ORDER BY seq").pluck().all(w.chatId) as number[];
    /** From the person's message with this number on. */
    const from = (at: number) => ({ from: seqs()[at]!, lastPrompt: seqs().at(-1)! });
    const back = (at: number) => w.must<{ state: string; rewindId: string }>(w.operate("person", "chats.rewind", w.workspaceId, { chatId: w.chatId, at: from(at) }));
    const follows = () => w.db().prepare("SELECT follow FROM host_sent_work ORDER BY rowid").pluck().all();
    return { ...w, sessions, from, back, follows };
  }

  itDirectHost("starts nothing any more once its message was changed, and that of an earlier one still does", async () => {
    const w = await handedOn();
    await w.must(w.operate("person", "AGENT_PROMPT", w.workspaceId, { chatId: w.chatId, prompt: "Something else", rewinds: w.from(1) }));
    expect(w.follows()).toEqual(["open", "closed"]);
    await w.ends(await w.turn(3), "Done.");
    await w.over();
    expect(w.turns).toHaveLength(3);
    await w.over("completed", undefined, w.sent[0]);
    expect((await w.turn(4)).prompt).toBe(over(w.sessions[0]!));
  }, 90_000);

  itDirectHost("doesn't wait again after Undo, and goes on over there", async () => {
    const w = await handedOn(), { rewindId } = await w.back(0);
    expect(w.follows()).toEqual(["closed", "closed"]);
    expect(await w.must(w.operate("person", "chats.undoRewind", w.workspaceId, { chatId: w.chatId, rewindId }))).toEqual({ state: "undone" });
    await w.over();
    await w.over("completed", undefined, w.sent[0]);
    expect([w.turns.length, w.follows()]).toEqual([2, ["closed", "closed"]]);
  }, 90_000);

  /** The computer is full, so what would start waits in the chat's queue until `free`. */
  function busy(w: Awaited<ReturnType<typeof handedOn>>) {
    const adapter = w.adapter() as unknown as { room(): boolean; prompts: { recheck(): void } }, full = vi.spyOn(adapter, "room").mockReturnValue(false);
    const waiting = async () => (await w.must<{ waiting: { text: string }[] }>(w.read("person", "chats.queue", w.workspaceId, { chatId: w.chatId }))).waiting.length;
    return { waiting, free: async () => { full.mockRestore(); adapter.prompts.recheck(); await w.settled(); } };
  }

  itDirectHost("starts nothing with a result that already waits for its turn on a busy computer", async () => {
    const w = await handedOn(), { waiting, free } = busy(w);
    await w.over();
    expect(await waiting()).toBe(1);
    await w.back(1);
    await free();
    expect([await waiting(), w.turns.length, w.follows()]).toEqual([0, 2, ["open", "closed"]]);
    await w.over("completed", undefined, w.sent[0]);
    expect((await w.turn(3)).prompt).toBe(over(w.sessions[0]!));
  }, 90_000);

  itDirectHost("still tells of an earlier message's work when both waited in one", async () => {
    const w = await handedOn(), { waiting, free } = busy(w);
    await w.over("completed", undefined, w.sent);
    expect([await waiting(), w.follows()]).toEqual([1, ["closed", "closed"]]);
    await w.back(1);
    await free();
    expect([await waiting(), w.follows()]).toEqual([0, ["over", "closed"]]);
    // As always, once an app of the person is open: the agent couldn't read the answer without one.
    (await w.app()).close();
    expect((await w.turn(3)).prompt).toBe(over(w.sessions[0]!));
    await w.ends(w.turns[2]!, "It went well.");
    await w.over("completed", undefined, w.sent);
    expect(w.turns).toHaveLength(3);
  }, 90_000);

  itDirectHost("keeps a result that waits for an earlier message's work", async () => {
    const w = await handedOn(), { free } = busy(w);
    await w.over("completed", undefined, w.sent[0]);
    await w.back(1);
    await free();
    expect((await w.turn(3)).prompt).toBe(over(w.sessions[0]!));
  }, 90_000);

  itDirectHost("changes nothing when going back isn't possible", async () => {
    const w = await handedOn();
    expect(await w.must(w.operate("person", "chats.rewind", w.workspaceId, { chatId: w.chatId, at: { ...w.from(1), from: w.from(0).from + 1 } }))).toEqual({ state: "gone" });
    expect(w.follows()).toEqual(["open", "open"]);
  }, 60_000);
});
