import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { expect, it, onTestFinished, vi } from "vitest";
import type { RemoteCapability } from "@zeros/protocol/remote-host";
import { handoutHandover, HandoutFrameSchema, type HandoutDraft } from "../../../../shared/agent-handout";
import { HostHandovers, type HandoverStanding } from "../../host/handovers";
import type { HostMember } from "../../host/workspace-access";
import { admitted, FULL, HOST, operation, settle, startHarness, tempDir } from "./remote-host-fixtures";

const ME = randomUUID(), OTHER = randomUUID(), TOWER = randomUUID();
const COMMAND: RemoteCapability[] = [...new Set<RemoteCapability>([...FULL, "read", "edit", "terminal", "run-agent"])];
const place = { kind: "host", hostId: HOST } as const;
const draft = (): HandoutDraft => ({ handoverId: randomUUID(), beganIn: null, from: { workspaceId: randomUUID(), chatId: randomUUID(), title: null, depth: 0, mode: "ask" }, handOns: 1, personAt: 1,
  to: { kind: "new-chat", at: { at: "computer", computerId: TOWER }, projectId: "web", workspace: { kind: "new", name: null, baseBranch: null }, provider: "claude", model: null, effort: null, name: null, mode: "ask" }, text: "Run the benchmarks" });
const tower = { computer: TOWER, name: "tower", online: true, takesWork: "asks" as const, repositories: [], agents: [] };

/** A host with people, over its real socket: each app is a connection of its own. */
async function world() {
  const dir = tempDir(), accounts = new Map<string, string>(), may = new Map<string, RemoteCapability[]>();
  const h = await startHarness(dir, { sharedTurns: true, access: {
    machine: { kind: "organization", id: "org" }, refusal: id => accounts.has(id) ? null : "not-a-member",
    projects: () => [{ projectId: "project", revision: 1, name: "Web" }],
    member: (id): HostMember | undefined => accounts.has(id) ? { accountId: accounts.get(id)!, projectId: "project", trustedMachine: true, otherWorkspaces: true, capabilities: may.get(id) ?? COMMAND } : undefined,
    launchFacts: () => ({ machine: "organization", person: { trusted: true, fullTerminal: false }, fullTerminalAccepted: false, isolatedTerminal: "none", owns: true, untrustedCanEdit: false }),
    sharing: () => ({ projectId: "project", owner: ME, visibility: "project", sharedWith: [], creator: { accountId: ME, device: ME } }),
  } });
  onTestFinished(async () => { await h.transport.stop(); h.db.close(); rmSync(dir, { recursive: true, force: true }); });
  const app = async (accountId = ME, live = true) => {
    const { controllerId, secret } = h.controllers.issue({ repositories: { web: COMMAND } });
    accounts.set(controllerId, accountId);
    const { client, principal } = await admitted(h, controllerId, secret), seen = new Set<string>();
    if (live) { await client.call("read", { request: { principal, operation: "session.capabilities", params: { announce: ["authority", "agent-sessions", "operation-catalog"] } } }); await client.call("resume", {}); }
    const read = (operation: string, params: object = {}, destination: object = place) => client.call("read", { request: { principal, operation, destination, params } }) as Promise<{ ok: boolean; reason?: string; result?: unknown }>;
    const id = (frame: Record<string, unknown>) => String((frame.ask as { askId?: string } | undefined)?.askId ?? `over ${String(frame.over)}`);
    const next = async (kind: "ask" | "over") => {
      const frame = await client.waitFor(frame => frame.type === "handout" && kind in frame && !seen.has(id(frame)));
      seen.add(id(frame));
      return HandoutFrameSchema.parse(frame) as unknown as { ask: { askId: string; kind: string; draft?: HandoutDraft }; over: string };
    };
    return { controllerId, client, principal, read, next, open: () => read("handout.open") };
  };
  return { ...h, handouts: h.handouts!, app, accounts, may };
}

it("carries a question to an app that asked for it, its yes, and what became of the work", async () => {
  const w = await world(), mac = await w.app(), older = await w.app(), theirs = await w.app(OTHER), work = draft(), heard = vi.spyOn(older.client, "waitFor");
  expect([await mac.open(), await theirs.open()]).toEqual(Array(2).fill({ ok: true, result: { asks: [] } }));
  const done = w.handouts.send(ME, work, () => true);
  await mac.read("handout.answer", { askId: (await mac.next("ask")).ask.askId, answer: { places: [tower] } });
  const send = (await mac.next("ask")).ask;
  expect([send.kind, send.draft]).toEqual(["send", work]);
  expect(await theirs.read("handout.answer", { askId: send.askId, answer: { sent: { state: "ask" } } })).toEqual({ ok: true, result: { taken: false } });
  expect(await mac.read("handout.answer", { askId: send.askId, answer: { sent: { state: "ask" } } })).toEqual({ ok: true, result: { taken: true } });
  const card = (await mac.next("ask")).ask;
  // An app that connects later finds it waiting.
  const late = await w.app();
  expect(await late.open()).toMatchObject({ ok: true, result: { asks: [{ askId: card.askId, kind: "card", draft: work }] } });
  expect(await theirs.read("handout.press", { askId: card.askId, yes: true })).toEqual({ ok: true, result: { go: false } });
  expect(await mac.read("handout.press", { askId: card.askId, yes: true })).toEqual({ ok: true, result: { go: true } });
  expect([(await mac.next("over")).over, (await late.next("over")).over]).toEqual([card.askId, card.askId]);
  const begun = { state: "started" as const, workspaceId: randomUUID(), chatId: randomUUID() };
  await mac.read("handout.answer", { askId: card.askId, answer: { sent: begun } });
  expect(await done).toEqual(begun);
  // One from before never asks, and hears nothing at all.
  expect([heard.mock.calls.length, (await older.read("handout.press", { askId: card.askId, yes: true })).reason]).toEqual([0, "not-available"]);
});

it("goes on with what an app carries when that app asks once more what waits", async () => {
  const w = await world(), mac = await w.app(), work = draft();
  await mac.open();
  const done = w.handouts.send(ME, work, () => true);
  await mac.read("handout.answer", { askId: (await mac.next("ask")).ask.askId, answer: { places: [tower] } });
  await mac.read("handout.answer", { askId: (await mac.next("ask")).ask.askId, answer: { sent: { state: "ask" } } });
  const { askId } = (await mac.next("ask")).ask;
  await mac.read("handout.press", { askId, yes: true });
  expect(await mac.open()).toEqual({ ok: true, result: { asks: [] } });
  const begun = { state: "started" as const, workspaceId: randomUUID(), chatId: randomUUID() };
  await mac.read("handout.answer", { askId, answer: { sent: begun } });
  expect(await done).toEqual(begun);
});

it("takes the next app when a line breaks, and takes nobody's word who may run no agents here any more", async () => {
  const w = await world(), first = await w.app(), second = await w.app();
  await first.open(); await second.open();
  const done = w.handouts.send(ME, draft(), () => true);
  for (const app of [first, second]) await app.read("handout.answer", { askId: (await app.next("ask")).ask.askId, answer: { places: [tower] } });
  const asked = (await second.next("ask")).ask; await second.client.close();
  const again = (await first.next("ask")).ask;
  expect([again.kind, again.draft]).toEqual(["send", asked.draft]);
  w.may.set(first.controllerId, ["read", "edit"]);
  expect(await first.read("handout.answer", { askId: again.askId, answer: { sent: { state: "ask" } } })).toMatchObject({ ok: false, reason: "capability-not-granted" });
  // Its place among the apps is gone with that.
  expect(await done).toEqual({ state: "unknown" });
});

it("refuses a question without its place, with more in it, and before the connection is up", async () => {
  const w = await world(), app = await w.app(), early = await w.app(ME, false);
  expect((await app.read("handout.open", {}, { kind: "host", hostId: randomUUID() })).ok).toBe(false);
  expect(await app.read("handout.open", { account: OTHER })).toMatchObject({ ok: false, reason: "invalid-params" });
  expect(await app.read("handout.answer", { askId: randomUUID(), answer: { sent: { state: "ask" } } })).toMatchObject({ ok: false, reason: "not-available" });
  expect((await early.open()).ok).toBe(false);
  // Another device's identity, and somebody who may start no agents here.
  const other = await w.app();
  expect(await app.client.call("read", { request: { principal: other.principal, operation: "handout.open", destination: place, params: {} } })).toMatchObject({ ok: false, reason: "identity-changed" });
  w.may.set(app.controllerId, ["read", "edit"]);
  expect(await app.open()).toMatchObject({ ok: false, reason: "capability-not-granted" });
  await settle(1);
  expect(await w.handouts.places(ME)).toBeNull();
});

it("tells an app nothing more once its person may start no agents here", async () => {
  const w = await world(), app = await w.app(); await app.open();
  w.may.set(app.controllerId, ["read", "edit"]);
  void w.handouts.send(ME, draft(), () => true); await settle(50);
  expect(app.client.frames.filter(frame => frame.type === "handout")).toEqual([]);
});

it("tells how work stands, and stops it, only for the computer and the person that sent it", async () => {
  let state: HandoverStanding["state"] = "running"; const watching = new Set<(id: string) => void>(), looked: string[] = [], w = await world();
  const standing = () => ({ state, reason: null, chat: null, result: state === "done" ? { text: "12 ms", cut: false } : null, personSince: false, senderStopped: false, endedAt: state === "done" ? 90_000 : null }), stop = vi.spyOn(w.adapter, "stopHandover").mockImplementation(async () => ({ stop: "ended", standing: standing() }));
  vi.spyOn(w.adapter, "handoverStanding").mockImplementation(id => { looked.push(id); return standing(); });
  vi.spyOn(w.adapter, "watchHandovers").mockImplementation(changed => { watching.add(changed); return () => { watching.delete(changed); }; });
  const work = handoutHandover(draft(), ME, TOWER)!, { handoverId } = work, mac = await w.app(), theirs = await w.app(OTHER);
  new HostHandovers(w.db).arrive(work, 1);
  const ask = (app: typeof mac, change: object = {}) => app.read("agent.handoverState", { handoverId, from: TOWER, known: null, waitMs: 0, ...change });
  expect(await ask(mac)).toEqual({ ok: true, result: { standing: { state: "running", reason: null, chat: null, result: null } } });
  // An older app asks as before, and gets the answer that it knows.
  expect(await ask(mac, { ends: true })).toEqual({ ok: true, result: { standing: { state: "running", reason: null, chat: null, result: null, endedAt: null } } });
  const nothing = { ok: true, result: { standing: null } };
  expect([await ask(theirs), await ask(mac, { from: randomUUID() }), await ask(mac, { handoverId: randomUUID() })]).toEqual([nothing, nothing, nothing]);
  expect([await theirs.read("agent.handoverStop", { handoverId, from: TOWER }), await mac.read("agent.handoverStop", { handoverId, from: randomUUID() })]).toEqual(Array(2).fill({ ok: true, result: { stop: null } }));
  expect(stop).not.toHaveBeenCalled();
  // Held until it is another state, and at once when it is one already.
  const held = ask(mac, { known: "running", waitMs: 15_000 }); await vi.waitFor(() => expect(watching.size).toBe(1));
  looked.length = 0;
  for (const tell of [...watching]) { tell(randomUUID()); tell(handoverId); }
  expect([watching.size, looked]).toEqual([1, [handoverId]]);
  state = "done"; for (const tell of [...watching]) tell(handoverId);
  expect([await held, watching.size]).toEqual([{ ok: true, result: { standing: { state: "done", reason: null, chat: null, result: { text: "12 ms", cut: false } } } }, 0]);
  expect(await ask(mac, { known: "running", waitMs: 15_000 })).toMatchObject({ result: { standing: { state: "done" } } });
  expect(await ask(mac, { known: "done", waitMs: 20 })).toMatchObject({ result: { standing: { state: "done" } } });
  expect(await ask(mac, { ends: true })).toMatchObject({ result: { standing: { state: "done", endedAt: 90_000 } } });
  const halt = () => mac.read("agent.handoverStop", { handoverId, from: TOWER });
  expect(await halt()).toEqual({ ok: true, result: { stop: "ended" } });
  stop.mockResolvedValueOnce({ stop: "person-since", standing: null }); expect(await halt()).toEqual({ ok: true, result: { stop: "person-since" } });
  // Its end was on its way: a moment later it was over already.
  stop.mockResolvedValueOnce(null).mockResolvedValueOnce({ stop: null, standing: null }); expect(await halt()).toEqual({ ok: true, result: { stop: "over" } });
  w.may.set(mac.controllerId, ["read", "edit"]);
  expect(await ask(mac)).toMatchObject({ ok: false, reason: "capability-not-granted" });
});

it("asks only an app that says it can how work stands", async () => {
  const w = await world(), mac = await w.app(), older = await w.app(), id = randomUUID();
  await mac.read("handout.open", { follows: true }); await older.open();
  const news = w.handouts.state(ME, TOWER, id, null, 0);
  for (const app of [mac, older]) await app.read("handout.answer", { askId: (await app.next("ask")).ask.askId, answer: { places: [tower] } });
  const { ask } = await mac.next("ask"); expect(ask).toMatchObject({ kind: "state", handoverId: id, computerId: TOWER });
  await mac.read("handout.answer", { askId: ask.askId, answer: { standing: null } });
  expect(await news).toEqual({ state: "told", told: null });
  expect(older.client.frames.filter(frame => frame.type === "handout")).toHaveLength(1);
});

it("asks which work is over only an app that opened with that word", async () => {
  const w = await world(), older = await w.app(), work = [{ handoverId: randomUUID(), computerId: TOWER, workspaceId: randomUUID(), chatId: randomUUID() }];
  await older.read("handout.open", { follows: true });
  expect([w.handouts.hears(ME), await w.handouts.over(ME, work)]).toEqual([false, null]);
  const mac = await w.app(); await mac.read("handout.open", { follows: true, ends: true });
  const said = w.handouts.over(ME, work), { ask } = await mac.next("ask"), over = [{ handoverId: work[0]!.handoverId, ended: "completed", endedAt: 90_000 }];
  expect(ask).toEqual({ askId: expect.any(String), kind: "over", work });
  await mac.read("handout.answer", { askId: ask.askId, answer: { over } });
  expect([w.handouts.hears(ME), await said]).toEqual([true, { on: true, ends: over }]);
  expect(older.client.frames.filter(frame => frame.type === "handout")).toEqual([]);
});

it("lets nothing out for somebody who may run no agents any more, though another app of theirs says yes", async () => {
  const w = await world(), first = await w.app(), second = await w.app(), repository = { kind: "repository", hostId: HOST, repositoryId: "web" };
  const change = async (name: string, destination: object, params: object) => { const reply = await first.client.call("operate", operation(first.principal as never, name, destination as never, params)) as { ok: boolean; result: Record<string, string> }; expect(reply).toMatchObject({ ok: true }); return reply.result; };
  const { workspaceId } = await change("workspace.create", repository, {}), at = { kind: "workspace", hostId: HOST, workspaceId }, chatId = randomUUID();
  await change("chats.upsert", at, { chat: { chatId } });
  const { turnId } = await change("AGENT_PROMPT", at, { chatId, prompt: "go" }), input = { computer: TOWER, repository: "web", agent: "claude", text: "Run the benchmarks" };
  await second.open();
  const work = w.port.handing!.call(turnId!, "CallWorkspaceTool", { operation: "session.create", input, requestId: "one" }, new AbortController().signal);
  await second.read("handout.answer", { askId: (await second.next("ask")).ask.askId, answer: { places: [tower] } });
  await second.read("handout.answer", { askId: (await second.next("ask")).ask.askId, answer: { sent: { state: "ask" } } });
  const { askId } = (await second.next("ask")).ask;
  w.may.set(first.controllerId, ["read", "edit"]);
  expect(await second.read("handout.press", { askId, yes: true })).toEqual({ ok: true, result: { go: false } });
  expect((await work).content).toMatchObject([{ text: expect.stringContaining("This turn is over") }]);
});
